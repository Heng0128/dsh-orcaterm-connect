/**
 * adapter/finish.js —— 收尾与错误映射层。
 *
 * 归置内容：终态映射 settleFinish(run)、限流冷却（recordRateLimitHint /
 * rateLimitError / throwIfRateLimited）、上游错误分类与重试判定纯函数。
 *
 * 全部函数首参 host（适配器实例）或 run（本轮流状态箱），只持引用不复制状态；
 * 本模块不导入 adapter/ 内其它层，避免循环依赖。
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders, resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { createService } from "../service.js";
import { createPanelHandler } from "../panel-api.js";
import { askTextOf, createEnvelopeStreamer, extractAnswer, parseToolCall } from "../envelope.js";
import { createSessionResolver } from "../session-map.js";
import {
  collectImageFiles,
  contextLimitMessage,
  findTrailingToolResults,
  isContextOverflowError,
  supportsImages,
  systemInstructionOf,
  textOf,
  toAcpEnvelope,
  trimHistory,
} from "../messages.js";
import {
  authHeaders,
  buildBody,
  chatUrl,
  createSseFrameParser,
  isCredentialError,
  isSseResponse,
  MAX_SSE_BYTES,
  parseErrorBody,
  parseOutcomeBody,
  parseSseFrame,
  previewBody,
  readResponseText,
  readSseData,
} from "../protocol.js";
import { describeNetError } from "../proxy-http.js";
import { backoffMs, delay } from "../retry.js";
import { cleanTitle, firstLineTitle, lastUserMessage, TITLE_CONTRACT } from "../title.js";

export const MAX_RETRY_AFTER_MS = 2_147_483_647;

export function streamTimeoutReason(message, detail) {
  const failure = { message, code: "TIMEOUT" };
  // 诊断字段随原因一起上抛：面板/日志能直接看出是哪一段预算、收了多少字节、续了几次。
  if (detail && typeof detail === "object") failure.timeout = { ...detail };
  return {
    kind: "error",
    reason: { kind: "error", failure },
  };
}

/**
 * 有产出时的超时收口：不把整轮判失败，而是保留已产出内容并标记可继续。
 * 与 streamTimeoutReason 的区别仅在终态 kind：stop 会让宿主保留文本与思考片段，
 * truncated/timeout 让上层知道「这是被打断的、可以继续写」，而不是正常说完。
 */
export function streamTimeoutPartialFinish(detail, notice) {
  const reason = { kind: "stop", truncated: true };
  if (notice) reason.message = notice;
  if (detail && typeof detail === "object") reason.timeout = { ...detail };
  return { kind: "stop", reason };
}

/** DSH 只接受正有限延迟；超过定时器上限的提示按未知处理，避免等待溢出。 */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const ms = Number(raw) * 1000;
    return Number.isFinite(ms) && ms > 0 && ms <= MAX_RETRY_AFTER_MS ? ms : null;
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  const remaining = at - now;
  return remaining > 0 && remaining <= MAX_RETRY_AFTER_MS ? remaining : null;
}

export function retryAfterMsOf(response, now = Date.now()) {
  return parseRetryAfterMs(response?.headers?.get?.("retry-after"), now);
}

export function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("请求被中止"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("请求被中止"));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export function snapshotRuntime(runtime) {
  const snapshot = { ...runtime };
  if (Array.isArray(snapshot.disabledModels)) snapshot.disabledModels = [...snapshot.disabledModels];
  return snapshot;
}

export function isDefinitelyUnsent(error) {
  if (error?.proxyRequestSent) return false;
  const code = error?.code ?? error?.cause?.code;
  return new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]).has(code);
}

export function numericCode(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return NaN;
  const code = Number(value);
  return Number.isInteger(code) ? code : NaN;
}

/** 仅明确拒收可重放；超时、冲突类 4xx 与 5xx 均可能已执行非幂等 review。 */
export function isExplicitToolResultRejection({ status, code, message } = {}) {
  const httpStatus = numericCode(status);
  // 外层 5xx 一律视为不确定，即使内层文案像业务错误，也不能证明 review 未执行。
  if (httpStatus >= 500 && httpStatus <= 599) return false;
  if (isCredentialError(code, message)) return true;
  for (const value of [httpStatus, code]) {
    const numeric = numericCode(value);
    if (numeric >= 400 && numeric <= 499 && ![408, 409, 425].includes(numeric)) return true;
  }
  return false;
}


// ---- 限流冷却（原 OrcaTermAdapter 方法，逐字迁移）----
export function recordRateLimitHint(host, response) {
    const now = Date.now();
    const retryAfterMs = retryAfterMsOf(response, now);
    if (retryAfterMs === null) return null;
    host.rateLimitUntil = Math.max(host.rateLimitUntil, now + retryAfterMs);
    return retryAfterMs;
}

export function rateLimitError(host) {
    const remainingMs = host.rateLimitUntil - Date.now();
    if (remainingMs <= 0) return null;
    return new LlmError(
      `orcaterm: 上游限流冷却中，请在 ${Math.ceil(remainingMs / 1000)} 秒后重试。`,
      "RATE_LIMIT",
      { status: 429, providerRetryAfterMs: remainingMs }
    );
}

export function throwIfRateLimited(host) {
    const error = host.rateLimitError();
    if (error) throw error;
}

// ---- 终态映射（streamChunks 尾部收尾逻辑）----
  /**
   * 收尾：把本轮流式状态映射成终态 finish 事件。
   * 只读 run.st（取其引用，不复制状态），事件字段与顺序与原尾部实现逐字一致。
   */
export function* settleFinish(run) {
    const { st } = run;
    if (st.finish?.kind === "aborted") {
      yield { type: "finish", reason: { kind: "aborted", failure: { message: "用户中止", code: "ABORTED" } } };
      return;
    }
    if (st.finish?.kind === "error") {
      yield { type: "finish", reason: st.finish.reason };
      return;
    }
    // 超时但有产出：保留已产出内容收口成 stop，并带 truncated/timeout 诊断，
    // 让用户看到「已保留 + 可继续」，而不是整轮失败丢掉已经生成的内容。
    if (st.finish?.kind === "stop" && st.finish.reason) {
      yield { type: "finish", reason: st.finish.reason };
      return;
    }
    if (st.empty) {
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            message: "orcaterm: 模型没有返回任何内容（可能限流，或 token 被轮换、自动重试也没拿到内容）。请确认 OrcaTerm 调试端口已开（设置面板点「启动 OrcaTerm」），稍后再试。",
            code: "EMPTY_RESPONSE",
          },
        },
      };
      return;
    }
    yield { type: "finish", reason: { kind: st.finish?.kind || "stop" } };
}
