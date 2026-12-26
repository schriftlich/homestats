// Notensatz: Stück -> ABC-Notation (gezeichnet wird sie von abcjs).
import { TAKTE, VIERTEL, ende, stimmenVon } from "./modell.js";

const ERLAUBT = [96, 72, 48, 36, 24, 18, 12, 9, 6, 3];
const REIHE = "FCGDAEB";

/** Schreibweise eines Tons passend zur Tonart (Quintenzirkel-Fenster um die Tonart). */
export function schreibweise(midi, f) {
  for (let q = f - 3; q <= f + 8; q++) {
    if ((((q * 7) % 12) + 12) % 12 !== midi % 12) continue;
    const buchstabe = REIHE[(((q + 1) % 7) + 7) % 7];
    const alt = Math.floor((q + 1) / 7);
    return { buchstabe, alt, oktave: Math.floor((midi - alt) / 12) - 1 };
  }
}

function vorzeichenDerTonart(f) {
  const a = {};
  [...REIHE].forEach((b, i) => { a[b] = f > 0 ? (i < f ? 1 : 0) : (i >= 7 + f ? -1 : 0); });
  return a;
}

const ZEICHEN = { "-2": "__", "-1": "_", 0: "=", 1: "^", 2: "^^" };

function tonAbc(midi, f, tonart, gesehen, uebergebunden) {
  const { buchstabe, alt, oktave } = schreibweise(midi, f);
  const platz = buchstabe + oktave;
  const gilt = platz in gesehen ? gesehen[platz] : tonart[buchstabe];
  let z = "";
  if (gilt !== alt && !uebergebunden) { z = ZEICHEN[alt]; gesehen[platz] = alt; }
  const b = oktave >= 5 ? buchstabe.toLowerCase() + "'".repeat(oktave - 5) : buchstabe + ",".repeat(4 - oktave);
  return z + b;
}

/** Zerlegt [a, b) (relativ zum Takt) in schreibbare Notenwerte. */
export function zerlegen(a, b, takt, pause) {
  const { schlag, laenge } = TAKTE[takt];
  const teile = [];
  while (a < b) {
    const d = b - a, imSchlag = a % schlag, rest = schlag - imSchlag;
    let n;
    if (imSchlag === 0) {
      let erlaubt = ERLAUBT;
      if (schlag === 36) erlaubt = d >= 72 ? [72] : d >= 36 ? [36] : ERLAUBT;
      if (pause && schlag === 24) {
        erlaubt = laenge === 96 && a % 48 === 0 ? [48, 24, 12, 6, 3] : [24, 12, 6, 3];
      }
      if (erlaubt.includes(d)) n = d;
      else if (d > schlag && !pause) n = erlaubt.find((x) => x <= d && x % schlag === 0);
      else n = erlaubt.find((x) => x <= d);
    } else {
      const mitte = laenge === 96 && a < 48 && b > 48;
      if (!pause && schlag === 24 && d === 24 && imSchlag === 12 && !mitte) n = 24; // Synkope
      else {
        const m = Math.min(d, rest);
        const fein = a % 6 ? 3 : a % 12 ? 6 : 12;
        const ok = pause ? [24, 12, 6, 3].includes(m) && m <= Math.max(fein, schlag === 36 ? 24 : 0) : ERLAUBT.includes(m);
        n = ok ? m : Math.min(fein, m);
      }
    }
    teile.push([a, a + n]);
    a += n;
  }
  return teile;
}

/** Alle Segmente einer Stimme in einem Takt: [{a, b, note|null, triole}] (absolute Ticks). */
function taktSegmente(noten, von, takt) {
  const { laenge } = TAKTE[takt];
  const bis = von + laenge;
  const stuecke = [];
  let t = von;
  for (const n of noten) {
    if (n.s + n.d <= von || n.s >= bis) continue;
    const a = Math.max(n.s, von), b = Math.min(n.s + n.d, bis);
    if (a > t) stuecke.push({ a: t, b: a, note: null });
    stuecke.push({ a, b, note: n });
    t = b;
  }
  if (t < bis) stuecke.push({ a: t, b: bis, note: null });
  if (stuecke.length === 1 && !stuecke[0].note) return stuecke;

  const triolen = new Set();
  for (const s of stuecke) for (const g of [s.a, s.b]) if (g % 3) triolen.add(Math.floor(g / VIERTEL));

  const segmente = [];
  for (const s of stuecke) {
    let a = s.a;
    while (a < s.b) {
      const nr = Math.floor(a / VIERTEL);
      if (triolen.has(nr)) {
        const b = Math.min(s.b, (nr + 1) * VIERTEL);
        segmente.push({ a, b, note: s.note, triole: nr });
        a = b;
      } else {
        let b = s.b;
        for (let k = nr + 1; k * VIERTEL < b; k++) if (triolen.has(k)) b = k * VIERTEL;
        for (const [x, y] of zerlegen(a - von, b - von, takt, !s.note)) {
          segmente.push({ a: von + x, b: von + y, note: s.note });
        }
        a = b;
      }
    }
  }
  return segmente;
}

