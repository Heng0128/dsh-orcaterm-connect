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

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.listeners.get("open")?.());
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  send(body) {
    const message = JSON.parse(body);
    queueMicrotask(() => this.listeners.get("message")?.({
      data: JSON.stringify({ id: message.id, result: { result: { value: raw } } }),
    }));
  }

  close() {}
}

async function withCdpMock(pages, fn) {
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  const fetchCalls = [];
  FakeWebSocket.instances = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    return new Response(JSON.stringify(pages), { status: 200, headers: { "content-type": "application/json" } });
  };
  globalThis.WebSocket = FakeWebSocket;
  try {
    return await fn({ fetchCalls, sockets: FakeWebSocket.instances });
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
  }
}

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

// 5. 精确 tauri origin + 同端口 loopback WebSocket 才允许采集。
await withCdpMock([
  {
    url: "http://tauri.localhost/index.html",
    webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/1",
  },
], async ({ fetchCalls, sockets }) => {
  const result = await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 });
  assert.equal(result?.token, token);
  assert.equal(result?.source, "cdp:9223");
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "ws://127.0.0.1:9223/devtools/page/1");
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:9223/json/list");
  assert.equal(fetchCalls[0].init.redirect, "error", "发现端点不得跟随重定向");
});

// 6. IPv6 loopback 同端口也可接受；localhost 名称不当作可验证的 IP loopback。
await withCdpMock([
  { url: "http://tauri.localhost/", webSocketDebuggerUrl: "ws://[::1]:9223/devtools/page/2" },
], async ({ sockets }) => {
  assert.equal((await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 }))?.token, token);
  assert.equal(sockets[0].url, "ws://[::1]:9223/devtools/page/2");
});
await withCdpMock([
  { url: "http://tauri.localhost/", webSocketDebuggerUrl: "ws://localhost:9223/devtools/page/2" },
], async ({ sockets }) => {
  assert.equal(await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 }), null);
  assert.equal(sockets.length, 0, "localhost 名称不得绕过 loopback IP 校验");
});

// 7. 前缀相似域名、其它 scheme/端口、userinfo 或非 tauri 页面均拒绝。
for (const url of [
  "http://tauri.localhost.evil/",
  "https://tauri.localhost/",
  "http://tauri.localhost:9224/",
  "http://user:pass@tauri.localhost/",
  "http://127.0.0.1/",
]) {
  await withCdpMock([
    { url, webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/1" },
  ], async ({ sockets }) => {
    assert.equal(await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 }), null, `页面 URL 应拒绝：${url}`);
    assert.equal(sockets.length, 0, `页面 URL 非法时不得连接 WebSocket：${url}`);
  });
}

// 8. WebSocket 必须是 ws、同端口、loopback IP，且不能带 userinfo。
for (const wsUrl of [
  "ws://127.0.0.1:9224/devtools/page/1",
  "ws://example.com:9223/devtools/page/1",
  "ws://127.0.0.1.evil:9223/devtools/page/1",
  "wss://127.0.0.1:9223/devtools/page/1",
  "ws://user:pass@127.0.0.1:9223/devtools/page/1",
]) {
  await withCdpMock([
    { url: "http://tauri.localhost/", webSocketDebuggerUrl: wsUrl },
  ], async ({ sockets }) => {
    assert.equal(await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 }), null, `WebSocket URL 应拒绝：${wsUrl}`);
    assert.equal(sockets.length, 0, `WebSocket URL 非法时不得发起连接：${wsUrl}`);
  });
}

// 9. 第一条 tauri 页面的 ws 非法时，应继续寻找后续同时满足两项校验的页面。
await withCdpMock([
  { url: "http://tauri.localhost/bad", webSocketDebuggerUrl: "ws://example.com:9223/devtools/page/bad" },
  { url: "http://tauri.localhost/good", webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/good" },
], async ({ sockets }) => {
  assert.equal((await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 }))?.token, token);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "ws://127.0.0.1:9223/devtools/page/good");
});

console.log("CDP TESTS PASSED");
