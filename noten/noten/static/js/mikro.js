// Tonerkennung aus einer Mikrofonaufnahme (einstimmig). Läuft komplett nach der Aufnahme,
// dadurch sind Anschläge und Tonenden viel genauer als bei einer Live-Erkennung.

export const KLICK_HZ = 7500; // Metronom-Klick liegt über dem ausgewerteten Bereich und stört daher nicht

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const w = (-2 * Math.PI) / len, halb = len >> 1;
    for (let k = 0; k < halb; k++) {
      const c = Math.cos(w * k), s = Math.sin(w * k);
      for (let i = k; i < n; i += len) {
        const j = i + halb;
        const xr = re[j] * c - im[j] * s, xi = re[j] * s + im[j] * c;
        re[j] = re[i] - xr; im[j] = im[i] - xi;
        re[i] += xr; im[i] += xi;
      }
    }
  }
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

function herunterrechnen(pcm, sr) {
  const faktor = Math.max(1, Math.floor(sr / 11000));
  const M = 40, fc = 3800 / sr, h = new Float32Array(2 * M + 1);
  let summe = 0;
  for (let i = -M; i <= M; i++) {
    const s = i === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * i) / (Math.PI * i);
    h[i + M] = s * (0.42 + 0.5 * Math.cos((Math.PI * i) / M) + 0.08 * Math.cos((2 * Math.PI * i) / M));
    summe += h[i + M];
  }
  const n = Math.floor(pcm.length / faktor), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const m = i * faktor, a = Math.max(0, m - M), b = Math.min(pcm.length - 1, m + M);
    for (let j = a; j <= b; j++) s += pcm[j] * h[j - m + M];
    x[i] = s / summe;
  }
  return { x, sr: sr / faktor };
}

/** Verzögerung zwischen geplanten Klicks und ihrem Eintreffen im Mikrofon, oder null (z. B. Kopfhörer). */
export function klickVersatz(pcm, sr, klicks) {
  if (sr < KLICK_HZ * 2.2 || klicks.length < 4) return null;
  const hop = Math.round(sr * 0.004), n = Math.floor(pcm.length / hop) - 1;
  if (n < 1) return null;
  const e = new Float32Array(n), w = (2 * Math.PI * KLICK_HZ) / sr;
  for (let i = 0; i < n; i++) {
    let c = 0, s = 0;
    for (let j = 0; j < hop * 2 && i * hop + j < pcm.length; j++) {
      const v = pcm[i * hop + j] * (0.5 - 0.5 * Math.cos((Math.PI * j) / hop));
      c += v * Math.cos(w * j); s += v * Math.sin(w * j);
    }
    e[i] = Math.log(1e-7 + Math.hypot(c, s) / hop);
  }
  const werte = [];
  for (let v = 0; v <= Math.round(0.45 * sr / hop); v++) {
    let s = 0, z = 0;
    for (const k of klicks) {
      const i = Math.round((k * sr) / hop) + v;
      if (i >= 0 && i < n) { s += e[i]; z++; }
    }
    werte.push(z ? s / z : -99);
  }
  const max = Math.max(...werte);
  if (max - median(werte) < 1.5) return null;
  // Anfang des Klicks: erste Stelle nahe am Maximum
  return (werte.findIndex((x) => x > max - 0.7) * hop) / sr;
}

