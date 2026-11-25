import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Hono } from "hono";
import type {
  Settings,
  SettingsUpdate,
  ValidatePathResponse,
} from "../../../shared/index.js";
import { SETTING_KEYS, SETTINGS_DEFAULTS } from "../config/defaults";
import { db } from "../db/client";
import { settings } from "../db/schema";

const app = new Hono();

// Helper to get all settings with defaults
async function getAllSettings(): Promise<Settings> {
  const storedSettings = await db.select().from(settings);
  const settingsMap = new Map(storedSettings.map((s) => [s.key, s.value]));

  const result: Record<string, unknown> = {};
  for (const key of SETTING_KEYS) {
    const stored = settingsMap.get(key);
    if (stored !== undefined) {
      // Parse stored value based on the default type
      const defaultValue = SETTINGS_DEFAULTS[key];
      if (typeof defaultValue === "boolean") {
        result[key] = stored === "true";
      } else if (defaultValue === null || typeof defaultValue === "string") {
        result[key] = stored === "null" ? null : stored;
      } else {
        result[key] = stored;
      }
    } else {
      result[key] = SETTINGS_DEFAULTS[key];
    }
  }

  return result as Settings;
}

// GET /v1/settings - Get all settings
app.get("/", async (c) => {
  const allSettings = await getAllSettings();
  return c.json({ settings: allSettings });
});

// PUT /v1/settings - Update settings (partial update)
app.put("/", async (c) => {
  const body = (await c.req.json()) as SettingsUpdate;
  const now = new Date().toISOString();

  // Update only provided keys
  for (const [key, value] of Object.entries(body)) {
    if (SETTING_KEYS.includes(key as keyof Settings)) {
      const stringValue =
        value === null
          ? "null"
          : typeof value === "boolean"
            ? String(value)
            : String(value);

      await db
        .insert(settings)
        .values({ key, value: stringValue, updatedAt: now })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: stringValue, updatedAt: now },
        });
    }
  }

  const allSettings = await getAllSettings();
  return c.json({ settings: allSettings });
});

const WINDOWS_EXECUTABLE_SUFFIXES = [".exe", ".cmd", ".bat", ".ps1", ".com"];

function hasControlChars(value: string): boolean {
  return [...value].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
}

/**
 * 跨平台可执行校验：进程内 Bun.which + 文件系统检查。
 * 绝不拼 shell 字符串、不调用 which/execSync，特殊字符安全返回 false。
 */
async function validateExecutablePath(raw: unknown): Promise<ValidatePathResponse> {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return {
      valid: false,
      exists: false,
      executable: false,
      error: "Path is required",
    };
  }
  const trimmed = raw.trim();
  if (hasControlChars(trimmed)) {
    return {
      valid: false,
      exists: false,
      executable: false,
      error: "路径包含非法控制字符",
    };
  }

  const hasExecutableSuffix = WINDOWS_EXECUTABLE_SUFFIXES.some((suffix) =>
    trimmed.toLowerCase().endsWith(suffix),
  );
  const looksLikePath =
    trimmed.includes("/") || trimmed.includes("\\") || hasExecutableSuffix;
  if (!looksLikePath) {
    const found = Bun.which(trimmed);
    if (!found) {
      return {
        valid: false,
        exists: false,
        executable: false,
        error: `命令未找到：${trimmed}`,
      };
    }
    return { valid: true, exists: true, executable: true, resolvedPath: found };
  }

  const candidate = resolve(trimmed);
  const candidates =
    process.platform === "win32" &&
    !WINDOWS_EXECUTABLE_SUFFIXES.some((suffix) =>
      candidate.toLowerCase().endsWith(suffix),
    )
      ? [candidate, ...WINDOWS_EXECUTABLE_SUFFIXES.map((suffix) => `${candidate}${suffix}`)]
      : [candidate];
  for (const file of candidates) {
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      if (process.platform === "win32") {
        if (
          !WINDOWS_EXECUTABLE_SUFFIXES.some((suffix) =>
            file.toLowerCase().endsWith(suffix),
          )
        ) {
          continue;
        }
      } else {
        try {
          await access(file, constants.X_OK);
        } catch {
          continue;
        }
      }
      return {
        valid: true,
        exists: true,
        executable: true,
        resolvedPath: file,
      };
    } catch {
      // 单个候选路径不可读时继续检查下一个
    }
  }
  return {
    valid: false,
    exists: false,
    executable: false,
    error: `路径不存在或不可执行：${isAbsolute(trimmed) ? trimmed : resolve(trimmed)}`,
  };
}

// POST /v1/settings/validate-path - Validate a command path
app.post("/validate-path", async (c) => {
  const body = await c.req.json().catch(() => null);
  const input = body && typeof body === "object" ? (body as { path?: unknown }) : {};
  return c.json(await validateExecutablePath(input.path));
});

export default app;
