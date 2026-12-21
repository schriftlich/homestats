import importlib

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("NOTIZEN_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("NOTIZEN_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("NOTIZEN_EXTERNAL", str(tmp_path / "external"))
    (tmp_path / "home").mkdir()
    (tmp_path / "external").mkdir()
    from notizen import config, main
    importlib.reload(config)
    importlib.reload(main)
    c = TestClient(main.app)
    c.tmp = tmp_path
    return c


def test_default_folder_created(client):
    s = client.get("/api/state").json()
    assert s["notes_dir"] == "Home/Documents/Notizen" and s["fehler"] is None
    assert (client.tmp / "home/Documents/Notizen").is_dir()


def test_page_roundtrip_and_conflict(client):
    path = client.post("/api/page", json={"title": "Haus"}).json()["path"]
    p = client.get("/api/page", params={"path": path}).json()
    r = client.put("/api/page", json={"path": path, "content": "Hallo", "base_mtime": p["mtime"]})
    assert r.status_code == 200
    r2 = client.put("/api/page", json={"path": path, "content": "Alt", "base_mtime": p["mtime"]})
    assert r2.status_code == 409 and r2.json()["content"] == "Hallo"
    assert client.get("/api/tree").json()["tree"][0]["page"] == "Haus.md"
    assert client.get("/api/page", params={"path": "../x.md"}).status_code == 400


def test_upload_and_serve(client):
    client.post("/api/page", json={"title": "A"})
    href = client.post("/api/upload", data={"page": "A.md"}, files={"file": ("foto.jpg", b"jpg", "image/jpeg")}).json()["href"]
    assert client.get("/files/" + href).content == b"jpg"
    assert client.get("/files/../../data/settings.json").status_code in (400, 404)


def test_settings_switch_and_move(client):
    client.post("/api/page", json={"title": "A"})
    r = client.post("/api/settings", json={"notes_dir": "Home/Neu", "mode": "move"}).json()
    assert r["moved"] == 1 and (client.tmp / "home/Neu/A.md").exists()
    assert client.post("/api/settings", json={"notes_dir": "Extern/T5/Notizen"}).status_code == 503
    assert client.post("/api/settings", json={"notes_dir": "Home/../etc"}).status_code == 503
    (client.tmp / "external/T5").mkdir()
    assert client.post("/api/settings", json={"notes_dir": "Extern/T5/Notizen"}).status_code == 200
    assert client.get("/api/tree").json()["tree"] == []
    assert client.get("/api/folders", params={"path": "Extern"}).json()["folders"] == ["T5"]


def rpc(client, token, method, params=None, id=1, headers=None):
    h = {"Authorization": f"Bearer {token}"} | (headers or {})
    return client.post("/mcp", json={"jsonrpc": "2.0", "id": id, "method": method, "params": params or {}}, headers=h)


def call(client, token, name, **args):
    r = rpc(client, token, "tools/call", {"name": name, "arguments": args}).json()["result"]
    return r


def test_mcp(client):
    assert rpc(client, "falsch", "tools/list").status_code == 401
    token = client.post("/api/tokens", json={"name": "Claude"}).json()["token"]
    assert rpc(client, token, "tools/list", headers={"Origin": "http://evil"}).status_code == 403
    init = rpc(client, token, "initialize", {"protocolVersion": "2025-06-18"}).json()["result"]
    assert init["serverInfo"]["name"] == "notizen"
    names = {t["name"] for t in rpc(client, token, "tools/list").json()["result"]["tools"]}
    assert {"ueberblick", "aufgaben", "notiz_erfassen", "seite_anlegen"} <= names

    call(client, token, "notiz_erfassen", text="Milch kaufen")
    p = call(client, token, "seite_anlegen", titel="Einkauf", inhalt="- [ ] Milch 📅 2000-01-01\n")["structuredContent"]["pfad"]
    a = call(client, token, "aufgaben", faellig_bis="2026-12-31")["structuredContent"]
    assert a["aufgaben"][0]["ueberfaellig"] is True
    call(client, token, "aufgabe_abhaken", pfad=p, zeile=1, text="Milch 📅 2000-01-01")
    assert call(client, token, "aufgaben")["structuredContent"]["anzahl"] == 0
    ueber = call(client, token, "ueberblick")["structuredContent"]
    assert "ansicht: woche" in ueber["regeln"]["wochenansicht"]
    assert "Eingang.md" in ueber["seitenbaum"]
    err = call(client, token, "seite_lesen", pfad="gibtsnicht.md")
    assert err["isError"] is True
    tn = call(client, token, "tagesnotiz", datum="2026-12-20", text="- [ ] Anrufen")["structuredContent"]
    assert "Anrufen" in tn["inhalt"]
    assert rpc(client, token, "notifications/initialized", id=None).status_code == 202
    tid = client.get("/api/tokens").json()["tokens"][0]["id"]
    client.delete(f"/api/tokens/{tid}")
    assert rpc(client, token, "tools/list").status_code == 401


def test_new_endpoints(client):
    n = client.tmp / "home/Documents/Notizen"
    client.get("/api/state")
    (n / "Buch").mkdir(parents=True)
    (n / "Buch.md").write_text("")
    (n / "Buch/K01.md").write_text("---\nstatus: offen\ntags: [studium]\n---\n[[K02]]\n")
    (n / "Buch/K02.md").write_text("---\nstatus: gelesen\n---\n")
    (n / "Vorlage Kapitel.md").write_text("# {{titel}}\n")
    assert client.get("/api/resolve", params={"target": "K02", "src": "Buch/K01.md"}).json()["path"] == "Buch/K02.md"
    assert client.get("/api/page", params={"path": "Buch/K02.md"}).json()["backlinks"][0]["path"] == "Buch/K01.md"
    t = client.get("/api/table", params={"path": "Buch.md"}).json()
    assert t["columns"] == ["status", "tags"] and len(t["rows"]) == 2
    assert client.get("/api/tags").json()["tags"] == [{"tag": "studium", "count": 1}]
    assert "offen" in client.get("/api/properties").json()["values"]["status"]
    tpl = client.get("/api/templates").json()["templates"][0]["path"]
    p = client.post("/api/page", json={"title": "K03", "parent": "Buch.md", "template": tpl}).json()["path"]
    assert (n / p).read_text() == "# K03\n"
    assert client.post("/api/capture", json={"text": "Idee"}).json()["path"] == "Eingang.md"
    assert client.post("/api/favorites", json={"path": "Buch/K01.md"}).json()["favorites"] == ["Buch/K01.md"]
    client.post("/api/page/rename", json={"path": "Buch.md", "title": "Studium"})
    assert client.get("/api/state").json()["favorites"] == ["Studium/K01.md"]
    client.delete("/api/page", params={"path": "Studium/K03.md"})
    items = client.get("/api/trash").json()["items"]
    assert client.post("/api/trash/restore", json={"id": items[0]["id"]}).json()["path"] == "Studium/K03.md"
    assert client.get("/api/history", params={"path": "Studium/K03.md"}).json()["items"] == []


def test_mcp_filters(client):
    token = client.post("/api/tokens", json={"name": "KI"}).json()["token"]
    n = client.tmp / "home/Documents/Notizen"
    client.get("/api/state")
    (n / "A.md").write_text("---\nstatus: offen\n---\n#idee\n")
    (n / "B.md").write_text("---\nstatus: fertig\n---\n")
    r = call(client, token, "suchen", eigenschaften={"status": "offen"})["structuredContent"]
    assert [t["path"] for t in r["treffer"]] == ["A.md"]
    r = call(client, token, "suchen", tag="idee")["structuredContent"]
    assert [t["path"] for t in r["treffer"]] == ["A.md"]
    assert call(client, token, "seite_lesen", pfad="B.md")["structuredContent"]["eigenschaften"] == {"status": "fertig"}
    call(client, token, "seite_schreiben", pfad="B.md", inhalt="neu")
    assert len(client.get("/api/history", params={"path": "B.md"}).json()["items"]) == 1


def test_personen_getrennt(client):
    import json
    # Alte Einstellungen (vor den Personen) werden die erste Person
    (client.tmp / "data").mkdir(exist_ok=True)
    (client.tmp / "data/settings.json").write_text(json.dumps({
        "notes_dir": "Home/Documents/Alt", "inbox": "Post", "favorites": ["X.md"],
        "mcp_tokens": [{"id": "t1", "name": "KI", "hash": "0" * 64, "created": 1, "last_used": None}]}))
    s = client.get("/api/state").json()
    assert s["notes_dir"] == "Home/Documents/Alt" and s["inbox"] == "Post" and s["favorites"] == ["X.md"]
    assert len(s["personen"]) == 1 and s["waehlen"] is False
    ich = s["person"]["id"]
    saved = json.loads((client.tmp / "data/settings.json").read_text())
    assert "notes_dir" not in saved and saved["mcp_tokens"][0]["person"] == ich

    # Zweite Person mit eigenem Ordner; derselbe Ordner wird abgelehnt
    assert client.post("/api/personen", json={"name": "Anna", "notes_dir": "Home/Documents/Alt/Sub"}).status_code == 503
    anna = client.post("/api/personen", json={"name": "Anna"}).json()
    assert anna["notes_dir"] == "Home/Documents/Notizen-Anna"
    assert client.post("/api/personen", json={"name": "anna"}).status_code == 503

    # Ohne Wahl auf dem Gerät: Auswahl nötig
    client.cookies.clear()
    assert client.get("/api/state").json()["waehlen"] is True

    # Anna wählen: eigene Seiten, eigene Tokens
    assert client.post("/api/person/waehlen", json={"id": anna["id"]}).status_code == 200
    s = client.get("/api/state").json()
    assert s["person"]["name"] == "Anna" and s["waehlen"] is False and s["favorites"] == []
    client.post("/api/page", json={"title": "Annas Seite"})
    assert (client.tmp / "home/Documents/Notizen-Anna/Annas Seite.md").exists()
    assert client.get("/api/tokens").json()["tokens"] == []
    token_anna = client.post("/api/tokens", json={"name": "Annas KI"}).json()["token"]
    client.post("/api/favorites", json={"path": "Annas Seite.md", "on": True})

    # Zurück zu mir: Annas Seite, Favoriten und Token sind nicht sichtbar
    client.post("/api/person/waehlen", json={"id": ich})
    s = client.get("/api/state").json()
    assert s["favorites"] == ["X.md"]
    assert all(p["path"] != "Annas Seite.md" for p in client.get("/api/pages").json()["pages"])
    assert [t["name"] for t in client.get("/api/tokens").json()["tokens"]] == ["KI"]
    token_ich = client.post("/api/tokens", json={"name": "Atlas"}).json()["token"]

    # Die KI arbeitet im Ordner ihrer Person – egal welches Cookie gesetzt ist
    client.cookies.clear()
    seiten = call(client, token_anna, "ueberblick")["structuredContent"]["seitenbaum"]
    assert "Annas Seite" in seiten
    call(client, token_ich, "notiz_erfassen", text="Milch")
    assert (client.tmp / "home/Documents/Alt/Post.md").exists()
    assert not (client.tmp / "home/Documents/Notizen-Anna/Post.md").exists()

    # Ordnerwechsel in den Ordner einer anderen Person wird abgelehnt
    client.post("/api/person/waehlen", json={"id": ich})
    assert client.post("/api/settings", json={"notes_dir": "Home/Documents/Notizen-Anna"}).status_code == 503

    # Person entfernen: ihre Tokens verfallen, Dateien bleiben
    assert client.delete(f"/api/personen/{anna['id']}").status_code == 200
    r = client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                    headers={"Authorization": f"Bearer {token_anna}"})
    assert r.status_code == 401
    assert (client.tmp / "home/Documents/Notizen-Anna/Annas Seite.md").exists()
    assert client.delete(f"/api/personen/{ich}").status_code == 503  # letzte Person bleibt


