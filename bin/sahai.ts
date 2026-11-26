#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const parsedExternalPort = Number.parseInt(process.env.PORT || "", 10);
const defaultPort =
  Number.isInteger(parsedExternalPort) &&
  parsedExternalPort >= 1 &&
  parsedExternalPort <= 65535
    ? String(parsedExternalPort)
    : "49381";
const defaultHost = process.env.HOST || "::";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    port: { type: "string", short: "p", default: defaultPort },
    host: { type: "string", short: "H", default: defaultHost },
    help: { type: "boolean", short: "h", default: false },
    version: { type: "boolean", short: "v", default: false },
    "no-open": { type: "boolean", default: false },
  },
  strict: true,
});

if (values.help) {
  console.log(`
sahai - AI Coding Agent Orchestration Tool

Usage:
  sahai [options]

Options:
  -p, --port <port>  Port to run the server on (default: 49381, or PORT env)
  -H, --host <host>  Host to bind (default: :: dual-stack, or HOST env)
  --no-open          Don't open browser automatically
  -h, --help         Show this help message
  -v, --version      Show version number

Examples:
  sahai                       Start the server on http://localhost:49381
  sahai -p 8080               Start the server on port 8080
  sahai -H 0.0.0.0            Bind to all interfaces
  sahai -H 0.0.0.0 -p 8080    Bind to all interfaces on port 8080
  sahai --no-open             Start without opening browser
`);
  process.exit(0);
}

if (values.version) {
  const packageJson = await Bun.file(
    join(dirname(import.meta.dir), "package.json"),
  ).json();
  console.log(`sahai v${packageJson.version}`);
  process.exit(0);
}

const portText = values.port || defaultPort;
if (!/^\d+$/.test(portText)) {
  console.error(`Invalid port: ${portText}`);
  process.exit(1);
}
const port = Number.parseInt(portText, 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`Invalid port: ${portText}`);
  process.exit(1);
}
const host = values.host || defaultHost;

// Find the root directory (where package.json is)
const rootDir = dirname(import.meta.dir);
const distDir = join(rootDir, "packages", "frontend", "dist");

// Check if frontend is built
if (!existsSync(distDir)) {
  console.error("Error: Frontend not built. Run 'bun run build' first.");
  process.exit(1);
}

// Single-process mode: the backend reads PORT directly when SAHAI_STATIC_DIR
// is set. Remove any inherited dev-mode API_PORT to avoid confusion; the
// frontend and backend then share the same listener on the CLI port.
delete process.env.API_PORT;
// 必须显式回写 PORT：自定义 -p 只有进入 process.env 才会被 backend 读取，
// 否则服务实际绑定默认 49381，而 CLI 横幅与浏览器仍指向用户指定的端口。
process.env.PORT = String(port);
process.env.HOST = host;
process.env.SAHAI_STATIC_DIR = distDir;

// Import and start the server
const serverPath = join(rootDir, "packages", "backend", "src", "index.ts");
await import(serverPath);

function displayHost(value: string): string {
  return value === "::" || value === "0.0.0.0" ? "localhost" : value;
}

const browseHost = displayHost(host);
const formattedHost = browseHost.includes(":") ? `[${browseHost}]` : browseHost;
const url = new URL(`http://${formattedHost}:${port}/`).toString();

console.log(`
  ╭─────────────────────────────────────────╮
  │                                         │
  │   sahai is running!                     │
  │                                         │
  │   Local:  ${url.padEnd(29)} │
  │                                         │
  ╰─────────────────────────────────────────╯
`);

// Open browser unless --no-open is specified
if (!values["no-open"]) {
  const openArgs: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(openArgs[0], openArgs[1], {
      stdio: "ignore",
      detached: true,
      shell: false,
    });
    child.on("error", () => {
      // Browser launch failures must never take down the server.
    });
    child.unref();
  } catch {
    // Same as above.
  }
}
