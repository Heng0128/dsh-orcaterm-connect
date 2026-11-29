/**
 * adapter/prompt.js —— 提示词与请求准备层。
 *
 * 归置内容：模型元数据与发现（providerInfo / providerRetryPolicy / listModels /
 * resolveModelFromRuntime / resolveModel / prepareCall / discoverModels）、
 * 上下文裁剪与系统提示词装配（createPromptContext）、本轮图片采集与 emphasis 提示
 * （collectPromptImages）。
 *
 * 装配类函数以「参数入、结果出」的纯函数形态工作，不持有本轮流状态。
 * 依赖方向：prompt → finish（无环）。
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders, resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import {
  createService,
  REASONING_EFFORTS as SERVICE_REASONING_EFFORTS,
  reasoningCapabilitiesOf,
  resolveEffortForModel,
} from "../service.js";
import { createPanelHandler } from "../panel-api.js";
import { askTextOf, createEnvelopeStreamer, extractAnswer, parseToolCall } from "../envelope.js";
import { createSessionResolver } from "../session-map.js";
import { buildToolPrompt, BRIDGE_SERVER } from "../tool-prompt.js";
import { sampleToolShape } from "../tool-shape.js";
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
  MAX_OUTPUT_TOKENS,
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
import { abortable, snapshotRuntime } from "./finish.js";

export const PROVIDER = "orcaterm";
// 档位枚举的唯一来源在 service.js；此处仅以别名转出，供宿主侧沿用旧导入名。
export const REASONING_EFFORTS = SERVICE_REASONING_EFFORTS;

/**
 * 按模型能力把档位 id 列表变成 DSH 需要的 { id, name } 列表。
 *
 * 顺序沿用模型声明顺序；自定义模型未声明 efforts 时按全档处理。
 */
function effortsOf(model) {
    const capabilities = reasoningCapabilitiesOf(model);
    return capabilities.efforts.map((id) => (
      SERVICE_REASONING_EFFORTS.find((effort) => effort.id === id) ?? { id, name: id }
    ));
}

/** 某模型在一份 runtime 快照下的默认档：显式配置 > 历史全局值 > 模型默认档。 */
function effortOf(model, runtime) {
    const capabilities = reasoningCapabilitiesOf(model);
    const stored = runtime?.reasoningEffortByModel && typeof runtime.reasoningEffortByModel === "object"
      ? runtime.reasoningEffortByModel[model?.id]
      : undefined;
    const candidate = typeof stored === "string" && stored ? stored : runtime?.reasoningEffort;
    const resolved = resolveEffortForModel(model, candidate);
    return resolved.effort || capabilities.defaultEffort;
}
// dsh-llm 注册适配器时直接捕获此“已解析”策略，不会再帮我们补默认值。
// maxRetries:0 显式关闭宿主重试，避免与插件内 maxRetries/fallback 叠加。
const PROVIDER_RETRY_POLICY = Object.freeze({
  mode: "normal",
  maxRetries: 0,
  retryableCodes: Object.freeze(["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"]),
  initialDelayMs: 500,
  maxDelayMs: 10000,
  jitterRatio: 0.1,
});

// ---- 模型元数据与发现（原 OrcaTermAdapter 方法，逐字迁移，首参 host）----
export function providerInfo(host, provider) {
    return { id: provider, name: "OrcaTerm" };
}

export function providerRetryPolicy(host) {
    return PROVIDER_RETRY_POLICY;
}

export async function listModels(host, provider) {
    // 必须先等磁盘配置合并进 runtime，否则停用的模型会重新出现在选择器里
    await host.options.service.ready();
    const models = host.options.service.getEnabledModels();
    const runtime = host.options.service.getRuntime();
    return models.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      ...(m.note ? { description: `OrcaTerm 免费 · ${m.note}` } : { description: "OrcaTerm 免费" }),
      inputModalities: ["text", "image"],
      // 档位能力随模型目录一起下发：单档模型只有一个 effort（选择器视为固定）。
      reasoning: { efforts: effortsOf(m), defaultEffort: effortOf(m, runtime) },
    }));
}

