/**
 * AdapterRegistry —— 会话源注册表（AC-3 / AC-15）。
 *
 * 新增源 = 一个 `adapters/<name>.ts` + 本文件底部一行 `registerAdapter(...)`；
 * 核心 / 数据模型 / 视图零改动。`source` 为开放 `z.string()`。
 */
import {
  isMockSourceEnabled,
} from "../config";
import { registerConfiguredSource } from "../secrets";
import { claudeCodeAdapter } from "./claude-code";
import { kiloAdapter } from "./kilo";
import { mockAdapter } from "./mock";
import { openCodeAdapter } from "./opencode";
import { workbuddyAdapter } from "./workbuddy";
import type { SessionSourceAdapter } from "./types.js";

const registry = new Map<string, SessionSourceAdapter>();

export function registerAdapter(adapter: SessionSourceAdapter): void {
  registry.set(adapter.id, adapter);
  registerConfiguredSource(adapter.id);
}

export function getAdapter(id: string): SessionSourceAdapter | undefined {
  return registry.get(id);
}

export function listAdapters(): SessionSourceAdapter[] {
  return Array.from(registry.values());
}

export function listAdapterIds(): string[] {
  return Array.from(registry.keys());
}

/** 供测试隔离注册表（不改变全局注册顺序） */
export function clearAdapters(): void {
  registry.clear();
}

/** 注销单个源（供测试移除临时注册的开放 source，不扰动其它注册项） */
export function unregisterAdapter(id: string): void {
  registry.delete(id);
}

// 自注册：kilo / workbuddy / claude-code / opencode；mock 仅测试或显式开启
registerAdapter(kiloAdapter);
registerAdapter(workbuddyAdapter);
registerAdapter(claudeCodeAdapter);
registerAdapter(openCodeAdapter);
if (isMockSourceEnabled()) registerAdapter(mockAdapter);
