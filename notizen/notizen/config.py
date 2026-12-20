"""Einstellungen und Speicherorte.

Der Notizen-Ordner wird als „virtueller“ Pfad gespeichert, z. B.
„Home/Documents/Notizen“ oder „Extern/T5/Notizen“. Erlaubt sind nur Ordner
unterhalb der beiden eingebundenen Bereiche:

- Home   → ${UMBREL_ROOT}/data/storage (in umbrelOS: Home der Dateien-App)
- Extern → ${UMBREL_ROOT}/external (externe Platten)
"""
from __future__ import annotations

import json
import os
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


class OrtFehler(ValueError):
    """Ungültiger oder nicht erreichbarer Ordner."""


def _settings_file() -> Path:
    return DATA_DIR / "settings.json"


def load() -> dict:
    try:
        data = json.loads(_settings_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data.setdefault("notes_dir", DEFAULT_DIR)
    data.setdefault("mcp_tokens", [])
    data.setdefault("inbox", "Eingang")
    data.setdefault("journal", "Journal")
    data.setdefault("favorites", [])
    return data


def save(data: dict) -> None:
    with _lock:
        f = _settings_file()
        f.parent.mkdir(parents=True, exist_ok=True)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, f)


def update(**changes) -> dict:
    data = load()
    data.update(changes)
    save(data)
    return data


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


def new_token(name: str) -> str:
    token = "ntz_" + secrets.token_urlsafe(32)
    data = load()
    data["mcp_tokens"].append({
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
    data = load()
    for t in data["mcp_tokens"]:
        if secrets.compare_digest(t["hash"], h):
            if not t["last_used"] or time.time() - t["last_used"] > 60:
                t["last_used"] = int(time.time())
                save(data)
            return t
    return None


def delete_token(token_id: str) -> None:
    data = load()
    data["mcp_tokens"] = [t for t in data["mcp_tokens"] if t["id"] != token_id]
    save(data)
