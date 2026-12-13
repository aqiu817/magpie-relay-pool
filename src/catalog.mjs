// 模型目录：按账号分别拉取，合并成一份列表。
//
// 每个账号用自己的 key + endpoint 拉；单账号失败不拖垮整体（降级跳过）。
// gemini 协议的目录也在 {base}/models（GeminiAsked base 下，原生约定），
// 响应形状与 OpenAI 兼容（models 列表）；key 按协议惯例（gemini → x-goog-api-key）。

import { CATALOG_TIMEOUT_MS, CATALOG_TTL_ERR_MS, CATALOG_TTL_OK_MS } from "./constants.mjs";
import { authHeaderVariants } from "./login.mjs";

const UA = "magpie-relay-pool/0.1";

/** 拉单账号目录：GET <base>/models（三协议目录端点一致；key 按协议惯例）。 */
export async function fetchCatalogFor(settings, { fetchImpl = globalThis.fetch } = {}) {
  if (!settings.base) throw new Error("endpoint missing");
  const variants = authHeaderVariants({ key: settings.key, protocol: settings.protocol });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CATALOG_TIMEOUT_MS);
  try {
    let lastErr = null;
    for (let i = 0; i < variants.length; i++) {
      let res;
      try {
        res = await fetchImpl(`${settings.base}/models`, {
          headers: { Accept: "application/json", "User-Agent": UA, ...variants[i] },
          signal: ctrl.signal,
          redirect: "error",
        });
      } catch (err) {
        throw err; // 网络类失败直接抛（调用方降级跳过该账号）
      }
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        const err = Object.assign(new Error(`status ${res.status}: ${body}`), { status: res.status });
        // 鉴权类拒绝且有下一个头组合时换头重试；其它失败直接抛
        if ([401, 403].includes(res.status) && i < variants.length - 1) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      const payload = await res.json().catch(() => null);
      // OpenAI 形：{data:[{id}]}；Gemini 形：{models:[{name:"models/xxx", supportedGenerationMethods}]}
      let rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
      let gemini = false;
      if (!rows.length && Array.isArray(payload?.models)) {
        gemini = true;
        rows = payload.models;
      }
      return rows
        .map((m) => {
          if (typeof m === "string") return { id: m };
          if (gemini) {
            // Gemini 的 name 是 "models/xxx"；只留支持 generateContent 的
            const methods = m.supportedGenerationMethods ?? m.supportedGenerationMethods;
            if (Array.isArray(m.supportedGenerationMethods) && !m.supportedGenerationMethods.some((x) => /generateContent/i.test(x))) {
              return null;
            }
            const id = String(m.name ?? "").replace(/^models\//, "");
            return id ? { id } : null;
          }
          return m;
        })
        .filter((m) => m && typeof m.id === "string" && m.id)
        .map((m) => ({ id: m.id, ...(m.context_length ? { context_length: m.context_length } : {}) }));
    }
    throw lastErr ?? new Error("catalog fetch exhausted");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉全部账号目录并合并。accounts = [{settings, name}]。
 * 返回 {models: [id...], sources: {modelId: accountName}, errors: [{name, error}]}。
 */
export async function fetchMergedCatalog(accounts, { fetchImpl = globalThis.fetch } = {}) {
  const models = [];
  const seen = new Set();
  const sources = {};
  const errors = [];

  await Promise.all(
    accounts.map(async ({ settings, name }) => {
      try {
        const rows = await fetchCatalogFor(settings, { fetchImpl });
        for (const m of rows) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          models.push(m.id);
          sources[m.id] = name;
        }
      } catch (err) {
        errors.push({ name, error: String(err?.message ?? err).slice(0, 200) });
      }
    }),
  );

  return { models, sources, errors };
}

/** 目录缓存：按账号指纹集（endpoint|key 序列）缓存合并结果。 */
export function createCatalogCache() {
  let cached = null; // { fingerprint, at, ok, value }
  return {
    fingerprintOf(accounts) {
      return accounts.map(({ settings, name }) => `${name}|${settings.base}|${settings.key ? "k" : "-"}`).join(";");
    },
    async get(accounts, { fetchImpl } = {}) {
      const fp = this.fingerprintOf(accounts);
      if (cached && cached.fingerprint === fp) {
        const ttl = cached.ok ? CATALOG_TTL_OK_MS : CATALOG_TTL_ERR_MS;
        if (Date.now() - cached.at < ttl) return cached.value;
      }
      const value = await fetchMergedCatalog(accounts, { fetchImpl });
      const ok = value.models.length > 0;
      cached = { fingerprint: fp, at: Date.now(), ok, value };
      return value;
    },
    clear() {
      cached = null;
    },
  };
}
