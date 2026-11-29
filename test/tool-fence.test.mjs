// tool-fence.js 的单测 + 与 envelope.js 的差分测试。
//
// 差分对照组的选取理由：envelope.js 的 parseToolCall 是当前生产路径上
// 「从完整文本里取工具调用」的唯一入口，背后有 270299 项回归断言兜底，
// 因此它是新模块语义正确性的最可信基准。两边喂同一份语料，
// 只要工具名与参数出现分歧，就是新模块引入了行为漂移。
//
// 注意：本文件刻意不出现反引号字符，围栏标记统一用 String.fromCharCode 构造，
// 避免编辑器与传输链路对连续反引号的转义处理差异。

import { parseToolCall } from "../envelope.js";
import {
  createToolFenceScanner,
  matchObjectEnd,
  parseToolEnvelope,
  readTool,
  renderToolBlock,
} from "../tool-fence.js";

const TICK = String.fromCharCode(96, 96, 96);
const BT = String.fromCharCode(96);

let checks = 0;

function ok(value, message) {
  checks += 1;
  if (!value) throw new Error("[tool-fence.test] 断言失败：" + message);
}

function eq(actual, expected, message) {
  checks += 1;
  if (actual !== expected) {
    throw new Error(
      "[tool-fence.test] 断言失败：" +
        message +
        "\n  期望：" +
        JSON.stringify(expected) +
        "\n  实际：" +
        JSON.stringify(actual),
    );
  }
}

/** 逐字符喂给新模块，返回全部事件。 */
function scanAll(input, options) {
  const scanner = createToolFenceScanner(options);
  const events = [];
  for (const ch of input) events.push(...scanner.feed(ch));
  events.push(...scanner.flush());
  return events;
}

const toolsOf = (events) => events.filter((event) => event.kind === "tool");
const textOf = (events) =>
  events
    .filter((event) => event.kind === "text")
    .map((event) => event.text)
    .join("");

const TOOL = { action: "review", tool: { name: "bash", args: { command: "ls -la" } } };
const TOOL_ALT = { action: "review", tool: { name: "read_file", args: { path: "/tmp/a.txt" } } };
const ENV = JSON.stringify(TOOL);
const ENV_ALT = JSON.stringify(TOOL_ALT);
const fence = (json, lang) => TICK + (lang || "review") + "\n" + json + "\n" + TICK;

// ---- 语料：10 类围栏与信封形态 ----
const FIXTURES = [
  ["合法围栏", fence(ENV), true],
  ["截断围栏", TICK + "review\n" + ENV, true],
  ["围栏套围栏", TICK + "js\n" + fence(ENV), true],
  ["围栏后接正文", fence(ENV) + "\n后续说明", true],
  ["裸 JSON", ENV, true],
  ["转义围栏", JSON.stringify({ action: "completion", taskCompletion: fence(ENV) }), false],
  ["超长围栏体", TICK + "review\n{" + "x".repeat(4200), false],
  ["空围栏", TICK + "review\n\n" + TICK, false],
  ["大小写混写", TICK + "ReView\n" + ENV + "\n" + TICK, true],
  ["多个围栏连续", fence(ENV) + "\n" + fence(ENV_ALT), true],
];

// ---- 1. 差分：工具调用序列必须与 envelope.js 一致 ----
for (const [name, input, shouldFindTool] of FIXTURES) {
  const expected = parseToolCall(input);
  const tools = toolsOf(scanAll(input));

  eq(Boolean(expected), shouldFindTool, name + "：对照组提取结果需与语料预期一致");

  if (expected) {
    ok(tools.length >= 1, name + "：应提取出工具调用");
    eq(tools[0].name, expected.name, name + "：工具名与对照组一致");
    eq(tools[0].arguments, JSON.stringify(expected.args), name + "：参数与对照组逐字一致");
    eq(tools[0].index, 0, name + "：首个工具的下标为 0");
  } else {
    eq(tools.length, 0, name + "：不应提取出工具调用");
  }
}

// ---- 2. 正文守恒：没有工具可提取时，输出必须逐字等于输入 ----
for (const [name, input] of FIXTURES) {
  const events = scanAll(input);
  if (toolsOf(events).length > 0) continue;
  eq(textOf(events), input, name + "：无工具时正文必须逐字保留，不得吞字符");
}

