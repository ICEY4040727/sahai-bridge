/**
 * SecretResolver / LoopbackGuard / redact（AC-21 + 审查第 3 点 + D-B）。
 *
 * 凭证铁律：
 * - `autoReadEnabled` 默认 false，必须用户显式开启；「自动读取」属待验证，
 *   绝非「无需额外配置即可工作」（sahai 独立启动不继承探针 shell 的 env）。
 * - 三条回退路径（env → sahai settings 表 → 可选只读本机 settings.json）
 *   各自有显式失败表现，401 不静默、不自动重试、不泄漏。
 * - 手工 `PUT /config` 写入的凭证始终可用（它是用户显式动作，不受 autoRead 门控），
 *   只回 `configured:boolean` 与 `credentialSource` 类型，绝不回显值。
 * - 出站强制 `isLoopbackUrl()`，非 loopback → NON_LOOPBACK_REJECTED 且不出站。
 * - WorkBuddy = Bearer；Kilo = Basic base64(username||"kilo":password)。
 */
import { existsSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type {
  AuthResult,
  ResolvedConfig,
} from "./adapters/types.js";
import type {
  ConfigStatus,
  ConfigUpdateResponse,
  CredentialSource,
  UpdateConfigInput,
} from "../../../shared/index.js";
import {
  AUTO_READ_CREDENTIAL_DEFAULT,
  CONFIG_FIELDS,
  KILO_DEFAULT_USERNAME,
  STORE_TRANSCRIPT_DEFAULT,
  TRANSCRIPT_MODE_DEFAULT,
  WB_DEFAULT_ENDPOINT,
  WB_SETTINGS_JSON,
  WB_HTTP_ENDPOINTS,
  settingKey,
} from "./config";
import { db } from "../db/client";
import { settings } from "../db/schema";

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class LoopbackRejectionError extends Error {
  readonly code = "NON_LOOPBACK_REJECTED" as const;

  constructor(rawUrl: string) {
    super(`非 loopback 地址被拒绝，已阻止出站请求：${redact(rawUrl)}`);
    this.name = "LoopbackRejectionError";
  }
}

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/** 过滤 Authorization / Bearer / Basic / token / cookie / URL userinfo 中的凭证值 */
export function redact(input: string): string {
  let out = input;
  out = out.replace(
    /(Authorization\s*[:=]\s*)(Bearer|Basic)\s+[^\s"',;]+/gi,
    "$1$2 [REDACTED]",
  );
  out = out.replace(
    /(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}/g,
    "$1 [REDACTED]",
  );
  out = out.replace(
    /((?:token|password|passwd|secret|cookie|api[_-]?key|authorization)\s*[:=]\s*)([^\s"',;&]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/(\/\/[^/@\s:]+):([^@\s/]+)@/g, "$1:[REDACTED]@");
  out = out.replace(/("(?:token|password|secret|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"');
  return out;
}

/** 敏感键名：即使值本身不含 Authorization 前缀也一律脱敏 */
const SENSITIVE_KEY =
  /^(?:token|password|passwd|secret|cookie|api[_-]?key|authorization|credential|credentials)$/i;

/** 递归脱敏对象，用于错误详情 / 日志 */
export function redactDetails(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDetails);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redactDetails(item);
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Loopback 守卫
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "0:0:0:0:0:0:0:1",
]);

export function isLoopbackUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

/** 非 loopback 抛错且绝不发请求 */
export function assertLoopback(raw: string | null | undefined): void {
  if (!isLoopbackUrl(raw)) {
    throw new LoopbackRejectionError(raw ?? "(empty)");
  }
}

// ---------------------------------------------------------------------------
// 只读 GET（供 authenticate / health / 确认观测复用）
// ---------------------------------------------------------------------------

export interface SafeGetResult {
  status: number;
  body: unknown;
  ok: boolean;
  error: string | null;
}

/**
 * 带 loopback 守卫与超时的只读 GET。绝不发写请求。
 * `authorization` 只在本函数内使用，不写日志、不进返回值。
 */
export async function safeGet(
  rawUrl: string,
  authorization: string | null,
  timeoutMs = 1500,
): Promise<SafeGetResult> {
  assertLoopback(rawUrl);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (authorization) headers.Authorization = authorization;
    const response = await fetch(rawUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return {
      status: response.status,
      body,
      ok: response.ok,
      error: null,
    };
  } catch (error) {
    return {
      status: 0,
      body: null,
      ok: false,
      error: redact(error instanceof Error ? error.message : String(error)),
    };
  }
}

// ---------------------------------------------------------------------------
// 鉴权头构造
// ---------------------------------------------------------------------------

export function bearerAuth(password: string): string {
  return `Bearer ${password}`;
}

/** D-B：Basic base64(username||"kilo":password)，区别于 WorkBuddy Bearer */
export function kiloBasicAuth(
  password: string,
  username?: string | null,
): string {
  const user = username && username.length > 0 ? username : KILO_DEFAULT_USERNAME;
  const encoded = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  return `Basic ${encoded}`;
}

// ---------------------------------------------------------------------------
// settings 表读写（键不在 SETTING_KEYS 白名单 → GET /v1/settings 不回显）
// ---------------------------------------------------------------------------

async function readSetting(key: string): Promise<string | null> {
  const rows = await db.select().from(settings).where(eq(settings.key, key));
  return rows.length > 0 ? rows[0].value : null;
}

async function writeSetting(key: string, value: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .insert(settings)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, updatedAt: now },
    });
}

// ---------------------------------------------------------------------------
// 三条凭证回退路径（各自失败表现显式、不静默）
// ---------------------------------------------------------------------------

export interface PathResolution {
  value: string | null;
  failureMode: string | null;
}

function credentialEnvName(source: string): string {
  if (source === "workbuddy") return "CODEBUDDY_GATEWAY_PASSWORD";
  if (source === "kilo") return "KILO_SERVER_PASSWORD";
  // 开放 source：统一中性环境变量前缀，绝不指向具体本机凭据文件
  return `SAHAI_${source.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PASSWORD`;
}

/** ① sahai 进程 env（探针 shell SET 不代表产品内可用） */
export function resolveFromEnv(source: string): PathResolution {
  const name = credentialEnvName(source);
  const value = process.env[name];
  if (value && value.length > 0) {
    return { value, failureMode: null };
  }
  return {
    value: null,
    failureMode: `${name} UNSET（sahai 独立启动未必继承探针 shell 环境）`,
  };
}

/** ② sahai settings 表（PUT /config 手工写入） */
export async function resolveFromSahaiSettings(
  source: string,
): Promise<PathResolution> {
  const value = await readSetting(settingKey(source, CONFIG_FIELDS.password));
  if (value && value.length > 0) {
    return { value, failureMode: null };
  }
  return {
    value: null,
    failureMode: "settings 表未配置手工凭证（可通过 PUT /v1/external-sessions/config 写入）",
  };
}

export function resolveFromLocalSettingsJson(source: string): PathResolution {
  if (source === "workbuddy") {
    try {
      if (!existsSync(WB_SETTINGS_JSON)) {
        return { value: null, failureMode: "本机 settings.json 不存在或不可读（只读）" };
      }
      const text = readFileSync(WB_SETTINGS_JSON, "utf8");
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const gateway = parsed.gateway as Record<string, unknown> | undefined;
      const password = gateway?.password;
      if (typeof password === "string" && password.length > 0) {
        return { value: password, failureMode: null };
      }
      return {
        value: null,
        failureMode: "本机 settings.json 无 gateway 键（当前实测）",
      };
    } catch (error) {
      return {
        value: null,
        failureMode: `本机 settings.json 解析失败：${redact(error instanceof Error ? error.message : String(error))}`,
      };
    }
  }
  return {
    value: null,
    failureMode: "未定位到只读本机 Kilo 配置（不臆造路径，可用 PUT /config 手工配置）",
  };
}

export interface CredentialPathStatus {
  path: "env" | "sahai-settings" | "local-settings-json";
  available: boolean;
  failureMode: string | null;
}

/** 诊断面板：三条路径各自状态，绝不返回凭证值 */
export function credentialPaths(source: string): CredentialPathStatus[] {
  const env = resolveFromEnv(source);
  const cached = getCachedConfig(source);
  const manualAvailable = cached.password !== null && cached.credentialSource === "manual";
  const local = resolveFromLocalSettingsJson(source);
  return [
    {
      path: "env",
      available: env.value !== null,
      failureMode: env.failureMode,
    },
    {
      path: "sahai-settings",
      available: manualAvailable,
      failureMode: manualAvailable
        ? null
        : "settings 表未配置手工凭证（PUT /config 可写入，仅回 configured）",
    },
    {
      path: "local-settings-json",
      available: local.value !== null,
      failureMode: local.failureMode,
    },
  ];
}

// ---------------------------------------------------------------------------
// 配置缓存（同步读取供适配器使用；DB 为持久化来源）
// ---------------------------------------------------------------------------

import { isMockSourceEnabled } from "./config";

const configCache = new Map<string, ResolvedConfig>();
/** 默认预热集合仅用于开箱即用的凭证源；新适配器由 registerConfiguredSource 动态加入 */
const MANAGED_SOURCES = ["kilo", "workbuddy"] as const;
const configuredSources = new Set<string>();

/** 注册表 / 路由在注册适配器时调用，解除固定三源预热耦合 */
export function registerConfiguredSource(source: string): void {
  configuredSources.add(source);
}

export function listConfiguredSources(): string[] {
  const all = new Set<string>([
    ...MANAGED_SOURCES,
    ...configuredSources,
    ...configCache.keys(),
  ]);
  if (isMockSourceEnabled()) all.add("mock");
  return Array.from(all);
}

function defaultConfig(source: string): ResolvedConfig {
  return {
    source,
    endpoint: source === "workbuddy" ? WB_DEFAULT_ENDPOINT : null,
    password: null,
    username: source === "kilo" ? KILO_DEFAULT_USERNAME : null,
    autoReadEnabled: AUTO_READ_CREDENTIAL_DEFAULT,
    credentialSource: "none",
    storeTranscript: STORE_TRANSCRIPT_DEFAULT,
    transcriptMode: TRANSCRIPT_MODE_DEFAULT,
  };
}

/** 同步读取缓存配置（未预热时返回默认值，绝不返回凭证明文给前端） */
export function getCachedConfig(source: string): ResolvedConfig {
  return configCache.get(source) ?? defaultConfig(source);
}

function parseBoolean(value: string | null, fallback: boolean): boolean {
  if (value === null) return fallback;
  return value === "true" || value === "1";
}

/** 预热：从 settings 表载入配置到内存缓存（含运行时新增的开放 source） */
export async function loadConfigs(): Promise<void> {
  for (const source of listConfiguredSources()) {
    await loadConfigIntoCache(source);
  }
}

/**
 * 单源预热。`source` 是开放字符串（AC-15），运行时注册的新适配器手工配置后
 * 也必须能被 `getConfigStatus()` / `resolveSecret()` 读到，不能只预热固定三源。
 */
async function loadConfigIntoCache(source: string): Promise<void> {
  const base = defaultConfig(source);
  const password = await readSetting(settingKey(source, CONFIG_FIELDS.password));
  const username = await readSetting(settingKey(source, CONFIG_FIELDS.username));
  const endpoint = await readSetting(settingKey(source, CONFIG_FIELDS.endpoint));
  const autoRead = await readSetting(
    settingKey(source, CONFIG_FIELDS.autoReadEnabled),
  );
  const storeTranscript = await readSetting(
    settingKey(source, CONFIG_FIELDS.storeTranscript),
  );
  const transcriptMode = await readSetting(
    settingKey(source, CONFIG_FIELDS.transcriptMode),
  );
  configCache.set(source, {
    source,
    endpoint: endpoint ?? base.endpoint,
    password: password && password.length > 0 ? password : null,
    username: username ?? base.username,
    autoReadEnabled: parseBoolean(autoRead, AUTO_READ_CREDENTIAL_DEFAULT),
    credentialSource: password && password.length > 0 ? "manual" : "none",
    storeTranscript: parseBoolean(storeTranscript, STORE_TRANSCRIPT_DEFAULT),
    transcriptMode:
      transcriptMode === "off" || transcriptMode === "memory" || transcriptMode === "persist"
        ? transcriptMode
        : TRANSCRIPT_MODE_DEFAULT,
  });
}

/**
 * 解析某源当前可用凭证。
 * - 手工配置（settings 表）始终可用：它是用户显式动作，不受 autoRead 门控（D-B）。
 * - env / 本机 settings.json 只在 `autoReadEnabled=true` 时自动读取（AC-21）。
 */
export function resolveSecret(source: string): ResolvedConfig {
  const cached = getCachedConfig(source);
  if (cached.password) return cached;
  if (!cached.autoReadEnabled) return cached;
  const env = resolveFromEnv(source);
  if (env.value) {
    return { ...cached, password: env.value, credentialSource: "auto-read" };
  }
  const local = resolveFromLocalSettingsJson(source);
  if (local.value) {
    return { ...cached, password: local.value, credentialSource: "auto-read" };
  }
  return cached;
}

export function isConfigured(source: string): boolean {
  return resolveSecret(source).password !== null;
}

/** GET /config：只回显状态，绝不回显凭证值 */
export function getConfigStatus(source: string): ConfigStatus {
  const config = getCachedConfig(source);
  const resolved = resolveSecret(source);
  return {
    source,
    configured: resolved.password !== null,
    autoReadEnabled: config.autoReadEnabled,
    credentialSource: resolved.credentialSource,
    endpoint: config.endpoint,
    loopback: isLoopbackUrl(config.endpoint),
    storeTranscript: config.storeTranscript,
  };
}

export function getConfigStatuses(): ConfigStatus[] {
  return listConfiguredSources().map(getConfigStatus);
}

/** PUT /config：写 settings 表白名单外键；只回 configured 类型字段 */
export async function updateConfig(
  input: UpdateConfigInput,
): Promise<ConfigUpdateResponse> {
  const source = input.source;
  if (input.endpoint !== undefined) {
    // 非 loopback 直接拒绝，且不出站
    assertLoopback(input.endpoint);
    await writeSetting(settingKey(source, CONFIG_FIELDS.endpoint), input.endpoint);
  }
  if (input.password !== undefined && input.password.length > 0) {
    await writeSetting(settingKey(source, CONFIG_FIELDS.password), input.password);
  }
  if (input.username !== undefined) {
    await writeSetting(settingKey(source, CONFIG_FIELDS.username), input.username);
  }
  if (input.autoReadEnabled !== undefined) {
    await writeSetting(
      settingKey(source, CONFIG_FIELDS.autoReadEnabled),
      String(input.autoReadEnabled),
    );
  }
  if (input.storeTranscript !== undefined) {
    await writeSetting(
      settingKey(source, CONFIG_FIELDS.storeTranscript),
      String(input.storeTranscript),
    );
  }
  if (input.transcriptMode !== undefined) {
    await writeSetting(
      settingKey(source, CONFIG_FIELDS.transcriptMode),
      input.transcriptMode,
    );
  }
  // 开放 source：手工配置的新源也必须立刻进缓存（AC-15）
  await loadConfigIntoCache(source);
  const status = getConfigStatus(source);
  return {
    source,
    configured: status.configured,
    autoReadEnabled: status.autoReadEnabled,
    credentialSource: status.credentialSource,
    storeTranscript: status.storeTranscript,
  };
}

// ---------------------------------------------------------------------------
// 实现期验收：用 sahai 自身启动方式跑一次 authenticate()
// ---------------------------------------------------------------------------

/**
 * 在 sahai 自身进程里执行只读 `GET /api/v1/status`。
 *
 * 探针 shell 里 `CODEBUDDY_GATEWAY_PASSWORD` SET 不能证明产品内可用：
 * 本函数运行在 `bun run start` / backend dev 启动的 sahai 进程内，
 * 若返回 401 → controlAuthState=auth_required + UI「需凭证」+ 引导 PUT /config，
 * 绝不静默空列表。
 */
export async function authenticateViaSahaiBoot(
  source: string,
): Promise<AuthResult> {
  const now = new Date().toISOString();
  const config = resolveSecret(source);
  if (source !== "workbuddy") {
    // Kilo 侧的 401→200 由 KiloProtectedHttp.authProbe401To200() 完成（D-B）
    return {
      state: config.password ? "unknown" : "auth_required",
      reason: config.password
        ? "Kilo 受保护通道需经 POST /probe 触发 401→200 验收"
        : "Kilo 未配置凭证（KILO_SERVER_PASSWORD UNSET / settings 表未配置）",
      probedAt: now,
    };
  }
  const endpoint = config.endpoint ?? WB_DEFAULT_ENDPOINT;
  if (!config.password) {
    const paths = credentialPaths(source);
    const failures = paths.map((p) => `${p.path}: ${p.failureMode ?? "available"}`).join(" | ");
    return {
      state: "auth_required",
      reason: `需凭证：${failures}`,
      probedAt: now,
    };
  }
  const url = `${endpoint.replace(/\/$/, "")}${WB_HTTP_ENDPOINTS.status}`;
  const result = await safeGet(url, bearerAuth(config.password));
  if (result.status === 401) {
    return {
      state: "auth_required",
      reason: "AUTH_REQUIRED：凭证无效或缺失，请通过 PUT /v1/external-sessions/config 手工配置",
      probedAt: now,
    };
  }
  if (result.status === 200) {
    return { state: "ok", reason: null, probedAt: now };
  }
  return {
    state: "unreachable",
    reason: `控制链路不可达：${result.error ?? `HTTP ${result.status}`}`,
    probedAt: now,
  };
}

/** 供适配器使用的当前凭证头（无凭证返回 null） */
export function currentAuthorizationHeader(source: string): string | null {
  const config = resolveSecret(source);
  if (!config.password) return null;
  return source === "kilo"
    ? kiloBasicAuth(config.password, config.username)
    : bearerAuth(config.password);
}
