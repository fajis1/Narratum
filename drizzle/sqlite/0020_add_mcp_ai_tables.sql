CREATE TABLE `mcp_ai_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`task_type` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`system_instruction` text,
	`prompt` text NOT NULL,
	`response_mime_type` text DEFAULT 'text/plain' NOT NULL,
	`response_schema_json` text,
	`attachments_json` text,
	`metadata_json` text,
	`claimed_by` text,
	`claimed_at` integer,
	`lease_expires_at` integer,
	`result_text` text,
	`model_used` text,
	`error` text,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_mcp_ai_tasks_user_status_created` ON `mcp_ai_tasks` (`user_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_mcp_ai_tasks_status_expires` ON `mcp_ai_tasks` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `mcp_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_name` text NOT NULL,
	`agent_type` text DEFAULT 'mcp' NOT NULL,
	`client_version` text,
	`model` text,
	`last_seen_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_mcp_clients_user_last_seen` ON `mcp_clients` (`user_id`,`last_seen_at`);