CREATE TABLE "humor_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"platform" text NOT NULL,
	"source" text DEFAULT 'bank' NOT NULL,
	"title" text,
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"summary" text,
	"tags" text[] DEFAULT '{}' NOT NULL,
	"analysis" jsonb,
	"trend_month" text,
	"watched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "humor_entries_user_url_unique" UNIQUE("user_id","url")
);
--> statement-breakpoint
ALTER TABLE "humor_entries" ADD CONSTRAINT "humor_entries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "humor_entries_user_created_idx" ON "humor_entries" USING btree ("user_id","created_at" DESC NULLS LAST);