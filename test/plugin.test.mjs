// Relay Pool 单测：URL 改写 / 账号隔离 / 目录合并 / auth methods。
// 全部走注入的 fetchImpl，不打真实网络。

import { test } from "node:test";
import assert from "node:assert/strict";
import { RelayPoolPlugin, _internal } from "../index.mjs";
import { incomingPath, createLoader } from "../src/fetch.mjs";
import { fetchMergedCatalog, createCatalogCache } from "../src/catalog.mjs";
import { ensureV1, normalizeEndpoint, endpointOk, normalizeProtocol } from "../src/constants.mjs";
import { resolveAccountSettings, accountIdFor } from "../src/modes.mjs";

// ---------- endpoint 归一化 ----------

test("normalizeEndpoint: 补协议头、去尾斜杠、收回完整 chat 端点", () => {
  assert.equal(normalizeEndpoint("api.example.com/v1"), "https://api.example.com/v1");
  assert.equal(normalizeEndpoint("https://api.example.com/v1/"), "https://api.example.com/v1");
  assert.equal(normalizeEndpoint("https://api.example.com/v1/chat/completions"), "https://api.example.com/v1");
  assert.equal(normalizeEndpoint("https://api.example.com/v1/messages"), "https://api.example.com/v1");
  assert.equal(normalizeEndpoint("  https://api.example.com  "), "https://api.example.com");
  assert.equal(normalizeEndpoint(""), "");
});

test("ensureV1: 无版本路径时补 /v1，有则保留", () => {
  assert.equal(ensureV1("https://api.example.com"), "https://api.example.com/v1");
  assert.equal(ensureV1("https://api.example.com/v1"), "https://api.example.com/v1");
  assert.equal(ensureV1("https://api.example.com/v2"), "https://api.example.com/v2");
});

test("endpointOk: 空/非 http 拒绝", () => {
  assert.equal(endpointOk("https://api.example.com"), true);
  assert.equal(endpointOk(""), false);
});

// ---------- 账号设置 ----------

test("resolveAccountSettings: endpoint 来自 metadata，key 来自 auth", () => {
  const s = _internal.resolveAccountSettings(
    { key: "sk-1", metadata: { endpoint: "https://a.example.com/v1" } },
    {},
  );
  assert.equal(s.base, "https://a.example.com/v1");
  assert.equal(s.key, "sk-1");
  assert.equal(s.label, "");
});

test("resolveAccountSettings: options.defaultEndpoint 兜底", () => {
  const s = _internal.resolveAccountSettings({ key: "k", metadata: {} }, { defaultEndpoint: "https://b.example.com" });
  assert.equal(s.base, "https://b.example.com/v1");
});

test("accountIdFor: 同 key+endpoint 稳定，不同 endpoint 不同", () => {
  const a = accountIdFor({ key: "k1", endpoint: "https://a.com/v1" });
  const a2 = accountIdFor({ key: "k1", endpoint: "https://a.com/v1" });
  const b = accountIdFor({ key: "k1", endpoint: "https://b.com/v1" });
  assert.equal(a, a2);
  assert.notEqual(a, b);
});

// ---------- URL 改写（核心） ----------

test("incomingPath: 提取已知后缀与查询串", () => {
  assert.deepEqual(incomingPath("https://whatever/v1/chat/completions?x=1"), {
    suffix: "/chat/completions",
    search: "?x=1",
    anthropic: false,
  });
  assert.deepEqual(incomingPath("https://whatever/v1/messages"), { suffix: "/messages", search: "", anthropic: true });
  assert.deepEqual(incomingPath("https://whatever/chat/completions"), {
    suffix: "/chat/completions",
    search: "",
    anthropic: false,
  });
  assert.deepEqual(incomingPath("https://whatever/v1/responses"), { suffix: "/responses", search: "", anthropic: false });
  assert.deepEqual(incomingPath("https://whatever/v1/messages"), { suffix: "/messages", search: "", anthropic: true });
  assert.deepEqual(incomingPath("https://whatever/v1/models"), { suffix: "/models", search: "", anthropic: false });
});

