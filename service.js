/**
 * Host 侧数据层：配置合并、凭证解析、token 续期、模型清单、状态快照。
 *
 * 配置持久化在 DSH_HOME（默认 ~/.dsh），与 cordis.patch.yml 的初始值合并。
 * 凭证四类来源：桌面端 OAuth / CDP 活 token（credentials-cdp.js）/ 网页 session / 控制台 uin+skey。
 */
import { readFile, mkdir } from "node:fs/promises";
import { writeFileAtomic, withFileLock } from "./file-lock.js";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createUsageStore } from "./usage.js";
import {
  buildConsoleCookie,
  desktopCandidatePaths,
  harvestDesktopCookies,
  harvestDesktopOAuth,
  normalizeSessionCookie,
} from "./credentials.js";
import { harvestDesktopLiveToken } from "./credentials-cdp.js";
import {
  cdpProbe,
  findOrcaTermInstallations,
  launchOrcaTermCdp,
  listRunningOrcaTerm,
} from "./launch-cdp.js";
import { askTextOf, extractAnswer, parseToolCall } from "./envelope.js";
import {
  UA,
  authHeaders,
  buildBody,
  chatUrl,
  createSseFrameParser,
  credentialErrorCode,
  isCredentialError,
  isSseResponse,
  MAX_SSE_BYTES,
  parseErrorBody,
  parseOutcomeBody,
  parseSseFrame,
  readResponseText,
} from "./protocol.js";
import { createProxyFetch, detectSystemProxy, describeNetError, isProxyTransportError, normalizeProxyUrl, probeProxy, shouldBypassProxy } from "./proxy-http.js";


/** 可用模型清单。
 *
 * 取自 opencode-orcaterm-auth 的 MODEL_SPECS（9 个推荐 id）与
 * orcaterm-model-proxy 的实测清单，去重后按厂商分组。
 *
 * contextWindow（token）：DSH 的 compaction-basic 用它算压缩阈值
 *（thresholdRatio 默认 0.8，headroomTokens 默认 65536）。默认按 262144 上报，
 * 让阈值落在约 21 万 token，压缩能在会话变长时真正触发；报成 1M 时阈值高达
 * 约 84 万 token，多数会话永远到不了，宿主压缩形同虚设，每轮仍全量 prefill。
 * 报小只是提前压缩（有损但可控），报大会拖到上游真溢出才炸。
 * OrcaTerm ACP 信封服务端容量为 256k~1M 档，真正的约束是底层模型窗口。
 */
export const DEFAULT_CONTEXT_WINDOW = 262144;

/**
 * 推理强度档位：low / high / max 三档，全项目单点定义在此。
 *
 * panel-api.js、adapter/prompt.js、client.js 一律引用这里，禁止再各自维护副本；
 * 历史配置中的 medium 已废弃，读取/保存时迁移为 high（见 LEGACY_REASONING_EFFORTS）。
 */
export const REASONING_EFFORTS = Object.freeze([
  Object.freeze({ id: "low", name: "Low" }),
  Object.freeze({ id: "high", name: "High" }),
  Object.freeze({ id: "max", name: "Max" }),
]);

/** 档位 id 列表（顺序即面板下拉顺序）。 */
export const REASONING_EFFORT_IDS = Object.freeze(REASONING_EFFORTS.map((effort) => effort.id));

/** 默认档：未显式配置、或配置与模型能力不匹配时都落到这里。 */
export const DEFAULT_REASONING_EFFORT = "high";

/** 历史档位 → 现档位：medium 已废弃，一律迁移为 high，不静默丢弃用户选择。 */
export const LEGACY_REASONING_EFFORTS = Object.freeze({ medium: DEFAULT_REASONING_EFFORT });

const EFFORTS_FULL = REASONING_EFFORT_IDS;
const EFFORTS_LOW_HIGH = Object.freeze(["low", "high"]);
const EFFORTS_HIGH_ONLY = Object.freeze(["high"]);

/**
 * 内置模型清单。efforts 声明该模型支持的档位集合（顺序即渲染顺序），
 * defaultEffort 为该模型的默认档；只有一个档位时视作固定档（fixedEffort）。
 */
export const DEFAULT_MODELS = [
  { id: "TokenHub/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", vendor: "DeepSeek", free: true, note: "默认", efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "TokenHub/deepseek-v4-flash", name: "DeepSeek V4 Flash", vendor: "DeepSeek", free: true, efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "TokenHub/deepseek-v4-pro", name: "DeepSeek V4 Pro", vendor: "DeepSeek", free: true, efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "TokenHub/kimi-k3", name: "Kimi K3", vendor: "Moonshot", free: true, efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "TokenHub/glm-5.3-flash", name: "GLM 5.3 Flash", vendor: "智谱", free: true, efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "TokenHub/glm-5.3", name: "GLM 5.3", vendor: "智谱", free: true, noVision: true, efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "TokenHub/glm-5.2", name: "GLM 5.2", vendor: "智谱", free: true, efforts: EFFORTS_FULL, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "Hunyuan3/hy3", name: "Hunyuan 3", vendor: "腾讯混元", free: true, noVision: true, efforts: EFFORTS_LOW_HIGH, defaultEffort: DEFAULT_REASONING_EFFORT },
  { id: "Hunyuan3/hy4-preview", name: "Hunyuan 4", vendor: "腾讯混元", free: true, note: "上游 id 含 preview", efforts: EFFORTS_HIGH_ONLY, defaultEffort: "high" },
];

/**
 * 模型档位能力：任意模型对象（内置或自定义）都能算出可用档位集合。
 *
 * 自定义模型未声明 efforts 时按全档处理，避免把未知能力当成"没有档位"。
 *
 * @param {object} [model]
 * @returns {{ efforts: string[], defaultEffort: string, fixed: boolean }}
 */
export function reasoningCapabilitiesOf(model) {
  const declared = Array.isArray(model?.efforts) ? model.efforts : [];
  const efforts = declared.filter((id) => REASONING_EFFORT_IDS.includes(id));
  const usable = efforts.length ? efforts : [...EFFORTS_FULL];
  const wanted = typeof model?.defaultEffort === "string" ? model.defaultEffort : "";
  const defaultEffort = usable.includes(wanted)
    ? wanted
    : usable.includes(DEFAULT_REASONING_EFFORT)
      ? DEFAULT_REASONING_EFFORT
      : usable[0];
  return { efforts: usable, defaultEffort, fixed: usable.length <= 1 };
}

/** 档位别名归一：medium → high；非字符串或空串返回 ""。 */
export function normalizeEffortAlias(value) {
  if (typeof value !== "string") return "";
  const raw = value.trim().toLowerCase();
  if (!raw) return "";
  return LEGACY_REASONING_EFFORTS[raw] ?? raw;
}

/**
 * 按模型能力落档：候选档不在该模型集合内时取该模型默认档。
 *
 * @param {object} [model] 模型元数据（含 efforts / defaultEffort）。
 * @param {unknown} value 候选档位（可为历史 medium）。
 * @returns {{ effort: string, fallback: boolean, migrated: boolean, requested: string }}
 */
export function resolveEffortForModel(model, value) {
  const capabilities = reasoningCapabilitiesOf(model);
  const requested = normalizeEffortAlias(value);
  const migrated = typeof value === "string" && value.trim().toLowerCase() !== requested && Boolean(requested);
  if (capabilities.efforts.includes(requested)) {
    return { effort: requested, fallback: false, migrated, requested };
  }
  return { effort: capabilities.defaultEffort, fallback: Boolean(requested), migrated, requested };
}

/** 按 id 在给定模型表里查元数据；查不到返回 null（调用方按全档处理）。 */
export function findModel(models, id) {
  if (!id || !Array.isArray(models)) return null;
  return models.find((model) => model?.id === id) ?? null;
}

/** 可调参数的合法取值，供面板渲染下拉框。 */
export const OPTIONS = {
  // 档位与模型能力同源：id 列表做校验，reasoningEfforts 带显示名供渲染。
  reasoningEffort: [...REASONING_EFFORT_IDS],
  reasoningEfforts: REASONING_EFFORTS.map((effort) => ({ id: effort.id, name: effort.name })),
  authMode: ["auto", "desktop", "session", "console"],
  proxy: ["auto", "none"],
};

export const QUOTA_NOTE = {
  shared: true,
  text: "OrcaTerm 的 AI 配额是单一计数器，不区分模型。换模型不会重置额度。",
  freeHint: "「限时免费」模型在活动期内可能不计入配额，所以用量可能长时间显示为 0。",
};

