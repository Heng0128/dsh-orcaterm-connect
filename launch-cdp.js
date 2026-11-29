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
 * - 自动流程**绝不按进程名批量 kill**：taskkill /IM 会把用户正在用的同名实例
 *   一起杀掉，表现就是应用内「会话已断开」；
 * - 启动必须经 `cmd /c start "" "<exe>"`：直接 spawn（detached + stdio:"ignore"）
 *   拉起的进程没有可用的控制台，OrcaTerm 内的本地终端用 ConPTY 起 pty 时会立刻
 *   失败，界面表现为「您的会话已断开」；`start` 会像双击图标那样给它一个独立控制台；
 * - 本次拉起的归属：`cmd` 外壳的 child.pid 是 cmd 自己（毫秒级退出），因此改用
 *   「启动前后 PID 差集 + exe 路径 + CIM CreationDate」三重校验认定真实进程，
 *   只对认定归属的 PID 调 killOrcaTermPids 精确关停；无法证明所有权的进程一律放过；
 * - **已有实例在跑时不再 spawn**：调试端口只在进程启动时生效，运行中的实例
 *   无法原地补开；再拉一个同变体实例只会让两个进程抢同一份 WebView2 用户数据
 *   目录（cookie / LevelDB 被锁），同样会掉线；
 * - 「关闭并重启」必须带 confirmRestart（面板二次确认）才执行；
 * - 启动调用串行化，避免并发请求在「检查已有实例 → spawn → 清理」之间穿插；
 * - 子进程环境使用明确白名单，保留 Windows/WebView2 运行所需变量，但不继承
 *   宿主里的云/AI 凭证、代理、NODE_* 或会污染 WebView2 用户数据目录的变量。
 */
import { spawn, execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, win32 } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 让 WebView2 打开 CDP 端口的环境变量名（WebView2 官方文档约定的启动参数通道）。 */
export const CDP_ENV_KEY = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 非法/非正预算归一为 1ms，避免无预算继续执行进程操作。 */
function normalizeTimeoutMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.ceil(ms)) : 1;
}

/** 校验端口并生成启动参数。 */
export function buildCdpArgs(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    throw new Error(`非法端口：${port}`);
  }
  return `--remote-debugging-port=${p}`;
}

/**
 * 子进程环境白名单（Windows 环境变量名大小写不敏感，统一输出大写）。
 *
 * 只保留系统目录、用户/安装目录、基础处理器信息和 WebView2 运行时定位所需变量。
 * 尤其不继承 WEBVIEW2_USER_DATA_FOLDER / WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS：
 * 前者会让桌面端抢用另一份 cookie/LevelDB，后者由本插件按端口重写。
 * 云/AI API key、代理、NODE_*、DSH_* 等变量均因不在白名单而自动剔除。
 */
const CHILD_ENV_ALLOWLIST = new Set([
  "ALLUSERSPROFILE",
  "APPDATA",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432",
  "COMSPEC",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATHEXT",
  "PATH",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PUBLIC",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
  "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
  "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
]);

/**
 * 构造 OrcaTerm 子进程的环境变量。
 *
 * 采用明确白名单，而不是「继承后删几个前缀」：未知变量默认不传给桌面端，
 * 避免把宿主的云/AI API key 等凭证泄露给子进程。CDP 参数最后统一注入。
 *
 * @param {number} port CDP 端口。
 * @param {NodeJS.ProcessEnv} [source] 源环境（默认 process.env，便于测试注入）。
 * @returns {{ env: Record<string, string>, stripped: string[] }}
 */
export function buildChildEnv(port, source = process.env) {
  const cdpArgs = buildCdpArgs(port);
  const env = {};
  const stripped = [];
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value === undefined) continue;
    const upper = String(key).toUpperCase();
    if (!CHILD_ENV_ALLOWLIST.has(upper)) {
      stripped.push(key);
      continue;
    }
    env[upper] = String(value);
  }
  env[CDP_ENV_KEY] = cdpArgs;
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
    if (!exe) continue;
    let canonical;
    try {
      canonical = validateOrcaTermTarget(exe);
    } catch {
      continue; // 注册表里的 UNC/device/reparse/非 exe 路径不进入候选，也不做 stat
    }
    const key = canonical.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      path: canonical,
      name: basename(canonical),
      variant: variantOfExe(canonical),
      from: typeof row?.DisplayName === "string" ? row.DisplayName : "registry",
    });
  }
  found.sort((a, b) => (a.variant === "desktop" ? 0 : 1) - (b.variant === "desktop" ? 0 : 1));
  return found;
}

