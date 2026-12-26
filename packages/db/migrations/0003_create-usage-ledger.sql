CREATE TABLE "usage_ledger" (
	"request_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"team_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"cached_tokens" integer NOT NULL,
	"cache_write_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"estimated" boolean NOT NULL,
	"usd_to_inr" double precision NOT NULL,
	"cost_micro_inr" bigint NOT NULL,
	CONSTRAINT "usage_ledger_request_id_attempt_pk" PRIMARY KEY("request_id","attempt")
);
--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "budget_tokens" bigint;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "cost_micro_inr" bigint;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_ledger_team_started_at" ON "usage_ledger" USING btree ("team_id","started_at");--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_budget_tokens_not_negative" CHECK ("teams"."budget_tokens" >= 0);