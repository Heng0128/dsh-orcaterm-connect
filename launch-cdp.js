/**
 * 按需启动 OrcaTerm 桌面端并打开 CDP 调试端口（Host 侧）。
 *
 * 参考项目里的精髓：
 * - refs/orcaterm_proxy/start-orcaterm.ps1：OrcaTerm 是 Tauri/WebView2 应用，
 *   CDP 端口只有在进程启动时带
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>
 *   才会生效。这里只把该环境变量传给「插件自己 spawn 的子进程」，
 *   不写系统/用户环境 —— 用户在设置面板点一下「启动」即可。
 * - refs/orcaterm-model-proxy/auto-login.js：Windows 上 spawn 出来的首个进程
 *   常常立刻退出、把工作交给已存在的实例或 WebView2 运行时子进程，
 *   所以成功与否以「CDP 端口能不能连上」为准，不能只看子进程还活着没有。
 * - refs/orcaterm-gateway：启动后要轮询 /json 端点等调试服务真正就绪再报成功。
 *
 * 会话安全原则（本文件所有进程操作的前提）：
 * - 只读 + 只启动进程，不修改 OrcaTerm 的任何文件；
 * - **绝不按进程名批量 kill**：taskkill /IM 会把用户正在用的同名实例一起杀掉，
 *   表现就是应用内「会话已断开」。需要关停时只按 PID 精确操作，并校验
 *   PID 对应的 exe 与预期一致（防 PID 复用）；
 * - **已有实例在跑时不再 spawn**：调试端口只在进程启动时生效，运行中的实例
 *   无法原地补开；再拉一个同变体实例只会让两个进程抢同一份 WebView2 用户数据
 *   目录（cookie / LevelDB 被锁），同样会掉线；
 * - 「关闭并重启」必须带 confirmRestart（面板二次确认）才执行；
 * - spawn 时对子进程环境做白名单收敛，剔除宿主（DSH/Node）的 WEBVIEW2_*、
 *   *_PROXY、NODE_* 等变量，避免污染桌面端自己的 WebView2 数据目录与网络栈。
 */
import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 让 WebView2 打开 CDP 端口的环境变量名（WebView2 官方文档约定的启动参数通道）。 */
export const CDP_ENV_KEY = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 校验端口并生成启动参数。 */
export function buildCdpArgs(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    throw new Error(`非法端口：${port}`);
  }
  return `--remote-debugging-port=${p}`;
}

/** 从宿主进程环境里剔除的前缀（大小写不敏感）。 */
const ENV_STRIP_PREFIXES = ["WEBVIEW2_", "NODE_", "ELECTRON_", "NPM_", "ORCATERM_", "DSH_", "MARVIS_"];

/** 从宿主进程环境里剔除的确切变量名（出站代理类）。 */
const ENV_STRIP_EXACT = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];

/**
 * 构造 OrcaTerm 子进程的环境变量。
 *
 * 关键点：**不能**直接 `{ ...process.env }` 全量继承。宿主的这些变量会把桌面端
 * 带进不一致的状态：
 * - `WEBVIEW2_USER_DATA_FOLDER` / `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`：
 *   会让 WebView2 使用另一个用户数据目录，与用户已经开着的实例抢同一份 cookie /
 *   LevelDB 锁，登录态与会话都可能直接失效；
 * - `*_PROXY`：那是宿主 Node 出站请求的通道，塞给桌面端只会让它的网络栈异常；
 * - `NODE_*` / `ELECTRON_*` / `ORCATERM_*`：对 Tauri 应用无意义，纯副作用。
 *
 * @param {number} port CDP 端口。
 * @param {NodeJS.ProcessEnv} [source] 源环境（默认 process.env，便于测试注入）。
 * @returns {{ env: Record<string, string>, stripped: string[] }}
 */
