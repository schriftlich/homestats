# HomeStats – eigene Apps für Umbrel

Dieses Repo ist ein **Umbrel Community App Store** mit acht Apps:

- **Zählerstände** – Zählerstände für Gas, Wasser und Strom erfassen und auswerten: Verbrauch pro Monat, Kosten, Vorjahresvergleich und eine Hochrechnung gegen deine Abschläge (Nachzahlung oder Guthaben).
- **Gemeindeverzeichnis** – Haushalte und Personen der Gemeinde pflegen, Mitgliederliste als PDF. Siehe [Gemeindeverzeichnis](#gemeindeverzeichnis).
- **Bank-Import** – Kontoauszug (CSV) hochladen, Vorschau prüfen, Buchungen direkt in Firefly III oder Sure übernehmen. Siehe [Bank-Import](#bank-import).
- **MP3-Tagger** – MeTube-Downloads sauber taggen und in Navidrome bzw. Audiobookshelf einsortieren. Siehe [MP3-Tagger](#mp3-tagger).
- **Tagesform** – Suunto-Daten (Schlaf, Erholung, Aktivität, Training) für mehrere Personen, mit Zugang für KI-Assistenten per MCP. Siehe [Tagesform](#tagesform).
- **Edelmetall** – Münzen und Barren mit Kaufpreis, Live-Kurs, Wertentwicklung, realistischem Verkaufswert und Steuerfrist. Siehe [Edelmetall](#edelmetall).
- **Notizen** – schlankes Notion mit reinen Markdown-Dateien: Seitenbaum, Editor mit Tabellen und Aufgaben, Links, Suche, KI-Zugang per MCP. Siehe [Notizen](#notizen).
- **Notenblatt** – auf dem Klavier (E-Piano, Mikrofon oder Bildschirmtasten) gespielte Melodien exakt als Noten aufschreiben, bearbeiten und drucken. Siehe [Notenblatt](#notenblatt).

```
umbrel-app-store.yml              Store-ID "homestats"
homestats-zaehler/                Umbrel-Paket Zählerstände (Manifest, Compose, Icon)
app/                              Quellcode Zählerstände (FastAPI, SQLite, Jinja2/HTMX, Chart.js) + Dockerfile
homestats-gemeinde/               Umbrel-Paket Gemeindeverzeichnis
gemeinde/                         Quellcode Gemeindeverzeichnis (FastAPI, SQLite, ReportLab) + Dockerfile
homestats-bankimport/             Umbrel-Paket Bank-Import
bankimport/                       Quellcode Bank-Import (Flask) + Dockerfile
homestats-tagger/                 Umbrel-Paket MP3-Tagger
tagger/                           Quellcode MP3-Tagger (FastAPI, mutagen, Pillow) + Dockerfile
homestats-tagesform/                Umbrel-Paket Tagesform
tagesform/                          Quellcode Tagesform (Go, SQLite) + Dockerfile
homestats-edelmetall/             Umbrel-Paket Edelmetall
edelmetall/                       Quellcode Edelmetall (FastAPI, SQLite, Chart.js) + Dockerfile
homestats-notizen/                Umbrel-Paket Notizen
notizen/                          Quellcode Notizen (FastAPI, Markdown-Dateien, Milkdown-Editor) + Dockerfile
homestats-noten/                  Umbrel-Paket Notenblatt
noten/                            Quellcode Notenblatt (FastAPI, SQLite, abcjs) + Dockerfile
.github/workflows/                CI (Tests) und Releases (Multi-Arch-Images nach ghcr.io)
docker-compose.dev.yml            Zählerstände lokal starten mit Beispieldaten
```

## Lokal testen

Mit Docker:

```sh
docker compose -f docker-compose.dev.yml up --build
```

Dann <http://localhost:8743> öffnen. Ist die Datenbank leer, werden Beispieldaten angelegt (zwei Jahre, inkl. Zählerwechsel beim Wasser). Die Daten liegen in `./data-dev/`; zum Zurücksetzen den Ordner löschen.

Ohne Docker (Python 3.12):

```sh
cd app
pip install -r requirements-dev.txt
python -m pytest -q                                   # Tests
HOMESTATS_DEMO=1 uvicorn homestats.main:app --reload  # http://localhost:8000
```

## Einmalige Einrichtung

1. **Repo öffentlich stellen** (GitHub → Settings → General → Danger Zone → Change visibility). Umbrel lädt den Store ohne Anmeldung, und die nativen arm64-Runner für den Build sind nur für öffentliche Repos kostenlos.
2. **Erstes Release** erstellen – entweder auf GitHub unter **Releases → Draft a new release** (neuer Tag `v0.1.0`, Ziel `main`, Text = Release Notes, **Publish release**) oder per Terminal:
   ```sh
   git tag -a v0.1.0 -m "Erste Version"
   git push origin v0.1.0
   ```
   Die Action „Release“ baut das Image und schreibt Version und Image-Digest nach `main`.
3. **Image öffentlich stellen**: GitHub → dein Profil → Packages → `homestats-zaehler` → Package settings → Change visibility → Public. Das ist nur beim ersten Mal nötig.

Vor dem ersten Release lässt sich die App in Umbrel noch nicht installieren, weil das Image noch nicht existiert.

## In Umbrel einbinden

1. Umbrel öffnen → **App Store** → oben rechts **⋯** → **Community App Stores**.
2. URL eintragen: `https://github.com/schriftlich/homestats` → **Add**.
3. Im Store „HomeStats“ die App **Zählerstände** installieren und öffnen.

Die App ist durch die Umbrel-Anmeldung geschützt und braucht keinen eigenen Login.

## Update-Ablauf

1. Code ändern, committen, nach `main` pushen. Die CI führt die Tests aus.
2. Neue Version taggen – auf GitHub über **Releases → Draft a new release** (der Release-Text wird zu den Release Notes in Umbrel) oder per Terminal, dann ist die Tag-Nachricht der Release-Text, eine Zeile pro Punkt:
   ```sh
   git tag -a v0.2.0 -m "Version 0.2.0" -m "- Neue Funktion X
   - Fehler Y behoben"
   git push origin v0.2.0
   ```
3. Die Action testet, baut für amd64 und arm64, prüft das Multi-Arch-Manifest und committet danach `version` und `image: …@sha256:…` ins Umbrel-Paket auf `main`.
4. In Umbrel erscheint das Update, sobald der Store neu geladen wird.

`version` und `image` in `homestats-zaehler/` **nicht von Hand ändern**. Das macht die Action, damit Umbrel nie ein Update anbietet, dessen Image noch nicht fertig gebaut ist.

## Daten und Backup

- Datenbank auf dem Pi: `~/umbrel/app-data/homestats-zaehler/data/db/homestats.sqlite3`. Sie ist Teil der normalen Umbrel-Backups.
- In der App unter **Daten** gibt es Export und Import: eine ZIP-Datei mit einer CSV pro Tabelle (Semikolon, Dezimalkomma). Der Import ersetzt **alle** Daten.

## So wird gerechnet

- **Verteilung:** Der Verbrauch zwischen zwei Ablesungen wird gleichmäßig auf die Tage verteilt und dann auf Kalendermonate summiert. Monate, die nur teilweise abgedeckt sind, werden als „teilw.“ markiert.
- **Zählerwechsel:** Beim alten Zähler das Ausbaudatum setzen und den Endstand am Ausbautag erfassen. Den neuen Zähler mit Einbaudatum und Anfangsstand anlegen. Verbrauch entsteht nur aus Differenzen innerhalb eines Zählers, deshalb gibt es weder einen Sprung noch negativen Verbrauch.
- **Kosten je Tag:** Grundpreis ÷ Tage des Monats + Verbrauch × Arbeitspreis. Es gilt jeweils der Tarif, der an diesem Tag gültig ist, Preiswechsel werden dadurch anteilig gerechnet. Bei Gas: kWh = m³ × Zustandszahl × Brennwert.
- **Hochrechnung:** Gemessene Tage im Abrechnungszeitraum zählen mit dem echten Verbrauch. Für die übrigen Tage wird der Tagesschnitt desselben Kalendermonats aus den Vorjahren genommen. Ohne Vorjahr gilt der Durchschnitt, bei Gas gewichtet mit einem typischen Heizprofil. Dazu kommt die Summe der Abschläge, auf Wunsch auch nur 11 pro Jahr.
- **Plausibilität:** Die App warnt, wenn ein Stand kleiner ist als der vorige oder der Verbrauch mehr als ±50 % vom Erwartungswert abweicht. Das Speichern wird dabei nicht blockiert.

## Bank-Import

Kontoauszug als CSV hochladen → Vorschau → Buchungen landen direkt in Firefly III oder Sure (über deren REST-Schnittstellen, ohne Data Importer). Das Ziel wird unter **Einstellungen** gewählt.

**Sure:** In Sure unter Einstellungen → API-Schlüssel einen Schlüssel mit Lese- und Schreibrecht erstellen und in Bank-Import eintragen. Da Sure keine IBAN an Konten speichert, wird in Bank-Import pro Sure-Konto die IBAN eingetragen. Doppelte Importe verhindert Sure zusätzlich selbst über die externe ID (`source: bankimport`). Umbuchungen kann die Sure-Schnittstelle nicht direkt anlegen – sie werden als Aus-/Eingang gebucht; Sure erkennt passende Gegenbuchungen auf eigenen Konten in der Regel selbst als Transfer.

- Das eigene Konto wird an der IBAN in der Datei erkannt. Dafür muss das Konto in Firefly als Bestandskonto **mit IBAN** angelegt sein.
- Überweisungen auf andere eigene Konten (ebenfalls mit IBAN in Firefly) werden als Umbuchung angelegt.
- Schon vorhandene Buchungen (gleiches Datum, Betrag und Beschreibung oder gleiche externe ID) und vorgemerkte Umsätze werden übersprungen.
- Verwendungszwecke über 500 Zeichen werden gekürzt, der volle Text steht dann in der Notiz.
- Firefly-Regeln werden beim Import angewendet, jede Buchung bekommt das Schlagwort „Bank-Import“.
- Unterstützt bisher: DKB (neues Banking, CSV-Export). Weitere Banken: neuen Parser in `bankimport/bankimport/banks.py` ergänzen.

**Einrichtung in der App:** Firefly → Profil → Fernzugriff und Token → Persönliche Zugangstoken → neuen Token erstellen. In Bank-Import unter **Einstellungen** einfügen und „Verbindung testen“. Der Token liegt in `~/umbrel/app-data/homestats-bankimport/data/settings/settings.json`.

**Release:** wie oben, aber mit eigenem Tag-Präfix:
```sh
git tag -a bankimport-v0.2.0 -m "Version 0.2.0" -m "- Neue Funktion X"
git push origin bankimport-v0.2.0
```
Beim ersten Release das Package `homestats-bankimport` auf GitHub öffentlich stellen (Profil → Packages → Package settings → Change visibility → Public).

**Lokal testen:**
```sh
cd bankimport
pip install -r requirements-dev.txt
python -m pytest -q
```

## Gemeindeverzeichnis

Haushalte (Familienname, Anschrift, Festnetz) mit den Personen darin (Geburtstag, Handy, E-Mail, Mitglied ja/nein, Kind). Daraus entsteht per Klick die Mitgliederliste als PDF.

- **Einwilligung:** Nur Personen mit gesetztem Haken „Einwilligung liegt vor“ kommen ins PDF. Alle anderen bleiben intern gespeichert und werden unter *Liste* aufgeführt.
- **Austritt, Wegzug, Tod:** Datum bei der Person setzen statt löschen. Sie verschwindet aus Liste und Geburtstagen, die Historie bleibt.
- **Backup:** *Einstellungen → Backup herunterladen* (ZIP mit CSV). Enthält alle persönlichen Daten.
- **Karte:** Haushalte als Stecknadeln (Leaflet, lokal eingebunden; Kartenbilder von OpenStreetMap). Koordinaten werden beim Speichern über OpenStreetMap Nominatim ermittelt – übertragen werden nur Straße, PLZ und Ort, keine Namen. Ungenaue oder nicht gefundene Adressen lassen sich beim Haushalt per Klick/Ziehen korrigieren; von Hand gesetzte Positionen bleiben bis zu einem Umzug erhalten.
- **Erreichbarkeit:** Ist die Anschrift der Gemeinde hinterlegt, zeigt die Karte Zonen für 15 und 30 Minuten Fahrzeit (Auto, Fahrrad oder zu Fuß) samt Zählung der Mitglieder je Zone. Berechnet über den FOSSGIS-Valhalla-Dienst; übertragen wird nur der Standort der Gemeinde, die Zuordnung der Haushalte passiert lokal. Ergebnis wird zwischengespeichert.
- Lokal testen: `cd gemeinde && GEMEINDE_DEMO=1 uvicorn gemeinde.main:app --reload` (legt Beispieldaten an).
- Release: Tag `gemeinde-v1.2.3` (Workflow „Release Gemeindeverzeichnis“).

## MP3-Tagger

Liest den MeTube-Ordner (`Downloads/metube`), schlägt saubere Tags vor und sortiert die Dateien ein:

- **Musik** → `Downloads/music/<Interpret>/<Album>/<Nr - >Titel.mp3` (Navidrome)
- **Hörbücher/Hörspiele** → `Downloads/audiobooks/<Autor>/<Buch {Sprecher}>/<Titel>.mp3` bzw. `<Buch (Hörspiel)>` (Audiobookshelf)
- **Bibliothek**: bereits einsortierte Musik/Hörbücher durchsuchen und albenweise ausbessern (Tags, Cover, Nummern, optional neu einsortieren). Ein Ordner = ein Album.
- Externe Platten sind unter `Extern/<Platte>/…` erreichbar (z. B. `Extern/T5/Musik`); die App bindet dafür `${UMBREL_ROOT}/external` ein.
- Die Zielordner `music` und `audiobooks` lassen sich unter *Einstellungen → Zielordner* ändern (beliebiger Unterordner von Downloads, z. B. `Medien/Hörbücher`). Schon einsortierte Dateien bleiben liegen; Navidrome bzw. Audiobookshelf müssen den neuen Ordner als Bibliothek kennen.
- Alternativ „Hier lassen“: nur Tags und Dateiname, die Datei bleibt im MeTube-Ordner.

So wird erkannt:

- Ein Ordner im Eingang (MeTube-Playlist) = ein Album. Albumname aus dem Ordnernamen ohne „(Official Album Playlist)“ o. Ä.
- Interpret/Titel aus dem YouTube-Titel („Interpret - Titel“, „Titel - Interpret“, „"Titel" from Interpret“, „Serie #3 - Titel“ → Nr. 3). Kanalnamen wie „Audiotree“ oder „NPR Music“ werden nicht zum Interpreten. Zusätze wie „(Official Audio)“, „[Lyric Video]“ fallen weg, GROSSSCHREIBUNG wird normalisiert.
- Hörbuch, wenn lang (≥ 45 Min. und keine YouTube-Kategorie „Music“) oder ≥ 20 Min. mit „Hörbuch/Hörspiel/gelesen von …“. Autor aus „Titel – Autor“ oder „nach Autor“, Sprecher aus „Gelesen von …“ / „… liest“.
- Ein Jahr pro Album (häufigstes), damit Navidrome Alben nicht aufteilt. Cover wird quadratisch zugeschnitten, Videobeschreibung entfernt (Link zum Video bleibt).
- **„sicher“** = Interpret aus dem Titel bestätigt (bzw. Autor bei Hörbüchern gefunden). Nur solche Gruppen übernehmen „Alles Sichere“ und die Automatik.
- Korrekturen werden gelernt: Kanal → Interpret, Buchtitel → Autor (`~/umbrel/app-data/homestats-tagger/data/memory.json`).
- **Verlauf → Rückgängig** stellt alte Tags (Sicherung unter `data/undo/`) und den alten Ort wieder her.
- **Automatik** (Einstellungen, standardmäßig aus): prüft alle X Minuten, übernimmt nur sichere Gruppen, deren Ordner seit 10 Minuten unverändert ist.

Die App hängt `~/umbrel/data/storage/downloads` als `/downloads` ein (wie MeTube, Navidrome, Audiobookshelf) und läuft als UID 1000.

- Lokal testen: `cd tagger && pip install -r requirements-dev.txt && python -m pytest -q` – die Erkennung wird gegen 236 echte MeTube-Titel geprüft (`tests/corpus.json`).
- Lokal starten: `TAGGER_DOWNLOADS=/pfad/zu/downloads TAGGER_DATA_DIR=./data-dev uvicorn tagger.main:app --reload`
- Release: `tagger/VERSION` erhöhen, `tagger/CHANGES.md` anpassen, nach main pushen (Workflow „Release MP3-Tagger“ legt das Tag an). Alternativ Tag `tagger-v1.2.3` pushen. Beim ersten Release das Package `homestats-tagger` auf GitHub öffentlich stellen.

## Tagesform

Eigenes Dashboard für Suunto-Uhren, die mit der Suunto-App synchronisieren: `Uhr → Suunto-App → Suunto-Cloud → suuntool → SQLite → Dashboard / MCP`.

- **Anmeldung:** Anders als die übrigen Apps läuft Tagesform ohne Umbrel-Anmeldung, aber mit eigenen Konten. So braucht ein Familienmitglied kein Umbrel-Passwort. Das erste Konto wird mit dem App-Passwort angelegt, das Umbrel anzeigt; weitere Personen über *Einstellungen → Familie*.
- **Trennung:** Jede Person verbindet ihr eigenes Suunto-Konto und sieht nur eigene Daten. Wer den Umbrel verwaltet, kann technisch an die Datenbank gelangen.
- **MCP:** *Einstellungen → Neues Token*. Adresse `http://umbrel.local:8747/mcp`, Header `Authorization: Bearer …`, nur lesend. Im LAN unverschlüsselt, von außen nur über VPN/Tailscale.
- **Passwort vergessen:** `tagesform/passwort-link.py` auf dem Umbrel ausführen.
- **Daten:** `~/umbrel/app-data/homestats-tagesform/data/db/`
- Release: `tagesform/VERSION` erhöhen, `tagesform/CHANGES.md` mit den Neuerungen füllen und nach `main` pushen. Der Workflow „Release Tagesform“ legt das Tag `tagesform-v<VERSION>` selbst an, baut das Image und aktualisiert das Umbrel-Paket. Ein von Hand gepushtes Tag `tagesform-v1.2.3` funktioniert weiterhin.

**Auswertung:**
- Schlaf = Tief + Leicht + REM, ohne Wachzeit, gezählt am Aufwachtag; Nickerchen getrennt.
- Uhr abgelegt: ≥ 4 h ohne Schritte bei ≤ 6 bpm Pulsspanne und ohne erkannten Schlaf → ausgeschlossen. Das ist eine Heuristik.
- Tag vollständig ab 10 h Tragezeit. Lücken bleiben leer.
- Erholung: erster belastbarer Wert bis 2 h nach dem Aufwachen; Einzelmessungen zählen nicht.
- HRV/Schlafpuls: 7 Tage gegen die eigenen 60 Tage davor; erst ab 3 bzw. 14 Nächten.
- Belastung (TSS) erst nach 42 Tagen Vorlauf; nur aufgezeichnete Trainings.
- Schlafeffizienz = Schlaf ÷ Zeit im Bett.
- Aufstehziel (Einstellungen → Schlaf): Etappe = übliche Aufwachzeit der letzten 7 Nächte (Median) minus 15 min, auf 5 min abgerundet; ab 3 Nächten. Weniger als 15 min vor dem Ziel gilt das Ziel selbst. „Licht aus“ = Etappe − Schlafdauer − 20 min, auf 15 min abgerundet.
- Schlaf und Befinden: Morgen-Check „fit“ nach Nächten ab Schlafziel − 15 min gegen kürzere; krank/Schmerzen zählen nicht; ab je 10 Tagen.
- Späte Trainings: späteste Trainingsstartzeit ab 19 Uhr gegen frühere Trainingstage (Ruhetage zählen nicht); Einschlafzeit, Schlafeffizienz, HRV; ab je 6 Abenden. Nicht für unter 18.
- Wochenend-Verschiebung: Median der Aufwachzeit Sa/So gegen Mo–Fr, 28 Tage, ab 2 bzw. 4 Nächten.
- Abruf gestört: ab 3 Fehlversuchen in Folge und über 24 h ohne Erfolg; Hinweis im Dashboard und per MCP (`abruf_gestoert`).

**Abruf:**
Stündlich mit 4 Tagen Überlappung, täglich 45 Tage (verspätete Uhrdaten), beim ersten Mal 365 Tage. Fehler: Backoff bis 24 h,
ein fehlgeschlagener Abruf wird nie teilweise übernommen. GPS wird nicht gespeichert. Das Suunto-Passwort wird nicht gespeichert.
`suuntool` ist inoffiziell und kann ausfallen oder gegen Suuntos Bedingungen verstoßen.

## Edelmetall

Bestand an Gold-, Silber-, Platin- und Palladiummünzen bzw. -barren mit Kaufpreis, aktuellem Wert und Gewinn.

- **Kurse:** gold-api.com (kostenlos, ohne Schlüssel), EUR direkt oder per EZB-Wechselkurs (Frankfurter). Abruf beim Öffnen, wenn der letzte Kurs älter als 15 Minuten ist (einstellbar), zusätzlich alle 6 Stunden im Hintergrund. Fällt die API aus, gilt der letzte gespeicherte Kurs; unter ⚙︎ lässt sich ein Kurs von Hand eintragen.
- **Wert:** Feingewicht × Spotkurs. Der „realistische Verkaufswert“ zieht einen Händlerabschlag je Metall ab (Standard Gold 2 %, Silber 10 %, Platin 6 %, Palladium 8 %).
- **Wertentwicklung:** aus den gespeicherten Kursen und dem Bestand am jeweiligen Tag. Ab 2019 sind Monatsmittel eingebaut (`edelmetall/edelmetall/data/historie.csv`: Weltbank „Pink Sheet“ in USD, umgerechnet mit EZB-Monatsmitteln), danach zählen die live abgerufenen Kurse. Palladium hat keine Historie und zählt bis zum ersten Live-Kurs mit dem Kaufpreis.
- **Historie erneuern** (optional, z. B. einmal im Jahr): `cd edelmetall && pip install openpyxl httpx && python tools/historie_aktualisieren.py <URL der CMO-Historical-Data-Monthly.xlsx>` – die aktuelle Datei verlinkt <https://www.worldbank.org/commodities>. Danach VERSION erhöhen und pushen.
- **Steuerfrei ab:** Kaufdatum + 1 Jahr + 1 Tag (§ 23 EStG). Orientierung, keine Steuerberatung.
- **Daten:** `~/umbrel/app-data/homestats-edelmetall/data/db/edelmetall.db`, CSV-Export/-Import unter ⚙︎.
- Lokal testen: `cd edelmetall && pip install -r requirements-dev.txt && python -m pytest -q`
- Lokal starten: `DB_PATH=./data-dev/edelmetall.db uvicorn edelmetall.main:app --reload`
- Release: `edelmetall/VERSION` erhöhen, `edelmetall/CHANGES.md` füllen, nach `main` pushen (wie bei Tagesform). Beim ersten Release das Package `homestats-edelmetall` auf GitHub öffentlich stellen.

## Notizen

Schlankes Notion auf dem Umbrel: Seiten mit Unterseiten, Editor mit Tabellen, Aufgabenlisten und Bildern, Links zwischen Seiten. Gespeichert wird **nur** als normale Markdown-Dateien, ohne Datenbank.

- **Ordner:** Standard ist `Home/Documents/Notizen`, in der Dateien-App also *Home → Documents → Notizen*. Unter *Einstellungen → Notizen-Ordner* lässt sich jeder Ordner in Home oder auf einer externen Platte wählen (`Extern/T5/Notizen`). Beim Wechsel: **Nur umschalten** (alte Dateien bleiben liegen) oder **Notizen mitnehmen** (alles wird in den neuen, leeren Ordner verschoben). Die Einstellung liegt in `~/umbrel/app-data/homestats-notizen/data/settings/settings.json`.
- **Aufbau:** Eine Seite ist eine `.md`-Datei, der Titel ist der Dateiname. Unterseiten von `Projekte.md` liegen im Ordner `Projekte/`. Bilder landen in `_anhänge/`. Gelöschte Seiten wandern nach `.papierkorb/<Datum>/`.
- **Links** sind normale relative Markdown-Links (`[Haus](Projekte/Haus.md)`), damit auch Obsidian & Co. sie verstehen. Im Editor `[[` tippen oder `/` → *Link zu Seite*. Beim Umbenennen und Verschieben passt die App alle Links an. Unter jeder Seite steht, welche Seiten hierher verlinken.
- **Aufgaben:** `- [ ] Text`, Fälligkeit mit `📅 2026-12-24` oder `@2026-12-24` am Ende. *Aufgaben* in der Seitenleiste sammelt alle offenen Aufgaben (überfällig, heute, demnächst, ohne Datum).
- **Tagesnotiz:** *Heute* legt `Journal/<Jahr>/<Datum>.md` an.
- **Änderungen von außen:** Wird eine Datei woanders geändert (Dateien-App, KI, zweites Gerät), lädt die App sie beim Zurückkehren neu. Kollidiert das mit eigenen ungespeicherten Änderungen, fragt sie nach, statt zu überschreiben.
- **Personen:** Unter *Einstellungen → Personen* bekommt jede Person (z. B. Familie) einen eigenen Notizen-Ordner (Standard `Home/Documents/Notizen-<Name>`), eigene Eingangsseite, Tagesnotizen, Favoriten und eigene KI-Zugänge. Auf jedem Gerät fragt die App einmal „Wer schreibt hier?“, wechseln geht über den Namen oben in der Seitenleiste. Jede Person hat ein eigenes Passwort; eine geschützte Person kann nur sie selbst umbenennen, entfernen oder ihr Passwort ändern. Ein KI-Token sieht immer nur die Notizen seiner Person. Den Ordner kann man in der Umbrel-Dateien-App mit dem passenden Umbrel-Benutzer teilen.
- **Anmeldung:** Wie Tagesform läuft Notizen ohne Umbrel-Anmeldung (`PROXY_AUTH_ADD: "false"`), denn deren Umweg über Port 2000 lässt auf iPhone/iPad die Safari-Leiste in der Home-Bildschirm-App stehen. Stattdessen eigene Anmeldung: Beim ersten Mal mit dem **Standardpasswort**, das Umbrel für Notizen anzeigt (Rechtsklick auf das App-Symbol), danach legt jede Person ihr eigenes Passwort fest (mind. 4 Zeichen). Das Standardpasswort öffnet jede Person auch bei vergessenem Passwort. Mit *Auf diesem Gerät merken* wechselt man dort ohne Passwort zu dieser Person (*Abmelden* vergisst es wieder). Das Geräte-Cookie ist signiert; ein neues Passwort meldet alle anderen Geräte ab. Nach 5 Fehlversuchen wird die Wartezeit schrittweise länger (bis 1 Stunde).
- **Rechte:** Die App läuft als root (wie der MP3-Tagger), damit sie auch auf externen Platten schreiben kann. Neue Dateien bekommen den Besitzer des Ordners darüber.

**KI-Zugang (MCP):** *Einstellungen → KI-Zugang → Neuer Zugang* erzeugt einen Token. Adresse `http://umbrel.local:8749/mcp`, Header `Authorization: Bearer …`. Dort gilt nur der Token. Im LAN unverschlüsselt, von außen nur über VPN/Tailscale. Werkzeuge:

| Werkzeug | Zweck |
| --- | --- |
| `ueberblick` | Seitenbaum, Eingangsseite, Schreibregeln – zuerst aufrufen |
| `suchen`, `seite_lesen` | Volltextsuche, Seite mit Unterseiten und Rückverweisen |
| `aufgaben` | Offene Aufgaben, mit `faellig_bis` = heute als Tagesübersicht |
| `notiz_erfassen` | Schnellnotiz mit Uhrzeit an die Eingangsseite (`Eingang.md`) |
| `tagesnotiz` | Tagesnotiz lesen oder ergänzen |
| `seite_anlegen`, `an_seite_anhaengen`, `seite_schreiben` | Seiten anlegen und ändern |
| `aufgabe_abhaken`, `seite_verschieben`, `seite_umbenennen`, `seite_loeschen` | Einsortieren und Aufräumen |

- Lokal testen: `cd notizen && pip install -r requirements-dev.txt && python -m pytest -q`
- Lokal starten: `cd notizen/frontend && npm ci && npm run build`, dann in `notizen/`: `NOTIZEN_DATA_DIR=./data-dev NOTIZEN_HOME=./data-dev/home NOTIZEN_EXTERNAL=./data-dev/extern uvicorn notizen.main:app --reload` (Editor-Entwicklung mit Hot Reload: zusätzlich `npm run dev -- --port 5173` im Ordner `frontend`).
- Release: `notizen/VERSION` erhöhen, `notizen/CHANGES.md` füllen, nach `main` pushen (wie bei Tagesform). Beim ersten Release das Package `homestats-notizen` auf GitHub öffentlich stellen.

## Notenblatt

Eigene Melodien einspielen und als Notenblatt ausdrucken.

- **Aufnehmen:** Takt einstellen, *Aufnehmen* drücken, spielen, *Fertig*. Bei *Rhythmus: Frei spielen* erkennt die App das Tempo aus dem Spiel und folgt leichten Schwankungen; die erste Note liegt auf dem unter *Erste Note auf Schlag* gewählten Schlag (Auftakt). Doppelt und halb so schnell sind am Klang nicht unterscheidbar, dafür gibt es danach *Doppelt/Halb so lang*. Mit *Nach Metronom* gibt es einen Takt Einzähler und das eingestellte Tempo gilt fest; ebenso, wenn beim Aufnehmen die andere Hand mitspielt. Die Noten stehen dann ab dem angezeigten Takt im Blatt. Wer eine Stelle neu einspielen will, tippt vorher auf eine Note in diesem Takt.
- **Instrument:**
  - *E-Piano (USB/MIDI)*: am genauesten, auch Akkorde und beide Hände. Braucht Chrome oder Edge an Computer oder Android; Safari kann kein MIDI.
  - *Klavier (Mikrofon)*: für echte Klaviere, **einstimmig**. Der Metronomklick liegt bei 7,5 kHz über dem ausgewerteten Bereich und dient zugleich zum Messen der Verzögerung, darf also laut mitlaufen. Nach der Aufnahme lässt sich der Originalton anhören und als WAV sichern (er wird nicht auf dem Umbrel gespeichert).
  - *Tasten am Bildschirm* oder Computertastatur (A = c¹, W = cis¹, S = d¹ …).
- **Genauigkeit:** *Kürzeste Note* und *Triolen* legen das Raster fest und lassen sich auch direkt nach der Aufnahme noch umstellen; die Aufnahme wird dann neu ausgewertet. Kurzes Absetzen vor dem nächsten Ton gilt nicht als Pause.
- **Schreiben:** *✎ Schreiben*, Notenwert wählen, Taste drücken. Ohne *Schreiben* ändert der Notenwert-Knopf die angetippte Note, ↑/↓ die Tonhöhe.
- **Klavier (beide Hände):** Hände nacheinander aufnehmen (die andere spielt mit) oder zusammen (getrennt beim c¹). Je Hand gibt es eine Stimme: gleichzeitig beginnende Töne werden ein Akkord mit gemeinsamer Länge.
- **HTTPS:** Browser geben Mikrofon und MIDI nur auf HTTPS-Seiten frei. Die App bringt dafür einen eigenen Port mit selbst signiertem Zertifikat mit (`https://umbrel.local:8751`), die Browser-Warnung bestätigt man einmal.
- **Anmeldung:** keine. Wer im Heimnetz ist, kann die Stücke lesen und ändern. Port 8751 nicht ins Internet freigeben.
- **Daten:** `~/umbrel/app-data/homestats-noten/data/db/noten.db`. Gelöschte Stücke werden nach 30 Tagen endgültig entfernt.
- Lokal testen: `cd noten && pip install -r requirements-dev.txt && python -m pytest -q && node --test tests/kern.test.mjs`
- Lokal starten: `NOTEN_DATA_DIR=./data-dev NOTEN_HTTPS_PORT=8443 python -m noten` (auf `localhost` gehen Mikrofon und MIDI auch ohne HTTPS)
- Release: `noten/VERSION` erhöhen, `noten/CHANGES.md` füllen, nach `main` pushen (wie bei Tagesform). Beim ersten Release das Package `homestats-noten` auf GitHub öffentlich stellen.
