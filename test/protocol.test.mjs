/**
 * protocol.js 非流式响应解析 + envelope.js askTextOf 单元测试。
 *
 * 覆盖：
 *   - parseOutcomeBody：成功结果信封（code:0 或缺省 + data 协议体）vs 错误体/HTML/空体
 *   - previewBody：HTML 剥标签、JSON 原样、超长截断
 *   - askTextOf：ask 信封的问题 + 编号选项
 *   - 回归：实测过的 10050000 + "Invalid or expired AccessToken" 必须被识别为凭证错误
 *
 * 运行：node test/protocol.test.mjs
 */
import assert from "node:assert/strict";
import { classifyFinishReason, createSseFrameParser, isCredentialError, isSseResponse, parseErrorBody, parseOutcomeBody, parseSseData, parseSseFrame, previewBody, readFinishReason, readResponseText } from "../protocol.js";
import { askTextOf } from "../envelope.js";

let checks = 0;
function ok(cond, label) { checks += 1; assert.ok(cond, label); }
function eq(actual, expected, label) { checks += 1; assert.deepEqual(actual, expected, label); }

// ---- parseOutcomeBody ----
{
  const data = parseOutcomeBody('{"code":0,"data":{"action":"completion","taskCompletion":"完成"},"message":""}');
  ok(data, "code:0 + data 协议体应解析为成功结果");
  eq(data.action, "completion", "内层 action 保留");
}
{
  const data = parseOutcomeBody(JSON.stringify({ data: { action: "completion", taskCompletion: "x" } }));
  ok(data, "缺 code + data 协议体也应视为成功");
}
{
  eq(parseOutcomeBody('{"code":"10050000","message":"Invalid or expired AccessToken"}'), null, "code≠0（字符串）不是成功信封");
  eq(parseOutcomeBody('{"code":429,"message":"Rate limit exceeded"}'), null, "code:429 不是成功信封");
  eq(parseOutcomeBody("<html><body>请登录</body></html>"), null, "HTML 不是成功信封");
  eq(parseOutcomeBody(""), null, "空体为 null");
  eq(parseOutcomeBody("[]"), null, "数组体为 null");
  eq(parseOutcomeBody('{"code":0,"data":[]}'), null, "data 为数组不算协议体");
  eq(parseOutcomeBody('{"code":0,"data":{"foo":1}}'), null, "data 无协议字段不算协议体");
}

// ---- previewBody ----
{
  eq(previewBody(""), "", "空体 → 空串");
  const html = '<html><body><script>var x=1;</script><p>请先登录 <a href="#">登录</a></p></body></html>';
  eq(previewBody(html), "请先登录 登录", "HTML 剥掉标签保留文本");
  ok(previewBody('{"code":"10050000","message":"Invalid or expired AccessToken"}').startsWith('{"code"'), "JSON 原样进预览");
  const long = "a".repeat(500);
  eq(previewBody(long).length, 201, "超长截断到 200 + 省略号");
}

// ---- askTextOf ----
{
  eq(askTextOf({ action: "ask", question: "继续吗？", options: ["A", "B"] }), "继续吗？\n\n1. A\n2. B", "ask → 问题 + 编号选项");
  eq(askTextOf({ action: "ask", question: "   " }), "", "空白问题 → 空");
  eq(askTextOf({ action: "completion", taskCompletion: "x" }), "", "非 ask → 空");
  eq(askTextOf(null), "", "null → 空");
}

// ---- 回归：实测错误体的识别 ----
{
  ok(isCredentialError("10050000", "Invalid or expired AccessToken"), "10050000 + Invalid or expired AccessToken 应判为凭证错误");
  const err = parseErrorBody('{"code":"10050000","message":"Invalid or expired AccessToken","error":{"name":"ServerError","message":"Invalid or expired AccessToken"}}');
  ok(err && err.code === "10050000" && err.message === "Invalid or expired AccessToken", "parseErrorBody 提取 code/message（含嵌套 error 字段）");
}