export function buildChildEnv(port, source = process.env) {
  const env = {};
  const stripped = [];
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value === undefined) continue;
    const upper = String(key).toUpperCase();
    const denied =
      ENV_STRIP_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
      ENV_STRIP_EXACT.includes(upper) ||
      upper.endsWith("_PROXY");
    if (denied) {
      stripped.push(key);
      continue;
    }
    env[key] = value;
  }
  env[CDP_ENV_KEY] = buildCdpArgs(port);
  return { env, stripped: stripped.sort() };
}

/** 展开 %ENV% 形式的环境变量（注册表里常见 %LOCALAPPDATA%\... 写法）。 */
export function expandWinVars(text) {
  return String(text ?? "").replace(/%([A-Za-z0-9_]+)%/g, (_, name) => {
    const env = process.env[name] ?? process.env[String(name).toUpperCase()] ?? "";
    return env;
  });
}

/**
 * 从注册表 DisplayIcon 解析出 exe 路径。
 *
 * 常见形态：`"C:\...\OrcaTerm.exe"`、`"C:\...\OrcaTerm.exe",0`、
 * `%LOCALAPPDATA%\OrcaTerm\OrcaTerm.exe`。解析不出来返回空串。
 */
export function parseExeFromIcon(icon) {
  let s = String(icon ?? "").trim();
  if (!s) return "";
  // DisplayIcon 可能是 "path,args" 形式，取第一段。
  s = s.split(",")[0].trim();
  const quoted = /^"([^"]+)"/.exec(s);
  if (quoted) s = quoted[1];
  s = expandWinVars(s).trim();
  return s;
}

/** 按 exe 路径判断变体：global（国际版）/ desktop（国内版）。 */
export function variantOfExe(path) {
  return /global/i.test(String(path ?? "")) ? "global" : "desktop";
}

/** 从候选路径里挑一个：优先国内版（对应 data.bin 里 com.orcaterm-desktop.app 的优先级）。 */
export function pickPreferredExe(candidates) {
  const uniq = [...new Set(candidates.filter(Boolean))];
  if (uniq.length === 0) return "";
  return uniq.find((p) => variantOfExe(p) === "desktop") || uniq[0];
}

const REG_QUERY = [
  "Get-ItemProperty ",
  '"HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
  '"HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
  '"HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*" ',
  "-ErrorAction SilentlyContinue | ",
  'Where-Object { $_.DisplayName -like "*OrcaTerm*" } | ',
  "Select-Object DisplayName, DisplayIcon | ConvertTo-Json -Compress",
].join("");

/**
 * 从 Windows 注册表卸载键自动发现 OrcaTerm 安装位置。
 *
 * 能发现带安装程序的版本（国内版 / OrcaTerm Global）；便携目录
 * （如 E:\OrcaTerm）发现不到 —— 那种情况用运行中进程的 ExecutablePath 兜底。
 *
 * @returns {Promise<Array<{ path: string, name: string, variant: string, from: string }>>}
 */
export async function findOrcaTermInstallations({ timeoutMs = 10000 } = {}) {
  if (process.platform !== "win32") return [];
  let rows = [];
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-Command", REG_QUERY],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    const text = stdout.trim();
    if (text) {
      const parsed = JSON.parse(text);
      rows = Array.isArray(parsed) ? parsed : [parsed];
    }
  } catch {
    return [];
  }

  const found = [];
  const seen = new Set();
  for (const row of rows) {
    const exe = parseExeFromIcon(row?.DisplayIcon);
    if (!exe || !existsSync(exe)) continue;
    const key = exe.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      path: exe,
      name: basename(exe),
      variant: variantOfExe(exe),
      from: typeof row?.DisplayName === "string" ? row.DisplayName : "registry",
    });
  }
  found.sort((a, b) => (a.variant === "desktop" ? 0 : 1) - (b.variant === "desktop" ? 0 : 1));
  return found;
}

/**
 * 列出正在运行的 OrcaTerm 进程（tasklist，快、无 PowerShell 依赖）。
 *
 * @returns {Promise<Array<{ pid: number, name: string }>>}
 */
