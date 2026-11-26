/**
 * kilo-discovery —— sahai AUTO-TAKEOVER：发现并采纳本机运行中的 Kilo Code `serve`。
 *
 * 背景（已验证事实）：
 * - VS Code 的 Kilo 扩展以 `kilo.exe serve --port 0` 启动本地 serve，
 *   监听 loopback（127.0.0.1 / ::1），HTTP Basic-auth 用户名 `kilo`，
 *   密码 = 进程环境块中的临时 KILO_SERVER_PASSWORD（64 位 hex，每次启动随机）。
 * - 后端通过 `kiloAdapter` + `updateConfig` 接入；kilo 适配器要求同时具备
 *   password 与 endpoint（任一缺失即 auth_required）。
 *
 * 本模块职责（MVP，Windows 优先）：
 * 1. `parseNetstat(text)`：纯函数，解析 `netstat -ano -p tcp` 文本，
 *    返回 LISTENING 的 TCP 行（localAddress / localPort / pid）。
 * 2. `discoverKiloServes()`：枚举 loopback 监听，按 exe 基名 /kilo(\.exe)?$/i
 *    过滤，best-effort 校验命令行含 `serve`，返回运行中的 Kilo serve 列表。
 * 3. `adoptRunningKiloServes()`：枚举 loopback 上全部 kilo serve，逐个读出其环境块
 *    密码并实跑 401→200 验证；任一个通过即写入 config 并刷新 Kilo HTTP 分支。
 *    已配置但密码对 live serve 失效（serve 重启轮转 ephemeral 密码）时自动重新采纳，
 *    解决 controlChannel 在 ok↔auth_required 间翻转的问题。
 *
 * 安全：
 * - 密码只经 updateConfig 落库（与手工 PUT /config 同一条路径，可接受且一致）；
 *   绝不打印明文——日志统一显示 `KILO_SERVER_PASSWORD=***`。
 * - 仅采纳 loopback 端点（PUT /config 内 assertLoopback 已强制）。
 * - helper 缺失 / 失败只告警、绝不抛错拖垮探针。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { kiloAdapter } from "./adapters/kilo";
import {
  KILO_DEFAULT_USERNAME,
  KILO_HTTP_ENDPOINTS,
  KILO_HTTP_PREFIX_CANDIDATES,
} from "./config";
import {
  getCachedConfig,
  kiloBasicAuth,
  redact,
  safeGet,
  updateConfig,
} from "./secrets";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const HELPER_EXE = join(THIS_DIR, "bin", "kilo-env-read-win.exe");

// ---------------------------------------------------------------------------
// 纯函数：解析 netstat 文本
// ---------------------------------------------------------------------------

export interface NetstatRow {
  localAddress: string;
  localPort: number;
  pid: number;
}

/** 解析单条 `127.0.0.1:5576` 或 `[::1]:4096` 形式的本地地址，返回地址与端口 */
function parseLocalEndpoint(
  local: string,
): { address: string; port: number } | null {
  let address: string;
  let port: number;
  if (local.startsWith("[")) {
    const close = local.indexOf("]");
    if (close === -1) {
      return null;
    }
    address = local.slice(1, close);
    const after = local.slice(close + 1);
    const colon = after.indexOf(":");
    if (colon === -1) {
      return null;
    }
    port = Number.parseInt(after.slice(colon + 1), 10);
  } else {
    const colon = local.lastIndexOf(":");
    if (colon === -1) {
      return null;
    }
    address = local.slice(0, colon);
    port = Number.parseInt(local.slice(colon + 1), 10);
  }
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    return null;
  }
  return { address, port };
}

/** 仅 127.0.0.1 / localhost / ::1 / 0:0:0:0:0:0:0:1 视为 loopback */
export function isLoopbackHost(address: string): boolean {
  const a = address.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    a === "127.0.0.1" ||
    a === "localhost" ||
    a === "::1" ||
    a === "0:0:0:0:0:0:0:1"
  );
}

/**
 * 解析 `netstat -ano -p tcp` 输出，仅保留 LISTENING 的 TCP 行。
 * 解析失败（空行 / 字段不足 / 端口非法）的行直接跳过，不抛错。
 */
