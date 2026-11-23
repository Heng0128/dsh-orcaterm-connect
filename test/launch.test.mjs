/**
 * launch-cdp.js 的单元测试（纯函数 + 失败路径，不真启动 OrcaTerm）。
 *
 * 直接运行：node test/launch.test.mjs
 * 全部通过时打印 `LAUNCH TESTS PASSED`。
 */
import assert from "node:assert/strict";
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
  listRunningOrcaTerm,
  runningOrcaTermPaths,
} from "../launch-cdp.js";
import { createService } from "../service.js";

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

// 7. 非法端口：不碰进程、直接报 badPort
{
  const r = await launchOrcaTermCdp({ port: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.status, "badPort");
}

// 8. 运行中进程列表：win32 上必须是数组（空也行）
{
  const running = await listRunningOrcaTerm();
  assert.ok(Array.isArray(running));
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

// 9. 子进程环境白名单：宿主的 WEBVIEW2_* / *_PROXY / NODE_* 一律不进子进程
//    （回归：全量继承 process.env 会让桌面端用另一份 WebView2 数据目录，抢 cookie 锁）
{
  const { env, stripped } = buildChildEnv(9223, {
    PATH: "C:\\Windows",
    TEMP: "C:\\Temp",
    WEBVIEW2_USER_DATA_FOLDER: "C:\\evil",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=1",
    HTTP_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    ALL_PROXY: "socks5://127.0.0.1:7897",
    NO_PROXY: "localhost",
    GE_PROXY: "http://1.2.3.4:8080",
    NODE_OPTIONS: "--max-old-space-size=4096",
    ORCATERM_CDP_PORT: "9223",
    DSH_FOO: "1",
    USERPROFILE: "C:\\Users\\x",
  });
  assert.equal(env[CDP_ENV_KEY], "--remote-debugging-port=9223");
  assert.equal(env.PATH, "C:\\Windows");
  assert.equal(env.USERPROFILE, "C:\\Users\\x");
  for (const key of [
    "WEBVIEW2_USER_DATA_FOLDER",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "GE_PROXY",
    "NODE_OPTIONS",
    "ORCATERM_CDP_PORT",
    "DSH_FOO",
  ]) {
    assert.equal(env[key], undefined, `${key} 不应出现在子进程环境里`);
  }
  assert.ok(stripped.includes("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"), "宿主自带的 CDP 参数必须被剔除后重写");
  assert.throws(() => buildChildEnv(0, {}), undefined, "非法端口应抛错");
}

// 10. 「关闭并重启」未二次确认 → needConfirm，且绝不产生任何进程操作
//     （端口用确定不存在的 19223，避免命中本机运行中的实例）
{
  const r = await launchOrcaTermCdp({ port: 19223, restart: true });
  assert.equal(r.ok, false);
  assert.equal(r.status, "needConfirm", `未确认重启应返回 needConfirm，实际 ${r.status}`);
  assert.match(r.detail ?? "", /确认/);
  assert.ok(Array.isArray(r.pids), "应把将被影响的 PID 如实回报给面板");
}

console.log("LAUNCH TESTS PASSED");
