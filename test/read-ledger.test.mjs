import assert from "node:assert/strict";
import { createReadLedger, RECEIPT_TAG } from "../read-ledger.js";

let checks = 0;
function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}
function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

const PATH = "C:\\work\\envelope.js";
const SCOPE = "local";

function readTool(path = PATH, extra = {}) {
  return { name: "remote_read", args: { file_path: path, terminal_id: SCOPE, ...extra } };
}
function editTool(path = PATH) {
  return { name: "remote_edit", args: { file_path: path, terminal_id: SCOPE } };
}

// ---- 1. 首次全量读原样透传并记账 ----
{
  const ledger = createReadLedger();
  const text = "line1\nline2\n";
  eq(ledger.transform(readTool(), text, false), text, "ledger: 首次全量读必须原样透传");
  eq(ledger.size, 1, "ledger: 首次读后应写入一条账目");
  eq(ledger.stats.reads, 1, "ledger: reads 计数应为 1");
  eq(ledger.stats.hits, 0, "ledger: 首次读不应命中");
}

// ---- 2. 同路径同内容重复读 → 降维成回执 ----
{
  const ledger = createReadLedger();
  const text = "line1\nline2\n";
  ledger.transform(readTool(), text, false);
  const second = ledger.transform(readTool(), text, false);
  ok(second.startsWith(RECEIPT_TAG), "ledger: 重复读必须返回回执前缀");
  ok(second.includes(PATH), "ledger: 回执必须带路径便于模型定位");
  ok(second.length < 200, "ledger: 回执必须足够短（降维生效）");
  ok(!second.includes("line2"), "ledger: 回执不得包含原全文");
  eq(ledger.stats.hits, 1, "ledger: hits 计数应为 1");
}

// ---- 3. 内容变化 → 不回执，重新记账 ----
{
  const ledger = createReadLedger();
  ledger.transform(readTool(), "old\n", false);
  const changed = "new\n";
  eq(ledger.transform(readTool(), changed, false), changed, "ledger: 内容变化必须返回新全文");
  eq(ledger.transform(readTool(), changed, false).startsWith(RECEIPT_TAG), true, "ledger: 新内容再次读应回执");
}

// ---- 4. 高危点：read → edit → read 必须返回全量 ----
{
  const ledger = createReadLedger();
  const before = "old content\n";
  const after = "new content\n";
  ledger.transform(readTool(), before, false);
  eq(ledger.stats.hits, 0, "ledger: 首读不命中");
  ledger.transform(editTool(), "文件修改成功", false);
  eq(ledger.size, 0, "ledger: 写入成功后条目必须被删除");
  eq(ledger.stats.invalidated, 1, "ledger: invalidated 计数应为 1");
  eq(ledger.transform(readTool(), after, false), after, "ledger: 编辑后重读必须返回全量而非回执");
}

// ---- 5. 写入工具未登记过该路径时不报错、不虚增 invalidated ----
{
  const ledger = createReadLedger();
  ledger.transform(editTool(), "文件修改成功", false);
  eq(ledger.stats.invalidated, 0, "ledger: 未登记路径的写入不应计入 invalidated");
  eq(ledger.size, 0, "ledger: 账本仍为空");
}

// ---- 6. remote_write / remote_multi_edit 同样触发失效 ----
{
  for (const name of ["remote_write", "remote_multi_edit"]) {
    const ledger = createReadLedger();
    ledger.transform(readTool(), "body\n", false);
    ledger.transform({ name, args: { file_path: PATH, terminal_id: SCOPE } }, "ok", false);
    eq(ledger.size, 0, `ledger: ${name} 成功后条目必须失效`);
    eq(ledger.transform(readTool(), "body\n", false), "body\n", `ledger: ${name} 后重读必须返回全量`);
  }
}

