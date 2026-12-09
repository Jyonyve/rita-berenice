CREATE TABLE "document_batch_preparation_aliases" (
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"client_request_id" text NOT NULL,
	"preparation_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "document_batch_preparations" (
	"preparation_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"character_id" text NOT NULL,
	"client_request_id" text NOT NULL,
	"operation" text NOT NULL,
	"fingerprint" text NOT NULL,
	"previous_request_id" text,
	"input" jsonb NOT NULL,
	"status" text NOT NULL,
	"batch_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "document_batch_preparations_status_check" CHECK ("document_batch_preparations"."status" in ('prepared', 'preparing', 'registered', 'outcome_unknown'))
);
--> statement-breakpoint
CREATE TABLE "document_batch_wire_events" (
	"batch_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"phase" text NOT NULL,
	"event" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "document_generation_requests" (
	"request_key" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"character_id" text NOT NULL,
	"client_request_id" text NOT NULL,
	"input_fingerprint" text NOT NULL,
	"replay_payload" jsonb,
	"status" text NOT NULL,
	"provider_request" jsonb,
	"operation_kind" text GENERATED ALWAYS AS (case when provider_request->>'operation' = 'rewrite' then 'rewrite' else 'generate' end) STORED,
	"raw_provider_request" text,
	"raw_provider_response" text,
	"raw_model_output" text,
	"provider_metadata" jsonb,
	"provider_attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" jsonb,
	"previous_request_key" text,
	"document_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "document_generation_requests_status_check" CHECK ("document_generation_requests"."status" in ('prepared', 'provider_started', 'response_saved', 'completed', 'outcome_unknown', 'provider_failed'))
);
--> statement-breakpoint
CREATE TABLE "document_request_claims" (
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"client_request_id" text NOT NULL,
	"mode" text NOT NULL,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "document_request_claims_mode_check" CHECK ("document_request_claims"."mode" in ('instant', 'batch'))
);
--> statement-breakpoint
ALTER TABLE "document_batch_jobs" ADD COLUMN "recovery_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_batch_jobs" ADD COLUMN "consecutive_failure_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_batch_preparation_aliases" ADD CONSTRAINT "document_batch_preparation_aliases_preparation_id_document_batch_preparations_preparation_id_fk" FOREIGN KEY ("preparation_id") REFERENCES "public"."document_batch_preparations"("preparation_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_batch_preparations" ADD CONSTRAINT "document_batch_preparations_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_batch_preparations" ADD CONSTRAINT "document_batch_preparations_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_batch_preparations" ADD CONSTRAINT "document_batch_preparations_character_id_characters_character_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("character_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_generation_requests" ADD CONSTRAINT "document_generation_requests_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_generation_requests" ADD CONSTRAINT "document_generation_requests_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_generation_requests" ADD CONSTRAINT "document_generation_requests_character_id_characters_character_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("character_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_request_claims" ADD CONSTRAINT "document_request_claims_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_request_claims" ADD CONSTRAINT "document_request_claims_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_batch_preparation_aliases_request_unique" ON "document_batch_preparation_aliases" USING btree ("user_id","session_id","client_request_id");--> statement-breakpoint
CREATE INDEX "document_batch_preparations_scope_idx" ON "document_batch_preparations" USING btree ("user_id","session_id","fingerprint");--> statement-breakpoint
CREATE INDEX "document_batch_preparations_history_idx" ON "document_batch_preparations" USING btree ("user_id","session_id","character_id","created_at","client_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_batch_wire_events_attempt_phase_unique" ON "document_batch_wire_events" USING btree ("attempt_id","phase");--> statement-breakpoint
CREATE INDEX "document_batch_wire_events_batch_created_idx" ON "document_batch_wire_events" USING btree ("batch_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_generation_requests_owner_request_unique" ON "document_generation_requests" USING btree ("user_id","session_id","client_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_generation_requests_parent_unique" ON "document_generation_requests" USING btree ("previous_request_key") WHERE "document_generation_requests"."previous_request_key" is not null;--> statement-breakpoint
CREATE INDEX "document_generation_requests_status_idx" ON "document_generation_requests" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "document_generation_requests_history_idx" ON "document_generation_requests" USING btree ("user_id","session_id","character_id","created_at","client_request_id");--> statement-breakpoint
CREATE INDEX "document_generation_requests_scope_fingerprint_idx" ON "document_generation_requests" USING btree ("user_id","session_id","input_fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "document_request_claims_owner_id_unique" ON "document_request_claims" USING btree ("user_id","session_id","client_request_id");