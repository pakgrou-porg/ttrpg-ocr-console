-- Migration 0026: Phase 3 pgvector embeddings & HNSW cosine indexes
-- Adds:
--   CREATE EXTENSION IF NOT EXISTS vector;
--   content_summaries.embedding vector(768)
--   document_content_blocks.embedding vector(768)
--   document_content_blocks.embedding_status varchar(32)
--   HNSW cosine indexes (vector_cosine_ops) on content_summaries and document_content_blocks

CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
ALTER TABLE "content_summaries" ADD COLUMN IF NOT EXISTS "embedding" vector(768);
--> statement-breakpoint
ALTER TABLE "document_content_blocks" ADD COLUMN IF NOT EXISTS "embedding" vector(768);
--> statement-breakpoint
ALTER TABLE "document_content_blocks" ADD COLUMN IF NOT EXISTS "embedding_status" varchar(32) DEFAULT 'pending' NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "content_summaries_embedding_hnsw_idx"
  ON "content_summaries" USING hnsw ("embedding" vector_cosine_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dcb_embedding_hnsw_idx"
  ON "document_content_blocks" USING hnsw ("embedding" vector_cosine_ops);
