# storage-service (Python / boto3)
Signs presigned URLs for an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO). Only the Node server talks to it (HMAC-signed requests); browsers talk to the bucket.
Env: `S3_ENDPOINT_URL`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION` (R2: `auto`), `STORAGE_SERVICE_SECRET` (same value as the server's, ≥32 chars).
Run: `pip install -r requirements.txt && python -m app` (port 8090, private network only). Tests: `pip install -r requirements-dev.txt && python -m pytest -q`.
Bucket: private, Block Public Access on, CORS for your app origin (PUT, GET; headers content-type, content-length), lifecycle rule to delete incomplete uploads.

## quota/ — FastAPI reference for licence-based storage quotas (PostgreSQL + R2)
`quota/models.py` (License, Company with `used_storage_bytes` and `custom_storage_limit_bytes`, CompanyFile Pending/Active), `schemas.py`, `service.py` (row-locked reservation, confirm via HEAD, delete, stale-pending release), `api.py` (routers: upload-url, confirm, download-url, delete, usage, super-admin licence/limits). The company always comes from the signed token. Test: `python -m pytest tests/test_quota.py` (real PostgreSQL + moto; set `TEST_DATABASE_URL`). Variables: see `.env.example`.
The product itself enforces the same rules inside the Node server (plan `features.storageGb` / `features.maxFileMb`, per-company overrides in Studio, advisory-lock serialisation), see RELEASE-NOTES v67.
