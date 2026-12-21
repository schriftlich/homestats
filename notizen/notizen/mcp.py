"""MCP-Schnittstelle (Streamable HTTP, JSON-Antworten, ohne Sitzungen).

Damit können KI-Assistenten Notizen lesen, anlegen, einsortieren und
Aufgaben auswerten. Zugang nur mit Token (Einstellungen → KI-Zugang).
"""
from __future__ import annotations

import json
from datetime import date, datetime
from pathlib import Path

from . import config, vault

PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]


def _tool(name, desc, props=None, required=None, read_only=False, destructive=False):
    schema = {"type": "object", "additionalProperties": False, "properties": props or {}}
    if required:
        schema["required"] = required
    return {"name": name, "description": desc, "inputSchema": schema,
            "annotations": {"readOnlyHint": read_only, "destructiveHint": destructive,
                            "idempotentHint": read_only, "openWorldHint": False}}


PFAD = {"type": "string", "description": "Pfad der Seite relativ zum Notizen-Ordner, z. B. „Projekte/Haus.md“"}
UNTER = {"type": "string", "description": "Übergeordnete Seite (z. B. „Projekte.md“) oder Ordner; leer = oberste Ebene"}
DATUM = {"type": "string", "description": "Datum im Format JJJJ-MM-TT; leer = heute"}

TOOLS = [
    _tool("ueberblick",
          "Überblick: Seitenbaum, Eingangsseite, Tagesnotiz-Ordner und Schreibregeln (Aufgaben, Fälligkeit, Links). "
          "Immer zuerst aufrufen, bevor du Notizen anlegst oder einsortierst.", read_only=True),
    _tool("suchen",
          "Seiten finden: Volltext (alle Wörter müssen vorkommen), nach Tag und/oder nach Eigenschaften "
          "(z. B. eigenschaften = {\"status\": \"offen\"}). Mindestens eins davon angeben.",
          {"suche": {"type": "string"}, "tag": {"type": "string"},
           "eigenschaften": {"type": "object", "additionalProperties": {"type": "string"},
                             "description": "Eigenschaft → Wert; leerer Wert = Eigenschaft vorhanden"}},
          read_only=True),
    _tool("tags", "Alle Tags mit Anzahl der Seiten.", read_only=True),
    _tool("seite_lesen", "Inhalt einer Seite als Markdown, dazu Unterseiten und Seiten, die hierher verlinken.",
          {"pfad": PFAD}, ["pfad"], read_only=True),
    _tool("aufgaben",
          "Aufgaben (Markdown-Checkboxen) aus allen Seiten. Für eine Tagesübersicht faellig_bis = heute setzen: "
          "dann kommen überfällige und heute fällige Aufgaben. Ohne faellig_bis alle offenen Aufgaben.",
          {"faellig_bis": DATUM | {"description": "Nur Aufgaben mit Fälligkeit bis zu diesem Datum (JJJJ-MM-TT)"},
           "seite": PFAD | {"description": "Nur Aufgaben dieser Seite"},
           "erledigte": {"type": "boolean", "default": False, "description": "Auch erledigte Aufgaben zeigen"}},
          read_only=True),
    _tool("notiz_erfassen",
          "Schnelle Notiz (z. B. Sprachnotiz) mit Uhrzeit an die Eingangsseite anhängen. Nur verwenden, wenn unklar "
          "ist, wohin die Notiz gehört; sonst mit an_seite_anhaengen direkt an die passende Seite.",
          {"text": {"type": "string", "description": "Markdown"}}, ["text"]),
    _tool("tagesnotiz",
          "Tagesnotiz eines Tages lesen (wird bei Bedarf angelegt). Mit text wird der Text angehängt.",
          {"datum": DATUM, "text": {"type": "string", "description": "Optional: Markdown zum Anhängen"}}),
    _tool("seite_anlegen", "Neue Seite anlegen. Gibt den tatsächlichen Pfad zurück (bei Namensgleichheit mit „ 2“).",
          {"titel": {"type": "string"}, "unter": UNTER, "inhalt": {"type": "string", "description": "Markdown"}},
          ["titel"]),
    _tool("an_seite_anhaengen", "Markdown am Ende einer Seite anhängen. Fehlt die Seite, wird sie angelegt.",
          {"pfad": PFAD, "text": {"type": "string"}}, ["pfad", "text"]),
    _tool("seite_schreiben",
          "Gesamten Inhalt einer bestehenden Seite ersetzen. Vorher seite_lesen aufrufen und den Inhalt vollständig "
          "übernehmen, was erhalten bleiben soll.",
          {"pfad": PFAD, "inhalt": {"type": "string"}}, ["pfad", "inhalt"], destructive=True),
    _tool("aufgabe_abhaken", "Aufgabe als erledigt oder wieder offen markieren (Zeile und Text aus „aufgaben“).",
          {"pfad": PFAD, "zeile": {"type": "integer", "minimum": 1}, "text": {"type": "string"},
           "erledigt": {"type": "boolean", "default": True}}, ["pfad", "zeile", "text"]),
    _tool("seite_verschieben", "Seite samt Unterseiten unter eine andere Seite verschieben. Links werden angepasst.",
          {"pfad": PFAD, "unter": UNTER}, ["pfad", "unter"]),
    _tool("seite_umbenennen", "Seite umbenennen. Links werden angepasst.",
          {"pfad": PFAD, "titel": {"type": "string"}}, ["pfad", "titel"]),
    _tool("seite_loeschen", "Seite samt Unterseiten in den Papierkorb verschieben (wiederherstellbar über die Dateien-App).",
          {"pfad": PFAD}, ["pfad"], destructive=True),
]



