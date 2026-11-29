import assert from "node:assert/strict";
import { ENVELOPE_KEYS, createEnvelopeStreamer, detectEnvelopeAt, extractAnswer, parseToolCall } from "../envelope.js";

let checks = 0;
function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}
function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

function feed(streamer, chunks) {
  const outputs = [];
  // feed 每次调用最多交付一个事件；被内部 pendingOut 暂存的事件需要用空片段继续驱动才能取出，
  // 否则同一帧内的「源叙述 + 已提取正文」会被压进 flush 尾巴，与逐字符分片的行为不一致。
  function pump() {
    let out = streamer.feed("");
    while (out) {
      outputs.push(out);
      out = streamer.feed("");
    }
  }
  for (const chunk of chunks) {
    const out = streamer.feed(chunk);
    if (out) outputs.push(out);
    pump();
  }
  const tail = streamer.flush();
  return { outputs, tail, tool: streamer.tool, blocked: streamer.blocked };
}

/**
 * 生产口径 harness：每个片段只调用一次 feed，片段之间不泵空 pendingOut；
 * 流末按 index.js pumpStream 的做法用空片段排空暂存输出，再 flush 一次。
 *
 * 与上面的泵式 harness 并存，用来暴露两类消费者的差异：泵式在每次喂片后都
 * 用 feed("") 摊平同帧输出，生产路径过去只在关流时 flush 一次，导致一次性
 * 大分片里靠后的答案/工具被压进 flush 而丢失。修复后两条路径的最终契约必须一致。
 */
function feedProduction(streamer, chunks) {
  const outputs = [];
  for (const chunk of chunks) {
    const out = streamer.feed(chunk);
    if (out) outputs.push(out);
  }
  // 对应 pumpStream 的流末排空：envelope.feed("") 直到返回 null。
  for (;;) {
    const out = streamer.feed("");
    if (!out) break;
    outputs.push(out);
  }
  const tail = streamer.flush();
  // 二次 flush 是幂等性契约：内容只能交付一次。
  const repeat = streamer.flush();
  return { outputs, tail, tool: streamer.tool, repeat };
}

function joined(outputs, type) {
  return outputs.filter((out) => out.type === type).map((out) => out.text).join("");
}

function displayedText(result) {
  const narrative = joined(result.outputs, "narrative");
  const tail = result.tail.fallback && narrative && result.tail.text.startsWith(narrative)
    ? result.tail.text.slice(narrative.length)
    : result.tail.text;
  return joined(result.outputs, "text") + tail;
}

function splitMatrix(payload) {
  const variants = [
    [payload],
    Array.from(payload),
  ];
  for (let cut = 1; cut < payload.length; cut += 1) {
    variants.push([payload.slice(0, cut), payload.slice(cut)]);
  }
  for (let first = 1; first < payload.length - 1; first += 1) {
    for (let second = first + 1; second < payload.length; second += 1) {
      variants.push([
        payload.slice(0, first),
        payload.slice(first, second),
        payload.slice(second),
      ]);
    }
  }
  return variants;
}

function completion(answer) {
  return JSON.stringify({ action: "completion", ph_1: "--", taskCompletion: answer });
}

const DSML_CALL = [
  "<｜｜DSML｜｜ calls>",
  '<｜｜DSML｜｜ invoke name="read_file">',
  '<｜｜DSML｜｜ parameter name="path">"src/index.js"</｜｜DSML｜｜ parameter>',
  '<｜｜DSML｜｜ parameter name="offset">2</｜｜DSML｜｜ parameter>',
  "</｜｜DSML｜｜ invoke>",
  "</｜｜DSML｜｜ calls>",
].join("\n");

{
  const answer = '答案 "引号" 与 \\ 反斜杠';
  const result = feed(createEnvelopeStreamer(), [...completion(answer)]);
  eq(joined(result.outputs, "text"), answer, "completion: 逐字符 feed 应还原转义正文");
  ok(result.outputs.filter((out) => out.type === "text").every((out) => out.resolved === true), "completion: 已提取正文应标记 resolved");
  eq(result.tail, { text: "", fallback: false }, "completion: 收尾不得重复正文");
  eq(result.tool, null, "completion: 不得误判工具");
}

{
  const prose = "这是一段没有信封的纯散文。";
  const result = feed(createEnvelopeStreamer(), [...prose]);
  eq(joined(result.outputs, "narrative"), "", "plain: 短散文在守卫期内不得提前泄漏");
  eq(result.tail, { text: prose, fallback: true }, "plain: 流末应标记为正文兜底");
  eq(result.tool, null, "plain: 不得误判工具");
}

{
  const ask = JSON.stringify({ action: "ask", question: "继续吗？", options: ["A", "B"] });
  const result = feed(createEnvelopeStreamer(), [...ask]);
  eq(joined(result.outputs, "text"), "继续吗？\n\n1. A\n2. B", "ask: 流式反问应还原问题与选项");
  ok(result.outputs.filter((out) => out.type === "text").every((out) => out.resolved === true), "ask: 已提取展示文本应标记 resolved");
  eq(result.tail, { text: "", fallback: false }, "ask: 收尾不得重复问题");
  eq(result.tool, null, "ask: 不得误判工具");
}

{
  const ask = JSON.stringify({
    action: "ask",
    metadata: { taskCompletion: "内部字段", question: "嵌套问题" },
    question: "根问题",
    options: ["A"],
  });
  const result = feed(createEnvelopeStreamer(), [...ask]);
  eq(joined(result.outputs, "text"), "根问题\n\n1. A", "ask: 只读取根问题，忽略 metadata 同名字段");
  eq(result.tail, { text: "", fallback: false }, "ask: 根问题收尾不得回退协议原文");
}

{
  const payload = JSON.stringify({
    action: "completion",
    metadata: { taskCompletion: "嵌套答案" },
    taskCompletion: "根答案",
  });
  const result = feed(createEnvelopeStreamer(), [...payload]);
  eq(joined(result.outputs, "text"), "根答案", "completion: 只读取根 taskCompletion");
  eq(result.tail, { text: "", fallback: false }, "completion: 根答案不得重复或泄漏嵌套字段");
}

{
  const fenced = `\`\`\`json\n${completion("围栏正文")}\n\`\`\``;
  const result = feed(createEnvelopeStreamer(), [...fenced]);
  eq(joined(result.outputs, "text"), "围栏正文", "fence: 应剥掉 JSON 围栏");
  ok(!joined(result.outputs, "text").includes("```"), "fence: 不得泄漏围栏标记");
  eq(result.tool, null, "fence: 不得误判工具");
}

