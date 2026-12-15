"""2단계 시험: 파일 처리와 보고서. 데이터 폴더는 읽기만 하고, 임시 폴더에 복사해서 돌린다."""
import hashlib
import shutil
from pathlib import Path

import openpyxl
import pytest

from privacymask.rules import load_rules
from privacymask.run import MaskError, parse_columns, run

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "데이터"
COLUMNS = "이름, 담당자, 사번"


def digest(folder: Path) -> dict:
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(folder.iterdir()) if p.is_file()}


@pytest.fixture
def data(tmp_path):
    """데이터 폴더의 복사본 (원본 폴더에는 아무것도 쓰지 않는다)."""
    before = digest(DATA)
    dst = tmp_path / "데이터"
    shutil.copytree(DATA, dst)
    yield dst
    assert digest(DATA) == before, "데이터 폴더가 바뀌었다"


def cells(path: Path, sheet=None) -> dict:
    wb = openpyxl.load_workbook(path)
    ws = wb[sheet] if sheet else wb.worksheets[0]
    out = {c.coordinate: c.value for row in ws.iter_rows() for c in row}
    wb.close()
    return out


def original_values(folder: Path) -> set[str]:
    """원본에서 개인정보에 해당하는 글자(규칙에 맞는 값 + 이름·사번 열 값)를 모은다."""
    rules = load_rules().rules
    values, texts = set(), []
    for p in folder.iterdir():
        if p.suffix == ".txt":
            texts += p.read_text(encoding="utf-8").splitlines()
        elif p.suffix == ".xlsx":
            wb = openpyxl.load_workbook(p)
            for ws in wb.worksheets:
                rows = list(ws.iter_rows(values_only=True))
                for row in rows[1:]:
                    for head, v in zip(rows[0], row):
                        if isinstance(v, str):
                            texts.append(v)
                            if head in ("이름", "담당자", "사번"):
                                values.add(v.split()[0])
            wb.close()
    for t in texts:
        for r in rules:
            values |= {m.group() for m in r.pattern.finditer(t)}
    return values


# ------------------------------------------------------------ 저장 위치·원본 보호

def test_폴더를_고르면_폴더_바깥에_결과(data):
    before = digest(data)
    result = run(data, columns=COLUMNS)
    out = data.parent / "데이터_가림결과"
    assert sorted(p.name for p in out.iterdir()) == sorted([
        "가림보고서.html", "고객클레임_접수_가림.xlsx", "교육비환급_신청_가림.xlsx",
        "협력사_연락처_가림.xlsx", "회의메모_가림.txt"])
    assert result.report == out / "가림보고서.html"
    assert result.skipped == []
    assert digest(data) == before                      # 원본은 그대로
    assert sorted(p.name for p in data.iterdir()) == sorted(before)   # 입력 폴더에 새 파일 없음


def test_파일을_고르면_파일_옆_가림결과(data):
    before = digest(data)
    src = data / "교육비환급_신청.xlsx"
    result = run([src, data / "회의메모.txt"], columns=COLUMNS)
    out = data / "가림결과"
    assert sorted(p.name for p in out.iterdir()) == ["가림보고서.html", "교육비환급_신청_가림.xlsx", "회의메모_가림.txt"]
    assert result.outputs == [out / "교육비환급_신청_가림.xlsx", out / "회의메모_가림.txt"]
    assert digest(data) == before


def test_결과_폴더를_입력_폴더_안으로_지정하면_거절(data):
    with pytest.raises(MaskError, match="입력 폴더 안으로 지정할 수 없습니다"):
        run(data, out_dir=data / "결과")
    with pytest.raises(MaskError, match="원본 보호"):
        run(data, out_dir=data)
    assert not (data / "결과").exists()


def test_결과_폴더를_따로_지정(data, tmp_path):
    result = run(data, out_dir=tmp_path / "다른곳")
    assert (tmp_path / "다른곳" / "가림보고서.html").exists()
    assert len(result.outputs) == 4


# ------------------------------------------------------------ 엑셀 내용

def test_엑셀_규칙과_통째_열(data):
    result = run(data / "교육비환급_신청.xlsx", columns=COLUMNS)
    c = cells(result.outputs[0])
    assert c["A1"] == "사번" and c["B1"] == "이름"        # 첫 줄(열 이름)은 그대로
    assert c["A2"] == "K**01"
    assert c["B2"] == "김*수"
    assert c["C2"] == "구매팀"
    assert c["D2"] == "880407-2******"
    assert c["E2"] == "937-**-***666"
    assert c["F2"] == "4900-****-****-3644"
    assert c["H2"] == 350000                              # 숫자는 숫자 그대로
    assert c["I2"] == "HR2611-0395"


def test_직급은_남기고_글_속_값도_가린다(data):
    result = run(data / "고객클레임_접수.xlsx", columns=COLUMNS)
    c = cells(result.outputs[0])
    assert c["D2"] == "권*래 부장"
    assert c["E2"] == "010-****-6230"
    assert c["F2"] == "kw***@example.com"
    assert c["I7"] == "코일 표면 스크래치 다수 발견. 회신은 010-****-6550로 요청"
    assert c["A2"] == "CL-2026-0001" and c["B2"] == "2026-11-26" and c["H2"] == 6523000


def test_열을_적지_않으면_직급_없는_이름은_남는다(data):
    result = run(data / "교육비환급_신청.xlsx")
    c = cells(result.outputs[0])
    assert c["A2"] == "K3001" and c["B2"] == "김철수"


