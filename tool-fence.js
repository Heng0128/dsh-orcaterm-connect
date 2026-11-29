/**
 * 哨兵围栏工具调用扫描器（纯函数、零依赖、可单测）。
 *
 * 输入增量文本分片，输出 { kind: "text" | "tool" } 事件序列。
 *
 * 与 envelope.js 的 createEnvelopeStreamer 的区别：本模块只做「从流式文本里
 * 提取工具调用」这一件事，不处理 ask 门控、narration 缓冲、DSML 通道与撤销语义，
 * 因此可以被 OpenAI 兼容层（只增不改的 chunk 协议）直接复用。
 *
 * 语义约束（与 envelope.js 对齐）：
 * 1. 只认 SENTINEL_FENCE_LANGS 的语言标识，且围栏体去掉前导空白后必须以 { 开头；
 *    普通代码块一律按正文原样输出，绝不吞字符。
 * 2. 围栏体一旦闭合出合法 review 信封即产出工具调用，不要求闭合围栏。
 * 3. 围栏体或裸信封超过 maxFence 仍未闭合时降级为正文，避免无界持有。
 * 4. 非 review 的完整 JSON 对象立即释放为正文（例如 {"action":"SAVE"} 这类示例），
 *    只在「可能是信封开头」时持有尾部。
 *
 * 同步约定：本文件同时服务 DSH 适配器与 DKN 插件两侧。任何修改都必须让
 * test/tool-fence.test.mjs 的差分断言（对照组 envelope.js）保持全绿。
 */

const TICK = String.fromCharCode(96, 96, 96);
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const QUOTE = String.fromCharCode(34);
const BACKSLASH = String.fromCharCode(92);

const SENTINEL_FENCE_LANGS = new Set(["review"]);
/** 围栏体持有上限，与 envelope.js 的 SENTINEL_FENCE_MAX 保持一致。 */
const SENTINEL_FENCE_MAX = 4096;
/** 围栏开启行（三个反引号 + 语言标识 + 换行）的长度上限，超过即判定不是围栏。 */
const FENCE_OPENING_MAX = 32;
/** 裸信封的锚点键，用于判断尾部花括号是否可能是信封开头。 */
const ENVELOPE_KEY = QUOTE + "action" + QUOTE;

/** 从工具对象里取出工具名与参数（与 envelope.js 的 readTool 同语义）。 */
export function readTool(tool) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
  const name = typeof tool.name === "string" ? tool.name : "";
  if (!name) return null;
  const args = tool.args && typeof tool.args === "object" && !Array.isArray(tool.args) ? tool.args : {};
  return { name, args };
}

/** 解析一段完整文本是否为 review 工具信封；不是则返回 null。 */
export function parseToolEnvelope(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (obj.action !== "review") return null;
  return readTool(obj.tool);
}

/**
 * 从 text 起始处的花括号开始配对，返回闭合位置（含）或 -1。
 * 字符串内部与转义按 JSON 语义跳过，避免被字符串里的括号带偏。
 */
export function matchObjectEnd(text) {
  const src = String(text ?? "");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === BACKSLASH) {
        escaped = true;
      } else if (ch === QUOTE) {
        inString = false;
      }
      continue;
    }
    if (ch === QUOTE) {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * 判断 text 末尾是否存在「可能是 review 信封开头」的未闭合花括号。
 *
 * 命中返回该花括号的下标；调用方据此持有尾部，避免把半截 JSON 当正文发出。
 * 只有花括号后紧跟 "action" 的前缀才算候选，普通散文里的花括号不触发持有。
 */
export function envelopePrefixAt(text) {
  const src = String(text ?? "");
  let depth = 0;
  let inString = false;
  let escaped = false;
  let firstOpen = -1;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === BACKSLASH) escaped = true;
      else if (ch === QUOTE) inString = false;
      continue;
    }
    if (ch === QUOTE) {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) firstOpen = i;
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth <= 0) {
        depth = 0;
        firstOpen = -1;
      }
    }
  }
  if (firstOpen < 0) return -1;
  const rest = src.slice(firstOpen + 1).trimStart().toLowerCase();
  if (!rest) return firstOpen;
  if (ENVELOPE_KEY.startsWith(rest.slice(0, ENVELOPE_KEY.length))) return firstOpen;
  return -1;
}

