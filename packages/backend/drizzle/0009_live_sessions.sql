CREATE TABLE `external_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`external_session_id` text NOT NULL,
	`title` text,
	`source_status` text,
	`normalized_state` text NOT NULL,
	`cwd` text,
	`endpoint` text,
	`pid` integer,
	`started_at` text,
	`updated_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`last_heartbeat` text,
	`capabilities` text NOT NULL,
	`read_channel_state` text NOT NULL,
	`control_auth_state` text NOT NULL,
	`capability_notes` text,
	`is_stale` integer DEFAULT 0 NOT NULL,
	`transcript_mode` text DEFAULT 'memory' NOT NULL,
	`store_transcript` integer DEFAULT 0 NOT NULL,
	`is_host_interactive` integer DEFAULT 0 NOT NULL,
	`isolation_verified` integer DEFAULT 0 NOT NULL,
	`linked_task_id` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_external_sessions_dedupe` ON `external_sessions` (`source`, `external_session_id`);--> statement-breakpoint
CREATE INDEX `idx_external_sessions_source` ON `external_sessions` (`source`);--> statement-breakpoint
CREATE INDEX `idx_external_sessions_state` ON `external_sessions` (`normalized_state`);--> statement-breakpoint
CREATE TABLE `external_session_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`action_type` text NOT NULL,
	`direction` text NOT NULL,
	`content` text,
	`status` text NOT NULL,
	`error_code` text,
	`path_kind` text NOT NULL,
	`fallback_note` text,
	`confirmation_kind` text,
	`created_at` text NOT NULL,
	`delivered_at` text,
	FOREIGN KEY (`session_id`) REFERENCES `external_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_external_session_messages_session_id` ON `external_session_messages` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_external_session_messages_status` ON `external_session_messages` (`status`);--> statement-breakpoint
CREATE TABLE `external_session_events` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`source_record_id` text,
	`parent_id` text,
	`record_type` text NOT NULL,
	`role` text,
	`kind` text NOT NULL,
	`content` text,
	`cwd` text,
	`source_ts` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `external_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_external_session_events_dedupe` ON `external_session_events` (`session_id`, `dedupe_key`);--> statement-breakpoint
CREATE INDEX `idx_external_session_events_session_id` ON `external_session_events` (`session_id`);
