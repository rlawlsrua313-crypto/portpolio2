"""키와 네트워크 없이 도는 시험. Gemini 호출은 모두 가짜로 바꾼다."""

import json
import pathlib
import sys

import pytest
import requests

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import app as meet  # noqa: E402

FAKE_KEY = "FAKE-KEY-for-tests-0000"  # 실제 키가 아님
MEMO = "12/14 주간회의. 직원01, 직원02 참석. 3라인 점검은 12/22로 결정."

GOOD_DATA = {
    "meeting_title": "주간회의",
    "datetime": "12/14",
    "attendees": ["직원01", "직원02"],
    "discussion": ["3라인 점검 일정"],
    "decisions": ["3라인 점검은 12/22"],
    "action_items": [{"task": "점검 공지", "owner": "직원02", "due": "확인 필요"}],
}


class FakeResponse:
    def __init__(self, status_code=200, body=None, text=None):
        self.status_code = status_code
        self._body = body
        self._text = text

    def json(self):
        if self._text is not None:
            raise ValueError("not json")
        return self._body


def interaction(data=None, status="completed", text=None):
    """Interactions API 응답 모양."""
    if text is None:
        text = json.dumps(data if data is not None else GOOD_DATA, ensure_ascii=False)
    return {
        "id": "x",
        "status": status,
        "steps": [
            {"type": "thought", "content": []},
            {"type": "model_output", "content": [{"type": "text", "text": text}]},
        ],
    }


@pytest.fixture
def client():
    return meet.app.test_client()


@pytest.fixture
def gemini(monkeypatch):
    """requests.post를 가짜로 바꾸고 호출 내용을 기록한다."""
    calls = []
    state = {"response": FakeResponse(200, interaction()), "raise": None}

    def fake_post(url, headers=None, json=None, timeout=None, **kwargs):
        calls.append({"url": url, "headers": headers, "json": json, "timeout": timeout})
        if state["raise"]:
            raise state["raise"]
        return state["response"]

    monkeypatch.setattr(meet.requests, "post", fake_post)
    state["calls"] = calls
    return state


def post(client, memo=MEMO, api_key=FAKE_KEY, practice=False):
    return client.post("/api/convert", json={"memo": memo, "api_key": api_key, "practice": practice})


# ---------- 화면 ----------

def test_page_has_all_controls(client):
    resp = client.get("/")
    html = resp.get_data(as_text=True)
    assert resp.status_code == 200
    assert 'type="password"' in html
    assert 'id="memo"' in html and 'maxlength="2000"' in html
    assert "연습 모드" in html and "변환" in html and "복사" in html
    for label in ["회의명", "일시", "참석자", "논의 내용", "결정 사항", "액션아이템"]:
        assert label in html


def test_page_does_not_store_key_in_browser(client):
    html = client.get("/").get_data(as_text=True)
    assert "localStorage" not in html
    assert "sessionStorage" not in html
    assert "document.cookie" not in html


# ---------- 연습 모드 ----------

def test_practice_mode_works_without_key(client, gemini):
    resp = post(client, api_key="", practice=True)
    data = resp.get_json()
    assert resp.status_code == 200 and data["ok"] and data["practice"]
    assert set(data["result"]) == {
        "meeting_title", "datetime", "attendees", "discussion", "decisions", "action_items",
    }
    assert gemini["calls"] == []  # AI를 부르지 않음


def test_practice_action_items_are_three_part_lines():
    for line in meet.PRACTICE_RESULT["action_items"]:
        assert len(line.split(" / ")) == 3


# ---------- 입력 검사 ----------

@pytest.mark.parametrize("memo", ["", "   \n ", None])
def test_empty_memo_rejected(client, gemini, memo):
    resp = post(client, memo=memo)
    assert resp.status_code == 400 and "메모" in resp.get_json()["error"]
    assert gemini["calls"] == []


def test_memo_at_limit_accepted(client, gemini):
    assert post(client, memo="가" * 2000).status_code == 200


def test_memo_over_limit_rejected(client, gemini):
    resp = post(client, memo="가" * 2001)
    assert resp.status_code == 400 and "2000자" in resp.get_json()["error"]
    assert gemini["calls"] == []


def test_missing_key_rejected(client, gemini):
    resp = post(client, api_key="  ")
    assert resp.status_code == 400 and "키" in resp.get_json()["error"]
    assert gemini["calls"] == []


def test_malformed_key_rejected(client, gemini):
    resp = post(client, api_key="키 값 abc")
    assert resp.status_code == 400
    assert gemini["calls"] == []


def test_non_json_request_rejected(client):
    resp = client.post("/api/convert", data="hello", content_type="text/plain")
    assert resp.status_code == 400


# ---------- 개인정보 ----------

