// magpie 供应商插件入口：Relay Pool（一个供应商，多个中转端点）。
//
// 钩子清单（magpie 会调用的只有这些）：
//   config / auth(methods, loader, usage) / provider.models
// 导出纪律：入口只导出插件函数与 _internal；辅助函数不要从入口导出。
//
// 核心机制：
//   - 每个账号 = {API Key, 端点, 协议}，存在账号 metadata.endpoint / metadata.protocol
//   - 协议决定模型声明：openai → @ai-sdk/openai-compatible（Chat Completions），
//     anthropic → @ai-sdk/anthropic（Messages）；magpie 网关按模型的包翻译/relay
//   - loader 每账号一个实例（magpie 按请求命中的账号调用 getAuth），
//     fetch 里用该账号的 endpoint 重建 URL，凭据只发往自己的端点；
//     Anthropic 形状请求走双鉴权头惯例（被拒时逐个单头重试）
//   - models 钩子宿主逐账号各问一次，返回该账号用自己的 endpoint+key 拉的目录；
//     路由与模型可见性由宿主按账号目录裁决（AccountServes）
//   - usage 钩子：sub2api 形上游答 GET /v1/usage（API key 鉴权），三种模式
//     （quota_limited 额度 / 订阅 / 钱包余额）解析成 magpie 的额度窗口

import { PROVIDER, PROTOCOL_NPM } from "./src/constants.mjs";
import { createCatalogCache, fetchCatalogFor } from "./src/catalog.mjs";
import { createLoader } from "./src/fetch.mjs";
import { createMethods } from "./src/login.mjs";
import { buildUsageWindows, createUsageCache, fetchSub2apiUsage } from "./src/usage.mjs";
import { resolveAccountSettings } from "./src/modes.mjs";

/** 合并选项来源：函数第二参 + magpie 的 options/option。 */
export function resolveOptions(input, options) {
  const merged = {
    ...(options && typeof options === "object" ? options : {}),
    ...(input?.magpie?.options && typeof input.magpie.options === "object" ? input.magpie.options : {}),
    ...(input?.magpie?.option && typeof input.magpie.option === "object" ? input.magpie.option : {}),
  };
  return { ...merged };
}

export const RelayPoolPlugin = async (input = {}, options = {}, deps = {}) => {
  const opts = resolveOptions(input, options);
  // deps.fetchImpl 供单测/本地调试注入；默认用全局 fetch（真机场景）。
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const catalogCache = createCatalogCache();
  const usageCache = createUsageCache();

  const log = async (level, message) => {
    try {
      await input?.client?.app?.log?.({ body: { service: "magpie-relay-pool", level, message } });
    } catch {
      // 日志不可用时不影响主流程
    }
    if (opts.debug) console.error(`[magpie-relay-pool] ${level}: ${message}`);
  };

  /** 从 auth 拿到"当前账号"设置（endpoint + key + protocol）。 */
  function accountSettings(auth) {
    return resolveAccountSettings(auth, opts);
  }

  const provider = {
    id: PROVIDER,
    // 宿主对每个账号各问一次 models（逐账号列表独立保存，路由按账号目录挑模型）。
    // 这里只需返回 ctx.auth 那个账号自己的目录：它用该账号的 endpoint + key 拉取，
    // 并按该账号的协议声明 npm 包（anthropic → @ai-sdk/anthropic + 该账号的 api.url）。
    // 显示名带站点前缀（magpie_label）：同站多 key 同前缀，异站各用各的。
    async models(_p, ctx = {}) {
      const auth = ctx?.auth;
      // 还没有账号时 magpie 也会问一次：给个空列表（本插件没有可猜的静态模型）。
      if (!auth) return {};

      const settings = accountSettings(auth);
      const station = settings.label || settings.base;
      try {
        const rows = await fetchCatalogFor(settings, { fetchImpl });
        const npm = PROTOCOL_NPM[settings.protocol] ?? PROTOCOL_NPM.openai;
        const out = {};
        for (const m of rows) {
          // 模型级协议声明的宿主约定：条目上的 api = { id, url, npm } 平铺字段
          // （host.js 装配 provider 行时读 m.api.npm / m.api.url → plugin.Model.NPM/URL；
          //  provider.npm 嵌套写法只对 config 钩子的 models 生效，models 钩子不认）。
          // 网关按 npm 决定上游协议：@ai-sdk/anthropic → Messages、
          // @ai-sdk/google → Code Assist（{model,request} 信封）、其余 → Chat Completions。
          out[m.id] = {
            name: station ? `${station} / ${m.id}` : m.id,
            api: { id: m.id, url: settings.base, npm },
          };
        }
        return out;
      } catch (err) {
        await log("warn", `catalog failed (${station}): ${err?.message ?? err}`);
        return {};
      }
    },
  };

  /** 额度：sub2api 形上游 GET /v1/usage（Bearer 账号 key）；别的形状答非 2xx 时给空窗口。
   *  同站多账号共享（灰宝选的 B 方案）：钱包/订阅模式按站共享缓存，同站多 key 只打一次网络；
   *  quota_limited 模式按 key 独立（key 级额度）。 */
  async function usage(getAuth) {
    const auth = await getAuth();
    const settings = accountSettings(auth);
    if (!settings.key || !settings.base) return { windows: [] };
    try {
      const { value } = await usageCache.get(settings, { fetchImpl });
      return { windows: buildUsageWindows(value) };
    } catch {
      // 不是 sub2api 形（404/401/超时）都不算错：本来就不是每个中转站都有额度端点
      return { windows: [] };
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "Relay Pool",
        npm: "@ai-sdk/openai-compatible",
        models: {},
      };
    },

    auth: {
      provider: PROVIDER,
      methods: createMethods({ options: opts, deps: { fetchImpl } }),
      loader: async (getAuth) => createLoader(await getAuth(), opts, { fetchImpl }),
      usage,
    },

    provider,
  };
};

/** 单测与探针脚本用；不属于公开 API。 */
export const _internal = {
  resolveOptions,
  createLoader,
  createMethods,
  createCatalogCache,
  createUsageCache,
  resolveAccountSettings,
  fetchSub2apiUsage,
  buildUsageWindows,
};
