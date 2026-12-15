"""도면 매핑 앱 웹 서버 (Flask). 보기 API와 파일 내보내기."""
from __future__ import annotations

import hashlib
import ipaddress
import json
import re
import socket
import sqlite3
import sys
import threading
import time
import traceback
from datetime import date, datetime
from pathlib import Path
from urllib.parse import urlsplit

from flask import Flask, current_app, g, jsonify, redirect, request, send_from_directory

import map_auth
import map_backup
import map_db
import map_photos
import map_tiles
from map_route import route

PORT = 8000
LONG_SIDE = 16000
BASE = Path(__file__).resolve().parent
PHOTO_RE = re.compile(r"^[0-9a-f]{32}(_t)?\.jpg$")
CACHE = "max-age=86400"
LOCAL_HOSTS = ("localhost", "127.0.0.1", "[::1]", "::1")
EXTRA_HOSTS: list[str] = []  # 서버 PC가 아닌 이름으로 들어오는 주소(시험·특수 환경용)
RECENT_DAYS = 7
AREA_KINDS = ("line", "equipment")
NO_EDIT_PERMISSION = "편집 권한이 없습니다"
NO_PASSWORD = "편집 비밀번호가 아직 없습니다. 서버 PC에서 비밀번호변경.bat 을 실행하세요"
EDIT_TABLES = ("areas", "items", "warehouses", "walk_nodes", "walk_edges", "part_storage")
BAD_REQUEST = "잘못된 요청"
DRAWING_UPLOAD_LOCK = threading.Lock()  # 도면 교체는 한 번에 하나씩(임시 파일 공유 방지)


class BadRequest(Exception):
    pass


INT_MAX = 2 ** 63 - 1


def _is_num(v) -> bool:
    if not isinstance(v, (int, float)) or isinstance(v, bool):
        return False
    if isinstance(v, float):
        return v == v and abs(v) != float("inf") and abs(v) <= INT_MAX
    return -INT_MAX <= v <= INT_MAX


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and -INT_MAX <= v <= INT_MAX


def _is_text(v) -> bool:
    if not isinstance(v, str):
        return False
    try:
        v.encode("utf-8")
    except UnicodeError:
        return False
    return True


def _clean_points(pts) -> list[list[float]]:
    if not isinstance(pts, list) or len(pts) < 3:
        raise BadRequest("구역은 점이 3개 이상 필요합니다")
    out = []
    for p in pts:
        if not (isinstance(p, (list, tuple)) and len(p) == 2 and _is_num(p[0]) and _is_num(p[1])):
            raise BadRequest("구역 점은 [x, y] 숫자여야 합니다")
        out.append([p[0], p[1]])
    return out


def current_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            ip = s.getsockname()[0]
        finally:
            s.close()
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    try:
        ips = socket.gethostbyname_ex(socket.gethostname())[2]
        for ip in ips:
            if ip.startswith("10."):
                return ip
        for ip in ips:
            if not ip.startswith("127."):
                return ip
    except Exception:
        pass
    return "127.0.0.1"


def _host_only(hostport: str) -> str:
    """'host:port' -> 'host' ([::1]:8000 -> [::1])."""
    hostport = (hostport or "").strip().lower()
    if hostport.startswith("["):
        return hostport[:hostport.find("]") + 1] if "]" in hostport else hostport
    return hostport.rsplit(":", 1)[0] if hostport.count(":") == 1 else hostport


def _bare(host: str) -> str:
    """대괄호를 벗긴 소문자 호스트 이름."""
    host = (host or "").strip().lower()
    return host[1:-1] if host.startswith("[") and host.endswith("]") else host


def _own_hosts() -> set[str]:
    hosts = set(LOCAL_HOSTS)
    hosts.add(current_ip())
    try:
        hosts.update(socket.gethostbyname_ex(socket.gethostname())[2])
    except Exception:
        pass
    for getter in (socket.gethostname, socket.getfqdn):  # 컴퓨터 이름으로 접속하는 경우
        try:
            name = getter().strip().lower()
            if name:
                hosts.add(name)
        except Exception:
            pass
    return {h.lower() for h in hosts}


