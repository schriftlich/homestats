from __future__ import annotations

import logging
import os
import re
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from urllib.parse import urlencode

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from . import __version__, library as lib
from .guess import HOERBUCH, MUSIK, Group

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("tagger")
BASE = Path(__file__).parent
# Starlette nimmt standardmäßig höchstens 1000 Formularfelder an. Eine Gruppe hat 4 Felder pro Datei –
# eine komplette Edition mit 1700+ Dateien sprengt das sonst.
MAX_FORM_FIELDS = 200_000
worker: lib.AutoWorker | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global worker
    if os.environ.get("TAGGER_NO_WORKER") != "1":
        worker = lib.AutoWorker()
        worker.start()
    yield
    if worker:
        worker.stop.set()


app = FastAPI(title="MP3-Tagger", lifespan=lifespan, docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")
templates = Jinja2Templates(directory=BASE / "templates")


def dtime(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%d.%m.%Y %H:%M")


def duration(sec: float) -> str:
    sec = int(sec or 0)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


templates.env.filters.update(dtime=dtime, duration=duration)
# Prüfsumme der statischen Dateien an die Adresse hängen: nach einem Update lädt der Browser
# garantiert das neue CSS statt einer zwischengespeicherten alten Fassung.
def _asset_version() -> str:
    import hashlib
    h = hashlib.sha1()
    for f in sorted((BASE / "static").iterdir()):
        if f.is_file():
            h.update(f.read_bytes())
    return h.hexdigest()[:10]


templates.env.globals.update(version=__version__, HOERBUCH=HOERBUCH, MUSIK=MUSIK, asset_v=_asset_version())


@app.middleware("http")
async def same_origin_posts(request: Request, call_next):
    """Einfacher CSRF-Schutz: schreibende Requests nur von der eigenen Seite."""
    if request.method == "POST":
        site = request.headers.get("sec-fetch-site")
        if site and site not in ("same-origin", "none"):
            return Response("Ungültige Herkunft der Anfrage.", status_code=403)
    return await call_next(request)


def redirect(path: str, **params) -> RedirectResponse:
    q = urlencode({k: v for k, v in params.items() if v not in (None, "")})
    return RedirectResponse(f"{path}?{q}" if q else path, status_code=303)


def render(request: Request, name: str, **ctx) -> HTMLResponse:
    try:   # Zähler am „Eingang“ in der Navigation
        box = ctx.get("box") or lib.load_inbox()
        nav_open = len(box.groups)
    except Exception:
        nav_open = 0
    return templates.TemplateResponse(request, name, {"msg": request.query_params.get("msg"),
                                                      "err": request.query_params.get("err"),
                                                      "nav_open": nav_open, **ctx})


def find_group(box: lib.Inbox, gid: str) -> Group:
    g = next((g for g in box.groups if g.id == gid), None)
    if not g:
        raise HTTPException(404, "Diese Gruppe gibt es nicht mehr – vermutlich schon übernommen.")
    return g


def clean(v) -> str:
    return " ".join(str(v or "").split())


def plan_from_form(g: Group, form, settings: lib.Settings, library: bool = False) -> lib.Plan:
    kind = form.get("kind") if form.get("kind") in (MUSIK, HOERBUCH) else g.kind
    albumartist = clean(form.get("albumartist"))
    # Albuminterpret oben geändert: Titel, die noch den alten Albuminterpreten (oder den erkannten
    # Vorschlag) tragen, bekommen den neuen. Abweichende Einzel-Interpreten bleiben, wie sie sind.
    prev = clean(form.get("albumartist_prev"))
    follow = set()
    if albumartist and prev and albumartist != prev:
        follow = {prev.casefold(), clean(g.albumartist).casefold()} - {""}
    items = []
    for t in g.tracks:
        if not form.get(f"on-{t.id}"):
            continue
        raw = clean(form.get(f"track-{t.id}"))
        items.append(lib.Item(
            track_id=t.id,
            title=clean(form.get(f"title-{t.id}")) or g.proposals[t.id].title,
            artist="" if clean(form.get(f"artist-{t.id}")).casefold() in follow
            else clean(form.get(f"artist-{t.id}")),
            track=int(raw) if raw.isdigit() and 0 < int(raw) < 1000 else None,
        ))
    return lib.Plan(
        group_id=g.id, kind=kind, album=clean(form.get("album")), albumartist=albumartist,
        year=clean(form.get("year"))[:4], genre=clean(form.get("genre")), narrator=clean(form.get("narrator")),
        move=form.get("target", "keep" if library else "move") == "move", items=items,
        keep_name=library and form.get("target", "keep") != "move",
    )


# --- Seiten ------------------------------------------------------------------

@app.get("/healthz")
def healthz():
    return JSONResponse({"ok": True, "version": __version__})


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    box = lib.load_inbox()
    sure = [g for g in box.groups if g.sure]
    return render(request, "index.html", box=box, sure=sure,
                  n_files=sum(len(g.tracks) for g in box.groups),
                  inbox_ok=lib.inbox().is_dir(), settings=lib.load_settings())


@app.get("/gruppe/{gid}", response_class=HTMLResponse)
def group_page(request: Request, gid: str):
    box = lib.load_inbox()
    g = find_group(box, gid)
    settings = lib.load_settings()
    plan = lib.plan_from_group(g, settings)
    return render(request, "group.html", g=g, plan=plan, box=box, settings=settings,
                  items_by_id={i.track_id: i for i in plan.items}, **inbox_ctx(g, settings),
                  targets=lib.preview_targets(plan, box.files, settings), selected={t.id for t in g.tracks})


def inbox_cover_key(g: Group) -> str:
    return "eingang-" + g.id


def inbox_ctx(g: Group, settings: lib.Settings) -> dict:
    return {"library": False, "post_url": f"/gruppe/{g.id}", "back_url": "/", "back_label": "Eingang",
            "folder_images": inbox_folder_images(g),
            **cover_ctx(inbox_cover_key(g), f"/cover/{g.tracks[0].id}?sq={1 if settings.square_cover else 0}")}


def inbox_folder_images(g: Group) -> dict:
    if not g.folder:
        return {}
    d = lib.inbox() / g.folder
    try:
        return {p.name: p for p in sorted(d.iterdir())
                if p.is_file() and p.suffix.lower() in lib.IMAGE_EXT and not p.name.startswith(".")}
    except OSError:
        return {}


@app.post("/gruppe/{gid}", response_class=HTMLResponse)
async def group_post(request: Request, gid: str):
    form = await request.form(max_fields=MAX_FORM_FIELDS)
    box = lib.load_inbox()
    g = find_group(box, gid)
    settings = lib.load_settings()
    action = form.get("action", "preview")

    if action == "ignore":
        lib.set_ignored([t.relpath for t in g.tracks], True)
        return redirect("/", msg=f"„{g.album or g.folder}“ wird ab jetzt ausgeblendet.")
    if action in ("as-musik", "as-hoerbuch"):
        lib.set_kind(g.id, MUSIK if action == "as-musik" else HOERBUCH)
        return redirect(f"/gruppe/{gid}")

    pending = lib.pending_cover_path(inbox_cover_key(g))
    err, cover_results, cover_errors = await cover_actions(form, action, pending, inbox_folder_images(g))
    plan = plan_from_form(g, form, settings)
    if pending.is_file():
        plan.cover = pending.read_bytes()
    if action == "apply" and not err:
        try:
            entry = lib.apply(plan, box.files, settings)
        except lib.ApplyError as e:
            err = str(e)
        else:
            lib.remember(g, plan)
            n = len(entry["items"])
            if n:
                pending.unlink(missing_ok=True)
            text = f"{n} Datei(en) übernommen: {entry['label']}"
            if entry["errors"] and not n:
                err = "Nichts übernommen, die Dateien sind unverändert. " + "; ".join(entry["errors"])
            elif entry["errors"]:
                return redirect("/verlauf", err=text + " – Probleme: " + "; ".join(entry["errors"]))
            else:
                return redirect("/", msg=text)
    return render(request, "group.html", g=g, plan=plan, box=box, settings=settings,
                  items_by_id={i.track_id: i for i in plan.items}, err=err, **inbox_ctx(g, settings),
                  cover_q=clean(form.get("cover_q")), cover_results=cover_results, cover_errors=cover_errors,
                  targets=lib.preview_targets(plan, box.files, settings), selected={i.track_id for i in plan.items})


@app.post("/alle")
def apply_all(request: Request):
    box = lib.load_inbox()
    settings = lib.load_settings()
    n, errors = 0, []
    for g in box.groups:
        if not g.sure:
            continue
        try:
            entry = lib.apply(lib.plan_from_group(g, settings), box.files, settings)
            n += len(entry["items"])
            errors += entry["errors"]
        except lib.ApplyError as e:
            errors.append(f"{g.album}: {e}")
    if errors:
        target = "/verlauf" if n else "/"
        return redirect(target, err=f"{n} Datei(en) übernommen, Probleme: " + "; ".join(errors[:5]))
    return redirect("/", msg=f"{n} Datei(en) übernommen.")


@app.get("/cover/{tid}")
def cover(tid: str, sq: int = 1):
    box_files = {i.track.id: i for i in lib.scan(min_age=0)}
    info = box_files.get(tid)
    data = lib.cover_bytes(info.path, square=bool(sq)) if info else None
    if not data:
        return Response(status_code=404)
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "max-age=3600"})