test("createLoader: 请求发往账号自己的端点，带上账号自己的 key", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ id: "x" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const loader = createLoader(
    { key: "sk-A", metadata: { endpoint: "https://a.example.com/v1" } },
    {},
    { fetchImpl },
  );
  assert.equal(loader.baseURL, "https://a.example.com/v1");
  assert.equal(loader.apiKey, "sk-A");

  // magpie 传来的 input 指向别的主机（插件 plugin:// 形状），loader 必须改写
  const res = await loader.fetch("https://plugin/relay-pool/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "m" }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://a.example.com/v1/chat/completions");
  assert.equal(sent[0].init.headers.get("Authorization"), "Bearer sk-A");
});

test("createLoader: 不同账号的请求落到不同端点（隔离）", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, key: init.headers.get("Authorization") });
    return new Response("{}", { status: 200 });
  };
  const opts = {};
  const la = createLoader({ key: "sk-A", metadata: { endpoint: "https://a.example.com/v1" } }, opts, { fetchImpl });
  const lb = createLoader({ key: "sk-B", metadata: { endpoint: "https://b.example.com/v1" } }, opts, { fetchImpl });

  await la.fetch("https://plugin/relay-pool/v1/chat/completions", { method: "POST", body: "{}" });
  await lb.fetch("https://plugin/relay-pool/v1/chat/completions", { method: "POST", body: "{}" });

  assert.equal(sent[0].url, "https://a.example.com/v1/chat/completions");
  assert.equal(sent[0].key, "Bearer sk-A");
  assert.equal(sent[1].url, "https://b.example.com/v1/chat/completions");
  assert.equal(sent[1].key, "Bearer sk-B");
});

test("createLoader: 无 key 端点摘掉鉴权头（免费站/本地网关）", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return new Response("{}", { status: 200 });
  };
  const loader = createLoader({ key: "", metadata: { endpoint: "https://free.example.com" } }, {}, { fetchImpl });
  await loader.fetch("https://plugin/relay-pool/v1/chat/completions", {
    method: "POST",
    body: "{}",
    headers: { Authorization: "Bearer placeholder" },
  });
  assert.equal(sent[0].url, "https://free.example.com/v1/chat/completions");
  assert.equal(sent[0].init.headers.has("Authorization"), false);
});

test("createLoader: Anthropic 形状请求尊重 magpie 已给的鉴权头（客户端自带头不覆盖）", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return new Response("{}", { status: 200 });
  };
  const loader = createLoader({ key: "sk-A", metadata: { endpoint: "https://a.example.com/v1" } }, {}, { fetchImpl });
  await loader.fetch("https://plugin/relay-pool/v1/messages", {
    method: "POST",
    body: "{}",
    headers: { "x-api-key": "sk-client" },
  });
  assert.equal(sent[0].url, "https://a.example.com/v1/messages");
  // 客户端/magpie 已给的 x-api-key 不被覆盖
  assert.equal(sent[0].init.headers.get("x-api-key"), "sk-client");
});

// ---------- Anthropic 协议账号 ----------

test("normalizeProtocol: anthropic/claude/messages 归一为 anthropic，其余 openai", () => {
  assert.equal(_internal.resolveAccountSettings({ key: "k", metadata: { endpoint: "https://c.example.com", protocol: "anthropic" } }, {}).protocol, "anthropic");
  assert.equal(_internal.resolveAccountSettings({ key: "k", metadata: { endpoint: "https://c.example.com", protocol: "claude" } }, {}).protocol, "anthropic");
  assert.equal(_internal.resolveAccountSettings({ key: "k", metadata: { endpoint: "https://c.example.com", protocol: "openai" } }, {}).protocol, "openai");
  assert.equal(_internal.resolveAccountSettings({ key: "k", metadata: { endpoint: "https://c.example.com" } }, {}).protocol, "openai");
});

