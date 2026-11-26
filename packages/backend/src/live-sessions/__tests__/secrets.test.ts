/**
 * SecretResolver / LoopbackGuard / redact / sahai-boot authenticate 单测
 * （AC-21 / D-B / 审查第 3 点）。
 * 不臆造凭证值、不回显、不发起非 loopback 出站请求。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { like } from "drizzle-orm";
import { db, runMigrations } from "../../db/client";
import { settings } from "../../db/schema";
import {
  authenticateViaSahaiBoot,
  credentialPaths,
  getConfigStatus,
  getConfigStatuses,
  isLoopbackUrl,
  kiloBasicAuth,
  LoopbackRejectionError,
  loadConfigs,
  redact,
  redactDetails,
  resolveFromEnv,
  safeGet,
  updateConfig,
} from "../secrets";

const SOURCE = "test-secrets";

beforeAll(() => {
  runMigrations();
});

afterAll(async () => {
  await db
    .delete(settings)
    .where(like(settings.key, `liveSessions.${SOURCE}.%`));
});

describe("redact — Authorization / Bearer / token / cookie / URL userinfo", () => {
  test("过滤各类凭证明文", () => {
    const secret = "supersecretvalue123";
    expect(redact(`Authorization: Bearer ${secret}`)).not.toContain(secret);
    expect(redact(`Bearer ${secret}`)).not.toContain(secret);
    expect(redact(`password=${secret}`)).not.toContain(secret);
    expect(redact(`token: ${secret}`)).not.toContain(secret);
    expect(redact(`{"cookie": "${secret}"}`)).not.toContain(secret);
    expect(redact(`http://user:${secret}@127.0.0.1:9999`)).not.toContain(
      secret,
    );
    expect(redact("普通错误信息")).toContain("普通错误信息");
  });

  test("递归脱敏对象", () => {
    const result = redactDetails({
      message: "Bearer abcdefgh12345678",
      nested: { token: "xyzxyzxyzxyz" },
    }) as Record<string, unknown>;
    expect(JSON.stringify(result)).not.toContain("abcdefgh12345678");
    expect(JSON.stringify(result)).not.toContain("xyzxyzxyzxyz");
  });
});

describe("isLoopbackUrl — 非 loopback 一律拒绝且不出站", () => {
  test("loopback 三种写法通过", () => {
    expect(isLoopbackUrl("http://127.0.0.1:9999")).toBe(true);
    expect(isLoopbackUrl("http://localhost:49382")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8080")).toBe(true);
  });

  test("外网 / 非 HTTP / 空值拒绝", () => {
    expect(isLoopbackUrl("http://example.com:1234")).toBe(false);
    expect(isLoopbackUrl("https://8.8.8.8")).toBe(false);
    expect(isLoopbackUrl("file:///etc/passwd")).toBe(false);
    expect(isLoopbackUrl(null)).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });

  test("safeGet 非 loopback 直接抛错，不发出请求", async () => {
    await expect(
      safeGet("http://example.com:1234/health", null),
    ).rejects.toBeInstanceOf(LoopbackRejectionError);
  });
});

describe("凭证三条回退路径与手工配置", () => {
  test("env 未配置时有显式失败表现", () => {
    const original = process.env.KILO_SERVER_PASSWORD;
    delete process.env.KILO_SERVER_PASSWORD;
    try {
      const result = resolveFromEnv("kilo");
      expect(result.value).toBeNull();
      expect(result.failureMode).toContain("KILO_SERVER_PASSWORD");
    } finally {
      if (original !== undefined) {
        process.env.KILO_SERVER_PASSWORD = original;
      }
    }
  });

  test("credentialPaths 固定三条，各自 available/failureMode", () => {
    const paths = credentialPaths(SOURCE);
    expect(paths.map((item) => item.path)).toEqual([
      "env",
      "sahai-settings",
      "local-settings-json",
    ]);
    for (const item of paths) {
      expect(typeof item.available).toBe("boolean");
      if (!item.available) {
        expect(typeof item.failureMode).toBe("string");
      }
    }
  });

  test("PUT /config 非 loopback → 400 语义的 NON_LOOPBACK_REJECTED", async () => {
    await expect(
      updateConfig({ source: SOURCE, endpoint: "http://example.com:1234" }),
    ).rejects.toMatchObject({ code: "NON_LOOPBACK_REJECTED" });
  });

  test("手工配置只回 configured，绝不回显凭证值；开放 source 立即可读", async () => {
    const secret = "unit-test-manual-secret";
    const response = await updateConfig({
      source: SOURCE,
      endpoint: "http://127.0.0.1:9999",
      password: secret,
      autoReadEnabled: false,
      storeTranscript: false,
      transcriptMode: "memory",
    });
    expect(response.source).toBe(SOURCE);
    expect(response.configured).toBe(true);
    expect(response.credentialSource).toBe("manual");
    expect(Object.keys(response)).not.toContain("password");
    expect(JSON.stringify(response)).not.toContain(secret);

    const status = getConfigStatus(SOURCE);
    expect(status.configured).toBe(true);
    expect(status.loopback).toBe(true);
    expect(status.storeTranscript).toBe(false);
    expect(JSON.stringify(status)).not.toContain(secret);
    expect(JSON.stringify(getConfigStatuses())).not.toContain(secret);
  });

  test("storeTranscript 默认 false，只有显式开启才变 true", async () => {
    const before = getConfigStatus(SOURCE).storeTranscript;
    expect(before).toBe(false);
    await updateConfig({ source: SOURCE, storeTranscript: true });
    expect(getConfigStatus(SOURCE).storeTranscript).toBe(true);
    await updateConfig({ source: SOURCE, storeTranscript: false });
    expect(getConfigStatus(SOURCE).storeTranscript).toBe(false);
  });

  test("loadConfigs() 重新预热后手工凭证仍可用且不可见", async () => {
    await loadConfigs();
    expect(getConfigStatus(SOURCE).configured).toBe(true);
    expect(getConfigStatus(SOURCE).credentialSource).toBe("manual");
  });
});

describe("sahai 自身启动方式 authenticate()（实现期验收）", () => {
  test("无可用凭证 → auth_required + 引导 PUT /config，绝不静默", async () => {
    const result = await authenticateViaSahaiBoot("workbuddy");
    expect(result.state).toBe("auth_required");
    expect(result.reason).toContain("需凭证");
  });

  test("Kilo 未跑 401→200 时不会写成 ok", async () => {
    const result = await authenticateViaSahaiBoot("kilo");
    expect(result.state).not.toBe("ok");
    expect(["auth_required", "unknown"]).toContain(result.state);
  });

  test("Basic 头使用 username||kilo 默认值", () => {
    expect(kiloBasicAuth("pw")).toBe(
      `Basic ${Buffer.from("kilo:pw", "utf8").toString("base64")}`,
    );
    expect(kiloBasicAuth("pw", "admin")).toBe(
      `Basic ${Buffer.from("admin:pw", "utf8").toString("base64")}`,
    );
  });
});
