from __future__ import annotations

import os
from datetime import date
from pathlib import Path

from fastapi import Body, FastAPI, File, Form, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import config, mcp, vault

BASIS = Path(__file__).parent
DIST = BASIS / "static" / "dist"
VERSION = os.environ.get("NOTIZEN_VERSION", "dev")

if os.environ.get("NOTIZEN_EIGENE_ANMELDUNG") == "1" and len(config.setup_code()) < 12:
    # Ohne Umbrel-Anmeldung nie ungeschützt starten
    raise SystemExit("SETUP_CODE fehlt oder ist kürzer als 12 Zeichen")

app = FastAPI(title="Notizen", docs_url=None, redoc_url=None, openapi_url=None)

PERSON_COOKIE = "notizen_person"
MERK_COOKIE = "notizen_gemerkt"  # Personen, die auf diesem Gerät ohne Passwort gewählt werden dürfen
EWIG = 10 * 365 * 24 * 3600


class PersonMiddleware:
    """Merkt sich pro Anfrage, welche Person (signiertes Cookie des Geräts) gerade arbeitet."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        pid = None
        for k, v in scope.get("headers", []):
            if k == b"cookie" and pid is None:
                for part in v.decode("latin-1").split(";"):
                    name, _, val = part.strip().partition("=")
                    if name == PERSON_COOKIE and pid is None:
                        pid = config.person_from_cookie(val.strip().strip('"'))  # erstes gültiges zählt
        token = config.set_person(pid)
        try:
            await self.app(scope, receive, send)
        finally:
            config.reset_person(token)


app.add_middleware(PersonMiddleware)


# --- Fehler ----------------------------------------------------------------

@app.exception_handler(vault.Konflikt)
async def _konflikt(request: Request, e: vault.Konflikt):
    return JSONResponse({"detail": str(e), "content": e.content, "mtime": str(e.mtime)}, status_code=409)


@app.exception_handler(vault.NichtGefunden)
async def _fehlt(request: Request, e: vault.NichtGefunden):
    return JSONResponse({"detail": str(e)}, status_code=404)


@app.exception_handler(vault.Fehler)
async def _fehler(request: Request, e: vault.Fehler):
    return JSONResponse({"detail": str(e)}, status_code=400)


@app.exception_handler(config.KeinePerson)
async def _keine_person(request: Request, e: config.KeinePerson):
    return JSONResponse({"detail": str(e), "waehlen": True}, status_code=401)


@app.exception_handler(config.Verboten)
async def _verboten(request: Request, e: config.Verboten):
    return JSONResponse({"detail": str(e)}, status_code=403)


@app.exception_handler(config.OrtFehler)
async def _ort(request: Request, e: config.OrtFehler):
    return JSONResponse({"detail": str(e), "ort": True}, status_code=503)


def root() -> Path:
    return config.notes_root()


# --- Seiten ------------------------------------------------------------------

@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/api/state")
def state(request: Request):
    leute = config.personen()
    gemerkt = config.remembered(request.cookies.get(MERK_COOKIE))
    kurz = [{"id": p["id"], "name": p["name"], "geschuetzt": p["geschuetzt"], "gemerkt": p["id"] in gemerkt}
            for p in leute]
    try:
        s = config.load()
    except config.KeinePerson:
        return {"waehlen": True, "personen": kurz, "version": VERSION, "strikt": config.strict()}
    try:
        config.notes_root()
        fehler = None
    except config.OrtFehler as e:
        fehler = str(e)
    today = vault.journal_rel(s["journal"], date.today())
    return {"notes_dir": s["notes_dir"], "fehler": fehler, "version": VERSION,
            "inbox": s["inbox"], "journal": s["journal"], "today": today, "favorites": s["favorites"],
            "person": s["person"], "personen": kurz, "waehlen": False,
            "abmelden": config.needs_choice(), "strikt": config.strict(),
            "passwort_noetig": config.strict() and not any(p["geschuetzt"] for p in kurz if p["id"] == s["person"]["id"])}


# --- Personen ------------------------------------------------------------------

@app.get("/api/personen")
def personen_liste():
    return {"personen": config.personen(), "aktuell": config.load()["person"]["id"]}


@app.post("/api/personen")
def person_neu(name: str = Body(...), notes_dir: str | None = Body(None), passwort: str = Body("")):
    me = config.current()["id"]
    neu = config.add_person(name, notes_dir or None, passwort)
    # Wer bisher allein war, hatte kein Cookie: jetzt braucht dieses Gerät eins.
    resp = _anmelden(config.session_value(me))
    resp.body = resp.render(neu)
    resp.headers["content-length"] = str(len(resp.body))
    return resp


@app.post("/api/person/waehlen")
def person_waehlen(request: Request, id: str = Body(...), passwort: str = Body(""), merken: bool = Body(False)):
    gemerkt = config.remembered(request.cookies.get(MERK_COOKIE))
    if not passwort and id in gemerkt:
        value = gemerkt[id]  # auf diesem Gerät gemerkt: ohne Passwort
    else:
        value = config.login(id, passwort)
    resp = _anmelden(value)
    if merken:
        gemerkt[id] = value
        _merken(resp, gemerkt)
    return resp


def _anmelden(value: str) -> JSONResponse:
    resp = JSONResponse({"ok": True})
    resp.set_cookie(PERSON_COOKIE, value, max_age=EWIG, httponly=True, samesite="lax")
    return resp


def _merken(resp: Response, gemerkt: dict[str, str]) -> None:
    if gemerkt:
        resp.set_cookie(MERK_COOKIE, "-".join(gemerkt.values()), max_age=EWIG, httponly=True, samesite="lax")
    else:
        resp.delete_cookie(MERK_COOKIE)


@app.post("/api/person/abmelden")
def person_abmelden(request: Request):
    """Abmelden heißt auch: auf diesem Gerät vergessen."""
    gemerkt = config.remembered(request.cookies.get(MERK_COOKIE))
    try:
        gemerkt.pop(config.current()["id"], None)
    except config.KeinePerson:
        pass
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(PERSON_COOKIE)
    _merken(resp, gemerkt)
    return resp


@app.post("/api/person/passwort")
def person_passwort(request: Request, id: str = Body(...), neu: str = Body(""), alt: str = Body("")):
    gemerkt = config.remembered(request.cookies.get(MERK_COOKIE))
    value = config.set_password(id, neu, alt)
    resp = _anmelden(value or config.session_value(config.current()["id"]))
    if value and id in gemerkt:  # neues Passwort: hier weiter gemerkt
        gemerkt[id] = value
        _merken(resp, gemerkt)
    return resp


@app.post("/api/person/umbenennen")
def person_umbenennen(id: str = Body(...), name: str = Body(...)):
    config.rename_person(id, name)
    return {"ok": True}


@app.delete("/api/personen/{pid}")
def person_loeschen(pid: str):
    config.delete_person(pid)
    return {"ok": True}


@app.get("/api/tree")
def tree():
    return {"tree": vault.tree(root())}


@app.get("/api/pages")
def pages():
    return {"pages": [{"path": p, "title": vault.title_of(p)} for p in vault.all_pages(root())]}


@app.get("/api/page")
def get_page(path: str):
    r = root()
    page = vault.read(r, path)
    page["backlinks"] = vault.backlinks(r, page["path"])
    page["mtime"] = str(page["mtime"])  # ns passen nicht in JS-Zahlen
    return page


@app.get("/api/page/meta")
def page_meta(path: str):
    p = vault.page_path(root(), path)
    if not p.is_file():
        raise vault.NichtGefunden("Die Seite gibt es nicht (mehr).")
    return {"mtime": str(vault.mtime_of(p))}


@app.put("/api/page")
def put_page(path: str = Body(...), content: str = Body(...), base_mtime: str | None = Body(None)):
    base = int(base_mtime) if base_mtime not in (None, "") else None
    return {"mtime": str(vault.write(root(), path, content, base))}


@app.post("/api/page")
def new_page(title: str = Body(...), parent: str = Body(""), template: str | None = Body(None)):
    return {"path": vault.create(root(), parent, title, template=template or None)}


def _moved_favorites(old: str, new: str) -> None:
    favs = config.load()["favorites"]
    old_dir, new_dir = old[:-3], new[:-3]
    changed = [new if f == old else (new_dir + f[len(old_dir):] if f.startswith(old_dir + "/") else f) for f in favs]
    if changed != favs:
        config.update(favorites=changed)


@app.post("/api/page/rename")
def rename_page(path: str = Body(...), title: str = Body(...)):
    new = vault.rename(root(), path, title)
    _moved_favorites(vault.clean_rel(path), new)
    return {"path": new}


@app.post("/api/page/move")
def move_page(path: str = Body(...), parent: str = Body("")):
    new = vault.move(root(), path, parent)
    _moved_favorites(vault.clean_rel(path), new)
    return {"path": new}


@app.delete("/api/page")
def delete_page(path: str):
    return {"trash": vault.delete(root(), path)}


@app.get("/api/search")
def search(q: str = "", tag: str | None = None):
    return {"results": vault.search(root(), q, tag=tag)}


@app.get("/api/resolve")
def resolve(target: str, src: str = ""):
    path = vault.resolve_wiki(root(), src, target)
    return {"path": path, "page": bool(path and path.endswith(".md"))}


@app.get("/api/shortlink")
def shortlink(path: str):
    return {"name": vault.short_link(root(), path)}


@app.get("/api/table")
def table(path: str = ""):
    return vault.table(root(), path)


@app.get("/api/tags")
def tags():
    return {"tags": vault.all_tags(root())}


@app.get("/api/properties")
def properties():
    return {"values": vault.property_values(root())}


@app.get("/api/templates")
def templates():
    return {"templates": vault.templates(root())}


@app.get("/api/history")
def history(path: str):
    return {"items": vault.history(root(), path)}


@app.get("/api/history/item")
def history_item(path: str, id: str):
    return {"content": vault.history_read(root(), path, id)}


@app.post("/api/history/restore")
def history_restore(path: str = Body(...), id: str = Body(...)):
    return {"mtime": str(vault.history_restore(root(), path, id))}


@app.get("/api/trash")
def trash():
    return {"items": vault.trash_list(root())}


@app.post("/api/trash/restore")
def trash_restore(id: str = Body(..., embed=True)):
    return {"path": vault.trash_restore(root(), id)}


@app.post("/api/trash/purge")
def trash_purge(id: str | None = Body(None, embed=True)):
    vault.trash_purge(root(), id)
    return {"ok": True}


@app.post("/api/capture")
def capture(text: str = Body(..., embed=True)):
    if not text.strip():
        raise vault.Fehler("Die Notiz ist leer.")
    return {"path": mcp.capture(root(), text)}


@app.post("/api/favorites")
def favorites(path: str = Body(...), on: bool = Body(True)):
    favs = [f for f in config.load()["favorites"] if f != path]
    if on:
        favs.append(vault.clean_rel(path))
    config.update(favorites=favs)
    return {"favorites": favs}


@app.get("/api/tasks")
def tasks(bis: str | None = None):
    day = date.fromisoformat(bis) if bis else None
    return {"tasks": vault.tasks(root(), offen=True, bis=day), "heute": date.today().isoformat()}


@app.post("/api/task")
def set_task(path: str = Body(...), line: int = Body(...), text: str = Body(...), done: bool = Body(True)):
    vault.set_task(root(), path, line, done, text)
    return {"ok": True}


@app.post("/api/journal")
def journal(day: str | None = Body(None, embed=True)):
    d = date.fromisoformat(day) if day else date.today()
    return {"path": vault.ensure_journal(root(), config.load()["journal"], d)}


@app.post("/api/upload")
async def upload(page: str = Form(...), file: UploadFile = File(...)):
    data = await file.read(vault.MAX_ASSET + 1)
    return {"href": vault.save_asset(root(), page, file.filename or "datei", data)}


@app.get("/files/{path:path}")
def files(path: str):
    return FileResponse(vault.file_path(root(), path), headers={"Cache-Control": "private, max-age=300",
                                                                "Content-Security-Policy": "sandbox"})


# --- Einstellungen -----------------------------------------------------------

@app.get("/api/folders")
def folders(path: str = ""):
    return {"path": path.strip("/"), "folders": config.list_folders(path)}


@app.post("/api/settings")
def settings(notes_dir: str | None = Body(None), mode: str = Body("switch"),
             inbox: str | None = Body(None), journal: str | None = Body(None)):
    s = config.load()
    changes = {}
    if inbox is not None:
        changes["inbox"] = vault.clean_title(inbox)
    if journal is not None:
        changes["journal"] = vault.clean_rel(journal) or "Journal"
    moved = 0
    if notes_dir is not None:
        new = config.normalize(notes_dir)
        if new != s["notes_dir"]:
            config.check_separate(new, s["person"]["id"])
            new_path = config.ensure(new)
            if mode == "move":
                old_path = config.notes_root()
                moved = vault.migrate(old_path, new_path)
            changes["notes_dir"] = new
            vault.invalidate()
    config.update(**changes)
    return {"ok": True, "moved": moved, "notes_dir": config.load()["notes_dir"]}


@app.get("/api/tokens")
def tokens():
    return {"tokens": [{k: t[k] for k in ("id", "name", "created", "last_used")} for t in config.tokens()]}


@app.post("/api/tokens")
def new_token(name: str = Body("", embed=True)):
    return {"token": config.new_token(name)}


@app.delete("/api/tokens/{token_id}")
def delete_token(token_id: str):
    config.delete_token(token_id)
    return {"ok": True}


# --- MCP ---------------------------------------------------------------------

@app.api_route("/mcp", methods=["GET", "POST", "DELETE"])
async def mcp_endpoint(request: Request):
    if request.headers.get("origin"):  # Browser haben hier nichts zu suchen (DNS-Rebinding)
        return JSONResponse({"error": "Browserzugriff nicht erlaubt"}, status_code=403)
    auth = request.headers.get("authorization", "")
    token = auth[7:] if auth.lower().startswith("bearer ") else ""
    info = config.check_token(token) if token else None
    if not info or not config.person_known(info.get("person")):
        return JSONResponse({"error": "unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})
    config.set_person(info["person"])  # die KI arbeitet nur im Ordner ihrer Person
    if request.method != "POST":
        return Response(status_code=405, headers={"Allow": "POST"})
    body = await request.body()
    if len(body) > 2 * 1024 * 1024:
        return JSONResponse({"error": "zu groß"}, status_code=413)
    try:
        import json
        msg = json.loads(body)
    except ValueError:
        msg = None
    if not isinstance(msg, dict):
        return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
                            status_code=400)
    from starlette.concurrency import run_in_threadpool
    out = await run_in_threadpool(mcp.handle, msg, VERSION)
    if out is None:
        return Response(status_code=202)
    return JSONResponse(out)


# --- Oberfläche --------------------------------------------------------------

if (DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.get("/manifest.webmanifest")
def manifest():
    return FileResponse(DIST / "manifest.webmanifest", media_type="application/manifest+json")


@app.get("/apple-touch-icon.png")
@app.get("/apple-touch-icon-precomposed.png")
def apple_touch_icon():
    return FileResponse(DIST / "icon-180.png", media_type="image/png")


@app.get("/favicon.ico")
def favicon():
    return FileResponse(DIST / "icon-32.png", media_type="image/png")


@app.get("/icon-{size}.png")
def icon_png(size: int):
    if size not in (32, 180, 192, 512):
        raise vault.NichtGefunden("Kein solches Symbol.")
    return FileResponse(DIST / f"icon-{size}.png", media_type="image/png")


@app.get("/icon.svg")
def icon():
    return FileResponse(BASIS / "static" / "icon.svg", media_type="image/svg+xml")


@app.get("/", response_class=HTMLResponse)
def index():
    f = DIST / "index.html"
    if not f.exists():
        return HTMLResponse("<p>Oberfläche nicht gebaut: <code>cd frontend && npm run build</code></p>", 500)
    return HTMLResponse(f.read_text("utf-8"), headers={"Cache-Control": "no-cache"})
