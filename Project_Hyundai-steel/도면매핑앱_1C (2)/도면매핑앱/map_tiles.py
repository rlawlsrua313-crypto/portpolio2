"""도면(PDF 첫 쪽·PNG·JPG·격자 빈 도면) -> 지도 조각 그림 ({z}/{x}/{y}.png). Leaflet CRS.Simple용."""
from __future__ import annotations

import base64
import math
import shutil
import time
from pathlib import Path
from typing import Callable

import pymupdf
from PIL import Image, ImageDraw, ImageFont

STRIP = 4096  # 한 번에 그리는 띠 길이(px)


def content_bbox(img: Image.Image, threshold: int = 245, pad: int = 20) -> tuple[int, int, int, int]:
    """흰색이 아닌 영역 + 여백. 내용이 없으면 그림 전체."""
    gray = img.convert("L")
    mask = gray.point(lambda p: 255 if p < threshold else 0)
    box = mask.getbbox()
    if box is None:
        return (0, 0, img.width, img.height)
    l, t, r, b = box
    return (max(0, l - pad), max(0, t - pad), min(img.width, r + pad), min(img.height, b + pad))


def _render(page: pymupdf.Page, clip: pymupdf.Rect, sx: float, sy: float) -> Image.Image:
    pix = page.get_pixmap(matrix=pymupdf.Matrix(sx, sy), clip=clip, alpha=False, colorspace=pymupdf.csRGB)
    return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)


def _render_full(page: pymupdf.Page, clip: pymupdf.Rect, width: int, height: int) -> Image.Image:
    """clip 영역을 width x height 로 띠(≤STRIP px)씩 그려 붙인다."""
    sx = width / clip.width
    sy = height / clip.height
    canvas = Image.new("RGB", (width, height), "white")
    horizontal = width >= height
    total = width if horizontal else height
    pos = 0
    while pos < total:
        end = min(pos + STRIP, total)
        if horizontal:
            sub = pymupdf.Rect(clip.x0 + pos / sx, clip.y0, clip.x0 + end / sx, clip.y1)
            size = (end - pos, height)
            at = (pos, 0)
        else:
            sub = pymupdf.Rect(clip.x0, clip.y0 + pos / sy, clip.x1, clip.y0 + end / sy)
            size = (width, end - pos)
            at = (0, pos)
        strip = _render(page, sub, sx, sy)
        if strip.size != size:
            strip = strip.resize(size, Image.LANCZOS)
        canvas.paste(strip, at)
        del strip
        pos = end
    return canvas


def _is_blank(tile_img: Image.Image) -> bool:
    return tile_img.convert("L").getextrema()[0] >= 255


def _write_tiles(img: Image.Image, level_dir: Path, tile: int) -> int:
    count = 0
    for ty in range(math.ceil(img.height / tile)):
        for tx in range(math.ceil(img.width / tile)):
            piece = img.crop((tx * tile, ty * tile, min((tx + 1) * tile, img.width), min((ty + 1) * tile, img.height)))
            if _is_blank(piece):
                continue
            if piece.size != (tile, tile):
                # 지도(Leaflet)는 조각을 늘 tile x tile 칸에 그린다. 끝 조각을 그대로 두면 늘어나 보인다.
                full = Image.new(piece.mode, (tile, tile), "white")
                full.paste(piece, (0, 0))
                piece = full
            d = level_dir / str(tx)
            d.mkdir(parents=True, exist_ok=True)
            piece.save(d / f"{ty}.png")
            count += 1
    return count


