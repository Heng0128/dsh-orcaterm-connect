/**
 * session-map.js（会话标识解析）单元测试。
 *
 * 覆盖：
 *   - cid 取值顺序：options.sessionId → Agent 会话 id → 内容哈希兜底
 *   - `session-` 前缀剥离与 CID_EPOCH 版本号（升版即换新 cid，断开旧上下文污染）
 *   - 辅助请求（会话标题等）派生 `-aux-<purpose>` 后缀，主对话 cid 不受影响
 *   - purpose 归一化/白名单：大写、空白、非法字符、非字符串一律降级为空
 *   - 回归：「你好 → 打招呼」根因 —— 标题请求与主对话绝不能落到同一个 cid
 *
 * 运行：node test/session-map.test.mjs
 */
import assert from "node:assert/strict";
import { createSessionResolver } from "../session-map.js";

let checks = 0;
function ok(cond, label) { checks += 1; assert.ok(cond, label); }
function eq(actual, expected, label) { checks += 1; assert.deepEqual(actual, expected, label); }

const noAgent = () => undefined;

// ---- 1. options.sessionId 优先级最高 ----
{
  const r = createSessionResolver({ currentAgent: () => ({ sessionId: "agent-1" }) }).resolve({ sessionId: "opt-1" });
  eq(r.source, "options", "options.sessionId 生效时 source 为 options");
  eq(r.cid, "cid-opt-1-orcaterm-v2", "cid 由 options.sessionId 派生 + 版本号 v2");
  eq(r.purpose, "", "主对话不派生 purpose");
  ok(!("parentCid" in r), "主对话不带 parentCid");
}

// ---- 2. 退回 Agent 会话 id（含 session 对象内嵌写法）----
{
  const r = createSessionResolver({ currentAgent: () => ({ sessionId: "agent-2" }) }).resolve({});
  eq(r.source, "session", "无 options.sessionId 时用 Agent 会话 id");
  eq(r.cid, "cid-agent-2-orcaterm-v2", "cid 由 Agent 会话 id 派生");
}
{
  const r = createSessionResolver({ currentAgent: () => ({ session: { id: "nested-3" } }) }).resolve({});
  eq(r.cid, "cid-nested-3-orcaterm-v2", "session 对象内的 id 也能取到");
}
{
  const r = createSessionResolver({ currentAgent: () => ({ id: 42, sessionId: "solid-4" }) }).resolve({});
  eq(r.cid, "cid-solid-4-orcaterm-v2", "sessionId 优先于 id，且只认非空字符串");
}

// ---- 3. session- 前缀剥离 + 相同会话稳定 ----
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const a = resolver.resolve({ sessionId: "session-abc" });
  const b = resolver.resolve({ sessionId: "session-abc" });
  eq(a.cid, "cid-abc-orcaterm-v2", "session- 前缀被剥掉");
  eq(a.cid, b.cid, "同一会话多次解析得到同一个 cid");
}

// ---- 4. 双兜底：内容哈希 ----
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const a = resolver.resolve({ messages: [{ role: "user", content: "你好" }] });
  const b = resolver.resolve({ messages: [{ role: "user", content: "你好" }] });
  const c = resolver.resolve({ messages: [{ role: "user", content: "再见" }] });
  eq(a.source, "fallback", "无任何会话 id 时走内容哈希兜底");
  ok(/^cid-dsh-[0-9a-f]{32}-orcaterm-v2$/u.test(a.cid), `哈希 cid 形如 cid-dsh-<32hex>-orcaterm-v2，实际 ${a.cid}`);
  eq(a.cid, b.cid, "同样内容 → 同样 cid（服务端上下文不串）");
  ok(a.cid !== c.cid, "不同内容 → 不同 cid");
}

