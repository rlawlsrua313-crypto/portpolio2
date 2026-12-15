"""가림보고서.html 만들기. 원래 값은 적지 않는다 (가린 뒤 모습만)."""
from __future__ import annotations

from collections import Counter
from html import escape as h
from pathlib import Path

REPORT_NAME = "가림보고서.html"

_CSS = """
body{font-family:'Malgun Gothic','맑은 고딕',sans-serif;margin:32px auto;max-width:1040px;padding:0 20px;color:#1f2933;line-height:1.5}
h1{font-size:22px;margin:0 0 4px} h2{font-size:16px;margin:32px 0 8px;border-bottom:2px solid #1f2933;padding-bottom:4px}
.meta{color:#52606d;font-size:13px;margin:2px 0}
.cards{display:flex;gap:12px;margin:16px 0;flex-wrap:wrap}
.card{border:1px solid #cbd2d9;border-radius:6px;padding:10px 16px;min-width:120px}
.card b{display:block;font-size:22px}
.card span{font-size:12px;color:#52606d}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{border:1px solid #cbd2d9;padding:5px 8px;text-align:left;vertical-align:top}
th{background:#f0f4f8;position:sticky;top:0}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
td.m{font-family:Consolas,'Malgun Gothic',monospace}
tr.total td{font-weight:bold;background:#f8fafc}
.warn{background:#fff8e1;border:1px solid #f0c36d;border-radius:6px;padding:8px 14px;font-size:13px;margin:8px 0}
.note{color:#52606d;font-size:12px;margin-top:6px}
@media print{th{position:static}}
"""


def _table(head: list[tuple[str, str]], rows: list[list[tuple[str, str]]]) -> str:
    out = ["<table><thead><tr>"]
    out += [f'<th class="{c}">{h(t)}</th>' if c else f"<th>{h(t)}</th>" for t, c in head]
    out.append("</tr></thead><tbody>")
    for row in rows:
        tr_class = ' class="total"' if row and row[0][1] == "total" else ""
        out.append(f"<tr{tr_class}>")
        out += [f'<td class="{c}">{h(str(t))}</td>' if c and c != "total" else f"<td>{h(str(t))}</td>" for t, c in row]
        out.append("</tr>")
    out.append("</tbody></table>")
    return "".join(out)


def build_report(*, when: str, mode_name: str, rules_on: list[str], columns: list[str],
                 missing_columns: list[str], files: list[tuple[str, str]], records, skipped) -> str:
    """files: (원본 이름, 사본 이름) / records: Record 목록 / skipped: (이름, 이유) 목록"""
    by_file_rule = Counter((r.file, r.rule) for r in records)
    by_rule = Counter(r.rule for r in records)
    rule_order = list(dict.fromkeys(r.rule for r in records))
    rule_order.sort(key=lambda n: (n.startswith("열: "), rules_on.index(n) if n in rules_on else len(rules_on)))

    p = ["<!DOCTYPE html><html lang='ko'><head><meta charset='utf-8'>",
         "<meta name='viewport' content='width=device-width,initial-scale=1'>",
         f"<title>가림보고서</title><style>{_CSS}</style></head><body>",
         "<h1>가림보고서</h1>",
         f"<p class='meta'>만든 때: {h(when)} · 가리는 방식: <b>{h(mode_name)}</b></p>",
         f"<p class='meta'>켠 규칙: {h(', '.join(rules_on) or '없음')}</p>",
         f"<p class='meta'>통째로 가린 열: {h(', '.join(columns) or '없음')}</p>",
         "<div class='cards'>",
         f"<div class='card'><b>{len(files)}</b><span>가린 파일</span></div>",
         f"<div class='card'><b>{len(records)}</b><span>가린 곳</span></div>",
         f"<div class='card'><b>{len(skipped)}</b><span>건너뛴 파일</span></div>",
         "</div>"]

    if missing_columns:
        p.append(f"<div class='warn'>'통째로 가릴 열' 중 어느 파일에서도 찾지 못한 열: "
                 f"<b>{h(', '.join(missing_columns))}</b> — 열 이름(첫 줄)과 글자가 같은지 확인해 주세요.</div>")

    p.append("<h2>파일·규칙별 건수</h2>")
    if files:
        head = [("원본 파일", ""), ("가린 사본", "")] + [(r, "n") for r in rule_order] + [("합계", "n")]
        rows = []
        for src, dst in files:
            counts = [by_file_rule.get((src, r), 0) for r in rule_order]
            rows.append([(src, ""), (dst, "")] + [(c or "", "n") for c in counts] + [(sum(counts), "n")])
        rows.append([("합계", "total"), ("", "")] + [(by_rule[r], "n") for r in rule_order] + [(len(records), "n")])
        p.append(_table(head, rows))
    else:
        p.append("<p>가린 파일이 없습니다.</p>")

    p.append("<h2>건너뛴 파일</h2>")
    if skipped:
        p.append(_table([("파일", ""), ("이유", "")], [[(n, ""), (why, "")] for n, why in skipped]))
    else:
        p.append("<p>없습니다.</p>")

    p.append("<h2>위치별 목록</h2>")
    if records:
        head = [("번호", "n"), ("파일", ""), ("시트", ""), ("셀", ""), ("규칙", ""), ("가린 뒤 모습", "")]
        rows = [[(i, "n"), (r.file, ""), (r.sheet or "-", ""), (r.cell, ""), (r.rule, ""), (r.masked, "m")]
                for i, r in enumerate(records, 1)]
        p.append(_table(head, rows))
    else:
        p.append("<p>가린 곳이 없습니다.</p>")

    p.append("<p class='note'>이 보고서에는 원래 값을 적지 않습니다. "
             "규칙은 정규식으로 찾으므로 놓치는 곳이 있을 수 있습니다. 가린 사본을 넘기기 전에 눈으로 한 번 확인해 주세요.</p>")
    p.append("</body></html>")
    return "\n".join(p)


def write_report(path: Path, html: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(html, encoding="utf-8")
