/**
 * OrcaTerm assistant 协议层：URL、请求头、请求体、SSE 帧解析。
 *
 * 协议事实（交叉验证自 8 个开源实现 + 2026-11-24 实测）：
 *   POST https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=<0|1|2>&csrfCode=<>&sseresume=true
 *   旧域名 lightai.tencentcloud.com 已不再接受 OrcaTerm 的 OAuth token（一律 10050000 Invalid or expired AccessToken），
 *   无论重新登录多少次都不会恢复；同枚 token 打到 lightai.cloud.tencent.com 立即通过鉴权（SSE 200）。
 *   鉴权：Authorization: Bearer <token>（+ X-Product: orcaterm），或控制台 Cookie + csrfCode
 *   请求体：{ conversationId, user:{id, setting:{model, ...}}, input:{type:"start", input:<ACP 信封>, id, emphasisPrompt, files}, stream:true }
 *   响应：SSE，data: {content|reasoningContent, reasoning:true, type:"tool", code, message}
 */
import { csrfCode } from "./credentials.js";

export const CHAT_BASE = "https://lightai.cloud.tencent.com";
export const CHAT_PATH = "/assistant/chat?name=orcaterm&mode=0";

/**
 * 输出 token 上限。
 *
 * 早期按 8096 钳位，导致长回复在信封收尾前被上游截断（表现为
 * `MALFORMED_RESPONSE`）。实测上游可接受更大输出，故上调至 32768；
 * 若上游后续拒绝该值，报错会明确指向请求参数，届时再下调。
 */
export const MAX_OUTPUT_TOKENS = 32768;

export const MAX_SSE_BYTES = 16 * 1024 * 1024;
export const MAX_SSE_LINE_CHARS = 1024 * 1024;
export const MAX_SSE_FRAME_CHARS = 4 * 1024 * 1024;

function sseLimitError(detail) {
  return Object.assign(new Error(`SSE ${detail}超过安全上限`), { name: "ResponseTooLarge" });
}

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

/**
 * 拼出 assistant chat 的 URL。
 *
 * 只有控制台 Cookie 模式需要 csrfCode；Bearer 模式下留空即可。
 *
 * @param {{ mode?: string, skey?: string }} cred 凭证。
 * @returns {string} 完整 URL。
 */
export function chatUrl(cred) {
  const csrf = cred?.mode === "console" && cred?.skey ? `&csrfCode=${csrfCode(cred.skey)}` : "";
  return `${CHAT_BASE}${CHAT_PATH}${csrf}&sseresume=true`;
}

/**
 * 构造请求头。
 *
 * @param {{ cred: object, token: string|null, seqId: string }} params
 * @returns {Record<string, string>}
 */
