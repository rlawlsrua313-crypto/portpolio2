"""1단계 시험: 규칙 읽기와 글 가리기. 가상 데이터만 쓴다."""
import json
from pathlib import Path

import pytest

from privacymask.masker import Masker
from privacymask.rules import RuleError, load_rules

RULES = Path(__file__).resolve().parent.parent / "규칙" / "가림규칙.json"


@pytest.fixture
def ruleset():
    return load_rules(RULES)


def mask(ruleset, text, mode="partial", **kw):
    return Masker(ruleset, mode, **kw).mask_text(text)[0]


# ------------------------------------------------------------ 규칙 읽기

def test_규칙을_적힌_순서대로_읽는다(ruleset):
    assert ruleset.names()[0] == "주민등록번호"
    assert ruleset.names()[-1] == "이름(직급 앞)"
    assert len(ruleset.rules) == 9
    assert ruleset.default_mode == "partial"
    assert ruleset.rules[-1].label == "이름"


def write(tmp_path, text):
    p = tmp_path / "가림규칙.json"
    p.write_text(text, encoding="utf-8")
    return p


def test_규칙_파일이_없으면_한국어_메시지(tmp_path):
    with pytest.raises(RuleError, match="찾을 수 없습니다"):
        load_rules(tmp_path / "없음.json")


def test_JSON이_깨지면_줄_번호를_알려준다(tmp_path):
    p = write(tmp_path, '{\n  "patterns": {\n    "휴대전화": "010"\n  \n')
    with pytest.raises(RuleError, match=r"JSON 형식이 깨졌습니다. \d+번째 줄"):
        load_rules(p)


def test_정규식이_잘못되면_어느_규칙인지_알려준다(tmp_path):
    p = write(tmp_path, json.dumps({"patterns": {"휴대전화": "010", "깨진규칙": "(\\d{3"}}, ensure_ascii=False))
    with pytest.raises(RuleError, match="규칙 '깨진규칙'의 정규식이 잘못됐습니다"):
        load_rules(p)


def test_가림방식_값이_틀리면_알려준다(tmp_path):
    p = write(tmp_path, json.dumps({"가림방식": "abc", "patterns": {"a": "x"}}))
    with pytest.raises(RuleError, match="가림방식"):
        load_rules(p)


# ------------------------------------------------------------ 일부 가림

@pytest.mark.parametrize("before, after", [
    ("홍길동 부장", "홍*동 부장"),
    ("010-1234-5678", "010-****-5678"),
    ("hong@example.com", "ho***@example.com"),
    ("900101-1234567", "900101-1******"),
    ("4123-1111-2222-5678", "4123-****-****-5678"),
    ("123-45-678456", "123-**-***456"),
    ("02-326-6083", "02-***-6083"),
    ("9001011234567", "9001011******"),
    ("M12345678", "M******78"),
])
def test_일부_가림_형태(ruleset, before, after):
    assert mask(ruleset, before) == after


def test_글_속_여러_항목(ruleset):
    text = "담당 박민수 과장 (010-1696-8971) 메일 choi45@example.com"
    assert mask(ruleset, text) == "담당 박*수 과장 (010-****-8971) 메일 ch***@example.com"


def test_개인정보가_없는_글은_그대로(ruleset):
    for text in ["2026-12-18까지 회신서 초안. 금액 1,250,000원 확인", "로트 HR2611-0415 재검사", "다음 회의 12/19 10:00"]:
        out, hits = Masker(ruleset).mask_text(text)
        assert out == text and hits == []


def test_이미_가린_부분은_다시_건드리지_않는다(tmp_path):
    p = write(tmp_path, json.dumps({"patterns": {
        "휴대전화": r"01\d-\d{4}-\d{4}",
        "숫자": r"\d{4}",
        "별": r"\*+",
    }}, ensure_ascii=False))
    m = Masker(load_rules(p), "partial")
    out, hits = m.mask_text("010-1234-5678 / 9999")
    assert out == "010-****-5678 / 9***"
    assert [h.rule for h in hits] == ["휴대전화", "숫자"]


