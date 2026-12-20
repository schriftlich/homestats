from datetime import date

import pytest

from notizen import vault


@pytest.fixture
def root(tmp_path):
    r = tmp_path / "notes"
    r.mkdir()
    return r


def w(root, rel, text):
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_tree_merges_page_and_folder(root):
    w(root, "Projekte.md", "")
    w(root, "Projekte/Haus.md", "")
    w(root, "Archiv/Alt.md", "")
    w(root, ".papierkorb/x.md", "")
    w(root, "_anhänge/bild.png", "")
    t = vault.tree(root)
    assert [n["title"] for n in t] == ["Archiv", "Projekte"]
    proj = t[1]
    assert proj["page"] == "Projekte.md" and proj["dir"] == "Projekte"
    assert proj["children"][0]["page"] == "Projekte/Haus.md"
    assert t[0]["page"] is None


def test_paths_are_confined(root):
    for bad in ["../x.md", "a/../../x.md", ".papierkorb/x.md"]:
        with pytest.raises(vault.Fehler):
            vault.read(root, bad)


def test_create_unique_and_subpage(root):
    a = vault.create(root, "", "Haus")
    b = vault.create(root, "", "Haus")
    assert (a, b) == ("Haus.md", "Haus 2.md")
    c = vault.create(root, "Haus.md", "Küche / Bad")
    assert c == "Haus/Küche - Bad.md"


def test_conflict_detection(root):
    rel = vault.create(root, "", "A")
    m = vault.read(root, rel)["mtime"]
    m2 = vault.write(root, rel, "eins", m)
    with pytest.raises(vault.Konflikt):
        vault.write(root, rel, "zwei", m)
    vault.write(root, rel, "drei", m2)
    assert vault.read(root, rel)["content"] == "drei"


def test_rename_updates_links_both_ways(root):
    w(root, "Index.md", "Siehe [Haus](Projekte/Haus.md) und [Bad](Projekte/Haus/Bad.md#oben).\n")
    w(root, "Projekte.md", "")
    w(root, "Projekte/Haus.md", "Zurück zum [Index](../Index.md), ![b](../_anhänge/x.png)\n")
    w(root, "Projekte/Haus/Bad.md", "Teil von [Haus](../Haus.md)\n")
    new = vault.rename(root, "Projekte/Haus.md", "Mein Haus")
    assert new == "Projekte/Mein Haus.md"
    assert (root / "Projekte/Mein Haus/Bad.md").exists()
    idx = (root / "Index.md").read_text()
    assert "[Haus](Projekte/Mein%20Haus.md)" in idx
    assert "[Bad](Projekte/Mein%20Haus/Bad.md#oben)" in idx
    # Links aus der Seite selbst bleiben gültig (Ordner unverändert)
    assert "(../Index.md)" in (root / "Projekte/Mein Haus.md").read_text()
    assert "[Haus](../Mein%20Haus.md)" in (root / "Projekte/Mein Haus/Bad.md").read_text()


def test_move_rewrites_outgoing_links(root):
    w(root, "Index.md", "[Haus](Haus.md)\n")
    w(root, "Haus.md", "[Index](Index.md) ![b](_anhänge/x.png)\n```\n[nicht](Index.md)\n```\n")
    w(root, "Projekte.md", "")
    new = vault.move(root, "Haus.md", "Projekte.md")
    assert new == "Projekte/Haus.md"
    text = (root / new).read_text()
    assert "[Index](../Index.md)" in text
    assert "![b](../_anhänge/x.png)" in text
    assert "[nicht](Index.md)" in text  # Code bleibt unberührt
    assert "[Haus](Projekte/Haus.md)" in (root / "Index.md").read_text()
    assert vault.backlinks(root, "Projekte/Haus.md") == [{"path": "Index.md", "title": "Index"}]


def test_move_into_self_refused(root):
    w(root, "A.md", "")
    w(root, "A/B.md", "")
    with pytest.raises(vault.Fehler):
        vault.move(root, "A.md", "A/B.md")


def test_delete_goes_to_trash(root):
    w(root, "A.md", "x")
    w(root, "A/B.md", "y")
    trash = vault.delete(root, "A.md")
    assert not (root / "A.md").exists() and not (root / "A").exists()
    assert (root / trash).read_text() == "x"
    assert vault.all_pages(root) == []


def test_search_and_tasks(root):
    w(root, "Einkauf.md", "- [ ] Milch 📅 2026-12-20\n- [x] Brot\n- [ ] Käse @2026-12-30\n- [ ] Ohne Datum\n")
    w(root, "Notiz.md", "Milch ist alle")
    res = vault.search(root, "milch")
    assert {r["path"] for r in res} == {"Einkauf.md", "Notiz.md"}
    assert vault.search(root, "einkauf")[0]["path"] == "Einkauf.md"
    offen = vault.tasks(root)
    assert [t["text"] for t in offen] == ["Milch 📅 2026-12-20", "Käse @2026-12-30", "Ohne Datum"]
    heute = vault.tasks(root, bis=date(2026, 12, 20))
    assert [t["due"] for t in heute] == ["2026-12-20"]
    vault.set_task(root, "Einkauf.md", 1, True, "Milch 📅 2026-12-20")
    assert (root / "Einkauf.md").read_text().startswith("- [x] Milch")
    with pytest.raises(vault.Fehler):
        vault.set_task(root, "Einkauf.md", 3, True, "Falsch")


def test_assets_and_files(root):
    w(root, "A.md", "")
    w(root, "Ordner/B.md", "")
    href = vault.save_asset(root, "Ordner/B.md", "Mein Bild.PNG", b"123")
    assert href == "../_anh%C3%A4nge/Mein%20Bild.png" or href == "../_anhänge/Mein%20Bild.png"
    assert vault.file_path(root, "_anhänge/Mein Bild.png").read_bytes() == b"123"