export function authHeaders({ cred, token, seqId }) {
  const headers = {
    Accept: "text/event-stream",
    "Content-Type": "application/json",
    "X-Product": "orcaterm",
    "user-agent": UA,
    "x-seqid": seqId,
  };
  if (cred?.mode === "console") {
    if (cred.cookie) headers.cookie = cred.cookie;
  } else if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * 构造 assistant chat 请求体。
 *
 * @param {object} params
 * @param {string} params.cid conversationId。
 * @param {string} params.userId 用户 id（来自 token 的 userId）。
 * @param {string} params.model 模型 id。
 * @param {string} params.seqId 本次请求的序列 id（同时作为 x-seqid）。
 * @param {string} [params.input] input.input：ACP 信封文本（start 模式）。
 * @param {string} [params.inputType] input.type："start" 或 "review"。
 * @param {string} [params.emphasisPrompt] 系统位提示（工具说明、图片提示）。
 * @param {Array<object>} [params.files] 图片附件。
 * @param {object} [params.tool] review 模式下原样回传的工具对象。
 * @param {string} [params.toolResult] review 模式下的工具结果文本。
 * @param {number} [params.maxTokens] 调用方要求的最大输出。
 * @param {string} [params.reasoningEffort] 推理强度。
 * @returns {object} 请求体。
 */
export function buildBody({
  cid,
  userId,
  model,
  seqId,
  input,
  inputType = "start",
  emphasisPrompt = "",
  files = [],
  maxTokens,
  reasoningEffort = "high",
  tool = null,
  toolResult = "",
}) {
  return {
    conversationId: cid,
    user: {
      id: userId,
      setting: {
        mcpServers: [],
        uiServers: [],
        tools: [],
        approvedTools: [],
        approvedMCPTools: [],
        enableAutoSubtaskExecution: false,
        env: [],
        model,
        modelDesc: {
          kwargs: {
            thinking: { type: "enabled" },
            reasoning_effort: reasoningEffort,
            // 缺省时也必须显式下发：省略该字段会让上游回落到它自己的默认输出上限，
            // 该默认值远小于 MAX_OUTPUT_TOKENS，长回复会在信封收尾前被截断。
            max_tokens: Math.min(
              Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : MAX_OUTPUT_TOKENS,
              MAX_OUTPUT_TOKENS,
            ),
          },
        },
        extra: {},
        selectedMCPTools: {},
        selectedUITools: {},
        a2a: {},
        hideToolMessage: true,
        language: "zh",
        // multimodal 是服务端识别图片的开关，必须保持 true
        multimodal: true,
        enableThinking: false,
      },
    },
    input:
      inputType === "review"
        ? {
            type: "review",
            reviewAction: "reportToolResult",
            toolResult,
            tool,
            id: seqId,
            emphasisPrompt,
            files: [],
          }
        : {
            type: "start",
            input,
            id: seqId,
            emphasisPrompt,
            files,
          },
    stream: true,
  };
}

/**
 * 解析一帧 SSE data 行。
 *
 * @param {string} data data: 之后的文本。
 * @returns {{ kind: "event", evt: object } | { kind: "error", message: string } | { kind: "skip" }}
 */
export function parseSseData(data) {
  const text = String(data ?? "").trim();
  if (!text || text === "[DONE]") return { kind: "skip" };

  try {
    return { kind: "event", evt: JSON.parse(text) };
  } catch {
    if (/\[ERROR\]/i.test(text)) {
      return { kind: "error", message: text.replace(/^\[ERROR\]:\s*/i, "").trim() };
    }
    return { kind: "skip" };
  }
}

/** 提取完整 SSE 帧中的 data 载荷；无 data 行时返回 null。 */
export function readSseData(frame) {
  const text = String(frame ?? "").replace(/^\uFEFF/, "");
  const data = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
  }
  return data.length > 0 ? data.join("\n") : null;
}

/**
 * 按 SSE 规范解析一个完整帧（不含空行分隔符）。
 *
 * 注释行忽略；多个 data: 行以 \n 连接；event:/id:/retry: 是合法元数据，
 * 本协议只消费 data 载荷，因此解析时不将元数据混进 JSON。
 *
 * @param {string} frame 单个 SSE 帧，可带 CRLF / LF / CR 行尾。
 * @returns {{ kind: "event", evt: object } | { kind: "error", message: string } | { kind: "done" } | { kind: "skip" }}
 */
export function parseSseFrame(frame) {
  const payload = readSseData(frame);
  if (payload === null) return { kind: "skip" };
  const text = payload.trim();
  if (text === "[DONE]") return { kind: "done" };
  return parseSseData(text);
}

/** 创建增量 SSE 分帧器，统一处理 LF、CRLF、CR 及跨分片混合行尾。 */
export function createSseFrameParser({
  maxLineChars = MAX_SSE_LINE_CHARS,
  maxFrameChars = MAX_SSE_FRAME_CHARS,
} = {}) {
  let line = "";
  let lines = [];
  let frameChars = 0;
  let skipLf = false;

  const dispatch = (frames) => {
    if (lines.length > 0) frames.push(lines.join("\n"));
    lines = [];
    frameChars = 0;
  };
  const consumeLine = (frames) => {
    if (line.length > maxLineChars) throw sseLimitError("单行");
    if (line === "") {
      dispatch(frames);
    } else {
      const nextSize = frameChars + line.length + (lines.length > 0 ? 1 : 0);
      if (nextSize > maxFrameChars) throw sseLimitError("单帧");
      lines.push(line);
      frameChars = nextSize;
    }
    line = "";
  };

  return {
    push(chunk) {
      const frames = [];
      const text = String(chunk ?? "");
      for (const ch of text) {
        if (skipLf) {
          skipLf = false;
          if (ch === "\n") continue;
        }
        if (ch === "\r") {
          consumeLine(frames);
          skipLf = true;
        } else if (ch === "\n") {
          consumeLine(frames);
        } else {
          line += ch;
          if (line.length > maxLineChars) throw sseLimitError("单行");
        }
      }
      return frames;
    },
    finish() {
      const frames = [];
      consumeLine(frames);
      // EOF 也相当于帧边界：最后一行可能没有换行符，不能只入队而不 dispatch。
      dispatch(frames);
      return frames;
    },
  };
}

