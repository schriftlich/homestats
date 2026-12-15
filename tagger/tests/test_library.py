"""Bibliothek: bereits einsortierte Dateien (hier auf einer „externen Platte“) durchsuchen und ausbessern."""
import io
import re

import pytest
from mutagen.id3 import ID3, TALB, TPE2, TRCK
from PIL import Image

from test_app import client, env, make_mp3  # noqa: F401  (Fixtures)


def tag(path, **frames):
    t = ID3(path)
    for key, value in frames.items():
        cls = {"TALB": TALB, "TPE2": TPE2, "TRCK": TRCK}[key]
        t.delall(key)
        t.add(cls(encoding=3, text=[value]))
    t.save(path)


@pytest.fixture
def t5(env, tmp_path):
    root = tmp_path / "external" / "T5" / "Musik"
    a = root / "Bach" / "Kantaten"
    for i, (title, artist) in enumerate([("Kantate BWV 140", "J. S. Bach"), ("Kantate BWV 147", "Bach"),
                                          ("Kantate BWV 80", "Johann Sebastian Bach")], 1):
        make_mp3(a / f"{title}.mp3", title, artist, cover=(i != 2))
        tag(a / f"{title}.mp3", TALB="Kantaten")
    (a / "folder.jpg").write_bytes(_jpeg((300, 200), "red"))
    b = root / "Rend Collective" / "Good News"
    make_mp3(b / "01 - Yahweh.mp3", "Yahweh", "Rend Collective")
    tag(b / "01 - Yahweh.mp3", TALB="Good News", TPE2="Rend Collective", TRCK="1/2")
    make_mp3(b / "02 - True North.mp3", "True North", "Rend Collective")
    tag(b / "02 - True North.mp3", TALB="Good News", TPE2="Rend Collective", TRCK="2/2")
    (tmp_path / "external" / "T5" / "Hörbücher").mkdir(parents=True)
    return root


def _jpeg(size, color):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "JPEG")
    return buf.getvalue()


def use_t5(client):
    r = client.post("/einstellungen", data={"move": "1", "auto_minutes": "15", "music_dir": "extern/T5/Musik/",
                                            "audiobooks_dir": "Extern/T5/Hörbücher"})
    assert "Gespeichert" in r.text, r.text


def album_id(client, name):
    r = client.get("/bibliothek", params={"art": "musik", "q": name})
    m = re.search(r'href="/bibliothek/musik/([0-9a-f]{12})"', r.text)
    assert m, r.text
    return m.group(1)


def test_bibliothek_liste_suche_und_filter(client, t5):
    use_t5(client)
    r = client.get("/bibliothek")
    assert r.status_code == 200
    assert "Kantaten" in r.text and "Good News" in r.text
    assert "Extern/T5/Musik" in r.text and "5 Dateien" in r.text
    assert "Cover fehlt · 1" in r.text and "Interpret uneinheitlich · 1" in r.text
    r = client.get("/bibliothek", params={"art": "musik", "q": "true north"})
    assert "Good News" in r.text and "Kantaten" not in r.text
    r = client.get("/bibliothek", params={"art": "musik", "nur": "cover"})
    assert "Kantaten" in r.text and "Good News" not in r.text
    assert "Hier liegen noch keine" in client.get("/bibliothek", params={"art": "hoerbuch"}).text


def test_ordner_fehlt(client, env):
    use_t5_missing = client.post("/einstellungen", data={"move": "1", "auto_minutes": "15",
                                                         "music_dir": "Extern/T5/Musik", "audiobooks_dir": "audiobooks"})
    assert "Gespeichert" in use_t5_missing.text
    r = client.get("/bibliothek")
    assert "nicht gefunden" in r.text and "Platte angeschlossen" in r.text


