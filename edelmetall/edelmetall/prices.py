"""Kursabruf: gold-api.com (kostenlos, ohne Schlüssel), EUR-Umrechnung über EZB-Kurse (Frankfurter).
Ergebnis wird in der DB zwischengespeichert – die App funktioniert auch offline mit dem letzten Kurs."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta

import httpx

from . import db

log = logging.getLogger("kurse")

GOLD_API = "https://api.gold-api.com/price/{sym}"
FX_URLS = [
    "https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR",
    "https://api.frankfurter.app/latest?from=USD&to=EUR",
]
TIMEOUT = httpx.Timeout(8.0)
_sperre = asyncio.Lock()


async def _usd_eur(client: httpx.AsyncClient) -> float:
    letzter_fehler = None
    for url in FX_URLS:
        try:
            r = await client.get(url)
            r.raise_for_status()
            return float(r.json()["rates"]["EUR"])
        except Exception as e:  # nächste Quelle probieren
            letzter_fehler = e
    raise RuntimeError(f"Wechselkurs nicht abrufbar: {letzter_fehler}")


async def _metall_eur(client: httpx.AsyncClient, sym: str, fx: list) -> float:
    # 1. Versuch: direkt in EUR
    try:
        r = await client.get(GOLD_API.format(sym=sym) + "/EUR")
        r.raise_for_status()
        j = r.json()
        if j.get("currency") == "EUR" and j.get("price"):
            return float(j["price"])
    except Exception:
        pass
    # 2. Versuch: USD-Kurs × EZB-Wechselkurs
    r = await client.get(GOLD_API.format(sym=sym))
    r.raise_for_status()
    usd = float(r.json()["price"])
    if not fx:
        fx.append(await _usd_eur(client))
    return usd * fx[0]


def _veraltet(metalle: list[str], minuten: int) -> list[str]:
    letzte = db.letzte_kurse()
    grenze = datetime.now() - timedelta(minutes=minuten)
    return [m for m in metalle
            if m not in letzte
            or datetime.fromisoformat(letzte[m]["zeitpunkt"]) < grenze]


async def aktualisieren(metalle: list[str], erzwingen: bool = False) -> list[str]:
    """Holt Kurse für die angegebenen Metalle, sofern der Cache abgelaufen ist.
    Gibt Fehlermeldungen zurück (leer = alles gut)."""
    if not metalle:
        return []
    minuten = int(db.einstellungen().get("cache_minuten", "15"))
    async with _sperre:
        offen = metalle if erzwingen else _veraltet(metalle, minuten)
        if not offen:
            return []
        fehler = []
        fx: list = []
        async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=True) as client:
            for sym in offen:
                try:
                    preis = await _metall_eur(client, sym, fx)
                    db.kurs_speichern(sym, round(preis, 4), "gold-api.com")
                except Exception as e:
                    log.warning("Kurs %s fehlgeschlagen: %s", sym, e)
                    fehler.append(f"{sym}: {e.__class__.__name__}")
        return fehler


async def hintergrund_schleife(metalle_fn, intervall_h: float = 6):
    """Füllt die Wertentwicklung auch dann, wenn die App nicht geöffnet wird."""
    while True:
        try:
            await aktualisieren(metalle_fn())
        except Exception as e:
            log.warning("Hintergrund-Abruf fehlgeschlagen: %s", e)
        await asyncio.sleep(intervall_h * 3600)
