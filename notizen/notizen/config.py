"""Einstellungen und Speicherorte.

Der Notizen-Ordner wird als „virtueller“ Pfad gespeichert, z. B.
„Home/Documents/Notizen“ oder „Extern/T5/Notizen“. Erlaubt sind nur Ordner
unterhalb der beiden eingebundenen Bereiche:

- Home   → ${UMBREL_ROOT}/data/storage (in umbrelOS: Home der Dateien-App)
- Extern → ${UMBREL_ROOT}/external (externe Platten)
"""
from __future__ import annotations

import contextvars
import json
import os
import re
import secrets
import hashlib
import threading
import time
from pathlib import Path

from .owner import make_dirs

DATA_DIR = Path(os.environ.get("NOTIZEN_DATA_DIR", "/data"))
ROOTS = {
    "Home": Path(os.environ.get("NOTIZEN_HOME", "/storage")),
    "Extern": Path(os.environ.get("NOTIZEN_EXTERNAL", "/external")),
}
DEFAULT_DIR = "Home/Documents/Notizen"

_lock = threading.Lock()

# Personen: jede hat eigenen Ordner, Eingang, Tagesnotizen, Favoriten und KI-Zugänge.
PERSON_KEYS = ("notes_dir", "inbox", "journal", "favorites")
_person: contextvars.ContextVar[str | None] = contextvars.ContextVar("notizen_person", default=None)


def set_person(pid: str | None):
    """Person für die laufende Anfrage festlegen (Cookie im Browser, Token bei der KI)."""
    return _person.set(pid)


def reset_person(token) -> None:
    _person.reset(token)


class OrtFehler(ValueError):
    """Ungültiger oder nicht erreichbarer Ordner."""


def _settings_file() -> Path:
    return DATA_DIR / "settings.json"


def _raw() -> dict:
    try:
        data = json.loads(_settings_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data.setdefault("mcp_tokens", [])
    if not data.get("personen"):
        # Bisherige Einstellungen werden die erste Person.
        first = {"id": "p" + secrets.token_hex(3), "name": "Ich",
                 "notes_dir": data.get("notes_dir", DEFAULT_DIR), "inbox": data.get("inbox", "Eingang"),
                 "journal": data.get("journal", "Journal"), "favorites": data.get("favorites", [])}
        data["personen"] = [first]
        for t in data["mcp_tokens"]:
            t.setdefault("person", first["id"])
        save(data)  # sofort speichern, damit die ID der ersten Person fest bleibt
    for k in PERSON_KEYS:
        data.pop(k, None)
    for p in data["personen"]:
        p.setdefault("notes_dir", DEFAULT_DIR)
        p.setdefault("inbox", "Eingang")
        p.setdefault("journal", "Journal")
        p.setdefault("favorites", [])
    first_id = data["personen"][0]["id"]
    for t in data["mcp_tokens"]:
        t.setdefault("person", first_id)
    return data


def _find(data: dict, pid: str | None) -> dict | None:
    return next((p for p in data["personen"] if p["id"] == pid), None)


def person_known(pid: str | None) -> bool:
    return _find(_raw(), pid) is not None


def current(data: dict | None = None) -> dict:
    """Die Person der laufenden Anfrage; ohne Wahl die erste."""
    data = data or _raw()
    return _find(data, _person.get()) or data["personen"][0]


def load() -> dict:
    """Einstellungen aus Sicht der aktuellen Person (notes_dir, inbox, … sind ihre)."""
    data = _raw()
    p = current(data)
    view = dict(data)
    for k in PERSON_KEYS:
        view[k] = p[k]
    view["person"] = {"id": p["id"], "name": p["name"]}
    return view


def save(data: dict) -> None:
    data = {k: v for k, v in data.items() if k not in PERSON_KEYS and k != "person"}
    with _lock:
        f = _settings_file()
        f.parent.mkdir(parents=True, exist_ok=True)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, f)


def update(**changes) -> dict:
    """Ändert Einstellungen; Ordner, Eingang, Tagesnotizen und Favoriten bei der aktuellen Person."""
    data = _raw()
    p = current(data)
    for k, v in changes.items():
        if k in PERSON_KEYS:
            p[k] = v
        else:
            data[k] = v
    save(data)
    return load()


# --- Personen ------------------------------------------------------------------

def personen() -> list[dict]:
    return [{"id": p["id"], "name": p["name"], "notes_dir": p["notes_dir"]} for p in _raw()["personen"]]


def _clean_name(name: str) -> str:
    name = re.sub(r"\s+", " ", (name or "").strip())[:40]
    if not name:
        raise OrtFehler("Bitte einen Namen angeben.")
    return name


def _overlaps(a: str, b: str) -> bool:
    a, b = a.casefold().rstrip("/"), b.casefold().rstrip("/")
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def check_separate(notes_dir: str, pid: str) -> None:
    """Ordner verschiedener Personen dürfen nicht gleich sein oder ineinander liegen."""
    for p in _raw()["personen"]:
        if p["id"] != pid and _overlaps(notes_dir, p["notes_dir"]):
            raise OrtFehler(f"Dieser Ordner gehört schon zu „{p['name']}“ (oder liegt darin). "
                            "Bitte einen eigenen Ordner wählen.")


