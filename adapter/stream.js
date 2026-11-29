/**
 * adapter/stream.js —— 流式主流程层。
 *
 * 归置内容：streamChunks 编排（凭证 / 会话 / 请求体 / 重试降级 / 消费 / 收尾接线）、
 * 帧处理 handleFrames、SSE 泵 pumpStream。
 *
 * 编排函数首参 host（适配器实例），本轮流可变状态全部装在 run 里；其余各层在编排
 * 内部经工厂装配，只共享 run 的引用。依赖方向：stream → {prompt,tools,emit,nonstream,finish}（无环）。
 */
import { randomUUID } from "node:crypto";
import { LlmError, attributionHeaders } from "@deepseek-ai/dsh-llm";

import { createEnvelopeStreamer, extractAnswer, isProtocolEnvelopeText, parseToolCall } from "../envelope.js";

import { TOOL_NOT_ALLOWED } from "../tool-prompt.js";
import { buildToolReceipt } from "../tool-receipt.js";
import { contextLimitMessage, isContextOverflowError, supportsImages } from "../messages.js";
import {
  authHeaders,
  buildBody,
  chatUrl,
  classifyFinishReason,
  createSseFrameParser,
  isCredentialError,
  isSseResponse,
  MAX_SSE_BYTES,
  parseErrorBody,
  parseOutcomeBody,
  parseSseFrame,
  previewBody,
  readFinishReason,
  readResponseText,
  readSseData,
} from "../protocol.js";
import { describeNetError } from "../proxy-http.js";
import { backoffMs, delay } from "../retry.js";

import { isDefinitelyUnsent, isExplicitToolResultRejection, snapshotRuntime, streamTimeoutPartialFinish, streamTimeoutReason } from "./finish.js";
import { collectPromptImages, createPromptContext } from "./prompt.js";
import { createToolResultLedger, resolveToolFollowUp } from "./tools.js";
import { createEmitLayer } from "./emit.js";
import { createNonStreamLayer } from "./nonstream.js";
import { createUsageMeter } from "./token-usage.js";

const NARRATIVE_SILENCE_MS = 800;
// SSE 软预算由 runtime 配置；缺省值同时兼容未合入新配置字段的独立运行环境。
const DEFAULT_STREAM_TOTAL_TIMEOUT_MS = 240000;
// 软预算续期累计的硬顶默认值（30 分钟）：活跃状态下也不能无限拖。
const DEFAULT_STREAM_HARD_TIMEOUT_MS = 1800000;
// SSE 空闲预算默认值（2 分钟）：与响应头超时彻底解耦，不再复用 connectTimeoutMs。
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120000;
// 每次续期追加的额度 = 软预算 × 该比例（默认 240000 → 每次 +120000）。
const STREAM_RENEWAL_RATIO = 0.5;

/** 流超时预算解析：undefined/NaN 回落默认值，0 表示不限制（不能像旧实现那样回落到默认）。 */
function resolveStreamBudget(value, fallback) {
  if (Number.isFinite(value) && value >= 0) return value;
  return fallback;
}

/**
 * 本轮调用的对外出口：在内层编排外面套一层用量计量。
 *
 * 上游协议没有 token 计数，宿主状态栏的 tok/s、token 总量、上下文占比都取自
 * `{ type: "usage" }` chunk，这里按文本量估算后补发一条，位置严格落在终态
 * finish 之前（宿主契约：usage 必须在 finish 前，finish 之后不得再有 chunk）。
 * 计量覆盖流式与非流式两条出口（非流式也是从内层同一个生成器发出）。
 */
export async function* streamChunks(host, options, runtimeSnapshot) {
  const meter = createUsageMeter();
  let usageSent = false;
  for await (const chunk of streamChunksCore(host, options, runtimeSnapshot, meter)) {
    if (chunk?.type === "finish") {
      if (!usageSent) {
        usageSent = true;
        const usage = meter.build();
        if (usage) yield { type: "usage", usage };
      }
    } else {
      meter.measure(chunk);
    }
    yield chunk;
  }
}

