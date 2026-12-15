"""변경 일지: 트리거가 바뀐 줄을 `changes` 에 적고, 브라우저는 since 이후만 받는다."""
from __future__ import annotations

import json
import sqlite3

import map_places

# (DB 표, 기록 이름, 줄 번호 칸)
TARGETS = [
    ("areas", "areas", "id"),
    ("items", "items", "id"),
    ("places", "places", "id"),
    ("groups", "groups", "id"),
    ("warehouses", "warehouses", "id"),
    ("walk_nodes", "nodes", "id"),
    ("walk_edges", "edges", "id"),
    ("drawing", "drawing", "id"),
    ("specs", "specs", "item_id"),
    ("photos", "photos", "item_id"),
    ("group_specs", "group_specs", "group_id"),
    ("part_storage", "part_storage", "part_no"),
    ("stock", "stock", "part_no"),
]
MAP_KEYS = ("areas", "items", "places", "groups", "warehouses", "nodes", "edges")

_TABLE = """
CREATE TABLE IF NOT EXISTS changes(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, row_id TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0);
"""


def _trigger(name, event, tbl, log, ref, col, deleted, when=""):
    return (f"CREATE TRIGGER IF NOT EXISTS {name} AFTER {event} ON {tbl}{when} BEGIN "
            f"INSERT INTO changes(tbl, row_id, deleted) VALUES ('{log}', {ref}.{col}, {deleted}); END;")


def install(conn: sqlite3.Connection) -> None:
    conn.executescript(_TABLE)
    for tbl, log, col in TARGETS:
        for ev, ref, dele in (("INSERT", "NEW", 0), ("UPDATE", "NEW", 0), ("DELETE", "OLD", 1)):
            conn.execute(_trigger(f"chg_{tbl}_{ev.lower()}", ev, tbl, log, ref, col, dele))
    for ev, ref, dele in (("INSERT", "NEW", 0), ("UPDATE", "NEW", 0), ("DELETE", "OLD", 1)):
        conn.execute(
            f"CREATE TRIGGER IF NOT EXISTS chg_meta_{ev.lower()} AFTER {ev} ON meta "
            f"WHEN {ref}.key='stock_fetched_at' BEGIN "
            f"INSERT INTO changes(tbl, row_id, deleted) VALUES ('stock_meta', '0', {dele}); END;")


def current_seq(conn: sqlite3.Connection) -> int:
    r = conn.execute("SELECT MAX(seq) FROM changes").fetchone()[0]
    if r is not None:
        return r
    r = conn.execute("SELECT seq FROM sqlite_sequence WHERE name='changes'").fetchone()
    return r[0] if r else 0


def prune(conn: sqlite3.Connection, keep: int = 50000) -> int:
    row = conn.execute("SELECT seq FROM changes ORDER BY seq DESC LIMIT 1 OFFSET ?",
                       (max(keep, 1) - 1,)).fetchone()
    if row is None:
        return 0
    n = conn.execute("DELETE FROM changes WHERE seq < ?", (row[0],)).rowcount
    conn.commit()
    return n


# ---- 줄 만들기 (/api/map 과 같은 함수) ----

def _num_str(v):
    return None if v is None else str(v)


def area_row(conn, r) -> dict:
    return {"id": r["id"], "name": r["name"], "color": r["color"],
            "kind": r["kind"], "parent_id": r["parent_id"],
            "points": json.loads(r["points_json"] or "[]")}


def warehouse_row(conn, r) -> dict:
    return {"id": r["id"], "name": r["name"], "note": r["note"], "x": r["x"], "y": r["y"],
            "points": json.loads(r["points_json"] or "[]")}


def node_row(conn, r) -> dict:
    return {"id": r["id"], "x": r["x"], "y": r["y"]}


def edge_row(conn, r) -> dict:
    return {"id": r["id"], "a": r["a"], "b": r["b"]}


def group_row(conn, r) -> dict:
    return {"id": r["id"], "name": r["name"], "power_place_id": r["power_place_id"]}


def place_row(conn, r) -> dict:
    p = dict(r)
    if p["kind"] == "elec_panel":
        room = conn.execute("SELECT x, y FROM places WHERE id=?", (p["room_id"],)).fetchone()
        placed = room is not None and room["x"] is not None and room["y"] is not None
    else:
        placed = p["x"] is not None and p["y"] is not None
    return {"id": p["id"], "kind": p["kind"], "name": p["name"], "number": _num_str(p["number"]),
            "room_id": p["room_id"], "parent_id": p["parent_id"], "x": p["x"],
            "y": p["y"], "display": map_places.display_name(conn, p["id"]),
            "placed": placed}


