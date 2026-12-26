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
 * Ergebnis: {r: [note], l: [note]}
 */
export function quantisieren(roh, opt) {
  const { sek, raster, takt } = opt;
  const triolen = opt.triolen && takt !== "6/8";
  const leer = { r: [], l: [] };
  const noten = roh.filter((n) => n.on / sek > -12 && n.off > n.on).sort((a, b) => a.on - b.on);
  if (!noten.length) return leer;

  const gruppen = [];
  for (const n of noten) {
    const g = gruppen[gruppen.length - 1];
    if (g && n.on - g.on < AKKORD_SEK && !g.noten.some((m) => m.midi === n.midi)) g.noten.push(n);
    else gruppen.push({ on: n.on, noten: [n] });
  }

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

  const haende = { r: [], l: [] };
  gruppen.forEach((g, i) => {
    for (const n of g.noten) {
      const h = opt.hand === "beide" ? (n.midi >= 60 ? "r" : "l") : opt.hand;
      const liste = haende[h];
      let z = liste[liste.length - 1];
      if (!z || z.s !== best.ergebnis[i]) {
        z = { s: best.ergebnis[i], x: (g.on - best.v) / sek, e: 0, p: [] };
        liste.push(z);
      }
      z.p.push(n.midi);
      z.e = Math.max(z.e, (n.off - best.v) / sek);
    }
  });

  const fertig = { r: [], l: [] };
  for (const h of ["r", "l"]) {
    haende[h].forEach((z, i) => {
      const nach = haende[h][i + 1];
      let bis;
      if (nach) {
        // Kurzes Absetzen vor dem nächsten Ton ist Spielweise, keine Pause
        const luecke = nach.x - z.e, abstand = nach.x - z.x;
        const pause = luecke >= 18 || (luecke >= 10 && luecke >= 0.5 * abstand);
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
