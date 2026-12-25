CREATE TABLE "routes" (
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"policy" text NOT NULL,
	CONSTRAINT "routes_team_id_name_pk" PRIMARY KEY("team_id","name"),
	CONSTRAINT "routes_policy_known" CHECK ("routes"."policy" IN ('cheapest', 'fastest', 'best-quality'))
);
--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "route" text;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "attempts" jsonb;--> statement-breakpoint
ALTER TABLE "routes" ADD CONSTRAINT "routes_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;