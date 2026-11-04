CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "auth_identities" (
	"auth_namespace" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_identities_auth_namespace_provider_user_id_pk" PRIMARY KEY("auth_namespace","provider_user_id")
);
--> statement-breakpoint
CREATE TABLE "background_jobs" (
	"job_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"input" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"error" text,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "characters" (
	"character_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"show_name" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_turns" (
	"chat_turn_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"character_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"user_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "credentials" (
	"user_id" text PRIMARY KEY NOT NULL,
	"encrypted_data" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "document_batch_items" (
	"item_id" text PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"prompt_snapshot" jsonb NOT NULL,
	"schema_snapshot" jsonb NOT NULL,
	"input_snapshot" jsonb NOT NULL,
	"source_refs_snapshot" jsonb NOT NULL,
	"original_document_id" text,
	"original_revision" integer,
	"provider_result" jsonb,
	"raw_output" text,
	"error_summary" text,
	"failure_kind" text DEFAULT 'none' NOT NULL,
	"applied_document_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "document_batch_jobs" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"operation" text NOT NULL,
	"platform" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"status" text NOT NULL,
	"client_request_id" text NOT NULL,
	"external_batch_id" text,
	"submit_intent_at" timestamp with time zone,
	"worker_sequence" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone,
	"retry_disposition" text DEFAULT 'none' NOT NULL,
	"failure_kind" text DEFAULT 'none' NOT NULL,
	"notification_acknowledged_at" timestamp with time zone,
	"terminal_at" timestamp with time zone,
	"error_summary" text,
	"model_snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"document_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"character_id" text NOT NULL,
	"origin" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"retrieval_enabled" boolean DEFAULT false NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "documents_origin_check" CHECK ("documents"."origin" in ('manual', 'generated')),
	CONSTRAINT "documents_status_check" CHECK ("documents"."status" in ('draft', 'approved', 'archived')),
	CONSTRAINT "documents_retrieval_requires_approval_check" CHECK (not "documents"."retrieval_enabled" or "documents"."status" = 'approved')
);
--> statement-breakpoint
CREATE TABLE "finalization_jobs" (
	"job_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"input" jsonb NOT NULL,
	"result" jsonb,
	"error" text,
	"error_code" text,
	"key_type" text,
	"resume_count" integer DEFAULT 0 NOT NULL,
	"locked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "histories" (
	"history_id" text PRIMARY KEY NOT NULL,
	"character_id" text NOT NULL,
	"user_id" text NOT NULL,
	"category" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lore_character_links" (
	"lore_id" text NOT NULL,
	"character_id" text NOT NULL,
	CONSTRAINT "lore_character_links_lore_id_character_id_pk" PRIMARY KEY("lore_id","character_id")
);
--> statement-breakpoint
CREATE TABLE "lores" (
	"lore_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text,
	"lore_type" text NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"generated_title" text DEFAULT '' NOT NULL,
	"content" text NOT NULL,
	"source" text,
	"retrieval_enabled" boolean DEFAULT false NOT NULL,
	"keyword_list" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"topic_list" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"entity_list" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lores_type_check" CHECK ("lores"."lore_type" in ('world', 'lore')),
	CONSTRAINT "lores_world_category_check" CHECK (("lores"."lore_type" = 'world' and "lores"."category" = 'World') or ("lores"."lore_type" = 'lore' and "lores"."category" <> 'World')),
	CONSTRAINT "lores_session_length_check" CHECK ("lores"."session_id" is null or (char_length("lores"."title") between 1 and 100 and char_length("lores"."content") between 1 and 1500))
);
--> statement-breakpoint
CREATE TABLE "memory_embeddings" (
	"embedding_id" text PRIMARY KEY NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"content_type" text NOT NULL,
	"user_id" text NOT NULL,
	"character_id" text,
	"session_id" text,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"embedding_model" text NOT NULL,
	"embedding_version" integer DEFAULT 1 NOT NULL,
	"embedding" vector(3072) NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"profile_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"show_name" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recap_edit_intents" (
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"window_start" integer NOT NULL,
	"window_end" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"purpose" text DEFAULT 'local_edit' NOT NULL,
	"edited_sources" jsonb NOT NULL,
	"status" text DEFAULT 'awaiting_finalization' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "recap_edit_intents_session_id_window_start_pk" PRIMARY KEY("session_id","window_start"),
	CONSTRAINT "recap_edit_window_check" CHECK ("recap_edit_intents"."window_start" >= 0 and "recap_edit_intents"."window_start" % 4 = 0 and "recap_edit_intents"."window_end" = "recap_edit_intents"."window_start" + 3),
	CONSTRAINT "recap_edit_revision_check" CHECK ("recap_edit_intents"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "recap_model_budgets" (
	"session_id" text NOT NULL,
	"window_start" integer NOT NULL,
	"kind" text NOT NULL,
	"input_version" text NOT NULL,
	"requests" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recap_model_budgets_session_id_window_start_kind_input_version_pk" PRIMARY KEY("session_id","window_start","kind","input_version"),
	CONSTRAINT "recap_model_budgets_kind_check" CHECK ("recap_model_budgets"."kind" in ('factual', 'relationship')),
	CONSTRAINT "recap_model_budgets_requests_check" CHECK ("recap_model_budgets"."requests" between 1 and 3)
);
--> statement-breakpoint
CREATE TABLE "recaps" (
	"recap_id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"character_id" text NOT NULL,
	"user_id" text NOT NULL,
	"recap_type" text NOT NULL,
	"turn_start" integer NOT NULL,
	"turn_end" integer NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relationship_recap_assessments" (
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"window_start" integer NOT NULL,
	"window_end" integer NOT NULL,
	"source_turn_start" integer NOT NULL,
	"source_turn_end" integer NOT NULL,
	"source_hash" text NOT NULL,
	"assessment_version" integer NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"previous_recap_id" text,
	"previous_recap_updated_at" timestamp with time zone,
	"previous_recap_hash" text,
	"previous_observation_hash" text,
	"observation" jsonb,
	"legacy_contract" jsonb,
	"outcome" text NOT NULL,
	"recap_id" text,
	"completed_at" timestamp with time zone NOT NULL,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "relationship_recap_assessments_session_id_window_start_pk" PRIMARY KEY("session_id","window_start"),
	CONSTRAINT "relationship_recap_assessment_window_check" CHECK ("relationship_recap_assessments"."assessment_version" = 0 or ("relationship_recap_assessments"."window_start" >= 0 and "relationship_recap_assessments"."window_start" % 4 = 0 and "relationship_recap_assessments"."window_end" = "relationship_recap_assessments"."window_start" + 3 and "relationship_recap_assessments"."source_turn_start" >= 0 and "relationship_recap_assessments"."source_turn_start" <= "relationship_recap_assessments"."window_start" and "relationship_recap_assessments"."source_turn_end" = "relationship_recap_assessments"."window_end" and "relationship_recap_assessments"."revision" > 0)),
	CONSTRAINT "relationship_recap_assessment_outcome_check" CHECK (("relationship_recap_assessments"."outcome" = 'changed' and "relationship_recap_assessments"."recap_id" is not null)
        or ("relationship_recap_assessments"."outcome" in ('unchanged', 'uncertain', 'no_signal') and "relationship_recap_assessments"."recap_id" is null))
);
--> statement-breakpoint
CREATE TABLE "relationship_recap_pending_windows" (
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"window_start" integer NOT NULL,
	"window_end" integer NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "relationship_recap_pending_windows_session_id_window_start_pk" PRIMARY KEY("session_id","window_start"),
	CONSTRAINT "relationship_recap_pending_window_check" CHECK ("relationship_recap_pending_windows"."window_end" = "relationship_recap_pending_windows"."window_start" + 3)
);
--> statement-breakpoint
CREATE TABLE "relationship_recap_states" (
	"session_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"pending_from" integer,
	"pending_through" integer,
	"completed_through" integer DEFAULT -1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"character_id" text NOT NULL,
	"profile_id" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "temp_chat_turns" (
	"session_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"user_id" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "temp_chat_turns_session_id_sequence_pk" PRIMARY KEY("session_id","sequence")
);
--> statement-breakpoint
CREATE TABLE "terms" (
	"term_id" text PRIMARY KEY NOT NULL,
	"term_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"character_id" text NOT NULL,
	"session_id" text,
	"korean_term" text NOT NULL,
	"english_term" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"user_id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"show_name" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_turns" ADD CONSTRAINT "chat_turns_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_batch_items" ADD CONSTRAINT "document_batch_items_batch_id_document_batch_jobs_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."document_batch_jobs"("batch_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_character_id_characters_character_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("character_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lore_character_links" ADD CONSTRAINT "lore_character_links_lore_id_lores_lore_id_fk" FOREIGN KEY ("lore_id") REFERENCES "public"."lores"("lore_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "lores" ADD CONSTRAINT "lores_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lores" ADD CONSTRAINT "lores_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recap_edit_intents" ADD CONSTRAINT "recap_edit_intents_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recap_model_budgets" ADD CONSTRAINT "recap_model_budgets_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recaps" ADD CONSTRAINT "recaps_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relationship_recap_assessments" ADD CONSTRAINT "relationship_recap_assessments_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relationship_recap_pending_windows" ADD CONSTRAINT "relationship_recap_pending_windows_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relationship_recap_states" ADD CONSTRAINT "relationship_recap_states_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_character_id_characters_character_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("character_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "temp_chat_turns" ADD CONSTRAINT "temp_chat_turns_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_identities_namespace_user_unique" ON "auth_identities" USING btree ("auth_namespace","user_id");--> statement-breakpoint
CREATE INDEX "auth_identities_user_id_idx" ON "auth_identities" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "background_jobs_claim_idx" ON "background_jobs" USING btree ("kind","status","lease_until");--> statement-breakpoint
CREATE INDEX "characters_user_id_idx" ON "characters" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "characters_show_name_idx" ON "characters" USING btree ("show_name");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_turns_session_sequence_unique" ON "chat_turns" USING btree ("session_id","sequence");--> statement-breakpoint
CREATE INDEX "chat_turns_character_id_idx" ON "chat_turns" USING btree ("character_id");--> statement-breakpoint
CREATE INDEX "document_batch_items_parent_idx" ON "document_batch_items" USING btree ("batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_batch_items_parent_item_unique" ON "document_batch_items" USING btree ("batch_id","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_batch_jobs_user_request_unique" ON "document_batch_jobs" USING btree ("user_id","client_request_id");--> statement-breakpoint
CREATE INDEX "document_batch_jobs_owner_created_idx" ON "document_batch_jobs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "document_batch_jobs_pending_idx" ON "document_batch_jobs" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "documents_user_session_idx" ON "documents" USING btree ("user_id","session_id");--> statement-breakpoint
CREATE INDEX "documents_retrieval_idx" ON "documents" USING btree ("user_id","session_id","status","retrieval_enabled");--> statement-breakpoint
CREATE INDEX "finalization_jobs_status_idx" ON "finalization_jobs" USING btree ("status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "finalization_jobs_session_sequence_unique" ON "finalization_jobs" USING btree ("session_id","sequence");--> statement-breakpoint
CREATE INDEX "histories_character_id_idx" ON "histories" USING btree ("character_id");--> statement-breakpoint
CREATE INDEX "lore_character_links_character_idx" ON "lore_character_links" USING btree ("character_id","lore_id");--> statement-breakpoint
CREATE INDEX "lores_user_session_idx" ON "lores" USING btree ("user_id","session_id");--> statement-breakpoint
CREATE INDEX "lores_retrieval_scope_idx" ON "lores" USING btree ("user_id","session_id","category") WHERE "lores"."retrieval_enabled" = true;--> statement-breakpoint
CREATE INDEX "memory_embeddings_source_idx" ON "memory_embeddings" USING btree ("source_type","source_id");--> statement-breakpoint
CREATE INDEX "memory_embeddings_session_idx" ON "memory_embeddings" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "memory_embeddings_character_idx" ON "memory_embeddings" USING btree ("character_id");--> statement-breakpoint
CREATE INDEX "memory_embeddings_hnsw_idx" ON "memory_embeddings" USING hnsw (("embedding"::halfvec(3072)) halfvec_cosine_ops);--> statement-breakpoint
CREATE INDEX "profiles_user_id_idx" ON "profiles" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "profiles_session_id_unique" ON "profiles" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "recaps_session_type_idx" ON "recaps" USING btree ("session_id","recap_type");--> statement-breakpoint
CREATE INDEX "relationship_recap_assessment_scope_idx" ON "relationship_recap_assessments" USING btree ("session_id","user_id","window_start");--> statement-breakpoint
CREATE INDEX "relationship_recap_pending_scope_idx" ON "relationship_recap_pending_windows" USING btree ("session_id","user_id","window_start");--> statement-breakpoint
CREATE INDEX "relationship_recap_states_pending_idx" ON "relationship_recap_states" USING btree ("pending_from");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_character_id_idx" ON "sessions" USING btree ("character_id");--> statement-breakpoint
CREATE INDEX "temp_chat_turns_user_id_idx" ON "temp_chat_turns" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "terms_character_id_idx" ON "terms" USING btree ("character_id");--> statement-breakpoint
CREATE INDEX "terms_session_id_idx" ON "terms" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "terms_scope_korean_unique" ON "terms" USING btree ("term_type","scope_id","korean_term");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "users" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "users_show_name_unique" ON "users" USING btree ("show_name");