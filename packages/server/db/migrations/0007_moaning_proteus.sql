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
ALTER TABLE "recap_model_budgets" ADD CONSTRAINT "recap_model_budgets_session_id_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("session_id") ON DELETE cascade ON UPDATE no action;