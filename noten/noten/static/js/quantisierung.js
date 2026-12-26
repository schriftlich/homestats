// Macht aus frei gespielten Tönen (Sekunden) exakte Notenwerte (Ticks).
import { normalisieren } from "./modell.js";

const AKKORD_SEK = 0.045;   // so eng beieinander = gleichzeitig angeschlagen
const STREUUNG_SEK = 0.04;  // übliche Ungenauigkeit beim Spielen

const schwierigkeit = (t) => (t % 24 === 0 ? 0 : t % 12 === 0 ? 0.15 : t % 6 === 0 ? 0.6 : t % 3 === 0 ? 1.8 : 0.4);

function kandidaten(x, raster, triolen) {
  const m = new Set();
  const g = Math.round(x / raster) * raster;
  for (const c of [g - raster, g, g + raster]) if (c >= 0) m.add(c);
  if (triolen) {
    const t = Math.round(x / 8) * 8;
    for (const c of [t - 8, t, t + 8]) if (c >= 0) m.add(c);
  }
  return [...m].sort((a, b) => a - b);
}

// Zweierraster und Triole dürfen sich innerhalb eines Schlags nicht mischen
function vertraeglich(a, b) {
  if (Math.floor(a / 24) !== Math.floor(b / 24)) return true;
  if (a % 24 === 0 || b % 24 === 0) return true;
  return (a % 3 === 0) === (b % 3 === 0);
}

/** Günstigste streng steigende Folge von Rasterpunkten (Viterbi) für die Anschläge xs (Ticks). */
function ausrichten(xs, sek, raster, triolen) {
  let vorher = null;
  const spur = [];
  xs.forEach((x, i) => {
    const jetzt = kandidaten(x, raster, triolen).map((c) => {
      const eigen = (((x - c) * sek) / STREUUNG_SEK) ** 2 + schwierigkeit(c);
      if (!vorher) return { c, k: eigen, von: -1 };
      let k = Infinity, von = -1;
      vorher.forEach((v, j) => {
        if (v.c >= c || !vertraeglich(v.c, c)) return;
        const abstand = 0.4 * ((((x - xs[i - 1]) - (c - v.c)) * sek) / STREUUNG_SEK) ** 2;
        if (v.k + abstand < k) { k = v.k + abstand; von = j; }
      });
      return { c, k: k + eigen, von };
    });
    // Schneller gespielt als das Raster hergibt: nächsten freien Rasterpunkt erzwingen
    if (vorher && jetzt.every((z) => z.k === Infinity)) {
      let j = 0;
      vorher.forEach((v, n) => { if (v.k < vorher[j].k) j = n; });
      const c = (Math.floor(vorher[j].c / raster) + 1) * raster;
      const frei = vertraeglich(vorher[j].c, c) ? c : (Math.floor(vorher[j].c / 24) + 1) * 24;
      jetzt.length = 0;
      jetzt.push({ c: frei, k: vorher[j].k + 20, von: j });
    }
    spur.push(jetzt);
    vorher = jetzt;
  });
  let j = 0;
  vorher.forEach((v, n) => { if (v.k < vorher[j].k) j = n; });
  const kosten = vorher[j].k, ergebnis = [];
  for (let i = spur.length - 1; i >= 0; i--) {
    ergebnis.unshift(spur[i][j].c);
    j = spur[i][j].von;
  }
  return { ergebnis, kosten };
}

/**
 * Folgt dem Spieler ohne Metronom: Strahlsuche, bei der jede Hypothese ihr eigenes Tempo mitführt
 * und leichtes Schneller- oder Langsamerwerden ausgleicht.
 */
