/**
 * adapter/emit.js —— 事件发射层。
 *
 * 归置内容：泵状态复位（resetPumpState）、标题增量发射（emitTitleText）、
 * 工具调用发射（emitToolCall）、信封输出路由（routeEnvelopeOut）。
 *
 * 所有写入都落在 run.st 上（只取引用），st 字段写入顺序即事件顺序，不得调整。
 * 依赖方向：emit → finish（无环）。
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders, resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { createService } from "../service.js";
import { createPanelHandler } from "../panel-api.js";
import { askTextOf, createEnvelopeStreamer, extractAnswer, parseToolCall } from "../envelope.js";
import { createSessionResolver } from "../session-map.js";
import { BRIDGE_SERVER, TOOL_SERVER_FIELD, TOOL_TYPE } from "../tool-prompt.js";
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

/** 工具描述上限：只用于工具调用的展示字段，超长会挤占界面。 */
const TOOL_DESC_LIMIT = 60;

/** 把工具描述压成一行短文本；没有描述时退回工具名。 */
function describeTool(def, name) {
  const raw = def && typeof def.description === "string" ? def.description.replace(/\s+/g, " ").trim() : "";
  if (!raw) return name;
  return raw.length > TOOL_DESC_LIMIT ? `${raw.slice(0, TOOL_DESC_LIMIT)}…` : raw;
}

/** 参数必须是对象；非对象一律按空对象，保证宿主拿到的是可解析的 arguments。 */
function plainArgs(args) {
  return args && typeof args === "object" && !Array.isArray(args) ? args : {};
}

export function createEmitLayer({ host, run, runtime, isTitlePurpose, service, toolDefs }) {
  const { st, diag } = run;

  /** 本流可用的工具定义：只用于工具对象的描述回填，不再做参数前置校验。 */
  const toolList = Array.isArray(toolDefs) ? toolDefs : [];

    /** 每条流的状态（空流重试后重置重建）。 */
    // st 已由上方 `run.st` 持有（见 `const { st, diag } = run;`），此处不再重复建对象。
    function resetPumpState() {
      st.anyText = false;
      st.anyReasoning = false;
      st.narrativeText = "";
      st.sawTool = false;
      st.firstTokenAt = null;
      st.nextIndex = 0;
      st.textIndex = -1;
      st.reasoningIndex = -1;
      st.terminated = false;
      st.doneReceived = false;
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

    /**
     * 产出工具调用 chunk 并登记 pending。
     *
     * 参数合法性交给宿主校验：插件不再前置判 Schema，省掉一份必然与宿主漂移的规则。
     * 工具对象在这里按工具名回填 type / uiServer / description，模型只写 name 与 args。
     */
    function emitToolCall(name, args, tool) {
      const def = toolList.find((item) => item && item.name === name) ?? null;
      const toolObject = {
        type: TOOL_TYPE,
        [TOOL_SERVER_FIELD]: BRIDGE_SERVER,
        name,
        description: describeTool(def, name),
        args: plainArgs(args),
      };
      const callId = `orcaterm-${randomUUID()}`;
      const callIndex = st.nextIndex++;
      st.sawTool = true;
      host.pendingToolCalls.set(callId, { tool: toolObject, name });
      // 32 条上限同样是内存护栏，但比 reportedToolCalls(64) 更紧：被pending淘汰的
      // callId 此后只能按 orphan 走合并回灌（见 streamChunks 顶部），不再有独立工具对象。
      // 两处上限口径不同是既有取舍，不要单方面调大而不评估孤儿归因与租约容量。
      if (host.pendingToolCalls.size > 32) {
        const oldest = host.pendingToolCalls.keys().next().value;
        host.pendingToolCalls.delete(oldest);
      }
      diag.lastToolCall = { name, args };
      service.noteCall(diag);
      return { type: "tool-call-delta", index: callIndex, id: callId, name, argumentsDelta: JSON.stringify(args ?? {}) };
    }


    /**
     * 把 envelope 的一个输出路由到实时通道（叙述累加/转发、正文去重、工具登记）。
     * 抽自 handleFrames：实时帧与流末排空共用同一套语义，避免两条路径复制粘贴后漂移。
     */
    function* routeEnvelopeOut(run, out) {
      // st 取自 run（与方法体顶层 `const { st, diag } = run;` 为同一对象），只取引用不复制状态。
      const { st } = run;
      if (out?.type === "narrative" && out.text) {
        if (!out.text.trim()) return;
        if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
        if (!isTitlePurpose) st.narrativeText += out.text;
        // 信封外的裸文本/散文是旁白；隐藏思考时立即转正文，避免等到关流。
        if (runtime.showReasoning) {
          st.anyReasoning = true;
          if (st.reasoningIndex < 0) st.reasoningIndex = st.nextIndex++;
          yield { type: "reasoning-delta", index: st.reasoningIndex, text: out.text };
        } else if (!isTitlePurpose) {
          st.anyText = true;
          if (st.textIndex < 0) st.textIndex = st.nextIndex++;
          yield { type: "text-delta", index: st.textIndex, text: out.text };
        }
        return;
      }
      if (out?.type === "text" && out.text) {
        let text = out.text;
        if (!isTitlePurpose && out.narrative === true && st.narrativeText && text.startsWith(st.narrativeText)) {
          text = text.slice(st.narrativeText.length);
        }
        if (text.length === 0) return;
        if (isTitlePurpose) {
          // 标题只取首行：先缓冲，遇到换行再决定发什么，避免把标签前缀发出去。
          st.titlePending += text;
          const nl = st.titlePending.indexOf("\n");
          if (nl >= 0) {
            yield* emitTitleText(st.titlePending.slice(0, nl));
            st.titlePending = "";
          }
          return;
        }
        if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
        st.anyText = true;
        if (st.textIndex < 0) st.textIndex = st.nextIndex++;
        yield { type: "text-delta", index: st.textIndex, text };
        return;
      }
      if (out?.type === "tool") {
        yield emitToolCall(out.name, out.args, out.tool);
      }
    }

  return { resetPumpState, emitTitleText, emitToolCall, routeEnvelopeOut, getToolDefs: () => toolList };
}
