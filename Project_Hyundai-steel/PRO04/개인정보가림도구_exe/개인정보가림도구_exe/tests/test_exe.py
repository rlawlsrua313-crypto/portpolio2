"""6단계 시험: 만들어진 dist/PrivacyMask.exe 를 직접 실행해 확인한다 (python build.py 로 먼저 만든다).

exe와 '규칙' 폴더만 임시 폴더에 복사해서 돌린다 → Python·소스 없이, exe 옆의 규칙만으로 도는지 본다.
"""
import ctypes
import hashlib
import json
import shutil
import subprocess
import time
from collections import Counter
from pathlib import Path

import pytest

import test_answer as A
from test_files import original_values

ROOT = Path(__file__).resolve().parent.parent
EXE = ROOT / "dist" / "PrivacyMask.exe"
DATA = ROOT / "데이터"
COLUMNS = "이름,담당자,사번"

pytestmark = pytest.mark.skipif(not EXE.exists(), reason="dist/PrivacyMask.exe 가 없다 (python build.py)")


@pytest.fixture
def app(tmp_path):
    """동료 PC처럼: 아무 폴더에 exe와 규칙 폴더만 있다."""
    home = tmp_path / "받은프로그램"
    home.mkdir()
    shutil.copy2(EXE, home / "PrivacyMask.exe")
    shutil.copytree(ROOT / "dist" / "규칙", home / "규칙")
    return home


@pytest.fixture
def data(tmp_path):
    dst = tmp_path / "데이터"
    shutil.copytree(DATA, dst)
    return dst


def call(app: Path, *args, timeout=120):
    p = subprocess.run([str(app / "PrivacyMask.exe"), *map(str, args)], capture_output=True,
                       timeout=timeout, cwd=app.parent)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def digest(folder: Path) -> dict:
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(folder.iterdir()) if p.is_file()}


def report_rows(html: str) -> list[tuple[str, str, str, str]]:
    """보고서의 '위치별 목록'에서 (파일, 시트, 셀, 규칙)을 읽는다."""
    import re
    body = html.split("<h2>위치별 목록</h2>")[1]
    rows = re.findall(r"<tr><td class=\"n\">\d+</td><td>(.*?)</td><td>(.*?)</td><td>(.*?)</td><td>(.*?)</td>", body)
    return [tuple(r) for r in rows]


@pytest.mark.parametrize("mode", ["partial", "pseudo", "label"])
def test_폴더_입력_정답과_비교(app, data, tmp_path, mode):
    before = digest(data)
    code, out, err = call(app, "--cli", data, "--mode", mode, "--columns", COLUMNS)
    assert code == 0, err
    assert "212곳 가림" in out
    result = tmp_path / "데이터_가림결과"
    assert sorted(p.name for p in result.iterdir()) == sorted([
        "가림보고서.html", "고객클레임_접수_가림.xlsx", "교육비환급_신청_가림.xlsx",
        "협력사_연락처_가림.xlsx", "회의메모_가림.txt"])

    # 원본은 그대로, 입력 폴더에 새 파일 없음
    assert digest(data) == before and sorted(p.name for p in data.iterdir()) == sorted(before)

    # 정답: 오탐 0 (주문번호 그대로), 놓침 0 (이름·사번이 보이지 않음), 가린 곳 = 가려야 할 개인정보
    for f, loc, _, value in A.FALSE_POS:
        assert value in A.value_at(result, A.masked_name(f), loc)
    for f, loc, value in A.MISSED:
        assert value not in A.value_at(result, A.masked_name(f), loc)
    html = (result / "가림보고서.html").read_text(encoding="utf-8")
    rows = report_rows(html)
    assert len(rows) == A.SUMMARY["가려야 할 개인정보"]
    fp = {(f, loc) for f, loc, _, _ in A.FALSE_POS}
    locs = Counter((f, f"{sheet}!{cell}" if sheet != "-" else cell.replace("줄", "행")) for f, sheet, cell, _ in rows)
    assert not (set(locs) & fp)
    assert all(locs[(f, loc)] >= 1 for f, loc, _ in A.MISSED)

    # 보고서에 원래 값이 없다
    assert [v for v in original_values(data) if v in html] == []


