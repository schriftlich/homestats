from datetime import date

import pytest

from edelmetall.calc import OZ_G, Position, entwicklung, steuerfrei_ab, verkaufswert, zusammenfassung


def pos(**kw):
    basis = dict(id=1, name="Krügerrand", metall="XAU", feingewicht_g=OZ_G, anzahl=2,
                 kaufdatum=date(2025, 3, 1), kaufpreis=5000.0)
    basis.update(kw)
    return Position(**basis)


def test_wert_und_abschlag():
    p = pos()
    assert verkaufswert(p, 3000, 0) == pytest.approx(6000)
    assert verkaufswert(p, 3000, 2) == pytest.approx(5880)
    assert verkaufswert(p, None, 2) is None


def test_steuerfrist():
    assert steuerfrei_ab(date(2025, 3, 1)) == date(2026, 3, 2)
    assert steuerfrei_ab(date(2024, 2, 29)) == date(2025, 3, 1)
    assert steuerfrei_ab(date(2025, 12, 31)) == date(2027, 1, 1)


def test_zusammenfassung_ignoriert_verkaufte():
    offen = pos()
    weg = pos(id=2, metall="XAG", feingewicht_g=OZ_G, anzahl=10, kaufpreis=300,
              verkauft_am=date(2025, 6, 1), verkaufspreis=350)
    z = zusammenfassung([offen, weg], {"XAU": 3000, "XAG": 30}, {"XAU": 2, "XAG": 10})
    assert z["investiert"] == 5000
    assert z["wert"] == pytest.approx(6000)
    assert z["gewinn_pct"] == pytest.approx(20)
    assert z["realisiert"] == 50
    assert [m["metall"] for m in z["je_metall"]] == ["XAU"]


def test_fehlender_kurs_wird_gemeldet():
    z = zusammenfassung([pos(metall="XPT")], {"XAU": 3000}, {})
    assert z["fehlende_kurse"] == ["Platin"]


def test_entwicklung_haelt_bestand_nach_datum():
    a = pos(kaufdatum=date(2026, 1, 1), kaufpreis=5000)
    b = pos(id=2, anzahl=1, kaufdatum=date(2026, 1, 3), kaufpreis=2600)
    kurse = {date(2026, 1, 1): {"XAU": 2500}, date(2026, 1, 2): {}, date(2026, 1, 3): {"XAU": 2600}}
    r = entwicklung([a, b], kurse)
    assert [x["investiert"] for x in r] == [5000, 5000, 7600]
    assert r[1]["wert"] == pytest.approx(5000)  # letzter bekannter Kurs fortgeschrieben
    assert r[2]["wert"] == pytest.approx(3 * 2600)


def test_entwicklung_vor_erstem_kauf_leer():
    assert entwicklung([pos(kaufdatum=date(2026, 5, 1))], {date(2026, 4, 1): {"XAU": 1}}) == []


def test_entwicklung_ohne_kurs_zaehlt_kaufpreis():
    pd = pos(id=3, metall="XPD", kaufdatum=date(2026, 1, 1), kaufpreis=1000)
    au = pos(kaufdatum=date(2026, 1, 1), kaufpreis=5000)
    r = entwicklung([pd, au], {date(2026, 1, 2): {"XAU": 3000}})
    assert r[0]["wert"] == pytest.approx(1000 + 6000)
