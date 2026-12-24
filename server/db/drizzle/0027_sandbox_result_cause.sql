ALTER TABLE "sandbox_results" ADD COLUMN "cause" text;--> statement-breakpoint
ALTER TABLE "sandbox_results" ADD COLUMN "cause_evidence" jsonb;--> statement-breakpoint
ALTER TABLE "sandbox_results" ADD CONSTRAINT "sandbox_results_cause_check" CHECK ("sandbox_results"."cause" is null
          or "sandbox_results"."cause" in ('source_change','test_change','flaky','unproven'));