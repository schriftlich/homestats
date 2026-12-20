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

app = FastAPI(title="Notizen", docs_url=None, redoc_url=None, openapi_url=None)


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
def state():
    s = config.load()
    try:
        config.notes_root()
        fehler = None
    except config.OrtFehler as e:
        fehler = str(e)
    return {"notes_dir": s["notes_dir"], "fehler": fehler, "version": VERSION,
            "inbox": s["inbox"], "journal": s["journal"]}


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
def new_page(title: str = Body(...), parent: str = Body("")):
    return {"path": vault.create(root(), parent, title)}


@app.post("/api/page/rename")
def rename_page(path: str = Body(...), title: str = Body(...)):
    return {"path": vault.rename(root(), path, title)}


@app.post("/api/page/move")
def move_page(path: str = Body(...), parent: str = Body("")):
    return {"path": vault.move(root(), path, parent)}


@app.delete("/api/page")
def delete_page(path: str):
    return {"trash": vault.delete(root(), path)}


@app.get("/api/search")
def search(q: str = ""):
    return {"results": vault.search(root(), q)}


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
    return {"tokens": [{k: t[k] for k in ("id", "name", "created", "last_used")} for t in config.load()["mcp_tokens"]]}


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
    if not token or not config.check_token(token):
        return JSONResponse({"error": "unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})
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


@app.get("/icon.svg")
def icon():
    return FileResponse(BASIS / "static" / "icon.svg", media_type="image/svg+xml")


@app.get("/", response_class=HTMLResponse)
def index():
    f = DIST / "index.html"
    if not f.exists():
        return HTMLResponse("<p>Oberfläche nicht gebaut: <code>cd frontend && npm run build</code></p>", 500)
    return HTMLResponse(f.read_text("utf-8"), headers={"Cache-Control": "no-cache"})