def _make(pdf: Path, work: Path, long_side: int, tile: int) -> dict:
    doc = open_drawing(pdf)
    try:
        if doc.is_pdf:
            why = protection_reason(doc)
            if why:
                raise DrawingRejected(why)
        page = doc[0]
        rect = page.rect
        # 1) 싼 저해상도로 내용 영역 찾기
        low = 1500 / max(rect.width, rect.height)
        small = _render(page, rect, low, low)
        l, t, r, b = content_bbox(small, pad=0)
        # 반올림 오차 여유 1px
        l, t, r, b = max(0, l - 1), max(0, t - 1), min(small.width, r + 1), min(small.height, b + 1)
        del small
        box = pymupdf.Rect(rect.x0 + l / low, rect.y0 + t / low, rect.x0 + r / low, rect.y0 + b / low)
        # 2) 여백 20px(최종 해상도 기준)을 더해 clip 결정
        scale = max(1.0, (long_side - 40)) / max(box.width, box.height)
        pad_pt = 20 / scale
        clip = pymupdf.Rect(box.x0 - pad_pt, box.y0 - pad_pt, box.x1 + pad_pt, box.y1 + pad_pt) & rect
        # 3) 긴 변이 정확히 long_side 가 되도록 최종 배율 확정
        scale = long_side / max(clip.width, clip.height)
        width = max(1, round(clip.width * scale))
        height = max(1, round(clip.height * scale))
        if width >= height:
            width = long_side
        else:
            height = long_side
        img = _render_full(page, clip, width, height)
    finally:
        doc.close()
    return _pyramid(img, work, tile)


def _pyramid(img: Image.Image, work: Path, tile: int) -> dict:
    """그림 한 장을 확대 단계별 조각으로 쓴다."""
    width, height = img.size
    max_zoom = max(0, math.ceil(math.log2(max(width, height) / tile)))
    count = 0
    level = img
    for z in range(max_zoom, -1, -1):
        count += _write_tiles(level, work / str(z), tile)
        if z > 0:
            nw, nh = max(1, math.ceil(level.width / 2)), max(1, math.ceil(level.height / 2))
            nxt = level.resize((nw, nh), Image.LANCZOS)
            if level is not img:
                level.close()
            level = nxt
    return {"width": width, "height": height, "max_zoom": max_zoom, "tile_count": count}


def _retry(fn, *args) -> None:
    """Windows 에서 탐색기·백신이 폴더를 잡고 있으면 잠깐 실패한다. 5번까지 1초 간격으로 다시 시도."""
    for attempt in range(5):
        try:
            fn(*args)
            return
        except OSError:
            if attempt == 4:
                raise
            time.sleep(1)


NOT_PDF = ("PDF·PNG·JPG 파일만 쓸 수 있습니다. 보안 프로그램으로 암호화된 파일일 수 있습니다. "
           "암호를 푼 PDF를 서버 PC의 도면넣기 폴더에 넣으세요")
NEEDS_PASSWORD = "암호가 걸린 PDF입니다. 암호를 푼 PDF를 쓰세요"
NO_PAGES = "쪽이 없는 PDF입니다"
WARN_SECURITY = ("보안 문서 안내 화면으로 보입니다. 암호를 푼 PDF를 서버 PC의 도면넣기 폴더에 넣고 "
                 "[다른 파일 고르기]를 눌러 목록에서 고르세요")
WARN_PAGES = "PDF 쪽이 {n}개입니다. 첫 쪽만 도면으로 씁니다"
# 보안(DRM) 프로그램이 허용되지 않은 앱에 대신 보여 주는 안내 쪽에 흔히 있는 낱말
SECURITY_WORDS = ("보안", "DRM", "Fasoo", "FASOO", "SoftCamp", "Softcamp", "MarkAny", "Document Security",
                  "권한이 없", "허가된", "열 수 없", "암호화")


PROTECTED = ("Microsoft 정보 보호(AIP/MIP)로 잠긴 PDF입니다. 진짜 도면은 안에 암호화되어 있고 "
             "보이는 것은 안내 쪽뿐입니다. 보호가 풀린 PDF(브라우저로 열었을 때 도면이 보이는 파일)를 쓰세요")
# 보호된 PDF 의 겉 안내 쪽에 있는 글자
PROTECTED_WORDS = ("Azure Information Protection", "Information Protection", "보호된 문서", "protected document",
                   "Microsoft Purview", "지원되는 PDF 리더")