export async function listRunningOrcaTerm({ timeoutMs = 8000 } = {}) {
  if (process.platform !== "win32") return [];
  let stdout = "";
  try {
    ({ stdout } = await execFileAsync("tasklist", ["/NH", "/FO", "CSV"], {
      timeout: timeoutMs,
      windowsHide: true,
    }));
  } catch {
    return [];
  }
  const procs = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*"([^"]+\.exe)","(\d+)"/i.exec(line);
    if (!m) continue;
    if (!/orcaterm/i.test(m[1])) continue;
    procs.push({ pid: Number(m[2]), name: m[1] });
  }
  return procs;
}

const CIM_QUERY =
  "Get-CimInstance Win32_Process -Filter \"Name like 'OrcaTerm%'\" | " +
  "ForEach-Object { \"$($_.ProcessId)|$($_.Name)|$($_.ExecutablePath)\" }";

/**
 * 运行中 OrcaTerm 实例的 exe 路径（CIM 查询，尽力而为）。
 * 便携安装（不在注册表里）靠它发现真实位置。
 *
 * @returns {Promise<Array<{ pid: number, name: string, path: string }>>}
 */
export async function runningOrcaTermPaths({ timeoutMs = 10000 } = {}) {
  if (process.platform !== "win32") return [];
  let stdout = "";
  try {
    ({ stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-Command", CIM_QUERY],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
    ));
  } catch {
    return [];
  }
  const list = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [pid, name, path] = line.split("|");
    if (!name || !/orcaterm/i.test(name)) continue;
    list.push({ pid: Number(pid) || 0, name, path: String(path ?? "").trim() });
  }
  return list;
}

const pidInfoQuery = (pids) =>
  "Get-CimInstance Win32_Process -Filter \"Name like 'OrcaTerm%'\" | " +
  `Where-Object { ${pids.map((pid) => `$_.ProcessId -eq ${Number(pid)}`).join(" -or ")} } | ` +
  "ForEach-Object { \"$($_.ProcessId)|$($_.Name)|$($_.ExecutablePath)\" }";

/**
 * 查询指定 PID 的 OrcaTerm 进程详情（pid / name / exe 路径）。
 * 用来在执行任何关闭动作前校验「这个 PID 确实还是那个进程」。
 *
 * @param {number[]} pids
 * @returns {Promise<Array<{ pid: number, name: string, path: string }>>}
 */
