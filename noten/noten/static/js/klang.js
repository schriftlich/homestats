// Klavierklang, Metronom und die gemeinsame Uhr. Alles wird im Browser erzeugt, ohne Sound-Dateien.
import { KLICK_HZ } from "./mikro.js";

let ctx, aus, welle;

/** iPhone/iPad: Ton auch bei Stummschalter; mit Mikrofon muss die Sitzung beides können. */
export function sitzung(art) {
  try { if (navigator.audioSession) navigator.audioSession.type = art; } catch { /* ältere Geräte */ }
}

export async function audio() {
  if (!ctx) sitzung("playback");
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    const komp = ctx.createDynamicsCompressor();
    aus = ctx.createGain();
    aus.gain.value = 0.7;
    aus.connect(komp).connect(ctx.destination);
    welle = ctx.createPeriodicWave(
      new Float32Array(10), new Float32Array([0, 1, 0.5, 0.28, 0.2, 0.1, 0.07, 0.03, 0.03, 0.015]));
  }
  if (ctx.state !== "running") await ctx.resume();
  return ctx;
}

/** Rechnet einen Browser-Zeitstempel (event.timeStamp) in die Audiozeit um, die man in dem Moment hört. */
export function hoerzeit(ms) {
  const z = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
  if (z && z.performanceTime > 0 && z.contextTime > 0) return z.contextTime + (ms - z.performanceTime) / 1000;
  return ctx.currentTime - ausgabeVerzug() + (ms - performance.now()) / 1000;
}

export const ausgabeVerzug = () => ctx.outputLatency || ctx.baseLatency || 0;

/** Eigener Ausgang, der sich im Ganzen abschalten lässt. */
export function kanal() {
  const g = ctx.createGain();
  g.connect(aus);
  return { ziel: g, stopp() { g.gain.setTargetAtTime(0, ctx.currentTime, 0.02); setTimeout(() => g.disconnect(), 200); } };
}

/** Startet einen Ton; Rückgabe: Funktion zum Loslassen (Audiozeit). */
export function ton(midi, wann = ctx.currentTime, ziel = aus) {
  const o = ctx.createOscillator(), g = ctx.createGain(), f = ctx.createBiquadFilter();
  const hz = 440 * 2 ** ((midi - 69) / 12), tau = 0.9 * 2 ** ((60 - midi) / 24);
  o.setPeriodicWave(welle);
  o.frequency.value = hz;
  f.type = "lowpass";
  f.frequency.setValueAtTime(Math.min(9000, hz * 8 + 800), wann);
  f.frequency.setTargetAtTime(hz * 2 + 300, wann, tau * 0.6);
  g.gain.setValueAtTime(0, wann);
  g.gain.linearRampToValueAtTime(0.32, wann + 0.004);
  g.gain.setTargetAtTime(0, wann + 0.004, tau);
  o.connect(f).connect(g).connect(ziel);
  o.start(wann);
  o.stop(wann + tau * 7);
  return (ende = ctx.currentTime) => {
    const t = Math.max(ende, wann + 0.03);
    g.gain.setTargetAtTime(0, t, 0.05);
    try { o.stop(t + 0.4); } catch { /* schon verklungen */ }
  };
}

export function klick(wann, betont, mikro, ziel = aus) {
  const o = ctx.createOscillator(), g = ctx.createGain(), dauer = mikro ? 0.02 : 0.04;
  o.frequency.value = mikro ? KLICK_HZ : betont ? 1760 : 1175;
  g.gain.setValueAtTime(0, wann);
  g.gain.linearRampToValueAtTime(betont ? 0.8 : 0.4, wann + dauer * 0.2);
  g.gain.linearRampToValueAtTime(0, wann + dauer);
  o.connect(g).connect(ziel);
  o.start(wann);
  o.stop(wann + dauer + 0.01);
}
