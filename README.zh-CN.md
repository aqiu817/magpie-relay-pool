# magpie-relay-pool

[English](README.md) | [简体中文](README.zh-CN.md)

把多个中转站收进一个 [magpie](https://usemagpie.ai) 供应商：**每个账号 = 一对 API Key + 端点**（可选 OpenAI / Anthropic / Gemini 三种协议）。模型按账号分别拉取，请求走各自归属的端点。不用再为同一家上游的每条线路建一个供应商条目。

## 为什么

magpie 的原生自定义 provider 是"一个端点 + 多把 key"的形状：多把 key 共用同一个 base URL。想让不同的 key 走不同的端点（同一上游的多条线路、不同域名、不同协议口），原生只有"多建几个 provider"一条路。

这个插件把方向反过来：**一个 provider，多个账号，每个账号自带端点**。

| 原生 provider | Relay Pool 插件 |
| --- | --- |
| 1 端点 × N keys | N 账号 ×（1 key + 1 端点） |
| 模型目录按端点拉一次 | 模型目录按账号各拉各的 |
| 请求轮换 key、共用 URL | 请求按账号路由到各自的 URL |

## 安装

```bash
magpie plugin add D:\path\to\magpie-relay-pool   # 本地目录
# 或发布后：
magpie plugin add github:aqiu817/magpie-relay-pool
```

## 使用

在 magpie 的 Providers 页给 **Relay Pool** 添加账号（或 `magpie plugin login relay-pool`），每次填：

- **API Key** — 该端点的 key；留空表示端点不需要鉴权（本地网关/免费站）
- **端点 Base URL** — 只需填到 `/v1` 之前的内容（如 `https://api.example.com`），插件按协议自动补后缀；粘贴完整端点（`/v1`、`/chat/completions`、`/v1/messages`）也会自动收回 base
- **协议** — `openai`（Chat Completions，默认）/ `anthropic`（Claude Messages）/ `gemini`（Gemini Code Assist）；留空按 URL 嗅探（`/v1beta` 或 googleapis.com → gemini，`/messages` 或 `/anthropic` → anthropic，其余 openai），手填优先
- **站点名（station）** — 可选，同站多 key 填同一个：模型显示名会带站点前缀（如 `站点A / gemini-2.5-pro`），异站各用各的前缀；不填则用备注名
- **备注名** — 可选，显示在账号列表

要几条线路就添加几个账号。每个账号：

- 独立拉取自己的 `/models`（单账号失败不影响其它账号；gemini 站拉 `{base}/models`，只留支持 `generateContent` 的）
- 请求带着自己的 key 发往自己的端点（凭据只发往该账号配置的主机）
- **Anthropic 账号**：模型声明为 `@ai-sdk/anthropic`，Chat 形客户端的请求由 magpie 网关翻译成 Messages；鉴权按第三方惯例双发 `x-api-key` + `Authorization: Bearer`，被拒时自动逐个单头重试（对齐原生 `RetryOneAuth`）
- **Gemini 账号**：模型声明为 `@ai-sdk/google`（Code Assist 协议），网关按 Gemini contents 形转发到 `{base}/models/{id}:streamGenerateContent`；鉴权头 `x-goog-api-key`
- **sub2api 形上游**：自动读 `GET /v1/usage`，三种模式都支持——总额度 key（`quota.limit/used/remaining`）、速率窗口（`rate_limits` 5h/1d/7d）、订阅组（`subscription` 日/周/月）与钱包余额（`balance`），显示在 Usage 卡片；不是 sub2api 形的站自动降级为无卡片。**同站多 key**（`station` 相同）：钱包/订阅模式按站共享缓存（同站多 key 只打一次网络），`quota_limited` 模式按 key 独立（key 级额度）
- 被上游拒绝时按 magpie 的账号路由规则休息/切换，和原生多账号一致

同一模型出现在多个账号里时，任一在服务的账号都能接。

## 工作原理

- `auth` 钩子：`api` 型 method，`prompts` 收集 key + endpoint + protocol + station，存进账号 `metadata`；登录时用 `GET /models` 轻验活（鉴权类拒绝才拦，网络抖动放行；Anthropic 账号的双头被拒会自动试单头）
- `loader`：每账号一个实例。`fetch` 里一律从该账号的 `metadata.endpoint` 重建 URL（丢弃 magpie 给的插件形主机名），凭据永远不会发往别的主机；有 key 补鉴权头（Anthropic 双头惯例 / gemini 单头），无 key 端点摘掉占位鉴权头
- `provider.models`：宿主对每个账号各问一次，插件用该账号的 endpoint+key 拉目录，并按账号协议在条目上平铺声明 `api = { id, url, npm }`（宿主装配 `plugin.Model.NPM/URL` 的约定；`provider.npm` 嵌套写法只对 config 钩子的 models 生效）——npm 决定网关的上游协议：`@ai-sdk/anthropic` → Messages、`@ai-sdk/google` → Code Assist 信封、其余 → Chat Completions；账号级的模型可见性与路由由宿主裁决（`AccountServes`）
- `usage`：读 sub2api 形的 `GET /v1/usage`（Bearer 账号 key），解析成额度窗口；其它形状的站降级为空窗口。同站共享缓存按 station/endpoint 归并（钱包/订阅站级共享，quota key 级独立）

## 开发

```bash
npm test          # node --test test/plugin.test.mjs （41 项：URL 改写 / 账号隔离 / 三协议 / 目录合并 / sub2api usage / 同站共享 / 嗅探）
node devtools/mock-stations.mjs   # 本地四"中转站"mock（:34901 openai+quota（双 key） / :34902 openai / :34903 anthropic+订阅 / :34904 gemini+钱包）
```

真机验证记录（2026-12-12 ~ 12-13，magpie Windows 0.1.6125）：

- 多账号（openai :34901 + anthropic :34903 + gemini :34904）经网关各自路由到各自端口，模型目录逐账号拉取合并
- Anthropic 账号：Chat 客户端请求被网关翻译成 Messages 落到 anthropic 站；Anthropic 客户端直发 `/v1/messages` 原样 relay；mock 站演练"双头拒"时插件自动单头重试成功（mock 站日志 both-auth → 单头 实锤）
- **Gemini 账号**：`/v1beta/models/relay-pool/mock-g:streamGenerateContent` 端到端 200，mock 站收到原生 Gemini 路径（`POST /v1beta/models/mock-g:streamGenerateContent`），candidates 流回客户端正确；条目平铺 `api={id,url,npm}` 是让宿主认 Gemini 协议的关键（`provider.npm` 嵌套不被 models 钩子读取）
- 站点前缀：`station`（回落 `label`）进入模型显示名，真机落库示例 `某站 / claude-opus-5-5`
- 额度卡：quota 模式账号显示"余额 $7.5 left of $10 · 5h window 25% used"，订阅模式账号显示 day/week/month pace + plan until（`magpie quota relay-pool` 输出实锤）；同站共享见上，单测覆盖两模式

## License

Apache-2.0
