/**
 * 把 DSH 的工具定义翻译成 OrcaTerm 模型能懂的提示文本。
 *
 * 实测结论（参考 lyp0709/orcaterm-model-proxy 的 p0-tools-exp*.mjs）：
 *   - 服务端会忽略 user.setting.tools 里的 OpenAI 格式定义，模型看不到我们注册的工具；
 *   - 但 input.emphasisPrompt 是服务端认可的系统位，写进去的内容不会被判定为
 *     prompt injection，模型会照着描述输出信封。
 *
 * 因此工具清单必须写进 emphasisPrompt，并用信封格式描述输出约定。
 *
 * 直连化：清单按「工具名 + 完整 JSON Schema」逐条列出，模型在信封里直接写 name 与 args。
 * 不再经过「序号 → 工具名」的间接层，模型无需数行，数错行与序号越界这一整类失败面随之消失。
 *
 * 依赖方向：本模块是工具语法的单一来源（常量、签名、参数示例），tool-receipt 单向依赖它，
 * 因此提示词与回执不会出现「提示词说可传 X、回执说必填 Y」的漂移。
 */

/** 信封里使用的虚拟工具服务名。服务端不认识它，因此工具由本地执行。 */
export const BRIDGE_SERVER = "dsh-tools";

/** 信封里使用的工具类型。`ui` 的语义是「客户端执行」，服务端会等客户端回传结果。 */
export const TOOL_TYPE = "ui";

/** 对应的服务名字段名。 */
export const TOOL_SERVER_FIELD = "uiServer";

/** 描述文本的最大长度。只留工具名不够 —— 必填参数名才是模型真正需要的信息。 */
export const TOOL_DESC_LIMIT = 60;

/** 拦截原因码：工具不在本会话可用清单内。 */
export const TOOL_NOT_ALLOWED = "TOOL_NOT_ALLOWED";

/** 拦截原因码：信封结构非法（缺 tool 对象 / 缺工具名 / args 无法解析）。 */
export const TOOL_ENVELOPE_INVALID = "TOOL_ENVELOPE_INVALID";

/**
 * DSH 宿主的提问工具名（来自 @deepseek-ai/dsh-tool-ask-user）。
 *
 * 只有它能把「需要用户选择」渲染成可选卡片；completion 信封里的选项只能排版成编号文字。
 * 是否可用取决于宿主装配，因此提示词与信封映射都必须按工具清单门控，不能无条件引导。
 */
export const ASK_USER_TOOL = "ask_user_question";

/** 无参数工具共用的空 Schema，避免每处各造一份字面量。 */
const EMPTY_SCHEMA = Object.freeze({ type: "object", properties: {} });

function schemaOf(parameters) {
  return parameters && typeof parameters === "object" && !Array.isArray(parameters) ? parameters : EMPTY_SCHEMA;
}

function propertiesOf(parameters) {
  const props = schemaOf(parameters).properties;
  return props && typeof props === "object" && !Array.isArray(props) ? props : {};
}

function requiredParams(parameters) {
  const required = schemaOf(parameters).required;
  if (!Array.isArray(required)) return [];
  return required.filter((item) => typeof item === "string" && item);
}

/** 参数类型标注：优先用 Schema 声明的 type，无 type 时按有无 properties / items 推断。 */
export function typeLabel(schema) {
  const type = schema && typeof schema === "object" ? schema.type : undefined;
  if (typeof type === "string" && type) return type;
  if (Array.isArray(type) && type.length > 0) return type.filter((t) => typeof t === "string").join("|");
  if (schema && typeof schema === "object") {
    if (schema.properties && typeof schema.properties === "object") return "object";
    if (schema.items) return "array";
  }
  return "any";
}

/**
 * 工具签名：`name(必填: 类型, 可选?: 类型)`。
 * 提示词与回执共用此渲染，保证「清单里看到的」与「回执里要求的」永远一致。
 */
