"""편집 비밀번호 저장/검증, 로그인 시도 제한, 편집자 한 명 잠금 (순수 Python)."""
import hashlib
import hmac
import json
import math
import os
import secrets
import threading
import time
from collections import OrderedDict
from pathlib import Path

ITERATIONS = 200_000


def _derive(pw: str, salt: bytes, iterations: int) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt, iterations)


def hash_password(pw: str, iterations: int = ITERATIONS) -> dict:
    salt = secrets.token_bytes(16)
    return {"salt": salt.hex(), "iterations": iterations,
            "hash": _derive(pw, salt, iterations).hex()}


def verify_password(pw: str, rec: dict) -> bool:
    try:
        calc = _derive(pw, bytes.fromhex(rec["salt"]), int(rec["iterations"]))
        return hmac.compare_digest(calc, bytes.fromhex(rec["hash"]))
    except (KeyError, ValueError, TypeError):
        return False


def load_password(path: Path):
    path = Path(path)
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def save_password(path: Path, pw: str) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(hash_password(pw)), encoding="utf-8")
    os.replace(tmp, path)


class LoginLimiter:
    def __init__(self, max_fail=5, lock_sec=600, clock=time.monotonic):
        self.max_fail, self.lock_sec, self.clock = max_fail, lock_sec, clock
        self._fails = {}
        self._until = {}
        self._mu = threading.Lock()

    def remaining(self, ip) -> int:
        with self._mu:
            until = self._until.get(ip)
            if until is None:
                return 0
            left = until - self.clock()
            if left <= 0:
                del self._until[ip]
                self._fails.pop(ip, None)
                return 0
            return math.ceil(left)

    def fail(self, ip) -> None:
        with self._mu:
            n = self._fails.get(ip, 0) + 1
            self._fails[ip] = n
            if n >= self.max_fail:
                self._until[ip] = self.clock() + self.lock_sec

    def ok(self, ip) -> None:
        with self._mu:
            self._fails.pop(ip, None)
            self._until.pop(ip, None)


class EditLock:
    MAX_ENDED = 50

    def __init__(self, clock=time.monotonic, handover_sec=5,
                 idle_sec=1800, max_sec=28800):
        self.clock = clock
        self.handover_sec, self.idle_sec, self.max_sec = handover_sec, idle_sec, max_sec
        self._mu = threading.RLock()
        self._editor = None   # dict: token, tab, ip, name, start, last
        self._pending = None  # dict: token, tab, ip, name, t0
        self._ended = OrderedDict()

    # --- internals (call with lock held) ---
    def _mark_ended(self, token, tab, reason, by):
        key = (token, tab)
        self._ended.pop(key, None)
        self._ended[key] = {"reason": reason, "by": by}
        while len(self._ended) > self.MAX_ENDED:
            self._ended.popitem(last=False)

    def _promote(self, p, now):
        self._editor = {"token": p["token"], "tab": p["tab"], "ip": p["ip"],
                        "name": p["name"], "start": now, "last": now}
        self._pending = None

    def _tick(self):
        now = self.clock()
        e = self._editor
        if e is not None:
            reason = None
            if now - e["start"] >= self.max_sec:
                reason = "max"
            elif now - e["last"] >= self.idle_sec:
                reason = "idle"
            if reason:
                self._mark_ended(e["token"], e["tab"], reason, None)
                self._editor = None
        p = self._pending
        if p is not None and self._editor is not None \
                and now - p["t0"] >= self.handover_sec:
            self._transfer(p, now)

    def _transfer(self, p, now):
        old = self._editor
        self._mark_ended(old["token"], old["tab"], "handover", p["name"])
        self._promote(p, now)

    def _is_editor(self, token, tab):
        e = self._editor
        return (e is not None and token is not None and tab is not None
                and e["token"] == token and e["tab"] == tab)

    # --- public API ---
    def request(self, ip, name):
        with self._mu:
            self._tick()
            now = self.clock()
            p = {"token": secrets.token_urlsafe(32), "tab": secrets.token_urlsafe(16),
                 "ip": ip, "name": name, "t0": now}
            if self._editor is None:
                self._promote(p, now)
                state = "granted"
            else:
                self._pending = p
                state = "pending"
            return {"token": p["token"], "tab": p["tab"], "state": state}

    def claim(self, token):
        with self._mu:
            self._tick()
            if self._editor is not None and self._editor["token"] == token:
                return "granted"
            p = self._pending
            if p is not None and p["token"] == token:
                if self._editor is None:
                    self._promote(p, self.clock())
                    return "granted"
                return "pending"
            return "gone"

    def handover_done(self, token, tab):
        with self._mu:
            self._tick()
            if self._is_editor(token, tab) and self._pending is not None:
                self._transfer(self._pending, self.clock())

    def release(self, token, tab):
        with self._mu:
            self._tick()
            if self._is_editor(token, tab):
                self._editor = None
            p = self._pending
            if p is not None and token is not None and p["token"] == token \
                    and (tab is None or tab == p["tab"]):
                self._pending = None  # 넘겨받기를 기다리던 요청을 취소

    def check(self, token, tab, touch=True):
        with self._mu:
            self._tick()
            if not self._is_editor(token, tab):
                return False
            if touch:
                self._editor["last"] = self.clock()
            return True

    def status(self, token, tab):
        with self._mu:
            self._tick()
            e = self._editor
            is_ed = self._is_editor(token, tab)
            return {
                "role": "editor" if is_ed else "viewer",
                "editor": {"ip": e["ip"], "name": e["name"]} if e else None,
                "handover_requested": bool(is_ed and self._pending is not None),
                "same_browser": bool(e is not None and token is not None
                                     and e["token"] == token and not is_ed),
                "ended": self._ended.pop((token, tab), None) if token is not None else None,
            }
