"""장소(MPP·전기실·전기실 판넬·단자박스·RIO) 규칙과 위치 사슬."""
from __future__ import annotations

import sqlite3

KINDS = ("mpp", "elec_room", "elec_panel", "terminal_box", "rio")
KIND_LABEL = {"mpp": "MPP", "elec_room": "전기실", "elec_panel": "전기실판넬",
              "terminal_box": "단자박스", "rio": "RIO"}
MAX_HOPS = 5


def _place(conn, pid) -> dict | None:
    if pid is None:
        return None
    r = conn.execute("SELECT * FROM places WHERE id=?", (pid,)).fetchone()
    return dict(r) if r else None


def validate_place(conn: sqlite3.Connection, row: dict, existing: dict | None) -> None:
    """저장할 장소 행의 규칙을 검사한다. 위반 시 ValueError(한국어 문구)."""
    merged = {**(existing or {}), **row}
    kind = merged.get("kind")
    if kind not in KINDS:
        raise ValueError("알 수 없는 장소 종류입니다")
    if existing is not None and kind != existing.get("kind"):
        raise ValueError("장소 종류는 바꿀 수 없습니다")
    parent = _place(conn, merged.get("parent_id")) if merged.get("parent_id") is not None else None
    has_parent = merged.get("parent_id") is not None
    if kind == "mpp":
        if has_parent and (parent is None or parent["kind"] != "elec_panel"):
            raise ValueError("MPP의 상위는 전기실 판넬만 됩니다")
    elif kind == "terminal_box":
        if has_parent and (parent is None or parent["kind"] != "rio"):
            raise ValueError("단자박스의 상위는 RIO만 됩니다")
    elif has_parent:
        raise ValueError("이 종류는 상위를 가질 수 없습니다")
    if kind == "elec_panel":
        room = _place(conn, merged.get("room_id"))
        if room is None or room["kind"] != "elec_room":
            raise ValueError("전기실 판넬은 전기실을 골라야 합니다")
        if merged.get("x") is not None or merged.get("y") is not None:
            raise ValueError("전기실 판넬은 도면에 놓지 않습니다")


def display_name(conn: sqlite3.Connection, place_id) -> str:
    p = _place(conn, place_id)
    if p is None:
        return ""
    return _display(conn, p)


def _display(conn, p: dict) -> str:
    if p["kind"] != "elec_panel":
        return p["name"] or ""
    room = _place(conn, p["room_id"])
    label = p["name"] or ""
    if p["number"] is not None and str(p["number"]).strip():
        label += f" {str(p['number']).strip()}번"
    return f"{room['name']} · {label}" if room else label


def chain(conn: sqlite3.Connection, place_id) -> list[dict]:
    """고른 장소부터 상위 순으로. 전기실 판넬의 x,y 는 그 전기실의 것."""
    out: list[dict] = []
    seen: set = set()
    cur = _place(conn, place_id)
    while cur is not None and cur["id"] not in seen and len(out) < MAX_HOPS:
        seen.add(cur["id"])
        x, y = cur["x"], cur["y"]
        if cur["kind"] == "elec_panel":
            room = _place(conn, cur["room_id"])
            x, y = (room["x"], room["y"]) if room else (None, None)
        out.append({"id": cur["id"], "kind": cur["kind"], "name": cur["name"],
                    "display": _display(conn, cur), "x": x, "y": y,
                    "placed": x is not None and y is not None})
        cur = _place(conn, cur["parent_id"])
    return out
