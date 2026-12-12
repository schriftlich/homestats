import csv
import os
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime

from pathlib import Path

from .calc import Position

DB_PFAD = os.environ.get("DB_PATH", "/data/edelmetall.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS positionen (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    metall TEXT NOT NULL CHECK (metall IN ('XAU','XAG','XPT','XPD')),
    feingewicht_g REAL NOT NULL CHECK (feingewicht_g > 0),
    anzahl INTEGER NOT NULL CHECK (anzahl > 0),
    kaufdatum TEXT NOT NULL,
    kaufpreis REAL NOT NULL CHECK (kaufpreis >= 0),
    haendler TEXT,
    notiz TEXT,
    verkauft_am TEXT,
    verkaufspreis REAL
);
CREATE TABLE IF NOT EXISTS kurse (
    zeitpunkt TEXT NOT NULL,
    metall TEXT NOT NULL,
    eur_pro_oz REAL NOT NULL,
    quelle TEXT,
    PRIMARY KEY (zeitpunkt, metall)
);
CREATE INDEX IF NOT EXISTS idx_kurse_metall ON kurse (metall, zeitpunkt);
CREATE TABLE IF NOT EXISTS einstellungen (
    schluessel TEXT PRIMARY KEY,
    wert TEXT NOT NULL
);
"""

HISTORIE = Path(__file__).parent / "data" / "historie.csv"
QUELLE_HISTORIE = "Weltbank/EZB (Monatsmittel)"

STANDARD_EINSTELLUNGEN = {
    "abschlag_XAU": "2",
    "abschlag_XAG": "10",
    "abschlag_XPT": "6",
    "abschlag_XPD": "8",
    "cache_minuten": "15",
}


@contextmanager
def verbindung():
    os.makedirs(os.path.dirname(DB_PFAD) or ".", exist_ok=True)
    con = sqlite3.connect(DB_PFAD)
    con.row_factory = sqlite3.Row
    try:
        yield con
        con.commit()
    finally:
        con.close()


def init():
    with verbindung() as con:
        con.executescript(SCHEMA)
        for k, v in STANDARD_EINSTELLUNGEN.items():
            con.execute("INSERT OR IGNORE INTO einstellungen VALUES (?, ?)", (k, v))
        historie_einspielen(con)


def historie_einspielen(con) -> int:
    """Monatsmittel ab 2019 (Weltbank, EZB) als Kurspunkte zur Monatsmitte.
    Läuft bei jedem Start; eine neuere historie.csv überschreibt alte Werte."""
    if not HISTORIE.exists():
        return 0
    with HISTORIE.open() as f:
        zeilen = [(f"{r['monat']}-15T12:00:00", r["metall"], float(r["eur_pro_oz"]), QUELLE_HISTORIE)
                  for r in csv.DictReader(f)]
    con.executemany("INSERT OR REPLACE INTO kurse VALUES (?, ?, ?, ?)", zeilen)
    return len(zeilen)


def _d(s):
    return date.fromisoformat(s) if s else None


def zeile_zu_position(r) -> Position:
    return Position(
        id=r["id"], name=r["name"], metall=r["metall"], feingewicht_g=r["feingewicht_g"],
        anzahl=r["anzahl"], kaufdatum=_d(r["kaufdatum"]), kaufpreis=r["kaufpreis"],
        verkauft_am=_d(r["verkauft_am"]), verkaufspreis=r["verkaufspreis"],
    )


def positionen_roh():
    with verbindung() as con:
        return [dict(r) for r in con.execute("SELECT * FROM positionen ORDER BY kaufdatum DESC, id DESC")]


def positionen() -> list[Position]:
    with verbindung() as con:
        return [zeile_zu_position(r) for r in con.execute("SELECT * FROM positionen")]


def position(pid: int):
    with verbindung() as con:
        r = con.execute("SELECT * FROM positionen WHERE id = ?", (pid,)).fetchone()
        return dict(r) if r else None


FELDER = ["name", "metall", "feingewicht_g", "anzahl", "kaufdatum", "kaufpreis",
          "haendler", "notiz", "verkauft_am", "verkaufspreis"]


def speichern(daten: dict, pid: int | None = None) -> int:
    werte = [daten.get(f) for f in FELDER]
    with verbindung() as con:
        if pid:
            con.execute(f"UPDATE positionen SET {', '.join(f + ' = ?' for f in FELDER)} WHERE id = ?",
                        werte + [pid])
            return pid
        cur = con.execute(f"INSERT INTO positionen ({', '.join(FELDER)}) VALUES ({', '.join('?' * len(FELDER))})",
                          werte)
        return cur.lastrowid


def loeschen(pid: int):
    with verbindung() as con:
        con.execute("DELETE FROM positionen WHERE id = ?", (pid,))


def einstellungen() -> dict[str, str]:
    with verbindung() as con:
        return {r["schluessel"]: r["wert"] for r in con.execute("SELECT * FROM einstellungen")}


def einstellung_setzen(k: str, v: str):
    with verbindung() as con:
        con.execute("INSERT OR REPLACE INTO einstellungen VALUES (?, ?)", (k, v))


def kurs_speichern(metall: str, eur_pro_oz: float, quelle: str, zeitpunkt: datetime | None = None):
    zp = (zeitpunkt or datetime.now()).replace(microsecond=0).isoformat()
    with verbindung() as con:
        con.execute("INSERT OR REPLACE INTO kurse VALUES (?, ?, ?, ?)", (zp, metall, eur_pro_oz, quelle))


def letzte_kurse() -> dict[str, dict]:
    with verbindung() as con:
        rows = con.execute("""
            SELECT k.metall, k.eur_pro_oz, k.zeitpunkt, k.quelle FROM kurse k
            JOIN (SELECT metall, MAX(zeitpunkt) zp FROM kurse GROUP BY metall) m
              ON k.metall = m.metall AND k.zeitpunkt = m.zp""")
        return {r["metall"]: dict(r) for r in rows}


def tageskurse() -> dict[date, dict[str, float]]:
    """Letzter Kurs je Tag und Metall."""
    with verbindung() as con:
        rows = con.execute("""
            SELECT substr(k.zeitpunkt, 1, 10) tag, k.metall, k.eur_pro_oz FROM kurse k
            JOIN (SELECT metall, substr(zeitpunkt, 1, 10) tag, MAX(zeitpunkt) zp
                  FROM kurse GROUP BY metall, tag) m
              ON k.metall = m.metall AND k.zeitpunkt = m.zp""")
        out: dict[date, dict[str, float]] = {}
        for r in rows:
            out.setdefault(date.fromisoformat(r["tag"]), {})[r["metall"]] = r["eur_pro_oz"]
        return out
