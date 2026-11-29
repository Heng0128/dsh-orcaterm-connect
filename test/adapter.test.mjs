/**
 * index.js LLM 适配器契约、非流式响应、工具回灌与流式可靠性测试。
 *
 * index.js 依赖 @deepseek-ai/dsh-llm（由 DSH 运行时提供，独立 node 里没有），
 * 所以这里把源码复制进临时目录 + 放一个测试桩再导入，不污染工作区 node_modules。
 * 并行开发期间由主线在源码稳定后运行本文件。
 *
 * 覆盖模型元数据、宿主重试策略、凭证续期、非流式成功/错误信封、工具结果
 * 延迟提交、SSE 空闲/总超时、多工具合并回灌及 fallback 展示语义。
 *
 * 运行：node test/adapter.test.mjs
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_SSE_BYTES } from "../protocol.js";
import { delay } from "../retry.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = join(root, ".tmp-adapter-test");

// ---- 1) 临时沙箱：源码副本 + dsh-llm 测试桩 ----
rmSync(work, { recursive: true, force: true });
const stubDir = join(work, "node_modules", "@deepseek-ai", "dsh-llm");
mkdirSync(stubDir, { recursive: true });
for (const f of readdirSync(root, { withFileTypes: true })) {
  if (f.isFile() && f.name.endsWith(".js")) copyFileSync(join(root, f.name), join(work, f.name));
  // index.js 拆分后各层在 adapter/ 子目录：同步递归复制，保证沙箱内相对导入可解析。
  if (f.isDirectory() && f.name === "adapter") {
    const dst = join(work, f.name);
    mkdirSync(dst, { recursive: true });
    for (const g of readdirSync(join(root, f.name), { withFileTypes: true })) {
      if (g.isFile() && g.name.endsWith(".js")) copyFileSync(join(root, f.name, g.name), join(dst, g.name));
    }
  }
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
  constructor(message, code, options) {
    super(message, options);
    if (options?.providerRetryAfterMs !== undefined
      && (!Number.isFinite(options.providerRetryAfterMs) || options.providerRetryAfterMs <= 0)) {
      throw new Error("LlmError providerRetryAfterMs must be a positive finite number");
    }
    this.name = "LlmError";
    this.code = code;
    this.failure = Object.freeze({
      message,
      code,
      ...(options?.status === undefined ? {} : { status: options.status }),
      ...(options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs }),
      ...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options?.offloadImages === undefined ? {} : { offloadImages: options.offloadImages }),
    });
  }
}
export function attributionHeaders() { return {}; }
export function resolveImageAttachmentAccess(attachments, mapHostPath, ref) {
  const hostPath = attachments.imageHostPath(ref);
  if (hostPath === undefined) return undefined;
  const readonlyPath = mapHostPath(hostPath);
  return readonlyPath === undefined ? undefined : { readonlyPath };
}
export function offloadedImageText(ref, access) {
  const name = ref.name === undefined ? '' : JSON.stringify(ref.name) + ' ';
  const identity = 'image omitted to fit request image limits; ' + name + '(' + ref.attachmentId + ').';
  if (access === undefined) {
    return '[' + identity + ' No local normalized image path is available; ask the user to attach it again if needed.]';
  }
  return '[' + identity + ' Normalized copy (read-only): ' + JSON.stringify(access.readonlyPath)
    + ' (' + ref.width + 'x' + ref.height + 'px, ' + ref.mediaType + ').]';
}
export function projectOffloadedImages(messages, placeholder) {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (block?.type !== 'image' || block.offloaded !== true) return block;
      changed = true;
      return { type: 'text', text: placeholder(block.attachment) };
    });
    return changed ? { ...message, content } : message;
  });
}
`);

let checks = 0;
function ok(cond, label) { checks += 1; assert.ok(cond, label); }
function eq(actual, expected, label) { checks += 1; assert.deepEqual(actual, expected, label); }

// ---- 2) 假的 service（注入适配器），记录调用序列 ----
function sseResponse(body, status = 200, headers = {}) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
  });
}
function jsonResponse(body, status = 200, contentType = "application/json; charset=utf-8", headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": contentType, ...headers },
  });
}

const CRED_ERROR_BODY = JSON.stringify({
  code: "10050000",
  message: "Invalid or expired AccessToken",
  error: { name: "ServerError", message: "Invalid or expired AccessToken" },
});

async function makeAdapter(fetchResponses, overrides = {}) {
  const calls = { fetch: 0, refresh: 0, proxyModes: [], resolveProxyModes: [], credentialOptions: [], refreshOptions: [], proxyCooldownChecks: [], proxyFailures: [], noteCalls: [] };
  const records = [];
  const runtime = {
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
      ...(overrides.runtime || {}),
  };
  const service = {
    ready: async () => {},
    getRuntime: overrides.getRuntime || (() => ({ ...runtime })),
    acquireToken: async (options) => {
      calls.credentialOptions.push(options);
      if (overrides.acquireToken) return overrides.acquireToken(options, calls);
      return { cred: { mode: "oauth", source: "stub" }, token: "tok-1", userId: "u1" };
    },
    forceRefreshToken: async (options) => {
      calls.refresh += 1;
      calls.refreshOptions.push(options);
      if (overrides.forceRefreshToken) return overrides.forceRefreshToken(calls, options);
      return { cred: { mode: "oauth", source: "stub" }, token: "tok-2", userId: "u1" };
    },
    upstreamFetch: async (_url, init, proxyMode) => {
      calls.proxyModes.push(proxyMode);
      // 覆盖实现自行计数，便于构造「挂起直到超时」这类场景。
      if (overrides.upstreamFetch) return overrides.upstreamFetch(_url, init, calls, proxyMode);
      calls.fetch += 1;
      calls.lastBody = init?.body ? JSON.parse(init.body) : null;
      const make = fetchResponses[Math.min(calls.fetch, fetchResponses.length) - 1];
      return make();
    },
    isDisabled: (id) => (overrides.runtime?.disabledModels || []).includes(id),
    getEnabledModels: () => overrides.enabledModels || [{ id: "m1", name: "M1" }],
    getModels: () => overrides.models || [{ id: "m1", name: "M1" }],
    resolveProxy: async (proxyMode) => {
      calls.resolveProxyModes.push(proxyMode);
      return overrides.resolveProxy ? overrides.resolveProxy(proxyMode) : "";
    },
    attachmentsDir: overrides.attachmentsDir,
    getProxyCooldown(cred, proxyMode) {
      calls.proxyCooldownChecks.push({ cred, proxyMode });
      return overrides.getProxyCooldown?.(cred, proxyMode) ?? null;
    },
    recordProxyFailure(cred, proxyMode, error) {
      calls.proxyFailures.push({ cred, proxyMode, error });
      return overrides.recordProxyFailure?.(cred, proxyMode, error) ?? false;
    },
    // 记录诊断上报快照，供畸形信封等用例断言「原文只进诊断」的可观测性。
    noteCall: (info) => {
      calls.noteCalls.push(info ? { ...info } : info);
    },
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
  return { adapter: mod.createTestAdapter(service, undefined, overrides.imageAccessResolver), calls, records, runtime };
}

async function drain(adapter, options) {
  const chunks = [];
  for await (const c of adapter.stream(options)) chunks.push(c);
  return chunks;
}

const OPTIONS = { model: "m1", sessionId: "s1", messages: [{ role: "user", content: "你好" }] };

// ---- DSH 模型元数据与已解析重试策略契约 ----
{
  const { adapter } = await makeAdapter([], {
    runtime: { reasoningEffort: "low", contextWindow: 65536 },
    models: [
      { id: "vision", name: "Vision", noVision: false },
      { id: "text-only", name: "Text", noVision: true },
    ],
  });
  const vision = await adapter.resolveModel("orcaterm", "vision");
  eq(vision.id, "vision", "resolveModel: 必须保留请求的精确模型 id");
  eq(vision.inputModalities, ["text", "image"], "resolveModel: 视觉模型上报 text+image");
  // service.js 的档位枚举已迁移为 low/high/max（medium 属历史档位，读取时迁移为 high）。
  eq(vision.reasoning.efforts.map((effort) => effort.id), ["low", "high", "max"], "resolveModel: reasoning efforts 与 service.js 档位枚举一致");
  eq(vision.reasoning.defaultEffort, "low", "resolveModel: 默认推理强度来自 runtime");
  eq(vision.context, { contextWindow: 65536 }, "resolveModel: 保留模型上下文容量");

  const textOnly = await adapter.resolveModel("orcaterm", "text-only");
  eq(textOnly.inputModalities, ["text", "image"], "resolveModel: noVision 模型仍上报 image，避免宿主提前丢弃 offloaded 占位");

  const unknown = await adapter.resolveModel("orcaterm", "unknown");
  eq(unknown.reasoning.defaultEffort, "low", "resolveModel: 未知模型仍使用有效 runtime 默认值");
  eq(adapter.providerRetryPolicy(), {
    mode: "normal",
    maxRetries: 0,
    retryableCodes: ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"],
    initialDelayMs: 500,
    maxDelayMs: 10000,
    jitterRatio: 0.1,
  }, "providerRetryPolicy: 返回真实已解析策略并关闭宿主重试");
}

// ---- reasoningEffort：调用选项优先，否则回退 runtime ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"第一轮"}\n\ndata: [DONE]\n\n'),
    () => sseResponse('data: {"content":"第二轮"}\n\ndata: [DONE]\n\n'),
  ], { runtime: { reasoningEffort: "high" } });
  await drain(adapter, { ...OPTIONS, sessionId: "s-reasoning-option", reasoningEffort: "low" });
  eq(calls.lastBody?.user?.setting?.modelDesc?.kwargs?.reasoning_effort, "low", "buildBody: options.reasoningEffort 优先");
  await drain(adapter, { ...OPTIONS, sessionId: "s-reasoning-runtime" });
  eq(calls.lastBody?.user?.setting?.modelDesc?.kwargs?.reasoning_effort, "high", "buildBody: 缺少选项时回退 runtime.reasoningEffort");
}

// ---- 停用模型只影响目录：请求身份、fallback 与 usage 必须保持一致 ----
{
  const bodies = [];
  const { adapter, calls, records } = await makeAdapter([], {
    runtime: { disabledModels: ["m1"], fallbackModel: "m2" },
    enabledModels: [{ id: "m2", name: "M2" }],
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return sseResponse('data: {"content":"精确模型成功"}\n\ndata: [DONE]\n\n');
    },
  });
  await drain(adapter, { ...OPTIONS, sessionId: "disabled-exact-id" });
  eq(calls.fetch, 1, "停用请求模型: 主请求成功后不得触发 fallback");
  eq(bodies.map((body) => body.user.setting.model), ["m1"], "停用请求模型: 上游必须收到精确 id");
  eq(records.at(-1)?.model, "m1", "停用请求模型: usage 记录同一模型");
}

{
  const bodies = [];
  const { adapter, records } = await makeAdapter([], {
    runtime: { fallbackModel: "m2" },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? jsonResponse("upstream unavailable", 500, "text/plain")
        : sseResponse('data: {"content":"fallback 成功"}\n\ndata: [DONE]\n\n');
    },
  });
  await drain(adapter, { ...OPTIONS, sessionId: "fallback-usage-model" });
  eq(bodies.map((body) => body.user.setting.model), ["m1", "m2"], "fallback: 仅主模型失败后切换");
  eq(records.at(-1)?.model, "m2", "fallback: usage 记录实际使用的模型");
}

// ---- fallback 到 noVision 模型：主请求可带图，备用请求必须去图并明确告知 ----
{
  const attachmentsDir = join(work, "fallback-no-vision-attachments");
  const objectDir = join(attachmentsDir, "v1", "objects", "ab");
  mkdirSync(objectDir, { recursive: true });
  writeFileSync(join(objectDir, "abcd1234"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=",
    "base64",
  ));
  const bodies = [];
  const { adapter, calls, records } = await makeAdapter([], {
    runtime: { enableImages: true, fallbackModel: "TokenHub/glm-5.3" },
    models: [{ id: "m1", noVision: false }, { id: "TokenHub/glm-5.3", noVision: true }],
    attachmentsDir,
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? jsonResponse("upstream unavailable", 500, "text/plain")
        : sseResponse('data: {"content":"备用模型完成"}\n\ndata: [DONE]\n\n');
    },
  });
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "fallback-no-vision-image",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "描述图片" },
        { type: "image", attachment: { attachmentId: "sha256:abcd1234", mediaType: "image/png", name: "diagram.png" } },
      ],
    }],
  });
  eq(bodies.map((body) => body.user.setting.model), ["m1", "TokenHub/glm-5.3"], "视觉主模型失败后才切换无视觉备用模型");
  eq(bodies[0].input.files.length, 1, "视觉主模型应收到图片");
  eq(bodies[1].input.files, [], "无视觉备用模型不得收到图片");
  ok(bodies[1].input.emphasisPrompt.includes("当前备用模型 TokenHub/glm-5.3 不支持图片识别"), "备用请求必须说明图片能力限制");
  ok(bodies[1].input.emphasisPrompt.includes("这些图片没有送到你这里"), "备用请求必须要求如实告知图片未送达");
  eq(calls.fetch, 2, "主模型失败与备用模型成功各请求一次");
  eq(records.at(-1)?.model, "TokenHub/glm-5.3", "usage 必须记录实际备用模型");
}

// ---- 代理出口冷却：不得发起内部重试或 fallback ----
{
  const proxy = "http://127.0.0.1:7897";
  const remainingMs = 2000;
  const { adapter, calls, runtime } = await makeAdapter([], {
    runtime: { proxy, maxRetries: 2, fallbackModel: "m2" },
    getProxyCooldown: () => ({ until: Math.floor(Date.now() / 1000) + 2, reason: "proxy unavailable" }),
  });
  let error = null;
  try {
    await drain(adapter, { ...OPTIONS, sessionId: "proxy-cooldown-stop" });
  } catch (caught) {
    error = caught;
  }
  eq(error?.code, "TRANSPORT", "代理冷却应映射为 TRANSPORT");
  ok(error?.failure?.providerRetryAfterMs > 0 && error.failure.providerRetryAfterMs <= remainingMs, "代理冷却必须返回正的重试等待毫秒数");
  eq(calls.fetch, 0, "代理冷却期间不得访问上游");
  eq(calls.refresh, 0, "代理冷却不得触发凭证续期");
  eq(calls.proxyCooldownChecks.length, 1, "代理冷却只检查首个候选，不得继续 fallback");
  eq(calls.proxyCooldownChecks[0].proxyMode, proxy, "冷却检查必须使用本次运行时代理快照");
  eq(runtime.model, "m1", "代理冷却不得改写配置");
}

// ---- 代理认证/传输失败：只记录出口失败并停止本次重试与 fallback ----
{
  const proxy = "http://127.0.0.1:8080";
  const proxyError = new Error("proxy authentication failed");
  proxyError.code = "ERR_PROXY_AUTHENTICATION";
  const { adapter, calls } = await makeAdapter([], {
    runtime: { proxy, maxRetries: 2, fallbackModel: "m2" },
    upstreamFetch: async () => { calls.fetch += 1; throw proxyError; },
    recordProxyFailure: () => true,
  });
  let error = null;
  try {
    await drain(adapter, { ...OPTIONS, sessionId: "proxy-egress-stop" });
  } catch (caught) {
    error = caught;
  }
  eq(calls.fetch, 1, "代理出口失败后不得内部重试或切换备用模型");
  eq(calls.refresh, 0, "代理认证失败不得误触发凭证续期");
  eq(calls.proxyFailures.length, 1, "应把传输错误交给 service 做出口归因");
  eq(calls.proxyFailures[0].error, proxyError, "出口归因必须保留原始错误");
  eq(calls.proxyFailures[0].proxyMode, proxy, "出口归因必须绑定本次代理快照");
  eq(error?.code, "TRANSPORT", "代理出口失败应返回 TRANSPORT");
  eq(error?.failure?.providerRetryAfterMs, 60_000, "代理出口失败应给出 60 秒冷却提示");
  ok(error?.message.includes("停止自动重试与备用模型切换"), "错误文案必须说明已停止重试和 fallback");
}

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

  // 宿主状态栏的 tok/s、token 总量、上下文占比三项只认 `{type:"usage"}` chunk，
  // 上游协议不计数，因此由适配器按文本量估算补发；位置必须在 finish 之前。
  const usageIdx = chunks.findIndex((c) => c.type === "usage");
  ok(usageIdx >= 0, "usage: 必须补发 usage chunk（否则宿主三项指标显示「用量不可用」）");
  eq(usageIdx, chunks.length - 2, "usage: usage 必须紧贴 finish 之前");
  eq(chunks.filter((c) => c.type === "usage").length, 1, "usage: 每轮只发一次");
  const usage = chunks[usageIdx].usage;
  ok(usage.inputTokens > 0, "usage: 输入量应为正（提示词已登记）");
  ok(usage.outputTokens > 0, "usage: 输出量应为正（本轮有正文）");
  eq(usage.totalTokens, usage.inputTokens + usage.outputTokens, "usage: 总量等于输入+输出");
  eq(usage.cacheReadTokens, undefined, "usage: 不得填缓存读取，否则宿主展示假 0% 命中率");
  eq(usage.cacheWriteTokens, undefined, "usage: 不得填缓存写入");
}

// 标题 / 上下文压缩属于旁路请求，其用量不属于用户对话，必须不发 usage 以免带偏上下文占比。
for (const purpose of ["session-title", "compaction"]) {
  const { adapter } = await makeAdapter([() => sseResponse('data: {"content":"标题"}\n\ndata: [DONE]\n\n')]);
  const noUsage = await drain(adapter, { ...OPTIONS, sessionId: `s-${purpose}`, purpose });
  ok(noUsage.some((c) => c.type === "text-delta"), `usage-${purpose}: 仍要正常出正文`);
  eq(noUsage.filter((c) => c.type === "usage").length, 0, `usage-${purpose}: 旁路请求不得发 usage`);
}

for (const status of [401, 200]) {
  const seenHeaders = [];
  const { adapter, calls } = await makeAdapter([], {
    acquireToken: async () => ({ cred: { mode: "console", cookie: "old-cookie", skey: "s" }, token: "", userId: "" }),
    forceRefreshToken: async () => {
      return { cred: { mode: "console", cookie: "new-cookie", skey: "s" }, token: "", userId: "" };
    },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      seenHeaders.push(init.headers);
      return state.fetch === 1
        ? jsonResponse(CRED_ERROR_BODY, status)
        : sseResponse('data: {"content":"控制台续期成功"}\n\ndata: [DONE]\n\n');
    },
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: `s-console-refresh-${status}` });
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "控制台续期成功"), `console ${status}: 无 Bearer token 也应允许续期重发`);
  eq(seenHeaders[1]?.cookie, "new-cookie", `console ${status}: 重发必须使用新 cookie`);
  eq(seenHeaders[1]?.authorization, undefined, `console ${status}: 控制台模式不得伪造 Bearer token`);
  eq(calls.fetch, 2, `console ${status}: 初次请求与重发各一次`);
  eq(calls.refresh, 1, `console ${status}: 恰好续期一次`);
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

// ---- B2. 缺少 Content-Type 的 JSON 信封仍走非流式解析 ----
{
  const success = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: "无类型响应" } }, 200, ""),
  ]);
  const chunks = await drain(success.adapter, { ...OPTIONS, sessionId: "s-no-content-type" });
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "无类型响应"), "B2: 无 Content-Type 成功信封应还原正文");
  eq(success.calls.fetch, 1, "B2: 无 Content-Type 成功信封不得重发");

  const credential = await makeAdapter([
    () => jsonResponse(CRED_ERROR_BODY, 200, ""),
    () => sseResponse('data: {"content":"续期成功"}\n\ndata: [DONE]\n\n'),
  ]);
  const retried = await drain(credential.adapter, { ...OPTIONS, sessionId: "s-no-content-type-error" });
  ok(retried.some((c) => c.type === "text-delta" && c.text === "续期成功"), "B2: 无 Content-Type 凭证错误应触发续期");
  eq(credential.calls.refresh, 1, "B2: 无 Content-Type 凭证错误应刷新一次");
  eq(credential.calls.fetch, 2, "B2: 无 Content-Type 凭证错误应重发一次");
}

// ---- B2b. 非流式 completion 必须保留答案首尾空白 ----
{
  const answer = "\n\n完成！\r\n- 第一项\n- 第二项\n\n";
  const { adapter, calls } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: answer } }),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-nonstream-whitespace" });
  eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), answer, "B2b: 非流式答案不得 trim");
  eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, "B2b: 应正常收尾");
  eq(calls.fetch, 1, "B2b: 不得重发");
}

// ---- B3. completion 正文对 SSE 内容分片与 UTF-8 字节分片保持不变 ----
{
  const answer = "\n你好，我是助手。\r\n\r\n- 第一项：**粗体**\n- 第二项：保留 空格\n\n末尾";
  const envelope = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: answer });
  const fixedPieces = (size) => Array.from(
    { length: Math.ceil(envelope.length / size) },
    (_, index) => envelope.slice(index * size, (index + 1) * size),
  );
  const escapeBoundaryPieces = [];
  let cursor = 0;
  for (let index = 0; index < envelope.length - 1; index += 1) {
    if (envelope[index] !== "\\" || envelope[index + 1] !== "n") continue;
    escapeBoundaryPieces.push(envelope.slice(cursor, index + 1));
    cursor = index + 1;
  }
  escapeBoundaryPieces.push(envelope.slice(cursor));
  const variants = [
    ["整包", [envelope]],
    ["逐字符", [...envelope]],
    ["固定七字符", fixedPieces(7)],
    ["换行转义边界", escapeBoundaryPieces],
  ];
  const byteSizes = [1, 2, 3, 5, 8, 13];
  const fragmentedResponse = (body) => {
    const bytes = new TextEncoder().encode(body);
    return new Response(new ReadableStream({
      start(controller) {
        let offset = 0;
        let sizeIndex = 0;
        while (offset < bytes.length) {
          const end = Math.min(bytes.length, offset + byteSizes[sizeIndex % byteSizes.length]);
          controller.enqueue(bytes.slice(offset, end));
          offset = end;
          sizeIndex += 1;
        }
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };

  for (const [label, pieces] of variants) {
    const body = pieces.map((content) => `data: ${JSON.stringify({ content })}\n\n`).join("") + "data: [DONE]\n\n";
    for (const [transport, response] of [
      ["整包字节", sseResponse(body)],
      ["UTF-8 字节分片", fragmentedResponse(body)],
    ]) {
      const sessionId = `s-completion-lossless-${label}-${transport}`;
      const { adapter, calls } = await makeAdapter([() => response]);
      const chunks = await drain(adapter, { ...OPTIONS, sessionId });
      const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
      eq(text, answer, `B3: ${label}/${transport} 正文必须逐字守恒`);
      eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, `B3: ${label}/${transport} 应正常收尾`);
      eq(calls.fetch, 1, `B3: ${label}/${transport} 不得重发`);
    }
  }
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
  eq(err?.code, "INVALID_RESPONSE", "D: 错误类型 INVALID_RESPONSE");
  eq(err?.failure?.code, "INVALID_RESPONSE", "D: failure.code");
  eq(err?.failure?.message, err?.message, "D: failure.message");
  ok(Object.isFrozen(err?.failure), "D: LlmError.failure 应冻结");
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
  eq(err?.code, "INVALID_CREDENTIAL", "E: 错误类型 INVALID_CREDENTIAL");
  eq(err?.failure?.code, "INVALID_CREDENTIAL", "E: failure.code");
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
  const systemText = typeof calls.lastBody?.input?.emphasisPrompt === "string" ? calls.lastBody.input.emphasisPrompt : "";
  ok(systemText.includes("Return only the title"), "H: options.system 写入上游系统位");
  ok(!envelopeText.includes("Return only the title"), "H: 系统指令不进入 ACP 对话历史");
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
  ok(body?.input?.emphasisPrompt?.includes("只输出标题本身"), "K: 标题输出契约写入上游系统位");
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

// ---- P2. 调用前已中止：不得读取凭证或发起上游请求 ----
{
  const controller = new AbortController();
  controller.abort();
  const { adapter, calls } = await makeAdapter([]);
  let err = null;
  try {
    await drain(adapter, { ...OPTIONS, sessionId: "s-abort-before", signal: controller.signal });
  } catch (error) {
    err = error;
  }
  eq(err?.code, "ABORTED", "P2: 预先中止应返回 ABORTED");
  eq(err?.failure?.code, "ABORTED", "P2: failure.code");
  eq(calls.fetch, 0, "P2: 预先中止不得发起上游请求");
  eq(calls.refresh, 0, "P2: 预先中止不得刷新凭证");
}

// ---- P3. 流式读取中中止：立即取消挂起的 read，两种展示模式都以 aborted 收尾 ----
for (const showReasoning of [false, true]) {
  let announce;
  const started = new Promise((resolve) => { announce = resolve; });
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start() {
      announce();
    },
    cancel() {
      cancelled = true;
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter, calls, records } = await makeAdapter([], {
    runtime: { showReasoning },
    upstreamFetch: async () => {
      calls.fetch += 1;
      return response;
    },
  });
  const abort = new AbortController();
  const pending = drain(adapter, { ...OPTIONS, sessionId: `s-abort-stream-${showReasoning}`, signal: abort.signal });
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  abort.abort();
  const chunks = await pending;
  eq(chunks.at(-1)?.reason?.kind, "aborted", `P3: showReasoning=${showReasoning} 应以 aborted 收尾`);
  eq(chunks.at(-1)?.reason?.failure?.code, "ABORTED", `P3: showReasoning=${showReasoning} 应返回 ABORTED 码`);
  ok(cancelled, `P3: showReasoning=${showReasoning} 应取消底层流`);
  eq(calls.fetch, 1, `P3: showReasoning=${showReasoning} 中止后不得重发`);
  eq(calls.refresh, 0, `P3: showReasoning=${showReasoning} 中止后不得续期`);
  eq(records.length, 1, `P3: showReasoning=${showReasoning} 中止仍记一次 usage`);
  eq(records.at(-1).ok, false, `P3: showReasoning=${showReasoning} 中止记为失败`);
}

// ---- Q. 散文前置 + 随后 completion 信封：散文与信封答案都要发（旧逻辑在此丢弃答案）----
{
  const prose = "我先说明一下背景。";
  const envPiece = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: "最终答案" });
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: ${JSON.stringify({ content: envPiece })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)], { runtime: { showReasoning: true } });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s18" });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  const thought = chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
  ok(thought.includes(prose) && !text.includes(prose), "Q: 前置散文走 reasoning 通道，不进正文");
  ok(text.includes("最终答案"), "Q: 信封内 taskCompletion 必须发出，不得因已发散文而丢弃");
  eq(chunks.at(-1).type, "finish", "Q: 以 finish 收尾");
}

// ---- Q2. reasoning 正文对独立空白分片保持不变 ----
{
  const thought = "\n思考\n\n- 第一步\n继续  ";
  const variants = [
    ["整段", [thought]],
    ["逐字符", [...thought]],
    ["固定五字符", Array.from({ length: Math.ceil(thought.length / 5) }, (_, index) => thought.slice(index * 5, (index + 1) * 5))],
  ];
  for (const [label, pieces] of variants) {
    const body = pieces.map((reasoningContent) => `data: ${JSON.stringify({ reasoning: true, reasoningContent })}\n\n`).join("") + "data: [DONE]\n\n";
    const { adapter, calls } = await makeAdapter([() => sseResponse(body)], { runtime: { showReasoning: true } });
    const chunks = await drain(adapter, { ...OPTIONS, sessionId: `s-reasoning-lossless-${label}` });
    eq(chunks.filter((chunk) => chunk.type === "reasoning-delta").map((chunk) => chunk.text).join(""), thought, `Q2: ${label} reasoning 必须逐字守恒`);
    ok(!chunks.some((chunk) => chunk.type === "text-delta"), `Q2: ${label} reasoning 不得串入正文`);
    eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, `Q2: ${label} 应正常收尾`);
    eq(calls.fetch, 1, `Q2: ${label} 不得重发`);
  }
}

// ---- R. 纯散文、无任何信封：全文直通，不得报空正文 ----
{
  const prose = "这是一段纯散文回答，没有任何 JSON 信封。";
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s19" });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  ok(text.includes(prose), "R: 纯散文应全文直通");
  eq(chunks.at(-1).type, "finish", "R: 以 finish 收尾");
  eq(chunks.at(-1).reason.kind, "stop", "R: 纯散文不应被判为空正文/错误收尾");
}

// ---- S. 信封在前、散文在后：两者都要发，不得在信封闭合时早关流 ----
{
  const envPiece = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: "信封答案" });
  const prose = "信封后的补充说明。";
  const body = `data: ${JSON.stringify({ content: envPiece })}\n\ndata: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)], { runtime: { showReasoning: true } });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s20" });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  const thought = chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
  ok(text.includes("信封答案"), "S: 信封内 taskCompletion 应发出");
  ok(thought.includes(prose) && !text.includes(prose), "S: 信封后的散文走 reasoning 通道，不得被丢弃");
  eq(chunks.at(-1).type, "finish", "S: 以 finish 收尾");
}

// ---- T. 推理段（信封外散文）+ completion：正文只含答案，旁白不进正文 ----
{
  const prose = "我先解释一下这个函数的调用关系。";
  const envPiece = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: "最终答案" });
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: ${JSON.stringify({ content: envPiece })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)], { runtime: { showReasoning: true } });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s21" });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  const thought = chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
  eq(text, "最终答案", "T: 正文只含信封内答案");
  ok(!text.includes(prose), "T: 信封外散文不得进正文通道");
  ok(thought.includes(prose), "T: 信封外散文走 reasoning 通道");
  eq(chunks.at(-1).type, "finish", "T: 以 finish 收尾");
}

// ---- U. 纯散文超过阈值：立即转正文实时输出，不得憋到流末 ----
{
  const prose = "这是一段没有任何信封的长篇回答。".repeat(40);
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s22" });
  const parts = chunks.filter((c) => c.type === "text-delta").map((c) => c.text);
  const text = parts.join("");
  ok(parts.length > 0 && parts[0].length >= 400, `U: 超阈值后应实时转正文（首段 ${parts[0]?.length ?? 0} 字）`);
  eq(text, prose, "U: 纯散文全文不丢");
  eq(chunks.at(-1).reason.kind, "stop", "U: 不得被判为空正文");
}

// ---- V. 短散文无信封：流末旁白整体转正文兜底 ----
{
  const prose = "短回答：可以。";
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s23" });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  eq(text, prose, "V: 短散文应在流末整体转正文");
  eq(chunks.at(-1).reason.kind, "stop", "V: 不得丢答案报空正文");
}

// ---- W. 信封闭合后同帧残余：不得静默丢弃 ----
{
  const envPiece = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: "信封答案" });
  const rest = "同帧残余散文";
  const body = `data: ${JSON.stringify({ content: envPiece + rest })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s24" });
  const text = chunks.filter((c) => c.type === "text-delta").map(c => c.text).join("");
  ok(text.includes("信封答案"), "W: 信封内答案应发出");
  ok(text.includes(rest), "W: 信封闭合后同帧残余不得被丢弃");
  eq(chunks.at(-1).type, "finish", "W: 以 finish 收尾");
}

// ---- X. 流式 DSML 调用：跨 SSE 分片也要产出工具，不得报空回复 ----
{
  const dsml = [
    "<｜｜DSML｜｜ calls>",
    '<｜｜DSML｜｜ invoke name="read_file">',
    '<｜｜DSML｜｜ parameter name="path">"src/index.js"</｜｜DSML｜｜ parameter>',
    "</｜｜DSML｜｜ invoke>",
    "</｜｜DSML｜｜ calls>",
  ].join("\n");
  const pieces = Array.from({ length: Math.ceil(dsml.length / 5) }, (_, i) => dsml.slice(i * 5, i * 5 + 5));
  const body = pieces.map((content) => `data: ${JSON.stringify({ content })}\n\n`).join("") + "data: [DONE]\n\n";
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s25", tools: [{ name: "read_file" }] });
  const call = chunks.find((c) => c.type === "tool-call-delta");
  ok(call, "X: 流式 DSML 应产出 tool-call-delta");
  eq(call?.name, "read_file", "X: DSML 工具名应被解析");
  eq(JSON.parse(call?.argumentsDelta || "{}"), { path: "src/index.js" }, "X: DSML 参数应被完整解析");
  ok(!chunks.some((c) => c.type === "text-delta"), "X: DSML 标记不得作为正文泄漏");
  eq(chunks.at(-1).reason.kind, "tool-calls", "X: 应以 tool-calls 收尾");
}

// ---- Y. 纯散文包含 review 示例 JSON：不得执行工具，正文必须原样保留 ----
{
  const prose = '工具协议示例：{"action":"review","tool":{"name":"read_file","args":{"path":"demo.txt"}}}';
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s26", tools: [{ name: "read_file" }] });
  ok(!chunks.some((c) => c.type === "tool-call-delta"), "Y: 散文中的 review 示例不得触发工具");
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "Y: 示例 JSON 必须保留在正文中");
  eq(chunks.at(-1).reason.kind, "stop", "Y: 应以正常正文收尾");
}

// ---- Z. 纯散文包含花括号代码片段：跨 SSE 分片也不得误判工具 ----
{
  const prose = '代码示例：const payload = {"tool":{"name":"read_file","args":{"path":"demo.txt"}}};';
  const pieces = Array.from({ length: Math.ceil(prose.length / 4) }, (_, i) => prose.slice(i * 4, i * 4 + 4));
  const body = pieces.map((content) => `data: ${JSON.stringify({ content })}\n\n`).join("") + "data: [DONE]\n\n";
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s27", tools: [{ name: "read_file" }] });
  ok(!chunks.some((c) => c.type === "tool-call-delta"), "Z: 花括号代码片段不得触发工具");
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "Z: 花括号代码片段必须原样保留");
  eq(chunks.at(-1).reason.kind, "stop", "Z: 应以正常正文收尾");
}

// ---- AA. 回复开头的真实 review 信封：仍必须正常执行工具 ----
{
  const payload = JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "real.txt" } } });
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s28", tools: [{ name: "read_file" }] });
  const call = chunks.find((c) => c.type === "tool-call-delta");
  eq(call?.name, "read_file", "AA: 真实工具名应被保留");
  eq(JSON.parse(call?.argumentsDelta || "{}"), { path: "real.txt" }, "AA: 真实工具参数应被保留");
  eq(chunks.at(-1).reason.kind, "tool-calls", "AA: 应以 tool-calls 收尾");
}

// ---- AB. showReasoning 开启 + 短纯散文：旁白不得在流末重复为正文 ----
{
  const prose = "这是一段短散文回答，用来验证重复展示问题。";
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter, records } = await makeAdapter([() => sseResponse(body)], { runtime: { showReasoning: true } });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s29" });
  const thought = chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  ok(thought.length > 0, "AB: 短散文应作为旁白输出");
  eq(thought + text, prose, "AB: 流末补正文时不得重复已发旁白");
  eq(text, prose.slice(thought.length), "AB: 正文只补发尚未展示的尾部");
  eq(chunks.at(-1).reason.kind, "stop", "AB: 去重后仍应正常收尾");
  ok(typeof records.at(-1)?.firstTokenMs === "number", "AB: 旁白也应记录首 token 指标");
}

// ---- AC. showReasoning 开启 + 长散文跨阈值：已发旁白不得再次拼进正文 ----
{
  const first = "甲".repeat(250);
  const second = "乙".repeat(250);
  const body = `data: ${JSON.stringify({ content: first })}\n\ndata: ${JSON.stringify({ content: second })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)], { runtime: { showReasoning: true } });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s30" });
  const thought = chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  ok(thought.length > 0 && text.length > 0, "AC: 跨阈值后两条通道都应有新内容");
  eq(thought + text, first + second, "AC: 已发旁白不得在转正文时重复");
}

// ---- AD. showReasoning 关闭 + 短散文：静默 800ms 也应提前输出，不得等关流 ----
{
  const prose = "静默兜底回答。";
  let closeStream;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ content: prose })}\n\n`));
      closeStream = () => controller.close();
    },
  });
  const { adapter, records } = await makeAdapter([], {
    runtime: { showReasoning: false },
    upstreamFetch: async () => new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
  });
  const iterator = adapter.stream({ ...OPTIONS, sessionId: "s31" })[Symbol.asyncIterator]();
  let timer;
  const first = await Promise.race([
    iterator.next(),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), 1400); }),
  ]);
  clearTimeout(timer);
  if (first.timedOut) closeStream();
  ok(!first.timedOut, "AD: 静默兜底应在关流前输出");
  eq(first.value?.type, "text-delta", "AD: 提前输出应走正文通道");
  eq(first.value?.text, prose, "AD: 极短回答也应在静默超时后完整输出");
  closeStream();
  const chunks = [first.value];
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    chunks.push(next.value);
  }
  ok(!chunks.some((c) => c.type === "reasoning-delta"), "AD: 关闭思考展示时不得输出 reasoning");
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "AD: 静默兜底不得重复输出");
  eq(chunks.at(-1).reason.kind, "stop", "AD: 应正常收尾");
  ok(records.at(-1)?.firstTokenMs < 1200, "AD: 首 token 指标不得被高估到关流时刻");
}

// ---- AF. 裸 JSON 开头：作为正文展示，不得吞掉或误判工具 ----
{
  const prose = "{1, 2, 3} 是集合写法";
  const body = `data: ${JSON.stringify({ content: prose })}\n\ndata: [DONE]\n\n`;
  const { adapter, calls, records } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s33" });
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "AF: 裸 JSON 开头应完整进入正文");
  ok(!chunks.some((c) => c.type === "tool-call-delta"), "AF: 裸 JSON 不得误判工具");
  eq(calls.fetch, 1, "AF: 正文兜底后不得重发");
  eq(records.at(-1)?.ok, true, "AF: 正文兜底应记为成功");
}

// ---- AG. 白名单外 review：协议原文不得泄漏为正文，纠正回执后采纳模型改口的回答 ----
{
  const payload = JSON.stringify({ action: "review", tool: { type: "ui", name: "fetch", args: { url: "x" } } });
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const answer = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: "改用可用工具后的回答" });
  const answerBody = `data: ${JSON.stringify({ content: answer })}\n\ndata: [DONE]\n\n`;
  const { adapter, calls } = await makeAdapter([() => sseResponse(body), () => sseResponse(answerBody)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s34", tools: [{ name: "read_file" }] });
  ok(!chunks.some((c) => c.type === "tool-call-delta"), "AG: 白名单外工具不得执行");
  const shown = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  ok(!shown.includes('"action"'), "AG: 协议原文不得作为正文泄漏");
  eq(shown, "改用可用工具后的回答", "AG: 纠正回执后应展示模型改口的回答");
  eq(calls.fetch, 2, "AG: 拦截后应恰好回灌一次纠正回执");
  eq(chunks.at(-1).reason.kind, "stop", "AG: 纠正后应正常收尾");
}

// ---- AH. 截断 completion：保留已收到答案，不得续期重发；有效输出证明 review 已接收 ----
{
  const answer = "已经收到的一半答案";
  const payload = '{"action":"completion","taskCompletion":"' + answer;
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter, calls, records } = await makeAdapter([() => sseResponse(body)]);
  const options = installPendingToolResults(adapter, ["truncated-completion-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s35" });
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), answer, "AH: 截断信封的已收答案不得丢失");
  eq(calls.fetch, 1, "AH: 已有正文时不得重发");
  eq(calls.refresh, 0, "AH: 截断结构化回复不得触发续期");
  eq(records.length, 1, "AH: usage 恰好记录 1 次");
  eq(records.at(-1)?.ok, false, "AH: 截断结构化回复不得记为完整成功");
  eq(chunks.at(-1).type, "finish", "AH: 以 finish 收尾");
  eq(chunks.at(-1).reason.kind, "error", "AH: 截断回复应以错误收尾");
  eq(chunks.at(-1).reason.failure.code, "MALFORMED_RESPONSE", "AH: 截断回复应明确报告格式错误");
  ok(!adapter.pendingToolCalls.has("truncated-completion-call"), "AH: 已产出有效输出，确认接收后消费 pending");
  ok(adapter.reportedToolCalls.has("truncated-completion-call"), "AH: 有效输出证明 review 已接收，不得重放");
}

// ---- AI. 散文 + 空 completion：前言必须保留，不得触发空响应 ----
{
  const prose = "这段前言必须保留。".repeat(4);
  const payload = prose + JSON.stringify({ action: "completion", taskCompletion: "" });
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter, calls } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s36" });
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "AI: 空答案不得吞掉前置散文");
  eq(calls.fetch, 1, "AI: 已有前言时不得重发");
  eq(chunks.at(-1).reason.kind, "stop", "AI: 前言兜底后应正常收尾");
}

// ---- AJ. 连续 completion：两段答案依次还原，不得泄漏信封 ----
{
  const payload = JSON.stringify({ action: "completion", taskCompletion: "第一段" })
    + JSON.stringify({ action: "completion", taskCompletion: "第二段" });
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s37" });
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), "第一段第二段", "AJ: 连续信封应各自还原正文");
}

// ---- AK. 非法 JSON 围栏：剥壳后展示，不得吞掉 ----
{
  const prose = "{1, 2, 3} 是集合写法";
  const payload = `\`\`\`json\n${prose}\n\`\`\``;
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s38" });
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "AK: 非法 JSON 围栏应剥壳后展示");
}

// ---- 单帧/一次性完整响应回归：pumpStream 每帧只 feed 一次，流末必须排空暂存输出 ----
{
  // 把同一条 SSE 响应切成小 chunk 投递，作为「逐片喂入」的对照口径。
  const sseChunkedResponse = (body, size = 7) => {
    const bytes = new TextEncoder().encode(body);
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };
  const frameBody = (payload) => `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const summarize = (chunks) => ({
    text: chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""),
    tools: chunks.filter((c) => c.type === "tool-call-delta").map((c) => c.name),
    finish: chunks.at(-1)?.reason?.kind ?? null,
  });

  const completion = (answer) => JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: answer });
  const review = JSON.stringify({ action: "review", ph_1: "--", tool: { name: "read_file", args: { path: "d" } } });
  const cases = [
    {
      label: "叙述+杂JSON+y+completion",
      payload: "x。" + '{"content":"e"}' + "y" + completion("答"),
      tools: [],
      check: (s) => {
        ok(s.text.includes("答"), "单帧: 叙述后的 completion 答案不得丢失");
        ok(s.text.includes("y"), "单帧: 叙述与答案之间的 y 不得丢失");
        ok(s.text.startsWith("x。"), "单帧: 源叙述不得丢失");
        eq(s.finish, "stop", "单帧: 叙述+答案应正常收尾");
      },
    },
    {
      label: "completion+completion+review",
      payload: completion("甲") + completion("乙") + review,
      tools: [{ name: "read_file" }],
      check: (s) => {
        eq(s.text, "甲乙", "单帧: 两个连续 completion 答案必须完整");
        eq(s.tools, ["read_file"], "单帧: 同帧工具必须被捕获");
        eq(s.finish, "tool-calls", "单帧: 工具应答以 tool-calls 收尾");
      },
    },
    {
      label: "completion+散文+completion",
      payload: completion("甲") + "然后" + completion("乙"),
      tools: [],
      check: (s) => {
        eq(s.text, "甲然后乙", "单帧: 中间散文后的第二个答案不得丢失");
        eq(s.finish, "stop", "单帧: 纯正文应答正常收尾");
      },
    },
  ];

  for (const item of cases) {
    const body = frameBody(item.payload);
    const single = await makeAdapter([() => sseResponse(body)]);
    const singleSummary = summarize(await drain(single.adapter, { ...OPTIONS, sessionId: `single-${item.label}`, tools: item.tools }));
    item.check(singleSummary);

    // 同一响应切成 7 字节 chunk：事件切分方式不同，但最终契约必须完全一致。
    const chunked = await makeAdapter([() => sseChunkedResponse(body, 7)]);
    const chunkedSummary = summarize(await drain(chunked.adapter, { ...OPTIONS, sessionId: `chunked-${item.label}`, tools: item.tools }));
    eq(singleSummary.text, chunkedSummary.text, `${item.label}: 单帧与 7B 分片正文必须一致`);
    eq(singleSummary.tools, chunkedSummary.tools, `${item.label}: 单帧与 7B 分片工具契约必须一致`);
    eq(singleSummary.finish, chunkedSummary.finish, `${item.label}: 单帧与 7B 分片收尾必须一致`);
  }
}

// ---- AL. showReasoning 关闭 + 整块纯散文：不得等 800ms 或关流才出现 ----
{
  const prose = "整块到达的纯散文回答，应当在隐藏思考内容时立即进入正文通道。".repeat(3);
  let closeStream;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ content: prose })}\n\n`));
      closeStream = () => controller.close();
    },
  });
  const { adapter, records } = await makeAdapter([], {
    runtime: { showReasoning: false },
    upstreamFetch: async () => new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } }),
  });
  const iterator = adapter.stream({ ...OPTIONS, sessionId: "s32" })[Symbol.asyncIterator]();
  let timer;
  const first = await Promise.race([
    iterator.next(),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), 300); }),
  ]);
  clearTimeout(timer);
  closeStream();
  ok(!first.timedOut, "AL: 隐藏旁白时整块纯散文应立即输出");
  const chunks = first.value ? [first.value] : [];
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    chunks.push(next.value);
  }
  ok(!chunks.some((c) => c.type === "reasoning-delta"), "AL: 关闭思考展示时不得输出 reasoning");
  eq(chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join(""), prose, "AL: 即时输出与流末兜底不得重复或丢失");
  eq(chunks.at(-1).reason.kind, "stop", "AL: 应正常收尾");
  ok(records.at(-1)?.firstTokenMs < 300, "AL: 首 token 指标不得计入静默等待");
}

// ---- AM. 普通 system/developer 指令进入 emphasisPrompt，不进入 ACP 历史 ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"收到"}\n\ndata: [DONE]\n\n'),
  ]);
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s39",
    messages: [
      { role: "system", content: "遵循项目规范" },
      { role: "developer", content: [{ type: "text", text: "先分析再回答" }] },
      { role: "user", content: "你好" },
    ],
  });
  const systemText = calls.lastBody?.input?.emphasisPrompt ?? "";
  const envelopeText = calls.lastBody?.input?.input ?? "";
  ok(systemText.includes("遵循项目规范"), "AM: system 指令进入上游系统位");
  ok(systemText.includes("【开发指令】") && systemText.includes("先分析再回答"), "AM: developer 指令进入上游系统位");
  ok(!envelopeText.includes("遵循项目规范") && !envelopeText.includes("先分析再回答"), "AM: 系统指令不进入 ACP 对话历史");
}

// ---- AN. compaction 只转发文本与系统指令，不注入工具或图片 ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"摘要"}\n\ndata: [DONE]\n\n'),
  ], { runtime: { enableImages: true } });
  adapter.pendingToolCalls.set("compaction-call", { name: "compaction_forbidden_tool", tool: { name: "compaction_forbidden_tool" } });
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s40",
    purpose: "compaction",
    tools: [{ name: "compaction_forbidden_tool" }],
    messages: [
      { role: "system", content: "请总结对话" },
      {
        role: "user",
        content: [
          { type: "text", text: "需要总结的正文" },
          { type: "image", attachment: { attachmentId: "missing:image.png", mediaType: "image/png", name: "image.png" } },
        ],
      },
      { role: "tool", toolCallId: "compaction-call", content: "工具结果文本" },
    ],
  });
  const bodyText = JSON.stringify(calls.lastBody);
  ok(calls.lastBody?.input?.emphasisPrompt?.includes("请总结对话"), "AN: compaction 保留系统指令");
  ok(calls.lastBody?.input?.input?.includes("需要总结的正文"), "AN: compaction 转发待总结文本");
  ok(calls.lastBody?.input?.input?.includes("工具结果文本"), "AN: compaction 将工具结果作为文本历史");
  eq(calls.lastBody?.input?.type, "start", "AN: compaction 不进入 review 工具回灌模式");
  ok(!bodyText.includes("compaction_forbidden_tool"), "AN: compaction 不下发工具定义");
  ok(Array.isArray(calls.lastBody?.input?.files) && calls.lastBody.input.files.length === 0, "AN: compaction 不发送图片");
  ok(!bodyText.includes("图片未能发送"), "AN: compaction 不触发图片失败提示");
  ok(adapter.pendingToolCalls.has("compaction-call"), "AN: compaction 不消费主对话工具调用状态");
}

// ---- AO. HTTP 上下文超限映射为 DSH 标准错误码 ----
{
  const { adapter } = await makeAdapter([() => jsonResponse("context length exceeded", 400)]);
  let err = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s41" }); } catch (e) { err = e; }
  eq(err?.code, "CONTEXT_WINDOW_EXCEEDED", "AO: HTTP 上下文超限使用标准错误码");
  eq(err?.failure?.code, "CONTEXT_WINDOW_EXCEEDED", "AO: failure.code");
}

// ---- AP. SSE 上下文超限映射为 DSH 标准失败码 ----
{
  const { adapter } = await makeAdapter([
    () => sseResponse('data: [ERROR] context window exceeded\n\ndata: [DONE]\n\n'),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s42" });
  eq(chunks.at(-1)?.reason?.failure?.code, "CONTEXT_WINDOW_EXCEEDED", "AP: SSE 上下文超限使用标准失败码");

  const event = await makeAdapter([
    () => sseResponse('data: {"code":400,"message":"prompt is too long"}\n\ndata: [DONE]\n\n'),
  ]);
  const eventChunks = await drain(event.adapter, { ...OPTIONS, sessionId: "s47" });
  eq(eventChunks.at(-1)?.reason?.failure?.code, "CONTEXT_WINDOW_EXCEEDED", "AP: SSE 错误事件同样识别上下文超限");
}

// ---- AQ. HTTP 429 与 JSON code 429 都映射为 RATE_LIMIT ----
{
  const http = await makeAdapter([() => jsonResponse({ message: "too many requests" }, 429)]);
  let httpErr = null;
  try { await drain(http.adapter, { ...OPTIONS, sessionId: "s43" }); } catch (e) { httpErr = e; }
  eq(httpErr?.code, "RATE_LIMIT", "AQ: HTTP 429 映射为 RATE_LIMIT");

  const json = await makeAdapter([() => jsonResponse({ code: 429, message: "too many requests" })]);
  let jsonErr = null;
  try { await drain(json.adapter, { ...OPTIONS, sessionId: "s44" }); } catch (e) { jsonErr = e; }
  eq(jsonErr?.code, "RATE_LIMIT", "AQ: JSON code 429 映射为 RATE_LIMIT");
}

// ---- AQ2. Retry-After：秒数/HTTP-date/非法值，以及无提示不得冷却 ----
{
  const seconds = await makeAdapter([
    () => jsonResponse({ message: "too many requests" }, 429, undefined, { "retry-after": "1.25" }),
  ]);
  let secondsErr = null;
  try { await drain(seconds.adapter, { ...OPTIONS, sessionId: "s-retry-after-seconds" }); } catch (error) { secondsErr = error; }
  eq(secondsErr?.code, "RATE_LIMIT", "Retry-After 秒数: 最终错误仍为 RATE_LIMIT");
  eq(secondsErr?.failure?.providerRetryAfterMs, 1250, "Retry-After 秒数: 最终 error 携带服务端提示");

  const dateHeader = new Date(Date.now() + 2500).toUTCString();
  const date = await makeAdapter([
    () => jsonResponse({ message: "too many requests" }, 429, undefined, { "retry-after": dateHeader }),
  ]);
  let dateErr = null;
  try { await drain(date.adapter, { ...OPTIONS, sessionId: "s-retry-after-date" }); } catch (error) { dateErr = error; }
  eq(dateErr?.code, "RATE_LIMIT", "Retry-After HTTP-date: 最终错误仍为 RATE_LIMIT");
  ok(
    Number.isFinite(dateErr?.failure?.providerRetryAfterMs)
      && dateErr.failure.providerRetryAfterMs > 0
      && dateErr.failure.providerRetryAfterMs <= 2500,
    "Retry-After HTTP-date: 转换为合理的未来毫秒数"
  );

  const noHintCases = [
    ["缺失", undefined],
    ["零秒", "0"],
    ["非法", "not-a-date"],
    ["负值", "-1"],
    ["已过期", new Date(Date.now() - 1000).toUTCString()],
    ["超过定时器上限", "2147484"],
    ["远期日期", new Date(Date.now() + 2_147_490_000).toUTCString()],
  ];
  for (const [label, value] of noHintCases) {
    const headers = value === undefined ? {} : { "retry-after": value };
    const item = await makeAdapter([
      () => jsonResponse({ message: "too many requests" }, 429, undefined, headers),
      () => sseResponse('data: {"content":"无提示后可请求"}\n\ndata: [DONE]\n\n'),
    ]);
    let firstErr = null;
    try { await drain(item.adapter, { ...OPTIONS, sessionId: `s-retry-after-invalid-${label}` }); } catch (error) { firstErr = error; }
    eq(firstErr?.failure?.providerRetryAfterMs, undefined, `Retry-After ${label}: 不伪造 providerRetryAfterMs`);
    const chunks = await drain(item.adapter, { ...OPTIONS, sessionId: `s-retry-after-invalid-next-${label}` });
    eq(chunks.at(-1)?.reason?.kind, "stop", `Retry-After ${label}: 后续 stream 不得凭空冷却`);
    eq(item.calls.fetch, 2, `Retry-After ${label}: 后续 stream 仍可访问上游`);
  }
}

// ---- AQ3. 内部重试等待不短于 Retry-After，最终 hint 与冷却剩余时间正确 ----
{
  const fetchTimes = [];
  const { adapter, calls } = await makeAdapter([], {
    runtime: { maxRetries: 1 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      fetchTimes.push(Date.now());
      return jsonResponse(
        { message: "too many requests" },
        429,
        undefined,
        { "retry-after": state.fetch === 1 ? "0.7" : "0.8" }
      );
    },
  });
  let err = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s-retry-after-wait" }); } catch (error) { err = error; }
  eq(calls.fetch, 2, "Retry-After: maxRetries=1 时内部重试一次");
  ok(fetchTimes[1] - fetchTimes[0] >= 650, "Retry-After: 内部等待必须不短于 700ms 服务端 hint");
  eq(err?.code, "RATE_LIMIT", "Retry-After: 重试耗尽后仍为 RATE_LIMIT");
  eq(err?.failure?.providerRetryAfterMs, 800, "Retry-After: 最终 error 使用最后一次服务端 hint");

  const cooldownStartedAt = Date.now();
  let cooldownErr = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s-retry-after-cooldown" }); } catch (error) { cooldownErr = error; }
  const cooldownCost = Date.now() - cooldownStartedAt;
  eq(cooldownErr?.code, "RATE_LIMIT", "Retry-After: 冷却期间提前拒绝且保持 RATE_LIMIT");
  ok(
    Number.isFinite(cooldownErr?.failure?.providerRetryAfterMs)
      && cooldownErr.failure.providerRetryAfterMs > 0
      && cooldownErr.failure.providerRetryAfterMs <= 800,
    "Retry-After: 冷却错误携带合理剩余毫秒数"
  );
  ok(cooldownCost < 500, `Retry-After: 冷却拒绝不得等待或访问上游（实测 ${cooldownCost}ms）`);
  eq(calls.fetch, 2, "Retry-After: 冷却期间不得增加上游请求");
}

// ---- AQ4. JSON/SSE 的 code=429 也记录 hint；SSE finish 结构保持原样 ----
{
  const json = await makeAdapter([
    () => jsonResponse({ code: 429, message: "too many requests" }, 200, undefined, { "retry-after": "1" }),
  ]);
  let jsonErr = null;
  try { await drain(json.adapter, { ...OPTIONS, sessionId: "s-json-429-hint" }); } catch (error) { jsonErr = error; }
  eq(jsonErr?.code, "RATE_LIMIT", "JSON code=429: 映射 RATE_LIMIT");
  ok(jsonErr?.failure?.providerRetryAfterMs > 0 && jsonErr.failure.providerRetryAfterMs <= 1000, "JSON code=429: 最终 error 携带 hint");
  let jsonCooldownErr = null;
  try { await drain(json.adapter, { ...OPTIONS, sessionId: "s-json-429-hint-next" }); } catch (error) { jsonCooldownErr = error; }
  eq(jsonCooldownErr?.code, "RATE_LIMIT", "JSON code=429: 合法 hint 触发后续冷却");
  eq(json.calls.fetch, 1, "JSON code=429: 冷却期间不得再次请求上游");

  const sse = await makeAdapter([
    () => sseResponse('data: {"code":429,"message":"chat-rpm"}\n\n', 200, { "retry-after": "1" }),
  ]);
  const chunks = await drain(sse.adapter, { ...OPTIONS, sessionId: "s-sse-429-hint" });
  eq(chunks.at(-1)?.reason?.failure?.code, "RATE_LIMIT", "SSE code=429: finish failure 仍为 RATE_LIMIT");
  eq(Object.keys(chunks.at(-1)?.reason || {}).sort(), ["failure", "kind"], "SSE code=429: 保持 DSH finish reason 结构");
  ok(
    Number.isFinite(chunks.at(-1)?.reason?.failure?.providerRetryAfterMs)
      && chunks.at(-1).reason.failure.providerRetryAfterMs > 0
      && chunks.at(-1).reason.failure.providerRetryAfterMs <= 1000,
    "SSE code=429: 有效 hint 随 finish failure 返回"
  );
  let sseCooldownErr = null;
  try { await drain(sse.adapter, { ...OPTIONS, sessionId: "s-sse-429-hint-next" }); } catch (error) { sseCooldownErr = error; }
  eq(sseCooldownErr?.code, "RATE_LIMIT", "SSE code=429: 合法 hint 触发后续冷却");
  ok(sseCooldownErr?.failure?.providerRetryAfterMs > 0, "SSE code=429: 冷却错误携带剩余时间");
  eq(sse.calls.fetch, 1, "SSE code=429: 冷却期间不得再次请求上游");
}

// ---- AQ5. Retry-After 等待必须继续可被 AbortSignal 中止 ----
{
  let announceFetch;
  const fetchStarted = new Promise((resolve) => { announceFetch = resolve; });
  const { adapter, calls } = await makeAdapter([], {
    runtime: { maxRetries: 1 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      announceFetch();
      return jsonResponse({ message: "too many requests" }, 429, undefined, { "retry-after": "5" });
    },
  });
  const controller = new AbortController();
  const pending = drain(adapter, { ...OPTIONS, sessionId: "s-retry-after-abort", signal: controller.signal });
  await fetchStarted;
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const abortStartedAt = Date.now();
  let err = null;
  try { await pending; } catch (error) { err = error; }
  const abortCost = Date.now() - abortStartedAt;
  eq(err?.code, "ABORTED", "Retry-After: 等待期间取消必须映射 ABORTED");
  ok(abortCost < 500, `Retry-After: 取消后不得继续等待服务端 hint（实测 ${abortCost}ms）`);
  eq(calls.fetch, 1, "Retry-After: 取消后不得发起内部重试");

  const preAborted = new AbortController();
  preAborted.abort();
  const preAbortStartedAt = Date.now();
  await delay(60_000, preAborted.signal);
  ok(Date.now() - preAbortStartedAt < 500, "Retry-After: delay 收到已中止 signal 时立即返回");
}

// ---- AQ6. 空流续期后的 HTTP/JSON 429 也把 hint 随 finish 返回 ----
{
  const retryCases = [
    ["HTTP", () => jsonResponse({ message: "too many requests" }, 429, undefined, { "retry-after": "1" })],
    ["JSON", () => jsonResponse({ code: 429, message: "too many requests" }, 200, undefined, { "retry-after": "1" })],
  ];
  for (const [label, retryResponse] of retryCases) {
    const item = await makeAdapter([() => sseResponse(""), retryResponse]);
    const chunks = await drain(item.adapter, { ...OPTIONS, sessionId: `s-empty-retry-${label}` });
    const failure = chunks.at(-1)?.reason?.failure;
    eq(failure?.code, "RATE_LIMIT", `空流续期 ${label} 429: finish 映射 RATE_LIMIT`);
    ok(
      Number.isFinite(failure?.providerRetryAfterMs)
        && failure.providerRetryAfterMs > 0
        && failure.providerRetryAfterMs <= 1000,
      `空流续期 ${label} 429: finish 携带有效 hint`
    );
    eq(item.calls.fetch, 2, `空流续期 ${label} 429: 只重发一次`);
    eq(item.calls.refresh, 1, `空流续期 ${label} 429: 只续期一次`);
  }
}

{
  const proxyMode = "http://empty-refresh-proxy.example:8080";
  const { adapter, calls, runtime } = await makeAdapter([
    () => sseResponse(""),
    () => sseResponse('data: {"content":"empty refresh snapshot ok"}\n\ndata: [DONE]\n\n'),
  ], { runtime: { proxy: proxyMode } });
  const prepared = await adapter.prepareCall("orcaterm", "m1");
  runtime.proxy = "http://new-proxy.example:8080";
  const chunks = [];
  for await (const chunk of prepared.stream({ ...OPTIONS, sessionId: "s-empty-refresh-proxy-snapshot" })) chunks.push(chunk);
  eq(calls.fetch, 2, "空流续期代理快照: 恰好重发一次");
  eq(calls.refresh, 1, "空流续期代理快照: 恰好续期一次");
  eq(calls.proxyModes, [proxyMode, proxyMode], "空流续期代理快照: 两次聊天请求均使用旧代理");
  eq(calls.credentialOptions, [{ proxyMode }], "空流续期代理快照: 获取凭证使用旧代理");
  eq(calls.refreshOptions, [{ proxyMode }], "空流续期代理快照: 凭证刷新使用旧代理");
  eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), "empty refresh snapshot ok", "空流续期代理快照: 正文正常返回");
}

// ---- AQ7. 冷却必须拦住并发内部重试与跨模型 fallback ----
{
  const fallback = await makeAdapter([
    () => jsonResponse({ message: "too many requests" }, 429, undefined, { "retry-after": "2" }),
  ], { runtime: { fallbackModel: "m2" } });
  let fallbackErr = null;
  try { await drain(fallback.adapter, { ...OPTIONS, sessionId: "s-rate-limit-fallback" }); } catch (error) { fallbackErr = error; }
  eq(fallbackErr?.code, "RATE_LIMIT", "冷却期间禁止跨模型 fallback");
  eq(fallback.calls.fetch, 1, "主模型 429 后不得在冷却期内请求备用模型");

  let announceFirst;
  const firstStarted = new Promise((resolve) => { announceFirst = resolve; });
  let fetchCount = 0;
  const concurrent = await makeAdapter([], {
    runtime: { maxRetries: 1 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      fetchCount += 1;
      if (fetchCount === 1) {
        announceFirst();
        return jsonResponse("upstream unavailable", 500, "text/plain");
      }
      return jsonResponse({ message: "too many requests" }, 429, undefined, { "retry-after": "1" });
    },
  });
  const firstPending = drain(concurrent.adapter, { ...OPTIONS, sessionId: "s-rate-limit-concurrent-retry" })
    .then(() => null, (error) => error);
  await firstStarted;
  let concurrentErr = null;
  try {
    await drain(concurrent.adapter, {
      ...OPTIONS,
      sessionId: "s-rate-limit-concurrent-source",
      purpose: "session-title",
      system: "Return only the title.",
    });
  } catch (error) { concurrentErr = error; }
  eq(concurrentErr?.code, "RATE_LIMIT", "并发请求先记录限流冷却");
  const firstErr = await firstPending;
  eq(firstErr?.code, "RATE_LIMIT", "冷却期间禁止另一请求的内部重试");
  ok(firstErr?.failure?.providerRetryAfterMs > 0, "被冷却拦截的内部重试仍携带剩余时间");
  eq(concurrent.calls.fetch, 2, "并发场景只允许最初两个已发出的请求");
}

// ---- AR. 网络失败映射为 TRANSPORT，服务端 500 映射为 SERVER ----
{
  const network = await makeAdapter([], {
    upstreamFetch: async () => { throw new TypeError("fetch failed"); },
  });
  let networkErr = null;
  try { await drain(network.adapter, { ...OPTIONS, sessionId: "s45" }); } catch (e) { networkErr = e; }
  eq(networkErr?.code, "TRANSPORT", "AR: 网络失败映射为 TRANSPORT");

  const server = await makeAdapter([() => jsonResponse("upstream unavailable", 500)]);
  let serverErr = null;
  try { await drain(server.adapter, { ...OPTIONS, sessionId: "s46" }); } catch (e) { serverErr = e; }
  eq(serverErr?.code, "SERVER", "AR: HTTP 500 映射为 SERVER");
}

// ---- AS. 面板注册必须复用 DSH connection 准入，缺少 connection 时失败关闭 ----
{
  const mod = await import(pathToFileURL(join(work, "index.js")).href);
  let registration = null;
  const injected = [];
  const warnings = [];
  const baseCtx = {
    llm: { registerAdapter() {} },
    effect(fn) { fn(); },
    logger: { info() {}, warn: (message) => warnings.push(message) },
  };
  mod.apply({
    ...baseCtx,
    inject(names, callback) {
      injected.push(names);
      callback({
        webServer: { register(spec) { registration = spec; return () => {}; } },
        connection: { requestRejection: () => 401 },
        effect(fn) { fn(); },
      });
    },
  }, {});
  eq(injected[0], ["webServer", "connection"], "AS: 面板注入 DSH connection 服务");
  ok(registration?.handler, "AS: 准入可用时注册面板处理器");
  let status = 0;
  let body = "";
  await registration.handler(
    { url: "/api/orcaterm-connect/status", method: "GET" },
    { writeHead(value) { status = value; }, end(value) { body = value; } },
  );
  eq(status, 401, "AS: 面板处理器先执行 DSH 准入");
  eq(body, "unauthorized", "AS: 未认证响应不进入业务路由");

  registration = null;
  mod.apply({
    ...baseCtx,
    inject(_names, callback) {
      callback({
        webServer: { register(spec) { registration = spec; return () => {}; } },
        effect(fn) { fn(); },
      });
    },
  }, {});
  eq(registration, null, "AS: 缺少 connection 时不注册无保护面板");
  ok(warnings.some((message) => message.includes("connection 不可用")), "AS: 缺少准入能力时明确告警");
}

// ---- 401 续期失败与续期后重发超时必须保留根因 ----
{
  const { adapter, calls } = await makeAdapter([() => jsonResponse(CRED_ERROR_BODY, 401)], {
    forceRefreshToken: async () => { throw new Error("refresh failed"); },
  });
  let err = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s-refresh-failure" }); } catch (error) { err = error; }
  eq(err?.code, "INVALID_CREDENTIAL", "续期失败: 明确返回 INVALID_CREDENTIAL");
  ok(String(err?.message).includes("refresh failed"), "续期失败: 不得被 ReferenceError 掩盖根因");
  eq(calls.fetch, 1, "续期失败: 不得发起重发");
  eq(calls.refresh, 1, "续期失败: 恰好尝试一次续期");
}

{
  let retryAborted = false;
  const { adapter, calls } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 30 },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      if (state.fetch === 1) return jsonResponse(CRED_ERROR_BODY, 401);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          retryAborted = true;
          reject(init.signal.reason ?? new Error("aborted"));
        }, { once: true });
      });
    },
  });
  let err = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s-refresh-retry-timeout" }); } catch (error) { err = error; }
  eq(err?.code, "TIMEOUT", "续期后重发超时: 必须返回 TIMEOUT");
  ok(String(err?.message).includes("凭证续期后的重发"), "续期后重发超时: 不得被 ReferenceError 改报 TRANSPORT");
  ok(retryAborted, "续期后重发超时: 必须中止挂起请求");
  eq(calls.fetch, 2, "续期后重发超时: 初次请求与重发各一次");
  eq(calls.refresh, 1, "续期后重发超时: 恰好续期一次");
}

{
  let bodyCancelled = false;
  const retryResponse = new Response(new ReadableStream({
    cancel() { bodyCancelled = true; },
  }), { headers: { "content-type": "application/json" } });
  const { adapter, calls } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 30 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      return state.fetch === 1 ? jsonResponse(CRED_ERROR_BODY, 401) : retryResponse;
    },
  });
  let err = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s-refresh-retry-body-timeout" }); } catch (error) { err = error; }
  eq(err?.code, "TIMEOUT", "续期后重发响应体超时: 必须返回 TIMEOUT");
  ok(bodyCancelled, "续期后重发响应体超时: 必须取消 reader");
  eq(calls.fetch, 2, "续期后响应体超时: 初次请求与重发各一次");
}

// ---- 工具结果回灌失败时回滚租约，重试仍发送 review ----
{
  const tool = { name: "read_file", description: "读文件", inputSchema: { type: "object" } };
  let fail = true;
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    runtime: { maxRetries: 0 },
    upstreamFetch: async (_url, init) => {
      calls.fetch += 1;
      bodies.push(JSON.parse(init.body));
      if (fail) throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });
      return sseResponse('data: {"content":"已读取"}\n\ndata: [DONE]\n\n');
    },
  });
  adapter.pendingToolCalls.set("tool-result-call", { name: tool.name, tool });
  const options = {
    ...OPTIONS,
    sessionId: "s-tool-result-rollback",
    tools: [tool],
    messages: [
      { role: "user", content: "读取文件" },
      { role: "tool", toolCallId: "tool-result-call", content: "文件内容" },
    ],
  };

  let err = null;
  try { await drain(adapter, options); } catch (error) { err = error; }
  eq(err?.code, "TRANSPORT", "工具结果请求失败应返回 TRANSPORT");
  eq(err?.failure?.code, "TRANSPORT", "工具结果请求失败的 failure.code");
  ok(adapter.pendingToolCalls.has("tool-result-call"), "失败后应恢复 pending 工具调用");
  ok(!adapter.reportedToolCalls.has("tool-result-call"), "失败后不得标记为已回传");
  eq(bodies[0]?.input?.type, "review", "首次工具结果请求应使用 review");

  fail = false;
  const chunks = await drain(adapter, options);
  eq(bodies[1]?.input?.type, "review", "重试仍应使用 review，不得退化成普通追问");
  eq(bodies[1]?.input?.toolResult, "文件内容", "重试应重新携带工具结果");
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "已读取"), "工具结果重试成功后应继续输出");
  ok(adapter.reportedToolCalls.has("tool-result-call"), "上游接受后应提交回传标记");
  ok(!adapter.pendingToolCalls.has("tool-result-call"), "上游接受后应消费 pending 工具调用");
}

{
  const tool = { name: "read_file", description: "读文件", inputSchema: { type: "object" } };
  const { adapter, calls } = await makeAdapter([], {
    runtime: { maxRetries: 2 },
    upstreamFetch: async () => {
      calls.fetch += 1;
      throw new TypeError("socket reset");
    },
  });
  adapter.pendingToolCalls.set("direct-no-replay", { name: tool.name, tool });
  const options = {
    ...OPTIONS,
    sessionId: "s-tool-direct-no-replay",
    tools: [tool],
    messages: [
      { role: "user", content: "读取文件" },
      { role: "tool", toolCallId: "direct-no-replay", content: "文件内容" },
    ],
  };
  let err = null;
  try { await drain(adapter, options); } catch (error) { err = error; }
  eq(err?.code, "TRANSPORT", "直连工具回灌断线: 返回 TRANSPORT");
  eq(calls.fetch, 1, "直连工具回灌断线: 即使 maxRetries>0 也不得自动重放");
  ok(adapter.pendingToolCalls.has("direct-no-replay"), "直连工具回灌断线: 保留 pending");
  ok(!adapter.reportedToolCalls.has("direct-no-replay"), "直连工具回灌断线: 不得标记已回传");
}

{
  const tool = { name: "read_file", description: "读文件", inputSchema: { type: "object" } };
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    runtime: { maxRetries: 2 },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? jsonResponse("upstream unavailable", 500)
        : sseResponse('data: {"content":"后续普通请求"}\n\ndata: [DONE]\n\n');
    },
  });
  adapter.pendingToolCalls.set("tool-5xx-no-replay", { name: tool.name, tool });
  const options = {
    ...OPTIONS,
    sessionId: "s-tool-5xx-no-replay",
    tools: [tool],
    messages: [
      { role: "user", content: "读取文件" },
      { role: "tool", toolCallId: "tool-5xx-no-replay", content: "文件内容" },
    ],
  };
  let err = null;
  try { await drain(adapter, options); } catch (error) { err = error; }
  eq(err?.code, "SERVER", "工具回灌 5xx: 返回 SERVER");
  eq(calls.fetch, 1, "工具回灌 5xx: 不得自动重放非幂等 review");
  ok(adapter.pendingToolCalls.has("tool-5xx-no-replay"), "工具回灌 5xx: 保留 pending 供诊断");
  ok(adapter.uncertainToolResults.has("tool-5xx-no-replay"), "工具回灌 5xx: 必须标记不确定交付");
  ok(!adapter.reportedToolCalls.has("tool-5xx-no-replay"), "工具回灌 5xx: 不得标记已回传");

  await drain(adapter, { ...options, sessionId: "s-tool-5xx-next-round" });
  eq(calls.fetch, 2, "工具回灌 5xx: 下一轮仍可发送普通请求");
  eq(bodies[1]?.input?.type, "start", "工具回灌 5xx: 下一轮不得重放 review");
  eq(bodies[1]?.input?.toolResult, undefined, "工具回灌 5xx: 下一轮不得再次提交工具结果信封");
}

{
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? jsonResponse({ code: 0, message: "empty" })
        : sseResponse('data: {"content":"空错误信封后继续"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["tool-empty-error-envelope"]);
  let err = null;
  try { await drain(adapter, { ...options, sessionId: "s-tool-empty-error-1" }); } catch (error) { err = error; }
  eq(err?.code, "UNKNOWN", "HTTP 200 code=0/message: 保留既有错误映射");
  ok(adapter.uncertainToolResults.has("tool-empty-error-envelope"), "HTTP 200 code=0/message: 必须标记不确定交付");
  ok(!adapter.reportedToolCalls.has("tool-empty-error-envelope"), "HTTP 200 code=0/message: 不得伪报已接收");

  await drain(adapter, { ...options, sessionId: "s-tool-empty-error-2" });
  eq(calls.fetch, 2, "HTTP 200 code=0/message: 下一轮允许普通请求");
  eq(bodies[1]?.input?.type, "start", "HTTP 200 code=0/message: 下一轮不得重放 review");
}

{
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? jsonResponse({ code: 429, message: "rate limited" })
        : sseResponse('data: {"content":"限流后重试成功"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["tool-429-retry"]);
  let err = null;
  try { await drain(adapter, { ...options, sessionId: "s-tool-429-retry-1" }); } catch (error) { err = error; }
  eq(err?.code, "RATE_LIMIT", "无 Retry-After 的 429: 返回限流错误");
  ok(!adapter.uncertainToolResults.has("tool-429-retry"), "无 Retry-After 的 429: 明确拒收不得误标 uncertain");
  ok(adapter.pendingToolCalls.has("tool-429-retry"), "无 Retry-After 的 429: 保留 pending 供下一轮重试");

  await drain(adapter, { ...options, sessionId: "s-tool-429-retry-2" });
  eq(calls.fetch, 2, "无 Retry-After 的 429: 下一轮允许重试");
  eq(bodies[1]?.input?.type, "review", "无 Retry-After 的 429: 下一轮仍使用 review");
  ok(adapter.reportedToolCalls.has("tool-429-retry"), "无 Retry-After 的 429: 重试成功后正常提交");
  ok(!adapter.uncertainToolResults.has("tool-429-retry"), "无 Retry-After 的 429: 成功后不得残留 uncertain");
}

{
  let reject = true;
  let refreshFails = true;
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    forceRefreshToken: async () => {
      if (refreshFails) throw new Error("refresh unavailable");
      return { cred: { mode: "oauth", source: "stub" }, token: "tok-2", userId: "u1" };
    },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return reject
        ? jsonResponse(CRED_ERROR_BODY, 401)
        : sseResponse('data: {"content":"凭证拒收后重试成功"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["tool-credential-retry"]);
  let err = null;
  try { await drain(adapter, { ...options, sessionId: "s-tool-credential-retry-1" }); } catch (error) { err = error; }
  eq(err?.code, "INVALID_CREDENTIAL", "凭证拒收且续期失败: 返回 INVALID_CREDENTIAL");
  ok(!adapter.uncertainToolResults.has("tool-credential-retry"), "凭证明确拒收: 即使续期失败也不得误标 uncertain");
  ok(adapter.pendingToolCalls.has("tool-credential-retry"), "凭证明确拒收: 保留 pending 供后续重试");

  reject = false;
  refreshFails = false;
  await drain(adapter, { ...options, sessionId: "s-tool-credential-retry-2" });
  eq(calls.fetch, 2, "凭证明确拒收: 下一轮允许正常重试");
  eq(bodies[1]?.input?.type, "review", "凭证明确拒收: 下一轮仍发送 review");
  ok(adapter.reportedToolCalls.has("tool-credential-retry"), "凭证明确拒收: 后续成功后正常提交");
}

for (const status of [429, 500]) {
  const tool = { name: "read_file", description: "读文件", inputSchema: { type: "object" } };
  const { adapter, calls } = await makeAdapter([], {
    runtime: { maxRetries: 2, fallbackModel: "m2" },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      return jsonResponse("upstream unavailable", status);
    },
  });
  adapter.pendingToolCalls.set("tool-fallback-no-replay", { name: tool.name, tool });
  const options = {
    ...OPTIONS,
    sessionId: `s-tool-fallback-no-replay-${status}`,
    tools: [tool],
    messages: [
      { role: "user", content: "读取文件" },
      { role: "tool", toolCallId: "tool-fallback-no-replay", content: "文件内容" },
    ],
  };
  let err = null;
  try { await drain(adapter, options); } catch (error) { err = error; }
  eq(err?.code, status === 429 ? "RATE_LIMIT" : "SERVER", `工具回灌 ${status} + fallback: 保留上游错误码`);
  eq(calls.fetch, 1, `工具回灌 ${status} + fallback: 不得跨模型重放非幂等 review`);
  ok(adapter.pendingToolCalls.has("tool-fallback-no-replay"), `工具回灌 ${status} + fallback: 保留 pending`);
  ok(!adapter.reportedToolCalls.has("tool-fallback-no-replay"), `工具回灌 ${status} + fallback: 不得标记已回传`);
  eq(adapter.uncertainToolResults.has("tool-fallback-no-replay"), status === 500,
    `工具回灌 ${status} + fallback: 仅 5xx 属于不确定交付`);
}

// ---- 找不到 pending 工具对象时按普通请求处理，不得误标记已回传 ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"继续处理"}\n\ndata: [DONE]\n\n'),
  ]);
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s-tool-result-orphan",
    messages: [
      { role: "user", content: "继续" },
      { role: "tool", toolCallId: "orphan-call", content: "遗留结果" },
    ],
  });
  eq(calls.lastBody?.input?.type, "start", "无 pending 工具对象时应退回 start");
  ok(!adapter.reportedToolCalls.has("orphan-call"), "普通回退请求不得误标记工具结果已回传");
}

// ---- DSH_HOME 附件目录由 service 注入，图片从该目录读取 ----
{
  const attachmentsDir = join(work, "custom-attachments");
  const objectDir = join(attachmentsDir, "v1", "objects", "ab");
  mkdirSync(objectDir, { recursive: true });
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=",
    "base64"
  );
  writeFileSync(join(objectDir, "abcd1234"), pngBytes);
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"收到图片"}\n\ndata: [DONE]\n\n'),
  ], { runtime: { enableImages: true }, attachmentsDir });
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s-dsh-home-attachment",
    messages: [{
      role: "user",
      content: [{
        type: "image",
        attachment: { attachmentId: "sha256:abcd1234", mediaType: "image/png", name: "image.png" },
      }],
    }],
  });
  eq(calls.lastBody?.input?.files?.[0]?.name, "image.png", "应从注入的附件目录读取图片");
  eq(calls.lastBody?.input?.files?.[0]?.bytes, pngBytes.toString("base64"), "图片内容应来自 DSH_HOME");
}

// ---- offloaded 图片：逐图占位，可解析只读路径，且不读取附件 ----
{
  const dshLlmStub = await import(pathToFileURL(join(stubDir, "index.js")).href);
  const refs = [
    {
      attachmentId: "sha256:aaaa1111",
      name: "diagram.png",
      mediaType: "image/png",
      width: 640,
      height: 480,
    },
    {
      attachmentId: "sha256:bbbb2222",
      name: "photo.jpg",
      mediaType: "image/jpeg",
      width: 800,
      height: 600,
    },
  ];
  let hostPathReads = 0;
  let attachmentReads = 0;
  const mappedHostPaths = [];
  const attachments = {
    imageHostPath(ref) {
      hostPathReads += 1;
      return ref.attachmentId === refs[0].attachmentId ? "/host/diagram.png" : undefined;
    },
    read() {
      attachmentReads += 1;
      throw new Error("offloaded 图片不得读取附件");
    },
  };
  const imageAccessResolver = (ref) => dshLlmStub.resolveImageAttachmentAccess(
    attachments,
    (hostPath) => {
      mappedHostPaths.push(hostPath);
      return "/mnt/dsh/objects/diagram.png";
    },
    ref,
  );
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"已看到两张图片占位"}\n\ndata: [DONE]\n\n'),
  ], {
    runtime: { enableImages: true },
    attachmentsDir: join(work, "must-not-read-attachments"),
    imageAccessResolver,
  });
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: "比较这两张图" },
      { type: "image", offloaded: true, attachment: refs[0] },
      { type: "image", offloaded: true, attachment: refs[1] },
    ],
  }];
  await drain(adapter, { ...OPTIONS, sessionId: "s-offloaded-images", messages });

  const prompt = JSON.parse(calls.lastBody?.input?.input ?? "null")?.prompt?.[0]?.text;
  const firstAt = prompt?.indexOf("diagram.png") ?? -1;
  const secondAt = prompt?.indexOf("photo.jpg") ?? -1;
  ok(firstAt >= 0 && secondAt > firstAt, "offloaded 图片: 两个占位按原顺序逐图出现");
  ok(prompt?.includes(refs[0].attachmentId) && prompt?.includes(refs[1].attachmentId), "offloaded 图片: 每个占位都包含 attachmentId");
  ok(prompt?.includes("/mnt/dsh/objects/diagram.png") && prompt?.includes("read-only"), "offloaded 图片: 可用附件显示只读路径");
  ok(prompt?.includes("No local normalized image path is available"), "offloaded 图片: 不可用附件显示无路径提示");
  eq(calls.lastBody?.input?.files, [], "offloaded 图片: 不得上传图片文件");
  eq(hostPathReads, 2, "offloaded 图片: 每个引用各解析一次访问路径");
  eq(mappedHostPaths, ["/host/diagram.png"], "offloaded 图片: 无 hostPath 时不请求执行世界映射");
  eq(attachmentReads, 0, "offloaded 图片: 不得读取附件内容");
  ok(!JSON.stringify(calls.lastBody).includes("读取附件失败"), "offloaded 图片: 不得进入附件读取失败分支");
  eq(messages[0].content[1].type, "image", "offloaded 图片: 投影不得修改原始消息");
}

// ---- apply：图片访问解析器使用 attachments/fs，异常逐图降级为 undefined ----
{
  const mod = await import(pathToFileURL(join(work, "index.js")).href);
  let registeredAdapter = null;
  let failHostPath = false;
  let hostPathReads = 0;
  let attachmentReads = 0;
  const ref = {
    attachmentId: "sha256:cccc3333",
    name: "apply.png",
    mediaType: "image/png",
    width: 320,
    height: 240,
  };
  const services = {};
  const attachments = {
    imageHostPath() {
      hostPathReads += 1;
      if (failHostPath) throw new Error("broken attachment ref");
      return "/host/apply.png";
    },
    read() {
      attachmentReads += 1;
      throw new Error("不得读取附件");
    },
  };
  const dispose = () => {};
  mod.apply({
    get(name) { return services[name]; },
    llm: {
      registerAdapter(_providers, adapter) { registeredAdapter = adapter; return dispose; },
      registerConfigurableProviders() { return dispose; },
      registerModelDiscovery() { return dispose; },
    },
    effect(fn) { fn(); },
    logger: { info() {}, warn() {} },
  }, { dshHome: join(work, "apply-image-home") });

  eq(mod.inject, ["llm"], "apply: 不得强制注入 attachments/fs");
  eq(registeredAdapter?.options?.imageAccessResolver?.(ref), undefined, "apply: 可选服务尚未挂载时必须返回 undefined");
  services.attachments = attachments;
  eq(registeredAdapter?.options?.imageAccessResolver?.(ref), undefined, "apply: fs 尚未挂载时不得读取附件或猜测路径");
  services.fs = { processPathFromHostPath(hostPath) { return `/tool${hostPath}`; } };
  eq(registeredAdapter?.options?.imageAccessResolver?.(ref), { readonlyPath: "/tool/host/apply.png" },
    "apply: 可选服务晚于插件挂载后仍应桥接 hostPath 与执行世界只读路径");
  failHostPath = true;
  eq(registeredAdapter?.options?.imageAccessResolver?.(ref), undefined, "apply: 附件解析异常时返回 undefined");
  eq(hostPathReads, 2, "apply: 每次图片访问按引用实时解析");
  eq(attachmentReads, 0, "apply: 路径解析不得读取附件内容");
}

// ---- 工具结果延迟提交：只有完整消费有效结果后才提交 ----
function installPendingToolResults(adapter, callIds) {
  const tools = callIds.map((callId) => ({
    name: `tool_${callId}`,
    description: "测试工具",
    inputSchema: { type: "object" },
  }));
  callIds.forEach((callId, index) => {
    adapter.pendingToolCalls.set(callId, { name: tools[index].name, tool: tools[index] });
  });
  return {
    ...OPTIONS,
    tools,
    messages: [
      { role: "user", content: "执行工具" },
      ...callIds.map((toolCallId, index) => ({ role: "tool", toolCallId, content: `结果 ${index + 1}` })),
    ],
  };
}

async function collectIterator(iterator) {
  const chunks = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) return chunks;
    chunks.push(next.value);
  }
}

function openSseController(body) {
  let controller;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(value) {
      controller = value;
      if (body) controller.enqueue(new TextEncoder().encode(body));
    },
    cancel() {
      cancelled = true;
    },
  }), { headers: { "content-type": "text/event-stream" } });
  return { response, close: () => controller.close(), error: (error) => controller.error(error), cancelled: () => cancelled };
}

{
  const stream = openSseController('data: {"content":"普通 SSE 已返回"}\n\n');
  const { adapter } = await makeAdapter([], { upstreamFetch: async () => stream.response });
  const options = installPendingToolResults(adapter, ["sse-call"]);
  const iterator = adapter.stream({ ...options, sessionId: "s-tool-sse-delayed" })[Symbol.asyncIterator]();
  const first = await iterator.next();
  eq(first.value?.type, "text-delta", "普通 SSE: 正文可实时发出");
  ok(adapter.pendingToolCalls.has("sse-call"), "普通 SSE: 正文 yield 时尚未提交工具结果");
  ok(!adapter.reportedToolCalls.has("sse-call"), "普通 SSE: 正文 yield 时不得标记已回传");
  stream.close();
  const rest = await collectIterator(iterator);
  eq(rest.at(-1)?.reason?.kind, "stop", "普通 SSE: 完整消费后 stop");
  ok(!adapter.pendingToolCalls.has("sse-call"), "普通 SSE: 完整消费后删除 pending");
  ok(adapter.reportedToolCalls.has("sse-call"), "普通 SSE: 完整消费后标记已回传");
}

{
  const stream = openSseController('data: {"content":"消费者提前结束"}\n\n');
  const { adapter } = await makeAdapter([], { upstreamFetch: async () => stream.response });
  const options = installPendingToolResults(adapter, ["early-return-call"]);
  for await (const _chunk of adapter.stream({ ...options, sessionId: "s-tool-early-return" })) {
    break;
  }
  ok(stream.cancelled(), "消费者提前结束: 应取消底层流");
  ok(!adapter.pendingToolCalls.has("early-return-call"), "消费者提前结束: 已收到有效输出，确认 review 接收");
  ok(adapter.reportedToolCalls.has("early-return-call"), "消费者提前结束: 不得重放已确认的 review");
}

{
  const outcome = { code: 0, data: { action: "completion", taskCompletion: "非流式已返回" } };
  const { adapter } = await makeAdapter([() => jsonResponse(outcome)]);
  const options = installPendingToolResults(adapter, ["nonstream-call"]);
  const iterator = adapter.stream({ ...options, sessionId: "s-tool-nonstream-delayed" })[Symbol.asyncIterator]();
  const first = await iterator.next();
  eq(first.value?.type, "text-delta", "非流式: 正文 yield 前不得提交");
  ok(adapter.pendingToolCalls.has("nonstream-call"), "非流式: 正文 yield 时保留 pending");
  ok(!adapter.reportedToolCalls.has("nonstream-call"), "非流式: 正文 yield 时不标记已回传");
  const rest = await collectIterator(iterator);
  eq(rest.at(-1)?.reason?.kind, "stop", "非流式: 完整消费后 stop");
  ok(adapter.reportedToolCalls.has("nonstream-call"), "非流式: 完整消费后提交回传标记");
}

{
  const outcome = {
    code: 0,
    data: { action: "review", tool: { type: "mcp", name: "tool_nonstream-tool-call", args: { path: "src/index.js" } } },
  };
  const { adapter } = await makeAdapter([() => jsonResponse(outcome)]);
  const options = installPendingToolResults(adapter, ["nonstream-tool-call"]);
  const iterator = adapter.stream({ ...options, sessionId: "s-tool-nonstream-tool-delayed" })[Symbol.asyncIterator]();
  const first = await iterator.next();
  eq(first.value?.type, "tool-call-delta", "非流式工具: 工具调用可实时发出");
  ok(adapter.pendingToolCalls.has("nonstream-tool-call"), "非流式工具: 工具 yield 时保留 pending");
  ok(!adapter.reportedToolCalls.has("nonstream-tool-call"), "非流式工具: 工具 yield 时不标记已回传");
  const rest = await collectIterator(iterator);
  eq(rest.at(-1)?.reason?.kind, "tool-calls", "非流式工具: 完整消费后 finish tool-calls");
  ok(adapter.reportedToolCalls.has("nonstream-tool-call"), "非流式工具: 完整消费后提交回传标记");
}

{
  const stream = openSseController('data: {"content":"401 续期后已返回"}\n\n');
  const proxyMode = "http://refresh-proxy.example:8080";
  const { adapter, calls, runtime } = await makeAdapter([], {
    runtime: { proxy: proxyMode },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      return state.fetch === 1 ? jsonResponse("unauthorized", 401) : stream.response;
    },
  });
  const prepared = await adapter.prepareCall("orcaterm", "m1");
  runtime.proxy = "http://new-proxy.example:8080";
  const options = installPendingToolResults(adapter, ["401-call"]);
  const iterator = prepared.stream({ ...options, sessionId: "s-tool-401-delayed" })[Symbol.asyncIterator]();
  const first = await iterator.next();
  eq(first.value?.text, "401 续期后已返回", "401 续期: 重发 SSE 正文实时发出");
  eq(calls.fetch, 2, "401 续期: 恰好重发一次");
  eq(calls.refresh, 1, "401 续期: 恰好刷新一次");
  eq(calls.proxyModes, [proxyMode, proxyMode], "401 续期: 初次请求与重发均绑定同一代理模式");
  eq(calls.credentialOptions, [{ proxyMode }], "401 续期: 获取凭证绑定 prepareCall 时的代理");
  eq(calls.refreshOptions, [{ proxyMode }], "401 续期: 凭证刷新绑定 prepareCall 时的代理");
  ok(adapter.pendingToolCalls.has("401-call"), "401 续期: 重发正文 yield 时保留 pending");
  stream.close();
  await collectIterator(iterator);
  ok(adapter.reportedToolCalls.has("401-call"), "401 续期: 完整消费后才提交");
  ok(!adapter.uncertainToolResults.has("401-call"), "401 明确拒收: 续期成功后不得误标 uncertain");
}

{
  const { adapter, calls } = await makeAdapter([() => sseResponse("data: [DONE]\n\n")]);
  const options = installPendingToolResults(adapter, ["empty-retry-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-empty-no-retry" });
  eq(calls.fetch, 1, "工具回灌空流: 不得自动重发");
  eq(calls.refresh, 0, "工具回灌空流: 不得自动续期");
  eq(chunks.at(-1)?.reason?.failure?.code, "EMPTY_RESPONSE", "工具回灌空流: 明确报告空响应");
  ok(adapter.pendingToolCalls.has("empty-retry-call"), "工具回灌空流: 保留 pending 供宿主重试");
  ok(!adapter.reportedToolCalls.has("empty-retry-call"), "工具回灌空流: 不得标记已回传");
}

{
  const outcome = { code: 0, data: { action: "completion", taskCompletion: "凭证续期后非流式已返回" } };
  const { adapter, calls } = await makeAdapter([
    () => jsonResponse(CRED_ERROR_BODY),
    () => jsonResponse(outcome),
  ]);
  const options = installPendingToolResults(adapter, ["credential-json-call"]);
  const iterator = adapter.stream({ ...options, sessionId: "s-tool-credential-json-delayed" })[Symbol.asyncIterator]();
  const first = await iterator.next();
  eq(first.value?.text, "凭证续期后非流式已返回", "JSON 凭证续期: 重发非流式正文实时发出");
  eq(calls.fetch, 2, "JSON 凭证续期: 恰好重发一次");
  eq(calls.refresh, 1, "JSON 凭证续期: 恰好刷新一次");
  ok(adapter.pendingToolCalls.has("credential-json-call"), "JSON 凭证续期: 正文 yield 时保留 pending");
  await collectIterator(iterator);
  ok(adapter.reportedToolCalls.has("credential-json-call"), "JSON 凭证续期: 非流式完整消费后才提交");
}

{
  const { adapter, calls } = await makeAdapter([() => sseResponse("data: [DONE]\n\n")]);
  const options = installPendingToolResults(adapter, ["empty-nonstream-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-empty-nonstream-no-retry" });
  eq(calls.fetch, 1, "工具回灌空流不得为切换非流式而重发");
  eq(chunks.at(-1)?.reason?.failure?.code, "EMPTY_RESPONSE", "工具回灌空流仍报告空响应");
  ok(adapter.pendingToolCalls.has("empty-nonstream-call"), "空流后保留 pending");
  ok(!adapter.reportedToolCalls.has("empty-nonstream-call"), "空流后不得标记已回传");
}

// ---- 失败、中止、断流、解析失败与空流均不得提交工具结果 ----
{
  const stream = openSseController('data: {"content":"部分正文"}\n\n');
  const { adapter } = await makeAdapter([], { upstreamFetch: async () => stream.response });
  const options = installPendingToolResults(adapter, ["disconnect-call"]);
  const iterator = adapter.stream({ ...options, sessionId: "s-tool-disconnect" })[Symbol.asyncIterator]();
  await iterator.next();
  stream.error(new TypeError("connection reset"));
  let err = null;
  try { await collectIterator(iterator); } catch (error) { err = error; }
  eq(err?.code, "TRANSPORT", "部分正文后断流: 映射 TRANSPORT");
  eq(err?.failure?.code, "TRANSPORT", "部分正文后断流: failure.code");
  ok(!adapter.pendingToolCalls.has("disconnect-call"), "部分正文后断流: 有效输出已证明 review 接收");
  ok(adapter.reportedToolCalls.has("disconnect-call"), "部分正文后断流: 不得重放已确认的 review");
}

{
  const stream = openSseController('data: {"content":"中止前正文"}\n\n');
  const { adapter } = await makeAdapter([], { upstreamFetch: async () => stream.response });
  const options = installPendingToolResults(adapter, ["abort-call"]);
  const controller = new AbortController();
  const iterator = adapter.stream({ ...options, sessionId: "s-tool-abort", signal: controller.signal })[Symbol.asyncIterator]();
  await iterator.next();
  controller.abort();
  const rest = await collectIterator(iterator);
  eq(rest.at(-1)?.reason?.kind, "aborted", "工具回灌中止: 以 aborted 收尾");
  ok(stream.cancelled(), "工具回灌中止: 取消底层流");
  ok(!adapter.pendingToolCalls.has("abort-call"), "工具回灌中止: 中止前有效输出已证明 review 接收");
  ok(adapter.reportedToolCalls.has("abort-call"), "工具回灌中止: 不得重放已确认的 review");
}

{
  const malformed = 'data: {"content":"有效前缀"}\n\ndata: not-json\n\ndata: [DONE]\n\n';
  const { adapter } = await makeAdapter([() => sseResponse(malformed)]);
  const options = installPendingToolResults(adapter, ["malformed-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-malformed" });
  eq(chunks.at(-1)?.reason?.failure?.code, "MALFORMED_RESPONSE", "有效前缀后出现坏帧: 必须判 MALFORMED_RESPONSE");
  ok(adapter.pendingToolCalls.has("malformed-call"), "坏帧中断: 未产出有效输出，保留 pending");
  ok(adapter.uncertainToolResults.has("malformed-call"), "坏帧中断: 已发出但无法确认，禁止重放");
  ok(!adapter.reportedToolCalls.has("malformed-call"), "坏帧中断: 不确定交付不得伪报已确认");
}

{
  const { adapter, calls } = await makeAdapter([() => sseResponse("")]);
  const options = installPendingToolResults(adapter, ["empty-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-empty" });
  eq(chunks.at(-1)?.reason?.failure?.code, "EMPTY_RESPONSE", "工具回灌空流: 最终 EMPTY_RESPONSE");
  eq(calls.fetch, 1, "工具回灌空流: 不得自动重发");
  eq(calls.refresh, 0, "工具回灌空流: 不得自动续期");
  ok(adapter.pendingToolCalls.has("empty-call"), "工具回灌空流: 保留 pending");
  ok(!adapter.reportedToolCalls.has("empty-call"), "两次空流: 不得标记已回传");
}

{
  const { adapter } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: "" } }),
  ]);
  const options = installPendingToolResults(adapter, ["empty-envelope-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-empty-envelope" });
  eq(chunks.at(-1)?.reason?.failure?.code, "EMPTY_RESPONSE", "空非流式信封: EMPTY_RESPONSE");
  ok(adapter.pendingToolCalls.has("empty-envelope-call"), "空非流式信封: 保留 pending");
  ok(!adapter.reportedToolCalls.has("empty-envelope-call"), "空非流式信封: 不得标记已回传");
}

// ---- 多工具结果：合并为单次 review，payload 完整、一次提交且 callId 去重 ----
{
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return sseResponse('data: {"content":"并行结果已收到"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["parallel-a", "parallel-b"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-parallel" });
  eq(calls.fetch, 1, "多工具结果: 只发起一次上游请求，不抛错");
  eq(bodies[0]?.input?.type, "review", "多工具结果: 仍使用 review 回灌");
  eq(bodies[0]?.input?.tool?.name, "tool_parallel-a", "多工具结果: 用第一个可匹配的 pending 工具对象");
  eq(bodies[0]?.input?.toolResult, "结果 1\n\n结果 2", "多工具结果: 文本以空行合并且不加工具前缀");
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "并行结果已收到"), "多工具结果: 正文正常输出");
  ok(adapter.reportedToolCalls.has("parallel-a") && adapter.reportedToolCalls.has("parallel-b"), "多工具结果: 两个 callId 一次性标记已回传");
  ok(!adapter.pendingToolCalls.has("parallel-a") && !adapter.pendingToolCalls.has("parallel-b"), "多工具结果: 两个 pending 都被消费");
  eq(adapter.inFlightToolResults.size, 0, "多工具结果: 流结束后租约全部释放");
}

{
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? sseResponse('data: {"content":"第一次"}\n\ndata: [DONE]\n\n')
        : sseResponse('data: {"content":"第二次"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["dedup-a", "dedup-b"]);
  await drain(adapter, { ...options, sessionId: "s-tool-parallel-dedup-1" });
  await drain(adapter, { ...options, sessionId: "s-tool-parallel-dedup-2" });
  eq(calls.fetch, 2, "多工具去重: 重复调用各发一次请求");
  eq(bodies[0]?.input?.type, "review", "多工具去重: 首次为 review");
  eq(bodies[1]?.input?.type, "start", "多工具去重: 已回传后第二次退化为普通请求");
  eq(bodies[1]?.input?.toolResult, undefined, "多工具去重: 第二次不得重复携带工具结果");
  eq(bodies[0]?.input?.toolResult, "结果 1\n\n结果 2", "多工具去重: 首次 payload 不因重复调用改变");
}

{
  const bodies = [];
  const tools = ["err-a", "ok-b"].map((id) => ({ name: `tool_${id}`, description: "测试工具", inputSchema: { type: "object" } }));
  const { adapter } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return sseResponse('data: {"content":"已知悉"}\n\ndata: [DONE]\n\n');
    },
  });
  adapter.pendingToolCalls.set("err-a", { name: "tool_err-a", tool: tools[0] });
  adapter.pendingToolCalls.set("ok-b", { name: "tool_ok-b", tool: tools[1] });
  const options = {
    ...OPTIONS,
    sessionId: "s-tool-parallel-error",
    tools,
    messages: [
      { role: "user", content: "执行工具" },
      { role: "tool", toolCallId: "err-a", content: "boom", isError: true },
      { role: "tool", toolCallId: "ok-b", content: "fine" },
    ],
  };
  await drain(adapter, options);
  eq(bodies[0]?.input?.toolResult, "[执行失败] boom\n\nfine", "多工具结果: 错误条目标注、成功条目原样");
  ok(adapter.reportedToolCalls.has("err-a") && adapter.reportedToolCalls.has("ok-b"), "多工具结果: 含错误条目也一次性提交");
}

{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"继续处理"}\n\ndata: [DONE]\n\n'),
  ]);
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s-tool-parallel-orphan",
    messages: [
      { role: "user", content: "继续" },
      { role: "tool", toolCallId: "orphan-a", content: "遗留 a" },
      { role: "tool", toolCallId: "orphan-b", content: "遗留 b" },
    ],
  });
  eq(calls.lastBody?.input?.type, "start", "多工具结果无 pending: 保持普通请求兜底");
  ok(!adapter.reportedToolCalls.has("orphan-a") && !adapter.reportedToolCalls.has("orphan-b"), "多工具结果无 pending: 不得误标记已回传");
}

// ---- reserveToolResult：批量登记、并发防重与 aux 短路 ----
{
  const { adapter } = await makeAdapter([]);
  const mk = (id) => ({ name: `tool_${id}`, description: "测试工具", inputSchema: { type: "object" } });
  adapter.pendingToolCalls.set("r1", { name: "tool_r1", tool: mk("r1") });
  adapter.pendingToolCalls.set("r2", { name: "tool_r2", tool: mk("r2") });
  adapter.reportedToolCalls.add("r2");
  const messages = [
    { role: "user", content: "执行工具" },
    { role: "tool", toolCallId: "r1", content: "a" },
    { role: "tool", toolCallId: "r2", content: "b" },
  ];

  const release = adapter.reserveToolResult({ messages });
  ok(adapter.inFlightToolResults.has("r1"), "reserve: 未回传且可匹配的结果建立租约");
  ok(!adapter.inFlightToolResults.has("r2"), "reserve: 已回传的结果不再登记");
  let duplicate = null;
  try { adapter.reserveToolResult({ messages }); } catch (error) { duplicate = error; }
  eq(duplicate?.code, "INVALID_REQUEST", "reserve: 同一 callId 重复登记仍拒绝");
  release();
  ok(!adapter.inFlightToolResults.has("r1"), "reserve: release 一次性清理本轮全部租约");

  const aux = adapter.reserveToolResult({ purpose: "session-title", messages });
  ok(!adapter.inFlightToolResults.has("r1"), "reserve: session-title 短路，不登记租约");
  aux();

  const none = adapter.reserveToolResult({ messages: [{ role: "tool", toolCallId: "missing", content: "z" }] });
  ok(!adapter.inFlightToolResults.has("missing"), "reserve: 无可登记对象时返回空操作");
  none();
}

// ---- reserveToolResult：部分登记回滚、同批重复去重与并发重入的区分 ----
{
  const { adapter } = await makeAdapter([]);
  const mk = (id) => ({ name: `tool_${id}`, description: "测试工具", inputSchema: { type: "object" } });
  const batch = (ids) => [
    { role: "user", content: "执行工具" },
    ...ids.map((id, index) => ({ role: "tool", toolCallId: id, content: `结果 ${index + 1}` })),
  ];
  const install = (...ids) => ids.forEach((id) => adapter.pendingToolCalls.set(id, { name: `tool_${id}`, tool: mk(id) }));

  // P1-a：先占用 x2 不释放，再登记 [x1,x2] 抛错时必须回滚 x1，不能留下 x1。
  install("x1", "x2");
  const holdX2 = adapter.reserveToolResult({ messages: batch(["x2"]) });
  let conflict = null;
  try { adapter.reserveToolResult({ messages: batch(["x1", "x2"]) }); } catch (error) { conflict = error; }
  eq(conflict?.code, "INVALID_REQUEST", "reserve 回滚: 批量登记撞并发冲突仍抛 INVALID_REQUEST");
  eq([...adapter.inFlightToolResults], ["x2"], "reserve 回滚: 抛错后 inFlight 回到调用前状态（只保留 x2）");
  eq([...adapter.reportedToolCalls], [], "reserve 回滚: 抛错后 reportedToolCalls 不残留");
  let stillHeld = null;
  try { adapter.reserveToolResult({ messages: batch(["x2"]) }); } catch (error) { stillHeld = error; }
  eq(stillHeld?.code, "INVALID_REQUEST", "reserve 回滚: 仍被占用的 x2 继续拒绝");
  holdX2();
  const releaseX1 = adapter.reserveToolResult({ messages: batch(["x1"]) });
  ok(adapter.inFlightToolResults.has("x1"), "reserve 回滚: 冲突后 x1 可正常登记（未被永久毒化）");
  releaseX1();
  ok(!adapter.inFlightToolResults.has("x1"), "reserve 回滚: x1 release 后清空");
  ok(adapter.pendingToolCalls.has("x1"), "reserve 回滚: 登记失败不消费 pendingToolCalls");

  // P1-b：同批尾部重复携带同一 callId → 去重跳过、只登记一次、不抛错。
  install("d1");
  const releaseDup = adapter.reserveToolResult({ messages: batch(["d1", "d1"]) });
  ok(adapter.inFlightToolResults.has("d1"), "reserve 去重: 同批重复 d1 仍建立租约");
  eq(adapter.inFlightToolResults.size, 1, "reserve 去重: 同批重复只登记一次");
  ok(!adapter.reportedToolCalls.has("d1"), "reserve 去重: 登记阶段不得写 reportedToolCalls");
  releaseDup();
  eq([...adapter.inFlightToolResults], [], "reserve 去重: release 后清空");
  ok(adapter.pendingToolCalls.has("d1"), "reserve 去重: release 不消费 pendingToolCalls");

  // P1-c：真正的并发重入（非本批重复）必须拒绝，且 reported/inFlight 都不残留。
  install("c1");
  const holdC1 = adapter.reserveToolResult({ messages: batch(["c1"]) });
  let reentry = null;
  try { adapter.reserveToolResult({ messages: batch(["c1"]) }); } catch (error) { reentry = error; }
  eq(reentry?.code, "INVALID_REQUEST", "reserve 并发: 单条重入仍拒绝");
  eq([...adapter.inFlightToolResults], ["c1"], "reserve 并发: inFlight 只剩既有租约");
  eq([...adapter.reportedToolCalls], [], "reserve 并发: reportedToolCalls 不残留");
  holdC1();
  eq([...adapter.inFlightToolResults], [], "reserve 并发: 既有租约 release 后清空");
}

// ---- SSE 空闲超时、总超时与空流续期 fetch 超时 ----
{
  const stream = openSseController("");
  const { adapter } = await makeAdapter([], {
    // 空闲预算已是独立配置（streamIdleTimeoutMs），不再复用 connectTimeoutMs。
    runtime: { connectTimeoutMs: 5000, streamIdleTimeoutMs: 50 },
    upstreamFetch: async () => stream.response,
  });
  const options = installPendingToolResults(adapter, ["idle-timeout-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-idle-timeout" });
  eq(chunks.at(-1)?.reason?.failure?.code, "TIMEOUT", "SSE 空闲超时: 映射 TIMEOUT");
  ok(String(chunks.at(-1)?.reason?.failure?.message).includes("空闲"), "SSE 空闲超时: 消息说明空闲预算");
  ok(stream.cancelled(), "SSE 空闲超时: 必须 cancel reader");
  ok(adapter.pendingToolCalls.has("idle-timeout-call"), "SSE 空闲超时: 保留 pending");
}

{
  let keepalive = null;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      keepalive = setInterval(() => {
        try { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")); } catch {}
      }, 10);
    },
    cancel() {
      cancelled = true;
      clearInterval(keepalive);
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter } = await makeAdapter([], {
    // 软预算 90ms 到点后按活动续期（每次 +45ms），续到硬顶 180ms 才真正终止。
    runtime: { connectTimeoutMs: 40, streamTotalTimeoutMs: 90, streamHardTimeoutMs: 180 },
    upstreamFetch: async () => response,
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-stream-total-timeout" });
  eq(chunks.at(-1)?.reason?.failure?.code, "TIMEOUT", "持续 keepalive: 硬顶耗尽仍映射 TIMEOUT");
  ok(String(chunks.at(-1)?.reason?.failure?.message).includes("硬顶"), "持续 keepalive: 软预算按活动续期，最终由硬顶而非软预算到点终止");
  ok(String(chunks.at(-1)?.reason?.failure?.message).includes("180ms"), "持续 keepalive: 硬顶取配置的 streamHardTimeoutMs");
  ok(cancelled, "持续 keepalive: 硬顶超时必须 cancel reader");
}

for (const [configuredTotal, expectedTotal] of [[500, 200], [45, 45]]) {
  let keepalive = null;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      keepalive = setInterval(() => {
        try { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")); } catch {}
      }, 10);
    },
    cancel() {
      cancelled = true;
      clearInterval(keepalive);
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter, calls } = await makeAdapter([() => response], {
    runtime: { titleTimeoutMs: 50, streamTotalTimeoutMs: configuredTotal },
  });
  const chunks = await drain(adapter, {
    ...OPTIONS,
    sessionId: `s-title-stream-total-${configuredTotal}`,
    purpose: "session-title",
    system: "Return only the title.",
  });
  eq(chunks.at(-1)?.reason?.failure?.code, "TIMEOUT", "标题 SSE: 总超时仍映射 TIMEOUT");
  ok(String(chunks.at(-1)?.reason?.failure?.message).includes(`${expectedTotal}ms`), `标题 SSE: 总预算为 min(配置值, titleTimeoutMs × 4)，本例 ${expectedTotal}ms`);
  ok(cancelled, "标题 SSE: 总超时必须 cancel reader");
  eq(calls.fetch, 1, "标题 SSE: 总超时后不重试");
}

// ---- 软预算 + 活动续期 / 独立空闲预算 / 超时后重试与保留内容 ----
{
  // 软预算 90ms 到点，但流仍在活跃（每 10ms 有 keepalive 字节）：应续期继续读，直到上游正常收尾。
  let keepalive = null;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      keepalive = setInterval(() => {
        try { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")); } catch {}
      }, 10);
      setTimeout(() => {
        try {
          clearInterval(keepalive);
          controller.enqueue(new TextEncoder().encode('data: {"content":"长思考后的正文"}\n\ndata: [DONE]\n\n'));
          controller.close();
        } catch {}
      }, 260);
    },
    cancel() {
      cancelled = true;
      clearInterval(keepalive);
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 40, streamTotalTimeoutMs: 90 },
    upstreamFetch: async () => response,
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-stream-soft-renewal" });
  eq(chunks.at(-1)?.type, "finish", "软预算续期: 流正常收尾");
  eq(chunks.at(-1)?.reason?.kind, "stop", "软预算续期: 不因软预算到点被判超时");
  ok(!chunks.some((c) => c?.reason?.failure?.code === "TIMEOUT"), "软预算续期: 全程不出现 TIMEOUT");
  ok(chunks.some((c) => c.type === "text-delta" && String(c.text).includes("长思考后的正文")), "软预算续期: 续期后仍能收到正文");
  ok(!cancelled, "软预算续期: 正常收尾不应 cancel reader");
}

{
  // 空闲预算与 connectTimeoutMs 解耦：connectTimeoutMs 给到大值，空闲 60ms 就该判空闲超时。
  const started = Date.now();
  const stream = openSseController("");
  const { adapter } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 5000, streamIdleTimeoutMs: 60 },
    upstreamFetch: async () => stream.response,
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-stream-idle-decoupled" });
  const elapsed = Date.now() - started;
  eq(chunks.at(-1)?.reason?.failure?.code, "TIMEOUT", "空闲预算解耦: 映射 TIMEOUT");
  ok(String(chunks.at(-1)?.reason?.failure?.message).includes("空闲 60ms"), "空闲预算解耦: 消息说明空闲预算而非连接超时");
  ok(elapsed < 3000, `空闲预算解耦: 不等待 connectTimeoutMs（实测 ${elapsed}ms）`);
}

{
  // 首字节前超时（无产出、无副作用）：回到既有重试链重发一次，第二次拿到正文即正常收尾。
  const { adapter, calls } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 5000, streamIdleTimeoutMs: 40, maxRetries: 2 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      if (state.fetch === 1) {
        return new Response(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return sseResponse('data: {"content":"重试后的回答"}\n\ndata: [DONE]\n\n');
    },
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-stream-first-byte-retry" });
  eq(calls.fetch, 2, "首字节前超时: 自动重发一次请求");
  eq(chunks.at(-1)?.reason?.kind, "stop", "首字节前超时: 重试成功收口为 stop");
  ok(chunks.some((c) => c.type === "text-delta" && String(c.text).includes("重试后的回答")), "首字节前超时: 重试后拿到正文");
  ok(!chunks.some((c) => c?.reason?.failure?.code === "TIMEOUT"), "首字节前超时: 重试成功后不再整轮失败");
}

{
  // 已产出正文后超时：保留已产出内容、提示可继续，而不是整轮失败。
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"content":"已写一半的内容"}\n\n'));
    },
    cancel() {},
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter, calls } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 5000, streamIdleTimeoutMs: 60, maxRetries: 2 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      return response;
    },
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-stream-partial-keep" });
  const finish = chunks.at(-1);
  eq(finish?.type, "finish", "有产出超时: 正常发出 finish");
  eq(finish?.reason?.kind, "stop", "有产出超时: 终态为 stop 而非 error");
  eq(finish?.reason?.truncated, true, "有产出超时: 标记 truncated 供上层展示可继续");
  eq(finish?.reason?.timeout?.stage, "idle", "有产出超时: 诊断字段交代超时阶段为 idle");
  ok(chunks.some((c) => c.type === "text-delta" && String(c.text).includes("已写一半的内容")), "有产出超时: 已产出正文必须保留");
  ok(chunks.some((c) => c.type === "text-delta" && String(c.text).includes("已保留")), "有产出超时: 给出可继续的提示");
  eq(calls.fetch, 1, "有产出超时: 有产出不重放，避免重复计费与内容错乱");
}

{
  // 0 = 不限制：软预算与空闲都设 0 时，慢流也必须正常读完。
  const response = new Response(new ReadableStream({
    start(controller) {
      setTimeout(() => {
        try {
          controller.enqueue(new TextEncoder().encode('data: {"content":"慢流也读完了"}\n\ndata: [DONE]\n\n'));
          controller.close();
        } catch {}
      }, 150);
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 5000, streamTotalTimeoutMs: 0, streamIdleTimeoutMs: 0, streamHardTimeoutMs: 0 },
    upstreamFetch: async () => response,
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-stream-unlimited" });
  eq(chunks.at(-1)?.reason?.kind, "stop", "0=不限制: 不产生超时");
  ok(chunks.some((c) => c.type === "text-delta" && String(c.text).includes("慢流也读完了")), "0=不限制: 慢流内容完整读回");
}

{
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_SSE_BYTES + 1));
    },
    cancel() {
      cancelled = true;
    },
  }), { headers: { "content-type": "text/event-stream" } });
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      return response;
    },
  });
  let err = null;
  try { await drain(adapter, { ...OPTIONS, sessionId: "s-stream-byte-limit" }); } catch (error) { err = error; }
  eq(err?.code, "INVALID_RESPONSE", "SSE 总字节超限: 映射 INVALID_RESPONSE");
  ok(String(err?.message).includes("安全上限"), "SSE 总字节超限: 消息说明安全上限");
  ok(cancelled, "SSE 总字节超限: 必须主动 cancel reader");
  eq(calls.fetch, 1, "SSE 总字节超限: 不重发请求");
}

{
  let retrySignalAborted = false;
  const { adapter, calls } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 50 },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      if (state.fetch === 1) return sseResponse("data: [DONE]\n\n");
      return new Promise(() => {
        init.signal.addEventListener("abort", () => {
          retrySignalAborted = true;
        }, { once: true });
      });
    },
  });
  const options = installPendingToolResults(adapter, ["retry-fetch-timeout-call"]);
  const chunks = await drain(adapter, { ...options, sessionId: "s-tool-no-retry-fetch" });
  eq(chunks.at(-1)?.reason?.failure?.code, "EMPTY_RESPONSE", "工具回灌空流: 不得进入续期请求");
  ok(!retrySignalAborted, "工具回灌空流: 不得创建续期请求");
  eq(calls.fetch, 1, "工具回灌空流: 不发起第二次 fetch");
  ok(adapter.pendingToolCalls.has("retry-fetch-timeout-call"), "空流后保留 pending");
}

{
  let retrySignalAborted = false;
  const { adapter, calls } = await makeAdapter([], {
    runtime: { connectTimeoutMs: 50 },
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      if (state.fetch === 1) return sseResponse("data: [DONE]\n\n");
      return new Promise(() => {
        init.signal.addEventListener("abort", () => {
          retrySignalAborted = true;
        }, { once: true });
      });
    },
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-empty-refresh-timeout" });
  eq(chunks.at(-1)?.reason?.failure?.code, "TIMEOUT", "普通空流续期 fetch 超时: 保留 TIMEOUT");
  ok(retrySignalAborted, "普通空流续期 fetch 超时: 使用独立内部 signal");
  eq(calls.fetch, 2, "普通空流续期 fetch 超时: 不依赖外层 signal");
}

{
  const seenHeaders = [];
  const { adapter, calls } = await makeAdapter([], {
    acquireToken: async () => ({ cred: { mode: "console", cookie: "old-cookie", skey: "s" }, token: "", userId: "" }),
    forceRefreshToken: async () => ({ cred: { mode: "console", cookie: "new-cookie", skey: "s" }, token: "", userId: "" }),
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      seenHeaders.push(init.headers);
      return state.fetch === 1
        ? sseResponse("data: [DONE]\n\n")
        : sseResponse('data: {"content":"空流续期成功"}\n\ndata: [DONE]\n\n');
    },
  });
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-console-empty-refresh" });
  ok(chunks.some((c) => c.type === "text-delta" && c.text === "空流续期成功"), "console 空流: 无 Bearer token 也应允许续期重发");
  eq(seenHeaders[1]?.cookie, "new-cookie", "console 空流: 重发必须使用新 cookie");
  eq(seenHeaders[1]?.authorization, undefined, "console 空流: 不得伪造 Bearer token");
  eq(calls.fetch, 2, "console 空流: 初次请求与重发各一次");
  eq(calls.refresh, 1, "console 空流: 恰好续期一次");
}

// ---- fallback:true 是最终展示文本，不得二次解析成工具或信封 ----
{
  const fallbackText = '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="read_file">未闭合的工具样式文本';
  const { adapter } = await makeAdapter([
    () => sseResponse(`data: ${JSON.stringify({ content: fallbackText })}\n\ndata: [DONE]\n\n`),
  ]);
  const chunks = await drain(adapter, {
    ...OPTIONS,
    sessionId: "s-fallback-display",
    tools: [{ name: "read_file", description: "读文件", inputSchema: { type: "object" } }],
  });
  const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
  eq(text, fallbackText, "fallback:true: 原样展示，不得二次解析吞掉文本");
  ok(!chunks.some((chunk) => chunk.type === "tool-call-delta"), "fallback:true: 不得二次解析为工具调用");
  eq(chunks.at(-1)?.reason?.kind, "stop", "fallback:true: 按正常正文结束");
}

// ---- 同一 pending toolCallId 的并发回灌：第二次 fetch 前拒绝，首次完成后可再次调用 ----
{
  const toolCallId = "concurrent-tool-call";
  const firstStream = openSseController('data: {"content":"首个请求完成"}\n\n');
  let announceFirstFetch;
  const firstFetchStarted = new Promise((resolve) => { announceFirstFetch = resolve; });
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      if (state.fetch === 1) {
        announceFirstFetch();
        return firstStream.response;
      }
      return sseResponse('data: {"content":"再次调用成功"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, [toolCallId]);
  const firstPending = drain(adapter, { ...options, sessionId: "s-tool-concurrent-first" });
  await firstFetchStarted;

  let concurrentError = null;
  try {
    await drain(adapter, { ...options, sessionId: "s-tool-concurrent-second" });
  } catch (error) {
    concurrentError = error;
  }
  eq(concurrentError?.code, "INVALID_REQUEST", "并发回灌: 第二个流应返回 INVALID_REQUEST");
  eq(concurrentError?.failure?.code, "INVALID_REQUEST", "并发回灌: failure.code");
  eq(calls.fetch, 1, "并发回灌: 第二次调用不得发起 fetch");
  ok(adapter.inFlightToolResults.has(toolCallId), "并发回灌: 首个流仍持有租约");
  ok(adapter.pendingToolCalls.has(toolCallId), "并发回灌: 首次完成前保留 pending");
  ok(!adapter.reportedToolCalls.has(toolCallId), "并发回灌: 第二次拒绝不得误标记已回传");

  firstStream.close();
  const firstChunks = await firstPending;
  eq(firstChunks.at(-1)?.reason?.kind, "stop", "并发回灌: 首个流正常完成后 stop");
  ok(!adapter.inFlightToolResults.has(toolCallId), "并发回灌: 首个流完成后释放租约");
  ok(!adapter.pendingToolCalls.has(toolCallId), "并发回灌: 首个流完成后消费 pending");
  ok(adapter.reportedToolCalls.has(toolCallId), "并发回灌: 首个流完成后标记已回传");

  const nextChunks = await drain(adapter, { ...options, sessionId: "s-tool-concurrent-next" });
  eq(nextChunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), "再次调用成功", "并发回灌: 首次完成后同一 toolCallId 可再次正常调用");
  eq(nextChunks.at(-1)?.reason?.kind, "stop", "并发回灌: 再次调用正常收尾");
  eq(calls.fetch, 2, "并发回灌: 仅首个流与再次调用各发起一次 fetch");
  eq(bodies[0]?.input?.type, "review", "并发回灌: 首次请求使用 review");
  eq(bodies[1]?.input?.type, "start", "并发回灌: 已回传结果再次调用退化为普通请求");
}

// ---- CR-only / 混合行尾 SSE：[DONE] 在持续心跳与未关闭连接下立即终止并 cancel reader ----
{
  const cases = [
    ["CR-only", "CR 行尾", 'data: {"content":"CR 行尾"}\r\r', "data: [DONE]\r\r"],
    ["混合行尾", "混合行尾正文", 'data: {"content":"混合行尾正文"}\r\n\r\n', "data: [DONE]\r\n\n"],
  ];
  for (const [label, expectedText, contentFrame, doneFrame] of cases) {
    let controller;
    let cancelled = false;
    let heartbeatCount = 0;
    let heartbeatTimer;
    let announceHeartbeat;
    const heartbeatSeen = new Promise((resolve) => { announceHeartbeat = resolve; });
    const response = new Response(new ReadableStream({
      start(value) {
        controller = value;
        value.enqueue(new TextEncoder().encode(contentFrame));
        heartbeatTimer = setInterval(() => {
          heartbeatCount += 1;
          try { value.enqueue(new TextEncoder().encode(": keepalive\n\r")); } catch {}
          announceHeartbeat();
        }, 5);
      },
      cancel() {
        cancelled = true;
        clearInterval(heartbeatTimer);
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const { adapter, calls, records } = await makeAdapter([], {
      runtime: { connectTimeoutMs: 200 },
      upstreamFetch: async (_url, _init, state) => {
        state.fetch += 1;
        return response;
      },
    });
    const pending = drain(adapter, { ...OPTIONS, sessionId: `s-sse-${label}` });
    await heartbeatSeen;
    const doneAt = Date.now();
    controller.enqueue(new TextEncoder().encode(doneFrame));
    const chunks = await pending;
    const elapsed = Date.now() - doneAt;

    eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), expectedText, `${label}: 正文应完整解析`);
    eq(chunks.at(-1)?.type, "finish", `${label}: 以 finish 收尾`);
    eq(chunks.at(-1)?.reason?.kind, "stop", `${label}: [DONE] 应立即正常收尾`);
    ok(heartbeatCount > 0, `${label}: [DONE] 前确实持续收到心跳`);
    ok(elapsed < 600, `${label}: [DONE] 后不得等待空闲或总超时（实测 ${elapsed}ms）`);
    ok(cancelled, `${label}: [DONE] 后必须取消仍打开的 reader`);
    eq(calls.fetch, 1, `${label}: 终止后不得重发`);
    eq(calls.refresh, 0, `${label}: 终止后不得续期`);
    eq(records.at(-1)?.ok, true, `${label}: 完整正文应记为成功`);
  }
}

// ---- 纯空白非流式 completion 仍判空；SSE reasoning / completion 必须无损透传 ----
{
  const whitespace = " \t\r\n";
  const { adapter: emptyAdapter, records: emptyRecords } = await makeAdapter([
    () => jsonResponse({ code: 0, data: { action: "completion", taskCompletion: whitespace } }),
  ]);
  const emptyChunks = await drain(emptyAdapter, { ...OPTIONS, sessionId: "s-whitespace-nonstream-completion" });
  ok(!emptyChunks.some((chunk) => chunk.type === "text-delta" || chunk.type === "reasoning-delta"), "纯空白非流式 completion: 不得产出可见 delta");
  eq(emptyChunks.at(-1)?.reason?.kind, "error", "纯空白非流式 completion: 不得以成功状态收尾");
  eq(emptyChunks.at(-1)?.reason?.failure?.code, "EMPTY_RESPONSE", "纯空白非流式 completion: 应报告 EMPTY_RESPONSE");
  eq(emptyRecords.at(-1)?.ok, false, "纯空白非流式 completion: usage 不得记为成功");

  const { adapter: reasoningAdapter, calls: reasoningCalls, records: reasoningRecords } = await makeAdapter([
    () => sseResponse(`data: ${JSON.stringify({ reasoning: true, reasoningContent: whitespace })}\n\ndata: [DONE]\n\n`),
  ], { runtime: { showReasoning: true } });
  const reasoningChunks = await drain(reasoningAdapter, { ...OPTIONS, sessionId: "s-whitespace-sse-reasoning" });
  eq(reasoningChunks.filter((chunk) => chunk.type === "reasoning-delta").map((chunk) => chunk.text).join(""), whitespace, "纯空白 SSE reasoning: 原样转发，不得 trim");
  ok(!reasoningChunks.some((chunk) => chunk.type === "text-delta" || chunk.type === "tool-call-delta"), "纯空白 SSE reasoning: 不得产出正文或工具调用");
  eq(reasoningChunks.at(-1), { type: "finish", reason: { kind: "stop" } }, "纯空白 SSE reasoning: 已有输出，应正常收尾");
  eq(reasoningCalls.fetch, 1, "纯空白 SSE reasoning: 不得按空流重发");
  eq(reasoningRecords.at(-1)?.ok, true, "纯空白 SSE reasoning: usage 应记为成功");

  const { adapter, calls, records } = await makeAdapter([
    () => sseResponse(`data: ${JSON.stringify({ content: JSON.stringify({ action: "completion", taskCompletion: whitespace }) })}\n\ndata: [DONE]\n\n`),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-whitespace-sse-completion" });
  eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), whitespace, "纯空白 SSE completion: 原样转发，不得 trim");
  eq(chunks.at(-1), { type: "finish", reason: { kind: "stop" } }, "纯空白 SSE completion: 已有输出，应正常收尾");
  eq(calls.fetch, 1, "纯空白 SSE completion: 不得按空流重发");
  eq(records.length, 1, "纯空白 SSE completion: usage 恰好记录 1 次");
  eq(records.at(-1)?.ok, true, "纯空白 SSE completion: usage 应记为成功");
}

// ---- 非 SSE 正文阻塞：总超时映射 TIMEOUT，外部 AbortSignal 映射 ABORTED，均取消 reader ----
{
  const blockedJsonResponse = (onCancel) => new Response(new ReadableStream({
    start() {},
    cancel() {
      onCancel();
    },
  }), { headers: { "content-type": "application/json" } });

  let timeoutCancelled = false;
  const timeoutResponse = blockedJsonResponse(() => { timeoutCancelled = true; });
  const timeout = await makeAdapter([() => timeoutResponse], { runtime: { connectTimeoutMs: 50 } });
  let timeoutError = null;
  try {
    await drain(timeout.adapter, { ...OPTIONS, sessionId: "s-nonstream-body-timeout" });
  } catch (error) {
    timeoutError = error;
  }
  eq(timeoutError?.code, "TIMEOUT", "非 SSE 正文阻塞: 总超时应映射 TIMEOUT");
  eq(timeoutError?.failure?.code, "TIMEOUT", "非 SSE 正文阻塞: failure.code");
  eq(timeoutError?.cause?.name, "TimeoutError", "非 SSE 正文阻塞: 保留正文读取超时根因");
  ok(String(timeoutError?.message ?? "").includes("正文读取超时"), "非 SSE 正文阻塞: 错误应说明正文读取预算");
  ok(timeoutCancelled, "非 SSE 正文阻塞: 超时必须取消 reader");
  eq(timeout.calls.fetch, 1, "非 SSE 正文阻塞: 超时后不得重发");
  eq(timeout.calls.refresh, 0, "非 SSE 正文阻塞: 超时后不得续期");
  eq(timeout.records.length, 1, "非 SSE 正文阻塞: usage 恰好记录 1 次");
  eq(timeout.records.at(-1)?.ok, false, "非 SSE 正文阻塞: 超时记为失败");

  let abortCancelled = false;
  let announceFetch;
  const fetchStarted = new Promise((resolve) => { announceFetch = resolve; });
  const abortResponse = blockedJsonResponse(() => { abortCancelled = true; });
  const aborted = await makeAdapter([], {
    runtime: { connectTimeoutMs: 500 },
    upstreamFetch: async (_url, _init, state) => {
      state.fetch += 1;
      announceFetch();
      return abortResponse;
    },
  });
  const controller = new AbortController();
  const pending = drain(aborted.adapter, { ...OPTIONS, sessionId: "s-nonstream-body-abort", signal: controller.signal });
  await fetchStarted;
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  let abortError = null;
  try {
    await pending;
  } catch (error) {
    abortError = error;
  }
  eq(abortError?.code, "ABORTED", "非 SSE 正文阻塞: 外部中止应映射 ABORTED");
  eq(abortError?.failure?.code, "ABORTED", "非 SSE 正文阻塞: 中止 failure.code");
  eq(abortError?.cause?.name, "AbortError", "非 SSE 正文阻塞: 保留中止根因");
  ok(abortCancelled, "非 SSE 正文阻塞: 外部中止必须取消 reader");
  eq(aborted.calls.fetch, 1, "非 SSE 正文阻塞: 中止后不得重发");
  eq(aborted.calls.refresh, 0, "非 SSE 正文阻塞: 中止后不得续期");
  eq(aborted.records.length, 1, "非 SSE 正文阻塞: 中止 usage 恰好记录 1 次");
  eq(aborted.records.at(-1)?.ok, false, "非 SSE 正文阻塞: 中止记为失败");
}

// ---- 代理已转发请求后连接断开：禁止自动重试/fallback，保留 pending ----
{
  const proxyError = Object.assign(new TypeError("proxy socket closed"), { proxyRequestSent: true });
  const { adapter, calls, records } = await makeAdapter([() => { throw proxyError; }], {
    runtime: { maxRetries: 2, fallbackModel: "backup" },
  });
  const options = installPendingToolResults(adapter, ["proxy-sent-call"]);
  let err = null;
  try {
    await drain(adapter, { ...options, sessionId: "s-tool-proxy-sent" });
  } catch (error) {
    err = error;
  }
  eq(err?.code, "TRANSPORT", "代理已转发: 连接断开应映射 TRANSPORT");
  eq(err?.failure?.code, "TRANSPORT", "代理已转发: failure.code");
  ok(err?.cause === proxyError, "代理已转发: 应保留真实根因");
  ok(String(err?.message ?? "").includes("停止自动重试"), "代理已转发: 错误应说明为避免重复执行而停止重试");
  eq(calls.fetch, 1, "代理已转发: 不得按 maxRetries 或 fallback 自动重试");
  eq(calls.refresh, 0, "代理已转发: 不得自动续期");
  eq(calls.lastBody?.input?.type, "review", "代理已转发: 首次请求仍使用 review");
  ok(adapter.pendingToolCalls.has("proxy-sent-call"), "代理已转发: 必须保留 pending");
  ok(!adapter.reportedToolCalls.has("proxy-sent-call"), "代理已转发: 不得标记已回传");
  ok(!adapter.inFlightToolResults.has("proxy-sent-call"), "代理已转发: 失败后释放回灌租约");
  eq(records.length, 1, "代理已转发: usage 恰好记录 1 次");
  eq(records.at(-1)?.ok, false, "代理已转发: 记为失败");
}

// ---- contextTrimChars=0：超过默认阈值的历史仍原样进入请求体 ----
{
  const oldText = `最早历史：${"旧".repeat(200_000)}`;
  const recent = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `消息 ${index}`,
  }));
  const messages = [
    { role: "system", content: "系统指令" },
    { role: "user", content: oldText },
    ...recent,
  ];
  const expectedPrompt = [
    `用户：${oldText}`,
    ...recent.map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.content}`),
  ].join("\n\n");
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"未裁剪"}\n\ndata: [DONE]\n\n'),
  ], { runtime: { contextTrimChars: 0 } });
  await drain(adapter, { ...OPTIONS, sessionId: "s-context-trim-zero", messages });
  const requestEnvelope = JSON.parse(calls.lastBody?.input?.input ?? "null");
  const prompt = requestEnvelope?.prompt?.[0]?.text;
  eq(calls.lastBody?.input?.type, "start", "contextTrimChars=0: 仍使用普通 start 请求");
  ok(prompt === expectedPrompt, "contextTrimChars=0: 超长 messages 应原样进入 ACP 信封");
  ok(prompt?.includes(oldText), "contextTrimChars=0: 最早的超长历史不得被裁剪");
  ok(prompt?.endsWith("助手：消息 9"), "contextTrimChars=0: 最新历史也不得丢失");
  eq(calls.fetch, 1, "contextTrimChars=0: 不得因裁剪改变请求次数");
}

// ---- tools: [] 空 Set：拒绝 JSON review，未执行内容应展示且不产出工具 delta ----
{
  const payload = JSON.stringify({ action: "review", tool: { type: "mcp", name: "read_file", args: { path: "blocked.json" } } });
  const answer = JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: "空工具集合下改口的回答" });
  const { adapter, calls, records } = await makeAdapter([
    () => sseResponse(`data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`),
    () => sseResponse(`data: ${JSON.stringify({ content: answer })}\n\ndata: [DONE]\n\n`),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-empty-tools-review", tools: [] });
  ok(!chunks.some((chunk) => chunk.type === "tool-call-delta"), "空工具集合: JSON review 不得产出 tool-call-delta");
  const shown = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
  ok(!shown.includes('"action"'), "空工具集合: 协议原文不得作为正文泄漏");
  eq(shown, "空工具集合下改口的回答", "空工具集合: 纠正回执后应展示改口的回答");
  eq(calls.fetch, 2, "空工具集合: 拦截后应回灌一次纠正回执");
  eq(chunks.at(-1)?.reason?.kind, "stop", "空工具集合: 纠正后应正常收尾");
  // 工具定义只写进 emphasisPrompt；纠正回执正文会带上被拦截的工具名，属预期行为。
  ok(!String(calls.lastBody?.input?.emphasisPrompt ?? "").includes("read_file"), "空工具集合: 请求体不得下发工具定义");
  eq(records.at(-1)?.ok, true, "空工具集合: 有可见回退内容应记为成功");
}

// ---- tools: [] 空 Set：完整 DSML 同样不得执行，协议块不得泄漏为正文 ----
{
  const prose = "不能执行该操作。";
  const payload = [
    prose,
    "<｜｜DSML｜｜ calls>",
    '<｜｜DSML｜｜ invoke name="read_file">',
    '<｜｜DSML｜｜ parameter name="path">"blocked.txt"</｜｜DSML｜｜ parameter>',
    "</｜｜DSML｜｜ invoke>",
    "</｜｜DSML｜｜ calls>",
  ].join("\n");
  const { adapter, calls, records } = await makeAdapter([
    () => sseResponse(`data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`),
  ]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-empty-tools-dsml", tools: [] });
  ok(!chunks.some((chunk) => chunk.type === "tool-call-delta"), "空工具集合: 完整 DSML 不得产出 tool-call-delta");
  eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), `${prose}\n`, "空工具集合: 保留 DSML 外的正文且不泄漏协议块");
  eq(chunks.at(-1)?.reason?.kind, "stop", "空工具集合: 保留可见正文后应正常收尾");
  eq(calls.fetch, 1, "空工具集合: DSML 被拒绝后不得重发");
  ok(!JSON.stringify(calls.lastBody).includes("read_file"), "空工具集合: DSML 场景请求体不得下发工具定义");
  eq(records.at(-1)?.ok, true, "空工具集合: 有可见正文应记为成功");
}

// ---- 同批重复 callId：只登记一次，review 文本与提交租约也不得重复 ----
{
  const bodies = [];
  const { adapter } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return sseResponse('data: {"content":"去重后已接收"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["batch-dup-a", "batch-dup-b"]);
  options.messages.splice(2, 0, { role: "tool", toolCallId: "batch-dup-a", content: "结果 1" });
  await drain(adapter, { ...options, sessionId: "s-tool-batch-duplicate" });
  eq(bodies[0]?.input?.type, "review", "同批重复 callId: 仍只发一次 review");
  eq(bodies[0]?.input?.toolResult, "结果 1\n\n结果 2", "同批重复 callId: payload 不得重复结果文本");
  eq(adapter.inFlightToolResults.size, 0, "同批重复 callId: 租约不重复");
}

// ---- 空流属于不确定交付：保留诊断 pending，但后续请求禁止重放 review ----
{
  const bodies = [];
  const { adapter, calls } = await makeAdapter([
    () => sseResponse(""),
    () => sseResponse('data: {"content":"按普通历史继续"}\n\ndata: [DONE]\n\n'),
  ], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? sseResponse("")
        : sseResponse('data: {"content":"按普通历史继续"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, ["uncertain-empty"]);
  await drain(adapter, { ...options, sessionId: "s-tool-uncertain-empty-1" });
  ok(adapter.pendingToolCalls.has("uncertain-empty"), "空流: 保留 pending 供诊断");
  ok(adapter.uncertainToolResults.has("uncertain-empty"), "空流: 标记为不确定交付");
  ok(!adapter.reportedToolCalls.has("uncertain-empty"), "空流: 不得伪报已确认");
  await drain(adapter, { ...options, sessionId: "s-tool-uncertain-empty-2" });
  eq(calls.fetch, 2, "空流后: 普通追问仍可发送，但不得重放 review");
  eq(bodies[1]?.input?.type, "start", "空流后: 第二次不得再次使用非幂等 review");
  eq(bodies[1]?.input?.toolResult, undefined, "空流后: 第二次不得再次提交工具结果信封");
}

// ---- uncertain 超过 64：淘汰 oldest 时同步删除 pending，后续不得重放 ----
{
  const callIds = Array.from({ length: 65 }, (_, index) => `uncertain-evict-${index}`);
  const bodies = [];
  const { adapter, calls } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return state.fetch === 1
        ? sseResponse("")
        : sseResponse('data: {"content":"淘汰后普通继续"}\n\ndata: [DONE]\n\n');
    },
  });
  const options = installPendingToolResults(adapter, callIds);
  await drain(adapter, { ...options, sessionId: "s-uncertain-evict-1" });

  eq(adapter.uncertainToolResults.size, 64, "uncertain 上限: 最多保留 64 条");
  eq(adapter.pendingToolCalls.size, 64, "uncertain 淘汰: pending 必须同步保持有界");
  ok(!adapter.uncertainToolResults.has(callIds[0]), "uncertain 淘汰: oldest 离开不确定集合");
  ok(!adapter.pendingToolCalls.has(callIds[0]), "uncertain 淘汰: oldest 不得残留 pending");
  ok(adapter.pendingToolCalls.has(callIds[1]), "uncertain 淘汰: 其余 pending 仍保留供诊断");

  await drain(adapter, { ...options, sessionId: "s-uncertain-evict-2" });
  eq(calls.fetch, 2, "uncertain 淘汰后: 下一轮仍可发送普通请求");
  eq(bodies[1]?.input?.type, "start", "uncertain 淘汰后: 被淘汰 callId 不得重新触发 review");
  eq(bodies[1]?.input?.toolResult, undefined, "uncertain 淘汰后: 不得重新提交被淘汰的工具结果信封");
}

// ---- prepareCall：解析与派发绑定同一代，stream 入口仍完整工作 ----
{
  const { adapter, calls } = await makeAdapter([
    () => sseResponse('data: {"content":"prepare-call ok"}\n\ndata: [DONE]\n\n'),
  ]);
  const prepared = await adapter.prepareCall("orcaterm", "m1");
  eq(prepared.model.provider, "orcaterm", "prepareCall: 返回解析后的 provider");
  eq(prepared.model.id, "m1", "prepareCall: 返回精确 model id");
  eq(typeof prepared.stream, "function", "prepareCall: 提供 stream 入口");
  const chunks = [];
  for await (const chunk of prepared.stream({ ...OPTIONS, sessionId: "s-prepare-call" })) chunks.push(chunk);
  eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), "prepare-call ok", "prepareCall: stream 正常产出正文");
  eq(chunks.at(-1)?.type, "finish", "prepareCall: stream 以 finish 收尾");
  eq(calls.fetch, 1, "prepareCall: stream 只发起一次上行请求");

  const controller = new AbortController();
  controller.abort();
  let aborted = null;
  try { await adapter.prepareCall("orcaterm", "m1", controller.signal); } catch (error) { aborted = error; }
  ok(aborted, "prepareCall: 已中止信号必须在解析阶段拒绝");
}

// ---- prepareCall 后修改 runtime：已解析调用仍使用原代配置 ----
{
  const tool = { name: "read_file", description: "读文件", inputSchema: { type: "object" } };
  const oldProxy = "http://old-proxy.example:8080";
  const { adapter, calls, runtime } = await makeAdapter([
    () => sseResponse('data: {"content":"snapshot ok"}\n\ndata: [DONE]\n\n'),
  ], { runtime: { proxy: oldProxy } });
  const prepared = await adapter.prepareCall("orcaterm", "m1");
  runtime.contextWindow = 1;
  runtime.reasoningEffort = "low";
  runtime.enableTools = false;
  runtime.enableImages = true;
  runtime.maxRetries = 9;
  runtime.fallbackModel = "m2";
  runtime.disabledModels = ["m2"];
  runtime.proxy = "http://new-proxy.example:8080";
  const chunks = [];
  for await (const chunk of prepared.stream({
    ...OPTIONS,
    sessionId: "s-prepare-call-snapshot",
    tools: [tool],
  })) chunks.push(chunk);

  eq(prepared.model.context.contextWindow, 131072, "代际快照: 模型上下文保持解析时值");
  eq(calls.lastBody?.user?.setting?.modelDesc?.kwargs?.reasoning_effort, "high", "代际快照: 推理强度保持解析时值");
  ok(calls.lastBody?.input?.emphasisPrompt?.includes("read_file"), "代际快照: 工具开关保持解析时值");
  eq(calls.fetch, 1, "代际快照: 后续新增 fallback/重试不得改变本次调用");
  eq(calls.proxyModes, [oldProxy], "代际快照: upstreamFetch 第三参数保持 prepareCall 时的代理");
  eq(calls.resolveProxyModes, [oldProxy], "代际快照: 诊断解析使用 prepareCall 时的代理");
  eq(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), "snapshot ok", "代际快照: 调用仍正常完成");
}

// ---- discoverModels：自有目录直答、未知 route 空目录、signal 生效 ----
{
  const { adapter, calls } = await makeAdapter([], {
    enabledModels: [
      { id: "TokenHub/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      { id: "TokenHub/glm-5.3", name: "GLM 5.3", noVision: true },
    ],
  });
  const models = await adapter.discoverModels({ provider: "orcaterm" });
  eq(models.map((m) => m.id), ["TokenHub/deepseek-v4.1-flash", "TokenHub/glm-5.3"], "discoverModels: 按自有目录顺序返回 id");
  eq(models[0].inputModalities, ["text", "image"], "discoverModels: 视觉模型上报 text+image");
  eq(models[1].inputModalities, ["text", "image"], "discoverModels: noVision 模型也保留图片输入通道");
  eq(calls.fetch, 0, "discoverModels: 已知 route 不发网络请求");

  const draft = await adapter.discoverModels({ provider: "other", baseURL: "https://example.test" });
  eq(draft, [], "discoverModels: 非自有 route 返回空目录");

  const controller = new AbortController();
  controller.abort();
  let aborted = null;
  try { await adapter.discoverModels({ provider: "orcaterm" }, controller.signal); } catch (error) { aborted = error; }
  ok(aborted, "discoverModels: 已中止信号必须拒绝");
}

// ---- AT. P0 容器化：畸形信封缺闭合时，协议原文只进诊断，不得作为正文输出 ----
{
  const payload = '{"action":"tool","tool":{"type":"ui","name":"read_file","args":{"path":"x"';
  const body = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter, calls } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-p0-envelope", tools: [{ name: "read_file" }] });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  eq(text, "", "AT: 畸形信封不得产出任何正文");
  ok(!text.includes('"action"') && !text.includes("read_file"), "AT: 聊天输出中不得出现协议原文片段");
  ok(!chunks.some((c) => c.type === "tool-call-delta"), "AT: 畸形信封不得产出任何 tool-call-delta");
  eq(chunks.at(-1)?.type, "finish", "AT: 以 finish 收尾");
  eq(chunks.at(-1)?.reason?.kind, "error", "AT: 畸形信封应以 error 收尾");
  eq(chunks.at(-1)?.reason?.failure?.code, "MALFORMED_RESPONSE", "AT: 终态仍为 MALFORMED_RESPONSE");
  eq(chunks.at(-1)?.reason?.failure?.stage, "envelope", "AT: 失败对象须标记 stage=envelope");
  eq(chunks.at(-1)?.reason?.failure?.message, "orcaterm: 上游结构化回复未完整闭合，响应已中断。", "AT: 失败文案保持原样");
  eq(calls.fetch, 1, "AT: P0 阶段无重试，仅一次上行请求");
  const malformed = calls.noteCalls.find((c) => c?.malformed)?.malformed;
  eq(malformed?.stage, "envelope", "AT: 诊断记录 malformed.stage=envelope");
  eq(malformed?.bytes, Buffer.byteLength(payload, "utf8"), "AT: 诊断记录被丢弃原文的总字节数");
  eq(malformed?.head, payload.slice(0, 2048), "AT: 诊断记录被丢弃原文的头部样本");
}

// ---- AU. P0 容器化：散文 + 尾部畸形信封，散文照常展示、原文不得泄漏、且不自动重试 ----
{
  const prose = "这段前言必须保留。".repeat(4);
  const payload = '{"action":"tool","tool":{"type":"ui","name":"read_file","args":{"path":"x"';
  const body = `data: ${JSON.stringify({ content: prose + payload })}\n\ndata: [DONE]\n\n`;
  const { adapter, calls } = await makeAdapter([() => sseResponse(body)]);
  const chunks = await drain(adapter, { ...OPTIONS, sessionId: "s-p0-envelope-prose", tools: [{ name: "read_file" }] });
  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  eq(text, prose, "AU: 前序散文正常展示，且畸形信封原文不并入正文");
  ok(!text.includes('"action"') && !text.includes("read_file"), "AU: 聊天输出中不得出现协议原文片段");
  ok(!chunks.some((c) => c.type === "tool-call-delta"), "AU: 畸形信封不得产出任何 tool-call-delta");
  eq(chunks.at(-1)?.type, "finish", "AU: 以 finish 收尾");
  eq(chunks.at(-1)?.reason?.kind, "error", "AU: 畸形信封应以 error 收尾");
  eq(chunks.at(-1)?.reason?.failure?.code, "MALFORMED_RESPONSE", "AU: 终态仍为 MALFORMED_RESPONSE");
  eq(chunks.at(-1)?.reason?.failure?.stage, "envelope", "AU: 失败对象须标记 stage=envelope");
  eq(calls.fetch, 1, "AU: P0 阶段不得擅自加恢复重试");
  eq(calls.refresh, 0, "AU: 畸形信封不得触发续期");
  const malformed = calls.noteCalls.find((c) => c?.malformed)?.malformed;
  eq(malformed?.stage, "envelope", "AU: 诊断记录 malformed.stage=envelope");
  eq(malformed?.bytes, Buffer.byteLength(prose + payload, "utf8"), "AU: 诊断覆盖整段被丢弃载荷");
  ok(malformed?.head?.includes('"action":"tool"'), "AU: 诊断头部样本包含被丢弃的协议原文");
}

// ---- AV. 审批拒绝：回灌时必须明确要求不要重试 ----
{
  for (const [id, reason, expect] of [
    ["rej-a", 'Error: the user rejected tool "tool_rej-a"', "用户拒绝了这次工具调用"],
    ["unavail-a", 'Error: tool "tool_unavail-a" requires approval, but no approval channel is available', "没有可用的审批通道"],
  ]) {
    const bodies = [];
    const tools = [{ name: `tool_${id}`, description: "测试工具", inputSchema: { type: "object" } }];
    const { adapter } = await makeAdapter([], {
      upstreamFetch: async (_url, init, state) => {
        state.fetch += 1;
        bodies.push(JSON.parse(init.body));
        return sseResponse('data: {"content":"已知悉"}\n\ndata: [DONE]\n\n');
      },
    });
    adapter.pendingToolCalls.set(id, { name: `tool_${id}`, tool: tools[0] });
    await drain(adapter, {
      ...OPTIONS,
      sessionId: `s-tool-approval-${id}`,
      tools,
      messages: [
        { role: "user", content: "执行工具" },
        { role: "tool", toolCallId: id, content: reason, isError: true },
      ],
    });
    const result = bodies[0]?.input?.toolResult ?? "";
    ok(result.includes(expect), `审批未放行(${id}): 回灌文本应说明具体原因`);
    ok(result.includes("不要重试"), `审批未放行(${id}): 回灌文本应明确要求不要重试`);
    ok(!result.includes("[执行失败]"), `审批未放行(${id}): 不应退化为普通失败标注`);
    ok(adapter.reportedToolCalls.has(id), `审批未放行(${id}): 该 callId 仍应标记已回传`);
  }
}

// 普通失败不得被审批识别误伤，否则模型会失去「修正参数后重试」的正确路径。
{
  const bodies = [];
  const tools = [{ name: "tool_plain-a", description: "测试工具", inputSchema: { type: "object" } }];
  const { adapter } = await makeAdapter([], {
    upstreamFetch: async (_url, init, state) => {
      state.fetch += 1;
      bodies.push(JSON.parse(init.body));
      return sseResponse('data: {"content":"已知悉"}\n\ndata: [DONE]\n\n');
    },
  });
  adapter.pendingToolCalls.set("plain-a", { name: "tool_plain-a", tool: tools[0] });
  await drain(adapter, {
    ...OPTIONS,
    sessionId: "s-tool-plain-error",
    tools,
    messages: [
      { role: "user", content: "执行工具" },
      { role: "tool", toolCallId: "plain-a", content: "参数 name 缺失", isError: true },
    ],
  });
  const result = bodies[0]?.input?.toolResult ?? "";
  ok(result.startsWith("[执行失败] "), "普通失败: 保持既有 [执行失败] 标注");
  ok(!result.includes("不要重试"), "普通失败: 不得误加审批拒绝提示");
}

rmSync(work, { recursive: true, force: true });
// ---- AV. finish_reason：截断与畸形分流记账，互不混淆 ----
{
  // 正常说完但到长度上限：ok=true、truncated=true、malformed=false，并保留原始原因。
  const truncatedBody = 'data: {"content":"说了一半","finish_reason":"length"}\n\ndata: [DONE]\n\n';
  const { adapter: a1, records: r1 } = await makeAdapter([() => sseResponse(truncatedBody)]);
  await drain(a1, { ...OPTIONS, sessionId: "s-finish-length" });
  eq(r1.length, 1, "AV: 截断场景 usage 恰好记录 1 次");
  eq(r1.at(-1).ok, true, "AV: 有正文且正常收尾仍记为成功");
  eq(r1.at(-1).truncated, true, "AV: record.truncated=true");
  eq(r1.at(-1).malformed, false, "AV: record.malformed=false");
  eq(r1.at(-1).finishReason, "length", "AV: record.finishReason 保留原始值");

  // 畸形信封未闭合且上游没给 finish_reason：算畸形，不算截断。
  const payload = '{"action":"tool","tool":{"type":"ui","name":"read_file","args":{"path":"x"';
  const malformedBody = `data: ${JSON.stringify({ content: payload })}\n\ndata: [DONE]\n\n`;
  const { adapter: a2, records: r2 } = await makeAdapter([() => sseResponse(malformedBody)]);
  await drain(a2, { ...OPTIONS, sessionId: "s-finish-malformed", tools: [{ name: "read_file" }] });
  eq(r2.length, 1, "AV: 畸形场景 usage 恰好记录 1 次");
  eq(r2.at(-1).malformed, true, "AV: record.malformed=true");
  eq(r2.at(-1).truncated, false, "AV: 无 finish_reason 不得误判为截断");
  eq(r2.at(-1).finishReason, undefined, "AV: 无 finish_reason 时 record.finishReason 缺省");
}

console.log(`[adapter.test] 全部通过（${checks} 项）`);
