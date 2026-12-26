import ssl
import stat

import pytest
from fastapi.testclient import TestClient

from noten import main, zertifikat

STUECK = {"titel": "Lied", "komponist": "", "tempo": 80, "takt": "4/4", "vorzeichen": 0, "system": "violin",
          "stimmen": {"r": [{"s": 0, "d": 72, "p": [60]}], "l": []}}


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("NOTEN_DATA_DIR", str(tmp_path))
    with TestClient(main.app, headers={"X-Noten": "1"}) as c:
        yield c


def test_seite_und_dateien(client):
    assert "Notenblatt" in client.get("/").text
    assert client.get("/healthz").json() == {"ok": True}
    r = client.get("/static/js/app.js")
    assert r.status_code == 200 and "javascript" in r.headers["content-type"]
    assert r.headers["cache-control"] == "no-cache"


def test_anlegen_speichern_konflikt(client):
    nr = client.post("/api/stuecke", json=STUECK).json()["id"]
    assert client.get(f"/api/stuecke/{nr}").json()["stueck"] == STUECK
    neu = STUECK | {"titel": "Neu"}
    assert client.put(f"/api/stuecke/{nr}", json={"stand": 1, "stueck": neu}).json() == {"stand": 2}
    assert client.put(f"/api/stuecke/{nr}", json={"stand": 1, "stueck": STUECK}).status_code == 409
    assert client.get("/api/stuecke").json()[0]["titel"] == "Neu"
    assert client.put("/api/stuecke/999", json={"stand": 1, "stueck": STUECK}).status_code == 404


def test_loeschen_und_zurueckholen(client):
    nr = client.post("/api/stuecke", json=STUECK).json()["id"]
    client.delete(f"/api/stuecke/{nr}")
    assert client.get("/api/stuecke").json() == []
    assert client.get(f"/api/stuecke/{nr}").status_code == 404
    client.post(f"/api/stuecke/{nr}/zurueckholen")
    assert len(client.get("/api/stuecke").json()) == 1


def test_ungueltiges_und_fremde_seiten(client):
    assert client.post("/api/stuecke", json=STUECK | {"takt": "5/4"}).status_code == 422
    assert client.post("/api/stuecke", json=STUECK, headers={"X-Noten": ""}).status_code == 403


def test_zertifikat(tmp_path):
    cert, key = zertifikat.sicherstellen(tmp_path, "umbrel.local")
    ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key)
    assert stat.S_IMODE(key.stat().st_mode) == 0o600
    alt = cert.read_bytes()
    zertifikat.sicherstellen(tmp_path, "umbrel.local")
    assert cert.read_bytes() == alt
    zertifikat.sicherstellen(tmp_path, "anders.local")
    assert cert.read_bytes() != alt
