/**
 * dsh-orcaterm-connect —— 把腾讯云 OrcaTerm 内置的 LightAI 助手接入 DSH。
 *
 * Host 侧职责：
 *   - 注册 LLM 适配器（provider = "orcaterm"），把 DSH 的 Chat Completions 调用
 *     翻译成 OrcaTerm assistant/chat 协议；
 *   - 真流式：SSE 帧 → text-delta / reasoning-delta / tool-call-delta；
 *   - 工具闭环：DSH 工具定义写进 emphasisPrompt，模型输出的原生工具信封转成
 *     tool-call-delta，执行结果再通过 reportToolResult 回传；
 *   - 图片：本轮新图片转成 input.files；
 *   - 通过 webServer 暴露 /api/orcaterm-connect/* 供设置面板读写。
 *
 * 凭证四类来源（桌面端 OAuth / CDP 活 token / 网页 session / 控制台 uin+skey）
 * 见 credentials.js / credentials-cdp.js / service.js。
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders } from "@deepseek-ai/dsh-llm";
import { createService } from "./service.js";
import { askTextOf, createEnvelopeStreamer, extractAnswer, parseToolCall } from "./envelope.js";
import { createSessionResolver } from "./session-map.js";
import { buildToolPrompt, BRIDGE_SERVER } from "./tool-prompt.js";
import {
  collectImageFiles,
  contextLimitMessage,
  findTrailingToolResults,
  isContextOverflowError,
  textOf,
  toAcpEnvelope,
  trimHistory,
} from "./messages.js";
import { authHeaders, buildBody, chatUrl, isCredentialError, isSseResponse, parseErrorBody, parseOutcomeBody, parseSseData, previewBody } from "./protocol.js";
import { describeNetError } from "./proxy-http.js";
import { backoffMs, delay } from "./retry.js";
import { cleanTitle, firstLineTitle, lastUserMessage, TITLE_CONTRACT } from "./title.js";

const PROVIDER = "orcaterm";

/** 读请求体 JSON，带大小上限。 */
async function readJsonBody(request, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return undefined;
  return JSON.parse(text);
}

/**
 * 适配器。
 *
 * 每次调用 stream() 都会新建一个上行请求。工具调用通过 pendingToolCalls
 * 记录原样工具对象，供下一轮 reportToolResult 使用。
 */
class OrcaTermAdapter extends LlmAdapter {
  constructor(options) {
    super();
    this.options = options;
    /** callId → { tool, name } */
    this.pendingToolCalls = new Map();
    /** 已回传过结果的工具调用 id（服务端不幂等，必须判重）。 */
    this.reportedToolCalls = new Set();
  }

  providerInfo(provider) {
    return { id: provider, name: "OrcaTerm" };
  }

  providerRetryPolicy() {
    return void 0;
  }

