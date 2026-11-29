/**
 * 面板 HTTP 数据桥的路由契约测试（node test/panel-api.test.mjs）。
 *
 * 拆分 index.js 后，/api/orcaterm-connect/* 全部路由搬到 panel-api.js。
 * 这里用假 service + 伪 req/res 固定住端点集合、方法判断、状态码与响应体字段，
 * 防止后续再拆分时 /cdp/status 被泛化的 /status 路由遮蔽。
 */
import { Readable } from "node:stream";
import { createPanelHandler } from "../panel-api.js";
import { createService, RuntimeConfigError } from "../service.js";

let ok = 0;
let bad = 0;
function assert(name, cond, extra = "") {
  if (cond) { ok++; console.log("PASS", name); }
  else { bad++; console.log("FAIL", name, extra); }
}

const desktop = () => ({
  enabled: true,
  paths: { bins: ["C:/a/bin.exe"], cookies: ["C:/a/user-data"] },
  oauth: { userId: "u1", accountType: 1, exp: 123, refreshToken: "r", source: "C:/a/bin.exe" },
  cookies: { path: "C:/a/user-data", names: ["skey"] },
});

let savedPatch = null;
const privateRuntime = { model: "m", disabledModels: ["m2"], proxy: "auto", streamTotalTimeoutMs: 240000, cookie: "session-secret", uin: "uin-secret", skey: "skey-secret" };
const service = {
  snapshot: async () => ({ config: { model: "m" }, proxy: { configured: "auto" } }),
  getModels: () => [{ id: "m1" }, { id: "m2" }],
  isDisabled: (id) => id === "m2",
  getRuntime: () => privateRuntime,
  getPublicRuntime: () => ({ model: privateRuntime.model, disabledModels: privateRuntime.disabledModels, proxy: privateRuntime.proxy, streamTotalTimeoutMs: privateRuntime.streamTotalTimeoutMs }),
  getEnabledModels: () => [{ id: "m1" }],
  setModelEnabled: async (id, enabled) => ({ changed: { id, enabled } }),
  detectDesktop: async () => desktop(),
  saveRuntime: async (patch) => {
    savedPatch = patch;
    if (patch.streamTotalTimeoutMs !== undefined) privateRuntime.streamTotalTimeoutMs = patch.streamTotalTimeoutMs;
  },
  saveCredential: async (p) => ({ saved: p.kind }),
  clearCredential: async () => ({ ok: true, cleared: true }),
  cdpStatus: async () => ({ port: 9223, alive: false }),
  launchCdp: async (p) => ({ ok: true, restart: p.restart }),
  fetchQuota: async () => ({ used: 1 }),
  fetchProfile: async () => ({ name: "n" }),
  testModel: async (m) => ({ ok: true, model: m }),
  // 档位解析与提示：真实 service 已提供，替身必须同形，否则路由退化为「无档位信息」而掩盖契约。
  resolveEffort: (model) => ({ model: model ?? privateRuntime.model, effort: "high", source: "default", fallback: false }),
  getEffortNotice: () => null,
  usage: { reset: async () => {} },
  bumpCdpCache: () => {},
};

let rejection;
const handler = createPanelHandler({ service, requestRejection: () => rejection });

async function call(path, method = "GET", body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const request = Readable.from(chunks);
  request.url = path;
  request.method = method;
  const res = { status: 0, payload: null };
  const response = {
    writeHead(status) { res.status = status; },
    end(text) {
      try { res.payload = JSON.parse(text); }
      catch { res.payload = text; }
    },
  };
  await handler(request, response);
  return res;
}

rejection = 401;
let r = await call("/api/orcaterm-connect/status");
assert("未认证请求返回 401", r.status === 401 && r.payload === "unauthorized", JSON.stringify(r));
rejection = 403;
r = await call("/api/orcaterm-connect/status");
assert("跨站或不受信请求返回 403", r.status === 403 && r.payload === "forbidden", JSON.stringify(r));
rejection = undefined;

r = await call("/api/orcaterm-connect/status");
assert("status 200 + ok", r.status === 200 && r.payload.ok === true, JSON.stringify(r));
assert("status 透传 snapshot", r.payload.config.model === "m");

r = await call("/api/orcaterm-connect/models");
assert("models 列表 + enabled 标记", r.payload.models.length === 2 && r.payload.models[1].enabled === false);
assert("models disabledModels/enabledCount", r.payload.disabledModels[0] === "m2" && r.payload.enabledCount === 1);
assert(
  "models 暴露档位枚举（带显示名）与当前模型档位",
  Array.isArray(r.payload.options?.reasoningEfforts)
    && r.payload.options.reasoningEfforts.some((item) => item.id === "high" && Boolean(item.name))
    && r.payload.effort?.effort === "high",
  JSON.stringify({ options: r.payload.options, effort: r.payload.effort }),
);

