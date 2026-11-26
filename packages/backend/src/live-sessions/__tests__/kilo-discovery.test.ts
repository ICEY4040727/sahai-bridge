/**
 * kilo-discovery 单测（AUTO-TAKEOVER 特性）。
 * 仅测试纯函数 parseNetstat / isLoopbackHost；涉及 netstat / tasklist / 原生 helper
 * 的 discoverKiloServes 与 adoptRunningKiloServes 为系统级集成，留待 QA 实弹。
 */
import { describe, expect, test } from "bun:test";
import { isLoopbackHost, parseNetstat } from "../kilo-discovery";

const SAMPLE_NETSTAT = [
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State",
  "  TCP    127.0.0.1:5576        0.0.0.0:0              LISTENING       64076",
  "  TCP    127.0.0.1:5577        0.0.0.0:0              LISTENING       43210",
  "  TCP    [::1]:4096            [::]:0                 LISTENING       72952",
  "  TCP    10.0.0.5:5000         0.0.0.0:0              LISTENING       1234",
  "  TCP    127.0.0.1:12345       127.0.0.1:54321       ESTABLISHED     9999",
  "  UDP    127.0.0.1:5353        *:*                                     2222",
  "",
].join("\n");

describe("parseNetstat", () => {
  test("仅保留 LISTENING 的 TCP 行，正确解析地址/端口/pid", () => {
    const rows = parseNetstat(SAMPLE_NETSTAT);
    // 4 条 LISTENING 的 TCP（含 1 条非 loopback 10.0.0.5:5000）；UDP 与 ESTABLISHED 被排除
    expect(rows).toHaveLength(4);

    const byPid = Object.fromEntries(rows.map((r) => [r.pid, r]));

    // Kilo serve（IPv4 + IPv6）
    expect(byPid[64076]).toEqual({
      localAddress: "127.0.0.1",
      localPort: 5576,
      pid: 64076,
    });
    expect(byPid[72952]).toEqual({
      localAddress: "::1",
      localPort: 4096,
      pid: 72952,
    });

    // 非 Kilo 的 loopback 监听（WorkBuddy 网关等）同样被解析
    expect(byPid[43210]).toEqual({
      localAddress: "127.0.0.1",
      localPort: 5577,
      pid: 43210,
    });

    // 非 loopback 监听也应被解析（loopback 过滤是 discoverKiloServes 的职责，不在此层）
    expect(byPid[1234]).toEqual({
      localAddress: "10.0.0.5",
      localPort: 5000,
      pid: 1234,
    });
  });

  test("排除 ESTABLISHED 与 UDP 行", () => {
    const rows = parseNetstat(SAMPLE_NETSTAT);
    const pids = rows.map((r) => r.pid);
    expect(pids).not.toContain(9999); // ESTABLISHED
    expect(pids).not.toContain(2222); // UDP
  });

  test("空输入 / 无 TCP 行 → 空数组", () => {
    expect(parseNetstat("")).toEqual([]);
    expect(parseNetstat("foo bar baz\nnothing here")).toEqual([]);
  });

  test("字段不足的行被安全跳过，不抛错", () => {
    const messy = [
      "  TCP    127.0.0.1:5576    LISTENING", // 缺 pid
      "  TCP    127.0.0.1         LISTENING  64076", // 缺端口
      "  TCP    127.0.0.1:5576    0.0.0.0:0  LISTENING  64076", // 合法
    ].join("\n");
    const rows = parseNetstat(messy);
    expect(rows).toEqual([
      { localAddress: "127.0.0.1", localPort: 5576, pid: 64076 },
    ]);
  });
});

describe("isLoopbackHost", () => {
  test("识别常见 loopback 形式", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
  });

  test("非 loopback 返回 false", () => {
    expect(isLoopbackHost("10.0.0.5")).toBe(false);
    expect(isLoopbackHost("192.168.1.1")).toBe(false);
  });
});
