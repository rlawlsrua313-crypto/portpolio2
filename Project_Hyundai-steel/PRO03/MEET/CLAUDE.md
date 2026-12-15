# CLAUDE.md

회의 메모 → 회의록·액션아이템 변환 웹페이지. 요구사항은 [prd.md](prd.md), 단계는 [plan.md](plan.md), 진행은 [status.md](status.md).

## 작업 방식
- 사용자와는 한국어로 대화한다.
- 작업 시작 전 status.md를 읽고, 단계가 끝나면 status.md를 갱신한다.
- 간단한 작업은 묻지 않고 진행한다. 요구사항 변경·규격 불일치·되돌리기 어려운 일만 먼저 묻는다.
- 공식 문서 규격이 plan.md와 다르면 구현 전에 사용자에게 알린다.

## 구조 규칙
- 화면과 서버 모두 Flask 한 파일 `app.py` (저장소 맨 위, Vercel 배포용 `app` 객체).
- `.python-version` = 3.13. 실행·시험은 `.venv`에서.
  - 만들기: `py -3.13 -m venv .venv`
  - 설치: `.venv\Scripts\python -m pip install -r requirements-dev.txt`
  - 실행: `.venv\Scripts\python app.py`
  - 시험: `.venv\Scripts\python -m pytest tests`
- Gemini: `https://generativelanguage.googleapis.com/v1beta/interactions`, 헤더 `x-goog-api-key`, 모델 기본 `gemini-3.5-flash-lite`, `GEMINI_MODEL`로 변경. 응답은 `response_format` JSON 스키마로 강제, 출력 토큰 상한 설정, `store: false`. 확인된 규격은 status.md 참고.

## 반드시 지킬 것 (보안)
- API 키는 그 요청 한 번에만 쓴다. 파일·로그·쿠키·세션·결과 화면·커밋·시험 데이터 어디에도 남기지 않는다.
- 키를 URL 쿼리에 넣지 않는다. 오류 문구·예외 메시지에서 키를 가린다.
- 사용자는 채팅창에 키를 붙여 넣지 않는다. Claude는 실제 키로 호출하지 않으며, 실제 키 확인은 사용자가 화면에서 한다.
- 시험(tests/)은 키·네트워크 없이 돌아야 한다(`requests`는 모의 객체로).
- 메모에 전화번호·이메일·주민번호 형태가 있으면 Gemini로 보내지 않고 화면에 알린다.
- 입력 2000자 제한, 출력 토큰 제한.

## 내용 규칙
- 메모에 없는 내용, 결정되지 않은 논의, 정해지지 않은 회의명·일시·담당·기한은 지어내지 않고 `확인 필요`.
- 액션아이템은 `할 일 / 담당 / 기한` 한 줄씩.
- Google 오류(400·429·503 등)는 원인을 알 수 있는 한국어 문구로.

## 샘플
- `samples/`의 회의 메모는 모두 가상. 이름은 `직원01` 형식, 실제 개인정보 없음.
