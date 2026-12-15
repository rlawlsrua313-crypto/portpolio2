"""편집 규칙(서버 편집 경로와 엑셀 올리기가 함께 쓴다). 위반하면 ValueError(한국어 문구)."""
from __future__ import annotations

import sqlite3

import map_db
import map_places

INT_MAX = 2 ** 63 - 1
BAD_REQUEST = "잘못된 요청"


def is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and -INT_MAX <= v <= INT_MAX


NUMBER_MAX = 20


def norm_number(v) -> str:
    """판넬 번호는 어디서나 문자열: 앞뒤 공백을 떼고, 비면 안 되며, 20자까지."""
    if isinstance(v, bool) or not isinstance(v, (str, int)):
        raise ValueError(BAD_REQUEST)
    s = str(v).strip()
    if not s:
        raise ValueError("판넬 번호를 쓰세요")
    if len(s) > NUMBER_MAX:
        raise ValueError("판넬 번호는 20자까지입니다")
    return s


def place_kind(conn: sqlite3.Connection, pid) -> str:
    if not is_int(pid):
        raise ValueError(BAD_REQUEST)
    r = conn.execute("SELECT kind FROM places WHERE id=?", (pid,)).fetchone()
    if r is None:
        raise ValueError("없는 장소입니다")
    return r["kind"]


def check_power(conn, pid) -> None:
    if pid is not None and place_kind(conn, pid) not in ("mpp", "elec_panel"):
        raise ValueError("전원은 MPP 또는 전기실 판넬만 됩니다")


def check_item(conn: sqlite3.Connection, merged: dict, check_tag: bool = True) -> None:
    """저장할 항목(합친 행)의 규칙. check_tag=False 면 태그 겹침은 보지 않는다(옛 중복 태그 이동용)."""
    if check_tag and map_db.name_taken(
            conn, "items", {"id": merged.get("id"), "tag": merged.get("tag"), "group_id": merged.get("group_id")}):
        raise ValueError("이미 있는 태그입니다")
    motor = merged.get("kind") == "motor"
    if not motor and any(merged.get(k) is not None for k in ("group_id", "seq", "power_place_id")):
        raise ValueError("모터만 그룹·순번·전원을 가질 수 있습니다")
    if motor and merged.get("signal_place_id") is not None:
        raise ValueError("센서만 신호 장소를 가질 수 있습니다")
    if merged.get("group_id") is not None:
        if not is_int(merged["group_id"]):
            raise ValueError(BAD_REQUEST)
        if conn.execute("SELECT 1 FROM groups WHERE id=?", (merged["group_id"],)).fetchone() is None:
            raise ValueError("없는 그룹입니다")
    if merged.get("seq") is not None and (not is_int(merged["seq"]) or merged["seq"] < 1):
        raise ValueError("순번은 1 이상의 정수여야 합니다")
    if merged.get("seq") is not None and merged.get("group_id") is None:
        raise ValueError("순번은 그룹 모터만 쓸 수 있습니다")
    check_power(conn, merged.get("power_place_id"))
    sp = merged.get("signal_place_id")
    if sp is not None and place_kind(conn, sp) not in ("terminal_box", "rio"):
        raise ValueError("신호 장소는 단자박스 또는 RIO만 됩니다")


def check_place(conn: sqlite3.Connection, row: dict, cur: dict | None, check_name: bool = True) -> None:
    """row = 들어온 칸, cur = 기존 행(없으면 새 장소)."""
    merged = {**(cur or {}), **row}
    if not (merged.get("name") or "").strip():
        raise ValueError("이름을 쓰세요")
    if merged.get("kind") != "elec_panel" and merged.get("room_id") is not None:
        raise ValueError("전기실 판넬만 전기실을 고를 수 있습니다")
    if (merged.get("x") is None) != (merged.get("y") is None):
        raise ValueError("x, y 는 함께 있어야 합니다")
    if row.get("number") is not None:
        norm_number(row["number"])
    map_places.validate_place(conn, row, cur)
    if check_name and map_db.name_taken(
            conn, "places", {**row, "id": (cur or {}).get("id"), "kind": merged.get("kind")}):
        raise ValueError("이미 있는 장소 이름입니다")


def check_group(conn: sqlite3.Connection, row: dict, cur: dict | None, check_name: bool = True) -> None:
    merged = {**(cur or {}), **row}
    if not (merged.get("name") or "").strip():
        raise ValueError("그룹 이름을 쓰세요")
    if check_name and map_db.name_taken(conn, "groups", {**row, "id": (cur or {}).get("id")}):
        raise ValueError("이미 있는 그룹 이름입니다")
    check_power(conn, merged.get("power_place_id"))
