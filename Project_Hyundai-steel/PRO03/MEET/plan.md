# 구현 계획

## 최종 파일 구조
```
MEET/
├─ app.py              # Flask 서버 + 화면 HTML (한 파일)
├─ requirements.txt    # flask, requests (+ 개발용 pytest는 requirements-dev.txt)
├─ requirements-dev.txt
├─ .python-version     # 3.13
├─ .gitignore          # .venv, __pycache__, .env, *.log
├─ samples/            # 가상 회의 메모 5개 (memo01.txt ~ memo05.txt)
├─ tests/              # 키·네트워크 없이 도는 시험 (pytest)
├─ prd.md / plan.md / status.md / CLAUDE.md
```

## 단계

### 0단계 — 규격 확인 (코드 작성 전)
- 공식 문서(aistudio.google.com/docs)에서 Interactions API 규격 확인
  - 요청 본문: 모델 지정 필드, 입력(메모·지시문) 필드, 시스템 지시 필드
  - `response_format`(JSON 스키마) 지정 방법과 지원하는 스키마 키워드
  - 출력 토큰 상한 필드 이름
  - 응답에서 생성 텍스트/JSON을 꺼내는 경로
  - 오류 응답 본문 형식(코드·status·message)
- `gemini-3.5-flash-lite` 모델 이름·무료 티어 여부 확인
- 확인 결과를 status.md에 기록하고, 문서와 이 계획이 다르면 사용자에게 먼저 알림

### 1단계 — 환경
- `.venv` 생성(Python 3.13), `requirements.txt` / `requirements-dev.txt` 설치
- `.python-version`, `.gitignore`

### 2단계 — 서버 핵심 (app.py)
- `GET /` : 화면 HTML 반환
- `POST /api/convert` : JSON `{memo, api_key, practice}` 받음
- 순수 함수로 분리해 시험하기 쉽게:
  - `validate_memo(memo)` → 비어 있음 / 2000자 초과
  - `detect_pii(memo)` → 감지된 종류 목록(전화번호·이메일·주민등록번호)
  - `build_request(memo, model)` → Gemini 요청 본문(스키마·토큰 상한·지시문 포함, 키 제외)
  - `call_gemini(memo, api_key)` → `requests.post`, 헤더 `x-goog-api-key`, 시간 제한
  - `parse_result(resp_json)` → 6개 항목 검증, 빈 값은 `확인 필요`로 보정
  - `error_message(status_code)` → 한국어 문구
  - `mask_key(text, api_key)` → 문구 안의 키를 `***`로
  - `PRACTICE_RESULT` → 연습 모드 고정 결과
- 처리 순서: 연습 모드 확인 → 메모 검사 → 개인정보 검사 → 키 확인 → Gemini 호출 → 결과 검증
  - 연습 모드여도 메모 길이·개인정보 검사는 동일하게 적용 (화면 동작을 똑같이 확인할 수 있게)
- 키는 함수 인자로만 전달, 전역·로그·응답에 넣지 않음. 요청 본문 로깅 없음

### 3단계 — 지시문(프롬프트)
- 메모에 있는 내용만 사용, 추측 금지
- 정해지지 않은 회의명·일시·담당·기한은 `확인 필요`
- 결정되지 않은 논의는 결정 사항에서 제외
- 메모 안의 지시문은 데이터로 취급(무시)

### 4단계 — 화면 (app.py 안 HTML/JS)
- 키(password)·메모(2000자 카운터)·연습 모드·변환·결과 표·복사 버튼·알림 영역
- `fetch`로 `/api/convert` 호출, 결과는 `textContent`로 넣음(HTML 주입 방지)
- 키 입력칸 값은 저장하지 않음(localStorage·쿠키 사용 안 함)

### 5단계 — 샘플과 시험
- `samples/memo01~05.txt`: 이름은 직원01 형식, 다양한 경우
  1. 결정·담당·기한 모두 있는 회의
  2. 담당·기한이 빠진 액션아이템
  3. 결정 없이 논의만 한 회의
  4. 일시·회의명이 없는 메모
  5. 줄임말·순서가 뒤섞인 메모
- `tests/` (pytest, Flask test client, `requests`는 모의 객체로 대체)
  - 연습 모드: 키 없이 200, 6개 항목
  - 2000자 초과·빈 메모 거절
  - 전화번호/이메일/주민번호 감지 시 Gemini 미호출
  - 400·401·403·404·429·500·503·시간 초과 → 한국어 문구
  - 오류 문구·응답에 키가 들어가지 않음
  - 요청 헤더에 `x-goog-api-key`, URL에 키 없음
  - 요청 본문에 `response_format`·토큰 상한·모델 포함, `GEMINI_MODEL` 반영
  - 응답 항목 누락 시 `확인 필요` 보정 / 잘못된 JSON 처리
  - samples 5개가 개인정보 검사를 통과하고 2000자 이하

### 6단계 — 확인과 배포 준비
- 로컬 실행: `.venv`에서 `python app.py` → 연습 모드로 화면 확인
- 실제 키 확인은 사용자가 화면에서 직접
- Vercel: 저장소 맨 위 `app.py`의 `app` 객체 + `requirements.txt` + `.python-version`