def add_person(name: str, notes_dir: str | None = None) -> dict:
    name = _clean_name(name)
    data = _raw()
    if any(p["name"].casefold() == name.casefold() for p in data["personen"]):
        raise OrtFehler(f"„{name}“ gibt es schon.")
    folder = normalize(notes_dir or f"{DEFAULT_DIR}-{re.sub(r'[^\w -]', '', name).strip() or 'Person'}")
    pid = "p" + secrets.token_hex(3)
    check_separate(folder, pid)
    ensure(folder)
    data["personen"].append({"id": pid, "name": name, "notes_dir": folder,
                             "inbox": "Eingang", "journal": "Journal", "favorites": []})
    save(data)
    return {"id": pid, "name": name, "notes_dir": folder}


def rename_person(pid: str, name: str) -> None:
    name = _clean_name(name)
    data = _raw()
    p = _find(data, pid)
    if not p:
        raise OrtFehler("Diese Person gibt es nicht.")
    if any(o["name"].casefold() == name.casefold() and o["id"] != pid for o in data["personen"]):
        raise OrtFehler(f"„{name}“ gibt es schon.")
    p["name"] = name
    save(data)


def delete_person(pid: str) -> None:
    """Entfernt die Person und ihre KI-Zugänge. Ihre Notizen-Dateien bleiben unangetastet."""
    data = _raw()
    if not _find(data, pid):
        raise OrtFehler("Diese Person gibt es nicht.")
    if len(data["personen"]) < 2:
        raise OrtFehler("Die letzte Person kann nicht entfernt werden.")
    data["personen"] = [p for p in data["personen"] if p["id"] != pid]
    data["mcp_tokens"] = [t for t in data["mcp_tokens"] if t.get("person") != pid]
    save(data)


def normalize(virtual: str) -> str:
    """„ Home//Documents/ “ → „Home/Documents“; wirft OrtFehler bei Unsinn."""
    parts = [p for p in virtual.replace("\\", "/").split("/") if p.strip()]
    if not parts or parts[0] not in ROOTS:
        raise OrtFehler("Der Ordner muss unter „Home“ oder „Extern“ liegen.")
    for p in parts:
        if p in (".", "..") or "\0" in p:
            raise OrtFehler("Ungültiger Ordnername.")
    if parts[0] == "Extern" and len(parts) < 2:
        raise OrtFehler("Unter „Extern“ bitte eine Platte wählen.")
    return "/".join(p.strip() for p in parts)


def resolve(virtual: str) -> Path:
    """Virtueller Pfad → echter Pfad im Container (ohne ihn anzulegen)."""
    parts = normalize(virtual).split("/")
    root = ROOTS[parts[0]]
    path = root.joinpath(*parts[1:])
    real_root = root.resolve()
    real = path.resolve()
    if real != real_root and real_root not in real.parents:
        raise OrtFehler("Der Ordner liegt außerhalb des erlaubten Bereichs.")
    return path


def ensure(virtual: str) -> Path:
    """Ordner anlegen, falls nötig. Bei „Extern“ muss die Platte da sein."""
    path = resolve(virtual)
    parts = normalize(virtual).split("/")
    if parts[0] == "Extern":
        disk = ROOTS["Extern"] / parts[1]
        if not disk.is_dir():
            raise OrtFehler(f"Die Platte „{parts[1]}“ ist nicht angeschlossen.")
    if path.exists() and not path.is_dir():
        raise OrtFehler("Das ist eine Datei, kein Ordner.")
    make_dirs(path)
    return path


def notes_root() -> Path:
    return ensure(load()["notes_dir"])


def list_folders(virtual: str) -> list[str]:
    """Unterordner eines virtuellen Ordners (für die Ordnerauswahl)."""
    if not virtual.strip("/"):
        return [name for name, root in ROOTS.items() if root.is_dir()]
    top = virtual.strip("/")
    path = ROOTS[top] if top in ROOTS else resolve(virtual)
    if not path.is_dir():
        return []
    names = []
    for e in path.iterdir():
        if e.name.startswith(".") or not e.is_dir():
            continue
        names.append(e.name)
    return sorted(names, key=str.casefold)


# --- MCP-Tokens -----------------------------------------------------------

def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def tokens() -> list[dict]:
    """KI-Zugänge der aktuellen Person."""
    data = _raw()
    pid = current(data)["id"]
    return [t for t in data["mcp_tokens"] if t.get("person") == pid]


def new_token(name: str) -> str:
    token = "ntz_" + secrets.token_urlsafe(32)
    data = _raw()
    data["mcp_tokens"].append({
        "person": current(data)["id"],
        "id": secrets.token_hex(4),
        "name": name.strip()[:60] or "KI-Zugang",
        "hash": _hash(token),
        "created": int(time.time()),
        "last_used": None,
    })
    save(data)
    return token


def check_token(token: str) -> dict | None:
    h = _hash(token.strip())
    data = _raw()
    for t in data["mcp_tokens"]:
        if secrets.compare_digest(t["hash"], h):
            if not t["last_used"] or time.time() - t["last_used"] > 60:
                t["last_used"] = int(time.time())
                save(data)
            return t
    return None


def delete_token(token_id: str) -> None:
    data = _raw()
    pid = current(data)["id"]
    data["mcp_tokens"] = [t for t in data["mcp_tokens"] if not (t["id"] == token_id and t.get("person") == pid)]
    save(data)
