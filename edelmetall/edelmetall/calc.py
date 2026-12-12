"""Reine Rechenlogik – ohne Datenbank, gut testbar."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta

OZ_G = 31.1034768  # Feinunze in Gramm

METALLE = {
    "XAU": "Gold",
    "XAG": "Silber",
    "XPT": "Platin",
    "XPD": "Palladium",
}


@dataclass
class Position:
    id: int
    name: str
    metall: str
    feingewicht_g: float  # Feingewicht pro Stück
    anzahl: int
    kaufdatum: date
    kaufpreis: float  # Gesamtpreis inkl. Gebühren/Versand
    verkauft_am: date | None = None
    verkaufspreis: float | None = None

    @property
    def fein_g_gesamt(self) -> float:
        return self.feingewicht_g * self.anzahl

    @property
    def fein_oz_gesamt(self) -> float:
        return self.fein_g_gesamt / OZ_G

    def gehalten_am(self, tag: date) -> bool:
        if self.kaufdatum > tag:
            return False
        return self.verkauft_am is None or self.verkauft_am > tag


def spotwert(pos: Position, eur_pro_oz: float | None) -> float | None:
    if eur_pro_oz is None:
        return None
    return pos.fein_oz_gesamt * eur_pro_oz


def verkaufswert(pos: Position, eur_pro_oz: float | None, abschlag_pct: float) -> float | None:
    """Realistischer Ankaufswert: Spot minus Händlerabschlag."""
    w = spotwert(pos, eur_pro_oz)
    return None if w is None else w * (1 - abschlag_pct / 100)


def steuerfrei_ab(kaufdatum: date) -> date:
    """§ 23 EStG: Gewinn steuerfrei, wenn zwischen Kauf und Verkauf mehr als ein Jahr liegt.
    Sicherer Tag = Jahrestag + 1 Tag. 29.02. → 01.03."""
    try:
        jahrestag = kaufdatum.replace(year=kaufdatum.year + 1)
    except ValueError:  # 29. Februar
        jahrestag = date(kaufdatum.year + 1, 3, 1) - timedelta(days=1)
    return jahrestag + timedelta(days=1)


def entwicklung(
    positionen: list[Position],
    kurse: dict[date, dict[str, float]],
) -> list[dict]:
    """Depotwert und investiertes Kapital je Tag, für den Kurse vorliegen.
    Fehlt für ein Metall am Tag ein Kurs, wird der letzte bekannte genommen.
    Gibt es noch gar keinen (z. B. Palladium vor der Installation), zählt die
    Position mit ihrem Kaufpreis."""
    letzte: dict[str, float] = {}
    reihe = []
    for tag in sorted(kurse):
        letzte.update(kurse[tag])
        wert = 0.0
        investiert = 0.0
        for p in positionen:
            if not p.gehalten_am(tag):
                continue
            investiert += p.kaufpreis
            kurs = letzte.get(p.metall)
            wert += p.kaufpreis if kurs is None else p.fein_oz_gesamt * kurs
        if investiert:
            reihe.append({"tag": tag, "wert": round(wert, 2), "investiert": round(investiert, 2)})
    return reihe


def zusammenfassung(
    positionen: list[Position],
    kurse: dict[str, float | None],
    abschlaege: dict[str, float],
) -> dict:
    offen = [p for p in positionen if p.verkauft_am is None]
    verkauft = [p for p in positionen if p.verkauft_am is not None]

    je_metall: dict[str, dict] = {}
    for p in offen:
        m = je_metall.setdefault(
            p.metall,
            {"metall": p.metall, "name": METALLE[p.metall], "fein_g": 0.0, "investiert": 0.0,
             "wert": 0.0, "verkaufswert": 0.0, "stueck": 0, "kurs": kurse.get(p.metall)},
        )
        m["fein_g"] += p.fein_g_gesamt
        m["investiert"] += p.kaufpreis
        m["stueck"] += p.anzahl
        m["wert"] += spotwert(p, kurse.get(p.metall)) or 0
        m["verkaufswert"] += verkaufswert(p, kurse.get(p.metall), abschlaege.get(p.metall, 0)) or 0

    investiert = sum(m["investiert"] for m in je_metall.values())
    wert = sum(m["wert"] for m in je_metall.values())
    vk_wert = sum(m["verkaufswert"] for m in je_metall.values())
    for m in je_metall.values():
        m["gewinn"] = m["wert"] - m["investiert"]
        m["anteil"] = (m["wert"] / wert * 100) if wert else 0

    realisiert = sum((p.verkaufspreis or 0) - p.kaufpreis for p in verkauft)
    fehlende_kurse = [METALLE[m] for m in je_metall if kurse.get(m) is None]

    return {
        "investiert": investiert,
        "wert": wert,
        "verkaufswert": vk_wert,
        "gewinn": wert - investiert,
        "gewinn_pct": ((wert - investiert) / investiert * 100) if investiert else 0,
        "realisiert": realisiert,
        "je_metall": sorted(je_metall.values(), key=lambda m: -m["wert"]),
        "fehlende_kurse": fehlende_kurse,
    }