def test_passwoerter(client, monkeypatch):
    from notizen import config
    monkeypatch.setattr(config.time, "sleep", lambda s: None)
    ich = client.get("/api/state").json()["person"]["id"]
    client.post("/api/page", json={"title": "Geheim"})
    client.post("/api/page", json={"title": "Unter", "parent": "Geheim.md"})
    kind = client.post("/api/personen", json={"name": "Kind"}).json()

    # Eigenes Passwort setzen: dieses Gerät bleibt angemeldet
    r = client.post("/api/person/passwort", json={"id": ich, "neu": "eltern1"})
    assert r.status_code == 200 and "." in client.cookies.get("notizen_person")
    assert client.get("/api/pages").status_code == 200
    altes_cookie = client.cookies.get("notizen_person")

    # Ein anderes Gerät ohne Wahl sieht nur die Namensliste, keine Notizen
    client.cookies.clear()
    s = client.get("/api/state").json()
    assert s["waehlen"] is True and "notes_dir" not in s and "favorites" not in s
    assert {p["name"]: p["geschuetzt"] for p in s["personen"]} == {"Ich": True, "Kind": False}
    for url in ("/api/pages", "/api/tree", "/api/tokens", "/api/personen", "/files/Geheim.md"):
        assert client.get(url).status_code == 401, url
    assert client.get("/api/folders", params={"path": "Home"}).status_code == 401

    # Gefälschte oder unsignierte Cookies helfen nicht
    client.cookies.set("notizen_person", ich)
    assert client.get("/api/pages").status_code == 401
    client.cookies.set("notizen_person", ich + ".deadbeef")
    assert client.get("/api/pages").status_code == 401
    client.cookies.clear()

    # Falsches Passwort, dann Sperre nach fünf Fehlversuchen
    assert client.post("/api/person/waehlen", json={"id": ich}).status_code == 403
    assert client.post("/api/person/waehlen", json={"id": ich, "passwort": "falsch"}).status_code == 403

    # Das Kind (ohne Passwort) kommt rein, aber nicht an die Eltern-Notizen
    assert client.post("/api/person/waehlen", json={"id": kind["id"]}).status_code == 200
    assert all(p["path"] != "Geheim.md" for p in client.get("/api/pages").json()["pages"])
    leute = {p["name"]: p for p in client.get("/api/personen").json()["personen"]}
    assert leute["Ich"]["darf"] is False and leute["Kind"]["darf"] is True
    assert client.post("/api/person/umbenennen", json={"id": ich, "name": "Doof"}).status_code == 403
    assert client.delete(f"/api/personen/{ich}").status_code == 403
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "kind"}).status_code == 403
    assert client.post("/api/settings", json={"notes_dir": "Home/Documents/Notizen/Geheim"}).status_code == 503
    assert client.get("/api/folders", params={"path": "Home/Documents/Notizen"}).json()["folders"] == []
    assert "Notizen" in client.get("/api/folders", params={"path": "Home/Documents"}).json()["folders"]

    # Sperre nach zu vielen Fehlversuchen
    for _ in range(4):
        client.post("/api/person/waehlen", json={"id": ich, "passwort": "nein"})
    r = client.post("/api/person/waehlen", json={"id": ich, "passwort": "eltern1"})
    assert r.status_code == 403 and "warten" in r.json()["detail"]
    config._fails.clear()

    # Mit Passwort: angemeldet, eigene Notizen sichtbar
    assert client.post("/api/person/waehlen", json={"id": ich, "passwort": "eltern1"}).status_code == 200
    assert any(p["path"] == "Geheim.md" for p in client.get("/api/pages").json()["pages"])
    # Eltern dürfen dem Kind ein Passwort geben
    assert client.post("/api/person/passwort", json={"id": kind["id"], "neu": "1234"}).status_code == 200
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "x"}).status_code == 403  # altes fehlt
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "ab", "alt": "eltern1"}).status_code == 503

    # Passwort ändern meldet andere Geräte ab
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "neu123", "alt": "eltern1"}).status_code == 200
    assert client.get("/api/pages").status_code == 200
    client.cookies.clear()
    client.cookies.set("notizen_person", altes_cookie)
    assert client.get("/api/pages").status_code == 401

    # Abmelden
    client.post("/api/person/waehlen", json={"id": ich, "passwort": "neu123"})
    client.post("/api/person/abmelden")
    assert client.get("/api/state").json()["waehlen"] is True

    # Passwort entfernen (mit altem Passwort)
    client.post("/api/person/waehlen", json={"id": ich, "passwort": "neu123"})
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "", "alt": "neu123"}).status_code == 200
    assert client.post("/api/person/waehlen", json={"id": ich}).status_code == 200


