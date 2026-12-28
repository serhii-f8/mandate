CREATE TABLE "trigger_notification" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trigger_id" text NOT NULL,
	"process_id" text NOT NULL,
	"reason" text NOT NULL,
	"day" date NOT NULL,
	"target" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "trigger_notification_reason_check" CHECK ("trigger_notification"."reason" IN ('previous_run_running', 'policy_denied', 'invalid_input')),
	CONSTRAINT "trigger_notification_state_check" CHECK ("trigger_notification"."state" IN ('pending', 'sent', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_notification_producer_key" ON "trigger_notification" USING btree ("trigger_id","reason","day","target");--> statement-breakpoint
CREATE INDEX "trigger_notification_due_idx" ON "trigger_notification" USING btree ("next_attempt_at") WHERE "trigger_notification"."state" = 'pending';