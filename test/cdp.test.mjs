/**
 * credentials-cdp.js 的单元测试。
 *
 * 直接运行：node test/cdp.test.mjs
 * 全部通过时打印 `CDP TESTS PASSED`。
 */
import assert from "node:assert/strict";
import { harvestDesktopLiveToken, parseTauriCookies } from "../credentials-cdp.js";

/** 构造一个 base64url 编码的 JWT（签名部分随意）。 */
function makeJwt(payload) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}.signature`;
}

const exp = Math.floor(Date.now() / 1000) + 3600;
const token = makeJwt({ exp, sub: "user-1" });
const raw = JSON.stringify({
  ot_session: { value: token },
  uin: { value: "123456" },
  userId: { value: "user-1" },
});

// 1. 正常解析
{
  const parsed = parseTauriCookies(raw);
  assert.ok(parsed, "正常输入应解析成功");
  assert.equal(parsed.token, token);
  assert.equal(parsed.userId, "user-1");
  assert.equal(parsed.uin, "123456");
  assert.equal(parsed.exp, exp);
}

// 2. 缺字段返回 null
{
  assert.equal(parseTauriCookies(JSON.stringify({ uin: { value: "1" }, userId: { value: "u" } })), null);
  assert.equal(parseTauriCookies(JSON.stringify({ ot_session: {}, userId: { value: "u" } })), null);
  assert.equal(parseTauriCookies(JSON.stringify({ ot_session: { value: "" } })), null);
  assert.equal(parseTauriCookies("{}"), null);
  assert.equal(parseTauriCookies(""), null);
  assert.equal(parseTauriCookies(null), null);
  // uin/userId 缺失时降级为空串，而不是整体失败
  const partial = parseTauriCookies(JSON.stringify({ ot_session: { value: token } }));
  assert.ok(partial);
  assert.equal(partial.userId, "");
  assert.equal(partial.uin, "");
  assert.equal(partial.exp, exp);
}

// 3. 非法 JSON 返回 null
{
  assert.equal(parseTauriCookies("{not json"), null);
  assert.equal(parseTauriCookies("[1,2,3]"), null);
  assert.equal(parseTauriCookies("null"), null);
}

// 4. 端口未开时返回 null 且不抛异常
{
  let result = null;
  let threw = false;
  try {
    result = await harvestDesktopLiveToken({ port: 1, timeoutMs: 300 });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "端口未开时不应抛异常");
  assert.equal(result, null, "端口未开时应返回 null");
}

console.log("CDP TESTS PASSED");
