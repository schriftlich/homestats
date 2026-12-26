import {
  TAKTE, ende, kopie, leeren, neuesStueck, normalisieren, sekProTick, setzen, stimmenVon,
  taktEinfuegen, taktLoeschen, vorzeichenErkennen,
} from "./modell.js";
import { freiQuantisieren, quantisieren } from "./quantisierung.js";
import { nachAbc } from "./abc.js";
import { audio, ausgabeVerzug, hoerzeit, kanal, klick, sitzung, ton } from "./klang.js";

const $ = (id) => document.getElementById(id);
const el = (tag, eig = {}, ...kinder) => { const e = Object.assign(document.createElement(tag), eig); e.append(...kinder); return e; };

let st = neuesStueck();
let nr = null, stand = 0;                 // gespeichertes Stück
let zeiger = { v: "r", t: 0 };            // gewählte Stelle
let wert = 24, schreibt = false;
let satz = { segmente: [], takte: 1 }, tune = null;
let rueck = [], vor = [];
let letzte = null;                        // letzte Aufnahme, um Raster/Triolen nachträglich zu ändern
let lauf = null;                          // laufende Aufnahme oder Wiedergabe
let konfig = { https_port: null };

const takt = () => TAKTE[st.takt];
const hand = () => (st.system === "klavier" ? $("hand").value : "r");
const zeigerStimme = () => (hand() === "beide" ? (stimmenVon(st).includes(zeiger.v) ? zeiger.v : "r") : hand());

// ---------- Speichern ----------
let uhr = null, speichert = false, offen = false, konflikt = false;

async function api(weg, methode = "GET", inhalt, mehr = {}) {
  const r = await fetch(weg, {
    method: methode, headers: { "Content-Type": "application/json", "X-Noten": "1" },
    body: inhalt === undefined ? undefined : JSON.stringify(inhalt), ...mehr,
  });
  if (!r.ok) throw Object.assign(new Error(`Fehler ${r.status}`), { status: r.status });
  return r.json();
}

function status(text, fehler = false) { $("status").textContent = text; $("status").classList.toggle("fehler", fehler); }

function vormerken() {
  offen = true;
  if (!konflikt) status("…");
  clearTimeout(uhr);
  uhr = setTimeout(speichern, 700);
}

async function speichern() {
  clearTimeout(uhr);
  if (!offen || speichert || konflikt) return;
  speichert = true; offen = false;
  try {
    if (nr === null) {
      ({ id: nr, stand } = await api("/api/stuecke", "POST", st));
      history.replaceState(null, "", `#${nr}`);
    } else {
      ({ stand } = await api(`/api/stuecke/${nr}`, "PUT", { stand, stueck: st }));
    }
    status("Gespeichert");
  } catch (e) {
    offen = true;
    if (e.status === 409 || e.status === 404) {
      konflikt = true;
      status("Nicht gespeichert", true);
      hinweis(e.status === 409 ? "Dieses Stück wurde inzwischen auf einem anderen Gerät geändert." : "Dieses Stück wurde gelöscht.",
        ["Meine Fassung als neues Stück sichern", () => { nr = null; konflikt = false; hinweis(); vormerken(); }],
        ...(e.status === 409 ? [["Andere Fassung laden", () => { offen = false; oeffnen(nr); }]] : []));
    } else {
      status("Nicht gespeichert – neuer Versuch …", true);
      uhr = setTimeout(speichern, 5000);
    }
  } finally {
    speichert = false;
  }
  if (offen && !konflikt && !$("status").classList.contains("fehler")) vormerken();
}

/** Wartet, bis alles gesichert ist; false, wenn das nicht geht. */
async function allesGesichert() {
  for (let i = 0; i < 100 && (offen || speichert); i++) {
    if (konflikt) return false;
    if (speichert) await new Promise((f) => setTimeout(f, 50));
    else { await speichern(); if (offen && $("status").classList.contains("fehler")) return false; }
  }
  return !offen && !speichert;
}

addEventListener("beforeunload", (e) => { if (offen || speichert) { speichern(); e.preventDefault(); } });
document.addEventListener("visibilitychange", () => { if (document.hidden) speichern(); });

// ---------- Hinweise ----------
function hinweis(text, ...knoepfe) {
  const h = $("hinweis");
  h.hidden = !text;
  h.replaceChildren();
  if (!text) return;
  h.append(text);
  for (const [name, tun] of knoepfe) h.append(el("button", { textContent: name, onclick: tun }));
}

// ---------- Ändern mit Rückgängig ----------
function aendern(tun, { behalteAufnahme = false } = {}) {
  if (lauf) return;
  const alt = JSON.stringify({ st, zeiger });
  tun();
  for (const v of ["r", "l"]) st.stimmen[v] = normalisieren(st.stimmen[v], st.takt);
  if (!behalteAufnahme) letzte = null;
  if (JSON.stringify(st) !== JSON.stringify(JSON.parse(alt).st)) {
    rueck.push(alt);
    if (rueck.length > 200) rueck.shift();
    vor = [];
    vormerken();
  }
  zeichnen();
}

function schritt(von, nach) {
  if (!von.length || lauf) return;
  nach.push(JSON.stringify({ st, zeiger }));
  ({ st, zeiger } = JSON.parse(von.pop()));
  letzte = null;
  vormerken();
  zeichnen();
}

// ---------- Noten zeichnen ----------
const segmentBei = (v, t) => satz.segmente.find((s) => s.v === v && s.a <= t && t < s.b);

