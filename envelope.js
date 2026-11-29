/**
 * OrcaTerm 回复信封的流式解析。
 *
 * 上游返回的 content 不是纯文本，而是极小的 JSON 信封碎片：
 *   - 正文：{"action":"completion","ph_1":"--","taskCompletion":"..."}
 *   - 工具：{"action":"review","ph_1":"--","tool":{...}}
 *   - 提问：{"action":"ask","question":"...","options":[...]}
 * 偶尔也会直接输出自然语言，或类 XML 的 DSML 调用块。
 *
 * 本模块在流式过程中区分这些形态：
 *   - 命中工具信封   → { type: "tool", name, args, tool }
 *   - 命中正文信封   → 逐块产出 { type: "text", text }
 *   - 自然语言       → 直通 { type: "text", text }
 *   - DSML 调用块    → 尽量解析成工具调用，解析失败就丢弃
 *
 * 逻辑参考 lyp0709/orcaterm-model-proxy（MIT）的 answer-stream.js / tool-stream.js，
 * 在其基础上做了简化与合并。
 */
import { ASK_USER_TOOL, TOOL_ENVELOPE_INVALID, TOOL_NOT_ALLOWED } from "./tool-prompt.js";

export const ENVELOPE_KEYS = [
  "taskCompletion",
  "task_completion",
  "finalAnswer",
  "final_answer",
  "answer",
  "content",
  "message",
  "text",
  "result",
  "reply",
  "action",
  "tool",
  "question",
  "ph_1",
];

const NON_ANSWER_KEYS = new Set(["action", "tool", "question", "ph_1"]);
const ANSWER_KEYS = ENVELOPE_KEYS.filter((key) => !NON_ANSWER_KEYS.has(key));
const ENVELOPE_START = new RegExp(`\\{\\s*"(?:${ENVELOPE_KEYS.join("|")})"`);

export function detectEnvelopeAt(text) {
  const src = String(text ?? "");
  const match = ENVELOPE_START.exec(src);
  if (!match) return -1;
  // 嵌套 metadata 里的同名任务字段不是信封起点；回到包含它的最外层对象。
  // 但只有真正以 `"key"` 开头的外层 `{` 才是 JSON 根：散文里未闭合的 `{`
  // （如“说明{”）不能劫持其后出现的真实信封，否则整段会被当成未完成对象，
  // 既拿不到答案，也会让纯文本缓冲无限期持有这枚括号。
  let depth = 0;
  let rootStart = -1;
  let rootJsonLike = false;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < match.index; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) {
        rootStart = i;
        let j = i + 1;
        while (j < src.length && /\s/.test(src[j])) j += 1;
        rootJsonLike = j >= src.length || src[j] === '"';
      }
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        rootStart = -1;
        rootJsonLike = false;
      }
    }
  }
  // 匹配本身落在未闭合字符串里时，它不是任何 JSON 对象的键起点；
  // 此时不要把更早的未闭合 `{` 当根，否则散文引号会把真实信封拖成残缺对象。
  return depth > 0 && rootStart >= 0 && rootJsonLike && !inString ? rootStart : match.index;
}

const PLAIN_GUARD = 16;
// plainBuffer 持有上限：json-like 未闭合 `{` 再多也不得让缓冲/扫描无界增长；
// 超限部分按既有旁白兜底先发，复杂度与内存均收敛。
const PLAIN_HOLD_MAX = 256 * 1024;
// 旁白转正文的阈值：信封外裸文本累计超过此长度仍无 completion 信封，判定为纯文本回答。
const NARRATIVE_LIMIT = 400;

// 哨兵围栏：正文之后可用三反引号加 review 单独标注一次信封。
// 围栏前的正文按普通文本直出，围栏体交给既有信封解析；普通代码块不受影响。
const FENCE_TICK = String.fromCharCode(96, 96, 96);
const FENCE_NL = String.fromCharCode(10);
const SENTINEL_FENCE_LANGS = new Set(["review"]);
// 围栏首行迟迟不换行时的持有上限，超限即放弃候选按正文兜底。
const SENTINEL_FENCE_MAX = 4096;

const DSML_START = /<[|｜\u01C0\u2223]{2}\s*DSML\s*[|｜\u01C0\u2223]{2}/i;

/**
 * 解码一个 JSON 字符串转义序列。
 *
 * @param {string} text 从反斜杠开始的内容。
 * @returns {{ value: string, length: number } | null} 不完整时返回 null。
 */
