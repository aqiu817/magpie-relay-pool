// 账号设置解析：一个 magpie 账号 → 用哪个端点、哪份凭据、说哪个协议。
//
// 每个账号独立携带 endpoint + key + protocol，这是本插件的核心：
// auth.methods 存进来时把 endpoint/protocol 写进 metadata，请求与拉目录时按账号读出。

import { METADATA_ENDPOINT, METADATA_PROTOCOL, METADATA_STATION, baseFor, normalizeEndpoint, normalizeProtocol } from "./constants.mjs";

/**
 * 解析一个账号的最终设置。
 * endpoint 优先级：auth.metadata.endpoint > options.defaultEndpoint > ""。
 * protocol：auth.metadata.protocol > options.defaultProtocol > "openai"。
 * station：显示前缀（模型显示名用），auth.metadata.station > label > ""。
 */
export function resolveAccountSettings(auth, options = {}) {
  const metadata = auth?.metadata ?? {};
  const raw = metadata[METADATA_ENDPOINT] ?? options.defaultEndpoint ?? "";
  const endpoint = normalizeEndpoint(raw);
  const protocol = normalizeProtocol(metadata[METADATA_PROTOCOL] ?? options.defaultProtocol);
  const station = String(metadata[METADATA_STATION] ?? "").trim() || String(metadata.label ?? "").trim();
  return { endpoint, base: baseFor(endpoint, protocol), key: String(auth?.key ?? "").trim(), label: station, protocol };
}

/** 稳定账号 id：同 key + 同端点重登 = 替换而不是新增。 */
export function accountIdFor({ key = "", endpoint = "" } = {}) {
  return `relay:${sha16(String(key))}@${sha16(normalizeEndpoint(endpoint))}`;
}

function sha16(s) {
  // 简单稳定 hash（非加密用途，仅用于账号 id 去重）。
  // FNV-1a 32bit ×2 拼接，避免引入 node:crypto 的同步开销也保持跨进程稳定。
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 16);
}
