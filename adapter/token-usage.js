/**
 * adapter/token-usage.js —— token 用量估算层（补齐宿主状态栏所需 usage chunk）。
 *
 * 背景：上游 OrcaTerm SSE 协议没有任何 token 计数字段，适配器此前从不发
 * `{ type: "usage" }` chunk，导致 DSH 状态栏的 tok/s、token 总量、上下文占比
 * 三项永远是「用量不可用」。本层在适配器侧按字符粗估用量，聊胜于无地补齐这三项；
 * 缓存命中率因上游无数据而保持隐藏（刻意不填 cacheReadTokens / cacheWriteTokens，
 * 否则宿主会算出并展示一个假的 0%）。
 *
 * 估算口径（与厂商 tokenizer 无关的经验值）：
 * - CJK 字符（中日韩）按 1 字 1 token；
 * - 其余非空白字符按 4 字符 1 token 折算；
 * - 空白不计（tokenizer 会把空白并进相邻 token）；
 * - 空文本记 0。
 *
 * 注意：这是估算值，供状态栏展示与判断上下文大致占用，不可用于计费。
 * 图片不参与估算（一张图的实际 token 取决于分辨率与厂商切图策略，填常数反而
 * 会把上下文占比带偏）。
 *
 * 依赖方向：本模块为叶子，不导入 adapter/ 内其它层。
 */

/** CJK 标点 / 表意文字 / 假名 / 谚文：一个字约等于一个 token。 */
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/;

/** 旁路用途：标题生成与上下文压缩，它们的用量不属于用户对话，一律不发 usage。 */
const AUXILIARY_PURPOSES = new Set(["session-title", "compaction"]);

/**
 * 估算一段文本的 token 数。
 * @param {string} text 待估算文本
 * @returns {number} 非负整数
 */
export function estimateTextTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else if (!/\s/.test(ch)) other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/**
 * 新建一个用量计量器：登记本轮下发的提示词与逐条增量文本，收尾时产出 usage。
 * 增量文本按「逐条估算再相加」累计，避免把多段文本拼成一整串后再估（避免 O(n²) 拷贝）。
 * @returns {{
 *   setInput: (text: string) => void,
 *   setPurpose: (purpose: string) => void,
 *   measure: (chunk: object) => void,
 *   build: () => ({ inputTokens: number, outputTokens: number, totalTokens: number } | null),
 * }}
 */
export function createUsageMeter() {
  let inputTokens = 0;
  let outputTokens = 0;
  let sawInput = false;
  let purpose = "";
  return {
    /** 登记本轮实际下发的提示词（含系统提示、工具说明、历史与工具结果）。 */
    setInput(text) {
      inputTokens = estimateTextTokens(typeof text === "string" ? text : "");
      sawInput = true;
    },
    /** 登记请求用途：标题这类旁路请求不计入使用量，避免污染上下文占比。 */
    setPurpose(value) {
      purpose = typeof value === "string" ? value : "";
    },
    /** 累计一条已发射 chunk 的增量文本量。 */
    measure(chunk) {
      if (!chunk || typeof chunk !== "object") return;
      switch (chunk.type) {
        case "text-delta":
        case "reasoning-delta":
          if (typeof chunk.text === "string") outputTokens += estimateTextTokens(chunk.text);
          return;
        case "tool-call-delta":
          if (typeof chunk.argumentsDelta === "string") outputTokens += estimateTextTokens(chunk.argumentsDelta);
          return;
        default:
      }
    },
    /**
     * 产出 usage 对象；不可用时返回 null（标题 / 上下文压缩等旁路请求、或输入未登记的空调用）。
     * 只填已确定的三个字段，缓存与推理细分一律省略。
     */
    build() {
      if (!sawInput) return null;
      if (AUXILIARY_PURPOSES.has(purpose)) return null;
      return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    },
  };
}
