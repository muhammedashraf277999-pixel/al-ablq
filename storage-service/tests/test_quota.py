"""Quota service against REAL PostgreSQL (row locks) and a moto S3. Needs a local PostgreSQL: set TEST_DATABASE_URL (default below)."""
import os, threading, time, uuid
import jwt, pytest, requests
from fastapi.testclient import TestClient
from moto.server import ThreadedMotoServer
from sqlalchemy import create_engine, text

from app.config import Settings
from app.signer import Storage
from quota.api import build_app
from quota.models import Company, License

DB = os.environ.get("TEST_DATABASE_URL", "postgresql+psycopg://folio_owner:owner_dev_pw@localhost:5432/quota_test")
SECRET = "q" * 40


@pytest.fixture(scope="module")
def env():
    admin = create_engine(DB.rsplit("/", 1)[0] + "/postgres", isolation_level="AUTOCOMMIT")
    with admin.connect() as c:
        c.execute(text("drop database if exists quota_test")); c.execute(text("create database quota_test"))
    srv = ThreadedMotoServer(port=0, verbose=False); srv.start(); host, port = srv.get_host_and_port(); ep = f"http://{host}:{port}"
    import boto3
    boto3.client("s3", endpoint_url=ep, region_name="us-east-1", aws_access_key_id="k", aws_secret_access_key="s").create_bucket(Bucket="quota-bucket")
    cfg = Settings(endpoint_url=ep, bucket="quota-bucket", access_key_id="k", secret_access_key="s", region="us-east-1", signing_secret="s" * 40)
    storage = Storage.create(cfg); app = build_app(DB, SECRET, storage); S = app.state.session_factory
    with S() as db:
        basic = License(name="Basic", storage_limit_bytes=1000, max_file_size_bytes=600); pro = License(name="Pro", storage_limit_bytes=10_000, max_file_size_bytes=5_000)
        a = Company(name="A", license=basic, used_storage_bytes=0); b = Company(name="B", license=basic, used_storage_bytes=0)
        db.add_all([basic, pro, a, b]); db.commit(); ids = dict(a=a.id, b=b.id, pro=pro.id, basic=basic.id)
    yield TestClient(app), ids, ep
    srv.stop()


def tok(company, role="user", user=None):
    return {"Authorization": "Bearer " + jwt.encode({"sub": str(user or uuid.uuid4()), "company_id": str(company), "role": role, "exp": int(time.time()) + 600}, SECRET, algorithm="HS256")}


def test_flow_limits_isolation_and_race(env):
    c, ids, ep = env; A = tok(ids["a"], user=uuid.UUID(int=1)); B = tok(ids["b"])
    assert c.post("/v1/files/upload-url", headers=A, json={"filename": "x", "content_type": "text/plain", "size_bytes": 700}).status_code == 413          # per-file limit
    assert c.post("/v1/files/upload-url", headers=A, json={"filename": "x", "content_type": "text/plain", "size_bytes": 5, "company_id": str(ids["b"])}).status_code == 422   # no client-chosen company
    r = c.post("/v1/files/upload-url", headers=A, json={"filename": "../../etc/passwd é.txt", "content_type": "text/plain", "size_bytes": 500}); assert r.status_code == 201
    fid = r.json()["file_id"]; assert c.post(f"/v1/files/{fid}/confirm", headers=A).status_code == 409                                                       # nothing uploaded yet
    assert requests.put(r.json()["url"], data=b"x" * 500, headers=r.json()["headers"]).status_code == 200
    assert "company_%s/" % ids["a"] in r.json()["url"] and ".." not in r.json()["url"].split("?")[0]
    assert c.post(f"/v1/files/{fid}/confirm", headers=A).json()["status"] == "Active"
    u = c.get("/v1/storage/usage", headers=A).json(); assert u["used_bytes"] == 500 and u["percent"] == 50.0 and u["license"] == "Basic"
    d = c.get(f"/v1/files/{fid}/download-url", headers=A).json(); assert requests.get(d["url"]).content == b"x" * 500; assert d["expires_in"] == 900
    assert requests.get(d["url"].split("?")[0]).status_code == 403                                                                                       # private bucket
    assert c.get(f"/v1/files/{fid}/download-url", headers=B).status_code == 404                                                                         # other company
    assert c.delete(f"/v1/files/{fid}", headers=B).status_code == 404
    # race: 8 simultaneous 300-byte reservations against 500 free bytes -> exactly one succeeds
    out = []; ts = [threading.Thread(target=lambda: out.append(c.post("/v1/files/upload-url", headers=A, json={"filename": "r", "content_type": "text/plain", "size_bytes": 300}).status_code)) for _ in range(8)]
    [t.start() for t in ts]; [t.join() for t in ts]; assert sorted(out) == [201] + [403] * 7
    assert c.get("/v1/storage/usage", headers=A).json()["used_bytes"] == 800
    # super admin: upgrade company A and give it an exceptional limit; normal users cannot
    assert c.put(f"/v1/admin/companies/{ids['a']}/license", headers=A, json={"license_id": str(ids["pro"])}).status_code == 403
    S = tok(ids["b"], role="super_admin")
    assert c.put(f"/v1/admin/companies/{ids['a']}/license", headers=S, json={"license_id": str(ids["pro"]), "custom_storage_limit_bytes": 50_000}).status_code == 200
    assert c.get("/v1/storage/usage", headers=A).json()["limit_bytes"] == 50_000
    assert c.delete(f"/v1/files/{fid}", headers=A).json()["deleted"] is True; assert c.get("/v1/storage/usage", headers=A).json()["used_bytes"] == 300
