-- Migration 034: documents may live in an S3-compatible bucket (Cloudflare R2, ...) instead of the local encrypted disk.
-- storage = 'LOCAL' keeps the old behaviour; 'S3' means the bytes are only in the bucket under companies/<company_id>/<document_id>.
ALTER TABLE documents ADD COLUMN storage text NOT NULL DEFAULT 'LOCAL' CHECK (storage IN ('LOCAL','S3'));