{
  const prefix = "信封前的前置说明。".repeat(8);
  const result = feed(createEnvelopeStreamer(), [...prefix, ...completion("守卫后的答案")]);
  ok(joined(result.outputs, "narrative").includes(prefix), "PLAIN_GUARD: 前置散文不得被切断或丢弃");
  eq(joined(result.outputs, "text"), "守卫后的答案", "PLAIN_GUARD: 后续信封仍应被识别");
  eq(result.tool, null, "PLAIN_GUARD: completion 不得误判工具");
}

{
  const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [...DSML_CALL]);
  const tool = result.outputs.find((out) => out.type === "tool") || result.tool;
  ok(tool, "DSML: 流式完整调用必须产出工具");
  eq(tool?.name, "read_file", "DSML: 工具名应被解析");
  eq(tool?.args, { path: "src/index.js", offset: 2 }, "DSML: 参数应被完整解析");
  eq(result.tail, { text: "", fallback: false }, "DSML: 工具调用不得回退为正文");
}

{
  const prefix = "先读取这个文件。";
  const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [...prefix, ...DSML_CALL]);
  ok(joined(result.outputs, "narrative").includes(prefix), "DSML: 前置散文不得被工具调用吞掉");
  eq(result.tool?.name, "read_file", "DSML: 前置散文存在时仍须保留工具调用");
  eq(result.tool?.args, { path: "src/index.js", offset: 2 }, "DSML: 前置散文存在时参数仍须完整");
}

{
  const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["write_file"]) }), [...DSML_CALL]);
  eq(result.tool, null, "DSML: 白名单外工具不得执行");
  ok(!result.outputs.some((out) => out.type === "tool"), "DSML: 白名单外工具不得产出调用事件");
  eq(result.tail, { text: "", fallback: false }, "DSML: 白名单外调用不得作为正文泄漏");
}

{
  const parsed = parseToolCall(DSML_CALL, new Set(["read_file"]));
  eq(parsed?.name, "read_file", "DSML: 一次性解析应保持相同工具契约");
  eq(parsed?.args, { path: "src/index.js", offset: 2 }, "DSML: 一次性解析应保持相同参数");
}

{
  // 缺少 DSML 起始标记的畸形调用会作为 fallback 最终展示文本，不得再被解析为工具。
  const malformed = '<invoke name="danger"></｜｜DSML｜｜ invoke>';
  const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [...malformed]);
  eq(result.tail, { text: malformed, fallback: true }, "malformed DSML: 白名单外调用仍保留 fallback 展示文本");
  eq(result.tool, null, "malformed DSML: 白名单外工具不得执行");
  eq(parseToolCall(malformed, new Set(["read_file"])), null, "malformed DSML: 一次性解析必须校验白名单");
  eq(parseToolCall(malformed, new Set(["danger"])), null, "malformed DSML: fallback 文本不得二次解析为工具");
  const allowed = feed(createEnvelopeStreamer({ allowedTools: new Set(["danger"]) }), [malformed]);
  eq(allowed.tool, null, "malformed DSML: flush 不得把 fallback 展示文本解析为工具");
  eq(allowed.tail, { text: malformed, fallback: true }, "malformed DSML: 白名单内也必须保留最终展示文本");
}

{
  const prose = '示例：{"action":"review","tool":{"name":"read_file","args":{"path":"x"}}}';
  const streamer = createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) });
  const result = feed(streamer, [...prose]);
  eq(result.tool, null, "embedded tool: 散文中的协议示例不得执行");
  ok(!result.outputs.some((out) => out.type === "tool"), "embedded tool: 不得产出工具事件");
  eq(result.tail, { text: prose, fallback: true }, "embedded tool: 示例 JSON 应保留在正文里");
  eq(parseToolCall(prose, new Set(["read_file"])), null, "embedded tool: 一次性解析也不得执行示例");
}

{
  const call = JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "x" } } });
  const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [...call]);
  const tool = result.outputs.find((out) => out.type === "tool") || result.tool;
  eq(tool?.name, "read_file", "leading tool: 回复开头的工具信封仍应执行");
  eq(tool?.args, { path: "x" }, "leading tool: 真实工具参数不得被抑制");
}

{
  const prose = "静默兜底。";
  const streamer = createEnvelopeStreamer();
  streamer.feed(prose);
  const pending = streamer.drainPlainText();
  eq(pending, prose, "drainPlainText: 极短散文也应能提前取走");
  eq(streamer.drainPlainText(), "", "drainPlainText: 同一段文本不得重复取走");
  eq(streamer.flush().text, "", "drainPlainText: 提前取走后不得重复补发");
}

{
  const streamer = createEnvelopeStreamer();
  streamer.feed('安全前缀{"act');
  eq(streamer.drainPlainText(), "安全前缀", "drainPlainText: 不得切断潜在的 JSON 标记");
  eq(streamer.flush().text, '{"act', "drainPlainText: 潜在标记尾部必须保留");
}

{
  for (const key of ENVELOPE_KEYS) {
    eq(detectEnvelopeAt(`前缀 {"${key}":"值"}`), 3, `detectEnvelopeAt: 应识别 ${key}`);
  }
  eq(detectEnvelopeAt("普通文本"), -1, "detectEnvelopeAt: 无信封时应返回 -1");
  eq(detectEnvelopeAt('前缀 {"text":"后"} 与 {"action":"review"}'), 3, "detectEnvelopeAt: 应返回最早匹配位置");
}

{
  const prose = '示例 {"content":"这段 JSON 属于正文"}';
  const result = feed(createEnvelopeStreamer(), [...prose]);
  eq(result.tool, null, "embedded envelope: 非工具信封示例不得执行");
  eq(result.tail, { text: prose, fallback: true }, "embedded envelope: 非工具信封示例应原样保留");
}

{
  const prose = "{1, 2, 3} 是集合写法";
  for (const chunks of [[prose], [...prose]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(result.tail, { text: prose, fallback: true }, "bare JSON: 非信封内容必须整体回退为正文");
    eq(result.tool, null, "bare JSON: 不得误判工具");
  }
}

{
  const answer = "已经收到的一半答案";
  const partial = '{"action":"completion","ph_1":"--","taskCompletion":"' + answer;
  const splitChunks = [
    '{"action":"completion","ph_1":"--","taskCom',
    'pletion":"已经收到的',
    "一半答案",
  ];
  for (const chunks of [[partial], [...partial], splitChunks]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), answer, "truncated completion: 已收到的答案字符不得丢弃");
    eq(result.tail, { text: "", fallback: false, incomplete: true }, "truncated completion: 已发部分不得重复回退，并标记未完整闭合");
  }
}