  async listModels(provider) {
    // 必须先等磁盘配置合并进 runtime，否则停用的模型会重新出现在选择器里
    await this.options.service.ready();
    const models = this.options.service.getEnabledModels();
    return models.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      ...(m.note ? { description: `OrcaTerm 免费 · ${m.note}` } : { description: "OrcaTerm 免费" }),
      inputModalities: m.noVision ? ["text"] : ["text", "image"],
    }));
  }

  async resolveModel(provider, modelId) {
    await this.options.service.ready();
    const models = this.options.service.getModels();
    const runtime = this.options.service.getRuntime();
    // DSH 的 compaction（normalizeModelInfo）强制 resolved.id === 请求的 model，
    // 所以这里必须精确返回请求的 id，不能替换成别的模型；停用模型只影响
    // listModels 的选择器，不影响已路由会话的解析。
    const requested = modelId || runtime.model;
    const found = models.find((m) => m.id === requested);
    return {
      provider,
      id: requested,
      name: found ? found.name : "OrcaTerm",
      defaultMaxTokens: 8096,
      // DSH 的 compaction-basic 需要模型上下文容量来算压缩阈值；缺了会在
      // 模型切换时报 "no context capacity"。按 128K 保守上报（见 service.js）。
      context: { contextWindow: runtime.contextWindow },
    };
  }

  /** 必须同步返回 AsyncIterable。 */
  stream(options) {
    return this.streamChunks(options);
  }

  async *streamChunks(options) {
    const self = this;
    const service = self.options.service;
    const signal = options.signal;
    await service.ready();
    const runtime = service.getRuntime();
    const callStartedAt = Date.now();

    let cred = null;
    let token = null;
    let userId = "";
    let authInfo = { degraded: false, fromSource: "" };
    try {
      const auth = await service.acquireToken();
      cred = auth.cred;
      token = auth.token;
      userId = auth.userId || "";
      authInfo = { degraded: !!auth.degraded, fromSource: auth.fromSource || "" };
      // 桌面端 token 被轮换/失效时，service.acquireToken 会自动顺延到 session/console，
      // 并通过 auth.degraded / auth.fromSource 暴露来源，供面板诊断。
    } catch (error) {
      throw new LlmError(`orcaterm: ${error?.message ?? error}`, "INVALID_CREDENTIAL", { cause: error });
    }

    let seqId = randomUUID();
    const resolved = self.options.sessionResolver.resolve(options);
    const { cid, source: cidSource, parentCid } = resolved;

    // 会话标题等辅助请求：DSH 把指令放在 options.system，消息里只有用户文本。
    // 1) 只转发指令，模型看到的是裸的「生成标题」请求，弱模型便自己加
    //    「会话标题：」这类前缀，被 DSH 原样收进标题 —— 这里追加硬性输出契约。
    // 2) 标题必须与主对话彻底隔离：不注工具、不发图片、不带历史，会话 id 由
    //    session-map 派生成独立的 *-aux-session-title。上游按 conversationId 维护
    //    上下文，共用同一个 cid 会把「给这句话起标题」写进主对话历史，主对话再发
    //    「你好」就被当成标题请求的延续回答，即「你好 → 打招呼」的根因。
    const isTitlePurpose = options.purpose === "session-title";
    const auxiliarySystem = isTitlePurpose
      ? [typeof options.system === "string" ? options.system.trim() : "", TITLE_CONTRACT]
          .filter(Boolean)
          .join("\n\n")
      : "";

    // ---- 工具定义写进 emphasisPrompt ----
    const toolsEnabled = runtime.enableTools !== false && !isTitlePurpose;
    const tools = toolsEnabled && Array.isArray(options.tools)
      ? options.tools.filter((t) => t && typeof t.name === "string")
      : [];
    const toolPrompt = buildToolPrompt(tools, { toolNamespace: BRIDGE_SERVER });
    const allowedTools = new Set(tools.map((t) => t.name));

    // ---- 首次提问 or 工具结果回灌 ----
    const toolResults = findTrailingToolResults(options.messages);
    const isToolFollowUp = toolResults.length > 0;

    let promptText = "";
    let trimInfo = { trimmed: false, dropped: 0, beforeChars: 0, afterChars: 0 };
    if (isTitlePurpose) {
      // 标题只看最后一条用户消息：历史越长，模型越容易当成「继续回答」而不是起标题。
      const all = Array.isArray(options.messages) ? options.messages : [];
      const target = lastUserMessage(all);
      const picked = target ? [target] : [];
      promptText = toAcpEnvelope(picked, auxiliarySystem);
      trimInfo = {
        trimmed: all.length > picked.length,
        dropped: Math.max(0, all.length - picked.length),
        beforeChars: all.reduce((sum, m) => sum + (typeof m?.content === "string" ? m.content.length : 0), 0),
        afterChars: picked.reduce((sum, m) => sum + String(m.content ?? "").length, 0),
      };
    } else if (!isToolFollowUp) {
      trimInfo = trimHistory(options.messages, {
        threshold: runtime.contextTrimChars > 0 ? runtime.contextTrimChars : undefined,
      });
      promptText = toAcpEnvelope(trimInfo.messages, auxiliarySystem);
    }

    // ---- 图片 ----
    let imageFiles = [];
    let imageSkipped = [];
    if (!isToolFollowUp && !isTitlePurpose && runtime.enableImages !== false) {
      try {
        const collected = await collectImageFiles(options.messages, { model: options.model || runtime.model });
        imageFiles = collected.files;
        imageSkipped = collected.skipped;
      } catch (error) {
        imageSkipped = [{ reason: `收集图片失败：${error?.message ?? error}` }];
      }
    }

    let imageNotice = "";
    if (imageSkipped.length > 0) {
      const reasons = [...new Set(imageSkipped.map((s) => s.reason).filter(Boolean))];
      imageNotice = [
        `【系统提示：本轮用户附带的图片未能发送】`,
        ...reasons.map((r) => `- ${r}`),
        `请在回答开头用一句话如实告知用户这些图片没有送到你这里、你看不到图片内容，再回答其余问题。不要假装看过图片。`,
      ].join("\n");
    }

    const emphasis = [toolPrompt, imageNotice].filter(Boolean).join("\n\n");

    // ---- 工具结果回灌：改用 review + reportToolResult ----
    let reviewTool = null;
    let reviewResult = "";
    if (isToolFollowUp) {
      const seen = toolResults.filter((tr) => tr.toolCallId && self.reportedToolCalls.has(tr.toolCallId));
      if (seen.length === toolResults.length) {
        // 全都回传过了：当作普通追问，不重复回灌
        trimInfo = trimHistory(options.messages, {
          threshold: runtime.contextTrimChars > 0 ? runtime.contextTrimChars : undefined,
        });
        promptText = toAcpEnvelope(trimInfo.messages, auxiliarySystem);
      } else {
        const parts = [];
        for (const tr of toolResults) {
          const callId = tr.toolCallId;
          if (callId && self.reportedToolCalls.has(callId)) continue;
          const pending = callId ? self.pendingToolCalls.get(callId) : undefined;
          const toolObject = pending?.tool;
          const resultText = textOf(tr);
          parts.push(tr.isError === true ? `[执行失败] ${resultText || "未知错误"}` : resultText);
          if (toolObject && !reviewTool) reviewTool = toolObject;
          if (!reviewResult) reviewResult = parts[parts.length - 1];
          if (callId) {
            self.reportedToolCalls.add(callId);
            self.pendingToolCalls.delete(callId);
          }
        }
        if (self.reportedToolCalls.size > 64) {
          const oldest = self.reportedToolCalls.values().next().value;
          self.reportedToolCalls.delete(oldest);
        }
        reviewResult = parts.join("\n\n");
        if (!reviewTool) {
          // 找不到对应的工具对象（可能是重启后遗留），退回普通请求
          promptText = toAcpEnvelope(trimInfo.messages || options.messages, auxiliarySystem);
          reviewTool = null;
        }
      }
    }

    const diag = {
      cid,
      cidSource,
      model: options.model || runtime.model,
      cidIsolated: Boolean(parentCid),
      parentCid: parentCid || "",
      purpose: isTitlePurpose ? "session-title" : (typeof options.purpose === "string" ? options.purpose : ""),
      optionKeys: Object.keys(options || {}),
      promptChars: promptText.length,
      messageCount: Array.isArray(options.messages) ? options.messages.length : 0,
      toolCount: tools.length,
      toolNames: tools.slice(0, 8).map((t) => t.name),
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
      upstreamProxy: (await service.resolveProxy()) || "direct",
    };

    const requestBody = buildBody({
      cid,
      userId,
      model: options.model || runtime.model,
      seqId,
      input: promptText,
      inputType: reviewTool ? "review" : "start",
      tool: reviewTool,
      toolResult: reviewResult,
      emphasisPrompt: emphasis,
      files: imageFiles,
      maxTokens: options.maxTokens,
      reasoningEffort: runtime.reasoningEffort,
    });

    service.noteCall(diag);

    /** 每条流的状态（空流重试后重置重建）。 */
    const st = {};
    function resetPumpState() {
      st.rawText = "";
      st.anyText = false;
      st.anyReasoning = false;
      st.sawTool = false;
      st.firstTokenAt = null;
      st.nextIndex = 0;
      st.textIndex = -1;
      st.reasoningIndex = -1;
      st.terminated = false;
      st.finish = null;
      st.empty = false;
      st.titlePending = "";
      st.titleDone = false;
    }
    resetPumpState();

    /** 标题请求只发一次正文：取首行、剥掉标签前缀。 */
    function* emitTitleText(text) {
      if (st.titleDone) return;
      const title = firstLineTitle(text);
      if (!title) return;
      st.titleDone = true;
      st.anyText = true;
      if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
      if (st.textIndex < 0) st.textIndex = st.nextIndex++;
      yield { type: "text-delta", index: st.textIndex, text: title };
    }

    /** 产出工具调用 chunk 并登记 pending。 */
    function emitToolCall(name, args, tool) {
      const callId = `orcaterm-${randomUUID()}`;
      const callIndex = st.nextIndex++;
      st.sawTool = true;
      self.pendingToolCalls.set(callId, { tool, name });
      if (self.pendingToolCalls.size > 32) {
        const oldest = self.pendingToolCalls.keys().next().value;
        self.pendingToolCalls.delete(oldest);
      }
      diag.lastToolCall = { name, args };
      service.noteCall(diag);
      return { type: "tool-call-delta", index: callIndex, id: callId, name, argumentsDelta: JSON.stringify(args ?? {}) };
    }


    // ---- 请求 + 消费：出口统一记一次 usage（覆盖所有硬失败 throw 与正常消费，恰好一次/调用） ----
    try {
      // ---- 请求：带重试与备用模型降级 ----
      const requestedModel = options.model || runtime.model;
      const primaryModel = service.isDisabled(requestedModel)
        ? service.getEnabledModels()[0]?.id ?? requestedModel
        : requestedModel;
      const candidates = [primaryModel];
      if (
        runtime.fallbackModel &&
        runtime.fallbackModel !== primaryModel &&
        !service.isDisabled(runtime.fallbackModel)
      ) {
        candidates.push(runtime.fallbackModel);
      }

      let response = null;
      let usedModel = primaryModel;
      let lastError = null;
      const connectTimeoutMs = Number.isFinite(runtime.connectTimeoutMs) ? runtime.connectTimeoutMs : 60000;
      // 标题是旁路辅助请求：用户不盯它，但它空着会一直显示「未命名会话」。
      // 与主对话共用 60s 超时 + 2 次重试时，最坏要等 3 分钟才落一次失败，
      // 所以标题走独立短超时且不重试——失败就放弃本轮，等下条消息再补。
      const attemptTimeoutMs = isTitlePurpose
        ? (Number.isFinite(runtime.titleTimeoutMs) ? runtime.titleTimeoutMs : 15000)
        : connectTimeoutMs;
      const maxRetries = isTitlePurpose ? 0 : runtime.maxRetries;

      for (const candidate of candidates) {
        // 401/403 时只强制续期并重发一次，避免上游持续拒绝导致无限刷新。
        // 每个候选模型独立计数：否则主模型用掉唯一一次续期后，fallback 遇 401 将不再刷新。
        let credentialRetried = false;
        usedModel = candidate;
        requestBody.user.setting.model = candidate;

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          const attemptController = new AbortController();
          const onOuterAbort = () => attemptController.abort();
          signal?.addEventListener?.("abort", onOuterAbort, { once: true });
          const timer = setTimeout(() => attemptController.abort(), attemptTimeoutMs);

          try {
            response = await service.upstreamFetch(chatUrl(cred), {
              method: "POST",
              headers: {
                ...authHeaders({ cred, token, seqId }),
                ...attributionHeaders(),
              },
              body: JSON.stringify(requestBody),
              signal: attemptController.signal,
            });
          } catch (error) {
            if (signal?.aborted) throw new LlmError("orcaterm: 请求被中止", "ABORTED", { cause: error });
            const timedOut = attemptController.signal.aborted;
            // 带上真实根因（代理通道断了 / 直连 DNS 失败等），而不是只丢一句「无法连接」。
            const netDetail = error?.proxyFallback ? error.message : describeNetError(error);
            lastError = new LlmError(
              timedOut
                ? `orcaterm: 上游 ${Math.round(attemptTimeoutMs / 1000)} 秒内没有响应，已超时`
                : `orcaterm: 无法连接 ${chatUrl(cred).slice(0, 60)}${netDetail ? `（${netDetail}）` : ""}`,
              timedOut ? "TIMEOUT" : "DISCOVERY_FAILED",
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

          if (response.ok) break;

          const text = await response.text().catch(() => "");
          const status = response.status;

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
              refreshed = await service.forceRefreshToken();
            } catch (error) {
              throw new LlmError(
                `orcaterm: 凭证无效（HTTP ${status}），且自动续期失败：${error?.message ?? error}。请在设置面板点「启动 OrcaTerm」打开调试端口让活 token 自动跟上；若 OrcaTerm 自身登录态已失效，在 OrcaTerm 窗口重新登录一次即可。`,
                "INVALID_CREDENTIAL",
                { status, cause: error }
              );
            }
            if (!refreshed?.token) {
              throw new LlmError(
                `orcaterm: 凭证无效（HTTP ${status}），且自动续期未返回可用 token。请在设置面板点「启动 OrcaTerm」打开调试端口让活 token 自动跟上；若 OrcaTerm 自身登录态已失效，在 OrcaTerm 窗口重新登录一次即可。`,
                "INVALID_CREDENTIAL",
                { status }
              );
            }
            cred = refreshed.cred;
            // 续期拿回来的还是刚才被拒的那枚 token：桌面端 AuthStore 只按本地 exp 判 fresh、
            // 直接 skip refresh，再发一次必然还是 401。这里直接给结论，不把废 token 再透传一轮。
            if (refreshed.token === token) {
              service.markTokenRejected(refreshed.token, "续期未换出新 token");
              throw new LlmError(
                `orcaterm: 凭证已失效（HTTP ${status}），服务端已作废当前登录态，而桌面端续期返回的仍是同一枚 token。请在 OrcaTerm 窗口退出登录后重新登录（微信扫码），插件会自动跟上，无需改配置。`,
                "INVALID_CREDENTIAL",
                { status }
              );
            }
            token = refreshed.token;
            userId = refreshed.userId || userId;
            // 重发用新的 seqId，避免被上游按 x-seqid 去重或串会话。
            seqId = randomUUID();
            requestBody.input = { ...requestBody.input, id: seqId };
            attempt -= 1; // 本次凭证修复不消耗重试次数
            continue;
          }
          if (isContextOverflowError(text)) {
            throw new LlmError(contextLimitMessage({ beforeChars: trimInfo.beforeChars, trimmed: trimInfo.trimmed }), "CONTEXT_OVERFLOW", { status });
          }

          const retryable = status === 429 || status >= 500;
          lastError = new LlmError(
            `orcaterm: 上游返回 HTTP ${status}${text ? ` — ${text.slice(0, 200)}` : ""}`,
            "PROVIDER_ERROR",
            { status }
          );
          if (retryable && attempt < maxRetries) {
            await delay(backoffMs(attempt), signal);
            continue;
          }
          break;
        }

        if (response && response.ok) break;
        response = null;
      }

      if (!response) throw lastError ?? new LlmError("orcaterm: 请求失败", "PROVIDER_ERROR");

      diag.usedModel = usedModel;
      diag.degraded = usedModel !== primaryModel;
      service.noteCall(diag);


      // 上游有时用 200 + JSON 体返回错误（凭证失效、限流等），不能当 SSE 流解析；
      // 有时则回「成功的非流式结果信封」（{"code":0,"data":{action...}}）——即使请求里写了
      // stream:true（会话续传 / 服务端降级）。两种 JSON 体都不能交给 SSE 帧解析器。
      let nonStreamConsumed = false;
      if (!isSseResponse(response)) {
        const text = await response.text().catch(() => "");
        const err = parseErrorBody(text);
        const preview = previewBody(text);

        const outcomeData = parseOutcomeBody(text);
        if (outcomeData) {
          // 形态一：成功的非流式结果。一次性还原正文 / 工具调用，与流式尾部兜底同等对待。
          const dataText = JSON.stringify(outcomeData);
          const toolCall = outcomeData.tool && typeof outcomeData.tool === "object"
            ? parseToolCall(dataText, allowedTools)
            : null;
          if (toolCall) {
            yield emitToolCall(toolCall.name, toolCall.args, toolCall.tool);
            st.finish = { kind: "tool-calls" };
            diag.nonStreamOutcome = "tool";
          } else {
            const extracted = askTextOf(outcomeData) || extractAnswer(dataText);
            // extractAnswer 提取不到正文时会回退返回原始 JSON —— 视作空回答，不把裸 JSON 当正文吐出去。
            const answerText = extracted === dataText ? "" : extracted;
            const outgoing = isTitlePurpose ? firstLineTitle(answerText) : answerText;
            if (outgoing) {
              st.anyText = true;
              if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
              if (st.textIndex < 0) st.textIndex = st.nextIndex++;
              yield { type: "text-delta", index: st.textIndex, text: outgoing };
              st.finish = { kind: "stop" };
              diag.nonStreamOutcome = "text";
            } else {
              // 空信封：与流式空流口径一致，以 EMPTY_RESPONSE 收尾。st.finish 直接写成 error，
              // 与尾段实际 emit 的 finish 同一标签，避免「finish 说 stop、实际报 error」的排查误导。
              st.finish = {
                kind: "error",
                reason: {
                  kind: "error",
                  failure: {
                    message: "orcaterm: 上游返回了非流式结果，但其中没有可展示的正文（信封无正文字段或正文为空）。",
                    code: "EMPTY_RESPONSE",
                  },
                },
              };
              diag.nonStreamOutcome = "empty";
            }
          }
          st.empty = !st.anyText && !st.anyReasoning && !st.sawTool;
          service.noteCall(diag);
          nonStreamConsumed = true;
        } else if (err) {
          const credential = isCredentialError(err.code, err.message);
          const detail = err.message || `code ${err.code}`;
          if (!credential) {
            throw new LlmError(
              `orcaterm: 上游错误 code ${err.code || "?"} — ${err.message || "未知"}`,
              "PROVIDER_ERROR",
              { status: response.status, code: err.code }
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
          try {
            const refreshed = await service.forceRefreshToken();
            // 续期返回同一枚 token：桌面端只看本地 exp 判 fresh、跳过 refresh，
            // 重发必然再被拒。直接给结论，不把废 token 再透传一轮。
            if (refreshed?.token && refreshed.token === token) {
              service.markTokenRejected(refreshed.token, "续期未换出新 token");
              throw new LlmError(
                `orcaterm: 凭证已失效（${detail}），服务端已作废当前登录态，而桌面端续期返回的仍是同一枚 token。请在 OrcaTerm 窗口退出登录后重新登录（微信扫码），插件会自动跟上，无需改配置。若重登后仍报同一错误，则问题不在账号，而在上游接口地址或鉴权方式已变更（对照 refs/ 下最新实现核实域名），不必反复重登。`,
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
            const retryTimer = setTimeout(() => retryController.abort(), connectTimeoutMs);
            try {
              const retry = await service.upstreamFetch(chatUrl(refreshed.cred), {
                method: "POST",
                headers: {
                  ...authHeaders({ cred: refreshed.cred, token: refreshed.token, seqId: retrySeqId }),
                  ...attributionHeaders(),
                },
                body: JSON.stringify(requestBody),
                signal: retryController.signal,
              });
              if (retry.ok && isSseResponse(retry)) {
                response = retry;
                cred = refreshed.cred;
                token = refreshed.token;
                userId = refreshed.userId || userId;
              } else {
                const retryText = await retry.text().catch(() => "");
                // 换了新 token 仍被拒：登记它，别在下一轮再拿这枚 token 去撞同一堵墙。
                service.markTokenRejected(refreshed.token, `续期后仍被拒（${retry.status}）`);
                throw new LlmError(
                  `orcaterm: 凭证已失效（${detail}），自动续期后仍被拒绝：${previewBody(retryText, 160) || `HTTP ${retry.status}`}。这通常意味着 OrcaTerm 侧的登录会话已被服务端作废，续期也换不出可用凭证 —— 请在 OrcaTerm 窗口退出登录后重新登录（微信扫码），插件会自动跟上，无需改配置。若重登后仍报同一错误，则问题不在账号，而在上游接口地址或鉴权方式已变更（对照 refs/ 下最新实现核实域名），不必反复重登。`,
                  "INVALID_CREDENTIAL",
                  { status: retry.status, code: err.code }
                );
              }
            } finally {
              clearTimeout(retryTimer);
              signal?.removeEventListener?.("abort", onAbort);
            }
          } catch (error) {
            if (error instanceof LlmError) throw error;
            throw new LlmError(
              `orcaterm: 凭证已失效（${detail}），且自动续期失败：${error?.message ?? error}。请在设置面板点「启动 OrcaTerm」打开调试端口让活 token 自动跟上；若 OrcaTerm 自身登录态已失效，在 OrcaTerm 窗口重新登录一次即可。若重登后仍报同一错误，则问题不在账号，而在上游接口地址或鉴权方式已变更（对照 refs/ 下最新实现核实域名），不必反复重登。`,
              "INVALID_CREDENTIAL",
              { cause: error }
            );
          }
        }
        if (!nonStreamConsumed && !isSseResponse(response)) {
          // 仍拿不到 SSE：附上响应体预览（HTML 登录页 / 风控文案 / 空体），避免只能看到一句「非流式」。
          // 续期重发成功时 response 已被替换为新 SSE 流，这里不抛，直接落到下方的流式读取。
          throw new LlmError(
            `orcaterm: 上游返回了非流式响应（HTTP ${response.status}）${preview ? ` — 响应体：${preview}` : "（响应体为空）"}`,
            "PROVIDER_ERROR",
            { status: response.status, bodyPreview: preview }
          );
        }
      }

      if (!response.body) throw new LlmError("orcaterm: 响应没有 body", "PROVIDER_ERROR");

      /** 处理一段已切分好的 SSE 帧。 */
      function* handleFrames(parts, envelope) {
        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith("data:")) continue;
          const parsed = parseSseData(line.slice(5));

          if (parsed.kind === "error") {
            st.terminated = true;
            const overflow = isContextOverflowError(parsed.message);
            st.finish = {
              kind: "error",
              reason: {
                kind: "error",
                failure: overflow
                  ? { message: contextLimitMessage({ beforeChars: trimInfo.beforeChars, trimmed: trimInfo.trimmed }), code: "CONTEXT_OVERFLOW" }
                  : { message: `orcaterm: ${parsed.message.slice(0, 500)}`, code: "PROVIDER_ERROR" },
              },
            };
            return;
          }
          if (parsed.kind !== "event") continue;
          const evt = parsed.evt;

          if (evt.code != null && Number(evt.code) !== 0) {
            st.terminated = true;
            const rateLimited = Number(evt.code) === 429;
            st.finish = {
              kind: "error",
              reason: {
                kind: "error",
                failure: {
                  message: rateLimited
                    ? `orcaterm: 触发限流（${evt.message ?? "chat-rpm"}），请稍后重试。单账号限速约 10 次/分钟。`
                    : `orcaterm: 上游错误 code ${evt.code}${evt.message ? ` — ${evt.message}` : ""}`,
                  code: rateLimited ? "RATE_LIMIT" : "PROVIDER_ERROR",
                },
              },
            };
            return;
          }

          // 工具事件的内容是执行结果原文，不是模型回答，直接丢弃
          if (evt.type === "tool") continue;

          if (evt.reasoning === true) {
            // 即使设置里关闭了思考展示，也要记为「有内容」，否则纯推理回复会被误报 EMPTY_RESPONSE。
            st.anyReasoning = true;
            if (runtime.showReasoning) {
              const thought = typeof evt.reasoningContent === "string" && evt.reasoningContent.length > 0
                ? evt.reasoningContent
                : typeof evt.content === "string"
                  ? evt.content
                  : "";
              if (thought) {
                if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
                if (st.reasoningIndex < 0) st.reasoningIndex = st.nextIndex++;
                yield { type: "reasoning-delta", index: st.reasoningIndex, text: thought };
              }
            }
            continue;
          }

          const piece = typeof evt.content === "string" ? evt.content : "";
          if (!piece) continue;
          st.rawText += piece;

          const out = envelope.feed(piece);
          if (out?.type === "text" && out.text) {
            if (isTitlePurpose) {
              // 标题只取首行：先缓冲，遇到换行再决定发什么，避免把标签前缀发出去。
              st.titlePending += out.text;
              const nl = st.titlePending.indexOf("\n");
              if (nl >= 0) {
                yield* emitTitleText(st.titlePending.slice(0, nl));
                st.titlePending = "";
              }
              continue;
            }
            if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
            st.anyText = true;
            if (st.textIndex < 0) st.textIndex = st.nextIndex++;
            yield { type: "text-delta", index: st.textIndex, text: out.text };
          } else if (out?.type === "tool") {
            yield emitToolCall(out.name, out.args, out.tool);
          }
        }
      }

      /** 读完整一条 SSE 流（实时转发），结果写进 st。 */
      async function* pumpStream(res, envelope) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (true) {
            if (signal?.aborted) {
              st.finish = { kind: "aborted" };
              return;
            }
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() || "";

            yield* handleFrames(parts, envelope);
            if (st.terminated) return;
          }

          buffer += decoder.decode();
          if (buffer.trim()) {
            yield* handleFrames([buffer], envelope);
            buffer = "";
            if (st.terminated) return;
          }

          if (!st.sawTool) {
            const tail = envelope.flush();
            const flushedTool = envelope.tool;
            if (flushedTool) {
              yield emitToolCall(flushedTool.name, flushedTool.args, flushedTool.tool);
            } else if (tail.text) {
              const call = parseToolCall(tail.text, allowedTools);
              if (call) {
                yield emitToolCall(call.name, call.args, call.tool);
              } else {
                const answer = extractAnswer(tail.text);
                if (answer) {
                  if (isTitlePurpose) {
                    yield* emitTitleText(st.titlePending + answer);
                    st.titlePending = "";
                  } else {
                    st.anyText = true;
                    if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
                    if (st.textIndex < 0) st.textIndex = st.nextIndex++;
                    yield { type: "text-delta", index: st.textIndex, text: answer };
                  }
                }
              }
            }
          }

          // 标题是单行：模型往往不输出换行，缓冲区里的内容在流结束时必须补发，否则标题丢失。
          if (isTitlePurpose && !st.titleDone && st.titlePending) {
            yield* emitTitleText(st.titlePending);
            st.titlePending = "";
          }

          if (!st.terminated) st.finish = { kind: st.sawTool ? "tool-calls" : "stop" };
        } finally {
          // 流未读完就退出时主动断开，避免连接悬挂。
          try { reader.cancel(); } catch {}
          try { reader.releaseLock(); } catch {}
        }
        st.empty = !st.anyText && !st.anyReasoning && !st.sawTool;
      }

      // 参考项目精髓：上游对已被轮换/过期的 token 不报 401，而是静默返回空流。
      // 所以遇到空流先强制续期一次（CDP 来源会重读活 token）并重发一次，再报 EMPTY_RESPONSE。
      let emptyRetried = false;
      // 非流式成功信封已在上方一次性还原并写好 st.finish；只读 SSE 流才走这里的泵循环
      // （泵循环顶部的 resetPumpState 会清掉非流式路径写好的状态）。
      if (!nonStreamConsumed) {
        for (;;) {
          resetPumpState();
          const envelope = createEnvelopeStreamer({ allowedTools });
          for await (const chunk of pumpStream(response, envelope)) yield chunk;

          if (!st.empty || st.finish?.kind === "error" || st.finish?.kind === "aborted") break;
          if (emptyRetried) break;
          // 标题是辅助请求：空流时不强制续期 —— 上游一换 token，主对话手里的旧 token 会
          // 静默拿到空流，等于标题请求把主对话打挂。直接按空标题收尾，交给 DSH 兜底。
          if (isTitlePurpose) break;
          emptyRetried = true;
          try {
            const refreshed = await service.forceRefreshToken();
            if (refreshed?.token) {
              cred = refreshed.cred;
              token = refreshed.token;
              userId = refreshed.userId || userId;
              // 重试用新的 seqId，避免被上游按 x-seqid 去重或串会话。
              seqId = randomUUID();
              requestBody.input = { ...requestBody.input, id: seqId };
              const retryRes = await service.upstreamFetch(chatUrl(cred), {
                method: "POST",
                headers: {
                  ...authHeaders({ cred, token, seqId }),
                  ...attributionHeaders(),
                },
                body: JSON.stringify(requestBody),
                signal,
              });
              if (retryRes.ok && isSseResponse(retryRes) && retryRes.body) {
                response = retryRes;
                continue; // 重新读流
              }
              try { retryRes.body?.cancel?.(); } catch {}
            }
          } catch {
            /* 续期失败就按空流上报 */
          }
          break;
        }
      }

      if (st.finish?.kind === "aborted") {
        yield { type: "finish", reason: { kind: "aborted", failure: { message: "用户中止", code: "ABORTED" } } };
        return;
      }
      if (st.finish?.kind === "error") {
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
    } finally {
      const ok = st.anyText || st.anyReasoning || st.sawTool;
      service.usage
        .record({
          model: options.model || runtime.model,
          ok,
          ms: Date.now() - callStartedAt,
          firstTokenMs: st.firstTokenAt === null ? undefined : st.firstTokenAt - callStartedAt,
          // 标题这类旁路请求单独打标，否则「今日调用次数」会把标题算成用户对话，越用越虚。
          purpose: isTitlePurpose
            ? "session-title"
            : (typeof options.purpose === "string" && options.purpose ? options.purpose : "chat"),
        })
        .catch(() => {});
    }
  }
}

