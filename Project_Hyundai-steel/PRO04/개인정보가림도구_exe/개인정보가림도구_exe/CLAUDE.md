# 개인정보 가림 도구 (PrivacyMask)

엑셀·텍스트 파일의 개인정보를 가린 사본을 만드는 Windows exe. tkinter 화면 + 명령줄 모드. AI·인터넷은 쓰지 않는다.

## 일하는 순서

1. 작업을 시작하면 `prd.md`, `plan.md`, `status.md`를 먼저 읽는다.
2. 구현 전에 plan을 사용자에게 확인받는다. 확인 전에는 코드를 만들지 않는다.
3. 단계가 끝나면 `status.md`를 갱신한다(단계 표, 기록, 결정 대기).

## 지킬 것

- `데이터/` 폴더는 **읽기만** 한다. 고치거나 그 안에 결과를 저장하지 않는다. 시험 출력은 임시 폴더에.
- 가상 데이터만 쓴다. 실제 개인정보를 예시·시험·문서에 넣지 않는다.
- **프로그램은 `정답/` 폴더를 읽지 않는다.** 정답을 읽는 것은 시험 코드(`tests/`)뿐이다. 정답 내용을 프로그램 코드나 규칙에 그대로 옮겨 적지 않는다.
- 원본 파일은 절대 고치지 않는다. 가린 사본만 새로 저장한다.
- 보고서·로그·오류 메시지에 원래 값을 적지 않는다. 가명 대응표를 저장하지 않는다.
- 규칙은 exe 옆 `규칙/가림규칙.json`에서 읽는다. 규칙을 코드에 박아 넣지 않는다. exe 안에 데이터를 넣지 않는다.
- 오류는 한국어 메시지로 알리고 프로그램은 꺼지지 않는다.
- 화면과 명령줄은 같은 처리 함수를 쓴다.

## 환경·명령

- Python 3.13, openpyxl, tkinter. 빌드는 PyInstaller onefile → `PrivacyMask.exe`.
- 시험: `python -m pytest tests`
- 빌드: `python build.py` (또는 `build.bat`) → `dist/PrivacyMask.exe` + `dist/규칙/`. exe 시험은 `tests/test_exe.py`(exe가 없으면 건너뜀)
- 실행: `python PrivacyMask.py`(화면) / `python PrivacyMask.py --cli <파일 또는 폴더> --columns "이름,담당자,사번"`
- 터미널에 한글을 출력할 때는 `PYTHONIOENCODING=utf-8`.
