/**
 * 轻量跨进程文件锁：wx 原子建锁、心跳、活跃 PID 校验、陈旧锁回收与 owner 校验。
 * 只保护同一台机器上的短临界区，不替代业务数据本身的校验。
 *
 * 残余理论风险：平台没有“按 inode 原子 unlink”，所有删除都是 lstat 指纹复核 + unlink
 * 两步，二者之间存在 ABA 窗口；配合删除 guard 可挡住遵守协议的进程，但不遵守协议、
 * 直接 rm+重建的外部进程无法完全根除（详见 unlinkByIdentityOnce 注释）。
 */
import { randomUUID } from "node:crypto";
import { mkdir, lstat, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RELEASE_RETRY_ATTEMPTS = 3;
const RELEASE_RETRY_DELAY_MS = 10;
const isMissing = (error) => error?.code === "ENOENT";
/**
 * Windows 上 fs.lstat() 报告的 st_dev 恒为 0，而文件句柄的 fstat（handle.stat()）报告的是卷序列号，
 * 二者指向同一文件却不相等。旧实现无条件比较 dev，导致"盘上锁"与"句柄 identity"永远判为不同，
 * readOwnedLock() 恒返回 foreign、removeOwnedLock() 静默跳过删除，表现为 release 成功但锁文件残留，
 * 同进程后续 acquire 一路等到 deadline 抛 ELOCKED。这里规定：只有双方 dev 都有效（非 0）时才作为判据，
 * 任一方不可用时退化为 inode 比较（同一路径场景下 inode 已足以识别）。
 */
const sameDevice = (a, b) => (a?.dev && b?.dev ? a.dev === b.dev : true);
const sameIdentity = (a, b) => Boolean(a && b && a.ino === b.ino && sameDevice(a, b));
// 心跳收尾等待上限：心跳只是 lstat+utimes，正常毫秒级返回；超时后继续释放流程，避免 release 被无限拖住。
const HEARTBEAT_WAIT_TIMEOUT_MS = 2_000;

/**
 * 本进程内“放弃标记写失败”诊断表：lockPath -> { identity, reason, errors, at }。
 * 既供 getLockDiagnostics() 读取，也让同进程后续 acquire 在等待窗口内依据其中的
 * identity 继续尝试清理仍未删除的锁（跨进程只能依赖 stale 回收与 pid 判活）。
 */
const abandonedLockDiagnostics = new Map();
// 异常路径反复失败会让诊断表无限增长；超限按 at 淘汰最旧条目（同刻按插入序）。
const ABANDONED_LOCK_DIAGNOSTICS_LIMIT = 64;

function recordAbandonedLock(lockPath, identity, reason, errors = []) {
  const entry = {
    lockPath,
    identity,
    reason,
    at: Date.now(),
    errors: errors.map((error) => error?.code || String(error?.message || error)),
  };
  abandonedLockDiagnostics.set(lockPath, entry);
  while (abandonedLockDiagnostics.size > ABANDONED_LOCK_DIAGNOSTICS_LIMIT) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, value] of abandonedLockDiagnostics) {
      if (value.at < oldestAt) {
        oldestAt = value.at;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    abandonedLockDiagnostics.delete(oldestKey);
  }
  return entry;
}

/** 只读快照，供测试与运维诊断使用。 */
export function getLockDiagnostics() {
  return [...abandonedLockDiagnostics.values()].map((entry) => ({
    lockPath: entry.lockPath,
    reason: entry.reason,
    at: entry.at,
    errors: [...entry.errors],
    identity: { dev: entry.identity.dev, ino: entry.identity.ino },
  }));
}

function lockPathFor(filePath) {
  const path = String(filePath);
  // service.js 历史上会传入 `${configFile}.lock`；再次追加会形成无意义的双持锁。
  return path.endsWith(".lock") ? path : `${path}.lock`;
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但当前用户无权发信号，仍应视为活跃 owner。
    return error?.code === "EPERM";
  }
}

function lockLostError(lockPath) {
  const error = new Error(`文件锁所有权已失效：${lockPath}`);
  error.code = "ELOCKLOST";
  return error;
}

/**
 * 串行化锁删除。两个进程同时回收同一个 stale 锁时，只有一个能进入删除阶段；
 * 它删除旧锁后，另一个进程不能再次 unlink 路径，从而不会误删刚创建的新 owner 锁。
 */
