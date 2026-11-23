/**
 * OrcaTerm 凭证来源探测与归一化。
 *
 * 支持四类来源，优先级由 service.js 的 authMode / 候选链决定：
 *   1. desktop —— 桌面端 %APPDATA%/com.orcaterm-desktop*.app/data.bin
 *      里面的 oauth_access_token（JWT）+ oauth_refresh_token_v2 + oauth_expires_at。
 *      这是最省事的方式：装过桌面端并登录过，插件就能直接用。
 *   2. cdp —— 运行中桌面端 WebView2 调试端口里的活 token（见 credentials-cdp.js）。
 *   3. session —— orcaterm.ai 网页的 __Secure-ot_session Cookie（长期有效）。
 *   4. console —— 腾讯云控制台域名下的 uin + skey Cookie，需要 csrfCode。
 *
 * 所有读取都是只读的，不修改桌面端任何文件。
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** 长期凭证的 Cookie 名（orcaterm.ai 网页）。 */
export const SESSION_COOKIE = "__Secure-ot_session";

/** 控制台 Cookie 所在的域名。 */
const CONSOLE_DOMAINS = ["orcaterm.com", "orcaterm.ai", "tencent.com", "cloud.tencent.com"];

/**
 * djb2 哈希，用于把 skey 变成 assistant 接口要求的 csrfCode。
 *
 * @param {string} skey 控制台 skey。
 * @returns {string} 十进制哈希值。
 */
export function csrfCode(skey) {
  const s = String(skey ?? "");
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = (((h << 5) + h) + s.charCodeAt(i)) | 0;
  return String(h & 0x7fffffff);
}

function appDataDir() {
  return process.env.APPDATA || join(homedir(), "AppData", "Roaming");
}

function localDataDir() {
  return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
}

/**
 * 本机可能存在的 OrcaTerm 桌面端状态文件。
 *
 * @returns {{ bins: string[], cookies: string[] }}
 */
export function desktopCandidatePaths() {
  const app = appDataDir();
  const local = localDataDir();
  return {
    bins: [
      join(app, "com.orcaterm-desktop.app", "data.bin"),
      join(app, "com.orcaterm-desktop-global.app", "data.bin"),
    ],
    cookies: [
      join(local, "com.orcaterm-desktop.app", ".cookies"),
      join(local, "com.orcaterm-desktop-global.app", ".cookies"),
    ],
  };
}

/** 把各种形态的过期时间统一成 epoch 秒。 */
function toEpochSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return 0;
}