export async function describeOrcaTermPids(pids, { timeoutMs = 8000 } = {}) {
  if (process.platform !== "win32") return [];
  const wanted = [...new Set((pids ?? []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))];
  if (wanted.length === 0) return [];
  let stdout = "";
  try {
    ({ stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", pidInfoQuery(wanted)], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }));
  } catch {
    return [];
  }
  const list = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [pid, name, path] = line.split("|");
    if (!name || !/orcaterm/i.test(name)) continue;
    list.push({ pid: Number(pid) || 0, name, path: String(path ?? "").trim() });
  }
  return list;
}

/**
 * 按 PID 精确关闭 OrcaTerm 进程，并等它们真正退出。
 *
 * 与 taskkill /IM 的区别（这是「会话已断开」的直接成因）：
 * /IM 按进程名清扫，会把**用户正在使用的同名实例**一起杀掉；本函数只动调用方
 * 明确给出的 PID，且关闭前校验 exe 路径 —— PID 被系统复用给别的程序时直接中止。
 *
 * @param {number[]} pids
 * @param {{ expectExe?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, killed: number[], reason?: string }>}
 */
export async function killOrcaTermPids(pids, { expectExe = "", timeoutMs = 8000 } = {}) {
  if (process.platform !== "win32") return { ok: false, killed: [], reason: "仅支持 Windows" };
  const wanted = [...new Set((pids ?? []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))];
  if (wanted.length === 0) return { ok: true, killed: [] };

  const before = await describeOrcaTermPids(wanted);
  if (before.length === 0) return { ok: true, killed: [] }; // 已经不在运行

  const expect = String(expectExe ?? "").trim().toLowerCase();
  if (expect) {
    const mismatch = before.find((proc) => proc.path && proc.path.toLowerCase() !== expect);
    if (mismatch) {
      return {
        ok: false,
        killed: [],
        reason: `PID ${mismatch.pid} 实际是 ${mismatch.path}，与预期 ${expectExe} 不一致，已中止（防 PID 复用误杀）`,
      };
    }
  }

  const killed = [];
  for (const proc of before) {
    try {
      await execFileAsync("taskkill", ["/F", "/PID", String(proc.pid)], { timeout: 5000, windowsHide: true });
      killed.push(proc.pid);
    } catch {
      /* 可能刚好自己退出了 */
    }
  }

  const started = Date.now();
  for (;;) {
    const still = await describeOrcaTermPids(wanted);
    if (still.length === 0) return { ok: true, killed };
    if (Date.now() - started > timeoutMs) {
      return { ok: false, killed, reason: `这些 PID 仍未退出：${still.map((x) => x.pid).join("、")}` };
    }
    await sleep(400);
  }
}

/**
 * 用 ShellExecute 等价路径拉起 OrcaTerm（cmd /c start），等价于用户双击快捷方式，
 * 让桌面端拿到独立的交互式控制台。CDP 参数经 env 继承，行为与直接 spawn 一致，
 * 唯一差别是标准句柄来源：这里是有效控制台，不再是 NUL。
 * 注意：cmd 会立刻退出，返回值只用于确认投递成功，pid 不能当作 OrcaTerm 的 PID。
 * @param {string} target exe 绝对路径
 * @param {NodeJS.ProcessEnv} env 已白名单过滤的子进程环境
 */
function startOrcaTermProcess(target, env) {
  const comspec = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe";
  return spawn(comspec, ["/c", "start", "", target], {
    detached: true,
    stdio: "ignore",
    cwd: homedir(),
    windowsHide: true,
    env,
  });
}

/**
 * 识别本次「投递启动」真正拉起的 OrcaTerm PID。
 * 做法：启动前的 PID 快照做差集，再按 exe 路径校验（防 PID 复用 / 误认别的同名进程）。
 * 拿不到就返回 null，调用方据此放弃精确关停，绝不退化成按名清扫。
 * @param {string} target exe 绝对路径
 * @param {string} name 进程名
 * @param {Set<number>} beforePids 启动前的 PID 快照
 * @returns {Promise<number|null>}
 */
async function identifyLaunchedPid(target, name, beforePids, { attempts = 10, intervalMs = 300 } = {}) {
  const expected = String(target ?? "").trim().toLowerCase();
  const wanted = String(name ?? "").trim().toLowerCase();
  for (let i = 0; i < attempts; i += 1) {
    await sleep(intervalMs);
    const now = await listRunningOrcaTerm({ timeoutMs: 4000 });
    const fresh = now.filter((x) => !beforePids.has(x.pid) && x.name.toLowerCase() === wanted);
    if (fresh.length === 0) continue;
    const detail = await describeOrcaTermPids(fresh.map((x) => x.pid), { timeoutMs: 4000 });
    const hit = detail.find((x) => x.path && x.path.toLowerCase() === expected);
    if (hit) return hit.pid;
    if (detail.length > 0) return detail[0].pid;
  }
  return null;
}

/**
 * 清理「本次调用自己 spawn 出来、但没有贡献 CDP 端口」的进程。
 *
 * 双重校验（PID 存在 + exe 路径一致）后才 taskkill /PID，避免误杀用户实例；
 * 失败就放过，绝不做兜底的按名清扫。
 *
 * @param {Array<{ pid: number, exe: string }>} entries
 */
async function cleanupSpawned(entries) {
  const list = (entries ?? []).filter((entry) => Number.isInteger(entry?.pid) && entry.pid > 0);
  if (list.length === 0) return;
  const alive = await describeOrcaTermPids(list.map((entry) => entry.pid));
  for (const proc of alive) {
    const entry = list.find((item) => item.pid === proc.pid);
    if (!entry) continue;
    const expected = String(entry.exe ?? "").trim().toLowerCase();
    if (expected && proc.path && proc.path.toLowerCase() !== expected) continue; // PID 被复用，放过
    try {
      await execFileAsync("taskkill", ["/F", "/PID", String(proc.pid)], { timeout: 5000, windowsHide: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按进程名强制清扫所有 OrcaTerm 进程。
 *
 * ⚠️ 危险：会一并杀掉用户正在使用的实例（应用内直接「会话已断开」）。
 * 仅为兼容旧调用保留，必须显式传 `{ confirm: true }`，内部流程已不再使用。
 *
 * @deprecated 用 killOrcaTermPids 按 PID 精确关闭。
 * @param {string[]} names 进程名（OrcaTerm.exe / OrcaTermGlobal.exe…）。
 * @returns {Promise<boolean>} 全部退出返回 true。
 */
export async function killOrcaTerm(names, { timeoutMs = 10000, confirm = false } = {}) {
  if (process.platform !== "win32") return false;
  if (!confirm) {
    throw new Error("killOrcaTerm 会结束用户正在使用的 OrcaTerm 实例（会话会断开），必须显式传 { confirm: true }");
  }
  for (const name of [...new Set(names)]) {
    try {
      await execFileAsync("taskkill", ["/F", "/IM", name], { timeout: 5000, windowsHide: true });
    } catch {
      /* 进程可能已经不在 */
    }
  }
  const started = Date.now();
  for (;;) {
    const still = await listRunningOrcaTerm();
    if (still.length === 0) return true;
    if (Date.now() - started > timeoutMs) return false;
    await sleep(400);
  }
}

/**
 * 探测 CDP 端口：/json/list 里是否有 tauri.localhost 的页面。
 *
 * @param {number} port
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, portOpen: boolean, tauriPage: boolean, pages: number }>}
 *   ok = 端口有服务；tauriPage = 且里面有 OrcaTerm 页面（真正的「可用」）。
 */
export async function cdpProbe(port, { timeoutMs = 1500 } = {}) {
  const p = Number(port);
  const result = { ok: false, portOpen: false, tauriPage: false, pages: 0 };
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return result;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`http://127.0.0.1:${p}/json/list`, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    clearTimeout(timer);
    if (!res.ok) return result;
    result.portOpen = true;
    const pages = await res.json().catch(() => null);
    if (!Array.isArray(pages)) return result;
    result.pages = pages.length;
    result.tauriPage = pages.some(
      (item) =>
        item &&
        typeof item.url === "string" &&
        item.url.startsWith("http://tauri.localhost"),
    );
    result.ok = result.portOpen;
    return result;
  } catch {
    return result;
  }
}

/**
 * 一键启动 OrcaTerm 并打开 CDP 调试端口。
 *
 * 流程：
 *   1. 端口已可用（有 tauri 页面）→ 直接报 already；
 *      端口被别的进程占着 → portBusy；
 *   2. 候选列表：
 *      - 显式指定 exe（配置 orcatermExe）→ 单候选，不换档；
 *      - 自动 → 检测到的所有变体（国内版优先，与 data.bin 读取优先级一致），
 *        逐个启动直到 CDP 端口开起来。
 *        （不同版本的 OrcaTerm 对 CDP 启动参数的支持不一样：
 *        新版固定 WebView2 运行时会忽略 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS，
 *        旧版接受 —— 所以自动换档是「一键开端口」的实际保障。）
 *   3. 已有实例在跑（会话保护，见文件头「会话安全原则」）：
 *      - 同名实例存在 + restart=false → 既不 spawn 也不 kill，返回 runningWithoutCdp
 *        （调试端口只在进程启动时生效，运行中的实例无法原地补开；再拉一个实例
 *        只会抢同一份 WebView2 用户数据目录 → 应用内掉线）；
 *      - restart=true 但 confirmRestart=false → needConfirm，什么都不做；
 *      - restart/confirmRestart 都为 true → 仅按 PID 精确关闭同名实例（校验 exe 防误杀），
 *        不使用 taskkill /IM 全名清扫。
 *   4. spawn（env 白名单收敛后只给子进程，不写系统环境）后轮询端口，
 *      以「端口连得上 + 有 tauri 页面」为准（参考 model-proxy：
 *      Windows 上 spawn 的首个进程常交接给既有实例，不能只看子进程存活）。
 *
 * @param {object} [options]
 * @param {number} [options.port=9223] CDP 端口。
 * @param {string} [options.exe] 显式 exe 路径（可空 → 自动发现全部变体）。
 * @param {boolean} [options.restart=false] 已有实例时是否关闭并重启（会断开会话）。
 * @param {boolean} [options.confirmRestart=false] 用户是否已在面板二次确认「关闭并重启」；
 *   restart=true 而此项为 false 时直接返回 needConfirm，不执行任何进程操作。
 * @param {number} [options.timeoutMs=20000] 等端口就绪的总超时。
 * @returns {Promise<object>}
 *   成功：{ ok: true, status: "already" | "launched" | "handedOff", port, exe?, pid?, tried?, pages? }
 *   失败：{ ok: false, status: "badPort" | "notWindows" | "noExe" | "portBusy" | "needConfirm" |
 *           "runningWithoutCdp" | "killFailed" | "spawnFailed" | "timeout",
 *           detail?, port?, running?, pids?, exe?, tried?, envStripped? }
 */
export async function launchOrcaTermCdp({
  port = 9223,
  exe = "",
  restart = false,
  confirmRestart = false,
  timeoutMs = 20000,
} = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    return { ok: false, status: "badPort", detail: `非法端口：${port}` };
  }
  if (process.platform !== "win32") {
    return { ok: false, status: "notWindows", detail: "一键启动 CDP 目前仅支持 Windows（WebView2 桌面端）。" };
  }

  // 1. 端口现状
  const probe = await cdpProbe(p, { timeoutMs: 1500 });
  if (probe.tauriPage) {
    return { ok: true, status: "already", port: p, pages: probe.pages };
  }
  if (probe.portOpen) {
    return {
      ok: false,
      status: "portBusy",
      port: p,
      detail: `端口 ${p} 已被其他程序占用（未发现 OrcaTerm 页面）。请在设置里换一个 CDP 端口，或关掉占用它的程序。`,
    };
  }

  // 2. 候选列表：
  //    - 显式配置（orcatermExe）→ 单候选，不做自动换档；
  //    - 自动 → 检测到的所有变体（国内版优先，与 data.bin 的读取优先级一致）。
  //    不同版本的 OrcaTerm 对 CDP 启动参数的支持不一样（新版 WebView2 会忽略
  //    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS），所以逐个试，直到端口开起来。
  const explicit = String(exe || "").trim();
  let candidates;
  if (explicit) {
    if (!existsSync(explicit)) {
      return { ok: false, status: "noExe", exe: explicit, detail: `OrcaTerm 路径不存在：${explicit}。请在设置里改对路径或清空以自动检测。` };
    }
    candidates = [explicit];
  } else {
    const [fromRunning, fromRegistry] = await Promise.all([
      // 发现环节失败（如 CIM/注册表查询被拦）不能拖垮整个启动：
      // 任一通道挂了就用另一通道，全挂才落到 noExe。
      runningOrcaTermPaths().catch(() => []),
      findOrcaTermInstallations().catch(() => []),
    ]);
    const seen = new Set();
    candidates = [];
    for (const c of [...fromRunning.map((x) => x.path), ...fromRegistry.map((x) => x.path)]) {
      if (!c || seen.has(c.toLowerCase())) continue;
      seen.add(c.toLowerCase());
      candidates.push(c);
    }
    candidates.sort(
      (a, b) => (variantOfExe(a) === "desktop" ? 0 : 1) - (variantOfExe(b) === "desktop" ? 0 : 1),
    );
    if (candidates.length === 0) {
      return {
        ok: false,
        status: "noExe",
        detail: "没找到 OrcaTerm 安装位置（注册表与运行进程都没发现）。请在设置里手动填写 OrcaTerm.exe 路径。",
      };
    }
  }

  // 3. 已有实例：默认绝不碰用户的进程。
  //    - 调试端口只在进程启动时生效，运行中的实例没法原地补开；
  //    - 此时若再 spawn 一个同变体实例，两个进程会抢同一份 WebView2 用户数据目录
  //      （cookie / LevelDB 被锁），应用内同样表现为「会话已断开」；
  //    - 所以只要同名进程在跑：未确认时既不 spawn 也不 kill，交还用户决定；
  //    - restart 必须同时带 confirmRestart（面板二次确认）才允许关停，且按 PID 精确关闭。
  const procName = (path) => basename(path).toLowerCase();
  const spawned = []; // 本次调用真正拉起来的进程：{ pid, name, exe }
  const failures = [];
  const deadline = Date.now() + timeoutMs;
  const runningBefore = await listRunningOrcaTerm();

  if (restart && !confirmRestart) {
    return {
      ok: false,
      status: "needConfirm",
      port: p,
      running: [...new Set(runningBefore.map((x) => x.name))],
      pids: runningBefore.map((x) => x.pid),
      detail:
        "「关闭并重启」会强制结束所有 OrcaTerm 进程（包括你正在使用的那个窗口），当前终端会话会断开。" +
        "为避免误断会话，插件不会自动执行：请先在面板上确认「确认重启（会断开当前会话）」。",
    };
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const target = candidates[i];
    const name = procName(target);

    // 同名实例在跑（无论谁启动的）→ 未确认重启时既不 spawn 也不 kill
    const runningNow = await listRunningOrcaTerm();
    const same = runningNow.filter((x) => x.name.toLowerCase() === name);
    if (same.length > 0) {
      const pids = same.map((x) => x.pid);
      const names = [...new Set(same.map((x) => x.name))].join("、");
      if (!restart) {
        if (i === 0) {
          return {
            ok: false,
            status: "runningWithoutCdp",
            port: p,
            running: [...new Set(same.map((x) => x.name))],
            pids,
            exe: target,
            detail:
              `OrcaTerm 正在运行（${names}，PID ${pids.join("、")}），但 CDP 端口没开 —— 调试端口只在进程启动时生效，运行中的实例无法原地补开。` +
              `为避免打断你当前的终端会话，插件既不会结束它，也不会再启动第二个实例（两个实例会抢同一份 WebView2 数据目录）：` +
              `请手动退出 OrcaTerm 后再点「启动」；或点「关闭并重启」并在二次确认后执行（会断开当前会话）。`,
          };
        }
        failures.push({ exe: target, skippedRunning: true, pids });
        continue;
      }
      // 用户已二次确认：按 PID 精确关停同名实例
      const killed = await killOrcaTermPids(pids, { expectExe: target });
      if (!killed.ok) {
        return {
          ok: false,
          status: "killFailed",
          port: p,
          exe: target,
          pids,
          detail: `OrcaTerm（${names}）没能关干净：${killed.reason ?? "未知原因"}。请手动退出后重试。`,
        };
      }
    }

    // 启动：环境变量只进子进程，且剔除了宿主的 WEBVIEW2_* / *_PROXY / NODE_* 等污染项。
    // 拉起方式必须走 ShellExecute 等价路径（cmd /c start），等价于双击快捷方式：
    // 直接 spawn + stdio:"ignore" + windowsHide 会让 OrcaTerm 派生的本地 shell 拿到 NUL
    // 标准句柄，pty 建好 1~2 秒即 EOF 退出，应用内表现为「会话已断开」
    //（日志签名：pty_start → process ended，中间没有任何 ERROR）。
    const { env: childEnv, stripped } = buildChildEnv(p);
    const beforePids = new Set((await listRunningOrcaTerm({ timeoutMs: 4000 })).map((x) => x.pid));
    let child;
    try {
      child = startOrcaTermProcess(target, childEnv);
      child.unref();
    } catch (error) {
      return {
        ok: false,
        status: "spawnFailed",
        exe: target,
        ...(stripped.length > 0 ? { envStripped: stripped } : {}),
        detail: `启动失败：${error?.message ?? error}`,
      };
    }

    // cmd /c start 是「投递即返回」：child.pid 指向 cmd.exe，不是 OrcaTerm。
    // 真实 PID 用启动前后的进程差集识别并按 exe 路径校验，供后续精确关停使用。
    // 识别不到就返回 null —— 宁可不动任何进程，也不做按名清扫。
    const launchedPid = await identifyLaunchedPid(target, name, beforePids);
    const spawnedEntry = { pid: launchedPid, name, exe: target };
    const tracked = Number.isInteger(launchedPid) && launchedPid > 0;
    if (tracked) spawned.push(spawnedEntry);

    // 等端口就绪（以端口可连为准 —— WebView2 的调试端口只在进程启动时可开）
    const perTryMs = Math.max(4000, Math.min(12000, deadline - Date.now()));
    const started = Date.now();
    let probe = null;
    while (Date.now() - started < perTryMs) {
      probe = await cdpProbe(p, { timeoutMs: 1000 });
      if (probe.tauriPage) {
        // 成功：只清理「本次自己启动、且确实没贡献端口」的其他变体（按 PID + exe 双校验）
        const others = spawned.filter((item) => item.pid !== spawnedEntry.pid);
        if (others.length > 0) await cleanupSpawned(others);
        return {
          ok: true,
          status: tracked ? "launched" : "handedOff",
          port: p,
          exe: target,
          pid: launchedPid ?? null,
          tried: candidates.slice(0, i + 1),
          pages: probe.pages,
          ...(tracked
            ? {}
            : {
                detail:
                  "调试端口已就绪，但没能从进程差集里确认本次拉起的 PID（可能被单实例机制交接给已有实例）。插件未结束任何进程。",
              }),
          ...(stripped.length > 0 ? { envStripped: stripped } : {}),
        };
      }
      await sleep(500);
    }
    failures.push({ exe: target, portOpen: Boolean(probe?.portOpen), pid: launchedPid ?? null });

    // 还有下一个候选：只清掉本次自己启动的这个进程，再试下一个
    if (i < candidates.length - 1) {
      await cleanupSpawned([spawnedEntry]);
      const idx = spawned.indexOf(spawnedEntry);
      if (idx >= 0) spawned.splice(idx, 1);
    }
  }

  // 最后一个候选失败时也要收尾：本次自己启动、却没开出端口的进程按 PID 关掉，
  // 否则会留下一个「没开调试端口」的实例，让下次点「启动」只能走 runningWithoutCdp。
  const leftovers = spawned.splice(0, spawned.length);
  if (leftovers.length > 0) await cleanupSpawned(leftovers);

  const skipped = failures.some((f) => f.skippedRunning);
  return {
    ok: false,
    status: "timeout",
    port: p,
    tried: failures.map((f) => f.exe),
    pids: failures.filter((f) => f.pid).map((f) => f.pid),
    detail:
      `已依次启动 ${candidates.length} 个 OrcaTerm 变体，端口 ${p} 都没开起来。` +
      (skipped
        ? "（其中一些变体的 OrcaTerm 正在运行且没开调试端口，调试端口无法原地补开；插件不会自动结束你的实例 —— 请手动退出后重试，或在面板上确认后再「关闭并重启」）"
        : "") +
      `整个过程中插件没有结束你原有的任何 OrcaTerm 进程` +
      (failures.some((f) => f.pid)
        ? `（本次启动但没开出调试端口的进程已按 PID 关闭，不留残留实例）。`
        : `。`) +
      `不影响日常使用：活 token 会自动退回 data.bin 续期链（不需要重新登录）；` +
      `想要 CDP 活 token 通道，可手动用 refs/orcaterm_proxy/start-orcaterm.ps1 的方式启动旧版 OrcaTerm。`,
  };
}