def test_album_ausbessern_mit_cover_und_rueckgaengig(client, t5):
    use_t5(client)
    aid = album_id(client, "Kantaten")
    page = client.get(f"/bibliothek/musik/{aid}").text
    assert "Nur Tags ändern" in page and "folder.jpg als Cover" in page
    ids = re.findall(r'name="on-([0-9a-f]{12})"', page)
    titles = {i: re.search(rf'name="title-{i}" value="([^"]*)"', page).group(1) for i in ids}
    data = {"albumartist": "Johann Sebastian Bach", "albumartist_prev": "", "album": "Kantaten",
            "year": "1724", "genre": "Klassik", "target": "keep"}
    for n, i in enumerate(ids, 1):
        data |= {f"on-{i}": "1", f"title-{i}": titles[i], f"artist-{i}": "", f"track-{i}": str(n)}
    # Cover hochladen (Querformat wird quadratisch), erst Vorschau, dann übernehmen
    r = client.post(f"/bibliothek/musik/{aid}", data={**data, "action": "preview"},
                    files={"cover": ("neu.png", _png((400, 300)), "image/png")})
    assert r.status_code == 200 and "Neues Cover ausgewählt" in r.text
    assert client.get(f"/bibliothek/neues-cover/{aid}").status_code == 200
    r = client.post(f"/bibliothek/musik/{aid}", data={**data, "action": "apply"})
    assert r.status_code == 200 and "3 Datei(en) geändert" in r.text, r.text

    files = sorted((t5 / "Bach" / "Kantaten").glob("*.mp3"))
    assert [f.name for f in files] == ["Kantate BWV 140.mp3", "Kantate BWV 147.mp3", "Kantate BWV 80.mp3"]
    for f in files:
        t = ID3(f)
        assert str(t["TPE1"]) == "Johann Sebastian Bach" and str(t["TPE2"]) == "Johann Sebastian Bach"
        pic = Image.open(io.BytesIO(t.getall("APIC")[0].data))
        assert pic.size == (300, 300)
    assert "Cover fehlt" not in client.get("/bibliothek").text

    from tagger import library
    entry = library.history()[0]
    assert entry["items"][0]["new"].startswith("Extern/T5/Musik/Bach/Kantaten/")
    client.post(f"/verlauf/{entry['id']}/rueckgaengig")
    assert str(ID3(t5 / "Bach" / "Kantaten" / "Kantate BWV 147.mp3")["TPE1"]) == "Bach"
    assert not ID3(t5 / "Bach" / "Kantaten" / "Kantate BWV 147.mp3").getall("APIC")


def test_neu_einsortieren_auf_der_platte(client, t5):
    use_t5(client)
    aid = album_id(client, "Kantaten")
    page = client.get(f"/bibliothek/musik/{aid}").text
    ids = re.findall(r'name="on-([0-9a-f]{12})"', page)
    data = {"albumartist": "Johann Sebastian Bach", "album": "Kantaten", "target": "move",
            "action": "folder-cover:folder.jpg"}
    for n, i in enumerate(ids, 1):
        data |= {f"on-{i}": "1", f"title-{i}": f"Kantate {n}", f"artist-{i}": "", f"track-{i}": str(n)}
    r = client.post(f"/bibliothek/musik/{aid}", data=data)
    assert "Neues Cover ausgewählt" in r.text
    assert "Extern/T5/Musik/Johann Sebastian Bach/Kantaten/01 - Kantate 1.mp3" in r.text   # Vorschau
    r = client.post(f"/bibliothek/musik/{aid}", data={**data, "action": "apply"})
    assert "3 Datei(en) geändert" in r.text
    new = t5 / "Johann Sebastian Bach" / "Kantaten"
    assert sorted(f.name for f in new.glob("*.mp3")) == ["01 - Kantate 1.mp3", "02 - Kantate 2.mp3", "03 - Kantate 3.mp3"]
    assert all(ID3(f).getall("APIC") for f in new.glob("*.mp3"))
    # alter Albumordner ist leer bis auf folder.jpg -> bleibt; leere Ordner werden weggeräumt
    assert (t5 / "Bach" / "Kantaten" / "folder.jpg").exists()

    from tagger import library
    client.post(f"/verlauf/{library.history()[0]['id']}/rueckgaengig")
    assert len(list((t5 / "Bach" / "Kantaten").glob("*.mp3"))) == 3
    assert not new.exists() and not (t5 / "Johann Sebastian Bach").exists()
    assert t5.is_dir()


