/**
 * adapter/nonstream.js —— 非流式分支层。
 *
 * 归置内容：emitNonStreamOutcome（消费一个成功的非流式结果信封，把正文 / 推理 /
 * 工具调用按与流式一致的语义逐条发射出去）。
 *
 * 依赖方向：nonstream → emit（无环）。
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders, resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { createService } from "../service.js";
import { createPanelHandler } from "../panel-api.js";
import { askTextOf, createEnvelopeStreamer, extractAnswer } from "../envelope.js";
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
import { buildToolReceipt } from "../tool-receipt.js";
import { backoffMs, delay } from "../retry.js";
import { cleanTitle, firstLineTitle, lastUserMessage, TITLE_CONTRACT } from "../title.js";

export function createNonStreamLayer({ host, run, runtime, isTitlePurpose, service, allowedTools, requestedModel, emitLayer }) {
  const { st, diag } = run;
  const { emitToolCall } = emitLayer;

  /**
   * 用信封解析器还原工具调用，并带回被拦截的原因。
   * 非流式只有一次机会，必须同时拿到 tool 与 blocked 才能给出可纠偏的回执。
   *
   * @param {string} text 上游结果信封的完整文本。
   * @returns {{ toolCall: {name: string, args: object, tool: object} | null, blocked: object | null }}
   */
  function resolveEnvelopeTool(text) {
    const envelope = createEnvelopeStreamer({ allowedTools });
    let toolCall = null;
    for (const ch of String(text ?? "")) {
      const out = envelope.feed(ch);
      if (out?.type === "tool") {
        toolCall = { name: out.name, args: out.args, tool: out.tool };
        break;
      }
    }
    if (!toolCall) {
      envelope.flush();
      const flushed = envelope.tool;
      if (flushed) toolCall = { name: flushed.name, args: flushed.args, tool: flushed.tool };
    }
    return { toolCall, blocked: envelope.blocked };
  }

    /** 消费一个成功的非流式结果信封；只有完整迭代后才返回。 */
    async function* emitNonStreamOutcome(run, outcomeData) {
      const { st, diag } = run;
      const dataText = JSON.stringify(outcomeData);
      const resolved = outcomeData.tool && typeof outcomeData.tool === "object" ? resolveEnvelopeTool(dataText) : null;
      const toolCall = resolved ? resolved.toolCall : null;
      const blockedInfo = resolved ? resolved.blocked : null;
      if (toolCall) {
        yield emitToolCall(toolCall.name, toolCall.args, toolCall.tool);
        st.finish = { kind: "tool-calls" };
        diag.nonStreamOutcome = "tool";
      } else if (blockedInfo) {
        // 工具名不在清单 / 信封不合法：非流式没有二次请求通道，把合法清单与正确示例一次性交给上层。
        const receipt = buildToolReceipt({
          blocked: blockedInfo,
          tools: typeof emitLayer.getToolDefs === "function" ? emitLayer.getToolDefs() : [],
        });
        st.finish = {
          kind: "error",
          reason: {
            kind: "error",
            failure: {
              message: receipt || "orcaterm: 工具调用信封不合法，已拦截本次调用。",
              code: "INVALID_RESPONSE",
              stage: "tool-envelope",
            },
          },
        };
        diag.nonStreamOutcome = "tool-envelope-invalid";
      } else {
        const extracted = askTextOf(outcomeData) || extractAnswer(dataText);
        // extractAnswer 提取不到正文时会回退返回原始 JSON —— 视作空回答，不把裸 JSON 当正文吐出去。
        const answerText = extracted === dataText ? "" : extracted;
        const outgoing = isTitlePurpose ? firstLineTitle(answerText) : answerText;
        if (outgoing.trim()) {
          st.anyText = true;
          if (st.firstTokenAt === null) st.firstTokenAt = Date.now();
          if (st.textIndex < 0) st.textIndex = st.nextIndex++;
          yield { type: "text-delta", index: st.textIndex, text: outgoing };
          st.finish = { kind: "stop" };
          diag.nonStreamOutcome = "text";
        } else {
          // 空信封：与流式空流口径一致，以 EMPTY_RESPONSE 收尾。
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
    }

  return { emitNonStreamOutcome };
}
