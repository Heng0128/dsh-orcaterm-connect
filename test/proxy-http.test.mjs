/**
 * proxy-http.js / proxy-channel.js 单元与端到端测试。
 *
 * 覆盖：
 *   - Unchunker / TakeN 的 chunked 与 content-length 框架解析
 *   - shouldBypassProxy / normalizeProxyUrl / parseWindowsProxy
 *   - 本地 http 代理 + 本地目标的端到端（chunked / content-length / 身份帧 / POST 体 / 中止 / 超时）
 *   - 显式代理传输失败 fail-closed；仅 auto 系统代理可降级直连并使用 dead 缓存
 *
 * 运行（Node 24）：node test/proxy-http.test.mjs
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {
  Unchunker,
  TakeN,
  shouldBypassProxy,
  normalizeProxyUrl,
  parseProxyUrl,
  redactProxyUrl,
  parseWindowsProxy,
  createProxyFetch,
  isProxyTransportError,
  describeNetError,
  probeProxy,
} from "../proxy-http.js";
import { createService } from "../service.js";
import { createProxyChannel } from "../proxy-channel.js";

const PROXY_LINE_LIMIT = 64 * 1024;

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

/** 临时改变 ORCATERM_PROXY；undefined 表示删除，结束后恢复调用方环境。 */
async function withOrcatermProxy(value, fn) {
  const previous = process.env.ORCATERM_PROXY;
  if (value === undefined) delete process.env.ORCATERM_PROXY;
  else process.env.ORCATERM_PROXY = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.ORCATERM_PROXY;
    else process.env.ORCATERM_PROXY = previous;
  }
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

// 3b) Unchunker：chunk 行恰好到上限，行内容和 CRLF 均跨 chunk
{
  const line = `1;${"x".repeat(PROXY_LINE_LIMIT - 2)}`;
  eq(line.length, PROXY_LINE_LIMIT, "构造恰好 64KB 的 chunk 行");
  const u = new Unchunker();
  u.write(line.slice(0, -1));
  u.write(`${line.slice(-1)}\r`);
  u.write("\n");
  u.write("a\r\n0\r\n\r\n");
  u.end();
  eq(await collect(u), "a", "上限内的跨 chunk chunk 行正常解析");
}

// 3c) Unchunker：无换行 chunk 行超限时拒绝、清缓冲且忽略后续写入
{
  const u = new Unchunker();
  const errors = [];
  u.on("error", (error) => errors.push(error));
  u.write("a".repeat(PROXY_LINE_LIMIT));
  await new Promise((resolve) => setImmediate(resolve));
  eq(errors.length, 0, "无换行 chunk 行恰好到上限仍可等待 CRLF");
  ok(!u.destroyed, "恰好到上限时不得提前销毁");

  u.write("a");
  await new Promise((resolve) => setImmediate(resolve));
  eq(errors.length, 1, "无换行 chunk 行超限必须报错");
  ok(/代理 chunk 行超过 64KB/.test(errors[0]?.message), "chunk 行超限错误明确");
  ok(u.destroyed, "chunk 行超限必须销毁流");
  eq(u._buf.length, 0, "chunk 行超限后清空待解析缓冲");
  u.write("a".repeat(PROXY_LINE_LIMIT + 1));
  eq(u._buf.length, 0, "销毁后的 Unchunker 不得重新累积内存");
}

