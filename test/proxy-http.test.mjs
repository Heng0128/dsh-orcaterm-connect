/**
 * proxy-http.js 单元测试。
 *
 * 覆盖：
 *   - Unchunker / TakeN 的 chunked 与 content-length 框架解析
 *   - shouldBypassProxy / normalizeProxyUrl / parseWindowsProxy
 *   - 本地 http 代理 + 本地目标的端到端（chunked / content-length / 身份帧 / POST 体 / 中止 / 超时）
 *
 * 运行：node test/proxy-http.test.mjs
 */
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import {
  Unchunker,
  TakeN,
  shouldBypassProxy,
  normalizeProxyUrl,
  parseWindowsProxy,
  createProxyFetch,
  isProxyTransportError,
  describeNetError,
  probeProxy,
} from "../proxy-http.js";
import { createService } from "../service.js";

let checks = 0;
function ok(cond, label) {
  checks += 1;
  assert.ok(cond, label);
}
function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

async function collect(stream) {
  let out = "";
  for await (const chunk of stream) out += chunk;
  return out;
}

// 1) Unchunker：单帧完整 chunked
{
  const u = new Unchunker();
  u.write("5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n");
  u.end();
  eq(await collect(u), "hello world", "Unchunker 单帧");
}

// 2) Unchunker：逐字节喂入（chunk 边界切碎的极端情况）
{
  const u = new Unchunker();
  const data = "5\r\nabcde\r\n3\r\nxyz\r\n0\r\n\r\n";
  for (const ch of data) u.write(ch);
  u.end();
  eq(await collect(u), "abcdexyz", "Unchunker 逐字节");
}

// 3) Unchunker：带 chunk extension
{
  const u = new Unchunker();
  u.write("4;name=val\r\nabcd\r\n0\r\n\r\n");
  u.end();
  eq(await collect(u), "abcd", "Unchunker chunk extension");
}

// 4) TakeN：截断到 N 字节
{
  const t = new TakeN(4);
  t.write("abcdef");
  t.end();
  eq(await collect(t), "abcd", "TakeN 截断");
}

// 5) TakeN：数据不足时 end 报错
{
  const t = new TakeN(5);
  t.write("ab");
  t.end();
  let threw = null;
  try {
    await collect(t);
  } catch (error) {
    threw = error;
  }
  ok(threw && /content-length/.test(threw.message), "TakeN 短读报错");
}

// 6) 本机地址绕过代理
{
  ok(shouldBypassProxy("http://127.0.0.1:9223/json/list"), "127.0.0.1 绕过");
  ok(shouldBypassProxy("http://localhost:8080/"), "localhost 绕过");
  ok(!shouldBypassProxy("https://orcaterm.com/"), "公网不绕过");
  ok(!shouldBypassProxy("https://lightai.tencentcloud.com/"), "tencentcloud 不绕过");
}

// 7) 代理地址归一化
{
  eq(normalizeProxyUrl("127.0.0.1:7897"), "http://127.0.0.1:7897", "补 scheme");
  eq(normalizeProxyUrl("http://127.0.0.1:7897"), "http://127.0.0.1:7897", "原样");
  eq(normalizeProxyUrl(""), "", "空");
  eq(normalizeProxyUrl("socks5://x:1"), "http://socks5://x:1", "非 http(s) 前缀补 http（调用方应校验）");
}

// 8) WinINET reg 输出解析
{
  const sample = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    "",
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    127.0.0.1:7897",
  ].join("\r\n");
  eq(parseWindowsProxy(sample), "http://127.0.0.1:7897", "代理启用 → URL");
  eq(parseWindowsProxy(sample.replace("0x1", "0x0")), "", "代理禁用 → 空");
  eq(parseWindowsProxy("garbage"), "", "解析失败 → 空");
}

// ---------------- 本地端到端 ----------------
// 目标服务器监听 127.0.0.2（127/8 全段都是回环，但不命中 bypass 名单），
// 确保请求真的走了代理，而不是 shouldBypassProxy 短路到全局 fetch。

const LOOPBACK_TARGET = "127.0.0.2";

function startTargetServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/chunked") {
      // 让 Node 自动 chunked 编码（多次 write 且无 content-length）
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("hel");
      res.write("lo ");
      res.write("chunked\n");
      res.end();
      return;
    }
    if (req.url === "/cl") {
      const body = "content-length-body";
      res.writeHead(200, { "content-length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (req.url === "/echo") {
      const chunks = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`method=${req.method} ct=${req.headers["content-type"] || ""} body=${body}`);
        return;
      });
      return;
    }
    if (req.url === "/hang") {
      // 永不响应，供中止/超时测试；5 秒后销毁 socket（unref，不影响测试退出）
      setTimeout(() => { res.destroy(); }, 5000).unref();
      return;
    }
    res.writeHead(404, { "content-length": 2 });
    res.end("no");
  });
  return new Promise((resolve) => {
    server.listen(0, LOOPBACK_TARGET, () => resolve(server));
  });
}

/** 最小绝对形转发代理（http 目标）：转发时去掉上游的框架头，让本地 res 重新加框。
 *  注入 x-via-proxy 头，便于断言请求确实走了代理（而非直连）。 */
function startProxyServer(targetBase) {
  const server = http.createServer((req, res) => {
    const target = new URL(req.url);
    const upstream = http.request(
      targetBase,
      {
        method: req.method,
        path: target.pathname + target.search,
        headers: { ...req.headers, host: target.host },
      },
      (up) => {
        const fwdHeaders = { ...up.headers };
        delete fwdHeaders["transfer-encoding"]; // Node 客户端已解 chunk；res 会按需重新加框
        fwdHeaders["x-via-proxy"] = "1";
        res.writeHead(up.statusCode, fwdHeaders);
        up.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const proxy = await startProxyServer(targetBase);
  const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);

  // 9) chunked 响应
  {
    const res = await proxied(`${targetBase}/chunked`);
    eq(res.status, 200, "chunked status");
    eq(await res.text(), "hello chunked\n", "chunked 正文（经代理解帧）");
  }

  // 10) content-length 响应
  {
    const res = await proxied(`${targetBase}/cl`);
    eq(await res.text(), "content-length-body", "content-length 正文");
  }

  // 11) POST 请求体与头透传
  {
    const res = await proxied(`${targetBase}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/plain" },
      body: JSON.stringify({ hello: "world" }),
    });
    const text = await res.text();
    ok(text.startsWith("method=POST ct=application/json"), "POST 方法与 content-type");
    ok(text.endsWith(`body=${JSON.stringify({ hello: "world" })}`), "POST 正文透传");
  }

  // 12) 中止：/hang 永不响应，abort 应 reject 为 AbortError
  {
    const controller = new AbortController();
    const p = proxied(`${targetBase}/hang`, { signal: controller.signal });
    p.catch(() => {});
    setTimeout(() => controller.abort(), 80);
    let threw = null;
    try {
      await p;
    } catch (error) {
      threw = error;
    }
    ok(threw && threw.name === "AbortError", "abort → AbortError");
  }

  // 13) 整体超时
  {
    let threw = null;
    try {
      await proxied(`${targetBase}/hang`, { timeoutMs: 150 });
    } catch (error) {
      threw = error;
    }
    ok(threw && /超时/.test(threw.message), "timeoutMs 生效");
  }

  target.close();
  proxy.close();
}

// 14) 代理通道级错误判定（哪些值得降级直连）
{
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7897"), { code: "ECONNREFUSED" });
  ok(isProxyTransportError(refused), "ECONNREFUSED 属通道级");
  ok(isProxyTransportError(new Error("代理 CONNECT 被拒绝：HTTP/1.1 502 Bad Gateway")), "CONNECT 被拒属通道级");
  ok(isProxyTransportError(new Error("连接在响应头前关闭")), "隧道早断属通道级");
  const abort = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
  ok(!isProxyTransportError(abort), "AbortError 不算通道级（用户中止）");
  ok(!isProxyTransportError(new Error("代理请求超时（30s）")), "整体超时不算通道级（上游慢，换直连也白等）");
}

// 15) 网络错误一句话化（undici 包一层的 fetch failed 要剥出真实原因）
{
  eq(describeNetError(new Error("connect ECONNREFUSED 127.0.0.1:7897")), "connect ECONNREFUSED 127.0.0.1:7897", "普通 net 错误原样");
  const undici = new TypeError("fetch failed");
  undici.cause = Object.assign(new Error("getaddrinfo ENOTFOUND lightai.tencentcloud.com"), { code: "ENOTFOUND" });
  const d = describeNetError(undici);
  ok(d.includes("ENOTFOUND") && d.includes("lightai.tencentcloud.com"), "undici cause 层剥开");
  const agg = new TypeError("fetch failed");
  agg.cause = new AggregateError([Object.assign(new Error("connect ECONNRESET 127.0.0.1:7897"), { code: "ECONNRESET" })]);
  ok(describeNetError(agg).includes("ECONNRESET"), "AggregateError 取第一个");
}

// 16) 代理可达性探测
{
  const live = http.createServer();
  await new Promise((r) => live.listen(0, "127.0.0.1", r));
  const livePort = live.address().port;
  eq(await probeProxy(`http://127.0.0.1:${livePort}`), { ok: true, error: null }, "探测可达");
  live.close();
  await new Promise((r) => setImmediate(r));
  const dead = await probeProxy(`http://127.0.0.1:${livePort}`, { timeoutMs: 3000 });
  ok(dead.ok === false && /ECONNREFUSED/.test(dead.error), "探测不可达 → ECONNREFUSED");
  eq(await probeProxy("http://[bad"), { ok: false, error: "代理地址非法" }, "非法地址（URL 解析失败）");
}

// ---------------- service 级：代理通道断了自动降级直连 ----------------
// 目标仍是 127.0.0.2（回环可达但不命中 bypass 名单），
// 代理端口用一个刚释放的端口（保证 ECONNREFUSED）。

async function grabDeadPort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// 17) 代理挂 + 直连通 → 降级成功；dead 窗口内后续请求也通
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const deadPort = await grabDeadPort();
  const warns = [];
  const svc = createService({
    config: { proxy: `http://127.0.0.1:${deadPort}`, configFile: "test/_tmp-service-fallback.json" },
    warn: (m) => warns.push(m),
  });
  const res = await svc.upstreamFetch(`${targetBase}/cl`);
  eq(res.status, 200, "降级直连 HTTP 200");
  eq(await res.text(), "content-length-body", "降级直连正文");
  const res2 = await svc.upstreamFetch(`${targetBase}/cl`);
  eq(await res2.text(), "content-length-body", "dead 窗口内第二次仍通（直连）");
  ok(warns.some((w) => /通道不可用/.test(w)), "降级时发一次告警");
  target.close();
}

// 18) 代理挂 + 直连也挂 → 组合错误，两边原因都在
{
  const deadPort = await grabDeadPort();
  const svc = createService({
    config: { proxy: `http://127.0.0.1:${deadPort}`, configFile: "test/_tmp-service-fallback.json" },
    warn: () => {},
  });
  let err = null;
  try {
    await svc.upstreamFetch("http://127.0.0.2:1/"); // 回环 1 端口：无人监听，直连也 ECONNREFUSED
  } catch (e) {
    err = e;
  }
  ok(err?.proxyFallback === true, "组合错误带 proxyFallback 标记");
  ok(err && /代理 http:\/\/127\.0\.0\.1:\d+ 不可用/.test(err.message), "组合错误说明代理侧");
  ok(err && /直连也失败/.test(err.message), "组合错误说明直连侧");
}

// 19) 代理通 → 确实走代理（不触发降级）
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const proxy = await startProxyServer(targetBase);
  const svc = createService({
    config: { proxy: `http://127.0.0.1:${proxy.address().port}`, configFile: "test/_tmp-service-fallback.json" },
    warn: () => {},
  });
  const res = await svc.upstreamFetch(`${targetBase}/cl`);
  eq(await res.text(), "content-length-body", "代理正常时走代理");
  eq(res.headers.get("x-via-proxy"), "1", "响应头证明请求确实经代理（未走直连）");
  target.close();
  proxy.close();
}

console.log(`proxy-http: ${checks} checks passed`);
