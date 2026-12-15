---
name: month-close
description: 두 에이전트를 연결해 월말 경비 정산(점검 → 담당자 결정 → 정산보고서·확인 메일)을 순서대로 진행한다. 담당자가 /month-close YYYY-MM 으로 실행한다.
argument-hint: "[YYYY-MM]"
disable-model-invocation: true
---

# 월말 경비 정산

대상 월: `$ARGUMENTS`. 단계마다 한 줄로 진행 상황을 알린다.

## 1단계. 점검 (에이전트 ①)
- expense-checker 에이전트에게 맡기고 확인 필요 표와 질문을 보여 준다.

## 2단계. 담당자 결정 ⏸
- 반드시 멈추고 기다린다. 결정을 결과/승인기록_<월>.md에 기록한다. 말하지 않은 번호는 "미결정".

## 3단계. 정산 보고 (에이전트 ②)
- expense-analyst 에이전트에게 맡긴다. 승인기록을 반영하게 한다.

## 마무리
단계·결과·파일을 표 하나로 보여 준다.