@pytest.mark.parametrize(
    "text,kind",
    [
        ("연락처 010-1234-5678 로 전화", "전화번호"),
        ("연락처 01012345678", "전화번호"),
        ("사무실 02-123-4567", "전화번호"),
        ("+82 10-1234-5678", "전화번호"),
        ("메일은 someone@example.com 으로", "이메일"),
        ("주민번호 900101-1234567", "주민등록번호"),
        ("9001011234567", "주민등록번호"),
    ],
)
def test_pii_detected_and_not_sent(client, gemini, text, kind):
    resp = post(client, memo="회의 메모. " + text)
    body = resp.get_json()
    assert resp.status_code == 400
    assert kind in body["error"] and "보내지 않았습니다" in body["error"]
    assert gemini["calls"] == []
    # 감지된 값 자체는 다시 보여 주지 않는다
    assert "1234" not in body["error"] and "example.com" not in body["error"]


def test_pii_checked_in_practice_mode_too(client, gemini):
    resp = post(client, memo="전화 010-1234-5678", api_key="", practice=True)
    assert resp.status_code == 400


@pytest.mark.parametrize(
    "text",
    [
        "12/14(월) 10시 회의, 12/22 점검",
        "2026-12-14 10:00 회의",
        "예산 1,200,000원, 수량 3500개",
        "2026.12.14 14:30 시작",
        "직원01 직원02 참석, 3라인",
    ],
)
def test_ordinary_text_is_not_pii(text):
    assert meet.detect_pii(text) == []


# ---------- Gemini 요청 규격 ----------

def test_request_follows_api_spec(client, gemini, monkeypatch):
    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    monkeypatch.delenv("GEMINI_THINKING_LEVEL", raising=False)
    assert post(client).status_code == 200
    call = gemini["calls"][0]
    assert call["url"] == "https://generativelanguage.googleapis.com/v1beta/interactions"
    assert call["headers"]["x-goog-api-key"] == FAKE_KEY
    assert FAKE_KEY not in call["url"]
    assert FAKE_KEY not in json.dumps(call["json"])  # 키는 헤더에만
    body = call["json"]
    assert body["model"] == "gemini-3.5-flash-lite"
    assert body["input"] == MEMO
    assert "확인 필요" in body["system_instruction"]
    fmt = body["response_format"]
    assert fmt["type"] == "text" and fmt["mime_type"] == "application/json"
    assert set(fmt["schema"]["required"]) == set(GOOD_DATA)
    assert body["generation_config"]["max_output_tokens"] == meet.MAX_OUTPUT_TOKENS
    assert body["store"] is False
    assert call["timeout"]


def test_model_can_be_changed_by_env(client, gemini, monkeypatch):
    monkeypatch.setenv("GEMINI_MODEL", "gemini-other-model")
    post(client)
    assert gemini["calls"][0]["json"]["model"] == "gemini-other-model"


def test_thinking_level_can_be_turned_off_by_env(client, gemini, monkeypatch):
    monkeypatch.setenv("GEMINI_THINKING_LEVEL", "")
    post(client)
    assert "thinking_level" not in gemini["calls"][0]["json"]["generation_config"]


# ---------- 결과 처리 ----------

def test_successful_conversion(client, gemini):
    data = post(client).get_json()
    assert data["ok"] and not data["practice"]
    result = data["result"]
    assert result["meeting_title"] == "주간회의"
    assert result["attendees"] == ["직원01", "직원02"]
    assert result["action_items"] == ["점검 공지 / 직원02 / 확인 필요"]


def test_missing_values_become_unknown(client, gemini):
    sparse = {
        "meeting_title": "",
        "attendees": [],
        "discussion": ["재고 불일치"],
        "decisions": [" "],
        "action_items": [{"task": "재고 세기", "owner": "", "due": None}, {"task": ""}],
    }
    gemini["response"] = FakeResponse(200, interaction(sparse))
    result = post(client).get_json()["result"]
    assert result["meeting_title"] == "확인 필요"
    assert result["datetime"] == "확인 필요"
    assert result["attendees"] == ["확인 필요"]
    assert result["decisions"] == ["확인 필요"]
    assert result["action_items"] == ["재고 세기 / 확인 필요 / 확인 필요"]


def test_no_action_items_becomes_unknown(client, gemini):
    gemini["response"] = FakeResponse(200, interaction(dict(GOOD_DATA, action_items=[])))
    assert post(client).get_json()["result"]["action_items"] == ["확인 필요"]


@pytest.mark.parametrize(
    "response",
    [
        FakeResponse(200, interaction(text="이건 JSON이 아님")),
        FakeResponse(200, interaction(text="[1, 2]")),
        FakeResponse(200, {"status": "completed", "steps": []}),
        FakeResponse(200, None, text="<html>"),
        FakeResponse(200, interaction(status="incomplete", text='{"meeting_title": "잘림')),
        FakeResponse(200, interaction(status="failed")),
    ],
)
def test_bad_ai_response_gives_korean_error(client, gemini, response):
    gemini["response"] = response
    resp = post(client)
    body = resp.get_json()
    assert resp.status_code == 502 and not body["ok"]
    assert "다시 시도" in body["error"]


