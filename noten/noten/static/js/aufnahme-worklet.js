// Reicht die Mikrofon-Samples samt Zeitstempel an die Seite weiter.
class Aufnahme extends AudioWorkletProcessor {
  process(ein) {
    const k = ein[0] && ein[0][0];
    if (k) this.port.postMessage({ frame: currentFrame, daten: k.slice() });
    return true;
  }
}
registerProcessor("aufnahme", Aufnahme);
