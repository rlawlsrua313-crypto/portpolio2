from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent
TASK = "MapServer"
STARTUP_NAME = "MapServer_시작.bat"


def loop_bat() -> Path:
    return BASE / "map_server_loop.bat"


def startup_dir() -> Path:
    appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"


def _console_encoding() -> str:
    try:
        import ctypes
        cp = ctypes.windll.kernel32.GetConsoleOutputCP()  # type: ignore[attr-defined]
        if cp:
            return f"cp{cp}"
    except Exception:
        pass
    return "utf-8"


def _run(args: list[str]) -> tuple[int, str]:
    r = subprocess.run(args, capture_output=True)
    enc = _console_encoding()
    out = b""
    for part in (r.stdout, r.stderr):
        if isinstance(part, str):
            part = part.encode("utf-8", "replace")
        out += part or b""
    try:
        text = out.decode(enc, errors="replace")
    except LookupError:
        text = out.decode("utf-8", errors="replace")
    return r.returncode, text


def register() -> str:
    """작업 스케줄러 등록을 먼저 시도하고, 안 되면 시작프로그램 폴더에 넣는다. 쓴 방법을 돌려준다."""
    bat = str(loop_bat())
    code, text = _run(["schtasks", "/Create", "/TN", TASK, "/SC", "ONLOGON",
                       "/TR", f'"{bat}"', "/RL", "LIMITED", "/F"])
    if code == 0:
        try:
            (startup_dir() / STARTUP_NAME).unlink()  # 중복 실행 방지
        except FileNotFoundError:
            pass
        return "schtasks"
    print("작업 스케줄러 등록이 안 됐습니다(관리자 권한이 필요할 수 있음):", text.strip())
    _run(["schtasks", "/Delete", "/TN", TASK, "/F"])  # 반쯤 등록된 것 정리, 실패 무시
    d = startup_dir()
    d.mkdir(parents=True, exist_ok=True)
    content = f'@echo off\r\nchcp 65001 >nul\r\nstart "{TASK}" /min cmd /c ""{bat}""\r\n'
    (d / STARTUP_NAME).write_bytes(content.encode("utf-8"))
    return "startup"


def delete() -> None:
    _run(["schtasks", "/Delete", "/TN", TASK, "/F"])  # 없으면 실패해도 무시
    f = startup_dir() / STARTUP_NAME
    try:
        f.unlink()
    except FileNotFoundError:
        pass


def main(argv: list[str]) -> int:
    if "--delete" in argv:
        delete()
        print("자동 시작을 해제했습니다. (작업 스케줄러와 시작프로그램 폴더 모두 정리)")
        return 0
    method = register()
    if method == "schtasks":
        print("자동 시작 등록 완료: 작업 스케줄러(MapServer). 로그인할 때마다 서버가 켜집니다.")
    else:
        print("자동 시작 등록 완료: 시작프로그램 폴더에 MapServer_시작.bat 을 넣었습니다.")
        print("위치:", startup_dir())
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