@app.get("/verlauf", response_class=HTMLResponse)
def history_page(request: Request):
    return render(request, "history.html", entries=lib.history())


@app.post("/verlauf/{entry_id}/rueckgaengig")
def history_undo(entry_id: str):
    try:
        errors = lib.undo(entry_id)
    except lib.ApplyError as e:
        return redirect("/verlauf", err=str(e))
    if errors:
        return redirect("/verlauf", err="Teilweise rückgängig gemacht: " + "; ".join(errors))
    return redirect("/verlauf", msg="Rückgängig gemacht – Dateien und Tags sind wieder wie vorher.")


@app.get("/einstellungen", response_class=HTMLResponse)
def settings_page(request: Request):
    return render(request, "settings.html", **settings_ctx())


def folder_info(p: Path) -> dict:
    return {"path": lib._rel(p), "exists": p.is_dir(), "writable": p.is_dir() and os.access(p, os.W_OK)}


def folder_choices() -> list[str]:
    """Vorschläge für die Zielordner: vorhandene Ordner in Downloads (zwei Ebenen, ohne Eingang)."""
    dl, box = lib.downloads(), lib.inbox()
    out = []
    try:
        for d in sorted(dl.iterdir()):
            if not d.is_dir() or d.name.startswith(".") or d == box:
                continue
            out.append(d.name)
            out += [f"{d.name}/{e.name}" for e in sorted(d.iterdir())
                    if e.is_dir() and not e.name.startswith(".") and e != box and not box.is_relative_to(e)][:20]
    except OSError:
        pass
    # externe Platten: Extern/<Platte> und Extern/<Platte>/<Ordner>
    try:
        for disk in sorted(lib.external().iterdir()):
            if not disk.is_dir() or disk.name.startswith("."):
                continue
            out += [f"{lib.EXTERN}/{disk.name}/{e.name}" for e in sorted(disk.iterdir())
                    if e.is_dir() and not e.name.startswith(".")][:30]
    except OSError:
        pass
    return out[:300]