// /NH /FO CSV 的完整输出固定为 name,pid,session,process,memory 五列。
// 非严格兼容路径仍接受旧的两列注入输出；严格路径只接受完整五列。
const TASKLIST_ROW = /^\s*"([^"]+)","(\d+)"(?:,"(?:[^"]|"")*","(?:[^"]|"")*","(?:[^"]|"")*")?\s*$/;
const TASKLIST_ROW_STRICT = /^\s*"([^"]+)","(\d+)","(?:[^"]|"")*","(?:[^"]|"")*","(?:[^"]|"")*"\s*$/;

async function queryTasklistProcesses({ timeoutMs = 8000, throwOnError = false, execFileImpl = execFileAsync } = {}) {
  if (process.platform !== "win32") return [];
  let stdout = "";
  let stderr = "";
  try {
    ({ stdout, stderr } = await execFileImpl("tasklist", ["/NH", "/FO", "CSV"], {
      timeout: timeoutMs,
      windowsHide: true,
    }));
  } catch (error) {
    if (throwOnError) throw error;
    return [];
  }
  if (throwOnError && String(stderr ?? "").trim()) {
    throw new Error(`tasklist 返回异常输出：${String(stderr).trim()}`);
  }

  const procs = [];
  const rowPattern = throwOnError ? TASKLIST_ROW_STRICT : TASKLIST_ROW;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = rowPattern.exec(line);
    if (!m) {
      if (throwOnError) {
        throw new Error("tasklist 输出为空或格式异常，无法确认 OrcaTerm 进程状态");
      }
      continue;
    }
    procs.push({ pid: Number(m[2]), name: m[1] });
  }
  if (throwOnError && procs.length === 0) {
    throw new Error("tasklist 输出为空或格式异常，无法确认 OrcaTerm 进程状态");
  }
  return procs;
}

/**
 * 列出正在运行的 OrcaTerm 进程（tasklist，快、无 PowerShell 依赖）。
 *
 * @param {{ timeoutMs?: number, throwOnError?: boolean, execFileImpl?: Function }} [options]
 * @param {boolean} [options.throwOnError=false] 查询失败时抛错；默认保持尽力而为的兼容行为。
 * @param {Function} [options.execFileImpl] 可注入的执行器，默认使用系统 tasklist。
 * @returns {Promise<Array<{ pid: number, name: string }>>}
 */
export async function listRunningOrcaTerm(options = {}) {
  const procs = await queryTasklistProcesses(options);
  return procs.filter((proc) => /orcaterm/i.test(proc.name) && /\.exe$/i.test(proc.name));
}

/** 用 tasklist 的全量合法输出核对指定 PID；PID 即使已复用给别的程序也按仍存在处理。 */
async function listTasklistPids(pids, { timeoutMs = 8000, throwOnError = false, execFileImpl = execFileAsync } = {}) {
  const wanted = new Set(pids);
  const procs = await queryTasklistProcesses({ timeoutMs, throwOnError, execFileImpl });
  return procs.filter((proc) => wanted.has(proc.pid));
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
  "ForEach-Object { \"$($_.ProcessId)|$($_.Name)|$($_.ExecutablePath)|$($_.CreationDate.ToUniversalTime().ToString('o'))\" }";

/**
 * 查询指定 PID 的 OrcaTerm 进程详情（pid / name / exe 路径 / 稳定创建时间）。
 * 用来在执行任何关闭动作前校验「这个 PID 确实还是那个进程」。
 *
 * 空输出只表示这次 CIM 查询没有返回行，不能单独证明进程已退出；调用方必须另行复核。
 * 非严格模式继续兼容旧的三列输出；严格模式要求四列且 CreationDate 非空。
 *
 * @param {number[]} pids
 * @param {{ timeoutMs?: number, throwOnError?: boolean, execFileImpl?: Function }} [options]
 * @returns {Promise<Array<{ pid: number, name: string, path: string, createdAt: string }>>}
 */
export async function describeOrcaTermPids(pids, { timeoutMs = 8000, throwOnError = false, execFileImpl = execFileAsync } = {}) {
  if (process.platform !== "win32") return [];
  const wanted = [...new Set((pids ?? []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))];
  if (wanted.length === 0) return [];
  const wantedSet = new Set(wanted);
  let stdout = "";
  let stderr = "";
  try {
    ({ stdout, stderr } = await execFileImpl("powershell.exe", ["-NoProfile", "-Command", pidInfoQuery(wanted)], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }));
  } catch (error) {
    if (throwOnError) throw error;
    return [];
  }
  if (throwOnError && String(stderr ?? "").trim()) {
    throw new Error(`CIM 查询返回异常输出：${String(stderr).trim()}`);
  }

  const list = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("|");
    const pid = Number(parts[0]);
    const name = String(parts[1] ?? "").trim();
    const path = String(parts[2] ?? "").trim();
    const createdAt = String(parts[3] ?? "").trim();
    const validColumns = parts.length === 3 || (parts.length === 4 && Boolean(createdAt));
    if (
      !validColumns ||
      (throwOnError && parts.length !== 4) ||
      !/^\d+$/.test(String(parts[0]).trim()) ||
      !wantedSet.has(pid) ||
      !/orcaterm/i.test(name)
    ) {
      if (throwOnError) {
        throw new Error("CIM 查询输出格式异常，无法确认目标 PID 的进程状态");
      }
      continue;
    }
    list.push({ pid, name, path, createdAt });
  }
  return list;
}

/**
 * 按 PID 精确关闭 OrcaTerm 进程，并等它们真正退出。
 *
 * 与 taskkill /IM 的区别（这是「会话已断开」的直接成因）：
 * /IM 按进程名清扫，会把**用户正在使用的同名实例**一起杀掉；本函数只动调用方
 * 明确给出的 PID。首次快照和每次 taskkill 前都严格复核 exe 路径与 CIM CreationDate，
 * PID 被复用或创建时间变化时直接中止。
 *
 * Stop 命令的空输出不是退出证明；只有严格的 tasklist 五列 CSV 复核确认目标 PID
 * 均不存在，才把 PID 放入 killed。停止/复核失败或 PID 仍存在都会明确返回失败。
 * PID 查询与 taskkill 之间仍存在操作系统调度窗口；要句柄级彻底消除该窗口，需要
 * 能绑定原生进程句柄的实现，本模块不引入平台不兼容依赖。
 *
 * @param {number[]} pids
 * @param {{ expectExe?: string, timeoutMs?: number, describeProcesses?: typeof describeOrcaTermPids, execFileImpl?: Function }} [options]
 * @returns {Promise<{ ok: boolean, killed: number[], reason?: string }>}
 */
