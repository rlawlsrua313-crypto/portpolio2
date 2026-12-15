"""도면 PDF 첫 쪽 -> 지도 조각 그림 ({z}/{x}/{y}.png). Leaflet CRS.Simple용."""
from __future__ import annotations

import math
import shutil
import time
from pathlib import Path
from typing import Callable

import pymupdf
from PIL import Image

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
            d = level_dir / str(tx)
            d.mkdir(parents=True, exist_ok=True)
            piece.save(d / f"{ty}.png")
            count += 1
    return count


def _make(pdf: Path, work: Path, long_side: int, tile: int) -> dict:
    doc = pymupdf.open(str(pdf))
    try:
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


class SwapAborted(Exception):
    """before_swap 이 False 를 돌려줘 바꿔 끼우지 않았다(기존 조각 그림은 그대로)."""


def build_tiles(pdf: Path, out_dir: Path, long_side: int = 16000, tile: int = 256,
                before_swap: Callable[[], bool] | None = None) -> dict:
    """PDF 첫 쪽을 조각 그림으로. 임시 폴더에 만든 뒤 out_dir 와 바꿔 끼운다.
    before_swap 이 있으면 다 만든 직후·바꾸기 직전에 부르고, False 면 SwapAborted."""
    pdf, out_dir = Path(pdf), Path(out_dir)
    start = time.time()
    tmp = out_dir.parent / (out_dir.name + ".tmp")
    old = out_dir.parent / (out_dir.name + ".old")
    for p in (tmp, old):
        if p.exists():
            shutil.rmtree(p)
    tmp.mkdir(parents=True)
    try:
        info = _make(pdf, tmp, long_side, tile)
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
