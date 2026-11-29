/**
 * 宿主工具数组结构采样回归测试（tool-shape.js）。
 *
 * 覆盖：
 * 1. 三种可疑形态（扁平 parameters / 嵌套 function / 扁平 inputSchema）都能被正确识别；
 * 2. 只在首次见到非空 tools 时采样一次，其余轮次返回 null 且不覆盖首轮结果；
 * 3. 空数组 / 非数组不产生采样；
 * 4. 指纹只含键名与布尔，不含工具描述、参数名与参数值；
 * 5. 被过滤丢弃数与 name 异常计数正确，resetToolShapeSample 可复用。
 *
 * 运行：node test/tool-shape.test.mjs
 */
import assert from "node:assert/strict";
import { getToolShapeSample, resetToolShapeSample, sampleToolShape } from "../tool-shape.js";
import { buildToolPrompt, filterTools } from "../tool-prompt.js";

let checks = 0;
function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}

const FLAT_TOOLS = [
  { name: "fs_read", description: "读取文件", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "fs_write", description: "写入文件", parameters: { type: "object", properties: {} } },
];

const NESTED_TOOLS = [
  {
    type: "function",
    function: { name: "fs_read", description: "读取文件", parameters: { type: "object", properties: {} } },
  },
];

const INPUT_SCHEMA_TOOLS = [
  { name: "fs_read", description: "读取文件", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
];

// ---- 1. 三种形态识别 ----
resetToolShapeSample();
const flat = sampleToolShape(FLAT_TOOLS, 0);
ok(flat && flat.shape === "flat-parameters", "扁平 parameters 形态应识别为 flat-parameters");
ok(flat.total === 2, "扁平形态应记录工具总数");
ok(flat.firstKeys.includes("name") && flat.firstKeys.includes("parameters"), "扁平形态首键应含 name/parameters");
ok(flat.hasParameters === true && flat.hasInputSchema === false && flat.hasFunction === false, "扁平形态字段存在性应正确");
ok(flat.badNameCount === 0 && flat.dropped === 0, "全部合法时异常数与丢弃数应为 0");

resetToolShapeSample();
const nested = sampleToolShape(NESTED_TOOLS, 1);
ok(nested && nested.shape === "nested-function", "嵌套 function 形态应识别为 nested-function");
ok(nested.hasType === true && nested.hasFunction === true && nested.hasFunctionName === true, "嵌套形态应检出 type/function/function.name");
ok(nested.hasParameters === false, "嵌套形态顶层无 parameters，应记录 false");
ok(nested.fnKeys.includes("name") && nested.fnKeys.includes("parameters"), "嵌套形态应记录 function 内层键名");
ok(nested.dropped === 1, "丢弃数应按传入值记录");

resetToolShapeSample();
const inbox = sampleToolShape(INPUT_SCHEMA_TOOLS, 0);
ok(inbox && inbox.shape === "flat-inputSchema", "inputSchema 形态应识别为 flat-inputSchema");
ok(inbox.hasInputSchema === true && inbox.hasParameters === false, "inputSchema 形态不应误报 parameters");

// ---- 2. 只采样一次 ----
resetToolShapeSample();
const firstSample = sampleToolShape(FLAT_TOOLS, 0);
const secondSample = sampleToolShape(NESTED_TOOLS, 0);
ok(Boolean(firstSample), "首次采样应返回结果");
ok(secondSample === null, "第二次采样应返回 null（一次性标记）");
ok(getToolShapeSample()?.shape === "flat-parameters", "已采样结果不应被后续调用覆盖");

// ---- 3. 空 / null 不采样；非数组只记形态不记内容 ----
resetToolShapeSample();
ok(sampleToolShape([], 0) === null, "空数组不采样");
ok(sampleToolShape(null, 0) === null, "null 不采样");
ok(getToolShapeSample() === null, "未采样时 getter 返回 null");

resetToolShapeSample();
const wrapped = sampleToolShape({ tools: [{ name: "fs_read" }] }, 0);
ok(wrapped?.shape === "not-array", "被包一层的非数组应识别为 not-array");
ok(wrapped.rawType === "object" && wrapped.total === 0, "not-array 应记录原始类型且总数为 0");
ok(!JSON.stringify(wrapped).includes("fs_read"), "not-array 指纹不得包含工具内容");

// ---- 4. 不泄露内容 ----
resetToolShapeSample();
const leakCheck = sampleToolShape(
  [{ name: "fs_read", description: "SECRET_DESC", parameters: { type: "object", properties: { secretPath: { type: "string" } } } }],
  0,
);
const serialized = JSON.stringify(leakCheck);
ok(!serialized.includes("SECRET_DESC"), "指纹不得包含工具描述文本");
ok(!serialized.includes("secretPath"), "指纹不得包含参数名");
ok(!serialized.includes('"object"'), "指纹不得包含参数结构值");

// ---- 5. 异常 name 计数 ----
resetToolShapeSample();
const dirty = sampleToolShape(
  [{ name: "fs_read", parameters: {} }, { name: 123 }, { name: "   " }, null, { parameters: {} }],
  4,
);
ok(dirty.badNameCount === 4, "name 为空/非字符串/非对象数量应计入 badNameCount");
ok(dirty.hasFunction === false && dirty.firstKeys.length > 0, "首个合法工具仍应被解析");

// ---- 6. 与现有过滤口径对齐：嵌套形态整批被丢弃，inputSchema 通过但签名丢参数 ----
resetToolShapeSample();
const nestedShape = sampleToolShape(NESTED_TOOLS, NESTED_TOOLS.length);
ok(filterTools(NESTED_TOOLS).length === 0, "嵌套 function 形态在现有过滤下清单为空");
ok(nestedShape.dropped === NESTED_TOOLS.length, "嵌套形态丢弃数应等于总数，即清单整体失效");
ok(filterTools(INPUT_SCHEMA_TOOLS).length === 1, "inputSchema 形态能通过过滤，不会丢清单");
ok(filterTools(FLAT_TOOLS).length === 2, "扁平 parameters 形态过滤后数量不变");

// ---- 7. 前缀缓存友好性：同一工具集必须逐字渲染出同一串 ----
{
  // 上游前缀缓存要求跨轮前缀逐字一致；两次独立构建的结果必须完全相同。
  const first = buildToolPrompt(FLAT_TOOLS);
  const second = buildToolPrompt(FLAT_TOOLS);
  ok(first === second, "同一工具集两次渲染必须逐字相同");
  ok(first.length > 0, "非空工具集必须产出提示词");

  // 键里含完整定义：描述变化必须换内容，不能读到陈旧缓存。
  const edited = [{ ...FLAT_TOOLS[0], description: "读取文件（改）" }, FLAT_TOOLS[1]];
  const editedPrompt = buildToolPrompt(edited);
  ok(editedPrompt !== first, "工具描述变化后不得复用旧缓存");
  ok(editedPrompt.includes("读取文件（改）"), "变化后的描述必须出现在提示词里");

  // 参数 Schema 变化同样必须换内容。
  const schemaChanged = [
    { ...FLAT_TOOLS[0], parameters: { type: "object", properties: { path: { type: "string" }, mode: { type: "string" } } } },
    FLAT_TOOLS[1],
  ];
  ok(buildToolPrompt(schemaChanged) !== first, "参数 Schema 变化后不得复用旧缓存");

  // 顺序敏感：同样两项换序视为不同清单，避免缓存把顺序不同的清单当成同一份。
  const reordered = [FLAT_TOOLS[1], FLAT_TOOLS[0]];
  ok(buildToolPrompt(reordered) !== first, "工具顺序变化时必须视为不同清单");

  // 空清单不产出提示词，也不应污染缓存。
  ok(buildToolPrompt([]) === "", "空工具集必须返回空串");
  ok(buildToolPrompt(null) === "", "非数组工具集必须返回空串");
  ok(buildToolPrompt(FLAT_TOOLS) === first, "空清单调用不得污染已有缓存");

  // 构造两组仅描述不同的工具：描述含三竖线 ||| 的必须与不含的产生不同缓存键。
  // 如果 promptCacheKey 仍用 parts.join("|||")，则 "x" 和 "x"|||"y" 会被劈成相同片段从而错误命中缓存。
  const descX = [{ name: "a", description: "x" }];
  const descPipe = [{ name: "a", description: "x\"|||\"y" }];
  ok(buildToolPrompt(descX) !== buildToolPrompt(descPipe),
    "描述含三竖线与不含三竖线的工具集不得产出相同结果——分隔符碰撞已消除（键为 JSON.stringify）");

  // 同一工具集连续渲染 3 次必须全部逐字相同：LDUP delete+set 刷新不改变渲染内容。
  const r1 = buildToolPrompt(FLAT_TOOLS);
  const r2 = buildToolPrompt(FLAT_TOOLS);
  const r3 = buildToolPrompt(FLAT_TOOLS);
  ok(r1 === r2 && r2 === r3, "同一工具集连续 3 次渲染必须逐字相同，LDUP 刷新不得改变内容");
}

// ---- 提示词门控：提问引导规则只在工具清单含 ask_user_question 时出现 ----
{
  const ASK = "ask_user_question";
  const askTool = {
    name: ASK,
    description: "向用户提问",
    parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] },
  };
  const promptWith = buildToolPrompt([...FLAT_TOOLS, askTool]);
  ok(promptWith.includes(ASK), "prompt gate: 清单含提问工具时提示词必须列出该工具名");
  ok(promptWith.includes("可选卡片"), "prompt gate: 清单含提问工具时必须写入卡片引导规则");
  ok(promptWith.includes("11."), "prompt gate: 清单含提问工具时必须追加第 11 条规则");

  const promptWithout = buildToolPrompt(FLAT_TOOLS);
  ok(!promptWithout.includes(ASK), "prompt gate: 清单不含提问工具时提示词不得出现该工具名");
  ok(!promptWithout.includes("可选卡片"), "prompt gate: 清单不含提问工具时不得写卡片引导");
  ok(!promptWithout.includes("11."), "prompt gate: 清单不含提问工具时不得追加第 11 条规则");
  ok(promptWithout.includes("10."), "prompt gate: 第 10 条读账本规则必须始终保留");
}

console.log(`tool-shape: ${checks} 项断言通过`);