{
  const prose = "这段前言必须保留。".repeat(4);
  const payload = prose + completion("");
  for (const chunks of [[payload], [...payload]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), "", "empty completion: 空信封不得产生假正文");
    eq(result.tail, { text: prose, fallback: true }, "empty completion: 前言必须作为正文兜底");
  }
}

{
  const payload = JSON.stringify({ action: "review", ph_1: "--", tool: { type: "ui", name: "fetch", args: { url: "x" } } });
  for (const chunks of [[payload], [...payload]]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool, null, "blocked review: 白名单外工具不得执行");
    // 协议原文不是回答：拦截原因由 blocked 结构化留档并回灌给模型，
    // 正文必须为空，绝不能把整段 review JSON 当成回答打到聊天里。
    eq(result.tail, { text: "", fallback: false }, "blocked review: 协议原文不得作为正文泄漏");
    eq(result.blocked?.code, "TOOL_NOT_ALLOWED", "blocked review: 拦截原因必须结构化留档");
  }
}

{
  const payload = completion("第一段") + completion("第二段");
  for (const chunks of [[payload], [...payload]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    const text = joined(result.outputs, "text") + result.tail.text;
    eq(text, "第一段第二段", "double completion: 连续信封必须各自还原正文");
    ok(!text.includes('"action"'), "double completion: 不得泄漏第二个信封原文");
  }
}

{
  const streamer = createEnvelopeStreamer();
  const first = streamer.feed("前置叙述" + completion("完整答案"));
  eq(first, { type: "narrative", text: "前置叙述" }, "pendingOut: 同帧前置叙述应先返回");
  const second = streamer.feed("后续正文");
  eq(second, { type: "text", text: "完整答案", resolved: true }, "pendingOut: 返回暂存答案时仍须消费后续正文");
  eq(streamer.flush(), { text: "前置叙述后续正文", fallback: true }, "pendingOut: 收尾须保留后续正文且不得重复答案");
  eq(streamer.flush(), { text: "", fallback: false }, "pendingOut: 内容交出后再次收尾应为空");
}

{
  const streamer = createEnvelopeStreamer();
  const outputs = [
    streamer.feed("前场" + completion("答案一") + completion("答案二") + completion("答案三")),
    streamer.feed("后一"),
    streamer.feed("后二"),
    streamer.feed("后三"),
    streamer.feed("后四"),
  ];
  eq(outputs, [
    { type: "narrative", text: "前场" },
    { type: "text", text: "答案一", resolved: true },
    { type: "text", text: "答案二", resolved: true },
    { type: "text", text: "答案三", resolved: true },
    { type: "narrative", text: "后一后二后三" },
  ], "pendingOut chain: 连续暂存输出与后续分片必须保持顺序且不重复");
  eq(streamer.flush(), { text: "前场后一后二后三后四", fallback: true }, "pendingOut chain: 收尾不得丢失最后一段正文");
  eq(streamer.flush(), { text: "", fallback: false }, "pendingOut chain: 收尾后的暂存状态必须清空");
}

{
  const review = JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "x" } } });
  const streamer = createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) });
  eq(streamer.feed("前场" + completion("答案") + review), { type: "narrative", text: "前场" }, "pending tool: 前置叙述应先返回");
  eq(streamer.feed("工具后的正文"), { type: "text", text: "答案", resolved: true }, "pending tool: 暂存答案返回前须处理残余工具");
  eq(streamer.tool?.name, "read_file", "pending tool: 工具状态须随残余处理更新");
  eq(streamer.feed("更多正文"), { type: "tool", name: "read_file", args: { path: "x" }, tool: { name: "read_file", args: { path: "x" } } }, "pending tool: 工具事件须按顺序返回且不递归重复");
  eq(streamer.feed("终止后的正文"), null, "pending tool: 工具完成后不得继续消费正文");
  eq(streamer.flush(), { text: "", fallback: false }, "pending tool: 工具收尾不得回退为正文");
}

{
  const prose = "{1, 2, 3} 是集合写法";
  const payload = `\`\`\`json\n${prose}\n\`\`\``;
  for (const chunks of [[payload], [...payload]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(result.tail, { text: prose, fallback: true }, "invalid fence: 非法 JSON 围栏应剥壳后回退");
  }
}

{
  for (const chunks of [[DSML_CALL], [...DSML_CALL]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(result.tool?.name, "read_file", "DSML consistency: undefined 白名单应保持不限制语义");
    eq(result.tool?.args, { path: "src/index.js", offset: 2 }, "DSML consistency: 参数应完整");
    eq(result.tail, { text: "", fallback: false }, "DSML consistency: 完整调用不得进入 fallback");
  }
  eq(parseToolCall(DSML_CALL)?.name, "read_file", "DSML consistency: 一次性解析应保持不限制语义");
}

{
  const review = JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "x" } } });
  for (const [payload, label, expectedTail] of [
    // 协议原文不是回答：拦截原因由 blocked 留档回灌，正文必须为空。
    [review, "review", { text: "", fallback: false }],
    [DSML_CALL, "DSML", { text: "", fallback: false }],
  ]) {
    for (const chunks of [[payload], [...payload]]) {
      const result = feed(createEnvelopeStreamer({ allowedTools: new Set() }), chunks);
      eq(result.tool, null, `empty Set: ${label} 不得执行任何工具`);
      ok(!result.outputs.some((out) => out.type === "tool"), `empty Set: ${label} 不得产出工具事件`);
      eq(result.tail, expectedTail, `empty Set: ${label} 展示语义应保持不变`);
    }
    eq(parseToolCall(payload, new Set()), null, `empty Set: ${label} 一次性解析也不得执行工具`);
  }
}

{
  const review = JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "x" } } });
  eq(parseToolCall(DSML_CALL, new Set(["write_file"])), null, "disabled tool: 一次性 DSML 解析必须拒绝禁用工具");
  eq(parseToolCall(review, new Set(["write_file"])), null, "disabled tool: 一次性 review 解析必须拒绝禁用工具");
}

{
  const full = JSON.stringify({ action: "review", ph_1: "--", tool: { name: "read_file", args: { path: "x" } } });
  const truncated = full.slice(0, -1);
  for (const chunks of [[truncated], [...truncated]]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool, null, "truncated review: 内层 tool 闭合不得提前执行");
    ok(!result.outputs.some((out) => out.type === "tool"), "truncated review: 不得产出工具事件");
    eq(result.tail, { text: truncated, fallback: true, incomplete: true }, "truncated review: 外层截断必须保留并标记 incomplete");
  }
  eq(parseToolCall(truncated, new Set(["read_file"])), null, "truncated review: 一次性解析也不得执行");
}