// 档位方法是面板附加信息：老版本 service 缺失时必须降级为 null，而不是 500 或丢失主数据。
const originalResolveEffort = service.resolveEffort;
const originalEffortNotice = service.getEffortNotice;
delete service.resolveEffort;
delete service.getEffortNotice;
r = await call("/api/orcaterm-connect/models");
assert(
  "service 缺 resolveEffort 时 models 仍 200 且档位降级为 null",
  r.status === 200 && r.payload.ok === true && r.payload.models.length === 2 && r.payload.effort === null,
  JSON.stringify(r),
);
savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST", { model: "m1" });
assert(
  "service 缺档位方法时 config 仍 200 并降级为 null",
  r.status === 200 && r.payload.ok === true && r.payload.effort === null && r.payload.effortNotice === null && savedPatch?.model === "m1",
  JSON.stringify(r),
);
service.resolveEffort = originalResolveEffort;
service.getEffortNotice = originalEffortNotice;
// 方法存在但抛错时必须照常上抛（500 + 通用消息），容错不得吞掉真实缺陷。
service.resolveEffort = () => { throw new Error("effort boom"); };
r = await call("/api/orcaterm-connect/models");
assert(
  "resolveEffort 抛错不被容错吞掉",
  r.status === 500 && r.payload.ok === false && r.payload.error === "内部服务器错误",
  JSON.stringify(r),
);
service.resolveEffort = originalResolveEffort;

r = await call("/api/orcaterm-connect/models/toggle", "POST", { id: "m2", enabled: true });
assert("toggle 生效", r.payload.ok === true && r.payload.changed.id === "m2");
r = await call("/api/orcaterm-connect/models/toggle", "POST", {});
assert("toggle 缺 id 返回 400", r.status === 400);
r = await call("/api/orcaterm-connect/models/toggle", "POST", { id: "m2", enabled: "false" });
assert("toggle 非法 enabled 返回 400", r.status === 400);

savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST", {
  model: "m1", reasoningEffort: "high", showReasoning: true, enableTools: false,
  maxRetries: 2, proxy: "none", contextWindow: 1000, cdpPort: 9333, desktopAuth: true,
  streamTotalTimeoutMs: 360000,
});
assert("config 保存", r.status === 200 && r.payload.ok === true && savedPatch.model === "m1" && savedPatch.contextWindow === 1000);
assert("config 数值校验", savedPatch.cdpPort === 9333 && savedPatch.maxRetries === 2);
assert("config 流总超时保存与响应", savedPatch.streamTotalTimeoutMs === 360000 && r.payload.config.streamTotalTimeoutMs === 360000);
assert("config 响应不泄露凭证", !JSON.stringify(r.payload).includes("secret"));
assert(
  "config 响应回传生效档位与收敛提示字段",
  r.payload.effort?.effort === "high" && "effortNotice" in r.payload && r.payload.effortNotice === null,
  JSON.stringify({ effort: r.payload.effort, effortNotice: r.payload.effortNotice }),
);

savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST", {
  model: " boundary-model ", reasoningEffort: "medium", showReasoning: false, enableTools: true,
  enableImages: false, maxRetries: 0, fallbackModel: "", connectTimeoutMs: 1, streamTotalTimeoutMs: 2_147_483_647, titleTimeoutMs: 2,
  contextTrimChars: 0, authMode: "session", proxy: "http://127.0.0.1:7897", contextWindow: 8192,
  desktopAuth: false, cdpPort: 65535, orcatermExe: " C:\\OrcaTerm.exe ",
});
assert("config 合法边界值通过", r.status === 200 && savedPatch.model === "boundary-model");
assert("config 严格整数与字符串归一", savedPatch.contextWindow === 8192 && savedPatch.cdpPort === 65535 && savedPatch.orcatermExe === "C:\\OrcaTerm.exe");
assert("config 独立标题超时与零裁剪", savedPatch.titleTimeoutMs === 2 && savedPatch.contextTrimChars === 0);
assert("config 流总超时合法上界", savedPatch.streamTotalTimeoutMs === 2_147_483_647 && r.payload.config.streamTotalTimeoutMs === 2_147_483_647);

