import hashlib
import hmac
import json
import time
import uuid
from urllib.parse import parse_qs, unquote, urlparse

import boto3
import pytest
import requests
from fastapi.testclient import TestClient
from moto.server import ThreadedMotoServer

from app.config import Settings
from app.main import create_app
from app.signer import Storage, StorageError, assert_in_company, object_key, safe_filename

SECRET = "s" * 40
BUCKET = "files-test"


@pytest.fixture(scope="module")
def s3():
    srv = ThreadedMotoServer(port=0, verbose=False)
    srv.start()
    host, port = srv.get_host_and_port()
    endpoint = f"http://{host}:{port}"
    boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1", aws_access_key_id="k", aws_secret_access_key="s").create_bucket(Bucket=BUCKET)   # moto needs a real region to create the bucket; the service itself uses "auto" like R2
    yield endpoint
    srv.stop()


@pytest.fixture()
def storage(s3):
    cfg = Settings(endpoint_url=s3, bucket=BUCKET, access_key_id="k", secret_access_key="s", region="auto", signing_secret=SECRET, max_upload_bytes=10_000_000)
    return Storage.create(cfg)


A, B, F1, F2 = (str(uuid.uuid4()) for _ in range(4))


def test_key_is_built_from_ids_only_and_cannot_escape_the_company():
    assert object_key(A, F1) == f"companies/{A}/{F1}"
    for bad in ("../x", "a/b", "", "not-a-uuid", f"{A}/../{B}"):
        with pytest.raises(StorageError):
            object_key(bad, F1)
        with pytest.raises(StorageError):
            object_key(A, bad)
    with pytest.raises(StorageError) as e:
        assert_in_company(f"companies/{B}/{F1}", A)
    assert e.value.code == "KEY_OUTSIDE_COMPANY"
    assert safe_filename('../../etc/passwd\x00".pdf') == "_.._etc_passwd_.pdf".replace("_..", ".._") or "/" not in safe_filename('../../etc/passwd')


def test_upload_link_is_short_lived_scoped_and_signs_type_and_length(storage):
    r = storage.presign_upload(A, F1, "application/pdf", 1234)
    u = urlparse(r["url"])
    assert u.path == f"/{BUCKET}/companies/{A}/{F1}"          # the company id is in the path; no user-chosen name anywhere
    q = parse_qs(u.query)
    assert q["X-Amz-Expires"] == ["300"] and q["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"] and "X-Amz-Signature" in q
    signed = q["X-Amz-SignedHeaders"][0].split(";")
    assert "content-type" in signed and "content-length" in signed and "host" in signed
    assert r["method"] == "PUT" and r["headers"] == {"Content-Type": "application/pdf"}
    with pytest.raises(StorageError) as e:
        storage.presign_upload(A, F1, "application/pdf", 10_000_001)
    assert (e.value.code, e.value.status) == ("BAD_SIZE", 413)
    with pytest.raises(StorageError):
        storage.presign_upload(A, F1, "text/html; charset=x; <script>", 10)


def test_round_trip_straight_between_client_and_storage_and_files_are_separated_per_company(storage, s3):
    body = b"hello private file " * 100
    for company, fid in ((A, F1), (B, F2)):
        up = storage.presign_upload(company, fid, "text/plain", len(body))
        assert requests.put(up["url"], data=body, headers=up["headers"], timeout=10).status_code == 200
        assert storage.head(company, fid) == {"exists": True, "size": len(body), "etag": hashlib.md5(body).hexdigest()}
    assert storage.head(A, F2)["exists"] is False                # company A's prefix does not hold company B's file
    raw = boto3.client("s3", endpoint_url=s3, region_name="auto", aws_access_key_id="k", aws_secret_access_key="s")
    keys_a = [o["Key"] for o in raw.list_objects_v2(Bucket=BUCKET, Prefix=f"companies/{A}/").get("Contents", [])]
    assert keys_a == [f"companies/{A}/{F1}"]
    dl = storage.presign_download(A, F1, "Contract ١٢٣.txt", "text/plain")
    r = requests.get(dl["url"], timeout=10)
    assert r.status_code == 200 and r.content == body
    q = parse_qs(urlparse(dl["url"]).query)   # S3 and R2 answer with these overrides as response headers (the local test server does not apply them, so the signed parameters are checked)
    assert q["response-content-disposition"] == ["attachment; filename*=UTF-8''Contract%20%D9%A1%D9%A2%D9%A3.txt"]
    assert q["response-cache-control"] == ["private, no-store"]
    assert parse_qs(urlparse(dl["url"]).query)["X-Amz-Expires"] == ["120"]
    storage.delete(A, F1)
    assert storage.head(A, F1)["exists"] is False and storage.head(B, F2)["exists"] is True


def signed(client: TestClient, path: str, payload: dict, ts: int | None = None, secret: str = SECRET, tamper: bool = False):
    body = json.dumps(payload).encode()
    t = str(ts if ts is not None else int(time.time()))
    sig = hmac.new(secret.encode(), t.encode() + b"." + body, hashlib.sha256).hexdigest()
    return client.post(path, content=(body + b" " if tamper else body), headers={"x-timestamp": t, "x-signature": sig, "content-type": "application/json"})


def test_http_api_accepts_only_requests_signed_by_the_application_server(storage):
    c = TestClient(create_app(storage.cfg, storage))
    p = {"companyId": A, "fileId": F1, "contentType": "image/png", "size": 5000}
    assert c.post("/v1/upload-url", json=p).status_code == 401                                             # no signature
    assert signed(c, "/v1/upload-url", p, secret="x" * 40).status_code == 401                              # wrong secret
    assert signed(c, "/v1/upload-url", p, ts=int(time.time()) - 600).status_code == 401                    # replayed later
    assert signed(c, "/v1/upload-url", p, tamper=True).status_code == 401                                  # body changed after signing
    ok = signed(c, "/v1/upload-url", p)
    assert ok.status_code == 200 and f"/companies/{A}/{F1}" in ok.json()["url"] and "X-Amz-Signature" in ok.json()["url"]
    assert signed(c, "/v1/upload-url", {**p, "companyId": "../../b"}).status_code == 422                   # not a UUID
    big = signed(c, "/v1/upload-url", {**p, "size": 10_000_001}); assert big.status_code == 413 and big.json()["error"]["code"] == "BAD_SIZE"
    assert signed(c, "/v1/download-url", {"companyId": A, "fileId": F1, "filename": "a.png"}).status_code == 200
    assert signed(c, "/v1/head", {"companyId": A, "fileId": F2}).json() == {"exists": False}
    assert c.get("/healthz").json() == {"ok": True} and c.get("/docs").status_code == 404 and c.get("/openapi.json").status_code == 404