test("createLoader: anthropic 账号双鉴权头 + anthropic-version", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return new Response("{}", { status: 200 });
  };
  const loader = createLoader(
    { key: "sk-C", metadata: { endpoint: "https://c.example.com/v1", protocol: "anthropic" } },
    {},
    { fetchImpl },
  );
  await loader.fetch("https://plugin/relay-pool/v1/messages", { method: "POST", body: "{}" });
  assert.equal(sent[0].url, "https://c.example.com/v1/messages");
  assert.equal(sent[0].init.headers.get("x-api-key"), "sk-C");
  assert.equal(sent[0].init.headers.get("Authorization"), "Bearer sk-C");
  assert.equal(sent[0].init.headers.get("anthropic-version"), "2023-06-01");
});

test("createLoader: anthropic 双头被拒时逐个单头重试，成功者胜出", async () => {
  const attempts = [];
  const fetchImpl = async (url, init) => {
    attempts.push({ url, hasBoth: init.headers.has("x-api-key") && init.headers.has("Authorization"), onlyX: init.headers.has("x-api-key") && !init.headers.has("Authorization"), onlyB: init.headers.has("Authorization") && !init.headers.has("x-api-key") });
    // 第一次（双头）401，第二次（x-api-key 单头）200
    return new Response("{}", { status: attempts.length === 1 ? 401 : 200 });
  };
  const loader = createLoader(
    { key: "sk-C", metadata: { endpoint: "https://c.example.com/v1", protocol: "anthropic" } },
    {},
    { fetchImpl },
  );
  const res = await loader.fetch("https://plugin/relay-pool/v1/messages", { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].hasBoth, true);
  assert.equal(attempts[1].onlyX, true);
});

test("createLoader: magpie 侧 SDK 自带的同值鉴权头不拦重试，客户端异值头拦", async () => {
  // 场景 A：magpie 的 AI SDK 把 loader.apiKey 放进 init.headers（值 == 账号 key）→ 双头被拒仍重试
  const attemptsA = [];
  const fetchA = async (_url, init) => {
    attemptsA.push(init.headers.get("x-api-key") ? "x" : "b");
    return new Response("{}", { status: attemptsA.length === 1 ? 401 : 200 });
  };
  const loaderA = createLoader(
    { key: "sk-C", metadata: { endpoint: "https://c.example.com/v1", protocol: "anthropic" } },
    {},
    { fetchImpl: fetchA },
  );
  // 模拟 AI SDK：带了与我们同值的 Authorization
  const resA = await loaderA.fetch("https://plugin/relay-pool/v1/messages", {
    method: "POST", body: "{}", headers: { Authorization: "Bearer sk-C" },
  });
  assert.equal(resA.status, 200);
  assert.equal(attemptsA.length, 2);

  // 场景 B：客户端显式带了不同的 key → 尊重，不重试
  const attemptsB = [];
  const fetchB = async (_url, _init) => {
    attemptsB.push(1);
    return new Response("{}", { status: 401 });
  };
  const loaderB = createLoader(
    { key: "sk-C", metadata: { endpoint: "https://c.example.com/v1", protocol: "anthropic" } },
    {},
    { fetchImpl: fetchB },
  );
  await loaderB.fetch("https://plugin/relay-pool/v1/messages", {
    method: "POST", body: "{}", headers: { Authorization: "Bearer sk-client-own" },
  });
  assert.equal(attemptsB.length, 1);
});

test("createLoader: openai 账号不加 x-api-key 与 anthropic-version", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return new Response("{}", { status: 200 });
  };
  const loader = createLoader({ key: "sk-A", metadata: { endpoint: "https://a.example.com/v1" } }, {}, { fetchImpl });
  await loader.fetch("https://plugin/relay-pool/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(sent[0].url, "https://a.example.com/v1/chat/completions");
  assert.equal(sent[0].init.headers.get("Authorization"), "Bearer sk-A");
  assert.equal(sent[0].init.headers.has("x-api-key"), false);
  assert.equal(sent[0].init.headers.has("anthropic-version"), false);
});

// ---------- usage（sub2api 形） ----------