function verfolgen(zeiten, sek0, raster, triolen, start) {
  let strahl = [{ c: start, soll: zeiten[0], sek: sek0, k: 0, vor: null }];
  for (let i = 1; i < zeiten.length; i++) {
    const neu = new Map();
    for (const h of strahl) {
      const x = h.c + Math.max(0, zeiten[i] - h.soll) / h.sek;
      let moeglich = kandidaten(x, raster, triolen).filter((c) => c > h.c && vertraeglich(h.c, c));
      if (!moeglich.length) moeglich = [(Math.floor(h.c / 24) + 1) * 24];
      for (const c of moeglich) {
        const abstand = (c - h.c) * h.sek, fehler = zeiten[i] - h.soll - abstand;
        const streuung = Math.hypot(0.04, 0.05 * abstand);
        const schwer = c % 24 === 0 ? 0 : c % 12 === 0 ? 0.15 : c % 6 === 0 ? 1.8 : c % 3 === 0 ? 4 : 0.6;
        const k = h.k + (fehler / streuung) ** 2 + schwer;
        if (neu.has(c) && neu.get(c).k <= k) continue;
        const sek = h.sek * (1 + Math.max(-0.06, Math.min(0.06, (0.2 * fehler) / Math.max(abstand, 0.25))));
        neu.set(c, { c, soll: h.soll + abstand + 0.5 * fehler, sek: Math.max(sek0 * 0.7, Math.min(sek0 * 1.4, sek)), k, vor: h });
      }
    }
    strahl = [...neu.values()].sort((a, b) => a.k - b.k).slice(0, 24);
  }
  const pfad = [];
  for (let h = strahl[0]; h; h = h.vor) pfad.unshift(h);
  return { pfad, kosten: strahl[0].k };
}

function gruppieren(noten) {
  const gruppen = [];
  for (const n of [...noten].sort((a, b) => a.on - b.on)) {
    const g = gruppen[gruppen.length - 1];
    if (g && n.on - g.on < AKKORD_SEK && !g.noten.some((m) => m.midi === n.midi)) g.noten.push(n);
    else gruppen.push({ on: n.on, noten: [n] });
  }
  return gruppen;
}

/**
 * Wie quantisieren(), aber ohne Metronom: Das Tempo wird aus dem Spiel erkannt.
 * opt: {raster, triolen, takt, hand, start: Tick der ersten Note,
 *       nahe: erwartetes Tempo oder null, faktor: Notenwerte verdoppeln/halbieren}
 * Ergebnis: {r, l, tempo} – tempo in Schlägen pro Minute (6/8: punktierte Viertel)
 */
export function freiQuantisieren(roh, opt) {
  const triolen = opt.triolen && opt.takt !== "6/8";
  const gruppen = gruppieren(roh.filter((n) => n.off > n.on));
  if (!gruppen.length) return { r: [], l: [], tempo: null };
  const zeiten = gruppen.map((g) => g.on), start = opt.start || 0;
  const mitte = opt.nahe || 90, breite = opt.nahe ? 0.25 : 0.75;

  const suche = (von, bis) => {
    let best = null;
    for (let bpm = von; bpm <= bis; bpm *= 1.02) {
      const { pfad, kosten } = verfolgen(zeiten, 60 / bpm / 24, opt.raster, triolen, start);
      const k = kosten + (2 + 0.12 * zeiten.length) * (Math.log2(bpm / mitte) / breite) ** 2;
      if (!best || k < best.k) best = { k, pfad, bpm };
    }
    return best;
  };
  let best = suche(45, 210);
  if (opt.faktor && opt.faktor !== 1) best = suche(best.bpm * opt.faktor * 0.94, best.bpm * opt.faktor * 1.06);

  const { pfad } = best, letzte = pfad[pfad.length - 1];
  const sek = pfad.length > 2 ? (zeiten[zeiten.length - 1] - zeiten[0]) / (letzte.c - start) : best.pfad[0].sek;
  // Positionen in Ticks, Tonenden mit dem Tempo an dieser Stelle
  const x = pfad.map((h) => h.c);
  const tickVon = (t, i) => {
    let j = i;
    while (j + 1 < zeiten.length && zeiten[j + 1] <= t) j++;
    const s = j + 1 < zeiten.length ? (zeiten[j + 1] - zeiten[j]) / (x[j + 1] - x[j]) : letzte.sek;
    return x[j] + (t - zeiten[j]) / s;
  };
  const fertig = dauern(gruppen.map((g, i) => ({
    s: x[i], x: x[i], noten: g.noten.map((n) => ({ midi: n.midi, e: tickVon(n.off, i) })),
  })), opt.hand, sek, opt.raster, opt.takt);
  const bpm = 60 / sek / (opt.takt === "6/8" ? 36 : 24);
  return { ...fertig, tempo: Math.max(30, Math.min(240, Math.round(bpm))) };
}