// ---- isSseResponse：只按显式 SSE 类型放行 ----
{
  ok(isSseResponse(new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } })), "SSE 类型应识别为流");
  ok(!isSseResponse(new Response("{}", { headers: { "content-type": "application/json" } })), "JSON 类型不应识别为 SSE");
  ok(!isSseResponse(new Response("{}")), "缺少 content-type 应进入非流式正文解析");
}

// ---- parseSseFrame：完整帧、多行 data、注释与 SSE 元数据 ----
{
  const frame = [
    ": keep-alive",
    "event: message",
    "id: 42",
    "retry: 1500",
    'data: {"content":',
    'data: "hello","reasoning":false}',
    "",
  ].join("\r\n");
  eq(parseSseFrame(frame), { kind: "event", evt: { content: "hello", reasoning: false } }, "多行 data 以换行拼接为 JSON");
  eq(parseSseFrame("data:first\ndata: second"), { kind: "skip" }, "非 JSON 文本保持 skip");
  eq(parseSseFrame("data: [DONE]"), { kind: "done" }, "[DONE] 是独立终止状态");
  eq(parseSseFrame("data: [ERROR]: upstream failed"), { kind: "error", message: "upstream failed" }, "[ERROR] 映射错误");
  eq(parseSseFrame("data: [ERROR]"), { kind: "error", message: "[ERROR]" }, "裸 [ERROR] 也映射错误");
  eq(parseSseFrame(": comment\nevent: ping\nid: 1\nretry: 10"), { kind: "skip" }, "无 data 的元数据帧跳过");
  eq(parseSseFrame(""), { kind: "skip" }, "空帧跳过");
  eq(parseSseFrame("\uFEFFdata: {\"ok\":true}\r"), { kind: "event", evt: { ok: true } }, "BOM 与 CR 行尾兼容");
  eq(parseSseData('{"legacy":true}'), { kind: "event", evt: { legacy: true } }, "parseSseData 保持兼容");
}

// ---- 增量 SSE：CR-only、混合行尾、跨分片 CRLF 与尾帧 ----
{
  const parser = createSseFrameParser();
  eq(parser.push('data: {"content":"一"}\r'), [], "CR 只结束当前行，不提前 dispatch");
  eq(parser.push('\n\rdata: {"content":"二"}\r\rdata: [DONE]\n\n'), [
    'data: {"content":"一"}',
    'data: {"content":"二"}',
    "data: [DONE]",
  ], "跨分片 CRLF 与 CR-only 混合帧应正确切分");
  eq(parser.push(": trailing-heartbeat\r\r"), [": trailing-heartbeat"], "终止后的心跳仍形成独立帧");
  eq(parser.finish(), [], "完整空行收尾后无重复帧");

  const tail = createSseFrameParser();
  eq(tail.push('data: {"content":"尾帧"}'), [], "无空行的尾帧先缓冲");
  eq(tail.finish(), ['data: {"content":"尾帧"}'], "EOF 必须 flush 未闭合帧");
  eq(tail.finish(), [], "重复 finish 不重复输出");

  const splitTail = createSseFrameParser();
  eq(splitTail.push('data: {"content":'), [], "尾帧第一分片先缓冲");
  eq(splitTail.push('"跨分片"}\r'), [], "CR 只结束数据行，尚未遇到空行");
  eq(splitTail.finish(), ['data: {"content":"跨分片"}'], "跨分片 CR-only 尾帧也须在 EOF 发出");
  eq(splitTail.finish(), [], "跨分片尾帧不得重复发出");
}

