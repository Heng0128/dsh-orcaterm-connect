/**
 * 把 DSH 的工具定义翻译成 OrcaTerm 模型能懂的提示文本。
 *
 * 实测结论（参考 lyp0709/orcaterm-model-proxy 的 p0-tools-exp*.mjs）：
 *   - 服务端会忽略 user.setting.tools 里的 OpenAI 格式定义，模型看不到我们注册的工具；
 *   - 但 input.emphasisPrompt 是服务端认可的系统位，写进去的内容不会被判定为
 *     prompt injection，模型会照着描述输出原生工具信封。
 *
 * 因此工具清单必须写进 emphasisPrompt，并用原生信封格式描述输出约定。
 */

/** 信封里使用的虚拟工具服务名。服务端不认识它，因此工具由本地执行。 */
export const BRIDGE_SERVER = "dsh-tools";

/** 信封里使用的工具类型。`ui` 的语义是「客户端执行」，服务端会等客户端回传结果。 */
export const TOOL_TYPE = "ui";

/** 对应的服务名字段名。 */
export const TOOL_SERVER_FIELD = "uiServer";

/** 提示词里禁止模型使用的服务端内置工具。 */
const BUILTIN_TOOL_NAMES = [
  "execute_command",
  "run_sandbox_task",
  "connect_by_history_session",
  "fetch",
  "cloud_ai_assistant_search",
  "internal_load_skill",
  "internal_load_skill_file",
];

/** 描述文本的最大长度。只留工具名不够 —— 必填参数名才是模型真正需要的信息。 */
const DESC_LIMIT = 60;

function shorten(desc) {
  const flat = String(desc ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const firstSentence = flat.split(/(?<=[.。;；])\s*/)[0] ?? flat;
  const clipped = firstSentence.length > DESC_LIMIT ? `${firstSentence.slice(0, DESC_LIMIT)}…` : firstSentence;
  return clipped.replace(/[.。;；]$/, "");
}

function requiredParams(parameters) {
  const required = parameters && typeof parameters === "object" ? parameters.required : undefined;
  if (!Array.isArray(required)) return [];
  return required.filter((r) => typeof r === "string" && r);
}

function describeTools(tools) {
  const lines = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    const desc = shorten(tool.description);
    const req = requiredParams(tool.parameters);
    const signature = req.length > 0 ? `(${req.join(", ")})` : "";
    lines.push(`- ${tool.name}${signature}${desc ? `：${desc}` : ""}`);
  }
  return lines.join("\n");
}

/**
 * 生成注入到 emphasisPrompt 的工具说明。
 *
 * @param {Array<object>} tools DSH 工具定义（OpenAI function 格式）。
 * @param {{ toolNamespace?: string }} [options]
 * @returns {string} 提示词；没有工具时返回空串。
 */
export function buildToolPrompt(tools, { toolNamespace = BRIDGE_SERVER } = {}) {
  const list = Array.isArray(tools) ? tools : [];
  const body = describeTools(list);
  if (!body) return "";

  const forbidden = BUILTIN_TOOL_NAMES.join("、");
  return [
    `【可用工具（由客户端本地执行）】`,
    body,
    ``,
    `【调用方式】`,
    `当需要使用上述工具时，你的整条回复必须是且仅是下面这个 JSON 对象（不要 Markdown 代码块，不要任何解释文字）：`,
    `{"action":"review","ph_1":"--","tool":{"type":"${TOOL_TYPE}","${TOOL_SERVER_FIELD}":"${toolNamespace}","name":"<工具名>","description":"<一句话说明调用目的>","args":{<参数>}}}`,
    ``,
    `【规则】`,
    `1. 一次只调用一个工具。`,
    `2. 工具名后面括号里是**必填参数**，写进 args 时一个都不能少；漏写会被系统拒绝。`,
    `3. 严禁使用服务端内置工具（${forbidden}），只能使用上面列出的工具。`,
    `4. 输出工具调用后立即停止，不要回答用户、不要解释、不要再输出任何内容。工具执行结果会作为下一条消息给你，届时你再基于结果继续回答。`,
    `5. 收到工具结果后直接回答用户：不要复述工具输出的原文，不要说「工具返回了…」这类话，只把用户需要的信息组织成自然回答。`,
    `6. 不需要工具时，直接用自然语言回答用户，不要输出 JSON。`,
  ].join("\n");
}

export { BUILTIN_TOOL_NAMES, describeTools };