function zeichnen(druck = false) {
  const blatt = $("blatt");
  const breite = druck ? 720 : Math.max(330, Math.min(780, blatt.clientWidth - 20));
  satz = nachAbc(st, {
    breite: breite / 21,
    mindestTakte: druck ? 0 : Math.floor(zeiger.t / takt().laenge) + 1,
  });
  tune = window.ABCJS.renderAbc(blatt, satz.abc, {
    add_classes: true, oneSvgPerLine: true, responsive: "resize", staffwidth: breite - 30,
    paddingleft: 15, paddingright: 15, paddingtop: 6, paddingbottom: 6,
    selectTypes: false,
  })[0];
  verknuepfen();
  if (!druck) markieren();
  bedienung();
}

/** Wählt die Note oder Pause, die dem angetippten Punkt am nächsten liegt. */
$("blatt").addEventListener("click", (e) => {
  if (lauf) return;
  let mitte = null, nah = 40;
  for (const s of satz.segmente) for (const b of s.bild || []) {
    const r = b.getBoundingClientRect();
    const dx = Math.max(r.left - e.clientX, 0, e.clientX - r.right), dy = Math.max(r.top - e.clientY, 0, e.clientY - r.bottom);
    const d = Math.hypot(dx, dy) + Math.abs(e.clientX - (r.left + r.right) / 2) / 100;
    if (d < nah) { nah = d; mitte = s; }
  }
  if (!mitte) return;
  zeiger = { v: mitte.v, t: mitte.s ?? mitte.a };
  if (hand() !== "beide" && st.system === "klavier") $("hand").value = mitte.v;
  markieren();
  bedienung();
  const n = gewaehlt();
  if (n) audio().then(() => n.p.forEach((p) => { const los = ton(p); setTimeout(los, 350); }));
});

/** Verbindet jedes Segment mit seinen gezeichneten Elementen. */
function verknuepfen() {
  const alle = [];
  for (const z of tune.lines) for (const s of z.staff || []) for (const v of s.voices) for (const e of v) {
    if (e.el_type === "note" && e.abselem) alle.push(e);
  }
  const nach = new Map();
  for (const s of satz.segmente) for (let i = s.von; i < s.bis; i++) nach.set(i, s);
  for (const e of alle) {
    const s = nach.get(Math.floor((e.startChar + e.endChar) / 2)) || nach.get(e.endChar - 1);
    if (s) s.bild = e.abselem.elemset.filter((x) => x && x.classList);
  }
}

function markieren() {
  for (const m of $("blatt").querySelectorAll(".marke")) m.classList.remove("marke");
  const v = zeigerStimme(), n = gewaehlt();
  const seg = segmentBei(v, zeiger.t);
  const wahl = n ? satz.segmente.filter((s) => s.v === v && s.s === n.s) : seg ? [seg] : [];
  for (const s of wahl) for (const b of s.bild || []) b.classList.add("marke");
  const b = wahl[0]?.bild?.[0];
  if (b && !lauf) b.scrollIntoView({ block: "nearest" });
}

const gewaehlt = () => st.stimmen[zeigerStimme()].find((n) => n.s <= zeiger.t && zeiger.t < n.s + n.d);

// ---------- Bedienfelder ----------
const TONARTEN = [[0, "C-Dur / a-Moll"], [1, "G-Dur / e-Moll (1 ♯)"], [2, "D-Dur / h-Moll (2 ♯)"], [3, "A-Dur / fis-Moll (3 ♯)"], [4, "E-Dur / cis-Moll (4 ♯)"], [5, "H-Dur / gis-Moll (5 ♯)"], [6, "Fis-Dur / dis-Moll (6 ♯)"],
  [-1, "F-Dur / d-Moll (1 ♭)"], [-2, "B-Dur / g-Moll (2 ♭)"], [-3, "Es-Dur / c-Moll (3 ♭)"], [-4, "As-Dur / f-Moll (4 ♭)"], [-5, "Des-Dur / b-Moll (5 ♭)"], [-6, "Ges-Dur / es-Moll (6 ♭)"]];
$("tonart").append(el("option", { value: "auto", textContent: "Automatisch erkennen" }), ...TONARTEN.map(([v, t]) => el("option", { value: v, textContent: t })));

function notenbild(voll, hals, punkt, fahnen, drei) {
  const f = Array.from({ length: fahnen }, (_, i) => `<path d="M18.2 ${4 + i * 4.5}c1 4 6 4 5 10" fill="none" stroke="currentColor" stroke-width="1.8"/>`).join("");
  return `<svg viewBox="0 0 32 32" aria-hidden="true"><ellipse cx="14" cy="24" rx="4.8" ry="3.4" transform="rotate(-20 14 24)" fill="${voll ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"/>`
    + (hals ? '<path d="M18.3 23V4" stroke="currentColor" stroke-width="1.6"/>' : "")
    + (punkt ? '<circle cx="23" cy="24" r="1.8" fill="currentColor"/>' : "") + f
    + (drei ? '<text x="25" y="30" font-size="12" font-weight="700" fill="currentColor">3</text>' : "") + "</svg>";
}
const WERTE = [[96, "Ganze", 0, 0, 0, 0], [72, "Dreiviertel (punktierte Halbe)", 0, 1, 1, 0], [48, "Halbe", 0, 1, 0, 0], [36, "Punktierte Viertel", 1, 1, 1, 0], [24, "Viertel", 1, 1, 0, 0],
  [18, "Punktierte Achtel", 1, 1, 1, 1], [12, "Achtel", 1, 1, 0, 1], [8, "Achteltriole", 1, 1, 0, 1, 1], [6, "Sechzehntel", 1, 1, 0, 2], [3, "Zweiunddreißigstel", 1, 1, 0, 3]];
