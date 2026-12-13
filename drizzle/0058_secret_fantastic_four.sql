CREATE TABLE "humor_playlists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"platform" text NOT NULL,
	"title" text,
	"note" text,
	"last_synced_at" timestamp with time zone,
	"last_sync_status" text,
	"last_sync_error" text,
	"item_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "humor_playlists_user_url_unique" UNIQUE("user_id","url")
);
--> statement-breakpoint
ALTER TABLE "humor_playlists" ADD CONSTRAINT "humor_playlists_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "humor_playlists_user_created_idx" ON "humor_playlists" USING btree ("user_id","created_at" DESC NULLS LAST);