export function toolSignature(tool) {
  const name = tool && typeof tool.name === "string" ? tool.name.trim() : "";
  if (!name) return "";
  const parameters = schemaOf(tool.parameters);
  const props = propertiesOf(parameters);
  const required = new Set(requiredParams(parameters));
  const parts = [];
  for (const key of Object.keys(props)) {
    parts.push(`${key}${required.has(key) ? "" : "?"}: ${typeLabel(props[key])}`);
  }
  // Schema 里 required 声明了但 properties 没列出的参数，也必须让模型看到。
  for (const key of required) {
    if (Object.prototype.hasOwnProperty.call(props, key)) continue;
    parts.push(`${key}: any`);
  }
  return `${name}(${parts.join(", ")})`;
}

/** 参数示例：按类型填充必填参数，并覆盖一层嵌套对象。 */
export function toolArgsExample(tool) {
  const parameters = schemaOf(tool && tool.parameters);
  const props = propertiesOf(parameters);
  const fill = (schema) => {
    switch (typeLabel(schema)) {
      case "string": return "<string>";
      case "integer":
      case "number": return 0;
      case "boolean": return false;
      case "array": return [];
      case "object": return {};
      default: return "<value>";
    }
  };
  const example = {};
  for (const key of requiredParams(parameters)) {
    const schema = props[key] && typeof props[key] === "object" ? props[key] : {};
    if (typeLabel(schema) !== "object") {
      example[key] = fill(schema);
      continue;
    }
    const nested = {};
    for (const nestedKey of requiredParams(schema)) {
      const nestedSchema = schema.properties && schema.properties[nestedKey] ? schema.properties[nestedKey] : {};
      nested[nestedKey] = fill(nestedSchema);
    }
    example[key] = nested;
  }
  return example;
}

/**
 * 过滤宿主传入的工具数组：只保留 name 为非空字符串的条目。
 * 过滤口径集中在这里，提示词、白名单与测试共用同一份判断，避免三处各写一遍。
 *
 * @param {unknown} rawTools 宿主传入的工具定义。
 * @returns {Array<object>} 过滤后的工具定义（name 已 trim）。
 */
export function filterTools(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  const kept = [];
  for (const tool of rawTools) {
    if (!tool || typeof tool.name !== "string") continue;
    const name = tool.name.trim();
    if (!name) continue;
    kept.push(tool.name === name ? tool : { ...tool, name });
  }
  return kept;
}

/**
 * 工具清单渲染缓存。
 *
 * 上游前缀缓存依赖「同一工具集跨轮渲染出逐字相同的字符串」：缓存既保证这一点，
 * 也省掉每轮重复的 Schema 序列化。键由过滤后的完整定义序列化而成，
 * 因此工具增删、描述或参数变化一定换键，不会读到陈旧内容。
 */
const PROMPT_CACHE_MAX = 8;
const promptCache = new Map();

function promptCacheKey(list, toolNamespace) {
  const parts = [String(toolNamespace)];
  for (const tool of list) {
    parts.push(JSON.stringify([tool.name, tool.description ?? null, schemaOf(tool.parameters)]));
  }
  return JSON.stringify(parts);
}

/** 按工具名渲染工具定义：一行一个工具，name / description / parameters 原样保留。 */
function describeTools(tools) {
  const lines = [];
  for (const tool of tools) {
    const definition = { name: tool.name, description: tool.description, parameters: schemaOf(tool.parameters) };
    lines.push(`- ${JSON.stringify(definition)}`);
  }
  return lines.join("\n");
}

/**
 * 生成注入到 emphasisPrompt 的工具说明。
 *
 * @param {Array<object>} tools DSH 工具定义（扁平 { name, description, parameters }）。
 * @param {{ toolNamespace?: string }} [options] 仅保留参数兼容；信封已不含命名空间字段。
 * @returns {string} 提示词；没有工具时返回空串。
 */
