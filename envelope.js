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

/** 待提取的正文键，按优先级排列。 */
const ANSWER_KEYS = [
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
];

const PLAIN_GUARD = 16;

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

/** 清掉文本里的 DSML 调用块。 */
function stripDsml(text) {
  const src = String(text ?? "");
  const cleaned = src.replace(/<[|｜\u01C0\u2223]{2}[\s\S]*?<\/[|｜\u01C0\u2223]{2}\s*(?:calls|invoke)>/gi, "").trim();
  return cleaned;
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

  function decodeBuf() {
    let out = "";
    let i = 0;
    for (; i < buf.length; i += 1) {
      const ch = buf[i];
      if (ch === '"') {
        emitted += out;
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
    get emitted() { return emitted; },
    get finished() { return phase === "done" || plain; },
  };
}

/**
 * 创建信封流解析器。
 *
 * @param {{ allowedTools?: Set<string> }} [options]
 * @returns {{
 *   feed: (piece: string) => ({ type: "tool" | "text", [k: string]: unknown } | null),
 *   flush: () => { text: string, fallback: boolean },
 *   tool: { name: string, args: object, tool: object } | null,
 *   isPlain: boolean,
 * }}
 */
export function createEnvelopeStreamer({ allowedTools } = {}) {
  let raw = "";
  let plainBuffer = "";
  let phase = "sniff";
  let answer = null;
  let toolResult = null;
  let plain = false;
  let gateSuppressed = false;
  let plainEmitted = 0;
  let headEmitted = false;
  let pendingOut = null;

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
    raw = t.slice(nl + 1);
  }

  function tryTool() {
    const braceAt = findToolObjectStart(raw);
    if (braceAt < 0) return { done: true };
    const matched = matchBraces(raw, braceAt);
    if (!matched) return { done: false };
    let obj = null;
    try { obj = JSON.parse(matched.raw); } catch {}
    const parsed = readTool(obj);
    if (!parsed) return { done: true, skipTo: matched.end };
    if (allowedTools && allowedTools.size > 0 && !allowedTools.has(parsed.name)) {
      return { done: true, skipTo: matched.end };
    }
    return { done: true, tool: { name: parsed.name, args: parsed.args, tool: obj }, skipTo: matched.end };
  }

  function feedPlain() {
    const jsonAtRaw = plainBuffer.search(/\{\s*"(?:action|tool|taskCompletion|question|ph_1)"/);
    const jsonAt = jsonAtRaw >= 0 ? jsonAtRaw : Infinity;
    const dsmlAtRaw = plainBuffer.search(DSML_START);
    const dsmlAt = dsmlAtRaw >= 0 ? dsmlAtRaw : Infinity;

    if (jsonAt !== Infinity || dsmlAt !== Infinity) {
      const cut = Math.min(jsonAt, dsmlAt);
      const head = cut > 0 ? plainBuffer.slice(0, cut) : "";
      const rest = cut > 0 ? plainBuffer.slice(cut) : plainBuffer;
      plainBuffer = "";
      if (head) { plainEmitted += head.length; headEmitted = true; }

      // DSML 且没有 JSON 信封：直接丢弃调用块
      if (dsmlAt !== Infinity && jsonAt === Infinity) {
        phase = "done";
        return head ? { type: "text", text: head } : null;
      }

      raw = rest;
      phase = "gate";
      stripFence();
      const gateOut = feedGate();
      if (head) {
        if (gateOut) pendingOut = gateOut;
        return { type: "text", text: head };
      }
      return gateOut;
    }

    if (plainBuffer.length > PLAIN_GUARD) {
      let cutIdx = plainBuffer.length - PLAIN_GUARD;
      const brace = plainBuffer.lastIndexOf("{", cutIdx);
      if (brace >= 0 && cutIdx - brace < PLAIN_GUARD) cutIdx = brace;
      const angle = plainBuffer.lastIndexOf("<", cutIdx);
      if (angle >= 0 && cutIdx - angle < PLAIN_GUARD) cutIdx = Math.min(cutIdx, angle);
      if (cutIdx <= 0) return null;
      const out = plainBuffer.slice(0, cutIdx);
      plainBuffer = plainBuffer.slice(cutIdx);
      if (out) plainEmitted += out.length;
      return out ? { type: "text", text: out } : null;
    }
    return null;
  }

  function feedGate() {
    if (gateSuppressed) { phase = "done"; raw = ""; return null; }

    const toolTry = tryTool();
    if (!toolTry.done) return null;

    if (toolTry.tool) {
      toolResult = toolTry.tool;
      phase = "done";
      raw = "";
      return { type: "tool", name: toolResult.name, args: toolResult.args, tool: toolResult.tool };
    }
    if (toolTry.skipTo != null) raw = raw.slice(toolTry.skipTo);

    const valueStart = findStringValueStart(raw, "taskCompletion");
    if (valueStart >= 0) {
      if (headEmitted) { gateSuppressed = true; phase = "done"; raw = ""; return null; }
      phase = "answer";
      answer = createAnswerStreamer({ insideValue: true });
      const out = answer.feed(raw.slice(valueStart));
      return out ? { type: "text", text: out.text } : null;
    }

    if (/"action"\s*:\s*"ask"/.test(raw)) {
      const braceAt = raw.indexOf("{");
      const matched = braceAt >= 0 ? matchBraces(raw, braceAt) : null;
      if (!matched) return null;
      let obj = null;
      try { obj = JSON.parse(matched.raw); } catch {}
      phase = "done";
      raw = "";
      if (obj && typeof obj.question === "string" && obj.question.trim()) {
        const options = Array.isArray(obj.options) ? obj.options.filter((o) => typeof o === "string" && o.trim()) : [];
        let text = obj.question.trim();
        if (options.length > 0) text += "\n\n" + options.map((o, i) => `${i + 1}. ${o}`).join("\n");
        return { type: "text", text };
      }
      return null;
    }

    return null;
  }

  function feed(piece) {
    if (pendingOut) {
      const out = pendingOut;
      pendingOut = null;
      return out;
    }
    if (toolResult) return null;

    if (phase === "plain") {
      plainBuffer += piece;
      return feedPlain();
    }
    if (phase === "answer") {
      const out = answer.feed(piece);
      return out ? { type: "text", text: out.text } : null;
    }
    if (phase === "done") return null;

    raw += piece;

    if (phase === "sniff") {
      const looks = looksLikeJson();
      if (looks === null) return null;
      if (!looks) {
        phase = "plain";
        plainBuffer = raw;
        raw = "";
        return feedPlain();
      }
      phase = "gate";
      stripFence();
    }

    return feedGate();
  }

  function flush() {
    if (toolResult) return { text: "", fallback: false };

    if (phase === "gate" && raw) {
      const gateOut = feedGate();
      if (gateOut?.type === "tool") {
        toolResult = { name: gateOut.name, args: gateOut.args, tool: gateOut.tool };
        return { text: "", fallback: false };
      }
      if (gateOut?.type === "text") return { text: "", fallback: false };
    }

    if (phase === "plain") {
      const rest = plainBuffer;
      plainBuffer = "";
      const cleaned = stripDsml(rest);
      return { text: cleaned, fallback: cleaned.length > 0 };
    }

    if (phase === "answer" && answer) {
      const tail = answer.flush();
      if (tail.fallback && tail.text) {
        const parsed = parseDsmlCall(tail.text);
        if (parsed && (!allowedTools || allowedTools.size === 0 || allowedTools.has(parsed.name))) {
          toolResult = { name: parsed.name, args: parsed.args, tool: { name: parsed.name, args: parsed.args } };
          return { text: "", fallback: false };
        }
      }
      return tail;
    }

    return { text: "", fallback: false };
  }

  return {
    feed,
    flush,
    get tool() { return toolResult; },
    get isPlain() { return plain; },
    get plainEmitted() { return plainEmitted; },
  };
}

/**
 * 从完整文本里解析出工具调用（一次性喂入版）。
 *
 * @param {string} text 模型输出的完整文本。
 * @param {Set<string>} [allowedTools] 允许的工具名。
 * @returns {{ name: string, args: object, tool: object } | null}
 */
export function parseToolCall(text, allowedTools) {
  if (!text) return null;
  const streamer = createEnvelopeStreamer({ allowedTools });
  for (const ch of String(text)) {
    const out = streamer.feed(ch);
    if (out?.type === "tool") return { name: out.name, args: out.args, tool: out.tool };
  }
  const flushed = streamer.tool;
  if (flushed) return { name: flushed.name, args: flushed.args, tool: flushed.tool };
  const tail = streamer.flush();
  if (tail.fallback && tail.text) {
    const parsed = parseDsmlCall(tail.text);
    if (parsed) return { name: parsed.name, args: parsed.args, tool: { name: parsed.name, args: parsed.args } };
  }
  // stripDsml 会把 DSML 块清成空串，使上面 tail.text 为空而漏判；这里对原文再兜底一次。
  const rawText = String(text);
  if (hasDsml(rawText)) {
    const parsed = parseDsmlCall(rawText);
    if (parsed && (!allowedTools || allowedTools.size === 0 || allowedTools.has(parsed.name))) {
      return { name: parsed.name, args: parsed.args, tool: { name: parsed.name, args: parsed.args } };
    }
  }
  return null;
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
    if (typeof value === "string" && value.trim()) return value.trim();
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