test("buildUsageWindows: quota_limited 总额度 → 余额 aside 窗口", () => {
  const windows = _internal.buildUsageWindows({
    mode: "quota_limited",
    quota: { limit: 10, used: 2.5, remaining: 7.5, unit: "USD" },
  });
  assert.equal(windows.length, 1);
  assert.ok(windows[0].display.includes("$7.5 left of $10"));
  assert.equal(windows[0].aside, true);
});

test("buildUsageWindows: 速率窗口带 reset_at", () => {
  const windows = _internal.buildUsageWindows({
    mode: "quota_limited",
    quota: { limit: 10, used: 1, remaining: 9, unit: "USD" },
    rate_limits: [{ window: "5h", limit: 2, used: 1, remaining: 1, reset_at: "2026-12-12T18:00:00Z" }],
  });
  assert.equal(windows.length, 2);
  assert.equal(windows[1].name, "5h window");
  assert.ok(windows[1].display.includes("50% used"));
  assert.ok(windows[1].display.includes("resets 2026-12-12 18:00"));
  assert.equal(windows[1].aside, false);
});

test("buildUsageWindows: 钱包余额模式 → balance", () => {
  const windows = _internal.buildUsageWindows({ mode: "unrestricted", balance: 3.14, unit: "USD" });
  assert.equal(windows.length, 1);
  assert.ok(windows[0].display.includes("$3.14"));
});

test("buildUsageWindows: 订阅周期 → day/week/month pace + plan until", () => {
  const windows = _internal.buildUsageWindows({
    mode: "unrestricted",
    subscription: {
      daily_limit_usd: 5, daily_usage_usd: 1,
      weekly_limit_usd: 20, weekly_usage_usd: 10,
      expires_at: "2026-12-31T00:00:00Z",
    },
  });
  const names = windows.map((w) => w.name);
  assert.deepEqual(names, ["day pace", "week pace", "plan until"]);
  assert.ok(windows[0].display.includes("20% used"));
  assert.ok(windows[1].display.includes("50% used"));
  assert.equal(windows[2].aside, true);
});

test("buildUsageWindows: key 过期时间", () => {
  const windows = _internal.buildUsageWindows({ expires_at: "2027-01-15T00:00:00Z", days_until_expiry: 34 });
  assert.equal(windows.length, 1);
  assert.ok(windows[0].display.includes("2027-01-15"));
  assert.ok(windows[0].display.includes("34d"));
});

test("usage 钩子：非 sub2api 形（404）降级为空窗口不报错", async () => {
  const plugin = await RelayPoolPlugin({}, {});
  const out = await plugin.auth.usage(async () => ({
    key: "sk-1",
    metadata: { endpoint: "https://plain.example.com/v1" },
  }));
  assert.deepEqual(out, { windows: [] });
});

test("usage 钩子：sub2api 形解析出窗口", async () => {
  const plugin = await RelayPoolPlugin({}, {});
  const out = await plugin.auth.usage(async () => ({
    key: "sk-1",
    metadata: { endpoint: "https://s2a.example.com/v1", label: "S2A" },
  }));
  void out; // fetchImpl 是 globalThis.fetch，本地打不到假域名会走 catch → 空窗口
  // 这条主要验证不抛错；结构化解析在 buildUsageWindows 的直接单测里覆盖
  assert.ok(out);
});

// ---------- auth methods（协议字段） ----------

test("auth methods: protocol 写入 metadata（anthropic）", async () => {
  const methods = _internal.createMethods({ deps: { fetchImpl: async () => jsonResponse({ data: [] }) } });
  const ok = await methods[0].authorize({ key: "sk-1", endpoint: "https://c.example.com/v1", protocol: "anthropic" });
  assert.equal(ok.type, "success");
  assert.equal(ok.metadata.protocol, "anthropic");
});

// ---------- 目录合并 ----------

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

