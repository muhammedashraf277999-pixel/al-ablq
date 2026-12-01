"""Settings come only from the environment: nothing secret is ever written in code or returned by an endpoint."""
from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    endpoint_url: str | None        # Cloudflare R2: https://<account-id>.r2.cloudflarestorage.com ; AWS S3: leave empty
    bucket: str
    access_key_id: str
    secret_access_key: str
    region: str                     # R2 uses "auto"
    signing_secret: str             # shared with the application server: it signs every request to this service
    upload_ttl: int = 300           # seconds a presigned upload link works
    download_ttl: int = 120         # seconds a presigned download link works
    max_upload_bytes: int = 500 * 1024 * 1024

    @staticmethod
    def from_env() -> "Settings":
        def need(name: str) -> str:
            v = os.environ.get(name, "").strip()
            if not v:
                raise RuntimeError(f"{name} is required")
            return v

        secret = need("STORAGE_SERVICE_SECRET")
        if len(secret) < 32:
            raise RuntimeError("STORAGE_SERVICE_SECRET must be at least 32 characters")
        return Settings(
            endpoint_url=os.environ.get("S3_ENDPOINT_URL") or None,
            bucket=need("S3_BUCKET"),
            access_key_id=need("S3_ACCESS_KEY_ID"),
            secret_access_key=need("S3_SECRET_ACCESS_KEY"),
            region=os.environ.get("S3_REGION", "auto"),
            signing_secret=secret,
            upload_ttl=int(os.environ.get("UPLOAD_URL_TTL", "300")),
            download_ttl=int(os.environ.get("DOWNLOAD_URL_TTL", "120")),
            max_upload_bytes=int(os.environ.get("MAX_UPLOAD_BYTES", str(500 * 1024 * 1024))),
        )
