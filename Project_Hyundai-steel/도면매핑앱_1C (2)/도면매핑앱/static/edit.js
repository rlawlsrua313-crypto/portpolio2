/* 편집 모드: 구역·모터·센서·창고·통로를 찍고, 오른쪽 입력칸에서 값을 채운다.
   window.MapEditor.enable(map) 로 보기 화면과 같은 지도 위에 켜고, disable() 로 모두 걷어낸다.
   지도 그림은 자료 저장소(MapStore)를 따라 MapLayer(모터·센서·장소)·MapShapes(구역·창고·통로)가 그린다.
   저장하면 바뀐 줄만 저장소에 넣고(MapStore.applyRow) 이어서 MapStore.sync() 로 서버가 함께 바꾼 줄을 받는다.
   편집 요청은 모두 MapSession.editFetch 로 보낸다(쿠키 + 이 창의 탭 키). */
(function () {
  "use strict";

  var api = MapApi.api, toLatLng = MapApi.toLatLng, toXY = MapApi.toXY, drawingBounds = MapApi.drawingBounds,
      tileUrl = MapApi.tileUrl, createMap = MapApi.createMap;

  var LOST = "저장되지 않았습니다 — 편집 권한이 넘어갔습니다";
  var NO_DRAWING_EDIT = "도면이 아직 없습니다 — [도면 바꾸기]에서 PDF·그림을 올리거나 빈 도면을 만드세요";

  var COLORS = ["#d84315", "#1565c0", "#2e7d32", "#6a1b9a", "#ef6c00", "#00838f"];
  var SNAP_PX = 15;
  var MIN_RECT_PX = 8;
  var DRAG_PX = 4;
  var WH_HIT = 12, NODE_HIT = 9, EDGE_HIT = 6;
  var SEL_COLOR = "#e53935";

  /* 도구 줄: [모드, 아이콘, 이름, 사용법 한 줄] (설계서 §5-4) */
  var TOOLS = [
    ["select", "select", "이동·선택", "점·창고·통로 점은 끌어서 옮깁니다"],
    ["line-rect", "line-rect", "라인 (사각형)", "끌어서 그립니다"],
    ["line-poly", "line-poly", "라인 (다각형)", "점을 찍고 더블클릭으로 끝 · Esc 취소"],
    ["eq-rect", "eq-rect", "설비 (사각형)", "끌어서 그립니다"],
    ["eq-poly", "eq-poly", "설비 (다각형)", "점을 찍고 더블클릭으로 끝 · Esc 취소"],
    ["warehouse", "warehouse", "창고", "끌어서 사각형 · 점을 찍고 더블클릭으로 다각형 · Esc 취소"],
    ["walk", "walk", "통로", "점을 이어 찍습니다 · Esc 끝내기"],
    ["delete", "delete", "삭제", "누르면 바로 지웁니다 · 되돌리기로 살림"]
  ];
  /* 그리기 도구를 고른 동안 지도 아래에 보이는 키 안내 */
  var KEY_HINT = {
    "line-rect": "끌어서 그리기 · Esc 취소",
    "line-poly": "더블클릭 완료 · Esc 취소",
    "eq-rect": "끌어서 그리기 · Esc 취소",
    "eq-poly": "더블클릭 완료 · Esc 취소",
    warehouse: "끌어서 사각형 · 더블클릭 완료 · Esc 취소",
    walk: "점을 이어 찍기 · Esc 끝내기"
  };
  var DRAW_MODES = KEY_HINT;
  /* 저장 표 이름 -> 저장소 종류, 고른 것의 종류 -> 저장 표 / 저장소 종류 */
  var STORE_TYPE = { areas: "areas", items: "items", places: "places", groups: "groups", warehouses: "warehouses",
                     walk_nodes: "nodes", walk_edges: "edges" };
  var TABLE_OF = { area: "areas", item: "items", place: "places", warehouse: "warehouses", node: "walk_nodes",
                   edge: "walk_edges", group: "groups" };
  var KIND_OF = { areas: "area", items: "item", places: "place", warehouses: "warehouse", walk_nodes: "node",
                  walk_edges: "edge", groups: "group" };

  var $ = function (id) { return document.getElementById(id); };
  function noop() {}

  function shapeOf(m) { return /-rect$/.test(m) ? "rect" : /-poly$/.test(m) ? "poly" : ""; }
  /* 창고 도구는 끌면 사각형, 점을 찍으면 다각형 */
  function rectMode() { return shapeOf(mode) === "rect" || mode === "warehouse"; }
  function polyMode() { return shapeOf(mode) === "poly" || mode === "warehouse"; }
  function modeKind() { return /^eq-/.test(mode) ? "equipment" : "line"; }
  function isEq(a) { return !!a && a.kind === "equipment"; }
  function placedXY(r) { return !!r && typeof r.x === "number" && typeof r.y === "number"; }

  var map = null;
  var enabled = false;
  var attached = false;         // 지도 층·이벤트가 붙어 있다(enable 뒤 한 화면 갱신 늦게 붙는다)
  var enableGen = 0;
  var wired = false;
  var tileLayer = null;
  var layer = null;               // MapLayer: 모터·센서·장소
  var shapes = null;              // MapShapes: 구역·창고·통로
  var mode = "select";
  var sel = null;                 // {type: "area"|"item"|"place"|"warehouse"|"group", id}

  var handleGroup = L.layerGroup();   // 고른 구역·창고의 꼭짓점 손잡이(DOM)
  var previewGroup = L.layerGroup();
  var handleDrag = false;

  var polyPts = [];               // 다각형 그리는 중인 점 [[x, y], ...]
  var rectStart = null, rectLast = null, rectLayer = null;
  var walkPrev = null, walkEpoch = 0, walkRubber = null;
  var shapeDrag = null;           // 창고·통로 점 끌기 {type, id, cx, cy, px, py, moved, latlng, ghost}
  var justMoved = false;          // 끌어 놓은 뒤 따라오는 누르기는 무시
  var lastClick = null;
  var selSeq = 0, opId = 0;

  /* ---------------------------------------------------------------- 도우미 */
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text != null) { e.textContent = text; }
    return e;
  }

  function button(text, cls, fn) {
    var b = el("button", cls, text);
    b.type = "button";
    b.addEventListener("click", fn);
    return b;
  }

  function ll(x, y) { return toLatLng(map, x, y); }

  function storeAll(type) { return MapStore.all(type); }
  function storeGet(type, id) { return MapStore.get(type, id) || null; }

  var toastTimer = null;
  function toast(text, isErr) {
    var t = $("toast");
    t.textContent = text;
    t.className = isErr ? "err" : "";
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4000);
  }

  function errMsg(e) { return e && e.lost ? LOST : (e && e.message ? e.message : String(e)); }

  function toastErr(e) { toast(e && e.lost ? LOST : "저장 실패: " + errMsg(e), true); }

  /* 칸 아래 빨간 안내 줄(편집 권한을 잃은 경우에만). text 가 "" 이면 지운다. */
  function fieldNote(input, text) {
    var next = input.nextElementSibling;
    var note = next && next.classList.contains("field-err") ? next : null;
    if (!text) { if (note) { note.remove(); } return; }
    if (!note) {
      note = el("div", "field-err");
      input.insertAdjacentElement("afterend", note);
    }
    note.textContent = text;
  }

  /* ---------------------------------------------------------------- 저장 (한 줄로 차례대로) */
  var chain = Promise.resolve();
  var pending = 0;
  var failed = {};
  var lastSync = Promise.resolve();

  /* 저장 칩: 저장 중이면 `저장 중…`, 실패한 것이 남아 있으면 `저장 실패 — 다시 시도`(누르면 다시), 아니면 `저장됨` */
  function updState() {
    var s = $("save-state");
    if (pending > 0) { UI.chip(s, { kind: "busy", text: "저장 중…" }); }
    else if (Object.keys(failed).length) { UI.chip(s, { kind: "danger", text: "저장 실패 — 다시 시도" }); }
    else { UI.chip(s, { kind: "ok", text: "저장됨" }); }
  }

  /* 저장 요청을 하나씩 차례로 보낸다. fn 은 실행 시점의 값을 읽는다. 실패하면 던진다.
     끝나면 서버가 함께 바꾼 줄(구역 소속, 이름 표시 등)을 받으러 MapStore.sync() 를 부른다(lastSync). */
  function run(key, fn) {
    pending++;
    busyKeys[key] = (busyKeys[key] || 0) + 1;
    updState();
    var p = chain.then(fn);
    chain = p.then(noop, noop);
    function done() {
      pending--;
      if (!--busyKeys[key]) { delete busyKeys[key]; }
    }
    return p.then(function (res) {
      done();
      delete failed[key];
      updState();
      refreshUndo();
      if (enabled) { lastSync = MapStore.sync().catch(noop); }
      return res;
    }, function (e) {
      done();
      failed[key] = fn;
      updState();
      throw e;
    });
  }

  /* run 하고 그 저장을 담은 sync 까지 기다린다(새로 만든 줄을 저장소에서 읽어야 할 때) */
  function runSynced(key, fn) {
    return run(key, fn).then(function (res) { return lastSync.then(function () { return res; }); });
  }

  function retryFailed() {
    Object.keys(failed).forEach(function (k) {
      run(k, failed[k]).catch(noop);
    });
  }

  /* 대기 중인 저장이 모두 끝날 때까지(실패해도) 기다린다 */
  var uploading = null;            // 도면 올리기 진행 중이면 그 Promise (저장 대기로 센다)

  function waitIdle() {
    return new Promise(function (resolve) {
      (function check() {
        if (uploading) { uploading.then(function () { setTimeout(check, 0); }); return; }
        if (pending === 0) { resolve(); return; }
        chain.then(function () { setTimeout(check, 0); });
      })();
    });
  }

  /* 입력 중인 칸을 저장(blur)하고 대기 중인 저장이 모두 끝나면 끝난다 */
  function flush() {
    if (window.MapTable) { MapTable.commit(); }
    var a = document.activeElement;
    if (a && a !== document.body && $("edit-panel").contains(a) && typeof a.blur === "function") { a.blur(); }
    return waitIdle();
  }

  function send(method, url, body) { return MapSession.editFetch(method, url, body); }

  /* [되돌리기] 상태: 이 세션에 되돌릴 기록이 있을 때만 누를 수 있다 */
  var undoSeq = 0;
  function setUndo(can) {
    var b = $("btn-undo");
    b.disabled = !can;
    b.title = can ? "" : "되돌릴 작업 없음";
    b.textContent = "";
    b.appendChild(UI.icon("undo"));
    b.appendChild(el("span", "btn-text", can ? "되돌리기" : "되돌릴 작업 없음"));
  }

  function refreshUndo() {
    if (!enabled) { return; }
    var my = ++undoSeq;
    send("GET", "/api/edit/undo_state").then(function (r) {
      if (my === undoSeq && enabled) { setUndo(!!(r && r.can_undo)); }
    }, noop);
  }

  /* 저장소의 줄에 보낸 칸을 덮어 바로 반영한다(저장소 줄에 있는 칸만). 서버 계산 칸은 이어지는 sync 가 맞춘다 */
  function mergeRow(tbl, fields) {
    var type = STORE_TYPE[tbl];
    if (!type || fields.id == null) { return; }
    var cur = MapStore.get(type, fields.id);
    if (!cur) { return; }
    var next = {}, changed = false;
    Object.keys(cur).forEach(function (k) { next[k] = cur[k]; });
    Object.keys(fields).forEach(function (k) {
      if (k in cur && JSON.stringify(cur[k]) !== JSON.stringify(fields[k])) { next[k] = fields[k]; changed = true; }
    });
    if (changed) { MapStore.applyRow(type, next); }
  }

  function post(tbl, r) {
    return send("POST", "/api/edit/" + tbl, r).then(function (res) {
      if (enabled && r.id != null) { mergeRow(tbl, r); }
      return res;
    });
  }

  /* 칸 하나 저장. 실패하면 값은 그대로 두고 빨갛게 표시한다. withMsg 면 서버 문구를 칸 아래에 그대로 보인다(1-C).
     저장되면 true */
  function saveInput(input, key, fn, withMsg) { return markSaved(input, run(key, fn), withMsg); }

  /* 저장 약속 p 의 결과를 칸에 표시한다. 저장되면 true */
  function markSaved(input, p, withMsg) {
    return p.then(function () {
      var x = liveOf(input);
      x.classList.remove("bad");
      x.title = "";
      fieldNote(x, "");
      return true;
    }, function (e) {
      var x = liveOf(input);
      x.classList.add("bad");
      x.title = errMsg(e);
      fieldNote(x, withMsg ? errMsg(e) : (e && e.lost ? LOST : ""));
      return false;
    });
  }

  /* 그룹에 넣는 저장. 값이 다르면 서버가 409(conflicts)로 알린다: 확인창에서 [바꾸기]면 confirm 을 붙여 다시 보내고,
     [취소]면 {cancelled: true} 로 끝난다(저장 실패로 남기지 않는다). 그 밖의 실패는 던진다 */
  function saveJoin(key, body, sendFn) {
    return run(key, function () { return sendFn(body); }).catch(function (e) {
      if (!(e && e.status === 409 && e.data && e.data.conflicts)) { throw e; }
      delete failed[key];
      updState();
      return UI.confirmGroup(e.data.conflicts).then(function (ok) {
        if (!ok) { return { cancelled: true }; }
        return run(key, function () { return sendFn(Object.assign({}, body, { confirm: true })); });
      });
    });
  }

  /* 저장하는 사이 편집창이 다시 그려졌으면 지금 보이는 같은 칸(같은 것의 같은 id)에 결과를 붙인다 */
  function liveOf(node) {
    if (node.isConnected || !node.id || !node._panelKey || shownKey !== node._panelKey) { return node; }
    return byId(panel(), node.id) || node;
  }

  function saveField(input, key, fn) { return saveInput(input, key, fn, false); }
  function saveFieldMsg(input, key, fn) { return saveInput(input, key, fn, true); }

  /* 칸 값이 정해지면 commit. 보통은 change 로, 다시 그릴 때 옮겨 받은 저장 안 한 값(_carried)이면 칸을 떠날 때 */
  function onCommit(input, key, commit) {
    input._key = key;
    function go() {
      input._carried = false;
      input._base = input.value;
      commit();
    }
    input.addEventListener("change", go);
    input.addEventListener("blur", function () {
      if (input._carried && input.isConnected && input.value !== input._base) { go(); }
    });
    if (input.tagName === "INPUT" && input.type === "text") {
      input.addEventListener("keydown", function (e) { if (e.key === "Enter") { input.blur(); } });
    }
  }

  function bindField(input, key, fn) { onCommit(input, key, function () { saveField(input, key, fn); }); }

  function bindFieldMsg(input, key, fn, after) {
    onCommit(input, key, function () {
      saveFieldMsg(input, key, fn).then(function (ok) { if (after) { after(ok, liveOf(input)); } });
    });
  }

  /* ---------------------------------------------------------------- 도구 줄 (한 번 만든다) */
  function buildTools() {
    TOOLS.forEach(function (t) {
      var b = UI.button({ icon: t[1], tip: t[2] + "\n" + t[3], cls: "tool" + (t[0] === "delete" ? " danger" : "") });
      b.id = "tool-" + t[0];
      b.setAttribute("data-mode", t[0]);
      b.setAttribute("aria-label", t[2]);
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", function () { if (enabled && map) { setMode(t[0]); } });
      $(t[0] === "delete" ? "tools-del" : "tools-draw").appendChild(b);
    });
  }

  /* ---------------------------------------------------------------- 지도 위 찾기 */
  function areaName(a) { return a.name || "(이름 없음)"; }

  function cpOf(x, y) { return map.latLngToContainerPoint(ll(x, y)); }

  function nearest(list, cp, radius) {
    var best = null, bd = radius + 0.001;
    list.forEach(function (r) {
      if (!placedXY(r)) { return; }
      var d = cpOf(r.x, r.y).distanceTo(cp);
      if (d < bd) { bd = d; best = r; }
    });
    return best;
  }

  function segDist(p, a, b) {
    var dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    var t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    return p.distanceTo(L.point(a.x + t * dx, a.y + t * dy));
  }

  function edgeAt(cp) {
    var best = null, bd = EDGE_HIT + 0.001;
    storeAll("edges").forEach(function (e) {
      var a = storeGet("nodes", e.a), b = storeGet("nodes", e.b);
      if (!a || !b) { return; }
      var d = segDist(cp, cpOf(a.x, a.y), cpOf(b.x, b.y));
      if (d < bd) { bd = d; best = e; }
    });
    return best;
  }

  function inPoly(p, pts) {
    var c = false;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      var a = pts[i], b = pts[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) { c = !c; }
    }
    return c;
  }

  /* 설비가 라인보다 먼저(위에 그려진다), 같은 종류면 나중에 만든 것 */
  function areaAt(xy) {
    var hit = storeAll("areas").filter(function (a) { return a.points && a.points.length >= 3 && inPoly(xy, a.points); });
    hit.sort(function (a, b) { return (isEq(b) - isEq(a)) || (b.id - a.id); });
    return hit[0] || null;
  }

  /* 창고 w 가 화면 점 cp 에 걸리나: 구역 안이거나 중심 가까이(작게 보일 때도 잡히게) */
  function whHit(w, cp) {
    return !!w && ((w.points && w.points.length >= 3 && inPoly(toXY(map, map.containerPointToLatLng(cp)), w.points)) ||
                   (placedXY(w) && cpOf(w.x, w.y).distanceTo(cp) <= WH_HIT));
  }

  /* 누른 자리의 창고. 겹치면 나중에 만든 것 */
  function warehouseAt(cp) {
    var best = null;
    storeAll("warehouses").forEach(function (w) {
      if (whHit(w, cp) && (!best || w.id > best.id)) { best = w; }
    });
    return best;
  }

  /* 누른 자리의 것: 모터·센서·장소 > 통로 점 > 통로 선 > 창고 > 구역 (창고 안 통로 점도 잡히게) */
  function objectAt(cp, latlng) {
    var h = layer ? layer.hit(cp) : null;
    if (h) { return { type: h.type === "items" ? "item" : "place", id: h.id }; }
    var n = nearest(storeAll("nodes"), cp, NODE_HIT);
    if (n) { return { type: "node", id: n.id }; }
    var e = edgeAt(cp);
    if (e) { return { type: "edge", id: e.id }; }
    var w = warehouseAt(cp);
    if (w) { return { type: "warehouse", id: w.id }; }
    var a = areaAt(toXY(map, latlng));
    return a ? { type: "area", id: a.id } : null;
  }

  /* ---------------------------------------------------------------- 고른 것 표시 */
  function selLayer(s) {
    if (!shapes || !s) { return null; }
    return s.type === "area" ? shapes.areaLayer(s.id) : s.type === "warehouse" ? shapes.layer("warehouses", s.id) : null;
  }

  function styleSel(s, on) {
    if (!s) { return; }
    if (s.type === "item" || s.type === "place") {
      if (layer) { layer.setStyle(s.type === "item" ? "items" : "places", s.id, on ? { selected: true } : null); }
      return;
    }
    var lay = selLayer(s);
    if (!lay) { return; }
    if (on) {
      if (!lay._edBase) { lay._edBase = { weight: lay.options.weight, color: lay.options.color }; }
      lay.setStyle(s.type === "area" ? { weight: lay._edBase.weight + 2 } : { weight: 3, color: SEL_COLOR });
    } else if (lay._edBase) {
      lay.setStyle(lay._edBase);
      lay._edBase = null;
    }
  }

  /* 손잡이를 걷는다. 꼭짓점을 끄는 중이었으면 들어 올린 도형도 제자리에 내려놓는다 */
  function clearHandles() {
    handleGroup.clearLayers();
    if (handleDrag) { handleDrag = false; if (shapes) { shapes.unlift(); } }
  }

  /* 꼭짓점: 고른 구역·창고 것만 DOM 손잡이. 끄는 동안 그 도형만 들어 올려(MapShapes.lift) 옮기고, 놓을 때 저장 */
  function showHandles(s) {
    handleGroup.clearLayers();
    var tbl = TABLE_OF[s.type], id = s.id, r = storeGet(STORE_TYPE[tbl], id);
    if (!r || !r.points || !shapes || !selLayer(s)) { return; }
    var ghost = null;
    var handles = r.points.map(function (p) {
      var h = L.marker(ll(p[0], p[1]), {
        icon: L.divIcon({ className: "ed-vertex", iconSize: [12, 12] }), draggable: true, zIndexOffset: 500
      });
      h.on("dragstart", function () {
        handleDrag = true;
        ghost = shapes ? shapes.lift(STORE_TYPE[tbl], id) : null;
      });
      h.on("drag", function () {
        if (ghost) { ghost.setLatLngs(handles.map(function (x) { return x.getLatLng(); })); }
      });
      h.on("dragend", function () {
        handleDrag = false;
        ghost = null;
        if (!enabled) { return; }
        var pts = handles.map(function (x) { return toXY(map, x.getLatLng()); });
        mergeRow(tbl, { id: id, points: pts });
        if (shapes) { shapes.unlift(); }
        run(s.type + "-pts-" + id, function () { return post(tbl, { id: id, points: pts }); }).catch(toastErr);
      });
      h.addTo(handleGroup);
      return h;
    });
  }

  /* 저장소가 바뀌었다: 고른 것이 지워졌으면 풀고, 다시 그려진 구역·창고에는 고른 모양을 다시 입힌다 */
  function onStoreChange(c) {
    if (!enabled || !sel) { updateAreaParent(); return; }
    var up = c.upserts || {}, del = c.deletes || {};
    var t = STORE_TYPE[TABLE_OF[sel.type]];
    var has = function (list) { return (list || []).some(function (x) { return (x && x.id != null ? x.id : x) === sel.id; }); };
    if (has(del[t]) && !storeGet(t, sel.id)) {
      clearSelection();
    } else {
      if ((sel.type === "area" || sel.type === "warehouse") && has(up[t])) {
        styleSel(sel, true);
        if (!handleDrag) { showHandles(sel); }
      }
      if (panelTouched(c)) { queueRefresh(); }
    }
    updateAreaParent();
  }

  function onStoreReset() {
    if (!enabled) { return; }
    if (sel) {
      var t = STORE_TYPE[TABLE_OF[sel.type]];
      if (!storeGet(t, sel.id)) { clearSelection(); }
      else {
        styleSel(sel, true);
        if (!handleDrag) { showHandles(sel); }
        queueRefresh();
      }
    }
    updateAreaParent();
  }

  /* ---------------------------------------------------------------- 도구 */
  function setMode(m) {
    cancelDrawing();
    mode = m;
    setBodyMode(m);
    Array.prototype.forEach.call(document.querySelectorAll("#tools button[data-mode]"), function (b) {
      b.setAttribute("aria-pressed", b.getAttribute("data-mode") === m ? "true" : "false");
    });
    showKeyHint(m);
    if (map) {
      if (rectMode()) { map.dragging.disable(); } else { map.dragging.enable(); }
    }
    if (layer) { layer.setEditable(m === "select"); }
    clearSelection();
  }

  function showKeyHint(m) {
    var k = $("key-hint");
    k.textContent = (m && KEY_HINT[m]) || "";
    k.hidden = !(m && KEY_HINT[m]);
  }

  function cancelDrawing() {
    polyPts = [];
    previewGroup.clearLayers();
    rectStart = null; rectLast = null; rectLayer = null;
    walkPrev = null;
    walkEpoch++;
    walkRubber = null;
  }

  function removeObject(tbl, id) {
    run("del-" + (++opId), function () {
      return send("DELETE", "/api/edit/" + tbl + "/" + id);
    }).then(function () {
      var type = KIND_OF[tbl];
      if (sel && sel.type === type && sel.id === id) { clearSelection(); }
      toast("삭제됨 — 되돌리기 가능");
    }).catch(toastErr);
  }

  function markMoved() {
    justMoved = true;
    setTimeout(function () { justMoved = false; }, 60);
  }

  /* 지도 누르기 한 곳: 그리기 도구면 그리고, 아니면 모터·센서를 먼저 찾는다(구역 안의 모터를 눌러도 모터) */
  function onMapClick(e) {
    if (!enabled || !layer) { return; }
    if (e.originalEvent && e.originalEvent === lastClick) { return; }
    lastClick = e.originalEvent || null;
    if (justMoved) { return; }
    if (polyMode()) { addPolyPoint(e); return; }
    if (rectMode()) { return; }
    if (mode === "walk") { walkClick(e.latlng, toXY(map, e.latlng)); return; }
    var t = objectAt(e.containerPoint, e.latlng);
    if (mode === "delete") {
      if (t) { removeObject(TABLE_OF[t.type], t.id); }
      return;
    }
    if (!t) { clearSelection(); return; }
    if (t.type === "node" || t.type === "edge") { return; }
    selectObject(t.type, t.id, false);
  }

  function palette() { return COLORS[storeAll("areas").length % COLORS.length]; }

  function createArea(points) {
    var kind = modeKind();
    var r = { name: kind === "equipment" ? "새 설비" : "새 라인", color: palette(), points: points, kind: kind };
    runSynced("new-" + (++opId), function () { return post("areas", r); }).then(function (res) {
      return selectObject("area", res.id, true);
    }).catch(toastErr);
  }

  /* 다각형 */
  function addPolyPoint(e) {
    var pt = e.containerPoint;
    if (polyPts.length) {
      var last = polyPts[polyPts.length - 1];
      if (cpOf(last[0], last[1]).distanceTo(pt) < 4) { return; }  // 두 번 클릭의 두 번째 클릭
    }
    polyPts.push(toXY(map, e.latlng));
    drawPolyPreview(e.latlng);
  }

  function drawPolyPreview(cursor) {
    previewGroup.clearLayers();
    var pts = polyPts.map(function (p) { return ll(p[0], p[1]); });
    if (cursor) { pts.push(cursor); }
    L.polyline(pts, { color: SEL_COLOR, weight: 2, dashArray: "6 4", interactive: false }).addTo(previewGroup);
    polyPts.forEach(function (p) {
      L.circleMarker(ll(p[0], p[1]), { radius: 4, color: SEL_COLOR, interactive: false }).addTo(previewGroup);
    });
  }

  function finishPoly() {
    if (polyPts.length < 3) { return; }
    var pts = polyPts.slice();
    cancelDrawing();
    createDrawn(pts);
  }

  /* 그린 모양(사각형·다각형)으로 지금 도구의 것을 만든다 */
  function createDrawn(points) {
    if (mode === "warehouse") { createWarehouse(points); } else { createArea(points); }
  }

  /* 창고 구역 만들기 (모터·센서·장소는 팔레트에서 끌어다 놓는다: palette.js). 중심 x, y 는 서버가 채운다 */
  function createWarehouse(points) {
    var r = { name: "", note: "", points: points };
    runSynced("new-" + (++opId), function () { return post("warehouses", r); }).then(function (res) {
      return selectObject("warehouse", res.id, true);
    }).catch(toastErr);
  }

  /* 통로: 점을 찍고 이어 찍으면 선. 기존 점 15px 안이면 그 점에 연결.
     새 점·선의 줄 모양은 정해져 있어 저장 응답으로 바로 저장소에 넣는다(다음 누르기가 바로 이어 붙을 수 있게) */
  function walkClick(latlng, xy) {
    var ep = walkEpoch;
    run("walk-" + (++opId), function () {
      var here = map.latLngToContainerPoint(latlng);
      var near = nearest(storeAll("nodes"), here, SNAP_PX);
      var p = near ? Promise.resolve(near.id)
        : post("walk_nodes", { x: xy[0], y: xy[1] }).then(function (r) {
          MapStore.applyRow("nodes", { id: r.id, x: xy[0], y: xy[1] });
          return r.id;
        });
      return p.then(function (nid) {
        var prev = ep === walkEpoch ? walkPrev : null;
        if (ep === walkEpoch) { walkPrev = nid; }
        var exists = storeAll("edges").some(function (ed) {
          return (ed.a === prev && ed.b === nid) || (ed.a === nid && ed.b === prev);
        });
        if (prev == null || prev === nid || exists) { return null; }
        return post("walk_edges", { a: prev, b: nid }).then(function (r) {
          MapStore.applyRow("edges", { id: r.id, a: prev, b: nid });
        });
      });
    }).catch(toastErr);
  }

  /* 사각형: 끌기 */
  function onMouseDown(e) {
    if (!rectMode() || e.originalEvent.button !== 0 || polyPts.length) { return; }   // 다각형을 찍는 중이면 사각형 아님
    rectStart = e.latlng;
    rectLast = e.latlng;
  }

  function onMouseMove(e) {
    if (rectMode() && rectStart) {
      rectLast = e.latlng;
      if (rectLayer) { rectLayer.setBounds(L.latLngBounds(rectStart, rectLast)); }
      else {
        rectLayer = L.rectangle(L.latLngBounds(rectStart, rectLast),
          { color: SEL_COLOR, weight: 2, dashArray: "6 4", interactive: false });
        rectLayer.addTo(previewGroup);
      }
    } else if (polyMode() && polyPts.length) {
      drawPolyPreview(e.latlng);
    } else if (mode === "walk" && walkPrev != null) {
      var n = storeGet("nodes", walkPrev);
      if (!n) { return; }
      var pts = [ll(n.x, n.y), e.latlng];
      if (walkRubber) { walkRubber.setLatLngs(pts); }
      else {
        walkRubber = L.polyline(pts, { color: "#ef6c00", weight: 2, dashArray: "6 4", interactive: false });
        walkRubber.addTo(previewGroup);
      }
    }
  }

  function onMouseUp(ev) {
    if (!rectMode() || !rectStart) { return; }
    if (ev && typeof ev.clientX === "number") { rectLast = map.mouseEventToLatLng(ev); }   // 마지막 움직임이 묶여 빠져도 뗀 자리까지
    var a = map.latLngToContainerPoint(rectStart), b = map.latLngToContainerPoint(rectLast);
    var s = rectStart, l = rectLast;
    if (rectLayer) { previewGroup.removeLayer(rectLayer); }
    rectStart = null; rectLast = null; rectLayer = null;
    if (Math.abs(a.x - b.x) < MIN_RECT_PX || Math.abs(a.y - b.y) < MIN_RECT_PX) { return; }   // 창고 도구: 누르기 = 다각형 점
    cancelDrawing();
    markMoved();                                   // 끌기 끝의 누르기를 다각형 점으로 받지 않게
    var p1 = toXY(map, s), p2 = toXY(map, l);
    var x1 = Math.min(p1[0], p2[0]), x2 = Math.max(p1[0], p2[0]);
    var y1 = Math.min(p1[1], p2[1]), y2 = Math.max(p1[1], p2[1]);
    createDrawn([[x1, y1], [x2, y1], [x2, y2], [x1, y2]]);
  }

  /* ---------------------------------------------------------------- 끌어 옮기기 */
  /* 모터·센서·장소: MapLayer 가 들어 올려 끌고 놓으면 알린다. 바로 저장소에 넣고(제자리로 튀지 않게) 저장 */
  function onItemDragEnd(d) {
    if (!enabled) { return; }
    markMoved();
    var tbl = d.type, r = { id: d.id, x: d.x, y: d.y };
    mergeRow(tbl, r);
    run((tbl === "items" ? "item" : "place") + "-pos-" + d.id, function () { return post(tbl, r); }).catch(toastErr);
  }

  /* 통로 점·창고: 캔버스 도형을 직접 옮긴다(이동·선택 도구일 때만). 캡처 단계에서 받아 지도 끌기를 막는다.
     누르기 순서는 고르기(objectAt)와 같다: 통로 점 > 통로 선 > 창고. 통로 선은 끌 것이 없어 지도를 끈다.
     창고는 이미 고른 것만 통째로 끈다(고르지 않은 창고 안을 끌면 지도가 움직인다). 그 하나만 들어 올려
     (MapShapes.lift) 옮기고 놓을 때 옮긴 꼭짓점으로 저장한다(중심은 서버가 맞춘다) */
  function onDownCapture(ev) {
    if (!enabled || mode !== "select" || ev.button !== 0 || !layer || !shapes) { return; }
    if (ev.target && ev.target.closest && ev.target.closest(".leaflet-marker-icon, .leaflet-control")) { return; }
    var cp = map.mouseEventToContainerPoint(ev);
    if (layer.hit(cp)) { return; }               // 모터·센서·장소는 MapLayer 가 끈다
    var n = nearest(storeAll("nodes"), cp, NODE_HIT);
    var picked = sel && sel.type === "warehouse" ? storeGet("warehouses", sel.id) : null;
    var w = n || edgeAt(cp) || !whHit(picked, cp) ? null : picked;
    var r = w || n;
    if (!r) { return; }
    ev.stopPropagation();
    ev.preventDefault();
    var p = cpOf(r.x, r.y);
    shapeDrag = { type: w ? "warehouses" : "nodes", id: r.id, cx: cp.x, cy: cp.y, px: p.x, py: p.y, moved: false };
    document.addEventListener("mousemove", onShapeMove);
    document.addEventListener("mouseup", onShapeUp);
  }

  function onShapeMove(ev) {
    var d = shapeDrag;
    if (!d || !map) { return; }
    var cp = map.mouseEventToContainerPoint(ev);
    if (!d.moved && Math.abs(cp.x - d.cx) < DRAG_PX && Math.abs(cp.y - d.cy) < DRAG_PX) { return; }
    d.moved = true;
    d.latlng = map.containerPointToLatLng([d.px + cp.x - d.cx, d.py + cp.y - d.cy]);
    if (d.type === "warehouses") {
      var r = storeGet("warehouses", d.id);
      if (!d.ghost && shapes && r) { d.ghost = shapes.lift("warehouses", d.id); }
      if (d.ghost && r) {
        var dp = L.point(cp.x - d.cx, cp.y - d.cy);
        d.ghost.setLatLngs(r.points.map(function (p) { return map.containerPointToLatLng(cpOf(p[0], p[1]).add(dp)); }));
      }
      return;
    }
    var lay = shapes && shapes.layer(d.type, d.id);
    if (lay) { lay.setLatLng(d.latlng); }
    if (d.type === "nodes") {
      storeAll("edges").forEach(function (e) {
        if (e.a !== d.id && e.b !== d.id) { return; }
        var line = shapes.layer("edges", e.id), a = storeGet("nodes", e.a), b = storeGet("nodes", e.b);
        if (!line || !a || !b) { return; }
        line.setLatLngs([e.a === d.id ? d.latlng : ll(a.x, a.y), e.b === d.id ? d.latlng : ll(b.x, b.y)]);
      });
    }
  }

  function endShapeDrag() {
    document.removeEventListener("mousemove", onShapeMove);
    document.removeEventListener("mouseup", onShapeUp);
    var d = shapeDrag;
    shapeDrag = null;
    if (d && d.ghost && shapes) { shapes.unlift(); }
    return d;
  }

  function onShapeUp(ev) {
    if (ev && shapeDrag) { onShapeMove(ev); }      // 마지막 움직임이 묶여 빠져도 뗀 자리까지
    var d = shapeDrag;
    if (!d || !d.moved || !enabled) { endShapeDrag(); return; }
    markMoved();
    var xy = toXY(map, d.latlng);
    if (d.type === "warehouses") {
      var w = storeGet("warehouses", d.id);
      if (!w) { endShapeDrag(); return; }
      var dx = xy[0] - w.x, dy = xy[1] - w.y;
      var pts = w.points.map(function (p) { return [p[0] + dx, p[1] + dy]; });
      mergeRow("warehouses", { id: d.id, x: xy[0], y: xy[1], points: pts });   // 놓기 전에 새 자리를 그려 둔다
      endShapeDrag();
      run("wh-pos-" + d.id, function () { return post("warehouses", { id: d.id, points: pts }); }).catch(toastErr);
      return;
    }
    endShapeDrag();
    var r = { id: d.id, x: xy[0], y: xy[1] };
    mergeRow("walk_nodes", r);
    run("node-pos-" + d.id, function () { return post("walk_nodes", r); }).catch(toastErr);
  }

  /* ---------------------------------------------------------------- 선택·오른쪽 편집창 */
  function clearSelection() {
    if (!enabled) { return; }
    var old = sel;
    sel = null;
    selSeq++;
    clearHandles();
    styleSel(old, false);
    showEmptyPanel();
  }

  function selectObject(type, id, focus) {
    if (!enabled) { return Promise.resolve(); }
    var old = sel;
    clearHandles();
    styleSel(old, false);
    sel = { type: type, id: id };
    if (type === "area" || type === "warehouse") {
      if (!storeGet(STORE_TYPE[TABLE_OF[type]], id)) { clearSelection(); return Promise.resolve(); }
      styleSel(sel, true);
      showHandles(sel);
    } else if (type !== "group") {
      styleSel(sel, true);
    }
    return loadPanel(type, id, focus);
  }

  /* 고른 것의 편집창을 (다시) 그린다. 같은 것을 다시 그릴 때는 입력 중인 칸을 그대로 둔다(renderPanel)
     그 사이 더 새로 읽기 시작했으면 그 읽기가 그릴 때까지 기다렸다가 푼다(되돌리기 알림이 옛 화면 위에 뜨지 않게) */
  var lastLoad = { seq: 0, done: Promise.resolve() };
  function loadPanel(type, id, focus) {
    var seq = ++selSeq;
    function newer() { return lastLoad.seq !== seq ? lastLoad.done : undefined; }   // 선택 해제로만 바뀌었으면 기다릴 것 없음
    if (type === "area" || type === "warehouse") {
      var r = storeGet(STORE_TYPE[TABLE_OF[type]], id);
      if (!r) { clearSelection(); return Promise.resolve(); }
      if (type === "area") { renderAreaPanel(r, focus); } else { renderWarehousePanel(r, focus); }
      lastLoad = { seq: seq, done: Promise.resolve() };
      return lastLoad.done;
    }
    var url = type === "place" ? "/api/place/" : type === "group" ? "/api/group/" : "/api/item/";
    var done = api(url + id).then(function (d) {
      if (seq !== selSeq || !enabled) { return newer(); }
      if (type === "place") { renderPlacePanel(d, focus); }
      else if (type === "group") { renderGroupPanel(d); }
      else { renderItemPanel(d, focus); }
    }).catch(function (e) {
      if (seq !== selSeq || !enabled) { return newer(); }
      if (shownKey === type + ":" + id && e.status !== 404) { return; }   // 다시 받기만 실패: 보던 것을 둔다
      showPanelMessage("불러오지 못했습니다: " + e.message);
    });
    lastLoad = { seq: seq, done: done };
    return done;
  }

  /* 저장소 변경이 열린 편집창의 내용에 닿는가(다른 사람의 변경 포함). 닿으면 다시 받아 그린다 */
  function panelTouched(c) {
    if (!sel || !shown) { return false; }
    var up = c.upserts || {}, del = c.deletes || {}, det = c.detail || {}, id = sel.id;
    var has = function (list, x) { return (list || []).some(function (r) { return (r && r.id != null ? r.id : r) === x; }); };
    var any = function (list) { return !!(list && list.length); };
    var placesMoved = any(up.places) || any(del.places);
    switch (sel.type) {
      case "item":
        return has(det.items, id) || has(up.items, id) || placesMoved || any(up.groups) || any(del.groups) ||
          any(up.warehouses) || any(del.warehouses) || (shown.area_id != null && has(up.areas, shown.area_id));
      case "group":
        return has(det.groups, id) || has(up.groups, id) || any(up.items) || any(del.items) || placesMoved;
      case "place":
        return has(det.places, id) || placesMoved;
      case "area":
        return any(up.areas);
      case "warehouse":
        return has(up.warehouses, id);
    }
    return false;
  }

  var refreshQueued = false;
  function queueRefresh() {
    if (refreshQueued) { return; }
    refreshQueued = true;
    setTimeout(function () {
      refreshQueued = false;
      if (enabled && sel && shown) { loadPanel(sel.type, sel.id, false); }
    }, 0);
  }

  function panel() { return $("edit-panel"); }

  function byId(root, id) { return root.querySelector("#" + CSS.escape(id)); }

  /* ---- 다시 그려도 입력 중인 것은 그대로 ----
     같은 것을 다시 그릴 때(저장 뒤·다른 사람의 변경) 아래 것들은 새 화면으로 옮겨 준다:
     - id 가 있는 입력칸 중 포커스가 있거나, 아직 저장 안 했거나(값 != 그린 값), 저장 중·저장 실패인 것의 값·표시·커서
     - data-keep-open 상자(펼친 `새 그룹`·`판넬 추가` 줄)가 열려 있으면 연 채로
     - data-keep 상자(사양표)는 안에서 입력 중이거나 저장 안 한 줄이 있으면 상자째
     - data-keep-text 의 오류 문구, 편집창 스크롤 위치 */
  var shownKey = null;            // 지금 편집창에 그린 것 "type:id"
  var shown = null;               // 그 자료(모터·장소·그룹 상세, 구역·창고 줄)
  var busyKeys = {};              // 저장 중인 칸 키 -> 개수
  var composing = null;           // 편집창 안에서 한글 조합 중인 칸
  var deferredRender = null;      // 조합이 끝나면 그릴 것

  /* 조합 표시는 조합 중인 칸보다 오래 살지 않는다: 칸이 사라졌거나 포커스를 잃었으면 조합은 끝난 것으로 본다 */
  function stillComposing() {
    if (composing && (!composing.isConnected || composing !== document.activeElement)) { composing = null; }
    return !!composing;
  }

  /* 조합이 끝났다: 미뤄 둔 다시 그리기를 한다 */
  function releaseComposition() {
    composing = null;
    var f = deferredRender;
    deferredRender = null;
    if (f) { setTimeout(f, 0); }
  }

  function onCompositionStart(e) { composing = e.target; }
  function onCompositionEnd() { releaseComposition(); }
  function onPanelFocusOut() {
    if (!composing) { return; }
    setTimeout(function () { if (!stillComposing()) { releaseComposition(); } }, 0);   // 포커스가 옮겨 간 뒤에 본다
  }

  function hotField(x) {
    return !!(x._key && (busyKeys[x._key] || (failed[x._key] && x.classList.contains("bad"))));
  }

  function noteOf(x) {
    var n = x.nextElementSibling;
    return n && n.classList.contains("field-err") ? n.textContent : "";
  }

  function capturePanel(p) {
    var act = document.activeElement, st = { scroll: p.scrollTop, fields: [], open: [], nodes: [], texts: [], focus: null };
    Array.prototype.forEach.call(p.querySelectorAll("[id]"), function (x) {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(x.tagName)) {
        var focused = x === act, hot = hotField(x);
        if (!focused && !hot && x.value === x._base) { return; }
        var f = { id: x.id, value: x.value, focused: focused, bad: x.classList.contains("bad"), title: x.title,
                  note: noteOf(x), committed: x.value === x._base, s: null, e: null };
        try { f.s = x.selectionStart; f.e = x.selectionEnd; } catch (err) { f.s = null; }
        st.fields.push(f);
        if (focused) { st.focus = { id: x.id, s: f.s, e: f.e }; }
      } else if (x.hasAttribute("data-keep-open")) {
        if (!x.hidden) { st.open.push(x.id); }
      } else if (x.hasAttribute("data-keep")) {
        if (x.contains(act) || x._dirty || x.classList.contains("bad")) {
          st.nodes.push(x);
          if (x.contains(act)) { st.focus = { node: act, s: null, e: null }; }
        }
      } else if (x.hasAttribute("data-keep-text")) {
        if (x.textContent) { st.texts.push([x.id, x.textContent]); }
      }
    });
    if (st.focus && st.focus.node) {
      try { st.focus.s = act.selectionStart; st.focus.e = act.selectionEnd; } catch (err) { st.focus.s = null; }
    }
    return st;
  }

  function restorePanel(p, st) {
    st.nodes.forEach(function (old) {
      var n = byId(p, old.id);
      if (n) { n.replaceWith(old); }
    });
    st.open.forEach(function (id) { var n = byId(p, id); if (n) { n.hidden = false; } });
    st.texts.forEach(function (t) { var n = byId(p, t[0]); if (n) { n.textContent = t[1]; } });
    st.fields.forEach(function (f) {
      var n = byId(p, f.id);
      if (!n || n.disabled) { return; }
      if (n.tagName === "SELECT" && !Array.prototype.some.call(n.options, function (o) { return o.value === f.value; })) { return; }
      if (n.value !== f.value) { n.value = f.value; }
      if (f.committed) { n._base = n.value; }       // 이미 저장을 보낸 값: 저장이 끝나면 서버 값을 받는다
      n._carried = n.value !== n._base;
      if (f.bad) {
        n.classList.add("bad");
        n.title = f.title;
        fieldNote(n, f.note);
      }
    });
    p.scrollTop = st.scroll;
    /* 포커스는 같은 칸(id 칸은 새 칸, 남긴 상자 안의 칸은 그 칸)에 커서·고른 범위까지 */
    var f = st.focus, n = f && (f.node || byId(p, f.id));
    if (n && p.contains(n) && !n.disabled) {
      n.focus();
      if (f.s != null) {
        try { n.setSelectionRange(f.s, f.e); } catch (err) { /* 고를 수 없는 칸 */ }
      }
    }
  }

  /* 편집창을 build 로 새로 그린다. key 가 지금 그린 것과 같으면 입력 중인 것을 옮겨 준다 */
  function renderPanel(key, data, build) {
    var p = panel();
    if (shownKey !== key) { composing = null; deferredRender = null; }     // 다른 것을 그린다: 조합 칸도 사라진다
    if (stillComposing() && shownKey === key && p.contains(document.activeElement)) {
      /* 한글 조합 중에 칸을 바꾸면 조합 중인 글자가 깨진다: 조합이 끝난 뒤 그린다 */
      deferredRender = function () {
        if (enabled && sel && sel.type + ":" + sel.id === key && shownKey === key) { renderPanel(key, data, build); }
      };
      return;
    }
    deferredRender = null;
    var keep = shownKey === key ? capturePanel(p) : null;
    p.textContent = "";
    p._store = null;
    build(p);
    shownKey = key;
    shown = data;
    Array.prototype.forEach.call(p.querySelectorAll("input, textarea, select"), function (x) { x._base = x.value; });
    Array.prototype.forEach.call(p.querySelectorAll("[id]"), function (x) { x._panelKey = key; });
    if (keep) { restorePanel(p, keep); }
  }

  /* 저장이 끝나 더는 옮겨 줄 필요가 없는 칸(만들기 줄 등)을 비우고 닫는다 */
  function settle(ids, boxId) {
    var p = panel();
    ids.forEach(function (id) {
      var n = byId(p, id);
      if (!n) { return; }
      if (document.activeElement === n) { n.blur(); }
      n.value = n.tagName === "SELECT" ? n.value : "";
      n._base = n.value;
      n._carried = false;
    });
    var b = boxId && byId(p, boxId);
    if (b) { b.hidden = true; }
  }

  function showEmptyPanel() {
    var p = panel();
    p.textContent = "";
    shownKey = null;
    shown = null;
    var box = el("div", "empty-state");
    box.appendChild(UI.icon("select"));
    box.appendChild(el("span", "", "선택 없음"));
    p.appendChild(box);
  }

  function showPanelMessage(text) {
    var p = panel();
    p.textContent = "";
    shownKey = null;
    shown = null;
    p.appendChild(el("p", "empty-note", text));
  }

  /* 머리: 작은 회색 종류 + 제목 + 닫기(×) */
  function panelHead(title, kindText) {
    var head = el("div", "head");
    var tx = el("div", "head-text");
    tx.appendChild(el("span", "kind", kindText || ""));
    tx.appendChild(el("h1", "", title));
    head.appendChild(tx);
    var x = UI.button({ icon: "close", tip: "선택 해제", cls: "ghost close" });
    x.addEventListener("click", function () { clearSelection(); });
    head.appendChild(x);
    return head;
  }

  /* 저장한 이름을 제목에 바로(그 사이 다시 그렸어도 지금 그린 편집창에) */
  function setTitle(key, text) {
    var h = shownKey === key ? panel().querySelector("h1") : null;
    if (h) { h.textContent = text || "(이름 없음)"; }
  }

  /* 섹션: 얇은 선 + 작은 제목 */
  function section(p, title) {
    var h = el("h2", "sec", title);
    p.appendChild(h);
    return h;
  }

  /* 칸: 위에 작은 회색 이름표, 아래 입력칸(34px) */
  function fieldLabel(p, text, input) {
    var f = el("div", "field");
    var lab = el("label", "", text);
    if (input.id) { lab.htmlFor = input.id; }
    f.appendChild(lab);
    f.appendChild(input);
    p.appendChild(f);
    return input;
  }

  function hint(p, text, id) {
    var h = el("div", "hint", text);
    if (id) { h.id = id; }
    p.appendChild(h);
    return h;
  }

  function textInput(id, value) {
    var i = el("input");
    i.type = "text";
    i.id = id;
    i.value = value == null ? "" : value;
    return i;
  }

  function textArea(id, value, rows) {
    var t = el("textarea");
    t.id = id;
    t.rows = rows;
    t.value = value || "";
    return t;
  }

  function selectBox(id, options) {
    var s = el("select");
    s.id = id;
    (options || []).forEach(function (o) {
      var op = el("option", "", o[1]);
      op.value = o[0];
      s.appendChild(op);
    });
    return s;
  }

  function focusSoon(input, select) {
    input.focus();
    if (select) { input.select(); }
  }

  function renderAreaPanel(a, focus) {
    renderPanel("area:" + a.id, a, function (p) {
      p.appendChild(panelHead(isEq(a) ? "설비" : "라인", "구역"));
      var name = fieldLabel(p, "이름", textInput("f-name", a.name));
      bindField(name, "area-name-" + a.id, function () { return post("areas", { id: a.id, name: name.value }); });
      if (isEq(a)) {
        var par = hint(p, "", "area-parent");
        par.setAttribute("data-area", a.id);
      }
      var color = el("input");
      color.type = "color";
      color.id = "f-color";
      color.value = /^#[0-9a-f]{6}$/i.test(a.color || "") ? a.color : "#888888";
      fieldLabel(p, "색", color);
      bindField(color, "area-color-" + a.id, function () { return post("areas", { id: a.id, color: color.value }); });
      section(p, "모양");
      hint(p, "점 " + a.points.length + "개 — 빨간 꼭짓점을 끌면 모양이 바뀝니다.");
    });
    updateAreaParent();
    if (focus) { focusSoon($("f-name")); }
  }

  /* 설비의 소속 라인(서버가 정한 parent_id)을 글로 보인다. 영역·꼭짓점이 바뀌어 다시 불러올 때마다 갱신 */
  function updateAreaParent() {
    var d = $("area-parent");
    if (!d) { return; }
    var a = storeGet("areas", +d.getAttribute("data-area"));
    var par = a && a.parent_id != null ? storeGet("areas", a.parent_id) : null;
    d.textContent = "소속 라인: " + (par ? areaName(par) : "없음");
  }

  function renderWarehousePanel(w, focus) {
    renderPanel("warehouse:" + w.id, w, function (p) {
      p.appendChild(panelHead("창고", "예비품"));
      var name = fieldLabel(p, "이름", textInput("f-name", w.name));
      bindField(name, "wh-name-" + w.id, function () { return post("warehouses", { id: w.id, name: name.value }); });
      var note = fieldLabel(p, "비고", textArea("f-note", w.note, 3));
      bindField(note, "wh-note-" + w.id, function () { return post("warehouses", { id: w.id, note: note.value }); });
    });
    if (focus) { focusSoon($("f-name")); }
  }

  /* ---------------------------------------------------------------- 모터·센서 편집창 */
  function renderItemPanel(d, focus) {
    var id = d.id;
    renderPanel("item:" + id, d, function (p) {
      p.appendChild(panelHead(d.tag || "(이름 없음)", d.kind === "sensor" ? "센서" : "모터"));

      var kind = fieldLabel(p, "종류", selectBox("f-kind", [["motor", "모터"], ["sensor", "센서"]]));
      kind.value = d.kind;
      bindField(kind, "item-kind-" + id, function () {
        return post("items", { id: id, kind: kind.value }).then(function () { return selectObject("item", id, false); });
      });

      var tag = fieldLabel(p, "태그(이름)", textInput("f-tag", d.tag));
      bindField(tag, "item-tag-" + id, function () {
        var v = tag.value;
        return post("items", { id: id, tag: v }).then(function () {
          d.tag = v;
          setTitle("item:" + id, v);
        });
      });

      var ar = d.area_id == null ? null : storeGet("areas", d.area_id);
      hint(p, "소속 구역: " + (ar ? areaName(ar) : "구역 미지정"));
      renderItemLinks(p, d);

      var part = fieldLabel(p, "품번", textInput("f-part", d.part_no));
      var same = hint(p, "", "same-part");
      bindField(part, "item-part-" + id, function () {
        return post("items", { id: id, part_no: part.value }).then(function () {
          return api("/api/item/" + id);
        }).then(function (nd) {
          d.part_no = nd.part_no;
          var live = shownKey === "item:" + id ? $("f-part") : null;   // 그 사이 다시 그렸으면 새 칸에
          if (live && document.activeElement !== live) { live.value = nd.part_no || ""; live._base = live.value; }
          refreshStorage(nd);
        });
      });

      var note = fieldLabel(p, "비고", textArea("f-note", d.note, 2));
      bindField(note, "item-note-" + id, function () { return post("items", { id: id, note: note.value }); });

      var lu = el("div");
      lu.id = "last-updated-box";
      var lu1 = UI.lastUpdatedEl(d.updated_at, d.updated_by);
      if (lu1) { lu.appendChild(lu1); }
      p.appendChild(lu);

      var grouped = d.kind === "motor" && d.group;
      section(p, grouped ? "그룹 사양 (" + d.group.name + ")" : "사양표");
      if (grouped) { hint(p, "고치면 그룹 모터 전체에 반영됩니다"); }
      var specBox = el("div", "specs-edit");
      specBox.id = "specs";
      specBox.setAttribute("data-keep", "");
      p.appendChild(specBox);
      var specs = (grouped ? d.effective_specs : d.specs || []).map(function (s) { return { label: s.label, value: s.value }; });
      renderSpecs(specBox, specs, id, grouped ? { url: "/api/edit/groups/" + d.group.id + "/specs", key: "gspecs-" + d.group.id } : null);

      section(p, "사진·명판");
      var photoBox = el("div", "photo-edit");
      p.appendChild(photoBox);
      renderPhotos(photoBox, d, id);

      section(p, "예비품 창고");
      var whSel = fieldLabel(p, "창고", selectBox("f-wh", []));
      var memo = fieldLabel(p, "창고 안 메모", textInput("f-whmemo", ""));
      var whHint = hint(p, "", "wh-hint");
      p._store = { whSel: whSel, memo: memo, hint: whHint, same: same, d: d };
      function storageFn() {
        var pn = part.value.trim();
        if (!pn) { return Promise.resolve(); }
        return post("part_storage", {
          part_no: pn, warehouse_id: whSel.value === "" ? null : Number(whSel.value), memo: memo.value
        });
      }
      bindField(whSel, "storage-wh-" + id, storageFn);
      bindField(memo, "storage-memo-" + id, storageFn);
      refreshStorage(d);
    });
    if (focus) { focusSoon($("f-tag")); }
  }

  /* 예비품 창고 칸과 `같은 품번` 줄을 현재 값으로 채운다(입력 중·저장 중인 칸은 그대로) */
  function refreshStorage(d) {
    var s = panel()._store;
    if (!s || s.d.id !== d.id) { return; }
    var whSel = s.whSel, keepWh = whSel === document.activeElement || hotField(whSel), oldWh = whSel.value;
    whSel.textContent = "";
    var none = el("option", "", "미지정");
    none.value = "";
    whSel.appendChild(none);
    storeAll("warehouses").forEach(function (w) {
      var o = el("option", "", w.name || "(이름 없음)");
      o.value = String(w.id);
      whSel.appendChild(o);
    });
    var st = d.storage;
    whSel.value = keepWh ? oldWh : (st && st.warehouse_id != null ? String(st.warehouse_id) : "");
    if (!(s.memo === document.activeElement || hotField(s.memo))) { s.memo.value = st && st.memo ? st.memo : ""; }
    whSel._base = whSel.value;
    s.memo._base = s.memo.value;
    var hasPart = !!(d.part_no && String(d.part_no).trim());
    whSel.disabled = !hasPart;
    s.memo.disabled = !hasPart;
    s.hint.textContent = hasPart ? "" : "품번을 먼저 입력하세요";
    var others = d.same_part_items || [];
    s.same.textContent = others.length
      ? "같은 품번: " + others.map(function (o) { return o.tag || "(이름 없음)"; }).join(", ") : "";
  }

  /* 사양표. 줄을 고치는 중이거나 저장 못 한 줄이 있으면(box._dirty, .bad) 다시 그려도 상자째 남는다 */
  function renderSpecs(box, specs, itemId, target) {
    box.textContent = "";
    function save() {
      var rows = specs.filter(function (s) { return s.label.trim() || s.value.trim(); })
        .map(function (s) { return { label: String(s.label), value: String(s.value) }; });
      return run(target ? target.key : "specs-" + itemId, function () {
        return send("PUT", target ? target.url : "/api/edit/items/" + itemId + "/specs", rows);
      }).then(function () {
        box._dirty = false;
        box.classList.remove("bad"); box.title = ""; fieldNote(box, "");
      }, function (e) {
        box.classList.add("bad");
        box.title = errMsg(e);
        fieldNote(box, e && e.lost ? LOST : "");
      });
    }
    function redraw() { box._dirty = true; renderSpecs(box, specs, itemId, target); }
    specs.forEach(function (s, i) {
      var row = el("div", "spec-row");
      var lab = el("input", "spec-label");
      lab.type = "text";
      lab.value = s.label;
      lab.setAttribute("aria-label", "항목");
      var val = el("input", "spec-value");
      val.type = "text";
      val.value = s.value;
      val.setAttribute("aria-label", "값");
      [lab, val].forEach(function (inp) {
        inp._saved = inp.value;
        function commit() {
          inp._saved = inp.value;
          s.label = lab.value; s.value = val.value;
          save().then(function () {
            if (box.classList.contains("bad")) { inp.classList.add("bad"); } else { inp.classList.remove("bad"); }
          });
        }
        inp.addEventListener("input", function () { s.label = lab.value; s.value = val.value; box._dirty = true; });
        inp.addEventListener("change", commit);
        /* 다시 그릴 때 포커스를 다시 받은 칸은 change 가 안 올 수 있다: 칸을 떠날 때 값이 바뀌었으면 저장 */
        inp.addEventListener("blur", function () { if (inp.isConnected && inp.value !== inp._saved) { commit(); } });
        inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { inp.blur(); } });
      });
      var up = UI.button({ text: "▲", tip: "위로", cls: "ghost sm spec-up" });
      up.addEventListener("click", function () {
        if (i === 0) { return; }
        specs.splice(i - 1, 0, specs.splice(i, 1)[0]);
        redraw();
        save();
      });
      var down = UI.button({ text: "▼", tip: "아래로", cls: "ghost sm spec-down" });
      down.addEventListener("click", function () {
        if (i === specs.length - 1) { return; }
        specs.splice(i + 1, 0, specs.splice(i, 1)[0]);
        redraw();
        save();
      });
      var del = UI.button({ icon: "close", tip: "줄 지우기", cls: "ghost sm spec-del" });
      del.addEventListener("click", function () {
        specs.splice(i, 1);
        redraw();
        save();
      });
      up.setAttribute("aria-label", "위로");
      down.setAttribute("aria-label", "아래로");
      [lab, val, up, down, del].forEach(function (x) { row.appendChild(x); });
      box.appendChild(row);
    });
    var add = UI.button({ text: "+ 줄 추가", cls: "ghost sm spec-add" });
    add.addEventListener("click", function () {
      specs.push({ label: "", value: "" });
      redraw();
      var rows = box.querySelectorAll(".spec-row .spec-label");
      rows[rows.length - 1].focus();
    });
    box.appendChild(add);
  }

  /* 사진·명판 */
  function renderPhotos(box, d, itemId) {
    box.textContent = "";
    [["photo", "사진"], ["nameplate", "명판"]].forEach(function (k) {
      box.appendChild(el("h3", "", k[1]));
      var thumbs = el("div", "thumbs");
      (d.photos || []).filter(function (ph) { return ph.kind === k[0]; }).forEach(function (ph) {
        var t = el("div", "thumb");
        var img = el("img");
        img.src = "/photos/" + ph.thumb;
        img.alt = k[1];
        t.appendChild(img);
        var x = UI.button({ icon: "close", tip: k[1] + " 지우기", cls: "photo-del" });
        x.addEventListener("click", function () {
          run("photo-del-" + ph.id, function () { return send("DELETE", "/api/edit/photos/" + ph.id); })
            .then(function () { return refreshPhotos(box, itemId); }, toastErr);
        });
        t.appendChild(x);
        thumbs.appendChild(t);
      });
      box.appendChild(thumbs);
      var zone = el("div", "dropzone", k[1] + " 파일을 끌어다 놓거나 눌러서 고르세요");
      zone.setAttribute("data-kind", k[0]);
      var input = el("input");
      input.type = "file";
      input.multiple = true;
      input.accept = "image/*";
      input.hidden = true;
      input.setAttribute("data-kind", k[0]);
      zone.addEventListener("click", function () { input.click(); });
      input.addEventListener("change", function () {
        if (input.files.length) { upload(box, itemId, k[0], input.files); }
      });
      zone.addEventListener("dragover", function (e) { e.preventDefault(); zone.classList.add("over"); });
      zone.addEventListener("dragleave", function () { zone.classList.remove("over"); });
      zone.addEventListener("drop", function (e) {
        e.preventDefault();
        zone.classList.remove("over");
        if (e.dataTransfer && e.dataTransfer.files.length) { upload(box, itemId, k[0], e.dataTransfer.files); }
      });
      box.appendChild(zone);
      box.appendChild(input);
    });
  }

  function upload(box, itemId, kind, files) {
    var fd = new FormData();
    Array.prototype.forEach.call(files, function (f) { fd.append("file", f); });
    run("photo-up-" + (++opId), function () {
      return send("POST", "/api/edit/items/" + itemId + "/photos?kind=" + kind, fd);
    }).then(function () { return refreshPhotos(box, itemId); }, toastErr);
  }

  function refreshPhotos(box, itemId) {
    return api("/api/item/" + itemId).then(function (nd) {
      if (sel && sel.type === "item" && sel.id === itemId && box.isConnected) { renderPhotos(box, nd, itemId); }
    });
  }

  /* ---------------------------------------------------------------- 1-C: 팔레트 연결·그룹·장소 편집창 */
  var PLACE_KIND = { mpp: "MPP", elec_room: "전기실", elec_panel: "전기실 판넬", terminal_box: "단자박스", rio: "RIO" };

  var paletteHooks = {
    run: function (k, fn) { return run(k, fn); },
    post: function (tbl, row) { return post(tbl, row); },
    toastErr: function (e) { toastErr(e); },
    placeNames: function (kind) {
      return storeAll("places").filter(function (p) { return p.kind === kind; })
        .map(function (p) { return p.name; });
    },
    onCreated: function (type, id) {
      return lastSync.then(function () { return selectObject(type, id, true); });
    },
    onPlaced: function (type, id) {
      return lastSync.then(function () { return selectObject(type, id, false); });
    },
    select: function (type, id) { return selectObject(type, id, false); },
    focus: function (type, id) { return focusObject(type, id); }
  };

  function intOrRaw(v) {
    v = String(v).trim();
    return v === "" ? null : /^\d+$/.test(v) ? Number(v) : v;   // 숫자가 아니면 그대로 보내 서버 문구를 본다
  }

  function placeOptions(box, kinds, noneText) {
    var none = el("option", "", noneText || "(없음)");
    none.value = "";
    box.appendChild(none);
    storeAll("places").filter(function (p) { return kinds.indexOf(p.kind) >= 0; }).forEach(function (p) {
      var o = el("option", "", p.display || p.name);
      o.value = String(p.id);
      box.appendChild(o);
    });
  }

  function seqWarn(box, groupId) {
    api("/api/group/" + groupId).then(function (g) {
      box = liveOf(box);
      box.textContent = (g.seq_conflicts || []).map(function (n) { return "순번이 겹칩니다 (#" + n + ")"; }).join(" / ");
    }, function () {});
  }

  function warnBox() {
    var w = el("div", "warn-line");
    w.id = "seq-warn";
    return w;
  }

  /* 펼치는 `만들기` 줄: [입력칸들] [주 버튼] [취소] + 오류 줄 */
  function addRow(p, boxId, errId) {
    var row = el("div", "inline-add");
    row.id = boxId;
    row.setAttribute("data-keep-open", "");
    row.hidden = true;
    var err = el("div", "field-err");
    err.id = errId;
    err.setAttribute("data-keep-text", "");
    p.appendChild(row);
    p.appendChild(err);
    return { row: row, err: err };
  }

  /* 모터: 그룹·순번·전원, 센서: 신호 장소 */
  function renderItemLinks(p, d) {
    var id = d.id;
    var again = function () { return selectObject("item", id, false); };
    if (d.kind === "sensor") {
      var sg = el("select");
      sg.id = "f-signal";
      placeOptions(sg, ["terminal_box", "rio"]);
      sg.value = d.signal_place_id == null ? "" : String(d.signal_place_id);
      fieldLabel(p, "신호 장소", sg);
      bindFieldMsg(sg, "item-signal-" + id, function () {
        return post("items", { id: id, signal_place_id: sg.value === "" ? null : Number(sg.value) });
      });
      return;
    }
    var gs = fieldLabel(p, "그룹", selectBox("f-group", [["", "(없음)"]]
      .concat(storeAll("groups").map(function (g) { return [String(g.id), g.name]; })).concat([["new", "+ 새 그룹"]])));
    var cur = d.group ? String(d.group.id) : "";
    gs.value = cur;
    gs._key = "item-group-" + id;
    var add = addRow(p, "new-group-box", "new-group-err");
    var nn = textInput("f-new-group", "");
    nn.placeholder = "새 그룹 이름";
    var ok = UI.button({ text: "만들기", cls: "primary sm" });
    ok.id = "new-group-ok";
    var cancel = UI.button({ text: "취소", cls: "ghost sm" });
    cancel.addEventListener("click", function () { add.row.hidden = true; gs.value = cur; gs._base = cur; });
    [nn, ok, cancel].forEach(function (x) { add.row.appendChild(x); });
    ok.addEventListener("click", function () {
      add.err.textContent = "";
      var name = nn.value;
      runSynced("new-group-" + (++opId), function () {
        return post("groups", { name: name }).then(function (r) { return post("items", { id: id, group_id: r.id }); });
      }).then(function () {
        settle(["f-group", "f-new-group"], "new-group-box");
        return again();
      }).catch(function (e) { add.err.textContent = errMsg(e); });
    });
    nn.addEventListener("keydown", function (e) { if (e.key === "Enter") { ok.click(); } });
    gs.addEventListener("change", function () {
      add.err.textContent = "";
      if (gs.value === "new") { add.row.hidden = false; focusSoon(nn); return; }
      add.row.hidden = true;
      gs._base = gs.value;
      var row = gs.value === "" ? { id: id, group_id: null, seq: null } : { id: id, group_id: Number(gs.value) };
      var cancelled = false;
      var saving = saveJoin(gs._key, row, function (b) { return post("items", b); })
        .then(function (res) { cancelled = !!(res && res.cancelled); });
      markSaved(gs, saving, true).then(function (okk) {
        var x = liveOf(gs);
        if (okk && !cancelled) { again(); } else { x.value = cur; x._base = cur; }
      });
    });
    if (d.group) {
      var seq = fieldLabel(p, "순번", textInput("f-seq", d.seq));
      var warn = warnBox();
      p.appendChild(warn);
      bindFieldMsg(seq, "item-seq-" + id, function () { return post("items", { id: id, seq: intOrRaw(seq.value) }); },
        function () { seqWarn(warn, d.group.id); });
      seqWarn(warn, d.group.id);
      var eb = UI.button({ text: "그룹 편집", cls: "sm group-edit-btn" });
      eb.addEventListener("click", function () { selectObject("group", d.group.id, false); });
      p.appendChild(eb);
    } else {
      var pw = el("select");
      pw.id = "f-power";
      placeOptions(pw, ["mpp", "elec_panel"]);
      pw.value = d.power_place_id == null ? "" : String(d.power_place_id);
      fieldLabel(p, "전원", pw);
      bindFieldMsg(pw, "item-power-" + id, function () {
        return post("items", { id: id, power_place_id: pw.value === "" ? null : Number(pw.value) });
      });
    }
  }

  function renderGroupPanel(g) {
    renderPanel("group:" + g.id, g, function (p) {
      p.appendChild(panelHead(g.name || "(이름 없음)", "그룹"));
      var name = fieldLabel(p, "그룹 이름", textInput("f-group-name", g.name));
      bindFieldMsg(name, "group-name-" + g.id, function () {
        var v = name.value;
        return post("groups", { id: g.id, name: v }).then(function () { setTitle("group:" + g.id, v); });
      });
      var pw = el("select");
      pw.id = "f-gpower";
      placeOptions(pw, ["mpp", "elec_panel"]);
      pw.value = g.power_place_id == null ? "" : String(g.power_place_id);
      fieldLabel(p, "전원", pw);
      bindFieldMsg(pw, "group-power-" + g.id, function () {
        return post("groups", { id: g.id, power_place_id: pw.value === "" ? null : Number(pw.value) });
      });
      section(p, "그룹 사양 (" + g.name + ")");
      hint(p, "고치면 그룹 모터 전체에 반영됩니다");
      var specBox = el("div", "specs-edit");
      specBox.id = "specs";
      specBox.setAttribute("data-keep", "");
      p.appendChild(specBox);
      renderSpecs(specBox, (g.specs || []).map(function (s) { return { label: s.label, value: s.value }; }), g.id,
        { url: "/api/edit/groups/" + g.id + "/specs", key: "gspecs-" + g.id });
      section(p, "소속 모터 (순번 순)");
      var warn = warnBox();
      p.appendChild(warn);
      var box = el("div");
      box.id = "group-members";
      p.appendChild(box);
      g.members.forEach(function (m) {
        var row = el("div", "member-row");
        var tag = el("button", "member-tag", (m.tag || "(이름 없음)") + (m.placed ? "" : " (도면 위치 없음)"));
        tag.type = "button";
        tag.addEventListener("click", function () { selectObject("item", m.id, false); });
        var inp = el("input", "member-seq");
        inp.type = "text";
        inp.id = "member-seq-" + m.id;
        inp.value = m.seq == null ? "" : m.seq;
        inp.setAttribute("aria-label", (m.tag || "") + " 순번");
        bindFieldMsg(inp, "member-seq-" + m.id, function () { return post("items", { id: m.id, seq: intOrRaw(inp.value) }); },
          function () { seqWarn(warn, g.id); });
        row.appendChild(tag);
        row.appendChild(inp);
        box.appendChild(row);
      });
      seqWarn(warn, g.id);
    });
  }

  function renderPlacePanel(d, focus) {
    var id = d.id;
    renderPanel("place:" + id, d, function (p) {
      p.appendChild(panelHead(d.display || d.name || "(이름 없음)", PLACE_KIND[d.kind] || d.kind));
      var name = fieldLabel(p, "이름", textInput("f-name", d.name));
      bindFieldMsg(name, "place-name-" + id, function () {
        var v = name.value;
        return post("places", { id: id, name: v }).then(function () { return MapStore.sync().catch(noop); }).then(function () {
          var pp = storeGet("places", id);
          setTitle("place:" + id, (pp && pp.display) || v);
        });
      });
      if (d.kind === "elec_panel") {
        var num = fieldLabel(p, "번호", textInput("f-number", d.number));
        bindFieldMsg(num, "place-number-" + id, function () { return post("places", { id: id, number: num.value }); });
        var room = storeGet("places", d.room_id);
        hint(p, "전기실: " + (room ? room.name : "-"));
      }
      var note = fieldLabel(p, "비고", textArea("f-note", d.note, 2));
      bindFieldMsg(note, "place-note-" + id, function () { return post("places", { id: id, note: note.value }); });
      var parentKind = d.kind === "mpp" ? "elec_panel" : d.kind === "terminal_box" ? "rio" : null;
      if (parentKind) {
        var par = el("select");
        par.id = "f-parent";
        placeOptions(par, [parentKind]);
        par.value = d.parent_id == null ? "" : String(d.parent_id);
        fieldLabel(p, "상위", par);
        bindFieldMsg(par, "place-parent-" + id, function () {
          return post("places", { id: id, parent_id: par.value === "" ? null : Number(par.value) });
        }, function (ok, x) { if (!ok) { x.value = d.parent_id == null ? "" : String(d.parent_id); x._base = x.value; } });
      }
      if (d.kind !== "elec_panel" && (d.x == null || d.y == null)) {
        hint(p, "(도면 위치 없음) — 왼쪽 `배치 안 된 항목`에서 도면으로 끌어다 놓으세요");
      }
      var u = d.usage || {};
      hint(p, "사용: 모터 " + (u.motors || 0) + " · 그룹 " + (u.groups || 0) + " · 센서 " + (u.sensors || 0));
      if (d.kind === "elec_room") { renderPanelList(p, d); }
      var del = UI.button({ text: "장소 지우기", cls: "danger sm place-del" });
      del.addEventListener("click", function () { removeObject("places", id); });
      p.appendChild(del);
    });
    if (focus) { focusSoon($("f-name"), true); }
  }

  function renderPanelList(p, d) {
    section(p, "판넬");
    var ul = el("ul", "panel-list");
    ul.id = "panel-list";
    storeAll("places").filter(function (x) { return x.kind === "elec_panel" && x.room_id === d.id; }).forEach(function (x) {
      var li = el("li");
      var b = el("button", "link", x.display);
      b.type = "button";
      b.addEventListener("click", function () { selectObject("place", x.id, false); });
      li.appendChild(b);
      ul.appendChild(li);
    });
    p.appendChild(ul);
    var open = UI.button({ text: "+ 판넬 추가", cls: "ghost sm panel-add" });
    p.appendChild(open);
    var add = addRow(p, "panel-add-box", "panel-add-err");
    var pn = textInput("f-panel-name", "");
    pn.placeholder = "이름";
    var pnum = textInput("f-panel-number", "");
    pnum.placeholder = "번호";
    pnum.className = "num";
    var ok = UI.button({ text: "추가", cls: "primary sm" });
    ok.id = "panel-add-ok";
    [pn, pnum, ok].forEach(function (x) { add.row.appendChild(x); });
    open.addEventListener("click", function () { add.row.hidden = false; focusSoon(pn); });
    ok.addEventListener("click", function () {
      add.err.textContent = "";
      var r = { kind: "elec_panel", name: pn.value, number: pnum.value, room_id: d.id };
      runSynced("new-panel-" + (++opId), function () { return post("places", r); })
        .then(function () {
          settle(["f-panel-name", "f-panel-number"], "panel-add-box");
          return selectObject("place", d.id, false);
        })
        .catch(function (e) { add.err.textContent = errMsg(e); });
    });
    [pn, pnum].forEach(function (i) { i.addEventListener("keydown", function (e) { if (e.key === "Enter") { ok.click(); } }); });
  }

  /* ---------------------------------------------------------------- 되돌리기·도면 바꾸기 */
  function undo() {
    run("undo-" + (++opId), function () { return send("POST", "/api/edit/undo"); }).then(function (rec) {
      var was = sel;
      var msg = rec && rec.undone === null ? "되돌릴 내용이 없습니다" : "되돌렸습니다";
      return lastSync.then(function () {
        if (!was) { return; }
        if (storeGet(STORE_TYPE[TABLE_OF[was.type]], was.id)) { return selectObject(was.type, was.id, false); }
        clearSelection();
      }).then(function () { toast(msg); });       // 편집창이 되돌린 값을 보인 뒤에 알린다
    }).catch(toastErr);
  }

  function newTileLayer() {
    if (tileLayer) { map.removeLayer(tileLayer); }
    var dr = map._drawing;
    tileLayer = L.tileLayer(tileUrl(dr), {
      minZoom: 0, maxZoom: dr.max_zoom + 1, maxNativeZoom: dr.max_zoom,
      bounds: L.latLngBounds(toLatLng(map, 0, dr.height), toLatLng(map, dr.width, 0)), noWrap: true
    }).addTo(map);
    tileLayer.bringToBack();
  }

  /* 도면 바꾸기 창: 서버 PC 도면넣기 폴더 또는 이 PC 파일 → 미리 보기 → 적용 */
  var drwSeq = 0;
  var drwToken = null;

  function drwErr(t) { $("drw-err").textContent = t || ""; }

  function drwStep(check) {
    $("drw-pick").hidden = check;
    $("drw-check").hidden = !check;
    $("drw-apply").hidden = !check;
    $("drw-back").hidden = !check;
  }

  function openDrawingWin() {
    if (uploading) { return; }
    drwToken = null;
    drwErr("");
    drwStep(false);
    drwDlg.open();
    refreshInbox();
  }

  /* 도면 바꾸기 창은 UI.dialog 로 여닫는다(Esc 는 맨 위 창 하나만 닫는다) */
  function closeDrawingWin() { if (drwDlg) { drwDlg.close(); } }

  function onDrawingWinClose() {
    drwSeq++;
    drwToken = null;
    $("drw-img").removeAttribute("src");
    $("drawing-file").value = "";
    drwErr("");
  }

  function refreshInbox() {
    var my = ++drwSeq;
    var list = $("drw-list");
    list.textContent = "";
    var wait = document.createElement("div");
    wait.className = "empty";
    wait.textContent = "불러오는 중…";
    list.appendChild(wait);
    return send("GET", "/api/edit/drawing/inbox").then(function (r) {
      if (my !== drwSeq || $("drw-win").hidden) { return; }
      $("drw-folder").textContent = r.folder;
      list.textContent = "";
      if (!r.files.length) {
        var e = document.createElement("div");
        e.className = "empty";
        e.textContent = "도면넣기 폴더에 PDF·그림 파일이 없습니다";
        list.appendChild(e);
        return;
      }
      r.files.forEach(function (f) {
        var b = document.createElement("button");
        b.type = "button";
        var n = document.createElement("span");
        n.textContent = f.name;
        var m = document.createElement("span");
        m.className = "meta";
        m.textContent = f.mtime + " · " + (f.size / 1048576).toFixed(1) + " MB";
        b.appendChild(n);
        b.appendChild(m);
        b.addEventListener("click", function () {
          previewDrawing(send("POST", "/api/edit/drawing/preview", { name: f.name }));
        });
        list.appendChild(b);
      });
    }, function (e) {
      if (my !== drwSeq) { return; }
      list.textContent = "";
      drwErr(errMsg(e));
    });
  }

  function previewDrawing(req) {
    var my = ++drwSeq;
    drwErr("미리 보기를 만드는 중…");
    req.then(function (r) {
      if (my !== drwSeq || $("drw-win").hidden) { return; }
      drwErr("");
      drwToken = r.token;
      $("drw-name").textContent = r.name + " (" + r.width_pt + "×" + r.height_pt + (r.kind === "pdf" ? " pt)" : " px)");
      var w = $("drw-warn");
      w.textContent = "";
      r.warn.forEach(function (t) {
        var d = document.createElement("div");
        d.textContent = t;
        w.appendChild(d);
      });
      $("drw-img").src = r.image;
      drwStep(true);
    }, function (e) {
      if (my !== drwSeq) { return; }
      drwErr(errMsg(e));
    });
  }

  function previewLocal(file) {
    var fd = new FormData();
    fd.append("file", file);
    previewDrawing(send("POST", "/api/edit/drawing/preview", fd));
  }

  function applyChosen() {
    if (!drwToken) { return; }
    var t = drwToken;
    closeDrawingWin();
    applyDrawing(t);
  }

  /* 상단 도면 칩: 처리 중(끝나면 사라짐) · 도면 밖 N개(주황) · 처리 실패(빨강) — 뒤 둘은 저절로 안 사라지고, 누르면 정보 상자가 열린다 */
  function setDrawingChip(kind, text) {
    var c = $("drawing-chip");
    if (!kind) { c.textContent = ""; c.className = "chip"; return; }
    UI.chip(c, { kind: kind, text: text });
  }

  function applyDrawing(token) {
    var info = $("drawing-info");
    var btn = $("btn-drawing");
    info.textContent = "처리 중 (수 분 걸릴 수 있음)";
    setDrawingChip("busy", "도면 처리 중…");
    btn.disabled = true;
    var done;
    uploading = new Promise(function (r) { done = r; });
    send("POST", "/api/edit/drawing/apply", { token: token }).then(function (res) {
      var text = "도면 " + res.width + "×" + res.height + " px, 조각 " + res.tile_count +
        "개, " + res.seconds + "초 · 도면 밖 " + res.out_of_bounds + "개";
      return MapStore.sync().catch(noop).then(function () {
        var dr = MapStore.drawing;
        if (!enabled || !dr) { return; }
        if (!map) {
          $("no-drawing").hidden = true;
          map = createMap($("map"), dr);
          MapSession.adoptMap(map);
          attach();
          setMode("select");
        } else {
          detachLayers();                         // 지도 층은 도면 크기(최대 확대 단계)에 묶여 있어 새로 만든다
          map._drawing = dr;
          map.setMaxZoom(dr.max_zoom + 1);
          newTileLayer();
          map.fitBounds(drawingBounds(map));
          attachLayers();
          setMode(mode);
        }
        $("site-url").textContent = "현장 주소: " + (MapStore.serverUrl || "-");
      }).then(function () {
        if (!enabled) { return; }
        if (res.out_of_bounds > 0) {
          setDrawingChip("warn", "도면 밖 " + res.out_of_bounds + "개");
          text += " — 경고: 도면 밖으로 나간 점이 " + res.out_of_bounds + "개 있습니다. 위치를 확인하세요.";
        } else {
          setDrawingChip(null);
        }
        info.textContent = text;
      });
    }).catch(function (e) {
      setDrawingChip("danger", "도면 처리 실패");
      info.textContent = "도면 처리 실패: " + errMsg(e);
    }).then(function () {
      btn.disabled = false;
      $("drawing-file").value = "";
      uploading = null;
      done();
    });
  }

  /* ---------------------------------------------------------------- 켜기·끄기 */
  function setBodyMode(m) {
    var cl = document.body.classList;
    TOOLS.forEach(function (t) { cl.remove("m-" + t[0]); });
    cl.remove("drawing");
    if (m) {
      cl.add("m-" + m);
      if (DRAW_MODES[m]) { cl.add("drawing"); }
    }
  }

  function onKey(e) {
    if (!enabled || e.key !== "Escape") { return; }
    if (MapPalette.closeLists()) { return; }
    var a = document.activeElement;
    var typing = a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT");
    if (DRAW_MODES[mode]) { cancelDrawing(); return; }
    if (typing) { a.blur(); return; }
    if (mode === "select") { clearSelection(); }
  }

  function onDblClick() { if (polyMode()) { finishPoly(); } }

  /* ---------------------------------------------------------------- PC 이름 관리 */
  var pcSeq = 0;
  var pcDlg = null, drwDlg = null;

  function pcErr(text) { $("pcn-err").textContent = text || ""; }

  function closePcNames() { if (pcDlg) { pcDlg.close(); } }

  function onPcNamesClose() { pcSeq++; pcErr(""); }

  function pcChanged() {
    return refreshPcNames().then(function () { MapSession.refresh(); });
  }

  function pcFail(e) { pcErr(errMsg(e)); return refreshPcNames(); }

  function refreshPcNames() {
    var my = ++pcSeq;
    return send("GET", "/api/edit/pc_names").then(function (r) {
      if (my !== pcSeq || $("pc-names").hidden) { return; }
      var tb = $("pcn-rows");
      tb.textContent = "";
      r.names.forEach(function (n) {
        var tr = el("tr");
        tr.appendChild(el("td", "", n.ip));
        var td = el("td");
        var inp = el("input");
        inp.type = "text";
        inp.value = n.name;
        inp.setAttribute("aria-label", n.ip + " 이름");
        inp.addEventListener("change", function () {
          pcErr("");
          send("POST", "/api/edit/pc_names", { ip: n.ip, name: inp.value }).then(pcChanged, pcFail);
        });
        inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { inp.blur(); } });
        td.appendChild(inp);
        tr.appendChild(td);
        var td2 = el("td");
        td2.appendChild(button("삭제", "pcn-del", function () {
          pcErr("");
          send("DELETE", "/api/edit/pc_names/" + encodeURIComponent(n.ip)).then(pcChanged, pcFail);
        }));
        tr.appendChild(td2);
        tb.appendChild(tr);
      });
      var rc = $("pcn-recent");
      rc.textContent = "";
      r.recent.forEach(function (ip) {
        rc.appendChild(button(ip, "pcn-ip", function () {
          $("pcn-ip").value = ip;
          $("pcn-name").focus();
        }));
      });
      $("pcn-recent-empty").hidden = r.recent.length > 0;
    }).catch(function (e) { pcErr(errMsg(e)); });
  }

  function openPcNames() {
    pcErr("");
    $("pcn-ip").value = "";
    $("pcn-name").value = "";
    pcDlg.open();
    refreshPcNames();
    $("pcn-ip").focus();
  }

  function addPcName() {
    pcErr("");
    send("POST", "/api/edit/pc_names", { ip: $("pcn-ip").value.trim(), name: $("pcn-name").value }).then(function () {
      $("pcn-ip").value = "";
      $("pcn-name").value = "";
      return pcChanged();
    }, function (e) { pcErr(errMsg(e)); });
  }
  /* 맨 위 줄·도구 막대 단추는 한 번만 연결한다 */
  function wire() {
    wired = true;
    pcDlg = UI.dialog($("pc-names"), { onClose: onPcNamesClose });
    drwDlg = UI.dialog($("drw-win"), { onClose: onDrawingWinClose });
    document.addEventListener("keydown", onKey);
    ["dragover", "drop"].forEach(function (n) {  // 칸 밖에 놓아도 페이지가 바뀌지 않게
      document.addEventListener(n, function (e) { e.preventDefault(); });
    });
    $("btn-pcnames").addEventListener("click", function () { if (enabled) { openPcNames(); } });
    $("pcn-add").addEventListener("click", addPcName);
    $("pcn-close").addEventListener("click", closePcNames);
    ["pcn-ip", "pcn-name"].forEach(function (id) {
      $(id).addEventListener("keydown", function (e) { if (e.key === "Enter") { addPcName(); } });
    });
    $("btn-undo").addEventListener("click", function () { if (enabled) { undo(); } });
    $("btn-drawing").addEventListener("click", function () { if (enabled) { openDrawingWin(); } });
    $("drw-local").addEventListener("click", function () { if (enabled) { $("drawing-file").click(); } });
    $("drw-blank").addEventListener("click", function () {
      if (enabled) { previewDrawing(send("POST", "/api/edit/drawing/blank-preview")); }
    });
    $("drawing-file").addEventListener("change", function (e) {
      if (enabled && e.target.files.length) { previewLocal(e.target.files[0]); }
    });
    $("drw-refresh").addEventListener("click", function () { if (enabled) { drwErr(""); refreshInbox(); } });
    $("drw-apply").addEventListener("click", function () { if (enabled) { applyChosen(); } });
    $("drw-back").addEventListener("click", function () {
      drwToken = null; drwErr(""); drwStep(false); $("drawing-file").value = ""; refreshInbox();
    });
    $("drw-close").addEventListener("click", closeDrawingWin);
    panel().addEventListener("compositionstart", onCompositionStart);
    panel().addEventListener("compositionend", onCompositionEnd);
    panel().addEventListener("focusout", onPanelFocusOut);
    $("save-state").addEventListener("click", function () {
      if (enabled && Object.keys(failed).length) { retryFailed(); }
    });
  }

  /* 지도 층(모터·센서·장소 캔버스, 구역·창고·통로)을 만들고 저장소를 듣는다(층보다 늦게 들어야 층이 고친 뒤에 고른 모양을 입힌다) */
  function attachLayers() {
    layer = MapLayer.create(map, { editable: true });
    layer.setEditable(mode === "select");
    layer.on("dragend", onItemDragEnd);
    shapes = MapShapes.create(map, { editable: true });
    MapStore.on("change", onStoreChange);
    MapStore.on("reset", onStoreReset);
    MapStore.on("drawing", onStoreReset);
  }

  function detachLayers() {
    MapStore.off("change", onStoreChange);
    MapStore.off("reset", onStoreReset);
    MapStore.off("drawing", onStoreReset);
    handleGroup.clearLayers();
    endShapeDrag();
    if (layer) { layer.destroy(); layer = null; }
    if (shapes) { shapes.destroy(); shapes = null; }
  }

  /* 편집 층·지도 이벤트를 지도에 붙인다 */
  function attach() {
    attached = true;
    map.eachLayer(function (l) { if (l instanceof L.TileLayer) { tileLayer = l; } });
    attachLayers();
    [handleGroup, previewGroup].forEach(function (g) { g.addTo(map); });
    MapPalette.attach(map, paletteHooks);
    map.on("click", onMapClick);
    map.on("dblclick", onDblClick);
    map.on("mousedown", onMouseDown);
    map.on("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    map.getContainer().addEventListener("mousedown", onDownCapture, true);
    map.invalidateSize({ pan: false });
    window.__edit = {
      map: map,
      shapes: function () { return shapes; },
      mode: function () { return mode; },
      xyToPage: function (x, y) {
        var p = map.latLngToContainerPoint(toLatLng(map, x, y));
        var r = map.getContainer().getBoundingClientRect();
        return [r.left + p.x, r.top + p.y];
      },
      items: function () {
        return storeAll("items").filter(placedXY).map(function (it) {
          return { id: it.id, kind: it.kind, tag: it.tag, x: it.x, y: it.y, area_id: it.area_id };
        });
      }
    };
  }

  /* 편집창 글자를 한가할 때 한 번 배치해 둔다: 첫 고르기 때 한글 글꼴 조각·글자 모양 계산이 처음으로 몰려
     편집창 첫 배치가 수십 ms 멈추던 것을 미리 치른다. 보이지 않는 상자를 같은 편집창 안에 넣고 바로 뺀다(id 없음). */
  var WARM_TEXT = ["모터", "센서", "종류", "태그(이름)", "품번", "비고", "사양표", "항목", "값", "사진·명판",
    "예비품 창고", "창고", "창고 안 메모", "소속 구역: ", "같은 품번: ", "구역 미지정", "미지정", "(이름 없음)",
    "전원", "신호", "그룹", "선택 없음", "저장됨"];
  function warmPanelText() {
    var p = panel();
    if (!enabled || !p || p.hidden) { return; }
    var box = el("div");
    box.setAttribute("aria-hidden", "true");
    box.style.cssText = "position:absolute;left:0;top:0;width:100%;visibility:hidden;pointer-events:none";
    var head = el("div", "head"), tx = el("div", "head-text");
    tx.appendChild(el("span", "kind", "모터"));
    tx.appendChild(el("h1", "", "X-0000 모터"));
    head.appendChild(tx);
    box.appendChild(head);
    WARM_TEXT.forEach(function (t, i) {
      if (i % 5 === 4) { box.appendChild(el("h2", "sec", t)); return; }
      var f = el("div", "field");
      f.appendChild(el("label", "", t));
      var inp = el(i % 3 ? "input" : "select");
      if (inp.tagName === "SELECT") { inp.appendChild(el("option", "", t)); } else { inp.value = t; }
      f.appendChild(inp);
      box.appendChild(f);
    });
    p.appendChild(box);
    void box.offsetHeight;
    box.remove();
  }

  /* attach 로 붙인 것을 모두 걷어낸다(끌던 것은 저장하지 않고 놓는다) */
  function detach() {
    attached = false;
    cancelDrawing();
    MapPalette.detach();
    detachLayers();
    [handleGroup, previewGroup].forEach(function (g) {
      g.clearLayers();
      map.removeLayer(g);
    });
    map.off("click", onMapClick);
    map.off("dblclick", onDblClick);
    map.off("mousedown", onMouseDown);
    map.off("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    map.getContainer().removeEventListener("mousedown", onDownCapture, true);
    map.dragging.enable();
    delete window.__edit;
  }

  function focusObject(type, id) {
    if (!enabled) { return Promise.resolve(); }
    var xy = null, placed = true;
    if (type === "item") {
      var it = storeGet("items", id);
      if (placedXY(it)) { xy = [it.x, it.y]; } else { placed = false; }
    } else if (type === "place") {
      var pl = storeGet("places", id);
      if (pl && pl.kind === "elec_panel") { pl = storeGet("places", pl.room_id); }
      if (placedXY(pl)) { xy = [pl.x, pl.y]; } else { placed = false; }
    }
    if (!placed) { MapPalette.highlight(type + ":" + id); return Promise.resolve(); }
    if (xy && map) { map.panTo(ll(xy[0], xy[1])); }
    return selectObject(type, id, false);
  }

  function enable(m) {
    if (enabled) { return Promise.resolve(); }
    enabled = true;
    if (!wired) { wire(); }
    map = m || null;
    sel = null;
    mode = "select";
    failed = {};
    updState();
    setUndo(false);
    var p = panel();
    p.hidden = false;
    showEmptyPanel();
    $("drawing-info").textContent = "";
    setDrawingChip(null);
    document.body.classList.add("editor");
    refreshUndo();
    /* 지도 층은 다음 화면 갱신 뒤에 붙인다: 편집 화면 배치(레이아웃)와 층 만들기가 한 덩어리로 멈추지 않게 */
    var gen = ++enableGen;
    var ready = !map ? Promise.resolve() : new Promise(function (res) {
      requestAnimationFrame(function () { setTimeout(res, 0); });
    }).then(function () {
      if (gen !== enableGen || !enabled) { return; }
      attach();
      map.fitBounds(drawingBounds(map));  // 1부 편집 화면처럼 도면 전체가 보이게 시작
      setMode("select");
      (window.requestIdleCallback || setTimeout)(function () { if (gen === enableGen) { warmPanelText(); } }, { timeout: 2000 });
    });
    return ready.then(function () { return MapStore.sync(); }).then(function () {
      if (!enabled) { return; }
      $("site-url").textContent = "현장 주소: " + (MapStore.serverUrl || "-");
      if (!MapStore.drawing || !map) {
        $("no-drawing").textContent = NO_DRAWING_EDIT;
        $("no-drawing").hidden = false;
      }
    }, function (e) {
      if (enabled) { toast("불러오지 못했습니다: " + errMsg(e), true); }
    });
  }

  /* 저장 못 한 칸이 있으면 정보창을 남겨 값을 복사할 수 있게 한다 */
  function keepOrphanPanel() {
    var old = $("orphan-panel");
    if (old) { old.remove(); }
    var p = el("aside");
    p.id = "orphan-panel";
    while (panel().firstChild) { p.appendChild(panel().firstChild); }  // 입력값을 그대로 옮긴다
    document.body.appendChild(p);
    Array.prototype.forEach.call(p.querySelectorAll("input, textarea, select"), function (x) {
      if (x.tagName === "SELECT" || x.type === "file" || x.type === "color") { x.disabled = true; }
      else { x.readOnly = true; }
    });
    Array.prototype.forEach.call(p.querySelectorAll("button, .dropzone"), function (x) {
      if (x.tagName === "BUTTON") { x.disabled = true; } else { x.style.display = "none"; }
    });
    var note = el("div", "orphan-note", LOST + " — 빨간 칸의 값을 복사해 두세요");
    note.appendChild(button("닫기", "orphan-close", function () {
      p.remove();
      document.dispatchEvent(new CustomEvent("orphan-closed"));
    }));
    p.insertBefore(note, p.firstChild);
  }

  function disable() {
    if (!enabled) { return; }
    if (window.MapTable) { MapTable.close(); }
    enabled = false;
    enableGen++;
    selSeq++; undoSeq++;
    closePcNames();
    closeDrawingWin();
    if (attached) { detach(); }
    sel = null;
    mode = "select";
    setBodyMode(null);
    showKeyHint(null);
    document.body.classList.remove("editor");
    if (Object.keys(failed).length) {
      keepOrphanPanel();
      /* 저장 못 한 것은 저장소에 미리 넣어 두었을 수 있다(옮기기 등). 버리면서 서버 상태로 바로 되돌린다 */
      MapStore.reload().catch(noop);
    }
    panel().hidden = true;
    panel().textContent = "";
    shownKey = null;
    shown = null;
    composing = null;
    deferredRender = null;
    failed = {};
    $("no-drawing").textContent = "도면이 아직 없습니다";
    $("no-drawing").hidden = !!map;
    if (map) { map.invalidateSize({ pan: false }); }
  }

  buildTools();

  window.MapEditor = {
    enable: enable, disable: disable, flush: flush,
    /* 목록 편집 표(table.js)가 같은 저장 줄·새로고침·선택을 쓰도록 내어 준다 */
    ui: {
      run: function (k, fn) { return run(k, fn); },
      /* 그룹에 넣는 저장(409 면 확인창). [취소]면 {cancelled: true} */
      saveJoin: function (k, body) { return saveJoin(k, body, function (b) { return send("POST", "/api/edit/items", b); }); },
      send: send,
      /* 서버가 답하며 거절한 저장(e.status 있음, 권한 상실 아님)은 다시 해도 소용없고 표에서 칸 옆에 알리므로 `저장 실패` 상태로 남기지 않는다 */
      clearFail: function (k, e) { if (e && !e.lost && e.status) { delete failed[k]; updState(); } },
      toastErr: function (e) { toastErr(e); },
      errMsg: errMsg,
      /* 바뀐 것만 받아 지도·목록에 반영한다(전체 다시 그리기 없음) */
      reload: function () { return MapStore.sync(); },
      /* 도면에서 선택하고 그 자리로 옮긴다(배치 안 됐으면 `배치 안 된 항목` 목록을 강조) */
      focusObject: function (type, id) { return focusObject(type, id); }
    },
    hasOrphan: function () { return !!$("orphan-panel"); }
  };
})();
