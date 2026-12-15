"""시험. 실행: python -m unittest discover -s tests -v
1) 계산: 정답 파일(심어 둔 오류 5종 + 숨은 추세)과 일치하는지
2) 통신: 서버를 실제로 띄워 MCP 클라이언트로 도구 목록·호출 확인 (Claude Code와 같은 방식)
"""
import asyncio
import json
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import expense_core as core  # noqa: E402

SEEDED = {"C0093": "한도 초과", "C0097": "증빙 누락", "C0103": "중복 청구 의심",
          "C0145": "중복 청구 의심", "C0102": "출장기간 밖", "C0146": "출장번호 없는 숙박"}


class CoreTests(unittest.TestCase):
    def test_finds_all_seeded_errors(self):
        found = {(i["신청번호"], i["구분"]) for i in core.check_expenses("2026-11")["확인_필요"]}
        for no, kind in SEEDED.items():
            self.assertIn((no, kind), found)
        self.assertEqual({no for no, _ in found}, set(SEEDED))  # 다른 건을 잘못 잡지 않는다

    def test_other_months_clean(self):
        self.assertEqual(core.check_expenses("2026-09")["count"], 0)
        self.assertEqual(core.check_expenses("2026-10")["count"], 0)

    def test_hidden_trend(self):
        surges = core.expense_trend("2026-09", "2026-11")["급증"]
        self.assertEqual(len(surges), 1)
        self.assertEqual((surges[0]["부서"], surges[0]["항목"], surges[0]["구분"], surges[0]["건수"]),
                         ("구매팀", "교통", "시내", [4, 9, 17]))

    def test_summary_adds_up(self):
        s = core.month_summary("2026-11")
        self.assertEqual(s["지급_가능_금액"] + s["확인_필요_금액"], s["신청_금액"])
        self.assertEqual(s["신청_금액"], sum(r["금액"] for r in s["부서_항목별"]))

    def test_bad_inputs(self):
        for m in ["11월", "2026-1", "2026-12"]:
            with self.assertRaises(core.DataError):
                core.check_expenses(m)
        with self.assertRaises(core.DataError):
            core.expense_trend("2026-09", "2026-11", "없는팀")


class ProtocolTests(unittest.TestCase):
    def test_tools_over_stdio(self):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        params = StdioServerParameters(command=sys.executable, args=[str(ROOT / "mcp_server" / "expense_server.py")],
                                       env={**os.environ, "PYTHONIOENCODING": "utf-8"})

        def payload(res):
            data = getattr(res, "structured_content", None) or getattr(res, "structuredContent", None) or json.loads(res.content[0].text)
            return data.get("result", data) if isinstance(data, dict) and set(data) == {"result"} else data

        async def main():
            async with stdio_client(params) as (r, w):
                async with ClientSession(r, w) as s:
                    await s.initialize()
                    tools = await s.list_tools()
                    out = await asyncio.gather(
                        s.call_tool("check_expenses", {"month": "2026-11"}),
                        s.call_tool("get_expense_trend", {"start_month": "2026-09", "end_month": "2026-11"}),
                        s.call_tool("get_month_summary", {"month": "11월"}))
                    return tools, out

        tools, (chk, trend, bad) = asyncio.run(main())
        self.assertEqual({t.name for t in tools.tools}, {"check_expenses", "get_month_summary", "get_expense_trend"})
        for t in tools.tools:
            self.assertIn("언제 쓰나", t.description)
        self.assertEqual(payload(chk)["count"], core.check_expenses("2026-11")["count"])
        self.assertEqual(len(payload(trend)["급증"]), 1)
        err = payload(bad)["error"]
        self.assertIn("YYYY-MM", err)
        self.assertNotIn("\\", err)


if __name__ == "__main__":
    unittest.main()
