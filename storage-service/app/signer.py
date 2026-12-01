"""Presigned-URL logic. The browser talks to the storage directly with these links; the application server never carries a file.

Rules that make the files private and separate per company:
  * the object key is built HERE from validated UUIDs: ``companies/<company_id>/<file_id>``. A file name chosen by a user is never part of a key;
  * every operation re-checks that the key is inside the requesting company's prefix;
  * links are short-lived (minutes) and signed for one object and one method; the bucket itself must stay private (no public access, no public ACL, no custom public domain).
"""
from __future__ import annotations

import re
import unicodedata
import uuid
from dataclasses import dataclass
from urllib.parse import quote

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError

from .config import Settings

CONTENT_TYPE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}$")


class StorageError(Exception):
    def __init__(self, code: str, status: int = 400):
        super().__init__(code)
        self.code, self.status = code, status


def _uuid(value: str | uuid.UUID, what: str) -> str:
    try:
        return str(uuid.UUID(str(value)))   # normalised lower-case canonical form: no ".." , no slashes, nothing else can get through
    except ValueError:
        raise StorageError(f"BAD_{what}") from None


def object_key(company_id: str | uuid.UUID, file_id: str | uuid.UUID) -> str:
    return f"companies/{_uuid(company_id, 'COMPANY_ID')}/{_uuid(file_id, 'FILE_ID')}"


def assert_in_company(key: str, company_id: str | uuid.UUID) -> None:
    if not key.startswith(f"companies/{_uuid(company_id, 'COMPANY_ID')}/"):
        raise StorageError("KEY_OUTSIDE_COMPANY", 403)


def safe_filename(name: str) -> str:
    """The name the browser will save the file under (Content-Disposition). It never touches the object key."""
    n = unicodedata.normalize("NFC", name)
    n = re.sub(r'[\x00-\x1f\x7f\\/:*?"<>|]+', "_", n).strip(" .") or "file"
    return n[:180]


@dataclass
class Storage:
    cfg: Settings
    client: object

    @staticmethod
    def create(cfg: Settings) -> "Storage":
        client = boto3.client(
            "s3", endpoint_url=cfg.endpoint_url, region_name=cfg.region, aws_access_key_id=cfg.access_key_id, aws_secret_access_key=cfg.secret_access_key,
            config=Config(signature_version="s3v4", s3={"addressing_style": "path"}, retries={"max_attempts": 3, "mode": "standard"}, connect_timeout=5, read_timeout=15),
        )
        return Storage(cfg, client)

    def presign_upload(self, company_id: str, file_id: str, content_type: str, size: int) -> dict:
        if not CONTENT_TYPE_RE.match(content_type):
            raise StorageError("BAD_CONTENT_TYPE")
        if size <= 0 or size > self.cfg.max_upload_bytes:
            raise StorageError("BAD_SIZE", 413)
        key = object_key(company_id, file_id)
        # ContentType and ContentLength are part of the signature: the browser must send exactly this type and exactly this many bytes, or the storage refuses the upload
        url = self.client.generate_presigned_url(
            "put_object", Params={"Bucket": self.cfg.bucket, "Key": key, "ContentType": content_type, "ContentLength": size},
            ExpiresIn=self.cfg.upload_ttl, HttpMethod="PUT",
        )
        return {"url": url, "method": "PUT", "headers": {"Content-Type": content_type}, "key": key, "expiresIn": self.cfg.upload_ttl}

    def presign_download(self, company_id: str, file_id: str, filename: str, content_type: str | None = None, inline: bool = False) -> dict:
        key = object_key(company_id, file_id)
        disp = ("inline" if inline else "attachment") + "; filename*=UTF-8''" + quote(safe_filename(filename), safe="")
        params = {"Bucket": self.cfg.bucket, "Key": key, "ResponseContentDisposition": disp, "ResponseCacheControl": "private, no-store"}
        if content_type and CONTENT_TYPE_RE.match(content_type):
            params["ResponseContentType"] = content_type
        url = self.client.generate_presigned_url("get_object", Params=params, ExpiresIn=self.cfg.download_ttl, HttpMethod="GET")
        return {"url": url, "method": "GET", "key": key, "expiresIn": self.cfg.download_ttl}

    def head(self, company_id: str, file_id: str) -> dict:
        key = object_key(company_id, file_id)
        try:
            r = self.client.head_object(Bucket=self.cfg.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return {"exists": False}
            raise StorageError("STORAGE_UNAVAILABLE", 502) from None
        return {"exists": True, "size": int(r["ContentLength"]), "etag": str(r.get("ETag", "")).strip('"')}

    def delete(self, company_id: str, file_id: str) -> dict:
        key = object_key(company_id, file_id)
        try:
            self.client.delete_object(Bucket=self.cfg.bucket, Key=key)
        except ClientError:
            raise StorageError("STORAGE_UNAVAILABLE", 502) from None
        return {"deleted": True}
