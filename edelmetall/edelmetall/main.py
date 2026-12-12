from __future__ import annotations

import asyncio
import csv
import io
import json
import os
from contextlib import asynccontextmanager
from datetime import date, datetime
from pathlib import Path

from fastapi import FastAPI, Form, Request, UploadFile
from fastapi.responses import HTMLResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from . import calc, db, prices

BASIS = Path(__file__).parent
VERSION = os.environ.get("EDELMETALL_VERSION", "dev")

# Gängige Anlagemünzen: Name → (Metall, Feingewicht in g)
VORLAGEN = {
    "Krügerrand 1 oz": ("XAU", 31.1035),
    "Maple Leaf Gold 1 oz": ("XAU", 31.1035),
    "Wiener Philharmoniker Gold 1 oz": ("XAU", 31.1035),
    "Känguru/Nugget Gold 1 oz": ("XAU", 31.1035),
    "Britannia Gold 1 oz": ("XAU", 31.1035),
    "American Eagle Gold 1 oz": ("XAU", 31.1035),
    "Krügerrand 1/10 oz": ("XAU", 3.1103),
    "Wiener Philharmoniker Gold 1/10 oz": ("XAU", 3.1103),
    "Goldbarren 1 g": ("XAU", 1.0),
    "Goldbarren 5 g": ("XAU", 5.0),
    "Goldbarren 10 g": ("XAU", 10.0),
    "Goldbarren 20 g": ("XAU", 20.0),
    "Vreneli 20 Franken": ("XAU", 5.8065),
    "Maple Leaf Silber 1 oz": ("XAG", 31.1035),
    "Wiener Philharmoniker Silber 1 oz": ("XAG", 31.1035),
    "Krügerrand Silber 1 oz": ("XAG", 31.1035),
    "Känguru Silber 1 oz": ("XAG", 31.1035),
    "Britannia Silber 1 oz": ("XAG", 31.1035),
    "American Eagle Silber 1 oz": ("XAG", 31.1035),
    "Silberbarren 100 g": ("XAG", 100.0),
    "Silberbarren 1 kg": ("XAG", 1000.0),
    "Maple Leaf Platin 1 oz": ("XPT", 31.1035),
}


def _historie_bis() -> str:
    try:
        letzte = db.HISTORIE.read_text().strip().splitlines()[-1].split(",")[0]
        j, m = letzte.split("-")
        return f"{m}/{j}"
    except Exception:
        return ""


HISTORIE_BIS = _historie_bis()


def gehaltene_metalle() -> list[str]:
    m = {p.metall for p in db.positionen() if p.verkauft_am is None}
    return sorted(m or {"XAU", "XAG"})


@asynccontextmanager
async def lebenszyklus(app):
    db.init()
    task = asyncio.create_task(prices.hintergrund_schleife(gehaltene_metalle))
    yield
    task.cancel()


app = FastAPI(lifespan=lebenszyklus, docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=BASIS / "static"), name="static")
tpl = Jinja2Templates(directory=BASIS / "templates")


# ---------- Formatierung (deutsch) ----------
def eur(x, nachkomma=2):
    if x is None:
        return "–"
    s = f"{x:,.{nachkomma}f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{s} €"


def zahl(x, nachkomma=2):
    if x is None:
        return "–"
    return f"{x:,.{nachkomma}f}".replace(",", "X").replace(".", ",").replace("X", ".")


def pct(x):
    if x is None:
        return "–"
    return ("+" if x > 0 else "") + zahl(x, 1) + " %"


def datum(d):
    if not d:
        return "–"
    if isinstance(d, str):
        d = datetime.fromisoformat(d)
    return d.strftime("%d.%m.%Y")


def datumzeit(s):
    return datetime.fromisoformat(s).strftime("%d.%m.%Y, %H:%M") if s else "–"


tpl.env.filters.update(eur=eur, zahl=zahl, pct=pct, datum=datum, datumzeit=datumzeit)
tpl.env.globals.update(METALLE=calc.METALLE, VERSION=VERSION)


class Eingabefehler(ValueError):
    pass


def parse_zahl(s: str | None) -> float | None:
    """Akzeptiert 1.234,56 und 1234.56."""
    if s is None or str(s).strip() == "":
        return None
    s = str(s).strip().replace("€", "").replace(" ", "")
    if "," in s:
        s = s.replace(".", "").replace(",", ".")
    return float(s)


def abschlaege(einst) -> dict[str, float]:
    return {m: float(einst.get(f"abschlag_{m}", 0)) for m in calc.METALLE}


# ---------- Seiten ----------
@app.get("/healthz")
async def healthz():
    return {"ok": True}


