ALTER TABLE "process_run" ADD COLUMN "starter_subject" text GENERATED ALWAYS AS (("starter" ->> 'subject')) STORED;--> statement-breakpoint
CREATE INDEX "process_run_starter_created_idx" ON "process_run" USING btree ("starter_subject","created_at","id");--> statement-breakpoint
CREATE INDEX "process_run_created_idx" ON "process_run" USING btree ("created_at","id");