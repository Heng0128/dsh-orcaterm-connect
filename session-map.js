/**
 * 会话标识：把 DSH 会话映射为稳定的 OrcaTerm conversationId。
 *
 * OrcaTerm 服务端按 conversationId 维护上下文，同一个 DSH 会话必须始终
 * 使用同一个 id，才能让服务端记住历史。
 *
 * 取值顺序：options.sessionId → 当前 Agent 的会话 id → 内容哈希。
 */
import { createHash } from "node:crypto";

const SESSION_ID_KEYS = ["sessionId", "id", "session"];

function sessionIdOf(agent) {
  if (!agent) return undefined;
  for (const key of SESSION_ID_KEYS) {
    const value = agent[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  const session = agent.session;
  if (session && typeof session === "object") {
    for (const key of SESSION_ID_KEYS) {
      const value = session[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return undefined;
}

function normalize(raw) {
  return String(raw).replace(/^session-/, "");
}

/**
 * 会话 id 版本号。
 *
 * v1 时代标题请求与主对话共用同一个 cid，已把「给这句话起标题」的指令写进了上游
 * 该 cid 的上下文，旧会话里即使修好隔离也会继续复现「你好 → 打招呼」。升到 v2 让
 * 主对话换一个干净的 cid 彻底断开污染；插件每轮都会重发本地历史，换 cid 不丢对话。
 */
const CID_EPOCH = "v2";

/** 辅助请求 purpose 白名单式归一化（session-title / compaction ...），非法值返回空串。 */
function purposeOf(options) {
  const raw = options?.purpose;
  if (typeof raw !== "string") return "";
  const purpose = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,31}$/u.test(purpose) ? purpose : "";
}

function readField(value, key) {
  try {
    return value?.[key];
  } catch {
    return undefined;
  }
}

function stringField(value, key) {
  const field = readField(value, key);
  return typeof field === "string" ? field : undefined;
}

function firstStringField(value, keys) {
  for (const key of keys) {
    const field = stringField(value, key);
    if (field !== undefined) return field;
  }
  return undefined;
}

function payloadDigest(value) {
  const hash = createHash("sha256");
  if (typeof value === "string") {
    hash.update(value);
  } else if (ArrayBuffer.isView(value)) {
    hash.update(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  } else if (value instanceof ArrayBuffer) {
    hash.update(Buffer.from(value));
  } else if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    hash.update(Buffer.from(value));
  } else {
    return "";
  }
  return hash.digest("hex");
}

// 附件优先使用宿主提供的内容 id；只有缺少 id 时才哈希原始载荷。
function attachmentProjection(block) {
  const type = readField(block, "type");
  if (type !== "image" && type !== "file") return null;
  const attachment = readField(block, "attachment");
  const source = readField(block, "source");
  const id = firstStringField(attachment, ["attachmentId", "id"])
    ?? firstStringField(block, ["attachmentId", "id"]);
  const payload = readField(source, "data") ?? readField(block, "data") ?? readField(attachment, "data");
  return [
    type,
    id ?? "",
    stringField(attachment, "name") ?? stringField(block, "name") ?? "",
    stringField(attachment, "mediaType") ?? stringField(block, "mediaType") ?? stringField(source, "mediaType") ?? "",
    firstStringField(source, ["url", "path"]) ?? "",
    id ? "" : payloadDigest(payload),
  ];
}

// 不递归序列化原始对象，因此循环引用不会导致崩溃。
function contentProjection(message) {
  const content = readField(message, "content");
  if (typeof content === "string") return [["text", content]];
  if (!Array.isArray(content)) return [];

  const parts = [];
  for (const block of content) {
    const type = readField(block, "type");
    if (type === "text") {
      const text = readField(block, "text");
      if (typeof text === "string") parts.push(["text", text]);
    } else if (type === "tool-call" || type === "tool_call") {
      const id = firstStringField(block, ["id", "toolCallId", "tool_call_id"]);
      const name = stringField(block, "name");
      if (id !== undefined || name !== undefined) {
        parts.push(["tool-call", id ?? "", name ?? ""]);
      }
    } else {
      const attachment = attachmentProjection(block);
      if (attachment) parts.push(attachment);
    }
  }
  return parts;
}

function toolCallsProjection(message) {
  const calls = [];
  for (const key of ["toolCalls", "tool_calls"]) {
    const list = readField(message, key);
    if (!Array.isArray(list)) continue;
    for (const call of list) {
      const fn = readField(call, "function");
      const id = firstStringField(call, ["id", "toolCallId", "tool_call_id"]);
      const name = stringField(call, "name") ?? stringField(fn, "name");
      if (id !== undefined || name !== undefined) calls.push([id ?? "", name ?? ""]);
    }
  }
  return calls;
}

function messagesDigest(messages) {
  const fingerprint = [];
  if (Array.isArray(messages)) {
    for (const message of messages) {
      fingerprint.push([
        stringField(message, "role") ?? "",
        firstStringField(message, ["toolCallId", "tool_call_id"]) ?? "",
        stringField(message, "name") ?? "",
        contentProjection(message),
        toolCallsProjection(message),
      ]);
    }
  }
  return createHash("sha256").update(JSON.stringify(fingerprint)).digest("hex").slice(0, 32);
}

/**
 * 创建会话标识解析器。
 *
 * @param {{ currentAgent: () => object | undefined }} params
 * @returns {{ resolve: (options: object) => { cid: string, source: string } }}
 */
export function createSessionResolver({ currentAgent }) {
  function resolveBase(opts) {
    if (typeof opts.sessionId === "string" && opts.sessionId.length > 0) {
      return { cid: `cid-${normalize(opts.sessionId)}-orcaterm-${CID_EPOCH}`, source: "options" };
    }

    const agentId = sessionIdOf(currentAgent());
    if (agentId) {
      return { cid: `cid-${normalize(agentId)}-orcaterm-${CID_EPOCH}`, source: "session" };
    }

    return { cid: `cid-dsh-${messagesDigest(opts.messages)}-orcaterm-${CID_EPOCH}`, source: "fallback" };
  }

  function resolve(options) {
    const opts = options || {};
    const base = resolveBase(opts);
    const purpose = purposeOf(opts);
    if (!purpose) return { ...base, purpose: "" };

    // 辅助请求（会话标题等）必须与主对话用不同的 conversationId：
    // 上游按 cid 维护上下文，共用同一个 cid 时，标题请求的指令与用户原话会被写进
    // 主对话历史，主对话随后再发「你好」就会被当成「给这句话起标题」的延续来回答。
    // 这里派生 `-aux-<purpose>` 后缀，主对话的 cid 保持原样不受影响。
    return {
      cid: `${base.cid}-aux-${purpose}`,
      parentCid: base.cid,
      source: base.source,
      purpose,
    };
  }

  return { resolve };
}
