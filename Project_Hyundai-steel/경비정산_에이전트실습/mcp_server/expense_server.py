"""경비정산 조회 MCP 서버 (stdio, 읽기 전용).

Claude Code가 이 파일을 실행하고 표준입출력(stdin/stdout)으로 JSON 메시지를 주고받는다.
주의: stdout은 MCP 통신 전용이다. print()를 쓰면 통신이 깨진다. 기록은 stderr로.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from mcp.server.mcpserver import MCPServer  # mcp 2.x (1.x의 FastMCP가 이름이 바뀜)
from mcp.types import ToolAnnotations

import expense_core as core

server = MCPServer(
    name="expense",
    instructions=(
        "2026년 9~11월 출장비·경비 신청(교육용 가상 데이터)을 조회한다. 금액은 원 단위. "
        "숫자는 반드시 이 도구 결과를 인용하고 추정하지 않는다. 지급·반려를 확정하지 않는다."
    ),
)

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)


def _safe(fn, *args):
    """오류는 사람이 읽을 문장으로만 돌려준다. 경로·스택은 내보내지 않는다."""
    try:
        return fn(*args)
    except core.DataError as error:
        return {"error": str(error)}
    except Exception:
        return {"error": "계산 중 예상하지 못한 오류가 났습니다. 입력값을 확인하고, 계속되면 담당자에게 알려 주세요."}


@server.tool(annotations=READ_ONLY)
def check_expenses(month: str) -> dict:
    """한 달치 경비 신청에서 규정 위반 의심 건을 찾는다.

    언제 쓰나: "11월 경비 점검해줘", "반려할 건 있어?" 처럼 정산 전 점검할 때.
    month: YYYY-MM (예: 2026-11). 데이터는 2026-09 ~ 2026-11.
    찾는 것: 한도 초과(숙박 1박·식대 1일, 직급별), 증빙 누락, 중복 청구 의심,
    출장기간 밖, 출장번호 없는 숙박, 출장명령 없음, 출장자 불일치.
    돌려주는 값: 신청번호·사번·이름·부서·일자·항목·금액(원)·구분·내용·근거(규정) 목록.
    """
    return _safe(core.check_expenses, month)


@server.tool(annotations=READ_ONLY)
def get_month_summary(month: str) -> dict:
    """한 달치 정산 요약.

    언제 쓰나: "11월 경비 얼마나 나왔어?", 정산 보고서의 합계가 필요할 때.
    month: YYYY-MM.
    돌려주는 값: 신청 건수·금액, 지급 가능(확인 필요 제외) 건수·금액, 확인 필요 건수·금액, 부서·항목별 건수·금액(원).
    """
    return _safe(core.month_summary, month)


@server.tool(annotations=READ_ONLY)
def get_expense_trend(start_month: str, end_month: str, dept: str | None = None) -> dict:
    """여러 달의 부서·항목별 건수·금액 추이와 '급증' 항목.

    언제 쓰나: "3개월 추이", "늘어난 경비 있어?" 처럼 규정 안이지만 평소와 다른 흐름을 볼 때.
    start_month, end_month: YYYY-MM. dept: 부서 이름(예: 구매팀), 비우면 전체.
    구분: '출장'(출장번호 있음) / '시내'(출장번호 없음).
    급증 = 매달 건수가 늘고 마지막 달이 첫 달의 2배 이상. 원인은 판단하지 않는다.
    """
    return _safe(core.expense_trend, start_month, end_month, dept)


if __name__ == "__main__":
    server.run("stdio")
