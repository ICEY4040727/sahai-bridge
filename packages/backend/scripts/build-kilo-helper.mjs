// Build the native env-read helper used by sahai's local Kilo serve auto-takeover.
//
// The helper reads another process's environment block (PEB -> RTL_USER_PROCESS_PARAMETERS
// -> Environment) to extract the ephemeral KILO_SERVER_PASSWORD that the VS Code Kilo
// extension injects into its `kilo serve` child. Windows-only for now; Linux can read
// /proc/<pid>/environ and macOS can use sysctl (TODO).
//
// Non-fatal: if no C compiler is found we warn and exit 0 so install is not broken.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "src", "live-sessions", "bin", "kilo-env-read.c");
const out = join(here, "..", "src", "live-sessions", "bin", "kilo-env-read-win.exe");

const candidates = [
  process.env.KILO_HELPER_GCC,
  "D:\\Programs\\mingw64\\bin\\gcc.exe",
  "C:\\msys64\\mingw64\\bin\\gcc.exe",
  "gcc",
  "cc",
].filter(Boolean);

function findGcc() {
  for (const c of candidates) {
    const r = spawnSync(c, ["--version"], { stdio: "ignore" });
    if (r.status === 0) return c;
  }
  return null;
}

if (!existsSync(src)) {
  console.error(`[build-kilo-helper] source not found: ${src}`);
  process.exit(1);
}

const gcc = findGcc();
if (!gcc) {
  console.warn(
    "[build-kilo-helper] no C compiler (gcc/cc) found — skipping build. " +
      "Adoption will warn at runtime. Install MinGW-w64 (e.g. D:\\Programs\\mingw64) " +
      "or set KILO_HELPER_GCC to a gcc path, then run `bun run build:helper`.",
  );
  process.exit(0);
}

const r = spawnSync(gcc, ["-O2", "-Wall", src, "-o", out], { stdio: "inherit" });
if (r.status !== 0) {
  console.error("[build-kilo-helper] build failed");
  process.exit(1);
}
console.log(`[build-kilo-helper] built ${out}`);
