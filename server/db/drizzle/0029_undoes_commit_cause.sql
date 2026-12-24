ALTER TABLE "sandbox_results" DROP CONSTRAINT "sandbox_results_cause_check";--> statement-breakpoint
ALTER TABLE "sandbox_results" ADD CONSTRAINT "sandbox_results_cause_check" CHECK ("sandbox_results"."cause" is null
          or "sandbox_results"."cause" in ('source_change','test_change','undoes_commit','copied_value','flaky','unproven'));