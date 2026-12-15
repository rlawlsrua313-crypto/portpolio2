"""명령줄 모드: 화면 없이 같은 처리(run)를 한다.

    PrivacyMask.exe --cli <파일 또는 폴더> [--mode partial|pseudo|label]
                    [--columns "이름,담당자,사번"] [--rules "휴대전화,이메일"] [--out 결과폴더]

종료 코드: 0 성공 / 1 일부 파일을 처리하지 못함 / 2 시작할 수 없음(규칙 파일 오류, 잘못된 인자 등)
"""
from __future__ import annotations

import argparse
import sys

from .rules import MODES, RuleError, load_rules
from .run import MaskError, parse_columns, run


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        print(f"오류: 명령줄 인자가 잘못됐습니다 ({message})", file=sys.stderr)
        raise SystemExit(2)


def build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog="PrivacyMask", description="개인정보 가림 도구 (명령줄 모드)", add_help=False)
    p.add_argument("-h", "--help", action="help", help="이 도움말을 보여 줍니다")
    p.add_argument("--cli", action="store_true", help="화면 없이 실행합니다")
    p.add_argument("targets", nargs="+", metavar="대상", help="파일(여러 개 가능) 또는 폴더 하나")
    p.add_argument("--mode", choices=MODES, help="가리는 방식: partial 일부 가림 / pseudo 가명 / label 전부 가림 (기본: 규칙 파일의 값)")
    p.add_argument("--columns", default="", metavar="열", help='통째로 가릴 열. 쉼표로 구분 (예: "이름,담당자,사번")')
    p.add_argument("--rules", default=None, metavar="규칙", help="켤 규칙 이름. 쉼표로 구분 (기본: 전부)")
    p.add_argument("--out", default=None, metavar="폴더", help="결과 폴더 (기본: 파일 옆 가림결과/ 또는 폴더 바깥 <폴더이름>_가림결과/)")
    p.add_argument("--rules-file", default=None, metavar="파일", help="규칙 파일 (기본: 프로그램 옆 규칙/가림규칙.json)")
    return p


def _prepare_output() -> None:
    """창 프로그램(exe)은 콘솔이 없다. 명령 프롬프트에서 실행했으면 그 창에 붙어서 메시지를 보여 준다."""
    if sys.stdout is None or sys.stderr is None:
        try:
            import ctypes
            if ctypes.windll.kernel32.AttachConsole(-1):        # 부모(명령 프롬프트)의 콘솔
                console = open("CONOUT$", "w", encoding="utf-8", errors="replace", buffering=1)
                sys.stdout = sys.stdout or console
                sys.stderr = sys.stderr or console
        except Exception:
            pass
    import os
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        if stream is None:                                       # 보여 줄 곳이 없으면 버린다 (결과는 보고서에 남는다)
            setattr(sys, name, open(os.devnull, "w", encoding="utf-8"))
            continue
        try:
            if stream.isatty():
                stream.reconfigure(errors="replace")
            else:                                                # 파일·파이프로 받을 때는 UTF-8
                stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass


def main(argv: list[str] | None = None) -> int:
    _prepare_output()
    args = build_parser().parse_args(argv)
    try:
        ruleset = load_rules(args.rules_file)
        enabled = None
        if args.rules is not None:
            enabled = parse_columns(args.rules)
            unknown = [n for n in enabled if n not in ruleset.names()]
            if unknown:
                raise MaskError(
                    f"규칙 파일에 없는 규칙 이름입니다: {', '.join(unknown)}\n쓸 수 있는 규칙: {', '.join(ruleset.names())}"
                )
        result = run(args.targets, mode=args.mode, columns=args.columns, enabled=enabled,
                     ruleset=ruleset, out_dir=args.out, progress=print)
    except (RuleError, MaskError) as e:
        print(f"오류: {e}", file=sys.stderr)
        return 2
    except Exception as e:      # 꺼지지 않고 한국어로 알린다
        print(f"오류: 예상하지 못한 문제로 처리를 마치지 못했습니다 ({type(e).__name__}: {e})", file=sys.stderr)
        return 2
    for name, why in result.skipped:
        print(f"건너뜀: {name} — {why}")
    if result.missing_columns:
        print(f"주의: 어느 파일에서도 찾지 못한 열: {', '.join(result.missing_columns)}")
    return 1 if result.failed else 0