def settings_ctx(settings: lib.Settings | None = None, **extra) -> dict:
    s = settings or lib.load_settings()
    folders = {"inbox": folder_info(lib.inbox()), "music": folder_info(lib.abs_path(s.music_dir)),
               "audiobooks": folder_info(lib.abs_path(s.audiobooks_dir))}
    return {"settings": s, "folders": folders, "choices": folder_choices(), "box": lib.load_inbox(),
            "worker": worker, **extra}


@app.post("/einstellungen")
async def settings_post(request: Request):
    form = await request.form()
    s = lib.load_settings()
    s.move = form.get("move") == "1"
    s.square_cover = form.get("square_cover") == "1"
    s.strip_description = form.get("strip_description") == "1"
    s.auto = form.get("auto") == "1"
    try:
        s.auto_minutes = max(5, min(1440, int(form.get("auto_minutes") or 15)))
    except ValueError:
        pass
    errors = {}
    for field, label in (("music_dir", "Musik"), ("audiobooks_dir", "Hörbücher")):
        if field not in form:
            continue   # Feld nicht mitgeschickt: bisherigen Ordner behalten
        value = form.get(field)
        try:
            setattr(s, field, lib.clean_folder(value))
        except ValueError as e:
            errors[field] = f"{label}: {e}"
            setattr(s, field, clean(value))
    m, a = s.music_dir, s.audiobooks_dir
    if not errors and (m == a or a.startswith(m + "/") or m.startswith(a + "/")):
        errors["audiobooks_dir"] = ("Hörbücher: Musik und Hörbücher brauchen getrennte Ordner, die nicht "
                                    "ineinander liegen – sonst tauchen Hörbücher in Navidrome auf.")
    if errors:
        # nichts speichern, Formular mit den Eingaben und Fehlern erneut zeigen
        return render(request, "settings.html", **settings_ctx(s, folder_errors=errors,
                                                                err="Nicht gespeichert: " + " ".join(errors.values())))
    lib.save_settings(s)
    if worker and s.auto:
        worker.last_run = None   # gleich beim nächsten Durchlauf prüfen
    return redirect("/einstellungen", msg="Gespeichert.")