/**
 * 测试入口：用可注入的 service 构造适配器（单测用，绕开 @deepseek-ai/dsh-llm 与真实网络）。
 * apply() 内部仍走 createService；此函数只暴露类构造，不改动生产逻辑。
 */
export function createTestAdapter(service, sessionResolver) {
  return new OrcaTermAdapter({
    service,
    sessionResolver: sessionResolver || createSessionResolver({ currentAgent: () => undefined }),
  });
}

/** Host 入口。 */
export function apply(ctx, config) {
  const cfg = config || {};
  const warn = (msg) => {
    if (ctx.logger && typeof ctx.logger.warn === "function") ctx.logger.warn(msg);
    else console.warn(msg);
  };
  const info = (msg) => {
    if (ctx.logger && typeof ctx.logger.info === "function") ctx.logger.info(msg);
    else console.info(msg);
  };

  const service = createService({ config: cfg, warn });

  const sessionResolver = createSessionResolver({
    currentAgent: () => {
      try {
        const agents = ctx.get("agents");
        return agents?.currentInitiator?.();
      } catch {
        return undefined;
      }
    },
  });

  const adapter = new OrcaTermAdapter({ service, sessionResolver });
  ctx.llm.registerAdapter([PROVIDER], adapter);
  info("orcaterm: 已注册 LLM provider");

  // ---- 设置面板的数据桥 ----
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webCtx) => {
      const webServer = webCtx?.webServer;
      if (!webServer || typeof webServer.register !== "function") {
        warn("orcaterm: webServer 不可用，设置面板将无法读取数据");
        return;
      }

      webCtx.effect(() => {
        const dispose = webServer.register({
          kind: "prefix",
          path: "/api/orcaterm-connect",
          async handler(request, response) {
            const url = new URL(request.url ?? "/", "http://127.0.0.1");
            const send = (status, payload) => {
              response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
              response.end(JSON.stringify(payload));
            };
            const path = url.pathname;

            try {
              if (path.endsWith("/status")) {
                send(200, { ok: true, ...(await service.snapshot()) });
                return;
              }

              if (path.endsWith("/models")) {
                const all = service.getModels();
                send(200, {
                  ok: true,
                  models: all.map((m) => ({ ...m, enabled: !service.isDisabled(m.id) })),
                  options: { reasoningEffort: ["low", "medium", "high"] },
                  disabledModels: service.getRuntime().disabledModels,
                  enabledCount: service.getEnabledModels().length,
                });
                return;
              }

              if (path.endsWith("/models/toggle") && request.method === "POST") {
                const body = await readJsonBody(request);
                const id = typeof body?.id === "string" ? body.id : "";
                if (!id) { send(400, { ok: false, error: "缺少模型 id" }); return; }
                const result = await service.setModelEnabled(id, body?.enabled !== false);
                const all = service.getModels();
                send(200, {
                  ok: true,
                  models: all.map((m) => ({ ...m, enabled: !service.isDisabled(m.id) })),
                  ...result,
                  enabledCount: service.getEnabledModels().length,
                });
                return;
              }

              if (path.endsWith("/config") && request.method === "POST") {
                const body = await readJsonBody(request);
                const patch = {};
                if (typeof body?.model === "string" && body.model) patch.model = body.model;
                if (typeof body?.reasoningEffort === "string") patch.reasoningEffort = body.reasoningEffort;
                if (typeof body?.showReasoning === "boolean") patch.showReasoning = body.showReasoning;
                if (typeof body?.enableTools === "boolean") patch.enableTools = body.enableTools;
                if (typeof body?.enableImages === "boolean") patch.enableImages = body.enableImages;
                if (Number.isInteger(body?.maxRetries)) patch.maxRetries = body.maxRetries;
                if (typeof body?.fallbackModel === "string") patch.fallbackModel = body.fallbackModel;
                if (Number.isFinite(body?.connectTimeoutMs)) patch.connectTimeoutMs = body.connectTimeoutMs;
                if (Number.isFinite(body?.titleTimeoutMs)) patch.titleTimeoutMs = body.titleTimeoutMs;
                if (Number.isFinite(body?.contextTrimChars)) patch.contextTrimChars = body.contextTrimChars;
                if (typeof body?.authMode === "string") patch.authMode = body.authMode;
                if (typeof body?.proxy === "string") patch.proxy = body.proxy;
                if (Number.isFinite(body?.contextWindow) && body.contextWindow > 0) patch.contextWindow = Math.floor(body.contextWindow);
                if (typeof body?.desktopAuth === "boolean") {
                  patch.desktopAuth = body.desktopAuth;
                  const d = await service.detectDesktop();
                  if (!body.desktopAuth) d.enabled = false;
                }
                if (Number.isFinite(body?.cdpPort) && Number(body.cdpPort) > 0) {
                  patch.cdpPort = Math.floor(Number(body.cdpPort));
                  service.bumpCdpCache?.();
                }
                if (typeof body?.orcatermExe === "string") {
                  patch.orcatermExe = body.orcatermExe.trim();
                  service.bumpCdpCache?.();
                }
                await service.saveRuntime(patch);
                send(200, { ok: true, config: service.getRuntime() });
                return;
              }

              if (path.endsWith("/credential/save") && request.method === "POST") {
                const body = await readJsonBody(request);
                const kind = body?.kind === "console" ? "console" : "session";
                const result = await service.saveCredential({
                  kind,
                  cookie: body?.cookie,
                  uin: body?.uin,
                  skey: body?.skey,
                });
                send(200, { ok: true, ...result });
                return;
              }

              if (path.endsWith("/credential/clear") && request.method === "POST") {
                send(200, await service.clearCredential());
                return;
              }

              if (path.endsWith("/cdp/status")) {
                send(200, { ok: true, ...(await service.cdpStatus()) });
                return;
              }

              if (path.endsWith("/cdp/launch") && request.method === "POST") {
                const body = await readJsonBody(request);
                const result = await service.launchCdp({
                  restart: body?.restart === true,
                  confirmRestart: body?.confirmRestart === true,
                });
                send(200, { ok: result.ok === true, ...result });
                return;
              }

              if (path.endsWith("/sources")) {
                const d = await service.detectDesktop();
                send(200, {
                  ok: true,
                  enabled: d.enabled,
                  bins: d.paths.bins.map((p) => ({ path: p, found: Boolean(d.oauth && d.oauth.source === p) })),
                  cookieFiles: d.paths.cookies.map((p) => ({ path: p, found: Boolean(d.cookies && d.cookies.path === p) })),
                  desktopCookieNames: d.cookies?.names || [],
                  oauth: d.oauth
                    ? { userId: d.oauth.userId, accountType: d.oauth.accountType, exp: d.oauth.exp, hasRefresh: Boolean(d.oauth.refreshToken) }
                    : null,
                });
                return;
              }

              if (path.endsWith("/quota")) {
                try {
                  send(200, { ok: true, quota: await service.fetchQuota() });
                } catch (error) {
                  send(200, { ok: false, error: error?.message ?? String(error) });
                }
                return;
              }

              if (path.endsWith("/profile")) {
                try {
                  send(200, { ok: true, profile: await service.fetchProfile() });
                } catch (error) {
                  send(200, { ok: false, error: error?.message ?? String(error) });
                }
                return;
              }

              if (path.endsWith("/diag") && request.method === "POST") {
                const body = await readJsonBody(request);
                const result = await service.testModel(body?.model);
                send(200, result);
                return;
              }

              if (path.endsWith("/usage/reset") && request.method === "POST") {
                await service.usage.reset();
                send(200, { ok: true });
                return;
              }

              send(404, { ok: false, error: "not found" });
            } catch (error) {
              send(500, { ok: false, error: error?.message ?? String(error) });
            }
          },
        });
        return () => {
          try { dispose(); } catch {}
        };
      }, "orcaterm-connect: settings bridge");
    });
  }
}

export const inject = ["llm"];
