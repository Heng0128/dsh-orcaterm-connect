/**
 * 凭证候选链：桌面端 OAuth / CDP 活 token / 网页 session / 控制台 uin+skey 的
 * 探测、合并与优先级排序。从 service.js 的「凭证」段拆出。
 *
 * 本模块只读：不写盘、不续期。续期与取 token 仍由 service.js 的
 * ensureToken / acquireToken 负责。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  buildConsoleCookie,
  desktopCandidatePaths,
  harvestDesktopCookies,
  harvestDesktopOAuth,
  normalizeSessionCookie,
} from "./credentials.js";
import { harvestDesktopLiveToken } from "./credentials-cdp.js";

export function credKey(cred) {
  if (!cred) return "";
  // 所有模式都使用完整凭证的不可逆哈希；key 中不保留 cookie/token 原文。
  const mode = cred.mode === "oauth" ? "oauth" : cred.mode === "console" ? "console" : "session";
  const value = mode === "oauth" ? cred.token : cred.cookie;
  const credentialHash = createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
  return `${mode}:${cred.source || "-"}:${credentialHash}`;
}

async function readTextFile(path) {
try {
  return await readFile(path, "utf8");
} catch {
  return "";
}
}

/**
 * @param {{ getRuntime: () => object, cdpPortNow: () => number, cookieFile: string,
 *   harvestLive?: Function, harvestOauth?: Function, harvestCookies?: Function }} deps
 *   后三个采集函数可注入，默认即真实实现（测试用）。
 */
export function createCredentialChain({
  getRuntime,
  cdpPortNow,
  cookieFile,
  harvestLive = harvestDesktopLiveToken,
  harvestOauth = harvestDesktopOAuth,
  harvestCookies = harvestDesktopCookies,
}) {
let desktopSnapshot = null;
let desktopSnapshotAt = 0;
let cdpSnapshot = null;
let cdpSnapshotAt = 0;

/** 桌面端快照 TTL：60 秒，避免一直读盘，也能在重新登录后较快恢复。 */
const DESKTOP_SNAPSHOT_TTL_MS = 60_000;
/** CDP 活 token 缓存 TTL：30 秒（够一次请求用，又不至于拿到太旧的）。 */
const CDP_TTL_MS = 30_000;

  /** 清空桌面端 / CDP 生效快照，令下一次读取重新探测（续期、换凭证后调用）。 */
  function resetCredentialSnapshots() {
    desktopSnapshot = null;
    desktopSnapshotAt = 0;
    cdpSnapshot = null;
    cdpSnapshotAt = 0;
  }

// ---------------- 凭证 ----------------

/** 尝试从运行中的桌面端（CDP 调试端口）拿最新的活 token；失败返回 null。 */
async function detectLiveToken({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && cdpSnapshot && now - cdpSnapshotAt < CDP_TTL_MS) return cdpSnapshot;
  const live =
    getRuntime().desktopAuth === false
      ? null
      : await harvestLive({ port: cdpPortNow() });
  cdpSnapshot = live;
  cdpSnapshotAt = now;
  return live;
}

async function detectDesktop() {
  const now = Date.now();
  if (desktopSnapshot && now - desktopSnapshotAt < DESKTOP_SNAPSHOT_TTL_MS) return desktopSnapshot;
  const paths = desktopCandidatePaths();
  const oauth = getRuntime().desktopAuth === false ? null : await harvestOauth();
  const cookies = getRuntime().desktopAuth === false ? null : await harvestCookies();
  desktopSnapshot = {
    paths,
    oauth,
    cookies,
    live: null,
    enabled: getRuntime().desktopAuth !== false,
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
 * 两条桌面端路径都遵循同一个优先级：**CDP 活 token 在前，data.bin OAuth 在后**。
 * 理由是 data.bin 里的 oauth_refresh_token_v2 是桌面端加密密文，插件解不开、无法续期；
 * 而 CDP 9223 拿到的是桌面端此刻真正在用的 token，属于主路径而非救援通道。
 *
 * @returns {Promise<object[]>} 凭证对象数组，已去重、过滤空值。
 */
async function resolveCredentialChain() {
  const mode = String(getRuntime().authMode || "auto").toLowerCase();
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
    const cookie = buildConsoleCookie({ uin: getRuntime().uin, skey: getRuntime().skey });
    if (cookie) push({ mode: "console", cookie, uin: getRuntime().uin || "", skey: getRuntime().skey || "", source: "patch" });
    return chain;
  }

  if (mode === "session") {
    const raw = getRuntime().cookie || envCookie || (await readTextFile(cookieFile));
    if (raw && raw.trim()) {
      try {
        const { cookie } = normalizeSessionCookie(raw);
        push({ mode: "session", cookie, source: getRuntime().cookie ? "patch" : envCookie ? "env" : "file" });
      } catch {}
    }
    return chain;
  }

  // auto：显式配置优先
  if (getRuntime().cookie || envCookie) {
    try {
      const { cookie } = normalizeSessionCookie(getRuntime().cookie || envCookie);
      push({ mode: "session", cookie, source: getRuntime().cookie ? "patch" : "env" });
    } catch {}
  }

  const d = await detectDesktop();

  if (mode === "desktop") {
    // 桌面端：CDP 活 token 是主路径（桌面端此刻真正在用的 token，无需解密）；
    // data.bin OAuth 其次 —— 它的 refresh 凭据可能只是插件解不开的密文。
    const live = await detectLiveToken();
    if (live && live.token) push({ ...live, source: live.source });
    if (d.oauth) push({ ...d.oauth, source: d.oauth.source });
    return chain;
  }

  // auto：同样 CDP 活 token 优先，再退回 data.bin OAuth / 桌面 session / console / 磁盘 cookie。
  const live = await detectLiveToken();
  if (live && live.token) push({ ...live, source: live.source });
  if (d.oauth) push({ ...d.oauth, source: d.oauth.source });

  if (d.cookies?.session) {
    try {
      const { cookie } = normalizeSessionCookie(d.cookies.session);
      push({ mode: "session", cookie, source: `desktop:${d.cookies.path}` });
    } catch {}
  }

  if (d.cookies?.uin && d.cookies?.skey) {
    try {
      const cookie = buildConsoleCookie(d.cookies);
      if (cookie) push({
        mode: "console",
        cookie,
        uin: d.cookies.uin,
        skey: d.cookies.skey,
        p_skey: d.cookies.p_skey,
        source: `desktop:${d.cookies.path}`,
      });
    } catch {
      // 桌面 Cookie 文件中的非法控制字符不能进入请求头，也不能阻断其它候选来源。
    }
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

  /** 只清 CDP 活 token 快照（换端口 / 启动桌面端后调用）。 */
  function resetCdpSnapshot() {
    cdpSnapshot = null;
    cdpSnapshotAt = 0;
  }

  return {
    detectLiveToken,
    detectDesktop,
    resolveCredentialChain,
    resolveCredential,
    resetCredentialSnapshots,
    resetCdpSnapshot,
  };
}