// 0 = 不限制：三个流超时键都必须被面板接受（旧实现把 0 判为非法）。
savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST", {
  streamTotalTimeoutMs: 0, streamHardTimeoutMs: 0, streamIdleTimeoutMs: 0,
});
assert(
  "config 流超时 0 表示不限制",
  r.status === 200
    && savedPatch?.streamTotalTimeoutMs === 0
    && savedPatch?.streamHardTimeoutMs === 0
    && savedPatch?.streamIdleTimeoutMs === 0,
);

const invalidConfigPatches = [
  [{ contextWindow: 0.5 }, "contextWindow"],
  [{ contextWindow: 1000.6 }, "contextWindow"],
  [{ contextWindow: 0 }, "contextWindow"],
  [{ cdpPort: 9223.5 }, "cdpPort"],
  [{ cdpPort: 0 }, "cdpPort"],
  [{ cdpPort: 65536 }, "cdpPort"],
  [{ cdpPort: "9223" }, "cdpPort"],
  [{ maxRetries: -1 }, "maxRetries"],
  [{ maxRetries: 1.5 }, "maxRetries"],
  [{ reasoningEffort: "turbo" }, "reasoningEffort"],
  [{ authMode: "manual" }, "authMode"],
  [{ connectTimeoutMs: 0 }, "connectTimeoutMs"],
  [{ streamTotalTimeoutMs: -1 }, "streamTotalTimeoutMs"],
  [{ streamTotalTimeoutMs: 1.5 }, "streamTotalTimeoutMs"],
  [{ streamTotalTimeoutMs: 2_147_483_648 }, "streamTotalTimeoutMs"],
  [{ streamTotalTimeoutMs: "240000" }, "streamTotalTimeoutMs"],
  [{ streamHardTimeoutMs: -1 }, "streamHardTimeoutMs"],
  [{ streamHardTimeoutMs: 1.5 }, "streamHardTimeoutMs"],
  [{ streamIdleTimeoutMs: -1 }, "streamIdleTimeoutMs"],
  [{ streamIdleTimeoutMs: "120000" }, "streamIdleTimeoutMs"],
  [{ titleTimeoutMs: 1.5 }, "titleTimeoutMs"],
  [{ contextTrimChars: -1 }, "contextTrimChars"],
  [{ model: "" }, "model"],
  [{ model: 1 }, "model"],
  [{ fallbackModel: {} }, "fallbackModel"],
  [{ desktopAuth: "false" }, "desktopAuth"],
  [{ showReasoning: 0 }, "showReasoning"],
  [{ enableTools: "true" }, "enableTools"],
  [{ enableImages: null }, "enableImages"],
  [{ proxy: "" }, "proxy"],
  [{ proxy: "ftp://127.0.0.1:21" }, "proxy"],
  [{ orcatermExe: 1 }, "orcatermExe"],
  [{ disabledModels: ["m1"] }, "disabledModels"],
  [{ cookie: "must-not-be-accepted" }, "cookie"],
  [{ unknownField: 1 }, "unknownField"],
];
for (const [body, field] of invalidConfigPatches) {
  savedPatch = null;
  r = await call("/api/orcaterm-connect/config", "POST", body);
  assert(`config 非法 ${field} 返回 400`, r.status === 400 && r.payload.ok === false && savedPatch === null, JSON.stringify(r));
}
savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST");
assert("config 缺 body 返回 400", r.status === 400 && savedPatch === null);
r = await call("/api/orcaterm-connect/config", "POST", []);
assert("config 数组 body 返回 400", r.status === 400 && savedPatch === null);
savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST", { model: "x".repeat(64 * 1024) });
assert("config 保留 64KB body limit 并返回 400", r.status === 400 && savedPatch === null);

r = await call("/api/orcaterm-connect/credential/save", "POST", { kind: "console", cookie: "a=b", uin: "1", skey: "s" });
assert("credential/save 只返回成功状态", r.payload.ok === true && r.payload.saved === undefined);
r = await call("/api/orcaterm-connect/credential/save", "POST", { kind: "session", cookie: 123 });
assert("credential/save 非法 cookie 返回 400", r.status === 400);
r = await call("/api/orcaterm-connect/credential/save", "POST", { kind: "console", uin: 1, skey: "s" });
assert("credential/save 非法 uin 返回 400", r.status === 400);
r = await call("/api/orcaterm-connect/credential/save", "POST", { kind: "unknown" });
assert("credential/save 非法类型返回 400", r.status === 400);
r = await call("/api/orcaterm-connect/credential/clear", "POST");
assert("credential/clear", r.payload.cleared === true);

r = await call("/api/orcaterm-connect/cdp/status");
assert("cdp/status 命中独立分支", r.payload.port === 9223 && r.payload.alive === false && r.payload.config === undefined);