@app.post("/einstellungen/einblenden")
async def unignore(request: Request):
    form = await request.form()
    lib.set_ignored(form.getlist("path"), False)
    return redirect("/einstellungen", msg="Wieder im Eingang.")


@app.post("/einstellungen/vergessen")
def forget():
    _, ignored = lib.load_memory()
    lib.save_memory(lib.Memory(), ignored)
    return redirect("/einstellungen", msg="Gelernte Zuordnungen gelöscht.")


# --- Cover setzen (Eingang und Bibliothek) ----------------------------------------

async def cover_actions(form, action: str, pending: Path, folder_imgs: dict) -> tuple[str | None, list | None, list]:
    """Coversuche, Treffer übernehmen, Upload, Bild aus dem Ordner, verwerfen.

    Das neue Cover wird als JPEG in `pending` vorgemerkt und erst beim Übernehmen geschrieben.
    Rückgabe: (Fehler, Suchtreffer oder None, Fehler je Suchdienst)."""
    results, errors = None, []

    def keep(data: bytes) -> None:
        pending.parent.mkdir(parents=True, exist_ok=True)
        pending.write_bytes(data)

    try:
        upload = form.get("cover")
        if action == "cover-search":
            results, errors = lib.search_covers(clean(form.get("cover_q")),
                                                clean(form.get("albumartist")), clean(form.get("album")))
        elif action.startswith("web-cover:"):
            keep(lib.download_cover(action.split(":", 1)[1]))
        elif action == "drop-cover":
            pending.unlink(missing_ok=True)
        elif action.startswith("folder-cover:"):
            img = folder_imgs.get(action.split(":", 1)[1])
            if img:
                keep(lib.cover_from_upload(img.read_bytes()))
        elif upload is not None and getattr(upload, "filename", ""):
            data = await upload.read()
            if data:
                keep(lib.cover_from_upload(data))
    except lib.ApplyError as e:
        return str(e), results, errors
    return None, results, errors


def cover_ctx(key: str, fallback: str) -> dict:
    p = lib.pending_cover_path(key)
    if p.is_file():
        return {"pending_cover": True, "cover_url": f"/bibliothek/neues-cover/{key}?t={int(p.stat().st_mtime)}"}
    return {"pending_cover": False, "cover_url": fallback}


# --- Bibliothek ------------------------------------------------------------------

KINDS = {"musik": MUSIK, "hoerbuch": HOERBUCH}
PAGE_SIZE = 60


def kind_or_404(art: str) -> str:
    if art not in KINDS:
        raise HTTPException(404, "Unbekannte Bibliothek.")
    return KINDS[art]


@app.get("/bibliothek", response_class=HTMLResponse)
def library_page(request: Request, art: str = "musik", q: str = "", nur: str = "", seite: int = 1):
    kind = kind_or_404(art)
    settings = lib.load_settings()
    root = lib.target_root(kind, settings)
    albums = lib.library_albums(kind, settings)
    found = [a for a in albums if a.matches(q)]
    counts = {k: sum(1 for a in found if k in a.problems) for k in lib.PROBLEMS}
    if nur in lib.PROBLEMS:
        found = [a for a in found if nur in a.problems]
    pages = max(1, -(-len(found) // PAGE_SIZE))
    seite = min(max(1, seite), pages)
    return render(request, "library.html", art=art, kind=kind, q=q, nur=nur, seite=seite, pages=pages,
                  albums=found[(seite - 1) * PAGE_SIZE: seite * PAGE_SIZE], n_found=len(found),
                  n_albums=len(albums), n_files=sum(len(a.files) for a in albums), counts=counts,
                  problems=lib.PROBLEMS, root=lib._rel(root), root_ok=root.is_dir(),
                  root_setting=settings.audiobooks_dir if kind == HOERBUCH else settings.music_dir)


@app.get("/bibliothek/cover/{tid}")
def library_cover(tid: str):
    info = lib.file_by_id(tid)
    data = lib.cover_bytes(info.path, square=False) if info else None
    if not data:
        return Response(status_code=404)
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "max-age=600"})


