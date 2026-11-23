/**
 * 通过 CDP 调试端口读取「运行中」的 OrcaTerm 桌面端 localStorage，
 * 拿最新的 `__tauri_cookies__` 里的 `ot_session`（OAuth access token）。
 *
 * 背景：桌面端约每 2 小时轮换一次 oauth access token，磁盘上 data.bin 里的
 * token 可能已被服务端轮换/失效；而运行中的 WebView2 通过 CDP 暴露的
 * localStorage 始终是前端当前在用的最新值。参考实现：
 *   - refs/orcaterm_proxy/server.py（_cdp_get_token）
 *   - refs/opencode-orcaterm-auth/login.mjs（CDP 类）
 *
 * 只读，不修改桌面端任何状态。任何失败（端口未开、页面不匹配、超时、
 * 解析失败）都返回 null，绝不抛异常。
 */

/** tauri.localhost 页面地址前缀。 */
const TAURI_ORIGIN = "http://tauri.localhost";

/** 读取 localStorage 里 __tauri_cookies__ 的表达式（返回字符串或 null）。 */
const READ_COOKIES_EXPRESSION =
  '(() => { try { return localStorage.getItem("__tauri_cookies__"); } catch (e) { return null; } })()';

/** 把 base64url 解码成 UTF-8 字符串。 */
function base64UrlDecode(input) {
  const text = String(input ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = text + "=".repeat((4 - (text.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf8");
}

/** 解析 JWT 的 exp（epoch 秒），失败返回 0。 */
function jwtExp(token) {
  try {
    const payload = String(token ?? "").split(".")[1];
    if (!payload) return 0;
    const data = JSON.parse(base64UrlDecode(payload));
    const exp = Number(data?.exp);
    return Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : 0;
  } catch {
    return 0;
  }
}

/**
 * 解析 __tauri_cookies__。
 *
 * @param {string} raw localStorage 里 __tauri_cookies__ 的原始字符串。
 * @returns {{ token: string, userId: string, uin: string, exp: number } | null}
 *   成功返回 token/userId/uin/exp；内容为空、非法 JSON、缺 ot_session 时返回 null。
 */
export function parseTauriCookies(raw) {
  try {
    const text = String(raw ?? "").trim();
    if (!text) return null;
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const token = parsed?.ot_session?.value;
    if (typeof token !== "string" || !token) return null;
    const userId = parsed?.userId?.value;
    const uin = parsed?.uin?.value;
    return {
      token,
      userId: userId == null ? "" : String(userId),
      uin: uin == null ? "" : String(uin),
      exp: jwtExp(token),
    };
  } catch {
    return null;
  }
}

/** 带超时的 fetch JSON；超时、网络错误、非 2xx、非法 JSON 都返回 null。 */
function fetchJson(url, timeoutMs) {
  return new Promise((resolve) => {
    if (timeoutMs <= 0) {
      resolve(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    fetch(url, { signal: controller.signal, headers: { accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) {
          resolve(null);
          return;
        }
        resolve(await res.json().catch(() => null));
      })
      .catch(() => resolve(null))
      .finally(() => clearTimeout(timer));
  });
}

/**
 * 通过 WebSocket 连上 CDP 页面，发一次 Runtime.evaluate 并等回包。
 *
 * @param {string} wsUrl webSocketDebuggerUrl。
 * @param {number} timeoutMs 该步的超时（毫秒）。
 * @returns {Promise<string | null>} localStorage 原始字符串；失败返回 null。
 */
function evaluateOnPage(wsUrl, timeoutMs) {
  return new Promise((resolve) => {
    if (timeoutMs <= 0) {
      resolve(null);
      return;
    }

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      resolve(null);
      return;
    }

    let timer = null;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* 忽略关闭异常 */
      }
      resolve(value);
    };

    timer = setTimeout(() => finish(null), timeoutMs);

    ws.addEventListener("open", () => {
      try {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression: READ_COOKIES_EXPRESSION, returnByValue: true },
          }),
        );
      } catch {
        finish(null);
      }
    });
    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || msg.id !== 1) return;
      const value = msg?.result?.result?.value;
      finish(typeof value === "string" ? value : null);
    });
    ws.addEventListener("error", () => finish(null));
    ws.addEventListener("close", () => finish(null));
  });
}

/**
 * 从运行中的 OrcaTerm 桌面端（CDP 调试端口）采集最新的 OAuth token。
 *
 * @param {{ port?: number, timeoutMs?: number }} [options]
 * @param {number} [options.port=9223] CDP 调试端口。
 * @param {number} [options.timeoutMs=4000] 整体超时（毫秒），覆盖 fetch 与 WebSocket。
 * @returns {Promise<{ mode: "oauth", token: string, refreshToken: string, exp: number,
 *   userId: string, accountType: string, loginMethod: "oauth", source: string } | null>}
 *   成功返回归一化凭证；端口未开/页面不匹配/超时/解析失败均返回 null。
 */
export async function harvestDesktopLiveToken({ port = 9223, timeoutMs = 4000 } = {}) {
  try {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) return null;

    const budget = Number(timeoutMs);
    const total = Number.isFinite(budget) && budget > 0 ? budget : 0;
    const deadline = Date.now() + total;
    const remaining = () => Math.max(0, deadline - Date.now());

    const pages = await fetchJson(`http://127.0.0.1:${portNum}/json/list`, remaining());
    if (!Array.isArray(pages)) return null;

    const page = pages.find(
      (item) =>
        item &&
        typeof item.url === "string" &&
        item.url.startsWith(TAURI_ORIGIN) &&
        typeof item.webSocketDebuggerUrl === "string",
    );
    if (!page) return null;

    const raw = await evaluateOnPage(page.webSocketDebuggerUrl, remaining());
    const parsed = parseTauriCookies(raw);
    if (!parsed) return null;

    return {
      mode: "oauth",
      token: parsed.token,
      refreshToken: "",
      exp: parsed.exp,
      userId: parsed.userId,
      accountType: "",
      loginMethod: "oauth",
      source: `cdp:${portNum}`,
    };
  } catch {
    return null;
  }
}
