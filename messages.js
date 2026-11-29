/**
 * 消息侧处理：ACP 信封、历史裁剪、工具结果识别、图片附件。
 *
 * 协议参考：
 *   - opencode-orcaterm-auth（hg1048596-pixel）的 toUpstreamBody / ACP 信封
 *   - orcaterm-model-proxy（lyp0709，MIT）的 image-files.js / context-trim.js
 */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { offloadedImageText, projectOffloadedImages } from "@deepseek-ai/dsh-llm";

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
 * 提取 DSH 的系统/开发指令，交给适配器写入 emphasisPrompt。
 *
 * system / developer 消息不进入 ACP 对话信封，避免被当成用户历史；它们由适配器
 * 映射到 OrcaTerm 的系统位。显式 system 参数仍供独立调用方使用。
 *
 * @param {Array<object>} messages 消息列表。
 * @returns {string} 按原顺序合并的系统指令文本。
 */
export function systemInstructionOf(messages) {
  const lines = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role !== "system" && m?.role !== "developer") continue;
    const text = textOf(m).trim();
    if (!text) continue;
    lines.push(m.role === "developer" ? `【开发指令】\n${text}` : text);
  }
  return lines.join("\n\n");
}

/**
 * 把 DSH 消息列表转成 OrcaTerm 的 ACP 信封文本。
 *
 * @param {Array<object>} messages 消息列表。
 * @param {string} [system] 独立调用方的额外系统指令；DSH 适配器使用 emphasisPrompt。
 * @param {object} [options] 投影选项。
 * @param {(ref: object) => {readonlyPath: string} | undefined} [options.imageAccessResolver] 解析 offloaded 图片的只读路径。
 * @returns {string} JSON 字符串形式的 ACP 信封。
 */
/**
 * offloaded 图片投影文本缓存。
 *
 * 已核对 dsh-llm 上游实现（src/content.ts 的 imageIdentity 与 normalizedAccessText）：
 * 输出依赖 attachmentId、name、mediaType、width、height 与只读路径，不含序号等位置信息，
 * 因此同一图片无论出现几次都必须渲染成同一串，而任一维度变化都必须换文本。
 * 键用整体 JSON.stringify 成数组：既覆盖全部输入维度，也不会被字段内的分隔符伪造出碰撞。
 */
const IMAGE_TEXT_CACHE_MAX = 64;
const imageTextCache = new Map();

function offloadedImageTextCached(ref, access) {
  const key = JSON.stringify([
    String(ref?.attachmentId ?? ""),
    ref?.name ?? null,
    ref?.mediaType ?? null,
    ref?.width ?? null,
    ref?.height ?? null,
    access?.readonlyPath ?? null,
  ]);
  const hit = imageTextCache.get(key);
  if (hit !== undefined) return hit;
  const text = offloadedImageText(ref, access);
  imageTextCache.set(key, text);
  if (imageTextCache.size > IMAGE_TEXT_CACHE_MAX) {
    imageTextCache.delete(imageTextCache.keys().next().value);
  }
  return text;
}