{
  const lineLimited = createSseFrameParser({ maxLineChars: 8, maxFrameChars: 64 });
  assert.throws(() => lineLimited.push("123456789"), { name: "ResponseTooLarge" }, "SSE 单行超过上限必须拒绝");

  const frameLimited = createSseFrameParser({ maxLineChars: 64, maxFrameChars: 10 });
  assert.throws(() => frameLimited.push("data: 123\nx\n\n"), { name: "ResponseTooLarge" }, "SSE 单帧超过上限必须拒绝");

  const eofLineLimited = createSseFrameParser({ maxLineChars: 8, maxFrameChars: 64 });
  eq(eofLineLimited.push("12345678"), [], "EOF 尾行恰好达到上限时应保留");
  eq(eofLineLimited.finish(), ["12345678"], "EOF 尾行边界值应正常 flush");
  const eofFrameLimited = createSseFrameParser({ maxLineChars: 64, maxFrameChars: 10 });
  eofFrameLimited.push("data: 12345678");
  assert.throws(() => eofFrameLimited.finish(), { name: "ResponseTooLarge" }, "SSE EOF 尾帧仍须执行单帧上限");
}

// ---- readResponseText：UTF-8 分片、总超时与显式释放 ----
{
  const bytes = new TextEncoder().encode("你好，世界");
  const split = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 5));
      controller.enqueue(bytes.slice(5));
      controller.close();
    },
  });
  eq(await readResponseText(new Response(split)), "你好，世界", "UTF-8 跨分片不得损坏");
  eq(await readResponseText(new Response("plain")), "plain", "非 SSE 正文同样读取");

  let cancelReason;
  let cancelCalls = 0;
  const hung = new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel(reason) { cancelCalls += 1; cancelReason = reason; },
  }));
  await assert.rejects(readResponseText(hung, { timeoutMs: 20 }), { name: "TimeoutError" });
  ok(cancelCalls === 1 && cancelReason?.name === "TimeoutError", "正文超时必须取消 reader 且只取消一次");

  const controller = new AbortController();
  const aborted = new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() {},
  }));
  const pending = readResponseText(aborted, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });

  let oversizedCancels = 0;
  const oversized = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(9)));
    },
    cancel() { oversizedCancels += 1; },
  }));
  await assert.rejects(readResponseText(oversized, { maxBytes: 8 }), { name: "ResponseTooLarge" });
  ok(oversizedCancels === 1, "正文超限必须主动取消 reader");
}

// ---- finish_reason：提取与终态归类（长度截断 / 正常停止 / 过滤 / 无值区分）----
{
  eq(readFinishReason(null), null, "null → null");
  eq(readFinishReason({}), null, "空对象 → null");
  eq(readFinishReason({ data: { finish_reason: "" } }), null, "空白原因 → null");
  eq(readFinishReason({ finish_reason: "   " }), null, "纯空白不算有效原因");
  eq(readFinishReason({ finish_reason: "stop" }), "stop", "顶层 finish_reason");
  eq(readFinishReason({ finishReason: "length" }), "length", "驼峰别名 finishReason");
  eq(readFinishReason({ stop_reason: "max_tokens" }), "max_tokens", "stop_reason 别名");
  eq(readFinishReason({ result: { stopReason: "content_filter" } }), "content_filter", "内层 result.stopReason");
  eq(readFinishReason({ data: { finish_reason: 2 } }), "2", "数值枚举转字符串");
  eq(readFinishReason({ finish_reason: "stop", data: { finish_reason: "length" } }), "stop", "多落位取第一个非空");

  eq(classifyFinishReason(null), "none", "null → none");
  eq(classifyFinishReason(""), "none", "空串 → none");
  eq(classifyFinishReason("length"), "truncated", "length → truncated");
  eq(classifyFinishReason("max_tokens"), "truncated", "max_tokens → truncated");
  eq(classifyFinishReason("TOOL_CALL_LENGTH_LIMIT"), "truncated", "工具调用超长度上限同样归 truncated");
  eq(classifyFinishReason("stop"), "stop", "stop → stop");
  eq(classifyFinishReason("end_turn"), "stop", "end_turn → stop");
  eq(classifyFinishReason("content_filter"), "filtered", "content_filter → filtered");
  eq(classifyFinishReason("sensitive"), "filtered", "sensitive → filtered");
  eq(classifyFinishReason("unknown_reason"), "other", "未知原因 → other");
}

console.log(`[protocol.test] 全部通过（${checks} 项）`);
