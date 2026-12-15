"""엑셀 내보내기·올리기: 읽기, 미리 보기(비교), 한 트랜잭션 적용, 되돌리기 처리기."""
from __future__ import annotations

import io
import json
import sqlite3
from datetime import datetime

from openpyxl import Workbook, load_workbook
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

import map_db
import map_places
import map_rules

SHEETS = {
    "모터센서": ["ID", "종류", "태그", "품번", "그룹", "순번", "전원", "신호장소", "비고", "배치", "소속설비"],
    "그룹": ["ID", "이름", "전원", "비고"],
    "장소": ["ID", "종류", "이름", "번호", "전기실", "상위", "비고", "배치"],
    "사양": ["대상종류", "대상", "순서", "항목", "값"],
}
OPTIONAL_COLS = {"ID", "배치", "소속설비"}  # 없어도 되는 열(내보내기 전용·손으로 만든 양식)
WIDTHS = {"ID": 7, "종류": 11, "태그": 18, "품번": 14, "그룹": 16, "순번": 7, "전원": 22,
          "신호장소": 18, "비고": 26, "배치": 11, "소속설비": 18, "이름": 20, "번호": 7,
          "전기실": 16, "상위": 22, "대상종류": 10, "대상": 18, "순서": 7, "항목": 18, "값": 24}
ITEM_KIND = {"모터": "motor", "센서": "sensor"}
ITEM_LABEL = {v: k for k, v in ITEM_KIND.items()}
PLACE_KIND = {v: k for k, v in map_places.KIND_LABEL.items()}  # 한글 -> DB 값
STAGE = {"elec_room": 0, "elec_panel": 1, "rio": 2, "mpp": 3, "terminal_box": 3}
CLEAR = "-"
CONFLICT = "데이터가 바뀌었습니다. 미리 보기를 다시 하세요"
HEAD_FILL = PatternFill("solid", fgColor="005EAF")  # 머리 줄: 로고 파랑 칠, 흰 굵은 글자, 가운데, 얇은 테두리
HEAD_FONT = Font(bold=True, color="FFFFFF")
HEAD_ALIGN = Alignment(horizontal="center", vertical="center")
_HEAD_SIDE = Side(style="thin", color="C9D1DA")
HEAD_BORDER = Border(left=_HEAD_SIDE, right=_HEAD_SIDE, top=_HEAD_SIDE, bottom=_HEAD_SIDE)
HEAD_HEIGHT = 22
ITEM_COLS = {"tag": "태그", "part_no": "품번", "group_id": "그룹", "seq": "순번",
             "power_place_id": "전원", "signal_place_id": "신호장소", "note": "비고"}


class LockLost(Exception):
    """적용 직전에 편집 권한이 없어짐."""


class ImportConflict(Exception):
    """미리 본 뒤 데이터가 바뀌어 같은 결과가 나오지 않음."""


# ---------------------------------------------------------------- 내보내기

def _display_map(conn) -> dict[int, str]:
    return {r["id"]: map_places._display(conn, dict(r)) for r in conn.execute("SELECT * FROM places")}


