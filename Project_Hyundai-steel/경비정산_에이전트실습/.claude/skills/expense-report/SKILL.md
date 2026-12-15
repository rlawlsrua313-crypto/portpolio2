---
name: expense-report
description: 에이전트 ②(expense-analyst)로 월간 정산보고서(Markdown·한글 HWPX)와 급증 부서 확인 요청 메일 초안을 만든다. 담당자가 /expense-report YYYY-MM 으로 실행한다.
argument-hint: "[YYYY-MM]"
disable-model-invocation: true
---

# 정산 보고 (에이전트 ②)

대상 월: `$ARGUMENTS`

1. expense-analyst 에이전트에게 맡긴다. 월을 넘긴다.
2. 끝나면 만든 파일 경로와 핵심 3줄을 보여 준다.
3. 한글 파일의 검토자 칸은 사람이 채우고, 메일은 사람이 검토 후 보낸다고 안내한다.