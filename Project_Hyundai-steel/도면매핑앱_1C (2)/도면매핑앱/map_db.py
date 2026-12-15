"""도면 매핑 앱 데이터 저장소 (SQLite)."""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime
from pathlib import Path

import map_changes

SCHEMA = """
CREATE TABLE IF NOT EXISTS drawing(
    id INTEGER PRIMARY KEY, width INTEGER, height INTEGER, max_zoom INTEGER, updated_at TEXT);
CREATE TABLE IF NOT EXISTS areas(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, color TEXT, points_json TEXT,
    kind TEXT NOT NULL DEFAULT 'line', parent_id INTEGER);
CREATE TABLE IF NOT EXISTS items(
    id INTEGER PRIMARY KEY AUTOINCREMENT, area_id INTEGER, kind TEXT, tag TEXT,
    x REAL, y REAL, part_no TEXT, note TEXT, updated_at TEXT, updated_by TEXT,
    group_id INTEGER, seq INTEGER, power_place_id INTEGER, signal_place_id INTEGER);
CREATE TABLE IF NOT EXISTS places(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, name TEXT, number INTEGER,
    room_id INTEGER, parent_id INTEGER, x REAL, y REAL, note TEXT);
CREATE TABLE IF NOT EXISTS groups(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, power_place_id INTEGER, note TEXT);
CREATE TABLE IF NOT EXISTS group_specs(
    group_id INTEGER, ord INTEGER, label TEXT, value TEXT);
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
    "places": "id", "groups": "id",
}

# 삭제 시 함께 지우는(그리고 undo 로 되살리는) 딸린 행: tbl -> [(자식 표, WHERE 절, 인자 개수)]
CHILDREN = {
    "items": [("specs", "item_id=?", 1), ("photos", "item_id=?", 1)],
    "walk_nodes": [("walk_edges", "a=? OR b=?", 2)],
    "groups": [("group_specs", "group_id=?", 1)],
    "places": [("places", "kind='elec_panel' AND room_id=?", 1)],  # 전기실의 판넬
}

# 그룹 모터가 함께 쓰는 칸(사양 group_specs·전원 groups.power_place_id 는 이미 그룹 것).
# 모터마다 다른 것: seq, x, y, area_id (+ id, kind, updated_*).
GROUP_SHARED = ("tag", "part_no", "note", "signal_place_id")
GROUP_SHARED_LABELS = {"tag": "태그", "part_no": "품번", "note": "메모", "signal_place_id": "단자박스·RIO"}

DEFAULT_MOTOR_SPECS = ["출력(kW)", "전압(V)", "전류(A)", "극수", "회전수(rpm)", "제조사", "형식"]


def connect(path: Path) -> sqlite3.Connection:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(SCHEMA)
    _migrate(conn)
    map_changes.install(conn)
    conn.commit()
    return conn


# 1부 DB 에 없는 칸: (표, 칸, 정의)
_NEW_COLUMNS = [
    ("areas", "kind", "TEXT NOT NULL DEFAULT 'line'"),
    ("areas", "parent_id", "INTEGER"),
    ("items", "updated_at", "TEXT"),
    ("items", "updated_by", "TEXT"),
    ("items", "group_id", "INTEGER"),
    ("items", "seq", "INTEGER"),
    ("items", "power_place_id", "INTEGER"),
    ("items", "signal_place_id", "INTEGER"),
    ("warehouses", "points_json", "TEXT"),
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
    for r in conn.execute("SELECT id, x, y FROM warehouses WHERE points_json IS NULL").fetchall():
        if r["x"] is not None and r["y"] is not None:
            conn.execute("UPDATE warehouses SET points_json=? WHERE id=?",
                         (json.dumps(warehouse_square(conn, r["x"], r["y"])), r["id"]))


def warehouse_square(conn, x: float, y: float) -> list[list[float]]:
    """옛 점 창고를 구역으로 바꿀 사각형: 한 변 = round(도면 긴 변 x 0.01), 도면이 없으면 160."""
    d = conn.execute("SELECT width, height FROM drawing WHERE id=1").fetchone()
    side = round(max(d["width"] or 0, d["height"] or 0) * 0.01) if d and (d["width"] or d["height"]) else 160
    h = side / 2
    return [[x - h, y - h], [x + h, y - h], [x + h, y + h], [x - h, y + h]]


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
        if it["x"] is None or it["y"] is None:  # 배치 안 된 항목
            new = None
        else:
            new = next((aid for _, aid, _, pts in areas if point_in_polygon(it["x"], it["y"], pts)), None)
        if new != it["area_id"]:
            conn.execute("UPDATE items SET area_id=? WHERE id=?", (new, it["id"]))


# ---------------------------------------------------------------- 그룹 공유

def group_base(conn: sqlite3.Connection, group_id, exclude=None) -> dict | None:
    """그룹 값의 기준 멤버 줄: 순번이 가장 작은 멤버(순번 없으면 id 가 가장 작은 멤버). exclude = 뺄 항목 id."""
    r = conn.execute("SELECT * FROM items WHERE group_id=? AND id IS NOT ? "
                     "ORDER BY seq IS NULL, seq, id LIMIT 1", (group_id, exclude)).fetchone()
    return dict(r) if r else None


def _blank(v) -> bool:
    return v is None or (isinstance(v, str) and not v.strip())


def _shared_text(conn, field: str, v):
    if field == "signal_place_id" and v is not None:  # 화면에 보일 값: 장소 이름
        r = conn.execute("SELECT name FROM places WHERE id=?", (v,)).fetchone()
        return r["name"] if r else v
    return v


def join_conflicts(conn: sqlite3.Connection, item_id, group_id, row: dict | None = None) -> list[dict]:
    """항목을 group_id 에 넣으면 그룹 값으로 덮여 사라지는 값들.
    row = 함께 저장할 칸(새 항목이면 item_id=None). 이미 그 그룹이거나 다른 멤버가 없으면 []."""
    cur = _get(conn, "items", item_id) if item_id is not None else None
    if group_id is None or (cur is not None and cur["group_id"] == group_id):
        return []
    base = group_base(conn, group_id, exclude=item_id)
    if base is None:
        return []
    incoming = {**(cur or {}), **(row or {})}
    incoming["part_no"] = norm_part(incoming.get("part_no"))
    out = []
    for f in GROUP_SHARED:
        old, new = incoming.get(f), base[f]
        if _blank(old) or old == new:  # 비어 있던 값은 사라질 것이 없다
            continue
        out.append({"field": f, "label": GROUP_SHARED_LABELS[f],
                    "old": _shared_text(conn, f, old), "new": _shared_text(conn, f, new)})
    return out


def _set_shared(conn, item_id, vals: dict, fields=GROUP_SHARED) -> None:
    if fields:
        conn.execute(f"UPDATE items SET {','.join(f + '=?' for f in fields)} WHERE id=?",
                     [vals[f] for f in fields] + [item_id])


def _touch_with_group(conn, item_id, who) -> None:
    """항목과, 그룹 모터면 같은 그룹 멤버 전부(사진은 그룹 전체에 보이므로)."""
    touch_item(conn, item_id, who)
    g = conn.execute("SELECT group_id FROM items WHERE id=?", (item_id,)).fetchone()
    if g is not None and g["group_id"] is not None:
        for m in group_members(conn, g["group_id"]):
            if m["id"] != item_id:
                touch_item(conn, m["id"], who)


def _group_photos(conn, group_id) -> list[dict]:
    """그룹 멤버 전체 사진(같은 file 은 처음 것만), 순서 ord, id."""
    seen, out = set(), []
    for p in conn.execute(
            "SELECT id, item_id, kind, file, thumb, ord FROM photos "
            "WHERE item_id IN (SELECT id FROM items WHERE group_id=?) ORDER BY ord, id", (group_id,)):
        if p["file"] not in seen:
            seen.add(p["file"])
            out.append(dict(p))
    return out


def _copy_photos(conn, item_id, photos: list[dict], skip=()) -> list[int]:
    """사진 줄을 item_id 것으로 복사(파일은 같은 이름을 함께 쓴다). 이미 가진 파일·skip 은 건너뛴다."""
    have = set(skip) | {r["file"] for r in conn.execute("SELECT file FROM photos WHERE item_id=?", (item_id,))}
    ord_ = conn.execute("SELECT COALESCE(MAX(ord), -1) FROM photos WHERE item_id=?", (item_id,)).fetchone()[0]
    out = []
    for p in photos:
        if p["file"] in have:
            continue
        have.add(p["file"])
        ord_ += 1
        out.append(_insert(conn, "photos", {"item_id": item_id, "kind": p["kind"], "file": p["file"],
                                            "thumb": p["thumb"], "ord": ord_}))
    return out


def _drop_dup_photos(conn, item_id, group_id) -> list[dict]:
    """item_id 의 사진 줄 중 같은 그룹 다른 멤버가 이미 같은 파일로 가진 것을 지우고, 지운 줄을 돌려준다."""
    rows = [dict(r) for r in conn.execute(
        "SELECT * FROM photos WHERE item_id=? AND file IN (SELECT file FROM photos WHERE item_id IN "
        "(SELECT id FROM items WHERE group_id=? AND id<>?)) ORDER BY ord, id", (item_id, group_id, item_id))]
    for r in rows:
        conn.execute("DELETE FROM photos WHERE id=?", (r["id"],))
    return rows


def group_write(conn: sqlite3.Connection, before: dict | None, item_id, who: str | None = None,
                copy_on_leave: bool = True) -> dict | None:
    """항목 줄을 쓴 직후(같은 트랜잭션) 그룹 규칙을 적용한다. 기록·커밋은 부른 쪽 몫.
    - 그룹에 새로 들어오면: 공유 칸을 기준 멤버 값으로(다른 멤버가 없으면 그대로).
    - 그룹 안에서 공유 칸이 바뀌면: 바뀐 칸만 같은 그룹 다른 멤버에 같은 값으로 쓴다.
    - 그룹에서 빠지면(없음으로): 그 시점 그룹 사양·전원·사진(멤버 전체 합)을 항목 것으로 복사한다.
    - 그룹에서 나가면(없음으로든 다른 그룹으로든): 나가는 모터에 올렸던 사진을 남은 그룹의
      기준 멤버에도 복사(남은 그룹 사진이 줄지 않게).
    - 그룹에 들어올 때 그룹이 이미 가진 파일의 사진 줄은 들어오는 모터에서 지운다(before.photos_removed).
    그룹이 관여하면 {"before": {"rows", "specs", "photos_added", "photos_removed"}, "after": {...}} 를 돌려준다
    (rows = 이 항목은 줄 전체, 다른 멤버는 id + 바꾼 공유 칸만 — 되돌릴 때 남의 위치·순번을 건드리지 않게;
     specs = {항목 id: 사양}; after.photos_added = 복사한 사진 id; after.touched = 사진만 받은 멤버 id).
    copy_on_leave=False 면 빠질 때 복사하지 않는다(되돌리기에서 맞추기만 할 때).
    그룹과 상관없는 저장이면 None."""
    after = _get(conn, "items", item_id)
    old_g = before.get("group_id") if before else None
    new_g = after["group_id"]
    joined = new_g is not None and new_g != old_g
    left = old_g is not None and new_g is None
    changed = [f for f in GROUP_SHARED if before is not None and before.get(f) != after.get(f)]
    if not (joined or left or (new_g is not None and changed)):
        return None
    b_rows: dict[int, dict] = {}
    if before is not None:
        b_rows[item_id] = before
    b_specs: dict[str, list] = {}
    a_specs: dict[str, list] = {}
    added: list[int] = []
    removed: list[dict] = []
    if joined:
        base = group_base(conn, new_g, exclude=item_id)
        if base is not None:
            _set_shared(conn, item_id, base)
        if copy_on_leave:  # 그룹이 이미 가진 파일의 사진 줄은 들어오는 모터에서 걷는다(같은 사진이 두 줄 되지 않게)
            removed = _drop_dup_photos(conn, item_id, new_g)
    elif new_g is not None:
        for m in conn.execute("SELECT * FROM items WHERE group_id=? AND id<>? ORDER BY id",
                              (new_g, item_id)).fetchall():
            diff = [f for f in changed if m[f] != after[f]]
            if diff:
                b_rows[m["id"]] = {"id": m["id"], **{f: m[f] for f in diff}}
                _set_shared(conn, m["id"], after, diff)
                touch_item(conn, m["id"], who)
    touched: list[int] = []
    moved_out = old_g is not None and new_g != old_g and copy_on_leave  # 없음으로든 다른 그룹으로든
    own = [dict(r) for r in conn.execute("SELECT * FROM photos WHERE item_id=? ORDER BY ord, id",
                                         (item_id,))] if moved_out else []
    if left and copy_on_leave:
        key = str(item_id)
        b_specs[key] = _specs_list(conn, item_id)
        a_specs[key] = _group_specs_list(conn, old_g)
        _write_specs(conn, item_id, a_specs[key])
        g = conn.execute("SELECT power_place_id FROM groups WHERE id=?", (old_g,)).fetchone()
        if g is not None:
            conn.execute("UPDATE items SET power_place_id=? WHERE id=?", (g["power_place_id"], item_id))
        added += _copy_photos(conn, item_id, _group_photos(conn, old_g))
    if moved_out:
        rest = group_base(conn, old_g)  # 남은 그룹도 나가는 모터에 올렸던 사진을 계속 본다
        if rest is not None:
            got = _copy_photos(conn, rest["id"], own, skip=[p["file"] for p in _group_photos(conn, old_g)])
            if got:
                added += got
                touched.append(rest["id"])
                touch_item(conn, rest["id"], who)
    a_rows = []
    for i, b in b_rows.items() if b_rows else [(item_id, None)]:
        now = _get(conn, "items", i)
        a_rows.append(now if i == item_id else {k: now[k] for k in b})
    return {"before": {"rows": list(b_rows.values()), "specs": b_specs, "photos_added": [],
                       "photos_removed": removed},
            "after": {"rows": a_rows, "specs": a_specs, "photos_added": added, "touched": touched}}


# ---------------------------------------------------------------- 저장·삭제·되돌리기

def _warehouse_shape(conn, before: dict | None, row: dict) -> None:
    """창고 구역(points_json)과 중심(x, y)을 서로 맞춘다. row 는 이미 before 와 합쳐진 줄."""
    pts = json.loads(row["points_json"]) if row.get("points_json") else None
    if before is None or not before.get("points_json"):
        moved_pts = pts is not None and row.get("points_json") != (before or {}).get("points_json")
    else:
        moved_pts = row.get("points_json") != before["points_json"]
    if pts is None:
        pts = warehouse_square(conn, row["x"], row["y"])
    elif not moved_pts and before is not None and (row["x"], row["y"]) != (before["x"], before["y"]):
        dx, dy = row["x"] - before["x"], row["y"] - before["y"]  # 중심만 옮기면 구역도 같이
        pts = [[px + dx, py + dy] for px, py in pts]
    else:
        pts_c = _centroid(pts)
        if moved_pts:
            row["x"], row["y"] = pts_c
    row["points_json"] = json.dumps(pts)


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
        x, y = row.get("x"), row.get("y")
        row["area_id"] = None if x is None or y is None else find_area(conn, x, y)
    if tbl == "warehouses":
        _warehouse_shape(conn, before, row)
    try:
        if before is not None:
            _update(conn, tbl, row)
            new_id = key
        else:
            new_id = _insert(conn, tbl, row)
            if tbl == "part_storage":
                new_id = row["part_no"]
        grp = group_write(conn, before, new_id, _who(actor)) if tbl == "items" else None
        after = _get(conn, tbl, new_id)
        if grp is not None and before is not None:
            _log(conn, tbl, new_id, "group_save", grp["before"], grp["after"], actor)
        else:
            _log(conn, tbl, new_id, "update" if before is not None else "insert", before, after, actor)
        if tbl == "areas":
            reassign_all(conn)
        elif tbl == "items":
            touch_item(conn, new_id, _who(actor))
        elif tbl == "groups" and (before is None or before["name"] != after["name"]
                                  or before["power_place_id"] != after["power_place_id"]):
            for m in group_members(conn, new_id):
                touch_item(conn, m["id"], _who(actor))
        elif tbl == "photos" and after and after.get("item_id") is not None:
            _touch_with_group(conn, after["item_id"], _who(actor))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return new_id


def _cascade_refs(conn, tbl, row_id, children) -> list[list]:
    """지우면 NULL 이 되는 참조: [표, id, 칸, 옛 값] (되돌리기 때 그대로 복원)."""
    refs: list[list] = []
    if tbl == "places":
        gone = {int(row_id)} | {int(p["id"]) for p in children.get("places", [])}
        for pid in sorted(gone):
            for t, col in (("items", "power_place_id"), ("items", "signal_place_id"),
                           ("groups", "power_place_id"), ("places", "parent_id")):
                for r in conn.execute(f"SELECT {PKS[t]} AS k FROM {t} WHERE {col}=?", (pid,)).fetchall():
                    if t == "places" and r["k"] in gone:
                        continue
                    refs.append([t, r["k"], col, pid])
    elif tbl == "groups":
        for r in conn.execute("SELECT id, seq FROM items WHERE group_id=? ORDER BY id", (row_id,)).fetchall():
            refs.append(["items", r["id"], "group_id", int(row_id)])
            if r["seq"] is not None:
                refs.append(["items", r["id"], "seq", r["seq"]])
    return refs


def delete(conn: sqlite3.Connection, tbl: str, row_id, actor: dict | None = None) -> None:
    _check(tbl)
    before = _get(conn, tbl, row_id)
    if before is None:
        return
    try:
        children = _child_rows(conn, tbl, row_id)
        refs = _cascade_refs(conn, tbl, row_id, children)
        _log(conn, tbl, row_id, "delete", {"row": before, "children": children, "refs": refs}, None, actor)
        for t, rid, col, _old in refs:
            conn.execute(f"UPDATE {t} SET {col}=NULL WHERE {PKS[t]}=?", (rid,))
        for t, rid, col, _old in refs:
            if t == "items":
                touch_item(conn, rid, _who(actor))
            elif t == "groups" and col == "power_place_id":  # 그룹 전원이 바뀜 -> 구성원 touch
                for m in group_members(conn, rid):
                    touch_item(conn, m["id"], _who(actor))
        _delete_children(conn, tbl, row_id)
        conn.execute(f"DELETE FROM {tbl} WHERE {PKS[tbl]}=?", (row_id,))
        if tbl == "areas":
            reassign_all(conn)
        elif tbl == "photos" and before.get("item_id") is not None:
            # 사진 파일은 지우지 않는다: 되돌리기와, 같은 파일을 가리키는 다른 사진 줄(그룹에서 뺄 때 복사)이 쓴다
            _touch_with_group(conn, before["item_id"], _who(actor))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def _undo_insert(conn, rec, before, after) -> None:
    tbl, pk = rec["tbl"], PKS[rec["tbl"]]
    _delete_children(conn, tbl, after[pk])
    if tbl == "groups":  # 아직 이 그룹을 가리키는 항목은 그룹에서 뺀다
        conn.execute("UPDATE items SET group_id=NULL, seq=NULL WHERE group_id=?", (after[pk],))
    conn.execute(f"DELETE FROM {tbl} WHERE {pk}=?", (after[pk],))


def _restore_item(conn, before: dict, after: dict | None) -> None:
    """항목 줄에서 그 기록이 바꾼 칸만 되돌리고(남이 나중에 바꾼 위치·순번 등은 그대로),
    그룹 규칙을 다시 맞춘다: 그룹에 다시 들어가면 그룹 값으로, 그룹 안에서 공유 칸을 되돌리면 그룹 전체에."""
    cur = _get(conn, "items", before["id"])
    if cur is None:
        return
    cols = [k for k in before if k != "id" and (after is None or after.get(k) != before[k])]
    if not cols:
        return
    _update(conn, "items", {"id": before["id"], **{k: before[k] for k in cols}})
    group_write(conn, cur, before["id"], copy_on_leave=False)


def _undo_update(conn, rec, before, after) -> None:
    if rec["tbl"] == "items":
        _restore_item(conn, before, after)
    else:
        _update(conn, rec["tbl"], before)


def _undo_delete(conn, rec, before, after) -> None:
    _insert(conn, rec["tbl"], before["row"])
    for child, rows in before["children"].items():
        for r in rows:
            _insert(conn, child, r)
    for t, rid, col, old in before.get("refs") or []:
        conn.execute(f"UPDATE {t} SET {col}=? WHERE {PKS[t]}=?", (old, rid))
    if rec["tbl"] == "items":  # 아직 있는 그룹으로 되살아나면 그룹의 지금 값으로
        group_write(conn, None, before["row"]["id"], copy_on_leave=False)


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


def replace_group_specs(conn: sqlite3.Connection, group_id: int, specs: list[tuple[str, str]],
                        actor: dict | None = None) -> None:
    """그룹 사양표를 통째로 바꾼다. 기록 한 건, 그룹 모터 전부 touch."""
    before = _group_specs_list(conn, group_id)
    after = [{"label": l, "value": v} for l, v in specs]
    try:
        _write_group_specs(conn, group_id, after)
        _log(conn, "group_specs", group_id, "replace", before, after, actor)
        for m in group_members(conn, group_id):
            touch_item(conn, m["id"], _who(actor))
        bump_rev(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def _group_specs_list(conn, group_id) -> list[dict]:
    return [{"label": r["label"], "value": r["value"]} for r in conn.execute(
        "SELECT label, value FROM group_specs WHERE group_id=? ORDER BY ord", (group_id,))]


def _write_group_specs(conn, group_id, specs) -> None:
    conn.execute("DELETE FROM group_specs WHERE group_id=?", (group_id,))
    for i, s in enumerate(specs):
        conn.execute("INSERT INTO group_specs(group_id, ord, label, value) VALUES (?,?,?,?)",
                     (group_id, i, s["label"], s["value"]))


def _undo_group_specs_replace(conn, rec, before, after) -> None:
    _write_group_specs(conn, int(rec["row_id"]), before or [])


def group_members(conn: sqlite3.Connection, group_id) -> list[dict]:
    return [dict(r) for r in conn.execute(
        "SELECT id, tag, seq, x, y, area_id FROM items WHERE group_id=? "
        "ORDER BY seq IS NULL, seq, id", (group_id,))]


def seq_conflicts(conn: sqlite3.Connection, group_id) -> list[int]:
    return [r["seq"] for r in conn.execute(
        "SELECT seq FROM items WHERE group_id=? AND seq IS NOT NULL "
        "GROUP BY seq HAVING COUNT(*)>1 ORDER BY seq", (group_id,))]


def norm_key(s) -> str:
    return "" if s is None else str(s).strip().casefold()


def name_taken(conn: sqlite3.Connection, tbl: str, row: dict) -> bool:
    """겹침 금지 검사(자기 id 제외). items=태그 전체, groups=이름, places=종류별 이름(판넬은 전기실+이름+번호)."""
    me = row.get("id")
    if tbl == "items":
        key = norm_key(row.get("tag"))
        if not key:
            return False
        grp = row.get("group_id")  # 같은 그룹 모터는 태그를 함께 쓴다
        return any(norm_key(r["tag"]) == key and r["id"] != me and (grp is None or r["group_id"] != grp)
                   for r in conn.execute("SELECT id, tag, group_id FROM items"))
    if tbl == "groups":
        key = norm_key(row.get("name"))
        if not key:
            return False
        return any(norm_key(r["name"]) == key and r["id"] != me
                   for r in conn.execute("SELECT id, name FROM groups"))
    if tbl == "places":
        cur = _get(conn, "places", me) if me is not None else None
        full = {**(cur or {}), **row}
        key = norm_key(full.get("name"))
        kind = full.get("kind")
        if not key:
            return False
        for r in conn.execute("SELECT * FROM places WHERE kind=?", (kind,)):
            if r["id"] == me or norm_key(r["name"]) != key:
                continue
            if kind == "elec_panel" and (r["room_id"] != full.get("room_id")
                                         or norm_key(r["number"]) != norm_key(full.get("number"))):  # 문자열(공백 뗀) 비교
                continue
            return True
        return False
    raise ValueError(f"unknown table: {tbl}")


def effective(conn: sqlite3.Connection, item_id: int) -> dict:
    """그룹 모터면 그룹 사양·그룹 전원, 아니면 항목 자신의 것."""
    it = conn.execute("SELECT group_id, power_place_id FROM items WHERE id=?", (item_id,)).fetchone()
    if it is None:
        raise KeyError(item_id)
    g = None
    if it["group_id"] is not None:
        g = conn.execute("SELECT id, name, power_place_id, note FROM groups WHERE id=?",
                         (it["group_id"],)).fetchone()
    if g is not None:
        return {"specs": _group_specs_list(conn, g["id"]), "spec_owner": "group",
                "power_place_id": g["power_place_id"],
                "group": {"id": g["id"], "name": g["name"], "note": g["note"]}}
    return {"specs": _specs_list(conn, item_id), "spec_owner": "item",
            "power_place_id": it["power_place_id"], "group": None}


def _undo_touch_ids(conn, rec, before, after) -> list[int]:
    """되돌림으로 값이 바뀐 다른 항목(그룹 모터, 참조가 복원된 항목)."""
    ids: list[int] = []
    tbl = rec["tbl"]
    if tbl == "groups" and rec["action"] in ("insert", "update"):
        ids += [m["id"] for m in group_members(conn, rec["row_id"])]
    elif tbl == "group_specs":
        ids += [m["id"] for m in group_members(conn, rec["row_id"])]
    if tbl == "items" and rec["action"] == "group_save":
        ids += [r["id"] for r in (before or {}).get("rows") or []]
        ids += (after or {}).get("touched") or []
    if tbl == "items":  # 되돌림이 그룹 전체에 맞춰 썼을 수 있다
        g = conn.execute("SELECT group_id FROM items WHERE id=?", (rec["row_id"],)).fetchone()
        if g is not None and g["group_id"] is not None:
            ids += [m["id"] for m in group_members(conn, g["group_id"])]
    elif tbl == "photos":  # 사진은 그룹 전체에 보인다
        item_id = _affected_item(rec, before, after)
        g = conn.execute("SELECT group_id FROM items WHERE id=?", (item_id,)).fetchone() if item_id else None
        if g is not None and g["group_id"] is not None:
            ids += [m["id"] for m in group_members(conn, g["group_id"])]
    if tbl == "import":
        rows = (after or {}).get("rows") or {}
        ids += [r["id"] for r in rows.get("items", [])]
        ids += (after or {}).get("touched") or []
        for r in rows.get("items", []):  # 되돌림이 기록 밖의 같은 그룹 멤버에도 썼을 수 있다
            g = conn.execute("SELECT group_id FROM items WHERE id=?", (r["id"],)).fetchone()
            if g is not None and g["group_id"] is not None:
                ids += [m["id"] for m in group_members(conn, g["group_id"])]
        ids += [int(i) for i in (after or {}).get("specs") or {}]
        for g in rows.get("groups", []):
            ids += [m["id"] for m in group_members(conn, g["id"])]
        for gid in (after or {}).get("group_specs") or {}:
            ids += [m["id"] for m in group_members(conn, int(gid))]
    if rec["action"] == "delete":
        for r in (before or {}).get("refs") or []:
            if r[0] == "items":
                ids.append(r[1])
            elif r[0] == "groups" and r[2] == "power_place_id":
                ids += [m["id"] for m in group_members(conn, r[1])]
    return ids


def _restore_items(conn, befores: list[dict], afters: list[dict]) -> None:
    """한 기록이 바꾼 여러 항목을 함께 되돌린다: 그 기록이 바꾼 칸만(남이 나중에 바꾼 칸은 그대로).
    기록에 함께 든 멤버끼리는 서로 덮지 않고 각자 이전 값으로(옛 그룹은 멤버마다 값이 다를 수 있다).
    기록 밖의 같은 그룹 멤버는: 되돌려 그룹에 다시 들어간 항목은 그들의 지금 값을 받고,
    그룹 안에서 되돌린 공유 칸은 그들에게도 쓴다(그룹 값이 갈라지지 않게)."""
    after_by = {a["id"]: a for a in afters}
    ids = {b["id"] for b in befores}
    done: list[tuple[dict, list[str]]] = []
    for b in befores:
        cur = _get(conn, "items", b["id"])
        if cur is None:
            continue
        a = after_by.get(b["id"])
        cols = [k for k in b if k != "id" and (a is None or a.get(k) != b[k])]
        if cols:
            _update(conn, "items", {"id": b["id"], **{k: b[k] for k in cols}})
            done.append((cur, cols))
    for cur, cols in done:
        now = _get(conn, "items", cur["id"])
        g = now["group_id"]
        if g is None:
            continue
        others = [dict(m) for m in conn.execute("SELECT * FROM items WHERE group_id=? ORDER BY seq IS NULL, seq, id",
                                                (g,)) if m["id"] not in ids]
        if not others:
            continue
        if g != cur["group_id"]:  # 다시 들어간 그룹의 지금 값으로
            _set_shared(conn, now["id"], others[0])
            continue
        for m in others:
            diff = [f for f in GROUP_SHARED if f in cols and m[f] != now[f]]
            if diff:
                _set_shared(conn, m["id"], now, diff)


def _undo_import(conn, rec, before, after) -> None:
    """엑셀 올리기 한 건: 바뀐 줄은 이전 값으로(항목은 바꾼 칸만), 새로 생긴 줄은 지운다."""
    for tbl in ("places", "groups"):
        for row in (before.get("rows") or {}).get(tbl, []):
            _update(conn, tbl, row)
    _restore_items(conn, (before.get("rows") or {}).get("items", []), (after.get("rows") or {}).get("items", []))
    for oid, specs in (before.get("specs") or {}).items():
        _write_specs(conn, int(oid), specs)
    for oid, specs in (before.get("group_specs") or {}).items():
        _write_group_specs(conn, int(oid), specs)
    for pid in after.get("photos_added") or []:
        conn.execute("DELETE FROM photos WHERE id=?", (pid,))
    for r in before.get("photos_removed") or []:
        _insert(conn, "photos", r)
    for tbl, ids in (after.get("created") or {}).items():
        for i in ids:
            if tbl == "groups":  # 아직 이 그룹을 가리키는 항목은 그룹에서 뺀다
                conn.execute("UPDATE items SET group_id=NULL, seq=NULL WHERE group_id=?", (i,))
            conn.execute(f"DELETE FROM {tbl} WHERE id=?", (i,))


def _undo_group_save(conn, rec, before, after) -> None:
    """그룹 쓰기 한 번: 영향 받은 항목 줄을 전부 이전 값으로, 복사한 사양·사진은 되돌린다."""
    for oid, specs in (before.get("specs") or {}).items():
        _write_specs(conn, int(oid), specs)
    for pid in (after or {}).get("photos_added") or []:
        conn.execute("DELETE FROM photos WHERE id=?", (pid,))
    for r in before.get("photos_removed") or []:
        _insert(conn, "photos", r)
    after_rows = {r["id"]: r for r in (after or {}).get("rows") or []}
    for row in before.get("rows") or []:  # 다른 멤버 줄은 id + 바꾼 공유 칸만 담겨 있다
        _restore_item(conn, row, after_rows.get(row["id"]))


# 새 기록 종류(예: specs 'replace')는 여기에 (tbl, action) 또는 action 으로 더한다.
UNDO_HANDLERS = {
    "insert": _undo_insert,
    "update": _undo_update,
    "delete": _undo_delete,
    ("specs", "replace"): _undo_specs_replace,
    ("group_specs", "replace"): _undo_group_specs_replace,
    ("import", "apply"): _undo_import,
    ("items", "group_save"): _undo_group_save,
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
        touch_ids = []
        if rec["tbl"] == "groups" and rec["action"] == "insert":
            touch_ids = _undo_touch_ids(conn, rec, before, after)  # 그룹이 사라지기 전 구성원
        handler(conn, rec, before, after)
        if rec["tbl"] == "areas":
            reassign_all(conn)
        item_id = _affected_item(rec, before, after)
        if item_id is not None:
            touch_item(conn, item_id, _who(actor))  # 항목이 이미 없으면 아무 일 없음
        if not touch_ids:
            touch_ids = _undo_touch_ids(conn, rec, before, after)
        for i in set(touch_ids):
            touch_item(conn, i, _who(actor))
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
    eff = effective(conn, item_id)
    d["group"] = eff["group"]
    d["effective_specs"] = eff["specs"]
    d["spec_owner"] = eff["spec_owner"]
    d["power_place_id"] = eff["power_place_id"]
    d["placed"] = d["x"] is not None and d["y"] is not None
    if d["group_id"] is not None:  # 그룹 모터: 멤버 전체 사진(같은 파일 한 번)
        d["photos"] = [{k: p[k] for k in ("id", "kind", "file", "thumb", "ord")}
                       for p in _group_photos(conn, d["group_id"])]
    else:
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
        f"SELECT id, area_id, kind, tag, x, y, part_no, seq, group_id FROM items "
        f"WHERE {tag} LIKE ? ESCAPE '\\' OR {part} LIKE ? ESCAPE '\\' ORDER BY tag, id LIMIT ?",
        (pat, ppat, limit))
    out = [dict(r) for r in rows]
    for o in out:
        o["placed"] = o["x"] is not None and o["y"] is not None
    return out