export function decodeEscape(text) {
  if (text.length < 2) return null;
  switch (text[1]) {
    case '"': return { value: '"', length: 2 };
    case "\\": return { value: "\\", length: 2 };
    case "/": return { value: "/", length: 2 };
    case "b": return { value: "\b", length: 2 };
    case "f": return { value: "\f", length: 2 };
    case "n": return { value: "\n", length: 2 };
    case "r": return { value: "\r", length: 2 };
    case "t": return { value: "\t", length: 2 };
    case "u": {
      if (text.length < 6) return null;
      const hex = text.slice(2, 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      return { value: String.fromCharCode(parseInt(hex, 16)), length: 6 };
    }
    default:
      return { value: text.slice(0, 2), length: 2 };
  }
}

/** 找到 `"key": "值"` 中值内容的起始下标。 */
export function findStringValueStart(text, key) {
  const re = new RegExp(`"${key}"\\s*:\\s*"`);
  const m = re.exec(text);
  if (!m) return -1;
  return m.index + m[0].length;
}

function findRootStringValueStart(text, key, rootStart = 0) {
  const src = String(text ?? "");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = Math.max(0, rootStart); i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      escaped = false;
      while (i < src.length) {
        if (escaped) escaped = false;
        else if (src[i] === "\\") escaped = true;
        else if (src[i] === '"') break;
        i += 1;
      }
      if (depth === 1 && src.slice(start + 1, i) === key) {
        let j = i + 1;
        while (/\s/.test(src[j] ?? "")) j += 1;
        if (src[j] !== ":") continue;
        j += 1;
        while (/\s/.test(src[j] ?? "")) j += 1;
        if (src[j] === '"') return j + 1;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return -1;
}

/** 找到 `"tool": {` 中 `{` 的下标。 */
export function findToolObjectStart(text) {
  const re = /"tool"\s*:\s*\{/g;
  const m = re.exec(text);
  if (!m) return -1;
  return m.index + m[0].length - 1;
}

/** 从 `{` 开始做花括号配对，跳过字符串字面量里的花括号。 */
export function matchBraces(text, start) {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { raw: text.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

/**
 * 增量花括号配对状态。
 *
 * raw 只追加时复用已扫描到的位置与字符串/深度状态，把「每帧对整个 raw 重跑
 * matchBraces」的 O(n²) 降为均摊 O(n)。ver 在 raw 被整体替换时递增，用于失效缓存。
 */
function createBraceScanner() {
  return { ver: -1, start: -1, pos: 0, depth: 0, inString: false, escaped: false, end: -1, done: false };
}

function scanBraces(scanner, text, start, ver) {
  if (scanner.done && scanner.ver === ver && scanner.start === start) {
    return scanner.end >= 0 ? { raw: text.slice(start, scanner.end), end: scanner.end } : null;
  }
  if (scanner.ver !== ver || scanner.start !== start || scanner.pos < start) {
    scanner.ver = ver;
    scanner.start = start;
    scanner.pos = start;
    scanner.depth = 0;
    scanner.inString = false;
    scanner.escaped = false;
    scanner.end = -1;
    scanner.done = false;
  }
  if (text[start] !== "{") {
    scanner.done = true;
    scanner.end = -1;
    return null;
  }
  let closedAt = -1;
  for (let i = scanner.pos; i < text.length; i += 1) {
    const ch = text[i];
    if (scanner.inString) {
      if (scanner.escaped) scanner.escaped = false;
      else if (ch === "\\") scanner.escaped = true;
      else if (ch === '"') scanner.inString = false;
      continue;
    }
    if (ch === '"') scanner.inString = true;
    else if (ch === "{") scanner.depth += 1;
    else if (ch === "}") {
      scanner.depth -= 1;
      if (scanner.depth === 0) {
        closedAt = i + 1;
        break;
      }
    }
  }
  scanner.pos = closedAt >= 0 ? closedAt : text.length;
  if (closedAt >= 0) {
    scanner.done = true;
    scanner.end = closedAt;
    return { raw: text.slice(start, closedAt), end: closedAt };
  }
  return null;
}

/**
 * 增量定位根对象里 `"key": "` 的值起点（等价于一次性的 findRootStringValueStart）。
 * 只在根深度 1 的字符串键上匹配，跨分片保存词法状态，避免每帧从头扫描。
 */
function createRootFieldScanner(key) {
  return {
    key,
    ver: -1,
    start: -1,
    pos: 0,
    depth: 0,
    inString: false,
    escaped: false,
    token: "",
    tokenDepth: 0,
    tokenBad: false,
    mode: "scan", // scan | afterKey | afterColon
    done: false,
    result: -1,
  };
}

function scanRootField(scanner, text, start, ver) {
  const key = scanner.key;
  if (scanner.done) return scanner.result;
  if (scanner.ver !== ver || scanner.start !== start || scanner.pos < start) {
    scanner.ver = ver;
    scanner.start = start;
    scanner.pos = start;
    scanner.depth = 0;
    scanner.inString = false;
    scanner.escaped = false;
    scanner.token = "";
    scanner.tokenDepth = 0;
    scanner.tokenBad = false;
    scanner.mode = "scan";
    scanner.done = false;
    scanner.result = -1;
  }
  const maxToken = key.length;
  for (let i = scanner.pos; i < text.length; i += 1) {
    const ch = text[i];
    if (scanner.mode === "afterKey") {
      if (/\s/.test(ch)) continue;
      if (ch === ":") {
        scanner.mode = "afterColon";
        continue;
      }
      scanner.mode = "scan"; // 不是键，回到普通扫描并处理当前字符
    } else if (scanner.mode === "afterColon") {
      if (/\s/.test(ch)) continue;
      if (ch === '"') {
        scanner.done = true;
        scanner.result = i + 1;
        scanner.pos = i + 1;
        return scanner.result;
      }
      scanner.mode = "scan"; // 值不是字符串，回到普通扫描并处理当前字符
    }
    if (scanner.inString) {
      if (scanner.escaped) {
        scanner.escaped = false;
        scanner.tokenBad = true;
      } else if (ch === "\\") {
        scanner.escaped = true;
        scanner.tokenBad = true;
      } else if (ch === '"') {
        scanner.inString = false;
        if (scanner.tokenDepth === 1 && !scanner.tokenBad && scanner.token === key) {
          scanner.mode = "afterKey";
        }
        scanner.token = "";
        scanner.tokenBad = false;
      } else if (!scanner.tokenBad && scanner.token.length <= maxToken) {
        scanner.token += ch;
        if (scanner.token.length > maxToken) scanner.tokenBad = true;
      }
      continue;
    }
    if (ch === '"') {
      scanner.inString = true;
      scanner.tokenDepth = scanner.depth;
      scanner.token = "";
      scanner.tokenBad = false;
      scanner.escaped = false;
    } else if (ch === "{") {
      scanner.depth += 1;
    } else if (ch === "}") {
      scanner.depth -= 1;
      if (scanner.depth <= 0) {
        scanner.done = true;
        scanner.result = -1;
        scanner.pos = i + 1;
        return -1;
      }
    }
  }
  scanner.pos = text.length;
  return -1;
}

/** 从工具对象里取出工具名与参数。 */
export function readTool(toolObj) {
  if (!toolObj || typeof toolObj !== "object") return null;
  const name = typeof toolObj.name === "string" ? toolObj.name : "";
  if (!name) return null;
  const args = toolObj.args && typeof toolObj.args === "object" && !Array.isArray(toolObj.args) ? toolObj.args : {};
  return { name, args };
}

/** 判断文本里是否出现 DSML 调用标记。 */
export function hasDsml(text) {
  return DSML_START.test(String(text ?? ""));
}

/** 从 DSML 块里尽力解析出工具名与参数。 */
export function parseDsmlCall(text) {
  const src = String(text ?? "");
  const nameMatch = src.match(/invoke\s+name\s*=\s*["']([^"']+)["']/i);
  if (!nameMatch) return null;
  const name = nameMatch[1].trim();
  if (!name) return null;
  const closed = /<\/[|｜\u01C0\u2223]{2}\s*DSML\s*[|｜\u01C0\u2223]{2}\s*invoke\s*>/i.test(src);
  if (!closed) return null;
  const args = {};
  const re = /parameter\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/[|｜\u01C0\u2223]{2}\s*DSML\s*[|｜\u01C0\u2223]{2}\s*parameter>/gi;
  let m;
  while ((m = re.exec(src))) {
    const key = m[1].trim();
    if (!key) continue;
    const raw = m[2].trim();
    try { args[key] = JSON.parse(raw); } catch { args[key] = raw; }
  }
  return { name, args };
}

function isDsmlBar(ch) {
  return ch === "|" || ch === "｜" || ch === "\u01C0" || ch === "\u2223";
}

const ENVELOPE_KEY_MAX = Math.max(...ENVELOPE_KEYS.map((key) => key.length));

/** `{` 之后按 `\s*"key"` 增量确认信封键；返回 pending / done / fail。 */
function feedEnvelopeKeyCandidate(cand, ch) {
  if (cand.stage === "ws") {
    if (/\s/.test(ch)) return "pending";
    if (ch !== '"') return "fail";
    cand.stage = "key";
    cand.text = "";
    return "pending";
  }
  if (ch === '"') return ENVELOPE_KEYS.includes(cand.text) ? "done" : "fail";
  cand.text += ch;
  if (cand.text.length > ENVELOPE_KEY_MAX) return "fail";
  return "pending";
}

/** `<` 之后按 `<|| \s* DSML \s* ||` 增量确认 DSML_START；返回 pending / done / fail。 */
function feedDsmlStartCandidate(cand, ch) {
  if (cand.stage === 0 || cand.stage === 1) {
    if (!isDsmlBar(ch)) return "fail";
    cand.stage += 1;
    return "pending";
  }
  if (cand.stage === 2) {
    if (/\s/.test(ch)) return "pending";
    cand.stage = 3;
    cand.text = "";
  }
  if (cand.stage === 3) {
    const expected = "dsml"[cand.text.length];
    if (ch.toLowerCase() !== expected) return "fail";
    cand.text += expected;
    if (cand.text.length === 4) cand.stage = 4;
    return "pending";
  }
  if (cand.stage === 4) {
    if (/\s/.test(ch)) return "pending";
    if (!isDsmlBar(ch)) return "fail";
    cand.stage = 5;
    return "pending";
  }
  if (!isDsmlBar(ch)) return "fail";
  cand.stage = 6;
  return "done";
}

function isWordChar(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")
    || (ch >= "0" && ch <= "9") || ch === "_";
}

/**
 * 哨兵围栏候选：在反引号之后增量确认语言标识。
 * 三连反引号后逐字符扫描，匹配 SENTINEL_FENCE_LANGS 中的语言标识。
 * 确认后记录围栏体起始位置，后续由 feedPlain 的哨兵围栏循环处理。
 *
 * @param {{ pos: number, stage: number, text: string, body: number }} cand
 * @param {string} buf 当前扫描缓冲区
 * @param {number} i 当前字符在 buf 中的索引
 * @returns {"pending" | "done" | "fail"}
 */
function feedSentinelCandidate(cand, buf, i) {
  const ch = buf[i];
  if (cand.stage === 0) {
    if (ch === "\n") {
      const lang = cand.text.trim().toLowerCase();
      if (SENTINEL_FENCE_LANGS.has(lang)) {
        cand.body = i;
        cand.stage = 1;
        return "done";
      }
      return "fail";
    }
    if (cand.text.length >= SENTINEL_FENCE_MAX) return "fail";
    cand.text += ch;
    return "pending";
  }
  return "pending";
}

/**
 * 在 src[i] === "<" 处尝试读取一个 DSML 开/闭标签 token。
 *
 * 起始侧：`<|| [DSML ||] calls|invoke>`，名字后要求词边界（与原正则 `\b` 一致）。
 * 闭合侧：`</|| [DSML ||] calls|invoke>`，名字后允许空白再到 `>`。
 * 两侧竖线类字符、DSML 关键字与大小写均与原正则的 `/i` 语义保持一致。
 *
 * @returns {{ closing: boolean, name: "calls" | "invoke", start: number, end: number } | null}
 */
function readDsmlToken(src, i) {
  const n = src.length;
  let j = i + 1;
  const closing = src[j] === "/";
  if (closing) j += 1;
  if (j + 1 >= n || !isDsmlBar(src[j]) || !isDsmlBar(src[j + 1])) return null;
  j += 2;
  while (j < n && /\s/.test(src[j])) j += 1;
  if (src.slice(j, j + 4).toLowerCase() === "dsml") {
    let k = j + 4;
    while (k < n && /\s/.test(src[k])) k += 1;
    if (k + 1 < n && isDsmlBar(src[k]) && isDsmlBar(src[k + 1])) {
      j = k + 2;
      while (j < n && /\s/.test(src[j])) j += 1;
    }
  }
  let name = "";
  if (src.slice(j, j + 5).toLowerCase() === "calls") name = "calls";
  else if (src.slice(j, j + 6).toLowerCase() === "invoke") name = "invoke";
  if (!name) return null;
  j += name.length;
  if (j < n && isWordChar(src[j])) return null;
  if (closing) {
    while (j < n && /\s/.test(src[j])) j += 1;
    if (src[j] !== ">") return null;
    return { closing: true, name, start: i, end: j + 1 };
  }
  return { closing: false, name, start: i, end: j };
}

/**
 * 清掉文本里的 DSML 调用块。
 *
 * 单遍扫描找出开/闭标签 token，用栈按同名配对（calls↔calls、invoke↔invoke），
 * 只删除平衡同名配对覆盖的区间；未闭合或错配的标签原样保留。
 * 不回溯、无嵌套通配扫描，时间复杂度 O(n)。
 */
function stripDsml(text) {
  const src = String(text ?? "");
  const stack = [];
  // 已完成且互不包含的删除区间，按 start 递增；被更大配对覆盖的区间在入栈时弹出。
  const cuts = [];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== "<") continue;
    const token = readDsmlToken(src, i);
    if (!token) continue;
    if (!token.closing) {
      stack.push(token);
      continue;
    }
    const top = stack.length ? stack[stack.length - 1] : null;
    // 错配的闭合标签不改变栈：它作为普通文本保留，由外侧同名配对自行覆盖。
    if (!top || top.name !== token.name) continue;
    stack.pop();
    while (cuts.length && cuts[cuts.length - 1].start >= top.start) cuts.pop();
    cuts.push({ start: top.start, end: token.end });
  }
  if (cuts.length === 0) return src;
  const parts = [];
  let prev = 0;
  for (const cut of cuts) {
    if (cut.start > prev) parts.push(src.slice(prev, cut.start));
    prev = Math.max(prev, cut.end);
  }
  if (prev < src.length) parts.push(src.slice(prev));
  return parts.join("");
}

/** 无法识别为信封时，只剥协议标记，不丢已收到的正文。 */
function cleanFallbackText(text) {
  const src = String(text ?? "")
    .replace(/^\s*```(?:json)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "");
  return stripDsml(src);
}

/** 文本是否仍是协议信封形状（裸 JSON 而不是回答正文）。 */
export function isProtocolEnvelopeText(text) {
  const t = String(text ?? "").trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return false;
  // 必须是闭合的 JSON 对象：散文 + 半截括号不属于协议原文，仍按普通文本展示。
  if (!t.endsWith("}") && !t.endsWith("]")) return false;
  // 只认带 action 的真正协议信封，避免把用户索要的 JSON 示例当成信封丢弃。
  return /"action"\s*:\s*"(?:completion|ask|review)"/.test(t);
}

/**
 * 宽松读取一个 JSON 字符串值。
 *
 * 与严格 parse 的差别只有一处：非法转义（如 Windows 路径里的 \U、\s）保留反斜杠与后续
 * 字符，既不让路径失真，也不因为一个坏转义丢掉整段答案；其余转义仍按 JSON 语义解码。
 */
function readLenientJsonString(src, start) {
  if (src[start] !== '"') return null;
  let i = start + 1;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') return { text: out, end: i + 1 };
    if (ch !== "\\") { out += ch; i += 1; continue; }
    const next = src[i + 1];
    if (next === undefined) return { text: out, end: src.length };
    if (next === "u") {
      const hex = src.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      out += "\\u";
      i += 2;
      continue;
    }
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === '"') out += '"';
    else if (next === "\\") out += "\\";
    else if (next === "/") out += "/";
    else out += "\\" + next;
    i += 2;
  }
  return { text: out, end: src.length };
}

/**
 * 从「形状像 completion 信封、但严格 JSON.parse 失败」的文本里打捞正文。
 *
 * 只处理 completion：工具信封（review）一律不打捞，因为补全后的参数可能本身就是被截断
 * 的内容，放行会造成静默的数据损坏。
 *
 * @param {string} text 原始文本（可含 ```json 围栏）。
 * @returns {string | null} 打捞到的正文；不是 completion 信封或无正文时返回 null。
 */
function salvageCompletionText(text) {
  let src = String(text ?? "").trim();
  if (!src) return null;
  if (src.startsWith("```")) {
    const nl = src.indexOf("\n");
    if (nl < 0) return null;
    src = src.slice(nl + 1).trim();
    if (src.endsWith("```")) src = src.slice(0, -3).trim();
  }
  const braceAt = src.indexOf("{");
  if (braceAt < 0) return null;
  const body = src.slice(braceAt);
  if (/"action"\s*:\s*"review"/.test(body) || /"tool"\s*:/.test(body)) return null;
  const actionMatch = /"action"\s*:\s*"([^"]*)"/.exec(body);
  if (actionMatch && actionMatch[1] !== "completion") return null;
  const keyMatch = /"taskCompletion"\s*:\s*"/.exec(body);
  if (!keyMatch) return null;
  const valueAt = keyMatch.index + keyMatch[0].length - 1;
  const read = readLenientJsonString(body, valueAt);
  if (!read || !read.text.trim()) return null;
  return read.text;
}

/** 根 JSON 尚未闭合，但已能识别为结构化信封。 */
function isIncompleteEnvelope(text) {
  let src = String(text ?? "").trimStart();
  if (src.startsWith("```")) {
    const nl = src.indexOf("\n");
    if (nl >= 0) src = src.slice(nl + 1).trimStart();
  }
  const braceAt = src.indexOf("{");
  if (braceAt < 0 || matchBraces(src, braceAt)) return false;
  const body = src.slice(braceAt);
  return /"action"\s*:\s*"(?:completion|ask|review)"/.test(body)
    || /"(?:taskCompletion|question|tool)"\s*:/.test(body);
}

/**
 * 截断只差少量根级闭括号时的挽救：补齐后若仍是合法 completion，返回其正文。
 *
 * 只挽救 taskCompletion 文本答案，且调用方必须保证「一个字都还没发给用户」，
 * 否则补全会造成重复输出。工具调用一律不挽救：语法补全后的参数可能本身就是被
 * 截断的内容（例如写文件只写了一半），放行会造成静默的数据损坏。
 *
 * @param {string} text 收尾时仍未闭合的原始文本。
 * @returns {string | null} 可交付的答案正文；无法安全挽救时返回 null。
 */
function rescueCompletionTail(text) {
  let src = String(text ?? "").trimStart();
  if (src.startsWith("```")) {
    const nl = src.indexOf("\n");
    if (nl >= 0) src = src.slice(nl + 1).trimStart();
  }
  const braceAt = src.indexOf("{");
  if (braceAt < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceAt; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
  }
  // 停在字符串字面量内部：补引号会改变语义，直接放弃挽救。
  if (inString || depth <= 0 || depth > 3) return null;
  let parsed;
  try {
    parsed = JSON.parse(src.slice(braceAt) + "}".repeat(depth));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.action && parsed.action !== "completion") return null;
  const answer = parsed.taskCompletion;
  return typeof answer === "string" && answer.trim() ? answer : null;
}

/**
 * 创建一个增量正文提取器。
 *
 * 用法：反复 feed(片段)，把返回的文本立即 yield 出去；结束时调用 flush()。
 *
 * @param {{ insideValue?: boolean }} [options]
 *   insideValue=true 表示调用方已确认片段位于目标字符串值内部，跳过嗅探与定位。
 */
export function createAnswerStreamer({ insideValue = false } = {}) {
  let raw = "";
  let buf = "";
  let phase = insideValue ? "stream" : "sniff";
  let plain = false;
  let emitted = "";
  // 闭合引号之后残留的字节（通常是信封的结构尾巴），由调用方决定是否使用。
  let restAfterClosed = "";

  function decodeBuf() {
    let out = "";
    let i = 0;
    for (; i < buf.length; i += 1) {
      const ch = buf[i];
      if (ch === '"') {
        emitted += out;
        restAfterClosed = buf.slice(i + 1);
        buf = "";
        phase = "done";
        return out;
      }
      if (ch === "\\") {
        const decoded = decodeEscape(buf.slice(i));
        if (!decoded) break; // 转义不完整，等下一片
        out += decoded.value;
        i += decoded.length - 1;
        continue;
      }
      out += ch;
    }
    emitted += out;
    buf = buf.slice(i);
    return out;
  }

  function feed(piece) {
    if (plain) return { type: "answer", text: piece };
    if (phase === "done") return null;

    if (phase === "stream") {
      buf += piece;
      const out = decodeBuf();
      return out ? { type: "answer", text: out } : null;
    }

    raw += piece;

    if (phase === "sniff") {
      let t = raw.trimStart();
      if (!t) return null;
      if (t.startsWith("```")) {
        const nl = t.indexOf("\n");
        if (nl < 0) return null;
        t = t.slice(nl + 1).trimStart();
        if (!t) { raw = t; return null; }
      }
      if (!(t.startsWith("{") || t.startsWith("["))) {
        plain = true;
        raw = "";
        return { type: "answer", text: piece };
      }
      raw = t;
      phase = "seek";
    }

    if (phase === "seek") {
      let at = -1;
      for (const key of ANSWER_KEYS) {
        at = findStringValueStart(raw, key);
        if (at >= 0) break;
      }
      if (at < 0) return null;
      buf = raw.slice(at);
      raw = "";
      phase = "stream";
      const out = decodeBuf();
      return out ? { type: "answer", text: out } : null;
    }

    return null;
  }

  function flush() {
    if (plain) return { text: "", fallback: false };
    if (emitted.length > 0) return { text: "", fallback: false };
    return { text: raw, fallback: true };
  }

  return {
    feed,
    flush,
    // 闭合引号后残留的字节（信封结构尾巴）只允许被取走一次。
    takeRest() {
      const rest = restAfterClosed;
      restAfterClosed = "";
      return rest;
    },
    get emitted() { return emitted; },
    get finished() { return phase === "done" || plain; },
  };
}

/**
 * 创建信封流解析器。
 *
 * @param {{ allowedTools?: Set<string> }} [options]
 *   allowedTools：undefined 表示不限制，空 Set 表示禁止所有工具；
 * @returns {{
 *   feed: (piece: string) => ({ type: "tool" | "text" | "narrative", [k: string]: unknown } | null),
 *   flush: () => { text: string, fallback: boolean, resolved?: boolean, incomplete?: boolean },
 *   tool: { name: string, args: object, tool: object } | null,
 *   isPlain: boolean,
 * }}
 */
export function createEnvelopeStreamer({ allowedTools } = {}) {
  let raw = "";
  // raw 被整体替换（清空/切片/去围栏）时递增，令增量扫描器失效；纯追加不递增。
  let rawVer = 0;
  const gateBrace = createBraceScanner();
  const answerBrace = createBraceScanner();
  let fieldScan = null;
  let plainBuffer = "";
  let phase = "sniff";
  let answer = null;
  let toolResult = null;
  // 被白名单/信封校验拦下的调用留档：{ code, reason, name, namespace, source }，仅用于回灌回执。
  let blockedInfo = null;
  // 说明：信封已改为按工具名直连解析，不再有旧格式/序号的兼容分支。
  let plain = false;
  let plainEmitted = 0;
  // 同一帧可能产生多个输出（如源叙述 + 已提取正文），用队列保持交付顺序。
  let pendingOut = [];
  let residual = null;
  let pendingResidual = "";
  // 旁白（信封外的裸文本/散文）累计：默认走 reasoning 通道，不计入正文。
  let narrBuf = "";
  // 已判定为纯文本回答：此后所有裸文本直接进正文，不再当旁白。
  let narrConverted = false;
  // 是否真的出现过信封内的答案文本（空 taskCompletion 不算）。
  let answerSeen = false;
  // completion 的答案可能先于根 JSON 闭合；单独跟踪外层结构。
  let answerRootStart = -1;
  let answerRootClosed = false;
  // plainBuffer 的增量扫描状态：跨分片保存未闭合 `{` 栈，
  // 既避免每个分片从头重扫，也避免散文里的未闭合 `{` 被无限期持有。
  // 栈元素 { pos, json, pending }：json 表示 `{` 后（跳过空白）是否紧跟 `"`；
  // pending 表示该判定还要等下一个非空白字符。
  let pScanPos = 0;
  let pBase = 0; // 当前 plainBuffer 起点对应的原始下标；栈内 pos 均为该坐标系
  let pBraceStack = [];
  let pBraceHead = 0;
  let pInString = false;
  let pEscaped = false;
  let pLastAngle = -1; // 同样以 pBase 坐标记录
  // 增量信封候选：pEnvStarts 按绝对坐标（pBase 坐标系）保存已确认的信封起点，
  // 队首是最先出现者；消费后出队，避免「最早候选被切掉后，后续候选丢失」。
  let pEnvStarts = [];
  let pEnvHead = 0;
  let pEnvCand = null;
  // 增量 DSML_START 候选：同样用队列保存多个已确认起点。
  let pDsmlAts = [];
  let pDsmlHead = 0;
  let pDsmlCand = null;
  let pSentinelCand = null;
  let pSentinelBody = -1;
  // 增量哨兵围栏候选：记录每个围栏起点的绝对坐标，语言标识由 feedPlain 判定。
  let pFenceAts = [];
  let pFenceHead = 0;
  // 已确认哨兵围栏并交给 gate 后置真：残余链据此剥掉围栏闭合符。
  let sentinelActive = false;
  let sentinelLead = "";
  // 哨兵围栏候选：在扫描阶段提前检测

  function resetPlainScan() {
    pScanPos = 0;
    pBase = 0;
    pBraceStack = [];
    pBraceHead = 0;
    pInString = false;
    pEscaped = false;
    pLastAngle = -1;
    pEnvStarts = [];
    pEnvHead = 0;
    pEnvCand = null;
    pDsmlAts = [];
    pDsmlHead = 0;
    pDsmlCand = null;
    pFenceAts = [];
    pFenceHead = 0;
    pSentinelCand = null;
    pSentinelBody = -1;
  }

  /** 裁掉 < pBase 的已确认候选并偶尔压缩队列。 */
  function shiftCandidates() {
    while (pEnvHead < pEnvStarts.length && pEnvStarts[pEnvHead] < pBase) pEnvHead += 1;
    if (pEnvHead > 4096 && pEnvHead * 2 >= pEnvStarts.length) {
      pEnvStarts = pEnvStarts.slice(pEnvHead);
      pEnvHead = 0;
    }
    while (pDsmlHead < pDsmlAts.length && pDsmlAts[pDsmlHead] < pBase) pDsmlHead += 1;
    if (pDsmlHead > 4096 && pDsmlHead * 2 >= pDsmlAts.length) {
      pDsmlAts = pDsmlAts.slice(pDsmlHead);
      pDsmlHead = 0;
    }
    while (pFenceHead < pFenceAts.length && pFenceAts[pFenceHead] < pBase) pFenceHead += 1;
    if (pFenceHead > 4096 && pFenceHead * 2 >= pFenceAts.length) {
      pFenceAts = pFenceAts.slice(pFenceHead);
      pFenceHead = 0;
    }
  }

  /**
   * 裁掉 plainBuffer 前 cut 个字符：只需移动基址并弹出被丢弃的未闭合 `{`。
   * 剩余括号深度与最外层未闭合位置自动保持正确，均摊 O(1)。
   */
  function shiftPlainScan(cut) {
    if (cut <= 0) return;
    pBase += cut;
    pScanPos = Math.max(0, pScanPos - cut);
    while (pBraceHead < pBraceStack.length && pBraceStack[pBraceHead].pos < pBase) pBraceHead += 1;
    if (pBraceHead > 4096 && pBraceHead * 2 >= pBraceStack.length) {
      pBraceStack = pBraceStack.slice(pBraceHead);
      pBraceHead = 0;
    }
    if (pLastAngle < pBase) pLastAngle = -1;
    if (pEnvCand && pEnvCand.pos < pBase) pEnvCand = null;
    if (pDsmlCand && pDsmlCand.pos < pBase) pDsmlCand = null;
    if (pSentinelCand && pSentinelCand.pos < pBase) pSentinelCand = null;
    if (pSentinelBody >= 0 && pSentinelBody < pBase) pSentinelBody = -1;
    shiftCandidates();
  }

  /** 当前缓冲里最外层未闭合 `{`（返回原始下标，需减去 pBase）。 */
  function firstOpenBrace() {
    return pBraceHead < pBraceStack.length ? pBraceStack[pBraceHead] : null;
  }

  /** raw 整体替换：递增版本号，令所有增量扫描器失效。 */
  function replaceRaw(value) {
    raw = value;
    rawVer += 1;
  }

  function clearRaw() {
    raw = "";
    rawVer += 1;
  }

  /** 把输出排到队列头部：调用方随后会立即返回更早的那个输出。 */
  function stageFront(out) {
    if (out) pendingOut.unshift(out);
  }

  /**
   * 增量扫描 plainBuffer 的新增部分；每个字符至多被分类一次。
   * 只有 `{` 后（跳过空白）紧跟 `"` 的最外层未闭合括号才被视为潜在 JSON 根；
   * 散文括号（如“说明{”）不阻塞裁剪，也不会把后面的真实信封拖成未完成对象。
   */
  function scanPlainBuffer() {
    const buf = plainBuffer;
    let i = pScanPos;
    while (i < buf.length) {
      const ch = buf[i];
      // 两个候选状态机与括号/字符串状态相互独立，均按原始字符流推进。
      if (pEnvCand) {
        const st = feedEnvelopeKeyCandidate(pEnvCand, ch);
        if (st === "done") {
          pEnvStarts.push(pEnvCand.root);
          pEnvCand = null;
        } else if (st === "fail") {
          pEnvCand = null;
        }
      }
      if (pDsmlCand) {
        const st = feedDsmlStartCandidate(pDsmlCand, ch);
        if (st === "done") {
          pDsmlAts.push(pDsmlCand.pos);
          pDsmlCand = null;
        } else if (st === "fail") {
          pDsmlCand = null;
        }
      }
      if (pSentinelCand) {
        const st = feedSentinelCandidate(pSentinelCand, buf, i);
        if (st === "done") {
          pSentinelBody = pSentinelCand.body;
          pSentinelCand = null;
        } else if (st === "fail") {
          pSentinelCand = null;
        }
      }
      const outer = pBraceHead < pBraceStack.length ? pBraceStack[pBraceHead] : null;
      if (outer?.pending && !pInString && !/\s/.test(ch)) {
        outer.json = ch === '"';
        outer.pending = false;
      }
      if (pInString) {
        if (pEscaped) pEscaped = false;
        else if (ch === "\\") pEscaped = true;
        else if (ch === '"') pInString = false;
        i += 1;
        continue;
      }
      if (ch === '"') {
        pInString = true;
      } else if (ch === "`") {
        // 反引号可能被分片切开：凑满三连才登记起点，同一位置不重复登记。
        const tickStart = pBase + i - 2;
        if (i >= 2 && buf.slice(i - 2, i + 1) === FENCE_TICK && pFenceAts[pFenceAts.length - 1] !== tickStart) {
          pFenceAts.push(tickStart);
          // 哨兵候选：三连反引号后立即开始扫描语言标识，提前判定是否为 review/json 围栏。
          if (!pSentinelCand) {
            pSentinelCand = { pos: pBase + i, stage: 0, text: "", body: -1 };
          }
        }
      } else if (ch === "{") {
        let j = i + 1;
        while (j < buf.length && /\s/.test(buf[j])) j += 1;
        pBraceStack.push({
          pos: pBase + i,
          json: j >= buf.length ? true : buf[j] === '"',
          pending: j >= buf.length,
        });
        // 新 `{` 取代未确认的旧候选；根取「本字符之前」的最外层未闭合 JSON 括号。
        pEnvCand = {
          pos: pBase + i,
          root: !pInString && outer && outer.json ? outer.pos : pBase + i,
          stage: "ws",
          text: "",
        };
      } else if (ch === "}") {
        if (pBraceHead < pBraceStack.length) pBraceStack.pop();
      } else if (ch === "<") {
        pLastAngle = pBase + i;
        // DSML_START 不含 `<`，旧候选不可能再跨越新 `<` 成功。
        pDsmlCand = { pos: pBase + i, stage: 0, text: "" };
      }
      i += 1;
    }
    pScanPos = buf.length;
  }

  function toolAllowed(name) {
    return allowedTools === undefined || allowedTools.has(name);
  }

  /**
   * 提问工具门控：必须是宿主显式声明的白名单里确有 ask_user_question。
   *
   * 与 toolAllowed 的区别是不把「未提供白名单」当成放行：那种情况无法判断宿主
   * 是否装配了该工具，贸然改投工具通道会产生一次注定被拒的调用，不如退回编号文本。
   */
  function askToolAllowed() {
    return Boolean(allowedTools && typeof allowedTools.has === "function" && allowedTools.has(ASK_USER_TOOL));
  }

  /**
   * 解析信封里的 tool 字段，并统一执行白名单校验。
   *
   * 信封直接写工具名（tool.name），这里只做名字解析与白名单校验；
   * 名字写错或不在清单内时留档原因，由上层回灌全部合法工具名。
   */
  function resolveTool(toolObj) {
    const resolved = resolveByName(toolObj);
    if (!resolved.ok) return resolved;
    if (resolved.name && !toolAllowed(resolved.name)) {
      return {
        ok: false,
        code: TOOL_NOT_ALLOWED,
        reason: `工具 \`${resolved.name}\` 不在本会话可用工具清单内，工具调用已被拦截。`,
        name: resolved.name,
      };
    }
    return resolved;
  }

  /** 只按工具名解析，白名单在 resolveTool 里统一校验。 */
  function resolveByName(toolObj) {
    const parsed = readTool(toolObj);
    if (!parsed) {
      return {
        ok: false,
        code: TOOL_ENVELOPE_INVALID,
        reason: 'review 信封里的 tool 字段缺少工具名 name，正确形态是 {"tool":{"name":"<工具名>","args":{...}}}。',
        name: "",
      };
    }
    return { ok: true, name: parsed.name, args: parsed.args, tool: null };
  }

  /**
   * 记录一次「工具调用被拦截」。拦截本身保持原有对外行为（不产出 tool、按 fallback 保留展示文本），
   * 但把拦截原因结构化留档，供 adapter 层组装回灌给模型的纠正回执（见 tool-receipt.js）。
   */
  function noteBlocked(info) {
    if (blockedInfo) return; // 一轮只回执第一处拦截，避免多份原因互相冲突
    blockedInfo = { ...info };
  }

  /**
   * 信封外的裸文本统一入口。
   * 兜底一：累计超过 NARRATIVE_LIMIT 仍无信封 → 判定为纯文本回答，整体转正文实时输出。
   * 兜底二（见 flush）：流末把尚未转正文的旁白整体补发。
   */
  function narrate(text) {
    if (!text) return null;
    if (narrConverted) return { type: "text", text };
    narrBuf += text;
    if (narrBuf.length > NARRATIVE_LIMIT) {
      narrConverted = true;
      const all = narrBuf;
      narrBuf = "";
      return { type: "text", text: all, narrative: true };
    }
    return { type: "narrative", text };
  }

  /** 答案闭合后的残余交给同一解析器，避免把下一个信封当旁白。 */
  function feedResidual(piece) {
    // 结构尾巴只在真实根界清理一次；残余内部每个分片都必须原样转发。
    let src = String(piece ?? "");
    // 哨兵围栏的闭合符只剥一次；被分片截断时先攒够再判定。
    if (sentinelActive) {
      sentinelLead += src;
      const fenceNl = sentinelLead.indexOf(FENCE_NL);
      const leadTrim = sentinelLead.trim();
      if (fenceNl < 0 && leadTrim.length < 3 && FENCE_TICK.startsWith(leadTrim)) return null;
      const held = sentinelLead;
      sentinelLead = "";
      sentinelActive = false;
      const line = (fenceNl < 0 ? held : held.slice(0, fenceNl)).trim();
      if (line === FENCE_TICK) src = fenceNl < 0 ? "" : held.slice(fenceNl + 1);
      else src = held;
      if (!src) return null;
    }
    if (!src) return null;
    // 残余可能夹着「散文前缀 + 完整信封」（如 C(甲)+"然后"+C(乙)）：
    // 不能整段 narrate，否则后一个信封的答案/工具会静默丢失。
    const hadResidual = Boolean(residual);
    let cut = -1;
    if (!hadResidual) {
      for (let i = 0; i < src.length; i += 1) {
        const ch = src[i];
        if (ch === "{" || ch === "[" || ch === "<") { cut = i; break; }
      }
      if (cut < 0) return narrate(src);
    }
    const head = !hadResidual && cut > 0 ? narrate(src.slice(0, cut)) : null;
    if (!residual) residual = createEnvelopeStreamer({ allowedTools });
    const out = residual.feed(hadResidual ? src : src.slice(cut));
    if (out?.type === "tool") {
      toolResult = { name: out.name, args: out.args, tool: out.tool };
      phase = "done";
    } else if (out?.type === "text" && out.text.trim()) {
      answerSeen = true;
    }
    // 散文前缀在源序上先于结构片段，先返回它，再把结构输出排到队列头。
    if (head) {
      stageFront(out);
      return head;
    }
    return out;
  }

  /** 信封闭合后同帧残余：先剥掉信封自身的结构尾巴与围栏，剩下的才是正文内容。 */
  function residualText(rest) {
    let t = String(rest || "");
    t = t.replace(/^[\s}\],]*/, "");
    t = t.replace(/```[a-zA-Z]*\s*$/g, "");
    return t;
  }

  /** 只把根对象之外的字节交给残余解析器，根内其余字段不得泄漏为正文。 */
  function takeAnswerResidual() {
    answer.takeRest();
    if (answerRootStart < 0 || !answerRootClosed) return "";
    const matched = scanBraces(answerBrace, raw, answerRootStart, rawVer);
    if (!matched) return "";
    const rest = residualText(raw.slice(matched.end));
    clearRaw();
    return rest;
  }

  function looksLikeJson() {
    const t = raw.trimStart();
    if (t.length === 0) return null;
    if (t.startsWith("```")) {
      const nl = t.indexOf("\n");
      if (nl < 0) return null;
      const body = t.slice(nl + 1).trimStart();
      if (body.length === 0) return null;
      return body.startsWith("{") || body.startsWith("[");
    }
    if ("```".startsWith(t.slice(0, 3)) && t.length < 3) return null;
    return t.startsWith("{") || t.startsWith("[");
  }

  function stripFence() {
    const t = raw.trimStart();
    if (!t.startsWith("```")) return;
    const nl = t.indexOf("\n");
    if (nl < 0) return;
    replaceRaw(t.slice(nl + 1));
  }

  function tryTool() {
    const rootStart = raw.search(/\S/);
    if (rootStart < 0 || raw[rootStart] !== "{") return { done: true, rootStart: -1, rootClosed: false };
    const matched = scanBraces(gateBrace, raw, rootStart, rawVer);
    // 内层 tool 闭合不代表根信封闭合；根 JSON 不完整时绝不能发调用。
    if (!matched) return { done: true, rootStart, rootClosed: false };
    let obj = null;
    try { obj = JSON.parse(matched.raw); } catch {}
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      // 严格解析失败不等于协议失败：模型常在字符串值里写出非法转义（Windows 路径的
      // \U、\s 等）。先宽松打捞一次，能取到 completion 正文就按正常答案交付。
      const salvaged = salvageCompletionText(matched.raw);
      if (salvaged !== null) return { done: true, salvaged, rootStart: -1, rootClosed: true };
      noteBlocked({
        code: TOOL_ENVELOPE_INVALID,
        reason: "回复不是合法的 JSON 信封对象，无法识别 action/tool 字段。",
        source: "json",
      });
      return { done: true, blocked: true, rootStart, rootClosed: true };
    }
    // 只接受根对象 action=review 且 tool 为顶层字段的信封。
    if (obj.action !== "review" || !Object.hasOwn(obj, "tool")) {
      return { done: true, obj, rootStart, rootClosed: true };
    }
    // 按工具名解析并做白名单校验：名字对不上时留档原因，交给上层回灌合法清单。
    const resolved = resolveTool(obj.tool);
    if (!resolved.ok) {
      noteBlocked({
        code: resolved.code || TOOL_ENVELOPE_INVALID,
        reason: resolved.reason || "",
        name: resolved.name || (typeof obj.tool?.name === "string" ? obj.tool.name : ""),
        namespace: typeof obj.tool?.uiServer === "string" ? obj.tool.uiServer : "",
        source: "json",
      });
      return { done: true, blocked: true, rootStart, rootClosed: true };
    }
    return {
      done: true,
      tool: {
        name: resolved.name,
        args: resolved.args,
        tool: obj.tool,
      },
      rootStart,
      rootClosed: true,
    };
  }

  function feedPlain() {
    scanPlainBuffer();
    // 复用增量扫描结果，不再每帧对全缓冲跑正则。
    const envFirst = pEnvHead < pEnvStarts.length ? pEnvStarts[pEnvHead] : -1;
    const dsmlFirst = pDsmlHead < pDsmlAts.length ? pDsmlAts[pDsmlHead] : -1;
    const jsonAt = envFirst >= 0 ? envFirst - pBase : Infinity;
    const dsmlAt = dsmlFirst >= 0 ? dsmlFirst - pBase : Infinity;
    let fenceFirst = pFenceHead < pFenceAts.length ? pFenceAts[pFenceHead] : -1;
    let fenceAt = fenceFirst >= 0 ? fenceFirst - pBase : Infinity;

    // 哨兵围栏：围栏前的正文按普通文本直出，围栏体交给既有信封解析。
    // 只认 review 围栏且围栏体必须以 { 开头，普通代码块一律按正文保留。
    while (fenceAt !== Infinity && fenceAt <= jsonAt && fenceAt <= dsmlAt) {
      const fenceRest = fenceAt > 0 ? plainBuffer.slice(fenceAt) : plainBuffer;
      const fenceNl = fenceRest.indexOf(FENCE_NL);
      const skipFence = () => {
        pFenceHead += 1;
        fenceFirst = pFenceHead < pFenceAts.length ? pFenceAts[pFenceHead] : -1;
        fenceAt = fenceFirst >= 0 ? fenceFirst - pBase : Infinity;
      };
      if (fenceNl < 0) {
        if (fenceRest.length > SENTINEL_FENCE_MAX) { skipFence(); continue; }
        const waiting = fenceAt > 0 ? plainBuffer.slice(0, fenceAt) : "";
        if (!waiting) return null;
        plainEmitted += waiting.length;
        plainBuffer = fenceRest;
        shiftPlainScan(fenceAt);
        return narrate(waiting);
      }
      const fenceLang = fenceRest.slice(3, fenceNl).trim().toLowerCase();
      if (!SENTINEL_FENCE_LANGS.has(fenceLang)) { skipFence(); continue; }
      const fenceBody = fenceRest.slice(fenceNl + 1);
      const bodyHead = fenceBody.trimStart();
      if (!bodyHead) {
        const waiting = fenceAt > 0 ? plainBuffer.slice(0, fenceAt) : "";
        if (waiting) plainEmitted += waiting.length;
        plainBuffer = fenceRest;
        shiftPlainScan(fenceAt);
        return waiting ? narrate(waiting) : null;
      }
      if (bodyHead[0] !== "{") { skipFence(); continue; }
      const fenceHead = fenceAt > 0 ? plainBuffer.slice(0, fenceAt) : "";
      if (fenceHead) plainEmitted += fenceHead.length;
      shiftPlainScan(fenceAt);
      plainBuffer = "";
      resetPlainScan();
      sentinelActive = true;
      replaceRaw(fenceBody);
      phase = "gate";
      const fenceOut = feedGate();
      if (fenceHead) {
        stageFront(fenceOut);
        return narrate(fenceHead);
      }
      return fenceOut;
    }

    if (jsonAt !== Infinity || dsmlAt !== Infinity) {
      const cut = Math.min(jsonAt, dsmlAt);
      const head = cut > 0 ? plainBuffer.slice(0, cut) : "";
      const rest = cut > 0 ? plainBuffer.slice(cut) : plainBuffer;
      shiftPlainScan(cut);
      plainBuffer = "";
      if (head) plainEmitted += head.length;

      // DSML 先于 JSON 信封出现时，等调用块完整后再解析，不能提前丢弃。
      if (dsmlAt !== Infinity && dsmlAt <= jsonAt) {
        const parsed = parseDsmlCall(rest);
        if (!parsed) {
          plainBuffer = rest;
          return head ? narrate(head) : null;
        }
        resetPlainScan();
        phase = "done";
        clearRaw();
        if (!toolAllowed(parsed.name)) {
          noteBlocked({
            code: TOOL_NOT_ALLOWED,
            reason: `工具 \`${parsed.name}\` 不在本会话可用工具清单内，工具调用已被拦截。`,
            name: parsed.name,
            namespace: "",
            source: "dsml",
          });
          return head ? narrate(head) : null;
        }
        toolResult = { name: parsed.name, args: parsed.args, tool: { name: parsed.name, args: parsed.args } };
        return head ? narrate(head) : { type: "tool", name: toolResult.name, args: toolResult.args, tool: toolResult.tool };
      }

      replaceRaw(rest);
      const hasPlainPrefix = head.length > 0 || plainEmitted > 0;
      if (hasPlainPrefix) {
        const braceAt = rest.indexOf("{");
        const matched = braceAt >= 0 ? matchBraces(rest, braceAt) : null;
        if (!matched) {
          plainBuffer = rest;
          clearRaw();
          return head ? narrate(head) : null;
        }
        let obj = null;
        try { obj = JSON.parse(matched.raw); } catch {}
        const rootIsTool = obj && typeof obj === "object" && (obj.action === "review" || Object.hasOwn(obj, "tool"));
        const rootIsEnvelope = obj && typeof obj === "object" && (
          rootIsTool || obj.action === "completion" || obj.action === "ask" ||
          typeof obj.taskCompletion === "string" || typeof obj.question === "string"
        );
        if (rootIsTool || !rootIsEnvelope) {
          const embedded = rest.slice(0, matched.end);
          shiftPlainScan(matched.end);
          plainBuffer = rest.slice(matched.end);
          clearRaw();
          const narrative = narrate(head + embedded);
          // 前言里的 JSON 示例保留为叙述，但同一帧后续真实信封仍须继续解析。
          if (plainBuffer) {
            const next = feedPlain();
            if (next) stageFront(next);
          }
          return narrative;
        }
      }
      resetPlainScan();
      phase = "gate";
      stripFence();
      const gateOut = feedGate();
      if (head) {
        stageFront(gateOut);
        return narrate(head);
      }
      return gateOut;
    }

    if (plainBuffer.length > PLAIN_GUARD) {
      let cutIdx = Math.max(plainBuffer.length - PLAIN_GUARD, plainBuffer.length - PLAIN_HOLD_MAX);
      // 只保留「像 JSON 起点」的最外层未闭合 `{`；散文括号不得无限期持有。
      const outerBrace = firstOpenBrace();
      if (outerBrace && outerBrace.json) {
        cutIdx = Math.min(cutIdx, outerBrace.pos - pBase);
      }
      // 窗口内出现 `<` 时不得把潜在 DSML 标记切断。
      const angleAt = pLastAngle >= 0 ? pLastAngle - pBase : -1;
      if (angleAt >= 0 && angleAt < cutIdx && cutIdx - angleAt < PLAIN_GUARD) {
        cutIdx = angleAt;
      }
      // 哨兵围栏起点同样不能被切断，否则语言标识与围栏体会被拆散。
      const fenceCut = pFenceHead < pFenceAts.length ? pFenceAts[pFenceHead] - pBase : -1;
      if (fenceCut >= 0 && fenceCut < cutIdx) cutIdx = fenceCut;
      // 硬上限优先：超限时保留尾部窗口，其余按旁白兜底先发，避免无界增长。
      if (plainBuffer.length - cutIdx > PLAIN_HOLD_MAX) {
        cutIdx = plainBuffer.length - PLAIN_HOLD_MAX;
      }
      if (cutIdx <= 0) return null;
      const out = plainBuffer.slice(0, cutIdx);
      plainBuffer = plainBuffer.slice(cutIdx);
      shiftPlainScan(cutIdx);
      if (out) plainEmitted += out.length;
      return out ? narrate(out) : null;
    }
    return null;
  }

  function feedGate() {
    const toolTry = tryTool();
    if (!toolTry.done) return null;

    if (toolTry.tool) {
      toolResult = toolTry.tool;
      phase = "done";
      clearRaw();
      return { type: "tool", name: toolResult.name, args: toolResult.args, tool: toolResult.tool };
    }
    if (toolTry.salvaged !== undefined) {
      // 宽松打捞到的正文：按正常答案交付，不再走门控（原始 JSON 已确认不可解析）。
      phase = "done";
      clearRaw();
      answerSeen = true;
      const text = toolTry.salvaged;
      return typeof text === "string" && text ? { type: "text", text, resolved: true } : null;
    }
    if (toolTry.blocked) return null;

    const root = toolTry.obj;
    // 根字段可在根 JSON 闭合前定位；不能要求 JSON.parse 成功后才开始转发答案。
    // 增量扫描避免每帧从头找键。
    if (!fieldScan) fieldScan = createRootFieldScanner("taskCompletion");
    const valueStart = toolTry.rootStart >= 0
      ? scanRootField(fieldScan, raw, toolTry.rootStart, rawVer)
      : -1;
    if (valueStart >= 0) {
      // 散文与信封答案都发，保持信息守恒；空 taskCompletion 仍按无正文收尾。
      phase = "answer";
      answerRootStart = toolTry.rootStart;
      answerRootClosed = toolTry.rootClosed;
      answer = createAnswerStreamer({ insideValue: true });
      const out = answer.feed(raw.slice(valueStart));
      let text = out ? out.text : "";
      // 信封闭合与残余同帧时，闭合后剩下的字节不能静默丢弃。
      if (answer.finished) {
        const rest = takeAnswerResidual();
        if (rest) {
          if (text) pendingResidual = rest;
          else return feedResidual(rest);
        }
      }
      if (text.trim()) answerSeen = true;
      return text ? { type: "text", text, resolved: true } : null;
    }

    // action=review 但 tool 不在顶层：属于信封结构错误，不能当作回答展示，
    // 留档后交给上层回灌纠正回执，让模型按正确形态重发。
    if (root?.action === "review" && !Object.hasOwn(root, "tool")) {
      noteBlocked({
        code: TOOL_ENVELOPE_INVALID,
        reason: 'review 信封必须把 tool 放在根字段，正确形态是 {"action":"review","tool":{"name":"<工具名>","args":{...}}}。',
        source: "json",
      });
      phase = "done";
      clearRaw();
      return null;
    }

    if (root?.action === "ask") {
      const braceAt = raw.indexOf("{");
      const matched = braceAt >= 0 ? matchBraces(raw, braceAt) : null;
      if (!matched) return null;
      phase = "done";
      clearRaw();
      if (typeof root.question === "string" && root.question.trim()) {
        const options = Array.isArray(root.options) ? root.options.filter((o) => typeof o === "string" && o.trim()) : [];
        // 门控映射：宿主清单确有提问工具时改投工具通道，由 DSH 渲染成可选卡片并回收选择；
        // 否则保持原有编号文本，避免在未装配该工具的环境里产生一次注定被拒的调用。
        if (askToolAllowed()) {
          const args = {
            questions: [{
              id: "q1",
              question: root.question.trim(),
              ...(options.length > 0 ? { options: options.map((o) => ({ label: o.trim() })) } : {}),
            }],
          };
          const tool = { name: ASK_USER_TOOL, args };
          toolResult = { name: ASK_USER_TOOL, args, tool };
          return { type: "tool", name: ASK_USER_TOOL, args, tool };
        }
        let text = root.question.trim();
        if (options.length > 0) text += "\n\n" + options.map((o, i) => `${i + 1}. ${o}`).join("\n");
        answerSeen = true;
        return { type: "text", text, resolved: true };
      }
      return null;
    }

    return null;
  }

  function feed(piece) {
    if (pendingOut.length > 0) {
      const out = pendingOut.shift();
      // 先取出队首再处理本次片段；递归返回的输出应排在已暂存输出之前。
      const next = feed(piece);
      if (next) pendingOut.unshift(next);
      return out;
    }
    if (toolResult) return null;
    if (pendingResidual) {
      pendingResidual += piece;
      const held = pendingResidual;
      pendingResidual = "";
      return feedResidual(held);
    }

    if (phase === "plain") {
      plainBuffer += piece;
      return feedPlain();
    }
    if (phase === "answer") {
      // 信封内的 taskCompletion 已闭合后，后面若还有散文或信封，继续解析而不丢内容。
      if (answerRootStart >= 0 && !answerRootClosed) raw += piece;
      if (answer.finished) {
        if (answerRootStart >= 0 && !answerRootClosed) {
          answerRootClosed = scanBraces(answerBrace, raw, answerRootStart, rawVer) !== null;
          return feedResidual(takeAnswerResidual());
        }
        // 根已闭合：后续分片不属于根尾巴，不能再删除 }、]、逗号等协议字符。
        return feedResidual(piece);
      }
      const out = answer.feed(piece);
      if (out?.text.trim()) answerSeen = true;
      if (answer.finished) {
        if (answerRootStart >= 0 && !answerRootClosed) {
          answerRootClosed = scanBraces(answerBrace, raw, answerRootStart, rawVer) !== null;
        }
        const rest = takeAnswerResidual();
        if (rest) {
          if (out?.text) pendingResidual = rest;
          else return feedResidual(rest);
        }
      }
      return out ? { type: "text", text: out.text, resolved: true } : null;
    }
    if (phase === "done") return null;

    raw += piece;

    if (phase === "sniff") {
      const looks = looksLikeJson();
      if (looks === null) return null;
      if (!looks) {
        phase = "plain";
        plainBuffer = raw;
        clearRaw();
        resetPlainScan();
        return feedPlain();
      }
      phase = "gate";
      stripFence();
    }

    return feedGate();
  }

  function flush() {
    if (toolResult) return { text: "", fallback: false };

    let incomplete = false;
    const finish = (text, fallback, resolved = false) => {
      const result = { text, fallback };
      if (resolved) result.resolved = true;
      if (incomplete) result.incomplete = true;
      return result;
    };
    const rawAtFlush = raw;
    const phaseAtFlush = phase;

    // 散文已发出、信封答案被 pendingOut 暂存时，收尾必须把它及后续残余链一起交出去。
    let pendingText = "";
    let pendingFallback = false;
    let pendingResolved = false;
    while (pendingOut.length > 0 && !toolResult) {
      const held = pendingOut.shift();
      if (held?.type === "tool") {
        toolResult = { name: held.name, args: held.args, tool: held.tool };
        break;
      }
      if (held?.type === "text" && held.text) {
        pendingText += held.text;
        pendingFallback ||= held.narrative === true;
        pendingResolved ||= held.resolved === true;
      }
    }
    if (toolResult) return { text: "", fallback: false };

    if (residual || pendingResidual || pendingText) {
      let text = pendingText;
      let fallback = pendingFallback;
      let resolved = pendingResolved;
      if (pendingResidual && !toolResult) {
        const out = feedResidual(pendingResidual);
        pendingResidual = "";
        if (out?.type === "text") {
          text += out.text;
          fallback ||= out.narrative === true;
          resolved ||= out.resolved === true;
        }
      }
      if (residual && !toolResult) {
        if (residual.tool) {
          toolResult = { name: residual.tool.name, args: residual.tool.args, tool: residual.tool.tool };
          return { text: "", fallback: false };
        }
        // 子解析器（外叙述的残余链）里的拦截同样要冒泡，否则回执会丢失。
        if (residual.blocked) noteBlocked(residual.blocked);
        const tail = residual.flush();
        // 子解析器的 flush 可能在其内部残余链里发现工具；必须冒泡到顶层，
        // 否则整块喂入时工具契约会丢失（逐字符路径此前已能冒泡）。
        if (residual.tool) {
          toolResult = { name: residual.tool.name, args: residual.tool.args, tool: residual.tool.tool };
          return { text: "", fallback: false };
        }
        if (tail.text) {
          text += tail.text;
          fallback ||= tail.fallback;
          resolved ||= tail.resolved === true;
        }
        incomplete ||= tail.incomplete === true;
      }
      if (toolResult) return { text: "", fallback: false };
      // pendingOut 是尚未交付的已提取正文，优先保持 resolved 语义；不能混入已发旁白。
      if (pendingText) return finish(text, fallback, resolved);
      if (text) {
        if (narrBuf) {
          text = narrBuf + text;
          narrBuf = "";
          fallback = true;
        }
        return finish(text, fallback, resolved);
      }
      if (narrBuf) {
        const text = narrBuf;
        narrBuf = "";
        return finish(text, true);
      }
      if (incomplete) return finish("", false);
    }

    if (phase === "gate" && raw) {
      const gateOut = feedGate();
      if (gateOut?.type === "tool") {
        toolResult = { name: gateOut.name, args: gateOut.args, tool: gateOut.tool };
        return { text: "", fallback: false };
      }
      if (gateOut?.type === "text") return finish(gateOut.text, false, true);
    }

    if (phase === "plain") {
      const rest = plainBuffer;
      plainBuffer = "";
      resetPlainScan();
      incomplete ||= isIncompleteEnvelope(rest);
      const cleaned = stripDsml(rest);
      // 纯文本通路：要么已判定为正文，要么把累计旁白整体转为正文（信息守恒）。
      if (cleaned && narrConverted) return finish(cleaned, true);
      if (cleaned) narrBuf += cleaned;
      if (narrBuf.length > NARRATIVE_LIMIT) narrConverted = true;
      if (narrBuf) {
        const text = narrBuf;
        narrBuf = "";
        return finish(text, true);
      }
      return finish("", false);
    }

    if (phase === "answer" && answer) {
      const tail = answer.flush();
      incomplete ||= answerRootStart >= 0 && !answerRootClosed;
      // fallback 是最终展示文本，不得再把它当作 DSML 调用解析。
      if (tail.text) {
        if (tail.text.trim()) answerSeen = true;
        let text = tail.text;
        let fallback = tail.fallback;
        if (narrBuf) {
          text = narrBuf + text;
          narrBuf = "";
          fallback = true;
        }
        return finish(text, fallback, true);
      }
    }

    // gate 里无法识别的 JSON、截断信封和白名单外工具都是已收到内容。
    // 已进入 answer 时不能回退整段 raw，否则会重复已经流式发出的部分答案。
    if (!answerSeen && phaseAtFlush === "gate" && phase !== "answer" && rawAtFlush) {
      // 收尾阶段一个字都还没发给用户：先尝试补齐根级闭括号，能救回就把失败转成成功。
      const rescued = rescueCompletionTail(rawAtFlush);
      if (rescued !== null) {
        clearRaw();
        return finish(rescued, true);
      }
      incomplete ||= isIncompleteEnvelope(rawAtFlush);
      // 协议原文不是回答：先宽松打捞 completion 正文（模型偶尔写出非法转义，
      // 严格解析会整段判死）；打捞不到且文本仍是信封形状时整段丢弃，绝不把裸 JSON 发进聊天。
      const salvaged = salvageCompletionText(rawAtFlush);
      if (salvaged !== null) {
        clearRaw();
        const text = narrBuf + salvaged;
        narrBuf = "";
        return finish(text, true);
      }
      const cleaned = cleanFallbackText(rawAtFlush);
      clearRaw();
      // 截断信封的原文只用于诊断（上层按 MALFORMED_RESPONSE 处理，不会发进聊天）；
      // 完整但无效或被拦截的信封才是绝不能让用户看到的协议原文。
      const residue = incomplete || !isProtocolEnvelopeText(cleaned) ? cleaned : "";
      if (narrBuf) {
        const text = narrBuf + residue;
        narrBuf = "";
        return finish(text, true);
      }
      return finish(residue, residue.length > 0);
    }

    if (sentinelLead) {
      const lead = sentinelLead;
      sentinelLead = "";
      if (lead.trim() !== FENCE_TICK) narrBuf += lead;
    }

    // 空答案或无效信封不能吞掉信封前已经收到的旁白。
    if (narrBuf) {
      const text = narrBuf;
      narrBuf = "";
      return finish(text, true);
    }

    return finish("", false);
  }

  return {
    feed,
    flush,
    drainPlainText() {
      let text = narrBuf;
      narrBuf = "";
      if (phase === "plain" && plainBuffer) {
        let cut = plainBuffer.length;
        const brace = plainBuffer.lastIndexOf("{");
        if (brace >= 0) cut = brace;
        const angle = plainBuffer.lastIndexOf("<");
        if (angle >= 0) cut = Math.min(cut, angle);
        const fence = plainBuffer.lastIndexOf(FENCE_TICK);
        if (fence >= 0) cut = Math.min(cut, fence);
        text += plainBuffer.slice(0, cut);
        plainBuffer = plainBuffer.slice(cut);
        shiftPlainScan(cut);
      }
      return text;
    },
    get tool() { return toolResult; },
    /**
     * 本轮被拦截的工具调用信息（无拦截时为 null）。
     * 调用方据此组装回灌给模型的结构化纠正回执，取代「静默丢弃」。
     */
    get blocked() { return blockedInfo; },
    /** 本轮按旧格式（工具名）解析的调用次数，仅用于诊断。 */
    get isPlain() { return plain; },
    get plainEmitted() { return plainEmitted; },
    /** envelope 正在门控阶段（嗅探到信封开头、等待根对象闭合）；此阶段不产出中间文本。 */
    get inGate() { return phase === "gate"; },
  };
}