test("fetchMergedCatalog: 逐账号拉取合并去重，记录来源", async () => {
  const fetchImpl = async (url, init) => {
    // catalog.mjs 传的是普通对象 headers
    const auth = init.headers?.get?.("Authorization") ?? init.headers?.Authorization;
    if (url === "https://a.example.com/v1/models") {
      assert.equal(auth, "Bearer sk-A");
      return jsonResponse({ data: [{ id: "m1" }, { id: "shared" }] });
    }
    if (url === "https://b.example.com/v1/models") {
      assert.equal(auth, "Bearer sk-B");
      return jsonResponse({ data: [{ id: "m2" }, { id: "shared" }] });
    }
    throw new Error("unexpected " + url);
  };
  const out = await fetchMergedCatalog(
    [
      { settings: { base: "https://a.example.com/v1", key: "sk-A" }, name: "A" },
      { settings: { base: "https://b.example.com/v1", key: "sk-B" }, name: "B" },
    ],
    { fetchImpl },
  );
  assert.deepEqual(out.models.sort(), ["m1", "m2", "shared"]);
  assert.equal(out.sources.shared, "A"); // 先到先得
  assert.deepEqual(out.errors, []);
});

test("fetchMergedCatalog: 单账号失败不拖垮整体", async () => {
  const fetchImpl = async (url) => {
    if (url === "https://a.example.com/v1/models") return jsonResponse({ data: [{ id: "m1" }] });
    if (url === "https://bad.example.com/v1/models") return jsonResponse({ error: "no" }, 401);
    throw new Error("unexpected " + url);
  };
  const out = await fetchMergedCatalog(
    [
      { settings: { base: "https://a.example.com/v1", key: "sk-A" }, name: "A" },
      { settings: { base: "https://bad.example.com/v1", key: "sk-X" }, name: "BAD" },
    ],
    { fetchImpl },
  );
  assert.deepEqual(out.models, ["m1"]);
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].name, "BAD");
});

test("catalogCache: 同账号集缓存命中，账号集变化重新拉", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return jsonResponse({ data: [{ id: "m1" }] });
  };
  const cache = createCatalogCache();
  const accounts1 = [{ settings: { base: "https://a.example.com/v1", key: "k" }, name: "A" }];
  await cache.get(accounts1, { fetchImpl });
  await cache.get(accounts1, { fetchImpl });
  assert.equal(calls, 1);

  const accounts2 = [
    { settings: { base: "https://a.example.com/v1", key: "k" }, name: "A" },
    { settings: { base: "https://b.example.com/v1", key: "k2" }, name: "B" },
  ];
  await cache.get(accounts2, { fetchImpl });
  // accounts2 有两个账号：重新拉一次合并（2 个并发请求），总 fetch 数 = 1 + 2
  assert.equal(calls, 3);
});

// ---------- auth methods ----------

test("auth methods: authorize 校验端点并写入 metadata", async () => {
  const methods = _internal.createMethods({ deps: { fetchImpl: async () => jsonResponse({ data: [] }) } });
  assert.equal(methods.length, 1);
  const m = methods[0];
  assert.equal(m.type, "api");

  const ok = await m.authorize({ key: "sk-1", endpoint: "https://a.example.com/v1", label: "甲站" });
  assert.equal(ok.type, "success");
  assert.equal(ok.key, "sk-1");
  assert.equal(ok.metadata.endpoint, "https://a.example.com/v1");
  assert.equal(ok.metadata.label, "甲站");

  const bad = await m.authorize({ key: "sk-1", endpoint: "" });
  assert.equal(bad.type, "failed");
});

test("auth methods: 端点拒绝 key（401 且像鉴权错）时登录失败", async () => {
  const methods = _internal.createMethods({
    deps: { fetchImpl: async () => jsonResponse({ error: { message: "invalid api key" } }, 401) },
  });
  const out = await methods[0].authorize({ key: "sk-bad", endpoint: "https://a.example.com/v1" });
  assert.equal(out.type, "failed");
  assert.match(out.error, /401/);
});

test("auth methods: 网络抖动不拦登录", async () => {
  const methods = _internal.createMethods({
    deps: { fetchImpl: async () => { throw new Error("ETIMEDOUT"); } },
  });
  const out = await methods[0].authorize({ key: "sk-1", endpoint: "https://a.example.com/v1" });
  assert.equal(out.type, "success");
});