// ---- 5. A/B 交错后，无 id 请求只按自己的消息内容兜底，不继承最近会话 ----
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const messagesA = [{ role: "user", content: "会话 A" }];
  const messagesB = [{ role: "user", content: "会话 B" }];
  const fallbackA = resolver.resolve({ messages: messagesA });
  resolver.resolve({ sessionId: "session-A" });
  const fallbackB = resolver.resolve({ messages: messagesB });
  resolver.resolve({ sessionId: "session-B" });
  const afterA = resolver.resolve({ messages: messagesA });
  const afterB = resolver.resolve({ messages: messagesB });

  eq(afterA.source, "fallback", "A 的无 id 请求仍走内容兜底");
  eq(afterB.source, "fallback", "B 的无 id 请求仍走内容兜底");
  eq(afterA.cid, fallbackA.cid, "A 的无 id cid 不受穿插的显式会话影响");
  eq(afterB.cid, fallbackB.cid, "B 的无 id cid 不受穿插的显式会话影响");
  ok(afterA.cid !== afterB.cid, "A/B 无 id 会话彼此隔离");
  ok(!afterA.cid.includes("session-A") && !afterB.cid.includes("session-B"), "兜底 cid 不包含最近会话 id");
}

// ---- 6. 最后一条用户文本相同，但早期历史不同必须得到不同 cid ----
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const lastUser = { role: "user", content: "同一个最后问题" };
  const historyA = [
    { role: "user", content: "早期问题 A" },
    { role: "assistant", content: "早期回答 A" },
    lastUser,
  ];
  const historyB = [
    { role: "user", content: "早期问题 B" },
    { role: "assistant", content: "早期回答 B" },
    lastUser,
  ];
  const a = resolver.resolve({ messages: historyA });
  const b = resolver.resolve({ messages: historyB });
  ok(a.cid !== b.cid, "完整历史参与指纹，不能只哈希最后一条用户文本");
  eq(resolver.resolve({ messages: historyA }).cid, a.cid, "相同完整消息重复解析保持稳定");
}

// ---- 7. 辅助请求派生 -aux-<purpose>，主对话不受影响（回归核心）----
{
  const resolver = createSessionResolver({ currentAgent: () => ({ sessionId: "s1" }) });
  const main = resolver.resolve({});
  const title = resolver.resolve({ purpose: "session-title" });
  eq(title.cid, "cid-s1-orcaterm-v2-aux-session-title", "标题请求派生出 -aux-session-title 后缀");
  eq(title.parentCid, "cid-s1-orcaterm-v2", "parentCid 记录主对话 cid");
  eq(title.purpose, "session-title", "purpose 原样返回");
  eq(title.source, "session", "source 继承基础解析结果");
  ok(main.cid !== title.cid, "标题请求与主对话必须不同 cid（否则「你好」会被当成起标题的延续）");
  eq(resolver.resolve({}).cid, main.cid, "辅助请求不影响后续主对话 cid");
}
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const messages = [{ role: "user", content: "无 id 的标题请求" }];
  const title = resolver.resolve({ messages, purpose: "session-title" });
  const main = resolver.resolve({ messages });
  eq(title.cid, `${main.cid}-aux-session-title`, "无 id 标题请求也派生独立 cid");
  eq(title.parentCid, main.cid, "无 id 标题请求的 parentCid 对应主请求");
  eq(title.source, "fallback", "无 id 标题请求继承 fallback 来源");
  ok(title.cid !== main.cid, "无 id 主请求与标题请求不能共用 cid");
  ok(!("parentCid" in main), "无 id 主请求不带 parentCid");
  eq(resolver.resolve({ messages }).cid, main.cid, "无 id 标题请求不影响后续主请求");
}

// ---- 8. purpose 归一化：大写/空白归一，非法值降级为空 ----
{
  const resolver = createSessionResolver({ currentAgent: () => ({ sessionId: "s2" }) });
  const r = resolver.resolve({ purpose: "  Session-Title  " });
  eq(r.purpose, "session-title", "purpose 去空白并转小写");
  eq(r.cid, "cid-s2-orcaterm-v2-aux-session-title", "归一化后再派生 cid");

  for (const bad of ["", "   ", "标题", "a b", "-lead", "x".repeat(33), null, undefined, 42, {}, []]) {
    const item = resolver.resolve({ purpose: bad });
    eq(item.purpose, "", `非法 purpose ${JSON.stringify(bad)} 归一为空串`);
    eq(item.cid, "cid-s2-orcaterm-v2", `非法 purpose ${JSON.stringify(bad)} 不派生 cid`);
    ok(!("parentCid" in item), `非法 purpose ${JSON.stringify(bad)} 不带 parentCid`);
  }
}