// ---- 7. 部分读（offset/limit/lineStart/lineEnd）一律透传 ----
{
  for (const extra of [{ offset: 1, limit: 10 }, { lineStart: 1, lineEnd: 5 }]) {
    const ledger = createReadLedger();
    const text = "partial body\n";
    eq(ledger.transform(readTool(PATH, extra), text, false), text, "ledger: 部分读必须透传");
    eq(ledger.size, 0, "ledger: 部分读不得写入账本");
    eq(ledger.transform(readTool(PATH, extra), text, false), text, "ledger: 部分读重复调用仍透传");
  }
}

// ---- 8. 跨 connect_config_id 隔离 ----
{
  const ledger = createReadLedger();
  const text = "same body\n";
  ledger.transform({ name: "remote_read", args: { file_path: PATH, terminal_id: "host-a" } }, text, false);
  const other = ledger.transform({ name: "remote_read", args: { file_path: PATH, terminal_id: "host-b" } }, text, false);
  eq(other, text, "ledger: 不同机器同路径必须隔离，不得直接回执");
  eq(ledger.size, 2, "ledger: 两台机器各一条账目");
}

// ---- 9. 失败结果不记账、不失效 ----
{
  const ledger = createReadLedger();
  ledger.transform(readTool(), "body\n", false);
  eq(ledger.transform(readTool(), "read failed", true), "read failed", "ledger: 失败结果原样透传");
  eq(ledger.stats.hits, 0, "ledger: 失败结果不得命中回执");
  ledger.transform(editTool(), "edit failed", true);
  eq(ledger.size, 1, "ledger: 失败写入不得失效条目");
}

// ---- 10. 非读写工具不参与账本 ----
{
  const ledger = createReadLedger();
  const text = "terminal output\n";
  eq(ledger.transform({ name: "execute_terminal_command", args: { file_path: PATH } }, text, false), text, "ledger: 非读写工具必须透传");
  eq(ledger.size, 0, "ledger: 非读写工具不得记账");
}

// ---- 11. 缺路径/缺工具名时安全透传 ----
{
  const ledger = createReadLedger();
  eq(ledger.transform(null, "x", false), "x", "ledger: 空工具必须透传");
  eq(ledger.transform({ name: "remote_read", args: {} }, "x", false), "x", "ledger: 缺路径必须透传");
  eq(ledger.size, 0, "ledger: 缺路径不得记账");
}

// ---- 12. 参数名兼容 filePath / path ----
{
  for (const key of ["filePath", "path"]) {
    const ledger = createReadLedger();
    const tool = { name: "remote_read", args: { [key]: PATH, terminal_id: SCOPE } };
    ledger.transform(tool, "body\n", false);
    ok(ledger.transform(tool, "body\n", false).startsWith(RECEIPT_TAG), `ledger: ${key} 参数名必须同样命中`);
  }
}

// ---- 13. LRU 上限淘汰 ----
{
  const ledger = createReadLedger({ maxEntries: 3 });
  for (let i = 0; i < 5; i += 1) {
    ledger.transform(readTool(`C:\\work\\f${i}.js`), `body${i}\n`, false);
  }
  eq(ledger.size, 3, "ledger: 超出上限必须淘汰到 maxEntries");
  const oldest = ledger.transform(readTool("C:\\work\\f0.js"), "body0\n", false);
  eq(oldest, "body0\n", "ledger: 被淘汰路径重读应返回全量");
  const newest = ledger.transform(readTool("C:\\work\\f4.js"), "body4\n", false);
  ok(newest.startsWith(RECEIPT_TAG), "ledger: 最近路径应仍可回执");
}

// ---- 14. reset 清空账本 ----
{
  const ledger = createReadLedger();
  ledger.transform(readTool(), "body\n", false);
  ledger.reset();
  eq(ledger.size, 0, "ledger: reset 后账本为空");
  eq(ledger.transform(readTool(), "body\n", false), "body\n", "ledger: reset 后重读返回全量");
}

console.log(`[read-ledger.test] 全部通过（${checks} 项）`);