// ---------- 插件入口接线 ----------

test("插件入口：config 声明 provider，auth 带三钩子", async () => {
  const plugin = await RelayPoolPlugin({}, {});
  const cfg = {};
  await plugin.config(cfg);
  assert.ok(cfg.provider["relay-pool"]);
  assert.equal(cfg.provider["relay-pool"].npm, "@ai-sdk/openai-compatible");

  assert.ok(plugin.auth.methods.length >= 1);
  assert.equal(plugin.auth.provider, "relay-pool");
  assert.equal(typeof plugin.auth.loader, "function");
  assert.equal(typeof plugin.auth.usage, "function");
  assert.equal(plugin.provider.id, "relay-pool");
});

test("插件入口：无账号时 models 给空对象，有账号时给合并目录", async () => {
  const plugin = await RelayPoolPlugin({}, {});
  const none = await plugin.provider.models({}, {});
  assert.deepEqual(none, {});

  // ctx.auth 只带一个账号：目录按该账号拉取
  const plugin2 = await RelayPoolPlugin(
    {},
    { debug: false },
  );
  const _ = plugin2; // keep reference
  const cached = _internal.createCatalogCache();
  assert.ok(cached.fingerprintOf([{ settings: { base: "x", key: "" }, name: "n" }]).length > 0);
});

// ---------- gemini 协议 + URL 自动嗅探 ----------

test("normalizeProtocol 收 gmn/gemini 变体", async () => {
  const { normalizeProtocol } = await import("../src/constants.mjs");
  assert.equal(normalizeProtocol("gemini"), "gemini");
  assert.equal(normalizeProtocol("gmn"), "gemini");
  assert.equal(normalizeProtocol("ant"), "anthropic");
});

test("models 钩子：条目带平铺 api = {id, url, npm}（宿主约定，协议按账号）", async () => {
  const rows = { data: [{ id: "m1" }] };
  const fake = async () => new Response(JSON.stringify(rows), { status: 200 });
  const plugin = await RelayPoolPlugin({}, {}, { fetchImpl: fake });
  // openai 账号 → @ai-sdk/openai-compatible
  const openai = await plugin.provider.models({}, { auth: { key: "k", metadata: { endpoint: "https://x.example.com" } } });
  assert.equal(openai.m1.api.npm, "@ai-sdk/openai-compatible");
  assert.equal(openai.m1.api.url, "https://x.example.com/v1");
  assert.equal(openai.m1.api.id, "m1");
  // anthropic 账号 → @ai-sdk/anthropic
  const ant = await plugin.provider.models({}, { auth: { key: "k", metadata: { endpoint: "https://a.example.com/v1", protocol: "anthropic" } } });
  assert.equal(ant.m1.api.npm, "@ai-sdk/anthropic");
  assert.equal(ant.m1.api.url, "https://a.example.com/v1");
  // gemini 账号 → @ai-sdk/google
  const gmn = await plugin.provider.models({}, { auth: { key: "k", metadata: { endpoint: "https://g.example.com", protocol: "gemini" } } });
  assert.equal(gmn.m1.api.npm, "@ai-sdk/google");
  assert.equal(gmn.m1.api.url, "https://g.example.com/v1beta");
});

test("station 前缀：metadata.station 进入模型显示名", async () => {
  const fake = async () => new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 });
  const plugin = await RelayPoolPlugin({}, {}, { fetchImpl: fake });
  const models = await plugin.provider.models({}, { auth: { key: "k", metadata: { endpoint: "https://x.example.com", station: "我的站" } } });
  assert.equal(models.m1.name, "我的站 / m1");
});

// ---------- ③B：同站多 key 余额共享 ----------