@app.get("/bibliothek/neues-cover/{aid}")
def pending_cover(aid: str):
    if not re.fullmatch(r"[\w-]{1,80}", aid):
        return Response(status_code=404)
    p = lib.pending_cover_path(aid)
    if not p.is_file():
        return Response(status_code=404)
    return Response(p.read_bytes(), media_type="image/jpeg", headers={"Cache-Control": "no-store"})


def album_or_404(kind: str, aid: str) -> lib.LibAlbum:
    a = lib.find_album(kind, aid)
    if not a:
        raise HTTPException(404, "Dieses Album gibt es nicht mehr – vermutlich umbenannt oder verschoben.")
    return a


def library_ctx(art: str, a: lib.LibAlbum) -> dict:
    return {"library": True, "post_url": f"/bibliothek/{art}/{a.id}", "back_url": f"/bibliothek?art={art}",
            "back_label": "Bibliothek", "folder_images": lib.folder_images(a),
            **cover_ctx(a.id, f"/bibliothek/cover/{a.cover_id}" if a.cover_id else "")}


def render_album(request: Request, art: str, a: lib.LibAlbum, g: Group, plan: lib.Plan, settings, **extra):
    files = {f.track.id: f for f in a.files}
    return render(request, "group.html", g=g, plan=plan, settings=settings,
                  items_by_id={i.track_id: i for i in plan.items}, **library_ctx(art, a),
                  targets=lib.preview_targets(plan, files, settings), **extra)


@app.get("/bibliothek/{art}/{aid}", response_class=HTMLResponse)
def album_page(request: Request, art: str, aid: str):
    kind = kind_or_404(art)
    a = album_or_404(kind, aid)
    settings = lib.load_settings()
    g = lib.group_from_album(a)
    plan = lib.plan_from_group(g, settings)
    plan.move, plan.keep_name = False, True
    return render_album(request, art, a, g, plan, settings, selected={t.id for t in g.tracks})


@app.post("/bibliothek/{art}/{aid}", response_class=HTMLResponse)
async def album_post(request: Request, art: str, aid: str):
    kind = kind_or_404(art)
    form = await request.form(max_fields=MAX_FORM_FIELDS)
    a = album_or_404(kind, aid)
    settings = lib.load_settings()
    g = lib.group_from_album(a)
    action = form.get("action", "preview")
    pending = lib.pending_cover_path(a.id)
    err = None

    err, cover_results, cover_errors = await cover_actions(form, action, pending, lib.folder_images(a))

    plan = plan_from_form(g, form, settings, library=True)
    plan.kind = kind   # die Bibliothek wechselt nicht zwischen Musik und Hörbuch
    if pending.is_file():
        plan.cover = pending.read_bytes()
    if action == "apply" and not err:
        try:
            files = {f.track.id: f for f in a.files}
            entry = lib.apply(plan, files, settings)
        except lib.ApplyError as e:
            err = str(e)
        else:
            n = len(entry["items"])
            if n:
                pending.unlink(missing_ok=True)
            text = f"{n} Datei(en) geändert: {entry['label']}"
            if entry["errors"] and not n:
                err = "Nichts geändert, die Dateien sind unverändert. " + "; ".join(entry["errors"])
            elif entry["errors"]:
                return redirect("/verlauf", err=text + " – Probleme: " + "; ".join(entry["errors"]))
            else:
                return redirect("/bibliothek", art=art, q=plan.album, msg=text)
    return render_album(request, art, a, g, plan, settings, err=err,
                        selected={i.track_id for i in plan.items}, cover_q=clean(form.get("cover_q")),
                        cover_results=cover_results, cover_errors=cover_errors)