function endeWaehlen(e, start, naechster, sek, raster) {
  const g = Math.max(raster, 6);
  let best = start + g, bestK = Infinity;
  for (let c = Math.floor(start / g) * g + g; c <= e + 48; c += g) {
    if (c <= start || c >= naechster) continue;
    // Lange Töne lässt man eher zu früh als zu spät los
    const daneben = (c - e) * sek;
    const toleranz = daneben > 0 ? 0.06 + 0.1 * (c - start) * sek : 0.06;
    const k = (daneben / toleranz) ** 2 + (c % 24 === 0 ? 0 : c % 12 === 0 ? 1.5 : 3);
    if (k < bestK) { bestK = k; best = c; }
  }
  return Math.min(best, naechster);
}

/**
 * roh: [{on, off, midi}] in Sekunden ab Schlag 1 des ersten Takts.
 * opt: {sek: Sekunden pro Tick, raster: 12|6|3, triolen, takt, hand: "r"|"l"|"beide"}
 * Ergebnis: {r: [note], l: [note], passung: mittlere Abweichung vom Metronom (über 3: passt nicht)}
 */
export function quantisieren(roh, opt) {
  const { sek, raster, takt } = opt;
  const triolen = opt.triolen && takt !== "6/8";
  const leer = { r: [], l: [] };
  const noten = roh.filter((n) => n.on / sek > -12 && n.off > n.on).sort((a, b) => a.on - b.on);
  if (!noten.length) return leer;

  const gruppen = gruppieren(noten);

  // Wer durchgehend etwas zu früh oder zu spät spielt, wird als Ganzes verschoben
  const grenze = Math.min(0.09, 0.4 * raster * sek);
  let best = null;
  for (let i = -8; i <= 8; i++) {
    const v = (i / 8) * grenze;
    const xs = gruppen.map((g) => (g.on - v) / sek);
    const { ergebnis, kosten } = ausrichten(xs, sek, raster, triolen);
    const k = kosten + (v / 0.05) ** 2;
    if (!best || k < best.k) best = { k, v, ergebnis };
  }

  const fertig = dauern(gruppen.map((g, i) => ({
    s: best.ergebnis[i], x: (g.on - best.v) / sek,
    noten: g.noten.map((n) => ({ midi: n.midi, e: (n.off - best.v) / sek })),
  })), opt.hand, sek, raster, takt);
  return { ...fertig, passung: best.k / gruppen.length };
}

/** Verteilt die Anschläge auf die Hände und bestimmt Notenlängen und Pausen. */
function dauern(anschlaege, hand, sek, raster, takt) {
  const haende = { r: [], l: [] };
  for (const a of anschlaege) {
    for (const n of a.noten) {
      const h = hand === "beide" ? (n.midi >= 60 ? "r" : "l") : hand;
      const liste = haende[h];
      let z = liste[liste.length - 1];
      if (!z || z.s !== a.s) {
        z = { s: a.s, x: a.x, e: 0, p: [] };
        liste.push(z);
      }
      z.p.push(n.midi);
      z.e = Math.max(z.e, n.e);
    }
  }

  const fertig = { r: [], l: [] };
  for (const h of ["r", "l"]) {
    haende[h].forEach((z, i) => {
      const nach = haende[h][i + 1];
      let bis;
      if (nach) {
        // Kurzes Absetzen vor dem nächsten Ton ist Spielweise, keine Pause
        const luecke = nach.x - z.e, abstand = nach.x - z.x;
        const pause = luecke >= 18 || (luecke >= 10 && luecke >= (abstand > 30 ? 0.3 : 0.5) * abstand);
        bis = pause ? endeWaehlen(z.e, z.s, nach.s, sek, raster) : nach.s;
      } else {
        bis = endeWaehlen(z.e, z.s, Infinity, sek, raster);
      }
      fertig[h].push({ s: z.s, d: bis - z.s, p: [...new Set(z.p)].sort((a, b) => a - b) });
    });
    fertig[h] = normalisieren(fertig[h], takt);
  }
  return fertig;
}