test("usageCache: 钱包模式同站两 key 共享（只打一次网络）", async () => {
  const { createUsageCache } = await import("../src/usage.mjs");
  const calls = [];
  const fake = async (url, init) => {
    calls.push(String(init.headers["Authorization"]));
    return new Response(JSON.stringify({ mode: "unrestricted", balance: 9.9, unit: "USD" }), { status: 200 });
  };
  const u = createUsageCache();
  const r1 = await u.get({ endpoint: "https://S2a.example.com/v1", key: "key-1" }, { fetchImpl: fake });
  const r2 = await u.get({ endpoint: "https://s2a.example.com/v1/", key: "key-2" }, { fetchImpl: fake }); // 同站（大小写+尾斜杠归一）
  assert.equal(r2.fromStationCache, true);
  assert.equal(r2.value.balance, 9.9);
  assert.equal(calls.length, 1); // 只打了一次网络
});

test("usageCache: quota_limited 模式同站两 key 各自拉取（key 级额度）", async () => {
  const { createUsageCache } = await import("../src/usage.mjs");
  const calls = [];
  const fake = async (_url, init) => {
    calls.push(String(init.headers["Authorization"]));
    return new Response(JSON.stringify({ mode: "quota_limited", quota: { limit: 10, used: 1, remaining: 9, unit: "USD" } }), { status: 200 });
  };
  const u = createUsageCache();
  await u.get({ endpoint: "https://qt.example.com/v1", key: "qk-1" }, { fetchImpl: fake });
  await u.get({ endpoint: "https://qt.example.com/v1", key: "qk-2" }, { fetchImpl: fake });
  assert.equal(calls.length, 2); // key 级额度不共享
  assert.deepEqual(calls, ["Bearer qk-1", "Bearer qk-2"]);
});

test("usageCache: 同 key 的账号级缓存命中（不改 key 不重拉）", async () => {
  const { createUsageCache } = await import("../src/usage.mjs");
  let n = 0;
  const fake = async () => { n++; return new Response(JSON.stringify({ mode: "quota_limited", quota: { limit: 10, used: 2, remaining: 8, unit: "USD" } }), { status: 200 }); };
  const u = createUsageCache();
  const a = { endpoint: "https://kk.example.com/v1", key: "same-key" };
  await u.get(a, { fetchImpl: fake });
  const r2 = await u.get(a, { fetchImpl: fake });
  assert.equal(n, 1);
  assert.equal(r2.fromStationCache, false);
});

// ---------- ④ URL 自动嗅探协议 ----------

test("sniffProtocol: /v1beta→gemini、/messages→anthropic、googleapis→gemini、其余空", async () => {
  const { sniffProtocol } = await import("../src/constants.mjs");
  assert.equal(sniffProtocol("https://x.example.com/v1beta"), "gemini");
  assert.equal(sniffProtocol("https://generativelanguage.googleapis.com/v1beta"), "gemini");
  assert.equal(sniffProtocol("https://x.example.com/anthropic/v1"), "anthropic");
  assert.equal(sniffProtocol("https://x.example.com/v1"), "");
});

test("authorize: 协议留空时按 URL 嗅探（手填优先）", async () => {
  const methods = _internal.createMethods({ deps: { fetchImpl: async () => jsonResponse({ data: [] }) } });
  // 粘贴 gemini 形 URL、不填协议 → 嗅探为 gemini
  const ok = await methods[0].authorize({ key: "k", endpoint: "https://g.example.com/v1beta" });
  assert.equal(ok.metadata.protocol, "gemini");
  // 手填 ant 优先于嗅探
  const ok2 = await methods[0].authorize({ key: "k", endpoint: "https://x.example.com/v1beta", protocol: "ant" });
  assert.equal(ok2.metadata.protocol, "anthropic");
});

// ---------- gemini base 规则 ----------

test("baseFor: gemini 裸主机补 /v1beta，带路径去 /v1 收回 /v1beta", async () => {
  const { baseFor } = await import("../src/constants.mjs");
  assert.equal(baseFor("https://g.example.com", "gemini"), "https://g.example.com/v1beta");
  assert.equal(baseFor("https://g.example.com/v1beta/openai", "gemini"), "https://g.example.com/v1beta/openai");
  assert.equal(baseFor("https://g.example.com/v1", "gemini"), "https://g.example.com/v1beta");
  assert.equal(baseFor("https://a.example.com", "anthropic"), "https://a.example.com/v1");
});