export function parseNetstat(text: string): NetstatRow[] {
  const rows: NetstatRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.toUpperCase().startsWith("TCP")) {
      continue;
    }
    const parts = line.split(/\s+/);
    // 期望：["TCP", "127.0.0.1:5576", "0.0.0.0:0", "LISTENING", "64076"]
    if (parts.length < 5) {
      continue;
    }
    if (parts[3].toUpperCase() !== "LISTENING") {
      continue;
    }
    const endpoint = parseLocalEndpoint(parts[1]);
    if (!endpoint) {
      continue;
    }
    const pid = Number.parseInt(parts[4], 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      continue;
    }
    rows.push({
      localAddress: endpoint.address,
      localPort: endpoint.port,
      pid,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 发现运行中的 Kilo serve（Windows 实现；非 Windows 返回空）
// ---------------------------------------------------------------------------

export interface KiloServe {
  pid: number;
  port: number;
  exe: string;
}

/**
 * 异步只读命令（绝不 Bun.spawnSync）。
 *
 * Windows 上 netstat / tasklist / wmic 每次都要起一个进程（~1s 起）。
 * 旧实现对 50 个 loopback 端口逐个同步 spawn，启动期上百次同步子进程，
 * 把 Bun 单线程事件循环堵死，Bun.serve 的 fetch 永远排不上队。
 */
const DISCOVERY_CMD_TIMEOUT_MS = 8000;

async function spawnCapture(
  args: string[],
): Promise<{ stdout: string; exitCode: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // 已退出，忽略
        }
        resolve(null);
      }, DISCOVERY_CMD_TIMEOUT_MS);
    });
    const work = (async (): Promise<{ stdout: string; exitCode: number }> => {
      // stderr 必须排空，否则管道写满会反向卡住子进程
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, exitCode };
    })();
    const result = await Promise.race([work, timeout]);
    return result ?? { stdout: "", exitCode: -1 };
  } catch {
    return { stdout: "", exitCode: -1 };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * 解析一次全量 `tasklist /fo csv /nh` → PID → ImageName 映射。
 * 一次调用即可覆盖所有端口，避免逐端口 spawn。
 */
function parseTaskListPidMap(out: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    // "kilo.exe","64076","Console","1","12,345 K"
    const m = /^"?([^",]+)"?\s*,\s*"?(\d+)"?/.exec(line);
    if (m) {
      map.set(Number.parseInt(m[2], 10), m[1].trim());
    }
  }
  return map;
}

/**
 * 枚举 loopback 上由 kilo 进程持有的 LISTENING 端口。
 *
 * 两次全量查询（netstat + tasklist）并发完成，再在内存里按 PID 关联；
 * 仅对筛出的少量 kilo 进程做 best-effort `serve` 命令行校验。
 */
export async function discoverKiloServes(): Promise<KiloServe[]> {
  if (process.platform !== "win32") {
    return [];
  }
  const [netstat, tasklist] = await Promise.all([
    spawnCapture(["netstat", "-ano", "-p", "tcp"]),
    spawnCapture(["tasklist", "/fo", "csv", "/nh"]),
  ]);
  const loopback = parseNetstat(netstat.stdout).filter((row) =>
    isLoopbackHost(row.localAddress),
  );
  const pidToExe = parseTaskListPidMap(tasklist.stdout);

  const candidates: KiloServe[] = [];
  const seenPids = new Set<number>();
  for (const row of loopback) {
    if (seenPids.has(row.pid)) {
      continue; // 同一进程多端口只记一次
    }
    const exe = pidToExe.get(row.pid) ?? "";
    if (!/kilo(\.exe)?$/i.test(exe)) {
      continue;
    }
    seenPids.add(row.pid);
    candidates.push({ pid: row.pid, port: row.localPort, exe });
  }

  // best-effort 校验 serve 子命令；wmic 不可用/超时则保留候选（不误杀）
  const serves: KiloServe[] = [];
  for (const candidate of candidates) {
    const { stdout } = await spawnCapture([
      "wmic",
      "process",
      "where",
      `ProcessId=${candidate.pid}`,
      "get",
      "CommandLine",
      "/value",
    ]);
    if (stdout && !/serve/i.test(stdout)) {
      continue;
    }
    serves.push(candidate);
  }
  return serves;
}

// ---------------------------------------------------------------------------
// 采纳（adoption）
// ---------------------------------------------------------------------------

/** 用原生 helper 读取目标进程环境块中的 KILO_SERVER_PASSWORD */
async function readKiloPassword(pid: number): Promise<string | null> {
  if (!existsSync(HELPER_EXE)) {
    console.warn(`[kilo-discovery] 缺少原生 helper：${HELPER_EXE}`);
    return null;
  }
  const { stdout, exitCode } = await spawnCapture([
    HELPER_EXE,
    String(pid),
    "KILO_SERVER_PASSWORD",
  ]);
  if (exitCode !== 0) {
    console.warn(`[kilo-discovery] helper 退出码 ${exitCode}（pid=${pid}）`);
    return null;
  }
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^KILO_SERVER_PASSWORD=(.*)$/.exec(line.trim());
    if (m) {
      return m[1];
    }
  }
  return null;
}

export interface AdoptionResult {
  adopted: boolean;
  pid?: number;
  port?: number;
  reason: string;
}

/**
 * 自动采纳本机运行中的 Kilo serve。
 *
 * 设计：
 * - 仅采纳**首个**发现的 serve（MVP）。两个 serve 共用同一 kilo.db，
 *   采纳其一大概率即可暴露全部会话（假设待实弹验证，见 deliverable）。
 * - 若 kilo 已手工配置（password 已存在），跳过自动采纳，避免覆盖用户配置。
 * - helper 缺失 / 失败 / 密码为空 → 仅告警并继续，绝不抛错拖垮探针。
 * - 密码只在 updateConfig 内落库；日志中一律 `KILO_SERVER_PASSWORD=***`。
 */
