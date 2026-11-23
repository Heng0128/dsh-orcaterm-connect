/**
 * 经代理发上游 HTTP(S) 请求：CONNECT 隧道 + node:tls 握手，产出 WHATWG Response。
 *
 * 背景：本机网络常走 fake-ip DNS + 系统代理（Clash/mihomo 等），Node 内置 fetch
 * 不认识系统代理、直连必挂（DNS 解析到 198.18.0.x 的假 IP）。插件的所有上游
 * 请求（chat / token 续期 / cgi）在配置了代理时改走这里的实现。
 *
 * 零依赖：net + tls + stream 手工实现。支持：
 *   - https：CONNECT 隧道 + TLS（SNI），请求体为字符串/Buffer；
 *   - http：绝对形请求（GET http://host/path 直接发给代理）；
 *   - 响应体三种框架：chunked / content-length / 读到关闭；
 *   - AbortSignal 中止；timeoutMs 整体超时；localhost 目标自动绕过代理。
 *
 * 关键细节：CONNECT 头用拉模式（socket.read()）解析，多出来的字节（可能已到
 * 的 TLS ServerHello）留在 socket 内部缓冲里，交给 tls.connect({ socket })
 * 无缝接手——不能先开 flowing 模式把字节吃进自己的 buffer，否则 TLS 握手就废了。
 */
import net from "node:net";
import tls from "node:tls";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { platform } from "node:os";

const REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const PROXY_DETECT_TTL_MS = 60_000;

/** 目标是否应绕过代理（本机地址：CDP 调试端口等绝不许走代理）。 */
export function shouldBypassProxy(url) {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" || h.endsWith(".local");
  } catch {
    return false;
  }
}

/** 归一化代理地址：缺省补 http://，空串原样返回。 */
export function normalizeProxyUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  return `http://${s}`;
}

// ---------------- 系统代理探测（WinINET），结果缓存 60s ----------------

let sysProxyCache = { at: 0, value: null };

/** 读 Windows 注册表 WinINET 的 ProxyEnable / ProxyServer；失败返回空串。 */
function regQueryInternetSettings() {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      const child = spawn("reg.exe", ["query", REG_KEY], { windowsHide: true, timeout: 5000 });
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
      });
      child.on("error", () => finish(""));
      child.on("close", () => finish(out));
    } catch {
      finish("");
    }
  });
}

/** 解析 reg.exe query 输出里的 WinINET 代理设置；供测试与 auto 模式共用。 */
export function parseWindowsProxy(regOutput) {
  const enable = String(regOutput).match(/ProxyEnable\s+REG_DWORD\s+(0x)?([0-9a-f]+)/i)?.[2];
  const server = String(regOutput).match(/ProxyServer\s+REG_SZ\s+(.+?)\s*(?:\r?\n|$)/i)?.[1]?.trim();
  if (enable && parseInt(enable, enable.startsWith("0x") || enable.startsWith("0X") ? 16 : 10) === 1 && server) {
    return normalizeProxyUrl(server);
  }
  return "";
}

/**
 * 探测系统代理（auto 模式用）。
 *   Windows：WinINET 注册表（ProxyEnable=1 且 ProxyServer 非空）；
 *   其他平台：HTTPS_PROXY / https_proxy 环境变量。
 * 返回代理 URL；没有则 ""。缓存 60 秒。
 */
export async function detectSystemProxy() {
  const now = Date.now();
  if (sysProxyCache.value !== null && now - sysProxyCache.at < PROXY_DETECT_TTL_MS) {
    return sysProxyCache.value;
  }
  let value;
  if (platform() === "win32") {
    value = parseWindowsProxy(await regQueryInternetSettings());
  } else {
    value = normalizeProxyUrl(process.env.https_proxy || process.env.HTTPS_PROXY || "");
  }
  sysProxyCache = { at: now, value };
  return value;
}

// ---------------- 响应体框架 ----------------

/** 响应体基础流：write(chunk) 喂数据，end() 结束；body 完成即可结束 readable 侧。 */
class BodyReadable extends Readable {
  constructor() {
    super();
    this._eof = false;
  }

  _read() {}

  write(chunk) {
    if (this._eof) return;
    this.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  end() {
    if (this._eof) return;
    this._eof = true;
    this.push(null);
  }
}

/** chunked 解码流。 */
export class Unchunker extends BodyReadable {
  constructor() {
    super();
    this._buf = Buffer.alloc(0);
    this._size = -1; // 当前 chunk 剩余字节；-1 表示要先解析 size 行
    this._terminated = false;
  }