def test_migrate(tmp_path, root):
    w(root, "A.md", "[B](B.md)")
    w(root, "B.md", "")
    new = tmp_path / "neu"
    assert vault.migrate(root, new) == 2
    assert (new / "A.md").read_text() == "[B](B.md)"
    w(root, "C.md", "")
    with pytest.raises(vault.Fehler):
        vault.migrate(root, new)  # nicht leer
    with pytest.raises(vault.Fehler):
        vault.migrate(root, root / "unter")


def test_journal(root):
    rel = vault.ensure_journal(root, "Journal", date(2026, 12, 20))
    assert rel == "Journal/2026/2026-12-20.md"
    assert vault.read(root, rel)["content"].startswith("# Sonntag, 20.12.2026")


def test_wikilinks_resolve_backlinks_and_rename(root):
    w(root, "Index.md", "Siehe [[Haus]] und [[Projekte/Haus#Dach|das Dach]] und ![[foto.png]]\n`[[Haus]]` bleibt\n")
    w(root, "Projekte/Haus.md", "Text")
    w(root, "_anhänge/foto.png", "x")
    idx = vault.FileIndex(vault.all_files(root))
    assert idx.resolve("Index.md", "Haus") == "Projekte/Haus.md"
    assert idx.resolve("Index.md", "foto.png") == "_anhänge/foto.png"
    assert idx.resolve("Index.md", "Gibtsnicht") is None
    assert vault.backlinks(root, "Projekte/Haus.md") == [{"path": "Index.md", "title": "Index"}]
    vault.rename(root, "Projekte/Haus.md", "Wohnhaus")
    text = (root / "Index.md").read_text()
    assert "[[Wohnhaus]]" in text and "[[Wohnhaus#Dach|das Dach]]" in text
    assert "![[foto.png]]" in text and "`[[Haus]]` bleibt" in text


def test_wikilink_path_form_when_name_not_unique(root):
    w(root, "A/Notiz.md", "")
    w(root, "B/Notiz.md", "")
    w(root, "Index.md", "[[A/Notiz]]")
    vault.move(root, "A/Notiz.md", "")
    assert (root / "Index.md").read_text() == "[[Notiz]]" or (root / "Index.md").read_text() == "[[Notiz]]"
    idx = vault.FileIndex(vault.all_files(root))
    assert idx.resolve("Index.md", "Notiz") == "Notiz.md"


def test_frontmatter_tags_props_table(root):
    w(root, "Buch.md", "")
    w(root, "Buch/K01.md", "---\nstatus: offen\nseiten: 12\ntags: [studium, calvin]\nstart: 2026-12-20\n---\n# K01 #wichtig\n")
    w(root, "Buch/K02.md", "---\nstatus: gelesen\n---\nText #studium und `#kein` Tag, Farbe #fff? nein #2026 nein\n")
    t = vault.table(root, "Buch.md")
    assert [r["title"] for r in t["rows"]] == ["K01", "K02"]
    assert t["columns"] == ["status", "seiten", "tags", "start"]
    assert t["rows"][0]["props"]["start"] == "2026-12-20"
    tags = {x["tag"]: x["count"] for x in vault.all_tags(root)}
    assert tags == {"studium": 2, "calvin": 1, "wichtig": 1, "fff": 1}
    assert [r["path"] for r in vault.search(root, "", tag="calvin")] == ["Buch/K01.md"]
    assert [r["path"] for r in vault.search(root, "", props={"status": "gelesen"})] == ["Buch/K02.md"]
    assert vault.property_values(root)["status"] == ["offen", "gelesen"] or set(vault.property_values(root)["status"]) == {"offen", "gelesen"}


def test_templates(root):
    w(root, "00_Vorlage.md", "---\nstatus: offen\nstart: {{datum}}\n---\n# {{titel}}\n")
    assert [t["path"] for t in vault.templates(root)] == ["00_Vorlage.md"]
    rel = vault.create(root, "", "K10 Neu", template="00_Vorlage.md")
    text = (root / rel).read_text()
    assert "# K10 Neu" in text and "{{" not in text and str(date.today()) in text


def test_history_and_restore(root):
    rel = vault.create(root, "", "A")
    vault.write(root, rel, "eins")
    vault.write(root, rel, "zwei")  # innerhalb von 10 Min.: keine neue Sicherung
    assert len(vault.history(root, rel)) == 1
    vault.write(root, rel, "drei", snapshot="always")
    h = vault.history(root, rel)
    assert len(h) >= 1
    first = h[-1]["id"]
    assert vault.history_read(root, rel, first) == ""
    new = vault.rename(root, rel, "B")
    assert vault.history(root, new)
    assert vault.all_pages(root) == ["B.md"]


def test_trash_restore_and_purge(root):
    w(root, "A.md", "x")
    w(root, "A/B.md", "y")
    w(root, "C.md", "z")
    vault.delete(root, "A.md")
    vault.delete(root, "C.md")
    items = vault.trash_list(root)
    assert sorted(i["path"] for i in items) == ["A.md", "C.md"]
    a = next(i for i in items if i["path"] == "A.md")
    assert a["subpages"] == 1
    assert vault.trash_restore(root, a["id"]) == "A.md"
    assert (root / "A/B.md").read_text() == "y"
    vault.trash_purge(root)
    assert vault.trash_list(root) == []
    with pytest.raises(vault.Fehler):
        vault.trash_restore(root, "../x/A.md")