WOCHENANSICHT = (
    "Seiten mit „ansicht: woche“ im Kopf zeigt die App grafisch als Wochenplan (Reiter Plan/Text). "
    "Kopf: ansicht: woche; bereiche: [Name Farbe, …] (Farben: blau grün violett orange türkis rosa gelb braun rot grau; "
    "Farbe weglassen = automatisch); optional soll: [Name 36-40, …] (Wochenstunden, für die Stundenbilanz). "
    "Wochenraster = Tabelle mit erster Spalte „Zeit“ und je einer Spalte pro Tag (Mo … So). "
    "Zeit als „08:00–12:00“ (Ende weglassen = bis zur nächsten Zeile). Zelle = „Bereich“ oder „Bereich: Titel“ "
    "(z. B. „Familie: Andacht“); leere Zelle = frei. Gleicher Text in direkt aufeinanderfolgenden Zeilen "
    "wird ein durchgehender Block. Zeilen dürfen sich zeitlich überschneiden, aber pro Tag nur eine Zelle belegen. "
    "Kette = Tabelle „| Tag | Blöcke |“, Blöcke durch Komma getrennt, freier Tag = „—“. "
    "Blöcke-Liste = Tabelle mit erster Spalte „Block“ und Spalte „Bereich“ (färbt die Ketten-Kärtchen). "
    "Überschriften und Text dazwischen sind erlaubt. Die Tabellen nicht in Code-Blöcke setzen."
)

def _tree_text(nodes, depth=0) -> list[str]:
    out = []
    for n in nodes:
        label = n["page"] or (n["dir"] + "/")
        out.append("  " * depth + "- " + label)
        out += _tree_text(n["children"], depth + 1)
    return out


def _day(s: str | None) -> date:
    if not s:
        return date.today()
    try:
        return date.fromisoformat(s)
    except ValueError:
        raise vault.Fehler("Datum bitte als JJJJ-MM-TT angeben.")


def _subpages(root: Path, rel: str) -> list[str]:
    d = root / rel[:-3]
    if not d.is_dir():
        return []
    return [f"{rel[:-3]}/{n}" for n in sorted(p.name for p in d.iterdir() if p.name.endswith(".md"))]


def capture(root: Path, text: str) -> str:
    """Schnellnotiz mit Zeitstempel an die Eingangsseite hängen."""
    inbox = config.load()["inbox"] + ".md"
    stamp = datetime.now().strftime("%d.%m.%Y %H:%M")
    vault.ensure_page(root, inbox)
    vault.append(root, inbox, f"### {stamp}\n\n{text.strip()}\n")
    return inbox


