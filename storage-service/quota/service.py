import re
import unicodedata
import uuid
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.signer import Storage, StorageError
from .models import Company, CompanyFile, FileStatus

DOWNLOAD_TTL = 15 * 60          # temporary read links live 15 minutes
UPLOAD_TTL = 5 * 60


def err(status: int, code: str, msg: str) -> HTTPException:
    return HTTPException(status, {"code": code, "message": msg})


def safe_name(name: str) -> str:
    n = unicodedata.normalize("NFKC", name).replace("\\", "/").split("/")[-1]
    n = re.sub(r"[^\w.\- ]+", "_", n, flags=re.UNICODE).strip(" .") or "file"
    return n[-120:]


def make_key(company_id: uuid.UUID, file_id: uuid.UUID, filename: str, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    return f"company_{company_id}/{now:%Y}/{now:%m}/{file_id}_{safe_name(filename)}"


def locked_company(db: Session, company_id: uuid.UUID) -> Company:
    """Row lock: simultaneous uploads of one company queue here, so two of them can never both squeeze under the limit."""
    c = db.execute(select(Company).where(Company.id == company_id).with_for_update()).scalar_one_or_none()
    if c is None:
        raise err(404, "COMPANY_NOT_FOUND", "Company not found")
    return c


def reserve_upload(db: Session, storage: Storage, company_id: uuid.UUID, user_id: uuid.UUID, filename: str, content_type: str, size: int):
    c = locked_company(db, company_id)
    if size > c.license.max_file_size_bytes:
        raise err(413, "FILE_TOO_LARGE", f"File exceeds the {c.license.name} plan limit of {c.license.max_file_size_bytes} bytes per file.")
    if c.used_storage_bytes + size > c.effective_limit:
        raise err(403, "STORAGE_QUOTA_EXCEEDED", "Storage quota exhausted. Upgrade the licence or free some space.")
    file_id = uuid.uuid4(); key = make_key(company_id, file_id, filename)
    db.add(CompanyFile(id=file_id, company_id=company_id, object_key=key, filename=safe_name(filename), content_type=content_type, size_bytes=size, uploaded_by=user_id))
    c.used_storage_bytes += size                      # reserved now; given back if the upload never completes or fails verification
    link = presign_put(storage, key, content_type, size)
    db.commit()                                       # the lock is released only after the reservation is durable
    return file_id, link


def presign_put(storage: Storage, key: str, content_type: str, size: int) -> dict:
    url = storage.client.generate_presigned_url(
        "put_object", Params={"Bucket": storage.cfg.bucket, "Key": key, "ContentType": content_type, "ContentLength": size}, ExpiresIn=UPLOAD_TTL, HttpMethod="PUT")
    return {"url": url, "method": "PUT", "headers": {"Content-Type": content_type, "Content-Length": str(size)}, "expires_in": UPLOAD_TTL}


def confirm_upload(db: Session, storage: Storage, company_id: uuid.UUID, file_id: uuid.UUID, user_id: uuid.UUID) -> CompanyFile:
    c = locked_company(db, company_id)
    f = db.execute(select(CompanyFile).where(CompanyFile.id == file_id, CompanyFile.company_id == company_id).with_for_update()).scalar_one_or_none()
    if f is None or f.uploaded_by != user_id:
        raise err(404, "FILE_NOT_FOUND", "File not found")
    if f.status == FileStatus.active:
        return f
    try:
        head = storage.client.head_object(Bucket=storage.cfg.bucket, Key=f.object_key)
    except Exception:
        raise err(409, "UPLOAD_INCOMPLETE", "The file is not in storage yet.") from None
    real = int(head["ContentLength"])
    if real != f.size_bytes:                          # the signed length forces equality; anything else is rejected and the object removed
        storage.client.delete_object(Bucket=storage.cfg.bucket, Key=f.object_key)
        c.used_storage_bytes -= f.size_bytes; db.delete(f); db.commit()
        raise err(409, "SIZE_MISMATCH", "Uploaded size differs from the declared size.")
    f.status = FileStatus.active; db.commit()
    return f


def download_link(db: Session, storage: Storage, company_id: uuid.UUID, file_id: uuid.UUID) -> dict:
    f = db.execute(select(CompanyFile).where(CompanyFile.id == file_id, CompanyFile.company_id == company_id, CompanyFile.status == FileStatus.active)).scalar_one_or_none()
    if f is None:
        raise err(404, "FILE_NOT_FOUND", "File not found")      # another company's file looks exactly like a missing one
    url = storage.client.generate_presigned_url("get_object", Params={
        "Bucket": storage.cfg.bucket, "Key": f.object_key, "ResponseContentDisposition": f"attachment; filename*=UTF-8''{__import__('urllib.parse').parse.quote(f.filename)}",
        "ResponseCacheControl": "private, no-store"}, ExpiresIn=DOWNLOAD_TTL)
    return {"url": url, "expires_in": DOWNLOAD_TTL}


def delete_file(db: Session, storage: Storage, company_id: uuid.UUID, file_id: uuid.UUID) -> None:
    c = locked_company(db, company_id)
    f = db.execute(select(CompanyFile).where(CompanyFile.id == file_id, CompanyFile.company_id == company_id).with_for_update()).scalar_one_or_none()
    if f is None:
        raise err(404, "FILE_NOT_FOUND", "File not found")
    try:
        storage.client.delete_object(Bucket=storage.cfg.bucket, Key=f.object_key)
    except Exception:
        raise err(502, "STORAGE_UNAVAILABLE", "Could not delete from storage; nothing was changed.") from None
    c.used_storage_bytes = max(0, c.used_storage_bytes - f.size_bytes); db.delete(f); db.commit()


def release_stale_pending(db: Session, storage: Storage, older_than_minutes: int = 60) -> int:
    """Run periodically: uploads that never completed give their reserved space back (and their partial object is removed)."""
    from datetime import timedelta
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=older_than_minutes); n = 0
    for f in db.execute(select(CompanyFile).where(CompanyFile.status == FileStatus.pending, CompanyFile.created_at < cutoff)).scalars().all():
        c = locked_company(db, f.company_id)
        try:
            storage.client.delete_object(Bucket=storage.cfg.bucket, Key=f.object_key)
        except Exception:
            continue
        c.used_storage_bytes = max(0, c.used_storage_bytes - f.size_bytes); db.delete(f); db.commit(); n += 1
    return n
