import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import LlmRuntime from "@deepseek-ai/dsh-llm";
import { apply } from "../index.js";

const projectPatchPath = fileURLToPath(new URL("../cordis.patch.yml", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "dsh-orcaterm-host-smoke-"));
const previousHome = process.env.DSH_HOME;
const originalFetch = globalThis.fetch;
const requests = [];
process.env.DSH_HOME = root;

globalThis.fetch = async (url, init = {}) => {
  requests.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
  if (requests.length === 1) {
    return new Response('data: {"content":"host-ok"}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  const retryAfter = requests.length === 2 ? "0" : "1";
  return new Response(JSON.stringify({ message: "too many requests" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": retryAfter },
  });
};

const ctx = new Context();
const llmFiber = ctx.plugin(LlmRuntime);
const pluginConfig = {
  authMode: "console",
  uin: "123",
  skey: "test-only",
  proxy: "none",
  enableImages: true,
  maxRetries: 0,
  connectTimeoutMs: 2000,
  streamTotalTimeoutMs: 4000,
  configFile: join(root, "config.json"),
};
const createPluginFiber = () => ctx.plugin({
  inject: ["llm"],
  apply: (pluginCtx, config) => apply(pluginCtx, config),
}, pluginConfig);
const pluginFiber = createPluginFiber();

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

try {
  await llmFiber.await();
  await pluginFiber.await();
  assert.deepEqual(ctx.llm.listProviders().map((item) => item.id), ["orcaterm"]);
  assert.ok(ctx.llm.listConfigurableProviders().some((item) => item.provider === "orcaterm"));
  // 只挂载 LlmRuntime 与本插件；可选 webServer/connection 桥未激活。
  // 因此本 smoke 不声称验证完整 host web 路由、连接准入或鉴权兼容性。
  assert.equal(ctx.get("webServer"), undefined);
  assert.equal(ctx.get("connection"), undefined);

  const call = { provider: "orcaterm", model: "TokenHub/glm-5.3" };
  const prepared = await ctx.llm.prepareCall(call);
  assert.equal(prepared.config.provider, call.provider);
  assert.equal(prepared.config.model, call.model);
  assert.equal(prepared.config.maxTokens, 32768);
  assert.deepEqual(prepared.inputModalities, ["text", "image"], "真实 prepareCall 不得把图片能力声明成 text-only");

  const offloadedImageName = "offloaded-full-name.png";
  const offloadedAttachmentId = `sha256:${"b".repeat(64)}`;
  const noVisionAttachmentId = `sha256:${"c".repeat(64)}`;
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: "read this" },
      {
        type: "file",
        attachment: {
          attachmentId: `sha256:${"a".repeat(64)}`,
          name: "note.txt",
          bytes: 12,
        },
      },
      {
        type: "image",
        offloaded: true,
        attachment: {
          attachmentId: offloadedAttachmentId,
          name: offloadedImageName,
          mediaType: "image/png",
          bytes: 12,
          width: 1,
          height: 1,
        },
      },
      {
        type: "image",
        attachment: {
          attachmentId: noVisionAttachmentId,
          name: "no-vision.png",
          mediaType: "image/png",
          bytes: 12,
          width: 1,
          height: 1,
        },
      },
    ],
  }];
  const chunks = await collect(prepared.stream({ ...prepared.config, messages }));
  const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
  assert.equal(text, "host-ok");
  assert.equal(chunks.at(-1)?.type, "finish");
  assert.equal(chunks.at(-1)?.reason?.kind, "stop");

  // 宿主状态栏的三项指标（tok/s、token 总量、上下文占比）取自 usage chunk：
  // 上游不计数，由适配器估算补发，位置必须在 finish 之前，且格式要被真实运行时的
  // BlockAssembler 接受（本用例跑的是真 LlmRuntime，不是 mock）。
  const usageChunk = chunks.find((chunk) => chunk.type === "usage");
  assert.ok(usageChunk, "宿主链路上必须能看到 usage chunk");
  assert.equal(chunks.at(-2)?.type, "usage", "usage 必须紧贴 finish 之前");
  assert.ok(usageChunk.usage.inputTokens > 0 && usageChunk.usage.outputTokens > 0, "usage 必须含正数输入与输出");
  assert.equal(usageChunk.usage.cacheReadTokens, undefined, "缓存命中率无上游数据，不得填假 0");
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/lightai\.cloud\.tencent\.com\/assistant\/chat/);
  assert.equal(requests[0].body.user.setting.model, call.model, "上游请求必须使用 noVision 模型 glm-5.3");
  assert.deepEqual(requests[0].body.input.files, [], "noVision 模型不得上传图片文件");
  const envelope = JSON.parse(requests[0].body.input.input);
  const promptText = envelope.prompt[0].text;
  assert.match(promptText, /note\.txt/);
  assert.match(promptText, /read this/);
  assert.ok(promptText.includes(
    `image omitted to fit request image limits; "${offloadedImageName}" (${offloadedAttachmentId})`,
  ), "offloaded 占位必须保留完整文件名与完整 sha256 attachmentId");
  assert.ok(!promptText.includes("image omitted because this model accepts text only"),
    "DSH 宿主不得在 prepareCall 边界预截断 image block");
  assert.ok(!promptText.includes('"type":"file"'));
  assert.ok(!promptText.includes('"type":"image"'));
  const emphasisPrompt = requests[0].body.input.emphasisPrompt;
  assert.match(emphasisPrompt, /本轮用户附带的图片未能发送/, "必须明确告知图片未送达");
  assert.match(emphasisPrompt, /图片没有送到你这里、你看不到图片内容/, "必须要求模型不要假装看过图片");
  assert.match(emphasisPrompt, /图片已被 DSH 标记为 offloaded/, "offloaded 图片必须只走占位文本");
  assert.match(emphasisPrompt, /当前模型 TokenHub\/glm-5\.3 不支持图片识别，已忽略图片/,
    "普通 image block 也必须按 noVision 能力跳过");

  const zeroHintCall = await ctx.llm.prepareCall(call);
  const zeroHintChunks = await collect(zeroHintCall.stream({ ...zeroHintCall.config, messages }));
  const zeroHintFailure = zeroHintChunks.at(-1)?.reason?.failure;
  assert.equal(zeroHintFailure?.code, "RATE_LIMIT");
  assert.equal(zeroHintFailure?.providerRetryAfterMs, undefined);

  const positiveHintCall = await ctx.llm.prepareCall(call);
  const positiveHintChunks = await collect(positiveHintCall.stream({ ...positiveHintCall.config, messages }));
  const positiveHintFailure = positiveHintChunks.at(-1)?.reason?.failure;
  assert.equal(positiveHintFailure?.code, "RATE_LIMIT");
  assert.ok(
    Number.isFinite(positiveHintFailure?.providerRetryAfterMs)
      && positiveHintFailure.providerRetryAfterMs > 0
      && positiveHintFailure.providerRetryAfterMs <= 1000,
  );
  assert.equal(requests.length, 3);

  await pluginFiber.dispose();
  assert.deepEqual(ctx.llm.listProviders(), [], "单独卸载插件必须注销 adapter");
  assert.deepEqual(ctx.llm.listConfigurableProviders(), [], "单独卸载插件必须注销 provider 目录");
  let discoveryError = null;
  try {
    await ctx.llm.discoverModels("dsh-orcaterm-connect", { provider: "orcaterm" });
  } catch (error) {
    discoveryError = error;
  }
  assert.equal(discoveryError?.code, "NO_DISCOVERY", "单独卸载插件必须注销模型发现");

  const reloadedFiber = createPluginFiber();
  await reloadedFiber.await();
  assert.deepEqual(ctx.llm.listProviders().map((item) => item.id), ["orcaterm"], "卸载后重载不得触发 DUPLICATE_ADAPTER");
  assert.ok(ctx.llm.listConfigurableProviders().some((item) => item.provider === "orcaterm"), "重载后 provider 目录恢复");
  await reloadedFiber.dispose();
  assert.deepEqual(ctx.llm.listProviders(), [], "重载实例卸载后同样清空 adapter");

  console.log("DSH LlmRuntime smoke passed; checking profile boot and project patch");
  const { prepareProfile, INSTALL_ANCHOR } = await import("@deepseek-ai/dsh/profile-boot");
  const { loadOptionalPatches } = await import("@deepseek-ai/dsh-app-boot");
  const install = JSON.parse(await readFile(INSTALL_ANCHOR, "utf8"));
  assert.equal(install.name, "@deepseek-ai/dsh");
  assert.equal(install.version, "0.2.2-rc.5", "host smoke 必须针对精确安装的 DSH 版本");
  const profile = prepareProfile("sdk-minimal");
  assert.equal(profile.name, "sdk-minimal");
  assert.equal(dirname(profile.dir), join(root, "profiles"), "prepareProfile 必须只写入临时 DSH_HOME");
  assert.ok(profile.layers.length > 0, "shipped profile 必须解析出 bundle 层");

  const patches = loadOptionalPatches("dsh", projectPatchPath);
  assert.ok(Array.isArray(patches), "项目 cordis.patch.yml 必须可解析");
  const pluginPatch = patches.flatMap((patch) => patch.insert ?? [])
    .find((entry) => entry.id === "dsh-orcaterm-connect");
  assert.equal(pluginPatch?.name, "dsh-orcaterm-connect", "项目 patch 必须插入本插件");
  assert.ok(pluginPatch.config && typeof pluginPatch.config === "object" && Object.keys(pluginPatch.config).length > 0,
    "插件 patch 必须携带配置");

  console.log("DSH host smoke passed (LlmRuntime only; full host web services not mounted)");
} finally {
  await pluginFiber.dispose();
  await llmFiber.dispose();
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  await new Promise(setImmediate);
  // Windows 上 fiber 释放后仍可能残留文件句柄，递归删除需重试吸收 ENOTEMPTY/EPERM。
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
