/**
 * Host 侧数据层：配置合并、凭证解析、token 续期、模型清单、状态快照。
 *
 * 配置持久化在 ~/.dsh/orcaterm-connect-config.json，与 cordis.patch.yml 的初始值合并。
 * 凭证四类来源：桌面端 OAuth / CDP 活 token（credentials-cdp.js）/ 网页 session / 控制台 uin+skey。
 */
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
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
  credentialErrorCode,
  isCredentialError,
  isSseResponse,
  parseErrorBody,
  parseOutcomeBody,
  parseSseData,
} from "./protocol.js";
import { createProxyFetch, detectSystemProxy, describeNetError, isProxyTransportError, normalizeProxyUrl, probeProxy, shouldBypassProxy } from "./proxy-http.js";

const ORIGIN = "https://orcaterm.ai";
const ISSUE_URL = `${ORIGIN}/cgi/api?action=OAuthIssueAccessToken`;
const REFRESH_URL = "https://orcaterm.com/cgi/api?action=OAuthRefreshToken";
const CGI_API = `${ORIGIN}/cgi/api`;

/** 可用模型清单。
 *
 * 取自 opencode-orcaterm-auth 的 MODEL_SPECS（9 个推荐 id）与
 * orcaterm-model-proxy 的实测清单，去重后按厂商分组。
 *
 * contextWindow（token）：参考 opencode-orcaterm-auth README 的模型表
 * （DeepSeek V4 系列 128k），统一按 128K 保守上报——DSH 的
 * compaction-basic 用它算压缩阈值，报小只会提前压缩（无害），报大会在上游
 * 真溢出时才炸。OrcaTerm 的 ACP 信封服务端容量更大（256k~1M 档），
 * 约束的是底层模型窗口。
 */
export const DEFAULT_CONTEXT_WINDOW = 131072;

export const DEFAULT_MODELS = [
  { id: "TokenHub/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", vendor: "DeepSeek", free: true, note: "默认" },
  { id: "TokenHub/deepseek-v4-flash", name: "DeepSeek V4 Flash", vendor: "DeepSeek", free: true },
  { id: "TokenHub/deepseek-v4-pro", name: "DeepSeek V4 Pro", vendor: "DeepSeek", free: true },
  { id: "TokenHub/kimi-k3", name: "Kimi K3", vendor: "Moonshot", free: true },
  { id: "TokenHub/glm-5.3-flash", name: "GLM 5.3 Flash", vendor: "智谱", free: true },
  { id: "TokenHub/glm-5.3", name: "GLM 5.3", vendor: "智谱", free: true, noVision: true },
  { id: "TokenHub/glm-5.2", name: "GLM 5.2", vendor: "智谱", free: true },
  { id: "Hunyuan3/hy3", name: "Hunyuan 3", vendor: "腾讯混元", free: true, noVision: true },
  { id: "Hunyuan3/hy4-preview", name: "Hunyuan 4 Preview", vendor: "腾讯混元", free: true },
];

/** 可调参数的合法取值，供面板渲染下拉框。 */
export const OPTIONS = {
  reasoningEffort: ["low", "medium", "high"],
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
  "showReasoning",
  "enableTools",
  "enableImages",
  "maxRetries",
  "fallbackModel",
  "connectTimeoutMs",
  "titleTimeoutMs",
  "contextTrimChars",
  "disabledModels",
  "proxy",
  "contextWindow",
  "cdpPort",
  "orcatermExe",
];

export function parseJwt(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length < 2) return null;
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    b64 += "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

async function readTextFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

function credKey(cred) {
  if (!cred) return "";
  // oauth 凭证带上 source：不同来源（data.bin / cdp:9223）的 token 前 24 字符
  // 往往是同一个 JWT 头（eyJhbGciOiJIUzI1NiIsInR5...），不带来源会误去重。
  if (cred.mode === "oauth") return `oauth:${cred.source || "-"}:${String(cred.token).slice(0, 24)}`;
  if (cred.mode === "console") return `console:${cred.cookie}`;
  return `session:${cred.cookie}`;
}

/**
 * CDP 端口取值优先级：环境变量 ORCATERM_CDP_PORT > 面板配置 cdpPort > 默认 9223。
 * 面板里的「启动」按钮与活 token 读取都用同一个值，保证一致。
 */
function resolveCdpPort(cfgValue) {
  const env = Number(process.env.ORCATERM_CDP_PORT);
  if (Number.isInteger(env) && env > 0 && env <= 65535) return env;
  const cfgP = Number(cfgValue);
  if (Number.isInteger(cfgP) && cfgP > 0 && cfgP <= 65535) return cfgP;
  return 9223;
}

/**
 * 创建 Host 侧数据层。
 *
 * @param {{ config: object, warn: (msg: string) => void }} params
 */
