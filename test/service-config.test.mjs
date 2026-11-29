import baseAssert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createService, DEFAULT_CONTEXT_WINDOW } from "../service.js";

// 通过项计数：断言返回即视为该断言通过，抛错则进程失败、不计入统计。
let passedAssertionCount = 0;
const assert = new Proxy(baseAssert, {
  apply(target, thisArg, args) {
    const result = Reflect.apply(target, thisArg, args);
    passedAssertionCount += 1;
    return result;
  },
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== "function" || typeof property !== "string" || property === "AssertionError") {
      return value;
    }
    return (...args) => {
      const result = value.apply(target, args);
      passedAssertionCount += 1;
      return result;
    };
  },
});

const execFileAsync = promisify(execFile);
const placeholderSessionCookie = "__Secure-ot_session=test-placeholder-session";

function tokenResponse(token) {
  return new Response(JSON.stringify({
    data: { Response: { Code: 0, AccessToken: token, ExpiresIn: 7200 } },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

// snapshot 会附带 CDP 状态；隔离本地探测和 Windows 实例扫描，避免接触真实 OrcaTerm。
async function snapshotWithoutOrcaTerm(service) {
  const originalFetch = globalThis.fetch;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  globalThis.fetch = async (input, init) => {
    if (/^http:\/\/127\.0\.0\.1:\d+\/json\/list$/.test(String(input))) {
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  };
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
  try {
    return await service.snapshot();
  } finally {
    globalThis.fetch = originalFetch;
    Object.defineProperty(process, "platform", platformDescriptor);
  }
}

const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-config-"));
const previousCdpPort = process.env.ORCATERM_CDP_PORT;
delete process.env.ORCATERM_CDP_PORT;
try {
  const defaultService = createService({ config: { configFile: join(dir, "default.json") }, warn: () => {} });
  assert.equal(defaultService.getRuntime().streamTotalTimeoutMs, 240000, "流总超时默认应为 240000ms");
  assert.equal(defaultService.getPublicRuntime().streamTotalTimeoutMs, 240000, "公共 runtime 应自动包含流总超时");
  assert.equal(defaultService.getRuntime().streamHardTimeoutMs, 1800000, "流硬顶默认应为 1800000ms（30 分钟）");
  assert.equal(defaultService.getRuntime().streamIdleTimeoutMs, 120000, "流空闲预算默认应为 120000ms，且不再复用 connectTimeoutMs");
  assert.equal(defaultService.getPublicRuntime().streamHardTimeoutMs, 1800000, "公共 runtime 应自动包含流硬顶");
  assert.equal(defaultService.getPublicRuntime().streamIdleTimeoutMs, 120000, "公共 runtime 应自动包含流空闲预算");

  for (const models of [[null], [{}], [{ id: "   " }], [{ id: "valid" }, null]]) {
    const invalidCatalogService = createService({ config: { models }, warn: () => {} });
    assert.deepEqual(invalidCatalogService.getModels(), defaultService.getModels(), "非法自定义模型目录应整体回退内置目录");
  }
  const trimmedCatalogService = createService({ config: { models: [{ id: "  custom-model  " }] }, warn: () => {} });
  assert.equal(trimmedCatalogService.getModels()[0]?.id, "custom-model", "合法自定义模型 id 应去除首尾空白");

  // 自定义目录的初始配置与磁盘配置都必须把选择收敛到目录内。
  const customModels = [{ id: "custom-a" }, { id: "custom-b" }, { id: "custom-c" }];
  const reconciliationCases = [
    {
      name: "selected model 不存在",
      selection: { model: "missing-model", fallbackModel: "custom-b", disabledModels: ["custom-c"] },
      expected: { model: "custom-a", fallbackModel: "custom-b", disabledModels: ["custom-c"] },
    },
    {
      name: "selected model 与 fallback 被禁用",
      selection: { model: "custom-b", fallbackModel: "custom-c", disabledModels: ["custom-b", "custom-c"] },
      expected: { model: "custom-a", fallbackModel: "", disabledModels: ["custom-b", "custom-c"] },
    },
    {
      name: "全部模型被禁用",
      selection: { model: "custom-c", fallbackModel: "custom-b", disabledModels: ["custom-a", "custom-b", "custom-c"] },
      expected: { model: "custom-a", fallbackModel: "", disabledModels: ["custom-b", "custom-c"] },
    },
  ];
  for (const [index, scenario] of reconciliationCases.entries()) {
    const home = join(dir, `model-reconcile-${index}`);
    await mkdir(home, { recursive: true });
    const assertSelection = (runtime, source) => {
      assert.deepEqual({
        model: runtime.model,
        fallbackModel: runtime.fallbackModel,
        disabledModels: runtime.disabledModels,
      }, scenario.expected, `${source} 配置：${scenario.name} 必须与自定义目录一致`);
    };
    const initialService = createService({
      config: { dshHome: home, models: customModels, ...scenario.selection },
      warn: () => {},
    });
    assertSelection(initialService.getRuntime(), "初始");
    const diskFile = join(home, "disk.json");
    await writeFile(diskFile, JSON.stringify(scenario.selection));
    const diskService = createService({ config: { dshHome: home, configFile: diskFile, models: customModels }, warn: () => {} });
    await diskService.ready();
    assertSelection(diskService.getRuntime(), "磁盘");
  }

  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify({
    model: "disk-model",
    reasoningEffort: "low",
    cookie: "disk-cookie",
    streamTotalTimeoutMs: 300000,
  }));

  const service = createService({
    config: { model: "initial-model", configFile },
    warn: () => {},
  });

  await service.saveRuntime({ showReasoning: false });
  const saved = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(saved.model, "disk-model", "首次保存前必须先合并磁盘配置");
  assert.equal(saved.reasoningEffort, "low", "磁盘配置不能被初始值覆盖");
  assert.equal(saved.cookie, "disk-cookie", "未修改的凭证配置不能被丢弃");
  assert.equal(saved.streamTotalTimeoutMs, 300000, "保存其它字段时必须保留磁盘流总超时");
  assert.equal(saved.showReasoning, false, "本次补丁应写入磁盘");
  assert.equal(service.getRuntime().model, "disk-model", "运行时也应保留磁盘值");
  assert.equal(service.getRuntime().streamTotalTimeoutMs, 300000, "运行时也必须加载磁盘流总超时");

  await Promise.all([
    service.saveRuntime({ model: "next-model" }),
    service.saveRuntime({ reasoningEffort: "medium" }),
  ]);
  const concurrent = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(concurrent.model, "next-model", "并发保存不能丢失模型补丁");
  // medium 已废弃，service.js 的 LEGACY_REASONING_EFFORTS 会迁移为 high（不静默丢弃用户选择）。
  assert.equal(concurrent.reasoningEffort, "high", "并发保存不能丢失推理档位补丁（medium 迁移为 high）");
  assert.equal(concurrent.streamTotalTimeoutMs, 300000, "并发保存不能丢失磁盘流总超时");

  // 三个模型同时停用：前两次更新必须合并，第三次必须在队列内看到最新状态并拒绝。
  const concurrentToggleFile = join(dir, "concurrent-toggle.json");
  await writeFile(concurrentToggleFile, JSON.stringify({ showReasoning: false, cookie: "keep-concurrent-cookie" }));
  const concurrentModelUpdates = [];
  const concurrentToggleService = createService({
    config: {
      configFile: concurrentToggleFile,
      models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }],
      model: "model-a",
      fallbackModel: "model-a",
    },
    warn: () => {},
    onModelsUpdated: () => concurrentModelUpdates.push([...concurrentToggleService.getRuntime().disabledModels]),
  });
  const toggleResults = await Promise.allSettled([
    concurrentToggleService.setModelEnabled("model-a", false),
    concurrentToggleService.setModelEnabled("model-b", false),
    concurrentToggleService.setModelEnabled("model-c", false),
  ]);
  assert.deepEqual(toggleResults.map((result) => result.status), ["fulfilled", "fulfilled", "rejected"], "并发停用必须按保存队列顺序处理");
  assert.equal(toggleResults[2].reason?.code, "INVALID_CONFIG", "最后一个启用模型必须被拒绝");
  assert.equal(toggleResults[2].reason?.field, "disabledModels");
  const concurrentToggleSaved = JSON.parse(await readFile(concurrentToggleFile, "utf8"));
  assert.deepEqual(concurrentToggleSaved.disabledModels, ["model-a", "model-b"], "并发停用不得丢失前两次更新");
  assert.equal(concurrentToggleSaved.model, "model-c", "当前模型必须跟随锁内最新禁用列表切换");
  assert.equal(concurrentToggleSaved.fallbackModel, "", "备用模型停用后必须清空");
  assert.equal(concurrentToggleSaved.showReasoning, false, "并发停用不得丢弃磁盘字段");
  assert.equal(concurrentToggleSaved.cookie, "keep-concurrent-cookie", "并发停用不得丢弃磁盘凭证");
  assert.deepEqual(concurrentToggleService.getRuntime().disabledModels, ["model-a", "model-b"], "运行时必须与锁内最终结果一致");
  assert.equal(concurrentModelUpdates.length, 2, "仅成功持久化的模型更新可以通知宿主");

  // 跨进程保存必须在锁内重读磁盘，避免各自基于旧快照覆盖字段。
  const processFile = join(dir, "process.json");
  await writeFile(processFile, JSON.stringify({ model: "base-model", reasoningEffort: "low", cookie: "keep-cookie", streamTotalTimeoutMs: 450000 }));
  const childScript = `
    import { createService } from ${JSON.stringify(new URL("../service.js", import.meta.url).href)};
    const patch = JSON.parse(process.argv[1]);
    const service = createService({ config: { configFile: process.argv[2] }, warn() {} });
    await service.saveRuntime(patch);
  `;
  await Promise.all([
    execFileAsync(process.execPath, ["--input-type=module", "-e", childScript, JSON.stringify({ model: "process-model" }), processFile], { windowsHide: true }),
    execFileAsync(process.execPath, ["--input-type=module", "-e", childScript, JSON.stringify({ reasoningEffort: "medium" }), processFile], { windowsHide: true }),
  ]);
  const processSaved = JSON.parse(await readFile(processFile, "utf8"));
  assert.equal(processSaved.model, "process-model", "跨进程保存不能丢失模型字段");
  assert.equal(processSaved.reasoningEffort, "high", "跨进程保存不能丢失推理档位（medium 迁移为 high）");
  assert.equal(processSaved.cookie, "keep-cookie", "跨进程保存不能丢弃未修改字段");
  assert.equal(processSaved.streamTotalTimeoutMs, 450000, "跨进程保存不能丢弃磁盘流总超时");

  // 首次模型开关必须先加载磁盘，再一次性保存 disabledModels/model/fallbackModel。
  const toggleFile = join(dir, "toggle.json");
  const modelUpdates = [];
  await writeFile(toggleFile, JSON.stringify({ showReasoning: false, cookie: "toggle-cookie" }));
  const toggleService = createService({
    config: {
      configFile: toggleFile,
      models: [{ id: "model-a" }, { id: "model-b" }],
      model: "model-a",
      fallbackModel: "model-b",
    },
    warn: () => {},
    onModelsUpdated: () => modelUpdates.push([...toggleService.getRuntime().disabledModels]),
  });
  const toggled = await toggleService.setModelEnabled("model-b", false);
  assert.deepEqual(toggled.disabledModels, ["model-b"], "首次 toggle 应保留本次停用结果");
  assert.equal(toggled.model, "model-a", "首次 toggle 不得写空当前模型");
  assert.equal(toggled.fallbackModel, "", "停用 fallback 模型后应同步清空");
  const toggleSaved = JSON.parse(await readFile(toggleFile, "utf8"));
  assert.deepEqual(toggleSaved.disabledModels, ["model-b"], "磁盘不得覆盖首次 toggle");
  assert.equal(toggleSaved.cookie, "toggle-cookie", "首次 toggle 不得丢弃磁盘凭证");
  assert.equal(toggleSaved.showReasoning, false, "首次 toggle 不得覆盖磁盘展示配置");
  assert.deepEqual(modelUpdates, [["model-b"]], "模型目录保存成功后必须通知宿主刷新");
  const beforeLastDisable = await readFile(toggleFile, "utf8");
  await assert.rejects(toggleService.setModelEnabled("model-a", false), { code: "INVALID_CONFIG", field: "disabledModels" });
  assert.equal(await readFile(toggleFile, "utf8"), beforeLastDisable, "拒绝停用最后模型时不得写盘");
  assert.equal(modelUpdates.length, 1, "拒绝停用最后模型时不得误发目录更新通知");

  const currentToggleFile = join(dir, "toggle-current.json");
  const currentToggleService = createService({
    config: {
      configFile: currentToggleFile,
      models: [{ id: "model-a" }, { id: "model-b" }],
      model: "model-a",
      fallbackModel: "model-b",
    },
    warn: () => {},
  });
  const currentToggled = await currentToggleService.setModelEnabled("model-a", false);
  assert.deepEqual(currentToggled.disabledModels, ["model-a"], "停用当前模型应写入禁用列表");
  assert.equal(currentToggled.model, "model-b", "停用当前模型后必须切换到仍启用的模型");
  assert.equal(JSON.parse(await readFile(currentToggleFile, "utf8")).model, "model-b", "当前模型切换必须持久化");

  // desktopAuth 变化必须失效凭证快照，下一次探测不能继续返回旧 enabled 状态。
  const authFile = join(dir, "auth-toggle.json");
  const authService = createService({ config: { configFile: authFile, desktopAuth: true }, warn: () => {} });
  assert.equal((await authService.detectDesktop()).enabled, true, "初始桌面凭证探测应启用");
  await authService.saveRuntime({ desktopAuth: false });
  assert.equal((await authService.detectDesktop()).enabled, false, "关闭 desktopAuth 后必须重新探测");

  // 原子替换失败必须向调用方传播，内存运行时不能假成功更新。
  const failedFile = join(dir, "write-target-directory");
  await mkdir(failedFile);
  const failedService = createService({ config: { configFile: failedFile, model: "stable-model" }, warn: () => {} });
  await assert.rejects(failedService.saveRuntime({ model: "must-not-commit" }));
  assert.equal(failedService.getRuntime().model, "stable-model", "写盘失败不得更新内存运行时");

  const failedModelUpdates = [];
  const failedToggleService = createService({
    config: {
      configFile: failedFile,
      models: [{ id: "stable-model" }, { id: "other-model" }],
      model: "stable-model",
    },
    warn: () => {},
    onModelsUpdated: () => failedModelUpdates.push(true),
  });
  await assert.rejects(failedToggleService.setModelEnabled("other-model", false));
  assert.deepEqual(failedModelUpdates, [], "模型目录写盘失败时不得通知宿主刷新");

  // 初始 patch：非法值必须回退到安全默认值，不能把 0.5 floor 成 0。
  const invalidInitial = createService({
    config: {
      contextWindow: 0.5,
      maxRetries: -1,
      connectTimeoutMs: 0,
      streamTotalTimeoutMs: -1,
      streamHardTimeoutMs: -1,
      streamIdleTimeoutMs: 1.5,
      titleTimeoutMs: 1.5,
      contextTrimChars: -10,
      cdpPort: 65536,
      reasoningEffort: "turbo",
      authMode: "manual",
      desktopAuth: "false",
      showReasoning: 0,
      enableTools: "true",
      enableImages: null,
      model: 42,
      fallbackModel: {},
      disabledModels: ["valid-model", 7],
      proxy: {},
      orcatermExe: false,
      cookie: [],
      uin: 123,
      skey: null,
    },
    warn: () => {},
  }).getRuntime();
  assert.equal(invalidInitial.contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.equal(invalidInitial.maxRetries, 2);
  assert.equal(invalidInitial.connectTimeoutMs, 60000);
  assert.equal(invalidInitial.streamTotalTimeoutMs, 240000, "非法初始流总超时应回退默认值");
  assert.equal(invalidInitial.streamHardTimeoutMs, 1800000, "非法初始流硬顶应回退默认值");
  assert.equal(invalidInitial.streamIdleTimeoutMs, 120000, "非法初始流空闲预算应回退默认值（0 才表示不限制）");
  assert.equal(invalidInitial.titleTimeoutMs, 15000);
  assert.equal(invalidInitial.contextTrimChars, 0);
  assert.equal(invalidInitial.cdpPort, 9223);
  assert.equal(invalidInitial.reasoningEffort, "high");
  assert.equal(invalidInitial.authMode, "auto");
  assert.equal(invalidInitial.desktopAuth, true);
  assert.equal(invalidInitial.showReasoning, true);
  assert.equal(invalidInitial.enableTools, true);
  assert.equal(invalidInitial.enableImages, true);
  assert.equal(invalidInitial.model, "TokenHub/deepseek-v4.1-flash");
  assert.equal(invalidInitial.fallbackModel, "");
  assert.deepEqual(invalidInitial.disabledModels, []);
  assert.equal(invalidInitial.proxy, "auto");
  assert.equal(invalidInitial.orcatermExe, "");
  assert.equal(invalidInitial.cookie, "");
  assert.equal(invalidInitial.uin, "");
  assert.equal(invalidInitial.skey, "");

  const boundaryConfig = {
    contextWindow: 1,
    maxRetries: 0,
    connectTimeoutMs: 1,
    streamTotalTimeoutMs: 1,
    titleTimeoutMs: 2,
    contextTrimChars: 0,
    cdpPort: 65535,
    reasoningEffort: "low",
    authMode: "console",
    desktopAuth: false,
    showReasoning: false,
    enableTools: false,
    enableImages: false,
    model: " boundary-model ",
    fallbackModel: "",
    disabledModels: [" disabled-model "],
    proxy: "http://127.0.0.1:7897",
    orcatermExe: " C:\\OrcaTerm.exe ",
    cookie: " __Secure-ot_session=value ",
    uin: " 123 ",
    skey: " secret ",
  };
  const boundaryRuntime = createService({ config: boundaryConfig, warn: () => {} }).getRuntime();
  // 0 = 不限制：三个流超时键都必须原样保留 0，而不是回落默认值（旧实现把 0 当非法并改写为 240000）。
  const unlimitedRuntime = createService({
    config: { streamTotalTimeoutMs: 0, streamHardTimeoutMs: 0, streamIdleTimeoutMs: 0 },
    warn: () => {},
  }).getRuntime();
  assert.equal(unlimitedRuntime.streamTotalTimeoutMs, 0, "流总超时 0 应表示不限制");
  assert.equal(unlimitedRuntime.streamHardTimeoutMs, 0, "流硬顶 0 应表示不限制");
  assert.equal(unlimitedRuntime.streamIdleTimeoutMs, 0, "流空闲预算 0 应表示不限制");
  assert.equal(boundaryRuntime.contextWindow, 1);
  assert.equal(boundaryRuntime.maxRetries, 0);
  assert.equal(boundaryRuntime.connectTimeoutMs, 1);
  assert.equal(boundaryRuntime.streamTotalTimeoutMs, 1, "流总超时合法下界应为 1");
  assert.equal(boundaryRuntime.titleTimeoutMs, 2);
  assert.equal(boundaryRuntime.contextTrimChars, 0);
  assert.equal(boundaryRuntime.cdpPort, 65535);
  assert.equal(boundaryRuntime.reasoningEffort, "low");
  assert.equal(boundaryRuntime.authMode, "console");
  assert.equal(boundaryRuntime.model, "boundary-model");
  assert.deepEqual(boundaryRuntime.disabledModels, ["disabled-model"]);
  assert.equal(boundaryRuntime.proxy, "http://127.0.0.1:7897");
  assert.equal(boundaryRuntime.orcatermExe, "C:\\OrcaTerm.exe");
  assert.equal(boundaryRuntime.cookie, " __Secure-ot_session=value ");
  assert.equal(boundaryRuntime.uin, "123");
  assert.equal(boundaryRuntime.skey, "secret");
  assert.equal(
    createService({ config: { streamTotalTimeoutMs: 2_147_483_647 }, warn: () => {} }).getRuntime().streamTotalTimeoutMs,
    2_147_483_647,
    "流总超时合法上界应为 2147483647",
  );

  // 磁盘配置：非法字段逐项忽略，合法字段仍覆盖初始值。
  const invalidDiskFile = join(dir, "invalid-disk.json");
  await writeFile(invalidDiskFile, JSON.stringify({
    model: "disk-valid-model",
    fallbackModel: "disk-fallback",
    contextWindow: 0.5,
    maxRetries: -2,
    connectTimeoutMs: Number.NaN,
    streamTotalTimeoutMs: 2_147_483_648,
    titleTimeoutMs: 0,
    contextTrimChars: -1,
    cdpPort: 9223.5,
    reasoningEffort: "ultra",
    authMode: "unknown",
    desktopAuth: "false",
    disabledModels: ["ok", 1],
    proxy: "ftp://127.0.0.1:21",
    orcatermExe: 9,
    cookie: {},
    uin: false,
    skey: [],
  }));
  const diskService = createService({ config: { configFile: invalidDiskFile }, warn: () => {} });
  await diskService.ready();
  const diskRuntime = diskService.getRuntime();
  assert.equal(diskRuntime.model, "disk-valid-model");
  assert.equal(diskRuntime.fallbackModel, "disk-fallback");
  assert.equal(diskRuntime.contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.equal(diskRuntime.maxRetries, 2);
  assert.equal(diskRuntime.connectTimeoutMs, 60000);
  assert.equal(diskRuntime.streamTotalTimeoutMs, 240000, "非法磁盘流总超时应保留默认值");
  assert.equal(diskRuntime.titleTimeoutMs, 15000);
  assert.equal(diskRuntime.contextTrimChars, 0);
  assert.equal(diskRuntime.cdpPort, 9223);
  assert.equal(diskRuntime.reasoningEffort, "high");
  assert.equal(diskRuntime.authMode, "auto");
  assert.equal(diskRuntime.desktopAuth, true);
  assert.deepEqual(diskRuntime.disabledModels, []);
  assert.equal(diskRuntime.proxy, "auto");
  assert.equal(diskRuntime.orcatermExe, "");
  assert.equal(diskRuntime.cookie, "");
  assert.equal(diskRuntime.uin, "");
  assert.equal(diskRuntime.skey, "");

  // snapshot：代理展示必须脱敏，且不得改写运行时或磁盘中的原始 URL。
  // 用回环 TCP 服务承接探测，避免自定义代理或 auto 模式触发外网连接。
  const proxyServer = createServer((socket) => socket.end());
  await new Promise((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(0, "127.0.0.1", resolve);
  });
  const previousOrcaTermProxy = process.env.ORCATERM_PROXY;
  try {
    const proxyPort = proxyServer.address().port;
    const rawProxy = `http://proxy-user:proxy-password@127.0.0.1:${proxyPort}/path-secret?access_token=query-secret#fragment-secret`;
    const safeProxy = `http://127.0.0.1:${proxyPort}`;
    const proxyFile = join(dir, "proxy-snapshot.json");
    const proxyService = createService({
      config: {
        configFile: proxyFile,
        dshHome: join(dir, "proxy-snapshot-home"),
        authMode: "session",
        desktopAuth: false,
        proxy: rawProxy,
      },
      warn: () => {},
    });
    await proxyService.saveRuntime({});
    const proxySnapshot = await snapshotWithoutOrcaTerm(proxyService);
    assert.equal(proxySnapshot.proxy.configured, safeProxy, "configured 必须只保留代理 origin");
    assert.doesNotMatch(proxySnapshot.proxy.configured, /proxy-user|proxy-password|path-secret|access_token|query-secret|fragment-secret/);
    assert.equal(proxySnapshot.proxy.effective, safeProxy, "configured 与 effective 应使用同样的脱敏结果");
    assert.equal(proxySnapshot.proxy.reachable.ok, true, "代理探测应只连接本地测试服务");
    assert.equal(proxyService.getRuntime().proxy, rawProxy, "snapshot 不得破坏运行时代理原文");
    assert.equal(JSON.parse(await readFile(proxyFile, "utf8")).proxy, rawProxy, "snapshot 不得破坏已保存的代理原文");

    const modeService = createService({
      config: { dshHome: join(dir, "proxy-mode-home"), authMode: "session", desktopAuth: false, proxy: "direct" },
      warn: () => {},
    });
    const directSnapshot = await snapshotWithoutOrcaTerm(modeService);
    assert.equal(directSnapshot.proxy.configured, "direct", "direct 配置语义应保持不变");
    assert.equal(directSnapshot.proxy.effective, "");
    assert.equal(directSnapshot.proxy.reachable, null);

    process.env.ORCATERM_PROXY = rawProxy;
    modeService.getRuntime().proxy = "auto";
    const autoSnapshot = await snapshotWithoutOrcaTerm(modeService);
    assert.equal(autoSnapshot.proxy.configured, "auto", "auto 应展示配置模式而非解析后的代理 URL");
    assert.equal(autoSnapshot.proxy.effective, safeProxy);

    // 空值不能通过配置校验，直接改测试运行时以覆盖快照的既有空值语义。
    modeService.getRuntime().proxy = "";
    const emptySnapshot = await snapshotWithoutOrcaTerm(modeService);
    assert.equal(emptySnapshot.proxy.configured, "");
    assert.equal(emptySnapshot.proxy.effective, "");
    assert.equal(emptySnapshot.proxy.reachable, null);
  } finally {
    if (previousOrcaTermProxy === undefined) delete process.env.ORCATERM_PROXY;
    else process.env.ORCATERM_PROXY = previousOrcaTermProxy;
    await new Promise((resolve) => proxyServer.close(resolve));
  }

  // saveRuntime：严格拒绝整个非法 patch，不写盘、不注入同批次的其他字段。
  const strictFile = join(dir, "strict.json");
  const strictService = createService({
    config: { configFile: strictFile, contextWindow: 4096, model: "stable-model" },
    warn: () => {},
  });
  const invalidPatches = [
    ["contextWindow", 0.5], ["contextWindow", 0], ["contextWindow", Number.NaN],
    ["maxRetries", -1], ["maxRetries", 1.5], ["maxRetries", Number.POSITIVE_INFINITY],
    ["connectTimeoutMs", 0], ["connectTimeoutMs", 1.5],
    ["streamTotalTimeoutMs", -1], ["streamTotalTimeoutMs", 1.5],
    ["streamTotalTimeoutMs", 2_147_483_648], ["streamTotalTimeoutMs", "240000"],
    ["streamHardTimeoutMs", -1], ["streamHardTimeoutMs", 1.5], ["streamHardTimeoutMs", "1800000"],
    ["streamIdleTimeoutMs", -1], ["streamIdleTimeoutMs", 1.5], ["streamIdleTimeoutMs", "120000"],
    ["titleTimeoutMs", -1], ["titleTimeoutMs", 2_147_483_648],
    ["contextTrimChars", -1], ["contextTrimChars", 0.5],
    ["cdpPort", 0], ["cdpPort", 1.5], ["cdpPort", 65536], ["cdpPort", "9223"],
    ["reasoningEffort", "turbo"], ["authMode", "manual"],
    ["desktopAuth", "false"], ["showReasoning", 0], ["enableTools", "true"], ["enableImages", null],
    ["model", ""], ["model", 1], ["fallbackModel", {}],
    ["disabledModels", "m"], ["disabledModels", ["m", 1]],
    ["proxy", ""], ["proxy", "ftp://127.0.0.1:21"], ["proxy", {}],
    ["orcatermExe", 1], ["cookie", []], ["uin", 1], ["skey", false],
  ];
  for (const [field, value] of invalidPatches) {
    await assert.rejects(
      strictService.saveRuntime({ model: "must-not-leak", [field]: value }),
      (error) => error?.code === "INVALID_CONFIG" && error?.field === field,
      `${field} 应明确拒绝`,
    );
    assert.equal(strictService.getRuntime().model, "stable-model", `${field} 非法时不得注入其他字段`);
    assert.equal(strictService.getRuntime().contextWindow, 4096, `${field} 非法时不得修改运行时`);
  }
  await assert.rejects(strictService.saveRuntime({ unknownField: 1 }), { code: "INVALID_CONFIG", field: "unknownField" });
  await assert.rejects(strictService.saveRuntime(null), { code: "INVALID_CONFIG", field: "config" });
  await assert.rejects(readFile(strictFile, "utf8"), { code: "ENOENT" });

  await strictService.saveRuntime(boundaryConfig);
  const strictSaved = JSON.parse(await readFile(strictFile, "utf8"));
  assert.equal(strictSaved.contextWindow, 1);
  assert.equal(strictSaved.cdpPort, 65535);
  assert.equal(strictSaved.maxRetries, 0);
  assert.equal(strictSaved.streamTotalTimeoutMs, 1, "严格保存应接受流总超时（0 以下才非法）");
  assert.equal(strictSaved.disabledModels[0], "disabled-model");
  await strictService.saveRuntime({ streamTotalTimeoutMs: 2_147_483_647 });
  assert.equal(JSON.parse(await readFile(strictFile, "utf8")).streamTotalTimeoutMs, 2_147_483_647, "严格保存应接受流总超时上界");
  // 0 = 不限制：严格保存也必须接受 0 并原样落盘，不能被当作非法值改写为默认值。
  await strictService.saveRuntime({ streamTotalTimeoutMs: 0, streamHardTimeoutMs: 0, streamIdleTimeoutMs: 0 });
  const zeroSaved = JSON.parse(await readFile(strictFile, "utf8"));
  assert.equal(zeroSaved.streamTotalTimeoutMs, 0, "严格保存应接受流总超时 0（不限制）");
  assert.equal(zeroSaved.streamHardTimeoutMs, 0, "严格保存应接受流硬顶 0（不限制）");
  assert.equal(zeroSaved.streamIdleTimeoutMs, 0, "严格保存应接受流空闲预算 0（不限制）");
  const persistedBefore = await readFile(strictFile, "utf8");
  await assert.rejects(strictService.saveRuntime({ contextWindow: 0.5 }), { code: "INVALID_CONFIG" });
  assert.equal(await readFile(strictFile, "utf8"), persistedBefore, "非法补丁不得改写已有磁盘配置");

  // 初始配置中的禁用 fallback 应先自动清空，之后的显式保存只需拒绝新增的跨字段冲突。
  const initialCrossFieldFile = join(dir, "initial-cross-field.json");
  const initialCrossFieldService = createService({
    config: {
      configFile: initialCrossFieldFile,
      model: "model-a",
      fallbackModel: "model-b",
      disabledModels: ["model-b"],
    },
    warn: () => {},
  });
  assert.equal(initialCrossFieldService.getRuntime().fallbackModel, "", "初始配置的禁用 fallback 必须自动清空");
  await initialCrossFieldService.saveRuntime({ showReasoning: false });
  assert.equal(JSON.parse(await readFile(initialCrossFieldFile, "utf8")).showReasoning, false, "修正后的初始配置应允许保存");
  assert.equal(initialCrossFieldService.getRuntime().fallbackModel, "", "保存其它字段不得恢复禁用 fallback");

  const crossFieldFile = join(dir, "cross-field.json");
  const crossFieldRaw = JSON.stringify({
    model: "disabled-model",
    fallbackModel: "disabled-fallback",
    disabledModels: ["disabled-model", "disabled-fallback"],
    reasoningEffort: "low",
  }, null, 2);
  await writeFile(crossFieldFile, crossFieldRaw);
  const crossFieldService = createService({ config: { configFile: crossFieldFile }, warn: () => {} });
  await crossFieldService.ready();
  assert.equal(crossFieldService.getRuntime().model, "disabled-model", "磁盘配置的跨字段冲突仍按既有边界容错");
  await assert.rejects(
    crossFieldService.saveRuntime({ reasoningEffort: "high" }),
    { code: "INVALID_CONFIG", field: "model" },
  );
  await assert.rejects(
    crossFieldService.saveRuntime({ model: "enabled-model", fallbackModel: "disabled-fallback" }),
    { code: "INVALID_CONFIG", field: "fallbackModel" },
  );
  assert.equal(await readFile(crossFieldFile, "utf8"), crossFieldRaw, "跨字段拒绝不得改写磁盘配置");
  assert.equal(crossFieldService.getRuntime().model, "disabled-model", "跨字段拒绝不得注入部分补丁");
  assert.equal(crossFieldService.getRuntime().reasoningEffort, "low", "跨字段拒绝不得提交同批次其他字段");
  await crossFieldService.saveRuntime({ disabledModels: [], model: "enabled-model", showReasoning: true });
  const repairedCrossField = JSON.parse(await readFile(crossFieldFile, "utf8"));
  assert.deepEqual(repairedCrossField.disabledModels, [], "修正禁用列表后合法保存应恢复可用");
  assert.equal(repairedCrossField.model, "enabled-model", "修正后的当前模型应持久化");
  assert.equal(repairedCrossField.showReasoning, true, "失败保存不得毒化后续队列任务");

  // testModel：即使 reader.read 不响应 AbortSignal，总超时也必须通过 race + cancel 生效。
  const originalFetch = globalThis.fetch;
  let cancelReason = null;
  let cancelCalls = 0;
  let seenHeaders = null;
  globalThis.fetch = async (_url, init) => {
    seenHeaders = init.headers;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: {
        getReader: () => ({
          read: () => new Promise(() => {}),
          cancel(reason) { cancelCalls += 1; cancelReason = reason; },
        }),
      },
    };
  };
  try {
    const timeoutService = createService({
      config: { dshHome: join(dir, "timeout-home"), authMode: "console", uin: "1", skey: "s", proxy: "none" },
      warn: () => {},
      getAttributionHeaders: () => ({ "user-agent": "attribution-test/1" }),
    });
    const started = Date.now();
    const result = await timeoutService.testModel("timeout-model", { timeoutMs: 40 });
    assert.equal(result.ok, false);
    assert.equal(result.error, "超时");
    assert.ok(Date.now() - started < 2000, "阻塞 reader.read 不能绕过总超时");
    assert.equal(cancelReason?.name, "TimeoutError", "超时必须取消 reader");
    assert.equal(cancelCalls, 1, "reader 只能取消一次");
    assert.equal(seenHeaders["user-agent"], "attribution-test/1", "宿主 attribution 可通过轻量注入使用");
  } finally {
    globalThis.fetch = originalFetch;
  }

  const previousDshHome = process.env.DSH_HOME;
  const envHome = join(dir, "env-home");
  const configHome = join(dir, "config-home");
  process.env.DSH_HOME = envHome;
  try {
    const envService = createService({ config: {}, warn: () => {} });
    assert.equal(envService.dshHome, envHome, "默认数据目录应遵循 DSH_HOME");
    assert.equal(envService.configFile, join(envHome, "orcaterm-connect-config.json"));
    assert.equal(envService.cookieFile, join(envHome, "orcaterm-cookie.txt"));
    assert.equal(envService.attachmentsDir, join(envHome, "attachments"));
    assert.equal(envService.usage.file, join(envHome, "orcaterm-connect-usage.json"));

    await envService.saveRuntime({ model: "env-home-model" });
    assert.equal(
      JSON.parse(await readFile(envService.configFile, "utf8")).model,
      "env-home-model",
      "配置应写入 DSH_HOME",
    );
    await envService.saveCredential({ kind: "session", cookie: "__Secure-ot_session=abc" });
    assert.equal(
      await readFile(envService.cookieFile, "utf8"),
      "__Secure-ot_session=abc",
      "会话凭证应写入 DSH_HOME",
    );

    const staleSessionFile = join(dir, "stale-session-config.json");
    const staleCookieFile = join(dir, "stale-session-cookie.txt");
    const staleSessionService = createService({
      config: {
        configFile: staleSessionFile,
        cookieFile: staleCookieFile,
        authMode: "session",
        desktopAuth: false,
        cookie: "__Secure-ot_session=old-session",
      },
      warn: () => {},
    });
    await staleSessionService.saveCredential({ kind: "session", cookie: "__Secure-ot_session=new-session" });
    assert.equal(staleSessionService.getRuntime().cookie, "__Secure-ot_session=new-session", "保存新 session 后必须更新运行时旧凭证");
    assert.equal((await staleSessionService.resolveCredential()).cookie, "__Secure-ot_session=new-session", "session 模式实际候选必须使用新凭证");
    assert.equal(JSON.parse(await readFile(staleSessionFile, "utf8")).cookie, "__Secure-ot_session=new-session", "新 session 必须持久化并覆盖旧配置");
    assert.equal(await readFile(staleCookieFile, "utf8"), "__Secure-ot_session=new-session", "cookie 文件也必须保存新 session");

    // 非法凭证必须在任何写盘前拒绝，不能清掉或部分覆盖旧 session/console 凭证。
    const credentialHome = join(dir, "credential-validation-home");
    const credentialConfigFile = join(dir, "credential-validation-config.json");
    const credentialCookieFile = join(dir, "credential-validation-cookie.txt");
    const credentialCacheFile = join(credentialHome, "orcaterm-token.json");
    await mkdir(credentialHome, { recursive: true });
    const oldCredentialConfig = JSON.stringify({
      cookie: "__Secure-ot_session=old-session",
      uin: "old-uin",
      skey: "old-skey",
      model: "stable-model",
    }, null, 2);
    await writeFile(credentialConfigFile, oldCredentialConfig);
    await writeFile(credentialCookieFile, "__Secure-ot_session=old-session");
    await writeFile(credentialCacheFile, '{"token":"old-cache"}');
    const credentialService = createService({
      config: {
        dshHome: credentialHome,
        configFile: credentialConfigFile,
        cookieFile: credentialCookieFile,
        authMode: "session",
        desktopAuth: false,
      },
      warn: () => {},
    });
    await credentialService.ready();
    const assertCredentialUnchanged = async () => {
      assert.equal(await readFile(credentialConfigFile, "utf8"), oldCredentialConfig, "非法凭证不得改写配置");
      assert.equal(await readFile(credentialCookieFile, "utf8"), "__Secure-ot_session=old-session", "非法凭证不得改写 cookie 文件");
      assert.equal(await readFile(credentialCacheFile, "utf8"), '{"token":"old-cache"}', "非法凭证不得清空 token 缓存");
      assert.equal(credentialService.getRuntime().cookie, "__Secure-ot_session=old-session", "非法凭证不得改写内存 session");
      assert.equal(credentialService.getRuntime().uin, "old-uin", "非法凭证不得改写内存 uin");
      assert.equal(credentialService.getRuntime().skey, "old-skey", "非法凭证不得改写内存 skey");
    };
    const invalidSessions = [
      "", "   ", "not-a-session", "__Secure-ot_session=",
      "__Secure-ot_session=bad%20value", "__Secure-ot_session=bad%3Bvalue",
      "__Secure-ot_session=bad%00value", "__Secure-ot_session=bad\r\nX-Injected: yes",
      123, null, undefined,
    ];
    for (const cookie of invalidSessions) {
      await assert.rejects(
        credentialService.saveCredential({ kind: "session", cookie }),
        (error) => error?.code === "INVALID_CONFIG" && error?.field === "cookie",
        `非法 session 应返回配置错误：${String(cookie)}`,
      );
      await assertCredentialUnchanged();
    }
    const invalidConsoleCredentials = [
      [{ uin: "", skey: "new-skey" }, "uin"],
      [{ uin: "new-uin", skey: "" }, "skey"],
      [{ uin: "   ", skey: "new-skey" }, "uin"],
      [{ uin: "new-uin", skey: "   " }, "skey"],
      [{ uin: "123; injected=value", skey: "new-skey" }, "uin"],
      [{ uin: "new-uin", skey: "bad\r\nX-Injected: yes" }, "skey"],
      [{ uin: "bad\0uin", skey: "new-skey" }, "uin"],
      [{ uin: "bad\u0085uin", skey: "new-skey" }, "uin"],
      [{ uin: 123, skey: "new-skey" }, "uin"],
      [{ uin: "new-uin", skey: null }, "skey"],
      [{ skey: "new-skey" }, "uin"],
      [{ uin: "new-uin" }, "skey"],
    ];
    for (const [patch, field] of invalidConsoleCredentials) {
      await assert.rejects(
        credentialService.saveCredential({ kind: "console", ...patch }),
        (error) => error?.code === "INVALID_CONFIG" && error?.field === field,
        `非法 console ${field} 应返回配置错误`,
      );
      await assertCredentialUnchanged();
    }
    await assert.rejects(
      credentialService.saveCredential({ kind: "unknown" }),
      { code: "INVALID_CONFIG", field: "kind" },
    );
    await assertCredentialUnchanged();

    // 合法既有格式继续兼容：完整 Cookie、裸 UUID.base64url 值，以及带 = 的 skey。
    const bareSession = "123e4567-e89b-12d3-a456-426614174000.abcdefghijklmnopqrstuvwxyz123456";
    await credentialService.saveCredential({ kind: "session", cookie: `other=1; __Secure-ot_session=${bareSession}; trailing=2` });
    assert.equal(credentialService.getRuntime().cookie, `__Secure-ot_session=${bareSession}`, "完整 Cookie 应提取并保存 session");
    await credentialService.saveCredential({ kind: "session", cookie: bareSession });
    assert.equal(await readFile(credentialCookieFile, "utf8"), `__Secure-ot_session=${bareSession}`, "裸 session 值应继续兼容");
    await credentialService.saveCredential({ kind: "console", uin: " 123 ", skey: "abc=def" });
    assert.equal(credentialService.getRuntime().uin, "123", "合法 uin 应去除首尾空白");
    assert.equal(credentialService.getRuntime().skey, "abc=def", "合法 skey 的 = 应保留");
    assert.equal(credentialService.getRuntime().cookie, `__Secure-ot_session=${bareSession}`, "保存 console 凭证不得清掉 session");

    // 凭证获取与强制续期必须使用调用方绑定的代理，不能被 live 配置改写。
    const proxySnapshotHome = join(dir, "credential-proxy-snapshot-home");
    await mkdir(proxySnapshotHome, { recursive: true });
    const originalFetch = globalThis.fetch;
    let directCredentialCalls = 0;
    globalThis.fetch = async () => {
      directCredentialCalls += 1;
      return new Response(JSON.stringify({
        data: { Response: { Code: 0, AccessToken: "snapshot-access-token", ExpiresIn: 7200 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const proxySnapshotService = createService({
        config: {
          dshHome: proxySnapshotHome,
          configFile: join(proxySnapshotHome, "config.json"),
          cookieFile: join(proxySnapshotHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: "__Secure-ot_session=123e4567-e89b-12d3-a456-426614174000.abcdefghijklmnopqrstuvwxyz123456",
          proxy: "none",
        },
        warn: () => {},
      });
      await proxySnapshotService.ready();
      await proxySnapshotService.saveRuntime({ proxy: "http://127.0.0.1:1" });
      const acquired = await proxySnapshotService.acquireToken({ proxyMode: "none" });
      assert.equal(acquired.token, "snapshot-access-token", "绑定 none 的凭证获取不得改走 live 失效代理");
      const refreshed = await proxySnapshotService.forceRefreshToken({ proxyMode: "none" });
      assert.equal(refreshed.token, "snapshot-access-token", "绑定 none 的强制续期不得改走 live 失效代理");
      assert.equal(directCredentialCalls, 2, "凭证获取与强制续期应各发起一次直连");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // testModel：调用期间修改 live proxy，凭证获取与上游请求仍须使用入口 proxy。
    const testModelProxyHome = join(dir, "test-model-proxy-home");
    await mkdir(testModelProxyHome, { recursive: true });
    const testModelOriginalFetch = globalThis.fetch;
    const testModelCalls = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      testModelCalls.push(url);
      if (url.includes("action=OAuthIssueAccessToken")) return tokenResponse("test-model-access-token");
      assert.match(url, /\/assistant\/chat\?/);
      return new Response('data: {"content":"你好"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    try {
      const testModelProxyService = createService({
        config: {
          dshHome: testModelProxyHome,
          configFile: join(testModelProxyHome, "config.json"),
          cookieFile: join(testModelProxyHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: placeholderSessionCookie,
          proxy: "none",
        },
        warn: () => {},
      });
      await testModelProxyService.ready();
      const pendingTest = testModelProxyService.testModel("test-model", { timeoutMs: 2000 });
      testModelProxyService.getRuntime().proxy = "http://127.0.0.1:1";
      const testResult = await pendingTest;
      assert.equal(testResult.ok, true, `入口代理应覆盖 live proxy：${testResult.error}`);
      assert.equal(testModelCalls.length, 2, "凭证获取与 upstreamFetch 应各直连一次");
      assert.match(testModelCalls[0], /action=OAuthIssueAccessToken/);
      assert.match(testModelCalls[1], /\/assistant\/chat\?/);
    } finally {
      globalThis.fetch = testModelOriginalFetch;
    }

    // forceRefreshToken 只清凭证冷却，代理出口冷却必须继续阻断同出口刷新。
    const cooldownHome = join(dir, "force-refresh-cooldown-home");
    await mkdir(cooldownHome, { recursive: true });
    const cooldownOriginalFetch = globalThis.fetch;
    let cooldownFetchCalls = 0;
    globalThis.fetch = async () => {
      cooldownFetchCalls += 1;
      return tokenResponse("cooldown-test-token");
    };
    try {
      const cooldownService = createService({
        config: {
          dshHome: cooldownHome,
          configFile: join(cooldownHome, "config.json"),
          cookieFile: join(cooldownHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: placeholderSessionCookie,
          proxy: "none",
        },
        warn: () => {},
      });
      await cooldownService.ready();
      const acquired = await cooldownService.acquireToken({ proxyMode: "none" });
      cooldownService.markTokenRejected(acquired.token, "credential-cooldown-sentinel");
      await assert.rejects(
        cooldownService.acquireToken({ proxyMode: "none" }),
        (error) => error?.code === "INVALID_CREDENTIAL" && error.message.includes("token 已被上游拒绝"),
      );
      const proxyFailure = Object.assign(new Error("proxy-cooldown-sentinel"), { code: "ERR_PROXY_AUTHENTICATION" });
      assert.equal(cooldownService.recordProxyFailure(acquired.cred, "none", proxyFailure), true);
      await assert.rejects(
        cooldownService.forceRefreshToken({ proxyMode: "none" }),
        (error) => error?.code === "INVALID_CREDENTIAL"
          && error.message.includes("proxy-cooldown-sentinel")
          && !error.message.includes("token 已被上游拒绝"),
        "强制续期应清除凭证冷却，但保留代理出口冷却",
      );
      assert.equal(cooldownFetchCalls, 1, "保留的代理冷却不得再次发起刷新请求");
      assert.equal(cooldownService.getProxyCooldown(acquired.cred, "none")?.reason, "proxy-cooldown-sentinel");
    } finally {
      globalThis.fetch = cooldownOriginalFetch;
    }

    // 并发续期按代理隔离；代理 401 不能误冷凭证，也不能清掉另一代理刚拿到的有效缓存。
    const concurrentProxyHome = join(dir, "credential-concurrent-proxy-home");
    await mkdir(concurrentProxyHome, { recursive: true });
    const concurrentOriginalFetch = globalThis.fetch;
    let releaseDirectFetch;
    let markDirectStarted;
    let releaseProxyResponse;
    let markProxyStarted;
    const directFetchGate = new Promise((resolve) => { releaseDirectFetch = resolve; });
    const directFetchStarted = new Promise((resolve) => { markDirectStarted = resolve; });
    const proxyResponseGate = new Promise((resolve) => { releaseProxyResponse = resolve; });
    const proxyRequestStarted = new Promise((resolve) => { markProxyStarted = resolve; });
    const authProxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        markProxyStarted();
        proxyResponseGate.then(() => socket.end(
          "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ));
      });
    });
    await new Promise((resolve, reject) => authProxy.once("error", reject).listen(0, "127.0.0.1", resolve));
    const authProxyUrl = `http://127.0.0.1:${authProxy.address().port}`;
    let concurrentDirectCalls = 0;
    globalThis.fetch = async () => {
      concurrentDirectCalls += 1;
      markDirectStarted();
      await directFetchGate;
      return new Response(JSON.stringify({
        data: { Response: { Code: 0, AccessToken: "concurrent-snapshot-token", ExpiresIn: 7200 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const concurrentProxyService = createService({
        config: {
          dshHome: concurrentProxyHome,
          configFile: join(concurrentProxyHome, "config.json"),
          cookieFile: join(concurrentProxyHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: "__Secure-ot_session=123e4567-e89b-12d3-a456-426614174000.abcdefghijklmnopqrstuvwxyz123456",
          proxy: "none",
        },
        warn: () => {},
      });
      await concurrentProxyService.ready();
      const directAcquire = concurrentProxyService.acquireToken({ proxyMode: "none" });
      await directFetchStarted;
      const proxiedAcquire = concurrentProxyService.acquireToken({ proxyMode: authProxyUrl });
      const proxiedOutcome = proxiedAcquire.then(
        () => ({ status: "fulfilled" }),
        () => ({ status: "rejected" }),
      );
      let contactTimer;
      const proxyContacted = await Promise.race([
        proxyRequestStarted.then(() => true),
        new Promise((resolve) => { contactTimer = setTimeout(() => resolve(false), 1000); }),
      ]);
      clearTimeout(contactTimer);
      assert.equal(proxyContacted, true, "显式代理调用必须独立发起，不得复用直连续期");
      releaseDirectFetch();
      const directResult = await directAcquire;
      assert.equal(directResult.token, "concurrent-snapshot-token", "直连凭证获取应正常完成");
      releaseProxyResponse();
      assert.equal((await proxiedOutcome).status, "rejected", "代理 401 应只让该代理调用失败");
      const failedProxySnapshot = await snapshotWithoutOrcaTerm(concurrentProxyService);
      assert.equal(failedProxySnapshot.token.present, true, "代理失败后、重新获取前 snapshot 必须保留直连 token");
      assert.equal(concurrentDirectCalls, 1, "snapshot 不得触发凭证续期");
      const cachedResult = await concurrentProxyService.acquireToken({ proxyMode: "none" });
      assert.equal(cachedResult.token, "concurrent-snapshot-token", "另一代理失败不得清掉有效缓存");
      assert.equal(concurrentDirectCalls, 1, "有效缓存应被后续直连调用复用");
    } finally {
      releaseDirectFetch();
      releaseProxyResponse();
      await new Promise((resolve) => authProxy.close(() => resolve()));
      globalThis.fetch = concurrentOriginalFetch;
    }

    // 代理通道失败只冷却该出口，不能阻止同一凭证改用其它可用代理。
    const recoveryProxyHome = join(dir, "credential-proxy-recovery-home");
    await mkdir(recoveryProxyHome, { recursive: true });
    const recoveryOriginalFetch = globalThis.fetch;
    let recoveryDirectCalls = 0;
    globalThis.fetch = async () => {
      recoveryDirectCalls += 1;
      return new Response(JSON.stringify({
        data: { Response: { Code: 0, AccessToken: "recovery-token", ExpiresIn: 7200 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const recoveryProxyService = createService({
        config: {
          dshHome: recoveryProxyHome,
          configFile: join(recoveryProxyHome, "config.json"),
          cookieFile: join(recoveryProxyHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: "__Secure-ot_session=123e4567-e89b-12d3-a456-426614174000.abcdefghijklmnopqrstuvwxyz123456",
          proxy: "none",
        },
        warn: () => {},
      });
      await recoveryProxyService.ready();
      await assert.rejects(recoveryProxyService.acquireToken({ proxyMode: "http://127.0.0.1:1" }));
      const recovered = await recoveryProxyService.acquireToken({ proxyMode: "none" });
      assert.equal(recovered.token, "recovery-token", "一个代理失败后，另一代理必须能重新获取凭证");
      assert.equal(recoveryDirectCalls, 1, "恢复请求应实际直连一次，而非被跨代理冷却拦截");

      recoveryProxyService.markTokenRejected(recovered.token, "HTTP 401");
      await assert.rejects(recoveryProxyService.acquireToken({ proxyMode: "none" }));
      const realNow = Date.now;
      Date.now = () => realNow() + 61_000;
      try {
        const rejectedSnapshot = await snapshotWithoutOrcaTerm(recoveryProxyService);
        assert.equal(rejectedSnapshot.credentialChain[0]?.cooledDown, true, "拒 token 状态应覆盖 token registry 的完整观察期");
      } finally {
        Date.now = realNow;
      }
    } finally {
      globalThis.fetch = recoveryOriginalFetch;
    }

    // none/direct 是同一出口，并发续期仍应共享，避免重复使用轮换 refresh token。
    const aliasProxyHome = join(dir, "credential-proxy-alias-home");
    await mkdir(aliasProxyHome, { recursive: true });
    const aliasOriginalFetch = globalThis.fetch;
    let releaseAliasFetch;
    let markAliasStarted;
    const aliasFetchGate = new Promise((resolve) => { releaseAliasFetch = resolve; });
    const aliasFetchStarted = new Promise((resolve) => { markAliasStarted = resolve; });
    let aliasDirectCalls = 0;
    globalThis.fetch = async () => {
      aliasDirectCalls += 1;
      markAliasStarted();
      await aliasFetchGate;
      return new Response(JSON.stringify({
        data: { Response: { Code: 0, AccessToken: "alias-token", ExpiresIn: 7200 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const aliasProxyService = createService({
        config: {
          dshHome: aliasProxyHome,
          configFile: join(aliasProxyHome, "config.json"),
          cookieFile: join(aliasProxyHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: "__Secure-ot_session=123e4567-e89b-12d3-a456-426614174000.abcdefghijklmnopqrstuvwxyz123456",
          proxy: "none",
        },
        warn: () => {},
      });
      await aliasProxyService.ready();
      const liveAcquire = aliasProxyService.acquireToken();
      await aliasFetchStarted;
      const directAcquire = aliasProxyService.acquireToken({ proxyMode: "direct" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      releaseAliasFetch();
      const aliasResults = await Promise.allSettled([liveAcquire, directAcquire]);
      assert.deepEqual(aliasResults.map((result) => result.status), ["fulfilled", "fulfilled"], "live none/direct 并发获取都应成功");
      assert.equal(aliasDirectCalls, 1, "无参 live 调用与 direct 别名必须共享同一次续期请求");
    } finally {
      releaseAliasFetch();
      globalThis.fetch = aliasOriginalFetch;
    }

    // auto 解析到不同代理 URL 时，并发刷新必须按实际出口隔离。
    const autoProxyHome = join(dir, "credential-auto-proxy-home");
    await mkdir(autoProxyHome, { recursive: true });
    const autoOriginalFetch = globalThis.fetch;
    const previousAutoProxy = process.env.ORCATERM_PROXY;
    let autoDirectCalls = 0;
    globalThis.fetch = async () => {
      autoDirectCalls += 1;
      throw new Error("auto 代理测试不得直连");
    };
    let releaseFirstProxy;
    let markFirstProxyStarted;
    let markSecondProxyStarted;
    const firstProxyGate = new Promise((resolve) => { releaseFirstProxy = resolve; });
    const firstProxyStarted = new Promise((resolve) => { markFirstProxyStarted = resolve; });
    const secondProxyStarted = new Promise((resolve) => { markSecondProxyStarted = resolve; });
    const connect401 = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const firstProxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        markFirstProxyStarted();
        firstProxyGate.then(() => socket.end(connect401));
      });
    });
    const secondProxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        markSecondProxyStarted();
        socket.end(connect401);
      });
    });
    const waitForProxy = async (started, message) => {
      let timer;
      const contacted = await Promise.race([
        started.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2000); }),
      ]);
      clearTimeout(timer);
      assert.equal(contacted, true, message);
    };
    try {
      await Promise.all([
        new Promise((resolve, reject) => firstProxy.once("error", reject).listen(0, "127.0.0.1", resolve)),
        new Promise((resolve, reject) => secondProxy.once("error", reject).listen(0, "127.0.0.1", resolve)),
      ]);
      const autoProxyService = createService({
        config: {
          dshHome: autoProxyHome,
          configFile: join(autoProxyHome, "config.json"),
          cookieFile: join(autoProxyHome, "cookie.txt"),
          authMode: "session",
          desktopAuth: false,
          cookie: placeholderSessionCookie,
          proxy: "auto",
        },
        warn: () => {},
      });
      await autoProxyService.ready();
      process.env.ORCATERM_PROXY = `http://127.0.0.1:${firstProxy.address().port}`;
      const firstAcquire = autoProxyService.acquireToken();
      await waitForProxy(firstProxyStarted, "首个 auto 出口必须发起 CONNECT");
      process.env.ORCATERM_PROXY = `http://127.0.0.1:${secondProxy.address().port}`;
      const secondAcquire = autoProxyService.acquireToken();
      const outcomesPromise = Promise.allSettled([firstAcquire, secondAcquire]);
      await waitForProxy(secondProxyStarted, "不同 auto 出口不得复用首个刷新 Promise");
      releaseFirstProxy();
      const outcomes = await outcomesPromise;
      assert.deepEqual(outcomes.map((outcome) => outcome.status), ["rejected", "rejected"], "两个出口应各自处理 CONNECT 401");
      assert.equal(autoDirectCalls, 0, "auto 环境代理失败不得静默直连");
    } finally {
      releaseFirstProxy();
      if (previousAutoProxy === undefined) delete process.env.ORCATERM_PROXY;
      else process.env.ORCATERM_PROXY = previousAutoProxy;
      globalThis.fetch = autoOriginalFetch;
      await Promise.all([
        new Promise((resolve) => firstProxy.close(resolve)),
        new Promise((resolve) => secondProxy.close(resolve)),
      ]);
    }

    await envService.usage.record({ model: "m1", ok: true, ms: 1 });
    assert.equal(
      JSON.parse(await readFile(envService.usage.file, "utf8")).version,
      1,
      "用量统计应写入 DSH_HOME",
    );

    const explicitService = createService({ config: { dshHome: configHome }, warn: () => {} });
    assert.equal(explicitService.dshHome, configHome, "显式 dshHome 应优先于环境变量");
    assert.equal(explicitService.configFile, join(configHome, "orcaterm-connect-config.json"));
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
  }

  console.log(`SERVICE CONFIG TESTS PASSED (${passedAssertionCount} assertions)`);
} finally {
  if (previousCdpPort === undefined) delete process.env.ORCATERM_CDP_PORT;
  else process.env.ORCATERM_CDP_PORT = previousCdpPort;
  // Windows 上遗留句柄会让 rm 抛出 ENOTEMPTY/EPERM；清理失败不应把已通过的断言判成失败。
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