/** 在整段文本里找尾部裸 review 信封，返回 { start, tool } 或 null。 */
function trailingTool(text) {
  const src = String(text ?? "").trimEnd();
  if (!src || src[src.length - 1] !== "}") return null;
  let i = src.length - 1;
  while (i >= 0) {
    const at = src.lastIndexOf("{", i);
    if (at < 0) break;
    const tool = parseToolEnvelope(src.slice(at));
    if (tool) return { start: at, tool };
    i = at - 1;
  }
  return null;
}

/**
 * 创建哨兵围栏扫描器。
 *
 * @param {{ allowedTools?: Set<string>, maxFence?: number }} [options]
 *   allowedTools 为 undefined 表示不限制；空 Set 表示禁止所有工具。
 * @returns {{ feed: (piece: string) => Array<object>, flush: () => Array<object> }}
 */
export function createToolFenceScanner({ allowedTools, maxFence = SENTINEL_FENCE_MAX } = {}) {
  const allowed = allowedTools instanceof Set ? allowedTools : null;
  const limit = Number.isFinite(maxFence) && maxFence > 0 ? maxFence : SENTINEL_FENCE_MAX;

  let buf = "";
  let inBody = false;
  let opening = "";
  let body = "";
  let closing = false;
  let seq = 0;

  const permit = (name) => (allowed ? allowed.has(name) : true);

  function pushText(events, text) {
    if (text) events.push({ kind: "text", text });
  }

  function pushTool(events, tool) {
    events.push({ kind: "tool", index: seq, name: tool.name, arguments: JSON.stringify(tool.args) });
    seq += 1;
  }

  function resetBody() {
    inBody = false;
    opening = "";
    body = "";
  }

  /** 吞掉工具信封之后的闭合围栏（可缺省）。返回 true 表示可继续处理。 */
  function stepClosing() {
    if (!closing) return true;
    let i = 0;
    if (buf.startsWith(CR)) {
      if (buf.length < 2) return false;
      if (buf.startsWith(CR + NL)) i = 2;
      else {
        closing = false;
        return true;
      }
    } else if (buf.startsWith(NL)) {
      i = 1;
    }
    const probe = buf.slice(i);
    if (probe.length < TICK.length) {
      if (TICK.startsWith(probe)) return false;
      closing = false;
      return true;
    }
    if (!buf.startsWith(TICK, i)) {
      closing = false;
      return true;
    }
    const j = i + TICK.length;
    if (j >= buf.length) return false;
    let k = j;
    if (buf.startsWith(CR, k)) {
      if (k + 1 >= buf.length) return false;
      if (buf.startsWith(CR + NL, k)) k += 2;
    } else if (buf.startsWith(NL, k)) k += 1;
    buf = buf.slice(k);
    closing = false;
    return true;
  }

  /** 围栏体：一旦闭合出合法信封就产出工具调用。返回 true 表示可继续处理。 */
  function stepBody(events) {
    const braceAt = body.indexOf("{");
    const end = braceAt >= 0 ? matchObjectEnd(body.slice(braceAt)) : -1;
    if (end > 0) {
      const raw = opening + body.slice(0, braceAt) + body.slice(braceAt, braceAt + end);
      const rest = body.slice(braceAt + end);
      const tool = parseToolEnvelope(body.slice(braceAt, braceAt + end));
      resetBody();
      buf = rest;
      if (!tool || !permit(tool.name)) {
        pushText(events, raw);
        return true;
      }
      closing = true;
      pushTool(events, tool);
      return true;
    }
    if (body.length > limit) {
      const raw = opening + body;
      resetBody();
      pushText(events, raw);
      return true;
    }
    return false;
  }

  /** 文本模式：优先找围栏开启符，其次识别裸信封。返回 true 表示可继续处理。 */
  function stepText(events) {
    const at = buf.indexOf(TICK);
    if (at < 0) {
      const braceAt = buf.indexOf("{");
      if (braceAt < 0) {
        const keep = TICK.length - 1;
        const safe = Math.max(0, buf.length - keep);
        if (safe > 0) {
          pushText(events, buf.slice(0, safe));
          buf = buf.slice(safe);
        }
        return false;
      }
      if (braceAt > 0) {
        pushText(events, buf.slice(0, braceAt));
        buf = buf.slice(braceAt);
        return true;
      }
      const end = matchObjectEnd(buf);
      if (end > 0) {
        const raw = buf.slice(0, end);
        const tool = parseToolEnvelope(raw);
        buf = buf.slice(end);
        if (tool && permit(tool.name)) pushTool(events, tool);
        else pushText(events, raw);
        return true;
      }
      const rest = buf.slice(1).trimStart().toLowerCase();
      const couldBe = !rest || ENVELOPE_KEY.startsWith(rest.slice(0, ENVELOPE_KEY.length));
      if (couldBe && buf.length <= limit) return false;
      pushText(events, "{");
      buf = buf.slice(1);
      return true;
    }
    if (at > 0) {
      pushText(events, buf.slice(0, at));
      buf = buf.slice(at);
      return true;
    }
    const nl = buf.indexOf(NL);
    if (nl < 0) {
      if (buf.length > FENCE_OPENING_MAX) {
        pushText(events, TICK);
        buf = buf.slice(TICK.length);
        return true;
      }
      return false;
    }
    const lang = buf.slice(TICK.length, nl).trim().toLowerCase();
    if (!SENTINEL_FENCE_LANGS.has(lang)) {
      pushText(events, buf.slice(0, nl + 1));
      buf = buf.slice(nl + 1);
      return true;
    }
    const after = buf.slice(nl + 1);
    const head = after.trimStart();
    if (!head) return false;
    if (head[0] !== "{") {
      pushText(events, buf.slice(0, nl + 1));
      buf = buf.slice(nl + 1);
      return true;
    }
    opening = buf.slice(0, nl + 1);
    body = after;
    buf = "";
    inBody = true;
    return true;
  }

  function feed(piece) {
    const events = [];
    if (typeof piece === "string" && piece) {
      if (inBody) body += piece;
      else buf += piece;
    }
    for (;;) {
      if (!stepClosing()) break;
      if (inBody) {
        if (!stepBody(events)) break;
        continue;
      }
      if (!stepText(events)) break;
    }
    return events;
  }

  function flush() {
    const events = [];
    if (inBody) {
      const raw = opening + body;
      resetBody();
      buf += raw;
    }
    if (closing) {
      let i = 0;
      if (buf.startsWith(CR + NL)) i = 2;
      else if (buf.startsWith(NL)) i = 1;
      if (buf.startsWith(TICK, i)) buf = buf.slice(i + TICK.length);
    }
    closing = false;
    if (buf) {
      const trailing = trailingTool(buf);
      if (trailing) {
        const head = buf.slice(0, trailing.start);
        if (head) pushText(events, head);
        if (permit(trailing.tool.name)) pushTool(events, trailing.tool);
        else pushText(events, buf.slice(trailing.start));
      } else {
        pushText(events, buf);
      }
      buf = "";
    }
    return events;
  }

  return { feed, flush };
}