const sauber = (s) => String(s || "").replace(/[\r\n\\%]/g, " ").trim();
const DUR = { "-6": "Gb", "-5": "Db", "-4": "Ab", "-3": "Eb", "-2": "Bb", "-1": "F", 0: "C", 1: "G", 2: "D", 3: "A", 4: "E", 5: "B", 6: "F#" };

/**
 * opt: {breite: Platz pro Zeile (Zähleinheiten), mindestTakte}
 * Ergebnis: {abc, segmente: [{v, a, b, s, von, bis}], takte} – von/bis sind Zeichenpositionen im ABC-Text.
 */
export function nachAbc(st, opt = {}) {
  const { laenge, schlag } = TAKTE[st.takt];
  const stimmen = stimmenVon(st);
  const takte = Math.max(1, Math.ceil(ende(st) / laenge), opt.mindestTakte || 0);
  const tonart = vorzeichenDerTonart(st.vorzeichen);

  const inhalt = [];
  for (let i = 0; i < takte; i++) {
    inhalt.push(stimmen.map((v) => taktSegmente(st.stimmen[v], i * laenge, st.takt)));
  }

  // Zeilenumbruch nach Notendichte
  const platz = opt.breite || 30;
  const zeilen = [[]];
  let voll = 0;
  inhalt.forEach((t, i) => {
    const b = 2.5 + Math.max(...t.map((s) => s.length));
    if (zeilen[zeilen.length - 1].length && voll + b > platz) { zeilen.push([]); voll = 0; }
    zeilen[zeilen.length - 1].push(i);
    voll += b;
  });

  let abc = "X:1\n";
  if (sauber(st.titel)) abc += `T:${sauber(st.titel)}\n`;
  if (sauber(st.komponist)) abc += `C:${sauber(st.komponist)}\n`;
  abc += `M:${st.takt}\nL:1/32\nQ:${schlag === 36 ? "3/8" : "1/4"}=${st.tempo}\n`;
  if (stimmen.length === 2) abc += "%%score {R L}\nV:R clef=treble\nV:L clef=bass\n";
  else abc += `V:R clef=${st.system === "bass" ? "bass" : "treble"}\n`;
  abc += `K:${DUR[st.vorzeichen]}\n`;

  const segmente = [];
  for (const zeile of zeilen) {
    stimmen.forEach((v, vi) => {
      abc += `[V:${v.toUpperCase()}] `;
      for (const i of zeile) {
        const gesehen = {};
        const segs = inhalt[i][vi];
        segs.forEach((s, k) => {
          const vor = segs[k - 1];
          if (vor && Math.floor((s.a - i * laenge) / schlag) !== Math.floor((vor.a - i * laenge) / schlag)) abc += " ";
          if (s.triole !== undefined && (!vor || vor.triole !== s.triole)) {
            abc += `(3:2:${segs.filter((x) => x.triole === s.triole).length}`;
          }
          const start = abc.length;
          const wert = s.triole !== undefined ? (s.b - s.a) / 2 : (s.b - s.a) / 3;
          if (!s.note) abc += `z${wert}`;
          else {
            const gebunden = s.a > s.note.s;
            // Eine neue Taktzeile hebt Vorzeichen auf, der Haltebogen trägt sie weiter
            const toene = s.note.p.map((p) => tonAbc(p, st.vorzeichen, tonart, gesehen, gebunden));
            abc += (toene.length > 1 ? `[${toene.join("")}]` : toene[0]) + wert;
            if (s.b < s.note.s + s.note.d) abc += "-";
          }
          segmente.push({ v, a: s.a, b: s.b, s: s.note ? s.note.s : null, von: start, bis: abc.length });
        });
        abc += i === takte - 1 ? " |]" : " | ";
      }
      abc += "\n";
    });
  }
  return { abc, segmente, takte };
}
