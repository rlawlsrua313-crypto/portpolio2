"""3단계 시험: 정답/가림정답.md 와 비교한다.

정답 파일은 이 시험 코드만 읽는다 (프로그램은 정답 폴더를 읽지 않는다).
- 기본 규칙(처음 받은 그대로, tests/기본규칙_원본.json) + 열 지정 없음 → 정답에 적힌 '맞게 가림/오탐/놓침'과 같아야 한다.
- 지금 규칙(규칙/가림규칙.json) + 열 '이름, 담당자, 사번' → 오탐 0, 놓침 0, 가린 곳 = 가려야 할 개인정보.
"""
import re
import shutil
from collections import Counter
from pathlib import Path

import openpyxl
import pytest

from privacymask.run import run

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "데이터"
ANSWER = ROOT / "정답" / "가림정답.md"
BASE_RULES = Path(__file__).resolve().parent / "기본규칙_원본.json"
COLUMNS = "이름, 담당자, 사번"


def answer_tables() -> dict[int, list[list[str]]]:
    """정답 문서의 '## N.' 절마다 표의 줄(머리줄 제외)을 읽는다."""
    tables, section = {}, 0
    for line in ANSWER.read_text(encoding="utf-8").splitlines():
        m = re.match(r"## (\d+)\.", line)
        if m:
            section = int(m[1])
        elif line.startswith("|") and section:
            row = [c.strip() for c in line.strip().strip("|").split("|")]
            tables.setdefault(section, []).append(row)
    return {k: v[2:] for k, v in tables.items()}      # 머리줄·구분줄 제외


T = answer_tables()
SUMMARY = {row[0].replace("*", ""): int(row[1]) for row in T[1]}
CORRECT = {(f, rule): int(n) for f, rule, n in T[2]}             # 맞게 가림: (파일, 규칙) -> 건수
FALSE_POS = [(f, loc, rule, value) for f, loc, rule, value, _ in T[3]]
MISSED = [(f, loc, value) for f, loc, _, value, _ in T[4]]


def loc_of(record) -> str:
    """보고서의 위치를 정답 문서의 표기로 ('접수!G2', '6행')."""
    return f"{record.sheet}!{record.cell}" if record.sheet else record.cell.replace("줄", "행")


def value_at(folder: Path, file: str, loc: str) -> str:
    path = folder / file
    if "!" in loc:
        sheet, cell = loc.split("!")
        wb = openpyxl.load_workbook(path)
        value = wb[sheet][cell].value
        wb.close()
        return str(value)
    return path.read_text(encoding="utf-8").splitlines()[int(loc.rstrip("행")) - 1]


@pytest.fixture
def data(tmp_path):
    dst = tmp_path / "데이터"
    shutil.copytree(DATA, dst)
    return dst


def masked_name(file: str) -> str:
    p = Path(file)
    return f"{p.stem}_가림{p.suffix}"


def test_정답_문서_건수가_서로_맞는다():
    assert sum(CORRECT.values()) == SUMMARY["기본 규칙이 맞게 가림"] == 173
    assert len(FALSE_POS) == SUMMARY["기본 규칙이 잘못 가림(오탐)"] == 25
    assert len(MISSED) == SUMMARY["기본 규칙이 놓침"] == 39
    assert SUMMARY["가려야 할 개인정보"] == 173 + 39


# ------------------------------------------------------------ 기본 규칙 그대로

def test_기본_규칙_결과가_정답과_같다(data):
    result = run(data, rules_path=BASE_RULES)
    out = result.out_dirs[0]
    fp_locs = {(f, loc) for f, loc, _, _ in FALSE_POS}

    # 오탐: 정답에 적힌 곳·규칙과 정확히 같다
    got_fp = sorted((r.file, loc_of(r), r.rule) for r in result.records if (r.file, loc_of(r)) in fp_locs)
    assert got_fp == sorted((f, loc, rule) for f, loc, rule, _ in FALSE_POS)
    for f, loc, _, value in FALSE_POS:
        assert value in value_at(data, f, loc)                       # 정답의 위치가 원본과 맞는지
        assert value not in value_at(out, masked_name(f), loc)       # 기본 규칙은 실제로 가려 버린다

    # 맞게 가림: 오탐을 뺀 나머지의 파일·규칙별 건수
    got = Counter((r.file, r.rule) for r in result.records if (r.file, loc_of(r)) not in fp_locs)
    assert dict(got) == CORRECT

    # 놓침: 그 자리의 값이 그대로 남아 있다
    for f, loc, value in MISSED:
        assert value_at(out, masked_name(f), loc) == value


# ------------------------------------------------------------ 지금 규칙 + 가릴 열 지정 (목표)

@pytest.mark.parametrize("mode", ["partial", "pseudo", "label"])
def test_목표_오탐0_놓침0(data, mode):
    base = run(data, rules_path=BASE_RULES, out_dir=data.parent / "기본결과")
    fp_locs = {(f, loc) for f, loc, _, _ in FALSE_POS}
    expected = Counter((r.file, loc_of(r)) for r in base.records if (r.file, loc_of(r)) not in fp_locs)
    expected.update((f, loc) for f, loc, _ in MISSED)
    assert sum(expected.values()) == SUMMARY["가려야 할 개인정보"]

    result = run(data, mode=mode, columns=COLUMNS)      # 지금의 규칙/가림규칙.json
    out = result.out_dirs[0]
    got = Counter((r.file, loc_of(r)) for r in result.records)

    wrong = sorted((got - expected).elements())
    missed = sorted((expected - got).elements())
    assert wrong == [], f"오탐 {len(wrong)}건"
    assert missed == [], f"놓침 {len(missed)}건"
    assert len(result.records) == SUMMARY["가려야 할 개인정보"]

    for f, loc, _, value in FALSE_POS:                  # 주문번호는 그대로 남는다
        assert value in value_at(out, masked_name(f), loc)
    for f, loc, value in MISSED:                        # 놓쳤던 값은 이제 보이지 않는다
        assert value not in value_at(out, masked_name(f), loc)
    assert result.missing_columns == []


def test_함정_값은_건드리지_않는다(data):
    result = run(data, columns=COLUMNS)
    out = result.out_dirs[0]
    wb = openpyxl.load_workbook(out / "고객클레임_접수_가림.xlsx")
    ws = wb["접수"]
    assert ws["A2"].value == "CL-2026-0001" and ws["B5"].value == "2026-11-05" and ws["H2"].value == 6523000
    assert ws["G2"].value == "2026-1214-1512"
    wb.close()
    memo = (out / "회의메모_가림.txt").read_text(encoding="utf-8")
    for keep in ["2026-12-18", "1,250,000원", "HR2611-0415", "2026-1214-5521"]:
        assert keep in memo