export function resolveModelFromRuntime(host, provider, modelId, runtime) {
    const models = host.options.service.getModels();
    // DSH 的 compaction（normalizeModelInfo）强制 resolved.id === 请求的 model，
    // 所以这里必须精确返回请求的 id，不能替换成别的模型；停用模型只影响
    // listModels 的选择器，不影响已路由会话的解析。
    const requested = modelId || runtime.model;
    const found = models.find((m) => m.id === requested);
    // 档位按模型能力收敛：hy4 只有 high，hy3 只有 low/high，其余三档。
    const capabilities = reasoningCapabilitiesOf(found);
    const defaultEffort = effortOf(found, runtime) || capabilities.defaultEffort;
    return {
      provider,
      id: requested,
      name: found ? found.name : "OrcaTerm",
      defaultMaxTokens: MAX_OUTPUT_TOKENS,
      inputModalities: ["text", "image"],
      reasoning: { efforts: effortsOf(found), defaultEffort, fixed: capabilities.fixed },
      // DSH 的 compaction-basic 需要模型上下文容量来算压缩阈值；缺了会在
      // 模型切换时报 "no context capacity"。默认值统一由 service.js 定义
      // （DEFAULT_CONTEXT_WINDOW），它同时决定宿主 compaction-basic 的压缩阈值。
      context: { contextWindow: runtime.contextWindow },
    };
}

export async function resolveModel(host, provider, modelId, signal) {
    signal?.throwIfAborted?.();
    await abortable(host.options.service.ready(), signal);
    signal?.throwIfAborted?.();
    return host.resolveModelFromRuntime(provider, modelId, snapshotRuntime(host.options.service.getRuntime()));
}

  /**
   * 把模型解析与派发绑定到同一代连接事实：先按精确 route/model 解析，再返回
   * 该代固定的 stream 入口。options.signal 仍由 this.stream 原样透传。
   */
export async function prepareCall(host, provider, model, signal) {
    signal?.throwIfAborted?.();
    await abortable(host.options.service.ready(), signal);
    signal?.throwIfAborted?.();
    const runtime = snapshotRuntime(host.options.service.getRuntime());
    const resolved = host.resolveModelFromRuntime(provider, model, runtime);
    return { model: resolved, stream: (options) => host.stream(options, runtime) };
}

  /**
   * 目录发现。命中本适配器自有 route（或尚未命名 route 的草稿）时直接回答
   * 自有模型目录，不发网络请求；未知 route 返回空目录——本适配器没有端点
   * 列模型协议，不假装有。只披露内部确实已知的字段。
   */
export async function discoverModels(host, request, signal) {
    signal?.throwIfAborted?.();
    const provider = request?.provider;
    if (provider && provider !== PROVIDER) return [];
    // 先等磁盘配置合并进 runtime，与 listModels/resolveModel 的停用口径一致。
    await abortable(host.options.service.ready(), signal);
    signal?.throwIfAborted?.();
    const runtime = host.options.service.getRuntime();
    return host.options.service.getEnabledModels().map((m) => ({
      id: m.id,
      name: m.name,
      inputModalities: ["text", "image"],
      reasoning: { efforts: effortsOf(m), defaultEffort: effortOf(m, runtime) },
    }));
}

