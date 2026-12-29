CREATE TABLE "mcp_ai_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"task_type" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"system_instruction" text,
	"prompt" text NOT NULL,
	"response_mime_type" text DEFAULT 'text/plain' NOT NULL,
	"response_schema_json" text,
	"attachments_json" text,
	"metadata_json" text,
	"claimed_by" text,
	"claimed_at" bigint,
	"lease_expires_at" bigint,
	"result_text" text,
	"model_used" text,
	"error" text,
	"expires_at" bigint NOT NULL,
	"created_at" bigint DEFAULT (extract(epoch from now()) * 1000)::bigint NOT NULL,
	"updated_at" bigint DEFAULT (extract(epoch from now()) * 1000)::bigint NOT NULL,
	"completed_at" bigint
);
--> statement-breakpoint
CREATE TABLE "mcp_clients" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"client_name" text NOT NULL,
	"agent_type" text DEFAULT 'mcp' NOT NULL,
	"client_version" text,
	"model" text,
	"last_seen_at" bigint NOT NULL,
	"created_at" bigint DEFAULT (extract(epoch from now()) * 1000)::bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_ai_tasks" ADD CONSTRAINT "mcp_ai_tasks_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_clients" ADD CONSTRAINT "mcp_clients_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_mcp_ai_tasks_user_status_created" ON "mcp_ai_tasks" USING btree ("user_id","status","created_at");--> statement-breakpoint
CREATE INDEX "idx_mcp_ai_tasks_status_expires" ON "mcp_ai_tasks" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "idx_mcp_clients_user_last_seen" ON "mcp_clients" USING btree ("user_id","last_seen_at");