export async function killOrcaTermPids(pids, {
  expectExe = "",
  timeoutMs = 8000,
  describeProcesses = describeOrcaTermPids,
  execFileImpl = execFileAsync,
} = {}) {
  if (process.platform !== "win32") return { ok: false, killed: [], reason: "仅支持 Windows" };
  const wanted = [...new Set((pids ?? []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))];
  if (wanted.length === 0) return { ok: true, killed: [] };

  const deadline = Date.now() + normalizeTimeoutMs(timeoutMs);
  const remaining = () => Math.max(0, deadline - Date.now());
  const queryTimeout = () => Math.max(1, remaining());
  const pathKey = (value) => {
    const path = String(value ?? "").trim();
    return path ? win32.normalize(path).toLowerCase() : "";
  };
  const expect = pathKey(expectExe);
  const identityError = (proc, initial = null) => {
    if (!proc) return "CIM 未返回目标 PID";
    if (!/orcaterm.*\.exe$/i.test(proc.name)) return `PID ${proc.pid} 的名称不是 OrcaTerm.exe`;
    if (!proc.createdAt) return `PID ${proc.pid} 缺少稳定创建时间（CIM CreationDate）`;
    if (initial && proc.createdAt !== initial.createdAt) {
      return `PID ${proc.pid} 的创建时间已变化（首次 ${initial.createdAt}，当前 ${proc.createdAt}）`;
    }
    if (initial && pathKey(proc.path) !== pathKey(initial.path)) {
      return `PID ${proc.pid} 的 exe 路径已变化（首次 ${initial.path}，当前 ${proc.path}）`;
    }
    if (expect && (!proc.path || pathKey(proc.path) !== expect)) {
      return `PID ${proc.pid} 无法确认 exe 为 ${expectExe}${proc.path ? `（实际 ${proc.path}）` : ""}`;
    }
    return "";
  };
  const confirmExited = async (targets) => {
    const unique = [...new Set(targets)];
    if (unique.length === 0) return { killed: [], still: [], error: null };
    if (remaining() <= 0) {
      return { killed: [], still: unique, error: new Error("关闭预算已耗尽，无法严格复核 PID 是否退出") };
    }
    try {
      const still = await listTasklistPids(unique, {
        throwOnError: true,
        timeoutMs: queryTimeout(),
        execFileImpl,
      });
      return {
        killed: unique.filter((pid) => !still.some((proc) => proc.pid === pid)),
        still,
        error: null,
      };
    } catch (error) {
      return { killed: [], still: unique, error };
    }
  };
  const failAfterStops = async (targets, reason) => {
    const verification = await confirmExited(targets);
    const verificationDetail = verification.error
      ? `严格复核也失败：${verification.error?.message ?? verification.error}`
      : verification.still.length > 0
        ? `严格复核确认 PID ${verification.still.map((proc) => proc.pid).join("、")} 仍存在`
        : "严格复核确认目标 PID 已退出";
    return {
      ok: false,
      killed: verification.killed,
      reason: `${reason}；${verificationDetail}`,
    };
  };

  if (remaining() <= 0) return { ok: false, killed: [], reason: "关闭预算已耗尽，已中止关闭" };
  let before;
  try {
    before = await describeProcesses(wanted, { throwOnError: true, timeoutMs: queryTimeout() });
  } catch (error) {
    return { ok: false, killed: [], reason: `无法确认目标进程状态，已中止关闭：${error?.message ?? error}` };
  }
  if (remaining() <= 0) return { ok: false, killed: [], reason: "关闭预算已耗尽，已中止关闭" };

  const beforeByPid = new Map();
  for (const proc of before) {
    if (!wanted.includes(proc.pid)) {
      return { ok: false, killed: [], reason: `CIM 返回了未请求的 PID ${proc.pid}，已中止关闭` };
    }
    if (beforeByPid.has(proc.pid)) {
      return { ok: false, killed: [], reason: `CIM 重复返回 PID ${proc.pid}，已中止关闭` };
    }
    const mismatch = identityError(proc);
    if (mismatch) return { ok: false, killed: [], reason: `${mismatch}，已中止（防 PID 复用误杀）` };
    beforeByPid.set(proc.pid, proc);
  }

  const missing = wanted.filter((pid) => !beforeByPid.has(pid));
  if (missing.length > 0) {
    if (remaining() <= 0) return { ok: false, killed: [], reason: "关闭预算已耗尽，已中止关闭" };
    // CIM 空/部分输出不能单独证明退出；对缺失 PID 用严格 tasklist 独立确认。
    try {
      const still = await listTasklistPids(missing, {
        throwOnError: true,
        timeoutMs: queryTimeout(),
        execFileImpl,
      });
      if (still.length > 0) {
        return {
          ok: false,
          killed: [],
          reason: `CIM 未返回目标进程，但 tasklist 仍发现 PID ${still.map((x) => x.pid).join("、")}，已中止关闭`,
        };
      }
    } catch (error) {
      return { ok: false, killed: [], reason: `无法确认目标进程是否已退出，已中止关闭：${error?.message ?? error}` };
    }
    if (before.length === 0) return { ok: true, killed: [] };
  }

  const stopIssued = [];
  for (const initial of before) {
    if (remaining() <= 0) {
      return failAfterStops(stopIssued, `关闭 PID ${initial.pid} 前预算已耗尽`);
    }
    let current;
    try {
      // 每个 PID 都在 taskkill 前重新严格查询，不能沿用批量首次快照。
      current = await describeProcesses([initial.pid], { throwOnError: true, timeoutMs: queryTimeout() });
    } catch (error) {
      return failAfterStops(
        stopIssued,
        `停止前无法确认 PID ${initial.pid} 身份：${error?.message ?? error}`,
      );
    }
    if (remaining() <= 0) {
      return failAfterStops(stopIssued, `停止 PID ${initial.pid} 前预算已耗尽`);
    }
    const matches = current.filter((proc) => proc.pid === initial.pid);
    const mismatch = matches.length === 1
      ? identityError(matches[0], initial)
      : `PID ${initial.pid} CIM 未返回目标 PID`;
    if (mismatch) {
      return failAfterStops(stopIssued, `${mismatch}，已中止（防 PID 复用误杀）`);
    }
    if (remaining() <= 0) {
      return failAfterStops(stopIssued, `停止 PID ${initial.pid} 前预算已耗尽`);
    }

    let stopError = null;
    try {
      const { stderr } = await execFileImpl("taskkill", ["/F", "/PID", String(initial.pid)], {
        timeout: Math.min(5000, queryTimeout()),
        windowsHide: true,
      });
      if (String(stderr ?? "").trim()) throw new Error(String(stderr).trim());
    } catch (error) {
      stopError = error;
    }
    stopIssued.push(initial.pid);
    if (stopError) {
      // 停止命令失败也必须复核；killed 只包含严格确认已退出的 PID。
      const verification = await confirmExited(stopIssued);
      const verificationDetail = verification.error
        ? `严格复核也失败：${verification.error?.message ?? verification.error}`
        : verification.still.length > 0
          ? `严格复核确认 PID ${verification.still.map((proc) => proc.pid).join("、")} 仍存在`
          : "严格复核确认目标 PID 已退出";
      return {
        ok: false,
        killed: verification.killed,
        reason: `停止 PID ${initial.pid} 失败：${stopError?.message ?? stopError}；${verificationDetail}`,
      };
    }
  }

  for (;;) {
    if (remaining() <= 0) {
      const verification = await confirmExited(wanted);
      return {
        ok: false,
        killed: verification.killed,
        reason: verification.error?.message ?? `关闭预算已耗尽，这些 PID 仍未退出：${verification.still.map((proc) => proc.pid).join("、")}`,
      };
    }
    let still;
    try {
      // 不复用 Stop/CIM 的空输出：tasklist 必须返回完整五列，再按原始目标 PID 核对。
      still = await listTasklistPids(wanted, { throwOnError: true, timeoutMs: queryTimeout(), execFileImpl });
    } catch (error) {
      return { ok: false, killed: [], reason: `关闭后无法确认进程是否退出：${error?.message ?? error}` };
    }
    const killed = wanted.filter((pid) => !still.some((proc) => proc.pid === pid));
    if (still.length === 0) return { ok: true, killed };
    if (remaining() <= 0) {
      return { ok: false, killed, reason: `这些 PID 仍未退出：${still.map((x) => x.pid).join("、")}` };
    }
    await sleep(Math.min(400, remaining()));
    if (remaining() <= 0) {
      return { ok: false, killed, reason: `这些 PID 仍未退出：${still.map((x) => x.pid).join("、")}` };
    }
  }
}