// ---- 3. 白名单：两侧对不在清单内的工具都不产出调用 ----
{
  const allowed = new Set(["other_tool"]);
  eq(parseToolCall(fence(ENV), allowed), null, "对照组：工具不在白名单内时返回 null");

  const events = scanAll(fence(ENV), { allowedTools: allowed });
  eq(toolsOf(events).length, 0, "新模块：工具不在白名单内时不产出调用");
  eq(textOf(events), fence(ENV), "新模块：被拦截的围栏按正文原样保留");
}

{
  const allowed = new Set(["bash"]);
  const expected = parseToolCall(fence(ENV), allowed);
  const tools = toolsOf(scanAll(fence(ENV), { allowedTools: allowed }));
  ok(expected, "对照组：白名单命中时提取到工具");
  eq(tools.length, 1, "新模块：白名单命中时产出一个调用");
  eq(tools[0].name, expected.name, "白名单命中时工具名一致");
}

// ---- 4. 分片无关：逐字符喂与分片喂结果一致 ----
for (const [name, input, shouldFindTool] of FIXTURES) {
  const whole = toolsOf(scanAll(input));
  const scanner = createToolFenceScanner();
  const chunked = [];
  for (let i = 0; i < input.length; i += 7) {
    chunked.push(...scanner.feed(input.slice(i, i + 7)));
  }
  chunked.push(...scanner.flush());
  const chunkedTools = toolsOf(chunked);

  if (shouldFindTool) {
    eq(chunkedTools.length, whole.length, name + "：分片大小不影响工具数量");
    eq(chunkedTools[0] && chunkedTools[0].name, whole[0] && whole[0].name, name + "：分片大小不影响工具名");
    eq(
      chunkedTools[0] && chunkedTools[0].arguments,
      whole[0] && whole[0].arguments,
      name + "：分片大小不影响工具参数",
    );
  } else {
    eq(chunkedTools.length, 0, name + "：分片喂入同样不产出工具");
    eq(textOf(chunked), input, name + "：分片喂入正文同样守恒");
  }
}

// ---- 5. 括号配对：字符串内的括号不得带偏深度 ----
{
  const text = "{\"a\":\"}{" + "\\" + "\"}\"}tail";
  const end = matchObjectEnd(text);
  ok(end > 0, "括号配对应能处理字符串内的花括号");
  eq(matchObjectEnd("{\"a\":1"), -1, "未闭合对象返回 -1");
  eq(matchObjectEnd("not json"), -1, "非对象起始返回 -1");
  eq(matchObjectEnd("}"), -1, "多余闭合返回 -1");
}

// ---- 6. 信封判定：只认 action=review 且 tool 具名 ----
{
  eq(parseToolEnvelope(ENV) && parseToolEnvelope(ENV).name, "bash", "合法 review 信封解析出工具名");
  eq(parseToolEnvelope('{"action":"completion","taskCompletion":"x"}'), null, "completion 信封不算工具");
  eq(parseToolEnvelope('{"action":"review"}'), null, "缺少 tool 字段不算工具");
  eq(parseToolEnvelope('{"action":"review","tool":{"name":""}}'), null, "工具名空不算工具");
  eq(parseToolEnvelope('{"action":"SAVE","content":"x"}'), null, "无关 action 不算工具");
  eq(JSON.stringify(readTool({ name: "x", args: [1, 2] }).args), "{}", "数组参数归一为 {} 对象");
  eq(readTool(null), null, "空工具对象返回 null");
  eq(readTool({ name: "" }), null, "空工具名返回 null");
}

// ---- 7. 工具块渲染：顺序稳定、逐字可复现（前缀缓存的前置条件） ----
{
  const first = {
    type: "function",
    function: { name: "read_file", description: "读文件", parameters: { type: "object" } },
  };
  const second = {
    type: "function",
    function: { name: "bash", description: "执行命令", parameters: { type: "object" } },
  };

  const block = renderToolBlock([first, second]);
  ok(block.includes("[可用工具]"), "工具块含起始标记");
  ok(block.includes("[end of 可用工具]"), "工具块含结束标记");
  ok(block.includes("bash:") && block.includes("read_file:"), "工具块列出全部工具名");
  ok(block.indexOf("bash:") < block.indexOf("read_file:"), "工具块按名字典序排列");
  eq(renderToolBlock([second, first]), block, "输入顺序变化不影响渲染结果");
  eq(renderToolBlock([first, second]), block, "同输入重复渲染逐字一致");
  ok(block.includes(TICK + "review"), "工具块内说明了围栏语言标识");
  eq(renderToolBlock([]), "", "空清单渲染为空串");
  eq(renderToolBlock(null), "", "非数组渲染为空串");
  eq(renderToolBlock([{ function: { name: "" } }]), "", "无名工具被跳过");

  const cyclic = {};
  cyclic.self = cyclic;
  const safe = renderToolBlock([{ function: { name: "loop", parameters: cyclic } }]);
  ok(safe.includes("loop:"), "参数不可序列化时仍渲染工具名");
  ok(safe.includes("参数: {}"), "参数不可序列化时退化为空对象");
}

