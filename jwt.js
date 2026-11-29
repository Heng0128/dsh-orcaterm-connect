/**
 * JWT 载荷解析：只取 exp / userId 等展示字段，不做签名校验。
 * 从 service.js 拆出，供 oauth-token.js 与 service.js 共用。
 */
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
