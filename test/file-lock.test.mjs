import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { acquireFileLock, getLockDiagnostics, withFileLock, writeFileAtomic } from "../file-lock.js";

const execFileAsync = promisify(execFile);
const moduleUrl = new URL("../file-lock.js", import.meta.url).href;
const root = await mkdtemp(join(tmpdir(), "dsh-orcaterm-lock-"));
let checks = 0;
let failure = null;

function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}
function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

/** 同步替换 node:fs/promises 的具名导出，file-lock.js 的已绑定 import 也会使用替身。 */
async function mockFsMethod(method, replacement, fn) {
  const original = fsPromises[method];
  fsPromises[method] = (...args) => replacement(original, ...args);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fsPromises[method] = original;
    syncBuiltinESMExports();
  }
}

async function waitFor(check, label, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(label);
}

async function makeStaleLock(target, pid = 2_147_483_647) {
  const lockPath = `${target}.lock`;
  await writeFile(lockPath, JSON.stringify({ owner: "dead-owner", pid, createdAt: 1 }), { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);
  return lockPath;
}

try {
  // 1) 回调可验证所有权，成功/异常路径都释放锁与 guard。
  const basic = join(root, "basic.json");
  await withFileLock(basic, async (assertOwnership) => {
    eq(typeof assertOwnership, "function", "withFileLock 应向回调传所有权校验函数");
    await assertOwnership();
    ok(JSON.parse(await readFile(`${basic}.lock`, "utf8")).owner, "持锁期间应有 owner");
  });
  await assert.rejects(readFile(`${basic}.lock`), { code: "ENOENT" });
  checks += 1;
  const marker = new Error("callback failed");
  await assert.rejects(withFileLock(basic, async () => { throw marker; }), (error) => error === marker);
  await assert.rejects(readFile(`${basic}.lock`), { code: "ENOENT" });
  checks += 1;

  // 2) 已以 .lock 结尾的路径不再追加，避免 service.js 的双持锁。
  const double = join(root, "config.json.lock");
  await withFileLock(double, async () => {
    ok((await stat(double)).isFile(), "应直接锁住传入的 .lock 路径");
    await assert.rejects(readFile(`${double}.lock`), { code: "ENOENT" });
    checks += 1;
  });

  // 3) 旧 owner release 不能删除路径上的新 owner。
  const replaced = join(root, "replaced.json");
  const release = await acquireFileLock(replaced);
  await rm(`${replaced}.lock`);
  await writeFile(`${replaced}.lock`, JSON.stringify({ owner: "new-owner", pid: process.pid }));
  await release();
  eq(JSON.parse(await readFile(`${replaced}.lock`, "utf8")).owner, "new-owner", "旧 owner 不得误删新锁");
  await rm(`${replaced}.lock`);

  // 4) mtime 很旧但 PID 仍活跃时不得回收。
  const active = join(root, "active.json");
  await makeStaleLock(active, process.pid);
  await assert.rejects(acquireFileLock(active, { timeoutMs: 30, staleMs: 1 }), { code: "ELOCKED" });
  ok(JSON.parse(await readFile(`${active}.lock`, "utf8")).owner === "dead-owner", "活跃 PID 锁必须保留");
  await rm(`${active}.lock`);

  // 5) 回收者崩溃遗留的旧 guard 不能永久阻塞 stale 锁回收。
  const orphan = join(root, "orphan.json");
  await makeStaleLock(orphan);
  const orphanGuard = `${orphan}.lock.guard`;
  await mkdir(orphanGuard);
  const guardOld = new Date(Date.now() - 60_000);
  await utimes(orphanGuard, guardOld, guardOld);
  let orphanEntered = false;
  await withFileLock(orphan, async () => { orphanEntered = true; }, { staleMs: 1 });
  ok(orphanEntered, "旧 guard 与 stale 锁均应被回收");

  // 6) 心跳持续更新 mtime，长临界区不会因 staleMs 到期被其它进程回收。
  const heartbeat = join(root, "heartbeat.json");
  const heartbeatRelease = await acquireFileLock(heartbeat, { staleMs: 300 });
  const before = (await stat(`${heartbeat}.lock`)).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 220));
  const after = (await stat(`${heartbeat}.lock`)).mtimeMs;
  ok(after > before, "持锁期间心跳应更新锁 mtime");
  await heartbeatRelease();

  // 7) guard 阻塞使 release 失败后并发调用均失败；尝试收尾即停心跳、声明放弃，移除 guard 后重试可成功。
  const blocked = join(root, "release-guard.json");
  const blockedLock = `${blocked}.lock`;
  const blockedGuard = `${blockedLock}.guard`;
  const blockedRelease = await acquireFileLock(blocked, { staleMs: 120 });
  await mkdir(blockedGuard);
  try {
    const realNow = Date.now;
    let clockReads = 0;
    // 让首次等待在 deadline 后立即结束，避免真实等待 5 秒；guard 本身仍足够新鲜。
    Date.now = () => realNow() + (clockReads++ === 0 ? 0 : 10_000);
    let results;
    try {
      results = await Promise.allSettled([blockedRelease(), blockedRelease()]);
    } finally {
      Date.now = realNow;
    }
    eq(results.map((result) => result.status), ["rejected", "rejected"], "并发 release 应共享 guard 超时失败");
    eq(results.map((result) => result.reason.code), ["ELOCKED", "ELOCKED"], "guard 阻塞应返回 ELOCKED");
    ok((await stat(blockedGuard)).isDirectory(), "release 不得强删仍在使用的 guard");
    const blockedMeta = JSON.parse(await readFile(blockedLock, "utf8"));
    eq(blockedMeta.owner, blockedRelease.owner, "释放失败后锁仍归当前 owner");
    eq(blockedMeta.pid, null, "释放失败必须声明放弃所有权（pid 置空）");
    const blockedMtime = (await stat(blockedLock)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 220));
    eq((await stat(blockedLock)).mtimeMs, blockedMtime, "释放失败后心跳必须停止刷新 mtime");
    checks += 1;
    await assert.rejects(blockedRelease.assertOwnership(), { code: "ELOCKLOST" });
    checks += 1;
    await rm(blockedGuard, { recursive: true, force: true });
    await blockedRelease();
    await assert.rejects(readFile(blockedLock), { code: "ENOENT" });
    checks += 1;
    await blockedRelease();
  } finally {
    await rm(blockedGuard, { recursive: true, force: true });
    await blockedRelease().catch(() => {});
  }

  // 8) unlink 失败后本次尝试即停心跳、关句柄并声明放弃；并发重试只删除一次并只关闭一次句柄。
  const failing = join(root, "release-unlink.json");
  const failingLock = `${failing}.lock`;
  let failingRelease;
  let failUnlink = true;
  let unlinkCalls = 0;
  let closeCalls = 0;
  let heartbeatWrites = 0;
  try {
    await mockFsMethod("open", async (original, path, ...args) => {
      const handle = await original(path, ...args);
      if (path !== failingLock) return handle;
      const close = handle.close.bind(handle);
      const utimes = handle.utimes.bind(handle);
      handle.close = async (...closeArgs) => {
        closeCalls += 1;
        return close(...closeArgs);
      };
      handle.utimes = async (...utimesArgs) => {
        const result = await utimes(...utimesArgs);
        heartbeatWrites += 1;
        return result;
      };
      return handle;
    }, async () => {
      failingRelease = await acquireFileLock(failing, { staleMs: 120 });
      await mockFsMethod("unlink", async (original, path, ...args) => {
        if (path === failingLock) {
          unlinkCalls += 1;
          if (failUnlink) {
            failUnlink = false;
            const error = new Error("injected unlink failure");
            error.code = "EACCES";
            throw error;
          }
        }
        return original(path, ...args);
      }, async () => {
        await assert.rejects(failingRelease(), { code: "EACCES" });
        eq(unlinkCalls, 1, "首次 release 应只尝试删除一次");
        eq(closeCalls, 1, "删除失败后本次尝试结束必须关闭句柄");
        const failingMeta = JSON.parse(await readFile(failingLock, "utf8"));
        eq(failingMeta.owner, failingRelease.owner, "失败后锁仍归当前 owner");
        eq(failingMeta.pid, null, "删除失败必须声明放弃所有权（pid 置空）");
        const writesAfterFailure = heartbeatWrites;
        const mtimeAfterFailure = (await stat(failingLock)).mtimeMs;
        await new Promise((resolve) => setTimeout(resolve, 220));
        eq(heartbeatWrites, writesAfterFailure, "删除失败后心跳不得再刷新 mtime");
        eq((await stat(failingLock)).mtimeMs, mtimeAfterFailure, "删除失败后 mtime 必须冻结");
        checks += 1;
        await Promise.all([failingRelease(), failingRelease(), failingRelease()]);
        eq(unlinkCalls, 2, "并发重试不得重复删除");
        eq(closeCalls, 1, "重试成功不得重复关闭句柄");
        await assert.rejects(readFile(failingLock), { code: "ENOENT" });
        checks += 1;
        await failingRelease();
        eq(unlinkCalls, 2, "成功后的重复 release 不得再次删除");
        eq(closeCalls, 1, "成功后的重复 release 不得再次关闭句柄");
      });
    });
  } finally {
    failUnlink = false;
    if (failingRelease) await failingRelease().catch(() => {});
  }

  // 9) withFileLock 首次 release 瞬态失败后应重试成功，且不得递归重跑回调。
  const transient = join(root, "with-lock-transient.json");
  const transientLock = `${transient}.lock`;
  let transientUnlinkCalls = 0;
  let transientCallbackCalls = 0;
  try {
    await mockFsMethod("unlink", async (original, path, ...args) => {
      if (path === transientLock) {
        transientUnlinkCalls += 1;
        if (transientUnlinkCalls === 1) {
          const error = new Error("injected transient release failure");
          error.code = "EBUSY";
          throw error;
        }
      }
      return original(path, ...args);
    }, async () => {
      const value = await withFileLock(transient, async (assertOwnership) => {
        transientCallbackCalls += 1;
        await assertOwnership();
        return "completed";
      });
      eq(value, "completed", "release 重试成功后应返回回调结果");
    });
    eq(transientUnlinkCalls, 2, "首次 release 瞬态失败后应恰好重试一次");
    eq(transientCallbackCalls, 1, "release 重试不得递归重跑回调");
    await assert.rejects(readFile(transientLock), { code: "ENOENT" });
    checks += 1;
  } finally {
    await rm(transientLock, { force: true });
    await rm(`${transientLock}.guard`, { recursive: true, force: true });
  }

  // 10) release 持续失败必须有界传播；最终失败后停心跳、关句柄、声明放弃，锁可被 stale 回收打破死结。
  const persistent = join(root, "with-lock-persistent.json");
  const persistentLock = `${persistent}.lock`;
  const persistentErrors = [];
  let persistentReleaseCalls = 0;
  let persistentCallbackCalls = 0;
  let persistentCloseCalls = 0;
  let persistentHeartbeatWrites = 0;
  let persistentHandle;
  let failPersistentUnlink = true;
  let heartbeatTimer = null;
  let heartbeatCleared = false;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  try {
    globalThis.setInterval = (...args) => { heartbeatTimer = realSetInterval(...args); return heartbeatTimer; };
    globalThis.clearInterval = (id) => {
      if (id === heartbeatTimer) heartbeatCleared = true;
      return realClearInterval(id);
    };
    await mockFsMethod("open", async (original, path, ...args) => {
      const handle = await original(path, ...args);
      if (path !== persistentLock) return handle;
      persistentHandle = handle;
      const close = handle.close.bind(handle);
      const utimes = handle.utimes.bind(handle);
      handle.close = async (...closeArgs) => {
        persistentCloseCalls += 1;
        return close(...closeArgs);
      };
      handle.utimes = async (...utimesArgs) => {
        const result = await utimes(...utimesArgs);
        persistentHeartbeatWrites += 1;
        return result;
      };
      return handle;
    }, async () => {
      await mockFsMethod("unlink", async (original, path, ...args) => {
        if (path === persistentLock) {
          persistentReleaseCalls += 1;
          if (failPersistentUnlink) {
            const error = new Error(`injected persistent release failure ${persistentReleaseCalls}`);
            error.code = "EACCES";
            persistentErrors.push(error);
            throw error;
          }
        }
        return original(path, ...args);
      }, async () => {
        await assert.rejects(
          withFileLock(persistent, async () => {
            persistentCallbackCalls += 1;
            return "must-not-return";
          }, { staleMs: 120 }),
          (error) => error === persistentErrors.at(-1),
        );
        checks += 1;
        eq(persistentReleaseCalls, 3, "持续 release 失败必须限为三次尝试，不得无限自旋");
        eq(persistentCallbackCalls, 1, "release 失败不得递归重跑回调");
        eq(persistentCloseCalls, 1, "最终 release 失败后必须关闭句柄");
        ok(heartbeatCleared, "最终 release 失败后必须清除心跳定时器");
        const persistentMeta = JSON.parse(await readFile(persistentLock, "utf8"));
        ok(persistentMeta.owner, "最终 release 失败后锁仍归当前 owner");
        eq(persistentMeta.pid, null, "最终 release 失败必须声明放弃所有权（pid 置空）");
        await assert.rejects(stat(`${persistentLock}.guard`), { code: "ENOENT" });
        checks += 1;
        const writesBeforeWait = persistentHeartbeatWrites;
        const mtimeBeforeWait = (await stat(persistentLock)).mtimeMs;
        await new Promise((resolve) => setTimeout(resolve, 220));
        eq(persistentHeartbeatWrites, writesBeforeWait, "最终 release 失败后心跳不得再刷新");
        eq((await stat(persistentLock)).mtimeMs, mtimeBeforeWait, "最终 release 失败后 mtime 必须冻结");
        checks += 1;
        // 关键回归：放弃后锁必须能被 stale 回收，打破“心跳不停 + 存活 PID”造成的 ELOCKED 死结。
        failPersistentUnlink = false;
        const reclaimedRelease = await acquireFileLock(persistent, { timeoutMs: 1_000, staleMs: 1 });
        ok(true, "放弃所有权后的锁必须可被 stale 回收重新获取");
        await reclaimedRelease();
        await assert.rejects(readFile(persistentLock), { code: "ENOENT" });
        checks += 1;
      });
    });
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    failPersistentUnlink = false;
    await rm(persistentLock, { force: true });
    await rm(`${persistentLock}.guard`, { recursive: true, force: true });
    if (persistentHandle) await persistentHandle.close().catch(() => {});
  }

  // 11) 回调自身失败时，release 持续失败不得掩盖原异常，并提供有界清理入口。
  const operationFailure = join(root, "with-lock-operation-failure.json");
  const operationFailureLock = `${operationFailure}.lock`;
  const callbackError = new Error("callback failed before release");
  const releaseError = new Error("release failed after callback");
  releaseError.code = "EACCES";
  let operationReleaseCalls = 0;
  let operationCallbackCalls = 0;
  let operationCloseCalls = 0;
  let operationHandle;
  try {
    await mockFsMethod("open", async (original, path, ...args) => {
      const handle = await original(path, ...args);
      if (path !== operationFailureLock) return handle;
      operationHandle = handle;
      const close = handle.close.bind(handle);
      handle.close = async (...closeArgs) => {
        operationCloseCalls += 1;
        return close(...closeArgs);
      };
      return handle;
    }, async () => {
      await mockFsMethod("unlink", async (original, path, ...args) => {
        if (path === operationFailureLock) {
          operationReleaseCalls += 1;
          throw releaseError;
        }
        return original(path, ...args);
      }, async () => {
        await assert.rejects(
          withFileLock(operationFailure, async () => {
            operationCallbackCalls += 1;
            throw callbackError;
          }),
          (error) => error === callbackError,
        );
        checks += 1;
        eq(operationReleaseCalls, 3, "回调失败后 release 仍须有界重试");
        await assert.rejects(callbackError.releaseLock.assertOwnership(), { code: "ELOCKLOST" });
        checks += 1;
        // 清理入口仍可用且有界：再调用一次只产生一次新的尝试。
        await assert.rejects(callbackError.releaseLock(), releaseError);
        eq(operationReleaseCalls, 4, "清理入口的重复调用不得无限自旋");
        eq(operationCloseCalls, 1, "清理入口重复调用不得重复关闭句柄");
      });
    });
    eq(operationCallbackCalls, 1, "回调失败不得递归重跑");
    eq(callbackError.releaseError, releaseError, "原异常须保留最终 release 错误");
    eq(typeof callbackError.releaseLock, "function", "原异常须提供后续释放入口");
    eq(operationCloseCalls, 1, "release 最终失败后必须关闭句柄");
    const operationMeta = JSON.parse(await readFile(operationFailureLock, "utf8"));
    ok(operationMeta.owner, "回调与 release 均失败时仍须保留 owner 锁");
    eq(operationMeta.pid, null, "回调与 release 均失败时必须声明放弃所有权");
  } finally {
    await rm(operationFailureLock, { force: true });
    await rm(`${operationFailureLock}.guard`, { recursive: true, force: true });
    if (operationHandle) await operationHandle.close().catch(() => {});
  }

  // 12) 回调失败但 release 仅瞬态失败时，重试后须清理锁且保留原异常。
  const operationTransient = join(root, "with-lock-operation-transient.json");
  const operationTransientLock = `${operationTransient}.lock`;
  const operationTransientError = new Error("callback failed with transient release");
  let operationTransientReleaseCalls = 0;
  await mockFsMethod("unlink", async (original, path, ...args) => {
    if (path === operationTransientLock) {
      operationTransientReleaseCalls += 1;
      if (operationTransientReleaseCalls === 1) {
        const error = new Error("injected transient release failure after callback");
        error.code = "EBUSY";
        throw error;
      }
    }
    return original(path, ...args);
  }, async () => {
    await assert.rejects(
      withFileLock(operationTransient, async () => { throw operationTransientError; }),
      (error) => error === operationTransientError,
    );
  });
  eq(operationTransientReleaseCalls, 2, "回调失败后的瞬态 release 失败应重试一次");
  eq(operationTransientError.releaseError, undefined, "释放最终成功时不应挂 release 错误");
  await assert.rejects(readFile(operationTransientLock), { code: "ENOENT" });
  checks += 1;

  // 13) guard 在两次 lstat 之间被新 owner 替换时，最终身份/mtime 校验必须保住新 guard。
  const aba = join(root, "guard-aba.json");
  const abaLock = `${aba}.lock`;
  const abaGuard = `${abaLock}.guard`;
  await makeStaleLock(aba);
  await mkdir(abaGuard);
  const abaGuardOld = new Date(Date.now() - 60_000);
  await utimes(abaGuard, abaGuardOld, abaGuardOld);
  let guardReplaced = false;
  try {
    await mockFsMethod("lstat", async (original, path, ...args) => {
      const before = await original(path, ...args);
      if (path === abaGuard && !guardReplaced) {
        guardReplaced = true;
        await rm(abaGuard, { recursive: true, force: true });
        await mkdir(abaGuard);
        const fresh = new Date();
        await utimes(abaGuard, fresh, fresh);
      }
      return before;
    }, async () => {
      await assert.rejects(acquireFileLock(aba, { timeoutMs: 50, staleMs: 1 }), { code: "ELOCKED" });
    });
    ok(guardReplaced, "测试应确定性地在两次 guard 检查之间替换 owner");
    ok((await stat(abaGuard)).isDirectory(), "旧删除者不得误删新 owner 的 guard");
    eq(JSON.parse(await readFile(abaLock, "utf8")).owner, "dead-owner", "guard 被替换时不得回收 stale 锁");
  } finally {
    await rm(abaGuard, { recursive: true, force: true });
    await rm(abaLock, { force: true });
  }

  // 13) 所有权丢失后，关键写入必须在 rename 前失败且不产生半成品。
  const guarded = join(root, "guarded.json");
  await writeFile(guarded, "original");
  await withFileLock(guarded, async (assertOwnership) => {
    await rm(`${guarded}.lock`);
    await writeFile(`${guarded}.lock`, JSON.stringify({ owner: "replacement", pid: process.pid }));
    await assert.rejects(assertOwnership(), { code: "ELOCKLOST" });
    checks += 1;
    await assert.rejects(
      writeFileAtomic(guarded, "must-not-land", 0o600, { beforeRename: assertOwnership }),
      { code: "ELOCKLOST" },
    );
    checks += 1;
    eq(await readFile(guarded, "utf8"), "original", "所有权失效时不得替换数据文件");
  });
  eq(JSON.parse(await readFile(`${guarded}.lock`, "utf8")).owner, "replacement", "失效 owner release 应保留新锁");
  ok(!(await readdir(root)).some((name) => name.startsWith("guarded.json.tmp-")), "失败写入不得遗留临时文件");
  await rm(`${guarded}.lock`);

  // 14) 多进程从同一个 stale 锁开始并发累加，验证互斥、stale 回收与原子写入。
  const concurrent = join(root, "concurrent");
  await mkdir(concurrent);
  const counterFile = join(concurrent, "counter.json");
  await makeStaleLock(counterFile);
  const childScript = `
    const { readFile } = await import("node:fs/promises");
    const { withFileLock, writeFileAtomic } = await import(${JSON.stringify(moduleUrl)});
    const file = process.argv[1];
    for (let i = 0; i < 25; i += 1) {
      await withFileLock(file, async (assertOwnership) => {
        let value = 0;
        try { value = JSON.parse(await readFile(file, "utf8")).value; } catch {}
        await new Promise((resolve) => setTimeout(resolve, 2));
        await writeFileAtomic(file, JSON.stringify({ value: value + 1 }), 0o600, { beforeRename: assertOwnership });
      }, { staleMs: 200, timeoutMs: 15_000, pollMs: 1 });
    }
  `;
  await Promise.all(Array.from({ length: 4 }, () => execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", childScript, counterFile],
    // Windows 定时器粒度约 15ms，pollMs=1 在 4 进程争锁时会退化为 ~15ms/轮：
    // 100 次加锁实测约 50s，故超时须显著高于 Linux 经验值。
    { timeout: 180_000 },
  )));
  eq(JSON.parse(await readFile(counterFile, "utf8")).value, 100, "并发/stale 回收不得丢更新或重复累加");
  eq(await readdir(concurrent), ["counter.json"], "完成后不得遗留锁、guard 或临时文件");

  // 15) 同进程并发 acquire/release 同样保持互斥。
  // Windows 定时器粒度约 15ms：8 路争抢 160 次加锁，单个等待方排队时间远高于 Linux，
  // 故显式放宽 acquire 超时；staleMs 也不再取 100ms（与 33ms 心跳过近会互相误判陈旧）。
  const local = join(root, "local.json");
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let i = 0; i < 20; i += 1) {
      await withFileLock(local, async (assertOwnership) => {
        await assertOwnership();
        await writeFileAtomic(local, String(i), 0o600, { beforeRename: assertOwnership });
      }, { staleMs: 2_000, pollMs: 1, timeoutMs: 120_000 });
    }
  }));
  ok(!(await readdir(root)).some((name) => name.startsWith("local.json.tmp-")), "同进程并发不得遗留临时文件");

  // 16) unlink 失败 + 句柄 truncate 失败：降级链先按 identity 重开句柄再写，仍失败则按 identity unlink。
  const degraded = join(root, "release-degrade.json");
  const degradedLock = `${degraded}.lock`;
  let degradeUnlinkCalls = 0;
  let failDegradeUnlink = true;
  try {
    await mockFsMethod("open", async (original, path, ...args) => {
      const handle = await original(path, ...args);
      if (path !== degradedLock) return handle;
      handle.truncate = async () => {
        const error = new Error("injected truncate failure");
        error.code = "EPERM";
        throw error;
      };
      return handle;
    }, async () => {
      await mockFsMethod("unlink", async (original, path, ...args) => {
        if (path === degradedLock) {
          degradeUnlinkCalls += 1;
          if (failDegradeUnlink) {
            failDegradeUnlink = false;
            const error = new Error("injected unlink failure");
            error.code = "EACCES";
            throw error;
          }
        }
        return original(path, ...args);
      }, async () => {
        const release = await acquireFileLock(degraded, { staleMs: 120 });
        await release();
        checks += 1;
        await assert.rejects(readFile(degradedLock), { code: "ENOENT" });
        checks += 1;
        eq(degradeUnlinkCalls, 2, "标记写失败后应按 identity 降级删除锁");
        const diagnostics = getLockDiagnostics().filter((entry) => entry.lockPath === degradedLock);
        eq(diagnostics.length, 1, "标记写失败必须留下可诊断记录");
        eq(diagnostics[0].reason, "abandon-marker-unlinked", "诊断应区分降级成功与彻底失败");
        ok(diagnostics[0].errors.includes("EPERM"), "诊断应包含句柄写失败的错误码");
        const reclaimed = await acquireFileLock(degraded, { timeoutMs: 1_000, staleMs: 1 });
        await reclaimed();
        checks += 1;
        await assert.rejects(readFile(degradedLock), { code: "ENOENT" });
        checks += 1;
      });
    });
  } finally {
    failDegradeUnlink = false;
    await rm(degradedLock, { force: true });
    await rm(`${degradedLock}.guard`, { recursive: true, force: true });
  }

  // 17) 标记写与降级 unlink 均失败：release 必须报错且状态可诊断；后续 acquire 行为符合设计。
  const deadlocked = join(root, "release-deadlock.json");
  const deadlockedLock = `${deadlocked}.lock`;
  let deadlockUnlinkCalls = 0;
  try {
    await mockFsMethod("open", async (original, path, ...args) => {
      const handle = await original(path, ...args);
      if (path !== deadlockedLock) return handle;
      handle.truncate = async () => {
        const error = new Error("injected truncate failure");
        error.code = "EPERM";
        throw error;
      };
      return handle;
    }, async () => {
      await mockFsMethod("unlink", async (original, path, ...args) => {
        if (path === deadlockedLock) {
          deadlockUnlinkCalls += 1;
          const error = new Error(`injected persistent unlink failure ${deadlockUnlinkCalls}`);
          error.code = "EACCES";
          throw error;
        }
        return original(path, ...args);
      }, async () => {
        const release = await acquireFileLock(deadlocked, { staleMs: 120 });
        let releaseError = null;
        try {
          await release();
        } catch (error) {
          releaseError = error;
        }
        eq(releaseError?.code, "EACCES", "全部降级失败后 release 必须报错，不得无声成功");
        ok(releaseError?.lockDiagnostic, "释放错误必须携带可诊断快照");
        eq(releaseError?.lockDiagnostic?.reason, "abandon-marker-failed", "诊断应标明放弃标记彻底失败");
        const meta = JSON.parse(await readFile(deadlockedLock, "utf8"));
        eq(meta.owner, release.owner, "全部降级失败后锁仍归当前 owner");
        eq(meta.pid, process.pid, "全部降级失败后不得伪造放弃标记");
        const diagnostics = getLockDiagnostics().filter((entry) => entry.lockPath === deadlockedLock);
        eq(diagnostics.length, 1, "彻底失败必须留下恰好一条诊断记录");
        ok(diagnostics[0].errors.length >= 2, "诊断应收集各降级步骤的错误码");
        const callsBeforeAcquire = deadlockUnlinkCalls;
        await assert.rejects(acquireFileLock(deadlocked, { timeoutMs: 150, staleMs: 1 }), { code: "ELOCKED" });
        checks += 1;
        ok(deadlockUnlinkCalls > callsBeforeAcquire, "acquire 等待窗口内应继续尝试按 identity 清理");
        const stillOurs = JSON.parse(await readFile(deadlockedLock, "utf8"));
        eq(stillOurs.owner, release.owner, "acquire 不得误删仍归属我们的锁");
        eq(stillOurs.pid, process.pid, "acquire 等待不得改动锁内容");
      });
    });
  } finally {
    await rm(deadlockedLock, { force: true });
    await rm(`${deadlockedLock}.guard`, { recursive: true, force: true });
  }

  // 18) owned 锁内容损坏（identity 匹配但 JSON.parse 失败）：release 必须留明确诊断并按
  // identity 清理，不得静默成功；foreign 坏内容锁则不得被删除。
  const corrupted = join(root, "corrupted-content.json");
  const corruptedLock = `${corrupted}.lock`;
  const corruptedRelease = await acquireFileLock(corrupted, { staleMs: 120 });
  // writeFile 以 "w" 截断同一路径，inode 不变，模拟持锁期间内容被写坏。
  await writeFile(corruptedLock, "{ not-json", "utf8");
  await assert.rejects(corruptedRelease.assertOwnership(), { code: "ELOCKLOST" });
  checks += 1;
  await corruptedRelease();
  await assert.rejects(readFile(corruptedLock), { code: "ENOENT" });
  checks += 1;
  const corruptedDiags = getLockDiagnostics().filter((entry) => entry.lockPath === corruptedLock);
  eq(corruptedDiags.length, 1, "内容损坏必须留下恰好一条诊断");
  eq(corruptedDiags[0].reason, "content-corrupted", "诊断应区分内容损坏与普通失败");

  const foreignBroken = join(root, "foreign-broken.json");
  const foreignBrokenLock = `${foreignBroken}.lock`;
  const foreignRelease = await acquireFileLock(foreignBroken);
  await rm(foreignBrokenLock);
  await writeFile(foreignBrokenLock, "garbage-not-json", "utf8");
  await foreignRelease();
  eq(
    await readFile(foreignBrokenLock, "utf8"),
    "garbage-not-json",
    "foreign 坏内容锁不得被当作自己的锁删除",
  );
  await rm(foreignBrokenLock);

  // 19) settle 等待心跳超时后，迟到的在途心跳不得刷新已回退的 mtime、不得复活 stale 计时。
  // 用 lstat 闸门把首次心跳卡在途中；真实等待 2s 超时后 3s 放行，模拟 heartbeatBusy 晚到。
  const late = join(root, "heartbeat-late.json");
  const lateLock = `${late}.lock`;
  let tickBlocked = false;
  let gateResolve = null;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  let lateHandle = null;
  const lateUtimesCalls = [];
  try {
    await mockFsMethod("lstat", async (original, path, ...args) => {
      if (path === lateLock && !tickBlocked) {
        tickBlocked = true;
        await gate;
      }
      return original(path, ...args);
    }, async () => {
      await mockFsMethod("open", async (original, path, ...args) => {
        const handle = await original(path, ...args);
        if (path !== lateLock) return handle;
        lateHandle = handle;
        const utimes = handle.utimes.bind(handle);
        handle.utimes = async (...utimesArgs) => {
          lateUtimesCalls.push(utimesArgs.map(String));
          return utimes(...utimesArgs);
        };
        return handle;
      }, async () => {
        let failLateUnlink = true;
        let firstUnlinkDelayed = false;
        await mockFsMethod("unlink", async (original, path, ...args) => {
          if (path === lateLock && failLateUnlink) {
            failLateUnlink = false;
            if (!firstUnlinkDelayed) {
              firstUnlinkDelayed = true;
              // 拉宽“超时决策 → settle 停心跳”的窗口，保证迟到心跳落在窗口内恢复。
              await new Promise((resolve) => setTimeout(resolve, 3_000));
            }
            const error = new Error("injected unlink failure");
            error.code = "EACCES";
            throw error;
          }
          return original(path, ...args);
        }, async () => {
          const lateRelease = await acquireFileLock(late, { staleMs: 120 });
          await waitFor(() => tickBlocked, "心跳应进入在途阻塞状态");
          let releaseError = null;
          const releasePromise = lateRelease().catch((error) => { releaseError = error; });
          // HEARTBEAT_WAIT_TIMEOUT_MS 为 2s；2.3s 放行闸门，确保心跳在超时之后、
          // settle 停心跳之前恢复（此时它必须因 generation 已变而放弃 utimes）。
          setTimeout(() => gateResolve(), 2_300);
          await releasePromise;
          eq(releaseError?.code, "EACCES", "注入的 unlink 失败应照常传播");
          const lateDiags = getLockDiagnostics().filter((entry) => entry.lockPath === lateLock);
          ok(
            lateDiags.some((entry) => entry.reason === "heartbeat-wait-timeout"),
            "心跳等待超时必须留下诊断",
          );
          const lateMeta = JSON.parse(await readFile(lateLock, "utf8"));
          eq(lateMeta.pid, null, "放弃标记必须保持（pid 置空）");
          const mtimeAfterRelease = (await stat(lateLock)).mtimeMs;
          await new Promise((resolve) => setTimeout(resolve, 100));
          eq(lateUtimesCalls.length, 0, "超时后迟到的心跳不得调用 utimes 刷新 mtime");
          eq((await stat(lateLock)).mtimeMs, mtimeAfterRelease, "超时后锁 mtime 必须保持冻结");
          checks += 1;
          // 若 mtime 被迟到心跳刷新为 now，staleMs:1 的回收会被拒绝而超时。
          const reclaimed = await acquireFileLock(late, { timeoutMs: 1_000, staleMs: 1 });
          await reclaimed();
          await assert.rejects(readFile(lateLock), { code: "ENOENT" });
          checks += 1;
        });
      });
    });
  } finally {
    gateResolve?.();
    await rm(lateLock, { force: true });
    await rm(`${lateLock}.guard`, { recursive: true, force: true });
    if (lateHandle) await lateHandle.close().catch(() => {});
  }

  // 20) 诊断表必须有界：反复制造失败条目，超限淘汰最旧， newest 保留。
  const diagDir = join(root, "diag");
  await mkdir(diagDir);
  const diagPaths = [];
  try {
    await mockFsMethod("open", async (original, path, ...args) => {
      const handle = await original(path, ...args);
      if (dirname(path) === diagDir && path.endsWith(".lock")) {
        handle.truncate = async () => {
          const error = new Error("injected truncate failure");
          error.code = "EPERM";
          throw error;
        };
      }
      return handle;
    }, async () => {
      await mockFsMethod("unlink", async (original, path, ...args) => {
        if (dirname(path) === diagDir && path.endsWith(".lock")) {
          const error = new Error("injected unlink failure");
          error.code = "EACCES";
          throw error;
        }
        return original(path, ...args);
      }, async () => {
        const total = 80;
        for (let index = 0; index < total; index += 1) {
          const target = join(diagDir, `f${String(index).padStart(2, "0")}.json`);
          diagPaths.push(target);
          const release = await acquireFileLock(target, { staleMs: 120 });
          await assert.rejects(release(), { code: "EACCES" });
        }
        const all = getLockDiagnostics();
        ok(all.length <= 64, `诊断表须有界（当前 ${all.length} 条）`);
        const ours = all.filter((entry) => dirname(entry.lockPath) === diagDir);
        ok(ours.length <= 64, `本组诊断须受限于上限（当前 ${ours.length} 条）`);
        ok(
          !ours.some((entry) => entry.lockPath === `${diagPaths[0]}.lock`),
          "超出上限时最旧条目应被淘汰",
        );
        ok(
          ours.some((entry) => entry.lockPath === `${diagPaths[total - 1]}.lock`),
          "最新条目必须保留",
        );
        const lastEntry = all.find((entry) => entry.lockPath === `${diagPaths[total - 1]}.lock`);
        eq(lastEntry?.reason, "abandon-marker-failed", "淘汰不应改变条目的诊断语义");
      });
    });
  } finally {
    await rm(diagDir, { recursive: true, force: true });
  }
} catch (error) {
  failure = error;
  console.error("[file-lock.test] 失败现场：", error);
  throw error;
} finally {
  try {
    await rm(root, { recursive: true, force: true });
  } catch (cleanupError) {
    // 清理失败不能掩盖真正的断言/锁错误。
    if (failure && cleanupError?.code === "ENOTEMPTY") console.error("[file-lock.test] 清理残留：", cleanupError);
    else throw cleanupError;
  }
}

console.log(`[file-lock.test] 全部通过（${checks} 项）`);