for (const [d, name, ...bild] of WERTE) {
  const b = el("button", { title: name, innerHTML: notenbild(...bild), onclick: () => wertWaehlen(d) });
  b.setAttribute("aria-label", name);
  b.dataset.d = d;
  $("werte").append(b);
}

function passt(d) {
  const imSchlag = zeiger.t % 24;
  if (d === 8) return takt().schlag === 24 && imSchlag % 8 === 0;
  return true;
}

function wertWaehlen(d) {
  const n = !schreibt && gewaehlt();
  if (n) {
    aendern(() => {
      const v = zeigerStimme();
      // Beim Kürzen entsteht eine Pause, beim Verlängern weicht die nächste Note
      st.stimmen[v] = setzen(leeren(st.stimmen[v], n.s, n.s + n.d), { s: n.s, d, p: n.p });
      zeiger.t = n.s;
    });
  } else wert = d;
  bedienung();
}

function bedienung() {
  const n = !schreibt && gewaehlt();
  for (const b of $("werte").children) {
    b.setAttribute("aria-pressed", String(Number(b.dataset.d) === (n ? n.d : wert)));
    b.disabled = !!lauf || !passt(Number(b.dataset.d));
  }
  $("schreiben").setAttribute("aria-pressed", String(schreibt));
  for (const [id, aus] of [["hoeher", !gewaehlt()], ["tiefer", !gewaehlt()], ["weg", !gewaehlt()], ["pause", !schreibt], ["schreiben", false], ["taktrein", false], ["taktweg", false],
    ["zurueck", !rueck.length], ["vor", !vor.length], ["menue", false], ["drucken", false], ["quelle", false], ["rhythmus", false], ["auftakt", false], ["hand", false], ["tempo", false], ["takt", false], ["tonart", false], ["system", false], ["raster", false], ["triolen", false], ["titel", false], ["komponist", false]]) {
    $(id).disabled = !!lauf || aus;
  }
  $("triolen").disabled ||= takt().schlag !== 24;
  $("aufnahme").disabled = lauf?.art === "spiel" || lauf?.art === "rechnet";
  $("abspielen").disabled = !!lauf && lauf.art !== "spiel" || (!lauf && !ende(st));
  $("aufnahme").querySelector("span").textContent = lauf?.art === "aufnahme" ? "Fertig" : `Aufnehmen ab Takt ${Math.floor(zeiger.t / takt().laenge) + 1}`;
  $("aufnahme").classList.toggle("laeuft", lauf?.art === "aufnahme");
  $("abspielen").textContent = lauf?.art === "spiel" ? "■ Stopp" : "▶ Anhören";
  const schlaege = takt().laenge / takt().schlag;
  if ($("auftakt").children.length !== schlaege) {
    $("auftakt").replaceChildren(...Array.from({ length: schlaege }, (_, i) => el("option", { value: i, textContent: i ? `${i + 1} (Auftakt)` : "1" })));
  }
  $("auftaktfeld").hidden = $("rhythmus").value !== "frei";
  $("handfeld").hidden = st.system !== "klavier";
  for (const f of ["titel", "komponist", "tempo"]) if (document.activeElement !== $(f)) $(f).value = st[f];
  $("takt").value = st.takt;
  $("tonart").value = st.vorzeichen;
  $("system").value = st.system;
}

// ---------- Noten schreiben und bearbeiten ----------
let zuletztGeschrieben = null;

function schreibeTon(midi) {
  const v = hand() === "beide" ? (midi >= 60 ? "r" : "l") : hand();
  // Taste dazu, während andere noch gedrückt sind: Akkord
  const z = zuletztGeschrieben;
  if (z && z.v === v && gedrueckt.size > 1) {
    aendern(() => { const n = st.stimmen[v].find((x) => x.s === z.s); if (n) st.stimmen[v] = setzen(st.stimmen[v], { ...n, p: [...n.p, midi] }); });
    return;
  }
  if (!passt(wert)) { hinweis("Eine Triole muss auf einem Schlag beginnen."); return; }
  const s = zeiger.t;
  aendern(() => { st.stimmen[v] = setzen(st.stimmen[v], { s, d: wert, p: [midi] }); weiter(v, s, wert); });
  zuletztGeschrieben = { v, s };
}

function weiter(v, s, d) {
  const n = normalisieren(st.stimmen[v], st.takt).find((x) => x.s === s);
  zeiger = { v, t: n ? n.s + n.d : s + d };
}

function schreibePause() {
  const v = zeigerStimme(), s = zeiger.t;
  if (!passt(wert)) return;
  aendern(() => { st.stimmen[v] = leeren(st.stimmen[v], s, s + wert); zeiger = { v, t: s + wert }; });
}

function versetzen(um) {
  const n = gewaehlt();
  if (!n || n.p.some((p) => p + um < 21 || p + um > 108)) return;
  aendern(() => { gewaehlt().p = n.p.map((p) => p + um); });
  audio().then(() => gewaehlt()?.p.forEach((p) => { const los = ton(p); setTimeout(los, 300); }));
}

function notweg() {
  const n = gewaehlt();
  if (n) aendern(() => { const v = zeigerStimme(); st.stimmen[v] = st.stimmen[v].filter((x) => x.s !== n.s); zeiger.t = n.s; });
}

function wandern(richtung) {
  const v = zeigerStimme(), s = segmentBei(v, zeiger.t);
  const start = (x) => x.s ?? x.a;
  const alle = [...new Set(satz.segmente.filter((x) => x.v === v).map(start))].sort((a, b) => a - b);
  const hier = s ? start(s) : zeiger.t;
  const ziel = richtung > 0 ? alle.find((t) => t > hier) : alle.filter((t) => t < hier).pop();
  if (ziel !== undefined) zeiger = { v, t: ziel };
  else if (richtung > 0 && segmentBei(v, zeiger.t)?.s !== null) zeiger = { v, t: satz.takte * takt().laenge };
  zeichnen();
}