{
  const nested = JSON.stringify({
    action: "review",
    metadata: { tool: { name: "read_file", args: { path: "nested" } } },
  });
  for (const chunks of [[nested], [...nested]]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool, null, "nested metadata.tool: 不得把嵌套字段当作根工具");
    // 结构错误的 review 信封属于协议原文，不能当回答展示；拦截原因走 blocked 回灌模型。
    eq(result.tail, { text: "", fallback: false }, "nested metadata.tool: 协议原文不得作为正文泄漏");
    eq(result.blocked?.code, "TOOL_ENVELOPE_INVALID", "nested metadata.tool: 结构错误必须结构化留档");
  }
  eq(parseToolCall(nested, new Set(["read_file"])), null, "nested metadata.tool: 一次性解析也不得执行");
}

{
  const noAction = JSON.stringify({ tool: { name: "read_file", args: { path: "x" } } });
  for (const chunks of [[noAction], [...noAction]]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool, null, "review action: 缺少 action=review 不得执行");
    eq(result.tail, { text: noAction, fallback: true }, "review action: 缺少 action 的信封不得静默丢弃");
  }
}

{
  const payload = JSON.stringify({
    action: "review",
    metadata: { tool: { name: "danger", args: {} } },
    tool: { name: "read_file", args: { path: "top-level" } },
  });
  for (const chunks of [[payload], [...payload]]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool?.name, "read_file", "top-level tool: 嵌套字段在先时仍须识别根 tool");
    eq(result.tool?.args, { path: "top-level" }, "top-level tool: 必须使用根 tool 参数");
    eq(result.tail, { text: "", fallback: false }, "top-level tool: 完整调用不得回退");
  }
}

{
  for (const payload of [
    "前言：" + completion("答案"),
    "前言：" + JSON.stringify({ action: "ask", question: "继续吗？", options: ["A"] }),
  ]) {
    for (const chunks of [[payload], [...payload]]) {
      const result = feed(createEnvelopeStreamer(), chunks);
      eq(joined(result.outputs, "narrative"), "前言：", "resolved flush: 前置叙述行为应保持不变");
      ok(result.outputs.filter((out) => out.type === "text").every((out) => out.resolved === true), "resolved flush: 流式已提取文本应标记 resolved");
      if (result.tail.text && result.tail.fallback === false) {
        eq(result.tail.resolved, true, "resolved flush: 已提取展示文本不得被二次解析");
      }
    }
  }
}

{
  const answer = "答案字符串已闭合";
  const truncated = completion(answer).slice(0, -1);
  const closingQuoteAt = truncated.lastIndexOf('"');
  const splitChunks = [truncated.slice(0, closingQuoteAt), truncated.slice(closingQuoteAt)];
  for (const chunks of [[truncated], [...truncated], splitChunks]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), answer, "truncated completion root: 已闭合答案不得重复或丢弃");
    eq(result.tail, { text: "", fallback: false, incomplete: true }, "truncated completion root: 外层截断须标记 incomplete");
  }
}

{
  const answer = '根答案 "引号" 与 \\ 反斜杠';
  const full = JSON.stringify({
    action: "completion",
    metadata: { taskCompletion: "嵌套答案" },
    taskCompletion: answer,
    trailing: { taskCompletion: "尾部嵌套答案" },
  });
  const truncated = full.slice(0, -1);
  const rootAt = truncated.indexOf('"taskCompletion":"');
  const splitChunks = [truncated.slice(0, rootAt + 18), truncated.slice(rootAt + 18)];
  for (const chunks of [[truncated], [...truncated], splitChunks]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), answer, "truncated metadata: 只实时提取根 taskCompletion");
    eq(result.tail, { text: "", fallback: false, incomplete: true }, "truncated metadata: 根字段尾部不得回退或重复");
  }
}

{
  const truncated = '{"action":"completion","ph_1":"--"';
  for (const chunks of [[truncated], [...truncated]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), "", "truncated completion gate: 尚未提取到答案");
    eq(result.tail, { text: truncated, fallback: true, incomplete: true }, "truncated completion gate: 原文须保留并标记 incomplete");
  }
}

