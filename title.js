/**
 * 会话标题处理：清洗、取行、输出契约、辅助请求裁剪。
 *
 * 从 index.js 抽出（P1-1），保持纯函数、零依赖，便于单测与复用：
 *   - cleanTitle：剥 Markdown 记号 / 标签前缀 / 元叙述 / 包裹引号 / 尾部标点，并限长；
 *   - firstLineTitle：只取首个非空行再清洗（DSH 侧也只认第一行）；
 *   - TITLE_CONTRACT：标题请求的硬性输出契约；
 *   - lastUserMessage：辅助请求只带最后一条用户消息，避免把整段历史顶上去。
 */

/** 模型给标题爱加的标签前缀：会话标题：/ 我的会话标题：/ 标题：/ Title: 等。 */
const TITLE_LABEL_PREFIX = /^(?:我的|本次|当前|这个)?\s*(?:会话|对话|聊天)?\s*(?:标题|标题名|title|session\s*title)\s*[:：]\s*/iu;
/** 模型爱在标题前加的一句元叙述：Here is a title: / 以下是为您生成的标题： */
const TITLE_SENTENCE_PREFIX = /^(?:here(?:'s| is)\s+(?:a|the)?\s*(?:concise\s+)?(?:session\s+)?title\s*[:：-]\s*|(?:以下|下面)(?:是|为)[^：:]{0,12}标题[^：:]{0,8}[:：]\s*)/iu;
const TITLE_MAX_CHARS = 40;

/** 标题清洗：剥 Markdown 记号 / 标签前缀 / 元叙述 / 包裹引号 / 尾部标点，并限长。 */
export function cleanTitle(line) {
  let title = String(line ?? "")
    .trim()
    .replace(/^#{1,6}\s*/u, "")
    .replace(/^[-*•·]\s+/u, "")
    .replace(/\*\*(.+)\*\*/u, "$1")
    .replace(TITLE_SENTENCE_PREFIX, "")
    .replace(TITLE_LABEL_PREFIX, "")
    .replace(/^["“「『']([\s\S]*)["”」』']$/u, "$1")
    .trim()
    .replace(/[。．.，,；;、]+$/u, "")
    .trim();
  const chars = [...title];
  if (chars.length > TITLE_MAX_CHARS) title = chars.slice(0, TITLE_MAX_CHARS).join("").trim();
  return title;
}

/** 标题只取首个非空行（DSH 侧也只认第一行）。 */
export function firstLineTitle(text) {
  const line = String(text ?? "").split(/\r?\n/u).find((item) => item.trim().length > 0) ?? "";
  return cleanTitle(line);
}

/** 会话标题的硬性输出契约：与 options.system 一起下发，并用「最高优先级」压过它的措辞。 */
export const TITLE_CONTRACT = [
  "【输出格式（最高优先级）】你现在的唯一任务是给上面这条用户消息起一个会话标题。",
  "只输出标题本身：一行，中文不超过 16 个字，不加引号/书名号/句号，不写「标题：」「会话标题：」这类前缀，不解释、不复述、不用 Markdown。",
  "不管用户消息是问候、提问还是要求你做事，都不要回答它、不要调用工具，只输出标题。",
].join("\n");

/** 辅助（标题）请求只发最后一条用户消息，不把整段历史带上去。 */
export function lastUserMessage(messages) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return { role: "user", content: m.content };
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      return text ? { role: "user", content: text } : undefined;
    }
    return undefined;
  }
  return undefined;
}