@app.get("/", response_class=HTMLResponse)
async def uebersicht(request: Request):
    fehler = await prices.aktualisieren(gehaltene_metalle())
    return _uebersicht(request, fehler)


def _uebersicht(request, fehler):
    einst = db.einstellungen()
    letzte = db.letzte_kurse()
    kurse = {m: v["eur_pro_oz"] for m, v in letzte.items()}
    pos = db.positionen()
    z = calc.zusammenfassung(pos, kurse, abschlaege(einst))
    reihe = calc.entwicklung(pos, db.tageskurse())
    heute = date.today()
    bald_steuerfrei = sorted(
        [(p, calc.steuerfrei_ab(p.kaufdatum)) for p in pos
         if p.verkauft_am is None and calc.steuerfrei_ab(p.kaufdatum) > heute],
        key=lambda t: t[1])[:5]
    stand = max((v["zeitpunkt"] for v in letzte.values()), default=None)
    return tpl.TemplateResponse(request, "uebersicht.html", {
        "z": z, "letzte": letzte, "stand": stand, "fehler": fehler,
        "reihe_json": json.dumps([{"t": datetime.combine(r["tag"], datetime.min.time()).timestamp() * 1000,
                                    "w": r["wert"], "i": r["investiert"]} for r in reihe]),
        "punkte": len(reihe), "historie_bis": HISTORIE_BIS, "bald_steuerfrei": bald_steuerfrei, "leer": not pos,
    })


@app.post("/kurse/aktualisieren")
async def kurse_aktualisieren(request: Request):
    fehler = await prices.aktualisieren(gehaltene_metalle(), erzwingen=True)
    return _uebersicht(request, fehler)


@app.get("/bestand", response_class=HTMLResponse)
async def bestand(request: Request, verkaufte: int = 0):
    await prices.aktualisieren(gehaltene_metalle())
    einst = db.einstellungen()
    ab = abschlaege(einst)
    kurse = {m: v["eur_pro_oz"] for m, v in db.letzte_kurse().items()}
    heute = date.today()
    zeilen = []
    for r in db.positionen_roh():
        p = db.zeile_zu_position(r)
        if p.verkauft_am and not verkaufte:
            continue
        wert = calc.spotwert(p, kurse.get(p.metall))
        sf = calc.steuerfrei_ab(p.kaufdatum)
        zeilen.append({
            **r, "p": p, "wert": wert,
            "vk_wert": calc.verkaufswert(p, kurse.get(p.metall), ab[p.metall]),
            "gewinn": (wert - p.kaufpreis) if wert is not None else None,
            "gewinn_pct": ((wert - p.kaufpreis) / p.kaufpreis * 100) if wert is not None and p.kaufpreis else None,
            "preis_pro_oz": p.kaufpreis / p.fein_oz_gesamt,
            "steuerfrei_ab": sf, "steuerfrei": sf <= heute,
            "realisiert": (p.verkaufspreis - p.kaufpreis) if p.verkauft_am and p.verkaufspreis is not None else None,
        })
    return tpl.TemplateResponse(request, "bestand.html", {"zeilen": zeilen, "verkaufte": verkaufte})


def _formular(request, r=None, fehler=None):
    return tpl.TemplateResponse(request, "formular.html", {
        "r": r or {"kaufdatum": date.today().isoformat(), "anzahl": 1, "metall": "XAU"},
        "vorlagen": VORLAGEN, "fehler": fehler,
    })


@app.get("/neu", response_class=HTMLResponse)
async def neu(request: Request):
    return _formular(request)


@app.get("/position/{pid}", response_class=HTMLResponse)
async def bearbeiten(request: Request, pid: int):
    r = db.position(pid)
    if not r:
        return RedirectResponse("/bestand", 303)
    return _formular(request, r)


