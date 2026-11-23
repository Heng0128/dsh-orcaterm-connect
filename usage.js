/**
 * 本地调用统计。
 *
 * OrcaTerm 官方在限时免费期不计数（used 恒为 0），所以自己记一份：
 * 每次调用落一条记录，按天聚合，设置面板据此展示真实用量。
 *
 * 存储：~/.dsh/orcaterm-connect-usage.json
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

const KEEP_DAYS = 90;
const FILE = () => join(homedir(), ".dsh", "orcaterm-connect-usage.json");

function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function createUsageStore() {
  let cache = null;
  let writing = null;

  async function load() {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(await readFile(FILE(), "utf8"));
      cache = parsed && typeof parsed === "object" && parsed.days ? parsed : { version: 1, days: {} };
    } catch {
      cache = { version: 1, days: {} };
    }
    return cache;
  }

  async function persist() {
    if (writing) return writing;
    writing = (async () => {
      try {
        const data = await load();
        await mkdir(dirname(FILE()), { recursive: true });
        await writeFile(FILE(), JSON.stringify(data), "utf8");
      } catch {
        // 统计失败不影响主流程
      } finally {
        writing = null;
      }
    })();
    return writing;
  }

  async function prune(data) {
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
    const day = data.days[key] || (data.days[key] = { total: 0, ok: 0, fail: 0, models: {}, purposes: {} });

    day.total += 1;
    if (entry.ok) day.ok += 1;
    else day.fail += 1;

    const purpose = typeof entry.purpose === "string" && entry.purpose ? entry.purpose : "chat";
    // 旧数据没有 purposes 字段，这里懒补齐，保证老文件继续可读可写。
    const purposes = day.purposes || (day.purposes = {});
    const p = purposes[purpose] || (purposes[purpose] = { n: 0, ok: 0, fail: 0, msSum: 0, msCount: 0, ftSum: 0, ftCount: 0 });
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
    const m = day.models[modelId] || (day.models[modelId] = { n: 0, ok: 0, fail: 0, msSum: 0, msCount: 0, ftSum: 0, ftCount: 0 });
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

    await prune(data);
    await persist();
  }

  /** 汇总最近 N 天。 */
  async function summary(days = 30) {
    const data = await load();
    const keys = Object.keys(data.days).sort().slice(-days);
    let rangeTotal = 0;
    let rangeOk = 0;
    let rangeFail = 0;
    const dayRows = [];
    const modelAgg = new Map();
    const purposeAgg = new Map();

    for (const key of keys) {
      const row = data.days[key];
      rangeTotal += row.total;
      rangeOk += row.ok;
      rangeFail += row.fail;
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
    const todayRow = data.days[today] || { total: 0, ok: 0, fail: 0 };

    return {
      today: { date: today, total: todayRow.total, ok: todayRow.ok, fail: todayRow.fail },
      range: { days: keys.length, total: rangeTotal, ok: rangeOk, fail: rangeFail },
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
    };
  }

  async function reset() {
    cache = { version: 1, days: {} };
    await persist();
  }

  return { record, summary, reset, file: FILE() };
}
