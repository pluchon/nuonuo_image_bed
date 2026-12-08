DROP INDEX IF EXISTS "uk_library_root_category";--> statement-breakpoint
ALTER TABLE "library_root" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "public"."root_kind" RENAME TO "root_kind_old";--> statement-breakpoint
CREATE TYPE "public"."root_kind" AS ENUM('SOURCE', 'CATEGORY', 'INBOX');--> statement-breakpoint
ALTER TABLE "library_root" ALTER COLUMN "kind" TYPE "public"."root_kind" USING ("kind"::text::"public"."root_kind");--> statement-breakpoint
ALTER TABLE "library_root" ALTER COLUMN "kind" SET DEFAULT 'SOURCE';--> statement-breakpoint
DROP TYPE "public"."root_kind_old";--> statement-breakpoint
CREATE UNIQUE INDEX "uk_library_root_category" ON "library_root" USING btree ("kind") WHERE "library_root"."delete_state" = 0 and "library_root"."kind" = 'CATEGORY';--> statement-breakpoint
CREATE UNIQUE INDEX "uk_library_root_inbox" ON "library_root" USING btree ("kind") WHERE "library_root"."delete_state" = 0 and "library_root"."kind" = 'INBOX';
