import os
import uuid
from dataclasses import dataclass
from typing import Annotated, Iterator

import jwt
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.signer import Storage
from . import service
from .models import Base, Company, License
from .schemas import LicenseChange, PlanLimits, UploadRequest, UploadResponse, UsageResponse


@dataclass
class Principal:
    user_id: uuid.UUID
    company_id: uuid.UUID
    role: str            # 'user' | 'super_admin'


def build_app(database_url: str, jwt_secret: str, storage: Storage) -> FastAPI:
    engine = create_engine(database_url, pool_pre_ping=True)
    Session_ = sessionmaker(engine, expire_on_commit=False)
    Base.metadata.create_all(engine)                     # use Alembic in production
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def get_db() -> Iterator[Session]:
        with Session_() as s:
            yield s

    def principal(authorization: Annotated[str | None, Header()] = None) -> Principal:
        """HS256 token from the main app. The company comes from the TOKEN, never from the request body or URL."""
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(401, {"code": "UNAUTHENTICATED"})
        try:
            c = jwt.decode(authorization[7:], jwt_secret, algorithms=["HS256"], options={"require": ["exp", "sub", "company_id"]})
            return Principal(uuid.UUID(c["sub"]), uuid.UUID(c["company_id"]), c.get("role", "user"))
        except Exception:
            raise HTTPException(401, {"code": "UNAUTHENTICATED"}) from None

    def super_admin(p: Annotated[Principal, Depends(principal)]) -> Principal:
        if p.role != "super_admin":
            raise HTTPException(403, {"code": "FORBIDDEN"})
        return p

    Db = Annotated[Session, Depends(get_db)]; Me = Annotated[Principal, Depends(principal)]
    r = APIRouter(prefix="/v1")

    @r.post("/files/upload-url", response_model=UploadResponse, status_code=201)
    def upload_url(body: UploadRequest, db: Db, me: Me):
        file_id, link = service.reserve_upload(db, storage, me.company_id, me.user_id, body.filename, body.content_type, body.size_bytes)
        return UploadResponse(file_id=file_id, **link)

    @r.post("/files/{file_id}/confirm")
    def confirm(file_id: uuid.UUID, db: Db, me: Me):
        f = service.confirm_upload(db, storage, me.company_id, file_id, me.user_id)
        return {"file_id": f.id, "status": f.status.value, "size_bytes": f.size_bytes}

    @r.get("/files/{file_id}/download-url")
    def download(file_id: uuid.UUID, db: Db, me: Me):
        return service.download_link(db, storage, me.company_id, file_id)

    @r.delete("/files/{file_id}")
    def delete(file_id: uuid.UUID, db: Db, me: Me):
        service.delete_file(db, storage, me.company_id, file_id); return {"deleted": True}

    @r.get("/storage/usage", response_model=UsageResponse)
    def usage(db: Db, me: Me):
        c = db.get(Company, me.company_id)
        if c is None:
            raise HTTPException(404, {"code": "COMPANY_NOT_FOUND"})
        lim = c.effective_limit
        return UsageResponse(used_bytes=c.used_storage_bytes, limit_bytes=lim, max_file_size_bytes=c.license.max_file_size_bytes, percent=round(c.used_storage_bytes / lim * 100, 1), license=c.license.name)

    # ---- Super Admin ----
    @r.put("/admin/companies/{company_id}/license")
    def set_license(company_id: uuid.UUID, body: LicenseChange, db: Db, _: Annotated[Principal, Depends(super_admin)]):
        c = service.locked_company(db, company_id)
        if db.get(License, body.license_id) is None:
            raise HTTPException(404, {"code": "LICENSE_NOT_FOUND"})
        c.license_id = body.license_id; c.custom_storage_limit_bytes = body.custom_storage_limit_bytes; db.commit()
        return {"ok": True}

    @r.put("/admin/licenses/{license_id}")
    def set_limits(license_id: uuid.UUID, body: PlanLimits, db: Db, _: Annotated[Principal, Depends(super_admin)]):
        lic = db.get(License, license_id)
        if lic is None:
            raise HTTPException(404, {"code": "LICENSE_NOT_FOUND"})
        if body.storage_limit_bytes: lic.storage_limit_bytes = body.storage_limit_bytes
        if body.max_file_size_bytes: lic.max_file_size_bytes = body.max_file_size_bytes
        db.commit(); return {"ok": True}

    @r.get("/admin/licenses")
    def licenses(db: Db, _: Annotated[Principal, Depends(super_admin)]):
        return [{"id": l.id, "name": l.name, "storage_limit_bytes": l.storage_limit_bytes, "max_file_size_bytes": l.max_file_size_bytes} for l in db.execute(select(License)).scalars()]

    app.include_router(r)
    app.state.session_factory = Session_
    return app