function zumEnde() {
  const e = ende(st), L = takt().laenge;
  zeiger = { v: zeigerStimme(), t: Math.ceil(e / L) * L };
}

// ---------- Tasten: Bildschirm, Computertastatur, MIDI ----------
const gedrueckt = new Map(); // midi -> Loslass-Funktion oder null
let tiefste = 48;

async function taste(midi, an, ms, quelle) {
  if (an) {
    if (gedrueckt.has(midi)) return;
    gedrueckt.set(midi, null);
    klaviaturFarbe();
    lauf?.ereignis?.(midi, true, ms);
    if (schreibt && !lauf) schreibeTon(midi);
    if (quelle !== "midi") {        // Das E-Piano klingt selbst
      await audio();
      if (gedrueckt.has(midi)) gedrueckt.set(midi, ton(midi));
    }
  } else if (gedrueckt.has(midi)) {
    gedrueckt.get(midi)?.();
    gedrueckt.delete(midi);
    if (!gedrueckt.size) zuletztGeschrieben = null;
    klaviaturFarbe();
    lauf?.ereignis?.(midi, false, ms);
  }
}

const NAMEN = { 0: "C", 2: "D", 4: "E", 5: "F", 7: "G", 9: "A", 11: "H" };
function klaviaturBauen() {
  const k = $("klaviatur"), weiss = Math.max(8, Math.min(29, Math.floor(k.clientWidth / 42)));
  k.replaceChildren();
  let i = 0;
  for (let m = tiefste; i < weiss && m <= 108; m++) {
    const w = NAMEN[m % 12] !== undefined, b = 100 / weiss;
    const t = el("div", { className: w ? "w" : "s", textContent: w ? NAMEN[m % 12] + (m % 12 === 0 ? (m === 60 ? "¹" : "") : "") : "" });
    t.dataset.m = m;
    t.style.left = `${w ? i * b : i * b - b * 0.3}%`;
    t.style.width = `${w ? b : b * 0.6}%`;
    if (w) i++;
    else if (i === weiss) break;
    k.append(t);
  }
  klaviaturFarbe();
}
function klaviaturFarbe() { for (const t of $("klaviatur").children) t.classList.toggle("an", gedrueckt.has(Number(t.dataset.m))); }

const finger = new Map();
$("klaviatur").addEventListener("pointerdown", (e) => {
  const m = Number(e.target.dataset.m);
  if (!m) return;
  e.preventDefault();
  finger.set(e.pointerId, m);
  $("klaviatur").setPointerCapture(e.pointerId);
  taste(m, true, e.timeStamp, "tasten");
});
for (const art of ["pointerup", "pointercancel"]) $("klaviatur").addEventListener(art, (e) => {
  const m = finger.get(e.pointerId);
  if (m) { finger.delete(e.pointerId); taste(m, false, e.timeStamp, "tasten"); }
});

// Physische Lage der Tasten, passt also auch auf der deutschen Tastatur (A = C, W = Cis, …)
const COMPUTER = ["KeyA", "KeyW", "KeyS", "KeyE", "KeyD", "KeyF", "KeyT", "KeyG", "KeyY", "KeyH", "KeyU", "KeyJ", "KeyK", "KeyO", "KeyL", "KeyP"];
const perTastatur = new Map();
addEventListener("keydown", (e) => {
  const feld = e.target.matches("input:not([type=checkbox]), select, dialog *");
  if (feld || $("stuecke").open) return;
  if ((e.ctrlKey || e.metaKey) && e.code !== "AltLeft") {
    const z = e.key.toLowerCase();
    if (z === "z") { e.preventDefault(); e.shiftKey ? schritt(vor, rueck) : schritt(rueck, vor); }
    if (z === "y") { e.preventDefault(); schritt(vor, rueck); }
    return;
  }
  const i = COMPUTER.indexOf(e.code);
  if (i >= 0) {
    if (!e.repeat && !perTastatur.has(e.code)) { perTastatur.set(e.code, 60 + i); taste(60 + i, true, e.timeStamp, "tasten"); }
    return;
  }
  const tun = {
    ArrowLeft: () => wandern(-1), ArrowRight: () => wandern(1), ArrowUp: () => versetzen(1), ArrowDown: () => versetzen(-1),
    Delete: notweg, Backspace: notweg, " ": () => (lauf?.art === "aufnahme" ? aufnahmeEnde() : spielen()),
  }[e.key];
  if (!tun || (lauf && e.key !== " ") || (e.key === " " && e.target.matches("button") && !lauf)) return;
  e.preventDefault();
  tun();
});
addEventListener("keyup", (e) => {
  const m = perTastatur.get(e.code);
  if (m) { perTastatur.delete(e.code); taste(m, false, e.timeStamp, "tasten"); }
});
addEventListener("blur", () => { perTastatur.clear(); for (const m of [...gedrueckt.keys()]) taste(m, false, performance.now()); });

// ---------- MIDI und Mikrofon ----------
let midi = null;
async function midiVerbinden() {
  if (!midi) {
    midi = await navigator.requestMIDIAccess();
    midi.onstatechange = () => { midiHoeren(); if ($("quelle").value === "midi" && !lauf) midiMelden(); };
  }
  midiHoeren();
}
function midiHoeren() {
  for (const e of midi.inputs.values()) e.onmidimessage = ({ data, timeStamp }) => {
    if ($("quelle").value !== "midi") return;
    const art = data[0] & 0xf0;
    if (art === 0x90 && data[2] > 0) taste(data[1], true, timeStamp, "midi");
    else if (art === 0x80 || art === 0x90) taste(data[1], false, timeStamp, "midi");
  };
}
function midiMelden() {
  const namen = [...midi.inputs.values()].filter((e) => e.state === "connected").map((e) => e.name);
  hinweis(namen.length ? `Verbunden: ${namen.join(", ")}` : "Kein E-Piano gefunden. Bitte per USB anschließen und einschalten.");
  return namen.length > 0;
}