const RUNTIME_KEYS = [
  "authMode",
  "desktopAuth",
  "cookie",
  "uin",
  "skey",
  "model",
  "reasoningEffort",
  "reasoningEffortByModel",
  "showReasoning",
  "enableTools",
  "enableImages",
  "maxRetries",
  "fallbackModel",
  "connectTimeoutMs",
  "streamTotalTimeoutMs",
  "streamHardTimeoutMs",
  "streamIdleTimeoutMs",
  "titleTimeoutMs",
  "contextTrimChars",
  "disabledModels",
  "proxy",
  "contextWindow",
  "cdpPort",
  "orcatermExe",
];

const MAX_TIMER_MS = 2_147_483_647;
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** 配置校验错误：面板可据此返回 400，而不是把它当成宿主内部故障。 */
export class RuntimeConfigError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "RuntimeConfigError";
    this.code = "INVALID_CONFIG";
    this.field = field;
  }
}

export function isRuntimeConfigError(error) {
  return error?.code === "INVALID_CONFIG" && error?.name === "RuntimeConfigError";
}

function invalidConfig(field, expectation) {
  throw new RuntimeConfigError(field, `配置字段 ${field} ${expectation}`);
}

function normalizeString(value, field, { allowEmpty = false, trim = false } = {}) {
  if (typeof value !== "string") invalidConfig(field, "必须是字符串");
  const normalized = trim ? value.trim() : value;
  if (!allowEmpty && !normalized.trim()) invalidConfig(field, "不能为空");
  return normalized;
}

function normalizeInteger(value, field, { min, max = Number.MAX_SAFE_INTEGER }) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    invalidConfig(field, `必须是 ${min}..${max} 范围内的整数`);
  }
  return value;
}

function normalizeEnum(value, field, choices) {
  if (typeof value !== "string" || !choices.includes(value)) {
    invalidConfig(field, `必须是 ${choices.join(" / ")} 之一`);
  }
  return value;
}

function normalizeDisabledModels(value) {
  if (!Array.isArray(value)) invalidConfig("disabledModels", "必须是非空模型 id 字符串数组");
  const ids = Array.from(value);
  if (ids.some((id) => typeof id !== "string" || !id.trim())) {
    invalidConfig("disabledModels", "必须是非空模型 id 字符串数组");
  }
  return ids.map((id) => id.trim());
}

function normalizeProxy(value) {
  const proxy = normalizeString(value, "proxy", { trim: true });
  if (proxy === "auto" || proxy === "none" || proxy === "direct") return proxy;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
      invalidConfig("proxy", "必须是 auto、none 或有效的 HTTP(S) 代理地址");
    }
  } catch (error) {
    if (isRuntimeConfigError(error)) throw error;
    invalidConfig("proxy", "必须是 auto、none 或有效的 HTTP(S) 代理地址");
  }
  return proxy;
}

/** 全局档位（历史字段）：保留兼容，medium 迁移为 high，其余非法值仍拒绝。 */
function normalizeReasoningEffort(value) {
  return normalizeEnum(normalizeEffortAlias(value), "reasoningEffort", OPTIONS.reasoningEffort);
}

/**
 * 按模型存储的档位表：{ [modelId]: effort }。
 *
 * 值必须落在全局档位集合内（medium 迁移为 high）；与具体模型能力是否匹配不在这里判定，
 * 由 applyEffortCapabilities 在合并后按模型能力收敛并留下可见提示。
 */
function normalizeReasoningEffortByModel(value) {
  if (!isRecord(value)) invalidConfig("reasoningEffortByModel", "必须是按模型记录档位的对象");
  const normalized = {};
  for (const [rawId, rawEffort] of Object.entries(value)) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) invalidConfig("reasoningEffortByModel", "模型 id 必须是非空字符串");
    normalized[id] = normalizeEnum(normalizeEffortAlias(rawEffort), "reasoningEffortByModel", OPTIONS.reasoningEffort);
  }
  return normalized;
}

const RUNTIME_NORMALIZERS = {
  authMode: (value) => normalizeEnum(value, "authMode", OPTIONS.authMode),
  desktopAuth: (value) => {
    if (typeof value !== "boolean") invalidConfig("desktopAuth", "必须是布尔值");
    return value;
  },
  cookie: (value) => normalizeString(value, "cookie", { allowEmpty: true }),
  uin: (value) => normalizeString(value, "uin", { allowEmpty: true, trim: true }),
  skey: (value) => normalizeString(value, "skey", { allowEmpty: true, trim: true }),
  model: (value) => normalizeString(value, "model", { trim: true }),
  reasoningEffort: normalizeReasoningEffort,
  reasoningEffortByModel: normalizeReasoningEffortByModel,
  showReasoning: (value) => {
    if (typeof value !== "boolean") invalidConfig("showReasoning", "必须是布尔值");
    return value;
  },
  enableTools: (value) => {
    if (typeof value !== "boolean") invalidConfig("enableTools", "必须是布尔值");
    return value;
  },
  enableImages: (value) => {
    if (typeof value !== "boolean") invalidConfig("enableImages", "必须是布尔值");
    return value;
  },
  maxRetries: (value) => normalizeInteger(value, "maxRetries", { min: 0 }),
  fallbackModel: (value) => normalizeString(value, "fallbackModel", { allowEmpty: true, trim: true }),
  connectTimeoutMs: (value) => normalizeInteger(value, "connectTimeoutMs", { min: 1, max: MAX_TIMER_MS }),
  // 流超时三项：0 是有效值，表示「不限制」，不能再当作非法值回落默认。
  streamTotalTimeoutMs: (value) => normalizeInteger(value, "streamTotalTimeoutMs", { min: 0, max: MAX_TIMER_MS }),
  streamHardTimeoutMs: (value) => normalizeInteger(value, "streamHardTimeoutMs", { min: 0, max: MAX_TIMER_MS }),
  streamIdleTimeoutMs: (value) => normalizeInteger(value, "streamIdleTimeoutMs", { min: 0, max: MAX_TIMER_MS }),
  titleTimeoutMs: (value) => normalizeInteger(value, "titleTimeoutMs", { min: 1, max: MAX_TIMER_MS }),
  contextTrimChars: (value) => normalizeInteger(value, "contextTrimChars", { min: 0 }),
  disabledModels: normalizeDisabledModels,
  proxy: normalizeProxy,
  contextWindow: (value) => normalizeInteger(value, "contextWindow", { min: 1 }),
  cdpPort: (value) => normalizeInteger(value, "cdpPort", { min: 1, max: 65535 }),
  orcatermExe: (value) => normalizeString(value, "orcatermExe", { allowEmpty: true, trim: true }),
};

/**
 * 统一的 runtime 配置归一化入口。
 *
 * 初始 patch 与磁盘配置使用 strict:false：非法字段逐项忽略，保留默认/已有值。
 * saveRuntime 与面板使用 strict:true：任一非法或未知字段都明确拒绝，不做静默过滤。
 *
 * @param {unknown} patch
 * @param {{ strict?: boolean, allowedKeys?: string[] }} [options]
 * @returns {Record<string, unknown>}
 */
export function normalizeRuntimePatch(patch, { strict = false, allowedKeys = RUNTIME_KEYS } = {}) {
  if (!isRecord(patch)) invalidConfig("config", "必须是对象");
  const normalized = {};
  if (strict) {
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.includes(key)) invalidConfig(key, "是不支持的配置字段");
    }
  }
  for (const key of RUNTIME_KEYS) {
    if (!hasOwn(patch, key)) continue;
    if (!strict && patch[key] === undefined) continue;
    try {
      normalized[key] = RUNTIME_NORMALIZERS[key](patch[key]);
    } catch (error) {
      if (strict || !isRuntimeConfigError(error)) throw error;
      // 磁盘/初始配置中的非法值不影响其他字段，保留默认值。
    }
  }
  return normalized;
}

/** 面板 session 输入沿用完整 Cookie / 裸值提取规则，错误统一为可映射 400 的配置错误。 */
function normalizeSessionCredential(value) {
  if (typeof value !== "string") invalidConfig("cookie", "必须是字符串");
  if (/[\x00-\x1f\x7f-\x9f]/.test(value)) {
    invalidConfig("cookie", "格式不正确（含非法控制字符）");
  }
  let normalized;
  try {
    normalized = normalizeSessionCookie(value).cookie;
  } catch (error) {
    if (isRuntimeConfigError(error)) throw error;
    invalidConfig("cookie", error?.message || "格式不正确，请粘贴 __Secure-ot_session 的值或完整 Cookie");
  }
  if (/[\x00-\x1f\x7f-\x9f]/.test(normalized)) {
    invalidConfig("cookie", "格式不正确（含非法控制字符）");
  }
  return normalized;
}