// 3d) Unchunker：同一帧内带 CRLF 的超长 chunk 行也必须拒绝
{
  const line = `1;${"x".repeat(PROXY_LINE_LIMIT - 1)}`;
  const u = new Unchunker();
  const errors = [];
  u.on("error", (error) => errors.push(error));
  u.write(`${line}\r\na\r\n0\r\n\r\n`);
  await new Promise((resolve) => setImmediate(resolve));
  eq(errors.length, 1, "带 CRLF 的超长 chunk 行必须报错");
  ok(/代理 chunk 行超过 64KB/.test(errors[0]?.message), "完整超长行同样受上限约束");
  eq(u._buf.length, 0, "完整超长行拒绝后清空缓冲");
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

// 7) 代理地址归一化、默认端口与凭证解码
{
  eq(normalizeProxyUrl("127.0.0.1:7897"), "http://127.0.0.1:7897", "补 scheme");
  eq(normalizeProxyUrl("http://127.0.0.1:7897"), "http://127.0.0.1:7897", "原样");
  eq(normalizeProxyUrl("https://proxy.example"), "https://proxy.example", "保留 HTTPS scheme");
  eq(normalizeProxyUrl(""), "", "空");
  assert.throws(() => normalizeProxyUrl("socks5://x:1"), /仅支持 http\/https/, "拒绝 SOCKS 等非 HTTP(S) 代理");
  const httpProxy = parseProxyUrl("http://proxy.example");
  eq({ protocol: httpProxy.protocol, port: httpProxy.port }, { protocol: "http", port: 80 }, "HTTP 代理默认 80");
  const httpsProxy = parseProxyUrl("https://user%40name:p%3Aass@proxy.example");
  eq({ protocol: httpsProxy.protocol, port: httpsProxy.port }, { protocol: "https", port: 443 }, "HTTPS 代理默认 443");
  eq(httpsProxy.authorization, `Basic ${Buffer.from("user@name:p:ass").toString("base64")}`, "URL 凭证解码后生成 Basic");
  eq(parseProxyUrl("https://[::1]:8443").hostname, "::1", "IPv6 主机去除 URL 方括号");
  assert.throws(() => parseProxyUrl("http://proxy.example:0"), /端口非法/, "拒绝 0 端口");
  eq(redactProxyUrl("https://user:secret@proxy.example:8443"), "https://proxy.example:8443", "日志地址去除凭证");
  eq(redactProxyUrl("https://user:secret@proxy.example:8443/private/token?api_key=secret#fragment"), "https://proxy.example:8443", "日志地址移除路径、query 与 hash");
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
  eq(parseWindowsProxy(sample.replace("127.0.0.1:7897", "socks5://127.0.0.1:7897")), "", "非法代理协议 → 空");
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

// 仅用于本地 TLS 代理/目标测试，长期有效且不对其它主机有效。
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDk8DfqXTjEzBHc
czo3vHljZJW44XxZ7yykN1QeRBDtIgNpMJ1BPGf197/cbrrSzpJE1ABy5xFfjAYv
FQUfEI2CYSXdRyxx3G0uIfTYbaYbAeklxKcEoLZKsllK8KAfure5IuAuQAUyoTj2
x+LR/VskBg28+mgSXaPSf5wUMRBGxFcd9s1on+C1AOEaQvlRMTND0zQYEjzrZIrX
l9HlW3fkN6TBwlWFJ61SqMM2fIMTP21NDpBV3E9FtO9NXaIunHNVf7p5tsbpXpHv
HnoHCuDGuLRJ52LND8wj4coE8jSvFETb0Smx0ZLHJ6epcKFZsekC85OBsoWznovQ
GRGAWSDTAgMBAAECggEAHhwR3pBVelyJ2iqKykXO2T74tLtt4A4lcDuZTpm5Itb0
XTii61oxz2xpdBOux9xElH96x6HoQQlozsxpmK+pTNp7YQzj+t2jZmEvkz9ojJNw
bHferNcjjSjDtv11XHbxhDc4Bh0uvH1DwVaCAwgv8nRGs5y4ufb4KCPXDTjJYTpg
V3LQvT+iXVCzyux6yWM2p9o+fIzvJP8nGZ1u1OLr7uxEEuCuosdOwUiBF2IvQHsG
s4+ndhEV4JQnVBjVY0y6eOVjsrBpubnpYgH7M/TaR5XmxRe4smzsIW3SWKSUtb7g
SjzPilb9RDoDQLYo1c8FsAOpQthfPGCKIMELbJkGcQKBgQD8Dm/TRnzA85aJZywi
A77RvWiBciKJmtqKzuTLbZW721K0Gh/hkCbQ2w2vt1sH9ImXoet2bNNbwN9M62xf
hth0SpNmB3qu9fMLQICgfU9v+JT8tO24adg7cGBuyjd3DnYY/rGaO7VP2ssNrh1e
/NDS6Pim/dQdhNtNq6QVpELB/wKBgQDohS/PV7nWNVC6PNpHsZ4FFa+X5NwMM2xv
aJO6L+Jhl0X992NdBjs/LLkA2RDtvqt7xt3yjieLawiaeYosu3auqfv5cOeh4Gwg
dGwTN/RmRzbBLOjIM+KvGq/Vrm9/mktEC/A+cYA+3iB2k6rjwdiROr/cYewB6TDI
m64kdhT5LQKBgAPD53G9hNGREfedffBIJAqYDL6aSN/LW2Zlbs+HJIx420Rre3xw
HdRS4WJ1l7uHsKJ+Pbk4KPQe7ncEsUrABe2+y3Lju7ZvYCET5pf/Jzeh+//GaCKw
GhXROO+Ov8NciPEYpOiL6cp2lz/uEOxBVJFB/6zm78s9F9WSMdJM8N5bAoGBANdP
LTxkUXMnn381BjNJJ7gxoo2WoKSzoX9waQsJeClCOM+5GstzD72qHg3I8sITwxs0
xSTruXaCQE86qFZPqNCIGwmaIQNmmvlalREeyTNEUlGC0nNAiHH41kWZ5ylTqMpz
+5z24PhWG91xU9bfEzk4G51pF2+VjVTVw+WDalxpAoGAEiQJhlFOgyeS6nravkmz
e69dCKOm1LUPGVpiR8nl7zQmGCvmkY2X5lYuO08KWq9oK3IZc4r+gHZh6v6hsBsT
FFssKIj/skQ9tLc8tlmpv/qHwnMDEnBw0s2qoUly+97jFPmWpDRzJyKy2MOUpcZz
6q/SDo9MOx1ucmKxUSfMNis=
-----END PRIVATE KEY-----`;
const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIC6zCCAdOgAwIBAgIUerFnfqw3d07ap+r3/daKAiIiXYAwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTIwMDEwMTAwMDAwMFoXDTQwMDEw
MTAwMDAwMFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA5PA36l04xMwR3HM6N7x5Y2SVuOF8We8spDdUHkQQ7SID
aTCdQTxn9fe/3G660s6SRNQAcucRX4wGLxUFHxCNgmEl3UcscdxtLiH02G2mGwHp
JcSnBKC2SrJZSvCgH7q3uSLgLkAFMqE49sfi0f1bJAYNvPpoEl2j0n+cFDEQRsRX
HfbNaJ/gtQDhGkL5UTEzQ9M0GBI862SK15fR5Vt35DekwcJVhSetUqjDNnyDEz9t
TQ6QVdxPRbTvTV2iLpxzVX+6ebbG6V6R7x56Bwrgxri0SedizQ/MI+HKBPI0rxRE
29EpsdGSxyenqXChWbHpAvOTgbKFs56L0BkRgFkg0wIDAQABozUwMzAgBgNVHREE
GTAXgglsb2NhbGhvc3SHBH8AAAGHBH8AAAIwDwYDVR0TAQH/BAUwAwEB/zANBgkq
hkiG9w0BAQsFAAOCAQEAtSrkp+EEiIh5VXq82WP/x92E9YnxS1wlnqjhQyQIEKoj
0wJI5EZOLx6O6uCPvuk+YWs3hNZzx0z8JW9KI92Cj7L2LCxDv7rpLWPlAzqayEwr
ptn40lSiKvjVcAK6Ez7n4el1aWe1uS73KvF72G+9GDQwBOq9kdlvh8KpW6Qr4OhH
ZOob6UB1I/bzSm2Q3srHlUY/kTVYMNCNId08IofsqC6GF+kdRR4J6BM9zER602zP
ERTEcxKigY5f/8tEU3hXCOF0oAfoAykwbiRPumYfjxfZbNTJahWbQOJPaF/l/SdC
3braWlWc/nBjgTxI6dS/pkCTxBP5zkQEFdX5L705sw==
-----END CERTIFICATE-----`;

async function withTestTlsTrust(fn, onConnect) {
  const original = tls.connect;
  tls.connect = (options) => {
    onConnect?.(options);
    return original({ ...options, ca: TEST_TLS_CERT });
  };
  try {
    return await fn();
  } finally {
    tls.connect = original;
  }
}

function startAuthenticatedProxyServer(targetBase, { expectedAuth, tlsOptions, onSecure, onRequest, host = "127.0.0.1" } = {}) {
  const handler = (req, res) => {
    onRequest?.(req);
    if (expectedAuth && req.headers["proxy-authorization"] !== expectedAuth) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="test"' });
      res.end("proxy auth required");
      return;
    }
    const target = new URL(req.url);
    const upstream = http.request(
      targetBase,
      { method: req.method, path: target.pathname + target.search, headers: { ...req.headers, host: target.host } },
      (up) => {
        const headers = { ...up.headers, "x-via-proxy": "1" };
        delete headers["transfer-encoding"];
        res.writeHead(up.statusCode, headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  };
  const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
  if (onSecure) server.on("secureConnection", onSecure);
  return new Promise((resolve) => server.listen(0, host, () => resolve(server)));
}

function startConnectProxy(targetHost, targetPort, { expectedAuth, onRequest, tlsOptions, connectStatus = 200 } = {}) {
  const requests = [];
  const reason = connectStatus === 200
    ? "Connection Established"
    : connectStatus === 401
      ? "Unauthorized"
      : connectStatus === 403
        ? "Forbidden"
        : "Proxy Authentication Required";
  const rejection = `HTTP/1.1 ${connectStatus} ${reason}\r\nContent-Length: 0\r\n\r\n`;
  const handler = (socket) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      socket.removeListener("data", onData);
      const head = buf.slice(0, idx);
      const rest = buf.slice(idx + 4);
      requests.push(head);
      onRequest?.(head);
      const auth = head.match(/(?:^|\r\n)proxy-authorization:\s*([^\r\n]+)/i)?.[1];
      if (expectedAuth && auth !== expectedAuth) {
        socket.end(rejection);
        return;
      }
      if (connectStatus !== 200) {
        socket.end(rejection);
        return;
      }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const upstream = net.connect(targetPort, targetHost, () => {
        if (rest.length) upstream.write(rest, "latin1");
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      socket.on("close", () => upstream.destroy());
    };
    socket.on("data", onData);
  };
  const server = tlsOptions ? tls.createServer(tlsOptions, handler) : net.createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests })));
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

// 14) HTTP 代理 Basic 认证：URL 凭证解码后只发往代理
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const expectedAuth = `Basic ${Buffer.from("user@name:p:ass").toString("base64")}`;
  const proxy = await startAuthenticatedProxyServer(targetBase, { expectedAuth });
  try {
    const proxied = createProxyFetch(`http://user%40name:p%3Aass@127.0.0.1:${proxy.address().port}`);
    const res = await proxied(`${targetBase}/cl`);
    eq(res.status, 200, "认证 HTTP 代理返回 200");
    eq(await res.text(), "content-length-body", "认证 HTTP 代理转发正文");
  } finally {
    target.close();
    proxy.close();
  }
}

