"""편집 비밀번호 설정 도구 (서버 PC에서 실행)."""
import getpass
import sys
from pathlib import Path

import map_auth

BASE = Path(__file__).resolve().parent


def main(argv=None, getpass_fn=getpass.getpass, base=BASE) -> int:
    pw = getpass_fn("새 편집 비밀번호: ")
    again = getpass_fn("한 번 더 입력: ")
    if pw != again:
        print("두 번 입력한 비밀번호가 다릅니다.")
        return 1
    if not pw:
        print("비밀번호가 비어 있습니다.")
        return 1
    map_auth.save_password(Path(base) / "data" / "edit_password.json", pw)
    print("편집 비밀번호를 저장했습니다.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