/** 控制台凭证必须同时非空，并沿用 buildConsoleCookie 的控制字符规则。 */
function normalizeConsoleCredentialPatch(patch) {
  const normalized = normalizeRuntimePatch(patch, { strict: true, allowedKeys: ["uin", "skey"] });
  for (const field of ["uin", "skey"]) {
    const value = normalizeString(normalized[field], field, { trim: true });
    if (/[;\s]/.test(value)) {
      invalidConfig(field, "格式不正确（不能含空白或分号）");
    }
    try {
      buildConsoleCookie({ [field]: value });
    } catch {
      invalidConfig(field, "格式不正确（含非法控制字符）");
    }
    normalized[field] = value;
  }
  return normalized;
}

function normalizeCustomModels(models) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const normalized = [];
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== "string" || !model.id.trim()) return null;
    normalized.push({ ...model, id: model.id.trim() });
  }
  return normalized;
}

function defaultRuntime() {
  return {
    authMode: "auto",
    desktopAuth: true,
    cookie: "",
    uin: "",
    skey: "",
    model: DEFAULT_MODELS[0].id,
    // 历史全局档位：仅作旧配置兜底与迁移来源，实际下发以 reasoningEffortByModel 为准。
    reasoningEffort: DEFAULT_REASONING_EFFORT,
    // 按模型存储的档位选择：{ [modelId]: effort }。
    reasoningEffortByModel: {},
    showReasoning: true,
    enableTools: true,
    enableImages: true,
    maxRetries: 2,
    fallbackModel: "",
    connectTimeoutMs: 60000,
    // 单条 SSE 流的软预算：到点仍在活跃窗口内就自动续期（每次 +50%），累计受 streamHardTimeoutMs 约束。
    // 0 表示不限制。
    streamTotalTimeoutMs: 240000,
    // 软预算续期累计的硬顶：超过它在活跃状态下也强制收口。0 表示不限制。
    streamHardTimeoutMs: 1800000,
    // SSE 空闲预算：多久没有任何字节到达算超时，与响应头超时彻底解耦。0 表示不限制。
    streamIdleTimeoutMs: 120000,
    // 标题辅助请求的独立超时：它不影响用户等正文，但拖太久标题一直空着。
    titleTimeoutMs: 15000,
    contextTrimChars: 0,
    disabledModels: [],
    proxy: "auto",
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    cdpPort: 9223,
    orcatermExe: "",
  };
}

// ---- 拆分后的局部模块（对外导出与调用关系保持不变）----
import { createCgiClient } from "./cgi-api.js";
import { credKey, createCredentialChain } from "./credential-chain.js";
import { parseJwt } from "./jwt.js";
import { createOAuthClient, LOCAL_REFRESH_UNAVAILABLE } from "./oauth-token.js";
import { createProxyChannel } from "./proxy-channel.js";
import { createTokenRegistry } from "./token-registry.js";

export { parseJwt };



/**
 * CDP 端口取值优先级：环境变量 ORCATERM_CDP_PORT > 面板配置 cdpPort > 默认 9223。
 * 面板里的「启动」按钮与活 token 读取都用同一个值，保证一致。
 */
function resolveCdpPort(cfgValue) {
  const env = Number(process.env.ORCATERM_CDP_PORT);
  if (Number.isSafeInteger(env) && env > 0 && env <= 65535) return env;
  if (Number.isSafeInteger(cfgValue) && cfgValue > 0 && cfgValue <= 65535) return cfgValue;
  return 9223;
}

/**
 * 创建 Host 侧数据层。
 *
 * @param {{ config: object, warn: (msg: string) => void,
 *   getAttributionHeaders?: () => Record<string, string>,
 *   onModelsUpdated?: () => void }} params
 *   getAttributionHeaders 由宿主注入 dsh-llm 的 attributionHeaders；独立单测无需安装 dsh-llm。
 *   onModelsUpdated 由宿主注入，仅在模型目录成功持久化后通知选择器刷新。
 */
