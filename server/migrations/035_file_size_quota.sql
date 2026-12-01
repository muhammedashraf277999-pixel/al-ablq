-- Migration 035: a per-company override of the single-file size limit (the plan's features.maxFileMb applies when this is NULL).
ALTER TABLE tenant_quotas ADD COLUMN max_file_mb integer CHECK (max_file_mb > 0);