  write(chunk) {
    if (this._eof) return;
    this._buf = Buffer.concat([this._buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    const out = [];
    while (true) {
      if (this._size < 0) {
        // 需要解析 size 行
        const idx = this._buf.indexOf("\r\n");
        if (idx === -1) break;
        const line = this._buf.slice(0, idx).toString("latin1");
        const m = line.match(/^([0-9a-fA-F]+)(?:;[^\r\n]*)?$/);
        if (!m) {
          this.destroy(new Error(`非法 chunk 行: "${line}"`));
          return;
        }
        this._size = parseInt(m[1], 16);
        this._buf = this._buf.slice(idx + 2);
        if (this._size === 0) {
          this._terminated = true; // 结束 chunk；trailer 忽略
          break;
        }
        continue;
      }
      if (this._size === 0) {
        // 上一块数据读完：吃掉 chunk 数据后的 CRLF，回到解析 size 行
        if (this._buf.length < 2) break;
        this._buf = this._buf.slice(2);
        this._size = -1;
        continue;
      }
      if (this._buf.length === 0) break; // 等数据
      const n = Math.min(this._size, this._buf.length);
      out.push(this._buf.slice(0, n));
      this._buf = this._buf.slice(n);
      this._size -= n;
      // _size 到 0 后，下一轮循环消费 CRLF
    }
    if (out.length > 0) this.push(Buffer.concat(out));
    if (this._terminated) this.end(); // body 完成即结束 readable 侧（连接可能 keep-alive）
  }

  /** 连接关闭兜底：SSE 常在无 0 结束块时直接断连，此时按完成处理（已产出内容不丢）。 */
  end() {
    super.end();
  }
}

/** 取前 N 字节的流（content-length 框架）。 */
export class TakeN extends BodyReadable {
  constructor(n) {
    super();
    this._left = n;
  }

  write(chunk) {
    if (this._left <= 0) return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const n = Math.min(this._left, b.length);
    if (n > 0) this.push(b.subarray(0, n));
    this._left -= n;
    if (this._left === 0) this.end(); // body 完成即结束（连接可能还活着）
  }

  end() {
    if (this._left > 0) {
      this.destroy(new Error(`响应体少于 content-length（还差 ${this._left} 字节）`));
      return;
    }
    super.end();
  }
}

function parseHead(headText) {
  const lines = String(headText).split("\r\n");
  const m = lines[0].match(/^HTTP\/1\.\d (\d{3})(?: (.+))?$/);
  const status = m ? Number(m[1]) : 0;
  const statusText = m?.[2] ?? "";
  const headers = {};
  for (let i = 1; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(":");
    if (idx <= 0) continue;
    const k = lines[i].slice(0, idx).trim().toLowerCase();
    const v = lines[i].slice(idx + 1).trim();
    headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
  }
  return { status, statusText, headers };
}

/** 根据响应头选定 body 流框架，并把 rest（head 与 body 同帧到达的剩余字节）先喂进去。 */
function buildBodyStream(rawStream, rest, head) {
  const noBody = head.status === 204 || head.status === 304 || head.status < 200;
  let final;
  if (noBody) {
    try { rawStream.destroy(); } catch { /* 忽略 */ }
    return null;
  } else if (String(head.headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
    final = new Unchunker();
  } else if (head.headers["content-length"] != null) {
    final = new TakeN(Number(head.headers["content-length"]));
  } else {
    // 无框架：依赖连接关闭（请求头带 Connection: close），原始字节直通
    final = new BodyReadable();
  }

  if (rest && rest.length > 0) final.write(rest);
  rawStream.on("data", (d) => {
    try { final.write(d); } catch { /* 已销毁 */ }
  });
  const onDone = () => {
    try { final.end(); } catch { /* 已销毁 */ }
  };
  rawStream.on("end", onDone);
  rawStream.on("close", onDone);
  rawStream.on("error", (e) => {
    try { final.destroy(e); } catch { /* 忽略 */ }
  });
  const cleanup = () => { try { rawStream.destroy(); } catch { /* 忽略 */ } };
  final.on("close", cleanup);
  return final;
}

// ---------------- 核心：经代理的一次请求 ----------------

function normalizeHeaders(h) {
  if (h instanceof Headers) return [...h.entries()];
  if (h && typeof h === "object") {
    return Object.entries(h).filter(([, v]) => v != null && v !== "");
  }
  return [];
}

function sendRequest(stream, target, method, headers, body, absoluteForm, resolve, fail) {
  const lines = [`${method} ${absoluteForm ? target.href : target.pathname + target.search} HTTP/1.1`];
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  if (!lower.host) lines.push(`host: ${target.host}`);
  if (body != null && lower["content-length"] == null) {
    lines.push(`content-length: ${Buffer.byteLength(body)}`);
  }
  if (lower.connection == null) lines.push("connection: close");
  lines.push("proxy-connection: close");
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "host" || k.toLowerCase() === "connection" || k.toLowerCase() === "proxy-connection") continue;
    lines.push(`${k}: ${v}`);
  }
  const headText = lines.join("\r\n") + "\r\n\r\n";

  let headBuf = "";
  let headDone = false;
  stream.on("data", (d) => {
    if (headDone) return; // body 帧由 buildBodyStream 接管
    headBuf += d.toString("latin1");
    const idx = headBuf.indexOf("\r\n\r\n");
    if (idx === -1) return;
    const headText2 = headBuf.slice(0, idx);
    const rest = Buffer.from(headBuf.slice(idx + 4), "latin1");
    const parsed = parseHead(headText2);
    // 1xx 中间响应（100-continue）：剩余字节继续累积，等最终响应头。
    if (parsed.status >= 100 && parsed.status < 200) {
      headBuf = rest.toString("latin1");
      return;
    }
    headBuf = "";
    headDone = true; // 本 handler 之后只空转（headDone 短路），body 交给 buildBodyStream
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(parsed.headers)) respHeaders.append(k, v);
    const bodyStream = buildBodyStream(stream, rest, parsed);
    try {
      const res = new Response(bodyStream == null ? null : Readable.toWeb(bodyStream), {
        status: parsed.status || 200,
        statusText: parsed.statusText,
        headers: respHeaders,
      });
      resolve(res);
    } catch (error) {
      fail(error);
    }
  });
  stream.on("error", (e) => fail(e));
  stream.on("close", () => {
    if (!headDone) fail(new Error("连接在响应头前关闭"));
  });