def protection_reason(doc) -> str | None:
    """MS 정보 보호(PDF 2.0 암호화 꾸러미)나 그 안내 쪽이면 이유 문구, 아니면 None."""
    try:
        names = [n.lower() for n in doc.embfile_names()]
    except Exception:
        names = []
    if any("encryptedpayload" in n or n.endswith(".ppdf") for n in names):
        return PROTECTED
    if doc.page_count >= 1:
        text = doc[0].get_text() or ""
        if any(w.lower() in text.lower() for w in PROTECTED_WORDS):
            return PROTECTED
    return None


class DrawingRejected(Exception):
    """도면으로 쓸 수 없는 파일(메시지는 화면에 그대로 보인다)."""


def detect_kind(path: Path) -> str:
    """파일 이름이 아니라 앞 바이트로 종류를 본다: "pdf" | "png" | "jpg". 아니면 DrawingRejected."""
    with open(path, "rb") as f:
        head = f.read(1024)
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if b"%PDF" in head:
        return "pdf"
    raise DrawingRejected(NOT_PDF)


def open_drawing(path: Path) -> pymupdf.Document:
    """종류에 맞게 연다. 그림은 쪽 하나짜리 문서가 된다."""
    kind = detect_kind(path)
    try:
        return pymupdf.open(str(path), filetype=kind)
    except Exception:
        raise DrawingRejected(NOT_PDF) from None


def preview(pdf: Path, long_side: int = 900) -> dict:
    """도면 바꾸기 전에 보여 줄 첫 쪽 미리 보기와 경고. 쓸 수 없는 파일이면 DrawingRejected."""
    kind = detect_kind(pdf)
    doc = open_drawing(pdf)
    try:
        if kind != "pdf":
            page = doc[0]
            rect = page.rect
            z = long_side / max(rect.width, rect.height)
            pix = page.get_pixmap(matrix=pymupdf.Matrix(z, z), alpha=False, colorspace=pymupdf.csRGB)
            w, h = _image_size(pdf, kind)
            return {"image": _data_url(pix.tobytes("png")), "pages": 1, "width_pt": w, "height_pt": h,
                    "warn": [], "kind": kind}
        if doc.needs_pass:
            raise DrawingRejected(NEEDS_PASSWORD)
        if doc.page_count < 1:
            raise DrawingRejected(NO_PAGES)
        why = protection_reason(doc)
        if why:
            raise DrawingRejected(why)
        page = doc[0]
        rect = page.rect
        z = long_side / max(rect.width, rect.height)
        pix = page.get_pixmap(matrix=pymupdf.Matrix(z, z), alpha=False, colorspace=pymupdf.csRGB)
        png = pix.tobytes("png")
        text = page.get_text() or ""
        warn = []
        if len(text.strip()) < 600 and any(w in text for w in SECURITY_WORDS):
            warn.append(WARN_SECURITY)
        if doc.page_count > 1:
            warn.append(WARN_PAGES.format(n=doc.page_count))
        return {"image": _data_url(png),
                "pages": doc.page_count, "width_pt": round(rect.width), "height_pt": round(rect.height),
                "warn": warn, "kind": "pdf"}
    finally:
        doc.close()


def _image_size(path: Path, kind: str) -> tuple[int, int]:
    """그림 파일의 픽셀 크기(EXIF 방향 반영). 머리만 읽는다.
    Image.open 을 쓰지 않는 까닭: 큰 그림 막기(DecompressionBomb)에 걸려 멀쩡한 큰 도면을 거절한다."""
    from PIL import JpegImagePlugin, PngImagePlugin
    cls = PngImagePlugin.PngImageFile if kind == "png" else JpegImagePlugin.JpegImageFile
    with open(path, "rb") as f:
        im = cls(f)
        w, h = im.size
        try:
            turned = im.getexif().get(0x0112) in (5, 6, 7, 8)
        except Exception:
            turned = False
    return (h, w) if turned else (w, h)


