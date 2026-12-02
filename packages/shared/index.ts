import { z } from "zod";
import {
  LinkedSessionSummary,
  LinkOrigin,
  SessionDetailResponse,
} from "./live-sessions";

// Helper for nullable to optional transformation
const nullToUndefined = <T>(val: T | null): T | undefined =>
  val === null ? undefined : val;

// Status enum
export const Status = z.enum(["TODO", "InProgress", "InReview", "Done"]);
export type Status = z.infer<typeof Status>;

// Executor enum
export const Executor = z.enum(["ClaudeCode", "Codex", "Copilot", "Gemini"]);
export type Executor = z.infer<typeof Executor>;

// LogType enum
export const LogType = z.enum(["stdout", "stderr", "system"]);

// MessageStatus enum
export const MessageStatus = z.enum(["pending", "delivered", "failed"]);

// Project schema - parses API response and transforms dates
export const Project = z.object({
  id: z.string(),
  name: z.string(),
  description: z
    .string()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Project = z.infer<typeof Project>;

// Epic schema
export const Epic = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  description: z
    .string()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  executor: Executor,
  directoryPath: z
    .string()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  isExecuting: z.boolean().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Epic = z.infer<typeof Epic>;

// EpicLog schema
export const EpicLog = z.object({
  id: z.string(),
  epicId: z.string(),
  content: z.string(),
  logType: LogType,
  createdAt: z.coerce.date(),
});
export type EpicLog = z.infer<typeof EpicLog>;

export const EpicLogArray = z.array(EpicLog);

// Repository schema
export const Repository = z.object({
  id: z.string(),
  name: z.string(),
  description: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  path: z.string(),
  defaultBranch: z.string(),
  // Lifecycle scripts
  setupScript: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  startScript: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  completeScript: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  cleanupScript: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  copyFiles: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Repository = z.infer<typeof Repository>;

// ProjectRepository schema
export const ProjectRepository = z.object({
  projectId: z.string(),
  repositoryId: z.string(),
  createdAt: z.coerce.date(),
});
export type ProjectRepository = z.infer<typeof ProjectRepository>;

// Task schema
export const Task = z.object({
  id: z.string(),
  repositoryId: z.string(),
  epicId: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  epicTitle: z
    .string()
    .nullable()
    .optional()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  title: z.string(),
  description: z
    .string()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  status: Status,
  executor: Executor,
  branchName: z.string(),
  baseBranch: z.string(),
  worktreePath: z
    .string()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.string().optional()),
  isExecuting: z.boolean().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
  startedAt: z.coerce
    .date()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.date().optional()),
  completedAt: z.coerce
    .date()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.date().optional()),
  /** 仅 `includeSessions=true` 时由后端附加；默认响应不含此键 */
  linkedSessions: z.array(LinkedSessionSummary).optional(),
});
export type Task = z.infer<typeof Task>;

/** 会话详情中指向的任务摘要（六字段白名单；linkOrigin 区分人/推断） */
export const LinkedTaskSummary = z.object({
  id: z.string(),
  title: z.string(),
  status: Status,
  repositoryId: z.string(),
  repositoryName: z.string(),
  linkOrigin: LinkOrigin,
});
export type LinkedTaskSummary = z.infer<typeof LinkedTaskSummary>;

export const LinkSessionTaskInput = z.object({
  taskId: z.string().min(1),
});
export type LinkSessionTaskInput = z.infer<typeof LinkSessionTaskInput>;

export const LinkSessionTaskResponse = z.object({
  sessionId: z.string(),
  linkedTask: LinkedTaskSummary,
});
export type LinkSessionTaskResponse = z.infer<typeof LinkSessionTaskResponse>;

export const UnlinkSessionTaskResponse = z.object({
  sessionId: z.string(),
  unlinked: z.boolean(),
});
export type UnlinkSessionTaskResponse = z.infer<
  typeof UnlinkSessionTaskResponse
>;

export const SessionDetailWithLink = SessionDetailResponse.extend({
  linkedTask: LinkedTaskSummary.nullable(),
});
export type SessionDetailWithLink = z.infer<typeof SessionDetailWithLink>;

// ExecutionLog schema
export const ExecutionLog = z.object({
  id: z.string(),
  taskId: z.string(),
  content: z.string(),
  logType: LogType,
  createdAt: z.coerce.date(),
});
export type ExecutionLog = z.infer<typeof ExecutionLog>;

// TaskMessage schema (for message queue)
export const TaskMessage = z.object({
  id: z.string(),
  taskId: z.string(),
  content: z.string(),
  status: MessageStatus,
  createdAt: z.coerce.date(),
  deliveredAt: z.coerce
    .date()
    .nullable()
    .transform(nullToUndefined)
    .pipe(z.date().optional()),
});
export type TaskMessage = z.infer<typeof TaskMessage>;

// Task with repository info (for all tasks view)
export const TaskWithRepository = Task.extend({
  repositoryName: z.string(),
});
export type TaskWithRepository = z.infer<typeof TaskWithRepository>;

// Array schemas for parsing lists
export const ProjectArray = z.array(Project);
export const EpicArray = z.array(Epic);
export const RepositoryArray = z.array(Repository);
export const TaskArray = z.array(Task);
export const TaskWithRepositoryArray = z.array(TaskWithRepository);
export const ExecutionLogArray = z.array(ExecutionLog);
export const TaskMessageArray = z.array(TaskMessage);

// Error codes
export const ErrorCode = z.enum([
  "NOT_FOUND",
  "BAD_REQUEST",
  "VALIDATION_ERROR",
  "CONFLICT",
  "INTERNAL_ERROR",
  "INVALID_STATE_TRANSITION",
  // live_sessions_bridge 追加（只增不改，向后兼容）
  "AUTH_REQUIRED",
  "UNSUPPORTED",
  "PROBE_UNKNOWN",
  "TRANSPORT_ERROR",
  "TIMEOUT",
  "NON_LOOPBACK_REJECTED",
  "LIVE_FIRE_BLOCKED",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

// API Error response schema
export const ApiError = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

// Notification trigger enum
export const NotificationTrigger = z.enum(["completed", "failed", "all"]);
export type NotificationTrigger = z.infer<typeof NotificationTrigger>;

// Loading animation type enum
export const LoadingAnimationType = z.enum([
  "dots",
  "cat",
  "spinner",
  "typing",
  "none",
]);
export type LoadingAnimationType = z.infer<typeof LoadingAnimationType>;

// Settings schema
export const SettingsSchema = z.object({
  // General > Terminal
  "terminal.macosApp": z.string(),
  "terminal.linuxCommand": z.string().nullable(),
  // General > Notification
  "notification.enabled": z.boolean(),
  "notification.trigger": NotificationTrigger,
  "notification.sound": z.string().nullable(),
  // General > UI
  "ui.loadingAnimation": LoadingAnimationType,
  // Agent
  "agent.claudeCode.enabled": z.boolean(),
  "agent.claudeCode.path": z.string().nullable(),
  "agent.codex.enabled": z.boolean(),
  "agent.codex.path": z.string().nullable(),
  "agent.copilot.enabled": z.boolean(),
  "agent.copilot.path": z.string().nullable(),
  "agent.gemini.enabled": z.boolean(),
  "agent.gemini.path": z.string().nullable(),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const SettingsResponseSchema = z.object({
  settings: SettingsSchema,
});
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

// Partial update schema
export const SettingsUpdateSchema = SettingsSchema.partial();
export type SettingsUpdate = z.infer<typeof SettingsUpdateSchema>;

// Path validation schemas
export const ValidatePathRequestSchema = z.object({
  path: z.string(),
});

export const ValidatePathResponseSchema = z.object({
  valid: z.boolean(),
  exists: z.boolean(),
  executable: z.boolean(),
  resolvedPath: z.string().optional(),
  error: z.string().optional(),
});
export type ValidatePathResponse = z.infer<typeof ValidatePathResponseSchema>;

// Sound schemas
export const SoundSchema = z.object({
  name: z.string(),
  path: z.string(),
});

export const SoundsResponseSchema = z.object({
  sounds: z.array(SoundSchema),
  platform: z.string(),
});
export type SoundsResponse = z.infer<typeof SoundsResponseSchema>;

export const PlaySoundRequestSchema = z.object({
  sound: z.string(),
});

export const PlaySoundResponseSchema = z.object({
  success: z.boolean(),
});

// API Request/Input schemas

// Repository creation input
export const CreateRepositoryInputSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  path: z.string(),
  defaultBranch: z.string().optional(),
  // Lifecycle scripts
  setupScript: z.string().optional(),
  startScript: z.string().optional(),
  completeScript: z.string().optional(),
  cleanupScript: z.string().optional(),
  copyFiles: z.string().optional(),
});
export type CreateRepositoryInput = z.infer<typeof CreateRepositoryInputSchema>;

// Repository update input
export const UpdateRepositoryInputSchema = z.object({
  description: z.string().optional(),
  defaultBranch: z.string().optional(),
  // Lifecycle scripts
  setupScript: z.string().nullable().optional(),
  startScript: z.string().nullable().optional(),
  completeScript: z.string().nullable().optional(),
  cleanupScript: z.string().nullable().optional(),
  copyFiles: z.string().nullable().optional(),
});

// Task creation input
export const CreateTaskInputSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  executor: Executor,
  branchName: z.string(),
  baseBranch: z.string().optional(),
  epicId: z.string().optional(),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

// MCP / HTTP 手动状态变更输入（R1：与 task-status 状态机配套）
export const UpdateTaskStatusInput = z.object({
  taskId: z.string().min(1),
  status: Status,
});
export type UpdateTaskStatusInput = z.infer<typeof UpdateTaskStatusInput>;

// Epic creation input
export const CreateEpicInputSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  executor: Executor,
});
export type CreateEpicInput = z.infer<typeof CreateEpicInputSchema>;

// Message creation input
export const CreateMessageInputSchema = z.object({
  content: z.string().min(1),
});

// Agent configuration types
export const AgentType = z.enum(["claudeCode", "codex", "copilot", "gemini"]);
export type AgentType = z.infer<typeof AgentType>;

// Map executor names to agent keys
export const executorToAgentKey: Record<string, AgentType> = {
  ClaudeCode: "claudeCode",
  Codex: "codex",
  Copilot: "copilot",
  Gemini: "gemini",
};

export const AgentConfigSchema = z.object({
  enabled: z.boolean(),
  path: z.string(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

// Task event types for SSE streaming
export const TaskEventType = z.enum([
  "task-status-changed",
  "task-created",
  "task-deleted",
]);

// Task event schemas
export const TaskStatusChangedEventSchema = z.object({
  type: z.literal("task-status-changed"),
  taskId: z.string(),
  oldStatus: Status,
  newStatus: Status,
  isExecuting: z.boolean(),
  updatedAt: z.string(),
});
export type TaskStatusChangedEvent = z.infer<
  typeof TaskStatusChangedEventSchema
>;

export const TaskCreatedEventSchema = z.object({
  type: z.literal("task-created"),
  task: Task.extend({ isExecuting: z.boolean() }),
  createdAt: z.string(),
});
export type TaskCreatedEvent = z.infer<typeof TaskCreatedEventSchema>;

export const TaskDeletedEventSchema = z.object({
  type: z.literal("task-deleted"),
  taskId: z.string(),
  deletedAt: z.string(),
});
export type TaskDeletedEvent = z.infer<typeof TaskDeletedEventSchema>;

export const TaskEventSchema = z.discriminatedUnion("type", [
  TaskStatusChangedEventSchema,
  TaskCreatedEventSchema,
  TaskDeletedEventSchema,
]);
export type TaskEvent = z.infer<typeof TaskEventSchema>;

// Message event schemas for SSE streaming
export const MessageQueuedEventSchema = z.object({
  type: z.literal("message-queued"),
  taskId: z.string(),
  message: TaskMessage,
});
export type MessageQueuedEvent = z.infer<typeof MessageQueuedEventSchema>;

export const MessageDeliveredEventSchema = z.object({
  type: z.literal("message-delivered"),
  taskId: z.string(),
  messageId: z.string(),
  deliveredAt: z.string(),
});
export type MessageDeliveredEvent = z.infer<typeof MessageDeliveredEventSchema>;

export const MessageEventSchema = z.discriminatedUnion("type", [
  MessageQueuedEventSchema,
  MessageDeliveredEventSchema,
]);
export type MessageEvent = z.infer<typeof MessageEventSchema>;

// MCP 反向控制门禁：档位映射 / 策略 / SSE 事件（前后端唯一真源）
export * from "./control-gate";
// live_sessions_bridge：全部 Zod 契约 + SSE 事件 discriminatedUnion
export * from "./live-sessions";
// Agor 2D 自由空间画布契约、默认排布与 Phase A2 几何纯函数
export * from "./spatial";
// 任务看板手动状态机（唯一真源；KanbanBoard / MCP 共用）
export * from "./task-status";

// 幂等纳管仓库的 Zod 输入/响应契约（与 Repository 共享同一 schema 实例）
export const OnboardRepositoryInput = z.object({
  /** 会话暴露的本地工作目录（可为仓库子目录或 git worktree 目录） */
  cwd: z.string().min(1),
  /** 可选自定义展示名；未传时默认取主仓库根目录 basename */
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
});
export type OnboardRepositoryInput = z.infer<typeof OnboardRepositoryInput>;

export const OnboardRepositoryResponse = z.object({
  repository: Repository,
  alreadyExists: z.boolean(),
  /** 归一化后的主仓库绝对路径（若输入 cwd 位于 worktree，此处返回主仓库根路径） */
  resolvedRootPath: z.string(),
  /** 输入 cwd 是否来自附属 git worktree */
  fromWorktree: z.boolean(),
});
export type OnboardRepositoryResponse = z.infer<
  typeof OnboardRepositoryResponse
>;
