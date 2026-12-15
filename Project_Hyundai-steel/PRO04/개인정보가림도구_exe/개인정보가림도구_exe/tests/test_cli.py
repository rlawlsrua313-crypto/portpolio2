"""명령줄 모드 시험 (소스로 실행). exe로 하는 같은 시험은 6단계의 test_exe.py."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "데이터"


def call(*args):
    p = subprocess.run([sys.executable, str(ROOT / "PrivacyMask.py"), *map(str, args)],
                       capture_output=True, text=True, encoding="utf-8",
                       env={**__import__("os").environ, "PYTHONIOENCODING": "utf-8"})
    return p.returncode, p.stdout, p.stderr


@pytest.fixture
def data(tmp_path):
    dst = tmp_path / "데이터"
    shutil.copytree(DATA, dst)
    return dst


def test_폴더(data, tmp_path):
    code, out, err = call("--cli", data, "--columns", "이름,담당자,사번")
    assert code == 0, err
    assert "212곳 가림" in out
    assert (tmp_path / "데이터_가림결과" / "가림보고서.html").exists()


def test_파일_하나(data):
    code, out, err = call("--cli", data / "회의메모.txt", "--mode", "label")
    assert code == 0, err
    memo = (data / "가림결과" / "회의메모_가림.txt").read_text(encoding="utf-8")
    assert "참석: [이름] 부장, [이름] 과장, [이름] 대리" in memo


def test_규칙_골라_켜기(data):
    code, _, err = call("--cli", data / "회의메모.txt", "--rules", "휴대전화")
    assert code == 0, err
    memo = (data / "가림결과" / "회의메모_가림.txt").read_text(encoding="utf-8")
    assert "홍길동 부장" in memo and "010-****-8971" in memo and "choi45@example.com" in memo


def test_시작할_수_없으면_2(data, tmp_path):
    code, _, err = call("--cli", data, "--out", data / "안")
    assert code == 2 and "입력 폴더 안으로 지정할 수 없습니다" in err
    code, _, err = call("--cli", data, "--rules-file", tmp_path / "없음.json")
    assert code == 2 and "규칙 파일을 찾을 수 없습니다" in err
    code, _, err = call("--cli", tmp_path / "없는폴더")
    assert code == 2 and "찾을 수 없습니다" in err
    code, _, err = call("--cli", data, "--rules", "없는규칙")
    assert code == 2 and "규칙 파일에 없는 규칙 이름" in err
    code, _, err = call("--cli", data, "--mode", "xyz")
    assert code == 2 and "명령줄 인자가 잘못됐습니다" in err


def test_일부_실패면_1(data):
    (data / "깨진.xlsx").write_text("엑셀 아님", encoding="utf-8")
    code, out, _ = call("--cli", data)
    assert code == 1 and "깨진.xlsx" in out
