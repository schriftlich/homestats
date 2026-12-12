"""Erzeugt edelmetall/data/historie.csv: Monatsmittel in EUR je Feinunze ab 2019.

Quellen:
- Weltbank „Pink Sheet“ (CMO-Historical-Data-Monthly.xlsx): Gold, Silber, Platin in USD, Monatsmittel
- EZB-Referenzkurse über api.frankfurter.dev: USD→EUR, daraus Monatsmittel

Aufruf (aus dem Ordner edelmetall/):
    pip install openpyxl httpx
    python tools/historie_aktualisieren.py <pfad-oder-url-zur-xlsx>
Aktuelle XLSX: https://www.worldbank.org/commodities → „Monthly prices“.
"""
from __future__ import annotations

import csv
import io
import sys
from collections import defaultdict
from pathlib import Path

import httpx
import openpyxl

START = "2019M01"
SPALTEN = {"Gold": "XAU", "Silver": "XAG", "Platinum": "XPT"}
ZIEL = Path(__file__).resolve().parents[1] / "edelmetall" / "data" / "historie.csv"


def lade_xlsx(quelle: str) -> bytes:
    if quelle.startswith("http"):
        r = httpx.get(quelle, follow_redirects=True, timeout=60)
        r.raise_for_status()
        return r.content
    return Path(quelle).read_bytes()


def weltbank(daten: bytes) -> dict[str, dict[str, float]]:
    wb = openpyxl.load_workbook(io.BytesIO(daten), read_only=True, data_only=True)
    zeilen = list(wb["Monthly Prices"].iter_rows(values_only=True))
    kopf_i = next(i for i, z in enumerate(zeilen[:15]) if z and "Gold" in z)
    kopf = zeilen[kopf_i]
    idx = {sym: kopf.index(name) for name, sym in SPALTEN.items()}
    out: dict[str, dict[str, float]] = {}
    for z in zeilen[kopf_i + 1:]:
        monat = z[0]
        if not isinstance(monat, str) or len(monat) != 7 or monat < START:
            continue
        werte = {sym: z[i] for sym, i in idx.items() if isinstance(z[i], (int, float))}
        if werte:
            out[f"{monat[:4]}-{monat[5:]}"] = werte
    return out


def ezb_monatsmittel(von: str, bis: str) -> dict[str, float]:
    r = httpx.get(f"https://api.frankfurter.dev/v1/{von}-01..{bis}-28",
                  params={"base": "USD", "symbols": "EUR"}, timeout=60)
    r.raise_for_status()
    summe: dict[str, list[float]] = defaultdict(list)
    for tag, kurs in r.json()["rates"].items():
        summe[tag[:7]].append(kurs["EUR"])
    return {m: sum(v) / len(v) for m, v in summe.items()}


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    preise = weltbank(lade_xlsx(sys.argv[1]))
    monate = sorted(preise)
    fx = ezb_monatsmittel(monate[0], monate[-1])
    ZIEL.parent.mkdir(parents=True, exist_ok=True)
    with ZIEL.open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["monat", "metall", "usd_pro_oz", "usd_eur", "eur_pro_oz"])
        for m in monate:
            if m not in fx:
                continue
            for sym, usd in sorted(preise[m].items()):
                w.writerow([m, sym, round(usd, 2), round(fx[m], 5), round(usd * fx[m], 2)])
    print(f"{ZIEL}: {monate[0]} bis {monate[-1]}")


if __name__ == "__main__":
    main()
