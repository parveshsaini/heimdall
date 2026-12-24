CREATE TABLE "traces" (
	"id" uuid PRIMARY KEY NOT NULL,
	"team_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"requested_model" text,
	"provider" text,
	"model" text,
	"stream" boolean,
	"status" integer NOT NULL,
	"error" text,
	"duration_ms" integer NOT NULL,
	"first_token_ms" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer
);
--> statement-breakpoint
ALTER TABLE "traces" ADD CONSTRAINT "traces_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;