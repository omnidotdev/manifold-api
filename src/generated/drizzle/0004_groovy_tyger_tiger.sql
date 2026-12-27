ALTER TABLE "api_token" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "trusted_publisher" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "namespace" ADD COLUMN "frozen_at" timestamp(6) with time zone;