def export_xlsx(conn: sqlite3.Connection, order: dict[str, list[str]] | None = None) -> bytes:
    """order: 시트 -> 앞에 둘 열 이름 순서(목록 표 순서). ID 는 늘 맨 앞, 빠진 열은 기본 순서로 뒤에.
    없거나 잘못된 값은 기본 순서. 사양 시트는 늘 기본."""
    disp = _display_map(conn)
    places = [dict(r) for r in conn.execute("SELECT * FROM places ORDER BY id")]
    groups = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM groups ORDER BY id")}
    areas = {r["id"]: dict(r) for r in conn.execute("SELECT id, name, kind FROM areas")}
    rows: dict[str, list[list]] = {k: [] for k in SHEETS}
    spec_rows: list[list] = []
    for it in conn.execute("SELECT * FROM items ORDER BY id"):
        it = dict(it)
        g = groups.get(it["group_id"]) if it["group_id"] is not None else None
        placed = it["x"] is not None and it["y"] is not None
        area = areas.get(it["area_id"])
        rows["모터센서"].append([
            it["id"], ITEM_LABEL.get(it["kind"], it["kind"]), it["tag"], it["part_no"],
            g["name"] if g else None, it["seq"],
            None if g else disp.get(it["power_place_id"]),  # 그룹 모터는 그룹 전원(R4)
            disp.get(it["signal_place_id"]), it["note"],
            "배치됨" if placed else "배치 안 됨",
            area["name"] if placed and area and area["kind"] == "equipment" else None])
        if g is None and (it["tag"] or "").strip():  # 태그 없는 항목은 사양 줄이 가리킬 수 없다
            for i, s in enumerate(conn.execute(
                    "SELECT label, value FROM specs WHERE item_id=? ORDER BY ord", (it["id"],)), 1):
                spec_rows.append([ITEM_LABEL.get(it["kind"], "모터"), it["tag"], i, s["label"], s["value"]])
    for g in groups.values():
        rows["그룹"].append([g["id"], g["name"], disp.get(g["power_place_id"]), g["note"]])
        for i, s in enumerate(conn.execute(
                "SELECT label, value FROM group_specs WHERE group_id=? ORDER BY ord", (g["id"],)), 1):
            spec_rows.append(["그룹", g["name"], i, s["label"], s["value"]])
    for p in places:
        if p["kind"] == "elec_panel":
            room = next((c for c in places if c["id"] == p["room_id"]), None)
            placed = room is not None and room["x"] is not None and room["y"] is not None
        else:
            placed = p["x"] is not None and p["y"] is not None
        rows["장소"].append([
            p["id"], map_places.KIND_LABEL.get(p["kind"], p["kind"]), p["name"],
            None if p["number"] is None else str(p["number"]),
            disp.get(p["room_id"]), disp.get(p["parent_id"]), p["note"],
            "배치됨" if placed else "배치 안 됨"])
    rows["사양"] = spec_rows
    wb = Workbook()
    wb.remove(wb.active)
    for name, base in SHEETS.items():
        headers = _ordered(name, order)
        pick = [base.index(h) for h in headers]
        ws = wb.create_sheet(name)
        ws.append(headers)
        _style_head(ws)
        for i, h in enumerate(headers, 1):
            ws.column_dimensions[ws.cell(1, i).column_letter].width = WIDTHS.get(h, 14)
        for r in rows[name]:
            ws.append([_cell(r[j]) for j in pick])
            for c in ws[ws.max_row]:
                if isinstance(c.value, str) and c.value.startswith("="):
                    c.data_type = "s"  # 수식이 아니라 글자로 둔다
        ws.auto_filter.ref = ws.dimensions
        if headers[0] == "ID":
            ws["A1"].comment = Comment("고치지 마세요", "도면 매핑")
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def _ordered(name: str, order) -> list[str]:
    """시트 name 의 머리 줄: ID 맨 앞, 다음은 order[name] 에 있는 그 시트 열, 나머지는 기본 순서."""
    base = SHEETS[name]
    want = order.get(name) if isinstance(order, dict) and name != "사양" else None
    if not isinstance(want, list):
        return list(base)
    head = ["ID"] if "ID" in base else []
    for h in want:
        if isinstance(h, str) and h in base and h not in head:
            head.append(h)
    return head + [h for h in base if h not in head]


def _style_head(ws):
    for c in ws[1]:
        c.fill, c.font, c.alignment, c.border = HEAD_FILL, HEAD_FONT, HEAD_ALIGN, HEAD_BORDER
    ws.row_dimensions[1].height = HEAD_HEIGHT
    ws.freeze_panes = "A2"


def _cell(v):
    return v if v is None or isinstance(v, int) else str(v)


# ---------------------------------------------------------------- 읽기

def _norm_cell(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, float):
        return int(v) if v.is_integer() else repr(v)
    if isinstance(v, int):
        return v
    if isinstance(v, datetime):
        return v.isoformat(sep=" ")
    s = str(v).strip()
    return s or None


