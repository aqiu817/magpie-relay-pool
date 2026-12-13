// 常量与默认值：Relay Pool（一个供应商，多个中转端点）。

export const PROVIDER = "relay-pool";

/** 默认 npm 包：OpenAI 兼容 chat completions。中转站绝大多数是这个形状。 */
export const NPM = "@ai-sdk/openai-compatible";

/** 账号 metadata 里存端点字段的名字。 */
export const METADATA_ENDPOINT = "endpoint";

/** 账号 metadata 里存协议字段的名字；"anthropic" / "openai"（默认）/ "gemini"。 */
export const METADATA_PROTOCOL = "protocol";

/** 账号 metadata 里存站点名（显示前缀）字段的名字。 */
export const METADATA_STATION = "station";

/** 协议 → AI SDK npm 包（决定 magpie 网关把请求按哪个协议 relay）。 */
export const PROTOCOL_NPM = {
  anthropic: "@ai-sdk/anthropic",
  openai: "@ai-sdk/openai-compatible",
  gemini: "@ai-sdk/google",
};

/** 归一化协议名：缺省/未知 → "openai"。 */
export function normalizeProtocol(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "anthropic" || v === "claude" || v === "messages" || v === "ant") return "anthropic";
  if (v === "gemini" || v === "gmn" || v === "google" || v === "codeassist" || v === "code-assist") return "gemini";
  return "openai";
}

/** 从 URL 猜协议：/v1beta → gemini；/messages 或 /anthropic → anthropic；其余 openai。 */
export function sniffProtocol(endpoint) {
  const v = String(endpoint ?? "").toLowerCase();
  if (/\/v1beta(\/|$)/i.test(v) || /googleapis\.com/i.test(v)) return "gemini";
  if (/\/messages(\/|$)/i.test(v) || /\/anthropic(\/|$)/i.test(v)) return "anthropic";
  return "";
}

/** 模型目录缓存的默认 TTL（毫秒）：5 分钟。 */
export const CATALOG_TTL_OK_MS = 5 * 60 * 1000;

/** 拉目录失败后的短 TTL：30 秒，避免每次面板刷新都打失败的上游。 */
export const CATALOG_TTL_ERR_MS = 30 * 1000;

/** 单账号拉目录的超时（毫秒）。 */
export const CATALOG_TIMEOUT_MS = 15_000;

/** 端点归一化：补协议头、去尾部斜杠与 /v1 之后的多余路径。 */
export function normalizeEndpoint(raw) {
  let v = String(raw ?? "").trim();
  if (!v) return "";
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  // 去尾部斜杠
  v = v.replace(/\/+$/, "");
  // 用户直接粘贴完整 chat 端点（…/v1/chat/completions）时收回到 …/v1
  v = v.replace(/\/chat\/completions$/i, "");
  // /v1/messages、/v1/responses 同理（Anthropic / Responses 形状的粘贴）
  v = v.replace(/\/messages$/i, "");
  v = v.replace(/\/responses$/i, "");
  return v;
}

/** 端点是否可用（非空且是 http/https）。 */
export function endpointOk(raw) {
  const v = normalizeEndpoint(raw);
  return /^https?:\/\/.+/i.test(v);
}

/**
 * 端点 → 各协议的请求 base：
 *   openai / anthropic：确保以 /v1 结尾（两协议的目录端点都在 /v1 下）。
 *   gemini：裸主机 → {host}/v1beta；带路径的 base 按输入原样保留
 *   （对齐 magpie 原生 GeminiAsked 规则：裸主机按 Google SDK 的 /v1beta 问，带路径按原样）。
 */
export function baseFor(endpoint, protocol) {
  const v = normalizeEndpoint(endpoint);
  if (!v) return "";
  if (protocol === "gemini") {
    // 对齐原生 GeminiAsked 语义：裸主机 → {host}/v1beta；带路径的 base（如 /v1beta/openai）按原样保留；
    // 误补了 /v1 的收回成 /v1beta（用户多半粘贴了 OpenAI 形的 base）
    if (/\/(v\d+|v\d+beta)(\/|$)/i.test(v)) {
      if (/\/v1beta(\/|$)/i.test(v)) return v; // 用户给的完整 Gemini base
      const host = v.replace(/\/(v\d+|v\d+beta)(\/.*$|$)/i, "");
      return `${host}/v1beta`;
    }
    return `${v}/v1beta`; // 裸主机或带其它路径（无版本段）→ 补 /v1beta
  }
  return /\/v\d+$/i.test(v) ? v : `${v}/v1`;
}

/** 兼容旧名：loader 用的 openai/anthropic base（= baseFor 的 openai/anthropic 分支）。 */
export function ensureV1(endpoint) {
  return baseFor(endpoint, "openai");
}
