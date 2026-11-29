/**
 * read-ledger.js —— 读账本：抑制「同一文件在多轮里被反复全量读取」造成的上下文复读。
 *
 * 问题：多轮小步任务里，模型每轮都重新读同一文件，同一份内容反复进入上下文，
 * 既烧 token 又挤占有效上下文窗口。
 *
 * 定位：本插件不实现 remote_read 的执行体（工具由宿主 pipeline 执行），因此账本只能
 * 挂在「工具结果回流进请求上下文」这一层：结果已经是全量文本，但还没被写进下一轮
 * prompt。命中「同路径 + 内容哈希未变」时，把全量结果降维成一行回执。
 *
 * 失效：remote_write / remote_edit / remote_multi_edit 成功后立即删除该路径条目，
 * 避免模型看到「未变更」而实际已改。这是本模块唯一的高危点，必须有测试覆盖。
 */
import { createHash } from "node:crypto";

/** 回执前缀：模型据此判断这是「内容未变」而不是空结果或读取失败。 */
export const RECEIPT_TAG = "[UNCHANGED]";

/** 账本条目上限：按最近使用淘汰，避免长会话里路径无限累积。 */
const DEFAULT_MAX_ENTRIES = 100;

/** 读取类工具名：只有这些调用会写入账本。 */
const READ_TOOLS = new Set(["remote_read"]);

/** 写入类工具名：命中即失效对应路径。 */
const WRITE_TOOLS = new Set(["remote_edit", "remote_multi_edit", "remote_write"]);

/** 全量读才进账本；带 offset/limit 的部分读一律透传（区间覆盖判定过于复杂）。 */
const PARTIAL_KEYS = ["offset", "limit", "lineStart", "lineEnd"];

function toolNameOf(tool) {
  return tool && typeof tool.name === "string" ? tool.name.trim() : "";
}

function argsOf(tool) {
  const args = tool && tool.args;
  return args && typeof args === "object" && !Array.isArray(args) ? args : {};
}

/** 参数名兼容：不同宿主可能用 file_path / filePath / path。 */
function pathOf(args) {
  for (const key of ["file_path", "filePath", "path"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** 作用域：同一路径在不同机器上是不同文件，多终端场景必须隔离。 */
function scopeOf(args) {
  for (const key of ["connect_config_id", "connectConfigId", "terminal_id", "terminalId"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function isFullRead(args) {
  for (const key of PARTIAL_KEYS) {
    if (args[key] !== undefined && args[key] !== null) return false;
  }
  return true;
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 回执文本：固定短，替代原来的全量内容。 */
function receiptText(path, sha, size) {
  return RECEIPT_TAG + " " + path + " · sha=" + sha.slice(0, 8) + " · " + size + "B · 内容与上次读取完全一致，直接引用上文已有内容，不要重复读取。";
}

/**
 * 创建读账本。
 *
 * @param {{ maxEntries?: number }} [options]
 */
export function createReadLedger({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = new Map();
  const stats = { reads: 0, hits: 0, invalidated: 0 };

  function keyOf(scope, path) {
    return scope + "|" + path;
  }

  function touch(key, value) {
    // 先删再插：Map 对已存在键的 set 不改位置，这样才是真 LRU。
    entries.delete(key);
    entries.set(key, value);
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
  }

  /**
   * 账本变换：把「进上下文的工具结果文本」按需降维。
   *
   * @param {object|null|undefined} tool 原始工具对象（含 name / args）。
   * @param {string} text 工具结果原文。
   * @param {boolean} [isError] 是否为失败结果；失败不进账本、不失效。
   * @returns {string} 原文本或一行回执。
   */
  function transform(tool, text, isError) {
    if (isError === true) return text;
    const name = toolNameOf(tool);
    if (!name) return text;
    const args = argsOf(tool);
    const path = pathOf(args);
    if (!path) return text;
    const key = keyOf(scopeOf(args), path);

    if (WRITE_TOOLS.has(name)) {
      if (entries.delete(key)) stats.invalidated += 1;
      return text;
    }
    if (!READ_TOOLS.has(name) || !isFullRead(args)) return text;

    const src = String(text == null ? "" : text);
    if (!src) return text;
    const sha = sha256(src);
    stats.reads += 1;
    const prev = entries.get(key);
    if (prev && prev.sha === sha) {
      stats.hits += 1;
      touch(key, prev);
      return receiptText(path, sha, src.length);
    }
    touch(key, { sha: sha, size: src.length });
    return text;
  }

  return {
    transform: transform,
    get stats() { return { reads: stats.reads, hits: stats.hits, invalidated: stats.invalidated }; },
    get size() { return entries.size; },
    reset() { entries.clear(); },
  };
}
