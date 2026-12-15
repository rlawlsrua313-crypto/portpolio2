"""5단계 시험: 오류 상황에서 꺼지지 않고 한국어 메시지를 내는지.

1) 규칙 파일 없음  2) JSON 깨짐  3) 정규식 오류(어느 규칙인지)
4) 엑셀이 열려 있어 읽거나 저장할 수 없음  5) 결과 폴더가 입력 폴더 안
"""
import ctypes
import shutil
from contextlib import contextmanager
from ctypes import wintypes
from pathlib import Path

import pytest

from privacymask import cli, gui
from privacymask.rules import RuleError, load_rules
from privacymask.run import MaskError, run
from test_gui import boxes, root, tk_root, wait  # noqa: F401  (화면 시험 도구를 같이 쓴다)

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "데이터"
RULES = ROOT / "규칙" / "가림규칙.json"


@pytest.fixture
def data(tmp_path):
    dst = tmp_path / "데이터"
    shutil.copytree(DATA, dst)
    return dst


@contextmanager
def locked(path: Path):
    """엑셀이 파일을 붙잡고 있는 것처럼, 다른 프로그램이 읽지도 쓰지도 못하게 연다."""
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.restype = wintypes.HANDLE
    k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = k32.CreateFileW(str(path), 0x80000000, 0, None, 3, 0x80, None)   # 읽기, 공유 없음, 있는 파일
    assert handle not in (None, wintypes.HANDLE(-1).value), "파일을 잠그지 못했다"
    try:
        yield
    finally:
        k32.CloseHandle(handle)


def broken(tmp_path, text):
    p = tmp_path / "가림규칙.json"
    p.write_text(text, encoding="utf-8")
    return p


RULE_CASES = [
    (None, "규칙 파일을 찾을 수 없습니다"),
    ('{"patterns": {"휴대전화": "010",}}', "JSON 형식이 깨졌습니다. 1번째 줄"),
    ('{"patterns": {"휴대전화": "010", "깨진규칙": "[0-9"}}', "규칙 '깨진규칙'의 정규식이 잘못됐습니다"),
    ('{"patterns": {}}', "'patterns' 항목이 없거나 비어 있습니다"),
    ('["목록"]', "맨 바깥은 { } 여야 합니다"),
    ('{"patterns": {"빈것": "\\\\d*"}}', "규칙 '빈것'의 정규식이 빈 글자에도 맞습니다"),
    ('{"patterns": {"a": "x"}, "추가_이름": "홍길동"}', "'추가_이름' 항목은 글자 목록이어야 합니다"),
]


# ------------------------------------------------------------ 1~3) 규칙 파일

@pytest.mark.parametrize("text, message", RULE_CASES)
def test_규칙_파일_오류_메시지(tmp_path, text, message):
    path = tmp_path / "없음.json" if text is None else broken(tmp_path, text)
    with pytest.raises(RuleError) as e:
        load_rules(path)
    assert message in str(e.value)


@pytest.mark.parametrize("text, message", RULE_CASES[:3])
def test_규칙_파일_오류_명령줄은_종료코드_2(tmp_path, data, capsys, text, message):
    path = tmp_path / "없음.json" if text is None else broken(tmp_path, text)
    code = cli.main(["--cli", str(data), "--rules-file", str(path)])
    assert code == 2
    assert message in capsys.readouterr().err
    assert not (tmp_path / "데이터_가림결과").exists()          # 아무것도 만들지 않는다


@pytest.mark.parametrize("text, message", RULE_CASES[:3])
def test_규칙_파일_오류_화면은_꺼지지_않는다(root, boxes, tmp_path, data, text, message):
    path = tmp_path / "없음.json" if text is None else broken(tmp_path, text)
    app = gui.App(root, path)
    assert boxes[-1][0] == "showerror" and message in boxes[-1][1]
    assert str(app.btn_run["state"]) == "disabled"
    shutil.copy(RULES, tmp_path / "없음.json" if text is None else path)   # 고치면
    assert app.load_rules() is True                                         # 다시 쓸 수 있다
    assert str(app.btn_run["state"]) == "normal"


def test_쓰는_도중_규칙_파일이_깨져도_꺼지지_않는다(root, boxes, tmp_path, data):
    path = tmp_path / "가림규칙.json"
    shutil.copy(RULES, path)
    app = gui.App(root, path)
    app.set_targets([data])
    path.write_text("{ 깨짐", encoding="utf-8")
    app.btn_run.invoke()
    assert boxes[-1][0] == "showerror" and "JSON 형식이 깨졌습니다" in boxes[-1][1]
    assert not app.busy and not (tmp_path / "데이터_가림결과").exists()


# ------------------------------------------------------------ 4) 파일이 열려 있을 때

def test_엑셀이_열려_있어_읽을_수_없으면_그_파일만_건너뛴다(data, tmp_path):
    with locked(data / "교육비환급_신청.xlsx"):
        result = run(data)
    assert result.failed == 1 and len(result.outputs) == 3
    assert result.skipped == [("교육비환급_신청.xlsx", "파일을 읽을 수 없습니다. 엑셀에서 열려 있으면 닫고 다시 해 주세요.")]
    html = result.report.read_text(encoding="utf-8")
    assert "교육비환급_신청.xlsx" in html and "닫고 다시" in html


