"""Alles rund um die Markdown-Dateien im Notizen-Ordner.

Begriffe:
- Seite: eine .md-Datei, angesprochen über ihren Pfad relativ zum
  Notizen-Ordner („Projekte/Haus.md“).
- Unterseiten von „Projekte/Haus.md“ liegen im Ordner „Projekte/Haus/“.
- Links sind normale, relative Markdown-Links („[Haus](Projekte/Haus.md)“),
  damit jeder andere Editor sie versteht.

Die Dateien sind immer das Original. Der Zwischenspeicher für Suche und
Rückverweise wird anhand von Änderungszeit und Größe aktuell gehalten.
"""
from __future__ import annotations

import os
import posixpath
import re
import shutil
import tempfile
import threading
import time
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from urllib.parse import unquote

from .owner import fix_owner, make_dirs

TRASH = ".papierkorb"
ASSETS = "_anhänge"
MAX_ASSET = 50 * 1024 * 1024

lock = threading.RLock()


class Fehler(ValueError):
    """Fehler, die der Nutzer sehen soll."""


class NichtGefunden(Fehler):
    pass


class Konflikt(Fehler):
    def __init__(self, content: str, mtime: int):
        super().__init__("Die Seite wurde inzwischen außerhalb der App geändert.")
        self.content = content
        self.mtime = mtime


# --- Pfade -----------------------------------------------------------------