def test_kaputtes_cover_wird_abgelehnt(client, t5):
    use_t5(client)
    aid = album_id(client, "Good News")
    r = client.post(f"/bibliothek/musik/{aid}", data={"action": "preview", "album": "Good News"},
                    files={"cover": ("x.jpg", b"kein bild", "image/jpeg")})
    assert "kein lesbares Bild" in r.text


def test_index_ueberlebt_neustart(client, t5):
    use_t5(client)
    client.get("/bibliothek")
    from tagger import library
    assert (library.data_dir() / "library-index.json").exists()
    library._cache.clear()
    library._index_loaded = False
    reads = []
    orig = library.MP3
    library.MP3 = lambda p: reads.append(p) or orig(p)
    try:
        assert "Kantaten" in client.get("/bibliothek").text
    finally:
        library.MP3 = orig
    assert [r for r in reads if "external" in str(r)] == []   # Bibliothek komplett aus dem gespeicherten Index


def _png(size):
    buf = io.BytesIO()
    Image.new("RGB", size, "blue").save(buf, "PNG")
    return buf.getvalue()


def _fake_net(monkeypatch, fail=()):
    import json as _json
    from tagger import library
    calls = []

    def fake(url, timeout=10, limit=0):
        calls.append(url)
        if any(f in url for f in fail):
            raise TimeoutError()
        if "musicbrainz.org" in url:
            return _json.dumps({"release-groups": [{"id": "rg1", "title": "Kantaten", "first-release-date": "1999-01-01",
                                                    "artist-credit": [{"name": "Johann Sebastian Bach"}]}]}).encode(), url
        if "itunes.apple.com" in url:
            return _json.dumps({"results": [{"collectionName": "Bach: Kantaten", "artistName": "Ton Koopman",
                                             "artworkUrl100": "https://is1-ssl.mzstatic.com/a/100x100bb.jpg"}]}).encode(), url
        if "coverartarchive.org" in url:
            return _jpeg((1200, 1200), "green"), "https://ia800.us.archive.org/x/front.jpg"
        if "mzstatic.com" in url:
            return _jpeg((1000, 1000), "yellow"), url
        raise AssertionError(url)

    monkeypatch.setattr(library, "_http_get", fake)
    return calls


def test_coversuche_und_uebernehmen(client, t5, monkeypatch):
    calls = _fake_net(monkeypatch)
    use_t5(client)
    aid = album_id(client, "Kantaten")
    data = {"albumartist": "Johann Sebastian Bach", "album": "Kantaten", "action": "cover-search", "cover_q": ""}
    r = client.post(f"/bibliothek/musik/{aid}", data=data)
    assert "front-250" in r.text and "1000x1000bb" in r.text and "Ton Koopman" in r.text
    assert any('releasegroup%3A%22Kantaten%22' in c for c in calls)
    r = client.post(f"/bibliothek/musik/{aid}",
                    data={**data, "action": "web-cover:https://coverartarchive.org/release-group/rg1/front-1200"})
    assert "Neues Cover ausgewählt" in r.text
    from tagger import library
    assert Image.open(library.pending_cover_path(aid)).size == (1000, 1000)   # auf 1000 px verkleinert


def test_coversuche_fremde_adresse_und_ausfall(client, t5, monkeypatch):
    _fake_net(monkeypatch, fail=("musicbrainz",))
    use_t5(client)
    aid = album_id(client, "Kantaten")
    r = client.post(f"/bibliothek/musik/{aid}", data={"album": "Kantaten", "action": "web-cover:https://evil.example/x.jpg"})
    assert "nicht aus der Coversuche" in r.text
    r = client.post(f"/bibliothek/musik/{aid}", data={"album": "Kantaten", "action": "cover-search"})
    assert "MusicBrainz nicht erreichbar" in r.text and "Ton Koopman" in r.text   # iTunes geht trotzdem


