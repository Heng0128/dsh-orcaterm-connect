/**
 * 消息侧处理：ACP 信封、历史裁剪、工具结果识别、图片附件。
 *
 * 协议参考：
 *   - opencode-orcaterm-auth（hg1048596-pixel）的 toUpstreamBody / ACP 信封
 *   - orcaterm-model-proxy（lyp0709，MIT）的 image-files.js / context-trim.js
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** 没有视觉能力的模型：主动丢图，避免 400 或胡乱回答。 */
export const NO_VISION_MODELS = new Set(["TokenHub/glm-5.3", "Hunyuan3/hy3"]);

export function supportsImages(model) {
  return !NO_VISION_MODELS.has(String(model ?? ""));
}

/** 取消息的纯文本（DSH 的 content 是块数组，不是字符串）。 */
export function textOf(m) {
  if (typeof m?.content === "string") return m.content;
  if (!Array.isArray(m?.content)) return "";
  return m.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/**
 * 把 DSH 消息列表转成 OrcaTerm 的 ACP 信封文本。
 *
 * 注意：system / developer 消息不进信封 —— 它们由 DSH 通过 emphasisPrompt
 * 与运行时上下文下发，重复发送会让模型看到两份系统提示。
 *
 * @param {Array<object>} messages 消息列表。
 * @param {string} [system] 辅助请求（如会话标题）的系统指令。DSH 把它放在
 *   `options.system` 而不是消息里，不转发就只剩裸的用户文本。
 * @returns {string} JSON 字符串形式的 ACP 信封。
 */
export function toAcpEnvelope(messages, system) {
  const lines = [];
  if (typeof system === "string" && system.trim()) {
    lines.push(`【系统指令】\n${system.trim()}`);
  }
  for (const m of messages || []) {
    if (m.role === "system" || m.role === "developer") continue;

    if (m.role === "tool") {
      const text = textOf(m);
      if (text) lines.push(`工具结果：${text}`);
      continue;
    }

    const text = textOf(m);
    if (!text) continue;
    if (m.role === "user") lines.push(`用户：${text}`);
    else if (m.role === "assistant") lines.push(`助手：${text}`);
    else lines.push(text);
  }
  return JSON.stringify({
    _format: "acp-prompt",
    version: 1,
    prompt: [{ type: "text", text: lines.join("\n\n") }],
  });
}

// ---------------- 历史裁剪 ----------------

const TRIM_THRESHOLD_CHARS = 200_000;
const TRIM_TARGET_CHARS = 100_000;
const KEEP_RECENT_MESSAGES = 8;

/** 估算一条消息的字符数。 */
export function messageChars(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  let total = 0;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") total += b.text.length;
    else if (b.type === "reasoning" && typeof b.text === "string") total += b.text.length;
    else if (b.type === "tool-call") total += String(b.arguments ?? "").length + String(b.name ?? "").length;
  }
  if (typeof message?.content === "string") total += message.content.length;
  return total;
}

export function totalChars(messages) {
  let total = 0;
  for (const m of Array.isArray(messages) ? messages : []) total += messageChars(m);
  return total;
}

function isToolRelated(message) {
  if (!message) return false;
  if (message.role === "tool") return true;
  const content = Array.isArray(message.content) ? message.content : [];
  return content.some((b) => b && b.type === "tool-call");
}

/**
 * 裁剪消息历史，使其不超过字符预算。
 *
 * 没有超出阈值时原样返回。保留 system 前缀、最近若干条消息，
 * 并不从工具调用中间切断。
 */
export function trimHistory(messages, { threshold = TRIM_THRESHOLD_CHARS, target = TRIM_TARGET_CHARS, keepRecent = KEEP_RECENT_MESSAGES } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const beforeChars = totalChars(list);

  const result = { messages: list, trimmed: false, dropped: 0, beforeChars, afterChars: beforeChars };
  if (beforeChars <= threshold) return result;

  const head = [];
  let start = 0;
  while (start < list.length) {
    const role = list[start]?.role;
    if (role === "system" || role === "developer") { head.push(list[start]); start += 1; } else break;
  }

  const tail = [];
  let tailChars = totalChars(head);
  const hardKeep = Math.min(keepRecent, list.length - start);
  const hardKeepFrom = list.length - hardKeep;
  for (let i = hardKeepFrom; i < list.length; i += 1) {
    tail.push(list[i]);
    tailChars += messageChars(list[i]);
  }
  let cutIndex = hardKeepFrom;

  while (cutIndex > start) {
    const candidate = list[cutIndex - 1];
    const chars = messageChars(candidate);
    if (tailChars + chars > target) break;
    tail.unshift(candidate);
    tailChars += chars;
    cutIndex -= 1;
  }

  // 不要从工具调用中间切断
  while (cutIndex > start && list[cutIndex] && list[cutIndex].role === "tool") {
    cutIndex -= 1;
    if (list[cutIndex]) {
      tail.unshift(list[cutIndex]);
      tailChars += messageChars(list[cutIndex]);
    }
  }

  const kept = [...head, ...tail];
  const dropped = list.length - kept.length;
  return { messages: kept, trimmed: dropped > 0, dropped, beforeChars, afterChars: totalChars(kept) };
}

