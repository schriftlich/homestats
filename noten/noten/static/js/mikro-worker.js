import { analysieren, klickVersatz } from "./mikro.js";

self.onmessage = ({ data }) => {
  const versatz = klickVersatz(data.pcm, data.sr, data.klicks);
  self.postMessage({ versatz, noten: analysieren(data.pcm, data.sr) });
};
