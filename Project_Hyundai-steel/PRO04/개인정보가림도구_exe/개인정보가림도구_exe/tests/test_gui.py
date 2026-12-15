"""4단계 시험: 화면을 띄워(사람 손 대신 코드로) 눌러 보고, 명령줄 모드와 같은 결과인지 본다."""
import gc
import json
import shutil
import time
import tkinter as tk
from pathlib import Path

import openpyxl
import pytest

from privacymask import cli, gui

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "데이터"
RULES = ROOT / "규칙" / "가림규칙.json"


@pytest.fixture
def boxes(monkeypatch):
    """메시지 상자가 시험을 멈추지 않게 가로채서 내용만 모은다."""
    shown = []
    for kind in ("showerror", "showinfo", "showwarning"):
        monkeypatch.setattr(gui.messagebox, kind, lambda title, msg, _k=kind, **kw: shown.append((_k, msg)))
    return shown


@pytest.fixture(scope="session")
def tk_root():
    """Tk는 한 번만 만든다 (Windows에서 여러 번 만들면 가끔 실패한다)."""
    try:
        r = tk.Tk()
    except tk.TclError:
        pytest.skip("화면을 띄울 수 없는 환경")
    r.withdraw()
    yield r
    r.destroy()


@pytest.fixture
def root(tk_root):
    win = tk.Toplevel(tk_root)
    win.withdraw()
    yield win
    win.destroy()
    gc.collect()      # 버려진 tkinter 변수를 여기(주 스레드)서 정리한다. 작업 스레드에서 정리되면 멈출 수 있다


@pytest.fixture
def data(tmp_path):
    dst = tmp_path / "데이터"
    shutil.copytree(DATA, dst)
    return dst


def wait(app, seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        app.master.update()
        if not app.busy and app._queue.empty():
            app.master.update()
            return
        time.sleep(0.02)
    raise AssertionError("시간 안에 끝나지 않았다")


def content(folder: Path) -> dict:
    """결과 폴더의 내용(엑셀은 칸 값, 텍스트는 글). 보고서는 만든 시각이 달라 빼고 본다."""
    out = {}
    for p in sorted(folder.iterdir()):
        if p.suffix == ".xlsx":
            wb = openpyxl.load_workbook(p)
            out[p.name] = {f"{ws.title}!{c.coordinate}": c.value for ws in wb for row in ws.iter_rows() for c in row}
            wb.close()
        elif p.suffix == ".txt":
            out[p.name] = p.read_text(encoding="utf-8")
    return out


def test_화면_구성(root, boxes):
    app = gui.App(root, RULES)
    names = list(json.loads(RULES.read_text(encoding="utf-8"))["patterns"])
    assert list(app.rule_vars) == names                    # 규칙 파일의 규칙마다 체크박스
    assert all(v.get() for v in app.rule_vars.values())
    assert app.mode.get() == "partial"                     # 기본은 일부 가림
    assert str(app.btn_report["state"]) == "disabled"
    assert boxes == []


@pytest.mark.parametrize("mode", ["partial", "pseudo", "label"])
def test_폴더_고르기_결과가_명령줄과_같다(root, boxes, data, tmp_path, mode):
    app = gui.App(root, RULES)
    app.set_targets([data])
    assert "데이터_가림결과" in app.out_label["text"]
    assert app.target_list.size() == 4
    app.columns.set("이름, 담당자, 사번")
    app.mode.set(mode)
    app.btn_run.invoke()
    wait(app)
    assert boxes == []
    assert app.report == tmp_path / "데이터_가림결과" / "가림보고서.html" and app.report.exists()
    assert str(app.btn_report["state"]) == "normal"
    assert "212곳" in app.status["text"]

    other = tmp_path / "명령줄결과"
    code = cli.main(["--cli", str(data), "--mode", mode, "--columns", "이름,담당자,사번", "--out", str(other)])
    assert code == 0
    assert content(tmp_path / "데이터_가림결과") == content(other)


def test_파일_고르기와_규칙_끄기(root, boxes, data):
    app = gui.App(root, RULES)
    app.set_targets([data / "회의메모.txt", data / "교육비환급_신청.xlsx"])
    assert "파일 2개" in app.target_summary["text"]
    app.rule_vars["이름(직급 앞)"].set(False)
    app.btn_run.invoke()
    wait(app)
    out = data / "가림결과"
    assert sorted(p.name for p in out.iterdir()) == ["가림보고서.html", "교육비환급_신청_가림.xlsx", "회의메모_가림.txt"]
    memo = (out / "회의메모_가림.txt").read_text(encoding="utf-8")
    assert "참석: 홍길동 부장" in memo and "010-****-8971" in memo      # 끈 규칙은 적용 안 됨


def test_대상_없이_누르면_안내(root, boxes):
    app = gui.App(root, RULES)
    app.btn_run.invoke()
    assert boxes == [("showinfo", "가릴 파일이나 폴더를 먼저 골라 주세요.")]
    assert not app.busy


def test_규칙_파일을_고치면_다시_만들지_않아도_적용(root, boxes, data, tmp_path):
    rules = tmp_path / "가림규칙.json"
    d = json.loads(RULES.read_text(encoding="utf-8"))
    rules.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
    app = gui.App(root, rules)
    app.set_targets([data / "회의메모.txt"])
    d["patterns"]["로트번호"] = r"HR\d{4}-\d{4}"
    rules.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
    app.btn_run.invoke()                                   # 누를 때 규칙을 다시 읽는다
    wait(app)
    assert "로트번호" in app.rule_vars
    memo = (data / "가림결과" / "회의메모_가림.txt").read_text(encoding="utf-8")
    assert "HR2611-0415" not in memo and "로트 H" in memo


def test_규칙_파일이_깨져도_꺼지지_않고_고치면_다시_쓴다(root, boxes, data, tmp_path):
    rules = tmp_path / "가림규칙.json"
    rules.write_text('{"patterns": {"깨진규칙": "(abc"}}', encoding="utf-8")
    app = gui.App(root, rules)
    assert boxes and boxes[0][0] == "showerror" and "규칙 '깨진규칙'의 정규식이 잘못됐습니다" in boxes[0][1]
    assert str(app.btn_run["state"]) == "disabled"
    shutil.copy(RULES, rules)
    assert app.load_rules() is True
    assert str(app.btn_run["state"]) == "normal" and len(app.rule_vars) == 9
