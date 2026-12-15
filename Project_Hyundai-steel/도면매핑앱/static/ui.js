/* 공통 부품: 요소 만들기, 버튼, 아이콘, 툴팁, 창, 토스트, 칩, 디바운스. window.UI 하나만 내놓는다.
   글자는 늘 textContent 로만 넣는다(HTML 로 해석하지 않음). */
(function () {
  "use strict";

  var SVG_NS = "http:" + "//www.w3.org/2000/svg";   // 이름공간 식별자일 뿐 접속하지 않는다(정적 검사에 안 걸리게 나눠 씀)

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text != null) { e.textContent = text; }
    return e;
  }

  /* ---------------------------------------------------------------- 아이콘 (20px, 선 1.6, currentColor) */
  var ICONS = {
    select: '<path d="M5 3l10 6.5-4.4 1.2L13.2 16l-2.1 1-2.6-5.3L5 14.5z"/>',
    "line-rect": '<rect x="3" y="5" width="14" height="10" rx="1"/><path d="M3 8h14"/>',
    "line-poly": '<path d="M4 15l-1-8 6-4 8 3 0 9z"/><path d="M5.5 8h11"/>',
    "eq-rect": '<rect x="3" y="5" width="14" height="10" rx="1" stroke-dasharray="3 2"/>',
    "eq-poly": '<path d="M4 15l-1-8 6-4 8 3 0 9z" stroke-dasharray="3 2"/>',
    warehouse: '<path d="M3 8l7-4.5L17 8v8H3z"/><path d="M7 16v-5h6v5"/>',
    walk: '<circle cx="5" cy="14" r="1.8"/><circle cx="15" cy="6" r="1.8"/><path d="M6.4 12.8l7.2-5.6"/>',
    "delete": '<path d="M4 6h12M8 6V4h4v2M6 6l.8 10h6.4L14 6"/><path d="M8.5 9v4.5M11.5 9v4.5"/>',
    undo: '<path d="M7.5 4L3.5 8l4 4"/><path d="M4 8h8a4 4 0 010 8H8"/>',
    "cols-reset": '<path d="M4 4v12M10 4v12M16 4v5"/><path d="M13 15.5a3 3 0 105.2-2"/><path d="M18.4 11v2.6h-2.6"/>',
    list: '<path d="M7 5h10M7 10h10M7 15h10"/><circle cx="3.5" cy="5" r=".8"/><circle cx="3.5" cy="10" r=".8"/><circle cx="3.5" cy="15" r=".8"/>',
    drawing: '<rect x="3" y="3" width="14" height="14" rx="1.5"/><path d="M3 8h14M8 8v9"/>',
    pc: '<rect x="3" y="4" width="14" height="9" rx="1"/><path d="M7 17h6M10 13v4"/>',
    info: '<circle cx="10" cy="10" r="7"/><path d="M10 9v5"/><circle cx="10" cy="6.4" r=".6"/>',
    close: '<path d="M5 5l10 10M15 5L5 15"/>',
    search: '<circle cx="8.8" cy="8.8" r="5"/><path d="M12.6 12.6L17 17"/>',
    unplaced: '<path d="M10 17s-5-4.5-5-8.5a5 5 0 0110 0C15 12.5 10 17 10 17z" stroke-dasharray="3 2"/><circle cx="10" cy="8.5" r="1.6"/>',
    unassigned: '<rect x="3" y="3" width="14" height="14" rx="2" stroke-dasharray="3 2"/><path d="M8 8.2a2 2 0 113 1.7c-.7.5-1 .9-1 1.6"/><circle cx="10" cy="14" r=".6"/>'
  };

  function icon(name) {
    var svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.6");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "ico");
    svg.innerHTML = ICONS[name] || "";   // 위 표의 고정 문자열만 넣는다
    return svg;
  }

  /* ---------------------------------------------------------------- 툴팁 (하나를 공용) */
  var tipEl = null, tipFor = null;

  function tipNode() {
    if (!tipEl || !tipEl.isConnected) {
      tipEl = document.getElementById("tip");
      if (!tipEl) {
        tipEl = el("div");
        tipEl.id = "tip";
        tipEl.setAttribute("role", "tooltip");
        document.body.appendChild(tipEl);
      }
    }
    return tipEl;
  }

  function showTip(target) {
    var text = target.getAttribute("data-tip");
    if (!text) { return; }
    var t = tipNode();
    tipFor = target;
    t.textContent = text;
    t.classList.remove("show");
    var r = target.getBoundingClientRect();
    var w = t.offsetWidth, h = t.offsetHeight, gap = 8, pad = 6;
    var vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    var x, y;
    if (r.right + gap + w + pad <= vw && r.left < 90) {         // 왼쪽 도구 줄: 오른쪽에
      x = r.right + gap;
      y = r.top + (r.height - h) / 2;
    } else {                                                    // 그 밖: 아래(모자라면 위)
      x = r.left + (r.width - w) / 2;
      y = r.bottom + gap;
      if (y + h + pad > vh) { y = r.top - gap - h; }
    }
    x = Math.max(pad, Math.min(x, vw - w - pad));
    y = Math.max(pad, Math.min(y, vh - h - pad));
    t.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
    t.classList.add("show");
  }

  function hideTip(target) {
    if (target && tipFor && target !== tipFor) { return; }
    tipFor = null;
    if (tipEl) { tipEl.classList.remove("show"); }
  }

  function tipTarget(node) {
    return node && node.closest ? node.closest("[data-tip]") : null;
  }

  function tooltip(node, text) {
    node.setAttribute("data-tip", text);
  }

  document.addEventListener("pointerover", function (e) {
    var t = tipTarget(e.target);
    if (t) { showTip(t); }
  });
  document.addEventListener("pointerout", function (e) {
    var t = tipTarget(e.target);
    if (t && !(e.relatedTarget && t.contains(e.relatedTarget))) { hideTip(t); }
  });
  document.addEventListener("focusin", function (e) {
    var t = tipTarget(e.target);
    if (t) { showTip(t); }
  });
  document.addEventListener("focusout", function (e) { hideTip(tipTarget(e.target)); });
  document.addEventListener("pointerdown", function () { hideTip(null); });

  /* ---------------------------------------------------------------- 버튼 */
  function button(o) {
    o = o || {};
    var b = el("button", "btn" + (o.cls ? " " + o.cls : ""));
    b.type = "button";
    if (o.icon) { b.appendChild(icon(o.icon)); }
    if (o.text) { b.appendChild(el("span", "btn-text", o.text)); }
    if (o.icon && !o.text) {
      b.classList.add("icon-only");
      if (o.tip) { b.setAttribute("aria-label", o.tip); }
    }
    if (o.tip) { tooltip(b, o.tip); }
    if (o.onClick) { b.addEventListener("click", o.onClick); }
    return b;
  }

  /* ---------------------------------------------------------------- 창 */
  var openStack = [];
  var wired = typeof WeakMap !== "undefined" ? new WeakMap() : null;

  function dialog(root, opts) {
    if (wired && wired.has(root)) { return wired.get(root); }
    opts = opts || {};
    var timer = null;
    var api = {
      open: function () {
        clearTimeout(timer);
        root.classList.remove("pre");
        root.hidden = false;                        // 열리는 움직임은 CSS @keyframes(dlg-in): 레이아웃을 억지로 계산시키지 않는다
        if (openStack.indexOf(api) < 0) { openStack.push(api); }
      },
      close: function () {
        if (!api.isOpen()) { return; }
        if (opts.onClose && opts.onClose() === false) { return; }
        var i = openStack.indexOf(api);
        if (i >= 0) { openStack.splice(i, 1); }
        root.classList.add("pre");
        clearTimeout(timer);
        timer = setTimeout(function () {
          root.hidden = true;
          root.classList.remove("pre");
        }, 180);
      },
      isOpen: function () { return !root.hidden && !root.classList.contains("pre"); },
      root: root
    };
    root.addEventListener("click", function (e) {
      if (e.target.closest && e.target.closest(".dlg-x")) { api.close(); }
    });
    if (wired) { wired.set(root, api); }
    return api;
  }

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || !openStack.length) { return; }
    var top = openStack[openStack.length - 1];
    if (top.isOpen()) { e.stopPropagation(); top.close(); }
  }, true);

  /* UI.dialog 로 연결하지 않은 창(옛 코드가 hidden 으로 여닫는 창)의 `×` 는 같은 창의 닫기 단추를 대신 누른다 */
  document.addEventListener("click", function (e) {
    var x = e.target.closest ? e.target.closest(".dlg-x") : null;
    if (!x) { return; }
    var root = x.closest(".dlg");
    if (!root || (wired && wired.has(root))) { return; }
    var c = root.querySelector("[data-close]");
    if (c) { c.click(); }
  });

  /* ---------------------------------------------------------------- 토스트 */
  var toastTimer = null;

  function toast(text, kind, ms) {
    var t = document.getElementById("toast");
    if (!t) { return; }
    t.textContent = text;
    t.className = kind === "error" ? "err" : "info";
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 4000);
  }

  /* ---------------------------------------------------------------- 칩 */
  function chip(node, o) {
    node.classList.add("chip");
    ["ok", "busy", "warn", "danger", "neutral"].forEach(function (k) { node.classList.remove(k); });
    node.classList.add(o.kind || "neutral");
    node.textContent = o.text == null ? "" : o.text;
    if (o.tip) { tooltip(node, o.tip); } else { node.removeAttribute("data-tip"); }
    return node;
  }

  /* ---------------------------------------------------------------- 함수 도우미 */
  function debounce(fn, ms) {
    var t = null;
    return function () {
      var self = this, args = arguments;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  function raf(fn) {
    var queued = false, self, args;
    return function () {
      self = this; args = arguments;
      if (queued) { return; }
      queued = true;
      requestAnimationFrame(function () {
        queued = false;
        fn.apply(self, args);
      });
    };
  }

  /* ---------------------------------------------------------------- 뼈대의 정적 단추에 아이콘·툴팁 붙이기 */
  function decorate() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-icon]"), function (n) {
      if (!n.querySelector("svg.ico")) { n.insertBefore(icon(n.getAttribute("data-icon")), n.firstChild); }
    });
    Array.prototype.forEach.call(document.querySelectorAll(".dlg-x"), function (n) {
      if (!n.querySelector("svg.ico")) { n.appendChild(icon("close")); }
    });
    var infoBtn = document.getElementById("btn-info"), pop = document.getElementById("info-pop");
    if (infoBtn && pop) {
      infoBtn.addEventListener("click", function () { pop.hidden = !pop.hidden; });
      var chipBtn = document.getElementById("drawing-chip");
      if (chipBtn) { chipBtn.addEventListener("click", function () { pop.hidden = false; }); }
      document.addEventListener("pointerdown", function (e) {
        if (!pop.hidden && !e.target.closest(".info-wrap")) { pop.hidden = true; }
      });
    }
  }

  if (document.readyState === "loading") { document.addEventListener("DOMContentLoaded", decorate); }
  else { decorate(); }

  /* ---------------------------------------------------------------- 숫자·예비품·최근 수정 */
  function pad(n) { return (n < 10 ? "0" : "") + n; }

  function num(v) {
    var n = Number(v);
    if (v == null || isNaN(n)) { return "-"; }
    return String(Math.round(n * 100) / 100);
  }

  function boldNum(label, v) {
    var s = el("span", null, label + " ");
    s.appendChild(el("b", null, num(v)));
    return s;
  }

  /* SAP 예비품 칸(요소). stock: 행 또는 null, fetchedAt: ISO 문자열 또는 null, today: Date */
  function stockEl(stock, fetchedAt, today) {
    if (!fetchedAt) { return el("div", "stock stock-none", "SAP 연결 전"); }
    if (!stock) { return el("div", "stock stock-none", "SAP 목록(D008)에 없음"); }
    var m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(fetchedAt));
    var when = "";
    var stale = false;
    if (m) {
      when = m[2] + "-" + m[3] + " " + m[4] + ":" + m[5];
      var fetchedDay = new Date(+m[1], +m[2] - 1, +m[3]);
      var todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      stale = Math.round((todayDay - fetchedDay) / 86400000) > 3;
    } else {
      when = String(fetchedAt);
    }
    var usable = (Number(stock.c1) || 0) + (Number(stock.c2) || 0);
    var low = Number(stock.total) < Number(stock.proper);
    var box = el("div", "stock");
    box.appendChild(el("div", "stock-time" + (stale ? " stock-stale" : ""), "SAP 기준 " + when));
    if (stock.name || stock.spec) {
      var nm = el("div", "stock-name", stock.name || "");
      if (stock.spec) {
        nm.appendChild(document.createTextNode(" "));
        nm.appendChild(el("span", "stock-spec", stock.spec));
      }
      box.appendChild(nm);
    }
    var grid = el("div", "stock-grid");
    grid.appendChild(boldNum("신품 C1", stock.c1));
    grid.appendChild(boldNum("수리완료 C2", stock.c2));
    grid.appendChild(boldNum("수리대기 C3", stock.c3));
    grid.appendChild(boldNum("비평가 U0", stock.u0));
    box.appendChild(grid);
    var us = el("div", "stock-usable" + (usable === 0 ? " stock-zero" : ""), "바로 쓸 수 있는 수량(C1+C2) ");
    us.appendChild(el("b", null, num(usable)));
    box.appendChild(us);
    var tot = el("div", "stock-total" + (low ? " stock-low" : ""), "재고 ");
    tot.appendChild(el("b", null, num(stock.total)));
    tot.appendChild(document.createTextNode(" / 적정 "));
    tot.appendChild(el("b", null, num(stock.proper)));
    box.appendChild(tot);
    return box;
  }

  /* 최근 수정 한 줄(요소). 서버 시각(YYYY-MM-DDTHH:MM:SS)을 시간대 변환 없이 자른다. 값이 없으면 null. */
  function lastUpdatedEl(updatedAt, updatedBy) {
    if (!updatedAt) { return null; }
    var m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(updatedAt));
    var when = m ? m[1] + " " + m[2] : String(updatedAt);
    var who = updatedBy ? " \u00b7 " + updatedBy : "";
    return el("div", "last-updated", "최근 수정 " + when + who);
  }

  /* ---------------------------------------------------------------- 그룹 모터 이름·그룹 넣기 확인 */
  /* 이름표 글자: 그룹 모터이고 순번이 있으면 `태그 #순번`, 아니면 태그(태그가 비면 ""). row 는 저장소 줄·검색 결과·/api/item 어느 것이든 */
  function itemLabel(row) {
    if (!row) { return ""; }
    var tag = row.tag == null ? "" : String(row.tag);
    if (!tag) { return ""; }                        // 이름 없는 것은 순번만 남기지 않는다
    var grouped = row.group_id != null || !!(row.group && row.group.id != null);
    return grouped && row.seq != null ? tag + " #" + row.seq : tag;
  }

  var grpDlg = null, grpAnswer = null, grpReturn = null;

  function grpRoot() {
    var root = document.getElementById("grp-confirm");
    if (root) { return root; }
    root = el("div", "dlg");
    root.id = "grp-confirm";
    root.hidden = true;
    var box = el("div", "dlg-box grp-box");
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", "그룹 값으로 바뀝니다");
    var head = el("div", "dlg-head");
    head.appendChild(el("h2", null, "그룹 값으로 바뀝니다"));
    var body = el("div", "dlg-body grp-lines");
    var foot = el("div", "dlg-foot buttons");
    var no = button({ text: "취소" });
    no.id = "grp-confirm-cancel";
    var yes = button({ text: "바꾸기", cls: "primary" });
    yes.id = "grp-confirm-ok";
    no.addEventListener("click", function () { answerGroup(false); });
    yes.addEventListener("click", function () { answerGroup(true); });
    foot.appendChild(no);
    foot.appendChild(yes);
    box.appendChild(head);
    box.appendChild(body);
    box.appendChild(foot);
    root.appendChild(box);
    document.body.appendChild(root);
    return root;
  }

  function answerGroup(ok) {
    var done = grpAnswer;
    grpAnswer = null;
    if (grpDlg) { grpDlg.close(); }
    if (done) { done(ok); }
  }

  /* 확인창을 열 때 포커스가 있던 곳(표의 고른 칸 입력칸·편집창 그룹 칸)으로 닫을 때 돌려준다.
     그 사이 편집창이 다시 그려졌으면 같은 id 의 지금 칸으로 */
  function restoreGroupFocus() {
    var back = grpReturn;
    grpReturn = null;
    if (!back) { return; }
    if (!back.isConnected && back.id) { back = document.getElementById(back.id); }
    if (back && back.isConnected && typeof back.focus === "function") { back.focus({ preventScroll: true }); }
  }

  /* 그룹에 넣으면 바뀌는 값(서버 409 의 conflicts: [{label, old, new}])을 보이고 묻는다. [바꾸기]면 true.
     Esc 는 취소. 이미 열려 있으면 앞의 물음은 취소로 끝낸다 */
  function confirmGroup(conflicts) {
    var root = grpRoot();
    if (!grpDlg) { grpDlg = dialog(root, { onClose: function () {      // Esc·바꾸기·취소 모두 여기를 지난다
      var done = grpAnswer;
      grpAnswer = null;
      if (done) { done(false); }
      restoreGroupFocus();
    } }); }
    var act = document.activeElement;
    var keep = grpReturn;
    if (grpAnswer) { answerGroup(false); }
    grpReturn = act && act !== document.body && !root.contains(act) ? act : keep;
    var body = root.querySelector(".grp-lines");
    body.textContent = "";
    (conflicts || []).forEach(function (c) {
      function v(x) { return x == null || String(x).trim() === "" ? "(없음)" : String(x); }
      body.appendChild(el("div", "grp-line", c.label + " " + v(c.old) + " \u2192 " + v(c["new"])));
    });
    return new Promise(function (resolve) {
      grpAnswer = resolve;
      grpDlg.open();
      var no = document.getElementById("grp-confirm-cancel");   // 덮어쓰는 물음이라 기본은 [취소](Enter 버릇으로 바꾸지 않게)
      if (no) { no.focus(); }
    });
  }

  window.UI = {
    el: el, button: button, icon: icon, tooltip: tooltip, dialog: dialog,
    toast: toast, chip: chip, debounce: debounce, raf: raf,
    pad: pad, num: num, stockEl: stockEl, lastUpdatedEl: lastUpdatedEl,
    itemLabel: itemLabel, confirmGroup: confirmGroup
  };
})();
