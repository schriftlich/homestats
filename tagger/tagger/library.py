"""Dateien lesen, Tags schreiben, verschieben, rückgängig machen.

Ordner (im Container):
  /downloads/metube      Eingang (MeTube)
  /downloads/music       Navidrome (Standard, in den Einstellungen änderbar)
  /downloads/audiobooks  Audiobookshelf (Standard, in den Einstellungen änderbar)
  /data                  Einstellungen, Gedächtnis, Verlauf, Sicherungen für "Rückgängig"
"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import shutil
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path

from mutagen.id3 import (
    APIC, ID3, TALB, TCOM, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TXXX, ID3NoHeaderError,
)
from mutagen.mp3 import MP3

from . import __version__
from .guess import HOERBUCH, MUSIK, Group, Memory, Track, build_groups, norm, safe_name, target_relpath

log = logging.getLogger("tagger")

MARKER = "HOMESTATS_TAGGER"
REMOVE_FRAMES = ("TXXX:description", "TXXX:synopsis", "TXXX:DESCRIPTION", "TXXX:SYNOPSIS", "TSSE")
LOCK = threading.RLock()


def data_dir() -> Path:
    p = Path(os.environ.get("TAGGER_DATA_DIR", "/data"))
    p.mkdir(parents=True, exist_ok=True)
    return p


def downloads() -> Path:
    return Path(os.environ.get("TAGGER_DOWNLOADS", "/downloads"))


def inbox() -> Path:
    return downloads() / os.environ.get("TAGGER_INBOX", "metube")


EXTERN = "Extern"   # so heißen externe Platten in Pfadangaben, z. B. "Extern/T5/Musik"


def external() -> Path:
    """Externe Platten des Umbrel (${UMBREL_ROOT}/external), z. B. /external/T5."""
    return Path(os.environ.get("TAGGER_EXTERNAL", "/external"))


def abs_path(rel: str) -> Path:
    """Anzeigepfad -> echter Pfad: „Extern/T5/Musik/…“ liegt auf der Platte, alles andere in Downloads."""
    parts = rel.split("/", 1)
    if parts[0] == EXTERN:
        return external() / parts[1] if len(parts) > 1 else external()
    return downloads() / rel


# --- Einstellungen & Gedächtnis -------------------------------------------------

DEFAULT_MUSIC_DIR = "music"
DEFAULT_AUDIOBOOKS_DIR = "audiobooks"


@dataclass
class Settings:
    move: bool = True              # in den Musik- bzw. Hörbuchordner einsortieren
    music_dir: str = DEFAULT_MUSIC_DIR           # relativ zu Downloads (Navidrome)
    audiobooks_dir: str = DEFAULT_AUDIOBOOKS_DIR # relativ zu Downloads (Audiobookshelf)
    square_cover: bool = True      # YouTube-Vorschaubild quadratisch zuschneiden
    strip_description: bool = True # Videobeschreibung (Links, Lyrics) entfernen
    auto: bool = False             # sicher erkannte Gruppen automatisch übernehmen
    auto_minutes: int = 15


def _read_json(name: str, default):
    try:
        return json.loads((data_dir() / name).read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def _write_json(name: str, value) -> None:
    path = data_dir() / name
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1))
    tmp.replace(path)


def load_settings() -> Settings:
    raw = _read_json("settings.json", {})
    s = Settings()
    for k, v in raw.items():
        if hasattr(s, k):
            setattr(s, k, v)
    s.auto_minutes = max(5, int(s.auto_minutes or 15))
    for attr, default in (("music_dir", DEFAULT_MUSIC_DIR), ("audiobooks_dir", DEFAULT_AUDIOBOOKS_DIR)):
        try:
            setattr(s, attr, clean_folder(getattr(s, attr)))
        except ValueError:
            setattr(s, attr, default)   # kaputte settings.json nie zum Absturz führen lassen
    return s


def clean_folder(value) -> str:
    """Zielordner prüfen und normalisieren: relativ zu Downloads, kein „..“, nicht im/über dem Eingang."""
    raw = str(value or "").strip().replace("\\", "/")
    for prefix in ("Downloads/", "downloads/", "/downloads/", "/"):
        if raw.startswith(prefix):
            raw = raw[len(prefix):]
    parts = [p.strip() for p in raw.split("/") if p.strip() not in ("", ".")]
    if parts and parts[0].casefold() in ("extern", "external"):
        parts[0] = EXTERN
        if len(parts) < 3:
            raise ValueError("Bei externen Platten bitte Platte und Ordner angeben, z. B. „Extern/T5/Musik“.")
    if not parts:
        raise ValueError("Bitte einen Ordner angeben, z. B. „music“ oder „Extern/T5/Musik“.")
    if any(p == ".." for p in parts):
        raise ValueError("„..“ ist nicht erlaubt.")
    if any(p.startswith(".") for p in parts):
        raise ValueError("Versteckte Ordner (mit Punkt am Anfang) sind nicht erlaubt.")
    rel = "/".join(parts)
    if parts[0] == EXTERN:
        return rel
    box = inbox().relative_to(downloads()).as_posix() if inbox().is_relative_to(downloads()) else None
    if box and (rel == box or rel.startswith(box + "/")):
        raise ValueError(f"Der Zielordner darf nicht im Eingang ({box}) liegen.")
    if box and box.startswith(rel + "/"):
        raise ValueError(f"Der Zielordner darf den Eingang ({box}) nicht enthalten.")
    return rel


def target_root(kind: str, settings: Settings) -> Path:
    return abs_path(settings.audiobooks_dir if kind == HOERBUCH else settings.music_dir)


def save_settings(s: Settings) -> None:
    _write_json("settings.json", asdict(s))


def load_memory() -> tuple[Memory, set[str]]:
    raw = _read_json("memory.json", {})
    mem = Memory(artists=raw.get("artists", {}), authors=raw.get("authors", {}), kinds=raw.get("kinds", {}))
    return mem, set(raw.get("ignored", []))


def save_memory(mem: Memory, ignored: set[str]) -> None:
    _write_json("memory.json", {"artists": mem.artists, "authors": mem.authors, "kinds": mem.kinds,
                                "ignored": sorted(ignored)})


# --- Einlesen ------------------------------------------------------------------

@dataclass
class FileInfo:
    track: Track
    path: Path
    mtime: float
    size: int
    has_cover: bool
    done: bool


_cache: dict[str, tuple[float, int, FileInfo]] = {}


def _first(tags: ID3 | None, key: str) -> str:
    if not tags or key not in tags:
        return ""
    return str(tags[key].text[0]) if getattr(tags[key], "text", None) else ""


def _trackno(raw: str) -> int | None:
    head = raw.split("/", 1)[0].strip()
    return int(head) if head.isdigit() and 0 < int(head) < 10000 else None


def track_id(relpath: str) -> str:
    return hashlib.sha1(relpath.encode()).hexdigest()[:12]


def read_file(path: Path, relpath: str) -> FileInfo:
    st = path.stat()
    hit = _cache.get(relpath)
    if hit and hit[0] == st.st_mtime and hit[1] == st.st_size:
        return hit[2]
    duration, tags = 0.0, None
    try:
        audio = MP3(path)
        duration = audio.info.length
        tags = audio.tags
    except Exception as e:  # kaputte/unvollständige Datei – trotzdem anzeigen
        log.warning("Kann %s nicht lesen: %s", relpath, e)
    t = Track(
        id=track_id(relpath), relpath=relpath,
        title=_first(tags, "TIT2"), artist=_first(tags, "TPE1"), genre=_first(tags, "TCON"),
        date=_first(tags, "TDRC") or _first(tags, "TYER"), duration=duration,
        album=_first(tags, "TALB"), albumartist=_first(tags, "TPE2"),
        trackno=_trackno(_first(tags, "TRCK")), composer=_first(tags, "TCOM"),
    )
    info = FileInfo(track=t, path=path, mtime=st.st_mtime, size=st.st_size,
                    has_cover=bool(tags and tags.getall("APIC")),
                    done=bool(tags and f"TXXX:{MARKER}" in tags))
    _cache[relpath] = (st.st_mtime, st.st_size, info)
    return info


def scan(min_age: float = 30) -> list[FileInfo]:
    """Alle fertigen MP3s im Eingang (keine halb geladenen, keine versteckten Ordner)."""
    root = inbox()
    out = []
    if not root.is_dir():
        return out
    now = time.time()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for name in sorted(filenames):
            low = name.lower()
            if name.startswith(".") or not low.endswith(".mp3") or ".part" in low or ".temp." in low:
                continue
            path = Path(dirpath) / name
            try:
                if now - path.stat().st_mtime < min_age:
                    continue
                rel = path.relative_to(root).as_posix()
                out.append(read_file(path, rel))
            except FileNotFoundError:
                continue
    return out


@dataclass
class Inbox:
    groups: list[Group]
    files: dict[str, FileInfo]
    done: list[FileInfo]
    ignored: list[FileInfo]


def load_inbox(min_age: float = 30) -> Inbox:
    mem, ignored = load_memory()
    infos = scan(min_age)
    kept = kept_in_inbox()
    for i in infos:
        i.done = i.track.relpath in kept
    files = {i.track.id: i for i in infos}
    todo = [i for i in infos if not i.done and i.track.relpath not in ignored]
    groups = build_groups([i.track for i in todo], mem)
    return Inbox(groups=groups, files=files,
                 done=[i for i in infos if i.done and i.track.relpath not in ignored],
                 ignored=[i for i in infos if i.track.relpath in ignored])


# --- Bibliothek (bereits einsortierte Dateien) ------------------------------------

_INDEX_FILE = "library-index.json"
_index_loaded = False


def _load_index() -> None:
    """Gelesene Tags aus dem letzten Lauf übernehmen – sonst dauert der erste Aufruf bei
    tausenden Dateien auf einer USB-Platte lange."""
    global _index_loaded
    if _index_loaded:
        return
    _index_loaded = True
    for rel, (mtime, size, t, has_cover, done) in _read_json(_INDEX_FILE, {}).items():
        if rel in _cache:
            continue
        try:
            track = Track(**t)
        except TypeError:
            continue   # älteres Format: neu einlesen
        _cache[rel] = (mtime, size, FileInfo(track=track, path=abs_path(rel), mtime=mtime, size=size,
                                             has_cover=has_cover, done=done))


def _save_index(rels: set[str]) -> None:
    data = {}
    for rel in rels:
        hit = _cache.get(rel)
        if hit:
            mtime, size, info = hit
            data[rel] = [mtime, size, asdict(info.track), info.has_cover, info.done]
    _write_json(_INDEX_FILE, data)


def scan_library(kind: str, settings: Settings | None = None) -> list[FileInfo]:
    """Alle MP3s im Musik- bzw. Hörbuchordner. Schlüssel ist der Anzeigepfad (z. B. „Extern/T5/Musik/…“)."""
    settings = settings or load_settings()
    root = target_root(kind, settings)
    if not root.is_dir():
        return []
    with LOCK:
        _load_index()
        before = len(_cache)
        changed = False
        out = []
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for name in sorted(filenames):
                if name.startswith(".") or not name.lower().endswith(".mp3"):
                    continue
                path = Path(dirpath) / name
                rel = _rel(path)
                try:
                    st = path.stat()
                except OSError:
                    continue
                hit = _cache.get(rel)
                if not (hit and hit[0] == st.st_mtime and hit[1] == st.st_size):
                    changed = True
                try:
                    out.append(read_file(path, rel))
                except OSError:
                    continue
        if changed or len(_cache) != before:
            other = target_root(MUSIK if kind == HOERBUCH else HOERBUCH, settings)
            keep = {i.track.relpath for i in out}
            # Einträge des anderen Ordners behalten, verschwundene Dateien hier vergessen
            for rel, (_, _, info) in list(_cache.items()):
                if info.path.is_relative_to(other):
                    keep.add(rel)
            _save_index(keep)
        return out


@dataclass
class LibAlbum:
    id: str
    folder: str               # Anzeigepfad des Ordners
    kind: str
    files: list[FileInfo]
    album: str
    artist: str
    year: str
    genre: str
    problems: list[str]

    @property
    def name(self) -> str:
        return self.album or self.folder.rsplit("/", 1)[-1]

    @property
    def cover_id(self) -> str | None:
        return next((f.track.id for f in self.files if f.has_cover), None)

    def matches(self, q: str) -> bool:
        words = [norm(w) for w in q.split()]
        words = [w for w in words if w]
        if not words:
            return True
        hay = norm(" ".join([self.album, self.artist, self.folder, self.genre] +
                            [f.track.title + " " + f.track.artist for f in self.files]))
        return all(w in hay for w in words)


def natural_key(s: str) -> list:
    """„BWV 2“ vor „BWV 10“: Zahlen im Namen als Zahlen sortieren."""
    return [int(p) if p.isdigit() else p.casefold() for p in re.split(r"(\d+)", s)]


def _leading_no(stem: str) -> int | None:
    """Nummer vorne im Dateinamen, z. B. „03 - Titel“, „03. Titel“, „03_Titel“."""
    m = re.match(r"\s*(\d{1,3})(?:\s*[-._)]\s*|\s+)\D", stem)
    return int(m.group(1)) if m and int(m.group(1)) > 0 else None


def _most_common(values: list[str]) -> str:
    vals = [v for v in values if v]
    return max(set(vals), key=vals.count) if vals else ""


PROBLEMS = {"cover": "Cover fehlt", "artist": "Interpret uneinheitlich", "album": "Album fehlt",
            "title": "Titel fehlen", "nr": "Nummern fehlen"}


def library_albums(kind: str, settings: Settings | None = None) -> list[LibAlbum]:
    """Bibliothek nach Ordnern gruppiert: ein Ordner = ein Album bzw. Hörbuch."""
    files = scan_library(kind, settings)
    by_dir: dict[str, list[FileInfo]] = {}
    for f in files:
        by_dir.setdefault(f.track.folder, []).append(f)
    out = []
    for folder, fs in by_dir.items():
        fs.sort(key=lambda f: (f.track.trackno or _leading_no(f.track.stem) or 10_000, natural_key(f.track.relpath)))
        ts = [f.track for f in fs]
        album = _most_common([t.album for t in ts])
        artist = _most_common([t.albumartist for t in ts]) or _most_common([t.artist for t in ts])
        problems = []
        if not all(f.has_cover for f in fs):
            problems.append("cover")
        if len({t.albumartist for t in ts}) > 1 or (not any(t.albumartist for t in ts)
                                                     and len({t.artist for t in ts}) > 1):
            problems.append("artist")
        if not all(t.album for t in ts):
            problems.append("album")
        if not all(t.title for t in ts):
            problems.append("title")
        if kind == MUSIK and len(ts) > 1 and not all(t.trackno for t in ts):
            problems.append("nr")
        out.append(LibAlbum(
            id=hashlib.sha1(folder.encode()).hexdigest()[:12], folder=folder, kind=kind, files=fs,
            album=album, artist=artist, year=_most_common([t.date[:4] for t in ts]),
            genre=_most_common([t.genre for t in ts]), problems=problems))
    out.sort(key=lambda a: (norm(a.artist) or "~", norm(a.name)))
    return out


def find_album(kind: str, album_id: str) -> LibAlbum | None:
    return next((a for a in library_albums(kind) if a.id == album_id), None)


def group_from_album(a: LibAlbum) -> Group:
    """Album aus der Bibliothek in dieselbe Form bringen wie eine Gruppe im Eingang."""
    from .guess import Proposal
    tracks = [f.track for f in a.files]
    narrator = _most_common([t.composer for t in tracks]) if a.kind == HOERBUCH else ""
    proposals = {t.id: Proposal(title=t.title or t.stem,
                                artist="" if not t.artist or t.artist == a.artist else t.artist,
                                track=t.trackno or _leading_no(t.stem), sure=True)
                 for t in tracks}
    # ohne Album-Tag: Ordnername als Vorschlag
    return Group(id=a.id, folder=a.folder, kind=a.kind, album=a.album or a.name, albumartist=a.artist,
                 year=a.year, genre=a.genre, narrator=narrator, tracks=tracks, proposals=proposals)


def cover_from_upload(data: bytes, max_size: int = 1000) -> bytes:
    """Hochgeladenes Bild prüfen, mittig quadratisch zuschneiden und als JPEG liefern."""
    from PIL import Image

    try:
        im = Image.open(io.BytesIO(data))
        im.load()
    except Exception:
        raise ApplyError("Das Cover ist kein lesbares Bild (JPEG oder PNG).")
    w, h = im.size
    side = min(w, h)
    im = im.crop(((w - side) // 2, (h - side) // 2, (w - side) // 2 + side, (h - side) // 2 + side))
    im = im.convert("RGB")
    if side > max_size:
        im = im.resize((max_size, max_size), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=90)
    return buf.getvalue()


def file_by_id(tid: str) -> FileInfo | None:
    """Datei aus dem Lese-Cache (Bibliothek oder Eingang) über ihre ID finden."""
    _load_index()
    return next((info for _, _, info in list(_cache.values()) if info.track.id == tid), None)


IMAGE_EXT = (".jpg", ".jpeg", ".png", ".webp")


def folder_images(a: LibAlbum) -> dict[str, Path]:
    """Bilder im Albumordner (z. B. cover.jpg, folder.jpg) – lassen sich als Cover übernehmen."""
    d = abs_path(a.folder)
    try:
        return {p.name: p for p in sorted(d.iterdir())
                if p.is_file() and p.suffix.lower() in IMAGE_EXT and not p.name.startswith(".")}
    except OSError:
        return {}


# --- Coversuche (MusicBrainz/Cover Art Archive und iTunes) ---

COVER_HOSTS = ("coverartarchive.org", "archive.org", "mzstatic.com")
USER_AGENT = "homestats-mp3-tagger/1.0 (https://github.com/schriftlich/homestats)"


def _http_get(url: str, timeout: float = 10, limit: int = 15_000_000) -> tuple[bytes, str]:
    import urllib.request

    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(limit + 1)[:limit + 1], r.geturl()


def _allowed_cover_url(url: str) -> bool:
    from urllib.parse import urlparse

    u = urlparse(url)
    host = (u.hostname or "").lower()
    return u.scheme == "https" and any(host == h or host.endswith("." + h) for h in COVER_HOSTS)


def search_covers(query: str, artist: str = "", album: str = "") -> tuple[list[dict], list[str]]:
    """Cover-Kandidaten: [{thumb, url, label, source}] und Fehlermeldungen je Quelle."""
    from urllib.parse import quote, urlencode

    results, errors = [], []
    q = " ".join((query or f"{artist} {album}").split())
    if not q:
        return [], ["Bitte Interpret oder Album eingeben."]
    # MusicBrainz: Release-Gruppen (Alben), Cover über das Cover Art Archive
    try:
        if album and not query:
            mbq = f'releasegroup:"{album}"' + (f' AND artist:"{artist}"' if artist else "")
        else:
            mbq = q
        raw, _ = _http_get("https://musicbrainz.org/ws/2/release-group/?" +
                           urlencode({"query": mbq, "fmt": "json", "limit": 8}))
        for rg in json.loads(raw).get("release-groups", [])[:8]:
            who = "".join(c.get("name", "") + c.get("joinphrase", "") for c in rg.get("artist-credit", []))
            year = (rg.get("first-release-date") or "")[:4]
            base = f"https://coverartarchive.org/release-group/{rg['id']}"
            results.append({"thumb": base + "/front-250", "url": base + "/front-1200", "source": "MusicBrainz",
                            "label": " · ".join(x for x in (rg.get("title", ""), who, year) if x)})
    except Exception as e:  # Netz weg, Dienst langsam …
        errors.append(f"MusicBrainz nicht erreichbar ({type(e).__name__}).")
    # iTunes: gute Abdeckung bei aktueller Musik, Cover bis 1000 px
    try:
        raw, _ = _http_get("https://itunes.apple.com/search?" + urlencode(
            {"term": q, "entity": "album", "limit": 8, "country": "DE"}))
        for it in json.loads(raw).get("results", [])[:8]:
            art = it.get("artworkUrl100")
            if not art:
                continue
            results.append({"thumb": art.replace("100x100bb", "250x250bb"),
                            "url": art.replace("100x100bb", "1000x1000bb"), "source": "iTunes",
                            "label": " · ".join(x for x in (it.get("collectionName", ""), it.get("artistName", ""),
                                                            (it.get("releaseDate") or "")[:4]) if x)})
    except Exception as e:
        errors.append(f"iTunes nicht erreichbar ({type(e).__name__}).")
    return results, errors


def download_cover(url: str) -> bytes:
    """Cover aus der Suche laden – nur von den bekannten Cover-Diensten (keine beliebigen Adressen)."""
    if not _allowed_cover_url(url):
        raise ApplyError("Dieses Cover kommt nicht aus der Coversuche.")
    try:
        data, final = _http_get(url, timeout=20)
    except Exception as e:
        raise ApplyError(f"Cover konnte nicht geladen werden ({type(e).__name__}) – evtl. gibt es dafür keins.")
    if not _allowed_cover_url(final):
        raise ApplyError("Das Cover wurde auf eine unbekannte Adresse umgeleitet.")
    return cover_from_upload(data)


def pending_cover_path(album_id: str) -> Path:
    return data_dir() / "covers" / f"{album_id}.jpg"


# --- Cover ---------------------------------------------------------------------

def square_jpeg(data: bytes, max_size: int = 1000) -> bytes | None:
    """Mittiges Quadrat aus dem (meist 16:9) YouTube-Vorschaubild."""
    from PIL import Image

    try:
        im = Image.open(io.BytesIO(data))
        im.load()
    except Exception:
        return None
    w, h = im.size
    if abs(w - h) <= 2 and max(w, h) <= max_size:
        return None  # schon quadratisch
    side = min(w, h)
    left, top = (w - side) // 2, (h - side) // 2
    im = im.crop((left, top, left + side, top + side)).convert("RGB")
    if side > max_size:
        im = im.resize((max_size, max_size), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=90)
    return buf.getvalue()


def cover_bytes(path: Path, square: bool, thumb: int | None = 240) -> bytes | None:
    from PIL import Image

    try:
        tags = ID3(path)
    except Exception:
        return None
    pics = tags.getall("APIC")
    if not pics:
        return None
    data = pics[0].data
    if square:
        data = square_jpeg(data) or data
    if thumb:
        try:
            im = Image.open(io.BytesIO(data)).convert("RGB")
            im.thumbnail((thumb, thumb))
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=80)
            data = buf.getvalue()
        except Exception:
            return None
    return data


# --- Übernehmen ----------------------------------------------------------------

@dataclass
class Item:
    """Was mit einer Datei passieren soll."""
    track_id: str
    title: str
    artist: str
    track: int | None = None


@dataclass
class Plan:
    group_id: str
    kind: str
    album: str
    albumartist: str
    year: str = ""
    genre: str = ""
    narrator: str = ""
    move: bool = True
    items: list[Item] = field(default_factory=list)
    keep_name: bool = False        # nicht verschieben und auch nicht umbenennen (Bibliothek)
    cover: bytes | None = None     # neues Cover (JPEG) für alle Dateien


class ApplyError(Exception):
    pass


def unique_path(p: Path) -> Path:
    if not p.exists():
        return p
    for n in range(2, 1000):
        q = p.with_name(f"{p.stem} ({n}){p.suffix}")
        if not q.exists():
            return q
    raise ApplyError(f"Kein freier Dateiname für {p}")


def write_tags(path: Path, plan: Plan, item: Item, total: int, settings: Settings) -> None:
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        tags = ID3()

    def put(frame_cls, key: str, value: str):
        tags.delall(key)
        if value:
            tags.add(frame_cls(encoding=3, text=[value]))

    put(TIT2, "TIT2", item.title)
    put(TPE1, "TPE1", item.artist or plan.albumartist)
    put(TPE2, "TPE2", plan.albumartist)
    put(TALB, "TALB", plan.album)
    put(TCON, "TCON", plan.genre)
    put(TDRC, "TDRC", plan.year)
    tags.delall("TYER")
    put(TRCK, "TRCK", f"{item.track}/{total}" if item.track and total > 1 else (str(item.track) if item.track else ""))
    tags.delall("TPOS")
    if plan.kind == HOERBUCH:
        put(TCOM, "TCOM", plan.narrator)   # Audiobookshelf: Sprecher
    if settings.strip_description:
        for key in REMOVE_FRAMES:
            tags.delall(key)
    if plan.cover:
        tags.delall("APIC")
        tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=plan.cover))
    elif settings.square_cover:
        pics = tags.getall("APIC")
        if pics:
            sq = square_jpeg(pics[0].data)
            if sq:
                tags.delall("APIC")
                tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=sq))
    tags.delall(f"TXXX:{MARKER}")
    tags.add(TXXX(encoding=3, desc=MARKER, text=[__version__]))
    tags.save(path, v2_version=3)


def target_for(plan: Plan, item: Item, info: FileInfo, settings: Settings | None = None) -> Path:
    multi = len(plan.items) > 1
    if plan.move:
        s = settings or load_settings()
        root = s.audiobooks_dir if plan.kind == HOERBUCH else s.music_dir
        rel = target_relpath(plan.kind, plan.album, plan.albumartist, item.title, item.track,
                             plan.narrator, plan.genre, multi=multi, root=root)
        return abs_path(rel)
    if plan.keep_name:
        return info.path   # Bibliothek: nur Tags ändern, Datei bleibt, wo sie ist
    # bleibt im Eingang, bekommt nur einen sauberen Namen
    prefix = f"{item.track:02d} - " if item.track and multi and plan.kind == MUSIK else ""
    return info.path.with_name(prefix + safe_name(item.title) + ".mp3")


def preview_targets(plan: Plan, files: dict[str, FileInfo], settings: Settings | None = None) -> dict[str, str]:
    out = {}
    settings = settings or load_settings()
    for it in plan.items:
        p = target_for(plan, it, files[it.track_id], settings)
        out[it.track_id] = _rel(p)
    return out


def apply(plan: Plan, files: dict[str, FileInfo], settings: Settings, auto: bool = False) -> dict:
    """Tags schreiben und Dateien umbenennen/verschieben. Gibt den Verlaufseintrag zurück."""
    if not plan.items:
        raise ApplyError("Keine Datei ausgewählt.")
    if plan.kind == HOERBUCH and not plan.albumartist:
        raise ApplyError("Bitte den Autor eintragen.")
    if not plan.album:
        raise ApplyError("Album bzw. Buchtitel fehlt.")
    with LOCK:
        entry_id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
        undo_dir = data_dir() / "undo" / entry_id
        undo_dir.mkdir(parents=True, exist_ok=True)
        done, errors = [], []
        sources = set()
        for n, item in enumerate(plan.items):
            info = files.get(item.track_id)
            if not info or not info.path.exists():
                errors.append(f"Datei nicht mehr vorhanden ({item.title})")
                continue
            src = info.path
            dst = target_for(plan, item, info, settings)
            # Erst prüfen, dann ändern: entweder alles klappt oder die Datei bleibt unverändert
            problem = _check_writable(src, dst)
            if problem:
                errors.append(problem)
                continue
            backup = undo_dir / f"{n}.id3"
            try:
                ID3(src).save(_touch(backup), v2_version=4)
            except ID3NoHeaderError:
                backup = None
            except OSError as e:
                errors.append(f"{_rel(src)}: Sicherung fehlgeschlagen ({e.strerror or e})")
                continue
            tagged = False
            st = src.stat()
            try:
                write_tags(src, plan, item, len(plan.items), settings)
                tagged = True
                if dst != src:
                    make_dirs(dst.parent)
                    dst = unique_path(dst)
                    _move(src, dst)
                    fix_owner(dst)
            except OSError as e:
                where = e.filename if getattr(e, "filename", None) else src
                errors.append(f"{_rel(Path(where))}: {_os_error(e)}")
                if tagged and src.exists():
                    _restore_tags(src, backup)   # nicht halb fertig liegen lassen
                    os.utime(src, ns=(st.st_atime_ns, st.st_mtime_ns))
                continue
            sources.add(src.parent)
            done.append({"old": _rel(src), "new": _rel(dst), "backup": backup.name if backup else None,
                         "title": item.title})
            _cache.pop(info.track.relpath, None)
        for d in sorted(sources, key=lambda p: len(p.parts), reverse=True):
            if d.resolve() == inbox().resolve() or inbox().resolve() in d.resolve().parents:
                _remove_empty_dirs(d)
            else:
                _remove_empty_dirs_lib(d)
        entry = {
            "id": entry_id, "time": time.time(), "auto": auto, "kind": plan.kind,
            "label": f"{plan.albumartist} – {plan.album}" if plan.albumartist else plan.album,
            "move": plan.move, "items": done, "errors": errors, "undone": False,
        }
        if done:
            _append_log(entry)
        else:
            shutil.rmtree(undo_dir, ignore_errors=True)
        return entry


def _os_error(e: OSError) -> str:
    if isinstance(e, PermissionError):
        return "keine Schreibrechte"
    return e.strerror or str(e)


def _check_writable(src: Path, dst: Path) -> str | None:
    if not os.access(src, os.W_OK):
        return f"{_rel(src)}: Datei ist schreibgeschützt (keine Schreibrechte)"
    if dst.parent != src.parent and not os.access(src.parent, os.W_OK):
        return f"{_rel(src.parent)}: Ordner ist schreibgeschützt, Datei kann nicht verschoben werden"
    # nächsten existierenden Ordner auf dem Weg zum Ziel prüfen
    d = dst.parent
    while not d.exists() and d != d.parent:
        d = d.parent
    if not os.access(d, os.W_OK):
        return f"{_rel(d)}: Ordner ist schreibgeschützt, Ziel kann nicht angelegt werden"
    return None


def fix_owner(p: Path) -> None:
    """Neue Ordner/Dateien bekommen den Besitzer des Ordners darüber (falls wir root sind).

    So passt es in Downloads wie auf einer externen Platte mit anderem Besitzer."""
    if os.geteuid() != 0:
        return
    try:
        st = p.parent.stat()
        os.chown(p, st.st_uid, st.st_gid)
    except OSError:
        pass


def make_dirs(d: Path) -> None:
    missing = []
    while not d.exists():
        missing.append(d)
        d = d.parent
    for m in reversed(missing):
        m.mkdir(exist_ok=True)
        fix_owner(m)


def _restore_tags(path: Path, backup: Path | None) -> None:
    try:
        ID3(path).delete(path)
        if backup and backup.exists() and backup.stat().st_size:
            ID3(backup).save(path, v2_version=4)
        _cache.pop(_rel_inbox(path), None)
    except Exception:
        log.exception("Konnte Tags von %s nicht zurücksetzen", path)


def _rel_inbox(p: Path) -> str:
    try:
        return p.relative_to(inbox()).as_posix()
    except ValueError:
        return p.as_posix()


def _touch(p: Path) -> Path:
    p.write_bytes(b"")
    return p


def _rel(p: Path) -> str:
    """Anzeigepfad: relativ zu Downloads bzw. „Extern/…“ für externe Platten (Gegenstück zu abs_path)."""
    for root, prefix in ((downloads(), ""), (external(), EXTERN + "/")):
        try:
            return prefix + p.relative_to(root).as_posix()
        except ValueError:
            continue
    return p.as_posix()


def _move(src: Path, dst: Path) -> None:
    try:
        os.rename(src, dst)
    except OSError as e:
        if e.errno != 18:  # EXDEV: anderes Dateisystem
            raise
        shutil.move(src, dst)


def _remove_empty_dirs(d: Path) -> None:
    """Leere Ordner im Eingang aufräumen (nie den Eingang selbst)."""
    root = inbox().resolve()
    d = d.resolve()
    while d != root and root in d.parents:
        try:
            d.rmdir()
        except OSError:
            return
        d = d.parent


# --- Verlauf & Rückgängig -------------------------------------------------------

def _append_log(entry: dict) -> None:
    with open(data_dir() / "log.jsonl", "a") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def kept_in_inbox() -> set[str]:
    """Dateien, die bewusst getaggt im Eingang gelassen wurden (relativ zum Eingang)."""
    prefix = inbox().relative_to(downloads()).as_posix() + "/" if inbox().is_relative_to(downloads()) else ""
    out = set()
    for e in history(100_000):
        if e.get("undone") or e.get("move", True):
            continue
        for it in e["items"]:
            if it["new"].startswith(prefix):
                out.add(it["new"][len(prefix):])
    return out


def history(limit: int = 200) -> list[dict]:
    try:
        lines = (data_dir() / "log.jsonl").read_text().splitlines()
    except FileNotFoundError:
        return []
    entries = {}
    for ln in lines:
        try:
            e = json.loads(ln)
        except json.JSONDecodeError:
            continue
        entries[e["id"]] = e   # spätere Zeilen (z. B. "undone") überschreiben frühere
    return sorted(entries.values(), key=lambda e: e["time"], reverse=True)[:limit]


def undo(entry_id: str) -> list[str]:
    with LOCK:
        entry = next((e for e in history(10_000) if e["id"] == entry_id), None)
        if not entry or entry.get("undone"):
            raise ApplyError("Eintrag nicht gefunden oder schon rückgängig gemacht.")
        undo_dir = data_dir() / "undo" / entry_id
        errors = []
        for it in reversed(entry["items"]):
            cur, old = abs_path(it["new"]), abs_path(it["old"])
            if not cur.exists():
                errors.append(f"Nicht mehr da: {it['new']}")
                continue
            try:
                if it.get("backup") and (undo_dir / it["backup"]).exists():
                    saved = ID3(undo_dir / it["backup"])
                    ID3(cur).delete(cur)
                    saved.save(cur, v2_version=4)
                make_dirs(old.parent)
                dst = unique_path(old) if cur != old else old
                if cur != dst:
                    _move(cur, dst)
                _remove_empty_dirs_lib(cur.parent)
            except OSError as e:
                errors.append(f"{it['new']}: {e.strerror or e}")
        entry["undone"] = True
        entry["undo_errors"] = errors
        _append_log(entry)
        _cache.clear()
        return errors


def _remove_empty_dirs_lib(d: Path) -> None:
    """Nach dem Zurückschieben leere Album-/Autorordner im Musik- bzw. Hörbuchordner entfernen.

    Die Zielordner selbst bleiben stehen – auch die Standardordner und frühere Einstellungen,
    falls der Ordner inzwischen geändert wurde."""
    s = load_settings()
    roots = [downloads().resolve(), external().resolve()]
    stop = set(roots) | {inbox().resolve()}
    for rel in {s.music_dir, s.audiobooks_dir, DEFAULT_MUSIC_DIR, DEFAULT_AUDIOBOOKS_DIR}:
        p = abs_path(rel).resolve()
        stop.add(p)
        stop.update(p.parents)   # alles oberhalb eines Zielordners bleibt stehen
    d = d.resolve()
    while d not in stop and any(r in d.parents for r in roots):
        try:
            d.rmdir()
        except OSError:
            return
        d = d.parent


# --- Lernen aus Korrekturen ------------------------------------------------------

def remember(group: Group, plan: Plan) -> None:
    mem, ignored = load_memory()
    if plan.kind != group.kind:
        mem.kinds[group.id] = plan.kind
    if plan.kind == HOERBUCH:
        if plan.albumartist and plan.album:
            mem.authors[norm(plan.album)] = plan.albumartist
    elif plan.albumartist and norm(plan.albumartist) != norm(group.albumartist):
        from .guess import clean_channel
        for t in group.tracks:
            ch = clean_channel(t.artist)
            if ch and norm(ch) != norm(plan.albumartist):
                mem.artists[norm(ch)] = plan.albumartist
    save_memory(mem, ignored)


def set_kind(group_id: str, kind: str) -> None:
    mem, ignored = load_memory()
    mem.kinds[group_id] = kind
    save_memory(mem, ignored)


def set_ignored(relpaths: list[str], on: bool) -> None:
    mem, ignored = load_memory()
    ignored = (ignored | set(relpaths)) if on else (ignored - set(relpaths))
    save_memory(mem, ignored)


def plan_from_group(g: Group, settings: Settings) -> Plan:
    return Plan(group_id=g.id, kind=g.kind, album=g.album, albumartist=g.albumartist, year=g.year,
                genre=g.genre, narrator=g.narrator, move=settings.move,
                items=[Item(t.id, g.proposals[t.id].title, g.proposals[t.id].artist, g.proposals[t.id].track)
                       for t in g.tracks])


# --- Automatik -----------------------------------------------------------------

def auto_run(min_age_minutes: int = 10) -> list[dict]:
    """Sicher erkannte Gruppen übernehmen, deren Dateien seit ein paar Minuten unverändert sind."""
    settings = load_settings()
    box = load_inbox(min_age=min_age_minutes * 60)
    results = []
    old_enough = {i.track.relpath for i in box.files.values()}
    young = [i.track.relpath for i in scan(min_age=0) if i.track.relpath not in old_enough]
    for g in box.groups:
        if not g.sure:
            continue
        # Ordner wird evtl. noch befüllt (Playlist lädt noch): warten, bis alle Dateien alt genug sind
        if g.folder and any(p.startswith(g.folder + "/") for p in young):
            continue
        try:
            results.append(apply(plan_from_group(g, settings), box.files, settings, auto=True))
        except ApplyError as e:
            log.warning("Automatik %s: %s", g.album, e)
    return results


class AutoWorker(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True, name="tagger-auto")
        self.stop = threading.Event()
        self.last_run: float | None = None
        self.last_result: str = ""

    def run(self):
        while not self.stop.wait(30):
            s = load_settings()
            if not s.auto:
                continue
            if self.last_run and time.time() - self.last_run < s.auto_minutes * 60:
                continue
            self.last_run = time.time()
            try:
                res = auto_run()
                n = sum(len(r["items"]) for r in res)
                self.last_result = f"{n} Datei(en) übernommen" if n else "nichts Neues"
            except Exception as e:  # nie den Thread sterben lassen
                log.exception("Automatik fehlgeschlagen")
                self.last_result = f"Fehler: {e}"
