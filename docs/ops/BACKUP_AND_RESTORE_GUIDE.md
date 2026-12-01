# Backup and Restore Guide

Backup: `deploy/backup.sh` — pg_dump of the database + files volume, encrypted with the key in `BACKUP_KEY_FILE`, rotated (`BACKUP_KEEP_DAYS`, never the newest 3), optional restore-verification into a scratch DB (`VERIFY_RESTORE=1`), optional off-site hook (`OFFSITE_CMD`).
Restore: `deploy/restore.sh <file>` — only after owner approval; restores into a new database first, checks, then switch.
Master nodes also upload their own backups; Operations shows the age and alerts `backup_stale`.
Rules: 3-2-1 (3 copies, 2 media, 1 off-site); keep the key separately; test a restore monthly and write the date down. A backup never restored is an assumption.