/** 本地盘符绝对路径；刻意排除 UNC、\\?\、\\.\、\??\、\Device\ 等命名空间。 */
const LOCAL_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/**
 * 启动前校验 exe：只接受本地盘符的 canonical 绝对 .exe，且 realpath 后仍是普通文件。
 *
 * 返回 realpath 结果供 spawn 使用，避免 spawn 原始链接路径时被替换指向别处；
 * 原始路径与 canonical 路径不一致（符号链接、junction、短名等）时直接拒绝。
 */
export function validateOrcaTermTarget(target) {
  const value = String(target ?? "").trim();
  if (!LOCAL_DRIVE_ABSOLUTE.test(value)) {
    throw new Error("OrcaTerm 路径必须是本地盘符的绝对路径（拒绝 UNC/device 路径）");
  }
  if (win32.extname(value).toLowerCase() !== ".exe") {
    throw new Error("OrcaTerm 目标必须是 .exe 文件");
  }

  let canonical;
  try {
    canonical = realpathSync.native(value);
  } catch {
    throw new Error("OrcaTerm 路径不存在或不可访问");
  }
  if (!LOCAL_DRIVE_ABSOLUTE.test(canonical) || win32.extname(canonical).toLowerCase() !== ".exe") {
    throw new Error("OrcaTerm realpath 结果不是本地盘符的绝对 .exe");
  }
  if (canonical.toLowerCase() !== win32.normalize(value).toLowerCase()) {
    throw new Error("OrcaTerm 路径不是 canonical 路径（不接受符号链接、junction 或 reparse 路径）");
  }

  let stat;
  try {
    stat = lstatSync(canonical);
  } catch {
    throw new Error("OrcaTerm 路径不存在或不可访问");
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("OrcaTerm 路径不是普通文件");
  return canonical;
}

/** 解析 cmd.exe：优先 COMSPEC，回落到 %SystemRoot%\System32\cmd.exe。 */
function resolveComspec() {
  const fromEnv = String(process.env.COMSPEC ?? "").trim();
  if (fromEnv && !fromEnv.includes("\0") && win32.extname(fromEnv).toLowerCase() === ".exe") return fromEnv;
  const root = String(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows").trim() || "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

/**
 * 生成「用独立控制台启动 OrcaTerm」的 spawn 计划（纯函数，便于单测断言）。
 *
 * 为什么绕一层 cmd：
 * - 直接 spawn（detached + stdio:"ignore"）拉起的进程没有可用的控制台，OrcaTerm
 *   内的本地终端用 ConPTY 起 pty 时会立刻失败，界面报「您的会话已断开」；
 * - `cmd /c start "" "<exe>"` 让系统为 OrcaTerm 新建独立控制台，效果等同于用户
 *   双击图标，pty 才能稳定存活。
 *
 * 安全边界：
 * - 目标先经 canonical / 本地盘符 / .exe / lstat 校验，并整段加双引号作为字面量传入，
 *   路径里的空格、&、括号不会被 cmd 当成分隔符；
 * - windowsVerbatimArguments 让参数按这里拼好的原样交给 cmd，不做二次加引号或转义；
 * - CDP 参数依旧只经 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 环境变量注入，不拼命令行；
 * - 不设置 detached：`start` 自己就会创建新控制台，cmd 外壳执行完即退出。
 *
 * @param {string} target OrcaTerm.exe 绝对路径
 * @returns {{ file: string, args: string[], options: Record<string, unknown> }}
 */
export function buildOrcaTermStartPlan(target) {
  const canonical = validateOrcaTermTarget(target);
  return {
    file: resolveComspec(),
    // /d：跳过注册表 AutoRun 脚本；/c：执行完即退出。
    // 第 4 个参数是 start 的窗口标题（必须显式给空串），第 5 个是目标程序。
    args: ["/d", "/c", "start", '""', `"${canonical}"`],
    options: {
      stdio: "ignore",
      cwd: homedir(),
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  };
}

/**
 * 经 `cmd /c start` 在独立控制台启动 OrcaTerm。
 *
 * 返回的 ChildProcess 是 **cmd 外壳**，毫秒级就会退出；本次拉起的真实 OrcaTerm
 * 进程不能用 shell.pid 认定，必须用启动前后的进程差集另行识别
 * （见 findNewOrcaTermProcesses）。CDP 参数只经 env 传入。
 *
 * realpath/lstat 校验与 spawn 在同一同步调用内完成，spawn 使用 canonical 路径。
 *
 * @param {string} target exe 绝对路径
 * @param {NodeJS.ProcessEnv} env 已白名单过滤的子进程环境
 */
export function startOrcaTermProcess(target, env) {
  const plan = buildOrcaTermStartPlan(target);
  return spawn(plan.file, plan.args, { ...plan.options, env });
}

/** exe 路径归一化，用于判断「是不是同一个可执行文件」。 */
function normalizeExeKey(value) {
  const raw = String(value ?? "").trim();
  return raw ? win32.normalize(raw).toLowerCase() : "";
}

/** 全量 OrcaTerm 进程快照查询（含稳定创建时间，用于防止 PID 复用）。 */
const ALL_ORCA_PROCS_QUERY =
  "Get-CimInstance Win32_Process -Filter \"Name like 'OrcaTerm%'\" | " +
  "ForEach-Object { \"$($_.ProcessId)|$($_.Name)|$($_.ExecutablePath)|$($_.CreationDate.ToUniversalTime().ToString('o'))\" }";

/**
 * 采集当前所有 OrcaTerm 进程快照（pid / name / exe / CreationDate）。
 *
 * 用于「启动前/启动后」做差集，是认定「本次拉起的是哪个进程」的依据。
 * 严格模式（throwOnError）下：查询失败、stderr 有内容、任何一行格式异常、
 * 缺少 CreationDate 都视为失败 —— 宁可放弃启动/清理，也不猜 PID。
 *
 * @param {{ timeoutMs?: number, throwOnError?: boolean, execFileImpl?: Function }} [options]
 * @returns {Promise<Array<{ pid: number, name: string, path: string, createdAt: string }>>}
 */
export async function snapshotOrcaTermProcesses({
  timeoutMs = 8000,
  throwOnError = false,
  execFileImpl = execFileAsync,
} = {}) {
  if (process.platform !== "win32") return [];
  let stdout = "";
  let stderr = "";
  try {
    ({ stdout, stderr } = await execFileImpl(
      "powershell.exe",
      ["-NoProfile", "-Command", ALL_ORCA_PROCS_QUERY],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
    ));
  } catch (error) {
    if (throwOnError) throw error;
    return [];
  }
  if (throwOnError && String(stderr ?? "").trim()) {
    throw new Error(`CIM 查询返回异常输出：${String(stderr).trim()}`);
  }

  const list = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("|");
    const pidRaw = String(parts[0] ?? "").trim();
    const name = String(parts[1] ?? "").trim();
    const path = String(parts[2] ?? "").trim();
    const createdAt = String(parts[3] ?? "").trim();
    const valid = parts.length === 4
      && /^\d+$/.test(pidRaw)
      && Number(pidRaw) > 0
      && /orcaterm.*\.exe$/i.test(name)
      && Boolean(createdAt);
    if (!valid) {
      if (throwOnError) throw new Error(`CIM 查询输出格式异常，无法确认 OrcaTerm 进程快照：${line.trim()}`);
      continue;
    }
    list.push({ pid: Number(pidRaw), name, path, createdAt });
  }
  return list;
}

/**
 * 用「启动前后快照差集」找出本次拉起的 OrcaTerm 进程。
 *
 * 认定条件（缺一不可）：启动前不存在、名称是 OrcaTerm*.exe、有稳定 CreationDate、
 * exe 路径与本次启动的目标完全一致（双校验）。exe 无法确认时一律不认领，
 * 因为「认错」比「认不到」危险得多 —— 认错会导致误关别人的进程。
 *
 * @param {{
 *   before?: Array<{ pid: number }>,
 *   expectExe?: string,
 *   snapshotImpl?: typeof snapshotOrcaTermProcesses,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<{ ok: boolean, matched: Array<{ pid: number, name: string, path: string, createdAt: string }>, error: unknown }>}
 */
export async function findNewOrcaTermProcesses({
  before = [],
  expectExe = "",
  snapshotImpl = snapshotOrcaTermProcesses,
  timeoutMs = 8000,
} = {}) {
  const beforePids = new Set();
  for (const item of before ?? []) {
    const pid = Number(typeof item === "object" && item !== null ? item.pid : item);
    if (Number.isInteger(pid) && pid > 0) beforePids.add(pid);
  }
  const expectKey = normalizeExeKey(expectExe);
  let after;
  try {
    after = await snapshotImpl({ throwOnError: true, timeoutMs: Math.max(1, timeoutMs) });
  } catch (error) {
    return { ok: false, matched: [], error: error ?? new Error("进程快照查询失败") };
  }
  const matched = [];
  for (const proc of after ?? []) {
    const pid = Number(proc?.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (beforePids.has(pid)) continue;
    if (!/orcaterm.*\.exe$/i.test(String(proc.name ?? ""))) continue;
    if (!proc.createdAt) continue;
    if (expectKey && normalizeExeKey(proc.path) !== expectKey) continue;
    matched.push({ pid, name: proc.name, path: proc.path, createdAt: proc.createdAt });
  }
  return { ok: true, matched, error: null };
}

/**
 * 清理绑定在 ChildProcess 句柄上的进程（保留给直接 spawn 的调用方）。
 *
 * 注意：启动流程已改为 `cmd /c start`，shell 句柄是毫秒级退出的 cmd 而非 OrcaTerm，
 * 因此启动/关停链路不再走这里，改由 findNewOrcaTermProcesses + killOrcaTermPids 处理。
 *
 * 只使用 spawn 返回的 ChildProcess 对象/进程句柄；条目里即使带有 PID，也绝不把
 * PID 当作所有权证明，更不反查 PID 后 taskkill。进程已退出、kill 失败或等待超时
 * 都直接放过，避免 PID 复用或并发同名实例被误杀。
 *
 * @param {Array<{ child: import("node:child_process").ChildProcess, pid?: number, exe?: string }>} entries
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ stopped: number, total: number }>}
 */
export async function cleanupSpawned(entries, { timeoutMs = 5000 } = {}) {
  const children = [...new Set(
    (entries ?? [])
      .map((entry) => entry?.child)
      .filter((child) => child && Number.isInteger(child.pid) && child.pid > 0 && typeof child.kill === "function"),
  )];
  let stopped = 0;
  for (const child of children) {
    if (await stopChild(child, timeoutMs)) stopped += 1;
  }
  return { stopped, total: children.length };
}

/** 等待直接 spawn 的启动/错误事件；超时也保留 child 句柄供调用方清理。 */
function waitForChildSpawn(child, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("spawn", onSpawn);
      child.removeListener("error", onError);
      resolve(error);
    };
    const onSpawn = () => finish(null);
    const onError = (error) => finish(error);
    child.once("spawn", onSpawn);
    child.once("error", onError);
    timer = setTimeout(() => {
      const error = new Error("等待子进程启动事件超时");
      error.code = "ETIMEDOUT";
      finish(error);
    }, Math.max(0, timeoutMs));
  });
}

/** 只向已绑定的 ChildProcess 句柄发送终止信号，并等待其退出；不做 PID 兜底。 */
function stopChild(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    let timer;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const onError = () => finish(false);
    child.once("exit", onExit);
    child.once("error", onError);
    timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    try {
      if (!child.kill()) finish(false);
    } catch {
      finish(false);
    }
  });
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
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @param {typeof fetch} [options.fetchImpl] 可注入的 fetch 实现，默认使用全局 fetch。
 * @returns {Promise<{ ok: boolean, portOpen: boolean, tauriPage: boolean, pages: number }>}
 *   ok = 端口有服务；tauriPage = 且里面有 OrcaTerm 页面（真正的「可用」）。
 */
