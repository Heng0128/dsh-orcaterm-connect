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

function lastUserText(messages) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * 创建会话标识解析器。
 *
 * @param {{ currentAgent: () => object | undefined }} params
 * @returns {{ resolve: (options: object) => { cid: string, source: string } }}
 */
export function createSessionResolver({ currentAgent }) {
  let lastSessionId;

  function resolveBase(opts) {
    if (typeof opts.sessionId === "string" && opts.sessionId.length > 0) {
      lastSessionId = opts.sessionId;
      return { cid: `cid-${normalize(opts.sessionId)}-orcaterm-${CID_EPOCH}`, source: "options" };
    }

    const agentId = sessionIdOf(currentAgent());
    if (agentId) {
      lastSessionId = agentId;
      return { cid: `cid-${normalize(agentId)}-orcaterm-${CID_EPOCH}`, source: "session" };
    }

    const text = String(lastUserText(opts.messages) ?? "");
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 32);
    const seed = lastSessionId ? normalize(lastSessionId) : digest;
    return { cid: `cid-dsh-${seed}-orcaterm-${CID_EPOCH}`, source: "fallback" };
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