{
  const ask = JSON.stringify({ action: "ask", question: "继续吗？", options: ["A", "B"] });
  const truncated = ask.slice(0, -1);
  for (const chunks of [[truncated], [...truncated]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(result.tool, null, "truncated ask: 不得误判工具");
    eq(result.tail, { text: truncated, fallback: true, incomplete: true }, "truncated ask: 截断信封须保留并标记 incomplete");
  }
}

{
  const first = completion("第一段");
  const second = completion("第二段").slice(0, -1);
  for (const chunks of [[first + second], [...first, ...second]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text") + result.tail.text, "第一段第二段", "residual incomplete: 前后信封正文不得重复或丢失");
    eq(result.tail.incomplete, true, "residual incomplete: 子信封截断状态须向上传递");
  }
}

{
  const prose = "这段前言必须保留。".repeat(4);
  const whitespace = " \n\t";
  const payload = prose + completion(whitespace);
  for (const chunks of [[payload], [...payload]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(result.tool, null, "whitespace completion: 不得误判工具");
    ok(!result.tail.text.includes("taskCompletion"), "whitespace completion: 不得把空白答案回退成协议原文");
    eq(result.tail.incomplete, undefined, "whitespace completion: 完整信封不得标记 incomplete");
    eq(joined(result.outputs, "narrative"), prose, "whitespace completion: 前置叙述不得丢失");
    eq(joined(result.outputs, "text") + (result.tail.fallback ? "" : result.tail.text), whitespace, "whitespace completion: 已提取字符仍须信息守恒");
  }
}

{
  for (const answer of ["\n\n答案\n\n", " \n\t"]) {
    eq(extractAnswer(completion(answer)), answer, "extractAnswer: 已提取答案必须保留首尾空白");
  }
}

// ---- 四个已复现边界：完整/逐字符/关键分片回归 ----
{
  const prefix = "前置叙述";
  const first = completion("甲");
  const second = completion("乙");
  const payload = prefix + first + second;
  for (const chunks of [[payload], Array.from(payload), [prefix + first, second]]) {
    const streamer = createEnvelopeStreamer();
    const outputs = chunks.map((chunk) => streamer.feed(chunk)).filter(Boolean);
    const tail = streamer.flush();
    eq(joined(outputs, "narrative"), prefix, "flush chain: 前置叙述仍走旁白通道");
    eq(displayedText({ outputs, tail }), "甲乙", "flush chain: pendingOut 与残余答案均须交付");
    eq(tail.incomplete, undefined, "flush chain: 完整信封不得误报 incomplete");
    const trailing = streamer.flush();
    ok(!trailing.text.includes("甲") && !trailing.text.includes("乙"), "flush chain: 已交付答案不得再次出现");
    eq(streamer.flush(), { text: "", fallback: false }, "flush chain: 排空后重复收尾应为空");
  }

  const streamer = createEnvelopeStreamer();
  eq(streamer.feed(payload), { type: "narrative", text: prefix }, "flush chain: 同帧先返回前置叙述");
  eq(streamer.flush(), { text: "甲乙", fallback: false, resolved: true }, "flush chain: flush 须排空尚未返回的答案链");
  eq(streamer.flush(), { text: prefix, fallback: true }, "flush chain: 源叙述仍保留给展示层去重");
  eq(streamer.flush(), { text: "", fallback: false }, "flush chain: 答案与残余只能交出一次");
}

{
  const review = JSON.stringify({ action: "review", ph_1: "--", tool: { name: "read_file", args: { path: "x" } } });
  const closing = [];
  for (let i = 0; i < review.length; i += 1) {
    if (review[i] === "}") closing.push(i);
  }
  eq(closing.length, 3, "residual braces: 用例须覆盖三层闭合");
  const variants = [
    [completion("甲"), review],
    [completion("甲"), ...review],
    [
      completion("甲"),
      review.slice(0, closing[0] + 1),
      review.slice(closing[0] + 1, closing[1] + 1),
      review.slice(closing[1] + 1),
    ],
  ];
  for (const chunks of variants) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(joined(result.outputs, "text"), "甲", "residual braces: 前一个答案不得丢失");
    eq(result.tool?.name, "read_file", "residual braces: 下一个完整 review 必须执行");
    eq(result.tool?.args, { path: "x" }, "residual braces: 工具参数不得被清理");
    eq(result.tail, { text: "", fallback: false }, "residual braces: 完整工具信封不得回退或误报 incomplete");
  }
}

{
  const variants = [
    [completion("甲"), DSML_CALL],
    [completion("甲"), ...DSML_CALL],
    [completion("甲"), ...Array.from({ length: Math.ceil(DSML_CALL.length / 5) }, (_, i) => DSML_CALL.slice(i * 5, i * 5 + 5))],
  ];
  for (const chunks of variants) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(joined(result.outputs, "text"), "甲", "residual DSML: 前一个答案不得丢失");
    eq(result.tool?.name, "read_file", "residual DSML: 潜在标记完整后必须产出工具");
    eq(result.tool?.args, { path: "src/index.js", offset: 2 }, "residual DSML: 参数须完整");
    ok(!joined(result.outputs, "narrative").includes("DSML"), "residual DSML: 协议标记不得提前旁白化");
    eq(result.tail, { text: "", fallback: false }, "residual DSML: 白名单内调用不得回退");
  }

  const malformed = DSML_CALL.replace('invoke name="read_file"', "invoke");
  for (const chunks of [[completion("甲"), malformed], [completion("甲"), ...malformed]]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool, null, "residual DSML malformed: 畸形调用不得执行");
    ok(!JSON.stringify(result.outputs).includes("DSML"), "residual DSML malformed: 协议标记不得泄漏");
    eq(result.tail, { text: "", fallback: false }, "residual DSML malformed: 无法识别的调用块按契约丢弃");
  }

  for (const allowedTools of [new Set(), new Set(["write_file"])]) {
    const result = feed(createEnvelopeStreamer({ allowedTools }), [completion("甲"), ...DSML_CALL]);
    eq(result.tool, null, "residual DSML blocked: 白名单外调用不得执行");
    ok(!JSON.stringify(result.outputs).includes("DSML"), "residual DSML blocked: 白名单外标记不得泄漏");
    eq(result.tail, { text: "", fallback: false }, "residual DSML blocked: 展示语义保持不变");
  }
}

{
  const prefix = "前置说明";
  const root = JSON.stringify({
    metadata: { taskCompletion: "嵌套答案" },
    action: "completion",
    taskCompletion: "根答案",
  });
  const payload = prefix + root;
  for (const chunks of [[payload], Array.from(payload), [prefix + root.slice(0, root.indexOf('"action"')), root.slice(root.indexOf('"action"'))]]) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), "根答案", "root fields: 前置说明后只提取根 taskCompletion");
    ok(!JSON.stringify(result.outputs).includes("嵌套答案"), "root fields: metadata 优先级不得泄漏嵌套答案");
    eq(result.tail, { text: prefix, fallback: true }, "root fields: 源叙述仍由展示层去重");
    eq(result.tool, null, "root fields: 嵌套答案不得触发工具");
  }

  const example = '工具协议示例：{"action":"review","tool":{"name":"read_file","args":{"path":"demo.txt"}}}';
  const real = completion("后续真实答案");
  for (const chunks of [[example + real], Array.from(example + real)]) {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks);
    eq(result.tool, null, "root fields: 前言中的工具样式示例不得执行");
    eq(joined(result.outputs, "text"), "后续真实答案", "root fields: 示例后的真实信封仍须处理");
    ok(joined(result.outputs, "narrative").includes(example), "root fields: 前言示例不得从源叙述删除");
  }
}

// ---- split-matrix：穷举所有单切点与三片切点 ----
{
  const review = JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "x" } } });
  const root = JSON.stringify({ metadata: { taskCompletion: "嵌套答案" }, action: "completion", taskCompletion: "根答案" });
  const cases = [
    {
      label: "residual review braces",
      payload: completion("甲") + review,
      allowedTools: new Set(["read_file"]),
      text: "甲",
      tool: "read_file",
      tail: { text: "", fallback: false },
    },
    {
      label: "residual DSML",
      payload: completion("甲") + DSML_CALL,
      allowedTools: new Set(["read_file"]),
      text: "甲",
      tool: "read_file",
      tail: { text: "", fallback: false },
    },
    {
      label: "flush pending chain",
      payload: "前置叙述" + completion("甲") + completion("乙"),
      text: "甲乙",
      tool: null,
      tail: { text: "前置叙述", fallback: true },
    },
    {
      label: "root field after prose",
      payload: "前置说明" + root,
      text: "根答案",
      tool: null,
      tail: { text: "前置说明", fallback: true },
    },
  ];
  let splitCases = 0;
  for (const item of cases) {
    for (const chunks of splitMatrix(item.payload)) {
      splitCases += 1;
      const result = feed(createEnvelopeStreamer({ allowedTools: item.allowedTools }), chunks);
      eq(displayedText(result), item.text, `split-matrix ${item.label}: 正文必须守恒（${splitCases}）`);
      eq(result.tool?.name ?? null, item.tool, `split-matrix ${item.label}: 工具契约必须一致（${splitCases}）`);
      eq(result.tail.incomplete, undefined, `split-matrix ${item.label}: 完整信封不得误报 incomplete（${splitCases}）`);
      ok(!JSON.stringify(result.outputs).includes("嵌套答案"), `split-matrix ${item.label}: 嵌套答案不得泄漏（${splitCases}）`);
      ok(!JSON.stringify(result.outputs).includes("DSML"), `split-matrix ${item.label}: DSML 标记不得泄漏（${splitCases}）`);
    }
  }
  console.log(`[envelope.test] split-matrix 穷举通过（${splitCases} 组分片）`);
}