export function createService({ config, warn, getAttributionHeaders = () => ({}), onModelsUpdated = () => {} }) {
  const cfg = config || {};
  const configuredHome = typeof cfg.dshHome === "string" ? cfg.dshHome.trim() : "";
  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  const dshHome = configuredHome || envHome || join(homedir(), ".dsh");
  const configFile = cfg.configFile || join(dshHome, "orcaterm-connect-config.json");
  const cookieFile = cfg.cookieFile || join(dshHome, "orcaterm-cookie.txt");
  const cacheFile = join(dshHome, "orcaterm-token.json");
  const refreshFile = join(dshHome, "orcaterm-connect-refresh.json");
  const attachmentsDir = join(dshHome, "attachments");
  const usageFile = join(dshHome, "orcaterm-connect-usage.json");

  const usage = createUsageStore({ file: usageFile });

  /** 最近一次档位收敛留下的可见提示（改写档位时不静默，面板据此展示提示条）。 */
  let effortNotice = null;

  let runtime = {
    ...defaultRuntime(),
    ...normalizeRuntimePatch(cfg),
    models: normalizeCustomModels(cfg.models),
  };
  runtime.cdpPort = resolveCdpPort(runtime.cdpPort);
  reconcileRuntimeModelSelection(runtime);
  applyEffortCapabilities(runtime);

  // 代理与出站 fetch：状态与降级策略由 proxy-channel.js 持有。
  const proxyChannel = createProxyChannel({ getProxyMode: () => runtime.proxy, warn });
  const { probeProxyCached, resolveProxy, resolveProxySelection, upstreamFetch } = proxyChannel;

  let lastCall = null;
  /** 宿主工具数组结构指纹：只在首轮采样（见 tool-shape.js），这里常驻以免被后续 lastCall 覆盖。 */
  let toolShapeSample = null;
  let cached = null;
  /** 最近一次 acquireToken 的结果，供 snapshot 只读展示（避免再次触发续期）。 */
  let lastAuth = null;
  /** 并发去重：credKey + 归一化代理 -> Promise。 */
  const refreshing = new Map();
  let loaded = false;
  let loading = null;
  let saveQueue = Promise.resolve();
  /** 凭证与代理出站冷却：复合 key -> { until, reason }。仅内存，不写盘。 */
  const cooldowns = new Map();

  function proxyScopeKey(proxyMode) {
    const mode = String(proxyMode ?? runtime.proxy ?? "auto");
    return mode === "direct" ? "none" : mode;
  }

  function credentialCooldownKey(key) {
    return `credential\u0000${key}`;
  }

  function proxyCooldownKey(key, proxyMode) {
    return `proxy\u0000${proxyScopeKey(proxyMode)}\u0000${key}`;
  }

  function activeCooldown(key, proxyMode, now = Math.floor(Date.now() / 1000)) {
    return [
      cooldowns.get(credentialCooldownKey(key)),
      cooldowns.get(proxyCooldownKey(key, proxyMode)),
    ].find((entry) => entry && entry.until > now);
  }

  function proxyEgressKey(selection) {
    const url = String(selection?.url || "");
    if (!url) return "direct";
    return createHash("sha256")
      .update(`${selection?.allowDirectFallback === true ? "fallback" : "closed"}\u0000${url}`)
      .digest("hex")
      .slice(0, 16);
  }

  function isProxyEgressFailure(error) {
    if (!error) return false;
    if (
      error.code === "ERR_PROXY_AUTHENTICATION"
      || error.cause?.code === "ERR_PROXY_AUTHENTICATION"
      || error.proxyRequestSent
      || error.cause?.proxyRequestSent
      || isProxyTransportError(error.cause)
      || isProxyTransportError(error)
    ) return true;
    if (Array.isArray(error.errors) && error.errors.some(isProxyEgressFailure)) return true;
    return !(error.credentialCode || credentialErrorCode("", error?.message || ""));
  }

  function clearCredentialCooldowns() {
    for (const key of cooldowns.keys()) {
      if (key.startsWith("credential\u0000")) cooldowns.delete(key);
    }
  }

  function getProxyCooldown(cred, proxyMode, now = Math.floor(Date.now() / 1000)) {
    if (!cred) return null;
    const key = proxyCooldownKey(credKey(cred), proxyMode);
    const hit = cooldowns.get(key);
    if (!hit) return null;
    if (hit.until <= now) {
      cooldowns.delete(key);
      return null;
    }
    return hit;
  }

  function recordProxyFailure(cred, proxyMode, error) {
    if (!cred || !isProxyEgressFailure(error)) return false;
    cooldowns.set(proxyCooldownKey(credKey(cred), proxyMode), {
      until: Math.floor(Date.now() / 1000) + 60,
      reason: error?.message || "代理出口失败",
    });
    return true;
  }

  // 上游 token 拒绝登记：指纹与 TTL 由 token-registry.js 持有。
  const tokenRegistry = createTokenRegistry();
  const { isTokenRejected, markTokenRejected, tokenFingerprint } = tokenRegistry;

  /** CDP 端口/安装位置探测缓存 TTL：60 秒（面板状态展示用，不频繁起 PowerShell）。 */
  const CDP_STATUS_TTL_MS = 60_000;
  let cdpStatusCache = null;
  let cdpStatusCacheAt = 0;

  /** 当前生效的 CDP 端口（面板配置可改，改完立即生效）。 */
  function cdpPortNow() {
    return resolveCdpPort(runtime.cdpPort);
  }

  function safeProxyUrl(value) {
    const raw = String(value ?? "");
    if (!raw || raw === "direct" || raw === "auto") return raw;
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.origin;
    } catch {
      return "configured";
    }
  }

  function noteCall(info) {
    lastCall = { at: new Date().toISOString(), ...info };
    if (lastCall.upstreamProxy) lastCall.upstreamProxy = safeProxyUrl(lastCall.upstreamProxy);
    // 结构指纹只由首轮产生：pin 在 service 级，后续请求不会把它冲掉，面板可长期查看。
    if (!toolShapeSample && info && info.toolShape) toolShapeSample = info.toolShape;
  }

  function getPublicRuntime() {
    const safe = { ...runtime };
    delete safe.cookie;
    delete safe.uin;
    delete safe.skey;
    if (safe.proxy) safe.proxy = safeProxyUrl(safe.proxy);
    return safe;
  }

  function getPublicLastCall() {
    if (!lastCall) return null;
    const { lastToolCall, ...safe } = lastCall;
    return lastToolCall ? { ...safe, lastToolCall: { name: lastToolCall.name } } : safe;
  }

  /** 合并磁盘配置（磁盘覆盖 patch 初始值）。 */
  async function readDiskRuntime() {
    try {
      const disk = JSON.parse(await readFile(configFile, "utf8"));
      if (!isRecord(disk)) return {};
      const normalized = normalizeRuntimePatch(disk);
      const merged = {
        model: runtime.model,
        fallbackModel: runtime.fallbackModel,
        disabledModels: runtime.disabledModels,
        ...normalized,
      };
      reconcileRuntimeModelSelection(merged);
      applyEffortCapabilities(merged);
      return merged;
    } catch {
      return {};
    }
  }

  function ensureLoaded() {
    if (loaded) return Promise.resolve();
    if (loading) return loading;
    loading = (async () => {
      Object.assign(runtime, await readDiskRuntime());
      reconcileRuntimeModelSelection(runtime);
      applyEffortCapabilities(runtime);
      loaded = true;
      loading = null;
    })();
    return loading;
  }

  function reconcileRuntimeModelSelection(target) {
    const models = allModels();
    if (models.length === 0) return;
    const customCatalog = Array.isArray(runtime.models) && runtime.models.length > 0;
    const disabledModels = new Set(target.disabledModels || []);
    let enabled = models.filter((model) => !disabledModels.has(model.id));
    if (enabled.length === 0) {
      disabledModels.delete(models[0].id);
      enabled = [models[0]];
    }
    const selectedKnown = models.some((model) => model.id === target.model);
    if ((customCatalog && !selectedKnown) || (selectedKnown && disabledModels.has(target.model))) {
      target.model = enabled[0]?.id || "";
    }
    if (target.fallbackModel && disabledModels.has(target.fallbackModel)) target.fallbackModel = "";
    target.disabledModels = [...disabledModels];
  }

  /**
   * 按模型能力收敛档位（不静默改写：每次改写都会留下可见提示）。
   *
   * - 历史全局 reasoningEffort：medium 迁移为 high，集合外的脏数据落默认档；
   * - reasoningEffortByModel 每一项按该模型 efforts 复核，越界取该模型默认档。
   *
   * @param {object} target 待收敛的 runtime（内存对象或即将落盘的合并结果）。
   * @returns {{ model: string, field: string, from: string, to: string, reason: string }[]} 本次改写清单。
   */
  function applyEffortCapabilities(target) {
    const models = allModels();
    const notices = [];
    const applyNotice = (item) => {
      if (!item || item.from === item.to) return;
      notices.push(item);
    };

    const legacyValue = typeof target.reasoningEffort === "string" ? target.reasoningEffort : "";
    const legacyModel = findModel(models, target.model);
    const legacyResolved = resolveEffortForModel(legacyModel, legacyValue);
    if (legacyResolved.effort !== legacyValue.trim().toLowerCase()) {
      // 空值只是补默认档，不算改写用户选择，不产生提示噪音；有值才提示。
      if (legacyValue.trim()) {
        notices.push({
          model: target.model || "",
          field: "reasoningEffort",
          from: legacyValue,
          to: legacyResolved.effort,
          reason: legacyResolved.migrated ? "legacy-medium" : "capability",
        });
      }
      target.reasoningEffort = legacyResolved.effort;
    }

    const stored = isRecord(target.reasoningEffortByModel) ? target.reasoningEffortByModel : {};
    const next = {};
    for (const [id, value] of Object.entries(stored)) {
      const resolved = resolveEffortForModel(findModel(models, id), value);
      next[id] = resolved.effort;
      applyNotice({
        model: id,
        field: "reasoningEffortByModel",
        from: String(value ?? ""),
        to: resolved.effort,
        reason: resolved.migrated ? "legacy-medium" : "capability",
      });
    }
    target.reasoningEffortByModel = next;

    if (notices.length > 0) effortNotice = { at: new Date().toISOString(), items: notices };
    return notices;
  }

  /**
   * 解析某模型最终下发的档位：优先该模型的显式配置，其次历史全局值兜底，最后模型默认档。
   *
   * @param {string} [modelId] 模型 id，缺省取当前模型。
   * @param {unknown} [override] 调用方显式指定（如 DSH 传入的 options.reasoningEffort）。
   * @returns {{ model: string, effort: string, source: string, fallback: boolean }}
   */
  function resolveEffort(modelId, override) {
    const selected = typeof modelId === "string" && modelId.trim() ? modelId.trim() : runtime.model;
    const meta = findModel(allModels(), selected);
    const stored = isRecord(runtime.reasoningEffortByModel) ? runtime.reasoningEffortByModel : {};
    const hasOverride = typeof override === "string" && override.trim() !== "";
    const hasStored = typeof stored[selected] === "string" && stored[selected] !== "";
    const candidate = hasOverride ? override : hasStored ? stored[selected] : runtime.reasoningEffort;
    const resolved = resolveEffortForModel(meta, candidate);
    return {
      model: selected,
      effort: resolved.effort,
      source: hasOverride ? "override" : hasStored ? "model" : "global",
      fallback: resolved.fallback,
    };
  }

  /** 最近一次档位收敛提示；无提示返回 null（面板据此决定是否显示提示条）。 */
  function getEffortNotice() {
    return effortNotice;
  }

  /** 显式保存时，当前模型与备用模型都不得指向已停用模型。 */
  function validateRuntimeModelSelection(config) {
    const disabledModels = new Set(config.disabledModels);
    if (config.model && disabledModels.has(config.model)) {
      invalidConfig("model", "不能指向已停用的模型");
    }
    if (config.fallbackModel && disabledModels.has(config.fallbackModel)) {
      invalidConfig("fallbackModel", "不能指向已停用的模型");
    }
  }

  /** 文件锁内的合并、校验与提交；derivePatch 可基于刚重读的磁盘状态计算补丁。 */
  function saveRuntimeInLock(patch, derivePatch) {
    return withFileLock(`${configFile}.lock`, async () => {
      const disk = await readDiskRuntime();
      const next = {};
      for (const key of RUNTIME_KEYS) next[key] = runtime[key];
      Object.assign(next, disk, patch);
      const derivedPatch = derivePatch?.(next);
      if (derivedPatch) Object.assign(next, derivedPatch);
      const normalized = normalizeRuntimePatch(next, { strict: true });
      applyEffortCapabilities(normalized);
      validateRuntimeModelSelection(normalized);
      await mkdir(dirname(configFile), { recursive: true });
      await writeFileAtomic(configFile, JSON.stringify(normalized, null, 2), 0o600);
      const desktopAuthChanged = normalized.desktopAuth !== runtime.desktopAuth;
      Object.assign(runtime, normalized);
      if (desktopAuthChanged) resetCredentialSnapshots();
      return runtime;
    });
  }

  /** 同一进程内串行保存；锁内仍会重读磁盘并合并其它进程的更新。 */
  function enqueueRuntimeSave(patch, derivePatch) {
    const task = saveQueue.then(async () => {
      await ensureLoaded();
      return saveRuntimeInLock(patch, derivePatch);
    });
    saveQueue = task.catch(() => {});
    return task;
  }

  /** 把运行时配置写回磁盘（只写白名单字段）。 */
  function saveRuntime(patch = {}) {
    let normalizedPatch;
    try {
      normalizedPatch = normalizeRuntimePatch(patch, { strict: true });
    } catch (error) {
      return Promise.reject(error);
    }
    return enqueueRuntimeSave(normalizedPatch);
  }

  function allModels() {
    if (Array.isArray(runtime.models) && runtime.models.length > 0) {
      return runtime.models.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        vendor: m.vendor || "",
        free: Boolean(m.free),
        note: m.note || "",
        noVision: Boolean(m.noVision),
        ...reasoningCapabilitiesOf(m),
      }));
    }
    return DEFAULT_MODELS.map((m) => ({ ...m, ...reasoningCapabilitiesOf(m) }));
  }

  function isDisabled(id) {
    return runtime.disabledModels.includes(id);
  }

  function enabledModels() {
    return allModels().filter((m) => !isDisabled(m.id));
  }

  /** 启用 / 停用某个模型。 */
  async function setModelEnabled(id, enabled) {
    if (typeof id !== "string" || !id.trim()) invalidConfig("id", "必须是非空模型 id 字符串");
    if (typeof enabled !== "boolean") invalidConfig("enabled", "必须是布尔值");
    id = id.trim();
    await enqueueRuntimeSave({}, (next) => {
      const disabledModels = new Set(next.disabledModels);
      const models = allModels();
      if (!enabled && !disabledModels.has(id) && models.filter((model) => !disabledModels.has(model.id)).length <= 1) {
        invalidConfig("disabledModels", "至少需要保留一个启用模型");
      }
      if (enabled) disabledModels.delete(id);
      else disabledModels.add(id);
      const model = disabledModels.has(next.model)
        ? models.find((candidate) => !disabledModels.has(candidate.id))?.id || ""
        : next.model;
      const fallbackModel = next.fallbackModel && disabledModels.has(next.fallbackModel) ? "" : next.fallbackModel;
      return { disabledModels: [...disabledModels], model, fallbackModel };
    });
    // dsh-llm 的 llm/models-updated 是 emit 模式通知；必须先完成写盘和 runtime 提交。
    // 通知失败只记录告警，不能把已经成功的保存误报成失败。
    try {
      onModelsUpdated();
    } catch (error) {
      warn(`orcaterm: 模型目录已保存，但通知宿主刷新失败：${error?.message ?? error}`);
    }
    return {
      disabledModels: runtime.disabledModels,
      model: runtime.model,
      fallbackModel: runtime.fallbackModel,
    };
  }

  // 凭证候选链：探测、合并与排序由 credential-chain.js 完成，service 只负责续期与取用。
  const credentialChain = createCredentialChain({
    getRuntime: () => runtime,
    cdpPortNow,
    cookieFile,
  });
  const {
    detectDesktop,
    detectLiveToken,
    resetCdpSnapshot,
    resetCredentialSnapshots,
    resolveCredential,
    resolveCredentialChain,
  } = credentialChain;

  // OAuth 续期与会话换 token：「上次续期」诊断随 oauth-token.js 保存。
  const oauthClient = createOAuthClient({ upstreamFetch, warn, overrideFile: refreshFile });
  const {
    getLastRefresh,
    issueSessionToken,
    persistDesktopOAuthTokens,
    refreshOAuthToken,
    resetLastRefresh,
  } = oauthClient;

  /**
   * 取某个凭证的可用 token（缓存 + 提前 10 分钟续期 + 并发去重）。
   *
   * @param {boolean} force 是否强制续期。
   * @param {object} [credOverride] 指定凭证（降级链用）；缺省取首个候选。
   * @param {string} [proxyMode] 本次调用绑定的代理模式；省略时使用实时配置。
   * @returns {Promise<{ cred: object, token: string|null, userId: string }>}
   */
  async function ensureToken(force = false, credOverride = null, proxyMode) {
    const boundProxyMode = proxyMode === undefined ? runtime.proxy : proxyMode;
    const cred = credOverride || (await resolveCredential());
    if (!cred) {
      const err = new Error(
        "还没有配置 OrcaTerm 凭证。\n" +
          "请先登录 OrcaTerm 桌面端，然后在设置面板点「启动 OrcaTerm」打开 CDP 调试端口（活 token 自动跟上）；" +
          "或在设置面板粘贴 __Secure-ot_session / 填写控制台 uin + skey。"
      );
      err.code = "NO_CREDENTIAL";
      throw err;
    }
    if (cred.mode === "console") return { cred, token: null, userId: cred.uin || "" };

    const now = Math.floor(Date.now() / 1000);
    const key = credKey(cred);

    // 无 refresh token 的来源（CDP 活 token）过期时重新读运行中桌面端即可（只要调试端口开着，
    // 桌面端每 2 小时轮换的 token 都能自动跟上，全程无需重新登录）；
    // 有 refresh token 的（data.bin oauth）留 600s 缓冲，避免频繁刷新。
    const minRemaining = cred.refreshToken ? 600 : 60;
    if (!force && cached && cached.key === key && cached.exp - now > minRemaining) {
      return { cred, token: cached.token, userId: cached.userId || "" };
    }

    if (!force && cred.mode === "oauth" && cred.token && cred.exp - now > minRemaining) {
      cached = { key, token: cred.token, exp: cred.exp, userId: cred.userId, mode: cred.mode };
      return { cred, token: cached.token, userId: cached.userId || "" };
    }

    const proxySelection = await resolveProxySelection(boundProxyMode);
    const egressRefreshKey = `${key}\u0000${proxyEgressKey(proxySelection)}`;
    if (refreshing.has(egressRefreshKey)) return refreshing.get(egressRefreshKey);
    const task = (async () => {
      try {
        let next;
        try {
          if (cred.mode === "oauth" && String(cred.source || "").startsWith("cdp:")) {
            // CDP 活 token 没有 refresh token：「续期」= 重新读运行中桌面端的最新值。
            const live = await detectLiveToken({ fresh: true });
            if (!live?.token) {
              throw new Error(
                `经 CDP 读不到 OrcaTerm 活 token（端口 ${String(cred.source).slice(4)} 未开，或桌面端没在运行）：` +
                  `请在设置面板点「启动 OrcaTerm」打开调试端口，活 token 即自动跟上。` +
                  `若 OrcaTerm 自身登录态已掉，在 OrcaTerm 窗口里重新登录一次即可，插件会自动跟上。`
              );
            }
            if (live.exp && live.exp - now <= 0) {
              throw new Error("OrcaTerm 的活登录态已过期：请在 OrcaTerm 窗口里重新登录一次，登录成功后插件自动跟上（无需改任何配置）。");
            }
            next = { token: live.token, exp: live.exp || now + 7200, userId: live.userId || cred.userId, newRefreshToken: null, responseKeys: ["cdp"] };
          } else if (cred.mode === "oauth") {
            if (!cred.refreshToken) {
              if (cred.refreshTokenIssue) {
                // data.bin 里的 oauth_refresh_token_v2 是桌面端加密密文（非 JWT）：插件没有解密能力，
                // 用它发 refresh 请求只会被服务端判 INVALID_REFRESH_TOKEN，把「本地解不开」误归因成
                // 「服务端作废登录态」。这里直接不发请求，标记本地刷新凭据不可用。
                const err = new Error(
                  `本地刷新凭据不可用（data.bin 里的 oauth_refresh_token_v2 ${describeRefreshIssue(cred.refreshTokenIssue)}）：` +
                    "桌面端以加密密文保存，插件没有解密能力，无法用它自动续期 —— 这不代表服务端把登录态作废。" +
                    "请在设置面板点「启动 OrcaTerm」走 CDP 活 token；若 OrcaTerm 自身登录态也已失效，再在 OrcaTerm 窗口里重新登录一次。"
                );
                err.credentialCode = LOCAL_REFRESH_UNAVAILABLE;
                throw err;
              }
              throw new Error("桌面端登录态已过期，且没有 refresh token —— 请在 OrcaTerm 窗口里重新登录一次（插件会自动跟上），或在设置面板点「启动 OrcaTerm」走 CDP 活 token。");
            }
            next = await refreshOAuthToken(cred, { proxyMode: proxySelection });
          } else {
            next = await issueSessionToken(cred, { proxyMode: proxySelection });
          }
        } catch (error) {
          const code = credentialErrorCode("", error?.message || "");
          if (code) error.credentialCode = code;
          throw error;
        }
        const nextCached = { key, token: next.token, exp: next.exp, userId: next.userId, mode: cred.mode };
        cached = nextCached;
        // 服务端轮换 refresh token 时回写桌面端 data.bin，否则桌面端下次刷新会失败并掉登录。
        if (next.newRefreshToken) {
          try { await persistDesktopOAuthTokens(cred.source, next); } catch {}
        }
        return { cred, token: nextCached.token, userId: nextCached.userId || "" };
      } finally {
        refreshing.delete(egressRefreshKey);
      }
    })();
    refreshing.set(egressRefreshKey, task);
    return task;
  }

  /**
   * 统一取 token 入口：按候选链依次尝试，凭证类失败自动顺延到下一个来源。
   *
   * 这是解决「桌面端 token 被轮换 / 服务端会话失效」的核心：不再把单一来源的失败
   * 当成整体失败，而是清掉该来源的内存与磁盘缓存、冷却 60 秒，继续尝试 session / console。
   *
   * @param {{ force?: boolean, proxyMode?: string }} [options]
   * @returns {Promise<{ cred: object, token: string|null, userId: string, degraded: boolean, fromSource: string }>}
   */
  async function acquireToken({ force = false, proxyMode } = {}) {
    const boundProxyMode = proxyMode === undefined ? runtime.proxy : proxyMode;
    const chain = await resolveCredentialChain();
    if (chain.length === 0) {
      const err = new Error(
        "还没有配置 OrcaTerm 凭证。\n" +
          "请先登录 OrcaTerm 桌面端，然后在设置面板点「启动 OrcaTerm」打开 CDP 调试端口（活 token 自动跟上）；" +
          "或在设置面板粘贴 __Secure-ot_session / 填写控制台 uin + skey。"
      );
      err.code = "NO_CREDENTIAL";
      throw err;
    }

    const now = Math.floor(Date.now() / 1000);
    // 清理过期冷却
    for (const [k, v] of cooldowns) if (v.until <= now) cooldowns.delete(k);

    const failures = [];
    for (let i = 0; i < chain.length; i += 1) {
      const cred = chain[i];
      const key = credKey(cred);
      const cd = activeCooldown(key, boundProxyMode, now);
      if (cd) {
        // 展示冷却原因（上一次失败的错误），避免只看到「冷却中」无从下手。
        failures.push(`${cred.mode}(${cred.source}): ${cd.reason}（冷却中 ${cd.until - now}s）`);
        continue;
      }
      try {
        const got = await ensureToken(force, cred, boundProxyMode);
        // 这枚 token 已被上游判无效：不重复透传，冷却该来源并顺延下一候选。
        const rejected = got?.token ? isTokenRejected(got.token) : null;
        if (rejected) {
          const reason = `token 已被上游拒绝（${rejected.reason}）`;
          cooldowns.set(credentialCooldownKey(key), { until: rejected.until, reason });
          failures.push(`${cred.mode}(${cred.source}): ${reason}`);
          continue;
        }
        lastAuth = { ...got, degraded: i > 0, fromSource: cred.source };
        return lastAuth;
      } catch (error) {
        // 凭证类与网络类错误都顺延到下一个候选：单一来源不可用不应中断整条链。
        const proxyFailure = isProxyEgressFailure(error);
        const code = proxyFailure ? "" : error?.credentialCode || credentialErrorCode("", error?.message || "");
        const reason = code || error?.message || "网络错误";
        const cooldownKey = code ? credentialCooldownKey(key) : proxyCooldownKey(key, boundProxyMode);
        cooldowns.set(cooldownKey, { until: now + 60, reason });
        failures.push(`${cred.mode}(${cred.source}): ${reason}`);
      }
    }

    const cacheUsable = Boolean(
      cached
      && cached.exp > now
      && chain.some((candidate) => credKey(candidate) === cached.key)
      && !isTokenRejected(cached.token)
    );
    if (!cacheUsable) {
      lastAuth = null;
      try { await writeFileAtomic(cacheFile, JSON.stringify({}), 0o600); } catch {}
    }
    const refreshDead = failures.some((f) => /INVALID_REFRESH_TOKEN|token 都失效|凭证续期失败/i.test(f));
    const upstreamRejected = failures.some((f) => f.includes("token 已被上游拒绝"));
    // data.bin 里的 refresh 凭据本来就是插件解不开的密文：这是「本地拿不到可用刷新凭据」，
    // 不是「服务端把登录态作废」。两者必须分开归因，否则会把用户引向无谓的重登。
    const localRefreshUnusable = failures.some(
      (f) => f.includes(LOCAL_REFRESH_UNAVAILABLE) || f.includes("本地刷新凭据不可用")
    );
    const deadLogin = refreshDead || upstreamRejected;
    const verdict = localRefreshUnusable
      ? "本地刷新凭据不可用：data.bin 里的 oauth_refresh_token_v2 是桌面端加密保存的密文，插件没有解密能力，用它续期只会被服务端判无效 —— 这不代表服务端把登录态作废。\n"
      : deadLogin
        ? `本地这枚 access token 已被上游拒收${refreshDead ? "，刷新凭据也没能续上" : ""}，续期后拿到的仍是同一枚 token，重新点「启动 OrcaTerm」也不会恢复。\n`
        : "";
    const guide = localRefreshUnusable
      ? "优先在设置面板点「启动 OrcaTerm」打开 CDP 调试端口，活 token 自动跟上（不需要重新登录）；只有 CDP 也不可用（桌面端没在运行，或它自身的登录态也已失效）时，才需要在 OrcaTerm 窗口里重新登录一次。"
      : deadLogin
        ? "处理办法只有一步：在 OrcaTerm 窗口退出登录 → 重新登录（微信扫码），登录成功后插件自动跟上，无需改配置。"
        : "请任选其一：① 在设置面板点「启动 OrcaTerm」打开 CDP 调试端口，活 token 自动跟上（不需要重新登录）；② 若 OrcaTerm 自身登录态已失效，请在 OrcaTerm 窗口里重新登录一次；③ 在设置面板粘贴新的 __Secure-ot_session。";
    const err = new Error(`${verdict}凭证均不可用（${failures.join("；")}）。${guide}`);
    err.code = "INVALID_CREDENTIAL";
    throw err;
  }

  /**
   * 强制续期：清空内存与磁盘缓存，重新走 refresh / issue 端点；失败则顺延下一个来源。
   *
   * 用于上游返回 10050000 等「token 已被轮换」的场景 —— 桌面端每 2 小时换 token
   * 且不回写 data.bin，插件按 JWT exp 判断「未过期」就会一直透传旧 token。
   */
  async function forceRefreshToken({ proxyMode } = {}) {
    cached = null;
    lastAuth = null;
    // 续期后旧快照/冷却必须一并失效，否则仍会跳过刚被拒绝的来源或取回旧 token。
    // rejectedTokens 例外：它记的是「这枚 token 被服务端判无效」，续期不该清，
    // 否则又会把同一枚废 token 透传回来重试（正是「续期后仍被拒绝」的成因）。
    clearCredentialCooldowns();
    resetCredentialSnapshots();
    try { await writeFileAtomic(cacheFile, JSON.stringify({}), 0o600); } catch {}
    return acquireToken({ force: true, proxyMode });
  }

  /** 兼容入口：与 reference 保持同名。 */
  async function getToken(force = false) {
    const { token, userId } = await acquireToken({ force });
    return { token, userId };
  }

  /** 保存凭证（面板调用）。 */
  async function saveCredential({ kind, cookie, uin, skey } = {}) {
    if (kind === "session") {
      const normalized = normalizeSessionCredential(cookie);
      await mkdir(dirname(cookieFile), { recursive: true });
      await writeFileAtomic(cookieFile, normalized, 0o600);
      await saveRuntime({ cookie: normalized });
      cached = null;
      resetCredentialSnapshots();
      try { await writeFileAtomic(cacheFile, "{}", 0o600); } catch {}
      return { ok: true };
    }
    if (kind === "console") {
      const normalized = normalizeConsoleCredentialPatch({ uin, skey });
      await saveRuntime(normalized);
      cached = null;
      resetCredentialSnapshots();
      try { await writeFileAtomic(cacheFile, JSON.stringify({}), 0o600); } catch {}
      return { ok: true };
    }
    invalidConfig("kind", "必须是 session 或 console");
  }

  /** 清除已保存的凭证。 */
  async function clearCredential() {
    cached = null;
    resetCredentialSnapshots();
    resetLastRefresh();
    await writeFileAtomic(cookieFile, "", 0o600);
    await writeFileAtomic(cacheFile, "{}", 0o600);
    await writeFileAtomic(refreshFile, "{}", 0o600);
    await saveRuntime({ cookie: "", uin: "", skey: "" });
    return { ok: true };
  }

  // CGI 只读接口（额度 / 账号）。
  const cgiClient = createCgiClient({ acquireToken, upstreamFetch });
  const { cgiRequest, fetchProfile, fetchQuota } = cgiClient;

  // ---------------- 连通性测试 ----------------

  /** 发一条最短请求，看能否拿到正文。 */
  async function testModel(model, options = {}) {
    const target = model || runtime.model;
    const boundProxyMode = runtime.proxy;
    const started = Date.now();
    const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_TIMER_MS)
      : 40000;
    const controller = new AbortController();
    let reader = null;
    let readerCancelled = false;
    let rejectDeadline;
    const deadlinePromise = new Promise((_, reject) => { rejectDeadline = reject; });
    deadlinePromise.catch(() => {});
    const cancelReader = (reason) => {
      if (!reader || readerCancelled) return;
      readerCancelled = true;
      try { void reader.cancel(reason).catch(() => {}); } catch {}
    };
    const timer = setTimeout(() => {
      const error = Object.assign(new Error("超时"), { name: "TimeoutError" });
      rejectDeadline(error);
      controller.abort(error);
      cancelReader(error);
    }, timeoutMs);
    const withDeadline = (promise) => Promise.race([promise, deadlinePromise]);

    try {
      let credentialRetried = false;
      for (;;) {
        const auth = await withDeadline(acquireToken({ proxyMode: boundProxyMode }));
        const { cred, token, userId } = auth;
        const seqId = randomUUID();
        const body = buildBody({
          cid: `cid-${randomUUID()}-orcaterm`,
          userId: userId || "",
          model: target,
          seqId,
          input: JSON.stringify({ _format: "acp-prompt", version: 1, prompt: [{ type: "text", text: "只回复两个字：你好" }] }),
          emphasisPrompt: "",
          files: [],
          reasoningEffort: runtime.reasoningEffort,
        });
        const attribution = typeof getAttributionHeaders === "function" ? getAttributionHeaders() : {};
        const res = await withDeadline(upstreamFetch(chatUrl(cred), {
          method: "POST",
          headers: { ...authHeaders({ cred, token, seqId }), ...attribution },
          body: JSON.stringify(body),
          signal: controller.signal,
        }, boundProxyMode));

        if (!res.ok) {
          try { void res.body?.cancel?.().catch?.(() => {}); } catch {}
          const error = `HTTP ${res.status}`;
          await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error });
          return { ok: false, model: target, status: res.status, latencyMs: Date.now() - started, error };
        }

        if (!isSseResponse(res)) {
          const text = await readResponseText(res, { timeoutMs, signal: controller.signal });
          const outcomeData = parseOutcomeBody(text);
          if (outcomeData) {
            const dataText = JSON.stringify(outcomeData);
            const toolCall = outcomeData.tool && typeof outcomeData.tool === "object" ? parseToolCall(dataText) : null;
            let preview = toolCall ? `[工具调用: ${toolCall.name}]` : askTextOf(outcomeData) || extractAnswer(dataText);
            if (!toolCall && preview === dataText) preview = "";
            const ok = Boolean(preview.trim());
            await usage.record({ purpose: "test", model: target, ok, ms: Date.now() - started, firstTokenMs: ok ? Date.now() - started : null });
            return {
              ok,
              model: target,
              status: 200,
              latencyMs: Date.now() - started,
              answerPreview: String(preview || "").slice(0, 160),
              error: ok ? null : "上游返回了非流式结果信封，但其中没有可展示的内容。",
            };
          }
          const err = parseErrorBody(text);
          const detail = err?.message || (err ? `code ${err.code}` : "") || text.slice(0, 160);
          if (isCredentialError(err?.code, err?.message) && !credentialRetried) {
            credentialRetried = true;
            try {
              await withDeadline(forceRefreshToken({ proxyMode: boundProxyMode }));
              continue;
            } catch (refreshError) {
              const message = `凭证已失效：${detail}；自动续期也失败：${refreshError?.message ?? refreshError}。请在设置面板点「启动 OrcaTerm」打开调试端口；若 OrcaTerm 自身登录态也已掉，在 OrcaTerm 窗口重新登录一次。`;
              await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error: message });
              return { ok: false, model: target, status: res.status, latencyMs: Date.now() - started, error: message };
            }
          }
          await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error: detail });
          return {
            ok: false,
            model: target,
            status: res.status,
            latencyMs: Date.now() - started,
            error: isCredentialError(err?.code, err?.message)
              ? `凭证已失效：${detail}。请在设置面板点「启动 OrcaTerm」打开调试端口，活 token 会自动跟上；若 OrcaTerm 自身登录态也已掉，在 OrcaTerm 窗口重新登录一次即可。`
              : detail,
          };
        }

        reader = res.body.getReader();
        readerCancelled = false;
        const decoder = new TextDecoder();
        const parser = createSseFrameParser();
        let answer = "";
        let reasoning = "";
        let firstTokenMs = null;
        let streamError = null;
        let doneReceived = false;
        let streamBytes = 0;
        const consumeFrames = (frames) => {
          for (const frame of frames) {
            const parsed = parseSseFrame(frame);
            if (parsed.kind === "done") {
              doneReceived = true;
              return;
            }
            if (parsed.kind === "error") {
              streamError = parsed.message;
              return;
            }
            if (parsed.kind !== "event") continue;
            const evt = parsed.evt;
            if (!evt || typeof evt !== "object" || Array.isArray(evt)) {
              streamError = "SSE 帧格式无效";
              return;
            }
            if (evt.code != null && Number(evt.code) !== 0) {
              streamError = evt.message || `code ${evt.code}`;
              return;
            }
            if (evt.reasoning === true) {
              const text = typeof evt.reasoningContent === "string" ? evt.reasoningContent : "";
              if (text.trim()) {
                reasoning += text;
                if (firstTokenMs === null) firstTokenMs = Date.now() - started;
              }
            } else if (typeof evt.content === "string" && evt.content.trim()) {
              answer += evt.content;
              if (firstTokenMs === null) firstTokenMs = Date.now() - started;
            }
          }
        };

        try {
          readLoop: while (true) {
            const { done, value } = await withDeadline(reader.read());
            if (done) break;
            streamBytes += value.byteLength;
            if (streamBytes > MAX_SSE_BYTES) {
              const error = Object.assign(new Error("上游 SSE 流超过安全上限"), { name: "ResponseTooLarge" });
              cancelReader(error);
              throw error;
            }
            consumeFrames(parser.push(decoder.decode(value, { stream: true })));
            if (doneReceived || streamError) break readLoop;
          }
          if (!doneReceived && !streamError) consumeFrames(parser.finish());
        } finally {
          cancelReader();
          try { reader.releaseLock(); } catch {}
          reader = null;
        }

        if (streamError) {
          await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error: streamError });
          return { ok: false, model: target, status: 200, latencyMs: Date.now() - started, error: streamError };
        }
        const ok = Boolean(answer.trim() || reasoning.trim());
        await usage.record({ purpose: "test", model: target, ok, ms: Date.now() - started, firstTokenMs });
        return {
          ok,
          model: target,
          status: 200,
          latencyMs: Date.now() - started,
          firstTokenMs,
          answerPreview: answer.slice(0, 160),
          reasoningPreview: reasoning.slice(0, 160),
          error: ok ? null : "模型没有返回内容（可能是限流——单账号约 10 次/分钟；也可能是 token 已被轮换，上游对过期 token 是静默空流）。请在设置面板点「启动 OrcaTerm」后稍候再试。",
        };
      }
    } catch (error) {
      const ms = Date.now() - started;
      const message = error?.name === "TimeoutError" || error?.name === "AbortError" ? "超时" : error?.message ?? String(error);
      await usage.record({ purpose: "test", model: target, ok: false, ms, error: message });
      return { ok: false, model: target, latencyMs: ms, error: message };
    } finally {
      clearTimeout(timer);
      cancelReader();
    }
  }

  // ---------------- CDP 一键启动 ----------------

  /**
   * CDP 端口与安装位置现状（面板「启动 OrcaTerm」按钮用）。
   * 60 秒 TTL 缓存，避免每次状态刷新都起 PowerShell 扫注册表。
   */
  async function cdpStatus() {
    await ensureLoaded();
    const now = Date.now();
    if (cdpStatusCache && now - cdpStatusCacheAt < CDP_STATUS_TTL_MS) return cdpStatusCache;
    const port = cdpPortNow();
    const probe = await cdpProbe(port, { timeoutMs: 1500 });
    let running = [];
    let installations = [];
    if (process.platform === "win32") {
      running = await listRunningOrcaTerm();
      installations = await findOrcaTermInstallations();
    }
    cdpStatusCache = {
      port,
      available: Boolean(probe.tauriPage),
      portOpen: Boolean(probe.portOpen),
      appRunning: running.length > 0,
      running: running.map((x) => x.name),
      installations,
      exeConfigured: runtime.orcatermExe || "",
      launchSupported: process.platform === "win32",
    };
    cdpStatusCacheAt = now;
    return cdpStatusCache;
  }

  /**
   * 一键启动 OrcaTerm 并打开 CDP 调试端口（launch-cdp.js）。
   *
   * 会话保护：本方法默认只「启动」，绝不结束用户已有进程。
   * - 已有 OrcaTerm 在跑且未开端口时，直接返回 runningWithoutCdp 交还用户；
   * - restart=true（面板「关闭并重启」）必须同时带 confirmRestart=true（用户二次确认），
   *   否则返回 needConfirm 且不产生任何进程副作用 —— 这条约束在下层 launch-cdp.js
   *   也会再校验一次，避免绕过 UI 直接调接口误断会话。
   *
   * 成功后立即失效 CDP token 缓存与冷却，下一次取 token 就走上活 token。
   */
  async function launchCdp({ restart = false, confirmRestart = false } = {}) {
    await ensureLoaded();
    if (restart && !confirmRestart) {
      const running = await listRunningOrcaTerm().catch(() => []);
      return {
        ok: false,
        status: "needConfirm",
        port: cdpPortNow(),
        running: [...new Set(running.map((x) => x.name))],
        pids: running.map((x) => x.pid),
        detail:
          "「关闭并重启」会强制结束所有 OrcaTerm 进程（包括你正在使用的窗口），当前终端会话会断开。" +
          "请先在面板上确认「关闭并重启（会断开当前会话）」。",
      };
    }
    const result = await launchOrcaTermCdp({
      port: cdpPortNow(),
      exe: runtime.orcatermExe,
      restart,
      confirmRestart,
    });
    if (result.ok) {
      bumpCdpCache();
      cooldowns.clear();
      // 启动成功 ≠ 登录态可用：先清掉内存里的旧 token，再实测刚拉起的实例能否读到有效活 token。
      // 不做这一步的话，面板显示「启动成功」，下一次请求却仍沿用启动前的失效 token，
      // 用户看到的就是「随后会话中断、无法使用」。
      cached = null;
      lastAuth = null;
      if (runtime.desktopAuth !== false) {
        const live = await detectLiveToken({ fresh: true }).catch(() => null);
        const nowSec = Math.floor(Date.now() / 1000);
        const usable = Boolean(live?.token) && (!live.exp || live.exp - nowSec > 0);
        result.liveToken = {
          usable,
          source: live?.source || null,
          userId: live?.userId || null,
          exp: live?.exp || null,
        };
        if (!usable) {
          result.warning = live?.token
            ? "OrcaTerm 已启动，但桌面端登录态已过期：请在 OrcaTerm 窗口里重新登录一次，登录后插件自动跟上（配置无需改动）。"
            : "OrcaTerm 已启动、调试端口已打开，但没读到桌面端登录态：请在 OrcaTerm 里确认已登录，然后重新点一次「启动」。";
        }
      }
    }
    return result;
  }

  /** 失效 CDP 探测与活 token 缓存（面板改端口 / exe 路径后调用）。 */
  function bumpCdpCache() {
    resetCdpSnapshot();
    cdpStatusCache = null;
    cdpStatusCacheAt = 0;
  }

  // ---------------- 快照 ----------------

  async function snapshot() {
    await ensureLoaded();
    const chain = await resolveCredentialChain();
    const cred = chain[0] || null;
    const d = runtime.desktopAuth === false ? null : await detectDesktop();
    const cdpLive = runtime.desktopAuth === false ? null : await detectLiveToken();
    // 只读展示：不再调用 ensureToken（避免面板刷新触发续期/写盘）。
    // 优先用最近一次 acquireToken 的结果，其次用候选自身的 oauth token。
    const proxyEffective = await resolveProxy();
    const proxyProbe = proxyEffective ? await probeProxyCached(proxyEffective) : null;
    let tokenInfo = null;
    try {
      const src = lastAuth?.token
        ? lastAuth
        : cred && cred.mode === "oauth" && cred.token
          ? { token: cred.token, userId: cred.userId }
          : null;
      const payload = src?.token ? parseJwt(src.token) : null;
      tokenInfo = {
        present: Boolean(src?.token),
        userId: src?.userId || payload?.userId || null,
        exp: payload?.exp ?? (cred?.mode === "oauth" ? cred.exp ?? null : null),
        expIso: payload?.exp ? new Date(payload.exp * 1000).toISOString() : null,
        source: lastAuth?.fromSource || cred?.source || null,
      };
    } catch (error) {
      tokenInfo = { present: false, error: error?.message ?? String(error) };
    }

    const proxyDeadState = proxyChannel.getProxyDead();

    return {
      config: { ...getPublicRuntime(), models: allModels(), options: OPTIONS },
      // 当前模型实际下发的档位（已按模型能力收敛）：面板据此渲染单档/多档。
      effort: resolveEffort(),
      effortNotice,
      quotaNote: QUOTA_NOTE,
      usage: await usage.summary(30),
      proxy: {
        configured: runtime.proxy ? safeProxyUrl(runtime.proxy) : runtime.proxy,
        effective: proxyEffective ? safeProxyUrl(proxyEffective) : "",
        // reachable：{ ok, error }；直连模式（proxyEffective 为空）时为 null
        reachable: proxyProbe,
        autoDirectUntil:
          proxyEffective === proxyDeadState.url && Date.now() < proxyDeadState.until ? proxyDeadState.until : null,
      },
      credential: cred
        ? {
            present: true,
            mode: cred.mode,
            source: cred.source,
            userId: cred.userId || null,
            exp: cred.exp || null,
            expIso: cred.exp ? new Date(cred.exp * 1000).toISOString() : null,
            cookieLength: cred.cookie ? cred.cookie.length : 0,
          }
        : { present: false },
      sources: d
        ? {
            enabled: d.enabled,
            oauth: d.oauth
              ? {
                  present: true,
                  source: d.oauth.source,
                  userId: d.oauth.userId || null,
                  exp: d.oauth.exp || null,
                  expIso: d.oauth.exp ? new Date(d.oauth.exp * 1000).toISOString() : null,
                  hasRefreshToken: Boolean(d.oauth.refreshToken),
                  // 非空表示 data.bin 里的刷新凭据形态就不合法（桌面端加密密文），插件不拿它续期。
                  refreshTokenIssue: d.oauth.refreshTokenIssue || "",
                }
              : { present: false },
            bins: d.paths.bins.map((p) => ({ path: p, found: Boolean(d.oauth && d.oauth.source === p) })),
            cookieFiles: d.paths.cookies.map((p) => ({ path: p, found: Boolean(d.cookies && d.cookies.path === p) })),
            desktopCookieNames: d.cookies?.names || [],
            cdp: {
              port: cdpPortNow(),
              available: Boolean(cdpLive),
              source: cdpLive?.source || null,
              exp: cdpLive?.exp || null,
            },
          }
        : { enabled: false },
      credentialChain: chain.map((c) => {
        const key = credKey(c);
        const candidateToken = cached?.key === key
          ? cached.token
          : lastAuth?.cred && credKey(lastAuth.cred) === key
            ? lastAuth.token
            : c.token;
        const rejected = candidateToken ? isTokenRejected(candidateToken) : null;
        const cooldown = activeCooldown(key, runtime.proxy) || (rejected && {
          until: rejected.until,
          reason: `token 已被上游拒绝（${rejected.reason}）`,
        });
        return {
          mode: c.mode,
          source: c.source,
          cooledDown: Boolean(cooldown),
          cooldownReason: cooldown?.reason ?? null,
        };
      }),
      token: tokenInfo,
      cdpLaunch: await cdpStatus(),
      lastCall: getPublicLastCall(),
      // 宿主工具数组结构指纹（首轮采样，进程内常驻）；未采样为 null。
      toolShape: toolShapeSample,
      lastRefresh: getLastRefresh(),
      files: { configFile, cookieFile, cacheFile, usageFile: usage.file },
    };
  }

  return {
    ready: () => ensureLoaded(),
    getRuntime: () => runtime,
    getPublicRuntime,
    getModels: allModels,
    getEnabledModels: enabledModels,
    getEffortNotice,
    resolveEffort,
    isDisabled,
    setModelEnabled,
    saveRuntime,
    resolveCredential,
    resolveCredentialChain,
    ensureToken,
    acquireToken,
    getToken,
    forceRefreshToken,
    markTokenRejected,
    getProxyCooldown,
    recordProxyFailure,
    saveCredential,
    clearCredential,
    detectDesktop,
    cdpStatus,
    launchCdp,
    bumpCdpCache,
    testModel,
    fetchQuota,
    fetchProfile,
    snapshot,
    upstreamFetch,
    resolveProxy,
    usage,
    noteCall,
    getLastCall: () => lastCall,
    dshHome,
    attachmentsDir,
    configFile,
    cookieFile,
  };
}
