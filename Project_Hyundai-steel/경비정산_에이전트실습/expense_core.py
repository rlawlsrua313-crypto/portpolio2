"""출장비·경비 정산 계산 (순수 함수). MCP 서버와 시험이 같은 함수를 쓴다.

데이터: 경비신청·직원명부·출장명령·경비규정 엑셀 4종(교육용 가상 데이터). 읽기만 한다.
신청 내용을 고치거나 지급을 확정하지 않는다. 문제 건은 '확인 필요'로 돌려주고 결정은 담당자가 한다.
"""
from __future__ import annotations

import os
import re
import sys
import threading
from functools import lru_cache
from pathlib import Path

import openpyxl  # noqa: F401  미리 불러 둔다(동시 요청 때 처음 불러오다 생기는 경합 방지)
import pandas as pd

ROOT = Path(__file__).resolve().parent
_LOCK = threading.Lock()
FILES = {
    "requests": "경비신청_2026-09_11.xlsx",
    "staff": "직원명부.xlsx",
    "trips": "출장명령.xlsx",
    "limits": "경비규정.xlsx",
}
SURGE_RATIO = 2.0  # 첫 달 대비 마지막 달 건수가 2배 이상이고 매달 늘면 '급증'


class DataError(Exception):
    """사람에게 그대로 보여 줄 수 있는 오류. 경로·내부 정보는 넣지 않는다."""


def data_dir() -> Path:
    env = os.environ.get("EXPENSE_DATA_DIR")
    return Path(env) if env else ROOT / "데이터"


@lru_cache(maxsize=4)
def _load(folder: str) -> dict:
    base = Path(folder)
    missing = [n for n in FILES.values() if not (base / n).exists()]
    if missing:
        raise DataError("데이터 파일이 없습니다: " + ", ".join(missing) + " (실습예제 E07의 데이터 폴더를 복사했는지 확인)")
    try:
        req = pd.read_excel(base / FILES["requests"], dtype={"사번": str, "출장번호": str})
        staff = pd.read_excel(base / FILES["staff"], dtype={"사번": str})
        trips = pd.read_excel(base / FILES["trips"], dtype={"사번": str, "출장번호": str})
        limits = pd.read_excel(base / FILES["limits"])
    except Exception as error:
        print(f"[expense] 엑셀 읽기 실패: {type(error).__name__}: {error}", file=sys.stderr)
        raise DataError("엑셀을 읽지 못했습니다. 파일이 열려 있거나 형식이 바뀌었는지 확인하세요.") from None
    req["일자"] = req["일자"].astype(str).str[:10]
    req["월"] = req["일자"].str[:7]
    req["구분"] = req["출장번호"].apply(lambda v: "출장" if isinstance(v, str) and v.strip() else "시내")
    req = req.merge(staff[["사번", "이름", "직급"]], on="사번", how="left")
    return {"req": req, "trips": trips.set_index("출장번호"), "limits": limits.set_index("직급")}


def load() -> dict:
    with _LOCK:
        return _load(str(data_dir()))


def months() -> list[str]:
    return sorted(load()["req"]["월"].unique())


def _check_month(month: str) -> str:
    if not isinstance(month, str) or not re.fullmatch(r"\d{4}-\d{2}", month):
        raise DataError(f"month는 YYYY-MM 형식이어야 합니다. 받은 값: {month!r}")
    if month not in months():
        raise DataError(f"{month} 데이터가 없습니다. 가능한 달: {', '.join(months())}")
    return month


