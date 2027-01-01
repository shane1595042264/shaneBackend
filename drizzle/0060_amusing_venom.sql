CREATE TABLE "paid_usage" (
	"day" date NOT NULL,
	"service" varchar(20) NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "paid_usage_day_service_pk" PRIMARY KEY("day","service")
);