HOSTS_REFRESH_SEC = 30


def allowed_hosts() -> set[str]:
    """요청 Host 로 허용하는 이름. 서버 PC 주소(create_app 때 계산, 모르는 Host 가 오면 다시 계산)와 EXTRA_HOSTS."""
    try:
        own = current_app.config["OWN_HOSTS"]
    except (RuntimeError, KeyError):
        own = _own_hosts()
    return set(own) | {h.lower() for h in EXTRA_HOSTS}


def _refresh_own_hosts() -> None:
    """모르는 Host 가 왔을 때 서버 PC 주소를 다시 계산한다(30초에 한 번, 스레드 안전)."""
    now = time.monotonic()
    with _hosts_mu:
        if now - _hosts_state["t"] < HOSTS_REFRESH_SEC:
            return
        _hosts_state["t"] = now
    new = _own_hosts()
    with _hosts_mu:
        current_app.config["OWN_HOSTS"] = set(current_app.config.get("OWN_HOSTS", ())) | new


_hosts_mu = threading.Lock()
_hosts_state = {"t": float("-inf")}


def _is_same_site() -> bool:
    """요청이 이 서버의 화면에서 직접 온 것인지 확인한다(다른 사이트가 시킨 요청 차단)."""
    host = _host_only(request.host)
    allowed = allowed_hosts()
    if host not in allowed and _bare(host) not in {_bare(h) for h in allowed}:
        _refresh_own_hosts()
        allowed = allowed_hosts()
        if host not in allowed and _bare(host) not in {_bare(h) for h in allowed}:
            return False
    origin = request.headers.get("Origin")
    if origin is not None:
        if origin == "null":
            return False
        try:
            oh = urlsplit(origin).hostname or ""
        except ValueError:
            return False
        if not oh or _bare(oh) != _bare(host):
            return False
    site = request.headers.get("Sec-Fetch-Site")
    if site is not None and site not in ("same-origin", "none"):
        return False
    return True


def _norm_ip(ip) -> str | None:
    try:
        return str(ipaddress.ip_address(str(ip).strip()))
    except ValueError:
        return None


