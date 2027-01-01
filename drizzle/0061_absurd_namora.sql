CREATE TABLE "owner_page" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"html" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_page_one_row" CHECK ("owner_page"."id" = 1)
);
