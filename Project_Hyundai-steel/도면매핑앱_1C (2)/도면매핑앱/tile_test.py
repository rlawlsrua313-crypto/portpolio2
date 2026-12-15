from __future__ import annotations

import shutil
import sys
import tempfile
import time
from pathlib import Path

from PIL import Image

import pymupdf

from map_tiles import DrawingRejected, build_tiles, protection_reason

HERE = Path(__file__).resolve().parent
LOG = HERE / "tile_test_log.txt"
SIZES = (12000, 16000, 20000)


def folder_mb(p: Path) -> float:
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) / 1024 / 1024


def log(msg: str) -> None:
    print(msg, flush=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(msg + "\n")


def main() -> int:
    if len(sys.argv) < 2:
        print("PDF 경로를 넣어 주세요. (run_tile_test.bat 에 PDF를 끌어다 놓으세요)")
        return 1
    pdf = Path(sys.argv[1])
    if not pdf.is_file():
        print(f"파일을 찾을 수 없습니다: {pdf}")
        return 1
    LOG.write_text("", encoding="utf-8")
    log(f"도면 시험 시작: {pdf}  ({time.strftime('%Y-%m-%d %H:%M:%S')})")
    try:
        doc = pymupdf.open(str(pdf))
        why = protection_reason(doc)
        doc.close()
    except Exception as e:
        why = f"PDF를 열 수 없습니다: {e}"
    if why:
        log("!!! " + why)
        log("!!! 이 파일로는 도면을 만들 수 없습니다. 시험을 멈춥니다.")
        return 2
    work = Path(tempfile.mkdtemp(prefix="tile_test_"))
    try:
        for ls in SIZES:
            log(f"[{ls}] 조각 만드는 중... (몇 분 걸릴 수 있습니다)")
            out = work / f"tiles_{ls}"
            try:
                info = build_tiles(pdf, out, long_side=ls)
            except DrawingRejected as e:
                log(f"[{ls}] 실패: {e}")
                continue
            except Exception as e:
                log(f"[{ls}] 실패: {type(e).__name__}: {e}")
                continue
            mb = folder_mb(out)
            log(
                f"[{ls}] 완료: 크기 {info['width']}x{info['height']}, 확대 단계 0~{info['max_zoom']}, "
                f"조각 {info['tile_count']}개, 폴더 {mb:.1f}MB, {info['seconds']}초"
            )
            if info["seconds"] > 300:
                log(f"[{ls}] 주의: 처리 시간이 5분을 넘었습니다.")
            # 최대 단계에서 도면 가운데 1024x1024 잘라내기
            z, w, h = info["max_zoom"], info["width"], info["height"]
            cx, cy = w // 2, h // 2
            x0, y0 = max(0, cx - 512), max(0, cy - 512)
            x1, y1 = min(w, x0 + 1024), min(h, y0 + 1024)
            crop = Image.new("RGB", (x1 - x0, y1 - y0), "white")
            for tx in range(x0 // 256, (x1 - 1) // 256 + 1):
                for ty in range(y0 // 256, (y1 - 1) // 256 + 1):
                    f = out / str(z) / str(tx) / f"{ty}.png"
                    if f.exists():
                        with Image.open(f) as im:
                            crop.paste(im, (tx * 256 - x0, ty * 256 - y0))
            dest = HERE / f"tile_test_crop_{ls}.png"
            crop.save(dest)
            log(f"[{ls}] 가운데 잘라낸 그림 저장: {dest.name}")
    finally:
        log(f"임시 폴더 정리: {work}")
        shutil.rmtree(work, ignore_errors=True)
    log("끝. tile_test_log.txt 와 tile_test_crop_*.png 3장을 보내 주세요.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
