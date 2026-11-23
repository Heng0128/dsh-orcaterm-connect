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
import { isCredentialError, parseErrorBody, parseOutcomeBody, previewBody } from "../protocol.js";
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

console.log(`[protocol.test] 全部通过（${checks} 项）`);
