"""하루 한 번 데이터 백업 (map.db + photos/)."""
from __future__ import annotations

import os
import re
import shutil
import sqlite3
from datetime import date, datetime, timedelta
from pathlib import Path

FOLDER_RE = re.compile(r"^\d{8}$")


def _latest_backup(root: Path, skip: Path) -> Path | None:
    days = sorted((d for d in root.iterdir()
                   if d.is_dir() and FOLDER_RE.match(d.name) and d != skip), key=lambda d: d.name)
    return days[-1] if days else None


def _copy_photos(src: Path, dst: Path, prev: Path | None) -> None:
    """사진 복사. 직전 백업에 같은 이름이 있으면 하드링크(디스크 절약), 안 되면 복사."""
    dst.mkdir()
    for f in src.iterdir():
        if not f.is_file():
            continue
        old = prev / f.name if prev else None
        if old is not None and old.is_file():
            try:
                os.link(old, dst / f.name)
                continue
            except OSError:
                pass
        shutil.copy2(f, dst / f.name)


def daily_backup(base: Path, today: date, keep_days: int = 14) -> Path | None:
    base = Path(base)
    root = base / "backup"
    dest = root / today.strftime("%Y%m%d")
    if dest.exists():
        return None
    root.mkdir(parents=True, exist_ok=True)
    tmp = root / (dest.name + ".tmp")
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir()
    try:
        db = base / "data" / "map.db"
        if db.is_file():
            src = sqlite3.connect(str(db), timeout=5)
            dst = sqlite3.connect(str(tmp / "map.db"))
            try:
                src.backup(dst)
            finally:
                dst.close()
                src.close()
        pw = base / "data" / "edit_password.json"
        if pw.is_file():
            shutil.copy2(pw, tmp / pw.name)
        photos = base / "photos"
        if photos.is_dir():
            prev = _latest_backup(root, tmp)
            _copy_photos(photos, tmp / "photos", prev / "photos" if prev else None)
        tmp.rename(dest)
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    limit = today - timedelta(days=keep_days)
    for d in root.iterdir():
        if d.is_dir() and FOLDER_RE.match(d.name):
            try:
                day = datetime.strptime(d.name, "%Y%m%d").date()
            except ValueError:
                continue
            if day < limit:
                shutil.rmtree(d, ignore_errors=True)
    return dest


def import_backup(base: Path, conn: sqlite3.Connection, now: datetime | None = None) -> Path:
    """엑셀 적용 직전 백업: backup/import-YYYYMMDD-HHMMSS/map.db (SQLite backup API)."""
    root = Path(base) / "backup"
    root.mkdir(parents=True, exist_ok=True)
    stamp = (now or datetime.now()).strftime("import-%Y%m%d-%H%M%S")
    dest, n = root / stamp, 1
    while dest.exists():  # 같은 초에 또 적용
        n += 1
        dest = root / f"{stamp}-{n}"
    dest.mkdir()
    dst = sqlite3.connect(str(dest / "map.db"))
    try:
        conn.backup(dst)
    finally:
        dst.close()
    return dest
