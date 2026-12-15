/* [목록 편집] 표 화면 + 엑셀 창 (편집 화면에서만).
   window.MapTable = { open(), close(), commit(), isOpen() }, 시험 갈고리 window.__table(읽기 전용).
   저장은 모두 MapEditor.ui.run(1-B 저장 줄)으로, 칸 하나 = 요청 하나. 글자는 textContent 로만 넣는다.
   보이는 줄 + 위아래 20줄만 DOM 에 둔다(줄 36px 고정, 위아래 빈칸은 tr.spacer).
   칸은 한 번 누르면 고르고, Enter·F2·바로 입력으로 고친다. 두 번 누르면 표를 닫고 도면에서 선택. */
(function () {
  "use strict";

  var api = MapApi.api;

  var ROW_H = 36;                      // 줄 높이(app.css 와 같게)
  var OVERSCAN = 20;                   // 보이는 줄 위아래로 더 그려 두는 줄
  var lean = false;                    // 참이면 여유 줄 없이(표를 처음 그릴 때)
  var SEARCH_MS = 120;
  var CHANGE_MS = 150;                 // 저장소 "change" 를 모아 목록을 다시 받는 간격
  var MAX_SHOW = 300;                  // 미리 보기 한 구역에 그리는 최대 줄
  var DEL_CONFIRM_MS = 3000;
  var XLSX_FALLBACK = "도면매핑_목록.xlsx";
  var ITEM_KINDS = [["motor", "모터"], ["sensor", "센서"]];
  var PLACE_KINDS = [["mpp", "MPP"], ["elec_room", "전기실"], ["terminal_box", "단자박스"], ["rio", "RIO"]];
  var KIND_LABEL = { motor: "모터", sensor: "센서", mpp: "MPP", elec_room: "전기실",
                     elec_panel: "전기실판넬", terminal_box: "단자박스", rio: "RIO" };
  var NEW_NAME = { motor: "", sensor: "", mpp: "새 MPP", elec_room: "새 전기실", terminal_box: "새 단자박스", rio: "새 RIO", group: "새 그룹" };

  var $ = function (id) { return document.getElementById(id); };
  var el = UI.el;

  var dlg = null, impDlg = null, forceClose = false;
  var isOpen = false, tab = "items", query = "", appliedQuery = "";
  var sort = { items: null, groups: null, places: null };
  var data = null, byId = { items: {}, groups: {}, places: {} };
  var loadSeq = 0, wantFull = false, changeTimer = null;
  var shown = [], posOf = {}, rowEls = {}, win = { s: 0, e: 0 }, topSp = null, botSp = null;
  var editing = null;                  // {td, col, id, row, input, orig, done}
  var selCell = null;                  // {id, col}
  var cellState = {};                  // "id:col" -> {cls: "saving"|"bad", title}
  var newRow = null, scrollToNew = false;
  var lastRenderMs = 0;
  var gName = {}, pDisp = {};

  function ui() { return window.MapEditor && window.MapEditor.ui; }

  function msg(text, isErr) {
    var m = $("tbl-msg");
    m.textContent = text || "";
    m.className = isErr ? "err" : "";
  }

  function norm(s) { return s == null ? "" : String(s).trim().toLowerCase(); }

  /* ---------------------------------------------------------------- 열 정의 */
  function placeOpts(kinds) {
    return function () {
      var out = [["", "(없음)"]];
      data.places.forEach(function (p) {
        if (kinds.indexOf(p.kind) >= 0) { out.push([String(p.id), p.display || p.name || ""]); }
      });
      return out;
    };
  }

  function intOrNull(v, lo) {
    var s = String(v).trim();
    if (s === "") { return null; }
    if (!/^-?\d+$/.test(s) || Number(s) < lo) { throw new Error("순번은 1 이상의 정수여야 합니다"); }
    return Number(s);
  }

  function idOrNull(v) { return v === "" ? null : Number(v); }

  var COLS = {
    items: [
      { key: "kind", label: "종류", type: "select", text: function (r) { return KIND_LABEL[r.kind] || r.kind; },
        val: function (r) { return r.kind; }, opts: function () { return ITEM_KINDS.map(function (k) { return [k[0], k[1]]; }); },
        save: function (r, v) { return { kind: v }; } },
      { key: "tag", label: "태그", type: "text", text: function (r) { return UI.itemLabel(r); },
        val: function (r) { return r.tag || ""; }, save: function (r, v) { return { tag: v.trim() }; } },
      { key: "part_no", label: "품번", type: "text", text: function (r) { return r.part_no || ""; },
        val: function (r) { return r.part_no || ""; }, save: function (r, v) { return { part_no: v.trim() || null }; } },
      { key: "group", label: "그룹", type: "select", can: function (r) { return r.kind === "motor"; },
        text: function (r) { return r.group_id == null ? "" : (gName[r.group_id] || ""); },
        val: function (r) { return r.group_id == null ? "" : String(r.group_id); },
        opts: function () { return [["", "(없음)"]].concat(data.groups.map(function (g) { return [String(g.id), g.name]; })); },
        save: function (r, v) { return v === "" ? { group_id: null, seq: null } : { group_id: Number(v) }; } },
      { key: "seq", label: "순번", type: "text", num: true, can: function (r) { return r.kind === "motor" && r.group_id != null; },
        text: function (r) { return r.seq == null ? "" : String(r.seq); },
        val: function (r) { return r.seq == null ? "" : String(r.seq); },
        save: function (r, v) { return { seq: intOrNull(v, 1) }; } },
      { key: "power", label: "전원", type: "select", can: function (r) { return r.kind === "motor" && r.group_id == null; },
        text: function (r) { return r.group_id != null ? "" : (pDisp[r.power_place_id] || ""); },
        val: function (r) { return r.power_place_id == null ? "" : String(r.power_place_id); },
        opts: placeOpts(["mpp", "elec_panel"]), save: function (r, v) { return { power_place_id: idOrNull(v) }; } },
      { key: "signal", label: "신호 장소", type: "select", can: function (r) { return r.kind === "sensor"; },
        text: function (r) { return pDisp[r.signal_place_id] || ""; },
        val: function (r) { return r.signal_place_id == null ? "" : String(r.signal_place_id); },
        opts: placeOpts(["terminal_box", "rio"]), save: function (r, v) { return { signal_place_id: idOrNull(v) }; } },
      { key: "note", label: "비고", type: "text", text: function (r) { return r.note || ""; },
        val: function (r) { return r.note || ""; }, save: function (r, v) { return { note: v }; } },
      { key: "placed", label: "배치", type: "ro", text: function (r) { return r.placed ? "배치됨" : "배치 안 됨"; } },
      { key: "equipment", label: "소속 설비", type: "ro", text: function (r) { return r.equipment || ""; } }
    ],
    groups: [
      { key: "name", label: "이름", type: "text", text: function (r) { return r.name || ""; },
        val: function (r) { return r.name || ""; }, save: function (r, v) { return { name: v.trim() }; } },
      { key: "power", label: "전원", type: "select", text: function (r) { return pDisp[r.power_place_id] || ""; },
        val: function (r) { return r.power_place_id == null ? "" : String(r.power_place_id); },
        opts: placeOpts(["mpp", "elec_panel"]), save: function (r, v) { return { power_place_id: idOrNull(v) }; } },
      { key: "motors", label: "모터 수", type: "ro", num: true, text: function (r) { return String(r.motors); } },
      { key: "note", label: "비고", type: "text", text: function (r) { return r.note || ""; },
        val: function (r) { return r.note || ""; }, save: function (r, v) { return { note: v }; } },
      { key: "specs", label: "사양", type: "specs", nosort: true, text: function () { return "사양"; } }
    ],
    places: [
      { key: "kind", label: "종류", type: "ro", text: function (r) { return KIND_LABEL[r.kind] || r.kind; } },
      { key: "name", label: "이름", type: "text", text: function (r) { return r.name || ""; },
        val: function (r) { return r.name || ""; }, save: function (r, v) { return { name: v.trim() }; } },
      { key: "number", label: "번호", type: "text", num: true, can: function (r) { return r.kind === "elec_panel"; },
        text: function (r) { return r.number == null ? "" : String(r.number); },
        val: function (r) { return r.number == null ? "" : String(r.number); },
        save: function (r, v) {
          var s = v.trim();
          if (s === "") { return { number: null }; }
          if (s.length > 20) { throw new Error("판넬 번호는 20자까지입니다"); }
          return { number: s };
        } },
      { key: "room", label: "전기실", type: "select", can: function (r) { return r.kind === "elec_panel"; },
        text: function (r) { return r.kind === "elec_panel" ? (pDisp[r.room_id] || "") : ""; },
        val: function (r) { return r.room_id == null ? "" : String(r.room_id); },
        opts: placeOpts(["elec_room"]), save: function (r, v) { return { room_id: idOrNull(v) }; } },
      { key: "parent", label: "상위", type: "select", can: function (r) { return r.kind === "mpp" || r.kind === "terminal_box"; },
        text: function (r) { return pDisp[r.parent_id] || ""; },
        val: function (r) { return r.parent_id == null ? "" : String(r.parent_id); },
        opts: function (r) { return placeOpts([r.kind === "mpp" ? "elec_panel" : "rio"])(); },
        save: function (r, v) { return { parent_id: idOrNull(v) }; } },
      { key: "placed", label: "배치", type: "ro", text: function (r) { return r.placed ? "배치됨" : "배치 안 됨"; } },
      { key: "note", label: "비고", type: "text", text: function (r) { return r.note || ""; },
        val: function (r) { return r.note || ""; }, save: function (r, v) { return { note: v }; } }
    ]
  };
  var TBL = { items: "items", groups: "groups", places: "places" };
  var OBJ = { items: "item", groups: "group", places: "place" };

  /* ---------------------------------------------------------------- 열 순서
     열 제목을 끌어 바꾼다. COLS[탭] 배열 자체를 그 순서로 바꿔 두므로 그리기·방향키·입력칸이 모두 따른다.
     순서는 이 PC 브라우저에만(localStorage "tbl-cols:<탭>" = 열 키 배열). 엑셀 열과는 빈칸 뺀 이름으로 짝짓는다. */
  var COL_STORE = "tbl-cols:";
  var SHEET = { items: "모터센서", groups: "그룹", places: "장소" };
  var DEFAULT_ORDER = {};
  Object.keys(COLS).forEach(function (t) { DEFAULT_ORDER[t] = COLS[t].map(function (c) { return c.key; }); });

  function orderOf(t) { return COLS[t].map(function (c) { return c.key; }); }
  function isDefaultOrder(t) { return orderOf(t).join() === DEFAULT_ORDER[t].join(); }
  function sheetName(c) { return c.label.replace(/\s+/g, ""); }

  /* keys 순서로(모르는 키는 버림), 빠진 열은 기본 순서대로 끝에 */
  function setOrder(t, keys) {
    var by = {}, out = [];
    COLS[t].forEach(function (c) { by[c.key] = c; });
    keys.forEach(function (k) {
      if (typeof k === "string" && by[k] && out.indexOf(by[k]) < 0) { out.push(by[k]); }
    });
    DEFAULT_ORDER[t].forEach(function (k) { if (out.indexOf(by[k]) < 0) { out.push(by[k]); } });
    COLS[t] = out;
  }

  function saveOrder(t) {
    try {
      if (isDefaultOrder(t)) { localStorage.removeItem(COL_STORE + t); }
      else { localStorage.setItem(COL_STORE + t, JSON.stringify(orderOf(t))); }
    } catch (e) { /* 저장 못 해도 이번 화면에는 적용된다 */ }
  }

  function loadOrders() {
    Object.keys(COLS).forEach(function (t) {
      var v = null;
      try { v = JSON.parse(localStorage.getItem(COL_STORE + t) || "null"); } catch (e) { v = null; }
      setOrder(t, Array.isArray(v) ? v : []);
    });
  }

  /* 엑셀로 보낼 순서: {시트: [엑셀 열 이름...]} (표에만 있는 열은 서버가 버린다) */
  function sheetOrders() {
    var out = {};
    Object.keys(SHEET).forEach(function (t) { out[SHEET[t]] = COLS[t].map(sheetName); });
    return out;
  }

  /* 올린 파일의 머리 줄 순서를 표 순서로: 파일에도 있는 표 열만 파일 순서로 다시 놓고,
     표에만 있는 열(모터 수·사양 등)은 지금 바로 앞에 있는 열 뒤에 그대로(맨 앞이면 맨 앞에) 남긴다.
     결과가 지금 순서와 같으면 아무것도 저장하지 않는다(그냥 내보내고 다시 올리면 표가 그대로). */
  function adoptSheetOrders(order) {
    if (!order || typeof order !== "object") { return; }
    Object.keys(SHEET).forEach(function (t) {
      var names = order[SHEET[t]];
      if (!Array.isArray(names)) { return; }
      var cur = orderOf(t), byName = {}, inFile = {}, keys = [];
      COLS[t].forEach(function (c) { byName[sheetName(c)] = c.key; });
      names.forEach(function (n) {
        var k = typeof n === "string" ? byName[n.replace(/\s+/g, "")] : null;
        if (k && !inFile[k]) { inFile[k] = true; keys.push(k); }
      });
      var lead = 0;
      cur.forEach(function (k, i) {
        if (inFile[k]) { return; }
        if (i === 0 || (lead === i && !inFile[cur[i - 1]])) { keys.splice(lead++, 0, k); return; }
        keys.splice(keys.indexOf(cur[i - 1]) + 1, 0, k);
      });
      if (keys.join() === cur.join()) { return; }
      setOrder(t, keys);
      saveOrder(t);
    });
  }

  function rowsOf() { return data ? data[tab] : []; }
  function colOf(key) { return COLS[tab].filter(function (c) { return c.key === key; })[0]; }
  function canEdit(col, r) { return col.type !== "ro" && col.type !== "specs" && (!col.can || col.can(r)); }

  /* ---------------------------------------------------------------- 경고(겹침) */
  var warn = { tags: {}, seqs: {} };
  function computeWarn() {
    var tags = {}, seqs = {}, owners = {};
    data.items.forEach(function (i) {
      var k = norm(i.tag);
      if (k) {                                      // 태그 주인 수: 그룹 모터는 그룹 하나로 센다(같은 그룹은 태그를 같이 쓴다)
        var owner = i.group_id != null ? "g" + i.group_id : "i" + i.id;
        var o = owners[k] || (owners[k] = {});
        if (!o[owner]) { o[owner] = 1; tags[k] = (tags[k] || 0) + 1; }
      }
      if (i.group_id != null && i.seq != null) {
        var s = i.group_id + ":" + i.seq;
        seqs[s] = (seqs[s] || 0) + 1;
      }
    });
    warn = { tags: tags, seqs: seqs };
  }

  function warnText(col, r) {
    if (tab !== "items") { return ""; }
    if (col.key === "tag" && norm(r.tag) && warn.tags[norm(r.tag)] > 1) { return "이미 있는 태그입니다"; }
    if (col.key === "seq" && r.group_id != null && r.seq != null && warn.seqs[r.group_id + ":" + r.seq] > 1) {
      return "순번이 겹칩니다 (#" + r.seq + ")";
    }
    return "";
  }

  /* ---------------------------------------------------------------- 자료(메모리에서 검색·정렬) */
  function matches(r, q) {
    if (!q) { return true; }
    var hay = tab === "items" ? [r.tag, r.part_no] : tab === "groups" ? [r.name] : [r.name, r.display];
    return hay.some(function (h) { return norm(h).indexOf(q) >= 0; });
  }

  function filtered() {
    var q = norm(appliedQuery);
    var list = rowsOf().filter(function (r) { return matches(r, q); });
    var s = sort[tab];
    if (s) {
      var col = colOf(s.key);
      var cmp = function (a, b) {
        var x = col.text(a), y = col.text(b);
        if (x === "" && y === "") { return 0; }
        if (x === "") { return 1; }          // 빈 칸은 늘 아래
        if (y === "") { return -1; }
        var r = col.num ? Number(x) - Number(y) : x.localeCompare(y, "ko", { numeric: true });
        return s.dir * r;
      };
      list = list.map(function (r, i) { return [r, i]; })
        .sort(function (a, b) { return cmp(a[0], b[0]) || a[1] - b[1]; })
        .map(function (p) { return p[0]; });
    }
    return list;
  }

  function setShown(list) {
    shown = list;
    posOf = {};
    list.forEach(function (r, i) { posOf[r.id] = i; });
    $("tbl").setAttribute("data-rows", String(list.length));
  }

  /* ---------------------------------------------------------------- 칸·줄 그리기 */
  function stateKey(t, id, key) { return t + ":" + id + ":" + key; }

  function paintCell(td, col, r) {
    td.textContent = col.text(r);
    var w = warnText(col, r);
    var st = cellState[stateKey(tab, r.id, col.key)];
    var on = selCell && selCell.id === r.id && selCell.col === col.key;
    td.className = "c-" + col.key + (canEdit(col, r) ? " editable" : "") + (w ? " warn" : "") +
      (st ? " " + st.cls : "") + (on ? " sel" : "");
    td.title = (st && st.title) || w;
  }

  function paintHead() {
    var tr = el("tr");
    tr.appendChild(el("th", "c-idx", "#"));
    COLS[tab].forEach(function (c) {
      var th = el("th", "c-" + c.key);
      var s = sort[tab];
      var arrow = s && s.key === c.key ? (s.dir > 0 ? " ▲" : " ▼") : "";
      th.textContent = c.label + arrow;
      th.setAttribute("data-col", c.key);
      if (!c.nosort) {
        th.classList.add("sortable");
        th.addEventListener("click", function () {
          if (headDragged) { return; }                 // 끌어 놓은 뒤 따라오는 click 은 정렬이 아니다
          var cur = sort[tab];
          sort[tab] = cur && cur.key === c.key ? { key: c.key, dir: -cur.dir } : { key: c.key, dir: 1 };
          render();
        });
      }
      tr.appendChild(th);
    });
    tr.appendChild(el("th", "c-del", ""));
    var head = $("tbl").tHead;
    head.textContent = "";
    head.appendChild(tr);
    $("tbl-cols-reset").hidden = isDefaultOrder(tab);
  }

  /* 열 제목 끌기: 누른 채 DRAG_PX 넘게 움직이면 끌기(그 전에 떼면 보통 click = 정렬).
     끄는 동안 놓일 자리에 파란 세로줄(#tbl-drop), 놓으면 순서를 바꿔 저장하고 다시 그린다. */
  var DRAG_PX = 5;
  var headDrag = null, headDragged = false, dropBar = null;

  function headCells() { return Array.prototype.slice.call($("tbl").tHead.querySelectorAll("th[data-col]")); }

  /* 놓일 자리 0..n: 포인터가 어느 제목의 왼쪽 절반에 있으면 그 앞 */
  function dropSlot(x) {
    var ths = headCells();
    for (var i = 0; i < ths.length; i++) {
      var r = ths[i].getBoundingClientRect();
      if (x < r.left + r.width / 2) { return i; }
    }
    return ths.length;
  }

  function showDropBar(slot) {
    var t = $("tbl"), sc = scroller(), ths = headCells();
    var x = slot < ths.length ? ths[slot].offsetLeft
                              : ths[ths.length - 1].offsetLeft + ths[ths.length - 1].offsetWidth;
    dropBar.hidden = false;
    dropBar.style.height = sc.clientHeight + "px";
    dropBar.style.transform = "translate(" + (t.offsetLeft + x - 1) + "px," + sc.scrollTop + "px)";
  }

  function onHeadDown(e) {
    var th = e.button === 0 && e.target.closest("th[data-col]");
    if (!th || headDrag) { return; }
    headDrag = { key: th.getAttribute("data-col"), th: th, x0: e.clientX, on: false, slot: -1 };
    document.addEventListener("pointermove", onHeadMove);
    document.addEventListener("pointerup", onHeadUp);
    document.addEventListener("pointercancel", endHeadDrag);
  }

  var onHeadMove = function (e) {
    var d = headDrag;
    if (!d) { return; }
    if (!d.on) {
      if (Math.abs(e.clientX - d.x0) < DRAG_PX) { return; }
      d.on = true;
      d.th.classList.add("dragging");
      document.body.classList.add("col-dragging");
    }
    e.preventDefault();
    d.slot = dropSlot(e.clientX);
    showDropBar(d.slot);
  };

  function endHeadDrag() {
    var d = headDrag;
    headDrag = null;
    document.removeEventListener("pointermove", onHeadMove);
    document.removeEventListener("pointerup", onHeadUp);
    document.removeEventListener("pointercancel", endHeadDrag);
    if (d) { d.th.classList.remove("dragging"); }
    document.body.classList.remove("col-dragging");
    if (dropBar) { dropBar.hidden = true; }
    return d;
  }

  function onHeadUp(e) {
    var d = endHeadDrag();
    if (!d || !d.on) { return; }
    headDragged = true;                                  // 곧 따라올 click 만 막는다
    setTimeout(function () { headDragged = false; }, 0);
    moveCol(d.key, dropSlot(e.clientX));
  }

  function moveCol(key, slot) {
    var keys = orderOf(tab), from = keys.indexOf(key);
    if (from < 0 || slot === from || slot === from + 1) { return; }
    keys.splice(from, 1);
    keys.splice(slot > from ? slot - 1 : slot, 0, key);
    commit();                                            // 입력 중인 칸은 저장하고
    setOrder(tab, keys);
    saveOrder(tab);
    render();
    focusProxy();                                        // 고른 칸이 있으면 입력칸이 그 칸을 따라가 포커스를 갖는다
  }

  function resetCols() {
    commit();
    setOrder(tab, DEFAULT_ORDER[tab]);
    saveOrder(tab);
    render();
    focusProxy();
  }

  function buildRow(r, idx) {
    var tr = el("tr", newRow && newRow.tab === tab && newRow.id === r.id ? "new" : null);
    tr.setAttribute("data-id", r.id);
    var ix = el("td", "c-idx", String(idx + 1));
    ix.title = "두 번 누르면 도면에서 선택합니다";
    tr.appendChild(ix);
    COLS[tab].forEach(function (c) {
      var td = el("td");
      td.setAttribute("data-col", c.key);
      if (c.type === "specs") {
        td.className = "c-specs";
        var b = el("button", "btn sm tbl-spec-btn", "사양");
        b.type = "button";
        td.appendChild(b);
      } else {
        paintCell(td, c, r);
      }
      tr.appendChild(td);
    });
    var del = el("td", "c-del");
    var db = el("button", "btn sm danger tbl-del", "삭제");
    db.type = "button";
    del.appendChild(db);
    tr.appendChild(del);
    return tr;
  }

  function spacer() {
    var tr = el("tr", "spacer");
    var td = el("td");
    td.colSpan = COLS[tab].length + 2;
    tr.appendChild(td);
    return tr;
  }

  function body() { return $("tbl").tBodies[0]; }
  function scroller() { return $("tbl-scroll"); }

  function clearRows() {
    var b = body();
    b.textContent = "";
    rowEls = {};
    win = { s: 0, e: 0 };
    topSp = spacer();
    botSp = spacer();
    b.appendChild(topSp);
    b.appendChild(botSp);
  }

  /* 지금 스크롤 위치에서 DOM 에 둘 줄 범위 [s, e) */
  function range() {
    var sc = scroller();
    var top = Math.max(0, sc.scrollTop - $("tbl").tHead.offsetHeight);
    var first = Math.floor(top / ROW_H);
    var fit = Math.ceil(sc.clientHeight / ROW_H);
    var over = lean ? 0 : OVERSCAN;
    var e = Math.min(shown.length, first + fit + over);
    var s = Math.max(0, Math.min(first - over, e));
    return [s, e];
  }

  /* 범위 밖 줄은 빼고 새로 들어온 줄만 만든다. 남는 줄은 움직이지 않는다(입력 중인 칸의 포커스 유지).
     rebuild: 줄 순서가 바뀌었을 때 — 입력 중인 줄 하나만 남기고 다시 만든다. */
  function paintWindow(rebuild) {
    if (!topSp) { return; }
    var r = range(), s = r[0], e = r[1], i;
    if (editing) {
      var p = posOf[editing.id];
      if (p == null || p < s || p >= e) { commit(); }
    }
    var keep = {};
    if (rebuild) {
      if (editing) { keep[editing.id] = true; }
    } else {
      for (i = Math.max(s, win.s); i < Math.min(e, win.e); i++) { keep[shown[i].id] = true; }
    }
    Object.keys(rowEls).forEach(function (id) {
      if (!keep[id]) { rowEls[id].remove(); delete rowEls[id]; }
    });
    var b = body(), frag = document.createDocumentFragment();
    for (i = s; i < e; i++) {
      var row = shown[i], tr = rowEls[row.id];
      if (tr) {
        b.insertBefore(frag, tr);
        if (rebuild) { tr.firstChild.textContent = String(i + 1); }
      } else {
        tr = buildRow(row, i);
        rowEls[row.id] = tr;
        frag.appendChild(tr);
      }
    }
    b.insertBefore(frag, botSp);
    win = { s: s, e: e };
    topSp.style.height = (s * ROW_H) + "px";
    botSp.style.height = ((shown.length - e) * ROW_H) + "px";
  }

  var onScroll = UI.raf(function () { if (isOpen && data) { paintWindow(false); placeProxy(); } });

  function ensureVisible(id) {
    var p = posOf[id];
    if (p == null) { return; }
    var sc = scroller(), head = $("tbl").tHead.offsetHeight;
    var top = head + p * ROW_H, bottom = top + ROW_H;
    if (top - head < sc.scrollTop) { sc.scrollTop = top - head; }
    else if (bottom > sc.scrollTop + sc.clientHeight) { sc.scrollTop = bottom - sc.clientHeight; }
    paintWindow(false);
  }

  function render() {
    if (!data) { return; }
    var t0 = performance.now();
    wantFull = false;
    cancelEdit();
    paintHead();
    computeWarn();
    setShown(filtered());
    clearRows();
    lean = true;                       // 처음에는 보이는 줄만: 창이 뜨는 화면 갱신을 가볍게
    try { paintWindow(false); } finally { lean = false; }
    requestAnimationFrame(function () {   // 다음 갱신 뒤에 위아래 여유 줄을 더한다
      setTimeout(function () { if (isOpen && data && topSp) { paintWindow(false); placeProxy(); } }, 0);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".tbl-tab"), function (b) {
      var on = b.getAttribute("data-tab") === tab;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $("tbl-add-kind").hidden = tab === "groups";
    $("tbl-add").title = tab === "places" ? "전기실 판넬은 전기실 정보창의 [+ 판넬 추가]로 만듭니다" : "";
    lastRenderMs = performance.now() - t0;
    afterPaint();
  }

  function afterPaint() {
    placeProxy();
    if (scrollToNew && newRow && newRow.tab === tab && posOf[newRow.id] != null) {
      scrollToNew = false;
      ensureVisible(newRow.id);
    }
  }

  /* 목록을 다시 받은 뒤: 순서는 그대로(다시 정렬 안 함), 보이는 줄의 칸 글자만 다시 쓴다.
     없어진 줄은 빼고, 새로 생긴 줄(검색에 맞으면)은 맨 아래에 붙인다. */
  function refreshRows() {
    computeWarn();
    var map = byId[tab], q = norm(appliedQuery), changed = false, have = {};
    var next = [];
    shown.forEach(function (r) {
      var n = map[r.id];
      if (n) { next.push(n); have[r.id] = true; } else { changed = true; }
    });
    rowsOf().forEach(function (r) {
      if (!have[r.id] && matches(r, q)) { next.push(r); changed = true; }
    });
    setShown(next);
    if (editing) {
      if (!map[editing.id]) { cancelEdit(); }
      else { editing.row = map[editing.id]; }
    }
    if (changed) { paintWindow(true); }
    Object.keys(rowEls).forEach(function (id) {
      var r = map[id], tr = rowEls[id];
      if (!r) { return; }
      COLS[tab].forEach(function (c) {
        if (c.type === "specs") { return; }
        var td = tr.querySelector("td[data-col='" + c.key + "']");
        if (td && !(editing && editing.td === td)) { paintCell(td, c, r); }
      });
    });
    afterPaint();
  }

  /* ---------------------------------------------------------------- 불러오기 */
  function indexData() {
    gName = {};
    pDisp = {};
    data.groups.forEach(function (g) { gName[g.id] = g.name; });
    data.places.forEach(function (p) { pDisp[p.id] = p.display || p.name || ""; });
    ["items", "groups", "places"].forEach(function (t) {
      var m = {};
      data[t].forEach(function (r) { m[r.id] = r; });
      byId[t] = m;
    });
  }

  /* full: 다시 정렬해 처음부터 그린다. 겹쳐 부르면 마지막 답만 쓰고, 그 사이 full 을 바랐으면 full 로. */
  function load(full) {
    var my = ++loadSeq;
    wantFull = wantFull || !!full || !data;
    return ui().send("GET", "/api/edit/list").then(function (d) {
      if (my !== loadSeq || !isOpen) { return; }
      var first = !data || wantFull;
      data = d;
      indexData();
      /* 칸 입력 중이면 전체 다시 그리기는 미룬다(입력한 글자를 지우지 않게): 지금은 줄만 고치고, 입력이 끝나면 그린다 */
      if (first && editing) { wantFull = true; refreshRows(); return; }
      wantFull = false;
      if (first) { render(); } else { refreshRows(); }
    }, function (e) {
      if (my === loadSeq && isOpen) { msg(ui().errMsg(e), true); }
    });
  }

  /* 저장소 "change"(내 저장·다른 사람 변경·되돌리기): 모아서 한 번 다시 받는다 */
  function onStoreChange() {
    if (!isOpen || !data || covered()) { return; }
    clearTimeout(changeTimer);
    changeTimer = setTimeout(function () { if (isOpen && !covered()) { load(false); } }, CHANGE_MS);
  }

  /* 받은 목록이 저장소가 아는 변경까지 이미 담았다(서버가 목록과 함께 준 seq): 내 저장 뒤 바로 다시 받은 것이 그 예 */
  function covered() {
    return !!data && data.seq != null && MapStore.seq <= data.seq;
  }

  /* ---------------------------------------------------------------- 칸 고르기·고치기
     고른 칸 위에는 투명한 입력칸(#tbl-proxy) 하나가 포커스를 갖고 있다(그래서 한글 IME 가 켜져 있다).
     글자 입력·한글 조합이 시작되면 포커스를 옮기지 않고 그 입력칸이 곧 편집칸(.cell-edit)이 된다.
     드롭다운 칸은 Enter·F2·글자 키로 칸 안에 <select> 를 연다. */
  var proxy = null;

  function selTd() {
    if (!selCell) { return null; }
    var tr = rowEls[selCell.id];
    return tr ? tr.querySelector("td[data-col='" + selCell.col + "']") : null;
  }

  /* 입력칸을 고른 칸 자리에(줄 번호로 계산하므로 그 줄이 DOM 밖이어도 맞다) */
  function placeProxy() {
    if (!proxy) { return; }
    var t = $("tbl");
    var p = selCell ? posOf[selCell.id] : null;
    var th = selCell && t.tHead ? t.tHead.querySelector("th[data-col='" + selCell.col + "']") : null;
    if (p == null || !th) {
      if (selCell && p == null) { selCell = null; }
      proxy.hidden = true;
      return;
    }
    proxy.hidden = false;
    proxy.style.width = th.offsetWidth + "px";
    proxy.style.transform = "translate(" + (t.offsetLeft + th.offsetLeft) + "px," +
      (t.offsetTop + t.tHead.offsetHeight + p * ROW_H) + "px)";
  }

  function focusProxy() {
    if (proxy && !proxy.hidden && document.activeElement !== proxy) { proxy.focus({ preventScroll: true }); }
  }

  function markSel(on) {
    var td = selTd();
    if (td) { td.classList.toggle("sel", on); }
  }

  function selectCell(td) {
    markSel(false);
    selCell = { id: Number(td.parentNode.getAttribute("data-id")), col: td.getAttribute("data-col") };
    markSel(true);
    placeProxy();
    focusProxy();
  }

  /* 방향키: 줄(지금 보이는 순서)·열(사양 칸 제외) 사이로 고른 칸을 옮긴다 */
  function moveSel(dr, dc) {
    var p = posOf[selCell.id];
    var cols = COLS[tab].filter(function (c) { return c.type !== "specs"; }).map(function (c) { return c.key; });
    var ci = cols.indexOf(selCell.col);
    if (p == null || ci < 0 || !shown.length) { return; }
    var np = Math.max(0, Math.min(shown.length - 1, p + dr));
    var nc = Math.max(0, Math.min(cols.length - 1, ci + dc));
    markSel(false);
    selCell = { id: shown[np].id, col: cols[nc] };
    ensureVisible(selCell.id);
    markSel(true);
    placeProxy();
  }

  function resetProxy() {
    proxy.classList.remove("cell-edit");
    proxy.value = "";
  }

  function cancelEdit() {
    if (!editing) { return; }
    var e = editing;
    editing = null;
    e.done = true;
    if (e.proxy) { resetProxy(); }
    e.td.classList.remove("editing");
    paintCell(e.td, e.col, byId[tab][e.id] || e.row);
    renderDeferred();
  }

  /* 입력 중이라 미뤄 둔 전체 다시 그리기를 입력이 끝난 뒤에 한다 */
  function renderDeferred() {
    if (wantFull && !editing && isOpen && data && topSp) { render(); }
  }

  /* carry: 입력칸에 이미 들어온 글자(조합 중일 수 있음)를 그대로 두고 편집을 시작한다 */
  function beginEdit(td, carry) {
    if (editing && editing.td === td) { return; }
    if (editing) { commit(); }
    var id = Number(td.parentNode.getAttribute("data-id"));
    var row = byId[tab][id];
    var col = colOf(td.getAttribute("data-col"));
    if (!row || !col || !canEdit(col, row)) { return; }
    delete cellState[stateKey(tab, id, col.key)];
    td.textContent = "";
    td.className = td.className.replace(/\s*\b(warn|bad|saving)\b/g, "");
    td.classList.add("editing");
    td.title = "";
    if (col.type !== "select") {
      if (!selCell || selCell.id !== id || selCell.col !== col.key) { selectCell(td); }
      editing = { td: td, col: col, id: id, row: row, input: proxy, orig: col.val(row), done: false, proxy: true };
      proxy.classList.add("cell-edit");
      focusProxy();
      if (!carry) {
        proxy.value = col.val(row);
        proxy.select();
      }
      return;
    }
    var input = el("select", "cell-edit");
    var cur = col.val(row);
    col.opts(row).forEach(function (o) {
      var op = el("option", "", o[1]);
      op.value = o[0];
      input.appendChild(op);
    });
    input.value = cur;
    td.appendChild(input);
    editing = { td: td, col: col, id: id, row: row, input: input, orig: cur, done: false };
    var e = editing;
    input.focus();
    input.addEventListener("change", function () { finishEdit(e, true); focusProxy(); });
    input.addEventListener("blur", function () { finishEdit(e, false); });
  }

  function finishEdit(e, doSave) {
    if (!e || e.done) { return; }
    e.done = true;
    if (editing === e) { editing = null; }
    var v = e.input.value;
    if (e.proxy) { resetProxy(); }
    var row = byId[tab][e.id] || e.row;
    e.td.classList.remove("editing");
    if (!doSave || v === e.orig) { paintCell(e.td, e.col, row); renderDeferred(); return; }
    saveCell(e.td, e.col, row, v);
    renderDeferred();
  }

  function commit() {
    if (editing) { finishEdit(editing, true); }
  }

  var ARROWS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

  function onProxyKey(e) {
    if (e.isComposing || e.keyCode === 229) { return; }
    if (editing && editing.proxy) {
      if (e.key === "Enter") { e.preventDefault(); finishEdit(editing, true); }
      return;
    }
    if (!selCell) { return; }
    if (ARROWS[e.key]) { e.preventDefault(); moveSel(ARROWS[e.key][0], ARROWS[e.key][1]); return; }
    var td = selTd();
    if (!td || !td.classList.contains("editable")) { return; }
    var isSelect = colOf(selCell.col).type === "select";
    if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); beginEdit(td); return; }
    if (e.key === "Delete" || e.key === "Backspace") {           // 비우고 편집 시작(Enter 로 저장)
      e.preventDefault();
      beginEdit(td);
      if (editing && editing.proxy) { proxy.value = ""; }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) { return; }
    if (isSelect && e.key && e.key.length === 1) { e.preventDefault(); beginEdit(td); }
    /* 글자 칸은 막지 않는다: 글자가 입력칸에 들어가면 input 으로 편집이 시작된다 */
  }

  /* 고른 칸에서 글자·조합이 시작되면 그 자리에서 편집으로(포커스를 옮기지 않는다) */
  function onProxyTyping(e) {
    if (editing) { return; }
    var td = selTd();
    if (td && td.classList.contains("editable") && colOf(selCell.col).type !== "select") {
      beginEdit(td, true);
    } else if (e.type === "input" && !e.isComposing) {
      proxy.value = "";
    }
  }

  /* 칸 상태(저장 중·거절)는 줄이 화면 밖으로 나갔다 들어와도 남게 따로 둔다 */
  function setState(t, id, col, st) {
    var k = stateKey(t, id, col.key);
    if (st) { cellState[k] = st; } else { delete cellState[k]; }
    if (t !== tab) { return; }
    var tr = rowEls[id], r = byId[tab][id];
    var td = tr && tr.querySelector("td[data-col='" + col.key + "']");
    if (td && r && !(editing && editing.td === td)) { paintCell(td, col, r); }
  }

  function saveCell(td, col, row, v) {
    var body;
    var t = tab;
    try {
      body = col.save(row, v);
    } catch (err) {
      setState(t, row.id, col, { cls: "bad", title: err.message });
      paintCell(td, col, row);
      msg(err.message, true);
      return;
    }
    body.id = row.id;
    var key = "tbl-" + t + "-" + row.id + "-" + col.key;
    setState(t, row.id, col, { cls: "saving", title: "" });
    paintCell(td, col, row);
    msg("");
    var join = t === "items" && col.key === "group" && body.group_id != null;   // 그룹에 넣기: 값이 다르면 확인창
    var saving = join ? ui().saveJoin(key, body)
                      : ui().run(key, function () { return ui().send("POST", "/api/edit/" + TBL[t], body); });
    saving.then(function (res) {
      setState(t, row.id, col, null);               // 확인창에서 취소: 칸은 옛 값 그대로
      return isOpen && !(res && res.cancelled) ? load(false) : null;
    }, function (err) {
      ui().clearFail(key, err);
      if (!isOpen) { return; }
      setState(t, row.id, col, { cls: "bad", title: ui().errMsg(err) });
      msg(ui().errMsg(err), true);
      ui().toastErr(err);
    });
  }

  /* ---------------------------------------------------------------- 줄 추가·삭제 */
  function uniqueName(list, base) {
    var taken = {};
    list.forEach(function (x) { taken[norm(x.name)] = 1; });
    var n = base, i = 2;
    while (taken[norm(n)]) { n = base + " " + (i++); }
    return n;
  }

  function addRow() {
    if (!data) { return; }
    var kind = $("tbl-add-kind").value;
    var t = tab;
    var body;
    if (t === "items") { body = { kind: kind, tag: "", note: "" }; }
    else if (t === "groups") { body = { name: uniqueName(data.groups, NEW_NAME.group), note: "" }; }
    else {
      body = { kind: kind, name: uniqueName(data.places.filter(function (p) { return p.kind === kind; }), NEW_NAME[kind]), note: "" };
    }
    msg("");
    var akey = "tbl-add-" + Date.now();
    ui().run(akey, function () { return ui().send("POST", "/api/edit/" + TBL[t], body); })
      .then(function (r) {
        if (!isOpen || t !== tab) { return null; }
        newRow = { tab: t, id: r.id };
        scrollToNew = true;
        return load(true);
      }, function (err) { ui().clearFail(akey, err); msg(ui().errMsg(err), true); ui().toastErr(err); });
  }

  function fillAddKinds() {
    var sel = $("tbl-add-kind");
    sel.textContent = "";
    var kinds = tab === "items" ? ITEM_KINDS : tab === "places" ? PLACE_KINDS : [];
    kinds.forEach(function (k) {
      var o = el("option", "", k[1]);
      o.value = k[0];
      sel.appendChild(o);
    });
  }

  function onDelete(btn, id) {
    if (btn.getAttribute("data-armed")) {
      clearTimeout(Number(btn.getAttribute("data-armed")));
      btn.removeAttribute("data-armed");
      var tbl = tab;
      msg("");
      var dkey = "tbl-del-" + tbl + "-" + id;
      ui().run(dkey, function () { return ui().send("DELETE", "/api/edit/" + TBL[tbl] + "/" + id); })
        .then(function () { return isOpen ? load(true) : null; },
              function (err) { ui().clearFail(dkey, err); msg(ui().errMsg(err), true); ui().toastErr(err); });
      return;
    }
    btn.textContent = "삭제 확인";
    btn.classList.add("armed");
    btn.setAttribute("data-armed", String(setTimeout(function () {
      btn.removeAttribute("data-armed");
      btn.classList.remove("armed");
      btn.textContent = "삭제";
    }, DEL_CONFIRM_MS)));
  }

  /* ---------------------------------------------------------------- 그룹 사양 작은 창 */
  function closeSpec() {
    var w = $("tbl-spec");
    if (w) { w.remove(); return true; }
    return false;
  }

  function openSpec(gid) {
    closeSpec();
    var g = byId.groups[gid];
    if (!g) { return; }
    api("/api/group/" + gid).then(function (d) {
      if (!isOpen) { return; }
      closeSpec();
      var w = el("div");
      w.id = "tbl-spec";
      w.setAttribute("role", "dialog");
      w.appendChild(el("h3", "", "그룹 사양 (" + g.name + ")"));
      w.appendChild(el("div", "hint", "고치면 그룹의 모터 전부에 반영됩니다"));
      var list = el("div", "spec-rows");
      w.appendChild(list);
      function addLine(label, value) {
        var line = el("div", "spec-line");
        var a = el("input"), b = el("input");
        a.type = b.type = "text";
        a.value = label || "";
        b.value = value || "";
        a.setAttribute("aria-label", "항목");
        b.setAttribute("aria-label", "값");
        var x = UI.button({ icon: "close", tip: "항목 빼기", cls: "ghost" });
        x.addEventListener("click", function () { line.remove(); });
        line.appendChild(a); line.appendChild(b); line.appendChild(x);
        list.appendChild(line);
      }
      d.specs.forEach(function (s) { addLine(s.label, s.value); });
      var err = el("div", "err");
      err.id = "tbl-spec-err";
      var bar = el("div", "buttons");
      var add = UI.button({ text: "+ 항목", onClick: function () { addLine("", ""); } });
      var close = UI.button({ text: "닫기", onClick: closeSpec });
      var save = UI.button({ text: "저장", cls: "primary" });
      save.id = "tbl-spec-save";
      save.addEventListener("click", function () {
        var specs = [];
        Array.prototype.forEach.call(list.children, function (line) {
          var ins = line.querySelectorAll("input");
          if (ins[0].value.trim()) { specs.push({ label: ins[0].value.trim(), value: ins[1].value }); }
        });
        err.textContent = "";
        ui().run("tbl-spec-" + gid, function () {
          return ui().send("PUT", "/api/edit/groups/" + gid + "/specs", specs);
        }).then(function () { closeSpec(); },
                function (e) { ui().clearFail("tbl-spec-" + gid, e); err.textContent = ui().errMsg(e); });
      });
      bar.appendChild(add); bar.appendChild(close); bar.appendChild(save);
      w.appendChild(err);
      w.appendChild(bar);
      $("tbl-box").appendChild(w);
    }, function (e) { msg(e.message, true); });
  }

  /* ---------------------------------------------------------------- 엑셀 */
  function exportXlsx() {
    msg("");
    var q = "?order=" + encodeURIComponent(JSON.stringify(sheetOrders()));   // 엑셀 열도 지금 표 순서로
    MapSession.editBlob("/api/edit/export.xlsx" + q).then(function (r) {
      var url = URL.createObjectURL(r.blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = r.filename || XLSX_FALLBACK;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    }, function (e) { msg(ui().errMsg(e), true); ui().toastErr(e); });
  }

  var impToken = null, applying = false;

  function closeImport() { impDlg.close(); }

  /* 엑셀 창이 닫힐 때(닫기·×·Esc). 적용 중이면 닫지 않는다 */
  function onImportClose() {
    if (applying && !forceClose) { return false; }
    impToken = null;
    $("imp-body").textContent = "";
    return true;
  }

  function section(title, list, lineFn) {
    var box = el("div", "imp-sec");
    box.appendChild(el("h3", "", title));
    var ul = el("ul");
    var frag = document.createDocumentFragment();
    list.slice(0, MAX_SHOW).forEach(function (x) { frag.appendChild(lineFn(x)); });
    if (list.length > MAX_SHOW) { frag.appendChild(el("li", "more", "… 외 " + (list.length - MAX_SHOW) + "건")); }
    ul.appendChild(frag);
    box.appendChild(ul);
    return box;
  }

  function showPreview(p) {
    if (!isOpen) { return; }
    var s = p.summary;
    impToken = p.token;
    var sum = $("imp-summary");
    sum.textContent = "";
    [["new", "새로 생김 " + s.new], ["changed", "바뀜 " + s.changed], ["same", "그대로 " + s.same],
     ["errors", "오류 " + s.errors]].forEach(function (c) {
      var chip = el("span", "imp-chip " + c[0], c[1]);
      chip.setAttribute("data-kind", c[0]);
      sum.appendChild(chip);
    });
    var box = $("imp-body");
    box.textContent = "";
    $("imp-err").textContent = "";
    if (p.errors.length) {
      box.appendChild(section("오류", p.errors, function (e) { return el("li", "bad", e.message); }));
    }
    if (p.changed.length) {
      box.appendChild(section("바뀜", p.changed, function (c) {
        var li = el("li");
        li.appendChild(el("b", "", c.sheet + " " + c.row + "행 " + (c.key || "")));
        Object.keys(c.fields).forEach(function (k) {
          var f = c.fields[k];
          li.appendChild(el("div", "chg", k + ": " + (f[0] == null || f[0] === "" ? "(빈 칸)" : f[0]) + " → " +
                            (f[1] == null || f[1] === "" ? "(빈 칸)" : f[1])));
        });
        return li;
      }));
    }
    if (p.new.length) {
      box.appendChild(section("새로 생김", p.new, function (n) {
        var li = el("li");
        li.appendChild(el("b", "", n.sheet + " " + n.row + "행 " + (n.key || "")));
        var txt = Object.keys(n.fields).map(function (k) { return k + ": " + n.fields[k]; }).join(", ");
        if (txt) { li.appendChild(el("div", "chg", txt)); }
        return li;
      }));
    }
    var ok = s.errors === 0 && (s.new + s.changed) > 0;
    var ap = $("imp-apply");
    ap.disabled = !ok;
    ap.classList.toggle("dim", !ok);
    impDlg.open();
  }

  function pickFile(file) {
    msg("");
    var fd = new FormData();
    fd.append("file", file, file.name);
    ui().send("POST", "/api/edit/import/preview", fd).then(showPreview, function (e) {
      msg(ui().errMsg(e), true);
      ui().toastErr(e);
    });
  }

  function applyImport() {
    if (!impToken || $("imp-apply").disabled) { return; }
    var token = impToken;
    $("imp-apply").disabled = true;
    $("imp-err").textContent = "";
    applying = true;
    ui().run("tbl-import", function () { return ui().send("POST", "/api/edit/import/apply", { token: token }); })
      .then(function (res) {
        applying = false;
        adoptSheetOrders(res && res.order);             // 표 열 순서를 올린 파일 순서로(다음 내보내기도 같은 순서)
        closeImport();
        if (window.MapPalette) { MapPalette.refreshUnplaced(); }
        return isOpen ? load(true) : null;
      }, function (e) {
        applying = false;
        ui().clearFail("tbl-import", e);
        impToken = null;
        $("imp-apply").classList.add("dim");
        $("imp-err").textContent = ui().errMsg(e);
      });
  }

  /* ---------------------------------------------------------------- 열기·닫기 */
  function open() {
    if (isOpen || !ui() || !window.MapSession || MapSession.role() !== "editor") { return; }
    isOpen = true;
    dlg.open();
    msg("");
    data = null;
    selCell = null;
    cellState = {};
    newRow = null;
    loadOrders();                      // 다른 창에서 바꾼 열 순서도 열 때 따른다
    fillAddKinds();
    clearRows();                       // 스크롤은 닫을 때 처음으로 돌려 둔다(여기서 쓰면 레이아웃을 억지로 계산한다)
    load(true);
  }

  /* 표 창이 닫힐 때(닫기·×·Esc·편집 끝). 사람이 닫을 때: 입력 중이면 그 입력만 취소, 사양 창이 있으면 그것만 닫는다 */
  function onTableClose() {
    if (!forceClose) {
      if (editing) { cancelEdit(); focusProxy(); return false; }
      if (closeSpec()) { return false; }
    }
    teardown();
    return true;
  }

  function teardown() {
    isOpen = false;
    endHeadDrag();
    loadSeq++;
    wantFull = false;
    clearTimeout(changeTimer);
    cancelEdit();
    closeSpec();
    forceClose = true;
    try { closeImport(); } finally { forceClose = false; }
    applying = false;
    scroller().scrollTop = 0;
    body().textContent = "";
    topSp = botSp = null;
    data = null;
    rowEls = {};
    setShown([]);
    selCell = null;
    placeProxy();
    cellState = {};
    newRow = null;
  }

  /* 밖에서 닫기(편집 끝·넘겨줌·두 번 누르기): 입력 중인 칸은 저장하고 늘 닫는다 */
  function close() {
    if (!isOpen) { return; }
    commit();
    forceClose = true;
    try {
      if (dlg.isOpen()) { dlg.close(); }
      if (isOpen) { teardown(); }
    } finally { forceClose = false; }
  }

  function setTab(t) {
    commit();
    tab = t;
    query = appliedQuery = "";
    $("tbl-q").value = "";
    closeSpec();
    selCell = null;
    newRow = null;
    fillAddKinds();
    scroller().scrollTop = 0;
    render();
  }

  var applySearch = UI.debounce(function () {
    if (!isOpen || appliedQuery === query) { return; }
    appliedQuery = query;
    scroller().scrollTop = 0;
    render();
  }, SEARCH_MS);

  function dblclickRow(tr) {
    var id = Number(tr.getAttribute("data-id"));
    var type = OBJ[tab];
    var fo = ui().focusObject;
    close();
    fo(type, id);   // 배치 안 됐으면 edit.js 가 `배치 안 된 항목` 목록을 강조한다
  }

  function wire() {
    if (dlg) { return; }
    dlg = UI.dialog($("table-win"), { onClose: onTableClose });
    impDlg = UI.dialog($("imp-win"), { onClose: onImportClose });
    $("btn-table").addEventListener("click", open);
    $("tbl-close").addEventListener("click", function () { dlg.close(); });
    $("tbl-add").addEventListener("click", addRow);
    $("tbl-export").addEventListener("click", exportXlsx);
    $("tbl-import").addEventListener("click", function () { $("tbl-file").click(); });
    $("tbl-file").addEventListener("change", function (e) {
      var f = e.target.files[0];
      e.target.value = "";
      if (f) { pickFile(f); }
    });
    $("imp-apply").addEventListener("click", applyImport);
    $("imp-cancel").addEventListener("click", closeImport);
    Array.prototype.forEach.call(document.querySelectorAll(".tbl-tab"), function (b) {
      b.addEventListener("click", function () { setTab(b.getAttribute("data-tab")); });
    });
    $("tbl-q").addEventListener("input", function (e) { query = e.target.value; applySearch(); });
    $("tbl-cols-reset").addEventListener("click", resetCols);
    $("tbl").tHead.addEventListener("pointerdown", onHeadDown);
    var sc = scroller();
    sc.addEventListener("scroll", onScroll, { passive: true });
    dropBar = el("div");
    dropBar.id = "tbl-drop";
    dropBar.hidden = true;
    sc.appendChild(dropBar);
    proxy = el("input", "cell-proxy");
    proxy.id = "tbl-proxy";
    proxy.type = "text";
    proxy.autocomplete = "off";
    proxy.hidden = true;
    proxy.setAttribute("aria-label", "고른 칸");
    sc.appendChild(proxy);
    proxy.addEventListener("keydown", onProxyKey);
    proxy.addEventListener("compositionstart", onProxyTyping);
    proxy.addEventListener("input", onProxyTyping);
    proxy.addEventListener("blur", function () { if (editing && editing.proxy) { finishEdit(editing, true); } });
    window.addEventListener("resize", onScroll);
    var b = body();
    b.addEventListener("click", function (e) {
      var t = e.target;
      var btn = t.closest("button");
      if (btn && btn.classList.contains("tbl-del")) { onDelete(btn, Number(btn.closest("tr").getAttribute("data-id"))); return; }
      if (btn && btn.classList.contains("tbl-spec-btn")) { openSpec(Number(btn.closest("tr").getAttribute("data-id"))); return; }
      var td = t.closest("td");
      if (td && td.hasAttribute("data-col") && !td.classList.contains("editing") && td.parentNode.hasAttribute("data-id")) {
        selectCell(td);
      }
    });
    b.addEventListener("dblclick", function (e) {
      var t = e.target;
      if (t.closest("button, input, select")) { return; }
      var tr = t.closest("tr[data-id]");
      if (tr) { dblclickRow(tr); }
    });
    MapStore.on("change", onStoreChange);
    MapStore.on("reset", onStoreChange);
  }

  document.addEventListener("DOMContentLoaded", wire);
  if (document.readyState !== "loading") { wire(); }

  window.MapTable = {
    open: open, close: close, commit: commit,
    isOpen: function () { return isOpen; },
    _renderMs: function () { return lastRenderMs; }
  };

  /* 시험 갈고리(읽기 전용): 지금 탭·검색에 맞는 자료 수, DOM 에 그린 줄 수, 적용된 검색어 */
  window.__table = {
    count: function () { return data ? shown.length : 0; },
    visible: function () { return Object.keys(rowEls).length; },
    query: function () { return appliedQuery; }
  };
})();