export function createService({ config, warn }) {
  const cfg = config || {};
  const configFile = cfg.configFile || join(homedir(), ".dsh", "orcaterm-connect-config.json");
  const cookieFile = cfg.cookieFile || join(homedir(), ".dsh", "orcaterm-cookie.txt");
  const cacheFile = join(homedir(), ".dsh", "orcaterm-token.json");

  const usage = createUsageStore();

  let runtime = {
    authMode: typeof cfg.authMode === "string" ? cfg.authMode : "auto",
    desktopAuth: cfg.desktopAuth !== false,
    cookie: typeof cfg.cookie === "string" ? cfg.cookie : "",
    uin: typeof cfg.uin === "string" ? cfg.uin : "",
    skey: typeof cfg.skey === "string" ? cfg.skey : "",
    model: cfg.model || DEFAULT_MODELS[0].id,
    reasoningEffort: cfg.reasoningEffort || "high",
    showReasoning: cfg.showReasoning !== false,
    enableTools: cfg.enableTools !== false,
    enableImages: cfg.enableImages !== false,
    maxRetries: Number.isInteger(cfg.maxRetries) ? cfg.maxRetries : 2,
    fallbackModel: typeof cfg.fallbackModel === "string" ? cfg.fallbackModel : "",
    connectTimeoutMs: Number.isFinite(cfg.connectTimeoutMs) ? cfg.connectTimeoutMs : 60000,
    // 标题辅助请求的独立超时：它不影响用户等正文，但拖太久标题一直空着。
    titleTimeoutMs: Number.isFinite(cfg.titleTimeoutMs) ? cfg.titleTimeoutMs : 15000,
    contextTrimChars: Number.isFinite(cfg.contextTrimChars) ? cfg.contextTrimChars : 200000,
    disabledModels: Array.isArray(cfg.disabledModels)
      ? cfg.disabledModels.filter((x) => typeof x === "string" && x)
      : [],
    models: Array.isArray(cfg.models) && cfg.models.length > 0 ? cfg.models : null,
    proxy: typeof cfg.proxy === "string" ? cfg.proxy : "auto",
    contextWindow: Number.isFinite(cfg.contextWindow) && cfg.contextWindow > 0
      ? Math.floor(cfg.contextWindow)
      : DEFAULT_CONTEXT_WINDOW,
    cdpPort: resolveCdpPort(cfg.cdpPort),
    orcatermExe: typeof cfg.orcatermExe === "string" ? cfg.orcatermExe : "",
  };

  /** 生效代理 URL（""=直连）：auto → 环境变量 ORCATERM_PROXY 覆盖 → 系统代理；其余原样。 */
  async function resolveProxy() {
    const mode = String(runtime.proxy ?? "auto");
    if (mode === "auto") {
      const env = process.env.ORCATERM_PROXY || "";
      if (env.trim()) return normalizeProxyUrl(env);
      return normalizeProxyUrl(await detectSystemProxy());
    }
    if (mode === "none" || mode === "direct") return "";
    return normalizeProxyUrl(mode);
  }

  let proxyFetchCache = null;
  let proxyFetchCacheUrl = null;
  /** 按 URL 记录「代理通道 5 分钟内已知不可用」：期间请求直接走直连，不再先试注定失败的代理。
   *  只在*传输级*代理失败（连不上 / CONNECT 被拒 / 隧道断）时标记；HTTP 层失败不算。
   *  换回活代理（auto 重新探到别的 URL）后不殃及新 URL。 */
  let proxyDead = { url: "", until: 0 };
  const PROXY_DEAD_TTL_MS = 5 * 60_000;
  /** 可达性探测结果缓存（60 秒，面板轮询 /status 用）。 */
  let proxyProbeCache = { url: "", at: 0, result: null };
  let lastProxyDownWarnAt = 0;

  /** 缓存 60 秒的代理可达性探测。 */
  async function probeProxyCached(proxyUrl) {
    const now = Date.now();
    if (proxyProbeCache.url === proxyUrl && proxyProbeCache.result && now - proxyProbeCache.at < 60_000) {
      return proxyProbeCache.result;
    }
    proxyProbeCache = { url: proxyUrl, at: now, result: await probeProxy(proxyUrl) };
    return proxyProbeCache.result;
  }

  /**
   * 上游请求统一入口：有代理且目标不在本机时走 CONNECT 隧道，否则直连。
   *
   * 代理通道本身断了（ECONNREFUSED / CONNECT 被拒 / 隧道中途断，即代理软件没开、
   * 端口换了这类情况）：同一请求内自动降级直连，并把该代理标记 5 分钟「已知不可用」；
   * 直连也失败时抛出同时说明两边的组合错误（fake-ip 机器上直连必挂，提示用户启动代理软件）。
   */
  async function upstreamFetch(url, options = {}) {
    const proxyUrl = await resolveProxy();
    if (!proxyUrl || shouldBypassProxy(url)) return fetch(url, options);
    if (proxyFetchCacheUrl !== proxyUrl) {
      proxyFetchCache = createProxyFetch(proxyUrl);
      proxyFetchCacheUrl = proxyUrl;
    }

    const tryDirect = async (reason) => {
      try {
        return await fetch(url, options);
      } catch (directError) {
        if (directError?.name === "AbortError") throw directError; // 用户中止不包装
        const err = new Error(
          `代理 ${proxyUrl} 不可用（${reason}），直连也失败（${describeNetError(directError)}）。` +
            `请启动你的代理软件（Clash/mihomo 等）；若本机不走 fake-ip，可在面板把出站代理设为 none。`,
        );
        err.proxyFallback = true;
        err.cause = directError;
        throw err;
      }
    };

    if (proxyDead.url === proxyUrl && Date.now() < proxyDead.until) {
      return tryDirect("近期连接失败，降级中");
    }
    try {
      return await proxyFetchCache(url, options);
    } catch (proxyError) {
      if (!isProxyTransportError(proxyError)) throw proxyError; // HTTP 层 / 中止：原样抛出
      proxyDead = { url: proxyUrl, until: Date.now() + PROXY_DEAD_TTL_MS };
      if (Date.now() - lastProxyDownWarnAt > 2 * 60_000) {
        lastProxyDownWarnAt = Date.now();
        warn?.(`orcaterm: 代理 ${proxyUrl} 通道不可用（${describeNetError(proxyError)}），${PROXY_DEAD_TTL_MS / 60_000} 分钟内自动改走直连`);
      }
      return tryDirect(describeNetError(proxyError));
    }
  }

  let lastCall = null;
  let cached = null;
  /** 最近一次 acquireToken 的结果，供 snapshot 只读展示（避免再次触发续期）。 */
  let lastAuth = null;
  /** 最近一次 OAuth 续期诊断（是否轮换了 refresh token 等）。 */
  let lastRefresh = null;
  /** 并发去重：credKey -> Promise。 */
  const refreshing = new Map();
  let loaded = false;
  let desktopSnapshot = null;
  let desktopSnapshotAt = 0;
  let cdpSnapshot = null;
  let cdpSnapshotAt = 0;
  /** 凭证候选失效冷却：key -> { until, reason }。仅内存，不写盘。 */
  const cooldowns = new Map();
  /**
   * 被上游明确拒绝的 token 指纹：fp -> { until, reason }。仅内存，不写盘。
   *
   * 与 cooldowns 的分工：cooldowns 记「这个来源取不到 token」，这里记「这枚 token 被服务端判无效」。
   * 桌面端 AuthStore 只看本地 JWT exp 就报 token fresh、skip refresh，服务端却已作废整个会话，
   * 于是续期后 chain 仍会把同一枚废 token 透传上来 —— 用它去重，避免反复重试同一枚 token
   * 并给出误导性的「自动续期后仍被拒绝」。
   */
  const rejectedTokens = new Map();
  /** 被拒 token 的观察期：30 分钟内不再透传；重新登录会换出新 token（指纹不同），不受影响。 */
  const REJECTED_TTL_S = 1800;

  /** token 指纹（sha256 前 16 位，只用于比对，不落盘、不外泄）。 */
  function tokenFingerprint(token) {
    const t = String(token || "");
    if (!t) return "";
    return createHash("sha256").update(t).digest("hex").slice(0, 16);
  }

  /**
   * 上游拒绝某枚 token 时登记（由 index.js 收到 10050000 / 401 等凭证错误时调用）。
   *
   * @param {string} token 被拒绝的 token。
   * @param {string} [reason] 拒绝原因（写进诊断信息与冷却原因）。
   * @returns {string|null} token 指纹；token 为空时返回 null。
   */
  function markTokenRejected(token, reason = "") {
    const fp = tokenFingerprint(token);
    if (!fp) return null;
    rejectedTokens.set(fp, {
      until: Math.floor(Date.now() / 1000) + REJECTED_TTL_S,
      reason: String(reason || "上游拒绝"),
    });
    return fp;
  }

  /** 该 token 是否仍在被上游拒绝的观察期内；是则返回登记项，否则 null。 */
  function isTokenRejected(token) {
    const fp = tokenFingerprint(token);
    if (!fp) return null;
    const hit = rejectedTokens.get(fp);
    if (!hit) return null;
    if (hit.until <= Math.floor(Date.now() / 1000)) {
      rejectedTokens.delete(fp);
      return null;
    }
    return hit;
  }

  /** 桌面端快照 TTL：60 秒，避免一直读盘，也能在重新登录后较快恢复。 */
  const DESKTOP_SNAPSHOT_TTL_MS = 60_000;
  /** CDP 活 token 缓存 TTL：30 秒（够一次请求用，又不至于拿到太旧的）。 */
  const CDP_TTL_MS = 30_000;
  /** CDP 端口/安装位置探测缓存 TTL：60 秒（面板状态展示用，不频繁起 PowerShell）。 */
  const CDP_STATUS_TTL_MS = 60_000;
  let cdpStatusCache = null;
  let cdpStatusCacheAt = 0;

  /** 当前生效的 CDP 端口（面板配置可改，改完立即生效）。 */
  function cdpPortNow() {
    const n = Number(runtime.cdpPort);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 9223;
  }

  function noteCall(info) {
    lastCall = { at: new Date().toISOString(), ...info };
  }

  /** 合并磁盘配置（磁盘覆盖 patch 初始值）。 */
  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try {
      const disk = JSON.parse(await readFile(configFile, "utf8"));
      if (!disk || typeof disk !== "object") return;
      for (const key of RUNTIME_KEYS) {
        if (disk[key] === undefined) continue;
        if (key === "disabledModels") {
          if (Array.isArray(disk[key])) runtime.disabledModels = disk[key].filter((x) => typeof x === "string" && x);
        } else if (key === "models") {
          if (Array.isArray(disk[key]) && disk[key].length > 0) runtime.models = disk[key];
        } else {
          runtime[key] = disk[key];
        }
      }
    } catch {
      // 没有磁盘配置是正常情况
    }
  }

  /** 把运行时配置写回磁盘（只写白名单字段）。 */
  async function saveRuntime(patch = {}) {
    const next = {};
    for (const key of RUNTIME_KEYS) next[key] = runtime[key];
    Object.assign(next, patch);
    for (const [key, value] of Object.entries(patch)) {
      if (RUNTIME_KEYS.includes(key)) runtime[key] = value;
    }
    await ensureLoaded();
    try {
      await mkdir(dirname(configFile), { recursive: true });
      await writeFile(configFile, JSON.stringify(next, null, 2), "utf8");
    } catch (error) {
      warn?.(`orcaterm: 配置写入失败：${error?.message ?? error}`);
    }
    return runtime;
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
      }));
    }
    return DEFAULT_MODELS.map((m) => ({ ...m }));
  }

  function isDisabled(id) {
    return runtime.disabledModels.includes(id);
  }

  function enabledModels() {
    return allModels().filter((m) => !isDisabled(m.id));
  }

  /** 启用 / 停用某个模型。 */
  async function setModelEnabled(id, enabled) {
    const set = new Set(runtime.disabledModels);
    if (enabled) set.delete(id);
    else set.add(id);
    runtime.disabledModels = [...set];

    // 默认模型或备用模型被停用时，静默回退到第一个可用模型
    if (isDisabled(runtime.model)) runtime.model = enabledModels()[0]?.id || "";
    if (runtime.fallbackModel && isDisabled(runtime.fallbackModel)) runtime.fallbackModel = "";

    await saveRuntime();
    return {
      disabledModels: runtime.disabledModels,
      model: runtime.model,
      fallbackModel: runtime.fallbackModel,
    };
  }

  // ---------------- 凭证 ----------------

  /** 尝试从运行中的桌面端（CDP 调试端口）拿最新的活 token；失败返回 null。 */
  async function detectLiveToken({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && cdpSnapshot && now - cdpSnapshotAt < CDP_TTL_MS) return cdpSnapshot;
    const live =
      runtime.desktopAuth === false
        ? null
        : await harvestDesktopLiveToken({ port: cdpPortNow() });
    cdpSnapshot = live;
    cdpSnapshotAt = now;
    return live;
  }

  async function detectDesktop() {
    const now = Date.now();
    if (desktopSnapshot && now - desktopSnapshotAt < DESKTOP_SNAPSHOT_TTL_MS) return desktopSnapshot;
    const paths = desktopCandidatePaths();
    const oauth = runtime.desktopAuth === false ? null : await harvestDesktopOAuth();
    const cookies = runtime.desktopAuth === false ? null : await harvestDesktopCookies();
    desktopSnapshot = {
      paths,
      oauth,
      cookies,
      live: null,
      enabled: runtime.desktopAuth !== false,
    };
    desktopSnapshotAt = now;
    return desktopSnapshot;
  }

  /**
   * 解析凭证候选链（按优先级）。
   *
   * auto：手动 session → 桌面端（CDP 活 token > data.bin oauth > 桌面 session > 桌面 console）→ 磁盘 session
   * desktop：仅桌面端（默认不越模式降级）
   * session / console：单候选
   *
   * @returns {Promise<object[]>} 凭证对象数组，已去重、过滤空值。
   */
  async function resolveCredentialChain() {
    const mode = String(runtime.authMode || "auto").toLowerCase();
    const envCookie = process.env.ORCATERM_COOKIE || process.env.ORCATERM_SESSION || "";
    const chain = [];
    const seen = new Set();
    const push = (cred) => {
      if (!cred) return;
      const key = credKey(cred);
      if (!key || seen.has(key)) return;
      seen.add(key);
      chain.push(cred);
    };

    if (mode === "console") {
      const cookie = buildConsoleCookie({ uin: runtime.uin, skey: runtime.skey });
      if (cookie) push({ mode: "console", cookie, uin: runtime.uin || "", skey: runtime.skey || "", source: "patch" });
      return chain;
    }

    if (mode === "session") {
      const raw = runtime.cookie || envCookie || (await readTextFile(cookieFile));
      if (raw && raw.trim()) {
        try {
          const { cookie } = normalizeSessionCookie(raw);
          push({ mode: "session", cookie, source: runtime.cookie ? "patch" : envCookie ? "env" : "file" });
        } catch {}
      }
      return chain;
    }

    // auto：显式配置优先
    if (runtime.cookie || envCookie) {
      try {
        const { cookie } = normalizeSessionCookie(runtime.cookie || envCookie);
        push({ mode: "session", cookie, source: runtime.cookie ? "patch" : "env" });
      } catch {}
    }

    const d = await detectDesktop();

    if (mode === "desktop") {
      // 桌面端：data.bin OAuth（带 refresh，能自动跟上 2 小时轮换）在前；
      // CDP 活 token 是救援通道（data.bin 的 refresh token 被服务端轮换失效时顶上）。
      if (d.oauth) push({ ...d.oauth, source: d.oauth.source });
      const live = await detectLiveToken();
      if (live && live.token) push({ ...live, source: live.source });
      return chain;
    }

    // auto：data.bin OAuth 优先（账号稳定、自动续期），CDP 活 token 其次（救援），
    // 再退回桌面 session / console / 磁盘 cookie。
    if (d.oauth) push({ ...d.oauth, source: d.oauth.source });
    const live = await detectLiveToken();
    if (live && live.token) push({ ...live, source: live.source });

    if (d.cookies?.session) {
      try {
        const { cookie } = normalizeSessionCookie(d.cookies.session);
        push({ mode: "session", cookie, source: `desktop:${d.cookies.path}` });
      } catch {}
    }

    if (d.cookies?.uin && d.cookies?.skey) {
      push({
        mode: "console",
        cookie: buildConsoleCookie(d.cookies),
        uin: d.cookies.uin,
        skey: d.cookies.skey,
        p_skey: d.cookies.p_skey,
        source: `desktop:${d.cookies.path}`,
      });
    }

    const fileRaw = await readTextFile(cookieFile);
    if (fileRaw.trim()) {
      try {
        const { cookie } = normalizeSessionCookie(fileRaw);
        push({ mode: "session", cookie, source: "file" });
      } catch {}
    }

    return chain;
  }

  /** 取第一个候选（兼容旧调用）。 */
  async function resolveCredential() {
    const chain = await resolveCredentialChain();
    return chain[0] || null;
  }

  /** 调 OAuthRefreshToken 换桌面端 token。 */
  async function refreshOAuthToken(cred) {
    const overrideFile = join(homedir(), ".dsh", "orcaterm-connect-refresh.json");
    const readOverride = async () => {
      try {
        const raw = JSON.parse(await readFile(overrideFile, "utf8"));
        return typeof raw?.token === "string" && raw.token ? raw : null;
      } catch {
        return null;
      }
    };
    let override = await readOverride();

    const attempt = async (refreshToken) => {
      let res;
      try {
        res = await upstreamFetch(REFRESH_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://orcaterm.com",
            referer: "https://orcaterm.com/",
            "user-agent": UA,
          },
          body: JSON.stringify({
            action: "OAuthRefreshToken",
            data: { accessToken: cred.token, ...(refreshToken ? { refreshToken } : {}) },
          }),
          timeoutMs: 30000,
        });
      } catch (error) {
        throw new Error(`无法连接 ${REFRESH_URL}：${error?.message ?? error}`);
      }

      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { throw new Error(`续期响应不是 JSON：${text.slice(0, 160)}`); }

      const r = json?.data?.Response;
      if (!r || r.Error || (r.Code != null && r.Code !== 0)) {
        const code = String(r?.Error?.Code ?? r?.Error?.Message ?? r?.Message ?? "");
        // 上游明确 INVALID_REFRESH_TOKEN：加密 refresh token 已被服务端作废，任何续期组合都不可能成功，
        // 提示必须直指「重新登录」，不能让用户误以为是偶发失败再等等看。
        const dead = /invalid[_\s-]?refresh[_\s-]?token/i.test(code) || /invalid[_\s-]?refresh/i.test(String(r?.Error?.Message ?? ""));
        const head = `凭证续期失败（${r?.Error?.Message || r?.Message || `Code ${r?.Code}`}）${dead ? "，服务端返回 INVALID_REFRESH_TOKEN" : ""}`;
        throw new Error(
          dead
            ? `${head}：桌面端的 access / refresh token 已被服务端整体作废，插件无法再自动续期。唯一的办法是在 OrcaTerm 窗口退出登录 → 重新登录（微信扫码），登录成功后插件自动跟上，无需改配置。`
            : `${head}。续期未成功，可能 OrcaTerm 自身登录态已失效 —— 请在 OrcaTerm 窗口重新登录一次；或改用网页 Cookie。`
        );
      }
      if (!r.AccessToken) throw new Error(`续期未返回 token：${text.slice(0, 160)}`);

      const payload = parseJwt(r.AccessToken);
      const exp = payload?.exp ?? Math.floor(Date.now() / 1000) + Number(r.ExpiresIn || 7200);
      return {
        token: r.AccessToken,
        exp,
        userId: payload?.userId ?? cred.userId,
        newRefreshToken: typeof r.RefreshToken === "string" && r.RefreshToken ? r.RefreshToken : null,
        responseKeys: Object.keys(r),
      };
    };

    let next;
    try {
      // 两个字段一起发：access token 过期但 refresh token 仍有效时也能续上。
      next = await attempt(cred.refreshToken || "");
    } catch (firstError) {
      // refresh token 可能已被轮换（data.bin 不更新）：用上次成功续期保存的新 refresh token 再试一次。
      if (override && override.token !== cred.refreshToken) {
        try {
          next = await attempt(override.token);
          override = null;
        } catch (secondError) {
          throw new Error(`${firstError.message}；且回退的 refresh token 也失败：${secondError.message}`);
        }
      } else {
        throw firstError;
      }
    }

    if (next.newRefreshToken && next.newRefreshToken !== cred.refreshToken) {
      // 服务端轮换了 refresh token：落盘保存，供 data.bin 里的旧值失效后回退。
      override = { token: next.newRefreshToken, at: Date.now() };
      try {
        await mkdir(dirname(overrideFile), { recursive: true });
        await writeFile(overrideFile, JSON.stringify(override), "utf8");
      } catch {
        override = null;
      }
    }
    lastRefresh = {
      at: new Date().toISOString(),
      rotated: Boolean(next.newRefreshToken),
      responseKeys: next.responseKeys,
    };
    return next;
  }

  /**
   * 把续期结果回写桌面端 data.bin（仅在服务端轮换了新 refresh token 时）。
   *
   * 服务端换 token 会同时轮换 refresh token，而桌面端自己仍保存旧值；插件若只把新 token
   * 放在自己这边，桌面端下次刷新就会失败并掉登录（用户视角：在插件里用过之后，
   * OrcaTerm 的会话/登录态就断了）。因此这里做「读-改-写」：只覆盖 token 相关键、
   * 保留其它字段，临时文件 + rename 原子替换。
   */
  async function persistDesktopOAuthTokens(source, next) {
    const path = String(source || "");
    if (!path.toLowerCase().endsWith("data.bin")) return false;
    let json;
    try {
      json = JSON.parse(await readFile(path, "utf8"));
    } catch {
      return false;
    }
    if (!json || typeof json !== "object") return false;

    const exp = Number(next.exp);
    if (!Number.isFinite(exp)) return false;
    const expMs = exp > 1e12 ? Math.floor(exp) : Math.floor(exp * 1000);
    const unchanged =
      (next.token ? json.oauth_access_token === next.token : true) &&
      (next.newRefreshToken ? json.oauth_refresh_token_v2 === next.newRefreshToken : true) &&
      Number(json.oauth_expires_at) === expMs;
    if (unchanged) return false;

    if (next.token) json.oauth_access_token = next.token;
    if (next.newRefreshToken) json.oauth_refresh_token_v2 = next.newRefreshToken;
    json.oauth_expires_at = expMs;
    if (next.userId != null && String(next.userId)) json.userId = String(next.userId);

    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(json), "utf8");
    await rename(tmp, path);
    return true;
  }

  /** 用 __Secure-ot_session 换 AccessToken。 */
  async function issueSessionToken(cred) {
    let res;
    try {
      res = await upstreamFetch(ISSUE_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          referer: `${ORIGIN}/terminal`,
          "user-agent": UA,
          cookie: cred.cookie,
        },
        body: JSON.stringify({ action: "OAuthIssueAccessToken", data: {} }),
        timeoutMs: 30000,
      });
    } catch (error) {
      throw new Error(`无法连接 ${ORIGIN}：${error?.message ?? error}`);
    }

    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`续期响应不是 JSON：${text.slice(0, 160)}`); }

    const r = json?.data?.Response;
    if (!r || r.Error) {
      throw new Error(`凭证续期失败（${r?.Error?.Message || text.slice(0, 120)}）。可能是登录状态已过期 —— 请重新获取 __Secure-ot_session。`);
    }
    if (!r.AccessToken) throw new Error(`续期未返回 token：${text.slice(0, 160)}`);

    const payload = parseJwt(r.AccessToken);
    const exp = payload?.exp ?? Math.floor(Date.now() / 1000) + Number(r.ExpiresIn || 7200);
    return { token: r.AccessToken, exp, userId: payload?.userId };
  }

  /**
   * 取某个凭证的可用 token（缓存 + 提前 10 分钟续期 + 并发去重）。
   *
   * @param {boolean} force 是否强制续期。
   * @param {object} [credOverride] 指定凭证（降级链用）；缺省取首个候选。
   * @returns {Promise<{ cred: object, token: string|null, userId: string }>}
   */
  async function ensureToken(force = false, credOverride = null) {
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

    if (refreshing.has(key)) return refreshing.get(key);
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
              throw new Error("桌面端登录态已过期，且没有 refresh token —— 请在 OrcaTerm 窗口里重新登录一次（插件会自动跟上），或在设置面板点「启动 OrcaTerm」走 CDP 活 token。");
            }
            next = await refreshOAuthToken(cred);
          } else {
            next = await issueSessionToken(cred);
          }
        } catch (error) {
          const code = credentialErrorCode("", error?.message || "");
          if (code) error.credentialCode = code;
          throw error;
        }
        cached = { key, token: next.token, exp: next.exp, userId: next.userId, mode: cred.mode };
        // 服务端轮换 refresh token 时回写桌面端 data.bin，否则桌面端下次刷新会失败并掉登录。
        if (next.newRefreshToken) {
          try { await persistDesktopOAuthTokens(cred.source, next); } catch {}
        }
        try {
          await mkdir(dirname(cacheFile), { recursive: true });
          await writeFile(cacheFile, JSON.stringify({ token: next.token, exp: next.exp, key, mode: cred.mode }), "utf8");
        } catch {}
        return { cred, token: cached.token, userId: cached.userId || "" };
      } finally {
        refreshing.delete(key);
      }
    })();
    refreshing.set(key, task);
    return task;
  }

  /**
   * 统一取 token 入口：按候选链依次尝试，凭证类失败自动顺延到下一个来源。
   *
   * 这是解决「桌面端 token 被轮换 / 服务端会话失效」的核心：不再把单一来源的失败
   * 当成整体失败，而是清掉该来源的内存与磁盘缓存、冷却 60 秒，继续尝试 session / console。
   *
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ cred: object, token: string|null, userId: string, degraded: boolean, fromSource: string }>}
   */
  async function acquireToken({ force = false } = {}) {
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
      const cd = cooldowns.get(key);
      if (cd && cd.until > now) {
        // 展示冷却原因（上一次失败的错误），避免只看到「冷却中」无从下手。
        failures.push(`${cred.mode}(${cred.source}): ${cd.reason}（冷却中 ${cd.until - now}s）`);
        continue;
      }
      try {
        const got = await ensureToken(force, cred);
        // 这枚 token 已被上游判无效：不重复透传，冷却该来源并顺延下一候选。
        const rejected = got?.token ? isTokenRejected(got.token) : null;
        if (rejected) {
          const reason = `token 已被上游拒绝（${rejected.reason}）`;
          cooldowns.set(key, { until: now + 60, reason });
          failures.push(`${cred.mode}(${cred.source}): ${reason}`);
          continue;
        }
        lastAuth = { ...got, degraded: i > 0, fromSource: cred.source };
        return lastAuth;
      } catch (error) {
        // 凭证类与网络类错误都顺延到下一个候选：单一来源不可用不应中断整条链。
        const code = error?.credentialCode || credentialErrorCode("", error?.message || "");
        const reason = code || error?.message || "网络错误";
        cooldowns.set(key, { until: now + 60, reason });
        failures.push(`${cred.mode}(${cred.source}): ${reason}`);
      }
    }

    cached = null;
    lastAuth = null;
    try { await writeFile(cacheFile, JSON.stringify({}), "utf8"); } catch {}
    const refreshDead = failures.some((f) => /INVALID_REFRESH_TOKEN|token 都失效|凭证续期失败/i.test(f));
    const upstreamRejected = failures.some((f) => f.includes("token 已被上游拒绝"));
    // 本地凭据被服务端作废时，直接给结论，别让用户以为「点一下启动」还能救回来。
    const deadLogin = refreshDead || upstreamRejected;
    const verdict = deadLogin
      ? `服务端已作废本地这枚登录态（access token 被上游拒收${refreshDead ? "，refresh token 也已失效" : ""}），续期后拿到的仍是同一枚废 token，重新点「启动 OrcaTerm」也不会恢复。\n`
      : "";
    const guide = deadLogin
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
  async function forceRefreshToken() {
    cached = null;
    lastAuth = null;
    // 续期后旧快照/冷却必须一并失效，否则仍会跳过刚被拒绝的来源或取回旧 token。
    // rejectedTokens 例外：它记的是「这枚 token 被服务端判无效」，续期不该清，
    // 否则又会把同一枚废 token 透传回来重试（正是「续期后仍被拒绝」的成因）。
    cooldowns.clear();
    desktopSnapshot = null;
    desktopSnapshotAt = 0;
    cdpSnapshot = null;
    cdpSnapshotAt = 0;
    try { await writeFile(cacheFile, JSON.stringify({}), "utf8"); } catch {}
    return acquireToken({ force: true });
  }

  /** 兼容入口：与 reference 保持同名。 */
  async function getToken(force = false) {
    const { token, userId } = await acquireToken({ force });
    return { token, userId };
  }

  /** 保存凭证（面板调用）。 */
  async function saveCredential({ kind, cookie, uin, skey } = {}) {
    if (kind === "session") {
      const { cookie: normalized } = normalizeSessionCookie(cookie);
      await mkdir(dirname(cookieFile), { recursive: true });
      await writeFile(cookieFile, normalized, "utf8");
      cached = null;
      desktopSnapshot = null;
      desktopSnapshotAt = 0;
      cdpSnapshot = null;
      cdpSnapshotAt = 0;
      try { await writeFile(cacheFile, "{}", "utf8"); } catch {}
      return { ok: true, cookie: normalized };
    }
    if (kind === "console") {
      await saveRuntime({ uin: uin || "", skey: skey || "" });
      cached = null;
      desktopSnapshot = null;
      desktopSnapshotAt = 0;
      cdpSnapshot = null;
      cdpSnapshotAt = 0;
      try { await writeFile(cacheFile, JSON.stringify({}), "utf8"); } catch {}
      return { ok: true };
    }
    throw new Error("未知的凭证类型");
  }

  /** 清除已保存的凭证。 */
  async function clearCredential() {
    cached = null;
    desktopSnapshot = null;
    desktopSnapshotAt = 0;
    cdpSnapshot = null;
    cdpSnapshotAt = 0;
    lastRefresh = null;
    try { await writeFile(cookieFile, "", "utf8"); } catch {}
    try { await writeFile(cacheFile, "{}", "utf8"); } catch {}
    try { await writeFile(join(homedir(), ".dsh", "orcaterm-connect-refresh.json"), "{}", "utf8"); } catch {}
    await saveRuntime({ cookie: "", uin: "", skey: "" });
    return { ok: true };
  }

  // ---------------- 额度 / 账号 ----------------

  /** 从 Cookie 里取 uin。 */
  function uinFromCookie(cookie) {
    const m = String(cookie || "").match(/(?:^|;\s*)(?:ownerUin|uin)=([^;]+)/);
    if (!m) return "";
    return m[1].trim().replace(/^O/, "");
  }

  async function cgiRequest(action, extra = {}) {
    const auth = await acquireToken();
    const cred = auth.cred;
    if (!cred) throw new Error("未找到凭证");
    const uin = cred.mode === "console" ? cred.uin : uinFromCookie(cred.cookie);
    const url = `${CGI_API}?action=${encodeURIComponent(action)}&uin=&ownerUin=${encodeURIComponent(uin)}`;
    const headers = {
      "content-type": "application/json",
      origin: ORIGIN,
      referer: `${ORIGIN}/terminal`,
      "user-agent": UA,
      ...extra.headers,
    };
    if (cred.mode === "console" || cred.mode === "session") headers.cookie = cred.cookie;
    else headers.authorization = `Bearer ${extra.token || auth.token || ""}`.trim();

    const res = await upstreamFetch(url, { method: "POST", headers, body: JSON.stringify({ action, data: {} }), timeoutMs: 30000 });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`响应不是 JSON：${text.slice(0, 160)}`); }
    const r = json?.data?.Response;
    if (!r || r.Error) throw new Error(r?.Error?.Message || `${action} 失败`);
    return r;
  }

  async function fetchQuota() {
    const r = await cgiRequest("DescribeUserBillingStatus");
    const list = Array.isArray(r.usageStats) ? r.usageStats : [];
    const ai = list.find((u) => u.feature === "hunyuan_ai") || null;
    return {
      roleType: r.roleType || "unknown",
      userId: r.userId ?? null,
      ai: ai
        ? {
            limit: ai.quotaLimit,
            used: ai.quotaUsed,
            remaining: typeof ai.quotaLimit === "number" && ai.quotaUsed >= 0 ? Math.max(0, ai.quotaLimit - ai.quotaUsed) : null,
            startDate: ai.quotaStartDate,
            endDate: ai.quotaEndDate,
          }
        : null,
      all: list.map((u) => ({ feature: u.feature, limit: u.quotaLimit, used: u.quotaUsed, startDate: u.quotaStartDate, endDate: u.quotaEndDate })),
    };
  }

  async function fetchProfile() {
    const r = await cgiRequest("GetUserInfo");
    return {
      userId: r.userId ?? null,
      uin: r.uin ?? null,
      ownerUin: r.ownerUin ?? null,
      nickName: r.nickName ?? null,
      accountType: r.userAccountType ?? null,
      loginMethod: r.userAccountLoginMethod ?? null,
    };
  }

  // ---------------- 连通性测试 ----------------

  /** 发一条最短请求，看能否拿到正文。 */
  async function testModel(model, options = {}) {
    const target = model || runtime.model;
    const auth = await acquireToken();
    const { cred, token, userId } = auth;
    const seqId = randomUUID();
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 40000);

    try {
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

      const res = await upstreamFetch(chatUrl(cred), {
        method: "POST",
        headers: authHeaders({ cred, token, seqId }),
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error: `HTTP ${res.status}` });
        return { ok: false, model: target, status: res.status, latencyMs: Date.now() - started, error: `HTTP ${res.status}` };
      }

      // 上游会用 200 + JSON 体返回错误（凭证失效等），不能当 SSE 流解析；
      // 偶尔也会回「成功的非流式结果信封」，先按成功结果解析，别误报成错误。
      if (!isSseResponse(res)) {
        const text = await res.text().catch(() => "");
        const outcomeData = parseOutcomeBody(text);
        if (outcomeData) {
          const dataText = JSON.stringify(outcomeData);
          const toolCall = outcomeData.tool && typeof outcomeData.tool === "object" ? parseToolCall(dataText, null) : null;
          let preview = toolCall ? `[工具调用: ${toolCall.name}]` : askTextOf(outcomeData) || extractAnswer(dataText);
          // extractAnswer 提取不到正文时会回退返回原始 JSON —— 视作空回答。
          if (!toolCall && preview === dataText) preview = "";
          const ok = Boolean(preview);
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
        // token 可能已被桌面端轮换：续期一次后自动重测（仅一次，避免循环）。
        if (isCredentialError(err?.code, err?.message) && !options?._retried) {
          try {
            await forceRefreshToken();
            return await testModel(model, { ...options, _retried: true });
          } catch (refreshError) {
            await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error: `续期失败：${refreshError?.message ?? refreshError}` });
            return {
              ok: false,
              model: target,
              status: res.status,
              latencyMs: Date.now() - started,
              error: `凭证已失效：${detail}；自动续期也失败：${refreshError?.message ?? refreshError}。请在设置面板点「启动 OrcaTerm」打开调试端口；若 OrcaTerm 自身登录态已掉，在 OrcaTerm 窗口里重新登录一次。`,
            };
          }
        }
        await usage.record({ purpose: "test", model: target, ok: false, ms: Date.now() - started, error: detail });
        return {
          ok: false,
          model: target,
          status: res.status,
          latencyMs: Date.now() - started,
          error: isCredentialError(err?.code, err?.message)
            ? `凭证已失效：${detail}。请在设置面板点「启动 OrcaTerm」打开调试端口，活 token 会自动跟上；若 OrcaTerm 自身登录态已掉，在 OrcaTerm 窗口里重新登录一次即可。`
            : detail,
        };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let answer = "";
      let reasoning = "";
      let firstTokenMs = null;

      while (Date.now() - started < (options.timeoutMs ?? 40000)) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split(/\r?\n\r?\n/);
        buf = parts.pop() || "";
        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith("data:")) continue;
          const parsed = parseSseData(line.slice(5));
          if (parsed.kind !== "event") continue;
          const evt = parsed.evt;
          if (evt.code != null && Number(evt.code) !== 0) {
            try { reader.cancel(); } catch {}
            return { ok: false, model: target, error: evt.message || `code ${evt.code}`, latencyMs: Date.now() - started };
          }
          if (evt.reasoning === true) {
            const t = typeof evt.reasoningContent === "string" ? evt.reasoningContent : "";
            if (t) { reasoning += t; if (firstTokenMs === null) firstTokenMs = Date.now() - started; }
          } else if (typeof evt.content === "string" && evt.content) {
            answer += evt.content;
            if (firstTokenMs === null) firstTokenMs = Date.now() - started;
          }
        }
        if (answer.length > 0 && /taskCompletion|action/.test(answer)) break;
      }
      try { reader.cancel(); } catch {}

      const elapsed = Date.now() - started;
      const ok = answer.length > 0 || reasoning.length > 0;
      await usage.record({ purpose: "test", model: target, ok, ms: elapsed, firstTokenMs });
      return {
        ok,
        model: target,
        status: 200,
        latencyMs: elapsed,
        firstTokenMs,
        answerPreview: answer.slice(0, 160),
        reasoningPreview: reasoning.slice(0, 160),
        error: ok ? null : "模型没有返回内容（可能是限流——单账号约 10 次/分钟；也可能是 token 已被轮换，上游对过期 token 是静默空流）。请在设置面板点「启动 OrcaTerm」打开调试端口后稍候再试。",
      };
    } catch (error) {
      const ms = Date.now() - started;
      await usage.record({ purpose: "test", model: target, ok: false, ms, error: error?.name === "AbortError" ? "超时" : String(error?.message ?? error) });
      return {
        ok: false,
        model: target,
        latencyMs: ms,
        error: error?.name === "AbortError" ? "超时" : error?.message ?? String(error),
      };
    } finally {
      clearTimeout(timer);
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
    cdpSnapshot = null;
    cdpSnapshotAt = 0;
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

    return {
      config: { ...runtime, models: allModels(), options: OPTIONS },
      quotaNote: QUOTA_NOTE,
      usage: await usage.summary(30),
      proxy: {
        configured: runtime.proxy,
        effective: proxyEffective,
        // reachable：{ ok, error }；直连模式（proxyEffective 为空）时为 null
        reachable: proxyProbe,
        autoDirectUntil: proxyEffective === proxyDead.url && Date.now() < proxyDead.until ? proxyDead.until : null,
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
      credentialChain: chain.map((c) => ({
        mode: c.mode,
        source: c.source,
        cooledDown: Boolean(cooldowns.get(credKey(c))?.until) && cooldowns.get(credKey(c)).until > Math.floor(Date.now() / 1000),
        cooldownReason: cooldowns.get(credKey(c))?.reason ?? null,
      })),
      token: tokenInfo,
      cdpLaunch: await cdpStatus(),
      lastCall,
      lastRefresh,
      files: { configFile, cookieFile, cacheFile, usageFile: usage.file },
    };
  }

  return {
    ready: () => ensureLoaded(),
    getRuntime: () => runtime,
    getModels: allModels,
    getEnabledModels: enabledModels,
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
    configFile,
    cookieFile,
  };
}