async function quelleGewaehlt() {
  const q = $("quelle").value;
  localStorage.setItem("noten-quelle", q);
  hinweis();
  if (q === "tasten") return true;
  if (!window.isSecureContext) {
    hinweis(q === "midi" ? "Der Browser gibt das E-Piano nur auf der gesicherten Seite frei. " : "Der Browser gibt das Mikrofon nur auf der gesicherten Seite frei. ");
    if (konfig.https_port) {
      const a = el("a", { textContent: "Gesicherte Seite öffnen", href: `https://${location.hostname}:${konfig.https_port}/${nr ? `#${nr}` : ""}` });
      a.onclick = async (e) => { e.preventDefault(); if (await allesGesichert()) location.href = a.href.split("#")[0] + (nr ? `#${nr}` : ""); };
      $("hinweis").append(a, " (Beim ersten Mal warnt der Browser vor dem Zertifikat: „Erweitert“ → „Weiter“.)");
    }
    return false;
  }
  if (q === "midi") {
    if (!navigator.requestMIDIAccess) { hinweis("Dieser Browser kann kein MIDI (z. B. Safari auf iPad und iPhone). Nimm Chrome oder Edge am Computer oder wähle „Klavier (Mikrofon)“."); return false; }
    try { await midiVerbinden(); } catch { hinweis("Der Zugriff auf das E-Piano wurde nicht erlaubt. Du kannst ihn in den Website-Einstellungen des Browsers freigeben."); return false; }
    return midiMelden();
  }
  hinweis("Mit Mikrofon: bitte einstimmig spielen (immer nur ein Ton), Gerät nah ans Klavier stellen.");
  return true;
}

async function mikrofonStarten(ctx) {
  sitzung("play-and-record");
  const strom = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
  await ctx.audioWorklet.addModule("/static/js/aufnahme-worklet.js");
  const ein = ctx.createMediaStreamSource(strom), knoten = new AudioWorkletNode(ctx, "aufnahme", { numberOfOutputs: 0 });
  const teile = [];
  knoten.port.onmessage = ({ data }) => teile.push(data);
  ein.connect(knoten);
  return {
    stopp() {
      ein.disconnect();
      strom.getTracks().forEach((t) => t.stop());
      sitzung("playback");
      if (!teile.length) return null;
      const erster = teile[0].frame, letzter = teile[teile.length - 1];
      const pcm = new Float32Array(letzter.frame - erster + letzter.daten.length);
      for (const t of teile) pcm.set(t.daten, t.frame - erster);
      return { pcm, beginn: erster / ctx.sampleRate, sr: ctx.sampleRate };
    },
  };
}

function toeneErkennen(pcm, sr, klicks) {
  return new Promise((gut, schlecht) => {
    const w = new Worker("/static/js/mikro-worker.js", { type: "module" });
    w.onmessage = ({ data }) => { w.terminate(); gut(data); };
    w.onerror = (e) => { w.terminate(); schlecht(e); };
    w.postMessage({ pcm, sr, klicks }, [pcm.buffer]);
  });
}

// ---------- Aufnehmen ----------
/** Plant Klicks und Begleitnoten kurz im Voraus ein. ab: Audiozeit, zu der Tick `tick0` erklingt. */
function planer(ctx, ab, tick0, { klicks, noten, mikro, k }) {
  const sek = sekProTick(st), zeit = (t) => ab + (t - tick0) * sek;
  const { klick: raster, laenge, schlag } = takt();
  let naechster = tick0, i = 0;
  const geplant = [];
  const plan = () => {
    const bis = ctx.currentTime + 0.35;
    while (klicks && zeit(naechster) < bis) {
      const imTakt = ((naechster % laenge) + laenge) % laenge;
      klick(zeit(naechster), imTakt === 0 || (schlag === 36 && imTakt === 36), mikro, k.ziel);
      geplant.push(zeit(naechster));
      naechster += raster;
    }
    while (i < noten.length && zeit(noten[i].s) < bis) {
      const n = noten[i++];
      for (const p of n.p) ton(p, Math.max(zeit(n.s), ctx.currentTime), k.ziel)(zeit(n.s + n.d) - 0.03);
    }
  };
  plan();
  const timer = setInterval(plan, 60);
  return { geplant, sek, stopp() { clearInterval(timer); k.stopp(); } };
}

async function aufnehmen() {
  if (lauf) return;
  lauf = { art: "rechnet" };
  const q = $("quelle").value;
  let mikro = null;
  try {
    const ctx = await audio();
    if (!(await quelleGewaehlt())) { lauf = null; bedienung(); return; }
    if (q === "mikro") {
      try { mikro = await mikrofonStarten(ctx); } catch (e) {
        lauf = null; bedienung();
        hinweis(e.name === "NotFoundError" ? "Kein Mikrofon gefunden." : "Das Mikrofon wurde nicht freigegeben. Du kannst es in den Website-Einstellungen des Browsers erlauben.");
        return;
      }
    }
    schreibt = false;
    const L = takt().laenge, start = Math.floor(zeiger.t / L) * L, h = hand();
    zeiger.t = start;
    zeichnen();
    // Beim Aufnehmen einer Hand spielt die andere mit (nicht ins Mikrofon hinein)
    const andere = st.system === "klavier" && h !== "beide" && q !== "mikro" ? st.stimmen[h === "r" ? "l" : "r"].filter((n) => n.s >= start) : [];
    // Ohne Metronom geht es sofort los; zum Mitspielen einer Begleitung braucht es das feste Tempo
    const frei = $("rhythmus").value === "frei" && !andere.length;
    const ab = ctx.currentTime + (frei ? 0 : 0.5);
    const plan = frei ? { geplant: [], sek: sekProTick(st), stopp() {} }
      : planer(ctx, ab, start - L, { klicks: true, noten: andere, mikro: q === "mikro", k: kanal() });
    const null_ = frei ? ab : ab + L * plan.sek;     // Audiozeit von Schlag 1
    const toene = [], an = new Map();
    lauf = {
      art: "aufnahme", frei, mikro, plan, null_, toene, an, start, hand: h, ctx,
      ereignis(m, ist, ms) {
        const t = hoerzeit(ms) - null_;
        if (ist) an.set(m, t);
        else if (an.has(m)) { toene.push({ on: an.get(m), off: t, midi: m }); an.delete(m); }
      },
      wach: await navigator.wakeLock?.request("screen").catch(() => null),
    };
    anzeige();
    bedienung();
  } catch (e) {
    mikro?.stopp();
    lauf = null;
    bedienung();
    hinweis(`Aufnahme ging nicht: ${e.message}`);
  }
}

function anzeige() {
  const z = $("zaehler"), L = takt().laenge, raster = takt().klick;
  z.hidden = false;
  const { frei } = lauf;
  z.querySelector(".punkte").hidden = frei;
  z.querySelector(".punkte").replaceChildren(...Array.from({ length: L / raster }, () => el("i")));
  z.querySelector("em").textContent = "Fertig: Leertaste oder roter Knopf";
  const bild = () => {
    if (lauf?.art !== "aufnahme") { z.hidden = true; return; }
    const t = (lauf.ctx.currentTime - ausgabeVerzug() - lauf.null_) / lauf.plan.sek;
    const imTakt = Math.floor((((t % L) + L) % L) / raster);
    z.classList.toggle("vor", !frei && t < 0);
    const sek = Math.max(0, Math.floor(t * lauf.plan.sek));
    z.querySelector("b").textContent = frei ? `Spiel los! ${Math.floor(sek / 60)}:${String(sek % 60).padStart(2, "0")}` : t < 0 ? "Einzähler" : `Takt ${(lauf.start + t) / L + 1 | 0}`;
    [...z.querySelectorAll("i")].forEach((p, i) => p.classList.toggle("an", t >= -L && i === imTakt));
    if (t * lauf.plan.sek > 600) { aufnahmeEnde(); return; }   // höchstens 10 Minuten
    requestAnimationFrame(bild);
  };
  bild();
}

async function aufnahmeEnde() {
  const a = lauf;
  if (a?.art !== "aufnahme") return;
  const jetzt = hoerzeit(performance.now()) - a.null_;
  for (const [m, t] of a.an) a.toene.push({ on: t, off: jetzt, midi: m });
  a.plan.stopp();
  a.wach?.release();
  lauf = { art: "rechnet" };
  bedienung();
  let roh = a.toene, original = null;
  try {
    if (a.mikro) {
      hinweis("Ich höre mir die Aufnahme genau an …");
      const m = a.mikro.stopp();
      roh = [];
      if (m) {
        original = wavDatei(m.pcm, m.sr);
        const { versatz, noten } = await toeneErkennen(m.pcm, m.sr, a.plan.geplant.map((t) => t - m.beginn));
        // Ohne hörbare Klicks (Kopfhörer) gilt die vom Browser gemeldete Verzögerung
        const v = versatz ?? ausgabeVerzug() + 0.03;
        roh = noten.map((n) => ({ ...n, on: n.on + m.beginn - v - a.null_, off: n.off + m.beginn - v - a.null_ }));
      }
    }
  } catch (e) {
    lauf = null; bedienung();
    hinweis("Die Aufnahme konnte nicht ausgewertet werden.");
    return;
  }
  lauf = null;
  if (!a.frei) roh = roh.filter((n) => n.on > -12 * a.plan.sek);
  if (!roh.length) {
    bedienung();
    hinweis(a.mikro ? "Ich habe keine Töne gehört. Stell das Gerät näher ans Klavier und prüfe das Mikrofon." : "Es wurde nichts gespielt.");
    if (original) aufnahmeKnoepfe(original);
    return;
  }
  letzte = { roh, vorher: kopie(st), start: a.start, hand: a.hand, sek: a.plan.sek, faktor: 1, original };
  if (a.frei !== ($("rhythmus").value === "frei")) letzte.nurMetronom = true;
  uebernehmen();
}

/** Schreibt die letzte Aufnahme mit den aktuellen Einstellungen (kürzeste Note, Triolen) ins Stück. */
function uebernehmen() {
  const { roh, vorher, start, hand: h, sek, faktor, original, nurMetronom } = letzte;
  const frei = $("rhythmus").value === "frei" && !nurMetronom;
  const leer = !vorher.stimmen.r.length && !vorher.stimmen.l.length;
  let passung = 0;
  aendern(() => {
    st.stimmen = kopie(vorher.stimmen);
    const opt = { sek, raster: Number($("raster").value), triolen: $("triolen").checked, takt: st.takt, hand: h };
    let neu;
    if (frei) {
      neu = freiQuantisieren(roh, { ...opt, start: Number($("auftakt").value) * takt().schlag, nahe: leer ? null : vorher.tempo, faktor });
      if (leer) st.tempo = neu.tempo;
    } else {
      neu = quantisieren(roh, opt);
      ({ passung } = neu);
      st.tempo = vorher.tempo;
    }
    // Tiefe Melodie im leeren Blatt: Bassschlüssel statt vieler Hilfslinien
    if (leer && st.system === "violin") {
      const hoehen = neu.r.flatMap((n) => n.p).sort((x, y) => x - y);
      if (hoehen[hoehen.length >> 1] < 57) st.system = "bass";
    }
    const L = takt().laenge;
    const bis = start + Math.ceil(Math.max(...[...neu.r, ...neu.l].map((n) => n.s + n.d)) / L) * L;
    for (const v of h === "beide" ? ["r", "l"] : [h]) {
      st.stimmen[v] = [...leeren(st.stimmen[v], start, bis), ...neu[v].map((n) => ({ ...n, s: n.s + start }))].sort((x, y) => x.s - y.s);
    }
    zeiger = { v: h === "l" ? "l" : "r", t: bis };
  }, { behalteAufnahme: true });
  if (frei) {
    hinweis(`Erkanntes Tempo: ${leer ? st.tempo : `passend zu ${st.tempo}`}. Notenwerte falsch?`,
      ["Doppelt so lang", () => { letzte.faktor = Math.min(4, letzte.faktor * 2); uebernehmen(); }],
      ["Halb so lang", () => { letzte.faktor = Math.max(0.25, letzte.faktor / 2); uebernehmen(); }]);
  } else if (passung > 2 && !nurMetronom) {
    hinweis("Das passt nicht gut zum Metronom.", ["Tempo aus dem Spiel erkennen", () => { $("rhythmus").value = "frei"; uebernehmen(); }]);
  } else hinweis();
  if (original) aufnahmeKnoepfe(original);
}

/** Originalton der letzten Mikrofonaufnahme zum Vergleichen (bleibt nur auf diesem Gerät). */
function aufnahmeKnoepfe(datei) {
  const h = $("hinweis");
  if (h.hidden) { h.hidden = false; h.append("Deine Aufnahme:"); }
  const adresse = URL.createObjectURL(datei), spieler = new Audio(adresse);
  h.append(
    el("button", { textContent: "Original anhören", onclick: () => { if (spieler.paused) { spieler.currentTime = 0; spieler.play(); } else spieler.pause(); } }),
    el("button", { textContent: "Original sichern", onclick: async () => {
      const f = new File([datei], "aufnahme.wav", { type: "audio/wav" });
      if (navigator.canShare?.({ files: [f] })) await navigator.share({ files: [f] }).catch(() => {});
      else el("a", { href: adresse, download: f.name }).click();
    } }),
  );
}

function wavDatei(pcm, sr) {
  const b = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const text = (o, s) => [...s].forEach((z, i) => b.setUint8(o + i, z.charCodeAt(0)));
  text(0, "RIFF"); b.setUint32(4, 36 + pcm.length * 2, true); text(8, "WAVEfmt ");
  b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, sr, true);
  b.setUint32(28, sr * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true);
  text(36, "data"); b.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) b.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return new Blob([b.buffer], { type: "audio/wav" });
}

