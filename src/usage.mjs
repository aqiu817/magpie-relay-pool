// sub2api 形上游的额度读取：GET /v1/usage（Bearer 账号 key）。
//
// 响应有三种模式（sub2api gateway_handler.go 实锤）：
//   quota_limited + quota.{limit,used,remaining,unit}   — 总额度 key
//   quota_limited + rate_limits[{window,limit,used,remaining,reset_at?}] — 速率窗口
//   unrestricted + balance                              — 钱包余额
//   unrestricted + subscription.{daily/weekly/monthly usage/limit}      — 订阅组
// 解析成 magpie 的 usage 窗口。
//
// 同站多 key 的共享策略（灰宝选的 B 方案）：
//   钱包（balance）/订阅（subscription）模式天然是站级的——同站任一 key 读到的都一样，
//   按 endpoint（站点）共享缓存，同站多账号只打一次网络；
//   quota_limited 的 quota 块是 key 级的——每账号各自拉，不共享。

const UA = "magpie-relay-pool/0.1";

/** 同站共享缓存（B 方案）：按 endpoint 归一化键存 {at, ok, key, shared, value}。 */
export function createUsageCache({ ttlOkMs = 5 * 60_000, ttlErrMs = 30_000 } = {}) {
  const byStation = new Map();
  const fresh = (entry) => Date.now() - entry.at < (entry.ok ? ttlOkMs : ttlErrMs);
  return {
    /**
     * 取账号的额度。
     * 返回 {value, fromStationCache}；fromStationCache=true 表示结果来自同站另一账号的共享读取
     * （钱包/订阅模式天然站级真值；quota_limited 模式按 key 独立，不共享）。
     */
    async get(settings, { fetchImpl = globalThis.fetch } = {}) {
      const stationKey = normalizeStationKey(settings.endpoint);
      const cached = byStation.get(stationKey);
      if (cached && fresh(cached)) {
        // 同站已有新鲜结果：
        //   - 同一 key 的调用 → 直接用（账号级缓存）
        //   - 不同 key 但上次读的是站级模式（钱包/订阅）→ 共享
        //   - 不同 key 且上次是 key 级模式（quota_limited）→ 重新拉该 key 自己的
        if (cached.key === settings.key) return { value: cached.value, fromStationCache: false };
        if (cached.shared) return { value: cached.value, fromStationCache: true };
      }
      try {
        const value = await fetchSub2apiUsage(settings, { fetchImpl });
        const shared = modeOfPayload(value) !== "quota"; // 钱包/订阅是站级真值
        byStation.set(stationKey, { at: Date.now(), ok: true, key: settings.key, shared, value });
        return { value, fromStationCache: false };
      } catch (err) {
        byStation.set(stationKey, { at: Date.now(), ok: false, key: settings.key, shared: false, value: null });
        throw err;
      }
    },
  };
}

/** 站点键：endpoint 去协议大小写与尾斜杠（同 host+port+路径 = 同站）。 */
export function normalizeStationKey(endpoint) {
  return String(endpoint ?? "").trim().toLowerCase().replace(/\/+$/, "");
}

/** 从响应负载判断模式："quota"（key 级）或 "station"（钱包/订阅，站级）。 */
export function modeOfPayload(payload) {
  if (!payload || typeof payload !== "object") return "station";
  if (payload.mode === "quota_limited") {
    // 有 quota 块 → key 级；只有 rate_limits 无 quota 块（纯限速 key）也算 key 级
    return "quota";
  }
  // balance / subscription / 其它 unrestricted 都是站级
  return "station";
}


/** 拉取 sub2api usage（2xx 才返回 JSON；其它状态抛错，由调用方降级为空窗口）。
 *  鉴权头按 Anthropic 惯例双发（x-api-key + Bearer），被拒时退到单 Bearer。 */
export async function fetchSub2apiUsage(settings, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const auth = settings.key ? { Authorization: `Bearer ${settings.key}`, "x-api-key": settings.key } : {};
    let res = await fetchImpl(`${settings.base}/usage`, {
      headers: { Accept: "application/json", "User-Agent": UA, ...auth },
      signal: ctrl.signal,
      redirect: "error",
    });
    if (res.status === 401 && auth["x-api-key"]) {
      // 双头被拒（只认单头的站）：退到单 Bearer 再试一次
      res = await fetchImpl(`${settings.base}/usage`, {
        headers: { Accept: "application/json", "User-Agent": UA, Authorization: `Bearer ${settings.key}` },
        signal: ctrl.signal,
        redirect: "error",
      });
    }
    if (!res.ok) throw Object.assign(new Error(`usage status ${res.status}`), { status: res.status });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function fmtUsd(v) {
  const n = num(v);
  return `$${Math.round(n * 1e6) / 1e6}`;
}

/** 把 sub2api 的响应解析成 magpie 的 usage windows（全部尽力解析，缺的字段跳过）。 */
export function buildUsageWindows(payload) {
  if (!payload || typeof payload !== "object") return [];
  const windows = [];
  const push = (name, display, { aside = false } = {}) => {
    if (display) windows.push({ name, display, aside });
  };

  // ① 总额度（quota_limited 的 quota 块；顶层 remaining/balance 兜底）
  const q = payload.quota;
  if (q && (q.limit != null || q.used != null)) {
    const unit = String(q.unit ?? payload.unit ?? "USD");
    if (unit.toUpperCase() === "USD") {
      push(
        "余额",
        `${fmtUsd(q.remaining)} left of ${fmtUsd(q.limit)} · used ${fmtUsd(q.used)}`,
        { aside: true },
      );
    } else {
      push("余额", `${num(q.remaining)} left of ${num(q.limit)} ${unit} · used ${num(q.used)}`, { aside: true });
    }
  } else if (payload.balance != null) {
    push("余额", fmtUsd(payload.balance), { aside: true });
  }

  // ② 速率窗口（5h / 1d / 7d）
  for (const r of Array.isArray(payload.rate_limits) ? payload.rate_limits : []) {
    if (!r || r.limit == null) continue;
    const pct = num(r.limit) > 0 ? Math.min(100, Math.round((num(r.used) / num(r.limit)) * 100)) : 0;
    const reset = r.reset_at ? ` · resets ${String(r.reset_at).replace("T", " ").slice(0, 16)}` : "";
    push(`${r.window ?? "?"} window`, `${pct}% used (${fmtUsd(r.used)} of ${fmtUsd(r.limit)})${reset}`);
  }

  // ③ 订阅周期（unrestricted 的 subscription 块）
  const s = payload.subscription;
  if (s && typeof s === "object") {
    const cycles = [
      ["day", s.daily_limit_usd, s.daily_usage_usd],
      ["week", s.weekly_limit_usd, s.weekly_usage_usd],
      ["month", s.monthly_limit_usd, s.monthly_usage_usd],
    ];
    for (const [name, limit, used] of cycles) {
      if (limit == null) continue;
      const pct = num(limit) > 0 ? Math.min(100, Math.round((num(used) / num(limit)) * 100)) : 0;
      push(`${name} pace`, `${pct}% used (${fmtUsd(used)} of ${fmtUsd(limit)})`);
    }
    if (s.expires_at) push("plan until", String(s.expires_at).replace("T", " ").slice(0, 16), { aside: true });
  }

  // ④ key 过期
  if (payload.expires_at) {
    const days = payload.days_until_expiry;
    push("key until", `${String(payload.expires_at).replace("T", " ").slice(0, 10)}${Number.isFinite(Number(days)) ? ` (${days}d)` : ""}`, { aside: true });
  }

  return windows;
}
