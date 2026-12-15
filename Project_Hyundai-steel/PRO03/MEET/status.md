# 진행 상황

마지막 갱신: 2026-12-15

## 완료
- [x] 폴더 확인 (비어 있었음, 기존 파일 없음)
- [x] prd.md, plan.md, status.md, CLAUDE.md 작성
- [x] 0단계: 공식 문서로 Interactions API 규격 확인 (아래 '확인된 규격')
- [x] 1단계: .venv(3.13), requirements.txt, requirements-dev.txt, .python-version, .gitignore
- [x] 2~4단계: app.py (서버 + 지시문 + 화면)
- [x] 5단계: samples/memo01~05.txt, tests/test_app.py — 56개 통과 (키·네트워크 없이)
- [x] 로컬 서버에서 연습 모드·개인정보 알림·키 누락 응답 확인 (HTTP 호출로 확인)

## 남은 일 (사용자가 직접)
- [ ] 브라우저에서 화면 확인: 표 모양, 복사 버튼 (브라우저 화면은 Claude가 확인하지 못함)
- [ ] 실제 Gemini 키로 변환 확인 (samples/ 메모 붙여 넣기)
- [x] git 저장소 생성, GitHub 비공개 저장소 `meet-minutes`에 올림
- [ ] Vercel에서 `meet-minutes` 저장소 가져오기(Import) → 배포 주소 확인

## 확인된 규격 (2026-12-15, aistudio.google.com/docs)
- 주소 `POST https://generativelanguage.googleapis.com/v1beta/interactions`, 헤더 `x-goog-api-key`
- 요청: `model`, `input`(문자열), `system_instruction`(문자열, 맨 위)
- 구조화 출력: 맨 위 `response_format: {"type":"text","mime_type":"application/json","schema":{...}}`
  - 문서의 구조화 출력 예제는 모두 `Api-Revision: 2026-05-20` 헤더를 함께 보냄 → 그대로 따름
- 토큰 상한: `generation_config.max_output_tokens` (2048로 설정)
- 생각 단계: `generation_config.thinking_level` (`minimal`로 설정, 환경변수 `GEMINI_THINKING_LEVEL`로 변경·빈 값이면 생략)
- 응답: `steps[]` 중 `type: "model_output"`의 `content[]`에서 `type: "text"`의 `text`. `status`가 `incomplete`면 토큰 제한으로 잘린 것
- 오류: `{"error": {"code": "snake_case", "message": "..."}}` — 400 invalid_request, 401 authentication, 402 payment_required, 403 permission_denied, 404 model_not_found, 429 rate_limit_exceeded/quota_exceeded, 500 api_error, 503 service_unavailable, 504 deadline_exceeded
- 모델 `gemini-3.5-flash-lite` 존재, 무료 티어 있음
- Google은 기본으로 요청을 보관함(무료 티어 1일) → `store: false`로 보관하지 않게 함

## 결정·메모
- 연습 모드에서도 메모 길이·개인정보 검사는 동일하게 적용
- 개인정보 알림은 종류만 표시, 값은 다시 보여 주지 않음
- Google 오류의 영어 원문(message)은 화면에 내보내지 않고, 상태 코드·오류 코드로 한국어 문구를 고름
- 실제 Gemini 호출은 한 번도 하지 않음(키 없음). `thinking_level: minimal`과 `store: false`가 이 모델에서 받아들여지는지는 실제 키로 확인해야 함
  - 400 오류가 나면: 환경변수 `GEMINI_THINKING_LEVEL`을 빈 값으로 두고 다시 시도

## 문제·질문
- 없음
