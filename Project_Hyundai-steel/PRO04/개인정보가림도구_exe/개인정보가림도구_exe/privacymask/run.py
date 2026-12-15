"""전체 처리 한 번. 화면과 명령줄이 이 함수를 함께 쓴다."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Callable

from .files import SUPPORTED, FileProblem, Record, output_name, process_file
from .masker import Masker
from .report import REPORT_NAME, build_report, write_report
from .rules import MODE_NAMES, RuleSet, load_rules

RESULT_DIR = "가림결과"


class MaskError(Exception):
    """처리를 시작할 수 없는 문제 (한국어 메시지)."""


@dataclass
class Result:
    report: Path | None = None
    out_dirs: list[Path] = field(default_factory=list)
    outputs: list[Path] = field(default_factory=list)
    records: list[Record] = field(default_factory=list)
    skipped: list[tuple[str, str]] = field(default_factory=list)   # (파일 이름, 이유)
    missing_columns: list[str] = field(default_factory=list)
    failed: int = 0                                                # 읽기·저장에 실패한 파일 수


def parse_columns(text: str | None) -> list[str]:
    """'이름, 담당자, 사번' -> ['이름', '담당자', '사번']"""
    parts = [p.strip() for p in re.split(r"[,，;\n]", text or "")]
    return list(dict.fromkeys(p for p in parts if p))


def _inside(child: Path, parent: Path) -> bool:
    child, parent = child.resolve(), parent.resolve()
    return child == parent or parent in child.parents


def plan_targets(targets: list[Path], out_dir: Path | None = None):
    """대상(파일 여럿 또는 폴더 하나)에서 (원본, 결과 폴더) 목록과 미리 건너뛸 것, 보고서 폴더를 정한다."""
    targets = [Path(t) for t in targets]
    if not targets:
        raise MaskError("가릴 파일이나 폴더를 먼저 골라 주세요.")
    for t in targets:
        if not t.exists():
            raise MaskError(f"찾을 수 없습니다: {t}")
    dirs = [t for t in targets if t.is_dir()]
    skipped: list[tuple[str, str]] = []

    if dirs:
        if len(targets) > 1:
            raise MaskError("폴더는 한 번에 하나만 고를 수 있습니다. (파일과 폴더를 섞을 수도 없습니다)")
        folder = dirs[0].resolve()
        if out_dir is None:
            if folder.parent == folder:
                raise MaskError("드라이브 전체는 고를 수 없습니다. 폴더를 골라 주세요.")
            out = folder.parent / f"{folder.name}_{RESULT_DIR}"
        else:
            out = Path(out_dir).resolve()
            if _inside(out, folder):
                raise MaskError(
                    "결과 폴더를 입력 폴더 안으로 지정할 수 없습니다 (원본 보호).\n"
                    f"입력 폴더: {folder}\n결과 폴더: {out}\n입력 폴더 바깥의 위치를 지정해 주세요."
                )
        pairs = []
        try:
            items = sorted(folder.iterdir(), key=lambda p: p.name)
        except OSError as e:
            raise MaskError(f"폴더를 읽을 수 없습니다.\n폴더: {folder}\n이유: {e.strerror or e}") from None
        for item in items:
            if item.is_dir():
                skipped.append((item.name + "\\", "하위 폴더는 처리하지 않습니다"))
            elif item.name.startswith("~$"):
                continue                                  # 엑셀이 만든 임시 잠금 파일
            else:
                pairs.append((item, out))
        return pairs, skipped, out

    pairs = []
    seen = set()
    for f in sorted((t.resolve() for t in targets), key=lambda p: (p.name, str(p))):
        if f in seen:
            continue
        seen.add(f)
        pairs.append((f, Path(out_dir).resolve() if out_dir else f.parent / RESULT_DIR))
    return pairs, skipped, pairs[0][1]


def run(targets, *, mode: str | None = None, columns=None, enabled=None,
        ruleset: RuleSet | None = None, rules_path=None, out_dir=None,
        progress: Callable[[str], None] | None = None) -> Result:
    """가리기 실행. RuleError·MaskError는 시작 전 문제, 파일별 문제는 Result.skipped에 담긴다."""
    say = progress or (lambda msg: None)
    ruleset = ruleset or load_rules(rules_path)
    mode = mode or ruleset.default_mode
    if isinstance(columns, str) or columns is None:
        columns = parse_columns(columns)
    masker = Masker(ruleset, mode, enabled)

    if isinstance(targets, (str, Path)):
        targets = [targets]
    pairs, skipped, report_dir = plan_targets(list(targets), out_dir)
    inputs = {src.resolve() for src, _ in pairs}

    result = Result(skipped=skipped)
    done: list[tuple[str, str]] = []
    used: set[Path] = set()
    found_columns: set[str] = set()

    for i, (src, out) in enumerate(pairs, 1):
        if src.suffix.lower() not in SUPPORTED:
            result.skipped.append((src.name, f"지원하지 않는 형식입니다 ({src.suffix or '확장자 없음'})"))
            say(f"[{i}/{len(pairs)}] 건너뜀: {src.name} (지원하지 않는 형식)")
            continue
        dst = out / output_name(src)
        n = 2
        while dst in used or dst.resolve() in inputs:       # 이름이 겹치면 (2), (3)…  원본은 절대 덮어쓰지 않는다
            dst = out / f"{src.stem}_가림({n}){src.suffix}"
            n += 1
        say(f"[{i}/{len(pairs)}] 가리는 중: {src.name}")
        try:
            records, found = process_file(src, dst, masker, columns)
        except FileProblem as e:
            result.skipped.append((src.name, str(e)))
            result.failed += 1
            say(f"    건너뜀: {e}")
            continue
        except Exception as e:                               # 예상 못 한 문제도 그 파일만 건너뛴다
            result.skipped.append((src.name, f"처리하지 못했습니다 ({type(e).__name__})"))
            result.failed += 1
            say(f"    건너뜀: 처리하지 못했습니다 ({type(e).__name__})")
            continue
        used.add(dst)
        found_columns |= found
        result.records += records
        result.outputs.append(dst)
        if out not in result.out_dirs:
            result.out_dirs.append(out)
        done.append((src.name, dst.name))
        say(f"    {len(records)}곳 가림 → {dst.name}")

    has_xlsx = any(s.suffix.lower() == ".xlsx" for s, _ in pairs)
    result.missing_columns = [c for c in columns if c not in found_columns] if has_xlsx else []
    if not pairs:
        say("폴더에 파일이 없습니다.")
    elif not done and not result.failed:
        say("가릴 수 있는 파일(.xlsx, .txt)이 없습니다.")

    html = build_report(
        when=datetime.now().strftime("%Y-%m-%d %H:%M"),
        mode_name=MODE_NAMES[mode],
        rules_on=[r.name for r in masker.rules],
        columns=columns,
        missing_columns=result.missing_columns,
        files=done,
        records=result.records,
        skipped=result.skipped,
    )
    report = report_dir / REPORT_NAME
    try:
        write_report(report, html)
    except OSError as e:
        raise MaskError(
            f"가린 사본 {len(done)}개는 저장했지만 보고서를 저장할 수 없습니다.\n위치: {report}\n"
            f"보고서 파일이 다른 프로그램에서 열려 있으면 닫고 다시 해 주세요. ({e.strerror or e})"
        ) from None
    result.report = report
    say(f"끝: 파일 {len(done)}개, {len(result.records)}곳 가림, 건너뜀 {len(result.skipped)}개")
    say(f"보고서: {report}")
    return result
