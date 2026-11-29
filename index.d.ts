import type { ImageAttachmentAccessResolver, LlmAdapter } from "@deepseek-ai/dsh-llm";
import type { Context } from "@deepseek-ai/cordis";

export type OrcaTermAuthMode = "auto" | "desktop" | "session" | "console";
export type OrcaTermReasoningEffort = "low" | "medium" | "high";
export type OrcaTermProxy = "auto" | "none" | "direct" | (string & Record<never, never>);

/** A model entry in the optional custom model catalog. */
export interface OrcaTermModel {
  id: string;
  name?: string;
  vendor?: string;
  free?: boolean;
  note?: string;
  noVision?: boolean;
}

/** Public plugin configuration. Omitted fields use the defaults documented below. */
export interface OrcaTermConnectConfig {
  /** Credential source chain. @default "auto" */
  authMode?: OrcaTermAuthMode;
  /** Allow reading the local OrcaTerm desktop login state. @default true */
  desktopAuth?: boolean;
  /** Manual __Secure-ot_session value or full Cookie header. @default "" */
  cookie?: string;
  /** Tencent Cloud console account uin. @default "" */
  uin?: string;
  /** Tencent Cloud console skey. @default "" */
  skey?: string;
  /** Non-empty upstream model id. @default "TokenHub/deepseek-v4.1-flash" */
  model?: string;
  /** Model reasoning effort. @default "high" */
  reasoningEffort?: OrcaTermReasoningEffort;
  /** Expose model reasoning as DSH reasoning blocks. @default true */
  showReasoning?: boolean;
  /** Allow DSH tools to be used by the model. @default true */
  enableTools?: boolean;
  /** Forward message images to models with vision support. @default true */
  enableImages?: boolean;
  /** Non-negative retry count for network errors, 429 and 5xx responses. @default 2 */
  maxRetries?: number;
  /** Backup model id; an empty string disables fallback. @default "" */
  fallbackModel?: string;
  /** Response-header timeout in milliseconds (1..2147483647). @default 60000 */
  connectTimeoutMs?: number;
  /** Total SSE stream soft budget in milliseconds (0 = unlimited). @default 240000 */
  streamTotalTimeoutMs?: number;
  /** Independent session-title request timeout in milliseconds (1..2147483647). @default 15000 */
  titleTimeoutMs?: number;
  /** SSE idle budget in milliseconds (0 = unlimited); independent of connectTimeoutMs. @default 120000 */
  streamIdleTimeoutMs?: number;
  /** Cumulative cap for stream-total-budget renewals in milliseconds (0 = unlimited). @default 1800000 */
  streamHardTimeoutMs?: number;
  /** History trimming threshold in characters; 0 disables trimming. @default 0 */
  contextTrimChars?: number;
  /** Disabled model ids. @default [] */
  disabledModels?: string[];
  /** "auto", "none", "direct", or an HTTP(S) proxy address. @default "auto" */
  proxy?: OrcaTermProxy;
  /** Positive model context-window size reported to DSH, in tokens. @default 262144 */
  contextWindow?: number;
  /** OrcaTerm CDP port (integer 1..65535). @default 9223 */
  cdpPort?: number;
  /** OrcaTerm desktop executable path; empty means auto-detect. @default "" */
  orcatermExe?: string;
  /** Optional custom model catalog; an empty or invalid array uses the built-in catalog. */
  models?: OrcaTermModel[];
  /** Startup-only DSH data directory override. @default process.env.DSH_HOME or ~/.dsh */
  dshHome?: string;
  /** Startup-only runtime config file override. */
  configFile?: string;
  /** Startup-only manual Cookie file override. */
  cookieFile?: string;
}

/** Register the OrcaTerm LLM provider with a Cordis host. */
export function apply(ctx: Context, config?: OrcaTermConnectConfig): void;

/** Cordis service names required by this plugin. */
export const inject: ["llm"];

/** Test-only adapter constructor; injected service internals are intentionally not public API. */
export function createTestAdapter(
  service: unknown,
  sessionResolver?: unknown,
  imageAccessResolver?: ImageAttachmentAccessResolver,
): LlmAdapter;