export function toAcpEnvelope(messages, system, { imageAccessResolver } = {}) {
  const projectedMessages = projectOffloadedImages(messages || [], (ref) => {
    let access;
    try {
      access = imageAccessResolver?.(ref);
    } catch {
      access = undefined;
    }
    return offloadedImageTextCached(ref, access);
  });

  const lines = [];
  if (typeof system === "string" && system.trim()) {
    lines.push(`【系统指令】\n${system.trim()}`);
  }
  for (const m of projectedMessages) {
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

/** 已卸载图片 / 文件在上游被投影成句柄文本时的固定开销估算（前缀、路径、分隔符）。 */
const ATTACHMENT_HANDLE_OVERHEAD = 96;
/** 缺失字节信息时对单张图片的保守体积估算（base64 字符数）。 */
const UNKNOWN_IMAGE_CHARS = 64 * 1024;

/** 估算一个附件块的字符数。 */
function attachmentChars(block) {
  const attachment = block?.attachment;
  const name = typeof attachment?.name === "string" ? attachment.name.length : 0;
  if (block?.type === "image" && block.offloaded !== true) {
    const bytes = Number(attachment?.bytes);
    // 未卸载图片会以 base64 进入 input.files，字符数约为字节数的 4/3。
    const encoded = Number.isFinite(bytes) && bytes > 0 ? Math.ceil((bytes * 4) / 3) : UNKNOWN_IMAGE_CHARS;
    return encoded + name + ATTACHMENT_HANDLE_OVERHEAD;
  }
  // 已卸载图片与文件块都只发送句柄文本（名称、字节数、只读路径）。
  return name + ATTACHMENT_HANDLE_OVERHEAD;
}

/** 估算一条消息的字符数。 */
export function messageChars(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  let total = 0;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") total += b.text.length;
    else if (b.type === "reasoning" && typeof b.text === "string") total += b.text.length;
    else if (b.type === "tool-call") total += String(b.arguments ?? "").length + String(b.name ?? "").length;
    else if (b.type === "image" || b.type === "file") total += attachmentChars(b);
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
/**
 * 宿主注入的运行上下文消息：role 仍是 user，但 source.kind 不是生产者 'user'。
 *
 * dsh-time-context 等插件在 agent/pre-step 里把快照作为 decision.messages 追加，
 * 会排在工具结果之后；不做识别的话尾部扫描会在它们身上立即中断。
 */
function isInjectedContext(message) {
  if (message?.role !== "user") return false;
  const kind = message?.source?.kind;
  return typeof kind === "string" && kind !== "user";
}

export function findTrailingToolResults(messages) {
  if (!Array.isArray(messages)) return [];
  const results = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "tool") { results.unshift(m); continue; }
    // 跳过宿主注入的上下文快照继续向前找：工具结果才是本轮回灌的主体，
    // 上下文文本会随下一次注入补回。
    if (isInjectedContext(m)) continue;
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

function isContained(base, target) {
  const rel = relative(base, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function attachmentError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}

function sameFileIdentity(a, b) {
  if (!a || !b) return false;
  // 以 ino 为主判据：Windows 上路径型 lstat 的 dev 可能间歇性报 0（与句柄 stat 得到的
  // dev 对不上），会把同一个目录误判成「读取期间发生变化」。因此只在两端都有 dev 时
  // 才比较 dev；目录被真实替换仍会被 ino 变化或 realpath 复核拦住。
  if (a.ino !== b.ino) return false;
  if (a.dev && b.dev && a.dev !== b.dev) return false;
  return true;
}

async function readAttachment(baseDir, hash) {
  const id = String(hash ?? "");
  // 附件 ID 只能是目录内相对路径；同时识别 Windows / POSIX 两种分隔符。
  if (!id || id.includes("\0") || isAbsolute(id) || win32.isAbsolute(id) || id.split(/[\\/]/).includes("..")) {
    throw attachmentError("附件路径不合法：仅允许附件目录内的相对路径");
  }

  const base = resolve(baseDir);
  const candidates = [
    join(base, ATTACHMENT_SUBDIR, id.slice(0, 2), id),
    join(base, id),
    join(base, "v1", id),
  ];
  let baseHandle;
  let realBase;
  let baseInfo;
  try {
    realBase = await realpath(base);
    const flags = constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0);
    baseHandle = await open(realBase, flags);
    baseInfo = await baseHandle.stat();
    if (!baseInfo.isDirectory()) throw attachmentError("附件目录不是目录");
    const currentBase = await lstat(realBase);
    if (!currentBase.isDirectory() || !sameFileIdentity(currentBase, baseInfo)) {
      throw attachmentError("附件目录在读取期间发生变化");
    }
  } catch (error) {
    if (baseHandle) await baseHandle.close().catch(() => {});
    if (error?.publicMessage) throw error;
    throw attachmentError("附件目录不存在或无法读取");
  }

  try {
    for (const candidate of candidates) {
      try {
        const resolved = resolve(candidate);
        if (!isContained(base, resolved)) continue;
        // 符号链接/目录联接不能把读取目标引到附件目录外。
        const realCandidate = await realpath(resolved);
        if (!isContained(realBase, realCandidate)) continue;

        let handle;
        try {
          const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
          handle = await open(realCandidate, flags);
          const info = await handle.stat();
          if (!info.isFile()) throw attachmentError("附件不是普通文件");
          if (info.size > LIMITS.singleBytes) {
            throw attachmentError(`单张超过 10MB（实际 ${info.size}）`);
          }
          // 复核目录句柄身份；Node 没有 openat，这仍不能原子约束各中间路径组件。
          const currentBase = await lstat(realBase);
          if (!currentBase.isDirectory() || !sameFileIdentity(currentBase, baseInfo)) {
            throw attachmentError("附件目录在读取期间发生变化");
          }
          // 再核对文件句柄与路径身份，然后只从该句柄限量读取。
          const verifiedPath = await realpath(realCandidate);
          if (verifiedPath !== realCandidate || !isContained(realBase, verifiedPath)) {
            throw attachmentError("附件在读取期间发生变化");
          }
          const current = await lstat(realCandidate);
          if (!current.isFile() || !sameFileIdentity(current, info)) {
            throw attachmentError("附件在读取期间发生变化");
          }

          const capacity = Math.min(info.size + 1, LIMITS.singleBytes + 1);
          const buffer = Buffer.allocUnsafe(Math.max(1, capacity));
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          if (offset > LIMITS.singleBytes) {
            throw attachmentError(`单张超过 10MB（实际至少 ${offset}）`);
          }
          if (offset !== info.size) throw attachmentError("附件大小在读取期间发生变化");
          return buffer.subarray(0, offset);
        } finally {
          if (handle) await handle.close().catch(() => {});
        }
      } catch (error) {
        if (error?.publicMessage) throw error;
        if (error?.code === "ENOENT") continue;
        throw attachmentError("附件不存在或无法读取");
      }
    }
    throw attachmentError("附件不存在或不在附件目录内");
  } finally {
    await baseHandle.close().catch(() => {});
  }
}

function hasImageMagic(bytes, mediaType) {
  if (mediaType === "image/png") {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mediaType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mediaType === "image/gif") {
    const header = bytes.subarray(0, 6).toString("ascii");
    return header === "GIF87a" || header === "GIF89a";
  }
  if (mediaType === "image/webp") {
    return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP";
  }
  return false;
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
  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  const dir = attachmentsDir ?? join(envHome || join(homedir(), ".dsh"), "attachments");
  const files = [];
  const skipped = [];
  let totalBytes = 0;
  let readAttempts = 0;
  const visionOk = supportsImages(model);
  const imageBlocks = takeNewImageBlocks(messages);

  for (const b of imageBlocks) {
    // DSH 的 offloaded 标记属于图片块；这类图片只应发送占位文本，不能读取或上传。
    if (b.offloaded === true) {
      skipped.push({
        reason: "图片已被 DSH 标记为 offloaded，应按占位文本处理，不再读取或上传",
        name: b.attachment?.name,
      });
      continue;
    }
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

    // 读取预算按合格候选计，不按最终上传数计；坏图或总量超限也不能放大 open/read。
    if (readAttempts >= LIMITS.count) {
      skipped.push({ reason: "图片数量超过 10 张", name: att.name });
      continue;
    }
    readAttempts += 1;

    let buf;
    try {
      buf = await readAttachment(dir, fileNameOf(att.attachmentId));
    } catch (error) {
      skipped.push({ reason: `读取附件失败：${error?.publicMessage ?? "附件不存在或无法读取"}`, name: att.name });
      continue;
    }

    if (!hasImageMagic(buf, mediaType)) {
      skipped.push({ reason: "图片内容与声明格式不匹配", name: att.name });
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