def _data_url(png: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


# 격자 빈 도면: 가로 5 : 세로 2, 40칸 x 16칸, 5칸마다 굵은 선, 칸 이름(A1…AN16)
BLANK_COLS = 40
BLANK_ROWS = 16


def col_name(i: int) -> str:
    """0 -> A, 25 -> Z, 26 -> AA (엑셀 열 이름과 같음)."""
    name = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        name = chr(65 + r) + name
    return name


def blank_image(long_side: int) -> Image.Image:
    """흰 바탕 + 옅은 격자 + 칸 이름. 모드 L, 크기 (long_side, long_side*2//5)."""
    width, height = long_side, long_side * 2 // 5
    cell = long_side / BLANK_COLS
    img = Image.new("L", (width, height), 255)
    d = ImageDraw.Draw(img)
    thin, thick = max(1, int(cell // 200)), max(2, int(cell // 100))
    font = ImageFont.load_default(size=max(8, round(cell * 0.12)))
    gap = cell * 0.04
    for c in range(BLANK_COLS):
        for r in range(BLANK_ROWS):
            d.text((c * cell + thick + gap, r * cell + thick + gap), f"{col_name(c)}{r + 1}", fill=192, font=font)
    for k in range(BLANK_COLS + 1):  # 세로선
        x = min(width - 1, round(k * cell))
        bold = k % 5 == 0
        d.line([(x, 0), (x, height - 1)], fill=189 if bold else 224, width=thick if bold else thin)
    for k in range(BLANK_ROWS + 1):  # 가로선
        y = min(height - 1, round(k * cell))
        bold = k % 5 == 0 or k == BLANK_ROWS
        d.line([(0, y), (width - 1, y)], fill=189 if bold else 224, width=thick if bold else thin)
    d.line([(width - 1, 0), (width - 1, height - 1)], fill=189, width=thick)  # 바깥 테두리
    return img


def blank_preview(long_side: int, size: int = 900) -> dict:
    """빈 도면 미리 보기(작게 직접 그림)."""
    import io
    buf = io.BytesIO()
    blank_image(size).save(buf, format="PNG")
    return {"image": _data_url(buf.getvalue()), "pages": 1, "width_pt": long_side,
            "height_pt": long_side * 2 // 5, "warn": [], "kind": "blank"}


class SwapAborted(Exception):
    """before_swap 이 False 를 돌려줘 바꿔 끼우지 않았다(기존 조각 그림은 그대로)."""


def build_tiles(src: Path | None, out_dir: Path, long_side: int = 16000, tile: int = 256,
                before_swap: Callable[[], bool] | None = None, image: Image.Image | None = None) -> dict:
    """도면 파일(PDF 첫 쪽·PNG·JPG)이나 이미 그린 그림(image, 빈 도면)을 조각 그림으로.
    임시 폴더에 만든 뒤 out_dir 와 바꿔 끼운다.
    before_swap 이 있으면 다 만든 직후·바꾸기 직전에 부르고, False 면 SwapAborted."""
    out_dir = Path(out_dir)
    start = time.time()
    tmp = out_dir.parent / (out_dir.name + ".tmp")
    old = out_dir.parent / (out_dir.name + ".old")
    for p in (tmp, old):
        if p.exists():
            shutil.rmtree(p)
    tmp.mkdir(parents=True)
    try:
        info = _pyramid(image, tmp, tile) if image is not None else _make(Path(src), tmp, long_side, tile)
        if before_swap is not None and not before_swap():
            raise SwapAborted()
        # Windows 는 기존 폴더 위로 이름 바꾸기가 안 되므로 3단계
        if out_dir.exists():
            _retry(out_dir.rename, old)
        try:
            _retry(tmp.rename, out_dir)
        except Exception:
            if old.exists() and not out_dir.exists():
                _retry(old.rename, out_dir)
            raise
        if old.exists():
            shutil.rmtree(old, ignore_errors=True)
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    info["seconds"] = round(time.time() - start, 2)
    return info
