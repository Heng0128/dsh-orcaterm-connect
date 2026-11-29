/**
 * 上游 token 拒绝登记：按 token 指纹去重，避免把已被服务端作废的 token 反复透传。
 * 从 service.js 拆出；状态仅内存、不落盘。
 */
import { createHash } from "node:crypto";

export function createTokenRegistry() {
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

  return { tokenFingerprint, markTokenRejected, isTokenRejected };
}
