"""PrivacyMask.exe 만들기 (PyInstaller onefile).

    python build.py

결과: dist/PrivacyMask.exe 와 그 옆의 dist/규칙/가림규칙.json
exe 안에는 데이터(규칙·예제·정답)를 넣지 않는다. 규칙은 exe 옆의 '규칙' 폴더에서 읽는다.
"""
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
# openpyxl이 '있으면 쓰는' 큰 패키지들. 이 프로그램에는 필요 없으므로 exe에 넣지 않는다.
EXCLUDE = ["numpy", "pandas", "PIL", "lxml", "matplotlib", "scipy", "pytest", "IPython", "setuptools", "pip"]


def main() -> int:
    cmd = [sys.executable, "-m", "PyInstaller", "--onefile", "--windowed", "--name", "PrivacyMask",
           "--clean", "--noconfirm", "--distpath", str(DIST), "--workpath", str(ROOT / "build"),
           "--specpath", str(ROOT / "build")]
    for name in EXCLUDE:
        cmd += ["--exclude-module", name]
    cmd.append(str(ROOT / "PrivacyMask.py"))      # --add-data 없음: exe 안에 데이터를 넣지 않는다
    code = subprocess.call(cmd, cwd=ROOT)
    if code != 0:
        print("빌드에 실패했습니다. PyInstaller가 설치돼 있는지 확인해 주세요: pip install pyinstaller")
        return code
    rules = DIST / "규칙"
    rules.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / "규칙" / "가림규칙.json", rules / "가림규칙.json")
    if (ROOT / "README.md").exists():
        shutil.copy2(ROOT / "README.md", DIST / "README.md")
    exe = DIST / "PrivacyMask.exe"
    print(f"만들었습니다: {exe} ({exe.stat().st_size / 1024 / 1024:.1f} MB)")
    print(f"규칙 폴더:   {rules}")
    print("배포할 때는 dist 폴더 안의 것을 통째로 전달합니다 (exe와 '규칙' 폴더가 나란히 있어야 합니다).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
