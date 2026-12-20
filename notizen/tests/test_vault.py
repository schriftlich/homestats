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