# ---------- Google 오류 ----------

@pytest.mark.parametrize(
    "status,code,keyword",
    [
        (400, "invalid_request", "400"),
        (401, "authentication", "키"),
        (402, "payment_required", "크레딧"),
        (403, "permission_denied", "권한"),
        (404, "model_not_found", "모델"),
        (429, "rate_limit_exceeded", "1분"),
        (429, "quota_exceeded", "하루"),
        (429, "too_many_requests", "한도"),
        (500, "api_error", "내부 오류"),
        (503, "service_unavailable", "혼잡"),
        (504, "deadline_exceeded", "제한 시간"),
        (418, "unknown", "418"),
    ],
)
def test_google_errors_have_korean_messages(client, gemini, status, code, keyword):
    gemini["response"] = FakeResponse(status, {"error": {"code": code, "message": "English text"}})
    resp = post(client)
    body = resp.get_json()
    assert resp.status_code == 502 and not body["ok"]
    assert keyword in body["error"]
    assert "English text" not in body["error"]


def test_error_with_non_json_body(client, gemini):
    gemini["response"] = FakeResponse(503, None, text="<html>Service Unavailable</html>")
    assert "혼잡" in post(client).get_json()["error"]


def test_timeout_and_connection_errors(client, gemini):
    gemini["raise"] = requests.exceptions.Timeout("timed out")
    resp = post(client)
    assert resp.status_code == 504 and "늦습니다" in resp.get_json()["error"]
    gemini["raise"] = requests.exceptions.ConnectionError("no route")
    resp = post(client)
    assert resp.status_code == 502 and "연결" in resp.get_json()["error"]


# ---------- 키가 새지 않는지 ----------

def test_key_never_appears_in_any_response(client, gemini, capsys, caplog):
    scenarios = [
        FakeResponse(200, interaction()),
        FakeResponse(400, {"error": {"code": "invalid_request", "message": f"bad key {FAKE_KEY}"}}),
        FakeResponse(401, {"error": {"code": "authentication", "message": FAKE_KEY}}),
        FakeResponse(200, interaction(text=f"not json {FAKE_KEY}")),
        FakeResponse(500, None, text=FAKE_KEY),
    ]
    for response in scenarios:
        gemini["response"] = response
        resp = post(client)
        assert FAKE_KEY not in resp.get_data(as_text=True)
        assert "Set-Cookie" not in resp.headers
        assert resp.headers["Cache-Control"] == "no-store"
    gemini["raise"] = requests.exceptions.ConnectionError(f"failed with {FAKE_KEY}")
    assert FAKE_KEY not in post(client).get_data(as_text=True)
    gemini["raise"] = RuntimeError(f"unexpected {FAKE_KEY}")
    resp = post(client)
    assert resp.status_code == 500 and FAKE_KEY not in resp.get_data(as_text=True)
    captured = capsys.readouterr()
    assert FAKE_KEY not in captured.out and FAKE_KEY not in captured.err
    assert FAKE_KEY not in caplog.text


def test_mask_key():
    assert meet.mask_key(f"오류: {FAKE_KEY} 가 틀림", FAKE_KEY) == "오류: *** 가 틀림"
    assert meet.mask_key("오류", "") == "오류"


def test_no_key_like_strings_in_project_files():
    """저장소 파일에 실제 키처럼 보이는 문자열(AIza...)이 없어야 한다."""
    import re

    pattern = re.compile(r"AIza[0-9A-Za-z_\-]{30,}")
    for path in ROOT.rglob("*"):
        if not path.is_file() or any(p in path.parts for p in (".venv", ".git", "__pycache__", ".pytest_cache")):
            continue
        if path.suffix.lower() not in {".py", ".md", ".txt", ".json", ".toml", ".cfg", ".env", ""}:
            continue
        assert not pattern.search(path.read_text(encoding="utf-8", errors="ignore")), path


# ---------- 샘플 ----------

def test_five_samples_are_valid_input():
    files = sorted((ROOT / "samples").glob("*.txt"))
    assert len(files) == 5
    for path in files:
        memo = path.read_text(encoding="utf-8")
        meet.validate_memo(memo)  # 비어 있지 않고 2000자 이하
        assert meet.detect_pii(memo) == [], path.name
        assert "직원" in memo


def test_samples_go_through_convert(client, gemini):
    for path in sorted((ROOT / "samples").glob("*.txt")):
        resp = post(client, memo=path.read_text(encoding="utf-8"))
        assert resp.status_code == 200, path.name
    assert len(gemini["calls"]) == 5
