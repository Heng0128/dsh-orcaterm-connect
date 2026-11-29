/**
 * dsh-orcaterm-connect —— 把腾讯云 OrcaTerm 内置的 LightAI 助手接入 DSH。
 *
 * Host 侧职责（各层实现在 adapter/ 下）：
 *   - 注册 LLM 适配器（provider = "orcaterm"），把 DSH 的 Chat Completions 调用
 *     翻译成 OrcaTerm assistant/chat 协议；
 *   - 真流式：SSE 帧 → text-delta / reasoning-delta / tool-call-delta；
 *   - 工具闭环：DSH 工具定义写进 emphasisPrompt，模型输出的原生工具信封转成
 *     tool-call-delta，执行结果再通过 reportToolResult 回传；
 *   - 图片：本轮新图片转成 input.files；
 *   - 通过 webServer 暴露 /api/orcaterm-connect/* 供设置面板读写。
 *
 * 本文件只保留：注册入口（apply / inject）、适配器 class 与薄壳委托、测试构造入口。
 *   adapter/prompt.js    提示词与请求准备（模型元数据 / 发现、上下文裁剪、图片）
 *   adapter/emit.js      事件发射（标题、工具调用、信封输出路由、泵状态复位）
 *   adapter/tools.js     工具层（回灌构造、结果账本、延迟提交预留）
 *   adapter/stream.js    流式主流程（编排、帧处理、SSE 泵）
 *   adapter/nonstream.js 非流式分支
 *   adapter/finish.js    收尾与错误映射（终态、限流、超时 / Retry-After）
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders, resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { createService } from "./service.js";
import { createPanelHandler } from "./panel-api.js";
import { askTextOf, createEnvelopeStreamer, extractAnswer, parseToolCall } from "./envelope.js";
import { createSessionResolver } from "./session-map.js";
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
} from "./messages.js";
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
} from "./protocol.js";
import { describeNetError } from "./proxy-http.js";
import { backoffMs, delay } from "./retry.js";
import { cleanTitle, firstLineTitle, lastUserMessage, TITLE_CONTRACT } from "./title.js";
import {
  PROVIDER,
  collectPromptImages,
  createPromptContext,
  discoverModels,
  listModels,
  prepareCall,
  providerInfo,
  providerRetryPolicy,
  resolveModel,
  resolveModelFromRuntime,
} from "./adapter/prompt.js";
import { rateLimitError, recordRateLimitHint, settleFinish as settleFinishImpl, throwIfRateLimited } from "./adapter/finish.js";
import { reserveToolResult } from "./adapter/tools.js";
import { streamChunks as streamChunksImpl } from "./adapter/stream.js";

// 可配置 provider 目录与模型发现共用本插件的 settings namespace（cordis.patch.yml id/name）。
const SETTINGS_NS = "dsh-orcaterm-connect";
// chat 上行实际使用的端点域名（protocol.js CHAT_BASE），作为未显式配置 baseURL 时的缺省。
const DEFAULT_BASE_URL = "https://lightai.cloud.tencent.com";

/** 使用当前挂载服务解析 offloaded 图片只读路径；缺失或异常时逐图降级为无路径占位。 */
function contextImageAccessResolver(ctx) {
  if (typeof ctx?.get !== "function") return undefined;
  return (ref) => {
    try {
      const attachments = ctx.get("attachments");
      const fs = ctx.get("fs");
      if (!attachments || typeof fs?.processPathFromHostPath !== "function") return undefined;
      return resolveImageAttachmentAccess(
        attachments,
        (hostPath) => fs.processPathFromHostPath(hostPath),
        ref,
      );
    } catch {
      return undefined;
    }
  };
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
    /** 已发出但无法确认上游是否接收的工具调用 id；禁止重放非幂等 review。 */
    this.uncertainToolResults = new Set();
    /** 正在回灌的工具调用 id，阻止并发重复发送非幂等 review。 */
    this.inFlightToolResults = new Set();
    /** 仅在服务端 429 明确给出 Retry-After 时启用，避免无提示限流被永久冷却。 */
    this.rateLimitUntil = 0;
  }

  // ---- 以下为薄壳：实现全部在 adapter/ 各层 ----
  recordRateLimitHint(response) {
    return recordRateLimitHint(this, response);
  }

  rateLimitError() {
    return rateLimitError(this);
  }

  throwIfRateLimited() {
    throwIfRateLimited(this);
  }

  reserveToolResult(options) {
    return reserveToolResult(this, options);
  }

  providerInfo(provider) {
    return providerInfo(this, provider);
  }

  providerRetryPolicy() {
    return providerRetryPolicy(this);
  }

  async listModels(provider) {
    return listModels(this, provider);
  }

  resolveModelFromRuntime(provider, modelId, runtime) {
    return resolveModelFromRuntime(this, provider, modelId, runtime);
  }

  async resolveModel(provider, modelId, signal) {
    return resolveModel(this, provider, modelId, signal);
  }

  async prepareCall(provider, model, signal) {
    return prepareCall(this, provider, model, signal);
  }

  async discoverModels(request, signal) {
    return discoverModels(this, request, signal);
  }


  /** 必须同步返回 AsyncIterable。 */
  stream(options, runtimeSnapshot) {
    const self = this;
    return (async function* () {
      const release = self.reserveToolResult(options);
      try {
        yield* self.streamChunks(options, runtimeSnapshot);
      } finally {
        release();
      }
    })();
  }

  async *streamChunks(options, runtimeSnapshot) {
    yield* streamChunksImpl(this, options, runtimeSnapshot);
  }

  /**
   * 收尾：把本轮流式状态映射成终态 finish 事件。
   * 只读 run.st（取其引用，不复制状态），事件字段与顺序与原尾部实现逐字一致。
   */
  *settleFinish(run) {
    const { st } = run;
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
    // 有产出但被超时打断时，st.finish 已带 truncated / timeout 诊断：
    // 原样透出，宿主才知道「这是被打断但可继续」而不是正常说完。
    if (st.finish?.reason && typeof st.finish.reason === "object") {
      yield { type: "finish", reason: { ...st.finish.reason, kind: st.finish.reason.kind || st.finish.kind || "stop" } };
      return;
    }
    yield { type: "finish", reason: { kind: st.finish?.kind || "stop" } };
  }
}

