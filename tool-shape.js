/**
 * tool-shape.js —— 宿主工具数组的一次性结构采样（只读诊断）。
 *
 * 背景：DSH 宿主传入的 options.tools 到底是哪种结构，直接决定工具清单会不会整体失效：
 *   - 扁平 { name, parameters }        → prompt.js 过滤通过、签名可渲染（当前实现假设的形态）；
 *   - 嵌套 { type: "function", function: { name, parameters } }
 *                                      → prompt.js 的 t.name 过滤会把全部工具丢掉，清单整体消失；
 *   - 扁平 { name, inputSchema }       → 过滤通过，但 tool-prompt.js 读 parameters，
 *                                        签名渲染成空括号 `name()`，参数信息全丢。
 * 这三种形态在仓库外（宿主侧）决定，本仓无法从代码推定，只能在运行时采样确认。
 *
 * 采样约束（刻意收窄）：
 *   1. 进程内只记录一次（首次见到非空 tools），用模块级 sample 做一次性标记，不新增每轮开销；
 *   2. 只记录「结构指纹」——总数、首个工具的键名列表、关键字段存在性、name 异常数量、被丢弃数；
 *   3. 绝不记录工具描述、参数名、参数值、默认值等任何内容，避免把宿主工具定义写进诊断面板。
 */

/** 键名列表上限：异常工具对象（大量动态键）不会把诊断字段撑爆。 */
const MAX_KEYS = 12;

/** 首次采样结果；null 表示尚未采样。 */
let sample = null;

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 按键名与类型判断宿主形态（只读键名，不读值内容）。
 *
 * @param {object|null} first 首个形如对象的工具定义。
 * @returns {string} nested-function / flat-parameters / flat-inputSchema / flat-name-only / empty / unknown
 */
function detectShape(first) {
  if (!first) return "empty";
  const fn = isRecord(first.function) ? first.function : null;
  if (first.type === "function" && fn) return "nested-function";
  if (typeof first.name === "string" && isRecord(first.parameters)) return "flat-parameters";
  if (typeof first.name === "string" && isRecord(first.inputSchema)) return "flat-inputSchema";
  if (typeof first.name === "string") return "flat-name-only";
  if (fn) return "nested-function";
  return "unknown";
}

/**
 * 采样一次宿主工具数组的结构指纹。
 *
 * @param {unknown} rawTools 宿主传入的 options.tools 原值（可能不是数组）。
 * @param {number} [dropped] 被现有过滤丢弃的工具数，仅作计数不参与判断。
 * @returns {object|null} 本次新产生的采样结果；已采样过或没有工具时返回 null。
 */
export function sampleToolShape(rawTools, dropped = 0) {
  if (sample) return null;
  if (rawTools === null || rawTools === undefined) return null;
  // 宿主把工具包了一层（如 { tools: [...] }）同样是重要信号：现有过滤会整批丢弃，需留下形态记录。
  if (!Array.isArray(rawTools)) {
    sample = {
      at: new Date().toISOString(),
      shape: "not-array",
      rawType: typeof rawTools,
      total: 0,
      firstKeys: [],
      fnKeys: [],
      hasType: false,
      hasFunction: false,
      hasParameters: false,
      hasInputSchema: false,
      hasFunctionName: false,
      badNameCount: 0,
      dropped: 0,
    };
    return sample;
  }
  if (rawTools.length === 0) return null;

  const first = rawTools.find(isRecord) ?? null;
  const fn = first && isRecord(first.function) ? first.function : null;

  sample = {
    at: new Date().toISOString(),
    shape: detectShape(first),
    total: rawTools.length,
    firstKeys: first ? Object.keys(first).slice(0, MAX_KEYS) : [],
    fnKeys: fn ? Object.keys(fn).slice(0, MAX_KEYS) : [],
    hasType: Boolean(first && "type" in first),
    hasFunction: Boolean(first && "function" in first),
    hasParameters: Boolean(first && "parameters" in first),
    hasInputSchema: Boolean(first && "inputSchema" in first),
    hasFunctionName: Boolean(fn && typeof fn.name === "string"),
    // name 为空 / 非字符串 / 非对象工具的数量：这些正是被上层过滤静默丢弃的那批。
    badNameCount: rawTools.filter((tool) => !isRecord(tool) || typeof tool.name !== "string" || !tool.name.trim()).length,
    dropped: Number.isInteger(dropped) && dropped > 0 ? dropped : 0,
  };
  return sample;
}

/** 已采样的结构指纹；未采样返回 null。 */
export function getToolShapeSample() {
  return sample;
}

/** 清空一次性标记（供测试复用）。 */
export function resetToolShapeSample() {
  sample = null;
}