def call(name: str, args: dict) -> dict:
    root = config.notes_root()
    s = config.load()
    inbox = s["inbox"] + ".md"
    if name == "ueberblick":
        pages = vault.all_pages(root)
        return {
            "heute": date.today().isoformat(),
            "person": s["person"]["name"],
            "seiten_anzahl": len(pages),
            "eingang": inbox,
            "tagesnotizen": vault.journal_rel(s["journal"], date.today()),
            "regeln": {
                "aufgabe": "- [ ] Text  (erledigt: - [x])",
                "faelligkeit": "📅 JJJJ-MM-TT am Ende der Aufgabe",
                "link": "[[Seitenname]] oder [Titel](relativer/Pfad.md); beide funktionieren",
                "unterseiten": "Unterseiten von „A.md“ liegen im Ordner „A/“",
                "eigenschaften": "Optional als YAML-Frontmatter am Seitenanfang (---\\nstatus: offen\\n---), wie in Obsidian. "
                                 "Beim Ändern einer Seite den Kopf vollständig erhalten.",
                "wochenansicht": WOCHENANSICHT,
            },
            "seitenbaum": "\n".join(_tree_text(vault.tree(root))),
            "tags": [t["tag"] for t in vault.all_tags(root)[:40]],
            "vorlagen": [t["path"] for t in vault.templates(root)],
        }
    if name == "suchen":
        if not (args.get("suche") or args.get("tag") or args.get("eigenschaften")):
            raise vault.Fehler("Bitte suche, tag oder eigenschaften angeben.")
        return {"treffer": vault.search(root, args.get("suche") or "", limit=50, tag=args.get("tag"),
                                        props=args.get("eigenschaften"))}
    if name == "tags":
        return {"tags": vault.all_tags(root)}
    if name == "seite_lesen":
        p = vault.read(root, args["pfad"])
        props, _body = vault.split_frontmatter(p["content"])
        return {"pfad": p["path"], "eigenschaften": props, "inhalt": p["content"], "unterseiten": _subpages(root, p["path"]),
                "verlinkt_von": [b["path"] for b in vault.backlinks(root, p["path"])]}
    if name == "aufgaben":
        bis = _day(args["faellig_bis"]) if args.get("faellig_bis") else None
        items = vault.tasks(root, offen=not args.get("erledigte"), bis=bis, seite=args.get("seite") or None)
        heute = date.today().isoformat()
        for t in items:
            t["ueberfaellig"] = bool(t["due"] and t["due"] < heute and not t["done"])
        return {"heute": heute, "aufgaben": items[:300], "anzahl": len(items)}
    if name == "notiz_erfassen":
        return {"pfad": capture(root, args["text"]), "ok": True}
    if name == "tagesnotiz":
        rel = vault.ensure_journal(root, s["journal"], _day(args.get("datum")))
        if args.get("text"):
            vault.append(root, rel, args["text"])
        return {"pfad": rel, "inhalt": vault.read(root, rel)["content"]}
    if name == "seite_anlegen":
        rel = vault.create(root, args.get("unter") or "", args["titel"], args.get("inhalt") or "")
        return {"pfad": rel}
    if name == "an_seite_anhaengen":
        rel = vault.ensure_page(root, args["pfad"])
        vault.append(root, rel, args["text"])
        return {"pfad": rel, "ok": True}
    if name == "seite_schreiben":
        rel = vault.clean_rel(args["pfad"])
        vault.read(root, rel)  # muss existieren
        vault.write(root, rel, args["inhalt"], snapshot="always")
        return {"pfad": rel, "ok": True}
    if name == "aufgabe_abhaken":
        vault.set_task(root, args["pfad"], int(args["zeile"]), bool(args.get("erledigt", True)), args["text"])
        return {"ok": True}
    if name == "seite_verschieben":
        return {"pfad": vault.move(root, args["pfad"], args.get("unter") or "")}
    if name == "seite_umbenennen":
        return {"pfad": vault.rename(root, args["pfad"], args["titel"])}
    if name == "seite_loeschen":
        return {"papierkorb": vault.delete(root, args["pfad"])}
    raise KeyError(name)


def handle(msg: dict, version: str) -> dict | None:
    """Eine JSON-RPC-Nachricht beantworten (None bei Benachrichtigungen)."""
    mid = msg.get("id")
    method = msg.get("method")
    if mid is None:
        return None

    def ok(result):
        return {"jsonrpc": "2.0", "id": mid, "result": result}

    def err(code, message):
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": message}}

    params = msg.get("params") or {}
    if method == "initialize":
        wanted = params.get("protocolVersion")
        v = wanted if wanted in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0]
        return ok({"protocolVersion": v, "capabilities": {"tools": {}},
                   "serverInfo": {"name": "notizen", "version": version},
                   "instructions": "Notizen als Markdown-Seiten. Zuerst „ueberblick“ aufrufen."})
    if method == "ping":
        return ok({})
    if method == "tools/list":
        return ok({"tools": TOOLS})
    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        if name not in {t["name"] for t in TOOLS}:
            return err(-32602, f"Unbekanntes Werkzeug: {name}")
        try:
            result = call(name, args)
        except (vault.Fehler, config.OrtFehler) as e:
            return ok({"content": [{"type": "text", "text": str(e)}], "isError": True})
        except KeyError as e:
            return ok({"content": [{"type": "text", "text": f"Parameter fehlt: {e}"}], "isError": True})
        text = json.dumps(result, ensure_ascii=False, indent=1)
        return ok({"content": [{"type": "text", "text": text}], "structuredContent": result})
    return err(-32601, "Method not found")
