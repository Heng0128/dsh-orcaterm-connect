import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { acquireFileLock, withFileLock } from "../file-lock.js";
import { createUsageStore } from "../usage.js";

const execFileAsync = promisify(execFile);
let checks = 0;
function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}
function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}
function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
async function waitFor(check, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const root = await mkdtemp(join(tmpdir(), "dsh-orcaterm-usage-"));
try {
  // 1) 基本锁释放：成功、异常和其它 owner 的替换都不能误删新锁。
  const lockTarget = join(root, "lock-target");
  const lockPath = `${lockTarget}.lock`;
  await withFileLock(lockTarget, async () => {
    ok((await readFile(lockPath, "utf8")).includes('"owner"'), "持锁期间应存在 owner 锁文件");
  });
  await assert.rejects(readFile(lockPath), { code: "ENOENT" });
  checks += 1;

  const marker = new Error("callback failed");
  await assert.rejects(withFileLock(lockTarget, async () => { throw marker; }), (error) => error === marker);
  await assert.rejects(readFile(lockPath), { code: "ENOENT" });
  checks += 2;

  const release = await acquireFileLock(lockTarget);
  await writeFile(lockPath, JSON.stringify({ owner: "replacement-owner", pid: process.pid }));
  await release();
  eq(JSON.parse(await readFile(lockPath, "utf8")).owner, "replacement-owner", "旧 owner 不得误删新 owner 的锁");
  await rm(lockPath, { force: true });

  const heldRelease = await acquireFileLock(lockTarget);
  await assert.rejects(acquireFileLock(lockTarget, { timeoutMs: 20, staleMs: 1_000 }), { code: "ELOCKED" });
  checks += 1;
  await heldRelease();

  await writeFile(lockPath, JSON.stringify({ owner: "dead-owner", pid: 999999 }));
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);
  let entered = false;
  await withFileLock(lockTarget, async () => { entered = true; });
  ok(entered, "过期 owner 的 stale 锁应被回收");
  await assert.rejects(readFile(lockPath), { code: "ENOENT" });
  checks += 1;

  // 2) 同一进程内 Promise.all 多 store 并发，不能丢失任何一天的计数。
  const concurrentDir = join(root, "concurrent");
  await mkdir(concurrentDir);
  const usageFile = join(concurrentDir, "usage.json");
  const stores = Array.from({ length: 6 }, () => createUsageStore({ file: usageFile }));
  const records = [];
  for (let s = 0; s < stores.length; s += 1) {
    for (let i = 0; i < 12; i += 1) {
      records.push(stores[s].record({
        model: `model-${s}`,
        ok: i % 2 === 0,
        ms: i + 1,
        firstTokenMs: i % 2 === 0 ? i + 1 : null,
        purpose: i % 3 === 0 ? "test" : "chat",
      }));
    }
  }
  await Promise.all(records);
  const data = JSON.parse(await readFile(usageFile, "utf8"));
  const day = data.days[today()];
  eq(day.total, 72, "多 store 并发不得丢计数");
  eq(day.ok, 36, "成功计数不得丢");
  eq(day.fail, 36, "失败计数不得丢");
  eq(day.models["model-0"].n, 12, "模型维度计数不得丢");
  eq(day.models["model-0"].msSum, 78, "模型耗时求和不得丢");
  eq(day.purposes.test.n, 24, "purpose 维度计数不得丢");
  eq(day.purposes.chat.n, 48, "默认 chat 计数不得丢");
  eq(await readdir(concurrentDir), ["usage.json"], "并发写入后不得遗留锁或临时文件");

  const summary = await createUsageStore({ file: usageFile }).summary(1);
  eq(summary.range.total, 72, "新实例应读到完整并发结果");
  eq(summary.models.find((m) => m.model === "model-0").avgMs, 7, "平均耗时汇总应保持");

  // 3) 真正的多进程写入同一 JSON，锁必须跨进程互斥。
  const processDir = join(root, "processes");
  await mkdir(processDir);
  const processFile = join(processDir, "usage.json");
  const moduleUrl = new URL("../usage.js", import.meta.url).href;
  const childScript = `
    const { createUsageStore } = await import(${JSON.stringify(moduleUrl)});
    const store = createUsageStore({ file: process.argv[1] });
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.record({
      model: "child", ok: true, ms: i, purpose: "chat"
    })));
  `;
  await Promise.all(Array.from({ length: 4 }, () => execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", childScript, processFile],
    { timeout: 30_000 },
  )));
  const processData = JSON.parse(await readFile(processFile, "utf8"));
  eq(processData.days[today()].total, 80, "多进程写入不得丢更新");
  eq(processData.days[today()].models.child.msSum, 190 * 4, "多进程耗时求和不得丢更新");
  eq(await readdir(processDir), ["usage.json"], "多进程写入后不得遗留锁或临时文件");

  // 4) reset 与后续记录保持原有语义。
  const resetFile = join(root, "reset.json");
  const resetStore = createUsageStore({ file: resetFile });
  await Promise.all(Array.from({ length: 5 }, () => resetStore.record({ model: "m", ok: true })));
  await resetStore.reset();
  eq(JSON.parse(await readFile(resetFile, "utf8")).days, {}, "reset 应清空统计");
  await resetStore.record({ model: "m", ok: true });
  eq(JSON.parse(await readFile(resetFile, "utf8")).days[today()].total, 1, "reset 后的新记录应正常落盘");

  // 5) 存储失败不能抛到主流程。
  const blocker = join(root, "not-a-directory");
  await writeFile(blocker, "block");
  const failingStore = createUsageStore({ file: join(blocker, "usage.json") });
  await failingStore.record({ model: "m", ok: true });
  eq((await failingStore.summary(1)).today.total, 1, "存储失败时内存统计仍可用且 record 不抛错");
  await rm(blocker);
  await mkdir(blocker);
  await failingStore.record({ model: "m", ok: true });
  eq(JSON.parse(await readFile(join(blocker, "usage.json"), "utf8")).days[today()].total, 2, "前置存储失败后新记录应重试旧批次");

  // 6) 写入期间新到的记录必须保留；失败批次修复后一次性落盘，不得重复或丢失。
  const retryFile = join(root, "retry.json");
  await mkdir(retryFile);
  const retryStore = createUsageStore({ file: retryFile });
  const retryRelease = await acquireFileLock(retryFile, { staleMs: 1_000 });
  const first = retryStore.record({ model: "first", ok: true });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = retryStore.record({ model: "second", ok: false });
  await retryRelease();
  await Promise.all([first, second]);
  eq((await retryStore.summary(1)).today.total, 2, "失败期间内存统计应包含两条记录");
  await rm(retryFile, { recursive: true });
  await retryStore.record({ model: "third", ok: true });
  const retried = JSON.parse(await readFile(retryFile, "utf8"));
  eq(retried.days[today()].total, 3, "失败批次与写入期间新记录应全部重试");
  eq(retried.days[today()].models.first.n, 1, "失败批次不得重复计数");
  eq(retried.days[today()].models.second.n, 1, "写入期间新记录不得丢失");
  eq(retried.days[today()].models.third.n, 1, "触发重试的新记录应正常落盘");

  // 7) 首批写入失败时，并发等待者应补一次重试，无需第三次 record。
  const waiterDir = join(root, "waiter-retry");
  await mkdir(waiterDir);
  const waiterFile = join(waiterDir, "usage.json");
  // 用非空目录阻塞原子 rename；Windows 上 rename 会重试，足以在首批剥离后启动并发 record。
  await mkdir(waiterFile);
  await writeFile(join(waiterFile, "blocker"), "block");
  const waiterStore = createUsageStore({ file: waiterFile });
  const waiterFirst = waiterStore.record({ model: "first", ok: true });
  await waitFor(
    // 同时接受锁文件或临时文件：Linux 上 rename 失败更快，tmp 可能来不及被轮询看到，而锁在整个写入期间都在。
    async () => (await readdir(waiterDir)).some((name) => name === "usage.json.lock" || name.startsWith("usage.json.tmp-")),
    "首批记录应进入原子写入（出现锁或临时文件）",
  );
  const waiterSecond = waiterStore.record({ model: "second", ok: false });
  await waiterFirst;
  await rm(waiterFile, { recursive: true });
  await waiterSecond;
  const waiterData = JSON.parse(await readFile(waiterFile, "utf8"));
  eq(waiterData.days[today()].total, 2, "并发等待者应自动提交失败批次，无需第三次 record");
  eq(waiterData.days[today()].models.first.n, 1, "首批失败记录重试后不得重复");
  eq(waiterData.days[today()].models.second.n, 1, "并发记录应随首批失败记录一起落盘");
  eq(await readdir(waiterDir), ["usage.json"], "自动重试后不得遗留锁或临时文件");

  // 8) 持续失败时并发调用必须结束，pending 保留到存储恢复后。
  const persistentBlocker = join(root, "persistent-blocker");
  await writeFile(persistentBlocker, "block");
  const persistentFile = join(persistentBlocker, "usage.json");
  const persistentStore = createUsageStore({ file: persistentFile });
  let timeout;
  const persistentCalls = Promise.all([
    persistentStore.record({ model: "first", ok: true }),
    persistentStore.record({ model: "second", ok: false }),
  ]);
  await Promise.race([
    persistentCalls,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("持续存储失败时 record 未结束")), 5_000);
    }),
  ]).finally(() => clearTimeout(timeout));
  eq((await persistentStore.summary(1)).today.total, 2, "持续失败时内存统计不得丢失并发记录");
  await rm(persistentBlocker);
  await mkdir(persistentBlocker);
  await persistentStore.record({ model: "third", ok: true });
  const persistentData = JSON.parse(await readFile(persistentFile, "utf8"));
  eq(persistentData.days[today()].total, 3, "存储恢复后的新记录应带动保留的 pending 一起落盘");
  eq(persistentData.days[today()].models.first.n, 1, "持续失败期间首批 pending 不得丢失");
  eq(persistentData.days[today()].models.second.n, 1, "持续失败期间并发 pending 不得丢失");
  eq(persistentData.days[today()].models.third.n, 1, "恢复后新增记录应正常提交");

  // 9) 质量维度：畸形/截断独立于 ok 计数，且能随 summary 输出百分比与原因分布。
  const qualityDir = join(root, "quality");
  await mkdir(qualityDir);
  const qualityFile = join(qualityDir, "usage.json");
  const qualityStore = createUsageStore({ file: qualityFile });
  await Promise.all([
    qualityStore.record({ model: "m1", ok: true, ms: 5, purpose: "chat" }),
    qualityStore.record({ model: "m1", ok: false, ms: 6, purpose: "chat", malformed: true, finishReason: null }),
    qualityStore.record({ model: "m2", ok: true, ms: 7, purpose: "chat", truncated: true, finishReason: "length" }),
    qualityStore.record({ model: "m2", ok: false, ms: 8, purpose: "chat", malformed: true, truncated: true, finishReason: "length" }),
    qualityStore.record({ model: "m1", ok: true, ms: 9, purpose: "chat" }),
  ]);
  const qSummary = await qualityStore.summary(1);
  eq(qSummary.today.total, 5, "质量用例：总调用数");
  eq(qSummary.today.ok, 3, "质量用例：成功数（截断但说完也算成功）");
  eq(qSummary.today.malformed, 2, "今日畸形计数");
  eq(qSummary.today.truncated, 2, "今日截断计数");
  eq(qSummary.range.malformed, 2, "range 畸形计数与今日一致");
  eq(qSummary.range.truncated, 2, "range 截断计数与今日一致");
  eq(qSummary.successRate, 60, "成功率独立计算");
  eq(qSummary.malformedRate, 40, "畸形率");
  eq(qSummary.truncatedRate, 40, "截断率");
  eq(qSummary.finishReasons.length, 1, "finishReasons 按原因去重");
  eq(qSummary.finishReasons[0], { reason: "length", n: 2 }, "finishReasons 计数正确");
  const qualityRaw = JSON.parse(await readFile(qualityFile, "utf8"));
  eq(qualityRaw.days[today()].malformed, 2, "落盘保留畸形计数");
  eq(qualityRaw.days[today()].truncated, 2, "落盘保留截断计数");
  eq(qualityRaw.days[today()].finishReasons, { length: 2 }, "落盘保留 finish_reason 分布");
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`[usage.test] 全部通过（${checks} 项）`);
