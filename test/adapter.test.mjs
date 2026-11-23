/**
 * index.js LLM 适配器「200 + 非 SSE 响应」分支控制流测试。
 *
 * index.js 依赖 @deepseek-ai/dsh-llm（由 DSH 运行时提供，独立 node 里没有），
 * 所以这里把源码复制进临时目录 + 放一个测试桩再导入，不污染工作区 node_modules。
 *
 * 覆盖：
 *   A. 凭证错误体（10050000）→ 自动续期 → 重发拿到 SSE   → 正常出字（回归：旧代码会误报「非流式响应」）
 *   B. 成功的非流式结果信封（completion）                  → 直接还原正文，不重发
 *   C. 成功的非流式结果信封（工具调用）                    → 产出 tool-call-delta
 *   D. HTML 登录页拦截（无错误 JSON）                      → 报错带剥标签的响应体预览
 *   E. 续期后重发仍是凭证错误体                            → INVALID_CREDENTIAL「自动续期后仍被拒绝」
 *
 * 运行：node test/adapter.test.mjs
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = join(root, ".tmp-adapter-test");

// ---- 1) 临时沙箱：源码副本 + dsh-llm 测试桩 ----
rmSync(work, { recursive: true, force: true });
const stubDir = join(work, "node_modules", "@deepseek-ai", "dsh-llm");
mkdirSync(stubDir, { recursive: true });
for (const f of readdirSync(root, { withFileTypes: true })) {
  if (f.isFile() && f.name.endsWith(".js")) copyFileSync(join(root, f.name), join(work, f.name));
}
writeFileSync(join(stubDir, "package.json"), JSON.stringify({
  name: "@deepseek-ai/dsh-llm",
  version: "0.0.0-stub",
  type: "module",
  main: "index.js",
}));
writeFileSync(join(stubDir, "index.js"), `
export class LlmAdapter { constructor() {} }
export class LlmError extends Error {
  constructor(message, type, details) {
    super(message);
    this.name = "LlmError";
    this.type = type;
    this.details = details;
  }
}
export function attributionHeaders() { return {}; }
`);

let checks = 0;
function ok(cond, label) { checks += 1; assert.ok(cond, label); }
function eq(actual, expected, label) { checks += 1; assert.deepEqual(actual, expected, label); }

// ---- 2) 假的 service（注入适配器），记录调用序列 ----
function sseResponse(body, status = 200) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream; charset=utf-8" } });
}
function jsonResponse(body, status = 200, contentType = "application/json; charset=utf-8") {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": contentType } });
}

const CRED_ERROR_BODY = JSON.stringify({
  code: "10050000",
  message: "Invalid or expired AccessToken",
  error: { name: "ServerError", message: "Invalid or expired AccessToken" },
});

async function makeAdapter(fetchResponses, overrides = {}) {
  const calls = { fetch: 0, refresh: 0 };
  const records = [];
  const baseRuntime = {
      model: "m1",
      contextWindow: 131072,
      reasoningEffort: "high",
      showReasoning: false,
      enableTools: true,
      enableImages: false,
      maxRetries: 0,
      fallbackModel: "",
      connectTimeoutMs: 5000,
      contextTrimChars: 0,
      disabledModels: [],
  };
  const service = {
    ready: async () => {},
    getRuntime: () => ({ ...baseRuntime, ...(overrides.runtime || {}) }),
    acquireToken: async () => ({ cred: { mode: "oauth", source: "stub" }, token: "tok-1", userId: "u1" }),
    forceRefreshToken: async () => {
      calls.refresh += 1;
      return { cred: { mode: "oauth", source: "stub" }, token: "tok-2", userId: "u1" };
    },
    upstreamFetch: async (_url, init) => {
      // 覆盖实现自行计数，便于构造「挂起直到超时」这类场景。
      if (overrides.upstreamFetch) return overrides.upstreamFetch(_url, init, calls);
      calls.fetch += 1;
      calls.lastBody = init?.body ? JSON.parse(init.body) : null;
      const make = fetchResponses[Math.min(calls.fetch, fetchResponses.length) - 1];
      return make();
    },
    isDisabled: () => false,
    getEnabledModels: () => [{ id: "m1", name: "M1" }],
    resolveProxy: async () => "",
    noteCall: () => {},
    markTokenRejected: (token, reason) => {
      calls.rejected = (calls.rejected || 0) + 1;
      calls.lastRejected = { token, reason };
    },
    usage: {
      record: async (entry) => {
        records.push(entry);
      },
    },
  };

  const mod = await import(pathToFileURL(join(work, "index.js")).href);
  return { adapter: mod.createTestAdapter(service), calls, records };
}

async function drain(adapter, options) {
  const chunks = [];
  for await (const c of adapter.stream(options)) chunks.push(c);
  return chunks;
}

const OPTIONS = { model: "m1", sessionId: "s1", messages: [{ role: "user", content: "你好" }] };

// ---- A. 凭证错误体 → 自动续期 → 重发 SSE：必须正常出字（旧代码在此误报「非流式响应」）----
{
  const { adapter, calls, records } = await makeAdapter([
    () => jsonResponse(CRED_ERROR_BODY),
    () => sseResponse('data: {"content":"你好！"}\n\ndata: [DONE]\n\n'),
  ]);
  const chunks = await drain(adapter, OPTIONS);
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "你好！"), "A: 续期重发后应出正文");
  eq(chunks.at(-1).type, "finish", "A: 以 finish 收尾");
  eq(chunks.at(-1).reason.kind, "stop", "A: finish 为 stop");
  eq(calls.fetch, 2, "A: 上游共请求 2 次（首次错误 + 重发）");
  eq(calls.refresh, 1, "A: 强制续期 1 次");
  eq(records.length, 1, "A: usage 恰好记录 1 次（M2：出口统一记账）");
  eq(records.at(-1).ok, true, "A: 记录为成功");
}

// ---- B. 成功非流式结果信封（completion）：一次性还原，不重发 ----
{
  const { adapter, calls, records } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: "完成！" }, message: "" }),
  ]);
  const chunks = await drain(adapter, OPTIONS);
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "完成！"), "B: 非流式信封应还原正文");
  eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, "B: finish stop");
  eq(calls.fetch, 1, "B: 不应重发请求");
  eq(calls.refresh, 0, "B: 不应续期");
  eq(records.length, 1, "B: usage 恰好记录 1 次");
  eq(records.at(-1).ok, true, "B: 记录为成功");
}

// ---- C. 成功非流式结果信封（工具调用）----
{
  const { adapter, calls, records } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "review", tool: { type: "mcp", name: "fetch", args: { url: "https://x" } } } }),
  ]);
  const options = { ...OPTIONS, sessionId: "s2", tools: [{ name: "fetch" }] };
  const chunks = await drain(adapter, options);
  ok(chunks.some((c) => c.type === "tool-call-delta" && c.name === "fetch"), "C: 应产出工具调用");
  eq(chunks.at(-1).reason.kind, "tool-calls", "C: finish tool-calls");
  eq(calls.fetch, 1, "C: 不应重发请求");
  eq(records.length, 1, "C: usage 恰好记录 1 次");
  eq(records.at(-1).ok, true, "C: tool-only 也算成功");
}

// ---- D. HTML 登录页拦截：报错必须带响应体预览 ----
{
  const { adapter, records } = await makeAdapter([
    () => jsonResponse("<html><body>请先登录 <a href=\"/login\">登录</a></body></html>", 200, "text/html; charset=utf-8"),
  ]);
  let err = null;
  try {
    await drain(adapter, { ...OPTIONS, sessionId: "s3" });
  } catch (e) {
    err = e;
  }
  ok(err, "D: HTML 拦截应抛出错误");
  eq(err?.type, "PROVIDER_ERROR", "D: 错误类型 PROVIDER_ERROR");
  ok(String(err?.message ?? "").includes("请先登录"), "D: 报错应含剥标签后的响应体预览");
  ok(String(err?.message ?? "").includes("非流式响应"), "D: 保留原有错误措辞");
  eq(records.length, 1, "D: 硬失败也要记 1 次 usage（M2）");
  eq(records.at(-1).ok, false, "D: 记录为失败");
}

// ---- E. 续期后重发仍被拒绝：INVALID_CREDENTIAL ----
{
  const { adapter, calls, records } = await makeAdapter([
    () => jsonResponse(CRED_ERROR_BODY),
    () => jsonResponse(CRED_ERROR_BODY),
  ]);
  let err = null;
  try {
    await drain(adapter, { ...OPTIONS, sessionId: "s4" });
  } catch (e) {
    err = e;
  }
  ok(err, "E: 续期后仍拒绝应抛出错误");
  eq(err?.type, "INVALID_CREDENTIAL", "E: 错误类型 INVALID_CREDENTIAL");
  ok(String(err?.message ?? "").includes("自动续期后仍被拒绝"), "E: 措辞应说明重发仍被拒");
  eq(calls.fetch, 2, "E: 上游共请求 2 次");
  eq(calls.refresh, 1, "E: 强制续期 1 次");
  eq(records.length, 1, "E: usage 恰好记录 1 次");
  eq(records.at(-1).ok, false, "E: 记录为失败");
}

// ---- F. 成功信封但正文为空：不得把裸 JSON 当正文，按 EMPTY_RESPONSE 收尾（M1）----
{
  const { adapter, records } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: "" } }),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s5" });
  ok(!chunks.some((c) => c.type === "text-delta"), "F: 空正文不应产出任何 text-delta");
  eq(chunks.at(-1).type, "finish", "F: 以 finish 收尾");
  eq(chunks.at(-1).reason.kind, "error", "F: finish 为 error");
  eq(chunks.at(-1).reason.failure.code, "EMPTY_RESPONSE", "F: EMPTY_RESPONSE");
  eq(records.length, 1, "F: usage 恰好记录 1 次");
  eq(records.at(-1).ok, false, "F: 记录为失败");
}

// ---- G. 成功信封（ask 反问）：问题 + 编号选项还原为正文 ----
{
  const { adapter, records } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "ask", question: "继续吗？", options: ["A", "B"] } }),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s6" });
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "继续吗？\n\n1. A\n2. B"), "G: ask 信封还原为问题+选项");
  eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, "G: finish stop");
  eq(records.length, 1, "G: usage 恰好记录 1 次");
  eq(records.at(-1).ok, true, "G: 记录为成功");
}

// ---- H. 会话标题辅助请求：转发 options.system，输出只留首行并剥掉标签前缀 ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"会话标题：排查登录问题\\n这是补充说明。"}\n\ndata: [DONE]\n\n'),
  ]);
  const chunks = await drain(adapter, {
    ...OPTIONS,
    sessionId: "s7",
    purpose: "session-title",
    system: "Create a concise title. Return only the title on one line, no prefix.",
  });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  eq(text, "排查登录问题", "H: 标题取首行并剥掉「会话标题：」前缀");
  const envelopeText = typeof calls.lastBody?.input?.input === "string" ? calls.lastBody.input.input : "";
  ok(envelopeText.includes("系统指令") && envelopeText.includes("Return only the title"), "H: 上游请求应转发 options.system");
  eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, "H: finish stop");
}

// ---- I. 会话标题非流式信封：同样只留首行 ----
{
  const { adapter } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: "我的会话标题：迁移方案" }, message: "" }),
  ]);
  const chunks = await drain(adapter, {
    ...OPTIONS,
    sessionId: "s8",
    purpose: "session-title",
    system: "Return only the title.",
  });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  eq(text, "迁移方案", "I: 非流式标题剥掉「我的会话标题：」前缀");
}

// ---- J. 会话标题必须与主对话隔离 conversationId（共用 cid 会让标题指令污染主对话上下文）----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"排查登录问题"}\n\ndata: [DONE]\n\n'),
    () => sseResponse('data: {"content":"你好！"}\n\ndata: [DONE]\n\n'),
  ]);
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s9",
    purpose: "session-title",
    system: "Return only the title.",
  });
  const titleCid = calls.lastBody?.conversationId;
  await drain(adapter, { ...OPTIONS, sessionId: "s9" });
  const mainCid = calls.lastBody?.conversationId;
  ok(
    typeof titleCid === "string" && titleCid.endsWith("-aux-session-title"),
    "J: 标题请求使用派生的隔离会话 id"
  );
  eq(titleCid, "cid-s9-orcaterm-v2-aux-session-title", "J: 标题 cid 形态固定可预期");
  eq(mainCid, "cid-s9-orcaterm-v2", "J: 主对话 cid 不受标题请求影响（并已升到 v2 断开旧污染）");
}

// ---- K. 标题请求不下发工具、不带历史，并附带输出契约 ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"登录排查"}\n\ndata: [DONE]\n\n'),
  ]);
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s10",
    purpose: "session-title",
    system: "Return only the title.",
    tools: [{ name: "read_file", description: "读文件", inputSchema: { type: "object", properties: {} } }],
    messages: [
      { role: "user", content: "第一条历史" },
      { role: "assistant", content: "旧回复" },
      { role: "user", content: "你好" },
    ],
  });
  const body = calls.lastBody;
  const envelope = typeof body?.input?.input === "string" ? body.input.input : "";
  ok(!envelope.includes("第一条历史") && !envelope.includes("旧回复"), "K: 标题请求不带历史");
  ok(envelope.includes("你好"), "K: 标题请求带上最后一条用户消息");
  ok(envelope.includes("只输出标题本身"), "K: 标题请求附带输出契约");
  ok(!JSON.stringify(body).includes("read_file"), "K: 标题请求不下发工具定义");
}

// ---- L. 标题空流不轮换 token、不重发（否则主对话手里的旧 token 会静默空流）----
{
  const { adapter, calls } = await makeAdapter([() => sseResponse("data: [DONE]\n\n")]);
  const chunks = await drain(adapter, {
    ...OPTIONS,
    sessionId: "s11",
    purpose: "session-title",
    system: "Return only the title.",
  });
  eq(calls.refresh, 0, "L: 标题空流不强制续期");
  eq(calls.fetch, 1, "L: 标题空流不重发请求");
  eq(chunks.at(-1).type, "finish", "L: 以 finish 收尾");
  eq(chunks.at(-1).reason.failure?.code, "EMPTY_RESPONSE", "L: 空标题报 EMPTY_RESPONSE");
}

// ---- M. 标题清洗：英文标签 / 元叙述 / 包裹引号 / 超长截断 / 无换行也要发 ----
{
  const cases = [
    ["Title: 排查登录问题", "排查登录问题"],
    ["Here is a title: 迁移方案", "迁移方案"],
    ["「重构会话隔离」", "重构会话隔离"],
    ["## 标题：会话标题链路修复", "会话标题链路修复"],
    ["一".repeat(60), "一".repeat(40)],
  ];
  for (const [raw, want] of cases) {
    const { adapter } = await makeAdapter([
      () => sseResponse(`data: ${JSON.stringify({ content: raw })}\n\ndata: [DONE]\n\n`),
    ]);
    const chunks = await drain(adapter, {
      ...OPTIONS,
      sessionId: "s12",
      purpose: "session-title",
      system: "Return only the title.",
    });
    const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
    eq(text, want, `M: 标题清洗 ${JSON.stringify(raw).slice(0, 24)}`);
  }
}

// ---- N. 用量记录带调用类型：主对话 chat、标题 session-title ----
{
  const chat = await makeAdapter([() => sseResponse('data: {"content":"你好！"}\n\ndata: [DONE]\n\n')]);
  await drain(chat.adapter, { ...OPTIONS, sessionId: "s13" });
  eq(chat.records.at(-1)?.purpose, "chat", "N: 主对话 usage 记为 chat");

  const title = await makeAdapter([() => sseResponse('data: {"content":"排查登录问题"}\n\ndata: [DONE]\n\n')]);
  await drain(title.adapter, { ...OPTIONS, sessionId: "s14", purpose: "session-title", system: "Return only the title." });
  eq(title.records.at(-1)?.purpose, "session-title", "N: 标题 usage 记为 session-title（不混进对话次数）");
}

// ---- O. 标题请求不重试：同样的 maxRetries，主对话重试、标题只打一次 ----
{
  const rt = { maxRetries: 1 };
  const title = await makeAdapter([() => jsonResponse("boom", 500)], { runtime: rt });
  let titleErr = null;
  try {
    await drain(title.adapter, { ...OPTIONS, sessionId: "s15", purpose: "session-title", system: "Return only the title." });
  } catch (e) {
    titleErr = e;
  }
  ok(titleErr, "O: 标题遇 500 应直接失败");
  eq(title.calls.fetch, 1, "O: 标题不重试（maxRetries 强制 0）");
  eq(title.records.at(-1)?.purpose, "session-title", "O: 标题失败也按 session-title 记账");
  eq(title.records.at(-1)?.ok, false, "O: 标题失败记为失败");

  const chat = await makeAdapter([() => jsonResponse("boom", 500)], { runtime: rt });
  try {
    await drain(chat.adapter, { ...OPTIONS, sessionId: "s16" });
  } catch {}
  eq(chat.calls.fetch, 2, "O: 主对话同配置仍按 maxRetries 重试（共 2 次）");
}

// ---- P. 标题用独立短超时（titleTimeoutMs），不跟着主对话的 60s 走 ----
{
  const slow = await makeAdapter([], {
    runtime: { connectTimeoutMs: 60000, titleTimeoutMs: 120 },
    upstreamFetch: (_url, init, calls) => {
      calls.fetch += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    },
  });
  const startedAt = Date.now();
  let err = null;
  try {
    await drain(slow.adapter, { ...OPTIONS, sessionId: "s17", purpose: "session-title", system: "Return only the title." });
  } catch (e) {
    err = e;
  }
  const cost = Date.now() - startedAt;
  ok(String(err?.message ?? "").includes("秒内没有响应"), "P: 标题超时应报超时错误");
  ok(cost < 3000, `P: 标题按 titleTimeoutMs 超时，实测 ${cost}ms，未拖到 60s`);
  eq(slow.calls.fetch, 1, "P: 标题超时后不重试");
  eq(slow.records.at(-1)?.purpose, "session-title", "P: 标题超时也按 session-title 记账");
}

rmSync(work, { recursive: true, force: true });
console.log(`[adapter.test] 全部通过（${checks} 项）`);