def test_끈_규칙은_적용하지_않는다(ruleset):
    out = mask(ruleset, "홍길동 부장 010-1234-5678", enabled=["휴대전화"])
    assert out == "홍길동 부장 010-****-5678"


def test_결과_목록에_원래_값이_없다(ruleset):
    _, hits = Masker(ruleset).mask_text("홍길동 부장 010-1234-5678")
    assert [(h.rule, h.masked) for h in hits] == [("이름(직급 앞)", "홍*동"), ("휴대전화", "010-****-5678")]


# ------------------------------------------------------------ 가명·전부 가림

def test_가명은_같은_값에_같은_번호(ruleset):
    m = Masker(ruleset, "pseudo")
    assert m.mask_text("홍길동 부장, 김철수 과장")[0] == "이름-01 부장, 이름-02 과장"
    assert m.mask_text("김철수 대리 010-1234-5678")[0] == "이름-02 대리 휴대전화-01"
    assert m.mask_text("010 1234 5678")[0] == "휴대전화-01"      # 표기만 다른 같은 번호
    # 열로 가려도 같은 번호표를 쓴다 (파일·열이 달라도 같은 사람은 같은 번호)
    assert m.mask_column_value("홍길동", "이름")[0] == "이름-01"
    assert m.mask_column_value("김철수 부장", "담당자")[0] == "이름-02 부장"
    assert m.mask_column_value("이영희", "담당자")[0] == "이름-03"
    assert m.mask_column_value("K3001", "사번")[0] == "사번-01"
    assert m.mask_column_value("K3002", "사번")[0] == "사번-02"
    assert m.mask_column_value("K3001", "사번")[0] == "사번-01"


def test_전부_가림은_이름표만(ruleset):
    m = Masker(ruleset, "label")
    assert m.mask_text("홍길동 부장 010-1234-5678")[0] == "[이름] 부장 [휴대전화]"
    assert m.mask_column_value("K3001", "사번")[0] == "[사번]"
    assert m.mask_column_value("홍길동 부장", "담당자")[0] == "[이름] 부장"


# ------------------------------------------------------------ 통째로 가릴 열

@pytest.mark.parametrize("value, header, after", [
    ("홍길동", "이름", "홍*동"),
    ("홍길동 부장", "담당자", "홍*동 부장"),
    ("남궁민수", "이름", "남**수"),
    ("이산", "이름", "이*"),
    ("K3001", "사번", "K**01"),
    ("010-1234-5678", "연락처", "010-****-5678"),
    ("hong@example.com", "메일주소", "ho***@example.com"),
    ("구매팀", "부서", "구**"),
    (3001, "사번", "3*01"),
])
def test_열_값_일부_가림(ruleset, value, header, after):
    out, hits = Masker(ruleset).mask_column_value(value, header)
    assert out == after
    assert hits[0].rule == f"열: {header}" and hits[0].masked == after


def test_열의_긴_글은_통째로_가린다(ruleset):
    out, _ = Masker(ruleset, "label").mask_column_value("이영희 주임 휴가 중, 대리 최지은 대리", "비고")
    assert out == "[비고]"


def test_빈_칸은_그대로(ruleset):
    m = Masker(ruleset)
    assert m.mask_column_value(None, "이름") == ("", [])
    assert m.mask_column_value("  ", "이름") == ("  ", [])


# ------------------------------------------------------------ 추가_이름, 예외_접두어

def test_추가_이름과_예외_접두어(tmp_path):
    data = json.loads(RULES.read_text(encoding="utf-8"))
    data["추가_이름"] = ["윤도현"]
    p = write(tmp_path, json.dumps(data, ensure_ascii=False))
    m = Masker(load_rules(p))
    assert m.mask_text("윤도현에게 전달")[0] == "윤*현에게 전달"
    assert m.mask_text("#가상 홍길동 부장 010-1234-5678")[0] == "#가상 홍길동 부장 010-1234-5678"
