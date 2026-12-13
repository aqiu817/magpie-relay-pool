// 登录方式：每个账号 = {API Key, 端点, 协议, 站点名}。
//
// prompts 里显式问 endpoint 与 protocol；key 留空表示该端点不需要鉴权（本地网关/免费站）。
// protocol 留空时按 URL 自动嗅探（/v1beta→gemini、/messages|/anthropic→anthropic、其余 openai），
// 嗅探不出再按登录验活的目录探测结果兜底；手填的值永远优先。
// authorize 里做一次轻验活：GET <base>/models（三种协议的目录端点都在 base 下），
// 401/403 且 body 像鉴权错才拦，网络抖动放行（凭据留着，让请求阶段再暴露）。

import { CATALOG_TIMEOUT_MS, endpointOk, baseFor, normalizeEndpoint, normalizeProtocol, sniffProtocol } from "./constants.mjs";
import { accountIdFor } from "./modes.mjs";

const UA = "magpie-relay-pool/0.1";

/** 从 inputs 里拿 key（兼容 magpie 传 apiKey/token 等别名的旧形态）。 */
function pickKey(inputs = {}) {
  for (const name of ["key", "apiKey", "token", "secret", "api_key"]) {
    const v = String(inputs[name] ?? "").trim();
    if (v) return v;
  }
  return "";
}

/**
 * 第三方 Anthropic 上游的鉴权头惯例：x-api-key + Authorization: Bearer 双发；
 * 双头被拒（401/403）时逐个单头重试（x-api-key → Bearer），第一个不被拒的胜出。
 * 与 magpie 原生 provider 的 AuthHeaders + RetryOneAuth/LearnAuthHeader 行为对齐。
 */
export function authHeaderVariants({ key, protocol }) {
  if (!key) return [{}];
  if (protocol === "anthropic") {
    return [
      { "x-api-key": key, Authorization: `Bearer ${key}` }, // 第三方惯例：双发
      { "x-api-key": key }, // 只 x-api-key
      { Authorization: `Bearer ${key}` }, // 只 Bearer
    ];
  }
  // gemini 用 x-goog-api-key（Google SDK 惯例）
  if (protocol === "gemini") return [{ "x-goog-api-key": key }];
  return [{ Authorization: `Bearer ${key}` }];
}

/** 轻验活：端点能答 /models（或答了任何非鉴权类错）就算可达。 */
async function probeEndpoint(endpoint, { key, protocol, fetchImpl }) {
  const base = baseFor(endpoint, protocol);
  const variants = authHeaderVariants({ key, protocol });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CATALOG_TIMEOUT_MS);
  try {
    let lastAuthReject = null;
    for (const headers of variants) {
      let res;
      try {
        res = await fetchImpl(`${base}/models`, {
          headers: { Accept: "application/json", "User-Agent": UA, ...headers },
          signal: ctrl.signal,
          redirect: "error",
        });
      } catch (err) {
        // 网络类失败放行：凭据留着，请求阶段再暴露
        return { ok: true, note: String(err?.message ?? err).slice(0, 200) };
      }
      // 2xx / 404（路径不存在但主机活着）/ 429（限流但鉴权过了）都算可达
      if (res.status < 300 || res.status === 404 || res.status === 429) return { ok: true };
      if ([401, 403].includes(res.status)) {
        const body = (await res.text().catch(() => "")).slice(0, 300);
        // 一些站对 /models 也要求别的路径/方法，body 不像鉴权错时不拦
        if (/invalid|unauthorized|forbidden|api key|令牌|密钥|鉴权/i.test(body)) {
          lastAuthReject = `端点拒绝了这把 Key（${res.status}）：${body}`;
          continue; // 试下一个鉴权头组合
        }
        return { ok: true, note: `status ${res.status}` };
      }
      // 其它 4xx/5xx：主机活着，不拦登录
      return { ok: true, note: `status ${res.status}` };
    }
    if (lastAuthReject) return { ok: false, error: lastAuthReject };
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}

export function createMethods({ options = {}, deps = {} } = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const defaultEndpoint = normalizeEndpoint(options.defaultEndpoint);
  const defaultProtocol = normalizeProtocol(options.defaultProtocol);

  return [
    {
      type: "api",
      label: "API Key + 端点",
      placeholder: "sk-…",
      prompts: [
        { type: "password", key: "key", message: "API Key（留空 = 该端点不需要鉴权）", placeholder: "sk-…" },
        {
          type: "text",
          key: "endpoint",
          message: "端点 Base URL（如 https://api.example.com/v1）",
          placeholder: defaultEndpoint ? String(defaultEndpoint) : "https://…/v1",
        },
        {
          type: "text",
          key: "protocol",
          message: "协议：oai/openai = Chat Completions，ant/anthropic = Claude Messages，gmn/gemini = Gemini（留空自动检测）",
          placeholder: defaultProtocol === "anthropic" ? "anthropic" : defaultProtocol === "gemini" ? "gemini" : "openai",
        },
        {
          type: "text",
          key: "station",
          message: "站点名（可选，模型显示前缀，同站多 key 填同一个）",
          placeholder: "站名/线路",
        },
        { type: "text", key: "label", message: "备注名（可选，显示在账号列表）", placeholder: "线路备注" },
      ],
      async authorize(inputs = {}) {
        const key = pickKey(inputs);
        const endpoint = normalizeEndpoint(inputs.endpoint ?? "");
        // 协议：手填优先；留空按 URL 嗅探；嗅探不出回落 openai
        const protocol = normalizeProtocol(
          String(inputs.protocol ?? "").trim() || sniffProtocol(endpoint) || "",
        );
        if (!endpointOk(endpoint)) {
          return { type: "failed", error: "端点不能为空，且必须是 http(s) 地址" };
        }
        const probed = await probeEndpoint(endpoint, { key, protocol, fetchImpl });
        if (!probed.ok) return { type: "failed", error: probed.error };

        return {
          type: "success",
          key,
          accountId: accountIdFor({ key, endpoint }),
          metadata: {
            endpoint,
            protocol,
            station: String(inputs.station ?? "").trim(),
            label: String(inputs.label ?? "").trim(),
            probeNote: probed.note ?? "",
          },
        };
      },
    },
  ];
}
