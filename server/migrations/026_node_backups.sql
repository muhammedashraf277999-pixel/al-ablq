-- Local backups on each Master Node: how many days copies are kept (chosen when the node is added, changeable later by the owner) and what the node last reported.
-- 0 = no backups. The node enforces the value on its own disk; the cloud only stores the owner's choice and the node's report.
ALTER TABLE node_enrollment_codes ADD COLUMN backup_days int NOT NULL DEFAULT 30 CHECK (backup_days IN (0, 7, 14, 30, 60, 90, 180, 365));
ALTER TABLE master_nodes
  ADD COLUMN backup_days int NOT NULL DEFAULT 30 CHECK (backup_days IN (0, 7, 14, 30, 60, 90, 180, 365)),
  ADD COLUMN backup_last_at timestamptz,
  ADD COLUMN backup_count int NOT NULL DEFAULT 0 CHECK (backup_count >= 0),
  ADD COLUMN backup_bytes bigint NOT NULL DEFAULT 0 CHECK (backup_bytes >= 0);
