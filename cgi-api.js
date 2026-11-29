/**
 * OrcaTerm CGI 只读接口：AI 额度与账号信息。
 * 从 service.js 的「额度 / 账号」段拆出；token 获取由 service.acquireToken 注入。
 */
import { CGI_API, ORIGIN } from "./upstream-endpoints.js";
import { UA } from "./protocol.js";

/**
 * @param {{ acquireToken: Function, upstreamFetch: Function }} deps
 */
export function createCgiClient({ acquireToken, upstreamFetch } = {}) {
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

  return { cgiRequest, fetchQuota, fetchProfile };
}
