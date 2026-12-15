"""규칙 읽기: exe 옆의 규칙/가림규칙.json 을 읽어 검사한다."""
from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

MODES = ("partial", "pseudo", "label")
MODE_NAMES = {"partial": "일부 가림", "pseudo": "가명", "label": "전부 가림"}


class RuleError(Exception):
    """규칙 파일 문제. 메시지는 사용자에게 그대로 보여 줄 한국어 문장."""


@dataclass(frozen=True)
class Rule:
    name: str            # 규칙 파일에 적힌 이름 (예: "이름(직급 앞)")
    label: str           # 이름표 (괄호를 뗀 것, 예: "이름")
    pattern: re.Pattern


@dataclass
class RuleSet:
    rules: list[Rule]
    default_mode: str = "partial"
    extra_names: list[str] = field(default_factory=list)
    skip_prefixes: list[str] = field(default_factory=list)
    path: Path | None = None

    def names(self) -> list[str]:
        return [r.name for r in self.rules]


def label_of(rule_name: str) -> str:
    """규칙 이름에서 괄호 설명을 뗀 이름표. '이름(직급 앞)' -> '이름'"""
    label = re.sub(r"\s*\(.*?\)\s*", "", rule_name).strip()
    return label or rule_name


def app_dir() -> Path:
    """exe로 돌 때는 exe가 있는 폴더, 소스로 돌 때는 프로젝트 폴더."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def default_rules_path() -> Path:
    return app_dir() / "규칙" / "가림규칙.json"


def _string_list(data: dict, key: str) -> list[str]:
    value = data.get(key, [])
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise RuleError(f"규칙 파일의 '{key}' 항목은 글자 목록이어야 합니다. 예: [\"홍길동\"]")
    return [v for v in value if v.strip()]


def load_rules(path: Path | str | None = None) -> RuleSet:
    path = Path(path) if path else default_rules_path()
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        raise RuleError(
            f"규칙 파일을 찾을 수 없습니다.\n찾은 위치: {path}\n"
            "프로그램(exe) 옆에 '규칙' 폴더와 그 안의 '가림규칙.json' 파일이 있어야 합니다."
        ) from None
    except UnicodeDecodeError:
        raise RuleError(
            f"규칙 파일을 읽을 수 없습니다. UTF-8로 저장해 주세요.\n파일: {path}"
        ) from None
    except OSError as e:
        raise RuleError(f"규칙 파일을 열 수 없습니다.\n파일: {path}\n이유: {e.strerror or e}") from None

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        raise RuleError(
            f"규칙 파일의 JSON 형식이 깨졌습니다. {e.lineno}번째 줄 {e.colno}번째 글자 근처를 확인해 주세요.\n"
            f"파일: {path}\n(쉼표·따옴표·중괄호가 빠지지 않았는지, 정규식의 \\ 를 \\\\ 로 썼는지 확인)"
        ) from None

    if not isinstance(data, dict):
        raise RuleError(f"규칙 파일의 맨 바깥은 {{ }} 여야 합니다.\n파일: {path}")
    patterns = data.get("patterns")
    if not isinstance(patterns, dict) or not patterns:
        raise RuleError(
            f"규칙 파일에 'patterns' 항목이 없거나 비어 있습니다.\n파일: {path}\n"
            "예: \"patterns\": { \"휴대전화\": \"01[016789]-\\\\d{4}-\\\\d{4}\" }"
        )

    rules: list[Rule] = []
    for name, source in patterns.items():
        if not isinstance(source, str) or not source:
            raise RuleError(f"규칙 '{name}'의 정규식이 비어 있거나 글자가 아닙니다.")
        try:
            compiled = re.compile(source)
        except re.error as e:
            where = f" ({e.pos + 1}번째 글자 근처)" if e.pos is not None else ""
            raise RuleError(
                f"규칙 '{name}'의 정규식이 잘못됐습니다{where}.\n이유: {e.msg}\n정규식: {source}"
            ) from None
        if compiled.fullmatch(""):
            raise RuleError(f"규칙 '{name}'의 정규식이 빈 글자에도 맞습니다. 모든 곳이 가려지므로 쓸 수 없습니다.")
        rules.append(Rule(name=name, label=label_of(name), pattern=compiled))

    mode = data.get("가림방식", "partial")
    if mode not in MODES:
        raise RuleError(
            f"규칙 파일의 '가림방식' 값이 잘못됐습니다: {mode!r}\npartial / pseudo / label 중 하나여야 합니다."
        )

    return RuleSet(
        rules=rules,
        default_mode=mode,
        extra_names=_string_list(data, "추가_이름"),
        skip_prefixes=_string_list(data, "예외_접두어"),
        path=path,
    )