async function* streamChunksCore(host, options, runtimeSnapshot, meter) {
    // ---- 装箱（refactor-plan 第 1 步）：run 持有本流全部可变状态，供后续按层传递 ----
    // st / diag / attempt 用下方别名保持原对象引用；attempt 级标量直接作为 run.attempt 的普通字段。
    const run = { st: {}, attempt: { usedModel: null, response: null, lastError: null } };
    const service = host.options.service;
    const envelopeOptions = { imageAccessResolver: host.options.imageAccessResolver };
    const signal = options.signal;
    const throwIfAborted = () => {
      if (signal?.aborted) throw new LlmError("orcaterm: 请求被中止", "ABORTED");
    };
    throwIfAborted();
    host.throwIfRateLimited();
    await service.ready();
    throwIfAborted();
    const runtime = runtimeSnapshot ?? snapshotRuntime(service.getRuntime());
    // 一次调用只捕获一次请求身份，后续配置切换不得改写正文、诊断与 usage。
    const requestedModel = options.model || runtime.model;
    const callStartedAt = Date.now();

    let cred = null;
    let token = null;
    let userId = "";
    let authInfo = { degraded: false, fromSource: "" };
    try {
      const auth = await service.acquireToken({ proxyMode: runtime.proxy });
      cred = auth.cred;
      token = auth.token;
      userId = auth.userId || "";
      authInfo = { degraded: !!auth.degraded, fromSource: auth.fromSource || "" };
      // 桌面端 token 被轮换/失效时，service.acquireToken 会自动顺延到 session/console，
      // 并通过 auth.degraded / auth.fromSource 暴露来源，供面板诊断。
    } catch (error) {
      throw new LlmError(`orcaterm: ${error?.message ?? error}`, "INVALID_CREDENTIAL", { cause: error });
    }
    throwIfAborted();

    let seqId = randomUUID();
    const resolved = host.options.sessionResolver.resolve(options);
    const { cid, source: cidSource, parentCid } = resolved;

    // 会话标题等辅助请求：DSH 把指令放在 options.system，消息里只有用户文本。
    // 1) 只转发指令，模型看到的是裸的「生成标题」请求，弱模型便自己加
    //    「会话标题：」这类前缀，被 DSH 原样收进标题 —— 这里追加硬性输出契约。
    // 2) 标题必须与主对话彻底隔离：不注工具、不发图片、不带历史，会话 id 由
    //    session-map 派生成独立的 *-aux-session-title。上游按 conversationId 维护
    //    上下文，共用同一个 cid 会把「给这句话起标题」写进主对话历史，主对话再发
    //    「你好」就被当成标题请求的延续回答，即「你好 → 打招呼」的根因。
    const isTitlePurpose = options.purpose === "session-title";
    const isCompactionPurpose = options.purpose === "compaction";
    const isAuxiliaryPurpose = isTitlePurpose || isCompactionPurpose;
  // ---- 提示词 / 图片 / 工具回灌：装配层（adapter/prompt.js、adapter/tools.js）----
  const promptCtx = createPromptContext({ options, runtime, isTitlePurpose, isAuxiliaryPurpose, envelopeOptions });
  const { trimCurrentHistory, systemPrompt, tools, toolPrompt, allowedTools, toolResults, isToolFollowUp } = promptCtx;
  let promptText = promptCtx.promptText;
  let trimInfo = promptCtx.trimInfo;

  const imageCtx = await collectPromptImages({
    options,
    runtime,
    service,
    requestedModel,
    isToolFollowUp,
    systemPrompt,
    toolPrompt,
    isAuxiliaryPurpose,
    throwIfAborted,
  });
  const { imageFiles, imageSkipped, imageNotice, emphasis } = imageCtx;

  const followUp = resolveToolFollowUp({
    host,
    options,
    toolResults,
    isToolFollowUp,
    trimInfo,
    promptText,
    trimCurrentHistory,
    envelopeOptions,
  });
  const { reviewTool, reviewResult, toolResultLeases } = followUp;
  promptText = followUp.promptText;
  trimInfo = followUp.trimInfo;

    // 用量计量：提示词定稿（已含系统提示、工具说明、历史与工具结果）后登记输入量，
    // 并标记用途 —— 标题、上下文压缩这类旁路请求不产 usage，免得把上下文占比带偏。
    meter?.setInput(promptText);
    meter?.setPurpose(options.purpose);

    // 档位按「当前模型能力」解析：宿主显式指定 > 按模型配置 > 历史全局兜底 > 模型默认档。
    // 单档模型（如混元4 仅 high）无论传入什么都落回该模型默认档，不会下发不支持的档位。
    const requestedEffort = typeof service.resolveEffort === "function"
      ? service.resolveEffort(requestedModel, options.reasoningEffort)
      : { model: requestedModel, effort: options.reasoningEffort ?? runtime.reasoningEffort, source: "runtime", fallback: false };

    run.diag = {
      cid,
      cidSource,
      model: requestedModel,
      // 本轮实际下发的推理档位与来源（model=按模型配置、override=宿主显式指定、global=历史全局兜底）。
      effort: requestedEffort.effort,
      effortSource: requestedEffort.source,
      effortFallback: requestedEffort.fallback,
      // mode：本轮凭证通道（session / console），与「模型被关闭」是两回事——前者是拿不到凭证，后者是用户停用。
      mode: cred?.mode || "",
      cidIsolated: Boolean(parentCid),
      parentCid: parentCid || "",
      purpose: isTitlePurpose ? "session-title" : (typeof options.purpose === "string" ? options.purpose : ""),
      optionKeys: Object.keys(options || {}),
      promptChars: promptText.length,
      messageCount: Array.isArray(options.messages) ? options.messages.length : 0,
      toolCount: tools.length,
      toolNames: tools.slice(0, 8).map((t) => t.name),
      // 被现有过滤静默丢弃的工具数（不影响下发行为，只补观测缺口）。
      toolDropped: promptCtx.toolDropped ?? 0,
      // 宿主工具数组结构指纹：仅进程内首次见到非空 tools 时有值（见 tool-shape.js），其余轮次省略。
      toolShape: promptCtx.toolShape || undefined,
      isToolFollowUp,
      contextTrimmed: trimInfo.trimmed,
      contextDropped: trimInfo.dropped,
      contextBeforeChars: trimInfo.beforeChars,
      contextAfterChars: trimInfo.afterChars,
      imageCount: imageFiles.length,
      imageSkipped,
      fallbackConfigured: Boolean(runtime.fallbackModel),
      maxRetries: runtime.maxRetries,
      credentialDegraded: authInfo.degraded,
      credentialSource: authInfo.fromSource,
      upstreamProxy: (await service.resolveProxy(runtime.proxy)) || "direct",
    };
    // 装箱别名：st / diag 仍是同一个对象引用，后续所有 `st.x` / `diag.x` 赋值零改动。
    const { st, diag } = run;
    throwIfAborted();

    const requestBody = buildBody({
      cid,
      userId,
      model: requestedModel,
      seqId,
      input: promptText,
      inputType: reviewTool ? "review" : "start",
      tool: reviewTool,
      toolResult: reviewResult,
      emphasisPrompt: emphasis,
      files: imageFiles,
      maxTokens: options.maxTokens,
      reasoningEffort: requestedEffort.effort,
    });

  // ---- 工具结果账本 + 事件发射层（adapter/tools.js、adapter/emit.js）----
  const ledger = createToolResultLedger(host, run, toolResultLeases);
  const emitLayer = createEmitLayer({ host, run, runtime, isTitlePurpose, service, toolDefs: tools });
  const { resetPumpState } = emitLayer;

    // ---- 请求 + 消费：出口统一记一次 usage（覆盖所有硬失败 throw 与正常消费，恰好一次/调用） ----
    run.attempt.usedModel = requestedModel;
    const connectTimeoutMs = Number.isFinite(runtime.connectTimeoutMs) ? runtime.connectTimeoutMs : 60000;
    // 标题是旁路辅助请求：用户不盯它，但它空着会一直显示「未命名会话」。
    // 与主对话共用 60s 超时 + 2 次重试时，最坏要等 3 分钟才落一次失败，
    // 所以标题走独立短超时且不重试——失败就放弃本轮，等下条消息再补。
    const attemptTimeoutMs = isTitlePurpose
      ? (Number.isFinite(runtime.titleTimeoutMs) ? runtime.titleTimeoutMs : 15000)
      : connectTimeoutMs;
    const configuredStreamTotalTimeoutMs = resolveStreamBudget(runtime.streamTotalTimeoutMs, DEFAULT_STREAM_TOTAL_TIMEOUT_MS);
    // 标题是辅助请求，除了遵循配置值，还不能超过自身短超时的 4 倍（0=不限制时同样收敛到该上限）。
    const streamTotalTimeoutMs = isTitlePurpose
      ? Math.min(configuredStreamTotalTimeoutMs > 0 ? configuredStreamTotalTimeoutMs : attemptTimeoutMs * 4, attemptTimeoutMs * 4)
      : configuredStreamTotalTimeoutMs;
    // 空闲预算独立配置；标题请求沿用自身短超时，避免旁路请求长期占着连接。
    const streamIdleTimeoutMs = isTitlePurpose
      ? Math.min(resolveStreamBudget(runtime.streamIdleTimeoutMs, DEFAULT_STREAM_IDLE_TIMEOUT_MS) || attemptTimeoutMs, attemptTimeoutMs)
      : resolveStreamBudget(runtime.streamIdleTimeoutMs, DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    // 硬顶对标题请求同样收敛：标题不值得等 30 分钟。
    const streamHardTimeoutMs = isTitlePurpose
      ? attemptTimeoutMs * 4
      : resolveStreamBudget(runtime.streamHardTimeoutMs, DEFAULT_STREAM_HARD_TIMEOUT_MS);
    // 只有「无副作用且无中断风险」的请求才允许首字节前超时重放：
    // 标题请求不重试；工具结果回灌可能已被上游消费，重放等于重复提交。
    const streamReplayable = !isTitlePurpose && !isToolFollowUp && !(reviewTool && ledger.possiblySent);

  // ---- 流式层 / 非流式层（adapter/stream.js、adapter/nonstream.js）----
  const streamLayer = createStreamLayer({
    host, run, runtime, isTitlePurpose, service, emitLayer, attemptTimeoutMs,
    streamTotalTimeoutMs, streamIdleTimeoutMs, streamHardTimeoutMs, streamReplayable, signal, trimInfo, allowedTools,
  });
  const nonStreamLayer = createNonStreamLayer({
    host, run, runtime, isTitlePurpose, service, allowedTools, requestedModel, emitLayer,
  });

    try {
      // ---- 请求：带重试与备用模型降级 ----
      // disabledModels 只裁剪 listModels 目录；dsh-llm 允许精确 id 路由到未列出模型。
      // 主请求必须保留 resolveModel 的同一 id，不能因停用而静默替换模型或能力。
      const candidates = [requestedModel];
      // 备用模型只用于主模型请求失败后的恢复，不参与停用模型的静默迁移。
      if (
        runtime.fallbackModel &&
        runtime.fallbackModel !== requestedModel &&
        !(runtime.disabledModels || []).includes(runtime.fallbackModel)
      ) {
        candidates.push(runtime.fallbackModel);
      }

      const maxRetries = isTitlePurpose ? 0 : runtime.maxRetries;

      requestLoop: for (const candidate of candidates) {
        // 401/403 时只强制续期并重发一次，避免上游持续拒绝导致无限刷新。
        // 每个候选模型独立计数：否则主模型用掉唯一一次续期后，fallback 遇 401 将不再刷新。
        let credentialRetried = false;
        let credentialResendPending = false;
        run.attempt.usedModel = candidate;
        requestBody.user.setting.model = candidate;
        // 备用模型档位集合可能更小（如混元4 仅 high）：按候选模型能力重算，绝不下发其不支持的档位。
        if (typeof service.resolveEffort === "function") {
          const candidateEffort = service.resolveEffort(candidate);
          requestBody.user.setting.modelDesc.kwargs.reasoning_effort = candidateEffort.effort;
          diag.effort = candidateEffort.effort;
          diag.effortSource = candidateEffort.source;
          diag.effortFallback = candidateEffort.fallback;
        }
        const candidateSupportsImages = supportsImages(candidate);
        const candidateImageFiles = candidateSupportsImages ? imageFiles : [];
        const candidateImageNotice = !candidateSupportsImages && imageFiles.length > 0
          ? `【系统提示：当前备用模型 ${candidate} 不支持图片识别，本轮图片未发送】\n请在回答开头用一句话如实告知用户这些图片没有送到你这里、你看不到图片内容，再回答其余问题。不要假装看过图片。`
          : imageNotice;
        requestBody.input.files = candidateImageFiles;
        requestBody.input.emphasisPrompt = [systemPrompt, toolPrompt, candidateImageNotice].filter(Boolean).join("\n\n");
        diag.imageCount = candidateImageFiles.length;
        diag.imageSkipped = !candidateSupportsImages && imageFiles.length > 0
          ? [{ reason: `当前备用模型 ${candidate} 不支持图片识别，已忽略图片` }]
          : imageSkipped;
        service.noteCall(diag);

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          throwIfAborted();
          host.throwIfRateLimited();
          const proxyCooldown = service.getProxyCooldown?.(cred, runtime.proxy);
          if (proxyCooldown) {
            const remainingMs = Math.max(1, proxyCooldown.until * 1000 - Date.now());
            throw new LlmError(
              `orcaterm: 代理出口冷却中，请在 ${Math.ceil(remainingMs / 1000)} 秒后重试。`,
              "TRANSPORT",
              { providerRetryAfterMs: remainingMs },
            );
          }
          const attemptController = new AbortController();
          const onOuterAbort = () => attemptController.abort();
          signal?.addEventListener?.("abort", onOuterAbort, { once: true });
          const timer = setTimeout(() => attemptController.abort(), attemptTimeoutMs);

          try {
            if (reviewTool) ledger.possiblySent = true;
            run.attempt.response = await service.upstreamFetch(chatUrl(cred), {
              method: "POST",
              headers: {
                ...authHeaders({ cred, token, seqId }),
                ...attributionHeaders(),
              },
              body: JSON.stringify(requestBody),
              signal: attemptController.signal,
            }, runtime.proxy);
            credentialResendPending = false;
          } catch (error) {
            if (reviewTool && isDefinitelyUnsent(error)) ledger.possiblySent = false;
            if (signal?.aborted) throw new LlmError("orcaterm: 请求被中止", "ABORTED", { cause: error });
            const timedOut = attemptController.signal.aborted;
            // 带上真实根因（代理通道断了 / 直连 DNS 失败等），而不是只丢一句「无法连接」。
            const netDetail = error?.proxyFallback ? error.message : describeNetError(error);
            const proxyFailure = service.recordProxyFailure?.(cred, runtime.proxy, error) === true;
            if (error?.proxyRequestSent || reviewTool) {
              run.attempt.lastError = new LlmError(
                error?.proxyRequestSent
                  ? `orcaterm: 代理已转发请求但响应连接中断${netDetail ? `（${netDetail}）` : ""}；为避免重复执行，停止自动重试。`
                  : `orcaterm: 工具结果回灌请求${timedOut ? "超时" : "连接中断"}${netDetail ? `（${netDetail}）` : ""}；为避免重复执行非幂等 review，停止自动重试。`,
                error?.proxyRequestSent ? "TRANSPORT" : timedOut ? "TIMEOUT" : "TRANSPORT",
                { cause: error }
              );
              break requestLoop;
            }
            if (proxyFailure) {
              run.attempt.lastError = new LlmError(
                `orcaterm: 代理出口请求失败${netDetail ? `（${netDetail}）` : ""}；已停止自动重试与备用模型切换。`,
                "TRANSPORT",
                { cause: error, providerRetryAfterMs: 60_000 },
              );
              break requestLoop;
            }
            run.attempt.lastError = new LlmError(
              timedOut
                ? credentialResendPending
                  ? `orcaterm: 凭证续期后的重发在 ${Math.round(attemptTimeoutMs / 1000)} 秒内没有响应，已超时`
                  : `orcaterm: 上游 ${Math.round(attemptTimeoutMs / 1000)} 秒内没有响应，已超时`
                : `orcaterm: 无法连接 ${chatUrl(cred).slice(0, 60)}${netDetail ? `（${netDetail}）` : ""}`,
              timedOut ? "TIMEOUT" : "TRANSPORT",
              { cause: error }
            );
            if (attempt < maxRetries) {
              await delay(backoffMs(attempt), signal);
              continue;
            }
            break;
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener?.("abort", onOuterAbort);
          }

          if (run.attempt.response.ok) {
            // 200 仅代表请求被接收；工具结果要等正文/工具流完整消费后再提交。
            break;
          }

          const status = run.attempt.response.status;
          if (reviewTool && isExplicitToolResultRejection({ status })) ledger.possiblySent = false;
          // 先读响应头：即使错误正文读取超时，明确的限流提示也应留下冷却。
          const retryAfterMs = status === 429 ? host.recordRateLimitHint(run.attempt.response) : null;
          const text = await readResponseText(run.attempt.response, { timeoutMs: attemptTimeoutMs, signal });
          const responseError = parseErrorBody(text);
          if (reviewTool && isExplicitToolResultRejection({
            status,
            code: responseError?.code,
            message: responseError?.message,
          })) ledger.possiblySent = false;

          if (status === 401 || status === 403) {
            if (isTitlePurpose) {
              // 标题是辅助请求：不为它登记废 token（会污染主对话的候选链），也不为它轮换
              // token（上游一换，主对话手里的旧 token 会静默拿到空流，标题反过来打挂主对话）。
              throw new LlmError(
                `orcaterm: 会话标题请求被上游拒绝（HTTP ${status}），已跳过续期以免影响主对话，标题会在下一次请求时重新生成。`,
                "INVALID_CREDENTIAL",
                { status }
              );
            }
            // 服务端已明确拒收这枚 token：登记指纹，后续候选链不再把它透传上来重试。
            service.markTokenRejected(token, `HTTP ${status}`);
            // token 可能已被桌面端轮换（data.bin 不更新）：强制续期一次，成功则用新凭证重发本 attempt。
            if (credentialRetried) {
              throw new LlmError(
                `orcaterm: 凭证已失效（HTTP ${status}），服务端持续拒收当前登录态。请在 OrcaTerm 窗口退出登录后重新登录（微信扫码），插件会自动跟上，无需改配置。`,
                "INVALID_CREDENTIAL",
                { status }
              );
            }
            credentialRetried = true;
            let refreshed = null;
            try {
              refreshed = await service.forceRefreshToken({ proxyMode: runtime.proxy });
            } catch (error) {
              throw new LlmError(
                `orcaterm: 凭证无效（HTTP ${status}），且自动续期失败：${error?.message ?? error}。请在设置面板点「启动 OrcaTerm」打开调试端口让活 token 自动跟上；若 OrcaTerm 自身登录态已失效，在 OrcaTerm 窗口重新登录一次即可。`,
                "INVALID_CREDENTIAL",
                { status, cause: error }
              );
            }
            if (!refreshed?.cred || (refreshed.cred.mode !== "console" && !refreshed.token)) {
              throw new LlmError(
                `orcaterm: 凭证无效（HTTP ${status}），且自动续期未返回可用凭证。请在设置面板点「启动 OrcaTerm」打开调试端口让活 token 自动跟上；若 OrcaTerm 自身登录态已失效，在 OrcaTerm 窗口重新登录一次即可。`,
                "INVALID_CREDENTIAL",
                { status }
              );
            }
            cred = refreshed.cred;
            // 续期拿回来的还是刚才被拒的那枚 token：桌面端 AuthStore 只按本地 exp 判 fresh、
            // 直接 skip refresh，再发一次必然还是 401。这里直接给结论，不把废 token 再透传一轮。
            if (refreshed.token && refreshed.token === token) {
              service.markTokenRejected(refreshed.token, "续期未换出新 token");
              throw new LlmError(
                `orcaterm: 凭证已失效（HTTP ${status}），续期拿回的仍是刚才被拒收的那一枚 token（这不等于服务端把登录态整体作废：桌面端此刻可能仍登录着、CDP 也可能还没暴露新 token）。请先在设置面板点「启动 OrcaTerm」让 CDP 活 token 跟上；若 OrcaTerm 自身登录态也已失效，再在 OrcaTerm 窗口退出登录后重新登录（微信扫码）。`,
                "INVALID_CREDENTIAL",
                { status }
              );
            }
            token = refreshed.token || "";
            userId = refreshed.userId || userId;
            // 重发用新的 seqId，避免被上游按 x-seqid 去重或串会话。
            seqId = randomUUID();
            requestBody.input = { ...requestBody.input, id: seqId };
            attempt -= 1; // 本次凭证修复不消耗重试次数
            credentialResendPending = true;
            continue;
          }
          if (isContextOverflowError(text)) {
            throw new LlmError(contextLimitMessage({ beforeChars: trimInfo.beforeChars, trimmed: trimInfo.trimmed }), "CONTEXT_WINDOW_EXCEEDED", { status });
          }

          const retryable = status === 429 || status >= 500;
          run.attempt.lastError = new LlmError(
            `orcaterm: 上游返回 HTTP ${status}${text ? ` — ${text.slice(0, 200)}` : ""}`,
            status === 429 ? "RATE_LIMIT" : status >= 500 ? "SERVER" : "INVALID_REQUEST",
            { status, ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }) }
          );
          if (reviewTool) break requestLoop;
          if (retryable && attempt < maxRetries) {
            await delay(Math.max(backoffMs(attempt), retryAfterMs ?? 0), signal);
            continue;
          }
          break;
        }

        if (run.attempt.response && run.attempt.response.ok) break;
        run.attempt.response = null;
      }

      if (!run.attempt.response?.ok) throw run.attempt.lastError ?? new LlmError("orcaterm: 请求失败", "UNKNOWN");
      throwIfAborted();

      diag.usedModel = run.attempt.usedModel;
      diag.degraded = run.attempt.usedModel !== requestedModel;
      service.noteCall(diag);

      // 上游有时用 200 + JSON 体返回错误（凭证失效、限流等），不能当 SSE 流解析；
      // 有时则回「成功的非流式结果信封」（{"code":0,"data":{action...}}）——即使请求里写了
      // stream:true（会话续传 / 服务端降级）。两种 JSON 体都不能交给 SSE 帧解析器。
      let nonStreamConsumed = false;
      if (!isSseResponse(run.attempt.response)) {
        const text = await readResponseText(run.attempt.response, { timeoutMs: attemptTimeoutMs, signal });
        const err = parseErrorBody(text);
        if (err && reviewTool && isExplicitToolResultRejection({
          status: run.attempt.response.status,
          code: err.code,
          message: err.message,
        })) ledger.possiblySent = false;
        const preview = previewBody(text);

        const outcomeData = parseOutcomeBody(text);
        if (outcomeData) {
          yield* nonStreamLayer.emitNonStreamOutcome(run, outcomeData);
          nonStreamConsumed = true;
        } else if (err) {
          const credential = isCredentialError(err.code, err.message);
          const detail = err.message || `code ${err.code}`;
          if (!credential) {
            const overflow = isContextOverflowError(detail);
            const rateLimited = Number(err.code) === 429;
            const retryAfterMs = rateLimited ? host.recordRateLimitHint(run.attempt.response) : null;
            throw new LlmError(
              overflow
                ? contextLimitMessage({ beforeChars: trimInfo.beforeChars, trimmed: trimInfo.trimmed })
                : `orcaterm: 上游错误 code ${err.code || "?"} — ${err.message || "未知"}`,
              overflow ? "CONTEXT_WINDOW_EXCEEDED" : rateLimited ? "RATE_LIMIT" : "UNKNOWN",
              {
                status: run.attempt.response.status,
                code: err.code,
                ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }),
              }
            );
          }
          if (isTitlePurpose) {
            // 同 401 分支：标题请求不为它登记废 token、不为它续期，避免影响主对话的凭证链。
            throw new LlmError(
              `orcaterm: 会话标题请求被上游拒绝（${detail}），已跳过续期以免影响主对话，标题会在下一次请求时重新生成。`,
              "INVALID_CREDENTIAL",
              { code: err.code }
            );
          }
          // 登记被拒 token：后续候选链不再把这枚 token 透传上来重试。
          service.markTokenRejected(token, `上游 ${err.code || "凭证错误"}`);
          // token 可能已被桌面端轮换（data.bin 不会更新）：强制续期一次，成功则重发一次请求。
          let retryTimedOut = false;
          try {
            const refreshed = await service.forceRefreshToken({ proxyMode: runtime.proxy });
            // 续期返回同一枚 token：桌面端只看本地 exp 判 fresh、跳过 refresh，
            // 重发必然再被拒。直接给结论，不把废 token 再透传一轮。
            if (refreshed?.token && refreshed.token === token) {
              service.markTokenRejected(refreshed.token, "续期未换出新 token");
              throw new LlmError(
                `orcaterm: 凭证已失效（${detail}），续期拿回的仍是刚才被拒收的同一枚 token。请先在设置面板点「启动 OrcaTerm」让 CDP 活 token 跟上；若桌面端登录态也已失效，再重新登录。`,
                "INVALID_CREDENTIAL",
                { code: err.code }
              );
            }
            if (!refreshed?.cred || (refreshed.cred.mode !== "console" && !refreshed.token)) {
              throw new LlmError(
                `orcaterm: 当前凭证无法自动续期（${detail}）。请粘贴新的 session，或在设置面板启动 OrcaTerm 使用 CDP 活 token。`,
                "INVALID_CREDENTIAL",
                { code: err.code }
              );
            }
            // 重试用新的 seqId，避免被上游按 x-seqid 去重或串会话。
            const retrySeqId = randomUUID();
            requestBody.input = { ...requestBody.input, id: retrySeqId };
            const retryController = new AbortController();
            const onAbort = () => retryController.abort();
            signal?.addEventListener?.("abort", onAbort, { once: true });
            const retryTimer = setTimeout(() => {
              retryTimedOut = true;
              retryController.abort();
            }, attemptTimeoutMs);
            try {
              if (reviewTool) ledger.possiblySent = true;
              const retry = await service.upstreamFetch(chatUrl(refreshed.cred), {
                method: "POST",
                headers: {
                  ...authHeaders({ cred: refreshed.cred, token: refreshed.token || "", seqId: retrySeqId }),
                  ...attributionHeaders(),
                },
                body: JSON.stringify(requestBody),
                signal: retryController.signal,
              }, runtime.proxy);
              clearTimeout(retryTimer);
              if (!retry.ok && reviewTool && isExplicitToolResultRejection({ status: retry.status })) {
                ledger.possiblySent = false;
              }
              if (retry.ok) {
                run.attempt.response = retry;
                cred = refreshed.cred;
                token = refreshed.token || "";
                userId = refreshed.userId || userId;
                if (!isSseResponse(retry)) {
                  const retryText = await readResponseText(retry, { timeoutMs: attemptTimeoutMs, signal });
                  const retryOutcome = parseOutcomeBody(retryText);
                  if (!retryOutcome) {
                    const retryError = parseErrorBody(retryText);
                    if (reviewTool && retryError && isExplicitToolResultRejection({
                      status: retry.status,
                      code: retryError.code,
                      message: retryError.message,
                    })) ledger.possiblySent = false;
                    const retryRateLimited = Number(retryError?.code) === 429;
                    const retryAfterMs = retryRateLimited ? host.recordRateLimitHint(retry) : null;
                    throw new LlmError(
                      retryRateLimited
                        ? `orcaterm: 凭证续期后上游返回限流错误 code ${retryError.code}${retryError.message ? ` — ${retryError.message}` : ""}`
                        : `orcaterm: 凭证已失效（${detail}），自动续期后仍被拒绝：${previewBody(retryText, 160) || `HTTP ${retry.status}`}。`,
                      retryRateLimited
                        ? "RATE_LIMIT"
                        : retryError && isCredentialError(retryError.code, retryError.message)
                          ? "INVALID_CREDENTIAL"
                          : "INVALID_RESPONSE",
                      {
                        status: retry.status,
                        ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }),
                      }
                    );
                  }
                  yield* nonStreamLayer.emitNonStreamOutcome(run, retryOutcome);
                  nonStreamConsumed = true;
                }
              } else {
                const retryRateLimited = retry.status === 429;
                const retryAfterMs = retryRateLimited ? host.recordRateLimitHint(retry) : null;
                const retryText = await readResponseText(retry, { timeoutMs: attemptTimeoutMs, signal });
                if (retryRateLimited) {
                  throw new LlmError(
                    `orcaterm: 凭证续期后上游返回 HTTP 429${retryText ? ` — ${retryText.slice(0, 200)}` : ""}`,
                    "RATE_LIMIT",
                    {
                      status: retry.status,
                      ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }),
                    }
                  );
                }
                // 换了新 token 仍被拒：登记它，别在下一轮再拿这枚 token 去撞同一堵墙。
                service.markTokenRejected(refreshed.token, `续期后仍被拒（${retry.status}）`);
                throw new LlmError(
                  `orcaterm: 凭证已失效（${detail}），自动续期后仍被拒绝：${previewBody(retryText, 160) || `HTTP ${retry.status}`}。续期确实换出了新 token 但仍被拒收，可能是桌面端登录态已失效、也可能是上游接口地址或鉴权方式已变更 —— 暂不能断定服务端把登录态整体作废。请先在设置面板点「启动 OrcaTerm」让 CDP 活 token 跟上；若 OrcaTerm 自身登录态也已失效，再在 OrcaTerm 窗口退出登录后重新登录（微信扫码）。若重登后仍报同一错误，则问题不在账号，而在上游接口地址或鉴权方式已变更（对照 refs/ 下最新实现核实域名），不必反复重登。`,
                  "INVALID_CREDENTIAL",
                  { status: retry.status, code: err.code }
                );
              }
            } finally {
              clearTimeout(retryTimer);
              signal?.removeEventListener?.("abort", onAbort);
            }
          } catch (error) {
            if (reviewTool && isDefinitelyUnsent(error)) ledger.possiblySent = false;
            if (error instanceof LlmError) throw error;
            if (signal?.aborted) throw new LlmError("orcaterm: 请求被中止", "ABORTED", { cause: error });
            if (error?.name === "TimeoutError" || error?.name === "ResponseTooLarge") throw error;
            if (retryTimedOut) {
              throw new LlmError(
                `orcaterm: 凭证续期后的重发在 ${Math.round(attemptTimeoutMs / 1000)} 秒内没有响应，已超时`,
                "TIMEOUT",
                { cause: error }
              );
            }
            throw new LlmError(
              `orcaterm: 凭证已失效（${detail}），且自动续期失败：${error?.message ?? error}。请在设置面板点「启动 OrcaTerm」打开调试端口让活 token 自动跟上；若 OrcaTerm 自身登录态已失效，在 OrcaTerm 窗口重新登录一次即可。若重登后仍报同一错误，则问题不在账号，而在上游接口地址或鉴权方式已变更（对照 refs/ 下最新实现核实域名），不必反复重登。`,
              "INVALID_CREDENTIAL",
              { cause: error }
            );
          }
        }
        if (!nonStreamConsumed && !isSseResponse(run.attempt.response)) {
          // 仍拿不到 SSE：附上响应体预览（HTML 登录页 / 风控文案 / 空体），避免只能看到一句「非流式」。
          // 续期重发成功时 response 已被替换为新响应，这里不抛，直接落到下方统一消费。
          throw new LlmError(
            `orcaterm: 上游返回了非流式响应（HTTP ${run.attempt.response.status}）${preview ? ` — 响应体：${preview}` : "（响应体为空）"}`,
            "INVALID_RESPONSE",
            { status: run.attempt.response.status, bodyPreview: preview }
          );
        }
        throwIfAborted();
        if (
          nonStreamConsumed && !st.empty &&
          (st.finish?.kind === "stop" || st.finish?.kind === "tool-calls")
        ) {
          ledger.commit();
        }
      }

      if (!run.attempt.response.body) throw new LlmError("orcaterm: 响应没有 body", "INVALID_RESPONSE");

      // 首字节前超时属于「无产出、无副作用」的可重放失败：按与首轮候选链一致的规则重发，
      // 而不是把整轮直接判死。当前候选的重试份额用尽后切备用模型。
      let replayUsed = 0;
      let replayCandidateIndex = Math.max(0, candidates.indexOf(run.attempt.usedModel));
      const applyReplayCandidate = (candidate) => {
        run.attempt.usedModel = candidate;
        requestBody.user.setting.model = candidate;
        if (typeof service.resolveEffort === "function") {
          const candidateEffort = service.resolveEffort(candidate);
          requestBody.user.setting.modelDesc.kwargs.reasoning_effort = candidateEffort.effort;
          diag.effort = candidateEffort.effort;
          diag.effortSource = candidateEffort.source;
          diag.effortFallback = candidateEffort.fallback;
        }
        const candidateSupportsImages = supportsImages(candidate);
        requestBody.input.files = candidateSupportsImages ? imageFiles : [];
        diag.imageCount = requestBody.input.files.length;
        diag.imageSkipped = !candidateSupportsImages && imageFiles.length > 0
          ? [{ reason: `当前备用模型 ${candidate} 不支持图片识别，已忽略图片` }]
          : imageSkipped;
        const candidateImageNotice = !candidateSupportsImages && imageFiles.length > 0
          ? `【系统提示：当前备用模型 ${candidate} 不支持图片识别，本轮图片未发送】\n请在回答开头用一句话如实告知用户这些图片没有送到你这里、你看不到图片内容，再回答其余问题。不要假装看过图片。`
          : imageNotice;
        requestBody.input.emphasisPrompt = [systemPrompt, toolPrompt, candidateImageNotice].filter(Boolean).join("\n\n");
        service.noteCall(diag);
      };
      /** 超时后重放一次请求；返回 null 表示无权重放（有产出 / 有副作用 / 重试用尽）。 */
      const replayAfterStreamTimeout = async (error) => {
        if (!error?.streamTimeout) return null;
        if (!streamReplayable || reviewTool && ledger.possiblySent) return null;
        if (st.anyText || st.anyReasoning || st.sawTool) return null;
        if (replayUsed >= maxRetries) return null;
        replayUsed += 1;
        await delay(backoffMs(replayUsed - 1), signal);
        throwIfAborted();
        // 同一候选连续重试的份额已用尽时切到下一个候选（备用模型），规则与首轮一致。
        if (replayUsed > 1 && replayCandidateIndex + 1 < candidates.length) {
          replayCandidateIndex += 1;
          applyReplayCandidate(candidates[replayCandidateIndex]);
        }
        // 重试用新的 seqId，避免被上游按 x-seqid 去重或串会话。
        seqId = randomUUID();
        requestBody.input = { ...requestBody.input, id: seqId };
        const replayRes = await service.upstreamFetch(chatUrl(cred), {
          method: "POST",
          headers: {
            ...authHeaders({ cred, token, seqId }),
            ...attributionHeaders(),
          },
          body: JSON.stringify(requestBody),
          signal,
        }, runtime.proxy);
        // 没有拿回可用 SSE 就交回原错误：重放只负责「再来一次同样的成功路径」。
        if (!replayRes?.ok || !isSseResponse(replayRes)) return null;
        run.attempt.response = replayRes;
        return replayRes;
      };

      /**
       * 回灌纠正回执：工具被白名单拦截 / 参数不合 Schema 时，带着结构化修正信息再问一次，
       * 取代「静默丢弃 → 模型只能自己猜」。返回 true 表示已下发新响应，调用方 continue 重读流。
       */
      const sendCorrectionReceipt = async (receiptText) => {
        // 新 seqId：避免被上游按 x-seqid 去重或串到上一轮。
        seqId = randomUUID();
        const previousInput = requestBody.input;
        requestBody.input = {
          type: "start",
          input: JSON.stringify({
            _format: "acp-prompt",
            version: 1,
            prompt: [{ type: "text", text: receiptText }],
          }),
          id: seqId,
          emphasisPrompt: typeof previousInput?.emphasisPrompt === "string" ? previousInput.emphasisPrompt : emphasis,
          files: [],
        };
        try {
          const res = await service.upstreamFetch(chatUrl(cred), {
            method: "POST",
            headers: {
              ...authHeaders({ cred, token, seqId }),
              ...attributionHeaders(),
            },
            body: JSON.stringify(requestBody),
            signal,
          }, runtime.proxy);
          if (!res?.ok || !isSseResponse(res)) return false;
          run.attempt.response = res;
          return true;
        } catch {
          return false;
        }
      };

      // 参考项目精髓：上游对已被轮换/过期的 token 不报 401，而是静默返回空流。
      // 所以遇到空流先强制续期一次（CDP 来源会重读活 token）并重发一次，再报 EMPTY_RESPONSE。
      let emptyRetried = false;
      // 回执纠正最多一次：第二次仍不合规就按正常失败收尾，绝不无限重问。
      let correctionUsed = 0;
      // 非流式成功信封已在上方一次性还原并写好 st.finish；只读 SSE 流才走这里的泵循环
      // （泵循环顶部的 resetPumpState 会清掉非流式路径写好的状态）。
      if (!nonStreamConsumed) {
        for (;;) {
          resetPumpState();
          const envelope = createEnvelopeStreamer({ allowedTools });
          try {
            for await (const chunk of streamLayer.pumpStream(run, run.attempt.response, envelope)) yield chunk;
          } catch (error) {
            // 首字节前 / 空闲超时且无产出：先尝试回到重试链重放（含备用模型），
            // 重放成功就重新起一条泵；否则把原超时错误抛给上层既有错误映射。
            const replayed = await replayAfterStreamTimeout(error);
            if (!replayed) {
              // 重放份额用尽（或不可重放）：把超时收成带诊断的终态失败，避免整轮抛到宿主。
              if (error?.streamTimeout) {
                st.finish = streamTimeoutReason(error.message, error.streamTimeout);
                break;
              }
              throw error;
            }
            continue;
          }

          // ---- 工具调用纠正闭环 ----
          // 白名单拦截与参数不合 Schema 都不再静默丢弃：带结构化回执（原因 + 可用工具清单 +
          // 正确签名/信封示例）再问一次，让模型有依据改口，而不是继续猜命名空间。
          if (!st.sawTool && !st.anyText && !st.anyReasoning && !isTitlePurpose && correctionUsed < 1) {
            const blockedNow = envelope.blocked;
            if (blockedNow) {
              const receipt = buildToolReceipt({ blocked: blockedNow, tools });
              if (receipt) {
                correctionUsed += 1;
                diag.toolReceipt = {
                  code: blockedNow.code || TOOL_NOT_ALLOWED,
                  toolName: blockedNow.name || "",
                  attempts: correctionUsed,
                };
                service.noteCall(diag);
                if (await sendCorrectionReceipt(receipt)) continue;
              }
            }
          }

          if (!st.empty || st.finish?.kind === "error" || st.finish?.kind === "aborted") {
            if (!st.empty && (st.finish?.kind === "stop" || st.finish?.kind === "tool-calls")) {
              ledger.commit();
            }
            break;
          }
          if (emptyRetried) break;
          // 标题和工具结果回灌都是非幂等旁路：空流不能证明请求未被处理，禁止自动重放。
          if (isTitlePurpose || isToolFollowUp) break;
          const cooldownError = host.rateLimitError();
          if (cooldownError) {
            st.finish = { kind: "error", reason: { kind: "error", failure: cooldownError.failure } };
            break;
          }
          emptyRetried = true;
          try {
            const refreshed = await service.forceRefreshToken({ proxyMode: runtime.proxy });
            if (signal?.aborted) {
              st.finish = { kind: "aborted" };
              break;
            }
            const retryCooldownError = host.rateLimitError();
            if (retryCooldownError) {
              st.finish = { kind: "error", reason: { kind: "error", failure: retryCooldownError.failure } };
              break;
            }
            if (refreshed?.cred && (refreshed.cred.mode === "console" || refreshed.token)) {
              cred = refreshed.cred;
              token = refreshed.token || "";
              userId = refreshed.userId || userId;
              // 重试用新的 seqId，避免被上游按 x-seqid 去重或串会话。
              seqId = randomUUID();
              requestBody.input = { ...requestBody.input, id: seqId };
              const retryController = new AbortController();
              let rejectRetryWait;
              const retryWait = new Promise((_resolve, reject) => { rejectRetryWait = reject; });
              const onRetryAbort = () => {
                retryController.abort();
                rejectRetryWait(Object.assign(new Error("aborted"), { name: "AbortError" }));
              };
              signal?.addEventListener?.("abort", onRetryAbort, { once: true });
              if (signal?.aborted) onRetryAbort();
              let retryTimedOut = false;
              const retryTimer = setTimeout(() => {
                retryTimedOut = true;
                retryController.abort();
                rejectRetryWait(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
              }, attemptTimeoutMs);
              try {
                const retryRes = await Promise.race([
                  service.upstreamFetch(chatUrl(cred), {
                    method: "POST",
                    headers: {
                      ...authHeaders({ cred, token, seqId }),
                      ...attributionHeaders(),
                    },
                    body: JSON.stringify(requestBody),
                    signal: retryController.signal,
                  }, runtime.proxy),
                  retryWait,
                ]);
                clearTimeout(retryTimer);
                if (!retryRes.ok) {
                  const status = retryRes.status;
                  const retryAfterMs = status === 429 ? host.recordRateLimitHint(retryRes) : null;
                  const retryText = await readResponseText(retryRes, { timeoutMs: attemptTimeoutMs, signal });
                  st.finish = {
                    kind: "error",
                    reason: {
                      kind: "error",
                      failure: {
                        message: `orcaterm: 空流续期后上游返回 HTTP ${status}${retryText ? ` — ${retryText.slice(0, 200)}` : ""}`,
                        code: status === 401 || status === 403
                          ? "INVALID_CREDENTIAL"
                          : status === 429
                            ? "RATE_LIMIT"
                            : status >= 500
                              ? "SERVER"
                              : "INVALID_REQUEST",
                        ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }),
                      },
                    },
                  };
                  break;
                }
                if (!retryRes.body) {
                  st.finish = {
                    kind: "error",
                    reason: { kind: "error", failure: { message: "orcaterm: 空流续期后的响应没有 body", code: "INVALID_RESPONSE" } },
                  };
                  break;
                }
                run.attempt.response = retryRes;
                if (isSseResponse(retryRes)) {
                  continue; // 重新读流
                }
                const retryText = await readResponseText(retryRes, { timeoutMs: attemptTimeoutMs, signal });
                const retryOutcome = parseOutcomeBody(retryText);
                if (!retryOutcome) {
                  const retryError = parseErrorBody(retryText);
                  const retryRateLimited = Number(retryError?.code) === 429;
                  const retryAfterMs = retryRateLimited ? host.recordRateLimitHint(retryRes) : null;
                  st.finish = {
                    kind: "error",
                    reason: {
                      kind: "error",
                      failure: {
                        message: retryRateLimited
                          ? `orcaterm: 空流续期后上游返回限流错误 code ${retryError.code}${retryError.message ? ` — ${retryError.message}` : ""}`
                          : `orcaterm: 空流续期后返回了无效响应${previewBody(retryText, 160) ? ` — ${previewBody(retryText, 160)}` : ""}`,
                        code: retryRateLimited ? "RATE_LIMIT" : "INVALID_RESPONSE",
                        ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }),
                      },
                    },
                  };
                } else {
                  resetPumpState();
                  yield* nonStreamLayer.emitNonStreamOutcome(run, retryOutcome);
                  nonStreamConsumed = true;
                  if (!st.empty && (st.finish?.kind === "stop" || st.finish?.kind === "tool-calls")) {
                    ledger.commit();
                  }
                }
                break;
              } catch (error) {
                if (signal?.aborted) {
                  st.finish = { kind: "aborted" };
                } else if (retryTimedOut || error?.name === "TimeoutError") {
                  st.finish = streamTimeoutReason(
                    `orcaterm: 空流续期后的重发在 ${attemptTimeoutMs}ms 内没有响应，已超时`
                  );
                } else {
                  st.finish = {
                    kind: "error",
                    reason: {
                      kind: "error",
                      failure: {
                        message: `orcaterm: 空流续期后的重发失败：${error?.message ?? error}`,
                        code: "TRANSPORT",
                      },
                    },
                  };
                }
              } finally {
                clearTimeout(retryTimer);
                signal?.removeEventListener?.("abort", onRetryAbort);
              }
            }
          } catch (error) {
            if (signal?.aborted) {
              st.finish = { kind: "aborted" };
            } else {
              st.finish = {
                kind: "error",
                reason: {
                  kind: "error",
                  failure: {
                    message: `orcaterm: 空流后自动续期失败：${error?.message ?? error}`,
                    code: "INVALID_CREDENTIAL",
                  },
                },
              };
            }
          }
          break;
        }
      }

      yield* host.settleFinish(run);
    } catch (error) {
      if (error instanceof LlmError) throw error;
      if (signal?.aborted) throw new LlmError("orcaterm: 请求被中止", "ABORTED", { cause: error });
      if (error?.name === "TimeoutError") {
        throw new LlmError(`orcaterm: 上游响应正文读取超时（${error.message}）。`, "TIMEOUT", { cause: error });
      }
      if (error?.name === "ResponseTooLarge") {
        throw new LlmError("orcaterm: 上游响应正文超过安全上限。", "INVALID_RESPONSE", { cause: error });
      }
      const detail = describeNetError(error);
      throw new LlmError(
        `orcaterm: 上游响应流读取失败${detail ? `（${detail}）` : ""}。`,
        "TRANSPORT",
        { cause: error }
      );
    } finally {
      ledger.settle();
      const ok = !st.empty && (st.finish?.kind === "stop" || st.finish?.kind === "tool-calls");
      // 畸形判定合并两条路径：SSE 帧级 MALFORMED_RESPONSE，与信封级未闭合（diag.malformed）。
      const malformedCall =
        diag.malformed != null || st.finish?.reason?.failure?.code === "MALFORMED_RESPONSE";
      const truncatedCall =
        st.finishReason != null && classifyFinishReason(st.finishReason) === "truncated";
      service.usage
        .record({
          model: run.attempt.usedModel,
          ok,
          ms: Date.now() - callStartedAt,
          firstTokenMs: st.firstTokenAt === null ? undefined : st.firstTokenAt - callStartedAt,
          // 标题这类旁路请求单独打标，否则「今日调用次数」会把标题算成用户对话，越用越虚。
          purpose: isTitlePurpose
            ? "session-title"
            : (typeof options.purpose === "string" && options.purpose ? options.purpose : "chat"),
          // 质量维度：畸形（协议无法解析/信封未闭合）与截断（上游宣告 length 类结束原因）分开统计。
          malformed: malformedCall,
          truncated: truncatedCall,
          finishReason: st.finishReason || undefined,
        })
        .catch(() => {});
    }
}