/**
 * 把 OpenAI 风格的 tools 清单渲染成稳定的文本块，供拼进系统指令。
 *
 * 稳定性要求：同名工具按名字典序排列，渲染结果逐字可复现。否则每轮请求的
 * 公共前缀会在工具块处断开，前缀缓存收益归零。
 *
 * @param {Array<object>} tools
 * @returns {string} 无可用工具时返回空串。
 */
export function renderToolBlock(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  const defs = [];
  for (const entry of tools) {
    const fn = entry && typeof entry === "object" ? entry.function ?? entry : null;
    if (!fn || typeof fn !== "object") continue;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name) continue;
    const description = typeof fn.description === "string" ? fn.description.trim() : "";
    let params = "{}";
    try {
      params = JSON.stringify(fn.parameters ?? {});
    } catch {
      params = "{}";
    }
    defs.push({ name, description, params });
  }
  if (defs.length === 0) return "";
  defs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = ["[可用工具]"];
  for (const def of defs) {
    lines.push(def.name + ": " + def.description);
    lines.push("参数: " + def.params);
  }
  lines.push(
    "[调用方式] 需要调用工具时，只输出一个 " +
      TICK +
      "review 围栏，围栏体为 " +
      "{" +
      QUOTE +
      "action" +
      QUOTE +
      ":" +
      QUOTE +
      "review" +
      QUOTE +
      "," +
      QUOTE +
      "tool" +
      QUOTE +
      ":{" +
      QUOTE +
      "name" +
      QUOTE +
      ":" +
      QUOTE +
      "<工具名>" +
      QUOTE +
      "," +
      QUOTE +
      "args" +
      QUOTE +
      ":{...}}}。不要在同一条回复里混入解释，也不要声称已经执行。",
  );
  lines.push("[end of 可用工具]");
  return lines.join(NL);
}
