/**
 * KiloProtectedHttp 单测（D-B）。
 *
 * 用**本地 fake loopback server** 验收 401→200 与端点映射；全程只发 GET，
 * 不向任何真实 Kilo / 宿主会话发写请求，也不启动外部进程。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KiloProtectedHttp } from "../adapters/kilo";
import type { ResolvedConfig } from "../adapters/types";
import { kiloBasicAuth, redact } from "../secrets";

const PASSWORD = "unit-test-only-secret";
const USERNAME = "kilo";
const EXPECTED_AUTH = kiloBasicAuth(PASSWORD, USERNAME);

interface FakeServerState {
  requests: string[];
  anonymous: number;
  authenticated: number;
}

const state: FakeServerState = {
  requests: [],
  anonymous: 0,
  authenticated: 0,
};

let server: ReturnType<typeof Bun.serve> | null = null;
let endpoint = "";

function config(patch: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    source: "kilo",
    endpoint,
    password: PASSWORD,
    username: USERNAME,
    autoReadEnabled: false,
    credentialSource: "manual",
    storeTranscript: false,
    transcriptMode: "memory",
    ...patch,
  };
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request: Request): Response {
      const url = new URL(request.url);
      state.requests.push(`${request.method} ${url.pathname}`);
      const auth = request.headers.get("authorization");
      if (auth !== EXPECTED_AUTH) {
        state.anonymous += 1;
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      state.authenticated += 1;
      if (url.pathname === "/global/health") {
        return Response.json({ status: "ok" });
      }
      if (url.pathname === "/session") {
        return Response.json([{ id: "ses_1" }]);
      }
      if (url.pathname === "/session/status") {
        return Response.json({ "ses_1": { type: "idle" } });
      }
      if (url.pathname === "/session/s1/message") {
        return Response.json({ messages: [] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  endpoint = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  server = null;
});

describe("KiloProtectedHttp — 无凭证 / 非 loopback 明确降级", () => {
  test("未配置凭证 → auth_required，不发任何请求，绝不静默空列表", async () => {
    const before = state.requests.length;
    const http = new KiloProtectedHttp(config({ password: null }));
    const result = await http.authProbe401To200();
    expect(result.controlAuthState).toBe("auth_required");
    expect(result.controlDegradeReason).toContain("需凭证");
    expect(http.isVerified).toBe(false);
    expect(http.probeStatus).toBe("auth_required");
    expect(state.requests.length).toBe(before);
  });

  test("非 loopback endpoint → 拒绝出站（NON_LOOPBACK_REJECTED）", async () => {
    const before = state.requests.length;
    const http = new KiloProtectedHttp(
      config({ endpoint: "http://example.com:1234" }),
    );
    const result = await http.authProbe401To200();
    expect(result.controlAuthState).toBe("auth_required");
    expect(result.controlDegradeReason).toContain("NON_LOOPBACK_REJECTED");
    expect(http.isVerified).toBe(false);
    expect(state.requests.length).toBe(before);
  });
});

describe("KiloProtectedHttp — 401→200 只读验收（fake server）", () => {
  test("匿名 401 → 带 Basic 凭证 200，能力位才可升级", async () => {
    state.requests.length = 0;
    state.anonymous = 0;
    state.authenticated = 0;
    const http = new KiloProtectedHttp(config());
    const result = await http.authProbe401To200();
    expect(state.anonymous).toBeGreaterThanOrEqual(1);
    expect(state.authenticated).toBeGreaterThanOrEqual(1);
    expect(result.controlAuthState).toBe("ok");
    expect(result.controlDegradeReason).toBeNull();
    expect(http.isVerified).toBe(true);
    expect(http.probeStatus).toBe("200");
    expect(http.effectivePrefix).toBe("");
    // 首个候选前缀即命中，不应再尝试 /api
    expect(state.requests.some((item) => item.includes("/api/"))).toBe(false);
  });

  test("只发 GET：listSessions / sessionStatus / getMessages 均 200", async () => {
    const http = new KiloProtectedHttp(config());
    await http.authProbe401To200();
    const list = await http.listSessions();
    const status = await http.sessionStatus();
    const messages = await http.getMessages("s1");
    expect(list.status).toBe(200);
    expect(status.status).toBe(200);
    expect(messages.status).toBe(200);
    expect(state.requests.every((item) => item.startsWith("GET "))).toBe(true);
  });

  test("Basic = base64(username||kilo:password)，凭证被 redact 过滤", () => {
    expect(EXPECTED_AUTH).toBe(
      `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`, "utf8").toString("base64")}`,
    );
    expect(kiloBasicAuth(PASSWORD)).toBe(EXPECTED_AUTH);
    expect(kiloBasicAuth(PASSWORD, "custom")).toBe(
      `Basic ${Buffer.from(`custom:${PASSWORD}`, "utf8").toString("base64")}`,
    );
    expect(redact(`Authorization: ${EXPECTED_AUTH}`)).not.toContain(
      EXPECTED_AUTH.split(" ")[1],
    );
    expect(redact(`token=${PASSWORD}`)).not.toContain(PASSWORD);
  });
});
