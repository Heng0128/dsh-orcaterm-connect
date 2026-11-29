/**
 * launch-cdp.js 的单元测试（纯函数 + 失败路径，不真启动 OrcaTerm）。
 *
 * 直接运行：node test/launch.test.mjs
 * 全部通过时打印 `LAUNCH TESTS PASSED`。
 */
import assert from "node:assert/strict";
import { spawn as spawnNode } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CDP_ENV_KEY,
  buildChildEnv,
  buildCdpArgs,
  parseExeFromIcon,
  variantOfExe,
  pickPreferredExe,
  expandWinVars,
  cdpProbe,
  launchOrcaTermCdp,
  buildOrcaTermStartPlan,
  snapshotOrcaTermProcesses,
  findNewOrcaTermProcesses,
  validateOrcaTermTarget,
  cleanupSpawned,
  killOrcaTermPids,
  describeOrcaTermPids,
  listRunningOrcaTerm,
  runningOrcaTermPaths,
} from "../launch-cdp.js";
import { createService } from "../service.js";

const tasklistRow = (name, pid, memory = "1,000 K") =>
  `"${name}","${pid}","Console","1","${memory}"\r\n`;
const testCreatedAt = "2026-11-25T01:02:03.000Z";

// 1. 启动参数
{
  assert.equal(buildCdpArgs(9223), "--remote-debugging-port=9223");
  assert.equal(buildCdpArgs("9333"), "--remote-debugging-port=9333");
  for (const bad of [0, -1, 65536, 80.5, "abc", null, undefined]) {
    assert.throws(() => buildCdpArgs(bad), undefined, `端口 ${bad} 应抛错`);
  }
}

// 2. 注册表 DisplayIcon 解析
{
  assert.equal(parseExeFromIcon('"C:\\a\\OrcaTerm\\OrcaTerm.exe"'), "C:\\a\\OrcaTerm\\OrcaTerm.exe");
  assert.equal(parseExeFromIcon('"C:\\a\\OrcaTerm\\OrcaTerm.exe",0'), "C:\\a\\OrcaTerm\\OrcaTerm.exe");
  assert.equal(parseExeFromIcon("C:\\a\\OrcaTerm\\OrcaTerm.exe"), "C:\\a\\OrcaTerm\\OrcaTerm.exe");
  assert.equal(parseExeFromIcon(""), "");
  assert.equal(parseExeFromIcon(null), "");
}

// 3. 环境变量展开
{
  const saved = process.env.LOCALAPPDATA_TESTX;
  process.env.LOCALAPPDATA_TESTX = "C:\\tmp\\xx";
  assert.equal(expandWinVars("%LOCALAPPDATA_TESTX%\\OrcaTerm\\OrcaTerm.exe"), "C:\\tmp\\xx\\OrcaTerm\\OrcaTerm.exe");
  assert.equal(expandWinVars("no vars"), "no vars");
  if (saved === undefined) delete process.env.LOCALAPPDATA_TESTX;
  else process.env.LOCALAPPDATA_TESTX = saved;
}

// 4. 变体识别
{
  assert.equal(variantOfExe("C:\\Users\\x\\AppData\\Local\\OrcaTerm Global\\OrcaTermGlobal.exe"), "global");
  assert.equal(variantOfExe("C:\\Users\\x\\AppData\\Local\\OrcaTerm\\OrcaTerm.exe"), "desktop");
}

// 5. 候选优先级：国内版优先
{
  assert.equal(
    pickPreferredExe(["C:\\g\\OrcaTermGlobal.exe", "C:\\d\\OrcaTerm.exe"]),
    "C:\\d\\OrcaTerm.exe",
  );
  assert.equal(pickPreferredExe([]), "");
  assert.equal(pickPreferredExe([null, "", "C:\\only\\OrcaTerm.exe"]), "C:\\only\\OrcaTerm.exe");
}

// 6. 端口探测：死端口必须安全返回全 false
{
  const r = await cdpProbe(1, { timeoutMs: 300 });
  assert.equal(r.ok, false);
  assert.equal(r.portOpen, false);
  assert.equal(r.tauriPage, false);
}

// 6b. 响应头已返回、body 永远不结束时，同一 timeout 必须通过 AbortSignal 取消 body
{
  let signal;
  let bodyStarted = false;
  const fetchImpl = async (_url, options) => {
    signal = options.signal;
    return {
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        bodyStarted = true;
        const onAbort = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    };
  };

  let watchdog;
  try {
    const probe = cdpProbe(19226, { timeoutMs: 25, fetchImpl });
    const result = await Promise.race([
      probe,
      new Promise((_resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error("cdpProbe 未在响应体超时后返回")), 1000);
      }),
    ]);
    assert.equal(bodyStarted, true, "测试必须进入 json body 读取阶段");
    assert.equal(signal.aborted, true, "timeout 必须 abort 传给真实 fetch 的同一个 signal");
    assert.deepEqual(result, { ok: false, portOpen: true, tauriPage: false, pages: 0 });
  } finally {
    clearTimeout(watchdog);
  }
}

// 6c. CDP 探测禁止重定向，并且只接受精确的 tauri.localhost origin
{
  let redirectMode;
  let jsonCalled = false;
  const redirected = await cdpProbe(19227, {
    timeoutMs: 100,
    fetchImpl: async (_url, options) => {
      redirectMode = options.redirect;
      return {
        ok: false,
        status: 302,
        json: () => { jsonCalled = true; return []; },
      };
    },
  });
  assert.equal(redirectMode, "manual", "CDP 探测必须显式禁止跟随重定向");
  assert.equal(jsonCalled, false, "重定向响应不得作为 CDP JSON 读取");
  assert.deepEqual(redirected, { ok: false, portOpen: false, tauriPage: false, pages: 0 });

  const exact = await cdpProbe(19227, {
    timeoutMs: 100,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { url: "http://tauri.localhost.evil.example/terminal" },
        { url: "http://tauri.localhost:9223/terminal" },
        { url: "http://tauri.localhost/terminal" },
      ],
    }),
  });
  assert.equal(exact.tauriPage, true, "精确 tauri.localhost origin 必须识别为 OrcaTerm 页面");
  assert.equal(exact.pages, 3, "页面数量必须保留完整列表");

  const prefixOnly = await cdpProbe(19227, {
    timeoutMs: 100,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [{ url: "http://tauri.localhost.evil.example/terminal" }],
    }),
  });
  assert.equal(prefixOnly.tauriPage, false, "前缀或子域名相似 URL 不得伪报 OrcaTerm 页面");
}