// 15) HTTPS 代理：先完成代理 TLS（SNI=localhost），再发送绝对形 HTTP 请求
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const expectedAuth = `Basic ${Buffer.from("proxy-user:proxy-pass").toString("base64")}`;
  let servername = "";
  const proxy = await startAuthenticatedProxyServer(targetBase, {
    expectedAuth,
    host: "localhost",
    tlsOptions: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
    onSecure: (socket) => { servername = socket.servername; },
  });
  try {
    await withTestTlsTrust(async () => {
      const proxied = createProxyFetch(`https://proxy-user:proxy-pass@localhost:${proxy.address().port}`);
      const res = await proxied(`${targetBase}/cl`);
      eq(res.status, 200, "HTTPS 代理返回 200");
      eq(await res.text(), "content-length-body", "HTTPS 代理转发正文");
      eq(servername, "localhost", "HTTPS 代理 TLS 使用 SNI");
      eq(await probeProxy(`https://proxy-user:proxy-pass@localhost:${proxy.address().port}`), { ok: true, error: null }, "HTTPS 代理探测完成 TLS 握手");
    });
  } finally {
    target.close();
    proxy.close();
  }
}

// 16) HTTPS 目标：HTTP/HTTPS 代理的 CONNECT 均带显式端口与 Basic 认证，隧道内再完成目标 TLS
{
  const targetServernames = [];
  const target = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "x-via-target": "https" });
    res.end("secure-target");
  });
  target.on("secureConnection", (socket) => targetServernames.push(socket.servername));
  await new Promise((resolve) => target.listen(0, LOOPBACK_TARGET, resolve));
  const targetPort = target.address().port;
  const expectedAuth = `Basic ${Buffer.from("connect-user:connect-pass").toString("base64")}`;
  try {
    for (const secureProxy of [false, true]) {
      const { server: proxy, requests } = await startConnectProxy(LOOPBACK_TARGET, targetPort, {
        expectedAuth,
        ...(secureProxy ? { tlsOptions: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } } : {}),
      });
      const scheme = secureProxy ? "https" : "http";
      try {
        await withTestTlsTrust(async () => {
          const proxied = createProxyFetch(`${scheme}://connect-user:connect-pass@127.0.0.1:${proxy.address().port}`);
          const res = await proxied(`https://${LOOPBACK_TARGET}:${targetPort}/`);
          eq(res.status, 200, `${scheme} 代理 CONNECT + 目标 TLS 返回 200`);
          eq(await res.text(), "secure-target", `${scheme} 代理隧道返回 HTTPS 正文`);
          eq(requests.length, 1, `${scheme} 代理只建立一个 CONNECT 隧道`);
          ok(requests[0].startsWith(`CONNECT ${LOOPBACK_TARGET}:${targetPort} HTTP/1.1`), `${scheme} 代理 CONNECT 目标带显式端口`);
          ok(requests[0].includes(`proxy-authorization: ${expectedAuth}`), `${scheme} 代理 CONNECT 发送 Basic 认证`);
        });
      } finally {
        proxy.close();
      }
    }
    ok(targetServernames.length === 2 && targetServernames.every((name) => !name), "IP literal HTTPS 目标不发送 SNI");
  } finally {
    target.close();
  }
}

