ALTER TABLE "ingestion_jobs" ADD COLUMN IF NOT EXISTS "target_stages" jsonb;
ALTER TABLE "ingestion_jobs" ADD COLUMN IF NOT EXISTS "stop_after_stage" varchar(64);
ALTER TABLE "ingestion_jobs" ADD COLUMN IF NOT EXISTS "held_at_stage" varchar(64);
ALTER TABLE "document_pages" ADD COLUMN IF NOT EXISTS "layout_metadata" jsonb;
ALTER TABLE "document_pages" ADD COLUMN IF NOT EXISTS "stages_completed" jsonb DEFAULT '[]'::jsonb;
ALTER TABLE "content_summaries" ADD COLUMN IF NOT EXISTS "page_segments" jsonb;