def test_einzige_person_mit_passwort(client):
    ich = client.get("/api/state").json()["person"]["id"]
    assert client.get("/api/state").json()["abmelden"] is False
    client.post("/api/person/passwort", json={"id": ich, "neu": "geheim"})
    assert client.get("/api/state").json()["abmelden"] is True
    client.cookies.clear()
    assert client.get("/api/state").json()["waehlen"] is True
    assert client.get("/api/tree").status_code == 401


def test_eigene_anmeldung(client, monkeypatch):
    from notizen import config
    monkeypatch.setattr(config.time, "sleep", lambda s: None)
    monkeypatch.setenv("SETUP_CODE", "app-passwort-123")
    s = client.get("/api/state").json()
    assert s["waehlen"] is True and s["strikt"] is True
    ich = s["personen"][0]["id"]
    assert client.get("/api/tree").status_code == 401
    client.cookies.set("notizen_person", ich)  # altes Cookie reicht nicht mehr
    assert client.get("/api/tree").status_code == 401
    client.cookies.clear()

    # Erster Zugang nur mit dem App-Passwort, dann eigenes Passwort festlegen
    assert client.post("/api/person/waehlen", json={"id": ich, "passwort": "rate"}).status_code == 403
    assert client.post("/api/person/waehlen", json={"id": ich, "passwort": "app-passwort-123"}).status_code == 200
    assert client.get("/api/state").json()["passwort_noetig"] is True
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "meins1"}).status_code == 200
    assert client.get("/api/state").json()["passwort_noetig"] is False
    assert client.post("/api/person/passwort", json={"id": ich, "neu": "", "alt": "meins1"}).status_code == 503

    # Neue Personen nur mit Passwort
    assert client.post("/api/personen", json={"name": "Kind"}).status_code == 503
    kind = client.post("/api/personen", json={"name": "Kind", "passwort": "1234"}).json()
    client.cookies.clear()
    assert client.post("/api/person/waehlen", json={"id": kind["id"], "passwort": "1234"}).status_code == 200
    assert client.get("/api/state").json()["passwort_noetig"] is False

    # Passwort vergessen: das App-Passwort öffnet jede Person und ersetzt das alte beim Ändern
    client.cookies.clear()
    assert client.post("/api/person/waehlen", json={"id": ich, "passwort": "app-passwort-123"}).status_code == 200
    assert client.post("/api/person/passwort",
                       json={"id": ich, "neu": "neues1", "alt": "app-passwort-123"}).status_code == 200


