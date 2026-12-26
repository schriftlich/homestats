import test from "node:test";
import assert from "node:assert/strict";
import { neuesStueck, normalisieren, setzen, taktEinfuegen, taktLoeschen, vorzeichenErkennen } from "../noten/static/js/modell.js";
import { quantisieren } from "../noten/static/js/quantisierung.js";
import { nachAbc, schreibweise, zerlegen } from "../noten/static/js/abc.js";
import { analysieren, klickVersatz, KLICK_HZ } from "../noten/static/js/mikro.js";

function zufall(seed) { return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); }

/** Spielt Noten "menschlich": ungenau, gebunden bis leicht abgesetzt. */
function spielen(noten, sek, { streuung = 0.02, versatz = 0, halten = 0.88, seed = 1 } = {}) {
  const z = zufall(seed), w = () => (z() + z() + z() - 1.5) * 1.6 * streuung;
  return noten.flatMap((n) => {
    const on = n.s * sek + versatz + w();
    return n.p.map((midi, i) => ({ on: on + i * 0.008, off: on + n.d * sek * halten, midi }));
  });
}
const melodie = (werte, p = 60) => { let s = 0; return werte.map((d, i) => { const n = { s, d, p: [p + (i % 5)] }; s += d; return n; }); };
const kurz = (l) => l.map((n) => `${n.s}+${n.d}:${n.p.join(",")}`).join(" ");
const O = { raster: 6, triolen: false, takt: "4/4", hand: "r" };

test("alle Notenwerte werden erkannt, auch bei ungenauem Spiel und anderem Tempo", () => {
  const m = melodie([96, 72, 24, 48, 48, 24, 24, 12, 12, 24, 36, 12, 48, 18, 6, 12, 12, 48, 6, 6, 6, 6, 72]);
  for (const bpm of [60, 80, 100, 120]) for (let seed = 1; seed <= 25; seed++) {
    const sek = 60 / bpm / 24;
    const r = quantisieren(spielen(m, sek, { seed, versatz: (seed % 5 - 2) * 0.015 }), { ...O, sek }).r;
    assert.equal(kurz(r), kurz(m), `bpm ${bpm} seed ${seed}`);
  }
});

test("Pausen: kurzes Absetzen zählt nicht, echte Pause schon", () => {
  const sek = 60 / 80 / 24;
  const m = [{ s: 0, d: 24, p: [60] }, { s: 24, d: 24, p: [62] }, { s: 72, d: 24, p: [64] }, { s: 96, d: 72, p: [65] }, { s: 192, d: 48, p: [60] }];
  assert.equal(kurz(quantisieren(spielen(m, sek), { ...O, sek }).r), kurz(m));
});

test("Triolen neben Achteln", () => {
  const sek = 60 / 80 / 24, m = melodie([24, 8, 8, 8, 12, 12, 16, 8, 24, 48]);
  for (let seed = 1; seed <= 20; seed++) {
    assert.equal(kurz(quantisieren(spielen(m, sek, { seed, streuung: 0.012 }), { ...O, sek, triolen: true }).r), kurz(m));
  }
});

test("Akkorde und beide Hände", () => {
  const sek = 60 / 90 / 24;
  const r = [{ s: 0, d: 24, p: [60, 64, 67] }, { s: 24, d: 24, p: [65] }, { s: 48, d: 48, p: [64, 67] }], l = [{ s: 0, d: 96, p: [48] }];
  const q = quantisieren([...spielen(r, sek), ...spielen(l, sek)], { ...O, sek, hand: "beide" });
  assert.equal(kurz(q.r), kurz(r));
  assert.equal(kurz(q.l), kurz(l));
});

test("schneller als das Raster: keine Note geht verloren, nichts stürzt ab", () => {
  const sek = 60 / 120 / 24, m = melodie(new Array(16).fill(6));
  for (const triolen of [false, true]) {
    const q = quantisieren(spielen(m, sek, { streuung: 0 }), { ...O, sek, raster: 12, triolen }).r;
    assert.equal(q.length, 16);
    q.forEach((n, i) => assert.ok(n.d > 0 && (!i || n.s >= q[i - 1].s + q[i - 1].d)));
  }
});

