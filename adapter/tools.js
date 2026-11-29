/**
 * adapter/tools.js —— 工具层。
 *
 * 归置内容：工具结果回灌构造（resolveToolFollowUp：review 提示、租约、裁剪）、
 * 工具结果账本（提交 / 标记不确定 / 收尾结算）、工具结果延迟提交预留接口。
 *
 * 账本只持有本轮 run 内对象的引用与三个状态位，不复制实例状态。
 * 依赖方向：tools → finish（无环）。
 */
import { randomUUID } from "node:crypto";
import { LlmAdapter, LlmError, attributionHeaders, resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { createService } from "../service.js";
import { createReadLedger } from "../read-ledger.js";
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

// ---- 工具结果预留（原 OrcaTermAdapter 方法）----
export function reserveToolResult(host, options) {
    // 标题 / compaction 是旁路辅助请求，不参与工具回灌租约。
    if (options?.purpose === "session-title" || options?.purpose === "compaction") return () => {};
    const results = findTrailingToolResults(options?.messages);
    const reserved = [];
    // batchSeen 只用于区分两类「同一 callId 在一批里出现两次」：
    //   - 本批尾部结果重复携带（宿主/模型重发同一结果）：去重跳过即可，重复回传不该毒化会话；
    //   - 上一请求仍持有 inFlight 租约时又收到同一 callId：真正的并发重入，必须拒绝，
    //     因为服务端 review/reportToolResult 不幂等，重复提交会永久失败。
    const batchSeen = new Set();
    try {
      // 并行工具调用会一次带回多条尾部结果：逐条登记，但口径必须与 streamChunks
      // 的提交集合一致 —— 有 callId、能在 pendingToolCalls 找到、且尚未回传。
      for (const result of results) {
        const callId = result?.toolCallId;
        if (!callId || !host.pendingToolCalls.has(callId)
          || host.reportedToolCalls.has(callId) || host.uncertainToolResults.has(callId)) continue;
        if (batchSeen.has(callId)) continue;
        batchSeen.add(callId);
        if (host.inFlightToolResults.has(callId)) {
          throw new LlmError("orcaterm: 同一工具结果正在回灌，不能并发重复发送。", "INVALID_REQUEST");
        }
        host.inFlightToolResults.add(callId);
        reserved.push(callId);
      }
    } catch (error) {
      // 登记中途撞上并发重入时，回滚本批已登记的全部 callId：否则先登记的条目会
      // 残留到进程重启，之后每次携带该 callId 都抛 INVALID_REQUEST（永久毒化）。
      // reportedToolCalls / pendingToolCalls 不在本方法内修改，无需回滚。
      for (const callId of reserved) host.inFlightToolResults.delete(callId);
      throw error;
    }
    if (reserved.length === 0) return () => {};
    return () => {
      for (const callId of reserved) host.inFlightToolResults.delete(callId);
    };
}

// ---- 工具结果回灌：review 提示、租约与裁剪 ----
/** 宿主 dsh-tools pipeline 在审批未放行时写进结果的固定英文原因。 */
const APPROVAL_DENIALS = [
  { pattern: /the user rejected tool/i, text: "用户拒绝了这次工具调用" },
  { pattern: /approval for tool .* was cancelled/i, text: "这次工具调用的审批被取消" },
  { pattern: /requires approval, but no approval channel is available/i, text: "当前环境没有可用的审批通道" },
  { pattern: /requires approval \(not yet supported\)/i, text: "当前环境未启用审批服务" },
  { pattern: /requires approval, but the call has no agent/i, text: "该调用没有可路由审批的会话" },
];

/**
 * 识别宿主的审批拒绝，并给出「不要重试」的明确指令。
 *
 * 审批拒绝与参数错误在插件侧都只是 isError，但处理方式相反：后者应当修正参数后重试，
 * 前者重试只会再次弹审批。不回灌这层语义，模型会把用户拒绝当成失败反复重试。
 *
 * @param {string} text 工具结果文本。
 * @returns {string} 命中审批拒绝时返回提示前缀；否则返回空串。
 */
export function approvalNoticeOf(text) {
  const value = String(text ?? "");
  if (!value) return "";
  for (const rule of APPROVAL_DENIALS) {
    if (rule.pattern.test(value)) {
      return `[${rule.text}，不是参数错误] 不要重试同一调用；如仍需该操作，先向用户说明原因并询问是否换一种方式。`;
    }
  }
  return "";
}

/** 读账本挂在适配器实例上：跨轮次存活，路径条目随写入类工具调用失效。 */
function readLedgerOf(host) {
  if (!host.readLedger) host.readLedger = createReadLedger();
  return host.readLedger;
}

export function resolveToolFollowUp({
  host,
  options,
  toolResults,
  isToolFollowUp,
  trimInfo,
  promptText,
  trimCurrentHistory,
  envelopeOptions,
}) {
    // ---- 工具结果回灌：review/reportToolResult 一次只对应一个 tool 对象 ----
    let reviewTool = null;
    let reviewResult = "";
    const toolResultLeases = [];
    if (isToolFollowUp) {
      const unreported = [];
      const batchSeen = new Set();
      for (const tr of toolResults) {
        const callId = tr?.toolCallId;
        if (callId && (host.reportedToolCalls.has(callId) || host.uncertainToolResults.has(callId))) continue;
        if (callId && batchSeen.has(callId)) continue;
        if (callId) batchSeen.add(callId);
        unreported.push(tr);
      }
      if (unreported.length === 0) {
        // 全都回传过了：当作普通追问，不重复回灌
        trimInfo = trimCurrentHistory(options.messages);
        promptText = toAcpEnvelope(trimInfo.messages, undefined, envelopeOptions);
      } else {
        // 并行工具调用会一次带回多条未回传结果。OrcaTerm 的 review 信封只有单个
        // tool + 单段 toolResult，所以按 refs/orcaterm-model-proxy 的做法：把本轮
        // 全部结果合成一段文本（空行分隔），用第一个可匹配的 pending 工具对象发
        // 一次 review，成功后再一次性提交本轮所有相关 callId。
        // 归因口径：orphan（pendingToolCalls 查不到的遗留/被淘汰结果）与 pending
        // 结果混在同一段文本里、统一挂在 firstPending 的 tool 对象下；下面把本轮
        // unreported 的所有 callId 一并记为已回传。这是单工具信封的既定取舍，
        // 不是逐条对应关系，排查「结果归属哪个工具」时需结合文本顺序判断。
        // 注意：不加「工具 X 执行结果：」这类前缀 —— 服务端已通过 tool 对象知道
        // 是哪个工具，加前缀会被模型连前缀一起复述（实测现象）。
        const parts = [];
        let firstPending = null;
        for (const tr of unreported) {
          const callId = tr.toolCallId;
          const pending = callId ? host.pendingToolCalls.get(callId) : undefined;
          if (!firstPending && pending?.tool) firstPending = pending;
          // 读账本：同一文件重复全量读且内容未变时，把整段结果降维成一行回执，
          // 避免多轮小步任务里同一份内容反复进入上下文；写入类调用在此失效条目。
          const resultText = readLedgerOf(host).transform(pending?.tool, textOf(tr), tr.isError === true);
          // 出错时才标注，因为错误信息需要模型明确知道是失败。
          if (tr.isError === true) {
            // 审批拒绝同样落在 isError，但语义相反：必须明确告诉模型不要重试。
            const notice = approvalNoticeOf(resultText);
            parts.push(notice ? `${notice}\n${resultText || "未知错误"}` : `[执行失败] ${resultText || "未知错误"}`);
          } else {
            parts.push(resultText);
          }
        }
        reviewTool = firstPending?.tool || null;
        reviewResult = parts.join("\n\n");
        if (!reviewTool) {
          // 找不到任何对应的工具对象（可能是重启后遗留），退回普通请求
          promptText = toAcpEnvelope(trimInfo.messages || options.messages, undefined, envelopeOptions);
        } else {
          // 只有确实进入 review/reportToolResult 的结果才建立提交租约；
          // 普通请求不能把未真正回传的 orphan 结果标记为已回传。
          for (const tr of unreported) {
            if (tr.toolCallId) toolResultLeases.push({ callId: tr.toolCallId });
          }
        }
      }
    }
  return { reviewTool, reviewResult, toolResultLeases, promptText, trimInfo };
}

// ---- 工具结果账本：提交 / 标记不确定 / 收尾结算 ----
export function createToolResultLedger(host, run, toolResultLeases) {
  const { st, diag } = run;
  const ledger = { committed: false, possiblySent: false };

    const commit = () => {
      if (ledger.committed || toolResultLeases.length === 0) return;
      ledger.committed = true;
      for (const { callId } of toolResultLeases) {
        host.reportedToolCalls.add(callId);
        host.uncertainToolResults.delete(callId);
        host.pendingToolCalls.delete(callId);
      }
      // 64 条上限只是内存护栏：Set 按插入序淘汰最旧条目。callId 由适配器逐次新生成，
      // 正常不会复用，所以淘汰不影响判重；仅当宿主复用历史 callId 时才会失去去重保护，
      // 此时服务端非幂等的 review 可能被重复提交。不要在别处绕过该上限直接累积。
      while (host.reportedToolCalls.size > 64) {
        const oldest = host.reportedToolCalls.values().next().value;
        host.reportedToolCalls.delete(oldest);
      }
    };
    const markUncertain = () => {
      if (ledger.committed || !ledger.possiblySent || toolResultLeases.length === 0) return;
      for (const { callId } of toolResultLeases) host.uncertainToolResults.add(callId);
      while (host.uncertainToolResults.size > 64) {
        const oldest = host.uncertainToolResults.values().next().value;
        host.uncertainToolResults.delete(oldest);
        // 不能留下可重新匹配的 pending，否则被淘汰的旧结果会再次获得 review 工具对象。
        host.pendingToolCalls.delete(oldest);
      }
    };
    const settle = () => {
      if (ledger.committed || toolResultLeases.length === 0) return;
      if (st.anyText || st.anyReasoning || st.sawTool) commit();
      else markUncertain();
    };

  ledger.commit = commit;
  ledger.markUncertain = markUncertain;
  ledger.settle = settle;
  return ledger;
}