export async function cdpProbe(port, { timeoutMs = 1500, fetchImpl = globalThis.fetch } = {}) {
  const p = Number(port);
  const result = { ok: false, portOpen: false, tauriPage: false, pages: 0 };
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return result;
  const controller = new AbortController();
  // 同一个 signal/timer 必须覆盖响应头和响应体，避免 res.json() 无限等待。
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${p}/json/list`, {
      signal: controller.signal,
      headers: { accept: "application/json" },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) return result;
    if (!res.ok) return result;
    result.portOpen = true;
    const pages = await res.json();
    if (!Array.isArray(pages)) return result;
    result.pages = pages.length;
    result.tauriPage = pages.some((item) => {
      if (!item || typeof item.url !== "string") return false;
      try {
        return new URL(item.url).origin === "http://tauri.localhost";
      } catch {
        return false;
      }
    });
    result.ok = result.portOpen;
    return result;
  } catch {
    return result;
  } finally {
    clearTimeout(timer);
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
 *      - 进程列表查询失败 → processCheckFailed，既不 spawn 也不 kill；无法证明「没有实例」
 *        时不能继续启动。
 *   4. 经 `cmd /c start "" "<exe>"` 在**独立控制台**启动（env 白名单收敛后只给子进程，
 *      不写系统环境），再轮询端口，以「端口连得上 + 有 tauri 页面」为准。
 *      直接 spawn 拉起的进程没有可用控制台，应用内本地终端用 ConPTY 起 pty 会秒退，
 *      界面报「您的会话已断开」；cmd 外壳毫秒级退出，因此真实进程改用
 *      「启动前后 PID 差集 + exe 路径 + CIM CreationDate」认定，只对认定归属的 PID
 *      精确关停；认不出就不动任何进程，也不会再启动下一个变体。
 *
 * @param {object} [options]
 * @param {number} [options.port=9223] CDP 端口。
 * @param {string} [options.exe] 显式 exe 路径（可空 → 自动发现全部变体）。
 * @param {boolean} [options.restart=false] 已有实例时是否关闭并重启（会断开会话）。
 * @param {boolean} [options.confirmRestart=false] 用户是否已在面板二次确认「关闭并重启」；
 *   restart=true 而此项为 false 时直接返回 needConfirm，不执行任何进程操作。
 * @param {number} [options.timeoutMs=20000] 等端口就绪的总超时。
 * @param {typeof listRunningOrcaTerm} [options.listRunningImpl] 测试注入的进程列表查询。
 * @param {typeof killOrcaTermPids} [options.killPidsImpl] 测试注入的按 PID 关闭实现。
 * @param {typeof startOrcaTermProcess} [options.startProcessImpl] 测试注入的启动实现（返回 cmd 外壳句柄）。
 * @param {typeof snapshotOrcaTermProcesses} [options.snapshotImpl] 测试注入的进程快照查询（用于 PID 差集）。
 * @returns {Promise<object>}
 *   成功：{ ok: true, status: "already" | "launched" | "handedOff", port, exe?, pid?, tried?, pages? }
 *     其中 launched 表示 pid 是「启动前后差集 + exe 校验」确认的本次拉起的真实进程；
 *     handedOff 表示端口就绪但没能确认本次拉起的 PID（此时绝不结束任何进程）。
 *   失败：{ ok: false, status: "badPort" | "notWindows" | "noExe" | "portBusy" | "needConfirm" |
 *           "runningWithoutCdp" | "processCheckFailed" | "killFailed" | "spawnFailed" | "cleanupFailed" | "timeout",
 *           detail?, port?, running?, pids?, exe?, tried?, envStripped? }
 */
let launchQueue = Promise.resolve();

export async function launchOrcaTermCdp(options = {}) {
  const { port = 9223 } = options;
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    return { ok: false, status: "badPort", detail: `非法端口：${port}` };
  }
  if (process.platform !== "win32") {
    return { ok: false, status: "notWindows", detail: "一键启动 CDP 目前仅支持 Windows（WebView2 桌面端）。" };
  }

  // 整个「检查 → spawn → 轮询 → 清理」流程串行化，避免并发请求互相穿插。
  const run = launchQueue.then(() => launchOrcaTermCdpSerialized({ ...options, port: p }));
  launchQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function launchOrcaTermCdpSerialized({
  port = 9223,
  exe = "",
  restart = false,
  confirmRestart = false,
  timeoutMs = 20000,
  listRunningImpl = listRunningOrcaTerm,
  killPidsImpl = killOrcaTermPids,
  startProcessImpl = startOrcaTermProcess,
  snapshotImpl = snapshotOrcaTermProcesses,
} = {}) {
  const p = Number(port);
  const budgetMs = normalizeTimeoutMs(timeoutMs);
  // 总预算从串行函数入口计算，覆盖探测、发现、查询、关闭、启动等待和轮询。
  const deadline = Date.now() + budgetMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  // 预算粒度保护：进程查询/快照/轮询每一步本身至少需要几毫秒，剩余预算不足时
  // 直接视为已耗尽。否则 1ms 这类极小预算会因 Date.now() 的毫秒粒度出现
  // 「刚好还剩 1ms」而继续下发进程查询或 spawn，违背「预算耗尽不动作」的约定。
  const MIN_BUDGET_STEP_MS = 5;
  const budgetExpired = () => deadline - Date.now() < MIN_BUDGET_STEP_MS;

  const failures = [];
  let lastLaunched = []; // 最近一次变体启动后经差集认定的进程（收尾清理用）

  /**
   * 只对「已认定归属」的 PID 精确关停：即 start 之后通过启动前后差集 + exe 校验
   * 认定的本次拉起的进程。
   *
   * 清理是安全动作，不受总预算裁剪（最低保留 1s），否则预算耗尽时会把本次拉起的
   * 进程留在原地抢 WebView2 用户数据目录。killOrcaTermPids 内部还会再查一次
   * CIM 的 exe / CreationDate，PID 被复用或已换程序时直接中止，不会误杀。
   */
  const stopLaunched = async (entries) => {
    const seen = new Set();
    const targets = [];
    for (const entry of entries ?? []) {
      const pid = Number(entry?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      targets.push({ pid, exe: String(entry?.path ?? entry?.exe ?? "") });
    }
    let stopped = 0;
    const reasons = [];
    for (const target of targets) {
      let result;
      try {
        result = await killPidsImpl([target.pid], {
          ...(target.exe ? { expectExe: target.exe } : {}),
          timeoutMs: Math.min(5000, Math.max(1000, remaining())),
        });
      } catch (error) {
        result = { ok: false, reason: error?.message ?? String(error) };
      }
      if (result?.ok) stopped += 1;
      else reasons.push(result?.reason ?? `PID ${target.pid} 未能确认退出`);
    }
    return { stopped, total: targets.length, reason: reasons.join("；") };
  };

  const finishTimeout = ({ detail, ...extra } = {}) => ({
    ...extra,
    ok: false,
    status: "timeout",
    port: p,
    detail: detail ?? `启动总预算 ${budgetMs}ms 已耗尽，未继续启动或尝试其他变体。`,
  });

  // 1. 端口现状
  if (budgetExpired()) return finishTimeout();
  const probeAtStart = await cdpProbe(p, { timeoutMs: Math.min(1500, Math.max(1, remaining())) });
  if (budgetExpired()) return finishTimeout();
  if (probeAtStart.tauriPage) {
    return { ok: true, status: "already", port: p, pages: probeAtStart.pages };
  }
  if (probeAtStart.portOpen) {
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
    try {
      candidates = [validateOrcaTermTarget(explicit)];
    } catch (error) {
      return { ok: false, status: "noExe", exe: explicit, detail: `${error?.message ?? error}：${explicit}。请在设置里改对路径或清空以自动检测。` };
    }
  } else {
    if (budgetExpired()) return finishTimeout();
    const discoveryTimeoutMs = Math.max(1, remaining());
    const [fromRunning, fromRegistry] = await Promise.all([
      // 发现环节失败（如 CIM/注册表查询被拦）不能拖垮整个启动：
      // 任一通道挂了就用另一通道，全挂才落到 noExe。
      runningOrcaTermPaths({ timeoutMs: discoveryTimeoutMs }).catch(() => []),
      findOrcaTermInstallations({ timeoutMs: discoveryTimeoutMs }).catch(() => []),
    ]);
    if (budgetExpired()) return finishTimeout();
    const seen = new Set();
    candidates = [];
    for (const candidate of [...fromRunning.map((x) => x.path), ...fromRegistry.map((x) => x.path)]) {
      if (!candidate) continue;
      let canonical;
      try {
        canonical = validateOrcaTermTarget(candidate);
      } catch {
        continue; // 注册表/CIM 发现到的非法路径不进入启动候选
      }
      const key = canonical.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(canonical);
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
  //    - 此时若再启动一个同变体实例，两个进程会抢同一份 WebView2 用户数据目录
  //      （cookie / LevelDB 被锁），应用内同样表现为「会话已断开」；
  //    - 所以只要同名进程在跑：未确认时既不启动也不 kill，交还用户决定；
  //    - restart 必须同时带 confirmRestart（面板二次确认）才允许关停，且按 PID 精确关闭。
  const procName = (path) => basename(path).toLowerCase();
  let runningBefore;
  if (budgetExpired()) return finishTimeout();
  try {
    runningBefore = await listRunningImpl({ throwOnError: true, timeoutMs: Math.max(1, remaining()) });
  } catch (error) {
    return {
      ok: false,
      status: "processCheckFailed",
      port: p,
      detail: `无法确认 OrcaTerm 进程状态，已中止启动（未启动或结束任何进程）：${error?.message ?? error}`,
    };
  }
  if (budgetExpired()) return finishTimeout();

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
    if (budgetExpired()) {
      return finishTimeout({ tried: failures.map((failure) => failure.exe) });
    }
    let target;
    try {
      target = validateOrcaTermTarget(candidates[i]);
    } catch (error) {
      failures.push({ exe: candidates[i], invalid: error?.message ?? String(error) });
      continue;
    }
    const name = procName(target);

    // 同名实例在跑（无论谁启动的）→ 未确认重启时既不启动也不 kill
    let runningNow;
    if (budgetExpired()) return finishTimeout({ tried: failures.map((failure) => failure.exe) });
    try {
      runningNow = await listRunningImpl({ throwOnError: true, timeoutMs: Math.max(1, remaining()) });
    } catch (error) {
      return {
        ok: false,
        status: "processCheckFailed",
        port: p,
        exe: target,
        detail: `无法确认 OrcaTerm 进程状态，已中止后续启动（不会启动或结束任何进程）：${error?.message ?? error}`,
      };
    }
    if (budgetExpired()) {
      return finishTimeout({ tried: failures.map((failure) => failure.exe) });
    }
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
      if (budgetExpired()) return finishTimeout({ tried: failures.map((failure) => failure.exe) });
      const killed = await killPidsImpl(pids, { expectExe: target, timeoutMs: Math.max(1, remaining()) });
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

    if (budgetExpired()) {
      return finishTimeout({ tried: failures.map((failure) => failure.exe) });
    }

    // 3.5 启动前进程快照：names 只取 OrcaTerm*.exe，含 CreationDate 防 PID 复用。
    //     查询失败就直接中止 —— 认不出「启动前有哪些进程」，就无法证明「启动后新出现的
    //     那个进程」是本次拉起的，后续任何关停都会变成猜测。
    let beforeSnapshot;
    try {
      beforeSnapshot = await snapshotImpl({ throwOnError: true, timeoutMs: Math.max(1, remaining()) });
    } catch (error) {
      return {
        ok: false,
        status: "processCheckFailed",
        port: p,
        exe: target,
        detail: `无法确认 OrcaTerm 进程快照，已中止启动（未启动或结束任何进程）：${error?.message ?? error}`,
      };
    }
    if (budgetExpired()) {
      return finishTimeout({ tried: failures.map((failure) => failure.exe) });
    }

    // 4. 启动：经 cmd /c start 在独立控制台拉起（等价双击图标），环境变量只进子进程。
    //    CDP 参数只经 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 注入，不拼命令行。
    const { env: childEnv, stripped } = buildChildEnv(p);
    if (budgetExpired()) {
      return finishTimeout({ tried: failures.map((failure) => failure.exe) });
    }
    let shell = null;
    let shellError = null;
    try {
      // startOrcaTermProcess 内部同步 realpath/lstat 后立即 spawn cmd，使用 canonical 路径。
      shell = startProcessImpl(target, childEnv);
      shellError = await waitForChildSpawn(shell, Math.max(1, remaining()));
      shell.unref();
    } catch (error) {
      shellError = error;
    }
    if (shellError) {
      return {
        ok: false,
        status: "spawnFailed",
        exe: target,
        ...(stripped.length > 0 ? { envStripped: stripped } : {}),
        detail: `启动失败（cmd /c start 未能执行）：${shellError?.message ?? shellError}`,
      };
    }

    // 5. 认定本次拉起的真实进程：cmd 外壳毫秒级退出，child.pid 没有意义，
    //    只能用「启动前快照不存在 + 名称 OrcaTerm*.exe + exe 路径一致 + CreationDate 存在」。
    const launched = [];
    const identify = async () => {
      const found = await findNewOrcaTermProcesses({
        before: beforeSnapshot,
        expectExe: target,
        snapshotImpl,
        timeoutMs: Math.min(8000, Math.max(1000, remaining() || 1000)),
      });
      if (!found.ok) return found;
      for (const item of found.matched) {
        if (!launched.some((entry) => entry.pid === item.pid)) launched.push(item);
      }
      return found;
    };
    const firstLook = await identify();
    if (!firstLook.ok) {
      // 认不出 → 不猜 PID、不 kill、也不换档启动（否则残留实例会抢数据目录）
      return {
        ok: false,
        status: "processCheckFailed",
        port: p,
        exe: target,
        tried: [...failures.map((failure) => failure.exe), target],
        detail:
          `已发出启动命令，但无法通过启动前后进程差集确认本次拉起的 OrcaTerm 进程，因此不会结束任何进程：${firstLook.error?.message ?? firstLook.error}。` +
          `请手动确认 OrcaTerm 状态（若已打开并可用，无需再点启动）。`,
      };
    }

    // 6. 等端口就绪（以端口可连为准 —— WebView2 的调试端口只在进程启动时可开）
    const perTryMs = Math.min(12000, remaining());
    const started = Date.now();
    let probe = null;
    while (remaining() > 0 && Date.now() - started < perTryMs) {
      const probeMs = Math.min(1000, remaining(), perTryMs - (Date.now() - started));
      if (probeMs <= 0) break;
      probe = await cdpProbe(p, { timeoutMs: Math.max(1, probeMs) });
      if (budgetExpired()) break;
      if (probe.tauriPage) {
        const primary = launched[0] ?? null;
        let detail;
        if (!primary) {
          detail =
            "调试端口已就绪，但启动前后差集里没出现新的 OrcaTerm 进程（可能已由你正在运行的实例接管）。插件没有结束任何进程。";
        } else if (launched.length > 1) {
          detail = `调试端口已就绪；本次启动识别到 ${launched.length} 个新进程（PID ${launched
            .map((entry) => entry.pid)
            .join("、")}），均保持运行，未结束任何进程。`;
        }
        return {
          ok: true,
          status: primary ? "launched" : "handedOff",
          port: p,
          exe: target,
          pid: primary?.pid ?? null,
          pids: launched.map((entry) => entry.pid),
          tried: candidates.slice(0, i + 1),
          pages: probe.pages,
          ...(detail ? { detail } : {}),
          ...(stripped.length > 0 ? { envStripped: stripped } : {}),
        };
      }
      // 端口还没开：顺带补齐进程识别（进程可能比 cmd 退出得晚一些）
      if (launched.length === 0) await identify();
      if (budgetExpired() || Date.now() - started >= perTryMs) break;
      await sleep(Math.min(500, remaining(), perTryMs - (Date.now() - started)));
    }
    failures.push({
      exe: target,
      portOpen: Boolean(probe?.portOpen),
      pid: launched[0]?.pid ?? null,
      pids: launched.map((entry) => entry.pid),
    });

    if (budgetExpired()) {
      const cleanup = await stopLaunched(launched);
      if (cleanup.total > 0 && cleanup.stopped < cleanup.total) {
        return {
          ok: false,
          status: "cleanupFailed",
          port: p,
          exe: target,
          pids: launched.map((entry) => entry.pid),
          detail: `启动总预算耗尽，且本次拉起的 OrcaTerm 未能全部关停：${cleanup.reason || "未知原因"}。请在任务管理器里手动确认。`,
        };
      }
      return finishTimeout({
        exe: target,
        tried: failures.map((failure) => failure.exe),
        pids: launched.map((entry) => entry.pid),
      });
    }

    // 还有下一个候选：先关掉本次拉起的进程，避免残留实例抢占 WebView2 数据目录。
    if (i < candidates.length - 1) {
      const cleanup = await stopLaunched(launched);
      lastLaunched = [];
      if (cleanup.total > 0 && cleanup.stopped < cleanup.total) {
        return {
          ok: false,
          status: "cleanupFailed",
          port: p,
          exe: target,
          pids: launched.map((entry) => entry.pid),
          detail: `本次拉起的 OrcaTerm（PID ${launched
            .map((entry) => entry.pid)
            .join("、")}）未能确认退出，已停止尝试其他变体：${cleanup.reason || "未知原因"}。请手动确认进程状态后重试。`,
        };
      }
      if (budgetExpired()) {
        return finishTimeout({ tried: failures.map((failure) => failure.exe) });
      }
    } else {
      lastLaunched = launched;
    }
  }

  // 7. 最后一个候选也没开出端口：收尾关掉本次拉起的进程（只按差集认定的 PID + exe 校验）。
  const cleanup = lastLaunched.length > 0
    ? await stopLaunched(lastLaunched)
    : { stopped: 0, total: 0, reason: "" };
  if (cleanup.total > 0 && cleanup.stopped < cleanup.total) {
    return {
      ok: false,
      status: "cleanupFailed",
      port: p,
      tried: failures.map((failure) => failure.exe),
      pids: lastLaunched.map((entry) => entry.pid),
      detail: "本次启动但没开出调试端口的进程未能全部确认退出，请手动确认 OrcaTerm 进程状态（插件没有按进程名批量 taskkill）。",
    };
  }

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
      (cleanup.total > 0
        ? cleanup.stopped === cleanup.total
          ? "（本次启动但没开出调试端口的进程已确认退出，不留残留实例）。"
          : "（本次启动但没开出调试端口的进程未能全部确认退出；插件没有按进程名批量 taskkill）。"
        : "。") +
      `不影响日常使用：CDP 不可用时会尝试 data.bin OAuth；若加密 refresh token 无法续期，活 token 过期后需重新打开 CDP 或在 OrcaTerm 里重新登录。` +
      `想要 CDP 活 token 通道，可手动以带调试端口参数的方式启动旧版 OrcaTerm。`,
  };
}
