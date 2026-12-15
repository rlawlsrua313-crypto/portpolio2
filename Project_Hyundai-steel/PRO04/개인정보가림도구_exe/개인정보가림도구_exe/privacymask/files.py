"""엑셀·텍스트 파일 처리. 원본은 읽기만 하고, 가린 사본을 새 경로에 저장한다."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .masker import Masker

SUPPORTED = (".xlsx", ".txt")
SUFFIX = "_가림"


class FileProblem(Exception):
    """파일 하나를 처리하지 못한 이유 (한국어). 그 파일만 건너뛰고 계속한다."""


@dataclass(frozen=True)
class Record:
    file: str      # 파일 이름
    sheet: str     # 시트 이름 (텍스트 파일은 빈 글자)
    cell: str      # 셀 주소 (텍스트 파일은 '3줄')
    rule: str
    masked: str    # 가린 뒤 모습. 원래 값은 담지 않는다


def output_name(src: Path) -> str:
    return f"{src.stem}{SUFFIX}{src.suffix}"


def process_file(src: Path, dst: Path, masker: Masker, columns: list[str]) -> tuple[list[Record], set[str]]:
    """src를 읽어 가린 사본을 dst에 저장한다. (가린 곳 목록, 실제로 찾은 '통째 열' 이름)"""
    if src.resolve() == dst.resolve():
        raise FileProblem("결과 파일이 원본과 같은 위치입니다. 원본 보호를 위해 처리하지 않았습니다.")
    ext = src.suffix.lower()
    if ext == ".xlsx":
        return _process_xlsx(src, dst, masker, columns)
    if ext == ".txt":
        return _process_txt(src, dst, masker), set()
    raise FileProblem(f"지원하지 않는 형식입니다 ({ext or '확장자 없음'})")


# ---------------------------------------------------------------- 엑셀

def _process_xlsx(src: Path, dst: Path, masker: Masker, columns: list[str]):
    import openpyxl
    from openpyxl.utils.exceptions import InvalidFileException
    from zipfile import BadZipFile

    try:
        wb = openpyxl.load_workbook(src)
    except PermissionError:
        raise FileProblem("파일을 읽을 수 없습니다. 엑셀에서 열려 있으면 닫고 다시 해 주세요.") from None
    except (InvalidFileException, BadZipFile, KeyError):
        raise FileProblem("엑셀 파일(.xlsx)로 열 수 없습니다. 파일이 깨졌거나 암호가 걸려 있을 수 있습니다.") from None

    wanted = {c.strip() for c in columns if c.strip()}
    found: set[str] = set()
    records: list[Record] = []
    try:
        for ws in wb.worksheets:
            whole: dict[int, str] = {}      # 열 번호 -> 열 이름 (통째로 가릴 열)
            for row in ws.iter_rows():
                for cell in row:
                    value = cell.value
                    if value is None or cell.data_type == "f":   # 빈 칸·수식은 그대로
                        continue
                    if cell.row == 1 and isinstance(value, str) and value.strip() in wanted:
                        whole[cell.column] = value.strip()       # 첫 줄 = 열 이름
                        found.add(value.strip())
                        continue
                    if cell.row > 1 and cell.column in whole:
                        new, hits = masker.mask_column_value(value, whole[cell.column])
                    elif isinstance(value, str):
                        new, hits = masker.mask_text(value)
                    else:
                        continue
                    if hits:
                        cell.value = new
                        records += [Record(src.name, ws.title, cell.coordinate, h.rule, h.masked) for h in hits]
        # 파일 속성의 작성자 이름도 개인정보다
        wb.properties.creator = ""
        wb.properties.lastModifiedBy = ""
        _save(lambda: wb.save(dst), dst)
    finally:
        wb.close()
    return records, found


# ---------------------------------------------------------------- 텍스트

def _decode(raw: bytes) -> tuple[str, str]:
    for enc in ("utf-8-sig" if raw.startswith(b"\xef\xbb\xbf") else "utf-8", "cp949"):
        try:
            return raw.decode(enc), enc
        except UnicodeDecodeError:
            continue
    raise FileProblem("글자 인코딩을 알 수 없습니다. UTF-8 또는 ANSI(CP949)로 저장해 주세요.")


def _process_txt(src: Path, dst: Path, masker: Masker) -> list[Record]:
    try:
        raw = src.read_bytes()
    except PermissionError:
        raise FileProblem("파일을 읽을 수 없습니다. 다른 프로그램에서 열려 있으면 닫고 다시 해 주세요.") from None
    text, enc = _decode(raw)
    records: list[Record] = []
    out: list[str] = []
    for no, line in enumerate(text.splitlines(keepends=True), 1):
        body = line.rstrip("\r\n")
        new, hits = masker.mask_text(body)
        out.append(new + line[len(body):])
        records += [Record(src.name, "", f"{no}줄", h.rule, h.masked) for h in hits]
    data = "".join(out).encode(enc)
    _save(lambda: dst.write_bytes(data), dst)
    return records


def _save(action, dst: Path) -> None:
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        action()
    except PermissionError:
        raise FileProblem(
            f"결과 파일을 저장할 수 없습니다. '{dst.name}' 파일이 엑셀 등에서 열려 있으면 닫고 다시 해 주세요."
        ) from None
    except OSError as e:
        raise FileProblem(f"결과 파일을 저장할 수 없습니다 ({e.strerror or e}).") from None
