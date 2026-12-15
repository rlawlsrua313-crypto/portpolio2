"""개인정보 가림 도구 시작점. 인자가 없으면 화면, 있으면 명령줄 모드."""
import sys


def main() -> int:
    if len(sys.argv) > 1:
        from privacymask.cli import main as cli_main
        return cli_main(sys.argv[1:])
    try:
        from privacymask.gui import main as gui_main
        return gui_main()
    except Exception as e:      # 화면을 띄우지 못해도 말없이 꺼지지 않는다
        try:
            from tkinter import messagebox
            messagebox.showerror("개인정보 가림 도구",
                                 f"프로그램을 시작하지 못했습니다.\n({type(e).__name__}: {e})")
        except Exception:
            print(f"오류: 프로그램을 시작하지 못했습니다 ({type(e).__name__}: {e})", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
