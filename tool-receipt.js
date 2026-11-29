/**
 * tool-receipt.js —— 工具调用纠正回执。
 *
 * 归置内容：生成回灌给模型的结构化回执文本（拦截原因 + 可用工具清单 + 正确信封示例）。
 *
 * 设计口径：
 *   - 回执是**说给模型听的**，不是给用户看的正文；由 adapter 层在补发纠正请求时作为 input 文本使用。
 *   - 不再做参数 Schema 前置校验：宿主自身会校验参数并给出错误，插件再判一遍只会多出一份与宿主漂移的规则。
 *   - 不做长度截断：合法工具清单是模型必须看全的信息，按字符截断反而制造「清单里看不到的工具」这类猜名失败。
 *   - 依赖方向：tool-receipt → tool-prompt（常量、签名与参数示例），不得反向依赖，避免出现环。
 */
import {
  TOOL_ENVELOPE_INVALID,
  TOOL_NOT_ALLOWED,
  filterTools,
  toolArgsExample,
  toolSignature,
} from "./tool-prompt.js";

// 签名与原因码的单一来源都在 tool-prompt.js，此处只做转出，避免调用方改导入路径。
export { TOOL_ENVELOPE_INVALID, TOOL_NOT_ALLOWED, toolArgsExample, toolSignature };

/** 正确信封示例：tool 里只写 name 与 args，不再出现 type / uiServer / 序号。 */
function envelopeExample(tool) {
  const name = tool && typeof tool.name === "string" && tool.name ? tool.name : "<工具名>";
  const args = tool ? toolArgsExample(tool) : {};
  return JSON.stringify({ action: "review", ph_1: "--", tool: { name, args } });
}

/** 工具清单：一行一个工具，签名后附压缩描述。 */
function renderToolList(tools) {
  const lines = [];
  for (const tool of tools) {
    const signature = toolSignature(tool);
    if (!signature) continue;
    const desc =
      typeof tool.description === "string" ? tool.description.replace(/\s+/g, " ").trim().slice(0, 60) : "";
    lines.push(`- ${signature}${desc ? `：${desc}` : ""}`);
  }
  return lines.join("\n");
}

/** 示例工具：优先取模型刚写错的那个名字，便于对照；否则取清单首个。 */
function pickExampleTool(tools, preferredName) {
  if (preferredName) {
    const matched = tools.find((tool) => tool.name === preferredName);
    if (matched) return matched;
  }
  return tools[0] ?? null;
}

/**
 * 生成回灌给模型的结构化纠正回执。
 *
 * 工具清单以「工具名 + 参数签名」列出，模型被要求原样填写 tool.name；
 * 名字写错或不在清单内时，直接把全部合法工具名摆出来，避免模型靠名字相似度猜。
 *
 * @param {object} params
 * @param {{code?: string, reason?: string, name?: string, namespace?: string}|null} [params.blocked] 白名单 / 信封拦截信息。
 * @param {Array<object>} [params.tools] 当前可用工具定义。
 * @returns {string} 回执文本；没有拦截信息时返回空串。
 */
export function buildToolReceipt({ blocked = null, tools = [] } = {}) {
  if (!blocked) return "";

  const list = filterTools(Array.isArray(tools) ? tools : []);
  const lines = [];
  const code = blocked.code || TOOL_NOT_ALLOWED;
  const requested = typeof blocked.name === "string" ? blocked.name.trim() : "";
  const namespace = typeof blocked.namespace === "string" ? blocked.namespace : "";

  lines.push("【上一次工具调用被系统拦截，本轮没有执行任何工具】");
  if (code === TOOL_ENVELOPE_INVALID) {
    lines.push(
      `拦截原因：${blocked.reason || "信封结构不合法：tool 必须是对象，且必须带工具名 name 与参数 args。"}`,
    );
  } else {
    lines.push(`拦截原因：${blocked.reason || "工具调用不在本会话可用工具范围内。"}`);
    lines.push(
      "说明：本轮只能用下方列出的工具，工具名必须逐字照抄；服务端内置工具与任何未在下方列出的工具都不可用，名称相近也不等于可用，请不要猜测工具名或命名空间。",
    );
  }
  if (requested) {
    lines.push(`你请求的工具名：${requested}${namespace ? `（命名空间 ${namespace}）` : ""}`);
  }

  const toolList = renderToolList(list);
  if (toolList) {
    lines.push("");
    lines.push("【当前可用工具：工具名(参数名: 类型)，带 ? 的是可选参数】");
    lines.push(toolList);
  }

  lines.push("");
  lines.push("【正确信封示例】");
  lines.push(envelopeExample(pickExampleTool(list, requested)));
  lines.push("");
  lines.push(
    "请严格按上面的工具名与参数 Schema 重新发起一次调用：tool 里只写 name 和 args，不要写 type / uiServer；一条回复只能是且仅是一个信封，不要输出解释文字，也不要复述本提示。",
  );

  return lines.join("\n");
}