async function removeStaleDeletionGuard(guardPath) {
  try {
    const before = await lstat(guardPath);
    // 正常删除阶段只有几毫秒；保留较长宽限期，避免回收暂停中的活跃删除者。
    if (!before.isDirectory() || Date.now() - before.mtimeMs < 30_000) return false;
    // 删除阶段再次核对类型、inode、mtime/ctime 和年龄；ctime 可捕获仅改写元数据的替换。
    const final = await lstat(guardPath);
    if (
      !final.isDirectory() || !sameIdentity(before, final) ||
      final.mtimeMs !== before.mtimeMs || final.ctimeMs !== before.ctimeMs ||
      Date.now() - final.mtimeMs < 30_000
    ) return false;
    // Node 跨平台没有“仅删除此 inode”的 rmdir；检查与 rmdir 之间仍有路径替换的 ABA 窗口。
    await rmdir(guardPath);
    return true;
  } catch {
    return false;
  }
}

async function withDeletionGuard(lockPath, fn, { waitMs = 0 } = {}) {
  const guardPath = `${lockPath}.guard`;
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      await mkdir(guardPath, { mode: 0o700 });
      break;
    } catch (error) {
      // Windows 的 mkdir 在目标已存在时可能返回 EPERM，而不总是 EEXIST。
      if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
      if (await removeStaleDeletionGuard(guardPath)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(10, remaining));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      await rmdir(guardPath);
    } catch (error) {
      // eslint-disable-next-line no-unsafe-finally -- 清理失败必须抛出，覆盖原始返回/异常是刻意语义
      if (!isMissing(error)) throw error;
    }
  }
}

/**
 * 平台没有“按 inode 原子 unlink”：lstat 与 unlink 之间路径可能被其它进程重建（ABA）。
 * 这里只能在 unlink 前做一次尽可能贴近的时间点指纹复核（dev/ino），把窗口压缩到一次
 * 系统调用内；配合删除 guard 可挡住所有遵守协议的进程，但不遵守协议的直接替换无法根除。
 * 返回 true=已删除或目标已消失；false=身份不符，未删除。
 */
