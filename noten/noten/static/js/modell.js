// Datenmodell eines Stücks. Zeiten in Ticks: Viertel = 24, Achteltriole = 8, Zweiunddreißigstel = 3.
// stueck = {titel, komponist, tempo, takt: "4/4", vorzeichen: -6..6, system: "violin"|"bass"|"klavier",
//           stimmen: {r: [note], l: [note]}},  note = {s: Start, d: Dauer, p: [MIDI-Nummern]}
// Lücken zwischen Noten sind Pausen; innerhalb einer Stimme überlappt nichts.

export const VIERTEL = 24;

export const TAKTE = {
  "4/4": { laenge: 96, schlag: 24, klick: 24 },
  "3/4": { laenge: 72, schlag: 24, klick: 24 },
  "2/4": { laenge: 48, schlag: 24, klick: 24 },
  "6/8": { laenge: 72, schlag: 36, klick: 12 },
};

export function neuesStueck() {
  return {
    titel: "", komponist: "", tempo: 80, takt: "4/4", vorzeichen: 0, system: "violin",
    stimmen: { r: [], l: [] },
  };
}

export const kopie = (x) => JSON.parse(JSON.stringify(x));

export const sekProTick = (st) => 60 / st.tempo / TAKTE[st.takt].schlag;

export const stimmenVon = (st) => (st.system === "klavier" ? ["r", "l"] : ["r"]);

export function ende(st) {
  let e = 0;
  for (const v of stimmenVon(st)) for (const n of st.stimmen[v]) e = Math.max(e, n.s + n.d);
  return e;
}

/** Macht den Bereich [von, bis) leer; angeschnittene Noten werden gekürzt. */
export function leeren(noten, von, bis) {
  const neu = [];
  for (const n of noten) {
    const e = n.s + n.d;
    if (e <= von || n.s >= bis) { neu.push(n); continue; }
    if (n.s < von) neu.push({ ...n, d: von - n.s });
    else if (e > bis) neu.push({ ...n, s: bis, d: e - bis });
  }
  return neu;
}

export function setzen(noten, note) {
  const neu = leeren(noten, note.s, note.s + note.d);
  neu.push({ s: note.s, d: note.d, p: [...new Set(note.p)].sort((a, b) => a - b) });
  return neu.sort((a, b) => a.s - b.s);
}

/** Bringt alle Grenzen auf darstellbare Positionen: je Schlag entweder Zweierraster oder Triole. */
export function normalisieren(noten, takt) {
  const triolenErlaubt = TAKTE[takt].schlag === VIERTEL;
  const triolen = new Set();
  if (triolenErlaubt) {
    for (const n of noten) for (const g of [n.s, n.s + n.d]) {
      if (g % 3 !== 0) triolen.add(Math.floor(g / VIERTEL));
    }
  }
  const snap = (g) => {
    if (triolen.has(Math.floor(g / VIERTEL))) return Math.round(g / 8) * 8;
    return g % 3 === 0 ? g : Math.round(g / 6) * 6;
  };
  const neu = [];
  for (const n of [...noten].sort((a, b) => a.s - b.s)) {
    const s = snap(n.s), e = snap(n.s + n.d);
    const vor = neu[neu.length - 1];
    if (e <= s || !n.p.length) continue;
    if (vor && vor.s === s) continue;
    if (vor && vor.s + vor.d > s) vor.d = s - vor.s;
    neu.push({ s, d: e - s, p: n.p });
  }
  return neu;
}

export function taktEinfuegen(st, nr) {
  const L = TAKTE[st.takt].laenge, t = nr * L;
  for (const v of ["r", "l"]) {
    const neu = [];
    for (const n of st.stimmen[v]) {
      if (n.s >= t) neu.push({ ...n, s: n.s + L });
      else if (n.s + n.d > t) neu.push({ ...n, d: t - n.s });
      else neu.push(n);
    }
    st.stimmen[v] = neu;
  }
}

export function taktLoeschen(st, nr) {
  const L = TAKTE[st.takt].laenge, t = nr * L;
  for (const v of ["r", "l"]) {
    st.stimmen[v] = leeren(st.stimmen[v], t, t + L)
      .map((n) => (n.s >= t + L ? { ...n, s: n.s - L } : n));
  }
}

/** Vorzeichen (−6…6), bei denen die wenigsten Töne ein eigenes Vorzeichen brauchen. */
export function vorzeichenErkennen(st) {
  const gewicht = new Array(12).fill(0);
  for (const v of stimmenVon(st)) for (const n of st.stimmen[v]) for (const p of n.p) gewicht[p % 12] += n.d;
  let best = 0, bestKosten = Infinity;
  for (const f of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]) {
    const leiter = new Set();
    for (let q = f - 1; q <= f + 5; q++) leiter.add((((q * 7) % 12) + 12) % 12);
    let k = 0;
    for (let pc = 0; pc < 12; pc++) if (!leiter.has(pc)) k += gewicht[pc];
    if (k < bestKosten - 1e-9) { bestKosten = k; best = f; }
  }
  return best;
}
