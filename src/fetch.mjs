// loader：按账号把请求转发到该账号自己的端点。
//
// magpie 传给 loader.fetch 的 input 是 {baseURL}/chat/completions 一类的路径；
// 我们不信任传来的主机，一律用账号自己的 endpoint 重建 URL，凭据只发往
// 该账号配置的端点。这正是 deepaicode 的 normalizeIncomingUrl 套路，
// 区别只在 base 来自每个账号的 metadata.endpoint 而不是全局 options。
//
// Anthropic 形状的请求（/messages）：第三方上游惯例双鉴权头
// （x-api-key + Authorization: Bearer），与 magpie 原生 provider 的
// BothAuth 惯例一致；已有头时尊重 magpie/客户端给的，不重复发。

import { ensureV1 } from "./constants.mjs";
import { authHeaderVariants } from "./login.mjs";
import { resolveAccountSettings } from "./modes.mjs";

/** magpie 会调的路径后缀：/chat/completions、/responses、/messages、目录等。 */
const KNOWN_SUFFIX = /\/(chat\/completions|responses|messages|messages\/count_tokens|models|embeddings|rerank|audio\/speech|audio\/transcriptions|videos?(\/[^/]+(\/content)?)?)$/i;

/** Anthropic 消息路径（鉴权头按 Anthropic 惯例处理）。 */
const ANTHROPIC_PATH = /\/messages(\/count_tokens)?$/i;

/**
 * 从传来的 input 里取出路径与查询串（丢掉 magpie 给的主机）。
 * loader.baseURL 传进来时已是 {account.base}，路径是它后面的部分。
 */
export function incomingPath(input) {
  const raw = typeof input === "string" ? input : input?.url ?? String(input ?? "");
  let pathname = "";
  let search = "";
  try {
    const url = new URL(raw);
    pathname = url.pathname;
    search = url.search;
  } catch {
    // 不是完整 URL 时按裸路径处理
    const q = raw.indexOf("?");
    pathname = q >= 0 ? raw.slice(0, q) : raw;
    search = q >= 0 ? raw.slice(q) : "";
  }
  // 把路径折到已知后缀上（loader.baseURL 若是 {base}/v1，magpie 可能拼出
  // /v1/chat/completions 也可能直接 /chat/completions，取最后一段已知形状）
  const m = String(pathname).match(KNOWN_SUFFIX);
  const suffix = m && m[1] ? `/${m[1]}` : "";
  return { suffix, search, anthropic: ANTHROPIC_PATH.test(suffix) };
}

/**
 * 构造 loader。每账号一个实例：auth 里带着该账号的 endpoint + key + protocol。
 *
 * baseURL 暴露账号自己的 base（magpie 拿它拼模型路由），fetch 里一律
 * 用同一 base 重建 URL 再转发。
 */
export function createLoader(auth, options = {}, { fetchImpl = globalThis.fetch } = {}) {
  const settings = resolveAccountSettings(auth, options);
  const base = settings.base || ensureV1(options.defaultEndpoint ?? "");
  // 鉴权头组合按账号协议算好（anthropic → 双头/单头序列；openai → Bearer）
  const headerVariants = authHeaderVariants({ key: settings.key, protocol: settings.protocol });
  const keyless = !settings.key;

  const loader = {
    baseURL: base,
    apiKey: settings.key || undefined,
    async fetch(input, init = {}) {
      const { suffix, search, anthropic } = incomingPath(input);
      const target = suffix ? `${base}${suffix}${search}` : String(typeof input === "string" ? input : input?.url ?? input);

      const headers = new Headers(init?.headers ?? {});
      if (keyless) {
        // 免鉴权端点：把 magpie 可能带的占位鉴权头摘掉
        headers.delete("Authorization");
        headers.delete("x-api-key");
      } else {
        const primary = headerVariants[0];
        for (const [name, value] of Object.entries(primary)) {
          if (!headers.has(name)) headers.set(name, value);
        }
        // Anthropic 形状请求带 anthropic-version（第三方站普遍要求）
        if (anthropic && !headers.has("anthropic-version")) {
          headers.set("anthropic-version", "2023-06-01");
        }
      }
      if (!headers.has("Accept")) headers.set("Accept", "application/json");
      if (!headers.has("User-Agent")) headers.set("User-Agent", "magpie-relay-pool/0.1");

      const res = await fetchImpl(target, { ...init, headers, redirect: "error" });

      // 双鉴权头被上游拒绝（401/403）且我们还有别的头组合：逐个重试一次
      // （对齐 magpie 原生 RetryOneAuth）。magpie 侧的 AI SDK 会把 loader.apiKey
      // 自己放进请求头，那也是"我们的头"而非客户端自定义的——所以判定标准是
      // 鉴权头值是否等于本账号的 key：相等视为我们自己的（可重试），
      // 不等才是客户端显式指定的（尊重，不重试）。
      const ownedKey = settings.key;
      const initHeaders = init?.headers;
      const headerValueOf = (name) => {
        if (!initHeaders) return undefined;
        if (initHeaders instanceof Headers) return initHeaders.get(name) ?? undefined;
        const v = initHeaders?.[name];
        return v == null ? undefined : String(v);
      };
      // 客户端异值鉴权头：头在、且值不是我们这把 key（或它的 Bearer 形）。
      // magpie 侧的 AI SDK 会把 loader.apiKey 自己放进请求头（同值），那也是
      // "我们的头"——只有值不同的头才是客户端显式指定的，那种尊重不重试。
      const clientCustom = (name) => {
        const v = headerValueOf(name);
        if (v == null || v === "") return false;
        if (!ownedKey) return true; // 无 key 账号上出现的任何鉴权头都是外来的
        return v !== ownedKey && v !== `Bearer ${ownedKey}`;
      };
      const clientCustomAuth = clientCustom("Authorization") || clientCustom("x-api-key");
      if ([401, 403].includes(res.status) && !clientCustomAuth && headerVariants.length > 1) {
        for (const variant of headerVariants.slice(1)) {
          const retry = new Headers(init?.headers ?? {});
          for (const [name, value] of Object.entries(variant)) retry.set(name, value);
          for (const name of ["Authorization", "x-api-key"]) {
            if (!(name in variant)) retry.delete(name);
          }
          if (anthropic && !retry.has("anthropic-version")) retry.set("anthropic-version", "2023-06-01");
          if (!retry.has("Accept")) retry.set("Accept", "application/json");
          if (!retry.has("User-Agent")) retry.set("User-Agent", "magpie-relay-pool/0.1");
          const res2 = await fetchImpl(target, { ...init, headers: retry, redirect: "error" });
          if (![401, 403].includes(res2.status)) return res2;
        }
      }
      return res;
    },
  };
  return loader;
}