// ---- 上下文裁剪 / 系统提示词 / 工具定义装配 ----
export function createPromptContext({ options, runtime, isTitlePurpose, isAuxiliaryPurpose, envelopeOptions }) {
    const trimCurrentHistory = (messages) => {
      if (runtime.contextTrimChars === 0) {
        return {
          messages,
          trimmed: false,
          dropped: 0,
          beforeChars: messages.reduce((sum, m) => sum + String(m?.content ?? "").length, 0),
          afterChars: messages.reduce((sum, m) => sum + String(m?.content ?? "").length, 0),
        };
      }
      return trimHistory(messages, {
        threshold: runtime.contextTrimChars > 0 ? runtime.contextTrimChars : undefined,
      });
    };
    const oneShotSystem = typeof options.system === "string" ? options.system.trim() : "";
    const auxiliarySystem = isTitlePurpose
      ? [oneShotSystem, TITLE_CONTRACT].filter(Boolean).join("\n\n")
      : oneShotSystem;
    const systemPrompt = isTitlePurpose
      ? auxiliarySystem
      : [systemInstructionOf(options.messages), auxiliarySystem].filter(Boolean).join("\n\n");

    // ---- 工具定义写进 emphasisPrompt ----
    const toolsEnabled = runtime.enableTools !== false && !isAuxiliaryPurpose;
    // rawTools 保留宿主原始值（含「不是数组」的情况），只用于结构采样与丢弃计数，不参与渲染。
    const rawTools = toolsEnabled ? options.tools : null;
    const tools = toolsEnabled && Array.isArray(rawTools)
      ? rawTools.filter((t) => t && typeof t.name === "string")
      : [];
    // 现有过滤会静默丢弃「非对象 / name 非字符串」的工具：只补观测计数，不改丢弃行为。
    const toolDropped = Array.isArray(rawTools) ? Math.max(0, rawTools.length - tools.length) : 0;
    // 一次性结构指纹：仅首次见到非空 tools 时产生，用于确认宿主传扁平还是嵌套 function 形态。
    const toolShape = sampleToolShape(rawTools, toolDropped);
    const toolPrompt = buildToolPrompt(tools, { toolNamespace: BRIDGE_SERVER });
    const allowedTools = new Set(tools.map((t) => t.name));

    // ---- 首次提问 or 工具结果回灌 ----
    const toolResults = findTrailingToolResults(options.messages);
    const isToolFollowUp = !isAuxiliaryPurpose && toolResults.length > 0;

    let promptText = "";
    let trimInfo = { trimmed: false, dropped: 0, beforeChars: 0, afterChars: 0 };
    if (isTitlePurpose) {
      // 标题只看最后一条用户消息：历史越长，模型越容易当成「继续回答」而不是起标题。
      const all = Array.isArray(options.messages) ? options.messages : [];
      const target = lastUserMessage(all);
      const picked = target ? [target] : [];
      promptText = toAcpEnvelope(picked, undefined, envelopeOptions);
      trimInfo = {
        trimmed: all.length > picked.length,
        dropped: Math.max(0, all.length - picked.length),
        beforeChars: all.reduce((sum, m) => sum + (typeof m?.content === "string" ? m.content.length : 0), 0),
        afterChars: picked.reduce((sum, m) => sum + String(m.content ?? "").length, 0),
      };
    } else if (!isToolFollowUp) {
      trimInfo = trimCurrentHistory(options.messages);
      promptText = toAcpEnvelope(trimInfo.messages, undefined, envelopeOptions);
    }
  return {
    trimCurrentHistory,
    systemPrompt,
    tools,
    toolPrompt,
    allowedTools,
    // 诊断：被过滤丢弃的工具数（每轮）+ 首次采样的结构指纹（仅首轮非 null）。
    toolDropped,
    toolShape,
    toolResults,
    isToolFollowUp,
    promptText,
    trimInfo,
  };
}

// ---- 本轮图片采集 + emphasis 提示 ----
export async function collectPromptImages({
  options,
  runtime,
  service,
  requestedModel,
  isToolFollowUp,
  systemPrompt,
  toolPrompt,
  isAuxiliaryPurpose,
  throwIfAborted,
}) {
    // ---- 图片 ----
    let imageFiles = [];
    let imageSkipped = [];
    if (!isToolFollowUp && !isAuxiliaryPurpose && runtime.enableImages !== false) {
      try {
        const collected = await collectImageFiles(options.messages, {
          model: requestedModel,
          attachmentsDir: service.attachmentsDir,
        });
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

    const emphasis = [systemPrompt, toolPrompt, imageNotice].filter(Boolean).join("\n\n");
    throwIfAborted();
  return { imageFiles, imageSkipped, imageNotice, emphasis };
}
