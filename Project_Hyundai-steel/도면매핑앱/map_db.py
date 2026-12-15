"""도면 매핑 앱 데이터 저장소 (SQLite)."""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS drawing(
    id INTEGER PRIMARY KEY, width INTEGER, height INTEGER, max_zoom INTEGER, updated_at TEXT);
CREATE TABLE IF NOT EXISTS areas(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, color TEXT, points_json TEXT,
    kind TEXT NOT NULL DEFAULT 'line', parent_id INTEGER);
CREATE TABLE IF NOT EXISTS items(
    id INTEGER PRIMARY KEY AUTOINCREMENT, area_id INTEGER, kind TEXT, tag TEXT,
    x REAL, y REAL, part_no TEXT, note TEXT, updated_at TEXT, updated_by TEXT);
CREATE TABLE IF NOT EXISTS specs(
    item_id INTEGER, ord INTEGER, label TEXT, value TEXT);
CREATE TABLE IF NOT EXISTS photos(
    id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER, kind TEXT, file TEXT, thumb TEXT, ord INTEGER);
CREATE TABLE IF NOT EXISTS warehouses(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, note TEXT, x REAL, y REAL);
CREATE TABLE IF NOT EXISTS part_storage(
    part_no TEXT PRIMARY KEY, warehouse_id INTEGER, memo TEXT);
CREATE TABLE IF NOT EXISTS walk_nodes(
    id INTEGER PRIMARY KEY AUTOINCREMENT, x REAL, y REAL);
CREATE TABLE IF NOT EXISTS walk_edges(
    id INTEGER PRIMARY KEY AUTOINCREMENT, a INTEGER, b INTEGER);
CREATE TABLE IF NOT EXISTS stock(
    part_no TEXT PRIMARY KEY, name TEXT, spec TEXT, c1 REAL, c2 REAL, c3 REAL,
    u0 REAL, proper REAL, total REAL);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS history(
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, tbl TEXT, row_id TEXT, action TEXT,
    before_json TEXT, after_json TEXT, who TEXT, session TEXT);
