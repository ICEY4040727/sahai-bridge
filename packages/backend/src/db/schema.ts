import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const epics = sqliteTable(
  "epics",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    executor: text("executor", {
      enum: ["ClaudeCode", "Codex", "Copilot", "Gemini"],
    }).notNull(),
    directoryPath: text("directory_path"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("idx_epics_project_id").on(table.projectId)],
);

export const repositories = sqliteTable("repositories", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  path: text("path").notNull(),
  defaultBranch: text("default_branch").notNull(),
  // Lifecycle scripts
  setupScript: text("setup_script"), // Runs only on first task start
  startScript: text("start_script"), // Runs on every task start/resume
  completeScript: text("complete_script"), // Runs when task moves to InReview
  cleanupScript: text("cleanup_script"), // Runs when task is finished
  copyFiles: text("copy_files"), // Newline-separated list of files to copy
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const projectRepositories = sqliteTable(
  "project_repositories",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.repositoryId] }),
    index("idx_project_repositories_project_id").on(table.projectId),
    index("idx_project_repositories_repository_id").on(table.repositoryId),
  ],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    epicId: text("epic_id").references(() => epics.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status", {
      enum: ["TODO", "InProgress", "InReview", "Done"],
    }).notNull(),
    executor: text("executor", {
      enum: ["ClaudeCode", "Codex", "Copilot", "Gemini"],
    }).notNull(),
    branchName: text("branch_name").notNull(),
    baseBranch: text("base_branch").notNull(),
    worktreePath: text("worktree_path"),
    sessionId: text("session_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
  },
  (table) => [
    index("idx_tasks_repository_id").on(table.repositoryId),
    index("idx_tasks_status").on(table.status),
    index("idx_tasks_epic_id").on(table.epicId),
  ],
);

export const executionLogs = sqliteTable(
  "execution_logs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    logType: text("log_type", {
      enum: ["stdout", "stderr", "system"],
    }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_execution_logs_task_id").on(table.taskId)],
);

export const epicLogs = sqliteTable(
  "epic_logs",
  {
    id: text("id").primaryKey(),
    epicId: text("epic_id")
      .notNull()
      .references(() => epics.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    logType: text("log_type", {
      enum: ["stdout", "stderr", "system"],
    }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_epic_logs_epic_id").on(table.epicId)],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const taskMessages = sqliteTable(
  "task_messages",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    status: text("status", {
      enum: ["pending", "delivered", "failed"],
    }).notNull(),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
  },
  (table) => [
    index("idx_task_messages_task_id").on(table.taskId),
    index("idx_task_messages_status").on(table.status),
  ],
);

// ============================================================================
// live_sessions_bridge：3 张独立表（仅追加；以上既有表零改动）
// - 与 tasks / epics / executionLogs / taskMessages / settings 无任何外键或状态联动
// - FK 只在新表内部，linkedTaskId 仅弱引用、不建 FK
// - D-C：storeTranscript 默认 0，external_session_events 默认只存状态事件
// - D-A：isHostInteractive / isolationVerified 驱动宿主会话禁实弹
// ============================================================================

export const externalSessions = sqliteTable(
  "external_sessions",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(),
    externalSessionId: text("external_session_id").notNull(),
    title: text("title"),
    sourceStatus: text("source_status"),
    normalizedState: text("normalized_state").notNull(),
    cwd: text("cwd"),
    endpoint: text("endpoint"),
    pid: integer("pid"),
    startedAt: text("started_at"),
    updatedAt: text("updated_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    lastHeartbeat: text("last_heartbeat"),
    /** JSON 数组，由运行时探针填充，绝不写死 */
    capabilities: text("capabilities").notNull(),
    /** 本地文件只读链路，恒 ok（除非文件不可达） */
    readChannelState: text("read_channel_state").notNull(),
    /** 控制链路，受 401 / AUTH_REQUIRED 影响；初始 unknown */
    controlAuthState: text("control_auth_state").notNull(),
    capabilityNotes: text("capability_notes"),
    /** stale 只标记、永不删行 */
    isStale: integer("is_stale").notNull().default(0),
    transcriptMode: text("transcript_mode").notNull().default("memory"),
    /** D-C 默认 0：正文仅实时内存窗口、不落库 */
    storeTranscript: integer("store_transcript").notNull().default(0),
    /** D-A：宿主交互会话标记 */
    isHostInteractive: integer("is_host_interactive").notNull().default(0),
    /** D-A：隔离会话已完成首次实弹验证 */
    isolationVerified: integer("isolation_verified").notNull().default(0),
    linkedTaskId: text("linked_task_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_external_sessions_dedupe").on(
      table.source,
      table.externalSessionId,
    ),
    index("idx_external_sessions_source").on(table.source),
    index("idx_external_sessions_state").on(table.normalizedState),
    // 002-session-board-bridge：按 linked_task_id 反查会话（T005，非唯一弱引用索引）
    index("idx_external_sessions_linked_task_id").on(table.linkedTaskId),
  ],
);

export const externalSessionMessages = sqliteTable(
  "external_session_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => externalSessions.id, { onDelete: "cascade" }),
    actionType: text("action_type").notNull(),
    direction: text("direction").notNull(),
    content: text("content"),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    pathKind: text("path_kind").notNull(),
    fallbackNote: text("fallback_note"),
    confirmationKind: text("confirmation_kind"),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
  },
  (table) => [
    index("idx_external_session_messages_session_id").on(table.sessionId),
    index("idx_external_session_messages_status").on(table.status),
  ],
);

export const externalSessionEvents = sqliteTable(
  "external_session_events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => externalSessions.id, { onDelete: "cascade" }),
    dedupeKey: text("dedupe_key").notNull(),
    sourceRecordId: text("source_record_id"),
    parentId: text("parent_id"),
    recordType: text("record_type").notNull(),
    role: text("role"),
    kind: text("kind").notNull(),
    /** D-C 默认 NULL：对话正文不落库 */
    content: text("content"),
    cwd: text("cwd"),
    sourceTs: text("source_ts"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_external_session_events_dedupe").on(
      table.sessionId,
      table.dedupeKey,
    ),
    index("idx_external_session_events_session_id").on(table.sessionId),
  ],
);

// 003-spatial-board：Agor 2D 自由空间画布零侵入旁路坐标表
export const taskSpatialPositions = sqliteTable("task_spatial_positions", {
  taskId: text("task_id")
    .primaryKey()
    .references(() => tasks.id, { onDelete: "cascade" }),
  x: real("x").notNull(),
  y: real("y").notNull(),
  zIndex: integer("z_index").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
});
