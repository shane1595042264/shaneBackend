CREATE TABLE "wheel_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"entries" text[] DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wheel_templates" ADD CONSTRAINT "wheel_templates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wheel_templates_user_name_lower_idx" ON "wheel_templates" USING btree ("user_id",lower("name"));--> statement-breakpoint
CREATE INDEX "wheel_templates_user_updated_idx" ON "wheel_templates" USING btree ("user_id","updated_at" DESC NULLS LAST);