def item_row(conn, r) -> dict:
    return {"id": r["id"], "kind": r["kind"], "tag": r["tag"], "x": r["x"], "y": r["y"],
            "area_id": r["area_id"], "group_id": r["group_id"], "seq": r["seq"]}


_ROW = {"areas": ("areas", area_row), "items": ("items", item_row), "places": ("places", place_row),
        "groups": ("groups", group_row), "warehouses": ("warehouses", warehouse_row),
        "nodes": ("walk_nodes", node_row), "edges": ("walk_edges", edge_row)}


def all_items(conn) -> list[dict]:
    return [item_row(conn, r) for r in conn.execute(
        "SELECT id, kind, tag, x, y, area_id, group_id, seq FROM items ORDER BY tag, id")]


def _empty() -> dict:
    return {"upserts": {k: [] for k in MAP_KEYS}, "deletes": {k: [] for k in MAP_KEYS},
            "detail": {"items": [], "groups": [], "places": []},
            "stock_changed": False, "drawing_changed": False}


def since(conn: sqlite3.Connection, seq: int) -> dict:
    cur = current_seq(conn)
    oldest = conn.execute("SELECT MIN(seq) FROM changes").fetchone()[0]
    stale = seq > cur or (oldest is not None and seq < oldest - 1) or (oldest is None and seq < cur)
    out = {"seq": cur, "full": stale, **_empty()}
    if stale:
        return out
    ids: dict[str, set] = {}
    gone: dict[str, set] = {}
    for r in conn.execute(
            "SELECT tbl, row_id, MAX(seq) AS s, deleted FROM changes WHERE seq > ? AND seq <= ? "
            "GROUP BY tbl, row_id", (seq, cur)):
        # SQLite: MAX() 와 같이 고른 deleted 는 마지막 기록의 값이다
        (gone if r["deleted"] else ids).setdefault(r["tbl"], set()).add(r["row_id"])
    touched = lambda t: ids.get(t, set()) | gone.get(t, set())  # noqa: E731

    def ints(t, pool):
        return sorted(int(v) for v in pool.get(t, ()))

    up_ids = {k: set(ints(k, ids)) for k in MAP_KEYS}
    # 전기실이 바뀌면 그 방의 판넬 줄도 다시
    rooms = [i for i in up_ids["places"] if conn.execute(
        "SELECT 1 FROM places WHERE id=? AND kind='elec_room'", (i,)).fetchone()]
    panels: set = set()
    for room in rooms:
        panels |= {r[0] for r in conn.execute(
            "SELECT id FROM places WHERE kind='elec_panel' AND room_id=?", (room,))}
    up_ids["places"] |= panels
    for k in MAP_KEYS:
        tbl, fn = _ROW[k]
        for i in sorted(up_ids[k]):
            r = conn.execute(f"SELECT * FROM {tbl} WHERE id=?", (i,)).fetchone()
            if r is None:
                out["deletes"][k].append(i)
            else:
                out["upserts"][k].append(fn(conn, r))
        for i in ints(k, gone):
            if i not in up_ids[k] and i not in out["deletes"][k]:
                out["deletes"][k].append(i)
        out["deletes"][k].sort()

    det_items = {r["id"] for r in out["upserts"]["items"]}
    det_groups = {g["id"] for g in out["upserts"]["groups"]}
    det_items |= set(ints("specs", ids)) | set(ints("specs", gone))
    det_items |= set(ints("photos", ids)) | set(ints("photos", gone))
    det_groups |= set(ints("group_specs", ids)) | set(ints("group_specs", gone))
    for g in sorted(det_groups):
        det_items |= {r[0] for r in conn.execute("SELECT id FROM items WHERE group_id=?", (g,))}
    for part in touched("part_storage") | touched("stock"):
        det_items |= {r[0] for r in conn.execute("SELECT id FROM items WHERE part_no=?", (part,))}
    exist = {r[0] for r in conn.execute("SELECT id FROM items")} if det_items else set()
    out["detail"]["items"] = sorted(det_items & exist)
    out["detail"]["groups"] = sorted(g for g in det_groups if conn.execute(
        "SELECT 1 FROM groups WHERE id=?", (g,)).fetchone())
    out["detail"]["places"] = sorted(r["id"] for r in out["upserts"]["places"])
    out["stock_changed"] = bool(touched("stock") or touched("stock_meta"))
    out["drawing_changed"] = bool(touched("drawing"))
    return out