// ---- 8. 闭合围栏：必须被吞掉，且与分片方式、换行风格无关 ----
{
  const NL = String.fromCharCode(10);
  const CRLF = String.fromCharCode(13, 10);
  const closed = fence(ENV);

  const closedEvents = scanAll(closed);
  eq(toolsOf(closedEvents).length, 1, "带闭合围栏时提取出工具");
  eq(textOf(closedEvents), "", "闭合围栏不得漏成正文（逐字符）");

  const withProse = closed + NL + "done";
  eq(textOf(scanAll(withProse)), "done", "闭合围栏后的正文原样保留");

  const wholeScanner = createToolFenceScanner();
  const wholeEvents = wholeScanner.feed(withProse);
  wholeEvents.push(...wholeScanner.flush());
  eq(toolsOf(wholeEvents).length, 1, "整块送入时工具被提取");
  eq(textOf(wholeEvents), "done", "整块送入时闭合围栏同样被吞");

  const chunkScanner = createToolFenceScanner();
  const chunkEvents = [];
  for (let i = 0; i < withProse.length; i += 3) {
    chunkEvents.push(...chunkScanner.feed(withProse.slice(i, i + 3)));
  }
  chunkEvents.push(...chunkScanner.flush());
  eq(toolsOf(chunkEvents).length, 1, "3 字符分片时工具被提取");
  eq(textOf(chunkEvents), "done", "3 字符分片时闭合围栏同样被吞");

  const openOnly = scanAll(TICK + "review" + NL + ENV);
  eq(toolsOf(openOnly).length, 1, "缺少闭合围栏仍能提取工具");
  eq(textOf(openOnly), "", "缺少闭合围栏时无多余正文");

  const crlf = scanAll(TICK + "review" + CRLF + ENV + CRLF + TICK + CRLF + "ok");
  eq(toolsOf(crlf).length, 1, "CRLF 围栏能提取工具");
  eq(textOf(crlf), "ok", "CRLF 闭合标记被吞掉");
}

// ---- 9. 随机字节：两侧都不崩，且无工具时正文守恒 ----
{
  let seed = 20261129;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const alphabet = BT + "{}\"\\\nabc 0123:,-";

  for (let round = 0; round < 60; round += 1) {
    let input = "";
    const len = 1 + Math.floor(rand() * 120);
    for (let i = 0; i < len; i += 1) input += alphabet[Math.floor(rand() * alphabet.length)];

    let events;
    try {
      events = scanAll(input);
    } catch (error) {
      throw new Error("随机用例 " + round + " 崩了：" + JSON.stringify(input) + " → " + error.message);
    }

    const tools = toolsOf(events);
    if (tools.length === 0) {
      eq(textOf(events), input, "随机用例 " + round + "：无工具时正文守恒");
    } else {
      ok(textOf(events).length < input.length, "随机用例 " + round + "：提取出工具时应吞掉围栏体");
      ok(typeof tools[0].name === "string" && tools[0].name.length > 0, "随机用例 " + round + "：工具名非空");
      let parsedArgs;
      try {
        parsedArgs = JSON.parse(tools[0].arguments);
      } catch {
        throw new Error("随机用例 " + round + "：参数不是合法 JSON");
      }
      eq(typeof parsedArgs, "object", "随机用例 " + round + "：参数解析为对象");
    }

    try {
      parseToolCall(input);
    } catch (error) {
      throw new Error("随机用例 " + round + " 对照组崩了：" + JSON.stringify(input) + " → " + error.message);
    }
  }
}

console.log("[tool-fence.test] 全部通过（" + checks + " 项）");