// ---------- Anhören ----------
async function spielen() {
  if (lauf?.art === "spiel") { lauf.plan.stopp(); spielEnde(); return; }
  if (lauf || !ende(st)) return;
  lauf = { art: "rechnet" };
  const ctx = await audio();
  const ab = zeiger.t < ende(st) ? zeiger.t : 0;
  const noten = stimmenVon(st).flatMap((v) => st.stimmen[v]).filter((n) => n.s >= ab).sort((x, y) => x.s - y.s);
  const t0 = ctx.currentTime + 0.12;
  const plan = planer(ctx, t0, ab, { klicks: false, noten, mikro: false, k: kanal() });
  const dies = lauf = { art: "spiel", plan };
  bedienung();
  for (const m of $("blatt").querySelectorAll(".marke")) m.classList.remove("marke");
  const schluss = ende(st);
  let alt = new Set();
  const bild = () => {
    if (lauf !== dies) return;
    const t = ab + (ctx.currentTime - ausgabeVerzug() - t0) / plan.sek;
    const neu = new Set(satz.segmente.filter((s) => s.s !== null && s.a <= t && t < s.b));
    for (const s of alt) if (!neu.has(s)) s.bild?.forEach((b) => b.classList.remove("klingt"));
    for (const s of neu) if (!alt.has(s)) { s.bild?.forEach((b) => b.classList.add("klingt")); s.bild?.[0]?.scrollIntoView({ block: "nearest" }); }
    alt = neu;
    if (t > schluss + 12) { plan.stopp(); spielEnde(); return; }
    requestAnimationFrame(bild);
  };
  bild();
}
function spielEnde() {
  lauf = null;
  for (const m of $("blatt").querySelectorAll(".klingt")) m.classList.remove("klingt");
  markieren();
  bedienung();
}

