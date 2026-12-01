"""Internal signing service. Only the application server calls it (every request carries an HMAC made with STORAGE_SERVICE_SECRET); keep it on a private network, never public."""
from __future__ import annotations

import hashlib
import hmac
import time
import uuid

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError

from .config import Settings
from .signer import Storage, StorageError

MAX_SKEW = 60  # seconds: a captured request cannot be replayed later


def create_app(settings: Settings | None = None, storage: Storage | None = None) -> FastAPI:
    cfg = settings or Settings.from_env()
    store = storage or Storage.create(cfg)
    app = FastAPI(title="Muhandes Manager storage signer", docs_url=None, redoc_url=None, openapi_url=None)

    async def authenticated(request: Request) -> bytes:
        ts, sig = request.headers.get("x-timestamp", ""), request.headers.get("x-signature", "")
        body = await request.body()
        if not ts.isdigit() or abs(time.time() - int(ts)) > MAX_SKEW:
            raise HTTPException(401, "STALE_OR_MISSING_TIMESTAMP")
        want = hmac.new(cfg.signing_secret.encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want, sig):
            raise HTTPException(401, "BAD_SIGNATURE")
        return body

    @app.exception_handler(StorageError)
    async def storage_error(_req: Request, e: StorageError):
        return JSONResponse({"error": {"code": e.code}}, status_code=e.status)

    @app.exception_handler(ValidationError)
    async def invalid(_req: Request, _e: ValidationError):
        return JSONResponse({"error": {"code": "INVALID_REQUEST"}}, status_code=422)   # details are not echoed back

    class Upload(BaseModel):
        companyId: uuid.UUID
        fileId: uuid.UUID
        contentType: str = Field(min_length=3, max_length=255)
        size: int = Field(gt=0)

    class Download(BaseModel):
        companyId: uuid.UUID
        fileId: uuid.UUID
        filename: str = Field(min_length=1, max_length=255)
        contentType: str | None = None
        inline: bool = False

    class Ref(BaseModel):
        companyId: uuid.UUID
        fileId: uuid.UUID

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    @app.post("/v1/upload-url")
    async def upload_url(body: bytes = Depends(authenticated)):
        m = Upload.model_validate_json(body)
        return store.presign_upload(str(m.companyId), str(m.fileId), m.contentType, m.size)

    @app.post("/v1/download-url")
    async def download_url(body: bytes = Depends(authenticated)):
        m = Download.model_validate_json(body)
        return store.presign_download(str(m.companyId), str(m.fileId), m.filename, m.contentType, m.inline)

    @app.post("/v1/head")
    async def head(body: bytes = Depends(authenticated)):
        m = Ref.model_validate_json(body)
        return store.head(str(m.companyId), str(m.fileId))

    @app.post("/v1/delete")
    async def delete(body: bytes = Depends(authenticated)):
        m = Ref.model_validate_json(body)
        return store.delete(str(m.companyId), str(m.fileId))

    return app
