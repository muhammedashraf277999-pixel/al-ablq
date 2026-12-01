-- Owner-chosen erasure (POST /data/erase) hard-deletes tasks and notifications; nothing else gains DELETE.
GRANT DELETE ON tasks, notifications TO folio_app;