test("Zerlegung füllt jeden Bereich lückenlos mit schreibbaren Werten", () => {
  for (const [takt, L] of [["4/4", 96], ["3/4", 72], ["2/4", 48], ["6/8", 72]]) for (const pause of [false, true])
    for (let a = 0; a < L; a += 3) for (let b = a + 3; b <= L; b += 3) {
      let t = a;
      for (const [x, y] of zerlegen(a, b, takt, pause)) {
        assert.equal(x, t);
        assert.ok([96, 72, 48, 36, 24, 18, 12, 9, 6, 3].includes(y - x), `${takt} ${a}-${b}: ${y - x}`);
        t = y;
      }
      assert.equal(t, b);
    }
  assert.deepEqual(zerlegen(0, 72, "4/4", false), [[0, 72]]);
  assert.deepEqual(zerlegen(12, 36, "4/4", false), [[12, 36]]);
  assert.deepEqual(zerlegen(36, 60, "4/4", false), [[36, 48], [48, 60]]);
});

const noten = (st) => nachAbc(st).abc.split("\n").filter((z) => z.startsWith("[V:")).join("\n");

test("ABC: Haltebogen über den Taktstrich, Vorzeichen, Triole", () => {
  const st = neuesStueck();
  st.stimmen.r = [{ s: 0, d: 72, p: [60] }, { s: 72, d: 48, p: [66] }, { s: 120, d: 24, p: [66] }, { s: 144, d: 8, p: [65] }, { s: 152, d: 8, p: [67] }, { s: 160, d: 8, p: [69] }, { s: 168, d: 24, p: [60, 64] }];
  assert.equal(noten(st), "[V:R] C24 ^F8- | F8 ^F8 (3:2:3=F4G4A4 [CE]8 |]");
  st.vorzeichen = 1;
  assert.match(noten(st), /C24 F8- \| F8 F8 \(3:2:3=F4G4A4/);
});

test("Tonnamen passen zur Tonart", () => {
  const n = (m, f) => { const x = schreibweise(m, f); return x.buchstabe + x.alt + x.oktave; };
  assert.equal(n(68, 0), "G14");   // gis in a-Moll
  assert.equal(n(70, 0), "B-14");  // b in C-Dur
  assert.equal(n(61, -1), "C14");  // cis in d-Moll
  assert.equal(n(59, -6), "C-14"); // ces4 in Ges-Dur
  for (let f = -6; f <= 6; f++) for (let m = 21; m <= 108; m++) {
    const x = schreibweise(m, f);
    assert.equal(12 * (x.oktave + 1) + { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[x.buchstabe] + x.alt, m);
  }
});

test("Bearbeiten: überschreiben, Takt einfügen/löschen, Tonart, Triolenraster", () => {
  const st = neuesStueck();
  st.stimmen.r = melodie([24, 24, 24, 24, 96]);
  st.stimmen.r = setzen(st.stimmen.r, { s: 24, d: 36, p: [70] });
  assert.equal(kurz(st.stimmen.r), "0+24:60 24+36:70 60+12:62 72+24:63 96+96:64");
  taktEinfuegen(st, 1);
  assert.equal(st.stimmen.r.at(-1).s, 192);
  taktLoeschen(st, 1); taktLoeschen(st, 0);
  assert.equal(kurz(st.stimmen.r), "0+96:64");
  st.stimmen.r = [67, 69, 71, 72, 74, 76, 78, 79].map((p, i) => ({ s: i * 24, d: 24, p: [p] }));
  assert.equal(vorzeichenErkennen(st), 1);
  assert.equal(kurz(normalisieren([{ s: 0, d: 8, p: [60] }, { s: 8, d: 12, p: [62] }], "4/4")), "0+8:60 8+16:62");
});

/** Künstliches Klavier: Obertöne mit eigenem Ausklang, Dämpfer, Raumrauschen, Metronomklicks im Mikrofon. */
function klavier(noten, sr, { verstimmung = 0, rauschen = 0.002, klicks = [], verzug = 0, seed = 7 } = {}) {
  const z = zufall(seed), dauer = Math.max(...noten.map((n) => n.off)) + 0.8;
  const x = new Float32Array(Math.ceil((dauer + verzug) * sr));
  for (let i = 0; i < x.length; i++) x[i] = (z() - 0.5) * 2 * rauschen;
  for (const n of noten) {
    const f = 440 * 2 ** ((n.midi - 69 + verstimmung) / 12), tau = 1.6 * 2 ** ((60 - n.midi) / 18);
    const a = Math.round((n.on + verzug) * sr), b = Math.min(x.length, Math.round((n.off + verzug + 0.35) * sr));
    for (let h = 1; h <= 8 && h * f < 9000; h++) {
      const fh = h * f * Math.sqrt(1 + 0.0004 * h * h), amp = 0.22 / h ** 1.1, ph = z() * 6.28;
      for (let i = a; i < b; i++) {
        const t = (i - a) / sr, los = t - (n.off - n.on);
        x[i] += amp * Math.min(1, t / 0.004) * Math.exp((-t * (0.7 + 0.3 * h)) / tau) * (los > 0 ? Math.exp(-los / 0.035) : 1) * Math.sin(2 * Math.PI * fh * t + ph);
      }
    }
  }
  for (const k of klicks) {
    const a = Math.round((k + verzug) * sr);
    for (let i = 0; i < 0.02 * sr; i++) x[a + i] += 0.12 * Math.sin((Math.PI * i) / (0.02 * sr)) * Math.sin((2 * Math.PI * KLICK_HZ * i) / sr);
  }
  return x;
}

test("Mikrofon: Melodie samt Rhythmus kommt exakt als Noten heraus", () => {
  // Bewusst mit Tonwiederholungen, Sprüngen, tiefen und hohen Tönen
  const werte = [[60, 24], [60, 24], [67, 24], [67, 24], [69, 24], [69, 24], [67, 48], [65, 12], [64, 12], [62, 36], [60, 12], [48, 24], [84, 24], [72, 72], [71, 24], [72, 96]];
  let s = 0;
  const m = werte.map(([p, d]) => { const n = { s, d, p: [p] }; s += d; return n; });
  for (const [sr, bpm, verstimmung, verzug] of [[48000, 80, 0, 0.12], [44100, 100, -0.3, 0.05], [48000, 66, 0.2, 0.3]]) {
    const sek = 60 / bpm / 24, vorlauf = 96 * sek;
    const klicks = []; for (let t = 0; t < s + 96; t += 24) klicks.push(t * sek);
    const roh = spielen(m, sek, { halten: 0.94, streuung: 0.015 }).map((n) => ({ ...n, on: n.on + vorlauf, off: n.off + vorlauf }));
    const pcm = klavier(roh, sr, { verstimmung, verzug, klicks });
    const v = klickVersatz(pcm, sr, klicks);
    assert.ok(Math.abs(v - verzug) < 0.015, `Versatz ${v} statt ${verzug}`);
    const gehoert = analysieren(pcm, sr).map((n) => ({ ...n, on: n.on - v - vorlauf, off: n.off - v - vorlauf }));
    assert.equal(kurz(quantisieren(gehoert, { ...O, sek }).r), kurz(m), `sr ${sr} bpm ${bpm}`);
  }
});

test("Mikrofon: Stille und reine Klicks ergeben keine Noten", () => {
  const klicks = [0.5, 1, 1.5, 2, 2.5, 3];
  const still = klavier([{ midi: 60, on: 0, off: 4 }], 48000, { klicks }).map((v, i) => v * 0);
  assert.deepEqual(analysieren(still, 48000), []);
  assert.equal(klickVersatz(still, 48000, klicks), null);
});
