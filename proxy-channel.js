/**
 * 上游出站通道：代理解析、代理存活缓存与统一 fetch 入口。
 *
 * 从 service.js 的「代理」段拆出：显式配置的代理传输失败时必须原样报错；
 * 仅 auto 模式探测到的系统代理可在传输层失败后标记为 5 分钟内不可用并降级直连，
 * HTTP 层失败不计入。
 */
import { createProxyFetch, describeNetError, detectSystemProxy, isProxyTransportError, normalizeProxyUrl, probeProxy, redactProxyUrl, shouldBypassProxy, withoutProxyAuthorization } from "./proxy-http.js";

/** 原生 fetch 的响应头阶段超时；AbortSignal.any 保留调用方 signal（包括响应体阶段）。 */
async function fetchWithTimeout(url, options = {}) {
  const directOptions = withoutProxyAuthorization(options);
  const timeoutMs = Number(directOptions?.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fetch(url, directOptions);
  const controller = new AbortController();
  const callerSignal = directOptions?.signal;
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...directOptions, signal });
  } finally {
    clearTimeout(timer); // 响应头到达后不再让超时中断正文读取
  }
}

/**
 * @param {{ getProxyMode?: () => unknown, warn?: (msg: string) => void, detectSystemProxy?: () => Promise<string> }} deps
 * getProxyMode 返回 runtime.proxy（"auto" / "none" / 具体 URL）；warn 用于代理降级提示。
 * detectSystemProxy 仅供测试注入，生产实现仍探测真实系统代理。
 */
export function createProxyChannel({ getProxyMode = () => "auto", warn = () => {}, detectSystemProxy: detectSystemProxyFn = detectSystemProxy } = {}) {
/** 生效代理选择（""=直连）：auto → 环境变量 ORCATERM_PROXY 覆盖 → 系统代理；其余原样。
 *  可传入调用准备时绑定的 proxyMode；省略时才读取 live getProxyMode()。
 *  环境覆盖与具体 URL 都是用户显式配置，不允许在代理失败后改走直连。 */
async function resolveProxySelection(proxyMode) {
  if (proxyMode && typeof proxyMode === "object") {
    return {
      url: normalizeProxyUrl(proxyMode.url ?? ""),
      allowDirectFallback: proxyMode.allowDirectFallback === true,
    };
  }
  const mode = String((proxyMode === undefined ? getProxyMode() : proxyMode) ?? "auto");
  if (mode === "auto") {
    const env = process.env.ORCATERM_PROXY || "";
    if (env.trim()) return { url: normalizeProxyUrl(env), allowDirectFallback: false };
    const systemProxy = normalizeProxyUrl(await detectSystemProxyFn());
    return { url: systemProxy, allowDirectFallback: Boolean(systemProxy) };
  }
  if (mode === "none" || mode === "direct") return { url: "", allowDirectFallback: false };
  return { url: normalizeProxyUrl(mode), allowDirectFallback: false };
}

/** 对外仅返回生效 URL，保留原有状态展示 API；proxyMode 可绑定准备时的代理模式。 */
async function resolveProxy(proxyMode) {
  return (await resolveProxySelection(proxyMode)).url;
}

let proxyFetchCache = null;
let proxyFetchCacheUrl = null;
/** 按 URL 记录 auto 系统代理「5 分钟内已知不可用」：仅系统代理请求直接走直连，显式代理忽略此缓存。
 *  只在*传输级*失败（连不上 / 非认证类 CONNECT 拒绝 / 隧道断）时标记；HTTP 层失败不算。
 *  auto 重新探到别的 URL 后不殃及新 URL。 */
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
 * 上游请求统一入口：有代理且目标不在本机时走代理（HTTP 绝对形 / HTTPS CONNECT），否则直连。
 *
 * 显式代理通道本身断了（ECONNREFUSED / HTTPS 代理 TLS 失败 / 非认证类 CONNECT 拒绝 / 隧道中途断）时原样抛错，
 * 不直连、不标记 dead、不告警；auto 系统代理才在同一请求内自动降级直连，并标记 5 分钟「已知不可用」。
 * auto 系统代理直连也失败时抛出同时说明两边的组合错误（fake-ip 机器上直连必挂，提示用户启动代理软件）。
 */
async function upstreamFetch(url, options = {}, proxyMode) {
  const { url: proxyUrl, allowDirectFallback } = await resolveProxySelection(proxyMode);
  if (!proxyUrl || shouldBypassProxy(url)) return fetchWithTimeout(url, options);
  const displayProxyUrl = redactProxyUrl(proxyUrl);
  if (proxyFetchCacheUrl !== proxyUrl) {
    proxyFetchCache = createProxyFetch(proxyUrl);
    proxyFetchCacheUrl = proxyUrl;
  }

  const tryDirect = async (reason) => {
    try {
      return await fetchWithTimeout(url, options);
    } catch (directError) {
      if (directError?.name === "AbortError") throw directError; // 用户中止不包装
      const err = new Error(
        `代理 ${displayProxyUrl} 不可用（${reason}），直连也失败（${describeNetError(directError)}）。` +
          `请启动你的代理软件（Clash/mihomo 等）；若本机不走 fake-ip，可在面板把出站代理设为 none。`,
      );
      err.proxyFallback = true;
      err.cause = directError;
      throw err;
    }
  };

  if (allowDirectFallback && proxyDead.url === proxyUrl && Date.now() < proxyDead.until) {
    return tryDirect("近期连接失败，降级中");
  }
  try {
    return await proxyFetchCache(url, options);
  } catch (proxyError) {
    if (proxyError?.proxyRequestSent) throw proxyError; // 请求可能已到达上游，禁止直连重放
    if (!allowDirectFallback || !isProxyTransportError(proxyError)) throw proxyError; // 显式代理 / HTTP 层 / 中止：原样抛出
    proxyDead = { url: proxyUrl, until: Date.now() + PROXY_DEAD_TTL_MS };
    if (Date.now() - lastProxyDownWarnAt > 2 * 60_000) {
      lastProxyDownWarnAt = Date.now();
      warn?.(`orcaterm: 代理 ${displayProxyUrl} 通道不可用（${describeNetError(proxyError)}），${PROXY_DEAD_TTL_MS / 60_000} 分钟内自动改走直连`);
    }
    return tryDirect(describeNetError(proxyError));
  }
}

  return { resolveProxy, resolveProxySelection, probeProxyCached, upstreamFetch, getProxyDead: () => proxyDead };
}
