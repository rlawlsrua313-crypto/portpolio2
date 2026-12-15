"""업로드된 사진 -> 긴 변 1600px 이하 JPEG(본 그림) + 긴 변 320px JPEG(작은 그림)."""
from __future__ import annotations

import io
import uuid
from pathlib import Path

from PIL import Image, ImageOps

MAIN_LONG_SIDE = 1600
THUMB_LONG_SIDE = 320
JPEG_QUALITY = 85
ACCEPTED_FORMATS = ("JPEG", "MPO", "PNG")  # MPO: 휴대폰 카메라 JPEG를 Pillow가 이렇게 읽는다


def _to_rgb(img: Image.Image) -> Image.Image:
    """RGB가 아닌 모드는 RGB로 바꾼다. 투명 부분은 흰 바탕에 합성한다."""
    if img.mode == "RGB":
        return img
    if img.mode in ("RGBA", "LA", "PA") or "transparency" in img.info:
        rgba = img.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.getchannel("A"))
        return background
    return img.convert("RGB")


def save_photo(data: bytes, photo_dir: Path) -> tuple[str, str]:
    """사진 바이트를 줄여 photo_dir에 두 파일로 저장하고 (본 파일명, 작은 그림 파일명)을 돌려준다."""
    try:
        with Image.open(io.BytesIO(data)) as src:
            if src.format not in ACCEPTED_FORMATS:
                raise ValueError("사진 형식은 JPG, PNG만 됩니다")
            oriented = _to_rgb(ImageOps.exif_transpose(src))
    except (OSError, Image.DecompressionBombError):
        raise ValueError("사진 형식은 JPG, PNG만 됩니다") from None

    photo_dir.mkdir(parents=True, exist_ok=True)
    stem = uuid.uuid4().hex
    main_name = stem + ".jpg"
    thumb_name = stem + "_t.jpg"

    main = oriented.copy()
    main.thumbnail((MAIN_LONG_SIDE, MAIN_LONG_SIDE))
    main.save(photo_dir / main_name, "JPEG", quality=JPEG_QUALITY)

    thumb = oriented.copy()
    thumb.thumbnail((THUMB_LONG_SIDE, THUMB_LONG_SIDE))
    thumb.save(photo_dir / thumb_name, "JPEG", quality=JPEG_QUALITY)

    return main_name, thumb_name