async function unlinkByIdentityOnce(lockPath, identity) {
  let current;
  try {
    current = await lstat(lockPath);
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
  if (!sameIdentity(current, identity)) return false;
  await unlink(lockPath);
  return true;
}

/**
 * 读取锁内容并核对身份，返回 "ok" / "foreign" / "corrupted"：
 * - ok：dev/ino 与预期一致、内容为合法 JSON 且 owner 匹配；
 * - foreign：路径已易主、owner 不符或读取期间被替换——不得据此删除；
 * - corrupted：dev/ino 与本进程建锁时一致，但内容不是合法 JSON（半写/外部改写）。
 * 心跳只改 mtime，因此不比较 mtime。
 */
async function readOwnedLock(lockPath, owner, identity) {
  const before = await lstat(lockPath);
  if (!before.isFile()) return "foreign";
  if (identity && !sameIdentity(before, identity)) return "foreign";
  const raw = await readFile(lockPath, "utf8");
  const after = await lstat(lockPath);
  if (!sameIdentity(before, after) || before.size !== after.size) return "foreign";
  let current;
  try { current = JSON.parse(raw); } catch { return "corrupted"; }
  if (current?.owner !== owner) return "foreign";
  // unlink 前再次确认路径仍指向刚刚读取的同一个 inode。
  const final = await lstat(lockPath);
  return sameIdentity(after, final) && final.isFile() ? "ok" : "foreign";
}

/**
 * 删除仍归属本 owner 的锁。corrupted 表示 dev/ino 已核实为本进程建锁时的 inode、
 * 仅内容损坏：此时按 identity 删除仍是安全的（他人新建的锁必是另一个 inode），
 * 同时记录诊断，避免“release 静默成功但坏内容锁留在盘上”。
 */
async function removeOwnedLock(lockPath, owner, identity, { waitMs = 5_000 } = {}) {
  let entered = false;
  await withDeletionGuard(lockPath, async () => {
    entered = true;
    try {
      const status = await readOwnedLock(lockPath, owner, identity);
      if (status === "foreign") return;
      if (status === "corrupted") {
        recordAbandonedLock(lockPath, identity, "content-corrupted", []);
      }
      // unlink 前的最后身份指纹复核：readOwnedLock 与本行之间仍有 ABA 窗口。
      await unlinkByIdentityOnce(lockPath, identity);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }, { waitMs });
  if (!entered) {
    const error = new Error(`等待文件锁删除保护超时：${lockPath}`);
    error.code = "ELOCKED";
    throw error;
  }
}

/** 建锁后、元数据尚未写完时用于清理自己刚创建的文件。 */
async function removeLockByIdentity(lockPath, identity, { waitMs = 5_000 } = {}) {
  let entered = false;
  await withDeletionGuard(lockPath, async () => {
    entered = true;
    try {
      const before = await lstat(lockPath);
      if (!sameIdentity(before, identity)) return;
      // 距 unlink 最近的一次身份指纹复核；残余 ABA 窗口见 unlinkByIdentityOnce 注释。
      await unlinkByIdentityOnce(lockPath, identity);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }, { waitMs });
  if (!entered) {
    const error = new Error(`等待文件锁删除保护超时：${lockPath}`);
    error.code = "ELOCKED";
    throw error;
  }
}

/**
 * 同进程内此前“放弃标记写失败”的锁，在 acquire 等待窗口内按 identity 继续清理。
 * identity 不符（路径已易主）时丢弃诊断并保留新 owner 的锁；仍指向旧 inode 才重试删除。
 */
async function cleanupAbandonedLock(lockPath, waitMs) {
  const entry = abandonedLockDiagnostics.get(lockPath);
  if (!entry) return false;
  let current;
  try {
    current = await lstat(lockPath);
  } catch (error) {
    if (isMissing(error)) {
      abandonedLockDiagnostics.delete(lockPath);
      return true;
    }
    return false;
  }
  if (!current.isFile() || !sameIdentity(current, entry.identity)) {
    // 路径已易主：不得删除他人新建的锁，旧诊断也不再有用。
    abandonedLockDiagnostics.delete(lockPath);
    return false;
  }
  try {
    await removeLockByIdentity(lockPath, entry.identity, { waitMs });
  } catch {
    return false;
  }
  abandonedLockDiagnostics.delete(lockPath);
  return true;
}

async function reclaimStaleLock(lockPath, staleMs) {
  return withDeletionGuard(lockPath, async () => {
    try {
      const before = await lstat(lockPath);
      if (!before.isFile() || Date.now() - before.mtimeMs < staleMs) return false;
      const raw = await readFile(lockPath, "utf8");
      const after = await lstat(lockPath);
      // 读取期间锁被替换或重新写入时不能回收。
      if (
        !sameIdentity(before, after) ||
        before.mtimeMs !== after.mtimeMs || before.size !== after.size
      ) return false;

      let metadata;
      try { metadata = JSON.parse(raw); } catch { metadata = null; }
      // 活跃 PID 是第二道保护：即使 mtime 因时钟/文件系统精度异常显旧，也不回收活锁。
      if (pidIsAlive(metadata?.pid)) return false;

      // 删除前再次核对身份与新鲜度；删除阶段已由 guard 与其它回收者/释放者互斥。
      const final = await lstat(lockPath);
      if (
        !sameIdentity(after, final) || !final.isFile() ||
        final.mtimeMs !== after.mtimeMs || final.size !== after.size ||
        Date.now() - final.mtimeMs < staleMs
      ) return false;
      // unlink 前的最后身份指纹复核；残余 ABA 窗口见 unlinkByIdentityOnce 注释。
      return await unlinkByIdentityOnce(lockPath, final);
    } catch (error) {
      return isMissing(error);
    }
  });
}

/** 有界等待在途心跳结束；超时返回 "timeout"，不改变心跳 promise 本身。 */
async function waitForHeartbeat(busy) {
  if (!busy) return "idle";
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), HEARTBEAT_WAIT_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    // 心跳体内部已自捕获，这里再兜底一次，保证等待方永远不会被心跳异常拒绝。
    return await Promise.race([
      Promise.resolve(busy).then(() => "settled", () => "settled"),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 通过给定句柄写“放弃所有权”标记；调用方负责 inode 身份校验。 */
async function writeAbandonedMarker(handle, owner, lastHeartbeatAt) {
  const payload = Buffer.from(JSON.stringify({ owner, pid: null, abandonedAt: Date.now() }), "utf8");
  await handle.truncate(0);
  await handle.write(payload, 0, payload.length, 0);
  await handle.sync();
  // 回退到最后一次成功心跳的时间，避免“放弃”动作本身重置 stale 计时。
  if (lastHeartbeatAt) await handle.utimes(lastHeartbeatAt, lastHeartbeatAt);
}

/**
 * 句柄写放弃标记失败后的降级链，逐步加严身份校验：
 * 1) 重新 lstat 比对 dev/ino，确认路径仍指向本进程创建的 inode 后，重新打开句柄再写一次；
 * 2) 仍失败则按 identity 直接 unlink 目录项（句柄不可写但目录项可删，如杀软/权限场景）。
 * 任一步发现路径已易主都会立即停手，绝不误删他人新建的锁。
 * 返回 { status, errors }：marker=重开句柄写成功；unlinked=按 identity 删除成功；
 * foreign=路径已易主；failed=全部手段失败。
 */
async function degradeAbandonedMarker(lockPath, owner, identity, lastHeartbeatAt) {
  const errors = [];
  try {
    const before = await lstat(lockPath);
    if (!before.isFile() || !sameIdentity(before, identity)) return { status: "foreign", errors };
    const handle = await open(lockPath, "r+");
    try {
      if (!sameIdentity(await handle.stat(), identity)) return { status: "foreign", errors };
      await writeAbandonedMarker(handle, owner, lastHeartbeatAt);
      const after = await lstat(lockPath);
      if (!sameIdentity(after, identity)) return { status: "foreign", errors };
      return { status: "marker", errors };
    } finally {
      await handle.close().catch(() => {});
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    await removeLockByIdentity(lockPath, identity);
  } catch (error) {
    errors.push(error);
    return { status: "failed", errors };
  }
  try {
    const final = await lstat(lockPath);
    return { status: sameIdentity(final, identity) ? "failed" : "foreign", errors };
  } catch (error) {
    if (isMissing(error)) return { status: "unlinked", errors };
    errors.push(error);
    return { status: "failed", errors };
  }
}

/**
 * 获取文件锁，返回幂等 release 函数；release.assertOwnership 可验证所有权。
 * 锁路径为 `${filePath}.lock`；若 filePath 已以 .lock 结尾则直接使用。
 *
 * @param {string} filePath 被保护的数据文件路径（无需已存在）
 * @param {{ timeoutMs?: number, staleMs?: number, pollMs?: number }} [options]
 */
export async function acquireFileLock(filePath, { timeoutMs = 15_000, staleMs = 30_000, pollMs = 10 } = {}) {
  const lockPath = lockPathFor(filePath);
  const owner = randomUUID();
  const deadline = Date.now() + Math.max(0, timeoutMs);
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  for (;;) {
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      // Windows 在并发 wx 建锁竞争时也可能以 EPERM 表示路径已存在。
      if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
      if (await reclaimStaleLock(lockPath, staleMs)) continue;
      // 本进程此前放弃标记写失败过：在等待窗口内按 identity 再清理一次（易主则跳过）。
      if (await cleanupAbandonedLock(lockPath, Math.max(1, deadline - Date.now()))) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeoutError = new Error(`获取文件锁超时：${lockPath}`);
        timeoutError.code = "ELOCKED";
        throw timeoutError;
      }
      await sleep(Math.max(1, Math.min(pollMs, remaining)));
      continue;
    }

    let identity;
    try {
      identity = await handle.stat();
      await handle.writeFile(JSON.stringify({ owner, pid: process.pid, createdAt: Date.now() }), "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      if (identity) await removeLockByIdentity(lockPath, identity).catch(() => {});
      throw error;
    }

    let released = false;
    let releaseSucceeded = false;
    let releasePromise = null;
    // 放弃标记只需成功写一次；后续重试直接再删，避免句柄关闭后反复重开。
    let abandonmentDeclared = false;
    let heartbeatStopped = false;
    let heartbeatCancelled = false;
    // 每次停止/放弃决策都会递增；在途心跳在 utimes 前后各校验一次，
    // 防止 waitForHeartbeat 超时后迟到的 utimes(now) 刷新 mtime、复活 stale 计时。
    let heartbeatGeneration = 0;
    let heartbeatBusy = null;
    let lastHeartbeatAt = null;
    let handleClosed = false;
    const heartbeatMs = Math.max(1, Math.min(10_000, Math.floor(Math.max(1, staleMs) / 3)));
    const heartbeat = setInterval(() => {
      if (heartbeatStopped || heartbeatBusy) return;
      const generation = heartbeatGeneration;
      heartbeatBusy = (async () => {
        try {
          const current = await lstat(lockPath);
          // 收尾已开始或 generation 已变：不得再刷新 mtime，否则会抵消放弃标记对 stale 计时的冻结。
          if (heartbeatStopped || heartbeatCancelled || generation !== heartbeatGeneration) return;
          if (!sameIdentity(current, identity)) return;
          const now = new Date();
          // 校验与 utimes 调用之间没有 await，事件循环无法在此期间插入停止信号。
          if (heartbeatStopped || heartbeatCancelled || generation !== heartbeatGeneration) return;
          await handle.utimes(now, now);
          // utimes 落盘期间停止信号可能刚到：只记录真正生效的心跳时间，宁可让冻结时间偏旧。
          if (heartbeatStopped || heartbeatCancelled || generation !== heartbeatGeneration) return;
          lastHeartbeatAt = now;
        } catch {
          // 心跳失败不改变锁文件内容；所有权校验与活跃 PID 校验仍会阻止误回收。
        }
      })().finally(() => { heartbeatBusy = null; });
    }, heartbeatMs);
    heartbeat.unref?.();

    function stopHeartbeat() {
      heartbeatStopped = true;
      heartbeatCancelled = true;
      heartbeatGeneration += 1;
      clearInterval(heartbeat);
    }

    async function closeHandle() {
      if (handleClosed) return;
      handleClosed = true;
      await handle.close().catch(() => {});
    }

    /**
     * 一次 release 尝试的收尾：无论删除成功与否，都停止心跳刷新并关闭句柄。
     * 删除失败时把 owner PID 置空并冻结 mtime，明确声明本进程已放弃所有权，
     * 使后续 acquire 的 stale 回收逻辑在“本进程仍存活”时也能接管这把锁。
     * 句柄写标记失败时进入降级链：重开句柄按 identity 再写 → 按 identity 直接 unlink；
     * 每一步都重新核对 dev/ino，路径易主立即停手，绝不误删他人新建的锁。
     * 返回 outcome：released / abandoned / marker / unlinked / foreign / failed。
     */
    async function settleReleaseAttempt() {
      stopHeartbeat();
      let outcome = "released";
      try {
        const heartbeatStatus = await waitForHeartbeat(heartbeatBusy);
        if (heartbeatStatus === "timeout") {
          // 函数入口的 stopHeartbeat() 已提升 generation，在途心跳会在 utimes 前自行放弃。
          recordAbandonedLock(lockPath, identity, "heartbeat-wait-timeout", []);
        }
        if (!releaseSucceeded && !abandonmentDeclared) {
          const marker = await writeAbandonedMarker(handle, owner, lastHeartbeatAt).then(
            () => ({ status: "marker", errors: [] }),
            (error) => ({ status: "write-failed", errors: [error] }),
          );
          if (marker.status === "marker") {
            outcome = "abandoned";
            abandonmentDeclared = true;
          } else {
            const degraded = await degradeAbandonedMarker(lockPath, owner, identity, lastHeartbeatAt);
            outcome = degraded.status;
            const errors = [...marker.errors, ...degraded.errors];
            // foreign 表示路径已易主，无需诊断；其余情况（含降级成功）都留下记录，
            // 因为“句柄写标记失败”这一事实本身对定位杀软/权限问题至关重要。
            if (degraded.status !== "foreign") {
              recordAbandonedLock(lockPath, identity, `abandon-marker-${degraded.status}`, errors);
            }
            if (degraded.status === "marker") abandonmentDeclared = true;
            if (degraded.status === "unlinked") releaseSucceeded = true;
          }
        }
      } catch (error) {
        outcome = "failed";
        recordAbandonedLock(lockPath, identity, "release-settle-error", [error]);
      } finally {
        await closeHandle();
      }
      return outcome;
    }

    async function assertOwnership() {
      if (released || (await readOwnedLock(lockPath, owner, identity)) !== "ok") {
        throw lockLostError(lockPath);
      }
    }

    function release() {
      if (releasePromise) return releasePromise;
      released = true;
      const attempt = (async () => {
        let primaryError = null;
        try {
          const heartbeatStatus = await waitForHeartbeat(heartbeatBusy);
          if (heartbeatStatus === "timeout") {
            // 超时即决策：立刻停心跳并提升 generation。否则在途心跳可能在
            // removeOwnedLock 失败、收尾写放弃标记之后才 utimes(now)，复活 stale 计时。
            stopHeartbeat();
            recordAbandonedLock(lockPath, identity, "heartbeat-wait-timeout", []);
          }
          await removeOwnedLock(lockPath, owner, identity);
          releaseSucceeded = true;
        } catch (error) {
          primaryError = error;
        } finally {
          // 成功与失败都在同一处收尾：停心跳、必要时声明放弃、关句柄。
          await settleReleaseAttempt();
        }
        if (primaryError && !releaseSucceeded) {
          // 锁语义未达成：抛出原始错误，并把诊断快照挂到异常上，避免失败无声丢失。
          const entry = abandonedLockDiagnostics.get(lockPath);
          if (entry && (typeof primaryError === "object" || typeof primaryError === "function")) {
            try { primaryError.lockDiagnostic = { ...entry, errors: [...entry.errors] }; } catch {}
          }
          throw primaryError;
        }
      })();
      releasePromise = attempt;
      // 并发调用共享同一次尝试；失败后清除缓存，让调用方可安全重试。
      void attempt.catch(() => {
        if (releasePromise === attempt) releasePromise = null;
      });
      return attempt;
    }

    release.assertOwnership = assertOwnership;
    release.owner = owner;
    release.lockPath = lockPath;
    return release;
  }
}

/** 有界重试释放；每次失败都已由 release 停心跳、关句柄并声明放弃，重试是全新尝试。 */
async function releaseWithRetry(release) {
  for (let attempt = 1; attempt <= RELEASE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await release();
    } catch (error) {
      if (attempt === RELEASE_RETRY_ATTEMPTS) throw error;
      await sleep(RELEASE_RETRY_DELAY_MS * attempt);
    }
  }
}

/** 在锁内执行回调；无论成功或异常都释放自己持有的锁。回调参数是所有权校验函数。 */
export async function withFileLock(filePath, fn, options) {
  const release = await acquireFileLock(filePath, options);
  let result;
  try {
    result = await fn(release.assertOwnership);
  } catch (error) {
    // 原操作异常优先；释放仍做有界重试，最终失败时把清理入口挂在原异常上。
    try {
      await releaseWithRetry(release);
    } catch (releaseError) {
      if (error && (typeof error === "object" || typeof error === "function")) {
        try {
          error.releaseError = releaseError;
          error.releaseLock = release;
        } catch {}
      }
    }
    throw error;
  }
  await releaseWithRetry(release);
  return result;
}

function canRetryRename(error) {
  return ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
}

/**
 * 同目录唯一临时文件 + rename 原子替换，新文件权限尽可能限制为 0600。
 * 调用方负责创建父目录；写入/重命名失败会清理临时文件。
 * beforeRename 可在锁内于每次 rename 前验证所有权。
 */
export async function writeFileAtomic(filePath, contents, mode = 0o600, { beforeRename } = {}) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  let handle;
  let created = false;
  try {
    handle = await open(tmp, "wx", mode);
    created = true;
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    for (let attempt = 0; ; attempt += 1) {
      if (beforeRename) await beforeRename();
      try {
        await rename(tmp, filePath);
        break;
      } catch (error) {
        // Windows 上短暂的文件占用/杀毒扫描可能让 rename 返回 EPERM/EACCES。
        if (!canRetryRename(error) || attempt >= 4) throw error;
        await sleep(10 * (attempt + 1));
      }
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (created) {
      try { await unlink(tmp); } catch (cleanupError) {
        if (!isMissing(cleanupError)) throw cleanupError;
      }
    }
    throw error;
  }
}
