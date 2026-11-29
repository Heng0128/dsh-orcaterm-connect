/**
 * 本地调用统计。
 *
 * OrcaTerm 官方在限时免费期不计数（used 恒为 0），所以自己记一份：
 * 每次调用落一条记录，按天聚合，设置面板据此展示真实用量。
 *
 * 存储：DSH_HOME/orcaterm-connect-usage.json（DSH_HOME 默认 ~/.dsh）
 */
import { readFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { withFileLock, writeFileAtomic } from "./file-lock.js";

const KEEP_DAYS = 90;

function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function emptyUsage() {
  return { version: 1, days: {} };
}

function parseUsage(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
        parsed.days && typeof parsed.days === "object" && !Array.isArray(parsed.days)) return parsed;
  } catch {}
  return emptyUsage();
}

function applyEntry(data, key, entry) {
  const day = data.days[key] || (data.days[key] = { total: 0, ok: 0, fail: 0, malformed: 0, truncated: 0, finishReasons: {}, models: {}, purposes: {} });
  day.models ||= {};
  day.purposes ||= {};
  day.finishReasons ||= {};

  day.total += 1;
  if (entry.ok) day.ok += 1;
  else day.fail += 1;
  // 质量维度独立于 ok：畸形是「协议/信封不可解析」，截断是「上游宣告长度上限」，二者可各自单独发生。
  if (entry.malformed) day.malformed += 1;
  if (entry.truncated) day.truncated += 1;
  const reason = typeof entry.finishReason === "string" && entry.finishReason ? entry.finishReason : "";
  if (reason) day.finishReasons[reason] = (day.finishReasons[reason] || 0) + 1;

  const purpose = typeof entry.purpose === "string" && entry.purpose ? entry.purpose : "chat";
  const purposes = day.purposes;
  const p = Object.hasOwn(purposes, purpose) ? purposes[purpose] : (purposes[purpose] = { n: 0, ok: 0, fail: 0, msSum: 0, msCount: 0, ftSum: 0, ftCount: 0 });
  p.n += 1;
  if (entry.ok) p.ok += 1;
  else p.fail += 1;
  if (typeof entry.ms === "number" && entry.ms >= 0) {
    p.msSum += entry.ms;
    p.msCount += 1;
  }
  if (typeof entry.firstTokenMs === "number" && entry.firstTokenMs >= 0) {
    p.ftSum += entry.firstTokenMs;
    p.ftCount += 1;
  }

  const modelId = entry.model || "unknown";
  const models = day.models;
  const m = Object.hasOwn(models, modelId) ? models[modelId] : (models[modelId] = { n: 0, ok: 0, fail: 0, msSum: 0, msCount: 0, ftSum: 0, ftCount: 0 });
  m.n += 1;
  if (entry.ok) m.ok += 1;
  else m.fail += 1;
  if (typeof entry.ms === "number" && entry.ms >= 0) {
    m.msSum += entry.ms;
    m.msCount += 1;
  }
  if (typeof entry.firstTokenMs === "number" && entry.firstTokenMs >= 0) {
    m.ftSum += entry.firstTokenMs;
    m.ftCount += 1;
  }
}