// ---- 帧处理与 SSE 泵 ----
export function createStreamLayer({
  host,
  run,
  runtime,
  isTitlePurpose,
  service,
  emitLayer,
  attemptTimeoutMs,
  streamTotalTimeoutMs,
  streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  streamHardTimeoutMs = DEFAULT_STREAM_HARD_TIMEOUT_MS,
  streamReplayable = false,
  signal,
  trimInfo,
  allowedTools,
}) {
  const { routeEnvelopeOut, emitTitleText, emitToolCall } = emitLayer;

    /** 处理一段已切分好的 SSE 帧。 */
    function* handleFrames(run, parts, envelope, res) {
      // 同上：st 引自 run，避免本层持有第二份状态。
      const { st } = run;
      const failMalformedFrame = () => {
        st.terminated = true;
        st.finish = {
          kind: "error",
          reason: {
            kind: "error",
            failure: {
              message: "orcaterm: 上游 SSE 帧格式无效，响应已中断。",
              code: "MALFORMED_RESPONSE",
            },
          },
        };
      };
      for (const part of parts) {
        const parsed = parseSseFrame(part);
        if (parsed.kind === "done") {
          st.doneReceived = true;
          st.terminated = true;
          return;
        }
        if (parsed.kind === "skip") {
          const payload = readSseData(part)?.trim();
          if (!payload) continue;
          failMalformedFrame();
          return;
        }
        if (parsed.kind === "error") {
          st.terminated = true;
          const overflow = isContextOverflowError(parsed.message);
          st.finish = {
            kind: "error",
            reason: {
              kind: "error",
              failure: overflow
                ? { message: contextLimitMessage({ beforeChars: trimInfo.beforeChars, trimmed: trimInfo.trimmed }), code: "CONTEXT_WINDOW_EXCEEDED" }
                : { message: `orcaterm: ${parsed.message.slice(0, 500)}`, code: isCredentialError("", parsed.message) ? "INVALID_CREDENTIAL" : "SERVER" },
            },
          };
          return;
        }
        if (parsed.kind !== "event" || !parsed.evt || typeof parsed.evt !== "object" || Array.isArray(parsed.evt)) {
          failMalformedFrame();
          return;
        }
        const evt = parsed.evt;
        // 上游结束原因：只在首次出现时落状态，后续帧不得覆盖（多帧重复宣告时保持第一个）。
        const finishReason = readFinishReason(evt);
        if (finishReason && st.finishReason === null) st.finishReason = finishReason;

        if (evt.code != null && Number(evt.code) !== 0) {
          st.terminated = true;
          const rateLimited = Number(evt.code) === 429;
          const retryAfterMs = rateLimited ? host.recordRateLimitHint(res) : null;
          const overflow = isContextOverflowError(evt.message);
          st.finish = {
            kind: "error",
            reason: {
              kind: "error",
              failure: {
                message: overflow
                  ? contextLimitMessage({ beforeChars: trimInfo.beforeChars, trimmed: trimInfo.trimmed })
                  : rateLimited
                    ? `orcaterm: 触发限流（${evt.message ?? "chat-rpm"}），请稍后重试。单账号限速约 10 次/分钟。`
                    : `orcaterm: 上游错误 code ${evt.code}${evt.message ? ` — ${evt.message}` : ""}`,
                code: overflow
                  ? "CONTEXT_WINDOW_EXCEEDED"
                  : rateLimited
                    ? "RATE_LIMIT"
                    : isCredentialError(evt.code, evt.message)
                      ? "INVALID_CREDENTIAL"
                      : "UNKNOWN",
                ...(retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }),
              },
            },
          };
          return;
        }

        // 工具事件的内容是执行结果原文，不是模型回答，直接丢弃
        // 工具事件：上游已按原生 tool_calls 协议返回；直接发射，不再经过信封 JSON 累积。
        if (evt.type === "tool") {
          const toolName = typeof evt.toolName === "string" ? evt.toolName : "";
          const toolArgs = evt.toolArgs && typeof evt.toolArgs === "object" ? evt.toolArgs : {};
          const toolObj = evt.tool && typeof evt.tool === "object" ? evt.tool : { name: toolName, args: toolArgs };
          if (!toolName) continue;
          yield emitToolCall(toolName, toolArgs, toolObj);
          st.doneReceived = true;
          st.terminated = true;
          return;
        }

        if (evt.reasoning === true) {
          const thought = typeof evt.reasoningContent === "string" && evt.reasoningContent.length > 0
            ? evt.reasoningContent
            : typeof evt.content === "string"
              ? evt.content
              : "";
          if (thought.length === 0) continue;
          // 即使设置里关闭了思考展示，也要记为「有内容」，否则纯推理回复会被误报 EMPTY_RESPONSE。
          st.anyReasoning = true;
          if (runtime.showReasoning) {
            if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
            if (st.reasoningIndex < 0) st.reasoningIndex = st.nextIndex++;
            yield { type: "reasoning-delta", index: st.reasoningIndex, text: thought };
          }
          continue;
        }

        const piece = typeof evt.content === "string" ? evt.content : "";
        if (!piece) continue;

        yield* routeEnvelopeOut(run, envelope.feed(piece));
      }
    }

    /** 读完整一条 SSE 流（实时转发），结果写进 st。 */
    async function* pumpStream(run, res, envelope) {
      const { st, diag } = run;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const streamStartedAt = Date.now();
      let lastActivityAt = streamStartedAt;
      const sseParser = createSseFrameParser();
      let pendingRead = null;
      let pendingWait = null;
      // 当前武装中的等待定时器；收尾时统一清理，避免遗留 timer 拖住进程退出。
      let waitTimer = null;
      let streamBytes = 0;
      // 已产出的字符数（正文 + 思考），用于诊断「超时时到底有没有拿到东西」。
      let producedChars = 0;
      let renewals = 0;
      // 软预算截止点：到期时若仍在活跃窗口内就续期，而不是像旧实现那样直接判死。
      // 0 表示不限制（截止点为 Infinity，永不触发）。
      const renewalStepMs = streamTotalTimeoutMs > 0
        ? Math.max(1, Math.round(streamTotalTimeoutMs * STREAM_RENEWAL_RATIO))
        : 0;
      const hardDeadline = streamHardTimeoutMs > 0 ? streamStartedAt + streamHardTimeoutMs : Infinity;
      let softDeadline = streamTotalTimeoutMs > 0 ? streamStartedAt + streamTotalTimeoutMs : Infinity;
      let aborted = false;
      let timedOut = false;
      let timeoutStage = null;
      // gate 阶段 envelope 已在嗅探名并等待根对象闭合，此阶段不产出中间文本，
      // drainPlainText 无内容可排，静默定时器纯白等；豁免之可避免每次 token 帧间隔白等 800ms。
      const silenceFallback = !isTitlePurpose && !runtime.showReasoning && !envelope?.inGate;
      const cancelReader = (reason) => {
        try {
          const cancelling = reader.cancel(reason);
          cancelling?.catch?.(() => {});
        } catch {}
      };
      /** 多久没有新字节就算「已不活跃」：空闲预算为准；空闲不限制时退化为软预算。 */
      const activityWindowMs = streamIdleTimeoutMs > 0
        ? streamIdleTimeoutMs
        : (streamTotalTimeoutMs > 0 ? streamTotalTimeoutMs : Infinity);

      /**
       * 软预算到期时的续期判定：仍在活跃窗口内、且续期后不越过硬顶才追加额度。
       * 返回 false 表示「续期用尽」，调用方应据此收口。
       */
      const renewSoftBudget = () => {
        if (softDeadline === Infinity) return true;
        const now = Date.now();
        // 未到期：没有可续的额度，也无需续期，直接放行等待。
        if (now < softDeadline) return true;
        // 标题类旁路请求的「总预算」本身就是压缩后的硬上限（min(配置值, titleTimeoutMs × 4)），
        // 不参与活动续期，避免旁路请求长期占用连接；主对话流才享受软预算续期。
        if (isTitlePurpose || renewalStepMs <= 0) return false;
        while (now >= softDeadline) {
          if (now - lastActivityAt > activityWindowMs) return false;
          const nextDeadline = softDeadline + renewalStepMs;
          if (nextDeadline > hardDeadline) return false;
          softDeadline = nextDeadline;
          renewals += 1;
        }
        return true;
      };

      /** 已命中的超时阶段：hard（硬顶）/ idle（空闲）；未命中返回 null。 */
      const expiredStage = () => {
        const now = Date.now();
        if (hardDeadline !== Infinity && now >= hardDeadline) return "hard";
        if (streamIdleTimeoutMs > 0 && now - lastActivityAt >= streamIdleTimeoutMs) return "idle";
        return null;
      };

      /** 超时诊断字段：stage / 已收字节 / 最后活动间隔 / 续期次数 / 已产出字数。 */
      const timeoutDetail = (stage) => ({
        stage,
        softBudgetMs: streamTotalTimeoutMs,
        idleBudgetMs: streamIdleTimeoutMs,
        hardBudgetMs: streamHardTimeoutMs,
        renewalStepMs,
        renewals,
        elapsedMs: Date.now() - streamStartedAt,
        sinceActivityMs: Date.now() - lastActivityAt,
        bytes: streamBytes,
        producedChars,
      });

      const stageLabel = (stage) => (
        stage === "idle" ? `空闲 ${streamIdleTimeoutMs}ms`
          : stage === "hard" ? `硬顶 ${streamHardTimeoutMs}ms`
            : `总耗时超过软预算 ${streamTotalTimeoutMs}ms`
      );

      const timeoutMessageOf = (stage) => `orcaterm: 上游 SSE 流${stageLabel(stage)}，已超时`;

      /** 可重放场景的 TIMEOUT 错误：带上诊断字段，交给上层 attempt 重试链。 */
      const timeoutErrorOf = (detail) => {
        const error = new LlmError(
          `${timeoutMessageOf(detail.stage)}（已收 ${detail.bytes} 字节，最后活动 ${detail.sinceActivityMs}ms 前，续期 ${detail.renewals} 次）`,
          "TIMEOUT"
        );
        error.streamTimeout = detail;
        return error;
      };

      /**
       * 超时收口：有产出就保留内容并给出可继续的提示；无产出时优先回到重试链。
       * - 已产出正文/思考：终态 stop + truncated，不整轮失败；
       * - 无产出且请求可重放：抛 TIMEOUT（含诊断），走既有 attempt 重试链；
       * - 无产出且不可重放（工具结果回灌等）：带诊断的 TIMEOUT 终态失败，绝不重放副作用。
       */
      /** 把 envelope 里仍缓冲着的正文倒出来（返回待发 chunk 或 null）。 */
      const flushBufferedText = () => {
        if (!envelope || typeof envelope.drainPlainText !== "function") return null;
        let pending = envelope.drainPlainText();
        if (!pending) return null;
        if (st.narrativeText && pending.startsWith(st.narrativeText)) {
          pending = pending.slice(st.narrativeText.length);
        } else if (st.narrativeText && st.narrativeText.endsWith(pending)) {
          pending = "";
        }
        if (!pending) return null;
        if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
        st.anyText = true;
        if (st.textIndex < 0) st.textIndex = st.nextIndex++;
        producedChars += pending.length;
        return { type: "text-delta", index: st.textIndex, text: pending };
      };

      const closeOutTimeout = function* (stage) {
        timedOut = true;
        cancelReader();
        // 收到正文但还压在 envelope 缓冲里时，超时判死会把它当「无产出」丢掉，
        // 所以先倒出来再判定，保证「有产出就保留、不整轮失败」。
        const buffered = flushBufferedText();
        if (buffered) yield buffered;
        const detail = timeoutDetail(stage);
        diag.timeout = detail;
        service.noteCall(diag);
        if (st.anyText || st.anyReasoning || st.sawTool) {
          const notice = `\n\n（上游在${stageLabel(stage)}处中断，已保留上面生成的内容；发送「继续」可接着写。）`;
          st.anyText = true;
          if (st.textIndex < 0) st.textIndex = st.nextIndex++;
          yield { type: "text-delta", index: st.textIndex, text: notice };
          st.finish = streamTimeoutPartialFinish(detail, notice.trim());
          return;
        }
        if (streamReplayable) throw timeoutErrorOf(detail);
        st.finish = streamTimeoutReason(timeoutMessageOf(stage), detail);
      };
      /** 统计已产出的字符数（正文 + 思考），供超时诊断使用。 */
      const countProduced = function* (iterable) {
        for (const chunk of iterable) {
          const type = chunk?.type;
          if ((type === "text-delta" || type === "reasoning-delta") && typeof chunk.text === "string") {
            producedChars += chunk.text.length;
          }
          yield chunk;
        }
      };
      /** 按当前剩余额度重新武装等待（复用进行中的 pendingRead，不重复发起读）。 */
      const armWait = (waitMs) => {
        let settle;
        let timer = null;
        pendingWait = new Promise((resolve) => {
          settle = resolve;
          if (Number.isFinite(waitMs)) {
            timer = setTimeout(() => resolve({ timedOut: true }), waitMs);
            waitTimer = timer;
          }
        });
        const clear = () => {
          if (timer !== null) {
            clearTimeout(timer);
            if (waitTimer === timer) waitTimer = null;
          }
        };
        if (!pendingRead) return;
        pendingRead.then(
          (result) => {
            clear();
            settle(result);
          },
          (error) => {
            clear();
            settle({ readError: error });
          }
        );
      };
      /** 下一个最近的到期点：空闲 / 软预算 / 硬顶三者取最小。 */
      const nextWaitMs = () => {
        const now = Date.now();
        const waits = [];
        if (streamIdleTimeoutMs > 0) waits.push(streamIdleTimeoutMs - (now - lastActivityAt));
        if (softDeadline !== Infinity) waits.push(softDeadline - now);
        if (hardDeadline !== Infinity) waits.push(hardDeadline - now);
        return waits.length > 0 ? Math.min(...waits) : Infinity;
      };
      const beginRead = () => {
        // 软预算到期先尝试按活动续期；续不动就直接判定（idle/hard/total）。
        if (!renewSoftBudget()) {
          timeoutStage = expiredStage() ?? "total";
          return false;
        }
        const waitMs = nextWaitMs();
        if (waitMs <= 0) {
          timeoutStage = expiredStage() ?? "total";
          return false;
        }
        pendingRead = Promise.resolve(reader.read());
        armWait(waitMs);
        return true;
      };
      const onAbort = () => {
        aborted = true;
        st.finish = { kind: "aborted" };
        cancelReader();
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        while (true) {
          if (aborted || signal?.aborted) {
            st.finish = { kind: "aborted" };
            return;
          }
          const guardStage = expiredStage();
          if (guardStage) {
            yield* closeOutTimeout(guardStage);
            return;
          }
          if (!pendingRead && !beginRead()) {
            // beginRead 判死时已写好转超时阶段（软预算续期用尽 / 空闲 / 硬顶）。
            yield* closeOutTimeout(timeoutStage ?? "total");
            return;
          }
          let result;
          if (silenceFallback) {
            let timer;
            const timeout = new Promise((resolve) => {
              timer = setTimeout(() => resolve({ silenceTimedOut: true }), NARRATIVE_SILENCE_MS);
            });
            try {
              result = await Promise.race([pendingWait, timeout]);
            } finally {
              clearTimeout(timer);
            }
          } else {
            result = await pendingWait;
          }
          if (aborted || signal?.aborted) {
            st.finish = { kind: "aborted" };
            return;
          }
          if (result.timedOut) {
            // 定时器到点不等于终态：软预算到期且流仍在活跃窗口内时按活动续期，
            // 复用既有 pendingRead 重新武装等待，避免有效长思考被单一总耗时硬上限误杀。
            const expired = expiredStage();
            if (!expired && renewSoftBudget()) {
              const waitMs = nextWaitMs();
              if (waitMs > 0) {
                armWait(waitMs);
                continue;
              }
            }
            yield* closeOutTimeout(expired ?? "total");
            return;
          }
          if (result.silenceTimedOut) {
            let pending = envelope.drainPlainText();
            if (st.narrativeText && pending.startsWith(st.narrativeText)) {
              pending = pending.slice(st.narrativeText.length);
            } else if (st.narrativeText && st.narrativeText.endsWith(pending)) {
              pending = "";
            }
            if (pending) {
              if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
              st.anyText = true;
              if (st.textIndex < 0) st.textIndex = st.nextIndex++;
              producedChars += pending.length;
              yield { type: "text-delta", index: st.textIndex, text: pending };
            }
            continue;
          }
          if (result.readError) throw result.readError;
          pendingRead = null;
          pendingWait = null;
          lastActivityAt = Date.now();
          const { done, value } = result;
          if (done) break;

          streamBytes += value.byteLength;
          if (streamBytes > MAX_SSE_BYTES) {
            const error = Object.assign(new Error("上游 SSE 流超过安全上限"), { name: "ResponseTooLarge" });
            cancelReader(error);
            throw error;
          }
          const frames = sseParser.push(decoder.decode(value, { stream: true }));
          yield* countProduced(handleFrames(run, frames, envelope, res));
          if (st.doneReceived) break;
          if (st.terminated) return;
        }

        // 流已自然结束：只保留硬顶兜底，不再用软预算误杀刚收完的流。
        if (hardDeadline !== Infinity && Date.now() >= hardDeadline) {
          yield* closeOutTimeout("hard");
          return;
        }
        const tailFrames = sseParser.finish();
        if (tailFrames.length > 0) {
          yield* countProduced(handleFrames(run, tailFrames, envelope, res));
          if (st.doneReceived || st.terminated) {
            if (st.terminated && !st.doneReceived) return;
          }
        }

        // 生产口径与测试 harness 对齐：SSE 主循环对每个真实帧只调用一次 feed，
        // 同帧内被 envelope 暂存在 pendingOut 的后续输出（如「源叙述 + 答案」）
        // 必须显式用空片段排空，否则一次性大分片会把靠后的答案/工具压进 flush 而丢失。
        // 此处已越过上方 st.terminated/st.doneReceived 的既有判断：错误终止的流不会走到这里。
        for (;;) {
          const drained = envelope.feed("");
          if (!drained) break;
          yield* countProduced(routeEnvelopeOut(run, drained));
        }

        const tail = envelope.flush();
        // 畸形信封（上游结构化回复未闭合）的残余文本是协议原文，不是回答：
        // 只进诊断，绝不作为 text-delta 打到聊天里；终态仍由下方 incomplete 分支判定。
        const malformedEnvelope = tail.incomplete === true;
        if (malformedEnvelope) {
          const rawText = typeof tail.text === "string" ? tail.text : "";
          const reasonClass = classifyFinishReason(st.finishReason);
          diag.malformed = {
            stage: "envelope",
            bytes: Buffer.byteLength(rawText, "utf8"),
            head: rawText.slice(0, 2048),
            // 尾部片段：区分「停在字符串中间」与「只差最后几个闭括号」，两者修法不同。
            tail: rawText.slice(-512),
            // 上游是否已正常宣告结束：done + length 类原因才是真截断；done 但无原因是「宣告结束却不完整」，仍归畸形。
            doneReceived: st.doneReceived === true,
            finishReason: st.finishReason || null,
            outcome: st.doneReceived && reasonClass === "truncated" ? "truncated" : (st.doneReceived ? "malformed-after-done" : "disconnect"),
          };
          service.noteCall(diag);
        }
        if (!st.sawTool) {
          const flushedTool = envelope.tool;
          if (flushedTool) {
            // 参数不合 Schema 时 emitToolCall 返回 null：本帧不发工具，交给上层的纠正回执处理。
            yield emitToolCall(flushedTool.name, flushedTool.args, flushedTool.tool);
          } else if (tail.text && !malformedEnvelope) {
            const call =
              tail.fallback === true || tail.resolved === true ? null : parseToolCall(tail.text, allowedTools);
            if (call) {
              yield emitToolCall(call.name, call.args, call.tool);
            } else {
              let answer = tail.fallback === true ? tail.text : extractAnswer(tail.text);
              if (!isTitlePurpose && tail.fallback === true && st.narrativeText && tail.text.startsWith(st.narrativeText)) {
                answer = tail.text.slice(st.narrativeText.length);
              } else if (!isTitlePurpose && tail.fallback === true && st.narrativeText && st.narrativeText.endsWith(tail.text)) {
                answer = "";
              }
              // 协议原文不是回答：信封打捞/丢弃后仍残留的裸 JSON 一律不展示，也不置 anyText，
              // 否则工具纠正回执的前置条件（!anyText）会被这段残留自己阻断，模型永远收不到纠正。
              if (tail.fallback === true && isProtocolEnvelopeText(answer)) answer = "";
              if (answer.trim()) {
                if (isTitlePurpose) {
                  yield* emitTitleText(st.titlePending + answer);
                  st.titlePending = "";
                } else {
                  st.anyText = true;
                  if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
                  if (st.textIndex < 0) st.textIndex = st.nextIndex++;
                  producedChars += answer.length;
                  yield { type: "text-delta", index: st.textIndex, text: answer };
                }
              }
            }
          }
        }

        if (tail.incomplete) {
          st.finish = {
            kind: "error",
            reason: {
              kind: "error",
              failure: {
                message: "orcaterm: 上游结构化回复未完整闭合，响应已中断。",
                code: "MALFORMED_RESPONSE",
                // 标记漏点位置：信封层截断。后续 P1 据此判定是否可安全重试。
                stage: "envelope",
              },
            },
          };
          return;
        }

        // 标题是单行：模型往往不输出换行，缓冲区里的内容在流结束时必须补发，否则标题丢失。
        if (isTitlePurpose && !st.titleDone && st.titlePending) {
          yield* emitTitleText(st.titlePending);
          st.titlePending = "";
        }

        // 流已自然结束：只保留硬顶兜底，不再用软预算误杀刚收完的流。
        if (hardDeadline !== Infinity && Date.now() >= hardDeadline) {
          yield* closeOutTimeout("hard");
          return;
        }
        if (!st.terminated || st.doneReceived) st.finish = { kind: st.sawTool ? "tool-calls" : "stop" };
      } catch (error) {
        if (aborted || signal?.aborted) {
          st.finish = { kind: "aborted" };
          return;
        }
        if (timedOut && !error?.streamTimeout) return;
        throw error;
      } finally {
        signal?.removeEventListener?.("abort", onAbort);
        if (waitTimer !== null) {
          clearTimeout(waitTimer);
          waitTimer = null;
        }
        // 流未读完就退出时主动断开，避免连接悬挂。
        cancelReader();
        try { reader.releaseLock(); } catch {}
      }
      st.empty = !st.anyText && !st.anyReasoning && !st.sawTool;
    }

  return { handleFrames, pumpStream };
}