class Sheets(dict):
    """read_xlsx 결과: 시트 -> 행 목록. order: 시트 -> 파일 머리 줄의 열 이름 순서."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.order: dict[str, list[str]] = {}


def read_xlsx(data: bytes) -> Sheets:
    try:
        wb = load_workbook(io.BytesIO(data), data_only=True)
    except Exception:
        raise ValueError("엑셀 파일(.xlsx)을 읽을 수 없습니다") from None
    for name in SHEETS:
        if name not in wb.sheetnames:
            raise ValueError(f"시트 {name} 이 없습니다")
    out = Sheets()
    for name, headers in SHEETS.items():
        ws = wb[name]
        head = [(_norm_cell(c.value), i) for i, c in enumerate(ws[1])] if ws.max_row >= 1 else []
        pos = {}
        for h, i in head:
            if isinstance(h, str) and h not in pos:
                pos[h] = i
        out.order[name] = list(pos)
        for h in headers:
            if h not in pos and h not in OPTIONAL_COLS:
                raise ValueError(f"시트 {name} 에 열 {h} 이 없습니다")
        lines = []
        for rn, row in enumerate(ws.iter_rows(min_row=2, values_only=True), 2):
            vals = {h: _norm_cell(row[pos[h]]) if h in pos and pos[h] < len(row) else None
                    for h in headers}
            if all(v is None for v in vals.values()):
                continue
            vals["_row"] = rn
            lines.append(vals)
        out[name] = lines
    return out


# ---------------------------------------------------------------- 올리기: 비교·적용 공통

def _to_int(v, msg: str, lo: int | None = None) -> int:
    """정수 칸 읽기: int 또는 아스키 숫자 문자열. 범위·형식이 틀리면 ValueError(msg)."""
    if isinstance(v, int) and not isinstance(v, bool):
        n = v
    elif isinstance(v, str) and v.isascii() and v.isdecimal():
        try:
            n = int(v)
        except ValueError:
            raise ValueError(msg) from None
    else:
        raise ValueError(msg)
    if not map_rules.is_int(n) or (lo is not None and n < lo):
        raise ValueError(msg)
    return n


def _eq(a, b) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return str(a) == str(b)


def _txt(v):
    return None if v is None else str(v)


class _Run:
    """sheets 를 열린 트랜잭션 안에서 DB 에 써 보며 비교 결과와 바뀐 줄을 모은다."""

    def __init__(self, conn, sheets, who: str | None = None):
        self.conn = conn
        self.who = who
        self.sheets = {n: [{k: (v.strip() or None) if isinstance(v, str) else v for k, v in r.items()}
                           for r in rows] for n, rows in sheets.items()}
        self.new, self.changed, self.errors = [], [], []
        self.same = 0
        # 바뀐 줄: tbl -> {id: [before|None, after]}
        self.rows = {"places": {}, "groups": {}, "items": {}}
        self.specs, self.group_specs = {}, {}  # id -> [before, after]
        self.entries: dict[tuple, dict] = {}
        self.seen: dict[str, set] = {}
        self.pdisp: dict[int, str] = {}
        self.pidx: dict[str, list[int]] = {}
        self.pkind: dict[int, str] = {}
        self.grp_idx: dict[str, int] = {}
        # 모터센서: 올리기 전 항목 줄, 올리기 전 태그 -> id 목록, 파일 행이 있는 항목 id -> 행 번호,
        # 그룹 공유로만 바뀐 항목 id -> 그렇게 만든 행 번호, 그룹에서 뺄 때 복사한 사진·사진만 받은 항목
        self.orig_items: dict[int, dict] = {}
        self.tag_ids: dict[str, list[int]] = {}
        self.item_rows: dict[int, int] = {}
        self.cause: dict[int, int] = {}
        self.photos_added: list[int] = []
        self.photos_removed: list[dict] = []
        self.touched: list[int] = []

    # -- 도우미
    def err(self, sheet, row, msg):
        self.errors.append({"sheet": sheet, "row": row, "message": f"{sheet} {row}행: {msg}"})

    def _mark(self, sheet, key, row, label):
        """같은 파일 안 겹침 검사. 겹치면 오류를 기록하고 True."""
        seen = self.seen.setdefault(sheet, set())
        if key in seen:
            self.err(sheet, row, f'같은 파일에 "{label}" 이 두 번 있습니다')
            return True
        seen.add(key)
        return False

    def reindex_places(self):
        self.pdisp, self.pidx, self.pkind = {}, {}, {}
        for r in self.conn.execute("SELECT * FROM places"):
            self._index_place(dict(r))

    def _index_place(self, p):
        pid = p["id"]
        old = self.pdisp.get(pid)
        if old is not None:
            lst = self.pidx.get(map_db.norm_key(old), [])
            if pid in lst:
                lst.remove(pid)
        d = map_places._display(self.conn, p)
        self.pdisp[pid], self.pkind[pid] = d, p["kind"]
        self.pidx.setdefault(map_db.norm_key(d), []).append(pid)

    def reindex_groups(self):
        self.grp_idx = {}
        for r in self.conn.execute("SELECT id, name FROM groups"):
            self.grp_idx.setdefault(map_db.norm_key(r["name"]), r["id"])

    def resolve_place(self, label, value, kinds):
        """장소 표시 이름 -> id. 못 찾으면 ValueError."""
        ids = self.pidx.get(map_db.norm_key(value), [])
        good = [i for i in ids if self.pkind[i] in kinds]
        if len(good) > 1:
            raise ValueError(f'{label} "{value}" 이 여러 개입니다')
        if good:
            return good[0]
        if len(ids) == 1:  # 있지만 종류가 틀림: 규칙 검사가 문구를 낸다
            return ids[0]
        if ids:
            raise ValueError(f'{label} "{value}" 이 여러 개입니다')
        raise ValueError(f'{label} "{value}" 없음')

    def resolve_group(self, value):
        gid = self.grp_idx.get(map_db.norm_key(value))
        if gid is None:
            raise ValueError(f'그룹 "{value}" 없음')
        return gid

    def ref(self, row, col, kinds, label=None):
        """참조 칸: 빈 칸 -> (False, None) 그대로, '-' -> (True, None), 값 -> (True, id)."""
        v = row.get(col)
        if v is None:
            return False, None
        if v == CLEAR:
            return True, None
        return True, self.resolve_place(label or col, v, kinds)

    def parse_id(self, row):
        v = row.get("ID")
        if v is None:
            return None
        return _to_int(v, "ID는 숫자여야 합니다", 0)

    def disp_val(self, col, v):
        if col in ("전원", "신호장소", "상위", "전기실"):
            return self.pdisp.get(v) if v is not None else None
        if col == "그룹":
            return self._group_name_of(v) if v is not None else None
        return v

    # -- 실행
    def go(self):
        self.reindex_places()
        self.do_places()
        self.reindex_places()
        self.do_groups()
        self.reindex_groups()
        self.do_items()
        self.do_specs()
        self.errors.sort(key=lambda e: (list(SHEETS).index(e["sheet"]), e["row"]))
        return self

    def record(self, sheet, row, key, tbl, cur, vals, cols_map, extra_new=None):
        """cur=None 이면 새 줄. vals = 쓸 칸. 비교 결과를 모으고 DB 에 쓴다."""
        conn = self.conn
        if cur is None:
            nid = map_db._insert(conn, tbl, vals)
            after = map_db._get(conn, tbl, nid)
            self.rows[tbl][nid] = [None, after]
            fields = {col: self.disp_val(col, vals.get(f)) for f, col in cols_map.items()
                      if vals.get(f) is not None}
            entry = {"sheet": sheet, "row": row, "key": key, "fields": fields}
            self.new.append(entry)
            self.entries[(tbl, nid)] = entry
            return nid
        diff = {f: v for f, v in vals.items() if f in cols_map and not _eq(cur.get(f), v)}
        if not diff:
            self.same += 1
            return cur["id"]
        before = dict(cur)
        map_db._update(conn, tbl, {"id": cur["id"], **diff})
        after = map_db._get(conn, tbl, cur["id"])
        prev = self.rows[tbl].get(cur["id"])
        self.rows[tbl][cur["id"]] = [prev[0] if prev else before, after]
        self.changed.append({"sheet": sheet, "row": row, "key": key, "fields": {
            cols_map[f]: [self.disp_val(cols_map[f], before.get(f)), self.disp_val(cols_map[f], v)]
            for f, v in diff.items()}})
        return cur["id"]

    # -- 장소
    def do_places(self):
        sheet = "장소"
        todo = []
        for r in self.sheets["장소"]:
            kl = r.get("종류")
            if kl is not None and kl not in PLACE_KIND:
                self.err(sheet, r["_row"], f'알 수 없는 장소 종류 "{kl}"')
                continue
            kind = PLACE_KIND.get(kl)
            try:
                rid = self.parse_id(r)
            except ValueError as e:
                self.err(sheet, r["_row"], str(e))
                continue
            cur = None
            if rid is not None:
                c = map_db._get(self.conn, "places", rid)
                if c is None:
                    self.err(sheet, r["_row"], f"ID {rid} 없음")
                    continue
                cur = c
                if kind is not None and kind != c["kind"]:
                    self.err(sheet, r["_row"], "장소 종류는 바꿀 수 없습니다")
                    continue
                kind = c["kind"]
            elif kind is None:
                self.err(sheet, r["_row"], "종류를 쓰세요")
                continue
            todo.append((STAGE[kind], r["_row"], r, kind, cur))
        todo.sort(key=lambda t: (t[0], t[1]))
        stage = -1
        for st, rn, r, kind, cur in todo:
            if st != stage:
                self.reindex_places()
                stage = st
            try:
                self.one_place(sheet, rn, r, kind, cur)
            except ValueError as e:
                self.err(sheet, rn, str(e))

    def one_place(self, sheet, rn, r, kind, cur):
        conn = self.conn
        vals: dict = {}
        name = r.get("이름")
        if name == CLEAR:
            raise ValueError("이름은 비울 수 없습니다")
        if name is not None:
            vals["name"] = str(name)
        if r.get("번호") is not None:
            vals["number"] = None if r["번호"] == CLEAR else map_rules.norm_number(r["번호"])
        if r.get("비고") is not None:
            vals["note"] = None if r["비고"] == CLEAR else str(r["비고"])
        if r.get("전기실") is not None:
            _, vals["room_id"] = self.ref(r, "전기실", ("elec_room",))
        if r.get("상위") is not None:
            _, vals["parent_id"] = self.ref(r, "상위", ("elec_panel", "rio"))
        if cur is None:
            vals = {"kind": kind, "x": None, "y": None, **vals}
            if "name" not in vals:
                raise ValueError("이름을 쓰세요")
        # 판넬은 ID 없이도 전기실+이름+번호로 짝을 찾는다
        if cur is None:
            cur = self.match_place(kind, vals)
            if cur is not None:
                vals.pop("kind", None), vals.pop("x", None), vals.pop("y", None)
        merged = {**(cur or {}), **vals}
        label = self.pdisp.get(cur["id"]) if cur and cur["id"] in self.pdisp else merged.get("name")
        key_name = merged.get("name") or ""
        if kind == "elec_panel":
            fk = (kind, merged.get("room_id"), map_db.norm_key(key_name), map_db.norm_key(merged.get("number")))
        else:
            fk = (kind, map_db.norm_key(key_name))
        if self._mark(sheet, fk, rn, key_name if kind != "elec_panel" else f"{key_name} {merged.get('number') or ''}".strip()):
            return
        map_rules.check_place(conn, vals, cur, check_name=True)
        cols = {"name": "이름", "number": "번호", "room_id": "전기실", "parent_id": "상위", "note": "비고"}
        key = f"{map_places.KIND_LABEL[kind]} {key_name}"
        nid = self.record(sheet, rn, key, "places", cur, vals, cols)
        self._index_place(map_db._get(conn, "places", nid))

    def match_place(self, kind, vals):
        name = map_db.norm_key(vals.get("name"))
        for p in self.conn.execute("SELECT * FROM places WHERE kind=?", (kind,)):
            if map_db.norm_key(p["name"]) != name:
                continue
            if kind == "elec_panel" and (
                    p["room_id"] != vals.get("room_id")
                    or map_db.norm_key(p["number"]) != map_db.norm_key(vals.get("number"))):
                continue
            return dict(p)
        return None

    # -- 그룹
    def do_groups(self):
        sheet = "그룹"
        for r in self.sheets["그룹"]:
            rn = r["_row"]
            try:
                self.one_group(sheet, rn, r)
            except ValueError as e:
                self.err(sheet, rn, str(e))

    def one_group(self, sheet, rn, r):
        conn = self.conn
        rid = self.parse_id(r)
        cur = None
        name = r.get("이름")
        if name == CLEAR:
            raise ValueError("이름은 비울 수 없습니다")
        if rid is not None:
            cur = map_db._get(conn, "groups", rid)
            if cur is None:
                raise ValueError(f"ID {rid} 없음")
        elif name is not None:
            row = conn.execute("SELECT * FROM groups WHERE lower(trim(name))=?", (map_db.norm_key(name),)).fetchone()
            if row is None:  # casefold 와 lower 가 다를 수 있어 한 번 더 훑는다
                row = next((x for x in conn.execute("SELECT * FROM groups")
                            if map_db.norm_key(x["name"]) == map_db.norm_key(name)), None)
            cur = dict(row) if row else None
        vals: dict = {}
        if name is not None:
            vals["name"] = str(name)
        if r.get("전원") is not None:
            _, vals["power_place_id"] = self.ref(r, "전원", ("mpp", "elec_panel"))
        if r.get("비고") is not None:
            vals["note"] = None if r["비고"] == CLEAR else str(r["비고"])
        if cur is None and "name" not in vals:
            raise ValueError("이름을 쓰세요")
        merged = {**(cur or {}), **vals}
        if self._mark(sheet, map_db.norm_key(merged["name"]), rn, merged["name"]):
            return
        map_rules.check_group(conn, vals, cur, check_name=True)
        self.record(sheet, rn, f"그룹 {merged['name']}", "groups", cur, vals,
                    {"name": "이름", "power_place_id": "전원", "note": "비고"})

    # -- 모터·센서
    def do_items(self):
        """읽기(짝 찾기·값 만들기) → 같은 그룹 값 다툼 검사 → 차례로 쓰기(그룹 공유 규칙) → 비교 결과."""
        sheet = "모터센서"
        self.orig_items = {r["id"]: dict(r) for r in self.conn.execute("SELECT * FROM items ORDER BY id")}
        self.tag_ids = {}
        for i, it in self.orig_items.items():
            if map_db.norm_key(it["tag"]):
                self.tag_ids.setdefault(map_db.norm_key(it["tag"]), []).append(i)
        todo = []
        for r in self.sheets["모터센서"]:
            try:
                p = self.parse_item(sheet, r["_row"], r)
            except ValueError as e:
                self.err(sheet, r["_row"], str(e))
                continue
            if p is not None:
                todo.append(p)
        bad = self.group_conflicts(sheet, todo)
        for p in todo:
            if p["rn"] in bad:
                continue
            try:
                self.write_item(p)
            except ValueError as e:
                self.err(sheet, p["rn"], str(e))
        self.item_results(sheet)

    def match_item(self, tag, seq_cell):
        """ID 없는 행의 짝: 태그로. 태그를 그룹이 함께 쓰면 (태그, 순번)으로. 모호하면 ValueError."""
        ids = self.tag_ids.get(map_db.norm_key(tag), [])
        grouped = any(self.orig_items[i]["group_id"] is not None for i in ids)
        try:
            seq = _to_int(seq_cell, "", 1) if seq_cell not in (None, CLEAR) else None
        except ValueError:
            seq = None
        if grouped and seq is not None:
            ids = [i for i in ids if self.orig_items[i]["seq"] == seq]
            if not ids:
                return None  # 그 순번은 아직 없다: 새 모터
        if len(ids) <= 1:
            return ids[0] if ids else None
        if not grouped:  # 옛 중복 태그
            raise ValueError("이미 있는 태그입니다")
        raise ValueError(f'태그 "{tag}" 이 여러 개입니다: ID 또는 순번을 쓰세요')

    def parse_item(self, sheet, rn, r):
        """행 -> 쓸 계획 {rn, id, vals, gid, joining}. 파일 안 겹침이면 None."""
        rid = self.parse_id(r)
        kl, tag = r.get("종류"), r.get("태그")
        if kl is not None and kl not in ITEM_KIND:
            raise ValueError(f'종류는 모터 또는 센서여야 합니다 ("{kl}")')
        kind = ITEM_KIND.get(kl)
        if tag == CLEAR:
            raise ValueError("태그는 비울 수 없습니다")
        tag = None if tag is None else str(tag)
        cur = None
        if rid is not None:
            cur = self.orig_items.get(rid)
            if cur is None:
                raise ValueError(f"ID {rid} 없음")
        elif tag is not None:
            iid = self.match_item(tag, r.get("순번"))
            cur = self.orig_items[iid] if iid is not None else None
        if cur is not None:
            if kind is not None and kind != cur["kind"]:
                raise ValueError("종류는 바꿀 수 없습니다")
            kind = cur["kind"]
        else:
            if kind is None:
                raise ValueError("종류를 쓰세요")
            if tag is None:
                raise ValueError("태그를 쓰세요")
        vals: dict = {}
        if tag is not None:
            vals["tag"] = tag
        if r.get("품번") is not None:
            vals["part_no"] = None if r["품번"] == CLEAR else map_db.norm_part(str(r["품번"]))
        if r.get("비고") is not None:
            vals["note"] = None if r["비고"] == CLEAR else str(r["비고"])
        if r.get("그룹") is not None:
            if r["그룹"] == CLEAR:  # 그룹에서 빼면 순번도 비운다
                vals["group_id"] = vals["seq"] = None
                if r.get("순번") not in (None, CLEAR):
                    raise ValueError("그룹이 없으면 순번을 쓸 수 없습니다")
            else:
                vals["group_id"] = self.resolve_group(str(r["그룹"]))
        if r.get("순번") is not None and r["순번"] != CLEAR:
            vals["seq"] = _to_int(r["순번"], "순번은 1 이상의 정수여야 합니다", 1)
        elif r.get("순번") == CLEAR:
            vals["seq"] = None
        merged = {**(cur or {"kind": kind}), **vals}
        if r.get("전원") is not None:
            if merged.get("group_id") is not None:
                raise ValueError("그룹 전원을 쓰세요")
            _, vals["power_place_id"] = self.ref(r, "전원", ("mpp", "elec_panel"))
        if r.get("신호장소") is not None:
            _, vals["signal_place_id"] = self.ref(r, "신호장소", ("terminal_box", "rio"))
        if cur is not None:  # 그대로 둔 공유 칸은 쓰지 않는다(같은 파일의 다른 행이 그룹에 쓴 값을 되돌리지 않게)
            for f in map_db.GROUP_SHARED:
                if f in vals and _eq(cur[f], vals[f]):
                    del vals[f]
        else:
            vals = {"kind": kind, "x": None, "y": None, "area_id": None, **vals}
        merged = {**(cur or {}), **vals}
        gid = merged.get("group_id")
        key = ("id", cur["id"]) if cur else ("new", map_db.norm_key(merged["tag"]), gid, merged.get("seq"))
        if self._mark(sheet, key, rn, merged["tag"]):
            return None
        return {"rn": rn, "id": cur["id"] if cur else None, "vals": vals, "gid": gid,
                "joining": gid is not None and (cur is None or cur["group_id"] != gid)}

    def group_conflicts(self, sheet, todo) -> set[int]:
        """같은 그룹 행들이 그룹에 쓰는 공유 칸 값이 둘 이상이면 그 행들을 오류로. 오류 행 번호들.
        - 멤버가 있던 그룹: 남는 행이 바꾸는 값만 센다(들어오는 행은 그룹 값을 받는다).
        - 올리기 전 멤버가 없던 그룹(새 그룹·빈 그룹): 넣는 행 모두가 값을 정한다 — 새 모터는 쓴 칸,
          원래 있던 모터는 그 모터가 가져오는 값(파일이 비워 둔 칸은 지금 값)."""
        had = {it["group_id"] for it in self.orig_items.values() if it["group_id"] is not None}
        by: dict[tuple, dict] = {}
        for p in todo:
            gid = p["gid"]
            if gid is None:
                continue
            if gid in had:
                if p["joining"]:
                    continue
                vals = p["vals"]  # 이미 바뀌는 값만 남아 있다
            else:
                orig = self.orig_items.get(p["id"]) if p["id"] is not None else None
                vals = {**{f: orig[f] for f in map_db.GROUP_SHARED}, **p["vals"]} if orig else p["vals"]
            for f in map_db.GROUP_SHARED:
                if f in vals:
                    by.setdefault((gid, f), {}).setdefault(_txt(vals[f]), []).append(p["rn"])
        bad: set[int] = set()
        for (_gid, f), vals in by.items():
            if len(vals) > 1:
                for rns in vals.values():
                    for rn in rns:
                        self.err(sheet, rn, f"같은 그룹인데 값이 다릅니다: {ITEM_COLS[f]}")
                        bad.add(rn)
        return bad

    def write_item(self, p):
        conn = self.conn
        vals, iid = dict(p["vals"]), p["id"]
        cur = map_db._get(conn, "items", iid) if iid is not None else None
        merged = {**(cur or {}), **vals}
        takes_group = p["joining"] and map_db.group_base(conn, p["gid"], exclude=iid) is not None
        map_rules.check_item(conn, merged, check_tag="tag" in vals and not takes_group)
        if cur is None:
            nid = map_db._insert(conn, "items", vals)
        else:
            nid = iid
            diff = {f: v for f, v in vals.items() if not _eq(cur.get(f), v)}
            if diff:
                map_db._update(conn, "items", {"id": nid, **diff})
        grp = map_db.group_write(conn, cur, nid, self.who)
        if grp is not None:
            if "power_place_id" in vals:  # 그룹에서 빼며 전원을 함께 쓴 행은 그 전원으로
                conn.execute("UPDATE items SET power_place_id=? WHERE id=?", (vals["power_place_id"], nid))
            for oid, b in grp["before"]["specs"].items():
                self.specs.setdefault(int(oid), [b, grp["after"]["specs"][oid]])
            self.photos_added += grp["after"]["photos_added"]
            self.photos_removed += grp["before"]["photos_removed"]
            self.touched += grp["after"]["touched"]
            for m in grp["before"]["rows"]:
                if m["id"] != nid:
                    self.cause.setdefault(m["id"], p["rn"])
        self.item_rows[nid] = p["rn"]

    def _item_key(self, it):
        return f'{it["tag"]} #{it["seq"]}' if it["group_id"] is not None and it["seq"] is not None else it["tag"]

    def item_results(self, sheet):
        """올리기 전 줄과 지금 줄을 비교해 새로 생김·바뀜·그대로를 모은다(그룹 공유로 바뀐 멤버 포함)."""
        conn = self.conn
        rest = sorted((rn, i) for i, rn in self.cause.items() if i not in self.item_rows)
        for i, rn in [*self.item_rows.items(), *[(i, rn) for rn, i in rest]]:
            orig, now = self.orig_items.get(i), map_db._get(conn, "items", i)
            key = self._item_key(now)
            if orig is None:
                entry = {"sheet": sheet, "row": rn, "key": key, "fields": {
                    col: self.disp_val(col, now[f]) for f, col in ITEM_COLS.items() if now[f] is not None}}
                self.new.append(entry)
                self.entries[("items", i)] = entry
                self.rows["items"][i] = [None, now]
                continue
            diff = {col: [self.disp_val(col, orig[f]), self.disp_val(col, now[f])]
                    for f, col in ITEM_COLS.items() if not _eq(orig[f], now[f])}
            if diff:
                self.changed.append({"sheet": sheet, "row": rn, "key": key, "fields": diff})
            elif i in self.item_rows:
                self.same += 1
            if any(orig[k] != now[k] for k in now if k not in ("updated_at", "updated_by")):
                self.rows["items"][i] = [orig, now]

    def _group_name_of(self, gid):
        r = self.conn.execute("SELECT name FROM groups WHERE id=?", (gid,)).fetchone()
        return r["name"] if r else None

    # -- 사양
    def do_specs(self):
        sheet = "사양"
        self.reindex_groups()
        tags: dict[str, list[dict]] = {}
        for it in self.conn.execute("SELECT id, kind, tag, group_id FROM items ORDER BY id"):
            if map_db.norm_key(it["tag"]):
                tags.setdefault(map_db.norm_key(it["tag"]), []).append(dict(it))

        def target_item(target):
            """사양 대상 태그 -> 항목. 그룹이 함께 쓰는 태그면 그룹에 없는 항목(그룹에서 빠진 모터)을 먼저."""
            lst = tags.get(map_db.norm_key(target), [])
            own = [it for it in lst if it["group_id"] is None]
            return (own or lst or [None])[0]

        targets: dict[tuple, list] = {}
        first: dict[tuple, int] = {}
        for r in self.sheets["사양"]:
            rn = r["_row"]
            tk, target = r.get("대상종류"), r.get("대상")
            if tk not in ("모터", "센서", "그룹"):
                self.err(sheet, rn, f'대상종류는 모터, 센서 또는 그룹이어야 합니다 ("{tk or ""}")')
                continue
            if target is None:
                self.err(sheet, rn, "대상을 쓰세요")
                continue
            order = r.get("순서")
            if order is not None:
                try:
                    order = _to_int(order, "순서는 숫자여야 합니다", 0)
                except ValueError as e:
                    self.err(sheet, rn, str(e))
                    continue
            if tk != "그룹":
                hit = target_item(target)
                kind = None if hit is None else hit["kind"]
                if kind is not None and ITEM_LABEL[kind] != tk:
                    self.err(sheet, rn, f'"{target}" 은 {ITEM_LABEL[kind]}입니다 (대상종류 {tk})')
                    continue
            if r.get("항목") is None and r.get("값") is None:
                self.err(sheet, rn, "항목을 쓰세요")
                continue
            k = ("그룹" if tk == "그룹" else "항목", map_db.norm_key(target))
            first.setdefault(k, rn)
            targets.setdefault(k, []).append((order if order is not None else 10 ** 9, rn, tk, str(target),
                                              "" if r.get("항목") is None else str(r["항목"]), "" if r.get("값") is None else str(r["값"])))
        for k, lst in targets.items():
            lst.sort(key=lambda t: (t[0], t[1]))
            rn, tk, target = first[k], lst[0][2], lst[0][3]
            new_specs = [{"label": t[4], "value": t[5]} for t in lst]
            if k[0] == "그룹":
                gid = self.grp_idx.get(k[1])
                if gid is None:
                    self.err(sheet, rn, f'그룹 "{target}" 없음')
                    continue
                before = self._norm_specs(map_db._group_specs_list(self.conn, gid))
                write, store = map_db._write_group_specs, self.group_specs
                is_new = gid in self.rows["groups"] and self.rows["groups"][gid][0] is None
                label = f"그룹 {target}"
                owner = gid
            else:
                hit = target_item(k[1])
                iid = None if hit is None else hit["id"]
                if iid is None:
                    self.err(sheet, rn, f'모터 "{target}" 없음')
                    continue
                it = map_db._get(self.conn, "items", iid)
                if it["group_id"] is not None:
                    self.err(sheet, rn, "그룹 사양을 쓰세요")
                    continue
                before = self._norm_specs(map_db._specs_list(self.conn, iid))
                write, store = map_db._write_specs, self.specs
                is_new = iid in self.rows["items"] and self.rows["items"][iid][0] is None
                label = it["tag"]
                owner = iid
            if before == new_specs:
                continue  # 사양 덩어리는 '그대로' 줄 수에 넣지 않는다(줄만 센다)
            write(self.conn, owner, new_specs)
            store[owner] = [store[owner][0] if owner in store else before, new_specs]  # 그룹에서 뺄 때 복사 전 값 유지
            if not is_new:  # 새 대상의 사양은 그 새 줄의 일부
                self.changed.append({"sheet": sheet, "row": rn, "key": label,
                                     "fields": {"사양": [before, new_specs]}})
            else:
                self.entries[("groups" if k[0] == "그룹" else "items", owner)]["fields"]["사양"] = new_specs

    @staticmethod
    def _norm_specs(lst):
        return [{"label": s["label"], "value": s["value"] or ""} for s in lst]

    def plan(self):
        return {"new": self.new, "changed": self.changed, "same": self.same, "errors": self.errors,
                "summary": {"new": len(self.new), "changed": len(self.changed),
                            "same": self.same, "errors": len(self.errors)}}


def _changed_cols(b: dict, a: dict) -> tuple[dict, dict]:
    cols = [k for k in a if k not in ("id", "updated_at", "updated_by") and b.get(k) != a[k]]
    return {"id": b["id"], **{k: b[k] for k in cols}}, {"id": a["id"], **{k: a[k] for k in cols}}


def _fingerprint(plan) -> str:
    return json.dumps({k: plan[k] for k in ("new", "changed", "same", "errors")},
                      sort_keys=True, ensure_ascii=False, default=str)


def plan_import(conn: sqlite3.Connection, sheets: dict) -> dict:
    """DB 를 바꾸지 않고(트랜잭션 안에서 써 본 뒤 되돌림) 비교 결과를 돌려준다."""
    conn.rollback()
    try:
        run = _Run(conn, sheets).go()
        plan = run.plan()
    finally:
        conn.rollback()
    plan["_sheets"] = sheets
    plan["_fp"] = _fingerprint(plan)
    return plan


def recheck(conn: sqlite3.Connection, plan: dict) -> None:
    """plan 이 지금 DB 에도 그대로 적용되는지 확인한다(DB 는 바꾸지 않음). 아니면 ImportConflict."""
    conn.rollback()
    try:
        again = _Run(conn, plan["_sheets"]).go().plan()
    finally:
        conn.rollback()
    if again["errors"] or _fingerprint(again) != plan["_fp"]:
        raise ImportConflict(CONFLICT)


def apply_import(conn: sqlite3.Connection, plan: dict, actor: dict | None = None,
                 before_commit=None) -> dict:
    """plan 을 현재 DB 에 다시 검증하며 한 트랜잭션으로 적용한다. 달라졌으면 ImportConflict."""
    if plan["errors"]:
        raise ValueError("오류가 있어 적용할 수 없습니다")
    conn.rollback()
    who = (actor or {}).get("who")
    try:
        run = _Run(conn, plan["_sheets"], who).go()
        again = run.plan()
        if again["errors"] or _fingerprint(again) != plan["_fp"]:
            raise ImportConflict(CONFLICT)
        before = {"rows": {}, "specs": {}, "group_specs": {}, "photos_removed": run.photos_removed}
        after = {"rows": {}, "created": {}, "specs": {}, "group_specs": {},
                 "photos_added": run.photos_added, "touched": run.touched}
        for tbl, d in run.rows.items():
            if not d:
                continue
            if tbl == "items":  # 항목은 id + 올리기가 바꾼 칸만(되돌릴 때 남이 나중에 바꾼 칸을 건드리지 않게)
                d = {i: (b, a) if b is None else _changed_cols(b, a) for i, (b, a) in d.items()}
            before["rows"][tbl] = [b for b, _a in d.values() if b is not None]
            after["rows"][tbl] = [a for _b, a in d.values()]
            after["created"][tbl] = [i for i, (b, _a) in d.items() if b is None]
        for key, store in (("specs", run.specs), ("group_specs", run.group_specs)):
            for oid, (b, a) in store.items():
                before[key][str(oid)], after[key][str(oid)] = b, a
        # 새 줄의 사양이 비어 있어도 되돌릴 때 비워지도록 before=[] 는 위에서 이미 들어감
        touch = set(run.rows["items"]) | set(run.specs) | set(run.touched)
        for gid, (b, a) in run.rows["groups"].items():
            if b is None or b["name"] != a["name"] or b["power_place_id"] != a["power_place_id"]:
                touch |= {m["id"] for m in map_db.group_members(conn, gid)}
        for gid in run.group_specs:
            touch |= {m["id"] for m in map_db.group_members(conn, gid)}
        for i in touch:
            map_db.touch_item(conn, i, who)
        map_db._log(conn, "import", "-", "apply", before, after, actor)
        map_db.bump_rev(conn)
        if before_commit is not None and not before_commit():
            raise LockLost()
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return again["summary"]