/** 在统一超时/中止预算内读取 Response 正文，并显式释放 reader。 */
export async function readResponseText(
  response,
  { timeoutMs = 30_000, signal, maxBytes = 4 * 1024 * 1024 } = {},
) {
  if (!response?.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let timer = null;
  let rejectAbort;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  abortPromise.catch(() => {});
  const onAbort = () => {
    const error = Object.assign(new Error("请求被中止"), { name: "AbortError" });
    rejectAbort(error);
    try { void reader.cancel(error).catch(() => {}); } catch {}
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`正文读取超过 ${timeoutMs}ms`), { name: "TimeoutError" });
      rejectAbort(error);
      try { void reader.cancel(error).catch(() => {}); } catch {}
    }, timeoutMs);
  }

  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        const error = Object.assign(new Error("响应正文过大"), { name: "ResponseTooLarge" });
        try { void reader.cancel(error).catch(() => {}); } catch {}
        throw error;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
    try { reader.releaseLock(); } catch {}
  }
}

/**
 * 判断响应是否为 SSE 流。
 *
 * 上游偶尔会用 HTTP 200 + JSON 体返回错误（典型如凭证失效），
 * 这种响应不能被当成 SSE 帧解析。content-type 缺失时按非流式响应读取正文，
 * 让 JSON 信封仍能进入 parseErrorBody / parseOutcomeBody。
 *
 * @param {Response} res fetch 响应。
 * @returns {boolean} true 表示可以按 SSE 流读取。
 */
export function isSseResponse(res) {
  const ct = String(res?.headers?.get?.("content-type") || "").toLowerCase();
  return ct.includes("text/event-stream");
}

/**
 * 解析上游用 JSON 体返回的错误（HTTP 状态码可能是 200）。
 *
 * @param {string} text 响应体文本。
 * @returns {{ code: string, message: string } | null} 不是错误体时返回 null。
 */