def _issues(month: str) -> list[dict]:
    d = load()
    req, trips, limits = d["req"], d["trips"], d["limits"]
    rows = req[req["월"] == month]
    found = []

    def add(r, kind, detail, rule):
        found.append({"신청번호": r["신청번호"], "사번": r["사번"], "이름": r["이름"], "부서": r["부서"],
                      "일자": r["일자"], "항목": r["항목"], "금액": int(r["금액"]), "구분": kind,
                      "내용": detail, "근거": rule})

    # 같은 사람·날짜·항목·금액이 두 번 이상 → 중복 청구 의심
    key = ["사번", "일자", "항목", "금액"]
    dup = rows[rows.duplicated(key, keep=False)]
    for _, g in dup.groupby(key):
        nos = ", ".join(g["신청번호"])
        for _, r in g.iterrows():
            add(r, "중복 청구 의심", f"같은 사람·날짜·항목·금액 신청이 {len(g)}건 ({nos})", "같은 건 중복 청구 금지")

    for _, r in rows.iterrows():
        if str(r["증빙"]).strip().upper() != "Y":
            add(r, "증빙 누락", "증빙이 'Y'가 아님", "모든 경비는 증빙 필수")
        lim = limits.loc[r["직급"]] if r["직급"] in limits.index else None
        if r["항목"] == "숙박" and lim is not None and r["금액"] > lim["숙박한도(1박)"]:
            add(r, "한도 초과", f"숙박 {int(r['금액']):,}원 > {r['직급']} 한도 {int(lim['숙박한도(1박)']):,}원", "직급별 숙박 한도(1박)")
        if r["항목"] == "숙박" and r["구분"] == "시내":
            add(r, "출장번호 없는 숙박", "출장명령 없이 숙박비 신청", "숙박비는 출장명령이 있어야 지급")
        if r["구분"] == "출장":
            no = r["출장번호"]
            if no not in trips.index:
                add(r, "출장명령 없음", f"출장번호 {no}가 출장명령에 없음", "출장 경비는 출장명령 기준")
            else:
                t = trips.loc[no]
                start, end = str(t["시작"])[:10], str(t["종료"])[:10]
                if t["사번"] != r["사번"]:
                    add(r, "출장자 불일치", f"출장번호 {no}의 출장자가 다름", "출장 경비는 출장자 본인만")
                elif not (start <= r["일자"] <= end):
                    add(r, "출장기간 밖", f"{r['일자']}가 출장기간 {start}~{end} 밖", "출장 경비는 출장기간 안에서만")
    # 식대: 같은 사람·날짜 합계가 1일 한도 초과
    meals = rows[rows["항목"] == "식대"].groupby(["사번", "일자"], as_index=False).agg(합계=("금액", "sum"), 직급=("직급", "first"))
    for _, m in meals.iterrows():
        if m["직급"] in limits.index and m["합계"] > limits.loc[m["직급"], "식대한도(1일)"]:
            for _, r in rows[(rows["사번"] == m["사번"]) & (rows["일자"] == m["일자"]) & (rows["항목"] == "식대")].iterrows():
                add(r, "한도 초과", f"그날 식대 합계 {int(m['합계']):,}원 > {m['직급']} 1일 한도 {int(limits.loc[m['직급'], '식대한도(1일)']):,}원", "직급별 식대 한도(1일)")
    return sorted(found, key=lambda x: (x["신청번호"], x["구분"]))


def check_expenses(month: str) -> dict:
    month = _check_month(month)
    issues = _issues(month)
    return {"month": month, "count": len(issues), "확인_필요": issues,
            "note": "신청 내용을 고치거나 지급을 확정하지 않았다. 지급·반려·보류는 담당자가 정한다."}


def month_summary(month: str) -> dict:
    month = _check_month(month)
    rows = load()["req"]
    rows = rows[rows["월"] == month]
    flagged = {i["신청번호"] for i in _issues(month)}
    ok = rows[~rows["신청번호"].isin(flagged)]
    by = rows.groupby(["부서", "항목"])["금액"].agg(["count", "sum"]).reset_index()
    return {
        "month": month, "unit": "원",
        "신청_건수": int(len(rows)), "신청_금액": int(rows["금액"].sum()),
        "지급_가능_건수": int(len(ok)), "지급_가능_금액": int(ok["금액"].sum()),
        "확인_필요_건수": len(flagged), "확인_필요_금액": int(rows[rows["신청번호"].isin(flagged)]["금액"].sum()),
        "부서_항목별": [{"부서": r["부서"], "항목": r["항목"], "건수": int(r["count"]), "금액": int(r["sum"])} for _, r in by.iterrows()],
    }


def expense_trend(start_month: str, end_month: str, dept: str | None = None) -> dict:
    start_month, end_month = _check_month(start_month), _check_month(end_month)
    if start_month > end_month:
        raise DataError("start_month가 end_month보다 늦습니다.")
    rows = load()["req"]
    rows = rows[(rows["월"] >= start_month) & (rows["월"] <= end_month)]
    if dept is not None:
        if dept not in set(rows["부서"]):
            raise DataError(f"부서 이름은 {', '.join(sorted(set(rows['부서'])))} 중 하나입니다. 받은 값: {dept!r}")
        rows = rows[rows["부서"] == dept]
    ms = sorted(rows["월"].unique())
    table, surges = [], []
    for (dep, item, kind), g in rows.groupby(["부서", "항목", "구분"]):
        counts = [int((g["월"] == m).sum()) for m in ms]
        sums = [int(g.loc[g["월"] == m, "금액"].sum()) for m in ms]
        row = {"부서": dep, "항목": item, "구분": kind, "월": ms, "건수": counts, "금액": sums,
               "건당_평균": [round(s / c) if c else None for s, c in zip(sums, counts)]}
        table.append(row)
        rising = len(counts) >= 3 and all(b > a for a, b in zip(counts, counts[1:]))
        if rising and counts[0] and counts[-1] / counts[0] >= SURGE_RATIO:
            surges.append({"부서": dep, "항목": item, "구분": kind, "건수": counts, "건당_평균": row["건당_평균"],
                           "내용": f"{dep} {kind} {item} 건수가 {' → '.join(map(str, counts))}건으로 매달 증가"})
    return {"start_month": start_month, "end_month": end_month, "dept": dept, "rows": table, "급증": surges,
            "note": "급증 = 매달 건수가 늘고 마지막 달이 첫 달의 2배 이상. 원인은 판단하지 않는다."}