@app.post("/speichern")
async def speichern(
    request: Request,
    pid: str = Form(""), name: str = Form(...), metall: str = Form(...),
    feingewicht_g: str = Form(...), anzahl: str = Form(...), kaufdatum: str = Form(...),
    kaufpreis: str = Form(...), preisart: str = Form("gesamt"), haendler: str = Form(""),
    notiz: str = Form(""), verkauft_am: str = Form(""), verkaufspreis: str = Form(""),
):
    roh = dict(name=name, metall=metall, feingewicht_g=feingewicht_g, anzahl=anzahl, kaufdatum=kaufdatum,
               kaufpreis=kaufpreis, haendler=haendler, notiz=notiz, verkauft_am=verkauft_am,
               verkaufspreis=verkaufspreis, id=pid)
    try:
        n = int(anzahl)
        preis = parse_zahl(kaufpreis)
        if preisart == "stueck":
            preis = preis * n
        daten = {
            "name": name.strip(), "metall": metall, "feingewicht_g": parse_zahl(feingewicht_g),
            "anzahl": n, "kaufdatum": date.fromisoformat(kaufdatum).isoformat(), "kaufpreis": round(preis, 2),
            "haendler": haendler.strip() or None, "notiz": notiz.strip() or None,
            "verkauft_am": date.fromisoformat(verkauft_am).isoformat() if verkauft_am else None,
            "verkaufspreis": parse_zahl(verkaufspreis),
        }
        if metall not in calc.METALLE or not daten["name"] or n < 1 or daten["feingewicht_g"] <= 0 or preis < 0:
            raise ValueError
        if daten["kaufdatum"] > date.today().isoformat():
            raise Eingabefehler("Kaufdatum liegt in der Zukunft.")
        if daten["verkauft_am"] and daten["verkauft_am"] < daten["kaufdatum"]:
            raise Eingabefehler("Verkaufsdatum liegt vor dem Kaufdatum.")
        if bool(daten["verkauft_am"]) != (daten["verkaufspreis"] is not None):
            raise Eingabefehler("Für einen Verkauf bitte Datum und Erlös angeben.")
    except Eingabefehler as e:
        return _formular(request, roh, str(e))
    except (ValueError, TypeError):
        return _formular(request, roh, "Bitte die Eingaben prüfen (Zahlen, Datum, Anzahl ≥ 1).")
    db.speichern(daten, int(pid) if pid else None)
    return RedirectResponse("/bestand", 303)


@app.post("/position/{pid}/loeschen")
async def loeschen(pid: int):
    db.loeschen(pid)
    return RedirectResponse("/bestand", 303)


@app.get("/einstellungen", response_class=HTMLResponse)
async def einstellungen(request: Request, ok: str = ""):
    return tpl.TemplateResponse(request, "einstellungen.html", {
        "e": db.einstellungen(), "letzte": db.letzte_kurse(), "ok": ok})


@app.post("/einstellungen")
async def einstellungen_speichern(request: Request):
    form = await request.form()
    for m in calc.METALLE:
        v = parse_zahl(form.get(f"abschlag_{m}"))
        if v is not None and 0 <= v < 100:
            db.einstellung_setzen(f"abschlag_{m}", str(v))
    c = form.get("cache_minuten")
    if c and c.isdigit():
        db.einstellung_setzen("cache_minuten", str(max(1, int(c))))
    for m in calc.METALLE:  # manueller Kurs, falls die API mal nicht geht
        v = parse_zahl(form.get(f"manuell_{m}"))
        if v:
            db.kurs_speichern(m, v, "manuell")
    return RedirectResponse("/einstellungen?ok=1", 303)


# ---------- Export / Import ----------
CSV_FELDER = ["name", "metall", "feingewicht_g", "anzahl", "kaufdatum", "kaufpreis",
              "haendler", "notiz", "verkauft_am", "verkaufspreis"]


@app.get("/export/positionen.csv")
async def export_csv():
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=CSV_FELDER, delimiter=";", extrasaction="ignore")
    w.writeheader()
    for r in db.positionen_roh():
        w.writerow(r)
    name = f"edelmetall-{date.today().isoformat()}.csv"
    return StreamingResponse(iter(["﻿" + buf.getvalue()]), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})


@app.get("/export/kurse.csv")
async def export_kurse():
    buf = io.StringIO()
    w = csv.writer(buf, delimiter=";")
    w.writerow(["zeitpunkt", "metall", "eur_pro_oz", "quelle"])
    with db.verbindung() as con:
        for r in con.execute("SELECT * FROM kurse ORDER BY zeitpunkt"):
            w.writerow(list(r))
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv",
                             headers={"Content-Disposition": 'attachment; filename="kurse.csv"'})


@app.post("/import")
async def import_csv(datei: UploadFile):
    text = (await datei.read()).decode("utf-8-sig")
    trenner = ";" if text.count(";") >= text.count(",") else ","
    n = 0
    for r in csv.DictReader(io.StringIO(text), delimiter=trenner):
        try:
            db.speichern({
                "name": r["name"], "metall": r["metall"], "feingewicht_g": parse_zahl(r["feingewicht_g"]),
                "anzahl": int(r["anzahl"]), "kaufdatum": date.fromisoformat(r["kaufdatum"]).isoformat(),
                "kaufpreis": parse_zahl(r["kaufpreis"]), "haendler": r.get("haendler") or None,
                "notiz": r.get("notiz") or None, "verkauft_am": r.get("verkauft_am") or None,
                "verkaufspreis": parse_zahl(r.get("verkaufspreis")),
            })
            n += 1
        except Exception:
            continue
    return RedirectResponse(f"/einstellungen?ok=import{n}", 303)