/**
 * 从完整文本里解析出工具调用（一次性喂入版）。
 *
 * @param {string} text 模型输出的完整文本。
 * @param {Set<string>} [allowedTools] 允许的工具名；undefined 表示不限制，空 Set 禁止所有工具。
 * @returns {{ name: string, args: object, tool: object } | null}
 */
export function parseToolCall(text, allowedTools) {
  if (!text) return null;
  const streamer = createEnvelopeStreamer({ allowedTools });
  for (const ch of String(text)) {
    const out = streamer.feed(ch);
    if (out?.type === "tool") return { name: out.name, args: out.args, tool: out.tool };
  }
  // 完整 DSML 已在 feed 阶段识别；fallback 是最终展示文本，不得按原文再次解析。
  streamer.flush();
  const flushed = streamer.tool;
  return flushed ? { name: flushed.name, args: flushed.args, tool: flushed.tool } : null;
}

/**
 * 从 ask 信封（上游反问）构造展示文本：问题 + 编号选项，与流式 gate 的文案一致。
 *
 * @param {object} evt 上游事件对象（SSE 帧的 evt 或结果信封的 data）。
 * @returns {string} 非 ask 信封或无问题时返回 ""。
 */
export function askTextOf(evt) {
  if (!evt || evt.action !== "ask") return "";
  let text = typeof evt.question === "string" ? evt.question.trim() : "";
  if (!text) return "";
  const options = Array.isArray(evt.options) ? evt.options.filter((o) => typeof o === "string" && o.trim()) : [];
  if (options.length > 0) text += "\n\n" + options.map((o, i) => `${i + 1}. ${o}`).join("\n");
  return text;
}

/** 从 JSON 信封（可含 Markdown 围栏）中取出真正的回答文本。 */
export function extractAnswer(raw) {
  let trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";

  const fence = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)```$/i);
  if (fence) trimmed = fence[1].trim();

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return fence ? trimmed : String(raw);
  }

  if (typeof obj === "string") return obj;
  if (Array.isArray(obj)) {
    const last = obj[obj.length - 1];
    return last == null ? String(raw) : extractAnswer(JSON.stringify(last));
  }
  if (typeof obj !== "object") return String(raw);

  for (const key of ANSWER_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.length > 0) return value;
  }

  // 工具信封 / 询问信封：没有正文，不要把 ph_1 等占位字段当成回答。
  if (obj.action === "review" || obj.action === "ask" || (obj.tool && typeof obj.tool === "object")) return "";

  // 兜底：取最长的字符串字段
  let best = "";
  for (const [key, value] of Object.entries(obj)) {
    if (["action", "type", "code", "id", "status", "role", "model", "ph_1"].includes(key)) continue;
    if (typeof value === "string" && value.length > best.length) best = value;
  }
  return best || String(raw);
}