// 7. 非法端口：不碰进程、直接报 badPort
{
  const r = await launchOrcaTermCdp({ port: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.status, "badPort");
  if (process.platform !== "win32") {
    const unsupported = await launchOrcaTermCdp({ port: 9223 });
    assert.equal(unsupported.status, "notWindows");
  }
}

// 8. 运行中进程列表：win32 上必须是数组（空也行）
{
  const running = await listRunningOrcaTerm();
  assert.ok(Array.isArray(running));
}

// 8a. 严格查询必须只接受 tasklist /NH /FO CSV 的完整五列输出。
//     空/异常/两列都不能把“查不到”当成“没有实例”；非严格路径保留两列兼容。
{
  if (process.platform === "win32") {
    await assert.rejects(
      listRunningOrcaTerm({ throwOnError: true, execFileImpl: async () => ({ stdout: "" }) }),
      /输出为空或格式异常/,
      "空 tasklist 输出必须 fail-closed",
    );
    await assert.rejects(
      listRunningOrcaTerm({ throwOnError: true, execFileImpl: async () => ({ stdout: "unexpected output" }) }),
      /输出为空或格式异常/,
      "异常 tasklist 输出必须 fail-closed",
    );
    await assert.rejects(
      listRunningOrcaTerm({
        throwOnError: true,
        execFileImpl: async () => ({ stdout: '"OrcaTerm.exe","123456"\r\n' }),
      }),
      /输出为空或格式异常/,
      "严格模式必须拒绝两列 CSV",
    );
    await assert.rejects(
      listRunningOrcaTerm({
        throwOnError: true,
        execFileImpl: async () => ({ stdout: `${tasklistRow("chrome.exe", 123)}unexpected output` }),
      }),
      /输出为空或格式异常/,
      "合法行不能掩盖 tasklist 中的异常输出",
    );
    await assert.rejects(
      listRunningOrcaTerm({
        throwOnError: true,
        execFileImpl: async () => ({ stdout: tasklistRow("chrome.exe", 123), stderr: "query failed" }),
      }),
      /tasklist 返回异常输出/,
      "tasklist stderr 异常不得当作成功",
    );
    assert.deepEqual(
      await listRunningOrcaTerm({
        throwOnError: true,
        execFileImpl: async () => ({ stdout: tasklistRow("chrome.exe", 123) }),
      }),
      [],
      "合法五列 CSV 且没有 OrcaTerm 时才可确认无实例",
    );
    assert.deepEqual(
      await listRunningOrcaTerm({
        execFileImpl: async () => ({ stdout: '"OrcaTerm.exe","123456"\r\n' }),
      }),
      [{ pid: 123456, name: "OrcaTerm.exe" }],
      "非严格兼容路径仍可接受两列 CSV",
    );
  }
}

// 8b. 运行中进程 exe 路径：win32 上必须 resolve 成数组、绝不能 reject。
// （回归：stdout 曾声明在 try 块内、块外引用导致 ReferenceError，
//  使 launchOrcaTermCdp 的 Promise.all 整条链挂掉 → 面板「操作失败」）
{
  const paths = await runningOrcaTermPaths({ timeoutMs: 10000 });
  assert.ok(Array.isArray(paths), "runningOrcaTermPaths 应 resolve 出数组");
  for (const p of paths) {
    assert.ok(typeof p.name === "string" && /orcaterm/i.test(p.name), `非 OrcaTerm 进程不应出现：${p?.name}`);
    assert.ok(typeof p.path === "string", "path 应是字符串");
  }
}

// 8c. Windows tasklist 查询失败时启动必须 fail-closed：不 spawn、不 kill。
//     用隔离 PATH 稳定模拟 ENOENT；显式 exe 避开注册表/CIM 发现，fetch 也只模拟死端口。
{
  if (process.platform === "win32") {
    const dir = mkdtempSync(join(tmpdir(), "dsh-launch-tasklist-"));
    const target = join(dir, "OrcaTerm.exe");
    writeFileSync(target, "");
    const previousPath = process.env.PATH;
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    process.env.PATH = dir;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return { ok: false };
    };
    try {
      await assert.rejects(
        listRunningOrcaTerm({ timeoutMs: 1000, throwOnError: true }),
        /tasklist|ENOENT/i,
        "启动用严格查询必须把 tasklist 失败抛出来",
      );
      assert.deepEqual(
        await listRunningOrcaTerm({ timeoutMs: 1000 }),
        [],
        "默认调用必须继续兼容为失败时返回空数组",
      );

      // 传 canonical 路径：tmpdir 在部分 CI 上是 junction，原始路径会被 canonical 校验拒绝。
      const result = await launchOrcaTermCdp({ port: 19225, exe: realpathSync.native(target), timeoutMs: 1000 });
      assert.equal(
        result.status,
        "processCheckFailed",
        `tasklist 查询失败时必须在 spawn 前返回 processCheckFailed（actual=${result.status} detail=${result.detail ?? ""}）`,
      );
      assert.equal(result.ok, false);
      assert.equal(result.exe, undefined, "首次进程检查失败时尚未进入具体候选的启动流程");
      assert.match(result.detail ?? "", /进程状态/);
      assert.equal(fetchCalls, 1, "失败时只应完成初始端口探测，不再继续启动轮询");
    } finally {
      globalThis.fetch = previousFetch;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// ---- service 侧：CDP 凭证「刷新 = 重读 CDP」，不再要求重新登录 ----
// 用一个确定不通的 CDP 端口（19223）构造 CDP 来源凭证，验证错误文案。
{
  const prevEnv = process.env.ORCATERM_CDP_PORT;
  const prevCfg = process.env.ORCATERM_CONNECT_TEST_CDP;
  process.env.ORCATERM_CDP_PORT = "19223";
  try {
    const service = createService({
      config: {
        configFile: join(tmpdir(), "dsh-oc-launch-test-config.json"),
        cookieFile: join(tmpdir(), "dsh-oc-launch-test-cookie.txt"),
        cdpPort: 19223,
      },
      warn: () => {},
    });
    await service.ready();

    // 8a. CDP 来源、无 refresh token、端口不通 → 提示「启动 OrcaTerm」，而不是重新登录
    let threw = null;
    try {
      await service.ensureToken(true, {
        mode: "oauth",
        source: "cdp:19223",
        token: "stale",
        refreshToken: "",
        exp: 0,
      });
    } catch (error) {
      threw = error;
    }
    assert.ok(threw, "CDP 端口不通时应抛错");
    assert.match(threw.message, /启动 OrcaTerm/, "应提示在设置面板点「启动 OrcaTerm」");
    assert.doesNotMatch(threw.message, /请重新打开 OrcaTerm 桌面端登录/, "不应再出现旧的「重新打开登录」文案");

    // 8b. 非 CDP 来源、无 refresh token → 提示在 OrcaTerm 窗口里重新登录
    let threw2 = null;
    try {
      await service.ensureToken(true, {
        mode: "oauth",
        source: "C:\\fake\\data.bin",
        token: "stale",
        refreshToken: "",
        exp: 0,
      });
    } catch (error) {
      threw2 = error;
    }
    assert.ok(threw2, "非 CDP 来源无 refresh token 时应抛错");
    assert.match(threw2.message, /OrcaTerm 窗口里重新登录/);

    // 8c. cdpPort 配置生效
    assert.equal(service.getRuntime().cdpPort, 19223);
  } finally {
    if (prevEnv === undefined) delete process.env.ORCATERM_CDP_PORT;
    else process.env.ORCATERM_CDP_PORT = prevEnv;
    if (prevCfg === undefined) delete process.env.ORCATERM_CONNECT_TEST_CDP;
  }
}

// 9. 子进程环境明确白名单：保留 Windows/WebView2 必需变量，未知变量与凭证默认不继承
{
  const { env, stripped } = buildChildEnv(9223, {
    Path: "C:\\Windows",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\x",
    LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local",
    APPDATA: "C:\\Users\\x\\AppData\\Roaming",
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    PROCESSOR_ARCHITECTURE: "AMD64",
    WEBVIEW2_BROWSER_EXECUTABLE_FOLDER: "C:\\Runtime",
    WEBVIEW2_RELEASE_CHANNEL_PREFERENCE: "stable",
    WEBVIEW2_USER_DATA_FOLDER: "C:\\evil",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=1",
    HTTP_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    ALL_PROXY: "socks5://127.0.0.1:7897",
    NO_PROXY: "localhost",
    GE_PROXY: "http://1.2.3.4:8080",
    NODE_OPTIONS: "--max-old-space-size=4096",
    NODE_EXTRA_CA_CERTS: "C:\\evil-ca.pem",
    ORCATERM_CDP_PORT: "9223",
    DSH_FOO: "1",
    OPENAI_API_KEY: "openai-secret",
    ANTHROPIC_API_KEY: "anthropic-secret",
    DEEPSEEK_API_KEY: "deepseek-secret",
    AZURE_OPENAI_API_KEY: "azure-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    TENCENTCLOUD_SECRET_KEY: "tencent-secret",
    RANDOM_SECRET: "must-not-leak",
  });
  const allowed = [
    "PATH",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROCESSOR_ARCHITECTURE",
    "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
    "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
    CDP_ENV_KEY,
  ];
  assert.deepEqual(Object.keys(env).sort(), allowed.sort(), "子进程环境只能包含白名单变量和 CDP 参数");
  assert.equal(env.PATH, "C:\\Windows", "大小写不同的 Path 应统一为 PATH");
  assert.equal(env.SYSTEMROOT, "C:\\Windows");
  assert.equal(env.USERPROFILE, "C:\\Users\\x");
  assert.equal(env.WEBVIEW2_BROWSER_EXECUTABLE_FOLDER, "C:\\Runtime");
  assert.equal(env[CDP_ENV_KEY], "--remote-debugging-port=9223");
  for (const key of [
    "WEBVIEW2_USER_DATA_FOLDER",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "GE_PROXY",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "ORCATERM_CDP_PORT",
    "DSH_FOO",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "DEEPSEEK_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "TENCENTCLOUD_SECRET_KEY",
    "RANDOM_SECRET",
  ]) {
    assert.equal(env[key], undefined, `${key} 不应出现在子进程环境里`);
    assert.ok(stripped.includes(key), `${key} 应记录为已剔除`);
  }
  assert.ok(stripped.includes("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"), "宿主自带的 CDP 参数必须被剔除后重写");
  assert.throws(() => buildChildEnv(0, {}), undefined, "非法端口应抛错");
}

// 10. 「关闭并重启」未二次确认 → needConfirm，且绝不产生任何进程操作
//     （端口用确定不存在的 19223，避免命中本机运行中的实例）
//     仅 Windows：非 Windows 平台在入口即返回 notWindows，不存在重启语义。
{
  if (process.platform === "win32") {
    // 显式给出 canonical exe：CI 上没有安装 OrcaTerm，自动发现会先落到 noExe，测不到重启确认语义。
    const dir = mkdtempSync(join(tmpdir(), "dsh-launch-confirm-"));
    const target = join(dir, "OrcaTerm.exe");
    writeFileSync(target, "");
    try {
      const r = await launchOrcaTermCdp({
        port: 19223,
        restart: true,
        exe: realpathSync.native(target),
      });
      assert.equal(r.ok, false);
      assert.equal(r.status, "needConfirm", `未确认重启应返回 needConfirm，实际 ${r.status}（${r.detail ?? ""}）`);
      assert.match(r.detail ?? "", /确认/);
      assert.ok(Array.isArray(r.pids), "应把将被影响的 PID 如实回报给面板");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// 11. 安全启动：只接受本地盘符 canonical .exe，拒绝 UNC/device/reparse，直接 spawn 无 shell 参数
{
  if (process.platform === "win32") {
    // CI 的 tmpdir 可能位于 junction/reparse 之下：先规范化临时根，
    // 否则该目录下 specialPath/directoryExe/missing.exe/notExe 全部过不了 canonical 比较。
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dsh-launch-")));
    const specialPath = join(dir, "OrcaTerm & (safe) %.exe");
    writeFileSync(specialPath, "");
    try {
      // CI 的 tmpdir 可能是 junction：传 canonical 路径，避免把测试环境本身的 reparse 当成被测风险。
      const specialCanonical = realpathSync.native(specialPath);
      assert.equal(
        validateOrcaTermTarget(specialCanonical),
        specialCanonical,
        "含 shell 元字符的本地绝对文件应返回 canonical 路径",
      );
      assert.throws(() => validateOrcaTermTarget("OrcaTerm.exe"), /绝对路径/, "相对路径必须拒绝");
      const directoryExe = join(dir, "directory.exe");
      mkdirSync(directoryExe);
      assert.throws(() => validateOrcaTermTarget(directoryExe), /普通文件/, "目录必须拒绝");
      assert.throws(() => validateOrcaTermTarget(join(dir, "missing.exe")), /不存在/, "不存在的路径必须拒绝");

      const notExe = join(dir, "not-an-exe.txt");
      writeFileSync(notExe, "");
      assert.throws(() => validateOrcaTermTarget(notExe), /\.exe/, "非 exe 文件必须拒绝");

      for (const rejected of [
        "\\\\server\\share\\OrcaTerm.exe",
        "//server/share/OrcaTerm.exe",
        "\\\\?\\C:\\Windows\\System32\\notepad.exe",
        "\\\\.\\C:\\Windows\\System32\\notepad.exe",
        "\\Device\\HarddiskVolume1\\OrcaTerm.exe",
        "\\??\\C:\\OrcaTerm.exe",
        "C:OrcaTerm.exe",
        "\\OrcaTerm.exe",
      ]) {
        assert.throws(() => validateOrcaTermTarget(rejected), /本地盘符/, `${rejected} 必须拒绝`);
      }

      // junction 放在独立临时根目录：Windows 上 junction/reparse 目录常无法被递归删除
      // （EPERM/ENOTEMPTY），若留在主用例目录内会让 finally 的 rmSync 直接抛错，
      // 把环境限制误报成用例失败。
      const junctionRoot = mkdtempSync(join(tmpdir(), "dsh-launch-junction-"));
      const realDir = join(junctionRoot, "real");
      mkdirSync(realDir);
      const realExe = join(realDir, "OrcaTerm.exe");
      writeFileSync(realExe, "");
      const junction = join(junctionRoot, "junction");
      symlinkSync(realDir, junction, "junction");
      assert.throws(
        () => validateOrcaTermTarget(join(junction, "OrcaTerm.exe")),
        /canonical|reparse/,
        "junction/reparse 路径必须拒绝",
      );
      try {
        rmSync(junctionRoot, { recursive: true, force: true });
      } catch {
        /* 该环境下 junction 可能无法删除，忽略，仅残留临时目录 */
      }

      // 启动必须经 cmd /c start 拿独立控制台：直接 spawn 出来的进程没有控制台，
      // OrcaTerm 内的本地终端用 ConPTY 起 pty 会立刻失败（「您的会话已断开」）。
      const canonicalNode = realpathSync.native(process.execPath);
      const plan = buildOrcaTermStartPlan(canonicalNode.replaceAll("\\", "/"));
      assert.match(plan.file, /cmd\.exe$/i, "必须经 cmd.exe 启动，让 OrcaTerm 拿到独立控制台");
      assert.deepEqual(
        plan.args,
        ["/d", "/c", "start", '""', `"${canonicalNode}"`],
        "必须是 cmd /d /c start \"\" \"<canonical exe>\"",
      );
      assert.equal(plan.args[4], `"${canonicalNode}"`, "目标路径必须整段加引号作为字面量");
      assert.equal(plan.options.windowsVerbatimArguments, true, "参数必须原样交给 cmd，避免二次加引号/转义");
      assert.equal(plan.options.stdio, "ignore");
      assert.equal(plan.options.detached, undefined, "detached 不能替代独立控制台，已不再使用");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    assert.throws(() => validateOrcaTermTarget("/tmp/OrcaTerm.exe"), /本地盘符/, "非 Windows 路径必须拒绝");
  }
}

// 12. 精确关停必须失败关闭：查询失败或 exe 无法确认时不能继续 taskkill
//     仅 Windows：killOrcaTermPids 在非 Windows 入口即返回「仅支持 Windows」，无 CIM/tasklist 语义可测。
if (process.platform === "win32") {
  const queryFailed = await killOrcaTermPids([123456], {
    expectExe: "C:\\OrcaTerm\\OrcaTerm.exe",
    describeProcesses: async () => { throw new Error("CIM unavailable"); },
  });
  assert.equal(queryFailed.ok, false);
  assert.deepEqual(queryFailed.killed, []);
  assert.match(queryFailed.reason ?? "", /无法确认目标进程状态/);

  const unverified = await killOrcaTermPids([123456], {
    expectExe: "C:\\OrcaTerm\\OrcaTerm.exe",
    describeProcesses: async () => [{ pid: 123456, name: "OrcaTerm.exe", path: "", createdAt: testCreatedAt }],
  });
  assert.equal(unverified.ok, false);
  assert.deepEqual(unverified.killed, []);
  assert.match(unverified.reason ?? "", /无法确认 exe/);

  const absent = await killOrcaTermPids([123456], {
    describeProcesses: async () => [],
    execFileImpl: async (file, args) => {
      assert.equal(file, "tasklist", "CIM 空输出后必须用 tasklist 独立复核");
      assert.deepEqual(args, ["/NH", "/FO", "CSV"]);
      return { stdout: tasklistRow("chrome.exe", 1), stderr: "" };
    },
  });
  assert.equal(absent.ok, true);
  assert.deepEqual(absent.killed, []);

  const cimEmptyButAlive = await killOrcaTermPids([123456], {
    describeProcesses: async () => [],
    execFileImpl: async (file) => {
      assert.equal(file, "tasklist", "CIM 空输出后必须用 tasklist 独立复核");
      return { stdout: tasklistRow("OrcaTerm.exe", 123456), stderr: "" };
    },
  });
  assert.equal(cimEmptyButAlive.ok, false, "CIM 空输出不得掩盖 tasklist 仍存在的目标 PID");
  assert.deepEqual(cimEmptyButAlive.killed, []);
  assert.match(cimEmptyButAlive.reason ?? "", /tasklist 仍发现 PID 123456/);

  if (process.platform === "win32") {
    await assert.rejects(
      describeOrcaTermPids([123456], {
        throwOnError: true,
        execFileImpl: async () => ({ stdout: "not a process row", stderr: "" }),
      }),
      /CIM 查询输出格式异常/,
      "异常 CIM 输出不得当作没有目标进程",
    );
    assert.deepEqual(
      await describeOrcaTermPids([123456], {
        execFileImpl: async () => ({ stdout: `123456|OrcaTerm.exe|C:\\OrcaTerm\\OrcaTerm.exe\r\n` }),
      }),
      [{ pid: 123456, name: "OrcaTerm.exe", path: "C:\\OrcaTerm\\OrcaTerm.exe", createdAt: "" }],
      "describeOrcaTermPids 非严格模式继续兼容旧三列输出",
    );
    assert.deepEqual(
      await describeOrcaTermPids([123456], {
        throwOnError: true,
        execFileImpl: async (_file, args) => {
          assert.match(args[2], /CreationDate/, "关闭身份查询必须读取 CIM CreationDate");
          return { stdout: `123456|OrcaTerm.exe|C:\\OrcaTerm\\OrcaTerm.exe|${testCreatedAt}\r\n` };
        },
      }),
      [{ pid: 123456, name: "OrcaTerm.exe", path: "C:\\OrcaTerm\\OrcaTerm.exe", createdAt: testCreatedAt }],
      "严格模式必须返回四列身份快照",
    );
    await assert.rejects(
      describeOrcaTermPids([123456], {
        throwOnError: true,
        execFileImpl: async () => ({ stdout: "123456|OrcaTerm.exe|C:\\OrcaTerm\\OrcaTerm.exe\r\n" }),
      }),
      /CIM 查询输出格式异常/,
      "严格模式必须拒绝缺少 CreationDate 的三列输出",
    );
  }
}

// 12b. PID 复用与部分停止失败：每次 taskkill 前重新严格复核 exe/CreationDate，
//      killed 只能包含经严格 tasklist 五列输出确认已退出的 PID。
{
  if (process.platform === "win32") {
    const target = "C:\\OrcaTerm\\OrcaTerm.exe";
    const other = "C:\\Other\\Other.exe";
    const snapshot = (pid, path = target, createdAt = testCreatedAt) => ({
      pid,
      name: "OrcaTerm.exe",
      path,
      createdAt,
    });
    const assertStrictQuery = (options) => {
      assert.equal(options.throwOnError, true);
      assert.ok(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0);
    };
    const assertTasklist = (file, args) => {
      assert.equal(file, "tasklist");
      assert.deepEqual(args, ["/NH", "/FO", "CSV"]);
    };

    for (const [label, current, pattern] of [
      ["exe 变化", snapshot(123456, other), /exe 路径已变化/],
      ["创建时间变化", snapshot(123456, target, "2026-11-25T02:00:00.000Z"), /创建时间已变化/],
    ]) {
      let describeCalls = 0;
      let commandCalls = 0;
      const result = await killOrcaTermPids([123456], {
        expectExe: target,
        describeProcesses: async (_wanted, options) => {
          assertStrictQuery(options);
          describeCalls += 1;
          return [describeCalls === 1 ? snapshot(123456) : current];
        },
        execFileImpl: async () => {
          commandCalls += 1;
          assert.fail(`${label} 时不得执行 taskkill 或额外进程查询`);
        },
      });
      assert.equal(result.ok, false, `${label} 必须 fail-closed`);
      assert.deepEqual(result.killed, []);
      assert.match(result.reason ?? "", pattern);
      assert.equal(describeCalls, 2, "taskkill 前必须重新查询当前 PID");
      assert.equal(commandCalls, 0);
    }

    let missingDescribeCalls = 0;
    let missingCommandCalls = 0;
    const missingCurrent = await killOrcaTermPids([123456], {
      expectExe: target,
      describeProcesses: async (_wanted, options) => {
        assertStrictQuery(options);
        missingDescribeCalls += 1;
        return missingDescribeCalls === 1 ? [snapshot(123456)] : [];
      },
      execFileImpl: async () => {
        missingCommandCalls += 1;
        assert.fail("当前身份缺失时不得执行 taskkill 或额外进程查询");
      },
    });
    assert.equal(missingCurrent.ok, false);
    assert.deepEqual(missingCurrent.killed, []);
    assert.match(missingCurrent.reason ?? "", /CIM 未返回目标 PID/);
    assert.equal(missingDescribeCalls, 2);
    assert.equal(missingCommandCalls, 0);

    const successfulQueries = [];
    const successful = await killOrcaTermPids([123456, 123457], {
      expectExe: target,
      describeProcesses: async (wanted, options) => {
        assertStrictQuery(options);
        successfulQueries.push(wanted);
        return wanted.map((pid) => snapshot(pid));
      },
      execFileImpl: async (file, args) => {
        if (file === "taskkill") {
          assert.deepEqual(args.slice(0, 2), ["/F", "/PID"]);
          return { stdout: "", stderr: "" };
        }
        assertTasklist(file, args);
        return { stdout: tasklistRow("chrome.exe", 1) };
      },
    });
    assert.deepEqual(successful, { ok: true, killed: [123456, 123457] });
    assert.deepEqual(successfulQueries, [[123456, 123457], [123456], [123457]], "每个 PID 都必须在 taskkill 前重新查询");

    const partial = await killOrcaTermPids([123456, 123457], {
      expectExe: target,
      describeProcesses: async (wanted, options) => {
        assertStrictQuery(options);
        return wanted.map((pid) => snapshot(pid));
      },
      execFileImpl: async (file, args) => {
        if (file === "taskkill") {
          if (args[2] === "123457") throw new Error("access denied");
          return { stdout: "", stderr: "" };
        }
        assertTasklist(file, args);
        return { stdout: tasklistRow("OrcaTerm.exe", 123457) };
      },
    });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.killed, [123456], "只有严格复核确认退出的 PID 才能进入 killed");
    assert.match(partial.reason ?? "", /停止 PID 123457 失败：access denied/);

    const partialVerifyFailed = await killOrcaTermPids([123456, 123457], {
      expectExe: target,
      describeProcesses: async (wanted) => wanted.map((pid) => snapshot(pid)),
      execFileImpl: async (file, args) => {
        if (file === "taskkill") {
          if (args[2] === "123457") throw new Error("access denied");
          return { stdout: "", stderr: "" };
        }
        assertTasklist(file, args);
        throw new Error("tasklist unavailable");
      },
    });
    assert.equal(partialVerifyFailed.ok, false);
    assert.deepEqual(partialVerifyFailed.killed, [], "复核失败时不能把已发出停止当作已退出");
    assert.match(partialVerifyFailed.reason ?? "", /严格复核也失败：tasklist unavailable/);
  }
}

// 12a. 关闭并重启的停止/复核失败必须在 spawn 前返回 killFailed。
//     注入进程查询与命令执行器，绝不操作本机真实 OrcaTerm。
{
  if (process.platform === "win32") {
    const dir = mkdtempSync(join(tmpdir(), "dsh-launch-restart-"));
    const target = join(dir, "OrcaTerm.exe");
    writeFileSync(target, "");
    const previousFetch = globalThis.fetch;
    const pid = 123456;

    const runRestart = async ({ stop, verify, ready = false, pids = [pid] }) => {
      let fetchCalls = 0;
      let stopCalls = 0;
      let verifyCalls = 0;
      let spawnCalls = 0;
      let snapshotCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls += 1;
        if (ready && fetchCalls > 1) {
          return {
            ok: true,
            status: 200,
            json: async () => [{ url: "http://tauri.localhost/" }],
          };
        }
        return { ok: false };
      };

      const result = await launchOrcaTermCdp({
        port: 19228,
        exe: target,
        restart: true,
        confirmRestart: true,
        timeoutMs: 1000,
        listRunningImpl: async (options) => {
          assert.equal(options.throwOnError, true, "启动前进程检查必须保持严格模式");
          assert.ok(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0);
          return pids.map((value) => ({ pid: value, name: "OrcaTerm.exe" }));
        },
        killPidsImpl: (wanted, options) => killOrcaTermPids(wanted, {
          ...options,
          timeoutMs: 100,
          describeProcesses: async (wantedPids, queryOptions) => {
            assert.ok(wantedPids.every((value) => pids.includes(value)));
            assert.equal(queryOptions.throwOnError, true, "关闭前身份查询必须保持严格模式");
            assert.ok(Number.isFinite(queryOptions.timeoutMs) && queryOptions.timeoutMs > 0);
            return wantedPids.map((value) => ({
              pid: value,
              name: "OrcaTerm.exe",
              path: target,
              createdAt: testCreatedAt,
            }));
          },
          execFileImpl: async (file, args) => {
            if (file === "taskkill") {
              stopCalls += 1;
              assert.deepEqual(args.slice(0, 2), ["/F", "/PID"], "只能按精确 PID 停止");
              return stop(args[2]);
            }
            assert.equal(file, "tasklist", "停止后必须用 tasklist 复核目标 PID");
            assert.deepEqual(args, ["/NH", "/FO", "CSV"]);
            verifyCalls += 1;
            return verify();
          },
        }),
        startProcessImpl: () => {
          spawnCalls += 1;
          const child = new EventEmitter();
          child.pid = 424242;
          child.exitCode = null;
          child.signalCode = null;
          child.unref = () => {};
          queueMicrotask(() => child.emit("spawn"));
          return child;
        },
        // cmd 外壳的 pid 没有意义：本次拉起的归属只能靠启动前后进程快照差集。
        snapshotImpl: async (options) => {
          assert.equal(options.throwOnError, true, "启动前后进程快照必须保持严格模式");
          assert.ok(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0);
          snapshotCalls += 1;
          return snapshotCalls === 1
            ? []
            : [{ pid: 424242, name: "OrcaTerm.exe", path: target, createdAt: testCreatedAt }];
        },
      });
      return { result, fetchCalls, stopCalls, verifyCalls, spawnCalls, snapshotCalls };
    };

    try {
      const stopFailed = await runRestart({
        stop: async () => { throw new Error("access denied"); },
        verify: async () => ({ stdout: tasklistRow("OrcaTerm.exe", pid), stderr: "" }),
      });
      assert.equal(stopFailed.result.ok, false);
      assert.equal(stopFailed.result.status, "killFailed");
      assert.match(stopFailed.result.detail ?? "", /停止 PID 123456 失败：access denied/);
      assert.equal(stopFailed.spawnCalls, 0, "Stop 失败不得 spawn");
      assert.equal(stopFailed.verifyCalls, 1, "Stop 失败分支也必须严格复核目标 PID");
      assert.equal(stopFailed.fetchCalls, 1, "Stop 失败不得进入启动轮询");

      const stopStderr = await runRestart({
        stop: async () => ({ stdout: "", stderr: "ERROR: access denied" }),
        verify: async () => ({ stdout: tasklistRow("OrcaTerm.exe", pid), stderr: "" }),
      });
      assert.equal(stopStderr.result.status, "killFailed", "Stop 的异常 stderr 不得当作成功");
      assert.match(stopStderr.result.detail ?? "", /停止 PID 123456 失败：ERROR: access denied/);
      assert.equal(stopStderr.spawnCalls, 0);
      assert.equal(stopStderr.verifyCalls, 1, "Stop stderr 异常后同样必须复核");

      const stillAlive = await runRestart({
        stop: async () => ({ stdout: "", stderr: "" }),
        verify: async () => ({ stdout: tasklistRow("OrcaTerm.exe", pid), stderr: "" }),
      });
      assert.equal(stillAlive.result.ok, false);
      assert.equal(stillAlive.result.status, "killFailed");
      assert.match(stillAlive.result.detail ?? "", /这些 PID 仍未退出：123456/);
      assert.ok(stillAlive.verifyCalls >= 1, "Stop 空输出后必须复核目标 PID");
      assert.equal(stillAlive.spawnCalls, 0, "停止后 PID 仍存在不得 spawn");
      assert.equal(stillAlive.fetchCalls, 1);

      const verifyFailed = await runRestart({
        stop: async () => ({ stdout: "", stderr: "" }),
        verify: async () => { throw new Error("tasklist unavailable"); },
      });
      assert.equal(verifyFailed.result.status, "killFailed");
      assert.match(verifyFailed.result.detail ?? "", /关闭后无法确认进程是否退出：tasklist unavailable/);
      assert.equal(verifyFailed.spawnCalls, 0, "复核失败不得 spawn");
      assert.equal(verifyFailed.fetchCalls, 1);

      const verifyMalformed = await runRestart({
        stop: async () => ({ stdout: "", stderr: "" }),
        verify: async () => ({ stdout: "unexpected output", stderr: "" }),
      });
      assert.equal(verifyMalformed.result.status, "killFailed", "复核输出异常不得当作 PID 已退出");
      assert.match(verifyMalformed.result.detail ?? "", /tasklist 输出为空或格式异常/);
      assert.equal(verifyMalformed.spawnCalls, 0);

      const verifyEmpty = await runRestart({
        stop: async () => ({ stdout: "", stderr: "" }),
        verify: async () => ({ stdout: "", stderr: "" }),
      });
      assert.equal(verifyEmpty.result.status, "killFailed", "tasklist 空输出不得当作 PID 已退出");
      assert.match(verifyEmpty.result.detail ?? "", /tasklist 输出为空或格式异常/);
      assert.equal(verifyEmpty.spawnCalls, 0);

      const partialStop = await runRestart({
        pids: [pid, pid + 1],
        stop: async (stoppedPid) => {
          if (stoppedPid === String(pid + 1)) throw new Error("access denied");
          return { stdout: "", stderr: "" };
        },
        verify: async () => ({ stdout: tasklistRow("OrcaTerm.exe", pid + 1), stderr: "" }),
      });
      assert.equal(partialStop.result.status, "killFailed", "部分停止失败必须 fail-closed");
      assert.match(partialStop.result.detail ?? "", /停止 PID 123457 失败：access denied/);
      assert.equal(partialStop.spawnCalls, 0, "部分停止失败不得 spawn");
      assert.equal(partialStop.stopCalls, 2);
      assert.equal(partialStop.verifyCalls, 1, "失败分支必须严格复核已停止的目标 PID");
      assert.equal(partialStop.fetchCalls, 1);

      const stopped = await runRestart({
        stop: async () => ({ stdout: "", stderr: "" }),
        verify: async () => ({ stdout: tasklistRow("chrome.exe", 1), stderr: "" }),
        ready: true,
      });
      assert.equal(stopped.result.ok, true, "tasklist 确认退出后应允许正常启动");
      assert.equal(stopped.result.status, "launched");
      assert.equal(stopped.result.pid, 424242, "归属 PID 必须来自启动前后差集，而不是 cmd 外壳的 child.pid");
      assert.deepEqual(stopped.result.pids, [424242]);
      assert.equal(stopped.snapshotCalls, 2, "启动前后各取一次进程快照");
      assert.equal(stopped.spawnCalls, 1);
      assert.equal(stopped.stopCalls, 1);
      assert.equal(stopped.verifyCalls, 1);
      assert.equal(stopped.fetchCalls, 2, "确认退出后应进入 CDP 就绪轮询");
    } finally {
      globalThis.fetch = previousFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// 12c. 启动总预算从串行入口计算：1ms/非法预算不得 spawn，查询与轮询超时后只按 child 句柄清理。
{
  if (process.platform === "win32") {
    const dir = mkdtempSync(join(tmpdir(), "dsh-launch-budget-"));
    const target = join(dir, "OrcaTerm.exe");
    writeFileSync(target, "");
    const previousFetch = globalThis.fetch;
    const abortableDeadPort = async (_url, { signal }) => new Promise((resolve) => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve({ ok: false });
      };
      const onAbort = () => finish();
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(finish, 1000);
      if (signal.aborted) finish();
    });
    const makeChild = (exitsOnKill) => {
      const child = new EventEmitter();
      child.pid = 424242;
      child.exitCode = null;
      child.signalCode = null;
      child.killCalls = 0;
      child.unref = () => {};
      child.kill = () => {
        child.killCalls += 1;
        if (exitsOnKill) queueMicrotask(() => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
        });
        return true;
      };
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };

    try {
      for (const timeoutMs of [1, 0, -5, Number.NaN, "bad"]) {
        let fetchCalls = 0;
        let listCalls = 0;
        let killCalls = 0;
        let spawnCalls = 0;
        globalThis.fetch = async (...args) => {
          fetchCalls += 1;
          return abortableDeadPort(...args);
        };
        const started = Date.now();
        const result = await launchOrcaTermCdp({
          port: 19229,
          exe: target,
          restart: true,
          confirmRestart: true,
          timeoutMs,
          listRunningImpl: async () => { listCalls += 1; return []; },
          killPidsImpl: async () => { killCalls += 1; return { ok: true, killed: [] }; },
          startProcessImpl: () => { spawnCalls += 1; return makeChild(true); },
        });
        const elapsed = Date.now() - started;
        assert.equal(result.status, "timeout", `预算 ${String(timeoutMs)} 应安全归一为超时`);
        assert.equal(result.ok, false);
        assert.equal(spawnCalls, 0, "预算耗尽后不得 spawn");
        assert.equal(listCalls, 0, "初始探测耗尽预算后不得继续进程查询");
        assert.equal(killCalls, 0);
        assert.ok(fetchCalls <= 1, "预算耗尽后不得继续后续 CDP 探测");
        assert.ok(elapsed < 2000, `1ms 预算不应被强制放大到 4 秒（实际 ${elapsed}ms）`);
      }

      let queryCalls = 0;
      let queryTimeoutMs = 0;
      let spawnCalls = 0;
      globalThis.fetch = async () => ({ ok: false });
      const queryStarted = Date.now();
      const queryTimeout = await launchOrcaTermCdp({
        port: 19229,
        exe: target,
        timeoutMs: 20,
        listRunningImpl: async (options) => {
          queryCalls += 1;
          queryTimeoutMs = options.timeoutMs;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return [];
        },
        startProcessImpl: () => { spawnCalls += 1; return makeChild(true); },
      });
      assert.equal(queryTimeout.status, "timeout");
      assert.equal(queryCalls, 1);
      assert.ok(queryTimeoutMs > 0 && queryTimeoutMs <= 20, "进程查询必须获得 remaining 预算");
      assert.ok(Date.now() - queryStarted < 2000);
      assert.equal(spawnCalls, 0, "进程查询耗尽总预算后不得 spawn");

      // 超时收尾：只按「启动前后差集」认定的 PID 走精确关停，cmd 外壳句柄不再用于 kill。
      for (const [label, identifyNew, killOk, expected] of [
        ["差集认不出新进程", false, true, "timeout"],
        ["认出新进程且关停成功", true, true, "timeout"],
        ["认出新进程但关停失败", true, false, "cleanupFailed"],
      ]) {
        let fetchCalls = 0;
        let spawnCalls = 0;
        let snapshotCalls = 0;
        let killCalls = 0;
        const killedPids = [];
        let child;
        globalThis.fetch = async (url, options) => {
          fetchCalls += 1;
          return fetchCalls === 1 ? { ok: false } : abortableDeadPort(url, options);
        };
        const started = Date.now();
        const result = await launchOrcaTermCdp({
          port: 19229,
          exe: target,
          timeoutMs: 40,
          listRunningImpl: async () => [],
          startProcessImpl: () => {
            spawnCalls += 1;
            child = makeChild(true);
            return child;
          },
          snapshotImpl: async () => {
            snapshotCalls += 1;
            if (snapshotCalls === 1 || !identifyNew) return [];
            return [{ pid: 424242, name: "OrcaTerm.exe", path: target, createdAt: testCreatedAt }];
          },
          killPidsImpl: async (wanted, options) => {
            killCalls += 1;
            killedPids.push(...wanted);
            assert.equal(options.expectExe, target, "关停必须带 exe 双重校验");
            return killOk
              ? { ok: true, killed: wanted }
              : { ok: false, killed: [], reason: "access denied" };
          },
        });
        assert.equal(spawnCalls, 1, `${label}：应发起且只发起一次启动`);
        assert.equal(child.killCalls, 0, `${label}：cmd 外壳句柄不得被当作 OrcaTerm 关停`);
        assert.equal(result.status, expected, `${label}：状态应为 ${expected}`);
        if (identifyNew) {
          assert.deepEqual(killedPids, [424242], `${label}：只关停差集认定的 PID，且只关一次`);
        } else {
          assert.equal(killCalls, 0, `${label}：认不出归属时绝不下发任何关停`);
        }
        assert.ok(Date.now() - started < 2000, "候选轮询不得强制等待 4 秒");
      }
    } finally {
      globalThis.fetch = previousFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// 13. 本次 spawn 的清理只绑定 child 对象/句柄，PID-only 条目一律忽略
{
  const makeChild = ({ killResult = true, exitOnKill = true } = {}) => {
    const child = new EventEmitter();
    child.pid = 424242;
    child.exitCode = null;
    child.signalCode = null;
    child.killCalls = 0;
    child.kill = () => {
      child.killCalls += 1;
      if (exitOnKill) {
        queueMicrotask(() => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
        });
      }
      return killResult;
    };
    return child;
  };

  const bound = makeChild();
  const boundResult = await cleanupSpawned([
    { child: bound, pid: 1, exe: "C:\\fake\\OrcaTerm.exe" },
    { child: bound, pid: 2, exe: "C:\\fake\\OrcaTerm.exe" },
  ]);
  assert.deepEqual(boundResult, { stopped: 1, total: 1 }, "重复 child 应去重，并使用 child 自身的 PID/句柄");
  assert.equal(bound.killCalls, 1);

  const pidOnly = await cleanupSpawned([{ pid: 123456, exe: "C:\\fake\\OrcaTerm.exe" }]);
  assert.deepEqual(pidOnly, { stopped: 0, total: 0 }, "无法证明所有权的推断 PID 不得进入清理");

  const exited = makeChild();
  exited.exitCode = 0;
  const exitedResult = await cleanupSpawned([{ child: exited }]);
  assert.deepEqual(exitedResult, { stopped: 1, total: 1 });
  assert.equal(exited.killCalls, 0, "已退出的 child 不得再按 PID 发送信号");

  const refused = makeChild({ killResult: false, exitOnKill: false });
  const refusedResult = await cleanupSpawned([{ child: refused }], { timeoutMs: 1000 });
  assert.deepEqual(refusedResult, { stopped: 0, total: 1 }, "kill 失败时不得 taskkill 兜底");
  assert.equal(refused.killCalls, 1);

  const hung = makeChild({ exitOnKill: false });
  const hungResult = await cleanupSpawned([{ child: hung }], { timeoutMs: 20 });
  assert.deepEqual(hungResult, { stopped: 0, total: 1 }, "等待超时必须安全放弃");

  if (process.platform === "win32") {
    const child = spawnNode(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const result = await cleanupSpawned([{ child, pid: child.pid }], { timeoutMs: 2000 });
    assert.deepEqual(result, { stopped: 1, total: 1 }, "真实 ChildProcess 句柄应能结束本次测试进程");
    assert.ok(child.exitCode !== null || child.signalCode !== null, "清理后测试进程应已退出");
  }
}

// 14. 并发启动调用必须串行，避免「检查已有实例 → spawn → 清理」交错
{
  if (process.platform === "win32") {
    const originalFetch = globalThis.fetch;
    let active = 0;
    let maxActive = 0;
    globalThis.fetch = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { ok: false };
    };
    try {
      const results = await Promise.all([
        launchOrcaTermCdp({ port: 19224, exe: "OrcaTerm.exe" }),
        launchOrcaTermCdp({ port: 19224, exe: "OrcaTerm.exe" }),
      ]);
      assert.equal(maxActive, 1, "同一时刻只能执行一个启动流程");
      assert.deepEqual(results.map((result) => result.status), ["noExe", "noExe"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
}

// 15. 进程快照与「启动前后差集」认定：宁可认不到，也不能认错别人的进程
{
  const row = (pid, name, path, createdAt) => `${pid}|${name}|${path}|${createdAt}`;

  if (process.platform === "win32") {
    const queried = [];
    const execFileImpl = async (file, args) => {
      queried.push({ file, args });
      return {
        stdout: [
          row(1001, "OrcaTerm.exe", "C:\\Apps\\OrcaTerm\\OrcaTerm.exe", testCreatedAt),
          row(1002, "OrcaTermCN.exe", "C:\\Apps\\OrcaTermCN\\OrcaTermCN.exe", testCreatedAt),
          "",
        ].join("\r\n"),
        stderr: "",
      };
    };
    const parsed = await snapshotOrcaTermProcesses({ throwOnError: true, execFileImpl });
    assert.equal(queried[0].file, "powershell.exe");
    assert.deepEqual(queried[0].args.slice(0, 2), ["-NoProfile", "-Command"]);
    assert.match(queried[0].args[2], /Get-CimInstance Win32_Process/, "快照必须走 CIM，拿到 CreationDate");
    assert.match(queried[0].args[2], /CreationDate/, "缺少 CreationDate 无法防 PID 复用");
    assert.match(queried[0].args[2], /Name like 'OrcaTerm%'/);
    assert.deepEqual(parsed.map((item) => item.pid), [1001, 1002]);

    for (const [label, stdout, stderr] of [
      ["缺少 CreationDate", row(1, "OrcaTerm.exe", "C:\\a\\OrcaTerm.exe", ""), ""],
      ["行字段缺失", "1|OrcaTerm.exe|C:\\a\\OrcaTerm.exe", ""],
      ["名称不符", row(1, "chrome.exe", "C:\\a\\chrome.exe", testCreatedAt), ""],
      ["PID 非法", row(0, "OrcaTerm.exe", "C:\\a\\OrcaTerm.exe", testCreatedAt), ""],
    ]) {
      await assert.rejects(
        snapshotOrcaTermProcesses({ throwOnError: true, execFileImpl: async () => ({ stdout, stderr }) }),
        /CIM 查询/,
        `${label} 在严格模式下必须失败（fail-closed）`,
      );
      assert.deepEqual(
        await snapshotOrcaTermProcesses({ execFileImpl: async () => ({ stdout, stderr }) }),
        [],
        `${label} 在非严格模式下应跳过异常行而不是抛错`,
      );
    }
    // stderr 非空：严格模式必须失败；非严格模式允许保留能解析的合法行
    // （启动前快照只用于差集基线，宁可放宽也不影响「认不到就不认领」的安全策略）。
    const noisyRow = row(1, "OrcaTerm.exe", "C:\\a\\OrcaTerm.exe", testCreatedAt);
    await assert.rejects(
      snapshotOrcaTermProcesses({
        throwOnError: true,
        execFileImpl: async () => ({ stdout: noisyRow, stderr: "Access denied" }),
      }),
      /CIM 查询/,
      "stderr 非空 在严格模式下必须失败（fail-closed）",
    );
    assert.deepEqual(
      (await snapshotOrcaTermProcesses({
        execFileImpl: async () => ({ stdout: noisyRow, stderr: "Access denied" }),
      })).map((item) => item.pid),
      [1],
      "stderr 非空 在非严格模式下应保留可解析的合法行",
    );
    await assert.rejects(
      snapshotOrcaTermProcesses({ throwOnError: true, execFileImpl: async () => { throw new Error("cim down"); } }),
      /cim down/,
      "严格模式下查询异常必须向上抛",
    );
  }

  const target = "C:\\Apps\\OrcaTerm\\OrcaTerm.exe";
  const after = [
    { pid: 2001, name: "OrcaTerm.exe", path: target, createdAt: testCreatedAt }, // 本次拉起
    { pid: 2002, name: "OrcaTerm.exe", path: target, createdAt: testCreatedAt }, // PID 已存在 → 排除
    { pid: 2003, name: "OrcaTermCN.exe", path: "D:\\Other\\OrcaTermCN.exe", createdAt: testCreatedAt }, // 路径不符
    { pid: 2004, name: "chrome.exe", path: target, createdAt: testCreatedAt }, // 名称不符
    { pid: 2005, name: "OrcaTerm.exe", path: target, createdAt: "" }, // 无创建时间
    { pid: 2006, name: "OrcaTerm.exe", path: target.replaceAll("\\", "/").toUpperCase(), createdAt: testCreatedAt }, // 大小写/分隔符差异
    { pid: 0, name: "OrcaTerm.exe", path: target, createdAt: testCreatedAt }, // 非法 PID
  ];
  const diff = await findNewOrcaTermProcesses({
    before: [{ pid: 2002 }],
    expectExe: target,
    snapshotImpl: async (options) => {
      assert.equal(options.throwOnError, true, "差集快照必须严格模式");
      return after;
    },
  });
  assert.equal(diff.ok, true);
  assert.deepEqual(diff.matched.map((item) => item.pid), [2001, 2006], "只认领「新出现 + 名称 + exe 路径」三者同时成立的进程");

  const noExpect = await findNewOrcaTermProcesses({
    before: [],
    expectExe: "",
    snapshotImpl: async () => after,
  });
  assert.deepEqual(noExpect.matched.map((item) => item.pid), [2001, 2002, 2003, 2006], "未指定目标 exe 时不做路径过滤，但仍需名称与创建时间");

  const failed = await findNewOrcaTermProcesses({
    snapshotImpl: async () => { throw new Error("snapshot unavailable"); },
  });
  assert.equal(failed.ok, false, "快照失败时不得返回 ok");
  assert.deepEqual(failed.matched, [], "认不出归属时不得返回任何 PID");
  assert.match(String(failed.error?.message ?? failed.error), /snapshot unavailable/);
}

console.log("LAUNCH TESTS PASSED");
