/**
 * 工具契约回归测试（tool-prompt.js / tool-receipt.js / envelope.js）。
 *
 * 覆盖：
 * 1. 工具签名、参数示例与工具过滤的纯函数口径；
 * 2. 提示词按「工具名 + 完整 JSON Schema」渲染，Schema 原样保真，且不再出现序号间接层；
 * 3. 信封按工具名解析：合法名字执行、清单外名字与缺名信封被拦截并留档；
 * 4. 一次性解析 parseToolCall 与流式解析行为一致（含 DSML 调用）；
 * 5. 纠正回执：列出全部合法工具名与签名、给出 name+args 信封示例、不含序号与宿主回填字段；
 * 6. 已删除的序号 API 不再对外暴露（legacyCount / index / size）。
 *
 * 运行：node test/tool-receipt.test.mjs
 */
import assert from "node:assert/strict";
import { createEnvelopeStreamer, parseToolCall } from "../envelope.js";
import {
  BRIDGE_SERVER,
  TOOL_ENVELOPE_INVALID,
  TOOL_NOT_ALLOWED,
  TOOL_SERVER_FIELD,
  TOOL_TYPE,
  buildToolPrompt,
  filterTools,
  toolArgsExample,
  toolSignature,
} from "../tool-prompt.js";
import { buildToolReceipt } from "../tool-receipt.js";

let checks = 0;
function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}

const READ_TOOL = {
  name: "fs_read",
  description: "读取文件",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", maxLength: 4096 },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      opts: {
        type: "object",
        properties: { deep: { type: "boolean" } },
        required: ["deep"],
        additionalProperties: false,
      },
    },
    required: ["path", "opts"],
  },
};

const LIST_TOOL = {
  name: "fs_list",
  description: "列出目录",
  parameters: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"] },
};

const TOOLS = [READ_TOOL, LIST_TOOL];
const ALLOWED = new Set(["fs_read", "fs_list"]);

function callText(name, args) {
  return JSON.stringify({ action: "review", ph_1: "--", tool: { name, args } });
}

function feed(streamer, text) {
  const outputs = [];
  for (const ch of text) {
    const out = streamer.feed(ch);
    if (out) outputs.push(out);
  }
  const tail = streamer.flush();
  return { outputs, tail, tool: streamer.tool, blocked: streamer.blocked };
}

// ---- 1. 常量与签名 ----
ok(BRIDGE_SERVER === "dsh-tools" && TOOL_TYPE === "ui" && TOOL_SERVER_FIELD === "uiServer", "常量口径保持不变");
ok(TOOL_NOT_ALLOWED === "TOOL_NOT_ALLOWED" && TOOL_ENVELOPE_INVALID === "TOOL_ENVELOPE_INVALID", "原因码取值稳定");
ok(toolSignature(READ_TOOL) === "fs_read(path: string, limit?: integer, opts: object)", "签名应标注必填与可选参数");
ok(toolSignature({ name: "no_params" }) === "no_params()", "无参数工具签名应为空括号");
ok(toolSignature({}) === "", "工具名缺失时签名为空串");
const example = toolArgsExample(READ_TOOL);
ok(example.path === "<string>", "字符串必填参数示例应为占位符");
ok(Boolean(example.opts) && example.opts.deep === false, "一层嵌套必填参数应给出示例");
ok(!("limit" in example), "可选参数不进示例");

// ---- 2. 工具过滤 ----
const filtered = filterTools([
  READ_TOOL,
  { name: "  fs_list  ", parameters: {} },
  { name: 123 },
  null,
  { name: "   " },
  { parameters: {} },
]);
ok(filtered.length === 2, "过滤后只保留 name 非空字符串的工具");
ok(filtered[1].name === "fs_list", "工具名首尾空白应被去掉");
ok(!JSON.stringify(filtered).includes('  fs_list  '), "过滤结果不再保留带空白的名字");

// ---- 3. 提示词：工具名 + 完整 JSON Schema ----
const prompt = buildToolPrompt(TOOLS);
ok(prompt.includes('- {"name":"fs_read"'), "清单每行应以工具定义 JSON 开头");
ok(prompt.includes('"description":"读取文件"'), "清单应保留工具描述");
ok(prompt.includes('"maxLength":4096'), "Schema 约束应原样保真");
ok(prompt.includes('"additionalProperties":false'), "嵌套 Schema 应原样保真");
ok(prompt.includes('"required":["deep"]'), "嵌套 required 应原样保真");
ok(prompt.includes("parameters 是完整 JSON Schema"), "应说明 parameters 的语义");
ok(prompt.includes('"action":"review"'), "应给出 review 信封示例");
ok(prompt.includes('"name":"fs_read"') && prompt.includes('"args"'), "信封示例应直接写工具名与参数");
ok(prompt.includes("逐字照抄"), "应要求工具名逐字照抄");
ok(prompt.includes("不要使用服务端自带的任何工具"), "应禁止使用服务端内置工具");
ok(!prompt.includes("tool.i"), "提示词不得再出现序号字段");
ok(!prompt.includes("序号"), "提示词不得再依赖序号间接层");
for (const decoy of ["read_file", "write_file", "execute_command", "run_command", "shell", "terminal"]) {
  ok(!prompt.includes(decoy), `提示词不得出现干扰工具名 ${decoy}`);
}
ok(buildToolPrompt([]) === "", "没有工具时不产出提示词");

