#!/usr/bin/env python3
"""Erzeugt einen einmaligen Link (15 Minuten) zum Zurücksetzen eines Passworts.
Aufruf auf dem Umbrel:
  TAGESFORM_DB=~/umbrel/app-data/homestats-tagesform/data/db/tagesform.db python3 passwort-link.py [name]"""
import hashlib, os, secrets, sqlite3, sys, time

db = os.environ.get("TAGESFORM_DB") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "tagesform.db")
con = sqlite3.connect(f"file:{db}?mode=rw", uri=True, timeout=10)
users = con.execute("SELECT id,name FROM users ORDER BY id").fetchall()
want = sys.argv[1].lower() if len(sys.argv) > 1 else None
hit = [u for u in users if want is None or u[1].lower() == want]
if len(hit) != 1:
    sys.exit("Bitte genau einen Namen angeben: " + ", ".join(u[1] for u in users))
url = os.environ.get("TAGESFORM_URL", "http://umbrel.local:8747")
code = secrets.token_hex(32)
with con:
    con.execute("INSERT INTO invites VALUES(?,?,?)", (hashlib.sha256(code.encode()).hexdigest(), hit[0][0], int(time.time()) + 900))
print(f"Konto: {hit[0][1]}\nLink (15 Minuten, einmalig):\n{url}/#einladung={code}")
