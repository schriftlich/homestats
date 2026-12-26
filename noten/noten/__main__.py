"""Startet HTTP (für den Umbrel-Proxy) und HTTPS (für Mikrofon und MIDI) nebeneinander."""
import os
import threading

import uvicorn

from . import zertifikat
from .main import app, daten_ordner


def main() -> None:
    cert, key = zertifikat.sicherstellen(daten_ordner(), os.environ.get("NOTEN_HOSTNAME") or "umbrel.local")
    https = uvicorn.Server(uvicorn.Config(
        app, host="0.0.0.0", port=int(os.environ.get("NOTEN_HTTPS_BIND", "8443")),
        ssl_certfile=str(cert), ssl_keyfile=str(key), lifespan="off"))
    # Außerhalb des Haupt-Threads fasst uvicorn die Signale nicht an; beim Stopp endet der Thread mit.
    threading.Thread(target=https.run, daemon=True).start()
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("NOTEN_HTTP_BIND", "8080")))


if __name__ == "__main__":
    main()
