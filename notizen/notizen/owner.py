"""Besitzer neuer Dateien an den Ordner darüber anpassen (wie im MP3-Tagger).

Die App läuft als root, damit sie auch auf externen Platten mit anderem
Besitzer schreiben kann. Damit die Dateien-App, Samba & Co. weiter damit
arbeiten können, bekommt alles Neue den Besitzer des Ordners darüber.
"""
from __future__ import annotations

import os
from pathlib import Path


def fix_owner(p: Path) -> None:
    if os.geteuid() != 0:
        return
    try:
        st = p.parent.stat()
        os.chown(p, st.st_uid, st.st_gid)
    except OSError:
        pass


def make_dirs(d: Path) -> None:
    missing = []
    while not d.exists():
        missing.append(d)
        d = d.parent
    for m in reversed(missing):
        m.mkdir(exist_ok=True)
        fix_owner(m)