CREATE TABLE IF NOT EXISTS pc_names(
    ip TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_items_part ON items(part_no);
CREATE INDEX IF NOT EXISTS idx_items_area ON items(area_id);
CREATE INDEX IF NOT EXISTS idx_specs_item ON specs(item_id);
CREATE INDEX IF NOT EXISTS idx_photos_item ON photos(item_id);
"""

# save/delete/undo 가 다루는 표 -> 기본키 열
PKS = {
    "areas": "id", "items": "id", "photos": "id", "warehouses": "id",
    "walk_nodes": "id", "walk_edges": "id", "part_storage": "part_no",
}

# 삭제 시 함께 지우는(그리고 undo 로 되살리는) 딸린 행: tbl -> [(자식 표, WHERE 절, 인자 개수)]
CHILDREN = {
    "items": [("specs", "item_id=?", 1), ("photos", "item_id=?", 1)],
    "walk_nodes": [("walk_edges", "a=? OR b=?", 2)],
}

DEFAULT_MOTOR_SPECS = ["출력(kW)", "전압(V)", "전류(A)", "극수", "회전수(rpm)", "제조사", "형식"]


def connect(path: Path) -> sqlite3.Connection:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(SCHEMA)
    _migrate(conn)
    conn.commit()
    return conn


# 1부 DB 에 없는 칸: (표, 칸, 정의)
_NEW_COLUMNS = [
    ("areas", "kind", "TEXT NOT NULL DEFAULT 'line'"),
    ("areas", "parent_id", "INTEGER"),
    ("items", "updated_at", "TEXT"),
    ("items", "updated_by", "TEXT"),
    ("history", "who", "TEXT"),
    ("history", "session", "TEXT"),
]


def _migrate(conn) -> None:
    have = {}
    for tbl, col, ddl in _NEW_COLUMNS:
        if tbl not in have:
            have[tbl] = {r["name"] for r in conn.execute(f"PRAGMA table_info({tbl})")}
        if col not in have[tbl]:
            conn.execute(f"ALTER TABLE {tbl} ADD COLUMN {col} {ddl}")


def norm_part(s: str | None) -> str | None:
    if s is None:
        return None
    s = str(s).strip()  # 앞뒤 공백·탭·줄바꿈만 제거
    if not s:
        return None
    if s.isdigit():
        s = s.lstrip("0") or "0"
    return s


def point_in_polygon(x: float, y: float, pts: list[list[float]]) -> bool:
    inside = False
    n = len(pts)
    j = n - 1
    for i in range(n):
        xi, yi = pts[i]
        xj, yj = pts[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def _polygon_area(pts: list[list[float]]) -> float:
    s = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        s += x1 * y2 - x2 * y1
    return abs(s) / 2


def find_area(conn: sqlite3.Connection, x: float, y: float) -> int | None:
    best_id, best_size = None, None
    for r in conn.execute("SELECT id, points_json FROM areas"):
        pts = json.loads(r["points_json"] or "[]")
        if len(pts) >= 3 and point_in_polygon(x, y, pts):
            size = _polygon_area(pts)
            if best_size is None or size < best_size:
                best_id, best_size = r["id"], size
    return best_id


# ---------------------------------------------------------------- 내부 도우미

def _check(tbl: str) -> str:
    if tbl not in PKS:
        raise ValueError(f"unknown table: {tbl}")
    return PKS[tbl]


def _columns(conn, tbl: str) -> list[str]:
    return [r["name"] for r in conn.execute(f"PRAGMA table_info({tbl})")]


def _get(conn, tbl: str, row_id) -> dict | None:
    r = conn.execute(f"SELECT * FROM {tbl} WHERE {PKS[tbl]}=?", (row_id,)).fetchone()
    return dict(r) if r else None


def _insert(conn, tbl: str, row: dict) -> int:
    cols = [c for c in _columns(conn, tbl) if c in row]
    cur = conn.execute(
        f"INSERT INTO {tbl}({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
        [row[c] for c in cols])
    return cur.lastrowid


def _update(conn, tbl: str, row: dict) -> None:
    pk = PKS[tbl]
    cols = [c for c in _columns(conn, tbl) if c in row and c != pk]
    if cols:
        conn.execute(f"UPDATE {tbl} SET {','.join(c + '=?' for c in cols)} WHERE {pk}=?",
                     [row[c] for c in cols] + [row[pk]])


def _log(conn, tbl, row_id, action, before, after, actor=None) -> None:
    actor = actor or {}
    conn.execute(
        "INSERT INTO history(at, tbl, row_id, action, before_json, after_json, who, session) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (datetime.now().isoformat(timespec="seconds"), tbl, str(row_id), action,
         json.dumps(before, ensure_ascii=False) if before is not None else None,
         json.dumps(after, ensure_ascii=False) if after is not None else None,
         actor.get("who"), actor.get("session")))


def _who(actor) -> str | None:
    return (actor or {}).get("who")


def bump_rev(conn) -> None:
    """meta['data_rev'] 를 1 올린다. 커밋은 부른 쪽 몫(쓰기와 같은 트랜잭션)."""
    conn.execute(
        "INSERT INTO meta(key, value) VALUES ('data_rev', '1') "
        "ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1")


def data_rev(conn) -> int:
    r = conn.execute("SELECT value FROM meta WHERE key='data_rev'").fetchone()
    return int(r["value"]) if r else 0


def touch_item(conn, item_id, who: str | None) -> None:
    """항목의 최근 수정 시각·수정자를 갱신한다(없는 항목이면 아무 일 없음). 커밋은 부른 쪽 몫."""
    conn.execute("UPDATE items SET updated_at=?, updated_by=? WHERE id=?",
                 (datetime.now().isoformat(timespec="seconds"), who, item_id))


def _centroid(pts) -> tuple[float, float]:
    a2 = cx = cy = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        c = x1 * y2 - x2 * y1
        a2 += c
        cx += (x1 + x2) * c
        cy += (y1 + y2) * c
    if abs(a2) < 1e-12:  # 퇴화 다각형: 꼭짓점 평균
        return sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)
    return cx / (3 * a2), cy / (3 * a2)


def _child_rows(conn, tbl: str, row_id) -> dict:
    out = {}
    for child, where, n in CHILDREN.get(tbl, []):
        out[child] = [dict(r) for r in conn.execute(f"SELECT * FROM {child} WHERE {where}", (row_id,) * n)]
    return out


def _delete_children(conn, tbl: str, row_id) -> None:
    for child, where, n in CHILDREN.get(tbl, []):
        conn.execute(f"DELETE FROM {child} WHERE {where}", (row_id,) * n)


def reassign_all(conn) -> None:
    """구역이 바뀌면 설비 parent_id → 항목 area_id 순으로 다시 계산한다(기록은 남기지 않음)."""
    areas = []
    equipment = []
    for a in conn.execute("SELECT id, kind, parent_id, points_json FROM areas"):
        pts = json.loads(a["points_json"] or "[]")
        if len(pts) >= 3:
            areas.append((_polygon_area(pts), a["id"], a["kind"], pts))
        if a["kind"] == "equipment":
            equipment.append((a["id"], a["parent_id"], pts))
    areas.sort(key=lambda t: t[0])  # 작은 구역 우선
    lines = [t for t in areas if t[2] == "line"]
    for eid, parent, pts in equipment:
        new = None
        if len(pts) >= 3:
            cx, cy = _centroid(pts)
            new = next((lid for _, lid, _, lp in lines if point_in_polygon(cx, cy, lp)), None)
        if new != parent:
            conn.execute("UPDATE areas SET parent_id=? WHERE id=?", (new, eid))
    for it in conn.execute("SELECT id, x, y, area_id FROM items").fetchall():
        new = next((aid for _, aid, _, pts in areas if point_in_polygon(it["x"], it["y"], pts)), None)
        if new != it["area_id"]:
            conn.execute("UPDATE items SET area_id=? WHERE id=?", (new, it["id"]))


# ---------------------------------------------------------------- 저장·삭제·되돌리기

def save(conn: sqlite3.Connection, tbl: str, row: dict, actor: dict | None = None):
    """id(part_storage 는 part_no)가 이미 있는 행이면 수정, 아니면 추가. 기록을 남긴다."""
    pk = _check(tbl)
    row = dict(row)
    if tbl == "part_storage":
        row["part_no"] = norm_part(row.get("part_no"))
        if row["part_no"] is None:
            raise ValueError("part_no required")
    key = row.get(pk)
    before = _get(conn, tbl, key) if key is not None else None
    if before is not None:
        row = {**before, **row}
    if tbl == "items":
        row["part_no"] = norm_part(row.get("part_no"))
        row["area_id"] = find_area(conn, row["x"], row["y"])
    try:
        if before is not None:
            _update(conn, tbl, row)
            new_id = key
        else:
            new_id = _insert(conn, tbl, row)
            if tbl == "part_storage":
                new_id = row["part_no"]
        after = _get(conn, tbl, new_id)
        _log(conn, tbl, new_id, "update" if before is not None else "insert", before, after, actor)
        if tbl == "areas":
            reassign_all(conn)
        elif tbl == "items":
            touch_item(conn, new_id, _who(actor))
        elif tbl == "photos" and after and after.get("item_id") is not None:
            touch_item(conn, after["item_id"], _who(actor))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return new_id


def delete(conn: sqlite3.Connection, tbl: str, row_id, actor: dict | None = None) -> None:
    _check(tbl)
    before = _get(conn, tbl, row_id)
    if before is None:
        return
    try:
        _log(conn, tbl, row_id, "delete", {"row": before, "children": _child_rows(conn, tbl, row_id)}, None, actor)
        _delete_children(conn, tbl, row_id)
        conn.execute(f"DELETE FROM {tbl} WHERE {PKS[tbl]}=?", (row_id,))
        if tbl == "areas":
            reassign_all(conn)
        elif tbl == "photos" and before.get("item_id") is not None:
            touch_item(conn, before["item_id"], _who(actor))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def _undo_insert(conn, rec, before, after) -> None:
    tbl, pk = rec["tbl"], PKS[rec["tbl"]]
    _delete_children(conn, tbl, after[pk])
    conn.execute(f"DELETE FROM {tbl} WHERE {pk}=?", (after[pk],))


def _undo_update(conn, rec, before, after) -> None:
    _update(conn, rec["tbl"], before)


def _undo_delete(conn, rec, before, after) -> None:
    _insert(conn, rec["tbl"], before["row"])
    for child, rows in before["children"].items():
        for r in rows:
            _insert(conn, child, r)


def _specs_list(conn, item_id) -> list[dict]:
    return [{"label": r["label"], "value": r["value"]} for r in conn.execute(
        "SELECT label, value FROM specs WHERE item_id=? ORDER BY ord", (item_id,))]


def _write_specs(conn, item_id, specs) -> None:
    conn.execute("DELETE FROM specs WHERE item_id=?", (item_id,))
    for i, s in enumerate(specs):
        conn.execute("INSERT INTO specs(item_id, ord, label, value) VALUES (?,?,?,?)",
                     (item_id, i, s["label"], s["value"]))


def replace_specs(conn: sqlite3.Connection, item_id: int, specs: list[tuple[str, str]],
                  record: bool = True, actor: dict | None = None) -> None:
    """항목의 사양표를 통째로 바꾼다(ord = 목록 순서). 기록은 한 건."""
    before = _specs_list(conn, item_id)
    after = [{"label": l, "value": v} for l, v in specs]
    try:
        _write_specs(conn, item_id, after)
        if record:
            _log(conn, "specs", item_id, "replace", before, after, actor)
            touch_item(conn, item_id, _who(actor))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def _undo_specs_replace(conn, rec, before, after) -> None:
    _write_specs(conn, int(rec["row_id"]), before or [])


# 새 기록 종류(예: specs 'replace')는 여기에 (tbl, action) 또는 action 으로 더한다.
UNDO_HANDLERS = {
    "insert": _undo_insert,
    "update": _undo_update,
    "delete": _undo_delete,
    ("specs", "replace"): _undo_specs_replace,
}


def has_undo(conn: sqlite3.Connection, session: str) -> bool:
    return conn.execute("SELECT 1 FROM history WHERE session=? LIMIT 1", (session,)).fetchone() is not None


def _affected_item(rec, before, after):
    """되돌린 기록이 속한 항목 id (items/specs/photos 기록만, 아니면 None)."""
    if rec["tbl"] in ("items", "specs"):
        return int(rec["row_id"])
    if rec["tbl"] == "photos":
        src = (before or {}).get("row") if rec["action"] == "delete" else after
        return (src or {}).get("item_id")
    return None


def undo_last(conn: sqlite3.Connection, session: str | None = None,
              actor: dict | None = None) -> dict | None:
    """session 이 주어지면 그 세션의 마지막 기록만, 아니면 전체의 마지막 기록을 되돌린다."""
    if session is None:
        r = conn.execute("SELECT * FROM history ORDER BY id DESC LIMIT 1").fetchone()
    else:
        r = conn.execute("SELECT * FROM history WHERE session=? ORDER BY id DESC LIMIT 1",
                         (session,)).fetchone()
    if r is None:
        return None
    rec = dict(r)
    before = json.loads(rec["before_json"]) if rec["before_json"] else None
    after = json.loads(rec["after_json"]) if rec["after_json"] else None
    handler = UNDO_HANDLERS.get((rec["tbl"], rec["action"])) or UNDO_HANDLERS.get(rec["action"])
    if handler is None:
        raise ValueError(f"cannot undo action: {rec['action']}")
    try:
        handler(conn, rec, before, after)
        if rec["tbl"] == "areas":
            reassign_all(conn)
        item_id = _affected_item(rec, before, after)
        if item_id is not None:
            touch_item(conn, item_id, _who(actor))  # 항목이 이미 없으면 아무 일 없음
        conn.execute("DELETE FROM history WHERE id=?", (rec["id"],))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return rec


# ---------------------------------------------------------------- PC 이름

def pc_names(conn: sqlite3.Connection) -> dict[str, str]:
    return {r["ip"]: r["name"] for r in conn.execute("SELECT ip, name FROM pc_names")}


def set_pc_name(conn: sqlite3.Connection, ip: str, name: str) -> None:
    try:
        conn.execute("INSERT INTO pc_names(ip, name) VALUES (?,?) "
                     "ON CONFLICT(ip) DO UPDATE SET name=excluded.name", (ip, name))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def delete_pc_name(conn: sqlite3.Connection, ip: str) -> None:
    try:
        conn.execute("DELETE FROM pc_names WHERE ip=?", (ip,))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise


# ---------------------------------------------------------------- 조회

def new_item_specs(kind: str) -> list[tuple[str, str]]:
    if kind == "sensor":
        return []
    return [(label, "") for label in DEFAULT_MOTOR_SPECS]


def item_detail(conn: sqlite3.Connection, item_id: int) -> dict:
    r = conn.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
    if r is None:
        raise KeyError(item_id)
    d = dict(r)
    d["specs"] = [dict(s) for s in conn.execute(
        "SELECT ord, label, value FROM specs WHERE item_id=? ORDER BY ord", (item_id,))]
    d["photos"] = [dict(p) for p in conn.execute(
        "SELECT id, kind, file, thumb, ord FROM photos WHERE item_id=? ORDER BY ord, id", (item_id,))]
    d["storage"] = None
    d["stock"] = None
    d["same_part_items"] = []
    part = d["part_no"]
    if part:
        s = conn.execute(
            "SELECT ps.warehouse_id, w.name AS warehouse_name, ps.memo FROM part_storage ps "
            "LEFT JOIN warehouses w ON w.id = ps.warehouse_id WHERE ps.part_no=?", (part,)).fetchone()
        d["storage"] = dict(s) if s else None
        k = conn.execute("SELECT * FROM stock WHERE part_no=?", (part,)).fetchone()
        d["stock"] = dict(k) if k else None
        d["same_part_items"] = [dict(o) for o in conn.execute(
            "SELECT id, kind, tag FROM items WHERE part_no=? AND id<>? ORDER BY tag, id", (part, item_id))]
    m = conn.execute("SELECT value FROM meta WHERE key='stock_fetched_at'").fetchone()
    d["stock_fetched_at"] = m["value"] if m else None
    return d


_KEY_SQL = "lower(replace(replace(replace(replace({c},' ',''),'-',''),char(9),''),char(10),''))"


def search(conn: sqlite3.Connection, q: str, limit: int = 20) -> list[dict]:
    key = "".join(ch for ch in (q or "").lower() if not ch.isspace() and ch != "-")
    if not key:
        return []
    def like(k: str) -> str:
        return "%" + k.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"

    pat = like(key)
    ppat = like(key.lstrip("0") or "0") if key.isdigit() else pat  # SAP 앞 0 무시(품번만)
    tag, part = _KEY_SQL.format(c="COALESCE(tag,'')"), _KEY_SQL.format(c="COALESCE(part_no,'')")
    rows = conn.execute(
        f"SELECT id, area_id, kind, tag, x, y, part_no FROM items "
        f"WHERE {tag} LIKE ? ESCAPE '\\' OR {part} LIKE ? ESCAPE '\\' ORDER BY tag, id LIMIT ?",
        (pat, ppat, limit))
    return [dict(r) for r in rows]