/** 读一个 JSON 文件，失败返回 null。 */
async function readJsonFile(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 从桌面端 data.bin 里取 OAuth 登录态。
 *
 * @returns {Promise<object | null>} 凭证对象；没有则 null。
 */
export async function harvestDesktopOAuth() {
  for (const path of desktopCandidatePaths().bins) {
    const json = await readJsonFile(path);
    if (!json || typeof json !== "object") continue;
    const token = typeof json.oauth_access_token === "string" ? json.oauth_access_token : "";
    if (!token) continue;
    return {
      mode: "oauth",
      token,
      refreshToken: typeof json.oauth_refresh_token_v2 === "string" ? json.oauth_refresh_token_v2 : "",
      exp: toEpochSeconds(json.oauth_expires_at),
      userId: json.userId != null ? String(json.userId) : "",
      accountType: typeof json.userAccountType === "string" ? json.userAccountType : "",
      loginMethod: typeof json.userAccountLoginMethod === "string" ? json.userAccountLoginMethod : "",
      source: path,
    };
  }
  return null;
}

/**
 * 解析单条 Cookie 记录，兼容两种形态：
 *   ① 旧形态：{ name, value, domain }（domain 为字符串）
 *   ② 新形态：{ raw_cookie: "name=value; Path=/; Domain=...; Expires=...", domain: { Suffix } }
 *
 * 新形态的域名优先取 entry.domain.Suffix，否则从 raw_cookie 的 Domain= 子串解析。
 *
 * @param {object | null | undefined} entry 单条 Cookie 记录。
 * @returns {{ name: string, value: string, domain: string } | null} 解析结果；无法解析则 null。
 */
export function parseRawCookieEntry(entry) {
  if (!entry || typeof entry !== "object") return null;

  // 新形态：整条 Set-Cookie 风格的字符串。
  if (typeof entry.raw_cookie === "string" && entry.raw_cookie.trim()) {
    const raw = entry.raw_cookie.trim();
    const semi = raw.indexOf(";");
    const first = semi === -1 ? raw : raw.slice(0, semi);
    const eq = first.indexOf("=");
    if (eq <= 0) return null;
    const name = first.slice(0, eq).trim();
    if (!name) return null;
    const value = first.slice(eq + 1).trim();

    let domain = "";
    const suffix = entry.domain?.Suffix ?? entry.domain?.suffix;
    if (typeof suffix === "string" && suffix.trim()) {
      domain = suffix.trim();
    } else if (typeof entry.domain === "string" && entry.domain.trim()) {
      domain = entry.domain.trim();
    } else {
      const match = /(?:^|;\s*)Domain=([^;]+)/i.exec(raw);
      if (match) domain = match[1].trim();
    }

    return { name, value, domain };
  }

  // 旧形态：name + value + domain（字符串）。
  if (typeof entry.name === "string" && entry.name) {
    return {
      name: entry.name,
      value: entry.value == null ? "" : String(entry.value),
      domain: typeof entry.domain === "string" ? entry.domain : "",
    };
  }

  return null;
}

/**
 * 解析桌面端的 Chromium Cookie 文件。
 *
 * Tauri 应用通常把 Cookie 存成 JSON（数组，或 { cookies: [...] }）。
 * 这里只做尽力而为的提取，并返回找到的 Cookie 名清单用于诊断。
 *
 * @returns {Promise<object | null>} 解析结果；没有则 null。
 */
export async function harvestDesktopCookies() {
  for (const path of desktopCandidatePaths().cookies) {
    const json = await readJsonFile(path);
    if (!json) continue;
    const list = Array.isArray(json) ? json : Array.isArray(json?.cookies) ? json.cookies : [];
    if (list.length === 0) continue;

    /** @type {Map<string, string>} domain|name → value */
    const map = new Map();
    const names = new Set();
    for (const entry of list) {
      const parsed = parseRawCookieEntry(entry);
      if (!parsed || !parsed.value) continue;
      const key = `${parsed.domain}|${parsed.name}`;
      names.add(parsed.name);
      if (!map.has(key)) map.set(key, parsed.value);
    }

    const find = (name, domains) => {
      for (const [key, value] of map) {
        const pipe = key.indexOf("|");
        const domain = key.slice(0, pipe);
        const cookieName = key.slice(pipe + 1);
        if (cookieName !== name) continue;
        if (domains.some((d) => domain === d || domain === `.${d}` || domain.endsWith(`.${d}`))) {
          return value;
        }
      }
      return "";
    };

    return {
      path,
      uin: find("uin", CONSOLE_DOMAINS),
      skey: find("skey", CONSOLE_DOMAINS),
      p_skey: find("p_skey", CONSOLE_DOMAINS),
      session:
        find(SESSION_COOKIE, ["orcaterm.ai", "orcaterm.com"]) ||
        find("ot_session", ["orcaterm.ai", "orcaterm.com"]),
      names: [...names].sort(),
    };
  }
  return null;
}

/**
 * 把控制台凭证拼成 Cookie 请求头。
 *
 * @param {{ uin?: string, skey?: string, p_skey?: string }} parts
 * @returns {string} Cookie 串；没有任何字段时返回空串。
 */
export function buildConsoleCookie(parts = {}) {
  const list = [];
  if (parts.uin) list.push(`uin=${parts.uin}`);
  if (parts.skey) list.push(`skey=${parts.skey}`);
  if (parts.p_skey) list.push(`p_skey=${parts.p_skey}`);
  return list.join("; ");
}

/**
 * 从一段文本里取出 __Secure-ot_session 的值。
 *
 * 输入可能是整条 Cookie 请求头，也可能是裸值。
 *
 * @param {string} raw 原始输入。
 * @returns {string | null} 凭证值；没找到返回 null。
 */
export function extractSession(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;

  const escaped = SESSION_COOKIE.replace(/\./g, "\\.");
  const match = new RegExp(`(?:^|[;\\s])${escaped}=([^;\\s]+)`).exec(text);
  if (match) return decodeURIComponent(match[1].trim());

  // 裸值：<uuid>.<base64url>
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{20,}$/i.test(text)) {
    return text;
  }
  return null;
}

/**
 * 把用户输入归一化成最小 Cookie 串。
 *
 * @param {string} raw 用户输入（整条 Cookie 或裸值）。
 * @returns {{ cookie: string, extracted: boolean }}
 * @throws {Error} 输入里找不到有效凭证时抛出，带可展示的提示。
 */
export function normalizeSessionCookie(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    throw new Error("内容为空。请粘贴 __Secure-ot_session 的值，或整条 Cookie。");
  }

  const session = extractSession(text);
  if (!session) {
    throw new Error(
      "没有找到 __Secure-ot_session。\n" +
        "请确认复制的是 orcaterm.ai 站点下的 __Secure-ot_session 这一行（Name 列），" +
        "或者直接复制整条 Cookie 请求头。"
    );
  }

  if (/[;\s]/.test(session)) {
    throw new Error("__Secure-ot_session 的值格式不正确（含分号或空白），请重新复制。");
  }

  return {
    cookie: `${SESSION_COOKIE}=${session}`,
    extracted: text.length > session.length + SESSION_COOKIE.length + 1,
  };
}
