// 本地 mock 中转站：四个端口各扮演一个"中转站"。
//   127.0.0.1:34901 → openai 协议，quota 模式额度，模型 mock-a / shared
//   127.0.0.1:34902 → openai 协议，无额度端点，模型 mock-b / shared
//   127.0.0.1:34903 → anthropic 协议（/v1/messages），订阅模式额度，模型 mock-c / shared
//   127.0.0.1:34904 → gemini 协议（/v1beta/...:streamGenerateContent），钱包余额，模型 mock-g / shared
// 鉴权：Bearer/x-api-key/x-goog-api-key mock-key-A/B/C/G（无 key 或错 key 返回 401 invalid api key）。
// anthropic 站演练双头拒单头收：x-api-key+Authorization 同发时 401（模拟只认单头的站）。
// 34901 额外挂一个第二 key（mock-key-A2）：演练同站双 key 的余额共享（B 方案）。

import http from "node:http";

const STATIONS = [
  {
    port: 34901, keys: ["mock-key-A", "mock-key-A2"], protocol: "openai", tag: "A",
    models: ["mock-a", "shared"],
    usage: {
      mode: "quota_limited", isValid: true,
      quota: { limit: 10, used: 2.5, remaining: 7.5, unit: "USD" },
      remaining: 7.5, unit: "USD",
      rate_limits: [{ window: "5h", limit: 2, used: 0.5, remaining: 1.5, reset_at: new Date(Date.now() + 3 * 3600e3).toISOString() }],
    },
  },
  { port: 34902, keys: ["mock-key-B"], protocol: "openai", tag: "B", models: ["mock-b", "shared"], usage: null },
  {
    port: 34903, keys: ["mock-key-C"], protocol: "anthropic", tag: "C",
    models: ["mock-c", "shared"],
    usage: {
      mode: "unrestricted", isValid: true, planName: "订阅组",
      subscription: {
        daily_usage_usd: 1.2, weekly_usage_usd: 6, monthly_usage_usd: 20,
        daily_limit_usd: 5, weekly_limit_usd: 20, monthly_limit_usd: 80,
        expires_at: new Date(Date.now() + 20 * 86400e3).toISOString(),
      },
    },
  },
  {
    port: 34904, keys: ["mock-key-G"], protocol: "gemini", tag: "G",
    models: ["mock-g", "shared"],
    usage: { mode: "unrestricted", isValid: true, balance: 4.2, unit: "USD" },
  },
];

function keyOf(st, req) {
  const auth = String(req.headers.authorization ?? "");
  const bearer = auth.replace(/^Bearer\s+/i, "").trim();
  return bearer || String(req.headers["x-api-key"] ?? "") || String(req.headers["x-goog-api-key"] ?? "");
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

for (const st of STATIONS) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${st.port}`);
    const key = keyOf(st, req);
    const both = Boolean(req.headers.authorization && req.headers["x-api-key"]);

    const json = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    console.log(`[station-${st.tag}] ${req.method} ${url.pathname}${both ? " (both-auth)" : ""}`);

    // anthropic 站演练"双头被拒"：收到双头时 401，逼插件走单头重试
    if (st.protocol === "anthropic" && both && st.keys.includes(key)) {
      return json(401, { error: { message: "鉴权 header，x-api-key 和 Authorization 不可以同时存在" } });
    }

    if (!st.keys.includes(key)) {
      return json(401, { error: { message: "invalid api key" } });
    }

    if ((url.pathname === "/v1/models" || url.pathname === "/models") && !st.protocol.startsWith("gemini")) {
      return json(200, { object: "list", data: st.models.map((id) => ({ id, object: "model" })) });
    }
    if (st.protocol === "gemini" && url.pathname.replace(/\/$/, "") === "/v1beta/models") {
      return json(200, { models: st.models.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })) });
    }

    if (url.pathname === "/v1/usage" || url.pathname === "/usage") {
      if (!st.usage) return json(404, { error: { message: "no usage endpoint on this station" } });
      return json(200, st.usage);
    }

    if (url.pathname.endsWith("/chat/completions")) {
      const rawBody = await readBody(req);
      const body = JSON.parse(rawBody || "{}");
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const id = `mock-${st.tag}-${Date.now()}`;
        const chunk = (delta, finish) =>
          `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: body.model ?? "unknown", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`;
        res.write(chunk({ role: "assistant" }));
        res.write(chunk({ content: `hello from station ${st.tag} (port ${st.port}), model=${body.model}` }));
        res.write(chunk({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      return json(200, {
        id: `mock-${st.tag}-${Date.now()}`,
        object: "chat.completion",
        model: body.model ?? "unknown",
        choices: [{ index: 0, message: { role: "assistant", content: `hello from station ${st.tag} (port ${st.port}), model=${body.model}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 8, total_tokens: 9 },
      });
    }

    if (url.pathname.endsWith("/messages")) {
      // Anthropic Messages 形状（SSE）
      const body = JSON.parse((await readBody(req)) || "{}");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = `msg_${st.tag}_${Date.now()}`;
      const evt = (name, obj) => `event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`;
      res.write(evt("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: body.model ?? "unknown", usage: { input_tokens: 1, output_tokens: 1 } } }));
      res.write(evt("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      res.write(evt("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `bonjour from anthropic station ${st.tag} (port ${st.port}), model=${body.model}` } }));
      res.write(evt("content_block_stop", { type: "content_block_stop", index: 0 }));
      res.write(evt("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } }));
      res.write(evt("message_stop", { type: "message_stop" }));
      res.end();
      return;
    }

    if (st.protocol === "gemini" && url.pathname.includes(":streamGenerateContent")) {
      // Gemini streamGenerateContent 形状（SSE）：/v1beta/models/{id}:streamGenerateContent?alt=sse
      const body = JSON.parse((await readBody(req)) || "{}");
      const model = decodeURIComponent(url.pathname.split("/models/")[1] || "").replace(/:streamGenerateContent.*$/i, "");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
      res.write(chunk({ candidates: [{ content: { parts: [{ text: `hallo from gemini station ${st.tag} (port ${st.port}), model=${model}` }], role: "model" }, index: 0 }] }));
      res.write(chunk({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 12, totalTokenCount: 13 } }));
      res.end();
      return;
    }

    if (st.protocol === "gemini" && /\/models\/[^/]+$/.test(url.pathname) && req.method === "POST") {
      // Gemini 非流式 generateContent
      const model = decodeURIComponent(url.pathname.split("/models/")[1] || "");
      const body = JSON.parse((await readBody(req)) || "{}");
      return json(200, {
        candidates: [{ content: { parts: [{ text: `hallo from gemini station ${st.tag} (port ${st.port}), model=${model}` }], role: "model" }, index: 0, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 8, totalTokenCount: 9 },
      });
    }

    json(404, { error: { message: `no route: ${url.pathname}` } });
  });
  server.listen(st.port, "127.0.0.1", () => console.log(`[station-${st.tag}] listening on :${st.port} (${st.protocol})`));
}