  stream.write(headText);
  if (body != null) stream.write(Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
}

/**
 * 创建经代理的 fetch（API 与 WHATWG fetch 的子集兼容：url + {method, headers, body, signal}）。
 *
 * @param {string} proxyUrl 代理地址，如 "http://127.0.0.1:7897"。
 * @returns {(url: string|URL, options?: object) => Promise<Response>}
 */
export function createProxyFetch(proxyUrl) {
  const p = new URL(normalizeProxyUrl(proxyUrl) || "http://127.0.0.1:7897");
  const proxyHost = p.hostname;
  const proxyPort = p.port ? Number(p.port) : 80;

  return function proxyFetch(input, options = {}) {
    const target = new URL(input);
    if (shouldBypassProxy(target.href)) return fetch(input, options);
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      return Promise.reject(new Error(`proxy fetch 不支持协议 ${target.protocol}`));
    }
    const useTls = target.protocol === "https:";
    const method = String(options.method || "GET").toUpperCase();
    const headers = normalizeHeaders(options.headers);
    const body = options.body != null ? options.body : null;
    const signal = options.signal;
    const timeoutMs = Number(options.timeoutMs);

    return new Promise((resolve, reject) => {
      let settled = false;
      let sock = null;
      let timer = null;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(new Error(`代理请求超时（${Math.round(timeoutMs / 1000)}s）`));
        }, timeoutMs);
      }

      const fail = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { sock?.destroy(); } catch { /* 忽略 */ }
        reject(error instanceof Error ? error : new Error(String(error)));
      };