// 16b) IP literal HTTPS 目标必须按目标 IP 校验证书，不能误用代理/默认身份
{
  const target = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (_req, res) => res.end("wrong-identity"));
  await new Promise((resolve) => target.listen(0, LOOPBACK_TARGET, resolve));
  const targetPort = target.address().port;
  const { server: proxy } = await startConnectProxy(LOOPBACK_TARGET, targetPort);
  try {
    let tlsOptions;
    await withTestTlsTrust(async () => {
      const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
      let threw = null;
      try {
        // 证书只对 127.0.0.2/localhost 有效；代理仍把隧道转发到该目标。
        await proxied(`https://127.0.0.3:${targetPort}/`);
      } catch (error) {
        threw = error;
      }
      eq(threw?.code, "ERR_TLS_CERT_ALTNAME_INVALID", "证书必须匹配目标 IP 127.0.0.3");
      ok(!threw?.proxyRequestSent, "TLS 身份校验失败时尚未发送目标 HTTP 请求");
    }, (options) => { tlsOptions ??= options; });
    eq(tlsOptions?.host, "127.0.0.3", "目标 TLS 显式使用目标 IP 作为 host");
    eq(tlsOptions?.servername, undefined, "目标 IP 不设置 SNI");
    eq(typeof tlsOptions?.checkServerIdentity, "function", "目标 TLS 显式配置身份校验");
  } finally {
    proxy.close();
    target.close();
  }
}

// 16c) IP literal HTTPS 代理必须显式校验代理 IP 身份；连接与探测均不得跳过
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  let proxyRequests = 0;
  const proxy = await startAuthenticatedProxyServer(targetBase, {
    host: "127.0.0.3",
    tlsOptions: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
    onRequest: () => { proxyRequests += 1; },
  });
  const proxyUrl = `https://127.0.0.3:${proxy.address().port}`;
  const tlsOptions = [];
  try {
    await withTestTlsTrust(async () => {
      const proxied = createProxyFetch(proxyUrl);
      let threw = null;
      try {
        // 测试证书只对 localhost/127.0.0.1/127.0.0.2 有效，不能接受 127.0.0.3 上的该证书。
        await proxied(`${targetBase}/cl`, { timeoutMs: 2000 });
      } catch (error) {
        threw = error;
      }
      eq(threw?.code, "ERR_TLS_CERT_ALTNAME_INVALID", "HTTPS 代理证书必须匹配代理 IP");
      ok(!threw?.proxyRequestSent, "代理 TLS 身份校验失败时尚未发送目标请求");

      const probe = await probeProxy(proxyUrl, { timeoutMs: 2000 });
      ok(!probe.ok, "HTTPS 代理探测拒绝身份不匹配的证书");
      ok(/certificate|altnames/i.test(probe.error || ""), "探测错误保留证书身份校验原因");
      eq(proxyRequests, 0, "身份校验失败不得向代理发送应用请求");
    }, (options) => { tlsOptions.push(options); });

    eq(tlsOptions.length, 2, "连接与探测各进行一次代理 TLS 握手");
    for (const [index, options] of tlsOptions.entries()) {
      eq(options.host, "127.0.0.3", `代理 TLS ${index} 显式使用代理 IP 作为 host`);
      eq(options.servername, undefined, `代理 TLS ${index} 对 IP 不发送 SNI`);
      eq(options.checkServerIdentity, tls.checkServerIdentity, `代理 TLS ${index} 显式启用证书身份校验`);
    }
  } finally {
    target.close();
    proxy.close();
  }
}