/**
 * 用从进程环境读出的密码实跑一次 401→200，确认该密码确实能打开目标 serve。
 * 只发只读 GET /global/health；非 loopback 已被 safeGet 内部拒绝。
 * 这是「采纳前验证」的关键：serve 重启会轮转 ephemeral 密码，
 * 直接信任缓存/读出的密码会导致后续 auth_required（这正是之前 auth flip 的根因）。
 */
async function probePasswordWorks(
  endpoint: string,
  password: string,
): Promise<boolean> {
  try {
    const url = `${endpoint.replace(/\/$/, "")}${
      KILO_HTTP_PREFIX_CANDIDATES[0]
    }${KILO_HTTP_ENDPOINTS.globalHealth}`;
    const res = await safeGet(
      url,
      kiloBasicAuth(password, KILO_DEFAULT_USERNAME),
    );
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * 自动采纳本机运行中的 Kilo serve（自愈版）。
 *
 * 设计：
 * - 枚举 loopback 上全部 kilo serve（不再只取首个），逐个读出其环境块密码，
 *   实跑 401→200 验证；任一个通过即采纳（多 serve 共用 kilo.db，任一可暴露全部会话）。
 * - 已配置且缓存密码对 live serve 仍有效 → 跳过（保留用户/上次采纳配置，不覆盖）。
 * - 已配置但密码失效（serve 重启致 ephemeral 密码轮转）→ 自动重新采纳，拿到新密码。
 *   这解决了之前 controlChannel 在 ok↔auth_required 间翻转的问题。
 * - helper 缺失 / 失败 / 密码无法验证 → 仅告警并继续，绝不抛错拖垮探针。
 * - 密码只在 updateConfig 内落库；日志一律 `KILO_SERVER_PASSWORD=***`。
 */
export async function adoptRunningKiloServes(
  force = false,
): Promise<AdoptionResult> {
  if (process.platform !== "win32") {
    return {
      adopted: false,
      reason:
        "仅 Windows 支持读取其它进程环境块（Linux 走 /proc，macOS 走 sysctl）",
    };
  }
  let serves: KiloServe[];
  try {
    serves = await discoverKiloServes();
  } catch (error) {
    console.warn(
      `[kilo-discovery] 发现 Kilo serve 失败（已忽略）：${redact(String(error))}`,
    );
    return { adopted: false, reason: `发现失败：${redact(String(error))}` };
  }
  if (serves.length === 0) {
    return {
      adopted: false,
      reason: "未发现 loopback 上由 kilo 持有的 LISTENING 端口",
    };
  }

  // 已配置且当前凭证仍对 live serve 有效 → 跳过，避免覆盖用户/历史配置。
  // 凭证失效（serve 重启导致 ephemeral 密码轮转）则落到下方重新采纳。
  const cached = getCachedConfig("kilo");
  if (!force && cached.password && cached.endpoint) {
    const stillValid = await probePasswordWorks(
      cached.endpoint,
      cached.password,
    );
    if (stillValid) {
      return {
        adopted: false,
        reason: "kilo 已配置且凭证仍有效，跳过自动采纳（避免覆盖）",
      };
    }
    console.info(
      "[kilo-discovery] 已缓存凭证对 live serve 失效（可能 serve 重启导致 ephemeral 密码轮转），重新采纳",
    );
  }

  // 依次尝试每个发现的 serve：读其环境块密码 → 实跑 401→200 验证。
  let lastReason = "未发现可用（密码可验证）的 Kilo serve";
  for (const s of serves) {
    let password: string | null = null;
    try {
      password = await readKiloPassword(s.pid);
    } catch (error) {
      console.warn(
        `[kilo-discovery] 读取 KILO_SERVER_PASSWORD 失败 pid=${s.pid}（已忽略）：${redact(String(error))}`,
      );
    }
    if (!password) {
      lastReason = `无法从 pid=${s.pid} 读取 KILO_SERVER_PASSWORD（helper 缺失或失败）`;
      continue;
    }
    const endpoint = `http://127.0.0.1:${s.port}`;
    const ok = await probePasswordWorks(endpoint, password);
    if (!ok) {
      lastReason = `pid=${s.pid} 的密码对 ${endpoint} 验证失败（非目标 serve 或 serve 未就绪）`;
      continue;
    }
    // 安全：绝不打印密码明文
    console.info(
      `[kilo-discovery] 采纳 Kilo serve pid=${s.pid} endpoint=${endpoint} KILO_SERVER_PASSWORD=***`,
    );
    try {
      await updateConfig({ source: "kilo", endpoint, password });
    } catch (error) {
      return {
        adopted: false,
        pid: s.pid,
        port: s.port,
        reason: `updateConfig 失败：${redact(String(error))}`,
      };
    }
    kiloAdapter.refreshHttpBranch();
    return {
      adopted: true,
      pid: s.pid,
      port: s.port,
      reason:
        "已采纳 Kilo serve 并刷新 Kilo HTTP 分支（多 serve 采纳为后续工作）",
    };
  }
  return { adopted: false, reason: lastReason };
}