def test_nummern_aus_dateiname_und_natuerliche_reihenfolge(client, env, tmp_path):
    root = tmp_path / "external" / "T5" / "Musik" / "Bach" / "Edition"
    for i in (10, 2, 1):
        make_mp3(root / f"BWV {i}.mp3", f"BWV {i}", "Bach")
    make_mp3(root.parent / "Mix" / "03 - Drei.mp3", "Drei", "X")
    make_mp3(root.parent / "Mix" / "1. Eins.mp3", "Eins", "X")
    use_t5(client)
    page = client.get(f"/bibliothek/musik/{album_id(client, 'Edition')}").text
    assert page.index('value="BWV 1"') < page.index('value="BWV 2"') < page.index('value="BWV 10"')
    assert "Fehlende Nummern ergänzen" in page and "Alle neu nummerieren" in page
    page = client.get(f"/bibliothek/musik/{album_id(client, 'Mix')}").text
    assert re.search(r'name="track-[0-9a-f]+" value="1"', page) and re.search(r'name="track-[0-9a-f]+" value="3"', page)


def test_albumseite_ohne_suche_ohne_trefferhinweis(client, t5):
    use_t5(client)
    page = client.get(f"/bibliothek/musik/{album_id(client, 'Kantaten')}").text
    assert "Nichts gefunden" not in page and 'aria-current="page"' in page


def test_coversuche_im_eingang(client, env, monkeypatch):
    _fake_net(monkeypatch)
    from test_app import gid_for
    from tagger import library
    gid = gid_for(client, "GOOD NEWS")
    page = client.get(f"/gruppe/{gid}").text
    assert "YouTube-Vorschaubild" in page and "Online suchen" in page and "Nichts gefunden" not in page
    form = {"albumartist": "Rend Collective", "album": "Good News", "target": "move"}
    for i in re.findall(r'name="on-([0-9a-f]{12})"', page):
        form |= {f"on-{i}": "1", f"title-{i}": re.search(rf'name="title-{i}" value="([^"]*)"', page).group(1),
                 f"artist-{i}": "", f"track-{i}": ""}
    r = client.post(f"/gruppe/{gid}", data={**form, "action": "cover-search"})
    assert "1000x1000bb" in r.text
    r = client.post(f"/gruppe/{gid}", data={**form, "action": "web-cover:https://is1-ssl.mzstatic.com/a/1000x1000bb.jpg"})
    assert "Neues Cover ausgewählt" in r.text and f"/bibliothek/neues-cover/eingang-{gid}" in r.text
    r = client.post(f"/gruppe/{gid}", data={**form, "action": "apply"})
    assert "3 Datei(en) übernommen" in r.text, r.text
    files = list((env / "music" / "Rend Collective" / "Good News").glob("*.mp3"))
    assert len(files) == 3
    for f in files:
        pic = Image.open(io.BytesIO(ID3(f).getall("APIC")[0].data))
        assert pic.getpixel((10, 10))[0] > 200 and pic.getpixel((10, 10))[2] < 80   # gelb = neues Cover
    assert not library.pending_cover_path(f"eingang-{gid}").exists()


def test_cover_upload_im_eingang(client, env):
    from test_app import gid_for
    gid = gid_for(client, "Herr der Ringe")
    r = client.post(f"/gruppe/{gid}", data={"album": "Herr der Ringe", "action": "preview"},
                    files={"cover": ("c.png", _png((500, 400)), "image/png")})
    assert "Neues Cover ausgewählt" in r.text
    r = client.post(f"/gruppe/{gid}", data={"album": "Herr der Ringe", "action": "drop-cover"})
    assert "Neues Cover ausgewählt" not in r.text
    assert client.get("/bibliothek/neues-cover/..%2Fsettings").status_code == 404