def test_auf_geraet_merken(client, monkeypatch):
    from notizen import config
    monkeypatch.setattr(config.time, "sleep", lambda s: None)
    monkeypatch.setenv("SETUP_CODE", "app-passwort-123")
    ich = client.get("/api/state").json()["personen"][0]["id"]
    client.post("/api/person/waehlen", json={"id": ich, "passwort": "app-passwort-123"})
    client.post("/api/person/passwort", json={"id": ich, "neu": "meins1"})
    kind = client.post("/api/personen", json={"name": "Kind", "passwort": "1234"}).json()["id"]

    # Ohne Merken: Wechsel braucht das Passwort
    assert client.post("/api/person/waehlen", json={"id": kind}).status_code == 403
    # Mit Merken anmelden, dann ohne Passwort hin und her
    assert client.post("/api/person/waehlen", json={"id": kind, "passwort": "1234", "merken": True}).status_code == 200
    assert client.post("/api/person/waehlen", json={"id": ich, "passwort": "meins1", "merken": True}).status_code == 200
    leute = {p["name"]: p["gemerkt"] for p in client.get("/api/state").json()["personen"]}
    assert leute == {"Ich": True, "Kind": True}
    assert client.post("/api/person/waehlen", json={"id": kind}).status_code == 200
    assert client.get("/api/state").json()["person"]["name"] == "Kind"
    assert client.post("/api/person/waehlen", json={"id": ich}).status_code == 200

    # Gefälschter Merk-Eintrag hilft nicht
    merk = client.cookies.get("notizen_gemerkt")
    other = client.__class__(client.app)
    other.cookies.set("notizen_gemerkt", f"{kind}.00000000000000000000000000000000")
    assert other.post("/api/person/waehlen", json={"id": kind}).status_code == 403

    # Neues Passwort: auf diesem Gerät weiter gemerkt, ein altes Merk-Cookie gilt nicht mehr
    client.post("/api/person/passwort", json={"id": ich, "neu": "neu123", "alt": "meins1"})
    assert client.post("/api/person/waehlen", json={"id": kind}).status_code == 200
    assert client.post("/api/person/waehlen", json={"id": ich}).status_code == 200
    other.cookies.clear()
    other.cookies.set("notizen_gemerkt", merk)
    assert other.post("/api/person/waehlen", json={"id": ich}).status_code == 403
    assert other.post("/api/person/waehlen", json={"id": kind}).status_code == 200  # Kind unverändert

    # Abmelden vergisst die Person auf diesem Gerät
    client.post("/api/person/abmelden")
    assert client.post("/api/person/waehlen", json={"id": ich}).status_code == 403
    assert client.post("/api/person/waehlen", json={"id": kind}).status_code == 200
