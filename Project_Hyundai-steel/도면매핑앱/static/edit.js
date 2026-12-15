/* 편집 모드: 구역·모터·센서·창고·통로를 찍고, 오른쪽 입력칸에서 값을 채운다.
   window.MapEditor.enable(map) 로 보기 화면과 같은 지도 위에 켜고, disable() 로 모두 걷어낸다.
   편집 요청은 모두 MapSession.editFetch 로 보낸다(쿠키 + 이 창의 탭 키). */
(function () {
  "use strict";

  var LOST = "저장되지 않았습니다 — 편집 권한이 넘어갔습니다";
  var NO_DRAWING_EDIT = "도면이 아직 없습니다 — [도면 바꾸기]로 PDF를 올려 주세요";

  var COLORS = ["#d84315", "#1565c0", "#2e7d32", "#6a1b9a", "#ef6c00", "#00838f"];
  var SNAP_PX = 15;
  var MIN_RECT_PX = 8;
  var HINTS = {
    select: "점·창고·통로 점은 끌어서 옮깁니다. 구역을 고르면 꼭짓점이 보입니다.",
    "line-rect": "끌어서 사각형 라인을 그립니다.",
    "line-poly": "클릭으로 점을 찍고 두 번 클릭하면 라인이 끝납니다. Esc = 취소",
    "eq-rect": "끌어서 사각형 설비를 그립니다.",
    "eq-poly": "클릭으로 점을 찍고 두 번 클릭하면 설비가 끝납니다. Esc = 취소",
    motor: "도면을 클릭해 모터를 찍습니다.",
    sensor: "도면을 클릭해 센서를 찍습니다.",
    warehouse: "도면을 클릭해 창고를 찍습니다.",
    walk: "클릭으로 점을 찍고 이어 클릭하면 선이 됩니다. Esc = 끝내기",
    delete: "누르면 바로 지웁니다. [되돌리기]로 살릴 수 있습니다."
  };
  var DRAW_MODES = { "line-rect": 1, "line-poly": 1, "eq-rect": 1, "eq-poly": 1, motor: 1, sensor: 1, warehouse: 1, walk: 1 };

  var $ = function (id) { return document.getElementById(id); };

  function shapeOf(m) { return /-rect$/.test(m) ? "rect" : /-poly$/.test(m) ? "poly" : ""; }
  function modeKind() { return /^eq-/.test(mode) ? "equipment" : "line"; }
  function isEq(a) { return !!a && a.kind === "equipment"; }
  function baseWeight(a) { return isEq(a) ? 1.5 : 3; }

  var map = null;
  var enabled = false;
  var wired = false;
  var tileLayer = null;
  var data = null;
  var items = [];                 // [{id, kind, tag, x, y, area_id}]
  var mode = "select";
  var sel = null;                 // {type: "area"|"item"|"warehouse", id}

  var areaLayers = {}, whMarkers = {}, nodeMarkers = {}, edgeLines = {}, itemMarkers = {};
  var mapGroup = L.layerGroup();  // 구역·창고·통로
  var itemGroup = L.layerGroup();
  var handleGroup = L.layerGroup();
  var previewGroup = L.layerGroup();

  var polyPts = [];               // 다각형 그리는 중인 점 [[x, y], ...]
  var polyRubber = null;
  var rectStart = null, rectLast = null, rectLayer = null;
  var walkPrev = null, walkEpoch = 0, walkRubber = null;
  var itemSeq = 0, selSeq = 0, opId = 0;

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

  function updState() {
    var s = $("save-state");
    var keys = Object.keys(failed);
    if (pending > 0) {
      s.textContent = "저장 중…";
      s.className = "busy";
    } else if (keys.length) {
      s.textContent = "저장 실패 — 다시 시도";
      s.className = "fail";
    } else {
      s.textContent = "저장됨";
      s.className = "ok";
    }
  }

  /* 저장 요청을 하나씩 차례로 보낸다. fn 은 실행 시점의 값을 읽는다. 실패하면 던진다. */
  function run(key, fn) {
    pending++;
    updState();
    var p = chain.then(fn);
    chain = p.then(function () {}, function () {});
    return p.then(function (res) {
      pending--;
      delete failed[key];
      updState();
      refreshUndo();
      refreshLastUpdated();
      return res;
    }, function (e) {
      pending--;
      failed[key] = fn;
      updState();
      throw e;
    });
  }

  function retryFailed() {
    Object.keys(failed).forEach(function (k) {
      var fn = failed[k];
      run(k, fn).then(function () { return reloadAll(); }, function () {});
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
    b.textContent = can ? "되돌리기" : "되돌릴 작업 없음";
  }

  function refreshUndo() {
    if (!enabled) { return; }
    var my = ++undoSeq;
    send("GET", "/api/edit/undo_state").then(function (r) {
      if (my === undoSeq && enabled) { setUndo(!!(r && r.can_undo)); }
    }, function () {});
  }

  function post(tbl, row) { return send("POST", "/api/edit/" + tbl, row); }

  /* 입력칸 하나 저장. 실패하면 값은 그대로 두고 빨갛게 표시한다. */
  function saveField(input, key, fn) {
    return run(key, fn).then(function (res) {
      input.classList.remove("bad");
      input.title = "";
      fieldNote(input, "");
      return res;
    }, function (e) {
      input.classList.add("bad");
      input.title = errMsg(e);
      fieldNote(input, e && e.lost ? LOST : "");
    });
  }

  function bindField(input, key, fn) {
    input.addEventListener("change", function () { saveField(input, key, fn); });
    if (input.tagName === "INPUT" && input.type === "text") {
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { input.blur(); }
      });
    }
  }

  /* ---------------------------------------------------------------- 불러오기 */
  function loadMap() {
    if (!enabled) { return Promise.resolve(); }
    return api("/api/map").then(function (d) {
      if (!enabled) { return; }
      data = d;
      $("site-url").textContent = "현장 주소: " + (d.server_url || "-");
      if (map) { renderMapObjects(); }
      updateAreaParent();
    });
  }

  function loadItems() {
    if (!enabled || !data) { return Promise.resolve(); }
    var seq = ++itemSeq;
    var ids = data.areas.map(function (a) { return a.id; });
    var reqs = ids.map(function (id) {
      return api("/api/area/" + id + "/items").then(function (list) {
        list.forEach(function (it) { it.area_id = id; });
        return list;
      });
    });
    reqs.push(api("/api/unassigned"));
    return Promise.all(reqs).then(function (lists) {
      if (seq !== itemSeq) { return; }
      items = [].concat.apply([], lists);
      renderItems();
      renderUnassigned();
    });
  }

  function reloadAll() {
    return loadMap().then(loadItems);
  }

  /* ---------------------------------------------------------------- 그리기: 구역·창고·통로 */
  function areaName(a) { return a.name || "(이름 없음)"; }

  function nameEl(text) { return el("span", "", text || "(이름 없음)"); }

  function renderMapObjects() {
    mapGroup.clearLayers();
    handleGroup.clearLayers();
    areaLayers = {}; whMarkers = {}; nodeMarkers = {}; edgeLines = {};
    data.areas.filter(function (a) { return !isEq(a); }).forEach(addAreaLayer);
    data.areas.filter(isEq).forEach(addAreaLayer);   // 설비를 위에 그려 눌러 고를 수 있게
    data.walk.edges.forEach(addEdgeLayer);
    data.warehouses.forEach(addWarehouseLayer);
    data.walk.nodes.forEach(addNodeLayer);
    if (sel && sel.type === "area" && areaLayers[sel.id]) { showHandles(sel.id); }
    applyDraggable();
  }

  function addAreaLayer(a) {
    if (!a.points || a.points.length < 3) { return; }
    var color = a.color || "#888888";
    var poly = L.polygon(a.points.map(function (p) { return ll(p[0], p[1]); }), {
      color: color, weight: sel && sel.type === "area" && sel.id === a.id ? baseWeight(a) + 2 : baseWeight(a),
      fillColor: color, fillOpacity: 0.15
    });
    poly.bindTooltip(nameEl(a.name), { permanent: true, direction: "center", className: "area-label" });
    poly.on("click", function (e) {
      L.DomEvent.stopPropagation(e);
      onObject("area", a.id);
    });
    poly.addTo(mapGroup);
    areaLayers[a.id] = poly;
  }

  function addEdgeLayer(ed) {
    var a = findNode(ed.a), b = findNode(ed.b);
    if (!a || !b) { return; }
    var line = L.polyline([ll(a.x, a.y), ll(b.x, b.y)], { color: "#ef6c00", weight: 4, opacity: 0.9 });
    line._edge = ed;
    line.on("click", function (e) {
      L.DomEvent.stopPropagation(e);
      if (mode === "delete") { removeObject("walk_edges", ed.id); }
    });
    line.addTo(mapGroup);
    edgeLines[ed.id] = line;
  }

  function findNode(id) {
    return data.walk.nodes.filter(function (n) { return n.id === id; })[0];
  }

  function iconDiv(cls, size) {
    return L.divIcon({ className: cls, iconSize: [size, size] });
  }

  function addWarehouseLayer(w) {
    var m = L.marker(ll(w.x, w.y), {
      icon: L.divIcon({ className: "ed-wh" + (sel && sel.type === "warehouse" && sel.id === w.id ? " sel" : ""),
        iconSize: [30, 30], html: "▣" }),
      draggable: false
    });
    m.bindTooltip(nameEl(w.name), { permanent: true, direction: "right", offset: [12, 0] });
    m.on("click", function () { onObject("warehouse", w.id); });
    m.on("dragend", function () {
      if (!enabled) { return; }
      var xy = toXY(map, m.getLatLng());
      run("wh-pos-" + w.id, function () { return post("warehouses", { id: w.id, x: xy[0], y: xy[1] }); })
        .then(loadMap, toastErr);
    });
    m.addTo(mapGroup);
    whMarkers[w.id] = m;
  }

  function addNodeLayer(n) {
    var m = L.marker(ll(n.x, n.y), { icon: iconDiv("ed-node", 12), draggable: false });
    m.on("click", function () {
      if (mode === "delete") { removeObject("walk_nodes", n.id); }
    });
    m.on("drag", function () {
      var p = m.getLatLng();
      data.walk.edges.forEach(function (ed) {
        var line = edgeLines[ed.id];
        if (!line) { return; }
        if (ed.a === n.id) { line.setLatLngs([p, line.getLatLngs()[1]]); }
        if (ed.b === n.id) { line.setLatLngs([line.getLatLngs()[0], p]); }
      });
    });
    m.on("dragend", function () {
      if (!enabled) { return; }
      var xy = toXY(map, m.getLatLng());
      run("node-pos-" + n.id, function () { return post("walk_nodes", { id: n.id, x: xy[0], y: xy[1] }); })
        .then(loadMap, toastErr);
    });
    m.addTo(mapGroup);
    nodeMarkers[n.id] = m;
  }

  /* 이동·선택일 때만 끌 수 있다 */
  function applyDraggable() {
    var on = mode === "select";
    [whMarkers, nodeMarkers, itemMarkers].forEach(function (g) {
      Object.keys(g).forEach(function (id) {
        if (on) { g[id].dragging.enable(); } else { g[id].dragging.disable(); }
      });
    });
  }

  /* ---------------------------------------------------------------- 그리기: 모터·센서 */
  function itemIcon(it, selected) {
    return L.divIcon({
      className: "ed-item " + (it.kind === "sensor" ? "sensor" : "motor") + (selected ? " sel" : ""),
      iconSize: [16, 16]
    });
  }

  function renderItems() {
    itemGroup.clearLayers();
    itemMarkers = {};
    items.forEach(function (it) {
      var m = L.marker(ll(it.x, it.y), {
        icon: itemIcon(it, sel && sel.type === "item" && sel.id === it.id), draggable: false
      });
      m.bindTooltip(nameEl(it.tag), { direction: "top", offset: [0, -8] });
      m.on("click", function () { onObject("item", it.id); });
      m.on("dragend", function () {
        if (!enabled) { return; }
        var xy = toXY(map, m.getLatLng());
        run("item-pos-" + it.id, function () { return post("items", { id: it.id, x: xy[0], y: xy[1] }); })
          .then(loadItems, toastErr);
      });
      m.addTo(itemGroup);
      itemMarkers[it.id] = m;
    });
    applyDraggable();
  }

  function renderUnassigned() {
    var box = $("unassigned");
    box.textContent = "";
    var list = items.filter(function (it) { return it.area_id == null; });
    box.appendChild(el("h3", "", "구역 미지정 (" + list.length + ")"));
    var ul = el("ul");
    list.forEach(function (it) {
      var li = el("li", "", (it.kind === "sensor" ? "◆ " : "● ") + (it.tag || "(이름 없음)"));
      li.addEventListener("click", function () {
        map.panTo(ll(it.x, it.y));
        selectObject("item", it.id, false);
      });
      ul.appendChild(li);
    });
    box.appendChild(ul);
  }

  function updateItemLocal(id, fields) {
    items.forEach(function (it) {
      if (it.id !== id) { return; }
      Object.keys(fields).forEach(function (k) { it[k] = fields[k]; });
      var m = itemMarkers[id];
      if (m) {
        m.setIcon(itemIcon(it, sel && sel.type === "item" && sel.id === id));
        m.setTooltipContent(nameEl(it.tag));
      }
    });
    renderUnassigned();
  }

  /* ---------------------------------------------------------------- 도구 */
  function setMode(m) {
    cancelDrawing();
    mode = m;
    setBodyMode(m);
    Array.prototype.forEach.call(document.querySelectorAll("button.tool"), function (b) {
      b.setAttribute("aria-pressed", b.getAttribute("data-mode") === m ? "true" : "false");
    });
    $("tool-hint").textContent = HINTS[m] || "";
    if (shapeOf(m) === "rect") { map.dragging.disable(); } else { map.dragging.enable(); }
    clearSelection();
    applyDraggable();
  }

  function cancelDrawing() {
    polyPts = [];
    previewGroup.clearLayers();
    polyRubber = null;
    rectStart = null; rectLast = null; rectLayer = null;
    walkPrev = null;
    walkEpoch++;
    walkRubber = null;
  }

  function onObject(type, id) {
    if (mode === "delete") {
      removeObject(type === "area" ? "areas" : type === "item" ? "items" : "warehouses", id);
    } else if (mode === "select") {
      selectObject(type, id, false);
    }
  }

  function removeObject(tbl, id) {
    run("del-" + (++opId), function () {
      return send("DELETE", "/api/edit/" + tbl + "/" + id);
    }).then(function () {
      var type = tbl === "areas" ? "area" : tbl === "items" ? "item" : tbl === "warehouses" ? "warehouse" : "";
      if (sel && sel.type === type && sel.id === id) { clearSelection(); }
      toast("삭제됨 — 되돌리기 가능");
      return reloadAll();
    }).catch(toastErr);
  }

  function onMapClick(e) {
    var xy = toXY(map, e.latlng);
    if (mode === "select") {
      clearSelection();
    } else if (shapeOf(mode) === "poly") {
      addPolyPoint(e);
    } else if (mode === "motor" || mode === "sensor") {
      placeItem(mode, xy);
    } else if (mode === "warehouse") {
      placeWarehouse(xy);
    } else if (mode === "walk") {
      walkClick(e.latlng, xy);
    }
  }

  function palette() { return COLORS[data.areas.length % COLORS.length]; }

  function createArea(points) {
    var kind = modeKind();
    var row = { name: kind === "equipment" ? "새 설비" : "새 라인", color: palette(), points: points, kind: kind };
    run("new-" + (++opId), function () { return post("areas", row); }).then(function (r) {
      return reloadAll().then(function () { return selectObject("area", r.id, true); });
    }).catch(toastErr);
  }

  /* 다각형 */
  function addPolyPoint(e) {
    var pt = e.containerPoint;
    if (polyPts.length) {
      var last = polyPts[polyPts.length - 1];
      var lp = map.latLngToContainerPoint(ll(last[0], last[1]));
      if (lp.distanceTo(pt) < 4) { return; }  // 두 번 클릭의 두 번째 클릭
    }
    polyPts.push(toXY(map, e.latlng));
    drawPolyPreview(e.latlng);
  }

  function drawPolyPreview(cursor) {
    previewGroup.clearLayers();
    var pts = polyPts.map(function (p) { return ll(p[0], p[1]); });
    if (cursor) { pts.push(cursor); }
    polyRubber = L.polyline(pts, { color: "#e53935", weight: 2, dashArray: "6 4", interactive: false });
    polyRubber.addTo(previewGroup);
    polyPts.forEach(function (p) {
      L.circleMarker(ll(p[0], p[1]), { radius: 4, color: "#e53935", interactive: false }).addTo(previewGroup);
    });
  }

  function finishPoly() {
    if (polyPts.length < 3) { return; }
    var pts = polyPts.slice();
    cancelDrawing();
    createArea(pts);
  }

  /* 모터·센서·창고 찍기 */
  function placeItem(kind, xy) {
    var row = { kind: kind, tag: "", note: "", x: xy[0], y: xy[1] };
    run("new-" + (++opId), function () { return post("items", row); }).then(function (r) {
      return loadItems().then(function () { return selectObject("item", r.id, true); });
    }).catch(toastErr);
  }

  function placeWarehouse(xy) {
    var row = { name: "", note: "", x: xy[0], y: xy[1] };
    run("new-" + (++opId), function () { return post("warehouses", row); }).then(function (r) {
      return loadMap().then(function () { return selectObject("warehouse", r.id, true); });
    }).catch(toastErr);
  }

  /* 통로: 점을 찍고 이어 찍으면 선. 기존 점 15px 안이면 그 점에 연결 */
  function walkClick(latlng, xy) {
    var ep = walkEpoch;
    run("walk-" + (++opId), function () {
      var here = map.latLngToContainerPoint(latlng);
      var near = null, best = SNAP_PX + 1;
      data.walk.nodes.forEach(function (n) {
        var d = map.latLngToContainerPoint(ll(n.x, n.y)).distanceTo(here);
        if (d <= SNAP_PX && d < best) { best = d; near = n; }
      });
      var p = near ? Promise.resolve(near.id)
        : post("walk_nodes", { x: xy[0], y: xy[1] }).then(function (r) { return r.id; });
      return p.then(function (nid) {
        var prev = ep === walkEpoch ? walkPrev : null;
        if (ep === walkEpoch) { walkPrev = nid; }
        var exists = data.walk.edges.some(function (ed) {
          return (ed.a === prev && ed.b === nid) || (ed.a === nid && ed.b === prev);
        });
        if (prev == null || prev === nid || exists) { return loadMap(); }
        return post("walk_edges", { a: prev, b: nid }).then(loadMap);
      });
    }).catch(toastErr);
  }

  /* 사각형: 끌기 */
  function onMouseDown(e) {
    if (shapeOf(mode) !== "rect" || e.originalEvent.button !== 0) { return; }
    rectStart = e.latlng;
    rectLast = e.latlng;
  }

  function onMouseMove(e) {
    if (shapeOf(mode) === "rect" && rectStart) {
      rectLast = e.latlng;
      if (rectLayer) { rectLayer.setBounds(L.latLngBounds(rectStart, rectLast)); }
      else {
        rectLayer = L.rectangle(L.latLngBounds(rectStart, rectLast),
          { color: "#e53935", weight: 2, dashArray: "6 4", interactive: false });
        rectLayer.addTo(previewGroup);
      }
    } else if (shapeOf(mode) === "poly" && polyPts.length) {
      drawPolyPreview(e.latlng);
    } else if (mode === "walk" && walkPrev != null) {
      var n = findNode(walkPrev);
      if (!n) { return; }
      var pts = [ll(n.x, n.y), e.latlng];
      if (walkRubber) { walkRubber.setLatLngs(pts); }
      else {
        walkRubber = L.polyline(pts, { color: "#ef6c00", weight: 2, dashArray: "6 4", interactive: false });
        walkRubber.addTo(previewGroup);
      }
    }
  }

  function onMouseUp() {
    if (shapeOf(mode) !== "rect" || !rectStart) { return; }
    var a = map.latLngToContainerPoint(rectStart), b = map.latLngToContainerPoint(rectLast);
    var s = rectStart, l = rectLast;
    cancelDrawing();
    if (Math.abs(a.x - b.x) < MIN_RECT_PX || Math.abs(a.y - b.y) < MIN_RECT_PX) { return; }
    var p1 = toXY(map, s), p2 = toXY(map, l);
    var x1 = Math.min(p1[0], p2[0]), x2 = Math.max(p1[0], p2[0]);
    var y1 = Math.min(p1[1], p2[1]), y2 = Math.max(p1[1], p2[1]);
    createArea([[x1, y1], [x2, y1], [x2, y2], [x1, y2]]);
  }

  /* ---------------------------------------------------------------- 선택·오른쪽 입력칸 */
  function clearSelection() {
    if (!enabled) { return; }
    var old = sel;
    sel = null;
    selSeq++;
    handleGroup.clearLayers();
    if (old) { restyleSelection(old); }
    showEmptyPanel();
  }

  function restyleSelection(old) {
    if (old.type === "area" && areaLayers[old.id]) {
      var oa = data.areas.filter(function (x) { return x.id === old.id; })[0];
      areaLayers[old.id].setStyle({ weight: baseWeight(oa) });
    }
    if (old.type === "item") {
      var it = items.filter(function (i) { return i.id === old.id; })[0];
      if (it && itemMarkers[old.id]) { itemMarkers[old.id].setIcon(itemIcon(it, false)); }
    }
    if (old.type === "warehouse" && whMarkers[old.id]) {
      var w = data.warehouses.filter(function (x) { return x.id === old.id; })[0];
      if (w) {
        whMarkers[old.id].setIcon(L.divIcon({ className: "ed-wh", iconSize: [30, 30], html: "▣" }));
      }
    }
  }

  function selectObject(type, id, focus) {
    if (!enabled) { return Promise.resolve(); }
    var old = sel;
    handleGroup.clearLayers();
    if (old) { restyleSelection(old); }
    sel = { type: type, id: id };
    var seq = ++selSeq;
    if (type === "area") {
      var a = data.areas.filter(function (x) { return x.id === id; })[0];
      if (!a) { clearSelection(); return Promise.resolve(); }
      areaLayers[id].setStyle({ weight: baseWeight(a) + 2 });
      showHandles(id);
      renderAreaPanel(a, focus);
      return Promise.resolve();
    }
    if (type === "warehouse") {
      var w = data.warehouses.filter(function (x) { return x.id === id; })[0];
      if (!w) { clearSelection(); return Promise.resolve(); }
      whMarkers[id].setIcon(L.divIcon({ className: "ed-wh sel", iconSize: [30, 30], html: "▣" }));
      renderWarehousePanel(w, focus);
      return Promise.resolve();
    }
    var it = items.filter(function (i) { return i.id === id; })[0];
    if (it && itemMarkers[id]) { itemMarkers[id].setIcon(itemIcon(it, true)); }
    return api("/api/item/" + id).then(function (d) {
      if (seq !== selSeq) { return; }
      renderItemPanel(d, focus);
    }).catch(function (e) {
      if (seq !== selSeq) { return; }
      showPanelMessage("불러오지 못했습니다: " + e.message);
    });
  }

  /* 구역 꼭짓점: 끌어서 옮기면 놓을 때 저장 */
  function showHandles(areaId) {
    handleGroup.clearLayers();
    var a = data.areas.filter(function (x) { return x.id === areaId; })[0];
    var poly = areaLayers[areaId];
    if (!a || !poly) { return; }
    var handles = a.points.map(function (p) {
      var h = L.marker(ll(p[0], p[1]), { icon: iconDiv("ed-vertex", 12), draggable: true, zIndexOffset: 500 });
      h.on("drag", function () {
        poly.setLatLngs(handles.map(function (x) { return x.getLatLng(); }));
      });
      h.on("dragend", function () {
        if (!enabled) { return; }
        var pts = handles.map(function (x) { return toXY(map, x.getLatLng()); });
        run("area-pts-" + areaId, function () { return post("areas", { id: areaId, points: pts }); })
          .then(function () { return reloadAll(); }, toastErr);
      });
      h.addTo(handleGroup);
      return h;
    });
  }

  function panel() { return $("edit-panel"); }

  function showEmptyPanel() {
    var p = panel();
    p.textContent = "";
    p.appendChild(el("p", "empty-note", "고른 것이 없습니다. 도면에서 라인·설비·모터·센서·창고를 누르면 여기서 고칠 수 있습니다."));
  }

  function showPanelMessage(text) {
    var p = panel();
    p.textContent = "";
    p.appendChild(el("p", "empty-note", text));
  }

  function panelHead(title, kindText) {
    var head = el("div", "head");
    head.appendChild(el("h1", "", title));
    if (kindText) { head.appendChild(el("span", "kind", kindText)); }
    head.appendChild(button("선택 해제", "close", function () { clearSelection(); }));
    return head;
  }

  function fieldLabel(p, text, input) {
    var lab = el("label", "", text);
    lab.appendChild(input);
    p.appendChild(lab);
    return input;
  }

  function textInput(id, value) {
    var i = el("input");
    i.type = "text";
    i.id = id;
    i.value = value == null ? "" : value;
    return i;
  }

  function focusSoon(input, select) {
    input.focus();
    if (select) { input.select(); }
  }

  function renderAreaPanel(a, focus) {
    var p = panel();
    p.textContent = "";
    p.appendChild(panelHead(isEq(a) ? "설비" : "라인", ""));
    var name = fieldLabel(p, "이름", textInput("f-name", a.name));
    if (isEq(a)) {
      var par = el("div", "hint");
      par.id = "area-parent";
      par.setAttribute("data-area", a.id);
      p.appendChild(par);
      updateAreaParent();
    }
    bindField(name, "area-name-" + a.id, function () {
      var v = name.value;
      return post("areas", { id: a.id, name: v }).then(function () {
        a.name = v;
        if (areaLayers[a.id]) { areaLayers[a.id].setTooltipContent(nameEl(v)); }
      });
    });
    var color = el("input");
    color.type = "color";
    color.id = "f-color";
    color.value = /^#[0-9a-f]{6}$/i.test(a.color || "") ? a.color : "#888888";
    fieldLabel(p, "색", color);
    bindField(color, "area-color-" + a.id, function () {
      var v = color.value;
      return post("areas", { id: a.id, color: v }).then(function () {
        a.color = v;
        if (areaLayers[a.id]) { areaLayers[a.id].setStyle({ color: v, fillColor: v }); }
      });
    });
    p.appendChild(el("p", "hint", "점 " + a.points.length + "개 — 빨간 꼭짓점을 끌면 모양이 바뀝니다."));
    if (focus) { focusSoon(name); }
  }

  /* 설비의 소속 라인(서버가 정한 parent_id)을 글로 보인다. 영역·꼭짓점이 바뀌어 다시 불러올 때마다 갱신 */
  function updateAreaParent() {
    var d = $("area-parent");
    if (!d || !data) { return; }
    var id = +d.getAttribute("data-area");
    var a = data.areas.filter(function (x) { return x.id === id; })[0];
    var par = a && a.parent_id != null ? data.areas.filter(function (x) { return x.id === a.parent_id; })[0] : null;
    d.textContent = "소속 라인: " + (par ? areaName(par) : "없음");
  }

  /* 모터·센서 정보창의 `최근 수정` 줄 */
  var lastSeq = 0;
  function refreshLastUpdated() {
    if (!enabled || !sel || sel.type !== "item") { return; }
    var box = $("last-updated-box");
    if (!box) { return; }
    var id = sel.id, my = ++lastSeq;
    api("/api/item/" + id).then(function (d) {
      var b = $("last-updated-box");
      if (my === lastSeq && enabled && b && sel && sel.type === "item" && sel.id === id) {
        b.innerHTML = lastUpdatedHtml(d.updated_at, d.updated_by);
      }
    }, function () {});
  }

  function renderWarehousePanel(w, focus) {
    var p = panel();
    p.textContent = "";
    p.appendChild(panelHead("창고", ""));
    var name = fieldLabel(p, "이름", textInput("f-name", w.name));
    bindField(name, "wh-name-" + w.id, function () {
      var v = name.value;
      return post("warehouses", { id: w.id, name: v }).then(function () {
        w.name = v;
        if (whMarkers[w.id]) { whMarkers[w.id].setTooltipContent(nameEl(v)); }
      });
    });
    var note = el("textarea");
    note.id = "f-note";
    note.rows = 3;
    note.value = w.note || "";
    fieldLabel(p, "비고", note);
    bindField(note, "wh-note-" + w.id, function () {
      var v = note.value;
      return post("warehouses", { id: w.id, note: v }).then(function () { w.note = v; });
    });
    if (focus) { focusSoon(name); }
  }

  /* ---------------------------------------------------------------- 모터·센서 입력칸 */
  function renderItemPanel(d, focus) {
    var p = panel();
    p.textContent = "";
    p.appendChild(panelHead(d.tag || "(이름 없음)", d.kind === "sensor" ? "센서" : "모터"));
    var head = p.querySelector("h1");
    var id = d.id;

    var kind = el("select");
    kind.id = "f-kind";
    [["motor", "모터"], ["sensor", "센서"]].forEach(function (k) {
      var o = el("option", "", k[1]);
      o.value = k[0];
      kind.appendChild(o);
    });
    kind.value = d.kind;
    fieldLabel(p, "종류", kind);
    bindField(kind, "item-kind-" + id, function () {
      var v = kind.value;
      return post("items", { id: id, kind: v }).then(function () {
        d.kind = v;
        updateItemLocal(id, { kind: v });
        p.querySelector(".kind").textContent = v === "sensor" ? "센서" : "모터";
      });
    });

    var tag = fieldLabel(p, "태그(이름)", textInput("f-tag", d.tag));
    bindField(tag, "item-tag-" + id, function () {
      var v = tag.value;
      return post("items", { id: id, tag: v }).then(function () {
        d.tag = v;
        head.textContent = v || "(이름 없음)";
        updateItemLocal(id, { tag: v });
      });
    });

    var areaRow = el("div", "hint");
    var ar = data.areas.filter(function (a) { return a.id === d.area_id; })[0];
    areaRow.textContent = "소속 구역: " + (ar ? areaName(ar) : "구역 미지정");
    p.appendChild(areaRow);

    var part = fieldLabel(p, "품번", textInput("f-part", d.part_no));
    var same = el("div", "hint");
    same.id = "same-part";
    p.appendChild(same);
    bindField(part, "item-part-" + id, function () {
      var v = part.value;
      return post("items", { id: id, part_no: v }).then(function () {
        return api("/api/item/" + id);
      }).then(function (nd) {
        d.part_no = nd.part_no;
        if (document.activeElement !== part) { part.value = nd.part_no || ""; }
        refreshStorage(nd);
      });
    });

    var note = el("textarea");
    note.id = "f-note";
    note.rows = 2;
    note.value = d.note || "";
    fieldLabel(p, "비고", note);
    bindField(note, "item-note-" + id, function () {
      var v = note.value;
      return post("items", { id: id, note: v }).then(function () { d.note = v; });
    });

    var lu = el("div");
    lu.id = "last-updated-box";
    lu.innerHTML = lastUpdatedHtml(d.updated_at, d.updated_by);
    p.appendChild(lu);
    p.appendChild(el("h2", "", "사양표"));
    var specBox = el("div");
    specBox.id = "specs";
    p.appendChild(specBox);
    var specs = (d.specs || []).map(function (s) { return { label: s.label, value: s.value }; });
    renderSpecs(specBox, specs, id);

    p.appendChild(el("h2", "", "사진·명판"));
    var photoBox = el("div");
    p.appendChild(photoBox);
    renderPhotos(photoBox, d, id);

    p.appendChild(el("h2", "", "예비품 창고"));
    var whSel = el("select");
    whSel.id = "f-wh";
    p.appendChild(whSel);
    var memo = fieldLabel(p, "창고 안 메모", textInput("f-whmemo", ""));
    var whHint = el("div", "hint");
    whHint.id = "wh-hint";
    p.appendChild(whHint);
    var store = { whSel: whSel, memo: memo, hint: whHint, same: same, d: d };
    p._store = store;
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
    if (focus) { focusSoon(tag); }
  }

  /* 예비품 창고 칸과 `같은 품번` 줄을 현재 값으로 채운다 */
  function refreshStorage(d) {
    var s = panel()._store;
    if (!s || s.d.id !== d.id) { return; }
    var whSel = s.whSel;
    whSel.textContent = "";
    var none = el("option", "", "미지정");
    none.value = "";
    whSel.appendChild(none);
    data.warehouses.forEach(function (w) {
      var o = el("option", "", w.name || "(이름 없음)");
      o.value = String(w.id);
      whSel.appendChild(o);
    });
    var st = d.storage;
    whSel.value = st && st.warehouse_id != null ? String(st.warehouse_id) : "";
    s.memo.value = st && st.memo ? st.memo : "";
    var hasPart = !!(d.part_no && String(d.part_no).trim());
    whSel.disabled = !hasPart;
    s.memo.disabled = !hasPart;
    s.hint.textContent = hasPart ? "" : "품번을 먼저 입력하세요";
    var others = d.same_part_items || [];
    s.same.textContent = others.length
      ? "같은 품번: " + others.map(function (o) { return o.tag || "(이름 없음)"; }).join(", ") : "";
  }

  /* 사양표 */
  function renderSpecs(box, specs, itemId) {
    box.textContent = "";
    function save() {
      var rows = specs.filter(function (s) { return s.label.trim() || s.value.trim(); })
        .map(function (s) { return { label: String(s.label), value: String(s.value) }; });
      return run("specs-" + itemId, function () {
        return send("PUT", "/api/edit/items/" + itemId + "/specs", rows);
      }).then(function () { box.classList.remove("bad"); box.title = ""; fieldNote(box, ""); }, function (e) {
        box.classList.add("bad");
        box.title = errMsg(e);
        fieldNote(box, e && e.lost ? LOST : "");
      });
    }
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
        inp.addEventListener("input", function () { s.label = lab.value; s.value = val.value; });
        inp.addEventListener("change", function () {
          s.label = lab.value; s.value = val.value;
          save().then(function () {
            if (box.classList.contains("bad")) { inp.classList.add("bad"); } else { inp.classList.remove("bad"); }
          });
        });
        inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { inp.blur(); } });
      });
      var up = button("▲", "spec-up", function () {
        if (i === 0) { return; }
        specs.splice(i - 1, 0, specs.splice(i, 1)[0]);
        renderSpecs(box, specs, itemId);
        save();
      });
      var down = button("▼", "spec-down", function () {
        if (i === specs.length - 1) { return; }
        specs.splice(i + 1, 0, specs.splice(i, 1)[0]);
        renderSpecs(box, specs, itemId);
        save();
      });
      var del = button("✕", "spec-del", function () {
        specs.splice(i, 1);
        renderSpecs(box, specs, itemId);
        save();
      });
      up.setAttribute("aria-label", "위로");
      down.setAttribute("aria-label", "아래로");
      del.setAttribute("aria-label", "줄 지우기");
      [lab, val, up, down, del].forEach(function (x) { row.appendChild(x); });
      box.appendChild(row);
    });
    box.appendChild(button("+ 줄 추가", "spec-add", function () {
      specs.push({ label: "", value: "" });
      renderSpecs(box, specs, itemId);
      var rows = box.querySelectorAll(".spec-row .spec-label");
      rows[rows.length - 1].focus();
    }));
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
        var x = button("✕", "photo-del", function () {
          run("photo-del-" + ph.id, function () { return send("DELETE", "/api/edit/photos/" + ph.id); })
            .then(function () { return refreshPhotos(box, itemId); }, toastErr);
        });
        x.setAttribute("aria-label", k[1] + " 지우기");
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

  /* ---------------------------------------------------------------- 되돌리기·도면 바꾸기 */
  function undo() {
    run("undo-" + (++opId), function () { return send("POST", "/api/edit/undo"); }).then(function (rec) {
      var was = sel;
      return reloadAll().then(function () {
        if (rec && rec.undone === null) { toast("되돌릴 내용이 없습니다"); } else { toast("되돌렸습니다"); }
        if (!was) { return; }
        var exists = was.type === "area" ? data.areas.some(function (a) { return a.id === was.id; })
          : was.type === "warehouse" ? data.warehouses.some(function (w) { return w.id === was.id; })
          : items.some(function (i) { return i.id === was.id; });
        if (exists) { return selectObject(was.type, was.id, false); }
        clearSelection();
      });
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

  function uploadDrawing(file) {
    var info = $("drawing-info");
    var btn = $("btn-drawing");
    info.className = "";
    info.textContent = "처리 중 (수 분 걸릴 수 있음)";
    btn.disabled = true;
    var fd = new FormData();
    fd.append("file", file);
    var done;
    uploading = new Promise(function (r) { done = r; });
    send("POST", "/api/edit/drawing", fd).then(function (res) {
      var text = "도면 " + res.width + "×" + res.height + " px, 조각 " + res.tile_count +
        "개, " + res.seconds + "초 · 도면 밖 " + res.out_of_bounds + "개";
      return api("/api/map").then(function (d) {
        data = d;
        if (!enabled) { return; }
        if (!map) {
          $("no-drawing").hidden = true;
          map = createMap($("map"), d.drawing);
          MapSession.adoptMap(map);
          attach();
          setMode("select");
        } else {
          map._drawing = d.drawing;
          map.setMaxZoom(d.drawing.max_zoom + 1);
          newTileLayer();
          map.fitBounds(L.latLngBounds(toLatLng(map, 0, d.drawing.height), toLatLng(map, d.drawing.width, 0)));
          $("site-url").textContent = "현장 주소: " + (d.server_url || "-");
        }
        return reloadAll();
      }).then(function () {
        if (!enabled) { return; }
        if (res.out_of_bounds > 0) {
          info.className = "warn";
          text += " — 경고: 도면 밖으로 나간 점이 " + res.out_of_bounds + "개 있습니다. 위치를 확인하세요.";
        }
        info.textContent = text;
      });
    }).catch(function (e) {
      info.className = "warn";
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
    Object.keys(HINTS).forEach(function (k) { cl.remove("m-" + k); });
    cl.remove("drawing");
    if (m) {
      cl.add("m-" + m);
      if (DRAW_MODES[m]) { cl.add("drawing"); }
    }
  }

  function onKey(e) {
    if (!enabled || e.key !== "Escape") { return; }
    if (!$("pc-names").hidden) { closePcNames(); return; }
    var a = document.activeElement;
    var typing = a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT");
    if (DRAW_MODES[mode]) { cancelDrawing(); return; }
    if (typing) { a.blur(); return; }
    if (mode === "select") { clearSelection(); }
  }

  function onDblClick() { if (shapeOf(mode) === "poly") { finishPoly(); } }

  /* ---------------------------------------------------------------- PC 이름 관리 */
  var pcSeq = 0;

  function pcErr(text) { $("pcn-err").textContent = text || ""; }

  function closePcNames() { pcSeq++; $("pc-names").hidden = true; pcErr(""); }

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
    $("pc-names").hidden = false;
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
    document.addEventListener("keydown", onKey);
    ["dragover", "drop"].forEach(function (n) {  // 칸 밖에 놓아도 페이지가 바뀌지 않게
      document.addEventListener(n, function (e) { e.preventDefault(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll("button.tool"), function (b) {
      b.addEventListener("click", function () { if (enabled && map) { setMode(b.getAttribute("data-mode")); } });
    });
    $("btn-pcnames").addEventListener("click", function () { if (enabled) { openPcNames(); } });
    $("pcn-add").addEventListener("click", addPcName);
    $("pcn-close").addEventListener("click", closePcNames);
    ["pcn-ip", "pcn-name"].forEach(function (id) {
      $(id).addEventListener("keydown", function (e) { if (e.key === "Enter") { addPcName(); } });
    });
    $("btn-undo").addEventListener("click", function () { if (enabled) { undo(); } });
    $("btn-drawing").addEventListener("click", function () { if (enabled) { $("drawing-file").click(); } });
    $("drawing-file").addEventListener("change", function (e) {
      if (enabled && e.target.files.length) { uploadDrawing(e.target.files[0]); }
    });
    $("save-state").addEventListener("click", function () {
      if (enabled && Object.keys(failed).length) { retryFailed(); }
    });
  }

  /* 편집 레이어·지도 이벤트를 지도에 붙인다 */
  function attach() {
    map.eachLayer(function (l) { if (l instanceof L.TileLayer) { tileLayer = l; } });
    [mapGroup, itemGroup, handleGroup, previewGroup].forEach(function (g) { g.addTo(map); });
    map.on("click", onMapClick);
    map.on("dblclick", onDblClick);
    map.on("mousedown", onMouseDown);
    map.on("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    map.invalidateSize({ pan: false });
    window.__edit = {
      map: map,
      mode: function () { return mode; },
      xyToPage: function (x, y) {
        var p = map.latLngToContainerPoint(toLatLng(map, x, y));
        var r = map.getContainer().getBoundingClientRect();
        return [r.left + p.x, r.top + p.y];
      },
      items: function () { return items; }
    };
  }

  /* attach 로 붙인 것을 모두 걷어낸다 */
  function detach() {
    cancelDrawing();
    // 끌고 있던 점은 저장하지 않고 놓는다(enabled 가 이미 false 라 dragend 처리기는 아무것도 하지 않는다)
    [mapGroup, itemGroup, handleGroup].forEach(function (g) {
      g.eachLayer(function (l) { if (l.dragging) { l.dragging.disable(); } });
    });
    [mapGroup, itemGroup, handleGroup, previewGroup].forEach(function (g) {
      g.clearLayers();
      map.removeLayer(g);
    });
    map.off("click", onMapClick);
    map.off("dblclick", onDblClick);
    map.off("mousedown", onMouseDown);
    map.off("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    map.dragging.enable();
    delete window.__edit;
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
    $("drawing-info").className = "";
    document.body.classList.add("editor");
    if (map) {
      attach();
      map.fitBounds(drawingBounds(map));  // 1부 편집 화면처럼 도면 전체가 보이게 시작
    }
    refreshUndo();
    return loadMap().then(function () {
      if (!enabled) { return; }
      if (!data.drawing || !map) {
        $("no-drawing").textContent = NO_DRAWING_EDIT;
        $("no-drawing").hidden = false;
        return;
      }
      setMode("select");
      return loadItems();
    }).catch(function (e) {
      if (enabled) { toast("불러오지 못했습니다: " + e.message, true); }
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
    enabled = false;
    itemSeq++; selSeq++; undoSeq++;
    closePcNames();
    if (map) { detach(); }
    sel = null;
    items = [];
    mode = "select";
    setBodyMode(null);
    document.body.classList.remove("editor");
    if (Object.keys(failed).length) { keepOrphanPanel(); }
    panel().hidden = true;
    panel().textContent = "";
    failed = {};
    $("no-drawing").textContent = "도면이 아직 없습니다";
    $("no-drawing").hidden = !!map;
    if (map) { map.invalidateSize({ pan: false }); }
  }

  window.MapEditor = {
    enable: enable, disable: disable, flush: flush,
    hasOrphan: function () { return !!$("orphan-panel"); }
  };
})();