/**
 * 测试入口：用可注入的 service 构造适配器（单测用，绕开 @deepseek-ai/dsh-llm 与真实网络）。
 * apply() 内部仍走 createService；此函数只暴露类构造，不改动生产逻辑。
 */
export function createTestAdapter(service, sessionResolver, imageAccessResolver) {
  return new OrcaTermAdapter({
    service,
    sessionResolver: sessionResolver || createSessionResolver({ currentAgent: () => undefined }),
    imageAccessResolver,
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

  const service = createService({
    config: cfg,
    warn,
    getAttributionHeaders: () => attributionHeaders(),
    onModelsUpdated: () => ctx.emit("llm/models-updated", PROVIDER),
  });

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

  const adapter = new OrcaTermAdapter({
    service,
    sessionResolver,
    imageAccessResolver: contextImageAccessResolver(ctx),
  });
  const llmDisposers = [ctx.llm.registerAdapter([PROVIDER], adapter)];
  info("orcaterm: 已注册 LLM provider");

  // ---- 可配置 provider 目录 + 模型发现（dsh-llm 0.2.2-rc.5）----
  // settingsPath=[]：整个 dsh-orcaterm-connect 配置段就是这个 provider profile；
  // declared=false：route 由本插件自带并始终注册，不是「仅由配置声明」的网关/自建路由。
  // 这两项只是给宿主配置界面的附加元数据，登记失败不能拖垮已注册的适配器。
  try {
    llmDisposers.push(ctx.llm.registerConfigurableProviders([{
      provider: PROVIDER,
      displayName: "OrcaTerm",
      settingsNs: SETTINGS_NS,
      settingsPath: [],
      declared: false,
      defaultBaseURL: DEFAULT_BASE_URL,
    }]));
  } catch (error) {
    warn(`orcaterm: 可配置 provider 目录登记失败（不影响已注册适配器）：${error?.message ?? error}`);
  }
  try {
    llmDisposers.push(ctx.llm.registerModelDiscovery(SETTINGS_NS, (request, signal) => adapter.discoverModels(request, signal)));
  } catch (error) {
    warn(`orcaterm: 模型发现登记失败（不影响已注册适配器）：${error?.message ?? error}`);
  }
  ctx.effect(() => () => {
    for (const dispose of [...llmDisposers].reverse()) {
      try { dispose(); } catch {}
    }
  }, "orcaterm-connect: llm registrations");

  // ---- 设置面板的数据桥（路由实现已拆到 panel-api.js）----
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer", "connection"], (webCtx) => {
      const webServer = webCtx?.webServer;
      const connection = webCtx?.connection;
      if (!webServer || typeof webServer.register !== "function") {
        warn("orcaterm: webServer 不可用，设置面板将无法读取数据");
        return;
      }
      if (!connection || typeof connection.requestRejection !== "function") {
        warn("orcaterm: connection 不可用，设置面板已禁用");
        return;
      }

      webCtx.effect(() => {
        const dispose = webServer.register({
          kind: "prefix",
          path: "/api/orcaterm-connect",
          handler: createPanelHandler({
            service,
            requestRejection: (request) => connection.requestRejection(request),
          }),
        });
        return () => {
          try { dispose(); } catch {}
        };
      }, "orcaterm-connect: settings bridge");
    });
  }
}

export const inject = ["llm"];
