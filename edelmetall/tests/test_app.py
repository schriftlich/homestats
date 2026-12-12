import os
import tempfile

os.environ["DB_PATH"] = os.path.join(tempfile.mkdtemp(), "test.db")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from edelmetall import db, main, prices  # noqa: E402


@pytest.fixture
def client(monkeypatch):
    async def ohne_netz(metalle, erzwingen=False):
        return []

    async def keine_schleife(*a, **kw):
        return None

    monkeypatch.setattr(prices, "aktualisieren", ohne_netz)
    monkeypatch.setattr(prices, "hintergrund_schleife", keine_schleife)
    with TestClient(main.app) as c:
        yield c


def test_seiten_laufen(client):
    for pfad in ["/", "/bestand", "/neu", "/einstellungen", "/export/positionen.csv", "/healthz"]:
        assert client.get(pfad).status_code == 200, pfad


def test_kauf_erfassen_mit_stueckpreis(client):
    db.kurs_speichern("XAG", 40.0, "test")
    r = client.post("/speichern", data={
        "name": "Maple Leaf Silber 1 oz", "metall": "XAG", "feingewicht_g": "31,1035",
        "anzahl": "10", "kaufdatum": "2026-01-05", "kaufpreis": "35,50", "preisart": "stueck",
    }, follow_redirects=False)
    assert r.status_code == 303
    p = [x for x in db.positionen_roh() if x["name"] == "Maple Leaf Silber 1 oz"][0]
    assert p["kaufpreis"] == 355.0
    seite = client.get("/").text
    assert "400,00 €" in seite  # 10 oz × 40 €


def test_ungueltige_eingabe_wird_abgelehnt(client):
    r = client.post("/speichern", data={
        "name": "X", "metall": "XAU", "feingewicht_g": "abc", "anzahl": "1",
        "kaufdatum": "2026-01-05", "kaufpreis": "100",
    })
    assert r.status_code == 200 and "Bitte die Eingaben prüfen" in r.text


def test_historie_ab_2019_eingespielt(client):
    with db.verbindung() as con:
        n = con.execute("SELECT COUNT(*) FROM kurse WHERE quelle = ?", (db.QUELLE_HISTORIE,)).fetchone()[0]
        erster = con.execute("SELECT MIN(zeitpunkt) FROM kurse WHERE metall = 'XAU'").fetchone()[0]
        db.historie_einspielen(con)  # zweiter Lauf erzeugt keine Dubletten
        n2 = con.execute("SELECT COUNT(*) FROM kurse WHERE quelle = ?", (db.QUELLE_HISTORIE,)).fetchone()[0]
    assert n >= 3 * 12 * 7 and n == n2
    assert erster.startswith("2019-01")


def test_kurve_mit_altem_kauf(client):
    client.post("/speichern", data={
        "name": "Krügerrand 2019", "metall": "XAU", "feingewicht_g": "31,1035",
        "anzahl": "1", "kaufdatum": "2019-03-10", "kaufpreis": "1150",
    })
    seite = client.get("/").text
    assert 'id="chart"' in seite and "Monatsmittel" in seite