// ---- 回归：散文未闭合 `{` 后接真实信封 ----
{
  const prefix = "说明{" + "填".repeat(40);
  const payload = prefix + completion("答案");
  const variants = {
    "单块": [payload],
    "逐字符": [...payload],
    "7字节分片": Array.from({ length: Math.ceil(payload.length / 7) }, (_, i) => payload.slice(i * 7, i * 7 + 7)),
  };
  for (const [label, chunks] of Object.entries(variants)) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), "答案", `plain brace ${label}: 仍须提取根 taskCompletion`);
    ok(result.outputs.filter((out) => out.type === "text").every((out) => out.resolved === true), `plain brace ${label}: 已提取正文应标记 resolved`);
    eq(joined(result.outputs, "narrative"), prefix, `plain brace ${label}: 散文前言不得丢失`);
    eq(result.tail, { text: prefix, fallback: true }, `plain brace ${label}: 前言作为源叙述保留且不得报 incomplete`);
    eq(result.tool, null, `plain brace ${label}: 不得误判工具`);
  }
}

// ---- 回归：错配/未闭合 DSML 只删平衡同名配对，不吞掉中间合法块 ----
{
  // 前置 `{` 用于让整段走 gate/fallback，从而在公共 API 上观察 stripDsml 的完整输出。
  const broken = 'A<|| calls>broken</|| invoke>MID</|| calls>B<|| invoke name="g">ok</|| invoke>C';
  const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["g"]) }), ["{" + broken]);
  eq(result.tail, { text: "{ABC", fallback: true }, "stripDsml 错配: 错配闭合由外侧同名配对覆盖，合法 invoke 独立配对");
  ok(!result.tail.text.includes("ok"), "stripDsml 错配: 合法 invoke 不得被外侧坏块吞掉");

  const unclosed = "X<|| invoke>unclosed Y<|| calls>fine</|| calls>Z";
  const second = feed(createEnvelopeStreamer(), ["{" + unclosed]);
  eq(second.tail, { text: "{X<|| invoke>unclosed YZ", fallback: true }, "stripDsml 未闭合: 未闭合标签原样保留，后续合法块正常删除");

  const folded = "<||CALLS>x</||calls>";
  const third = feed(createEnvelopeStreamer(), ["{" + folded]);
  eq(third.tail, { text: "{", fallback: true }, "stripDsml 大小写: /i 语义下同名配对仍须删除");

  const malformed = "<｜｜DSML｜｜ invoke>xx</｜｜DSML｜｜ invoke>";
  const fourth = feed(createEnvelopeStreamer(), ["{" + malformed]);
  eq(fourth.tail, { text: "{", fallback: true }, "stripDsml 畸形: 无工具名的平衡同名块整段剥除");
}

// ---- fallback 只删 DSML 协议块，不得 trim 正文首尾空白 ----
{
  const cases = [
    {
      label: "无删除区间",
      raw: "\n\n{ABC\n\n",
      expected: "\n\n{ABC\n\n",
    },
    {
      label: "有删除区间",
      raw: "\n\n{ABC<|| calls>drop</|| calls>DEF\n\n",
      expected: "\n\n{ABCDEF\n\n",
    },
  ];
  for (const item of cases) {
    for (const chunks of [[item.raw], [...item.raw]]) {
      const result = feed(createEnvelopeStreamer(), chunks);
      eq(result.tail, { text: item.expected, fallback: true }, `fallback ${item.label}: 正文边缘空白必须守恒`);
    }
  }
}

// ---- 性能回归：2MB 未闭合 DSML 不得再触发回溯式膨胀 ----
{
  const unit = "<|| invoke>";
  const n = Math.floor((2 * 1024 * 1024) / unit.length);
  const payload = "{" + unit.repeat(n);
  const t0 = process.hrtime.bigint();
  const result = feed(createEnvelopeStreamer(), [payload]);
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  eq(result.tail.text.length, payload.length, "perf stripDsml: 未闭合标签须原样保留");
  ok(result.tail.text === payload, "perf stripDsml: 未闭合标签内容不得被修改");
  ok(elapsedMs < 2000, `perf stripDsml: 2MB 未闭合标签应在 2s 内完成（实测 ${elapsedMs.toFixed(1)}ms）`);
  console.log(`[envelope.test] 2MB 未闭合 DSML stripDsml/flush 实测 ${elapsedMs.toFixed(1)}ms`);
}

// ---- 回归：同帧多结构内容完整性（整块/逐字符/7B 分片契约一致）----
{
  const cases = [
    {
      label: "已知键对象后正文",
      payload: '"x。"' + '{"content":"e"}' + "y" + completion("答"),
      options: {},
      texts: "答",
      narrative: '"x。"{"content":"e"}y',
      tool: null,
      tail: { text: '"x。"{"content":"e"}y', fallback: true },
    },
    {
      label: "completion+completion+review",
      payload: completion("甲") + completion("乙") + JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "d" } } }),
      options: { allowedTools: new Set(["read_file"]) },
      texts: "甲乙",
      narrative: "",
      tool: "read_file",
      tail: { text: "", fallback: false },
    },
    {
      label: "completion+散文+completion",
      payload: completion("甲") + "然后" + completion("乙"),
      options: {},
      texts: "甲乙",
      narrative: "然后",
      tool: null,
      tail: { text: "然后", fallback: true },
    },
  ];
  for (const item of cases) {
      const variants = {
        "单块": [item.payload],
        "逐字符": Array.from(item.payload),
        "7字节分片": Array.from({ length: Math.ceil(item.payload.length / 7) }, (_, i) => item.payload.slice(i * 7, i * 7 + 7)),
      };
    for (const [label, chunks] of Object.entries(variants)) {
      const result = feed(createEnvelopeStreamer(item.options), chunks);
      eq(joined(result.outputs, "text"), item.texts, `${item.label}/${label}: 正文必须守恒`);
      eq(joined(result.outputs, "narrative"), item.narrative, `${item.label}/${label}: 源叙述不得丢失`);
      eq(result.tool?.name ?? null, item.tool, `${item.label}/${label}: 工具契约必须一致`);
      eq(result.tail, item.tail, `${item.label}/${label}: fallback/incomplete 契约必须一致`);
      eq(displayedText(result), item.texts, `${item.label}/${label}: 展示层去重结果必须一致`);
    }
  }
}