export function buildToolPrompt(tools, { toolNamespace: _toolNamespace = BRIDGE_SERVER } = {}) {
  const list = filterTools(tools);
  if (list.length === 0) return "";
  const cacheKey = promptCacheKey(list, _toolNamespace);
  const cached = promptCache.get(cacheKey);
  if (cached !== undefined) {
    // 命中即刷新顺序：Map 对已存在键的 set 不会改变位置，故先 delete 再 set 移到尾部，淘汰才是真 LRU。
    promptCache.delete(cacheKey);
    promptCache.set(cacheKey, cached);
    return cached;
  }
  const body = describeTools(list);
  const first = list[0];
  const example = JSON.stringify({ name: first.name, args: toolArgsExample(first) });
  // 门控：清单里没有提问工具时不写这条规则，否则等于引导模型调用一个随后会被白名单拦截的工具。
  const hasAskUser = list.some((tool) => tool.name === ASK_USER_TOOL);

  const text = [
    `【可用工具（由客户端本地执行）】`,
    body,
    ``,
    `【调用方式】`,
    `当需要使用工具时，你的整条回复必须是且仅是下面这个 JSON 对象（不要 Markdown 代码块，不要任何解释文字）：`,
    `{"action":"review","ph_1":"--","tool":${example}}`,
    `其中 tool.name 逐字照抄上面清单里的工具名（含大小写与下划线），tool.args 填它的参数。`,
    `回答用户时，你的整条回复必须是且仅是下面这个 JSON 对象：`,
    `{"action":"completion","ph_1":"--","taskCompletion":"<给用户的回答>"}`,
    `任何情况下都不得输出信封之外的裸文本，不得在信封前后附加解释或思考过程。`,
    ``,
    `【规则】`,
    `1. 一次只调用一个工具。`,
    `2. tool.name 只能取上面清单里真实存在的工具名，逐字照抄；写错或使用清单外的名字时，系统会拒绝本次调用，并且不会执行任何工具。`,
    `3. 每个工具定义里的 parameters 是完整 JSON Schema：required 是必填参数，properties 定义参数名、类型、枚举、默认值和嵌套结构；args 必须按该 Schema 填写。`,
    `4. args 的参数名与类型必须符合 parameters；required 一个都不能少，可选参数可省略，enum / maxLength / 嵌套 properties 等限制以 Schema 为准。`,
    `5. tool 里只写 name 和 args 两个字段：不要写 type、uiServer 或命名空间，工具由客户端执行。`,
    `6. 只能使用上面列出的工具：不要使用服务端自带的任何工具，也不要使用任何未在上面列出的工具或命名空间；名称相近不等于可用，未列出的工具一律会被系统拦截。`,
    `7. 输出工具调用后立即停止，不要回答用户、不要解释、不要再输出任何内容。工具执行结果会作为下一条消息给你，届时你再基于结果继续回答。`,
    `8. 收到工具结果后直接回答用户：不要复述工具输出的原文，不要说「工具返回了…」这类话，只把用户需要的信息组织成自然回答。`,
    `9. 不需要工具时，用 completion 信封承载答案，不要把答案写成信封外的裸文本。`,
    `10. 读取文件前先检查本轮上下文：如果该文件的完整内容已经出现过且此后没有被修改，不要重复读取，直接引用已有内容；需要多处修改时先完成全部修改再统一读取验证，避免改一行读一次的小步循环。`,
    ...(hasAskUser ? [
      `11. 需要用户从若干选项中挑选、确认某个决定，或需要你无法自行查明的信息时，调用 ${ASK_USER_TOOL}：界面会把它渲染成可选卡片，并把用户的选择作为工具结果回传给你。选项放进它的 questions[].options[].label，不要把选项写进 completion 的 taskCompletion 当正文排版——那样用户只会看到一串编号文字，无法点选。`,
    ] : []),
  ].join("\n");

  promptCache.set(cacheKey, text);
  if (promptCache.size > PROMPT_CACHE_MAX) {
    promptCache.delete(promptCache.keys().next().value);
  }
  return text;
}

export { describeTools };
