/**
 * credentials-cdp.js 的 token 有效期回归测试。
 *
 * 非法 JWT、缺少/非法 exp、已过期 token 都必须返回 null，不能以 exp=0
 * 进入候选链并被调用方当作“有效期未知”采用。
 *
 * 运行：node test/credentials-cdp.test.mjs
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCredentialChain } from "../credential-chain.js";
import { harvestDesktopLiveToken, parseTauriCookies } from "../credentials-cdp.js";

const now = Math.floor(Date.now() / 1000);
const futureExp = now + 3600;
const encode = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const header = encode({ alg: "HS256", typ: "JWT" });

function makeJwt(payload) {
  return `${header}.${encode(payload)}.signature`;
}

function cookieRaw(token) {
  return JSON.stringify({
    ot_session: { value: token },
    userId: { value: "cdp-user" },
    uin: { value: "123456" },
  });
}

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

let raw = "";

async function withCdpMock(cookieValue, fn) {
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  raw = cookieValue;
  FakeWebSocket.instances = [];
  globalThis.fetch = async () => new Response(JSON.stringify([{
    url: "http://tauri.localhost/index.html",
    webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/1",
  }]), { status: 200, headers: { "content-type": "application/json" } });
  globalThis.WebSocket = FakeWebSocket;
  try {
    return await fn();
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
  }
}

// 1) 合法且未过期的 JWT 仍可解析。
{
  const token = makeJwt({ exp: futureExp, userId: "cdp-user" });
  const parsed = parseTauriCookies(cookieRaw(token));
  assert.ok(parsed);
  assert.equal(parsed.token, token);
  assert.equal(parsed.exp, futureExp);
  assert.equal(parsed.userId, "cdp-user");
}

// 2) 非 JWT、结构损坏、缺少/非法 exp 的 token 一律返回 null。
{
  const invalidTokens = [
    "not-a-jwt",
    `${header}.${encode({ exp: futureExp })}`,
    `${header}.${encode({ exp: futureExp })}.`,
    `${header}.not-json!.signature`,
    makeJwt({ userId: "cdp-user" }),
    makeJwt({ exp: "not-a-number" }),
    makeJwt({ exp: null }),
  ];
  for (const token of invalidTokens) {
    assert.equal(parseTauriCookies(cookieRaw(token)), null, `非法 token 必须拒绝：${token}`);
  }
}

// 3) exp=0、负数或已到期的 token 返回 null。
{
  for (const exp of [0, -1, now - 60, now]) {
    assert.equal(parseTauriCookies(cookieRaw(makeJwt({ exp }))), null, `过期 token 必须拒绝：exp=${exp}`);
  }
}

// 4) 采集层不得把非法/过期 token 归一化成 exp=0 凭证。
{
  const invalidTokens = [
    "not-a-jwt",
    makeJwt({ userId: "cdp-user" }),
    makeJwt({ exp: now - 1 }),
  ];
  for (const token of invalidTokens) {
    await withCdpMock(cookieRaw(token), async () => {
      assert.equal(await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 }), null, "CDP 采集必须拒绝非法或过期 token");
    });
  }
}

// 5) 调用候选链时，无效 CDP token 不得进入候选，应继续采用磁盘凭证。
{
  for (const token of ["not-a-jwt", makeJwt({ exp: now - 1 })]) {
    await withCdpMock(cookieRaw(token), async () => {
      const fallback = {
        mode: "oauth",
        token: "disk-fallback-token",
        refreshToken: "",
        exp: futureExp,
        userId: "disk-user",
        source: "disk:data.bin",
      };
      const chain = createCredentialChain({
        getRuntime: () => ({ authMode: "auto", desktopAuth: true }),
        cdpPortNow: () => 9223,
        cookieFile: join(tmpdir(), "dsh-oc-cdp-invalid-cookie.txt"),
        harvestOauth: async () => fallback,
        harvestCookies: async () => null,
      });
      const candidates = await chain.resolveCredentialChain();
      assert.deepEqual(candidates.map((cred) => cred.source), [fallback.source], "无效 CDP token 不得成为候选");
      assert.equal((await chain.resolveCredential())?.token, fallback.token, "调用方只能采用有效磁盘候选");
    });
  }
}

// 6) 合法活 token 仍应正常进入候选链。
{
  const token = makeJwt({ exp: futureExp, userId: "cdp-user" });
  await withCdpMock(cookieRaw(token), async () => {
    const live = await harvestDesktopLiveToken({ port: 9223, timeoutMs: 1000 });
    assert.ok(live);
    assert.equal(live.token, token);
    assert.equal(live.exp, futureExp);
    assert.equal(live.source, "cdp:9223");
  });
}

console.log("CREDENTIALS CDP TESTS PASSED");