// ---- 4. 信封按工具名解析 ----
const good = feed(createEnvelopeStreamer({ allowedTools: ALLOWED }), callText("fs_read", { path: "a.txt" }));
ok(Boolean(good.tool) && good.tool.name === "fs_read", "合法工具名应被解析并执行");
ok(good.tool.args.path === "a.txt", "参数应原样传递");
ok(good.blocked === null, "合法调用不产生拦截记录");
ok(good.outputs.some((out) => out.type === "tool"), "应产出 tool 输出");

const noArgs = feed(createEnvelopeStreamer({ allowedTools: ALLOWED }), callText("fs_list", undefined));
ok(Boolean(noArgs.tool) && Object.keys(noArgs.tool.args).length === 0, "缺省参数应退化为空对象");

// ---- 5. 拦截：清单外名字 / 缺名 / 序号格式 / 空白名单 ----
const unknown = feed(createEnvelopeStreamer({ allowedTools: ALLOWED }), callText("bash", { cmd: "ls" }));
ok(unknown.tool === null, "清单外工具不得执行");
ok(Boolean(unknown.blocked) && unknown.blocked.code === TOOL_NOT_ALLOWED, "清单外工具应记录 TOOL_NOT_ALLOWED");
ok(unknown.blocked.name === "bash", "拦截记录应带回模型写的工具名");
ok(unknown.blocked.index === undefined && unknown.blocked.size === undefined, "拦截记录不再含序号字段");
// 协议原文不是回答：拦截原因由 blocked 结构化留档并回灌模型，正文必须为空。
ok(unknown.tail.text === "" && unknown.tail.fallback === false, "被拦截的调用不得把协议原文当正文展示");

const unnamed = feed(
  createEnvelopeStreamer({ allowedTools: ALLOWED }),
  '{"action":"review","ph_1":"--","tool":{"args":{}}}',
);
ok(unnamed.tool === null && unnamed.blocked?.code === TOOL_ENVELOPE_INVALID, "缺少工具名应判信封非法");

const indexed = feed(
  createEnvelopeStreamer({ allowedTools: ALLOWED }),
  '{"action":"review","ph_1":"--","tool":{"i":1,"args":{"path":"a.txt"}}}',
);
ok(indexed.tool === null && indexed.blocked?.code === TOOL_ENVELOPE_INVALID, "序号信封已不再受支持");

const denied = feed(createEnvelopeStreamer({ allowedTools: new Set() }), callText("fs_read", { path: "a" }));
ok(denied.tool === null && denied.blocked?.code === TOOL_NOT_ALLOWED, "空白名单应禁止所有工具");

// ---- 6. 一次性解析与流式口径一致 ----
ok(parseToolCall(callText("fs_read", { path: "a" }), ALLOWED)?.name === "fs_read", "一次性解析应返回工具名");
ok(parseToolCall(callText("bash", {}), ALLOWED) === null, "一次性解析也应执行白名单");
ok(parseToolCall(callText("fs_read", {}))?.name === "fs_read", "不传白名单表示不限制");
const DSML_CALL =
  '<||DSML||invoke name="fs_read"><||DSML||parameter name="path">"a.txt"</||DSML||parameter></||DSML||invoke>';
ok(parseToolCall(DSML_CALL, ALLOWED)?.name === "fs_read", "DSML 调用应按名字解析并通过白名单");

// ---- 7. 纠正回执：合法清单 + name/args 示例 ----
const receipt = buildToolReceipt({ blocked: unknown.blocked, tools: TOOLS });
ok(receipt.includes("本轮没有执行任何工具"), "回执应声明本轮未执行任何工具");
ok(receipt.includes("拦截原因"), "回执应给出拦截原因");
ok(receipt.includes("bash"), "回执应指出模型写错的工具名");
ok(receipt.includes("不在本会话可用工具清单内"), "回执应带回拦截原因原文");
ok(receipt.includes("猜测工具名"), "回执应明确禁止猜工具名");
ok(receipt.includes("fs_read(path: string, limit?: integer, opts: object)"), "回执应列出合法工具签名");
ok(receipt.includes("fs_list(dir: string)"), "回执应列出全部合法工具");
ok(receipt.includes("【正确信封示例】"), "回执应给出正确信封");
ok(receipt.includes('"action":"review"') && receipt.includes('"name":"fs_read"'), "示例应写 name 与 args");
ok(!receipt.includes('"i":'), "示例不得再出现序号字段");
ok(!receipt.includes('"type":') && !receipt.includes('"uiServer":'), "示例不得含宿主回填字段");
ok(!receipt.includes("[执行失败]"), "回执不得伪装成普通执行失败");
ok(buildToolReceipt({}) === "", "无拦截时不输出回执");
ok(buildToolReceipt({ tools: TOOLS }) === "", "只有工具清单时不输出回执");
const envelopeInvalid = buildToolReceipt({ blocked: unnamed.blocked, tools: TOOLS });
ok(envelopeInvalid.includes("信封"), "信封非法时应指出信封问题");
const fallbackReason = buildToolReceipt({ blocked: { code: TOOL_ENVELOPE_INVALID }, tools: TOOLS });
ok(fallbackReason.includes("信封结构不合法"), "缺 reason 时应使用兜底文案");

// ---- 8. 序号 API 已移除 ----
const env = createEnvelopeStreamer({ allowedTools: ALLOWED });
ok(env.legacyCount === undefined, "不再暴露 legacyCount 诊断字段");
ok(env.tool === null && env.blocked === null, "空解析器初始状态不变");

console.log(`tool-receipt: ${checks} 项断言通过`);
