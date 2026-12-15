"""tkinter 화면. 처리는 run()에 맡기고(명령줄과 같은 함수), 별도 스레드에서 돌린다."""
from __future__ import annotations

import gc
import os
import queue
import threading
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from .rules import MODE_NAMES, RuleError, RuleSet, default_rules_path, load_rules
from .run import RESULT_DIR, MaskError, parse_columns, run

TITLE = "개인정보 가림 도구"
MODE_HELP = {
    "partial": "항목마다 알맞게 일부만 가립니다.  홍*동 · 010-****-5678 · ho***@example.com",
    "pseudo": "같은 값은 모든 파일·열에서 같은 번호로 바꿉니다.  이름-01 · 사번-01  (대응표는 저장하지 않음)",
    "label": "이름표만 남깁니다.  [이름] · [휴대전화]  (그 값을 쓸 일이 전혀 없을 때)",
}


class App(ttk.Frame):
    def __init__(self, master: tk.Tk, rules_path: Path | None = None):
        super().__init__(master, padding=12)
        self.master = master
        self.rules_path = Path(rules_path) if rules_path else default_rules_path()
        self.ruleset: RuleSet | None = None
        self.targets: list[Path] = []
        self.rule_vars: dict[str, tk.BooleanVar] = {}
        self.mode = tk.StringVar(value="partial")
        self.columns = tk.StringVar()
        self.report: Path | None = None
        self.result = None
        self.busy = False
        self._queue: queue.Queue = queue.Queue()

        master.title(TITLE)
        master.minsize(640, 600)
        master.report_callback_exception = self._on_exception     # 예상 못 한 오류에도 꺼지지 않는다
        self.pack(fill="both", expand=True)
        self._build()
        self.load_rules(first=True)
        self.after(100, self._poll)

    # ------------------------------------------------------------ 화면 만들기

    def _build(self):
        self.columnconfigure(0, weight=1)

        box = ttk.LabelFrame(self, text=" 1. 가릴 대상 ", padding=8)
        box.grid(row=0, column=0, sticky="ew")
        box.columnconfigure(2, weight=1)
        self.btn_files = ttk.Button(box, text="파일 고르기", command=self.choose_files)
        self.btn_files.grid(row=0, column=0, padx=(0, 6))
        self.btn_folder = ttk.Button(box, text="폴더 고르기", command=self.choose_folder)
        self.btn_folder.grid(row=0, column=1, padx=(0, 10))
        self.target_summary = ttk.Label(box, text="엑셀(.xlsx)·텍스트(.txt) 파일을 여러 개 고르거나, 폴더 하나를 고르세요.")
        self.target_summary.grid(row=0, column=2, sticky="w")
        self.target_list = tk.Listbox(box, height=4, activestyle="none", exportselection=False)
        self.target_list.grid(row=1, column=0, columnspan=3, sticky="ew", pady=(8, 4))
        self.out_label = ttk.Label(box, text="결과 위치: (대상을 고르면 표시됩니다)", foreground="#52606d")
        self.out_label.grid(row=2, column=0, columnspan=3, sticky="w")

        box = ttk.LabelFrame(self, text=" 2. 적용할 규칙 ", padding=8)
        box.grid(row=1, column=0, sticky="ew", pady=(10, 0))
        box.columnconfigure(0, weight=1)
        self.rule_box = ttk.Frame(box)
        self.rule_box.grid(row=0, column=0, sticky="ew")
        bar = ttk.Frame(box)
        bar.grid(row=1, column=0, sticky="ew", pady=(6, 0))
        ttk.Button(bar, text="모두 켜기", command=lambda: self._set_all(True)).pack(side="left")
        ttk.Button(bar, text="모두 끄기", command=lambda: self._set_all(False)).pack(side="left", padx=6)
        ttk.Button(bar, text="규칙 다시 읽기", command=self.load_rules).pack(side="left")
        self.rules_label = ttk.Label(bar, text="", foreground="#52606d")
        self.rules_label.pack(side="left", padx=10)

        box = ttk.LabelFrame(self, text=" 3. 통째로 가릴 열 (엑셀) ", padding=8)
        box.grid(row=2, column=0, sticky="ew", pady=(10, 0))
        box.columnconfigure(0, weight=1)
        ttk.Entry(box, textvariable=self.columns).grid(row=0, column=0, sticky="ew")
        ttk.Label(box, text="열 이름(첫 줄)을 쉼표로 구분해 적습니다.  예: 이름, 담당자, 사번",
                  foreground="#52606d").grid(row=1, column=0, sticky="w", pady=(4, 0))

        box = ttk.LabelFrame(self, text=" 4. 가리는 방식 ", padding=8)
        box.grid(row=3, column=0, sticky="ew", pady=(10, 0))
        for i, (key, name) in enumerate(MODE_NAMES.items()):
            ttk.Radiobutton(box, text=name, value=key, variable=self.mode).grid(row=i, column=0, sticky="w")
            ttk.Label(box, text=MODE_HELP[key], foreground="#52606d").grid(row=i, column=1, sticky="w", padx=(10, 0))

        bar = ttk.Frame(self)
        bar.grid(row=4, column=0, sticky="ew", pady=(12, 6))
        self.btn_run = ttk.Button(bar, text="가리기", command=self.start, width=14)
        self.btn_run.pack(side="left")
        self.btn_report = ttk.Button(bar, text="보고서 열기", command=self.open_report, state="disabled")
        self.btn_report.pack(side="left", padx=6)
        self.btn_folder_open = ttk.Button(bar, text="결과 폴더 열기", command=self.open_out_dir, state="disabled")
        self.btn_folder_open.pack(side="left")
        self.status = ttk.Label(bar, text="")
        self.status.pack(side="left", padx=12)

        self.rowconfigure(5, weight=1)
        frame = ttk.Frame(self)
        frame.grid(row=5, column=0, sticky="nsew")
        frame.columnconfigure(0, weight=1)
        frame.rowconfigure(0, weight=1)
        self.log = tk.Text(frame, height=8, state="disabled", wrap="word", relief="solid", borderwidth=1)
        self.log.grid(row=0, column=0, sticky="nsew")
        scroll = ttk.Scrollbar(frame, command=self.log.yview)
        scroll.grid(row=0, column=1, sticky="ns")
        self.log.configure(yscrollcommand=scroll.set)

    # ------------------------------------------------------------ 규칙

    def load_rules(self, first: bool = False) -> bool:
        """규칙 파일을 (다시) 읽어 체크박스를 만든다. 실패하면 메시지를 보이고 False."""
        old = {name: var.get() for name, var in self.rule_vars.items()}
        try:
            ruleset = load_rules(self.rules_path)
        except RuleError as e:
            self.ruleset = None
            self._draw_rules([], {})
            self.rules_label.configure(text="규칙을 읽지 못했습니다. 고친 뒤 '규칙 다시 읽기'를 누르세요.", foreground="#b42318")
            self._update_buttons()
            self.say(f"규칙 파일 오류: {e}")
            messagebox.showerror(TITLE, str(e), parent=self.master)
            return False
        self.ruleset = ruleset
        self._draw_rules(ruleset.names(), old)
        if first:
            self.mode.set(ruleset.default_mode)
        self.rules_label.configure(text=f"규칙 {len(ruleset.rules)}개 · {self.rules_path}", foreground="#52606d")
        self._update_buttons()
        return True

    def _draw_rules(self, names: list[str], old: dict[str, bool]):
        if names and names == list(self.rule_vars):
            return                       # 규칙 이름이 그대로면 체크박스를 다시 만들지 않는다
        for child in self.rule_box.winfo_children():
            child.destroy()
        self.rule_vars = {}
        for i, name in enumerate(names):
            var = tk.BooleanVar(value=old.get(name, True))       # 새 규칙은 켠 채로
            self.rule_vars[name] = var
            ttk.Checkbutton(self.rule_box, text=name, variable=var).grid(
                row=i // 3, column=i % 3, sticky="w", padx=(0, 18), pady=1)

    def _set_all(self, value: bool):
        for var in self.rule_vars.values():
            var.set(value)

    def enabled_rules(self) -> list[str]:
        return [name for name, var in self.rule_vars.items() if var.get()]

    # ------------------------------------------------------------ 대상 고르기

    def choose_files(self):
        paths = filedialog.askopenfilenames(
            parent=self.master, title="가릴 파일 고르기 (여러 개 가능)",
            filetypes=[("엑셀·텍스트", "*.xlsx *.txt"), ("모든 파일", "*.*")])
        if paths:
            self.set_targets([Path(p) for p in paths])

    def choose_folder(self):
        path = filedialog.askdirectory(parent=self.master, title="가릴 파일이 든 폴더 고르기")
        if path:
            self.set_targets([Path(path)])

    def set_targets(self, targets: list[Path]):
        self.targets = list(targets)
        self.target_list.delete(0, "end")
        if not self.targets:
            return
        first = self.targets[0]
        if first.is_dir():
            try:
                files = sorted(p.name for p in first.iterdir() if p.is_file() and not p.name.startswith("~$"))
            except OSError:
                files = []
            self.target_summary.configure(text=f"폴더: {first}  (파일 {len(files)}개)")
            for name in files:
                self.target_list.insert("end", name)
            out = first.parent / f"{first.name}_{RESULT_DIR}"
        else:
            self.target_summary.configure(text=f"파일 {len(self.targets)}개")
            for p in self.targets:
                self.target_list.insert("end", str(p))
            out = first.parent / RESULT_DIR
        self.out_label.configure(text=f"결과 위치: {out}  (원본은 고치지 않습니다)")
        self.report = None
        self._update_buttons()

    # ------------------------------------------------------------ 가리기

    def start(self):
        if self.busy:
            return
        if not self.targets:
            messagebox.showinfo(TITLE, "가릴 파일이나 폴더를 먼저 골라 주세요.", parent=self.master)
            return
        if not self.load_rules():          # 누를 때마다 규칙 파일을 다시 읽는다 (고친 규칙이 바로 적용됨)
            return
        enabled = self.enabled_rules()
        columns = parse_columns(self.columns.get())
        if not enabled and not columns:
            messagebox.showinfo(TITLE, "켜진 규칙도, 통째로 가릴 열도 없습니다.\n규칙을 하나 이상 켜거나 열 이름을 적어 주세요.",
                                parent=self.master)
            return
        self.busy = True
        self.report = None
        self.result = None
        self._clear_log()
        self.status.configure(text="가리는 중…")
        self._update_buttons()
        gc.collect()      # 버려진 tkinter 변수는 작업 스레드가 아니라 여기(화면 스레드)서 정리한다
        args = dict(targets=list(self.targets), mode=self.mode.get(), columns=columns,
                    enabled=enabled, ruleset=self.ruleset)
        threading.Thread(target=self._work, args=(args,), daemon=True).start()

    def _work(self, args: dict):
        """별도 스레드. 화면은 직접 건드리지 않고 큐로만 알린다."""
        try:
            targets = args.pop("targets")
            result = run(targets, progress=lambda msg: self._queue.put(("log", msg)), **args)
            self._queue.put(("done", result))
        except (RuleError, MaskError) as e:
            self._queue.put(("error", str(e)))
        except Exception as e:
            self._queue.put(("error", f"예상하지 못한 문제로 처리를 마치지 못했습니다.\n({type(e).__name__}: {e})"))

    def _poll(self):
        try:
            while True:
                kind, payload = self._queue.get_nowait()
                if kind == "log":
                    self.say(payload)
                elif kind == "done":
                    self._finish(payload)
                elif kind == "error":
                    self.busy = False
                    self.status.configure(text="처리하지 못했습니다.")
                    self.say(f"오류: {payload}")
                    self._update_buttons()
                    messagebox.showerror(TITLE, payload, parent=self.master)
        except queue.Empty:
            pass
        self.after(100, self._poll)

    def _finish(self, result):
        self.busy = False
        self.result = result
        self.report = result.report
        for name, why in result.skipped:
            self.say(f"건너뜀: {name} — {why}")
        if result.missing_columns:
            self.say(f"주의: 어느 파일에서도 찾지 못한 열: {', '.join(result.missing_columns)}")
        text = f"끝났습니다. 파일 {len(result.outputs)}개, {len(result.records)}곳 가림"
        if result.skipped:
            text += f", 건너뜀 {len(result.skipped)}개"
        self.status.configure(text=text)
        self._update_buttons()
        if result.failed:
            messagebox.showwarning(
                TITLE, f"파일 {result.failed}개를 처리하지 못했습니다.\n아래 진행 메시지나 보고서의 '건너뛴 파일'을 확인해 주세요.",
                parent=self.master)

    # ------------------------------------------------------------ 열기

    def open_report(self):
        self._open(self.report, "보고서")

    def open_out_dir(self):
        self._open(self.report.parent if self.report else None, "결과 폴더")

    def _open(self, path: Path | None, what: str):
        if not path or not path.exists():
            messagebox.showinfo(TITLE, f"{what}를 찾을 수 없습니다. 먼저 '가리기'를 해 주세요.", parent=self.master)
            return
        try:
            os.startfile(path)
        except OSError as e:
            messagebox.showerror(TITLE, f"{what}를 열 수 없습니다.\n{path}\n({e.strerror or e})", parent=self.master)

    # ------------------------------------------------------------ 기타

    def _update_buttons(self):
        idle = "disabled" if self.busy else "normal"
        self.btn_files.configure(state=idle)
        self.btn_folder.configure(state=idle)
        ready = not self.busy and self.ruleset is not None
        self.btn_run.configure(state="normal" if ready else "disabled")
        done = "normal" if (self.report and not self.busy) else "disabled"
        self.btn_report.configure(state=done)
        self.btn_folder_open.configure(state=done)

    def say(self, message: str):
        self.log.configure(state="normal")
        self.log.insert("end", message + "\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def _clear_log(self):
        self.log.configure(state="normal")
        self.log.delete("1.0", "end")
        self.log.configure(state="disabled")

    def _on_exception(self, exc_type, exc, tb):
        self.busy = False
        self._update_buttons()
        messagebox.showerror(TITLE, f"예상하지 못한 문제가 생겼습니다. 프로그램은 계속 쓸 수 있습니다.\n({exc_type.__name__}: {exc})",
                             parent=self.master)


def main() -> int:
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(1)      # 고해상도 화면에서 글자가 흐려지지 않게
    except Exception:
        pass
    root = tk.Tk()
    try:
        from tkinter import font
        for name in ("TkDefaultFont", "TkTextFont", "TkMenuFont", "TkHeadingFont"):
            font.nametofont(name).configure(family="맑은 고딕", size=10)
    except tk.TclError:
        pass
    App(root)
    root.mainloop()
    return 0
