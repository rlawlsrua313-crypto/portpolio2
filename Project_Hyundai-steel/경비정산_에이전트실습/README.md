# 경비정산 에이전트 실습 · 출장비·경비 월말 정산 에이전트

모든 데이터와 문서는 **교육용 가상 자료**입니다.

| 들어 있는 것 | 하는 일 |
|---|---|
| `.mcp.json` | MCP 서버 등록: expense(경비 조회, Python). **kordoc(한글 문서, Node.js)은 실습 중 채팅으로 직접 추가** |
| `.claude/agents/expense-checker.md` | 에이전트 ① 정산 점검 |
| `.claude/skills/expense-check/` | `/expense-check YYYY-MM` 점검 → 담당자 결정 기록 |
| `.claude/skills/expense-rules/` | 점검 기준 지식 (Claude가 필요할 때 읽음) |
| `.claude/settings.json` | 조회 도구 허용, `데이터/` 쓰기 금지 |
| `데이터/` | 경비신청(2026-09~11)·직원명부·출장명령·경비규정 엑셀 |
| `입력/출장및경비지급규정.hwpx` | 가상 규정 (한글 파일) |
| `mcp_server/`, `expense_core.py`, `tests/` | expense 서버 코드와 시험 |

**오늘 직접 만들 것** (따라하기 04): 에이전트 ② `expense-analyst`, 스킬 `/expense-report`, 연결 스킬 `/month-close`

시작: `경비정산_에이전트실습_따라하기.md`