// 17) 代理通道级错误判定（仅 auto 系统代理值得据此降级直连）
{
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7897"), { code: "ECONNREFUSED" });
  ok(isProxyTransportError(refused), "ECONNREFUSED 属通道级");
  ok(isProxyTransportError(new Error("代理 CONNECT 被拒绝：HTTP/1.1 502 Bad Gateway")), "CONNECT 被拒属通道级");
  for (const status of [401, 403, 407]) {
    ok(!isProxyTransportError(new Error(`代理 CONNECT 被拒绝：HTTP/1.1 ${status} Proxy Authentication Required`)), `CONNECT ${status} 不属通道故障`);
  }
  ok(isProxyTransportError(new Error("连接在响应头前关闭")), "隧道早断属通道级");
  const proxyTlsError = Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
  ok(isProxyTransportError(proxyTlsError), "HTTPS 代理 TLS 握手失败属通道级");
  ok(!isProxyTransportError(Object.assign(proxyTlsError, { proxyRequestSent: true })), "请求发出后禁止直连重放");
  ok(!isProxyTransportError(new Error("HTTP 401 Unauthorized")), "HTTP 层错误不算通道级");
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

// ---------------- service 级：显式代理 fail-closed 与 auto 系统代理降级 ----------------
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

// 17) 代理返回畸形状态行或非法 content-length：必须失败，不能伪造 200 或空正文
{
  const proxy = net.createServer((socket) => {
    socket.once("data", () => socket.end("BOGUS\r\nContent-Length: 0\r\n\r\n"));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
    let threw = null;
    try {
      await proxied("http://127.0.0.2:9/");
    } catch (error) {
      threw = error;
    }
    ok(threw && /非法 HTTP 状态行/.test(threw.message), "畸形状态行应抛错");
  } finally {
    proxy.close();
  }
}

{
  const proxy = net.createServer((socket) => {
    socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: nope\r\n\r\n"));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
    let threw = null;
    try {
      await proxied("http://127.0.0.2:9/");
    } catch (error) {
      threw = error;
    }
    ok(threw && /非法 content-length/.test(threw.message), "非法长度应抛错");
  } finally {
    proxy.close();
  }
}

// 22) CONNECT 响应头超过 64KB：立即失败且尚未发送上游请求
{
  const proxy = net.createServer((socket) => {
    socket.once("data", () => socket.end(`HTTP/1.1 200 OK\r\nX-Large: ${"a".repeat(64 * 1024)}`));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
    let threw = null;
    try {
      await proxied("https://127.0.0.2:9/", { timeoutMs: 2000 });
    } catch (error) {
      threw = error;
    }
    ok(threw && /CONNECT 响应头超过 64KB/.test(threw.message), "CONNECT 头超限应抛错");
    ok(threw && !threw.proxyRequestSent, "CONNECT 头超限尚未向上游发送请求");
    ok(isProxyTransportError(threw), "CONNECT 协议失败可归为通道故障（仅 auto 系统代理降级）");
  } finally {
    proxy.close();
  }
}

// 23) 普通代理响应头保留 64KB 上限
{
  const proxy = net.createServer((socket) => {
    socket.once("data", () => socket.end(`HTTP/1.1 200 OK\r\nX-Large: ${"a".repeat(64 * 1024)}`));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
    let threw = null;
    try {
      await proxied("http://127.0.0.2:9/", { timeoutMs: 2000 });
    } catch (error) {
      threw = error;
    }
    ok(threw && /代理响应头超过 64KB/.test(threw.message), "普通响应头超限应抛错");
    ok(threw?.proxyRequestSent, "普通请求已发出时保留防重放标记");
  } finally {
    proxy.close();
  }
}

// 23b) 超长无换行 chunk 行：正文读取报错并关闭代理连接
{
  let peerSocket;
  let markPeerClosed;
  const peerClosed = new Promise((resolve) => { markPeerClosed = resolve; });
  const proxy = net.createServer((socket) => {
    peerSocket = socket;
    socket.once("close", markPeerClosed);
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
      socket.write("a".repeat(PROXY_LINE_LIMIT + 1));
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const proxied = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
    const res = await proxied("http://127.0.0.2:9/", { timeoutMs: 2000 });
    let bodyTimer;
    const bodyError = await Promise.race([
      res.text().then(() => null, (error) => error),
      new Promise((resolve) => {
        bodyTimer = setTimeout(() => resolve(new Error("正文读取超时")), 1000);
      }),
    ]);
    clearTimeout(bodyTimer);
    ok(/代理 chunk 行超过 64KB/.test(bodyError?.message), "超长 chunk 行必须拒绝响应正文");

    let closeTimer;
    const closed = await Promise.race([
      peerClosed.then(() => true),
      new Promise((resolve) => {
        closeTimer = setTimeout(() => resolve(false), 1000);
      }),
    ]);
    clearTimeout(closeTimer);
    ok(closed, "chunk 行超限后必须关闭代理 socket，清理连接资源");
  } finally {
    peerSocket?.destroy();
    proxy.close();
  }
}

// 24) 代理已收请求后断开：不能直连重放可能已到达上游的 POST
{
  const proxy = net.createServer((socket) => {
    socket.once("data", () => socket.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("replayed");
  };
  try {
    const channel = createProxyChannel({
      getProxyMode: () => `http://127.0.0.1:${proxy.address().port}`,
      warn: () => {},
    });
    let threw = null;
    try {
      await channel.upstreamFetch("http://127.0.0.2:9/", {
        method: "POST",
        body: "once-only",
      });
    } catch (error) {
      threw = error;
    }
    ok(threw?.proxyRequestSent, "失败需标记请求可能已发出");
    eq(directCalls, 0, "已发出的请求不得降级直连重放");
  } finally {
    globalThis.fetch = originalFetch;
    proxy.close();
  }
}

// 19) 具体 URL 显式代理挂掉：原样抛传输错误，直连零调用且不进入 dead 缓存
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const deadPort = await grabDeadPort();
  const proxyUrl = `http://127.0.0.1:${deadPort}`;
  const warns = [];
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("must-not-direct");
  };
  try {
    const svc = createService({
      config: { proxy: proxyUrl, configFile: "test/_tmp-service-fallback.json" },
      warn: (m) => warns.push(m),
    });
    eq(await svc.resolveProxy(), proxyUrl, "resolveProxy 对外仍返回 URL");
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let threw = null;
      try {
        await svc.upstreamFetch(`${targetBase}/cl`);
      } catch (error) {
        threw = error;
      }
      ok(isProxyTransportError(threw), `显式代理第 ${attempt} 次失败原样抛可识别传输错误`);
      ok(!threw?.proxyFallback, `显式代理第 ${attempt} 次失败不包装为直连组合错误`);
      eq(directCalls, 0, `显式代理第 ${attempt} 次失败直连零调用`);
    }
    eq(warns.length, 0, "显式代理失败不告警为自动直连");
  } finally {
    globalThis.fetch = originalFetch;
    target.close();
  }
}

// 19b) auto 的 ORCATERM_PROXY 覆盖也是显式配置：不探测系统代理、不降级、不缓存 dead
{
  const deadPort = await grabDeadPort();
  const proxyUrl = `http://127.0.0.1:${deadPort}`;
  const warns = [];
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  let systemDetectCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("must-not-direct");
  };
  try {
    await withOrcatermProxy(proxyUrl, async () => {
      const channel = createProxyChannel({
        getProxyMode: () => "auto",
        detectSystemProxy: async () => {
          systemDetectCalls += 1;
          return "http://127.0.0.1:1";
        },
        warn: (message) => warns.push(message),
      });
      eq(await channel.resolveProxy(), proxyUrl, "auto 环境覆盖仍由 resolveProxy 返回 URL");
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        let threw = null;
        try {
          await channel.upstreamFetch("http://127.0.0.2:9/");
        } catch (error) {
          threw = error;
        }
        ok(isProxyTransportError(threw), `auto 显式覆盖第 ${attempt} 次失败原样抛错`);
        eq(directCalls, 0, `auto 显式覆盖第 ${attempt} 次失败直连零调用`);
      }
      eq(systemDetectCalls, 0, "ORCATERM_PROXY 覆盖时不探测系统代理");
      eq(channel.getProxyDead().url, "", "auto 显式覆盖不标记 proxy dead");
      eq(warns.length, 0, "auto 显式覆盖失败不告警为自动直连");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 19c) 显式绑定模式优先于 live getProxyMode：none/direct 直连，旧显式代理仍走代理
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const proxy = await startProxyServer(targetBase);
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  let liveMode = proxyUrl;
  const channel = createProxyChannel({ getProxyMode: () => liveMode });
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = (...args) => {
    directCalls += 1;
    return originalFetch(...args);
  };
  try {
    eq(await channel.resolveProxy("none"), "", "live 为显式代理时绑定 none 仍解析为直连");
    eq(await channel.resolveProxy("direct"), "", "绑定 direct 同样解析为直连");
    const directRes = await channel.upstreamFetch(`${targetBase}/cl`, {}, "none");
    eq(await directRes.text(), "content-length-body", "绑定 none 的 upstreamFetch 直连成功");
    eq(directCalls, 1, "绑定 none 只调用一次原生 fetch");

    liveMode = "none";
    eq(await channel.resolveProxy(), "", "省略绑定参数时继续读取 live none");
    eq(await channel.resolveProxy(proxyUrl), proxyUrl, "live 改为 none 后绑定旧显式代理仍返回旧 URL");
    const proxiedRes = await channel.upstreamFetch(`${targetBase}/cl`, {}, proxyUrl);
    eq(await proxiedRes.text(), "content-length-body", "live none 时绑定旧代理仍请求成功");
    eq(proxiedRes.headers.get("x-via-proxy"), "1", "响应头证明绑定旧代理优先生效");
    eq(directCalls, 1, "绑定旧显式代理不触发直连");
  } finally {
    globalThis.fetch = originalFetch;
    target.close();
    proxy.close();
  }
}

// 19d) prepare 场景：绑定旧显式代理后 live 切换不改变通道，旧代理不可用时 fail-closed
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  const proxy = await startProxyServer(targetBase);
  const proxyUrl = `http://secret-user:secret-pass@127.0.0.1:${proxy.address().port}/private/path?token=secret-query#secret-hash`;
  let liveMode = proxyUrl;
  let proxyClosed = false;
  const warns = [];
  const channel = createProxyChannel({
    getProxyMode: () => liveMode,
    warn: (message) => warns.push(message),
  });
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = (...args) => {
    directCalls += 1;
    return originalFetch(...args);
  };
  try {
    eq(await channel.resolveProxy(), proxyUrl, "prepare 先捕获旧显式代理");
    const boundUpstreamFetch = (url, options) => channel.upstreamFetch(url, options, proxyUrl);
    liveMode = "none";
    const res = await boundUpstreamFetch(`${targetBase}/cl`);
    eq(await res.text(), "content-length-body", "准备后切换 live none 仍走旧代理");
    eq(res.headers.get("x-via-proxy"), "1", "绑定通道确实使用旧代理");
    eq(directCalls, 0, "旧代理可用时不读取 live none 直连");

    await new Promise((resolve, reject) => {
      proxy.close((error) => error ? reject(error) : resolve());
    });
    proxyClosed = true;
    let threw = null;
    try {
      await boundUpstreamFetch(`${targetBase}/cl`);
    } catch (error) {
      threw = error;
    }
    ok(isProxyTransportError(threw), "绑定旧代理不可用时原样抛传输错误");
    ok(!threw?.proxyFallback, "绑定旧显式代理失败不包装为降级错误");
    eq(directCalls, 0, "绑定旧代理失败不得触发 direct fallback");
    eq(channel.getProxyDead().url, "", "绑定旧显式代理失败不写入 auto dead 缓存");
    eq(warns.length, 0, "绑定旧显式代理失败不发送降级告警");
    const errorText = String(threw?.message ?? "");
    ok(!errorText.includes("secret-user") && !errorText.includes("secret-pass"), "绑定代理错误不泄露凭证");
    ok(!errorText.includes("/private/path") && !errorText.includes("secret-query") && !errorText.includes("secret-hash"), "绑定代理错误不泄露路径、query 或 hash");
  } finally {
    globalThis.fetch = originalFetch;
    if (!proxyClosed) proxy.close();
    target.close();
  }
}

// 20) 显式代理挂 + 直连也不可用：只抛代理错误，不尝试直连或组合错误
{
  const deadPort = await grabDeadPort();
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("must-not-direct");
  };
  try {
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
    ok(isProxyTransportError(err), "显式代理失败保留原始传输错误");
    ok(!err?.proxyFallback && !/直连也失败/.test(err?.message || ""), "不生成直连组合错误");
    eq(directCalls, 0, "直连目标也不可用时仍不尝试直连");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 21) 代理通 → 确实走代理（不触发降级）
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

// 25) auto 系统 HTTPS 代理握手失败可降级；dead 缓存不得用于同 URL 的显式配置；告警不泄露凭证
{
  const target = await startTargetServer();
  const targetBase = `http://${LOOPBACK_TARGET}:${target.address().port}`;
  let proxyAttempts = 0;
  const proxy = net.createServer((socket) => {
    socket.once("data", () => {
      proxyAttempts += 1;
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const warns = [];
  const proxyUrl = `https://secret-user:secret-pass@127.0.0.1:${proxy.address().port}/private/path?token=secret-query#secret-hash`;
  let mode = "auto";
  const channel = createProxyChannel({
    getProxyMode: () => mode,
    detectSystemProxy: async () => proxyUrl,
    warn: (message) => warns.push(message),
  });
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = (...args) => {
    directCalls += 1;
    return originalFetch(...args);
  };
  try {
    await withOrcatermProxy(undefined, async () => {
      eq(await channel.resolveProxy(), proxyUrl, "系统代理仍由 resolveProxy 返回 URL");
      const res = await channel.upstreamFetch(`${targetBase}/cl`);
      eq(res.status, 200, "auto 系统 HTTPS 代理 TLS 失败后直连成功");
      eq(await res.text(), "content-length-body", "auto 系统代理降级正文正确");
      eq(directCalls, 1, "auto 系统代理传输失败触发一次直连");
      eq(channel.getProxyDead().url, proxyUrl, "auto 系统代理传输失败标记 dead");
      ok(channel.getProxyDead().until > Date.now(), "auto 系统代理 dead 缓存有有效期限");
      eq(warns.length, 1, "auto 系统代理降级发一次告警");
      ok(warns.every((message) => !message.includes("secret-user") && !message.includes("secret-pass")), "告警不泄露代理凭证");
      ok(warns.every((message) => !message.includes("/private/path") && !message.includes("secret-query") && !message.includes("secret-hash")), "告警不泄露代理路径、query 与 hash");

      const deadRes = await channel.upstreamFetch(`${targetBase}/cl`);
      eq(await deadRes.text(), "content-length-body", "auto 系统代理 dead 窗口内继续直连");
      eq(directCalls, 2, "dead 窗口内第二次仍只走直连");
      eq(proxyAttempts, 1, "dead 窗口内不再尝试系统代理");
      eq(warns.length, 1, "dead 窗口内不重复告警");

      mode = proxyUrl;
      let threw = null;
      try {
        await channel.upstreamFetch(`${targetBase}/cl`);
      } catch (error) {
        threw = error;
      }
      ok(isProxyTransportError(threw), "切回同 URL 显式代理后忽略 dead 缓存并重新尝试代理");
      eq(proxyAttempts, 2, "显式代理不会被系统代理 dead 缓存短路");
      eq(directCalls, 2, "显式代理失败不增加直连调用");
      eq(warns.length, 1, "显式代理失败不新增自动直连告警");
    });
  } finally {
    globalThis.fetch = originalFetch;
    target.close();
    proxy.close();
  }
}

// 26) HTTP 层 407 与 AbortError 均不得触发直连重放
{
  const proxy = net.createServer((socket) => {
    socket.once("data", () => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n"));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const channel = createProxyChannel({ getProxyMode: () => proxyUrl, warn: () => {} });
  try {
    const res = await channel.upstreamFetch("http://127.0.0.2:9/");
    eq(res.status, 407, "代理 HTTP 407 原样返回，不降级直连");
  } finally {
    proxy.close();
  }

  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("direct");
  };
  try {
    let threw = null;
    try {
      await channel.upstreamFetch("http://127.0.0.2:9/", { signal: AbortSignal.abort() });
    } catch (error) {
      threw = error;
    }
    eq(threw?.name, "AbortError", "预中止信号仍抛 AbortError");
    eq(directCalls, 0, "AbortError 不直连重放");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 27) CONNECT 401/403/407 是代理认证/授权错误：不标记 dead、不告警、不直连
{
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("direct");
  };
  try {
    for (const status of [401, 403, 407]) {
      const { server: proxy, requests } = await startConnectProxy(LOOPBACK_TARGET, 9, { connectStatus: status });
      const warns = [];
      const channel = createProxyChannel({
        getProxyMode: () => `http://127.0.0.1:${proxy.address().port}`,
        warn: (message) => warns.push(message),
      });
      try {
        let threw = null;
        try {
          await channel.upstreamFetch(`https://${LOOPBACK_TARGET}:9/`, { method: "POST", body: "once-only" });
        } catch (error) {
          threw = error;
        }
        eq(threw?.code, "ERR_PROXY_AUTHENTICATION", `CONNECT ${status} 标记为代理认证错误`);
        ok(!isProxyTransportError(threw), `CONNECT ${status} 不归为代理通道故障`);
        eq(channel.getProxyDead().url, "", `CONNECT ${status} 不标记 proxy dead`);
        eq(warns.length, 0, `CONNECT ${status} 不触发代理降级告警`);
        eq(directCalls, 0, `CONNECT ${status} 不触发直连重放`);
        eq(requests.length, 1, `CONNECT ${status} 已向代理发出请求`);
      } finally {
        proxy.close();
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 28) CONNECT 隧道内目标请求已送达后才断线：proxyRequestSent 继续透传且禁止重放
{
  let receivedBody = "";
  const target = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      receivedBody = Buffer.concat(chunks).toString("utf8");
      req.socket.destroy();
    });
  });
  await new Promise((resolve) => target.listen(0, LOOPBACK_TARGET, resolve));
  const targetPort = target.address().port;
  const { server: proxy } = await startConnectProxy(LOOPBACK_TARGET, targetPort);
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("replayed");
  };
  try {
    await withTestTlsTrust(async () => {
      const warns = [];
      const channel = createProxyChannel({
        getProxyMode: () => `http://127.0.0.1:${proxy.address().port}`,
        warn: (message) => warns.push(message),
      });
      let threw = null;
      try {
        await channel.upstreamFetch(`https://${LOOPBACK_TARGET}:${targetPort}/`, {
          method: "POST",
          body: "once-only",
        });
      } catch (error) {
        threw = error;
      }
      eq(receivedBody, "once-only", "目标已收到隧道内的 POST 正文");
      ok(threw?.proxyRequestSent, "proxyRequestSent 透传到通道调用方");
      eq(directCalls, 0, "目标已收到的请求禁止直连重放");
      eq(channel.getProxyDead().url, "", "已发送请求的断线不标记 proxy dead");
      eq(warns.length, 0, "已发送请求的断线不触发降级告警");
    });
  } finally {
    globalThis.fetch = originalFetch;
    proxy.close();
    target.close();
  }
}

// 29) 直连与 auto 系统代理降级原生 fetch 均应用 timeoutMs，并保留调用方 signal
{
  const originalFetch = globalThis.fetch;
  let pendingSignal;
  let responseSignal;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/hang")) {
      pendingSignal = options.signal;
      return await new Promise((resolve, reject) => {
        const onAbort = () => reject(options.signal.reason);
        if (options.signal.aborted) return onAbort();
        options.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    responseSignal = options.signal;
    return new Response("ok");
  };
  try {
    const direct = createProxyChannel({ getProxyMode: () => "none" });
    const caller = new AbortController();
    const started = performance.now();
    let timeoutError = null;
    try {
      await direct.upstreamFetch("http://example.invalid/hang", { timeoutMs: 60, signal: caller.signal });
    } catch (error) {
      timeoutError = error;
    }
    eq(timeoutError?.name, "AbortError", "直连 fetch 响应头超时抛 AbortError");
    ok(performance.now() - started < 2000, "直连 fetch 在 timeoutMs 后及时中止");
    ok(pendingSignal && pendingSignal !== caller.signal, "直连 fetch 使用合并后的 signal");
    ok(pendingSignal.aborted, "直连超时中止合并 signal");
    ok(!caller.signal.aborted, "超时使用独立 controller，不中止调用方 signal");

    const responseCaller = new AbortController();
    const res = await direct.upstreamFetch("http://example.invalid/ok", { timeoutMs: 60, signal: responseCaller.signal });
    eq(await res.text(), "ok", "带超时的直连 fetch 正常返回");
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!responseSignal.aborted, "响应头返回后清理超时定时器");
    const callerReason = new Error("caller stopped");
    responseCaller.abort(callerReason);
    ok(responseSignal.aborted && responseSignal.reason === callerReason, "调用方 signal 在响应头后仍可中止响应体");

    const deadPort = await grabDeadPort();
    await withOrcatermProxy(undefined, async () => {
      const fallback = createProxyChannel({
        getProxyMode: () => "auto",
        detectSystemProxy: async () => `http://127.0.0.1:${deadPort}`,
      });
      const fallbackStarted = performance.now();
      let fallbackError = null;
      try {
        await fallback.upstreamFetch("http://example.invalid/hang", { timeoutMs: 60 });
      } catch (error) {
        fallbackError = error;
      }
      eq(fallbackError?.name, "AbortError", "auto 系统代理降级后的 fetch 响应头超时抛 AbortError");
      ok(performance.now() - fallbackStarted < 2000, "系统代理降级直连在 timeoutMs 后及时中止");
      ok(pendingSignal.aborted, "系统代理降级直连的超时中止 fetch signal");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 30) createProxyFetch 的本地目标 bypass 不得把代理认证头发给目标
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response("direct");
  };
  const proxySecret = "Basic proxy-secret";
  const objectHeaders = {
    "Proxy-Authorization": proxySecret,
    "pRoXy-AuThOrIzAtIoN": proxySecret,
    "X-Keep": "keep",
    Authorization: "Bearer target-secret",
  };
  const headersCases = [
    objectHeaders,
    new Headers([
      ["PROXY-AUTHORIZATION", proxySecret],
      ["X-Keep", "keep"],
      ["Authorization", "Bearer target-secret"],
    ]),
    [
      ["proxy-authorization", proxySecret],
      ["X-Keep", "keep"],
      ["Authorization", "Bearer target-secret"],
    ],
  ];
  const caller = new AbortController();
  const options = {
    method: "POST",
    body: "payload",
    signal: caller.signal,
    timeoutMs: 1234,
  };
  try {
    const proxied = createProxyFetch("http://127.0.0.1:1");
    for (const [index, headers] of headersCases.entries()) {
      const res = await proxied(`http://127.0.0.1:${9000 + index}/echo`, { ...options, headers });
      eq(await res.text(), "direct", `bypass ${index} 使用原生 fetch`);
      const directOptions = calls[index].options;
      const directHeaders = new Headers(directOptions.headers);
      ok(!directHeaders.has("proxy-authorization"), `bypass ${index} 不泄露代理认证头`);
      eq(directHeaders.get("x-keep"), "keep", `bypass ${index} 保留其它请求头`);
      eq(directHeaders.get("authorization"), "Bearer target-secret", `bypass ${index} 保留目标认证头`);
      eq(directOptions.signal, caller.signal, `bypass ${index} 保留调用方 signal`);
      eq(directOptions.timeoutMs, 1234, `bypass ${index} 保留 timeoutMs`);
      eq(directOptions.method, "POST", `bypass ${index} 保留方法`);
      eq(directOptions.body, "payload", `bypass ${index} 保留请求体`);
    }
    eq(calls.length, 3, "三种 HeadersInit 形式均走 bypass");
    eq(objectHeaders["Proxy-Authorization"], proxySecret, "普通对象头未被原地修改");
    eq(objectHeaders["pRoXy-AuThOrIzAtIoN"], proxySecret, "大小写变体头未被原地修改");
    ok(headersCases[1].has("proxy-authorization"), "调用方 Headers 未被原地修改");
    eq(headersCases[2].length, 3, "调用方头数组未被原地修改");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 31) 通道显式直连、bypass、auto 系统代理故障降级与 dead 缓存直连均不泄露代理认证头
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response("direct");
  };
  const proxySecret = "Basic proxy-secret";
  const headers = new Headers([
    ["pRoXy-AuThOrIzAtIoN", proxySecret],
    ["X-Keep", "keep"],
    ["Authorization", "Bearer target-secret"],
  ]);
  const caller = new AbortController();
  const options = {
    method: "POST",
    body: "once-only",
    headers,
    signal: caller.signal,
    timeoutMs: 1000,
  };
  try {
    for (const mode of ["none", "direct"]) {
      const channel = createProxyChannel({ getProxyMode: () => mode });
      const res = await channel.upstreamFetch("http://example.invalid/resource", options);
      eq(await res.text(), "direct", `${mode} 模式直连成功`);
    }

    const bypass = createProxyChannel({ getProxyMode: () => "http://127.0.0.1:1" });
    const bypassRes = await bypass.upstreamFetch("http://127.0.0.1:9/resource", options);
    eq(await bypassRes.text(), "direct", "本机目标 bypass 成功");

    const deadPort = await grabDeadPort();
    await withOrcatermProxy(undefined, async () => {
      const fallback = createProxyChannel({
        getProxyMode: () => "auto",
        detectSystemProxy: async () => `http://127.0.0.1:${deadPort}`,
      });
      const fallbackRes = await fallback.upstreamFetch("http://127.0.0.2:9/resource", options);
      eq(await fallbackRes.text(), "direct", "auto 系统代理故障降级直连成功");
      const deadRes = await fallback.upstreamFetch("http://127.0.0.2:9/resource", options);
      eq(await deadRes.text(), "direct", "auto 系统代理 dead 缓存期间直连成功");
    });

    eq(calls.length, 5, "none/direct/bypass/降级/dead 各调用一次原生 fetch");
    for (const [index, call] of calls.entries()) {
      const directOptions = call.options;
      const directHeaders = new Headers(directOptions.headers);
      ok(!directHeaders.has("proxy-authorization"), `直连路径 ${index} 不泄露代理认证头`);
      eq(directHeaders.get("x-keep"), "keep", `直连路径 ${index} 保留其它请求头`);
      eq(directHeaders.get("authorization"), "Bearer target-secret", `直连路径 ${index} 保留目标认证头`);
      eq(directOptions.timeoutMs, 1000, `直连路径 ${index} 保留 timeoutMs`);
      eq(directOptions.method, "POST", `直连路径 ${index} 保留方法`);
      eq(directOptions.body, "once-only", `直连路径 ${index} 保留请求体`);
    }
    ok(headers.has("proxy-authorization"), "调用方 Headers 在所有直连路径后仍未修改");
    ok(calls.every((call) => !call.options.signal.aborted), "超时使用独立 signal，未中止调用方");
    const reason = new Error("caller stopped");
    caller.abort(reason);
    ok(calls.every((call) => call.options.signal.aborted && call.options.signal.reason === reason), "所有直连路径保留调用方 signal 联动");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log(`proxy-http: ${checks} checks passed`);