export function parseErrorBody(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;

  let obj;
  try {
    obj = JSON.parse(t);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const code = obj.code ?? obj.Error?.Code ?? obj.error?.code ?? obj.Error?.code;
  const message = obj.message ?? obj.Message ?? obj.error?.message ?? obj.Error?.Message;
  if (code == null && message == null) return null;

  return { code: String(code ?? ""), message: String(message ?? "") };
}

/**
 * 把响应体压成人读的错误预览：HTML 先剥标签（脚本整块去掉），空白折叠，截断。
 * 用于 200 + 非 SSE 体的报错文案，让「上游到底回了什么」可诊断（登录页 / 风控文案 / JSON 错误）。
 *
 * @param {string} text 响应体。
 * @param {number} [limit] 保留的最大字符数，默认 200。
 * @returns {string} 空体返回 ""。
 */
export function previewBody(text, limit = 200) {
  let t = String(text ?? "").trim();
  if (!t) return "";
  if (/<[a-zA-Z/!]/.test(t)) {
    t = t
      .replace(/<script[\s\S]*?<\/script\s*>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (t.length > limit) t = t.slice(0, limit) + "…";
  return t;
}

/**
 * 尝试把 200 JSON 响应体解析成「成功的非流式结果信封」：
 *   {"code":0,"data":{"action":"completion","taskCompletion":"..."}}
 *   {"code":0,"data":{"action":"review","tool":{...}}}
 *
 * 上游偶尔在请求 stream:true 时仍回完整结果（非流式形态，见 refs/orcaterm2api 协议注释），
 * 以及会话续传等场景。只有 body 是对象、code 为 0/缺省、且 data 含协议字段时才算成功结果；
 * 错误信封（code≠0）、HTML、空体一律返回 null，交给 parseErrorBody 与通用报错处理。
 *
 * @param {string} text 响应体。
 * @returns {object|null} 成功时返回内层 data，否则 null。
 */
export function parseOutcomeBody(text) {
  let obj;
  try {
    obj = JSON.parse(String(text ?? "").trim() || "null");
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const code = obj.code ?? obj.Error?.Code ?? obj.error?.code ?? null;
  if (code != null && Number(code) !== 0) return null;
  const data = obj.data ?? obj.Data ?? null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (!("action" in data) && !("tool" in data) && !("taskCompletion" in data) && !("question" in data)) return null;
  return data;
}

/** 判断一条上游错误是否属于凭证问题。 */
export function isCredentialError(code, message) {
  const text = `${code} ${message}`.toLowerCase();
  // 收紧：去掉裸 "credential"/"登录"/"凭证"，避免把业务文案（如「请登录查看」「凭证数量不足」）
  // 误判为凭证错误而触发无谓的强制续期/冷却。保留常见真实凭证错误措辞。
  return /invalid or expired accesstoken|unauthor|token.*(expired|invalid)|(expired|invalid).*token|session[_\s-]?expired|invalid[_\s-]?refresh[_\s-]?token|登录(?:已)?(?:过期|失效)|未登录|重新登录|(?:无效|失效|过期)凭证|凭证(?:已)?(?:无效|失效|过期|错误)/.test(text);
}

/**
 * 把凭证类错误归一化成稳定标识，供降级链判断。
 *
 * 注意：`10050000` 本身不代表凭证问题（也可能是 NEED_UIN_AND_SKEY 之类的业务错误），
 * 所以只在伴随 token/session 措辞时才归类。
 *
 * @param {string} code 错误码。
 * @param {string} message 错误文本。
 * @returns {"SESSION_EXPIRED"|"INVALID_REFRESH_TOKEN"|"INVALID_CREDENTIAL"|""}
 */
export function credentialErrorCode(code, message) {
  const text = `${code} ${message}`.toLowerCase();
  if (/session[_\s-]?expired|登录.*(?:过期|失效)|(?:过期|失效).*登录/.test(text)) return "SESSION_EXPIRED";
  if (/invalid[_\s-]?refresh[_\s-]?token|refresh[_\s-]?token.*invalid/.test(text)) return "INVALID_REFRESH_TOKEN";
  if (isCredentialError(code, message)) return "INVALID_CREDENTIAL";
  return "";
}

/** finish_reason 字段别名：不同网关/版本写法不一致，按顺序取第一个非空值。 */
const FINISH_REASON_KEYS = ["finish_reason", "finishReason", "stop_reason", "stopReason"];

/**
 * 从一帧上游事件里提取 finish_reason（原始字符串，未归类）。
 *
 * 兼容三种落位：事件顶层、`data` / `outcome` / `result` 内层；
 * 数值型（部分网关用数字枚举）统一转字符串。取不到返回 null。
 *
 * @param {object} evt parseSseData 得到的 event 对象。
 * @returns {string|null}
 */
export function readFinishReason(evt) {
  if (!evt || typeof evt !== "object" || Array.isArray(evt)) return null;
  for (const source of [evt, evt.data, evt.outcome, evt.result]) {
    if (!source || typeof source !== "object") continue;
    for (const key of FINISH_REASON_KEYS) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
  }
  return null;
}

/**
 * 把 finish_reason 归一成终态类别：
 * - truncated：长度/token 上限截断（length、max_tokens、too_long、truncated…）
 * - stop：正常说完（stop、end、complete、finished、normal、ok、done…）
 * - filtered：内容过滤 / 拒答（filter、sensitive、blocked、refusal、censor…）
 * - other：已知取值但不属于以上三类
 * - none：上游没给 finish_reason
 *
 * 关键区分：畸形信封（结构不闭合、没有 finish_reason）不能算截断，
 * 必须是「上游已宣告结束、但输出被长度截断」才算 truncated。
 *
 * @param {string|null} reason readFinishReason 的原始值。
 * @returns {"truncated"|"stop"|"filtered"|"other"|"none"}
 */
export function classifyFinishReason(reason) {
  const text = String(reason ?? "").trim().toLowerCase();
  if (!text) return "none";
  if (text.includes("length") || text.includes("max_token") || text.includes("token_limit") || text.includes("too_long") || text.includes("truncat")) return "truncated";
  if (text.includes("filter") || text.includes("sensitive") || text.includes("blocked") || text.includes("refusal") || text.includes("censor")) return "filtered";
  if (text.includes("stop") || text.includes("end") || text.includes("complete") || text.includes("finished") || text.includes("normal") || text.includes("done") || text === "ok") return "stop";
  return "other";
}