export function analysieren(pcm, srRoh) {
  const { x, sr } = herunterrechnen(pcm, srRoh);
  const hop = Math.round(sr * 0.01), dt = hop / sr;
  const W = 512, N = 1024, F = 256;
  const n = Math.floor((x.length - W) / hop);
  if (n < 10) return [];

  let spitze = 1e-9;
  for (const v of x) spitze = Math.max(spitze, Math.abs(v));

  // Lautstärke je Rahmen (30 ms)
  const rms = new Float32Array(n), r = Math.round(sr * 0.015);
  for (let i = 0; i < n; i++) {
    const m = i * hop, a = Math.max(0, m - r), b = Math.min(x.length, m + r);
    let s = 0;
    for (let j = a; j < b; j++) s += x[j] * x[j];
    rms[i] = Math.sqrt(s / (b - a)) + 1e-9;
  }
  const rauschen = [...rms].sort((a, b) => a - b)[Math.floor(n * 0.05)];
  const lautMax = rms.reduce((a, b) => Math.max(a, b), 0);
  const leise = Math.max(lautMax * 0.012, Math.min(rauschen * 2.5, lautMax * 0.06));

  // Anschläge: Zunahme im Spektrum
  const fluss = new Float32Array(n), K = F / 2;
  const mags = [];
  for (let i = 0; i < n; i++) {
    const re = new Float64Array(F), im = new Float64Array(F), m = i * hop - F / 2;
    for (let j = 0; j < F; j++) re[j] = (x[m + j] || 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * j) / F));
    fft(re, im);
    const mag = new Float32Array(K);
    for (let k = 1; k < K; k++) mag[k] = Math.log(1 + (60 * Math.hypot(re[k], im[k])) / (spitze * F * 0.25));
    mags.push(mag);
    if (i >= 2) {
      let s = 0;
      for (let k = 1; k < K; k++) s += Math.max(0, mag[k] - mags[i - 2][k]);
      fluss[i] = s;
    }
    if (i >= 3) mags[i - 3] = null;
  }
  const flussMax = fluss.reduce((a, b) => Math.max(a, b), 0);
  const anschlaege = [];
  for (let i = 1; i < n - 1; i++) {
    if (fluss[i] < fluss[i - 1] || fluss[i] < fluss[i + 1]) continue;
    const um = fluss.slice(Math.max(0, i - 12), i + 13);
    if (fluss[i] < median(um) * 1.6 + flussMax * 0.09) continue;
    if (Math.max(...rms.slice(i, i + 6)) < leise) continue;
    const vor = anschlaege[anschlaege.length - 1];
    if (vor !== undefined && i - vor < 6) { if (fluss[i] > fluss[vor]) anschlaege[anschlaege.length - 1] = i; continue; }
    anschlaege.push(i);
  }

  // Tonhöhe je Rahmen (McLeod: normierte Autokorrelation über FFT)
  const tonAn = (i) => {
    const m = i * hop, re = new Float64Array(N), im = new Float64Array(N);
    let e = 0;
    for (let j = 0; j < W; j++) { re[j] = x[m + j]; e += 2 * re[j] * re[j]; }
    if (e < 1e-12) return null;
    const roh = re.slice(0, W);
    fft(re, im);
    for (let k = 0; k < N; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
    fft(re, im);
    const max = Math.min(Math.floor(sr / 55), W - 40), d = new Float64Array(max + 2);
    for (let t = 0; t <= max + 1; t++) {
      d[t] = e > 0 ? (2 * re[t]) / N / e : 0;
      e -= roh[t] * roh[t] + roh[W - 1 - t] * roh[W - 1 - t];
    }
    const gipfel = [];
    let t = 1;
    while (t < max && d[t] > 0) t++;
    while (t < max) {
      while (t < max && d[t] <= 0) t++;
      let g = t;
      while (t < max && d[t] > 0) { if (d[t] > d[g]) g = t; t++; }
      if (t < max || d[g] > d[g + 1]) gipfel.push(g);
    }
    if (!gipfel.length) return null;
    const hoch = Math.max(...gipfel.map((g) => d[g]));
    if (hoch < 0.75) return null;
    const fein = (g) => { const a = d[g - 1], b = d[g], c = d[g + 1], q = a - 2 * b + c; return g + (q ? (a - c) / (2 * q) : 0); };
    let p = fein(gipfel.find((g) => d[g] >= 0.88 * hoch));
    // Hohe Töne: über mehrere Perioden messen, sonst zu grob
    for (let k = 2; k * p < Math.min(max, 160); k++) {
      const z = Math.round(k * p);
      let g = z;
      for (const q of [z - 1, z + 1]) if (d[q] > d[g]) g = q;
      if (d[g] < 0.6) break;
      p = fein(g) / k;
    }
    return 69 + 12 * Math.log2(sr / p / 440);
  };
  const ton = new Array(n).fill(null);
  for (let i = 0; i < n; i++) if (rms[Math.min(n - 1, i + 2)] > leise) ton[i] = tonAn(i);

  // Stimmung des Klaviers (alte Klaviere liegen oft ein Stück daneben)
  let c = 0, s = 0;
  for (const t of ton) if (t !== null) { c += Math.cos(2 * Math.PI * t); s += Math.sin(2 * Math.PI * t); }
  const stimmung = Math.atan2(s, c) / (2 * Math.PI);
  const taste = ton.map((t) => (t === null ? null : Math.round(t - stimmung)));

  const haeufigster = (a, b) => {
    const z = new Map();
    for (let i = a; i < b; i++) if (taste[i] !== null) z.set(taste[i], (z.get(taste[i]) || 0) + 1);
    let best = null;
    for (const [k, v] of z) if (!best || v > best[1]) best = [k, v];
    return best && best[1] >= 3 ? best[0] : null;
  };

  // Abschnitte zwischen Anschlägen; bei Tonwechsel ohne deutlichen Anschlag zusätzlich teilen
  const starts = [];
  anschlaege.forEach((a, i) => {
    const b = i + 1 < anschlaege.length ? anschlaege[i + 1] : n;
    let aktuell = haeufigster(a + 2, Math.min(b, a + 30));
    if (aktuell === null) return;
    starts.push({ a, midi: aktuell });
    let lauf = 0;
    for (let j = a + 12; j < b; j++) {
      const anders = taste[j] !== null && Math.abs(taste[j] - aktuell) % 12 !== 0 && rms[j] > leise;
      lauf = anders && (lauf === 0 || taste[j] === taste[j - 1]) ? lauf + 1 : anders ? 1 : 0;
      if (lauf === 9) { aktuell = taste[j]; starts.push({ a: j - 8, midi: aktuell, weich: true }); lauf = 0; }
    }
  });

  const noten = [];
  starts.forEach((st, i) => {
    const grenze = i + 1 < starts.length ? starts[i + 1].a : n;
    const vor = noten[noten.length - 1];
    const nachher = Math.max(...rms.slice(st.a + 1, st.a + 7)), vorher = rms[Math.max(0, st.a - 4)];
    let off = grenze;
    for (let j = st.a + 9; j < grenze; j++) {
      // Dämpfer: steiler Abfall, der auch so bleibt. Der schnelle Ausklang direkt nach dem
      // Anschlag und Schwebungen der Saiten sind flacher oder erholen sich wieder.
      let danach = 0;
      for (let q = j + 10; q < Math.min(grenze, j + 22); q++) danach = Math.max(danach, rms[q]);
      if (rms[j] < leise || (j + 12 < grenze && danach < 0.27 * rms[j])) { off = Math.min(grenze, j + 2); break; }
    }
    // Gleicher Ton, ohne lauter zu werden: kein neuer Anschlag
    if (vor && vor.midi === st.midi && nachher < 1.2 * vorher && st.a - vor.offR < 3) { vor.offR = off; vor.off = off * dt; return; }
    // Nachklang des vorigen Tons nach einem kurzen Wechsel
    if (st.weich && off - st.a < 8) return;
    noten.push({ on: st.a * dt, off: off * dt, offR: off, midi: st.midi });
  });
  return noten.filter((k) => k.off - k.on > 0.04).map(({ on, off, midi }) => ({ on, off, midi }));
}