      const onAbort = () => {
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        fail(error);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const t0dbg = Date.now();
      const dbg = (...a) => {
        if (process.env.ORCATERM_PROXY_DEBUG) console.error("[proxy-fetch]", Date.now() - t0dbg, "ms", ...a);
      };

      sock = net.connect(proxyPort, proxyHost);
      dbg("connect to", proxyHost, proxyPort);
      sock.once("error", (e) => fail(e));

      sock.on("connect", () => {
        if (!useTls) {
          dbg("connect ok (http)");
          sendRequest(sock, target, method, Object.fromEntries(headers), body, true, (r) => { if (timer) clearTimeout(timer); resolve(r); }, fail);
          return;
        }

        // CONNECT 隧道。目标必须带显式端口：mihomo/Clash 按 domain+port 匹配规则，
        // 省略端口的 CONNECT（如 "CONNECT orcaterm.com"）会落进兜底 DIRECT，
        // 在 fake-ip 环境里直连必挂。
        const connectTarget = `${target.hostname}:${target.port || (useTls ? 443 : 80)}`;
        sock.write(`CONNECT ${connectTarget} HTTP/1.1\r\nhost: ${connectTarget}\r\nproxy-connection: keep-alive\r\n\r\n`);
        dbg("CONNECT sent to", connectTarget);

        // 逐字节拉取，只消费到 CONNECT 头的结尾（\r\n\r\n）为止。多出来的字节
        // （同段到达的 TLS ServerHello）必须留在 socket 内部缓冲里交给 TLS 层——
        // 一旦用 sock.read()（不限量）把整段读走再丢掉，握手就废了。
        let head = "";
        const onReadable = () => {
          if (settled) return;
          let byte;
          while ((byte = sock.read(1)) !== null) {
            head += String.fromCharCode(byte[0]);
            if (head.length >= 4 && head.slice(-4) === "\r\n\r\n") {
              const statusLine = head.split("\r\n")[0];
              head = "";
              sock.removeListener("readable", onReadable);
              dbg("CONNECT head:", statusLine);
              if (!/HTTP\/1\.\d\s2\d\d/.test(statusLine)) {
                fail(new Error(`代理 CONNECT 被拒绝：${statusLine}`));
                return;
              }
              // 升级到 TLS。已读走的部分只有 CONNECT 头；后续字节仍在 socket 缓冲，
              // tls.connect({ socket }) 会接手。
              const tlsSock = tls.connect({
                socket: sock,
                servername: target.hostname,
              });
              tlsSock.once("error", (e) => {
                dbg("tls error:", e.message, "authorized=", e.code);
                fail(e);
              });
              tlsSock.once("secureConnect", () => {
                dbg("tls secureConnect proto=", tlsSock.protocol);
                if (settled) return;
                sendRequest(
                  tlsSock, target, method, Object.fromEntries(headers), body, false,
                  (r) => { if (timer) clearTimeout(timer); resolve(r); },
                  fail,
                );
              });
              return;
            }
          }
        };
        sock.on("readable", onReadable);
      });
    });
  };
}

/** 测试辅助：重置系统代理缓存。 */
export function _resetProxyCache() {
  sysProxyCache = { at: 0, value: null };
}

// ---------------- 代理通道可用性（auto/显式代理失败时自动降级直连用） ----------------

/** 通道级错误的特征：代理本身连不上 / CONNECT 被拒 / 隧道中途断了。
 *  这类错误值得降级直连；HTTP 层失败（Response 已返回）与用户中止不算。 */
const PROXY_TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EPIPE",
  "EPROTO",
]);

/** 判断一次代理请求的错误是否属于「代理通道本身不可用」——值得降级直连。 */
export function isProxyTransportError(error) {
  if (!error || error.name === "AbortError") return false;
  if (PROXY_TRANSPORT_CODES.has(String(error.code || ""))) return true;
  const msg = String(error.message || "");
  return /代理 CONNECT 被拒绝|连接在响应头前关闭|wrong version number|self[- ]signed|certificate|handshake/i.test(msg);
}

/** 把网络错误（含 undici 包一层的 "fetch failed" / AggregateError）压成人读一句话。 */
export function describeNetError(error) {
  let root = error;
  if (root?.cause && /fetch failed/i.test(String(root?.message ?? ""))) root = root.cause;
  if (Array.isArray(root?.errors) && root.errors.length > 0 && (root.errors[0]?.message || root.errors[0]?.code)) {
    root = root.errors[0];
  }
  const msg = String(root?.message ?? "").trim();
  const code = String(root?.code ?? "");
  if (code && msg && !msg.includes(code)) return `${msg}（${code}）`;
  return msg || code || "网络错误";
}

/** TCP 探测代理端口是否可达（面板诊断用；连不上时返回拒绝原因）。 */
export function probeProxy(proxyUrl, { timeoutMs = 1500 } = {}) {
  let p;
  try {
    p = new URL(normalizeProxyUrl(proxyUrl));
  } catch {
    return Promise.resolve({ ok: false, error: "代理地址非法" });
  }
  const host = p.hostname || "127.0.0.1";
  const port = p.port ? Number(p.port) : 80;
  return new Promise((resolve) => {
    let sock = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { sock?.destroy(); } catch { /* 忽略 */ }
      resolve(result);
    };
    sock = net.connect(port, host);
    const timer = setTimeout(() => finish({ ok: false, error: `timeout（${Math.round(Number(timeoutMs) / 1000)}s）` }), Number(timeoutMs) || 1500);
    sock.once("connect", () => { clearTimeout(timer); finish({ ok: true, error: null }); });
    sock.once("error", (e) => { clearTimeout(timer); finish({ ok: false, error: describeNetError(e) }); });
  });
}