// ---------- Stücke ----------
function anzeigen(stueck, id, s) {
  st = stueck; nr = id; stand = s;
  rueck = []; vor = []; letzte = null; offen = false; konflikt = false;
  history.replaceState(null, "", id ? `#${id}` : location.pathname);
  if (st.system !== "klavier") $("hand").value = "r";
  zumEnde();
  status(id ? "Gespeichert" : "");
  zeichnen();
}

async function oeffnen(id) {
  const d = await api(`/api/stuecke/${id}`);
  hinweis();
  anzeigen(d.stueck, d.id, d.stand);
}

async function listeZeigen() {
  if (!(await allesGesichert())) { if (!konflikt) hinweis("Das Stück ist noch nicht gespeichert. Ist der Umbrel erreichbar?"); return; }
  const alle = await api("/api/stuecke").catch(() => null);
  if (!alle) { hinweis("Der Umbrel ist gerade nicht erreichbar."); return; }
  $("liste").replaceChildren(...alle.map((s) => {
    const auf = el("button", { className: "auf", onclick: async () => { $("stuecke").close(); await oeffnen(s.id); } }, s.titel || "Ohne Titel",
      el("small", { textContent: new Date(s.geaendert).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" }) }));
    const kop = el("button", { textContent: "Kopieren", onclick: async () => {
      const d = await api(`/api/stuecke/${s.id}`);
      d.stueck.titel = `${d.stueck.titel || "Ohne Titel"} (Kopie)`.slice(0, 200);
      const n = await api("/api/stuecke", "POST", d.stueck);
      $("stuecke").close();
      await oeffnen(n.id);
    } });
    const weg = el("button", { textContent: "Löschen", onclick: async () => {
      await api(`/api/stuecke/${s.id}`, "DELETE");
      $("stuecke").close();
      if (s.id === nr) anzeigen(neuesStueck(), null, 0);
      hinweis(`„${s.titel || "Ohne Titel"}“ gelöscht.`, ["Zurückholen", async () => { await api(`/api/stuecke/${s.id}/zurueckholen`, "POST"); await oeffnen(s.id); }]);
    } });
    return el("li", {}, auf, kop, weg);
  }));
  $("stuecke").showModal();
}

// ---------- Verdrahtung ----------
$("menue").onclick = listeZeigen;
$("mehr").onclick = () => $("mehr").setAttribute("aria-expanded", String($("regler").classList.toggle("auf")));
$("neu").onclick = () => { $("stuecke").close(); hinweis(); const k = st.komponist; anzeigen({ ...neuesStueck(), komponist: k }, null, 0); $("titel").focus(); };
$("aufnahme").onclick = (e) => { e.currentTarget.blur(); lauf?.art === "aufnahme" ? aufnahmeEnde() : aufnehmen(); };
$("abspielen").onclick = (e) => { e.currentTarget.blur(); spielen(); };
$("zurueck").onclick = () => schritt(rueck, vor);
$("vor").onclick = () => schritt(vor, rueck);
$("schreiben").onclick = () => { schreibt = !schreibt; zuletztGeschrieben = null; bedienung(); };
$("pause").onclick = schreibePause;
$("hoeher").onclick = () => versetzen(1);
$("tiefer").onclick = () => versetzen(-1);
$("weg").onclick = notweg;
$("taktrein").onclick = () => aendern(() => { const t = Math.floor(zeiger.t / takt().laenge); taktEinfuegen(st, t); zeiger.t = t * takt().laenge; });
$("taktweg").onclick = () => aendern(() => { const t = Math.floor(zeiger.t / takt().laenge); taktLoeschen(st, t); zeiger.t = t * takt().laenge; });
$("oktrunter").onclick = () => { tiefste = Math.max(24, tiefste - 12); klaviaturBauen(); };
$("oktrauf").onclick = () => { tiefste = Math.min(84, tiefste + 12); klaviaturBauen(); };
$("quelle").onchange = quelleGewaehlt;
$("hand").onchange = () => { zeiger.v = zeigerStimme(); markieren(); bedienung(); };
$("rhythmus").onchange = () => { localStorage.setItem("noten-rhythmus", $("rhythmus").value); if (letzte) uebernehmen(); bedienung(); };
$("auftakt").onchange = () => { if (letzte) uebernehmen(); };
$("raster").onchange = $("triolen").onchange = () => { localStorage.setItem("noten-raster", $("raster").value); if (letzte) uebernehmen(); };
for (const f of ["titel", "komponist"]) {
  $(f).oninput = () => { st[f] = $(f).value; vormerken(); };
  $(f).onchange = () => zeichnen();
}
$("tempo").onchange = () => {
  const t = Math.round(Number($("tempo").value));
  $("tempo").blur();
  aendern(() => { if (t) st.tempo = Math.max(30, Math.min(240, t)); }, { behalteAufnahme: true });
};
$("takt").onchange = () => aendern(() => { st.takt = $("takt").value; });
$("tonart").onchange = () => aendern(() => { const v = $("tonart").value; st.vorzeichen = v === "auto" ? vorzeichenErkennen(st) : Number(v); }, { behalteAufnahme: true });
$("system").onchange = () => {
  aendern(() => { st.system = $("system").value; });
  if (st.system !== "klavier") { $("hand").value = "r"; if (st.stimmen.l.length) hinweis("Die linke Hand ist jetzt ausgeblendet, bleibt aber gespeichert."); }
  zeichnen();
};
$("drucken").onclick = () => { zeichnen(true); print(); };
addEventListener("beforeprint", () => zeichnen(true));
addEventListener("afterprint", () => zeichnen());
let breiteAlt = innerWidth;
addEventListener("resize", () => { if (innerWidth !== breiteAlt && !matchMedia("print").matches) { breiteAlt = innerWidth; klaviaturBauen(); if (!lauf) zeichnen(); } });

const q0 = localStorage.getItem("noten-quelle");
if (q0) $("quelle").value = q0;
$("rhythmus").value = localStorage.getItem("noten-rhythmus") || "frei";
$("raster").value = localStorage.getItem("noten-raster") || "6";
klaviaturBauen();
konfig = await api("/api/konfig").catch(() => konfig);
const id0 = Number(location.hash.slice(1));
try { if (id0) await oeffnen(id0); else { const l = await api("/api/stuecke"); l.length ? await oeffnen(l[0].id) : anzeigen(neuesStueck(), null, 0); } } catch { anzeigen(neuesStueck(), null, 0); }
document.documentElement.dataset.bereit = "1";