def clean_rel(rel: str) -> str:
    rel = (rel or "").replace("\\", "/").strip("/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    for p in parts:
        if p == ".." or p.startswith(".") or "\0" in p:
            raise Fehler("Ungültiger Pfad.")
    return "/".join(parts)


def safe(root: Path, rel: str) -> Path:
    rel = clean_rel(rel)
    path = root.joinpath(*rel.split("/")) if rel else root
    real_root = root.resolve()
    real = path.resolve()
    if real != real_root and real_root not in real.parents:
        raise Fehler("Der Pfad liegt außerhalb des Notizen-Ordners.")
    return path


def page_path(root: Path, rel: str) -> Path:
    rel = clean_rel(rel)
    if not rel.endswith(".md"):
        raise Fehler("Seiten sind .md-Dateien.")
    return safe(root, rel)


def title_of(rel: str) -> str:
    return posixpath.basename(rel)[:-3] if rel.endswith(".md") else posixpath.basename(rel)


def child_dir(rel: str) -> str:
    """Ordner für Unterseiten: „A/B.md“ → „A/B“, ein Ordner bleibt, wie er ist."""
    rel = clean_rel(rel)
    return rel[:-3] if rel.endswith(".md") else rel


_BAD = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def clean_title(title: str) -> str:
    t = _BAD.sub("-", title or "").strip().strip(".").strip()
    t = re.sub(r"\s+", " ", t)[:120].strip()
    return t or "Ohne Titel"


def _unique(dir_: Path, stem: str, suffix: str = ".md", ignore: Path | None = None) -> str:
    """Freien Namen finden: „Haus“, „Haus 2“, … (prüft Datei und Ordner)."""
    n = 1
    while True:
        name = stem if n == 1 else f"{stem} {n}"
        cands = [dir_ / (name + suffix)]
        if suffix == ".md":
            cands.append(dir_ / name)
        if all(not c.exists() or (ignore is not None and c in (ignore, ignore.with_suffix(""))) for c in cands):
            return name
        n += 1


def rel_of(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


# --- Dateien schreiben -----------------------------------------------------

def _atomic_write(path: Path, data: bytes) -> None:
    make_dirs(path.parent)
    mode = None
    owner = None
    try:
        st = path.stat()
        mode, owner = st.st_mode & 0o777, (st.st_uid, st.st_gid)
    except FileNotFoundError:
        pass
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".notizen-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode if mode is not None else 0o644)
        if owner and os.geteuid() == 0:
            try:
                os.chown(tmp, *owner)
            except OSError:
                pass
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    if owner is None:
        fix_owner(path)


def mtime_of(path: Path) -> int:
    return path.stat().st_mtime_ns


# --- Seitenbaum ------------------------------------------------------------

def _visible(name: str) -> bool:
    return not name.startswith(".") and name != ASSETS


def _sortkey(name: str) -> str:
    return name.casefold()


def tree(root: Path) -> list[dict]:
    """Verschachtelte Liste: {title, page, dir, children}.

    page: Pfad der .md-Datei oder None (reiner Ordner)
    dir:  Pfad des Unterordners oder None
    """

    def walk(d: Path, prefix: str) -> list[dict]:
        try:
            entries = list(os.scandir(d))
        except OSError:
            return []
        files = {e.name[:-3] for e in entries if e.is_file() and e.name.endswith(".md") and _visible(e.name)}
        dirs = {e.name for e in entries if e.is_dir() and _visible(e.name)}
        nodes = []
        for name in sorted(files | dirs, key=_sortkey):
            rel = f"{prefix}{name}"
            children = walk(d / name, rel + "/") if name in dirs else []
            nodes.append({
                "title": name,
                "page": rel + ".md" if name in files else None,
                "dir": rel if name in dirs else None,
                "children": children,
            })
        return nodes

    return walk(root, "")


def all_pages(root: Path) -> list[str]:
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if _visible(d)]
        for f in filenames:
            if f.endswith(".md") and _visible(f):
                out.append(rel_of(root, Path(dirpath) / f))
    return sorted(out, key=_sortkey)


# --- Lesen / Schreiben -------------------------------------------------------

def read(root: Path, rel: str) -> dict:
    path = page_path(root, rel)
    if not path.is_file():
        raise NichtGefunden("Die Seite gibt es nicht (mehr).")
    data = path.read_bytes()
    return {"path": clean_rel(rel), "title": title_of(rel), "content": data.decode("utf-8", "replace"),
            "mtime": mtime_of(path)}


def write(root: Path, rel: str, content: str, base_mtime: int | None = None) -> int:
    """Seite speichern. Mit base_mtime wird geprüft, ob die Datei inzwischen
    woanders geändert wurde (dann Konflikt statt Überschreiben)."""
    path = page_path(root, rel)
    with lock:
        if base_mtime is not None and path.exists():
            current = mtime_of(path)
            if current != base_mtime:
                raise Konflikt(path.read_text("utf-8", "replace"), current)
        _atomic_write(path, content.encode("utf-8"))
        return mtime_of(path)


def append(root: Path, rel: str, text: str) -> int:
    path = page_path(root, rel)
    with lock:
        old = path.read_text("utf-8", "replace") if path.exists() else ""
        sep = "" if not old or old.endswith("\n\n") else ("\n" if old.endswith("\n") else "\n\n")
        return write(root, rel, old + sep + text.rstrip("\n") + "\n")


def create(root: Path, parent: str, title: str, content: str = "") -> str:
    """Neue Seite unter parent ("" = oberste Ebene, Seite oder Ordner)."""
    with lock:
        pdir = child_dir(parent) if parent else ""
        if parent and parent.endswith(".md") and not page_path(root, parent).exists():
            raise NichtGefunden("Die übergeordnete Seite gibt es nicht.")
        d = safe(root, pdir)
        name = _unique(d, clean_title(title))
        rel = f"{pdir}/{name}.md" if pdir else f"{name}.md"
        write(root, rel, content)
        return rel


def ensure_page(root: Path, rel: str) -> str:
    """Seite (samt Ordnern) anlegen, falls sie fehlt."""
    rel = clean_rel(rel if rel.endswith(".md") else rel + ".md")
    path = page_path(root, rel)
    with lock:
        if not path.exists():
            write(root, rel, "")
    return rel


# --- Links -----------------------------------------------------------------

LINK_RE = re.compile(
    r"(?P<pre>!?\[(?:[^\[\]\n]|\[[^\]\n]*\])*\]\()"
    r"(?P<sp>[ \t]*)"
    r"(?P<target><[^>\n]*>|[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)"
    r"(?P<post>(?:[ \t]+(?:\"[^\"\n]*\"|'[^'\n]*'))?[ \t]*\))"
)
_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
FENCE = re.compile(r"^\s*(```|~~~)")


def _segments(text: str):
    """Text in (ist_code, stück) zerlegen, damit Code-Blöcke unberührt bleiben."""
    lines = text.splitlines(keepends=True)
    buf, in_code, marker = [], False, ""
    for line in lines:
        m = FENCE.match(line)
        if m and (not in_code or m.group(1) == marker):
            if not in_code:
                if buf:
                    yield False, "".join(buf)
                buf, in_code, marker = [line], True, m.group(1)
            else:
                buf.append(line)
                yield True, "".join(buf)
                buf, in_code = [], False
            continue
        buf.append(line)
    if buf:
        yield in_code, "".join(buf)


def encode_href(rel: str) -> str:
    out = []
    for ch in rel:
        if ch in " %()<>#?[]" or ord(ch) < 32:
            out.append("%" + "".join(f"{b:02X}" for b in ch.encode()))
        else:
            out.append(ch)
    return "".join(out)


def _split_target(raw: str) -> tuple[str, str] | None:
    """Link-Ziel → (pfad, anker) für lokale Ziele, sonst None."""
    t = raw[1:-1] if raw.startswith("<") and raw.endswith(">") else raw
    if not t or t.startswith(("#", "/")) or _SCHEME.match(t):
        return None
    path, _, anchor = t.partition("#")
    return unquote(path), ("#" + anchor if anchor else "")


def resolve_link(from_rel: str, target: str) -> str | None:
    joined = posixpath.normpath(posixpath.join(posixpath.dirname(from_rel), target))
    if joined == ".." or joined.startswith("../") or joined == ".":
        return None
    return joined


def relative_href(from_rel: str, to_rel: str) -> str:
    start = posixpath.dirname(from_rel) or "."
    return encode_href(posixpath.relpath(to_rel, start))


def links_in(rel: str, text: str) -> set[str]:
    out = set()
    for is_code, seg in _segments(text):
        if is_code:
            continue
        for m in LINK_RE.finditer(seg):
            st = _split_target(m.group("target"))
            if st:
                r = resolve_link(rel, st[0])
                if r:
                    out.add(r)
    return out


def rewrite_links(text: str, old_rel: str, new_rel: str, mapping) -> str:
    """Links einer Seite anpassen, die von old_rel nach new_rel gewandert ist
    und/oder deren Ziele laut mapping(alter_pfad) -> neuer_pfad umgezogen sind."""
    def fix(m: re.Match) -> str:
        st = _split_target(m.group("target"))
        if not st:
            return m.group(0)
        target_old = resolve_link(old_rel, st[0])
        if not target_old:
            return m.group(0)
        target_new = mapping(target_old)
        # Zeigt der Link von der (neuen) Stelle aus schon aufs richtige Ziel? Dann unverändert lassen.
        if resolve_link(new_rel, st[0]) == target_new:
            return m.group(0)
        href = relative_href(new_rel, target_new) + st[1]
        return m.group("pre") + m.group("sp") + href + m.group("post")

    out = []
    for is_code, seg in _segments(text):
        out.append(seg if is_code else LINK_RE.sub(fix, seg))
    return "".join(out)


def _apply_moves(root: Path, forward, backward) -> int:
    """Nach dem Verschieben alle Seiten durchgehen und Links anpassen.
    forward: alter Pfad → neuer Pfad, backward: neuer Pfad → alter Pfad."""
    changed = 0
    for rel in all_pages(root):
        old_rel = backward(rel)
        path = root / rel
        try:
            text = path.read_text("utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        new = rewrite_links(text, old_rel, rel, forward)
        if new != text:
            write(root, rel, new)
            changed += 1
    return changed


def _prefix_mapper(old_md: str, new_md: str):
    old_dir, new_dir = old_md[:-3], new_md[:-3]

    def fwd(p: str) -> str:
        if p == old_md:
            return new_md
        if p == old_dir or p.startswith(old_dir + "/"):
            return new_dir + p[len(old_dir):]
        return p

    def back(p: str) -> str:
        if p == new_md:
            return old_md
        if p == new_dir or p.startswith(new_dir + "/"):
            return old_dir + p[len(new_dir):]
        return p

    return fwd, back


def _move_page(root: Path, rel: str, new_rel: str) -> str:
    src = page_path(root, rel)
    if not src.is_file():
        raise NichtGefunden("Die Seite gibt es nicht (mehr).")
    dst = page_path(root, new_rel)
    if src == dst:
        return rel
    make_dirs(dst.parent)
    src_dir, dst_dir = src.with_suffix(""), dst.with_suffix("")
    os.rename(src, dst)
    if src_dir.is_dir():
        os.rename(src_dir, dst_dir)
    fwd, back = _prefix_mapper(clean_rel(rel), clean_rel(new_rel))
    _apply_moves(root, fwd, back)
    invalidate()
    return clean_rel(new_rel)


def rename(root: Path, rel: str, title: str) -> str:
    with lock:
        rel = clean_rel(rel)
        src = page_path(root, rel)
        d = src.parent
        name = clean_title(title)
        if name == title_of(rel):
            return rel
        if name.casefold() != title_of(rel).casefold():
            name = _unique(d, name, ignore=src)
        parent = posixpath.dirname(rel)
        new_rel = f"{parent}/{name}.md" if parent else f"{name}.md"
        return _move_page(root, rel, new_rel)


def move(root: Path, rel: str, new_parent: str) -> str:
    """Seite (mit Unterseiten) unter new_parent verschieben ("" = oberste Ebene)."""
    with lock:
        rel = clean_rel(rel)
        new_parent = clean_rel(new_parent)
        pdir = child_dir(new_parent) if new_parent else ""
        own_dir = rel[:-3]
        if pdir == own_dir or pdir.startswith(own_dir + "/"):
            raise Fehler("Eine Seite kann nicht in sich selbst verschoben werden.")
        if new_parent.endswith(".md") and not page_path(root, new_parent).exists():
            raise NichtGefunden("Die Zielseite gibt es nicht.")
        if posixpath.dirname(rel) == pdir:
            return rel
        src = page_path(root, rel)
        name = _unique(safe(root, pdir), title_of(rel), ignore=src)
        new_rel = f"{pdir}/{name}.md" if pdir else f"{name}.md"
        return _move_page(root, rel, new_rel)


def delete(root: Path, rel: str) -> str:
    """Seite samt Unterseiten in den Papierkorb (.papierkorb/<Zeit>/…) legen."""
    with lock:
        rel = clean_rel(rel)
        src = page_path(root, rel)
        if not src.is_file():
            raise NichtGefunden("Die Seite gibt es nicht (mehr).")
        stamp = datetime.now().strftime("%Y-%m-%d %H-%M-%S")
        dest = root / TRASH / stamp / rel
        make_dirs(dest.parent)
        os.rename(src, dest)
        if src.with_suffix("").is_dir():
            os.rename(src.with_suffix(""), dest.with_suffix(""))
        invalidate()
        return rel_of(root, dest)


# --- Anhänge ---------------------------------------------------------------

def save_asset(root: Path, page_rel: str, filename: str, data: bytes) -> str:
    """Datei unter _anhänge/ ablegen, Link relativ zur Seite zurückgeben."""
    if len(data) > MAX_ASSET:
        raise Fehler("Die Datei ist zu groß (max. 50 MB).")
    page_rel = clean_rel(page_rel)
    base = clean_title(Path(filename or "datei").stem)
    suffix = re.sub(r"[^A-Za-z0-9.]", "", Path(filename or "").suffix.lower())[:10]
    with lock:
        d = root / ASSETS
        make_dirs(d)
        name = _unique(d, base, suffix=suffix)
        path = d / (name + suffix)
        _atomic_write(path, data)
    return relative_href(page_rel, f"{ASSETS}/{name}{suffix}")


def file_path(root: Path, rel: str) -> Path:
    rel = clean_rel(unquote(rel))
    path = safe(root, rel)
    if not path.is_file():
        raise NichtGefunden("Datei nicht gefunden.")
    return path


# --- Zwischenspeicher für Suche und Rückverweise ---------------------------

@dataclass
class _Entry:
    stamp: tuple
    text: str
    links: set = field(default_factory=set)


_cache: dict[tuple[str, str], _Entry] = {}


def invalidate() -> None:
    _cache.clear()


def _entries(root: Path):
    key_root = str(root)
    seen = set()
    for rel in all_pages(root):
        path = root / rel
        try:
            st = path.stat()
        except OSError:
            continue
        stamp = (st.st_mtime_ns, st.st_size)
        key = (key_root, rel)
        seen.add(key)
        e = _cache.get(key)
        if e is None or e.stamp != stamp:
            try:
                text = path.read_text("utf-8", "replace")
            except OSError:
                continue
            e = _Entry(stamp, text, links_in(rel, text))
            _cache[key] = e
        yield rel, e
    for key in [k for k in _cache if k[0] == key_root and k not in seen]:
        _cache.pop(key, None)


def backlinks(root: Path, rel: str) -> list[dict]:
    rel = clean_rel(rel)
    out = []
    for other, e in _entries(root):
        if other != rel and rel in e.links:
            out.append({"path": other, "title": title_of(other)})
    return out


def _snippet(text: str, needle: str, width: int = 70) -> str:
    i = text.casefold().find(needle)
    if i < 0:
        return text[: width * 2].replace("\n", " ").strip()
    start, end = max(0, i - width), min(len(text), i + len(needle) + width)
    s = text[start:end].replace("\n", " ").strip()
    return ("…" if start else "") + s + ("…" if end < len(text) else "")


def search(root: Path, query: str, limit: int = 50) -> list[dict]:
    words = [w.casefold() for w in query.split() if w.strip()]
    if not words:
        return []
    hits = []
    for rel, e in _entries(root):
        hay_title = rel.casefold()
        hay = e.text.casefold()
        if not all(w in hay_title or w in hay for w in words):
            continue
        score = sum(3 for w in words if w in title_of(rel).casefold()) + sum(hay.count(w) for w in words) * 0.01
        hits.append((-score, rel.casefold(), {"path": rel, "title": title_of(rel),
                                              "snippet": _snippet(e.text, words[0])}))
    hits.sort(key=lambda h: (h[0], h[1]))
    return [h[2] for h in hits[:limit]]


# --- Aufgaben --------------------------------------------------------------

TASK_RE = re.compile(r"^(?P<indent>\s*)(?P<bullet>[-*+]|\d+[.)]) \[(?P<mark>[ xX])\] (?P<text>.*)$")
DUE_RE = re.compile(r"(?:📅|@)\s?(\d{4}-\d{2}-\d{2})")


def tasks(root: Path, offen: bool = True, bis: date | None = None, seite: str | None = None) -> list[dict]:
    """Aufgaben (- [ ] …) aus allen Seiten. Fälligkeit: „📅 2026-12-24“ oder „@2026-12-24“."""
    out = []
    pages = [clean_rel(seite)] if seite else None
    for rel, e in _entries(root):
        if pages and rel not in pages:
            continue
        lineno = 0
        for is_code, seg in _segments(e.text):
            for line in seg.splitlines():
                lineno += 1
                if is_code:
                    continue
                m = TASK_RE.match(line)
                if not m:
                    continue
                done = m.group("mark") != " "
                if offen and done:
                    continue
                dm = DUE_RE.search(m.group("text"))
                due = dm.group(1) if dm else None
                if bis is not None and (not due or due > bis.isoformat()):
                    continue
                out.append({"page": rel, "line": lineno, "text": m.group("text").strip(),
                            "done": done, "due": due})
    out.sort(key=lambda t: (t["due"] or "9999", t["page"].casefold(), t["line"]))
    return out


def set_task(root: Path, rel: str, line: int, done: bool, text: str | None = None) -> None:
    with lock:
        data = read(root, rel)
        lines = data["content"].split("\n")
        if not 1 <= line <= len(lines):
            raise Fehler("Diese Zeile gibt es nicht.")
        m = TASK_RE.match(lines[line - 1])
        if not m or (text is not None and m.group("text").strip() != text.strip()):
            raise Fehler("In dieser Zeile steht keine passende Aufgabe (die Seite hat sich vielleicht geändert).")
        s, e = m.span("mark")
        lines[line - 1] = lines[line - 1][:s] + ("x" if done else " ") + lines[line - 1][e:]
        write(root, rel, "\n".join(lines))


# --- Ordner umziehen ---------------------------------------------------------

def migrate(old: Path, new: Path) -> int:
    """Gesamten Inhalt von old nach new verschieben. Links bleiben gültig,
    weil sie relativ sind."""
    old_r, new_r = old.resolve(), new.resolve()
    if old_r == new_r:
        return 0
    if old_r in new_r.parents or new_r in old_r.parents:
        raise Fehler("Alter und neuer Ordner dürfen nicht ineinander liegen.")
    make_dirs(new)
    if any(not e.name.startswith(".notizen-") for e in new.iterdir()):
        raise Fehler("Der neue Ordner ist nicht leer. Bitte einen leeren Ordner wählen oder nur umschalten.")
    n = 0
    with lock:
        for e in list(old.iterdir()):
            target = new / e.name
            shutil.move(str(e), str(target))
            n += 1
            _fix_tree_owner(target)
        invalidate()
    return n


def _fix_tree_owner(p: Path) -> None:
    if os.geteuid() != 0:
        return
    try:
        st = p.parent.stat()
        uid, gid = st.st_uid, st.st_gid
        os.chown(p, uid, gid)
        if p.is_dir():
            for dirpath, dirnames, filenames in os.walk(p):
                for n in dirnames + filenames:
                    os.chown(os.path.join(dirpath, n), uid, gid, follow_symlinks=False)
    except OSError:
        pass


# --- Tagesnotiz ----------------------------------------------------------------

WOCHENTAGE = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"]


def journal_rel(folder: str, day: date) -> str:
    folder = clean_rel(folder) or "Journal"
    return f"{folder}/{day.year}/{day.isoformat()}.md"


def ensure_journal(root: Path, folder: str, day: date) -> str:
    rel = journal_rel(folder, day)
    with lock:
        if not page_path(root, rel).exists():
            head = f"# {WOCHENTAGE[day.weekday()]}, {day.strftime('%d.%m.%Y')}\n"
            write(root, rel, head)
    return rel


def now_stamp() -> str:
    return time.strftime("%H:%M")
