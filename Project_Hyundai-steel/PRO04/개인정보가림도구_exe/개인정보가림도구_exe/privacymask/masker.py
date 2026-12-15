"""글 가리기: 규칙을 위에서부터 적용하고, 이미 가린 부분은 다시 건드리지 않는다.

원래 값은 이 모듈 밖으로 (가린 글 말고는) 내보내지 않는다.
가명 번호표는 Masker 객체 안(메모리)에만 있고 저장하지 않는다.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .rules import MODES, Rule, RuleSet

EXTRA_NAME_RULE = "이름(추가)"
NAME_HEADER_WORDS = ("이름", "성명", "성함", "담당", "대표자", "신청자", "작성자")


@dataclass(frozen=True)
class Hit:
    rule: str      # 규칙 이름 또는 "열: 담당자"
    masked: str    # 가린 뒤 모습 (원래 값은 담지 않는다)


# ---------------------------------------------------------------- 일부 가림

def _stars(text: str) -> str:
    return re.sub(r"[^\s\-.]", "*", text)


def _generic(v: str) -> str:
    return v[:1] + _stars(v[1:])


def _name(v: str) -> str:
    n = len(v)
    if n <= 1:
        return "*"
    if n == 2:
        return v[0] + "*"
    return v[0] + "*" * (n - 2) + v[-1]


def _rrn(v: str) -> str:
    m = re.fullmatch(r"(\d{6})(\s?-?\s?)(\d)(\d{6})", v)
    return m[1] + m[2] + m[3] + "*" * 6 if m else _generic(v)


def _mobile(v: str) -> str:
    m = re.fullmatch(r"(01\d)([-. ]?)(\d{3,4})([-. ]?)(\d{4})", v)
    return m[1] + m[2] + "*" * len(m[3]) + m[4] + m[5] if m else _generic(v)


def _phone(v: str) -> str:
    m = re.fullmatch(r"(02|0\d{2})([-. ]?)(\d{3,4})([-. ]?)(\d{4})", v)
    return m[1] + m[2] + "*" * len(m[3]) + m[4] + m[5] if m else _generic(v)


def _email(v: str) -> str:
    local, at, domain = v.partition("@")
    keep = 2 if len(local) > 2 else 1
    return local[:keep] + "***" + at + domain


def _card(v: str) -> str:
    parts = re.split(r"([- ])", v)
    if len(parts) < 5:
        return _generic(v)
    for i in range(2, len(parts) - 1, 2):
        parts[i] = "*" * len(parts[i])
    return "".join(parts)


def _account(v: str) -> str:
    parts = v.split("-")
    if len(parts) < 3:
        return _generic(v)
    for i in range(1, len(parts) - 1):
        parts[i] = "*" * len(parts[i])
    last = parts[-1]
    parts[-1] = "*" * max(len(last) - 3, 0) + last[-3:]
    return "-".join(parts)


def _passport(v: str) -> str:
    return v[0] + "*" * (len(v) - 3) + v[-2:] if len(v) >= 4 else _generic(v)


def _empno(v: str) -> str:
    return v[0] + "*" * (len(v) - 3) + v[-2:] if len(v) >= 4 else _generic(v)


# 이름표에 든 낱말로 형태를 고른다 (위에서부터 먼저 맞는 것)
_PARTIAL = (
    (("주민", "외국인"), _rrn),
    (("휴대", "핸드폰"), _mobile),
    (("전화", "팩스"), _phone),
    (("이메일", "메일"), _email),
    (("카드",), _card),
    (("계좌",), _account),
    (("여권",), _passport),
    (NAME_HEADER_WORDS, _name),
    (("사번", "사원번호"), _empno),
)


def partial_mask(label: str, value: str) -> str:
    for words, func in _PARTIAL:
        if any(w in label for w in words):
            return func(value)
    return _generic(value)


def _is_name_label(label: str) -> bool:
    return any(w in label for w in NAME_HEADER_WORDS)


def _pseudo_key(label: str, value: str) -> str:
    if "메일" in label:
        return value.strip().lower()
    return re.sub(r"[\s.\-]", "", value)


# ---------------------------------------------------------------- Masker

class Masker:
    def __init__(self, ruleset: RuleSet, mode: str | None = None, enabled=None):
        mode = mode or ruleset.default_mode
        if mode not in MODES:
            raise ValueError(f"가리는 방식이 잘못됐습니다: {mode}")
        self.mode = mode
        self.all_rules: list[Rule] = list(ruleset.rules)
        on = set(ruleset.names()) if enabled is None else set(enabled)
        self.rules: list[Rule] = [r for r in self.all_rules if r.name in on]
        names = sorted({n.strip() for n in ruleset.extra_names if n.strip()}, key=len, reverse=True)
        if names:
            extra = Rule(EXTRA_NAME_RULE, "이름", re.compile("|".join(map(re.escape, names))))
            self.rules.append(extra)
        self.skip_prefixes = tuple(ruleset.skip_prefixes)
        self._numbers: dict[str, dict[str, int]] = {}   # 가명 번호표 (저장하지 않음)

    # 값 하나를 고른 방식으로 바꾼다
    def _convert(self, label: str, value: str) -> str:
        if self.mode == "label":
            return f"[{label}]"
        if self.mode == "pseudo":
            table = self._numbers.setdefault(label, {})
            n = table.setdefault(_pseudo_key(label, value), len(table) + 1)
            return f"{label}-{n:02d}"
        return partial_mask(label, value)

    def _skipped(self, text: str) -> bool:
        return bool(self.skip_prefixes) and text.lstrip().startswith(self.skip_prefixes)

    def mask_text(self, text: str) -> tuple[str, list[Hit]]:
        """글에 켜진 규칙을 위에서부터 적용한다."""
        if not text or self._skipped(text):
            return text, []
        claimed: list[tuple[int, int, Rule]] = []
        for rule in self.rules:
            for m in rule.pattern.finditer(text):
                s, e = m.span()
                if s == e or any(s < ce and cs < e for cs, ce, _ in claimed):
                    continue  # 이미 가린 부분과 겹치면 건드리지 않는다
                claimed.append((s, e, rule))
        if not claimed:
            return text, []
        claimed.sort(key=lambda c: c[0])
        out, hits, pos = [], [], 0
        for s, e, rule in claimed:
            masked = self._convert(rule.label, text[s:e])
            out += [text[pos:s], masked]
            hits.append(Hit(rule.name, masked))
            pos = e
        out.append(text[pos:])
        return "".join(out), hits

    def mask_column_value(self, value, header: str) -> tuple[str, list[Hit]]:
        """'통째로 가릴 열'의 칸 하나. 값 전체를 가리되 이름 뒤 직급은 남긴다."""
        if value is None:
            return "", []
        text = value if isinstance(value, str) else _number_text(value)
        core = text.strip()
        if not core or self._skipped(text):
            return text, []
        rule_name = f"열: {header}"
        lead = text[: len(text) - len(text.lstrip())]
        tail = text[len(text.rstrip()):]

        # 1) 값 전체가 어떤 규칙에 맞으면 그 규칙의 형태로 (끈 규칙이어도 열은 가린다)
        for rule in self.all_rules:
            if not _is_name_label(rule.label) and rule.pattern.fullmatch(core):
                masked = self._convert(rule.label, core)
                return lead + masked + tail, [Hit(rule_name, masked)]

        header = header.strip()
        # 2) 이름: 이름만 가리고 뒤의 직급은 남긴다
        name_end = self._name_end(core, header)
        if name_end:
            masked = self._convert("이름", core[:name_end]) + core[name_end:]
            return lead + masked + tail, [Hit(rule_name, masked)]

        # 3) 그 밖: 열 이름을 이름표로
        label = "이름" if _is_name_label(header) else header
        masked = self._convert(label, core)
        return lead + masked + tail, [Hit(rule_name, masked)]

    def _name_end(self, core: str, header: str) -> int:
        """값이 '이름' 또는 '이름 직급' 꼴이면 이름이 끝나는 자리, 아니면 0."""
        for rule in self.all_rules:          # 규칙 파일의 이름 규칙(직급 목록)을 먼저 따른다
            if _is_name_label(rule.label):
                m = rule.pattern.match(core)
                # 뒤에 직급 한 낱말만 있을 때만 (긴 글이면 이름 칸이 아니다)
                if m and m.end() > 0 and len(core[m.end():].split()) <= 1:
                    return m.end()
        if _is_name_label(header):
            m = re.match(r"[가-힣]{2,4}(?=$|\s)", core)
            if m:
                return m.end()
        return 0


def _number_text(value) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)