def test_가명은_파일이_달라도_같은_번호(data):
    result = run(data, mode="pseudo", columns=COLUMNS)
    by_name = {p.name: p for p in result.outputs}
    claim = cells(by_name["고객클레임_접수_가림.xlsx"])
    edu = cells(by_name["교육비환급_신청_가림.xlsx"])
    partner = cells(by_name["협력사_연락처_가림.xlsx"])
    kim = edu["B2"]                                        # 김철수
    assert kim.startswith("이름-")
    assert claim["D4"] == f"{kim} 부장" and claim["D5"] == f"{kim} 대리"   # 김철수 부장 / 대리
    hong = claim["D17"].split()[0]                         # 홍길동 과장
    assert partner["B4"] == hong                           # 협력사C 담당자 홍길동
    assert partner["H11"].endswith(f"{hong} 대리")         # 비고 글 속 '홍길동 대리'
    memo = by_name["회의메모_가림.txt"].read_text(encoding="utf-8")
    assert f"참석: {hong} 부장, {kim} 과장" in memo
    assert edu["A2"] == "사번-01" and edu["A13"] == "사번-12"
    # 대응표는 어디에도 저장하지 않는다
    out = data.parent / "데이터_가림결과"
    assert sorted(p.suffix for p in out.iterdir()) == [".html", ".txt", ".xlsx", ".xlsx", ".xlsx"]


def test_전부_가림(data):
    result = run(data / "협력사_연락처.xlsx", mode="label", columns=COLUMNS)
    c = cells(result.outputs[0])
    assert (c["B2"], c["C2"], c["D2"], c["E2"], c["F2"]) == ("[이름]", "과장", "[일반전화]", "[휴대전화]", "[이메일]")
    assert c["H6"] == "[이름] 주임 휴가 중, 대리 [이름] 대리"


def test_수식과_숫자_칸(tmp_path):
    src = tmp_path / "표.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["사번", "금액", "합"])
    ws.append([3001, 100, "=B2*2"])
    wb.properties.creator = "홍길동"
    wb.save(src)
    result = run(src, columns="사번")
    c = cells(result.outputs[0])
    assert c["A2"] == "3*01" and c["B2"] == 100 and c["C2"] == "=B2*2"
    wb2 = openpyxl.load_workbook(result.outputs[0])
    assert not wb2.properties.creator                     # 파일 속성의 작성자 이름을 지운다


# ------------------------------------------------------------ 텍스트

def test_텍스트_파일(data):
    result = run(data / "회의메모.txt")
    lines = result.outputs[0].read_text(encoding="utf-8").splitlines()
    assert lines[0] == "12/12 주간 회의 메모"
    assert lines[1] == "참석: 홍*동 부장, 김*수 과장, 이*희 대리"
    assert lines[4] == "- 협력사 대표번호 02-***-6083, 메일 ch***@example.com"
    assert ("회의메모.txt", "", "3줄", "휴대전화", "010-****-8971") in [
        (r.file, r.sheet, r.cell, r.rule, r.masked) for r in result.records]


def test_CP949_텍스트는_CP949로_저장(tmp_path):
    src = tmp_path / "메모.txt"
    src.write_bytes("담당 홍길동 부장\r\n연락처 010-1234-5678\r\n".encode("cp949"))
    result = run(src)
    assert result.outputs[0].read_bytes() == "담당 홍*동 부장\r\n연락처 010-****-5678\r\n".encode("cp949")


# ------------------------------------------------------------ 건너뛰기·보고서

def test_지원하지_않는_파일은_건너뛰고_보고서에_적는다(data):
    (data / "목록.csv").write_text("이름\n홍길동\n", encoding="utf-8")
    (data / "하위").mkdir()
    (data / "깨진.xlsx").write_text("엑셀 아님", encoding="utf-8")
    result = run(data)
    names = [n for n, _ in result.skipped]
    assert names == ["하위\\", "깨진.xlsx", "목록.csv"]
    assert len(result.outputs) == 4
    html = result.report.read_text(encoding="utf-8")
    assert "목록.csv" in html and "지원하지 않는 형식" in html and "깨진.xlsx" in html


@pytest.mark.parametrize("mode", ["partial", "pseudo", "label"])
def test_보고서에_원래_값이_없다(data, mode):
    originals = original_values(data)
    assert len(originals) > 100
    result = run(data, mode=mode, columns=COLUMNS)
    html = result.report.read_text(encoding="utf-8")
    leaked = sorted(v for v in originals if v in html)
    assert leaked == []
    assert "위치별 목록" in html and "파일·규칙별 건수" in html
    r = result.records[0]
    assert r.file in html and r.masked in html


def test_보고서_건수와_위치(data):
    result = run(data / "교육비환급_신청.xlsx", columns=COLUMNS)
    count = {}
    for r in result.records:
        count[r.rule] = count.get(r.rule, 0) + 1
    assert count == {"열: 사번": 12, "열: 이름": 12, "주민등록번호": 12, "계좌번호": 12, "카드번호": 12}
    first = result.records[0]
    assert (first.sheet, first.cell, first.rule, first.masked) == ("신청", "A2", "열: 사번", "K**01")
    assert "담당자" in result.missing_columns              # 이 파일에 없는 열은 알려 준다


def test_열_이름_나누기():
    assert parse_columns(" 이름, 담당자 ,,사번，이름") == ["이름", "담당자", "사번"]
    assert parse_columns("") == [] and parse_columns(None) == []