/** 判断一段服务端错误文本是否为「上下文超限」。 */
export function isContextOverflowError(text) {
  const t = String(text ?? "");
  if (!t) return false;
  return /context[\s_-]?(?:length|window)|max(?:imum)? context|context_length_exceeded|too many tokens|prompt is too long|token (?:limit|budget) (?:exceeded|reached)|input tokens? exceed|tokens? exceed(?:s|ed)? the (?:configured|maximum|max) (?:limit|number)|resulted in \d+ tokens|reduce the length of the (?:messages|input|prompt)|超出.{0,6}上下文|上下文.{0,4}上限/i.test(t);
}

/** 生成「上下文超限」的用户可读提示。 */
export function contextLimitMessage({ beforeChars, trimmed } = {}) {
  const parts = ["输入已超出模型的上下文上限。"];
  if (typeof beforeChars === "number" && beforeChars > 0) parts.push(`本次输入约 ${beforeChars.toLocaleString()} 字符。`);
  if (trimmed) parts.push("插件已尝试自动精简历史，但仍超出。");
  parts.push("建议新建会话，或让我精简当前需求后重试。");
  return parts.join("");
}

// ---------------- 工具结果识别 ----------------

/**
 * 找出本轮需要回传给服务端的工具结果消息。
 *
 * DSH 的 agent loop 执行完工具后会再调一次 stream()，此时 options.messages
 * 尾部会有一条或多条 role:"tool" 的消息。
 */
export function findTrailingToolResults(messages) {
  if (!Array.isArray(messages)) return [];
  const results = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "tool") { results.unshift(m); continue; }
    break;
  }
  return results;
}

// ---------------- 图片附件 ----------------

const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const LIMITS = { singleBytes: 10 * 1024 * 1024, count: 10, totalBytes: 50 * 1024 * 1024 };
const ATTACHMENT_SUBDIR = "v1/objects";

function extFor(mime) {
  switch (mime) {
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    default: return "png";
  }
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name ?? ""));
  return m ? m[1].toLowerCase() : "";
}

function fileNameOf(attachmentId) {
  const s = String(attachmentId ?? "");
  const at = s.indexOf(":");
  return at >= 0 ? s.slice(at + 1) : s;
}

async function readAttachment(baseDir, hash) {
  const candidates = [
    join(baseDir, ATTACHMENT_SUBDIR, hash.slice(0, 2), hash),
    join(baseDir, hash),
    join(baseDir, "v1", hash),
  ];
  let lastError;
  for (const p of candidates) {
    try { return await readFile(p); } catch (error) { lastError = error; }
  }
  throw lastError ?? new Error("附件不存在");
}

/**
 * 从消息列表里挑出「本轮新带进来的图片」。
 *
 * 判据：从尾部往前找第一条尚未被 assistant 回复的带图用户消息。
 */
function takeNewImageBlocks(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m) continue;
    if (m.role === "assistant") return [];
    if (m.role !== "user") continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const images = blocks.filter((b) => b && b.type === "image");
    if (images.length > 0) return images;
  }
  return [];
}

/**
 * 把 DSH 消息里的图片块转成 OrcaTerm input.files 条目。
 *
 * @returns {Promise<{ files: Array<object>, skipped: Array<object> }>}
 */
export async function collectImageFiles(messages, { attachmentsDir, model } = {}) {
  const dir = attachmentsDir ?? join(homedir(), ".dsh", "attachments");
  const files = [];
  const skipped = [];
  let totalBytes = 0;
  const visionOk = supportsImages(model);
  const imageBlocks = takeNewImageBlocks(messages);

  for (const b of imageBlocks) {
    if (!visionOk) {
      skipped.push({ reason: `当前模型 ${model} 不支持图片识别，已忽略图片`, name: b.attachment?.name });
      continue;
    }
    const att = b.attachment;
    if (!att) { skipped.push({ reason: "没有 attachment" }); continue; }

    const mediaType = String(att.mediaType ?? "");
    if (!ALLOWED_MIME.has(mediaType)) {
      skipped.push({ reason: `不支持的图片格式 ${mediaType || "未知"}`, name: att.name });
      continue;
    }

    let buf;
    try {
      buf = await readAttachment(dir, fileNameOf(att.attachmentId));
    } catch (error) {
      skipped.push({ reason: `读取附件失败：${error?.message ?? error}`, name: att.name });
      continue;
    }

    if (buf.length > LIMITS.singleBytes) {
      skipped.push({ reason: `单张超过 10MB（实际 ${buf.length}）`, name: att.name });
      continue;
    }
    if (files.length >= LIMITS.count) {
      skipped.push({ reason: "图片数量超过 10 张", name: att.name });
      continue;
    }
    if (totalBytes + buf.length > LIMITS.totalBytes) {
      skipped.push({ reason: "总量超过 50MB", name: att.name });
      continue;
    }

    const base = String(att.name ?? "").replace(/\.[a-z0-9]+$/i, "") || "image";
    const wantExt = extFor(mediaType);
    const haveExt = extOf(att.name);
    const name = haveExt === wantExt || (wantExt === "jpg" && haveExt === "jpeg")
      ? `${base}.${haveExt || wantExt}`
      : `${base}.${wantExt}`;

    files.push({
      name,
      mimeType: mediaType,
      bytes: buf.toString("base64"),
      details: { acp: { type: "image", mimeType: mediaType } },
    });
    totalBytes += buf.length;
  }

  return { files, skipped };
}

export { ALLOWED_MIME, LIMITS };