r = await call("/api/orcaterm-connect/cdp/launch", "POST", { restart: true });
assert("cdp/launch", r.payload.ok === true && r.payload.restart === true);
r = await call("/api/orcaterm-connect/sources");
assert("sources 结构", r.payload.bins[0].found === true && r.payload.oauth.hasRefresh === true);
r = await call("/api/orcaterm-connect/quota");
assert("quota", r.payload.quota.used === 1);
r = await call("/api/orcaterm-connect/profile");
assert("profile", r.payload.profile.name === "n");
r = await call("/api/orcaterm-connect/diag", "POST", { model: "m1" });
assert("diag", r.payload.ok === true && r.payload.model === "m1");
r = await call("/api/orcaterm-connect/diag", "POST", { model: 1 });
assert("diag 非法 model 返回 400", r.status === 400);
r = await call("/api/orcaterm-connect/usage/reset", "POST");
assert("usage/reset", r.payload.ok === true);
r = await call("/api/orcaterm-connect/unknown");
assert("未知路径 404", r.status === 404);

const originalSaveRuntime = service.saveRuntime;
const configError = new RuntimeConfigError("model", "配置字段 model 不能指向已停用的模型");
service.saveRuntime = async () => { throw configError; };
savedPatch = null;
r = await call("/api/orcaterm-connect/config", "POST", { model: "m1" });
assert("service 配置错误映射 400 并保留提示", r.status === 400 && r.payload.ok === false && r.payload.error === configError.message && savedPatch === null, JSON.stringify(r));
service.saveRuntime = originalSaveRuntime;

const originalSaveCredential = service.saveCredential;
const credentialError = new RuntimeConfigError("cookie", "配置字段 cookie 格式不正确");
service.saveCredential = async () => { throw credentialError; };
r = await call("/api/orcaterm-connect/credential/save", "POST", { kind: "session", cookie: "invalid" });
assert("service 凭证错误映射 400 并保留提示", r.status === 400 && r.payload.ok === false && r.payload.error === credentialError.message, JSON.stringify(r));
service.saveCredential = originalSaveCredential;

service.fetchQuota = async () => { throw new Error("boom"); };
r = await call("/api/orcaterm-connect/quota");
assert("quota 异常保持 ok:false 且不返回未知消息", r.status === 200 && r.payload.ok === false && r.payload.error === "内部服务器错误", JSON.stringify(r));

const localPath = "C:\\Users\\snowb\\Desktop\\work\\dsh-OrcaTerm-connect\\private-config.json";
const fileError = Object.assign(new Error(`EACCES: permission denied, open '${localPath}'`), {
  code: "EACCES",
  stack: `Error: EACCES: permission denied, open '${localPath}'\n    at ${localPath}:1:1`,
});
service.fetchQuota = async () => { throw fileError; };
r = await call("/api/orcaterm-connect/quota");
assert("quota 文件错误脱敏", r.status === 200 && r.payload.ok === false && r.payload.error === "内部服务器错误" && !JSON.stringify(r.payload).includes(localPath), JSON.stringify(r));

service.snapshot = async () => { throw fileError; };
r = await call("/api/orcaterm-connect/status");
assert("未捕获文件错误返回通用 500", r.status === 500 && r.payload.ok === false && r.payload.error === "内部服务器错误", JSON.stringify(r));
assert("500 不泄露本机路径、错误码或 stack", !JSON.stringify(r.payload).includes(localPath) && !JSON.stringify(r.payload).includes("EACCES") && !JSON.stringify(r.payload).includes("stack"));

const secureService = createService({
  config: { cookie: "session-secret", uin: "uin-secret", skey: "skey-secret", proxy: "none" },
  warn: () => {},
});
const publicRuntime = secureService.getPublicRuntime();
assert("service 公共配置移除 cookie/uin/skey", !("cookie" in publicRuntime) && !("uin" in publicRuntime) && !("skey" in publicRuntime));
assert("service 公共配置自动包含流总超时", publicRuntime.streamTotalTimeoutMs === 240000);
assert("service 内部配置仍保留凭证", secureService.getRuntime().cookie === "session-secret");
secureService.noteCall({ upstreamProxy: "http://user:pass@127.0.0.1:7890?token=proxy-secret" });
assert("诊断代理地址移除账号密码与查询参数", secureService.getLastCall().upstreamProxy === "http://127.0.0.1:7890");

console.log(`[panel-api.test] ${ok} 项通过${bad ? `，${bad} 项失败` : ""}`);
process.exit(bad === 0 ? 0 : 1);