// ---- 回归：生产口径（每片只 feed 一次 + 流末排空）与泵式 harness 契约一致 ----
{
  const cases = [
    {
      label: "已知键对象后正文",
      payload: '"x。"' + '{"content":"e"}' + "y" + completion("答"),
      options: {},
      texts: "答",
      narrative: '"x。"{"content":"e"}y',
      tool: null,
      tail: { text: '"x。"{"content":"e"}y', fallback: true },
    },
    {
      label: "completion+completion+review",
      payload: completion("甲") + completion("乙") + JSON.stringify({ action: "review", tool: { name: "read_file", args: { path: "d" } } }),
      options: { allowedTools: new Set(["read_file"]) },
      texts: "甲乙",
      narrative: "",
      tool: "read_file",
      tail: { text: "", fallback: false },
    },
    {
      label: "completion+散文+completion",
      payload: completion("甲") + "然后" + completion("乙"),
      options: {},
      texts: "甲乙",
      narrative: "然后",
      tool: null,
      tail: { text: "然后", fallback: true },
    },
  ];
  let compared = 0;
  for (const item of cases) {
    const variants = {
      "单块": [item.payload],
      "逐字符": Array.from(item.payload),
      "7字节分片": Array.from({ length: Math.ceil(item.payload.length / 7) }, (_, i) => item.payload.slice(i * 7, i * 7 + 7)),
    };
    for (const [label, chunks] of Object.entries(variants)) {
      const result = feedProduction(createEnvelopeStreamer(item.options), chunks);
      eq(joined(result.outputs, "text"), item.texts, `生产口径 ${item.label}/${label}: 正文必须守恒`);
      eq(joined(result.outputs, "narrative"), item.narrative, `生产口径 ${item.label}/${label}: 源叙述不得丢失`);
      // 一次性整块时工具可能只在 flush 冒泡成 streamer.tool，而不是 outputs 事件；两种都算捕获。
      const capturedTool = result.tool?.name ?? result.outputs.find((out) => out.type === "tool")?.name ?? null;
      eq(capturedTool, item.tool, `生产口径 ${item.label}/${label}: 工具契约必须一致`);
      eq(result.tail, item.tail, `生产口径 ${item.label}/${label}: fallback/incomplete 契约必须一致`);
      eq(displayedText(result), item.texts, `生产口径 ${item.label}/${label}: 展示层去重结果必须一致`);
      eq(result.repeat, { text: "", fallback: false }, `生产口径 ${item.label}/${label}: 二次 flush 必须为空且不重复`);

      // 与泵式 harness 交叉校验：两条路径的最终可见内容必须完全一致。
      const pumped = feed(createEnvelopeStreamer(item.options), chunks);
      eq(displayedText(result), displayedText(pumped), `生产口径 ${item.label}/${label}: 与泵式 harness 展示内容一致`);
      eq(joined(result.outputs, "text") + (result.tail.fallback ? "" : result.tail.text),
        joined(pumped.outputs, "text") + (pumped.tail.fallback ? "" : pumped.tail.text),
        `生产口径 ${item.label}/${label}: 与泵式 harness 正文字符一致`);
      compared += 1;
    }
  }
  console.log(`[envelope.test] 生产口径回归通过（${compared} 组，与泵式 harness 交叉一致）`);
}

// ---- 回归：```json 流式分片下展示层仍须得到同一正文（闭合围栏由去重逻辑消化）----
{
  const payload = "```json\n" + completion("围栏答案") + "\n```";
  const variants = {
    "单块": [payload],
    "逐字符": Array.from(payload),
    "7字节分片": Array.from({ length: Math.ceil(payload.length / 7) }, (_, i) => payload.slice(i * 7, i * 7 + 7)),
  };
  for (const [label, chunks] of Object.entries(variants)) {
    const result = feed(createEnvelopeStreamer(), chunks);
    eq(joined(result.outputs, "text"), "围栏答案", `fence ${label}: 围栏内正文必须被提取`);
    eq(displayedText(result), "围栏答案", `fence ${label}: 展示层去重后不得残留围栏标记`);
  }
}

// ---- 性能回归：gate 通路 2MB/4MB 元数据不得再触发全量括号重扫 ----
{
  const review = (pad) =>
    '{"metadata":{"pad":"' + "x".repeat(pad) + '"},"action":"review","tool":{"name":"read_file","args":{"path":"d"}}}';
  const chunks = (payload) =>
    Array.from({ length: Math.ceil(payload.length / 8192) }, (_, i) => payload.slice(i * 8192, (i + 1) * 8192));
  const limits = { 2: 2000, 4: 6000 };
  for (const mb of [2, 4]) {
    const payload = review(mb * 1024 * 1024);
    const t0 = process.hrtime.bigint();
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), chunks(payload));
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    eq(result.tool?.name ?? null, "read_file", `perf gate ${mb}MB: 工具仍须完整解析`);
    eq(result.tail, { text: "", fallback: false }, `perf gate ${mb}MB: 元数据不得回退为正文`);
    ok(elapsedMs < limits[mb], `perf gate ${mb}MB: 应在 ${limits[mb]}ms 内完成（实测 ${elapsedMs.toFixed(1)}ms）`);
    console.log(`[envelope.test] ${mb}MB review 元数据 gate 增量扫描实测 ${elapsedMs.toFixed(1)}ms`);
  }
}

// ---- 性能回归：plain 通路未闭合 json-like `{` 持有必须有上限 ----
{
  const build = (mb) => {
    const unit = "说明{";
    return "前言：".repeat(20) + unit.repeat(Math.floor((mb * 1024 * 1024) / unit.length));
  };
  const chunks = (payload) =>
    Array.from({ length: Math.ceil(payload.length / 8192) }, (_, i) => payload.slice(i * 8192, (i + 1) * 8192));
  const limits = { 2: 2000, 8: 3000 };
  for (const mb of [2, 8]) {
    const payload = build(mb);
    const t0 = process.hrtime.bigint();
    const result = feed(createEnvelopeStreamer(), chunks(payload));
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    let emitted = result.tail.text.length;
    for (const out of result.outputs) emitted += out.text.length;
    ok(emitted >= payload.length, `perf plain ${mb}MB: 输出内容不得少于原始负载（${emitted}/${payload.length}）`);
    ok(elapsedMs < limits[mb], `perf plain ${mb}MB: 应在 ${limits[mb]}ms 内完成（实测 ${elapsedMs.toFixed(1)}ms）`);
    console.log(`[envelope.test] ${mb}MB 散文+未闭合 { plain 有界扫描实测 ${elapsedMs.toFixed(1)}ms`);
  }
}

