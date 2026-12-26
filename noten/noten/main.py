from __future__ import annotations

import json
import os
import sqlite3
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

BASIS = Path(__file__).parent
VERSION = os.environ.get("NOTEN_VERSION", "dev")
PAPIERKORB_TAGE = 30

SCHEMA = """
CREATE TABLE IF NOT EXISTS stuecke (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    titel TEXT NOT NULL,
    daten TEXT NOT NULL,
    stand INTEGER NOT NULL DEFAULT 1,
    geaendert TEXT NOT NULL,
    geloescht TEXT
);
"""


def daten_ordner() -> Path:
    return Path(os.environ.get("NOTEN_DATA_DIR", "/data"))


@contextmanager
def verbindung():
    con = sqlite3.connect(daten_ordner() / "noten.db", timeout=10)
    con.row_factory = sqlite3.Row
    try:
        with con:
            yield con
    finally:
        con.close()


def jetzt() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------- Datenmodell (siehe static/js/modell.js) ----------
class Streng(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Note(Streng):
    s: Annotated[int, Field(ge=0, le=1_000_000)]
    d: Annotated[int, Field(ge=1, le=100_000)]
    p: Annotated[list[Annotated[int, Field(ge=0, le=127)]], Field(min_length=1, max_length=20)]


class Stimmen(Streng):
    r: Annotated[list[Note], Field(max_length=20_000)]
    l: Annotated[list[Note], Field(max_length=20_000)]  # noqa: E741


class Stueck(Streng):
    titel: Annotated[str, Field(max_length=200)] = ""
    komponist: Annotated[str, Field(max_length=200)] = ""
    tempo: Annotated[int, Field(ge=30, le=240)]
    takt: Literal["4/4", "3/4", "2/4", "6/8"]
    vorzeichen: Annotated[int, Field(ge=-6, le=6)]
    system: Literal["violin", "bass", "klavier"]
    stimmen: Stimmen


class Speichern(Streng):
    stand: int
    stueck: Stueck


@asynccontextmanager
async def lebenszyklus(app):
    daten_ordner().mkdir(parents=True, exist_ok=True)
    grenze = (datetime.now(timezone.utc) - timedelta(days=PAPIERKORB_TAGE)).isoformat(timespec="seconds")
    with verbindung() as con:
        con.executescript(SCHEMA)
        con.execute("DELETE FROM stuecke WHERE geloescht < ?", (grenze,))
    yield


app = FastAPI(lifespan=lebenszyklus, docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/static", StaticFiles(directory=BASIS / "static"), name="static")


@app.middleware("http")
async def kopfzeilen(request: Request, call_next):
    # Schreibzugriffe nur von der eigenen Seite, nicht von fremden Webseiten aus
    if request.method not in ("GET", "HEAD") and request.headers.get("x-noten") != "1":
        return HTMLResponse("Verboten", status_code=403)
    antwort = await call_next(request)
    antwort.headers["Cache-Control"] = "no-cache"  # nach Updates nie alte und neue Skripte mischen
    antwort.headers["X-Content-Type-Options"] = "nosniff"
    return antwort


@app.get("/", response_class=HTMLResponse)
def seite():
    return (BASIS / "static" / "index.html").read_text(encoding="utf-8")


@app.get("/healthz")
def healthz():
    with verbindung() as con:
        con.execute("SELECT 1 FROM stuecke LIMIT 1")
    return {"ok": True}


@app.get("/api/konfig")
def konfig():
    port = os.environ.get("NOTEN_HTTPS_PORT", "")
    return {"version": VERSION, "https_port": int(port) if port.isdigit() else None}


@app.get("/api/stuecke")
def liste():
    with verbindung() as con:
        return [dict(z) for z in con.execute(
            "SELECT id, titel, geaendert FROM stuecke WHERE geloescht IS NULL ORDER BY geaendert DESC, id DESC")]


@app.post("/api/stuecke", status_code=201)
def anlegen(st: Stueck):
    with verbindung() as con:
        cur = con.execute("INSERT INTO stuecke (titel, daten, geaendert) VALUES (?, ?, ?)",
                          (st.titel, st.model_dump_json(), jetzt()))
        return {"id": cur.lastrowid, "stand": 1}


@app.get("/api/stuecke/{nr}")
def lesen(nr: int):
    with verbindung() as con:
        z = con.execute("SELECT * FROM stuecke WHERE id = ? AND geloescht IS NULL", (nr,)).fetchone()
    if not z:
        raise HTTPException(404, "Stück nicht gefunden")
    return {"id": z["id"], "stand": z["stand"], "stueck": json.loads(z["daten"])}


@app.put("/api/stuecke/{nr}")
def speichern(nr: int, s: Speichern):
    with verbindung() as con:
        cur = con.execute(
            "UPDATE stuecke SET titel = ?, daten = ?, geaendert = ?, stand = stand + 1 "
            "WHERE id = ? AND stand = ? AND geloescht IS NULL",
            (s.stueck.titel, s.stueck.model_dump_json(), jetzt(), nr, s.stand))
        if cur.rowcount:
            return {"stand": s.stand + 1}
        da = con.execute("SELECT 1 FROM stuecke WHERE id = ? AND geloescht IS NULL", (nr,)).fetchone()
    raise HTTPException(409 if da else 404, "Auf einem anderen Gerät geändert" if da else "Stück nicht gefunden")


@app.delete("/api/stuecke/{nr}")
def loeschen(nr: int):
    with verbindung() as con:
        con.execute("UPDATE stuecke SET geloescht = ? WHERE id = ? AND geloescht IS NULL", (jetzt(), nr))
    return {"ok": True}


@app.post("/api/stuecke/{nr}/zurueckholen")
def zurueckholen(nr: int):
    with verbindung() as con:
        con.execute("UPDATE stuecke SET geloescht = NULL WHERE id = ?", (nr,))
    return {"ok": True}