def test_파일_하나_입력(app, data):
    before = digest(data)
    code, out, err = call(app, "--cli", data / "교육비환급_신청.xlsx", "--columns", COLUMNS)
    assert code == 0, err
    result = data / "가림결과"
    assert sorted(p.name for p in result.iterdir()) == ["가림보고서.html", "교육비환급_신청_가림.xlsx"]
    assert A.value_at(result, "교육비환급_신청_가림.xlsx", "신청!A2") == "K**01"
    assert A.value_at(result, "교육비환급_신청_가림.xlsx", "신청!B2") == "김*수"
    assert A.value_at(result, "교육비환급_신청_가림.xlsx", "신청!D2") == "880407-2******"
    assert digest(data) == before


def test_규칙을_고치면_exe를_다시_만들지_않아도_적용(app, data):
    rules = app / "규칙" / "가림규칙.json"
    d = json.loads(rules.read_text(encoding="utf-8"))
    d["patterns"]["로트번호"] = r"HR\d{4}-\d{4}"
    d["가림방식"] = "label"
    rules.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
    code, _, err = call(app, "--cli", data / "회의메모.txt")
    assert code == 0, err
    memo = (data / "가림결과" / "회의메모_가림.txt").read_text(encoding="utf-8")
    assert "로트 [로트번호] 재검사" in memo and "[이름] 부장" in memo


def test_규칙_폴더가_없으면_한국어로_알리고_끝난다(app, data, tmp_path):
    shutil.rmtree(app / "규칙")
    code, _, err = call(app, "--cli", data)
    assert code == 2
    assert "규칙 파일을 찾을 수 없습니다" in err and str(app / "규칙" / "가림규칙.json") in err
    assert not (tmp_path / "데이터_가림결과").exists()


def test_규칙_오류와_잘못된_결과_폴더(app, data):
    rules = app / "규칙" / "가림규칙.json"
    good = rules.read_text(encoding="utf-8")
    rules.write_text('{"patterns": {"깨진규칙": "(abc"}}', encoding="utf-8")
    code, _, err = call(app, "--cli", data)
    assert code == 2 and "규칙 '깨진규칙'의 정규식이 잘못됐습니다" in err
    rules.write_text(good[:-5], encoding="utf-8")
    code, _, err = call(app, "--cli", data)
    assert code == 2 and "JSON 형식이 깨졌습니다" in err
    rules.write_text(good, encoding="utf-8")
    code, _, err = call(app, "--cli", data, "--out", data / "결과")
    assert code == 2 and "결과 폴더를 입력 폴더 안으로 지정할 수 없습니다" in err
    assert not (data / "결과").exists()


def test_지원하지_않는_파일은_건너뛴다(app, data, tmp_path):
    (data / "목록.csv").write_text("이름\n홍길동\n", encoding="utf-8")
    code, out, _ = call(app, "--cli", data)
    assert code == 0 and "목록.csv" in out
    assert "목록.csv" in (tmp_path / "데이터_가림결과" / "가림보고서.html").read_text(encoding="utf-8")


def test_exe_안에_데이터가_없다():
    readers = pytest.importorskip("PyInstaller.archive.readers")
    names = [str(n) for n in readers.CArchiveReader(str(EXE)).toc]
    assert len(names) > 20
    bad = [n for n in names if n.lower().endswith((".json", ".xlsx", ".txt", ".md", ".html"))
           or any(w in n for w in ("가림규칙", "정답", "데이터", "회의메모"))]
    assert bad == []
    assert not any(n.lower().startswith(("numpy", "pandas", "pil")) for n in names)


def test_인자_없이_실행하면_창이_뜬다(app):
    user32 = ctypes.WinDLL("user32")
    proc = subprocess.Popen([str(app / "PrivacyMask.exe")], cwd=app)
    try:
        found = 0
        end = time.time() + 40
        while time.time() < end and not found and proc.poll() is None:
            time.sleep(0.5)
            found = user32.FindWindowW(None, "개인정보 가림 도구")
        assert proc.poll() is None, "창이 뜨기 전에 꺼졌다"
        assert found, "창을 찾지 못했다"
    finally:
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)   # 내가 띄운 것만 닫는다