// ---- P4：哨兵围栏（正文 + 围栏块）双读 ----
{
  const TICK = String.fromCharCode(96, 96, 96);
  const fence = (lang, body) => TICK + lang + "\n" + body + "\n" + TICK;
  // displayedText 不累计 narrative 通道；哨兵用例要把旁白与正文合并观察。
  const fullText = (result) => joined(result.outputs, "narrative") + displayedText(result);

  // 1) 正文 + completion 哨兵：围栏前正文与围栏内答案都要交付，且不产出工具。
  {
    const payload = "这是正文开头。\n\n" + fence("review", '{"action":"completion","ph_1":"--","taskCompletion":"答案"}');
    const result = feed(createEnvelopeStreamer(), [payload]);
    const shown = fullText(result);
    ok(shown.includes("这是正文开头。"), "sentinel completion: 围栏前正文必须交付");
    ok(shown.includes("答案"), "sentinel completion: 围栏内的答案必须交付");
    eq(result.tool, null, "sentinel completion: 不得产出工具调用");
  }

  // 2) 正文 + review 哨兵：工具必须解析，正文仍要展示。
  {
    const payload = "我先看看文件。\n" + fence("review", '{"action":"review","ph_1":"--","tool":{"name":"read_file","args":{"path":"a"}}}');
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [payload]);
    eq(result.tool?.name ?? null, "read_file", "sentinel review: 围栏内工具必须解析");
    eq(result.tool?.args?.path ?? null, "a", "sentinel review: 工具参数必须完整");
    ok(fullText(result).includes("我先看看文件。"), "sentinel review: 围栏前正文必须交付");
  }

  // 3) 哨兵不完整：不得产出工具，前置正文不得丢失。
  {
    const payload = "前言。" + fence("review", '{"action":"review","ph_1":"--","tool":{"name":"re');
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [payload]);
    eq(result.tool, null, "sentinel truncated: 不完整围栏不得产出工具");
    ok(fullText(result).includes("前言。"), "sentinel truncated: 前置正文不得丢失");
  }

  // 4) 哨兵夹在正文中间：前后正文都要保留。
  {
    const payload = "前半段。\n" + fence("review", '{"action":"completion","ph_1":"--","taskCompletion":"中间答案"}') + "\n后半段。";
    const result = feed(createEnvelopeStreamer(), [payload]);
    const shown = fullText(result);
    ok(shown.includes("前半段。"), "sentinel middle: 围栏前正文必须保留");
    ok(shown.includes("中间答案"), "sentinel middle: 围栏内答案必须保留");
    ok(shown.includes("后半段。"), "sentinel middle: 围栏后正文必须保留");
  }

  // 5) 普通代码块不是哨兵：不得产出工具，代码内容必须保留。
  {
    const payload = "示例：\n" + fence("js", "const a = 1;") + "\n结束。";
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [payload]);
    eq(result.tool, null, "plain fence: 普通代码块不得产出工具");
    const shown = fullText(result);
    ok(shown.includes("const a = 1;"), "plain fence: 代码块内容必须保留");
    ok(shown.includes("结束。"), "plain fence: 代码块之后的正文必须保留");
  }

  // 6) 逐字符分片与整块喂入结果一致。
  {
    const payload = "正文。\n" + fence("review", '{"action":"review","ph_1":"--","tool":{"name":"read_file","args":{"path":"b"}}}');
    const one = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), [payload]);
    const many = feed(createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), Array.from(payload));
    eq(many.tool?.name ?? null, one.tool?.name ?? null, "sentinel split: 逐字符与整块的工具一致");
    eq(many.tool?.args?.path ?? null, one.tool?.args?.path ?? null, "sentinel split: 逐字符与整块的参数一致");
  }
}

// ---- A+B 门控：ask 信封按工具清单改投 ask_user_question ----
{
  const askPayload = JSON.stringify({ action: "ask", question: "继续吗？", options: ["A", "B"] });

  // 1) 白名单含提问工具：ask 信封改投工具通道，由 DSH 渲染成可选卡片。
  {
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["ask_user_question"]) }), [askPayload]);
    eq(result.tool?.name ?? null, "ask_user_question", "ask gate: 白名单含提问工具时必须改投工具调用");
    const q = result.tool?.args?.questions?.[0];
    eq(q?.id ?? null, "q1", "ask gate: 必须生成稳定问题 id");
    eq(q?.question ?? null, "继续吗？", "ask gate: 问题文本必须完整映射");
    eq(q?.options ?? null, [{ label: "A" }, { label: "B" }], "ask gate: 选项必须映射为 label 对象");
  }

  // 2) 白名单不含或未提供：保持原有编号文本，不得产生工具调用（避免注定被拒的调用）。
  for (const streamer of [createEnvelopeStreamer({ allowedTools: new Set(["read_file"]) }), createEnvelopeStreamer()]) {
    const result = feed(streamer, [askPayload]);
    eq(result.tool, null, "ask gate: 白名单缺提问工具时不得改投工具");
    eq(joined(result.outputs, "text"), "继续吗？\n\n1. A\n2. B", "ask gate: 白名单缺提问工具时必须保持编号文本");
  }

  // 3) 无选项提问：仍改投工具，但不得写空 options 字段。
  {
    const noOpt = JSON.stringify({ action: "ask", question: "确认执行？" });
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["ask_user_question"]) }), [noOpt]);
    eq(result.tool?.name ?? null, "ask_user_question", "ask gate: 无选项提问也必须改投工具");
    eq(result.tool?.args?.questions?.[0]?.question ?? null, "确认执行？", "ask gate: 无选项时问题文本仍须完整");
    eq(Object.hasOwn(result.tool?.args?.questions?.[0] ?? {}, "options"), false, "ask gate: 无选项时不得写空 options");
  }

  // 4) 空白问题：两条分支都不得产出任何输出。
  {
    const blank = JSON.stringify({ action: "ask", question: "   ", options: ["A"] });
    const result = feed(createEnvelopeStreamer({ allowedTools: new Set(["ask_user_question"]) }), [blank]);
    eq(result.tool, null, "ask gate: 空白问题不得改投工具");
  }
}

console.log(`[envelope.test] 全部通过（${checks} 项）`);