export function createUsageStore({ file } = {}) {
  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  const filePath = file || join(envHome || join(homedir(), ".dsh"), "orcaterm-connect-usage.json");
  let cache = null;
  let loading = null;
  let pending = [];
  let writing = null;

  async function load() {
    if (cache) return cache;
    if (!loading) {
      loading = (async () => {
        try {
          cache = parseUsage(await readFile(filePath, "utf8"));
        } catch {
          cache = emptyUsage();
        }
        return cache;
      })();
    }
    try {
      return await loading;
    } finally {
      loading = null;
    }
  }

  async function readLatest() {
    try {
      return parseUsage(await readFile(filePath, "utf8"));
    } catch {
      return emptyUsage();
    }
  }

  async function flush() {
    if (writing) return writing;
    if (pending.length === 0) return;
    writing = (async () => {
      try {
        await mkdir(dirname(filePath), { recursive: true });
        // 单实例的并发记录合并成一批；多实例/多进程则在锁内重读后合并。
        while (pending.length > 0) {
          const batch = pending;
          pending = [];
          let committed = false;
          try {
            await withFileLock(filePath, async (assertOwnership) => {
              const data = await readLatest();
              for (const item of batch) applyEntry(data, item.key, item.entry);
              prune(data);
              await writeFileAtomic(filePath, JSON.stringify(data), 0o600, { beforeRename: assertOwnership });
              committed = true;
              cache = data;
              // 写入期间本实例新收到的记录尚未落盘，补回只读缓存供 summary 使用。
              for (const item of pending) applyEntry(cache, item.key, item.entry);
            });
          } catch {
            // 只重试未提交的批次；写入期间新到的记录仍留在 pending 队首/队尾，不能清空。
            if (!committed) pending = [...batch, ...pending];
            break;
          }
        }
      } catch {
        // mkdir 等前置失败时 pending 尚未剥离，保留给后续 record 重试。
      } finally {
        writing = null;
      }
    })();
    return writing;
  }

  function prune(data) {
    const keys = Object.keys(data.days).sort();
    while (keys.length > KEEP_DAYS) delete data.days[keys.shift()];
  }

  /**
   * 记录一次调用。
   *
   * @param {object} entry
   * @param {string} entry.model 模型 id。
   * @param {boolean} entry.ok 是否成功。
   * @param {number} [entry.ms] 总耗时。
   * @param {number} [entry.firstTokenMs] 首字延迟。
   * @param {string} [entry.purpose] 调用类型（chat=对话主请求，session-title=标题辅助请求，
   *   compact=上下文压缩，test=连通性测试）。缺省记为 chat。标题这类辅助请求
   *   不是用户真实消耗，混进总量会让人误判对话次数，必须单独可拆。
   */
  async function record(entry) {
    const data = await load();
    const key = dayKey();
    const snapshot = {
      ok: entry?.ok,
      purpose: entry?.purpose,
      model: entry?.model,
      ms: entry?.ms,
      firstTokenMs: entry?.firstTokenMs,
      // pending 重放/合并时也必须带上质量维度，否则并发批次会丢统计。
      malformed: entry?.malformed === true,
      truncated: entry?.truncated === true,
      finishReason: typeof entry?.finishReason === "string" ? entry.finishReason : undefined,
    };
    applyEntry(data, key, snapshot);
    prune(data);
    pending.push({ key, entry: snapshot });
    const waitingOn = writing;
    await flush();
    if (waitingOn && pending.length > 0 && !writing) {
      // 并发等待者复用的首批写入失败后，补一次后续 flush，避免 pending 无人重试。
      // 每个 record 最多补一次；持续失败不会递归或自旋。
      await flush();
    }
  }

  /** 汇总最近 N 天。 */
  async function summary(days = 30) {
    const data = await load();
    const keys = Object.keys(data.days).sort().slice(-days);
    let rangeTotal = 0;
    let rangeOk = 0;
    let rangeFail = 0;
    let rangeMalformed = 0;
    let rangeTruncated = 0;
    const reasonAgg = new Map();
    const dayRows = [];
    const modelAgg = new Map();
    const purposeAgg = new Map();

    for (const key of keys) {
      const row = data.days[key];
      rangeTotal += row.total;
      rangeOk += row.ok;
      rangeFail += row.fail;
      rangeMalformed += row.malformed || 0;
      rangeTruncated += row.truncated || 0;
      for (const [reason, n] of Object.entries(row.finishReasons || {})) {
        reasonAgg.set(reason, (reasonAgg.get(reason) || 0) + n);
      }
      dayRows.push({ date: key, total: row.total, ok: row.ok, fail: row.fail });
      for (const [modelId, m] of Object.entries(row.models || {})) {
        const agg = modelAgg.get(modelId) || { n: 0, ok: 0, fail: 0, msSum: 0, msCount: 0, ftSum: 0, ftCount: 0 };
        agg.n += m.n;
        agg.ok += m.ok;
        agg.fail += m.fail;
        agg.msSum += m.msSum;
        agg.msCount += m.msCount;
        agg.ftSum += m.ftSum;
        agg.ftCount += m.ftCount;
        modelAgg.set(modelId, agg);
      }
      const purposes = row.purposes || {};
      for (const [purpose, p] of Object.entries(purposes)) {
        const agg = purposeAgg.get(purpose) || { n: 0, ok: 0, fail: 0, msSum: 0, msCount: 0, ftSum: 0, ftCount: 0 };
        agg.n += p.n;
        agg.ok += p.ok;
        agg.fail += p.fail;
        agg.msSum += p.msSum || 0;
        agg.msCount += p.msCount || 0;
        agg.ftSum += p.ftSum || 0;
        agg.ftCount += p.ftCount || 0;
        purposeAgg.set(purpose, agg);
      }
    }

    const today = dayKey();
    const todayRow = data.days[today] || { total: 0, ok: 0, fail: 0, malformed: 0, truncated: 0 };

    return {
      today: {
        date: today,
        total: todayRow.total,
        ok: todayRow.ok,
        fail: todayRow.fail,
        malformed: todayRow.malformed || 0,
        truncated: todayRow.truncated || 0,
      },
      range: {
        days: keys.length,
        total: rangeTotal,
        ok: rangeOk,
        fail: rangeFail,
        malformed: rangeMalformed,
        truncated: rangeTruncated,
      },
      days: dayRows,
      models: [...modelAgg.entries()]
        .map(([model, t]) => ({
          model,
          n: t.n,
          ok: t.ok,
          fail: t.fail,
          avgMs: t.msCount > 0 ? Math.round(t.msSum / t.msCount) : null,
          avgFirstTokenMs: t.ftCount > 0 ? Math.round(t.ftSum / t.ftCount) : null,
        }))
        .sort((a, b) => b.n - a.n),
      purposes: [...purposeAgg.entries()]
        .map(([purpose, t]) => ({
          purpose,
          n: t.n,
          ok: t.ok,
          fail: t.fail,
          avgMs: t.msCount > 0 ? Math.round(t.msSum / t.msCount) : null,
          avgFirstTokenMs: t.ftCount > 0 ? Math.round(t.ftSum / t.ftCount) : null,
        }))
        .sort((a, b) => b.n - a.n),
      successRate: rangeTotal > 0 ? Math.round((rangeOk / rangeTotal) * 100) : null,
      // 畸形/截断独立于成功率：一次调用可以既成功又截断（说完但到长度上限），也可以畸形且失败。
      malformedRate: rangeTotal > 0 ? Math.round((rangeMalformed / rangeTotal) * 100) : null,
      truncatedRate: rangeTotal > 0 ? Math.round((rangeTruncated / rangeTotal) * 100) : null,
      finishReasons: [...reasonAgg.entries()]
        .map(([reason, n]) => ({ reason, n }))
        .sort((a, b) => b.n - a.n),
    };
  }

  async function reset() {
    if (writing) await writing;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      await withFileLock(filePath, async (assertOwnership) => {
        pending = [];
        cache = emptyUsage();
        await writeFileAtomic(filePath, JSON.stringify(cache), 0o600, { beforeRename: assertOwnership });
      });
    } catch {
      // 统计失败不影响主流程
    }
    await flush();
  }

  return { record, summary, reset, file: filePath };
}