def _session_id(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def _error(msg: str, code: int):
    return jsonify({"error": msg}), code


def create_app(base: Path) -> Flask:
    base = Path(base)
    app = Flask(__name__, static_folder=None)
    app.json.ensure_ascii = False
    app.config.update(
        BASE=base, STATIC_DIR=base / "static", TILES_DIR=base / "tiles",
        PHOTOS_DIR=base / "photos", DATA_DIR=base / "data", BACKUP_DIR=base / "backup",
        DB_PATH=base / "data" / "map.db", PDF_PATH=base / "data" / "drawing.pdf")
    app.config["MAX_CONTENT_LENGTH"] = 100 * 1024 * 1024
    app.config["DATA_DIR"].mkdir(parents=True, exist_ok=True)
    app.config["PASSWORD_PATH"] = app.config["DATA_DIR"] / "edit_password.json"
    app.config["OWN_HOSTS"] = _own_hosts()
    app.config["EDIT_LOCK"] = lock = map_auth.EditLock()
    app.config["LIMITER"] = limiter = map_auth.LoginLimiter()
    login_mu = threading.Lock()  # 로그인 전체(차단 확인→검증→실패/성공 기록→권한 요청)를 한 번에 하나씩
    recent: dict[str, float] = {}  # ip -> 마지막으로 /api/session 을 부른 시각(time.time)
    recent_mu = threading.Lock()

    def prune_recent() -> None:  # recent_mu 를 잡은 채로 부른다
        limit = time.time() - RECENT_DAYS * 86400
        for ip in [k for k, t in recent.items() if t < limit]:
            del recent[ip]

    def note_recent(ip: str) -> None:
        with recent_mu:
            prune_recent()
            recent[ip] = time.time()

    def recent_ips() -> list[str]:
        with recent_mu:
            prune_recent()
            return [ip for ip, _t in sorted(recent.items(), key=lambda kv: -kv[1])]

    def run_backup() -> None:
        today = date.today()
        app.config["BACKUP_DATE"] = today
        try:
            map_backup.daily_backup(app.config["BASE"], today)
        except Exception as e:  # 백업 실패가 서버를 멈추면 안 된다
            print(f"{datetime.now():%Y-%m-%d %H:%M:%S} 백업 실패: {e}", file=sys.stderr, flush=True)

    run_backup()

    @app.before_request
    def guard_and_backup():
        path = request.path
        is_edit = path.startswith("/api/edit/")
        if is_edit or path == "/api/session" or (
                path.startswith("/api/session/") and request.method != "GET"):
            if not _is_same_site():
                return _error(BAD_REQUEST, 403)
        if is_edit and not lock.check(request.cookies.get("edit_session"),
                                      request.headers.get("X-Edit-Tab"),
                                      touch=request.method != "GET"):
            return _error(NO_EDIT_PERMISSION, 403)
        if app.config.get("BACKUP_DATE") != date.today():
            run_backup()

    def db() -> sqlite3.Connection:
        if "db" not in g:
            g.db = map_db.connect(app.config["DB_PATH"])
        return g.db

    app.extensions["get_db"] = db

    @app.teardown_appcontext
    def close_db(_exc):
        conn = g.pop("db", None)
        if conn is not None:
            conn.close()

    def pc_name(conn, ip: str):
        return map_db.pc_names(conn).get(ip)

    def actor() -> dict:
        ip = request.remote_addr
        token = request.cookies.get("edit_session") or ""
        return {"who": pc_name(db(), ip) or ip, "session": _session_id(token)}

    def page(name: str):
        return send_from_directory(app.config["STATIC_DIR"], name)

    @app.get("/")
    def view_page():
        return page("index.html")

    @app.get("/edit")
    def edit_page():  # 예전 즐겨찾기: 보기·편집은 이제 한 화면
        return redirect("/", code=302)

    @app.get("/static/<path:name>")
    def static_file(name):
        return send_from_directory(app.config["STATIC_DIR"], name)

    @app.get("/tiles/<int:z>/<int:x>/<int:y>.png")
    def tile(z, x, y):
        folder = app.config["TILES_DIR"] / str(z) / str(x)
        if (folder / f"{y}.png").is_file():
            resp = send_from_directory(folder, f"{y}.png")
        else:
            resp = send_from_directory(app.config["STATIC_DIR"], "blank.png")
        resp.headers["Cache-Control"] = CACHE
        return resp

    @app.get("/photos/<name>")
    def photo(name):
        if not PHOTO_RE.match(name):
            return _error("없는 파일", 404)
        return send_from_directory(app.config["PHOTOS_DIR"], name)

    @app.get("/api/map")
    def api_map():
        conn = db()
        d = conn.execute("SELECT width, height, max_zoom, updated_at FROM drawing WHERE id=1").fetchone()
        areas = [{"id": r["id"], "name": r["name"], "color": r["color"],
                  "kind": r["kind"], "parent_id": r["parent_id"],
                  "points": json.loads(r["points_json"] or "[]")}
                 for r in conn.execute("SELECT * FROM areas ORDER BY id")]
        whs = [dict(r) for r in conn.execute("SELECT id, name, note, x, y FROM warehouses ORDER BY id")]
        nodes = [dict(r) for r in conn.execute("SELECT id, x, y FROM walk_nodes ORDER BY id")]
        edges = [dict(r) for r in conn.execute("SELECT id, a, b FROM walk_edges ORDER BY id")]
        return jsonify({"drawing": dict(d) if d else None, "areas": areas, "warehouses": whs,
                        "walk": {"nodes": nodes, "edges": edges},
                        "server_url": f"http://{current_ip()}:{PORT}"})

    @app.get("/api/area/<int:area_id>/items")
    def area_items(area_id):
        rows = db().execute("SELECT id, kind, tag, x, y FROM items WHERE area_id=? ORDER BY tag, id",
                            (area_id,))
        return jsonify([dict(r) for r in rows])

    @app.get("/api/unassigned")
    def unassigned():
        rows = db().execute("SELECT id, kind, tag, x, y FROM items WHERE area_id IS NULL ORDER BY tag, id")
        return jsonify([dict(r) for r in rows])

    @app.get("/api/item/<int:item_id>")
    def item(item_id):
        try:
            return jsonify(map_db.item_detail(db(), item_id))
        except KeyError:
            return _error("없는 항목", 404)

    @app.get("/api/search")
    def api_search():
        return jsonify(map_db.search(db(), request.args.get("q", "")))

    @app.get("/api/route/<int:item_id>")
    def api_route(item_id):
        conn = db()
        it = conn.execute("SELECT x, y, part_no FROM items WHERE id=?", (item_id,)).fetchone()
        if it is None:
            return _error("없는 항목", 404)
        part = map_db.norm_part(it["part_no"])
        wh = None
        if part:
            wh = conn.execute(
                "SELECT w.id, w.name, w.x, w.y FROM part_storage ps "
                "JOIN warehouses w ON w.id = ps.warehouse_id WHERE ps.part_no=?", (part,)).fetchone()
        if wh is None:
            return _error("창고 미지정", 404)
        nodes = {r["id"]: (r["x"], r["y"]) for r in conn.execute("SELECT id, x, y FROM walk_nodes")}
        edges = [(r["a"], r["b"]) for r in conn.execute("SELECT a, b FROM walk_edges")]
        res = route(nodes, edges, (it["x"], it["y"]), (wh["x"], wh["y"]))
        res["warehouse"] = dict(wh)
        return jsonify(res)

    # ------------------------------------------------------------ 세션 API

    @app.get("/api/session")
    def api_session():
        conn = db()
        ip = request.remote_addr
        note_recent(ip)
        st = lock.status(request.cookies.get("edit_session"), request.headers.get("X-Edit-Tab"))
        return jsonify({
            "me": {"ip": ip, "name": pc_name(conn, ip), "role": st["role"]},
            "editor": st["editor"], "handover_requested": st["handover_requested"],
            "same_browser": st["same_browser"], "ended": st["ended"],
            "data_version": map_db.data_rev(conn),
            "password_set": map_auth.load_password(app.config["PASSWORD_PATH"]) is not None})

    @app.post("/api/session/login")
    def session_login():
        with login_mu:
            return _login()

    def _login():
        ip = request.remote_addr
        rec = map_auth.load_password(app.config["PASSWORD_PATH"])
        if rec is None:
            return _error(NO_PASSWORD, 409)
        left = limiter.remaining(ip)
        if left > 0:
            return jsonify({"error": "비밀번호를 5번 틀려 10분 동안 시도할 수 없습니다",
                            "seconds": left}), 429
        pw = body_obj().get("password")
        if not _is_text(pw):
            raise BadRequest(BAD_REQUEST)
        if not map_auth.verify_password(pw, rec):
            limiter.fail(ip)
            return _error("비밀번호가 틀렸습니다", 401)
        limiter.ok(ip)
        r = lock.request(ip, pc_name(db(), ip))
        st = lock.status(r["token"], r["tab"])
        resp = jsonify({"state": r["state"], "tab": r["tab"], "editor": st["editor"]})
        resp.set_cookie("edit_session", r["token"], httponly=True, samesite="Strict", path="/")
        return resp

    @app.post("/api/session/claim")
    def session_claim():
        return jsonify({"state": lock.claim(request.cookies.get("edit_session"))})

    @app.post("/api/session/handover_done")
    def session_handover_done():
        lock.handover_done(request.cookies.get("edit_session"), request.headers.get("X-Edit-Tab"))
        return jsonify({"ok": True})

    @app.post("/api/session/release")
    def session_release():
        lock.release(request.cookies.get("edit_session"), request.headers.get("X-Edit-Tab"))
        return jsonify({"ok": True})

    # ------------------------------------------------------------ 편집 API (세션 필요)

    @app.errorhandler(BadRequest)
    def on_bad_request(e):
        return _error(str(e), 400)

    @app.errorhandler(sqlite3.Error)
    @app.errorhandler(OverflowError)
    @app.errorhandler(UnicodeError)
    def on_edit_safety_net(e):
        if request.path.startswith("/api/edit/"):
            return _error(BAD_REQUEST, 400)
        raise e

    def body_obj():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise BadRequest(BAD_REQUEST)
        return data

    @app.get("/api/edit/pc_names")
    def pc_names_list():
        names = map_db.pc_names(db())
        return jsonify({"names": [{"ip": ip, "name": n} for ip, n in sorted(names.items())],
                        "recent": [ip for ip in recent_ips() if ip not in names]})

    @app.post("/api/edit/pc_names")
    def pc_names_set():
        data = body_obj()
        ip = _norm_ip(data.get("ip")) if isinstance(data.get("ip"), str) else None
        name = data.get("name")
        if ip is None:
            raise BadRequest("IP 주소 형식이 올바르지 않습니다")
        if not _is_text(name) or not 1 <= len(name.strip()) <= 30:
            raise BadRequest("이름은 1~30자여야 합니다")
        map_db.set_pc_name(db(), ip, name.strip())
        return jsonify({"ok": True})

    @app.delete("/api/edit/pc_names/<ip>")
    def pc_names_delete(ip):
        norm = _norm_ip(ip)
        if norm is None:
            raise BadRequest("IP 주소 형식이 올바르지 않습니다")
        map_db.delete_pc_name(db(), norm)
        return jsonify({"ok": True})

    def check_row(conn, tbl: str, data: dict) -> dict:
        cols = set(map_db._columns(conn, tbl))
        if tbl == "areas":
            cols.add("points")
        if any(k not in cols for k in data):
            raise BadRequest(BAD_REQUEST)
        row = dict(data)
        types = {r["name"]: (r["type"] or "").upper() for r in conn.execute(f"PRAGMA table_info({tbl})")}
        for k, v in row.items():
            t = types.get(k)
            if t is None or v is None:  # points(구역)는 아래에서 따로 검사
                continue
            if (t == "TEXT" and not _is_text(v)) or (t == "INTEGER" and not _is_int(v)) \
                    or (t == "REAL" and not _is_num(v)):
                raise BadRequest(BAD_REQUEST)
        if tbl == "areas":
            if "points" in row:
                if "points_json" in row:
                    raise BadRequest(BAD_REQUEST)
                row["points_json"] = json.dumps(_clean_points(row.pop("points")))
            elif "points_json" in row:
                try:
                    _clean_points(json.loads(row["points_json"]))
                except (TypeError, ValueError):
                    raise BadRequest("구역 점이 올바르지 않습니다") from None
        return row

    @app.post("/api/edit/<tbl>")
    def edit_save(tbl):
        if tbl not in EDIT_TABLES:
            return _error(BAD_REQUEST, 400)
        conn = db()
        body = body_obj()
        if tbl == "areas":
            body.pop("parent_id", None)  # 설비의 소속 라인은 서버가 정한다
            if "kind" in body and body["kind"] not in AREA_KINDS:
                raise BadRequest("구역 종류는 line 또는 equipment 여야 합니다")
        row = check_row(conn, tbl, body)
        pk = map_db.PKS[tbl]
        is_new = pk not in row or (tbl != "part_storage" and map_db._get(conn, tbl, row[pk]) is None)
        if tbl != "part_storage" and pk in row and is_new:
            return _error("없는 항목", 404)
        if tbl == "part_storage":
            is_new = False
            wid = row.get("warehouse_id")
            if wid is not None and map_db._get(conn, "warehouses", wid) is None:
                raise BadRequest("없는 창고입니다")
        if tbl == "items":
            if "kind" in row and row["kind"] not in ("motor", "sensor"):
                raise BadRequest("종류는 motor 또는 sensor 여야 합니다")
            if is_new and ("kind" not in row or not (_is_num(row.get("x")) and _is_num(row.get("y")))):
                raise BadRequest("새 항목은 종류와 x, y 숫자가 필요합니다")
            for k in ("x", "y"):
                if k in row and not _is_num(row[k]):
                    raise BadRequest("x, y 는 숫자여야 합니다")
        elif tbl in ("warehouses", "walk_nodes"):
            for k in ("x", "y"):
                if (is_new or k in row) and not _is_num(row.get(k)):
                    raise BadRequest("x, y 는 숫자여야 합니다")
        elif tbl == "areas" and is_new and "points_json" not in row:
            raise BadRequest("구역은 점이 필요합니다")
        elif tbl == "walk_edges":
            merged = dict(map_db._get(conn, tbl, row["id"]) or {}) if "id" in row else {}
            merged.update(row)
            a, b = merged.get("a"), merged.get("b")
            if a == b or not all(
                    _is_int(n)
                    and map_db._get(conn, "walk_nodes", n) for n in (a, b)):
                raise BadRequest("길 선은 서로 다른 두 길 점이 필요합니다")
        try:
            new_id = map_db.save(conn, tbl, row, actor())
            if tbl == "items" and is_new:
                map_db.replace_specs(conn, new_id, map_db.new_item_specs(row["kind"]),
                                    record=False)
        except sqlite3.IntegrityError as e:
            raise BadRequest(f"저장할 수 없습니다: {e}") from None
        except (ValueError, KeyError, TypeError) as e:
            raise BadRequest(f"저장할 수 없습니다: {e}") from None
        return jsonify({"id": new_id})

    @app.delete("/api/edit/<tbl>/<row_id>")
    def edit_delete(tbl, row_id):
        if tbl != "photos" and tbl not in EDIT_TABLES:
            return _error(BAD_REQUEST, 400)
        if tbl != "part_storage":
            try:
                row_id = int(row_id)
            except ValueError:
                return _error(BAD_REQUEST, 400)
            if not _is_int(row_id):
                return _error(BAD_REQUEST, 400)
        else:
            row_id = map_db.norm_part(row_id)
        map_db.delete(db(), tbl, row_id, actor())
        return jsonify({"ok": True})

    @app.put("/api/edit/items/<int:item_id>/specs")
    def edit_specs(item_id):
        conn = db()
        if not _is_int(item_id) or map_db._get(conn, "items", item_id) is None:
            return _error("없는 항목", 404)
        data = request.get_json(silent=True)
        if not isinstance(data, list):
            raise BadRequest(BAD_REQUEST)
        specs = []
        for s in data:
            if not (isinstance(s, dict) and _is_text(s.get("label"))
                    and _is_text(s.get("value", ""))):
                raise BadRequest(BAD_REQUEST)
            specs.append((s["label"], s.get("value", "")))
        map_db.replace_specs(conn, item_id, specs, actor=actor())
        return jsonify({"ok": True})

    @app.post("/api/edit/items/<int:item_id>/photos")
    def edit_photos(item_id):
        conn = db()
        if not _is_int(item_id) or map_db._get(conn, "items", item_id) is None:
            return _error("없는 항목", 404)
        kind = request.args.get("kind", "photo")
        if kind not in ("photo", "nameplate"):
            return _error("사진 종류는 photo 또는 nameplate 입니다", 400)
        files = request.files.getlist("file")
        if not files:
            return _error(BAD_REQUEST, 400)
        saved = []
        try:
            for f in files:
                saved.append(map_photos.save_photo(f.read(), app.config["PHOTOS_DIR"]))
        except Exception as e:
            for name, thumb in saved:
                (app.config["PHOTOS_DIR"] / name).unlink(missing_ok=True)
                (app.config["PHOTOS_DIR"] / thumb).unlink(missing_ok=True)
            if isinstance(e, ValueError):
                return _error(str(e), 400)
            raise
        out = []
        for name, thumb in saved:
            mx = conn.execute("SELECT COALESCE(MAX(ord), -1) FROM photos WHERE item_id=?",
                              (item_id,)).fetchone()[0]
            pid = map_db.save(conn, "photos", {"item_id": item_id, "kind": kind, "file": name,
                                               "thumb": thumb, "ord": mx + 1}, actor())
            out.append({"id": pid, "file": name, "thumb": thumb})
        return jsonify(out)

    @app.post("/api/edit/undo")
    def edit_undo():
        try:
            a = actor()
            rec = map_db.undo_last(db(), a["session"], a)
        except (ValueError, sqlite3.Error) as e:
            return _error(f"되돌릴 수 없습니다: {e}", 400)
        return jsonify(rec if rec is not None else {"undone": None})

    @app.get("/api/edit/undo_state")
    def edit_undo_state():
        return jsonify({"can_undo": map_db.has_undo(db(), actor()["session"])})

    @app.get("/api/edit/history")
    def edit_history():
        try:
            limit = max(1, min(int(request.args.get("limit", 50)), 500))
        except ValueError:
            limit = 50
        rows = db().execute("SELECT * FROM history ORDER BY id DESC LIMIT ?", (limit,))
        return jsonify([dict(r) for r in rows])

    @app.post("/api/edit/drawing")
    def edit_drawing():
        up = request.files.get("file")
        if up is None:
            return _error(BAD_REQUEST, 400)
        token = request.cookies.get("edit_session")
        tab = request.headers.get("X-Edit-Tab")
        data_dir = app.config["DATA_DIR"]
        tmp = data_dir / "drawing.pdf.tmp"
        with DRAWING_UPLOAD_LOCK:
            up.save(str(tmp))
            try:
                info = map_tiles.build_tiles(
                    tmp, app.config["TILES_DIR"], long_side=LONG_SIDE,
                    before_swap=lambda: lock.check(token, tab, touch=False))
            except map_tiles.SwapAborted:
                tmp.unlink(missing_ok=True)  # 처리하는 사이 편집 권한이 넘어갔다. 그림은 그대로
                return _error(NO_EDIT_PERMISSION, 403)
            except Exception as e:
                tmp.unlink(missing_ok=True)
                return _error(f"도면 처리 실패: {e}", 400)
            tmp.replace(app.config["PDF_PATH"])
            conn = db()
            conn.execute(
                "INSERT OR REPLACE INTO drawing(id, width, height, max_zoom, updated_at) VALUES (1,?,?,?,?)",
                (info["width"], info["height"], info["max_zoom"], datetime.now().isoformat()))
            conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('drawing_updated_by', ?)",
                         (actor()["who"],))
            map_db.bump_rev(conn)
            conn.commit()
        w, h = info["width"], info["height"]
        oob = 0
        for tbl in ("items", "warehouses", "walk_nodes"):
            oob += conn.execute(
                f"SELECT COUNT(*) FROM {tbl} WHERE x<0 OR y<0 OR x>? OR y>?", (w, h)).fetchone()[0]
        for a in conn.execute("SELECT points_json FROM areas"):
            pts = json.loads(a["points_json"] or "[]")
            if any(px < 0 or py < 0 or px > w or py > h for px, py in pts):
                oob += 1
        return jsonify({**info, "out_of_bounds": oob})

    return app


def log_start(base: Path) -> None:
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S} 서버 시작 http://{current_ip()}:{PORT}\n"
    with open(Path(base) / "map_server_log.txt", "a", encoding="utf-8") as f:
        f.write(line)


def port_in_use(port: int) -> bool:
    """0.0.0.0:port 에 이미 다른 서버가 있으면 True."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32":
            s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        s.bind(("0.0.0.0", port))
        return False
    except OSError:
        return True
    finally:
        s.close()


def log_line(base: Path, text: str) -> None:
    with open(Path(base) / "map_server_log.txt", "a", encoding="utf-8") as f:
        f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} {text}\n")


if __name__ == "__main__":
    import logging

    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    if port_in_use(PORT):
        log_line(BASE, f"이미 서버가 실행 중입니다 (포트 {PORT})")
        sys.exit(3)
    try:
        _app = create_app(BASE)
        log_start(BASE)
        _app.run(host="0.0.0.0", port=PORT, threaded=True)
    except Exception:
        traceback.print_exc()
        sys.stderr.flush()
        sys.exit(1)