def test_결과_파일이_열려_있어_저장할_수_없으면_알려준다(data, tmp_path):
    first = run(data)
    target = tmp_path / "데이터_가림결과" / "고객클레임_접수_가림.xlsx"
    before = target.read_bytes()
    with locked(target):
        result = run(data)
    assert result.failed == 1 and len(result.outputs) == 3
    name, why = result.skipped[0]
    assert name == "고객클레임_접수.xlsx" and "결과 파일을 저장할 수 없습니다" in why and "닫고 다시" in why
    assert target.read_bytes() == before
    assert len(first.outputs) == 4


def test_텍스트_파일도_잠겨_있으면_건너뛴다(data):
    with locked(data / "회의메모.txt"):
        result = run(data)
    assert result.skipped[0][0] == "회의메모.txt" and "닫고 다시" in result.skipped[0][1]


def test_보고서가_잠겨_있으면_알려준다(data, tmp_path):
    run(data)
    with locked(tmp_path / "데이터_가림결과" / "가림보고서.html"):
        with pytest.raises(MaskError, match="가린 사본 4개는 저장했지만 보고서를 저장할 수 없습니다"):
            run(data)


def test_잠긴_파일_명령줄은_종료코드_1(data, capsys):
    with locked(data / "교육비환급_신청.xlsx"):
        code = cli.main(["--cli", str(data)])
    out = capsys.readouterr().out
    assert code == 1 and "교육비환급_신청.xlsx" in out and "닫고 다시" in out


def test_잠긴_파일_화면은_경고하고_계속_쓴다(root, boxes, data):
    app = gui.App(root, RULES)
    app.set_targets([data])
    with locked(data / "교육비환급_신청.xlsx"):
        app.btn_run.invoke()
        wait(app)
    assert boxes[-1][0] == "showwarning" and "파일 1개를 처리하지 못했습니다" in boxes[-1][1]
    assert "닫고 다시" in app.log.get("1.0", "end")
    assert str(app.btn_run["state"]) == "normal" and str(app.btn_report["state"]) == "normal"
    app.btn_run.invoke()                                   # 닫은 뒤 다시 하면 된다
    wait(app)
    assert app.result.failed == 0 and len(app.result.outputs) == 4


# ------------------------------------------------------------ 5) 결과 폴더가 입력 폴더 안

@pytest.mark.parametrize("sub", ["", "결과", "a/b"])
def test_결과_폴더가_입력_폴더_안이면_거절(data, capsys, sub):
    before = sorted(p.name for p in data.iterdir())
    out = data / sub if sub else data
    with pytest.raises(MaskError, match="결과 폴더를 입력 폴더 안으로 지정할 수 없습니다"):
        run(data, out_dir=out)
    assert cli.main(["--cli", str(data), "--out", str(out)]) == 2
    assert "원본 보호" in capsys.readouterr().err
    assert sorted(p.name for p in data.iterdir()) == before   # 아무것도 만들지 않았다


# ------------------------------------------------------------ 그 밖

def test_그_밖의_시작_오류(data, tmp_path):
    with pytest.raises(MaskError, match="먼저 골라 주세요"):
        run([])
    with pytest.raises(MaskError, match="찾을 수 없습니다"):
        run(tmp_path / "없는파일.xlsx")
    with pytest.raises(MaskError, match="폴더는 한 번에 하나만"):
        run([data, data / "회의메모.txt"])


def test_빈_폴더와_가릴_파일이_없는_폴더(tmp_path):
    empty = tmp_path / "빈폴더"
    empty.mkdir()
    said = []
    result = run(empty, progress=said.append)
    assert result.outputs == [] and "폴더에 파일이 없습니다." in said and result.report.exists()
    (empty / "그림.png").write_bytes(b"x")
    said.clear()
    result = run(empty, progress=said.append)
    assert "가릴 수 있는 파일(.xlsx, .txt)이 없습니다." in said
    assert result.skipped == [("그림.png", "지원하지 않는 형식입니다 (.png)")] and result.failed == 0


def test_깨진_파일과_모르는_인코딩은_건너뛴다(data):
    (data / "깨진.xlsx").write_bytes(b"PK\x03\x04 not really")
    (data / "이상한.txt").write_bytes(b"\xff\xfe\x00\xd8\x00\xd8\xff\xff")
    result = run(data)
    reasons = dict(result.skipped)
    assert "엑셀 파일(.xlsx)로 열 수 없습니다" in reasons["깨진.xlsx"]
    assert "인코딩" in reasons["이상한.txt"]
    assert len(result.outputs) == 4 and result.failed == 2


def test_화면에서_예상_못_한_오류가_나도_메시지만_보인다(root, boxes, data, monkeypatch):
    app = gui.App(root, RULES)
    app.set_targets([data])
    monkeypatch.setattr(gui, "run", lambda *a, **k: 1 / 0)
    app.btn_run.invoke()
    wait(app)
    assert boxes[-1][0] == "showerror" and "예상하지 못한 문제" in boxes[-1][1]
    assert str(app.btn_run["state"]) == "normal"