// ---- 9. 边界：无参 / 空对象 / messages 结构异常都不抛 ----
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const malformed = [undefined, null, 42, "bad", { role: "user", content: 42 }];
  for (const [index, arg] of [
    undefined,
    null,
    {},
    { messages: null },
    { messages: [] },
    { messages: {} },
    { messages: malformed },
    { messages: [{ get role() { throw new Error("bad getter"); }, content: "文本" }] },
  ].entries()) {
    const r = resolver.resolve(arg);
    ok(typeof r.cid === "string" && r.cid.length > 0, `异常样例 ${index} 返回非空 cid`);
    ok(/^cid-dsh-[0-9a-f]{32}-orcaterm-v2$/u.test(r.cid), "空内容或异常内容仍返回稳定哈希形状");
  }
  eq(resolver.resolve({ messages: [] }).cid, resolver.resolve({ messages: [] }).cid, "空消息重复解析保持稳定");
  const r = resolver.resolve({ messages: [{ role: "user", content: [{ type: "text", text: "数组内容" }] }] });
  ok(/^cid-dsh-[0-9a-f]{32}-orcaterm-v2$/u.test(r.cid), "数组式 content 也能取文本参与哈希");
}

// ---- 10. currentAgent 抛错时不静默吞掉（暴露问题优于串上下文）----
{
  const resolver = createSessionResolver({ currentAgent: () => { throw new Error("boom"); } });
  assert.throws(() => resolver.resolve({}), /boom/u, "currentAgent 抛错应向上冒泡");
  checks += 1;
}

// ---- 11. 附件身份参与隔离；循环内容安全；工具标识可区分历史 ----
{
  const resolver = createSessionResolver({ currentAgent: noAgent });
  const textBlock = { type: "text", text: "附件说明" };
  const plain = resolver.resolve({ messages: [{ role: "user", content: [textBlock] }] });
  const withAttachment = (attachmentId) => resolver.resolve({
    messages: [{ role: "user", content: [textBlock, { type: "image", attachment: { attachmentId } }] }],
  });
  const attachmentA = withAttachment("sha256:aaaa");
  const attachmentB = withAttachment("sha256:bbbb");
  ok(attachmentA.cid !== plain.cid, "附件存在时必须与纯文本会话区分");
  ok(attachmentA.cid !== attachmentB.cid, "相同文本搭配不同附件不得复用同一 cid");
  eq(withAttachment("sha256:aaaa").cid, attachmentA.cid, "相同附件身份保持稳定");

  const withRawImage = (data) => resolver.resolve({
    messages: [{ role: "user", content: [textBlock, { type: "image", source: { type: "base64", data } }] }],
  });
  ok(withRawImage("AAAA").cid !== withRawImage("BBBB").cid, "缺少附件 id 时按原始载荷摘要区分图片");
  const withRawFile = (data) => resolver.resolve({
    messages: [{ role: "user", content: [textBlock, { type: "file", data }] }],
  });
  ok(withRawFile(new Uint8Array([0, 255])).cid !== withRawFile(new Uint8Array([0, 254])).cid, "缺少附件 id 时按字节摘要区分文件");

  const cyclicContent = [];
  cyclicContent.push(textBlock, cyclicContent);
  const cyclicMessage = { role: "user", content: cyclicContent };
  cyclicMessage.self = cyclicMessage;
  eq(resolver.resolve({ messages: [cyclicMessage] }).cid, plain.cid, "循环对象不会崩溃，也不会污染指纹");

  const toolHistory = (id) => [
    { role: "assistant", content: [{ type: "tool-call", id, name: "read" }] },
    { role: "tool", toolCallId: id, content: "工具结果" },
  ];
  const toolA = resolver.resolve({ messages: toolHistory("call-a") });
  const toolB = resolver.resolve({ messages: toolHistory("call-b") });
  ok(toolA.cid !== toolB.cid, "必要的工具标识参与历史指纹");
  eq(resolver.resolve({ messages: toolHistory("call-a") }).cid, toolA.cid, "相同工具历史保持稳定");
}

console.log(`session-map.test.mjs: ${checks} 项通过`);
