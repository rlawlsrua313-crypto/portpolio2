/* 보기 화면: 단계(전체 › 라인 › 설비) 이동, 검색, 정보창, 자재 위치 경로, 위치 사슬.
   자료는 저장소(MapStore)에서 읽는다. 단계를 옮길 때 서버에 묻지 않고, 저장소의 "change"/"reset" 을 직접 들어
   바뀐 것만 고친다(모터·센서 = MapLayer 캔버스, 구역 = MapShapes). 정보창은 그 항목이 바뀌었을 때만 다시 읽는다.
   window.MapViewer: start(map, d) / suspend() / resume() — 편집 화면과 지도를 나눠 쓴다(session.js).
   window.MAP_AUTOSTART === false 이면 스스로 지도를 만들지 않는다. */
(function () {
  "use strict";

  var api = MapApi.api, toLatLng = MapApi.toLatLng, toXY = MapApi.toXY, drawingBounds = MapApi.drawingBounds;
  var el = UI.el;

  var ROUTE_COLOR = "#ef6c00";
  var ARROW_COLOR = "#bf360c";
  var CHAIN_COLOR = "#37474f";
  var SEARCH_MS = 120;
  var FLY_S = 0.6;
  var ARROW_GAP = 70, ARROW_MAX = 300;

  var map = null;
  var layer = null;            // MapLayer: 모터·센서(캔버스)
  var shapes = null;           // MapShapes: 구역·창고
  var routeRenderer = null;    // 경로·사슬 선(SVG)
  var routeGroup = null;
  var started = false, suspended = false;
  var lineId = null, eqId = null;
  var currentItems = [];       // 지금 보이는 모터·센서 [{id, kind, tag, x, y, latlng, seq, glow}]
  var visibleIds = new Set();
  var selectedId = null;
  var blinkId = null;          // 맥박 표시 중인 항목
  var shown = null;            // 정보창에 그려진 항목 정보(/api/item)
  var groupId = null;          // 그룹 표시 중이면 그 그룹 id
  var overlay = null;          // 지도 위 경로·사슬: {kind: "route"|"chain", itemId}
  var routeLatLngs = null;     // 화살표를 놓을 경로선
  var arrowLayers = [];
  var chainInfo = null;        // {itemId, type, chain}
  var selectSeq = 0, routeSeq = 0, refreshSeq = 0;
  var panelReady = null;       // 정보창 열림이 끝나면(지도 크기 맞춘 뒤) 풀리는 약속
  var lastClick = null;

  var $ = function (id) { return document.getElementById(id); };

  function ll(x, y) { return toLatLng(map, x, y); }
  function placed(r) { return !!r && typeof r.x === "number" && typeof r.y === "number"; }
  function area(id) { return id == null ? null : MapStore.get("areas", id) || null; }
  function isEq(a) { return !!a && a.kind === "equipment"; }
  function parentOf(a) {
    var p = a && a.parent_id != null ? area(a.parent_id) : null;
    return p && !isEq(p) ? p.id : null;
  }
  function toast(text) { UI.toast(text, "info", 4000); }

  /* ---------------------------------------------------------------- 시작 */
  function autostart() {
    MapStore.load().then(function () {
      if (!MapStore.drawing) { noDrawing(); return; }
      begin(MapApi.createMap($("map"), MapStore.drawing));
    }).catch(function (e) {
      $("no-drawing").textContent = "불러오지 못했습니다: " + e.message;
      $("no-drawing").hidden = false;
    });
  }

  function noDrawing() {
    $("no-drawing").hidden = false;
    $("search").hidden = true;
  }

  function begin(m) {
    if (started) { return; }
    started = true;
    map = m;
    routeRenderer = L.svg();
    routeGroup = L.layerGroup().addTo(map);
    attachLayers();
    map.on("click", onMapClick);
    map.on("zoomend", drawArrows);
    document.addEventListener("keydown", onKey);
    $("photo-overlay").addEventListener("click", closeOverlay);
    setupSearch();
    window.__view = {
      map: map,
      areaCenter: function (id) { return areaBounds(area(id)).getCenter(); },
      warehouseLayer: function (id) { return shapes ? shapes.layer("warehouses", id) : null; },
      items: function () { return currentItems; },
      itemPoint: function (id) {
        var it = currentItems.filter(function (i) { return i.id === id; })[0];
        return it ? map.latLngToContainerPoint(it.latlng) : null;
      },
      selectedId: function () { return selectedId; },
      select: function (id) { return selectItem(id, false); },
      glow: function () {
        return currentItems.filter(function (i) { return i.glow; }).map(function (i) {
          return { id: i.id, seqText: i.seq != null ? "#" + i.seq : null };
        });
      }
    };
    setLevel(null, null, { fly: false });
  }

  /* 지도 층을 만들고 저장소를 듣는다(층보다 늦게 들어야 층이 고친 뒤에 단계 모양을 입힌다) */
  function attachLayers() {
    layer = MapLayer.create(map, { editable: false });
    layer.setVisible(function (type, row) { return type === "items" && visibleIds.has(row.id); });
    shapes = MapShapes.create(map, { editable: false, types: ["areas", "warehouses"] });
    MapStore.on("change", onStoreChange);
    MapStore.on("reset", onStoreReset);
  }

  function detachLayers() {
    MapStore.off("change", onStoreChange);
    MapStore.off("reset", onStoreReset);
    if (layer) { layer.destroy(); layer = null; }
    if (shapes) { shapes.destroy(); shapes = null; }
  }

  function areaBounds(a) {
    return L.latLngBounds(((a && a.points) || []).map(function (p) { return ll(p[0], p[1]); }));
  }

  /* ---------------------------------------------------------------- 구역·단계 */
  /* 구역이 지금 단계에서 어떻게 보이는지. null 이면 숨김 */
  var STYLE = {
    top:   { weight: 3, fillOpacity: 0.15, opacity: 1, click: true },
    ctx:   { weight: 2, fillOpacity: 0.04, opacity: 0.5, click: false },
    child: { weight: 1.5, fillOpacity: 0.15, opacity: 1, click: true },
    sib:   { weight: 1.5, fillOpacity: 0.06, opacity: 0.5, click: true },
    main:  { weight: 1.5, fillOpacity: 0.15, opacity: 1, click: false }
  };

  function roleOf(a) {
    if (eqId != null) {
      var par = parentOf(area(eqId));
      if (a.id === eqId) { return "main"; }
      if (par != null && a.id === par) { return "ctx"; }
      if (isEq(a) && par != null && parentOf(a) === par) { return "sib"; }
      return null;
    }
    if (lineId != null) {
      if (a.id === lineId) { return "ctx"; }
      if (isEq(a) && parentOf(a) === lineId) { return "child"; }
      return null;
    }
    return !isEq(a) || parentOf(a) == null ? "top" : null;
  }

  function applyLevel() {
    if (shapes) {
      var front = [];
      MapStore.all("areas").forEach(function (a) {
        var lay = shapes.areaLayer(a.id);
        if (!lay) { return; }
        var r = suspended ? null : roleOf(a);
        if (!r) {
          if (map.hasLayer(lay)) { map.removeLayer(lay); }
          return;
        }
        var st = STYLE[r];
        lay.options.interactive = st.click;
        lay.setStyle({ weight: st.weight, fillOpacity: st.fillOpacity, opacity: st.opacity });
        if (!map.hasLayer(lay)) { lay.addTo(map); }
        if (r === "child" || r === "sib" || r === "main") { front.push(lay); }
      });
      front.forEach(function (lay) { lay.bringToFront(); });
    }
    renderCrumbs();
  }

  /* 누른 곳의 구역(지금 누를 수 있는 것 중 설비가 라인보다 먼저) */
  function areaAt(latlng) {
    var xy = toXY(map, latlng), best = null;
    MapStore.all("areas").forEach(function (a) {
      var lay = shapes && shapes.areaLayer(a.id);
      if (!lay || !map.hasLayer(lay) || !lay.options.interactive) { return; }
      if (inside(xy, a.points) && (!best || (isEq(a) && !isEq(best)))) { best = a; }
    });
    return best;
  }

  function inside(p, pts) {
    var c = false;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      var a = pts[i], b = pts[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) { c = !c; }
    }
    return c;
  }

  /* 지도 누르기 한 곳: 모터·센서가 먼저, 없으면 구역 */
  function onMapClick(ev) {
    if (suspended || !layer) { return; }
    if (ev.originalEvent && ev.originalEvent === lastClick) { return; }
    lastClick = ev.originalEvent || null;
    var h = layer.hit(ev.containerPoint);
    if (h && h.type === "items") { selectItem(h.id, true); return; }
    var a = areaAt(ev.latlng);
    if (!a) { return; }
    if (isEq(a)) { setLevel(parentOf(a), a.id, { fly: true }); }
    else { setLevel(a.id, null, { fly: true }); }
  }

  function renderCrumbs() {
    var box = $("crumbs");
    if (!box) { return; }
    box.textContent = "";
    var steps = [{ name: "전체", line: null, eq: null }];
    var eq = area(eqId);
    var lid = lineId != null ? lineId : (eq ? parentOf(eq) : null);
    if (lid != null && area(lid)) { steps.push({ name: area(lid).name || "", line: lid, eq: null }); }
    if (eq) { steps.push({ name: eq.name || "", line: lid, eq: eq.id }); }
    steps.forEach(function (st, i) {
      if (i) { box.appendChild(el("span", "sep", " › ")); }
      var b = el("button", "crumb" + (i === steps.length - 1 ? " cur" : ""), st.name);
      b.type = "button";
      b.addEventListener("click", function () { if (!suspended) { setLevel(st.line, st.eq, { fly: true }); } });
      box.appendChild(b);
    });
  }

  function levelBounds() {
    var b = null;
    function add(a) {
      if (!a || !a.points || a.points.length < 3) { return; }
      var ab = areaBounds(a);
      b = b ? b.extend(ab) : ab;
    }
    if (eqId != null) { add(area(eqId)); }
    else if (lineId != null) {
      add(area(lineId));
      MapStore.all("areas").forEach(function (a) { if (isEq(a) && parentOf(a) === lineId) { add(a); } });
    }
    return b;
  }

  function flyToLevel() {
    var b = levelBounds();
    if (b) { map.flyToBounds(b, { duration: FLY_S, padding: [30, 30] }); }
    else { map.flyToBounds(drawingBounds(map), { duration: FLY_S }); }
  }

  /* 지운 구역에 서 있었으면 남은 단계로 물러난다. 물러났으면 true */
  function fixLevel() {
    var back = false;
    if (eqId != null) {
      var eq = area(eqId);
      if (isEq(eq)) { lineId = parentOf(eq); } else { eqId = null; back = true; }
    }
    if (eqId == null && lineId != null) {
      var ln = area(lineId);
      if (!ln || isEq(ln)) { lineId = null; back = true; }
    }
    return back;
  }

  /* ---------------------------------------------------------------- 모터·센서 */
  function viewRow(r, glow) {
    return { id: r.id, kind: r.kind, tag: r.tag, x: r.x, y: r.y, latlng: ll(r.x, r.y),
             seq: glow ? r.seq : null, glow: !!glow };
  }

  function byTag(a, b) {
    var ta = a.tag || "", tb = b.tag || "";
    return ta < tb ? -1 : ta > tb ? 1 : a.id - b.id;
  }

  /* 지금 단계의 모터·센서(설비 > 라인 > 어디에도 없는 것) — 저장소에서 바로 고른다 */
  function levelList() {
    var aid = eqId != null ? eqId : lineId, out = [];
    MapStore.all("items").forEach(function (r) {
      if (placed(r) && (aid == null ? r.area_id == null : r.area_id === aid)) { out.push(viewRow(r, false)); }
    });
    return out.sort(byTag);
  }

  function groupList(gid) {
    var out = [];
    MapStore.all("items").forEach(function (r) {
      if (placed(r) && r.group_id === gid) { out.push(viewRow(r, true)); }
    });
    return out.sort(byTag);
  }

  function renderItems(list) {
    currentItems = list;
    visibleIds = new Set(list.map(function (i) { return i.id; }));
    if (blinkId != null) { visibleIds.add(blinkId); }
    applyStyles();
    if (layer) { layer.refresh(); }                 // 보이는 것이 바뀌었다: 전체를 다시 그린다
  }

  function redrawItems() {
    if (suspended) { return; }
    renderItems(groupId != null ? groupList(groupId) : levelList());
  }

  /* 그룹 형광·순번과 고른 항목의 맥박 */
  function applyStyles() {
    if (!layer) { return; }
    layer.clearStyles();
    var styled = {};
    currentItems.forEach(function (i) {
      if (i.glow) { styled[i.id] = { glow: true, seqLabel: i.seq != null ? "#" + i.seq : null }; }
    });
    if (blinkId != null) { styled[blinkId] = Object.assign(styled[blinkId] || {}, { blink: true }); }
    Object.keys(styled).forEach(function (id) { layer.setStyle("items", +id, styled[id]); });   // 바뀐 둘레만 다시 그린다
  }

  function setBlink(id) {
    var shownBefore = id == null || visibleIds.has(id);
    blinkId = id;
    if (id != null) { visibleIds.add(id); }
    applyStyles();
    if (!shownBefore && layer) { layer.refresh(); }  // 단계 밖 항목이 새로 보인다
  }

  /* 단계를 바꾸고 그 단계의 점을 그린다(o.fly: 확대 이동, o.keepPanel: 정보창 유지) */
  function setLevel(line, eq, o) {
    o = o || {};
    var t0 = performance.now();
    if (!o.keepPanel) { closePanel(true); }
    lineId = line;
    eqId = eq;
    applyLevel();
    if (o.fly) { flyToLevel(); }
    if (!suspended && groupId == null) {             // 그룹 표시 중에는 그룹 모터를 그대로 둔다
      renderItems(levelList());
      window.__lastAreaRenderMs = performance.now() - t0;
    }
    return Promise.resolve(true);
  }

  /* ---------------------------------------------------------------- 정보창 */
  /* 항목 정보와(그룹 모터면) 그룹 정보를 같이 읽는다 */
  function loadItem(id) {
    return api("/api/item/" + id).then(function (d) {
      if (!d.group) { return { d: d, g: null }; }
      return api("/api/group/" + d.group.id).then(function (g) { return { d: d, g: g }; });
    });
  }

  function showGroup(g) {
    groupId = g.id;
    renderItems(groupList(g.id));
  }

  function restoreLevel() {
    groupId = null;
    return setLevel(lineId, eqId, { keepPanel: true, fly: false });
  }

  /* 그룹이면 그룹 모터 전부를 형광 + #순번으로(단계와 상관없이). 새로 들어간 그룹이면 true */
  function applyGroupView(g) {
    if (g) {
      var fresh = groupId !== g.id;
      showGroup(g);
      return fresh;
    }
    if (groupId != null) { restoreLevel(); }
    return false;
  }

  function selectItem(id, fly) {
    var seq = ++selectSeq;
    clearRoute();
    selectedId = id;
    return loadItem(id).then(function (r) {
      if (seq !== selectSeq) { return; }
      var d = r.d;
      var fit = applyGroupView(r.g);
      renderPanel(d, r.g);
      shown = d;
      setBlink(placed(d) ? d.id : null);
      openPanel().then(function () {
        if (seq !== selectSeq) { return; }
        if (r.g && fit && fly) {
          var pts = currentItems.map(function (m) { return m.latlng; });
          if (pts.length) {
            map.flyToBounds(L.latLngBounds(pts), { duration: FLY_S, padding: [70, 70], maxZoom: map._drawing.max_zoom });
          }
        } else if (fly && !r.g && placed(d)) {
          map.flyTo(ll(d.x, d.y), Math.max(map.getZoom(), map._drawing.max_zoom), { duration: FLY_S });
        }
      });
    }).catch(function (e) {
      if (seq !== selectSeq) { return; }
      var p = $("panel");
      p.textContent = "";
      var head = el("div", "pn-head");
      head.appendChild(closeButton());
      p.appendChild(head);
      p.appendChild(el("p", "route-msg", "불러오지 못했습니다: " + e.message));
      openPanel();
    });
  }

  /* 정보창을 연다. 열리는 움직임이 끝난 뒤 한 번 지도 크기를 맞추고 약속을 푼다. */
  function openPanel() {
    var p = $("panel");
    if (!p.hidden && panelReady) { return panelReady; }
    document.body.classList.add("panel-open");
    p.hidden = false;
    panelReady = new Promise(function (resolve) {
      var done = false, timer = null;
      function finish() {
        if (done) { return; }
        done = true;
        clearTimeout(timer);
        p.removeEventListener("animationend", onEnd);
        if (!p.hidden && map) { map.invalidateSize({ pan: false }); }
        resolve();
      }
      function onEnd(e) { if (e.target === p) { finish(); } }
      p.addEventListener("animationend", onEnd);
      timer = setTimeout(finish, 400);
      if (!p.getAnimations || !p.getAnimations().length) { finish(); }
    });
    return panelReady;
  }

  /* fast=true 이면 확대 이동 없이 정리만 한다 */
  function closePanel(fast) {
    var p = $("panel");
    var wasOpen = !p.hidden;
    var hadGroup = groupId != null;
    selectSeq++;
    selectedId = null;
    shown = null;
    groupId = null;
    var offLevel = blinkId != null && !currentItems.some(function (i) { return i.id === blinkId; }) &&
      visibleIds.delete(blinkId);                     // 단계 밖이라 고를 때만 보이던 점은 닫으면 감춘다
    blinkId = null;
    clearRoute();
    if (hadGroup && fast) { currentItems = []; }      // 부른 쪽이 곧 단계 점을 다시 그린다. 그 전에 형광을 다시 입히지 않게
    applyStyles();
    if (offLevel && layer) { layer.refresh(); }
    if (!wasOpen) { return false; }
    p.hidden = true;
    panelReady = null;
    document.body.classList.remove("panel-open");
    map.invalidateSize({ pan: false });
    if (!fast && hadGroup) { restoreLevel(); }
    if (!fast && (lineId != null || eqId != null)) { flyToLevel(); }
    return true;
  }

  function closeButton() {
    var b = el("button", "panel-x");
    b.type = "button";
    b.setAttribute("aria-label", "닫기");
    UI.tooltip(b, "닫기 (Esc)");
    b.appendChild(UI.icon("close"));
    b.addEventListener("click", function () { closePanel(false); });
    return b;
  }

  function section(p, title) { p.appendChild(el("h2", "", title)); }

  /* 못 누르는 단추: 회색 + 툴팁에 이유(단추가 꺼져 있으면 마우스가 닿지 않아 감싼 칸에 단다) */
  function actionRow(btn, msgId, reason) {
    var row = el("div", "route-row");
    var wrap = el("span", "btn-wrap");
    if (reason) { btn.disabled = true; UI.tooltip(wrap, reason); }
    wrap.appendChild(btn);
    var msg = el("span", "route-msg", reason || "");
    msg.id = msgId;
    row.appendChild(wrap);
    row.appendChild(msg);
    return row;
  }

  function renderPanel(d, g) {
    var p = $("panel");
    p.textContent = "";
    var isSensor = d.kind === "sensor";
    var inGroup = d.spec_owner === "group" && d.group;

    var head = el("div", "pn-head");
    head.appendChild(el("div", "pn-kind", (isSensor ? "SENSOR" : "MOTOR") +
      (inGroup ? " · " + d.group.name + (d.seq != null ? " #" + d.seq : "") : "")));
    head.appendChild(el("h1", "", d.tag ? UI.itemLabel(d) : "(이름 없음)"));
    var upd = UI.lastUpdatedEl(d.updated_at, d.updated_by);
    if (upd) { head.appendChild(upd); }
    head.appendChild(closeButton());
    p.appendChild(head);
    if (inGroup && g && g.unplaced_count > 0) {
      p.appendChild(el("div", "pn-note", "배치 안 된 모터 " + g.unplaced_count + "대"));
    }

    if (d.photos && d.photos.length) {
      var box = el("div", "photos");
      d.photos.forEach(function (ph) {
        var fig = el("figure");
        var img = el("img");
        img.src = "/photos/" + ph.thumb;
        img.alt = ph.kind === "nameplate" ? "명판" : "사진";
        img.addEventListener("click", function () { showPhoto("/photos/" + ph.file); });
        fig.appendChild(img);
        fig.appendChild(el("figcaption", "", ph.kind === "nameplate" ? "명판" : "사진"));
        box.appendChild(fig);
      });
      p.appendChild(box);
    }

    var specList = d.effective_specs || d.specs || [];      // 사양 칸은 늘 보인다(없으면 그렇다고)
    section(p, inGroup ? "그룹 사양 (" + d.group.name + ")" : "사양");
    var filled = specList.filter(function (s) { return s.value != null && String(s.value).trim() !== ""; });
    if (!filled.length) { p.appendChild(el("div", "muted", "등록된 사양 없음")); }
    else {
      var tb = el("table", "specs");
      filled.forEach(function (s) {
        var tr = el("tr");
        tr.appendChild(el("td", "", s.label));
        tr.appendChild(el("td", "", s.value));
        tb.appendChild(tr);
      });
      p.appendChild(tb);
    }

    section(p, "품번");
    p.appendChild(el("div", d.part_no ? "pn-value" : "muted", d.part_no || "품번 없음"));
    if (d.note) { p.appendChild(el("div", "muted", d.note)); }

    section(p, "예비품");
    var sw = el("div", "pn-stock");
    sw.appendChild(UI.stockEl(d.stock, d.stock_fetched_at, new Date()));
    p.appendChild(sw);

    section(p, "보관 위치");
    var st = d.storage;
    var assigned = !!(st && st.warehouse_id != null && st.warehouse_name);
    p.appendChild(assigned ? el("div", "wh-line", st.warehouse_name + (st.memo ? " · " + st.memo : ""))
                           : el("div", "wh-line muted", "창고 미지정"));

    var actions = el("div", "pn-actions");
    var btn = el("button", "btn primary route-btn", "자재 위치");
    btn.type = "button";
    var why = !placed(d) ? "도면 위치 없음" : (assigned ? "" : "창고 미지정");
    if (!why) { btn.addEventListener("click", function () { showRoute(d.id, true); }); }
    actions.appendChild(actionRow(btn, "route-msg", why));
    var notes = el("div", "route-notes");                 // 경로 안내(설비·창고 안 통로 점 없음 등)
    notes.id = "route-notes";
    actions.appendChild(notes);

    var pid = isSensor ? d.signal_place_id : d.power_place_id;
    var cbtn = el("button", "btn chain-btn", isSensor ? "단자박스·RIO 위치" : "MPP 위치");
    cbtn.type = "button";
    if (pid != null) { cbtn.addEventListener("click", function () { showChain(d.id, true); }); }
    actions.appendChild(actionRow(cbtn, "chain-msg", pid == null ? (isSensor ? "신호 장소 미지정" : "전원 미지정") : ""));
    p.appendChild(actions);

    var cbox = el("div", "chain-box");
    cbox.id = "chain-box";
    p.appendChild(cbox);
    renderChainText();
  }

  /* 정보창의 글 사슬 */
  function renderChainText() {
    var box = $("chain-box");
    if (!box || !chainInfo || !shown || chainInfo.itemId !== shown.id) { return; }
    box.textContent = "";
    box.appendChild(el("h2", "", chainInfo.type === "signal" ? "단자박스·RIO 위치" : "MPP 위치"));
    chainInfo.chain.forEach(function (c, i) {
      var t = (i ? "상위: " : "") + (c.display || c.name || "") + (c.placed ? "" : " (도면 위치 없음)");
      var row = el("div", "chain-line" + (i ? " sub" : ""), t);
      row.style.marginLeft = (i * 18) + "px";
      box.appendChild(row);
    });
  }

  /* 열린 정보창만 다시 읽는다(스크롤 위치·선택·확대 그대로). 진행 중인 항목 선택은 취소하지 않는다. */
  function refreshPanel() {
    if (!shown || selectedId !== shown.id) { return Promise.resolve(false); }
    var id = shown.id, seq = selectSeq, my = ++refreshSeq;    // 겹쳐 부르면 마지막 답만 쓴다(늦게 온 옛 답이 덮어쓰지 않게)
    return loadItem(id).then(function (r) {
      if (my !== refreshSeq || seq !== selectSeq || !shown || shown.id !== id) { return false; }
      var d = r.d, p = $("panel"), top = p.scrollTop;
      applyGroupView(r.g);
      renderPanel(d, r.g);
      shown = d;
      p.scrollTop = top;
      setBlink(placed(d) ? d.id : null);
      return true;
    }).catch(function (e) {
      if (my !== refreshSeq || seq !== selectSeq || !shown || shown.id !== id) { return false; }
      if (e.status === 404) {
        var hadGroup = groupId != null;
        closePanel(true);
        if (hadGroup) { restoreLevel(); }
        toast("이 항목은 삭제되었습니다");
      } else {
        toast("정보를 새로 읽지 못했습니다");
      }
      return false;
    });
  }

  /* ---------------------------------------------------------------- 사진 크게 */
  function showPhoto(src) {
    $("photo-overlay").querySelector("img").src = src;
    $("photo-overlay").hidden = false;
  }

  function closeOverlay() { $("photo-overlay").hidden = true; }

  /* ---------------------------------------------------------------- 경로·사슬 */
  function clearRoute() {
    routeSeq++;
    if (routeGroup) { routeGroup.clearLayers(); }
    if (shapes) { shapes.emphasize("warehouses", null); }
    arrowLayers = [];
    routeLatLngs = null;
    chainInfo = null;
    overlay = null;
    var cb = $("chain-box");
    if (cb) { cb.textContent = ""; }
    var rn = $("route-notes");
    if (rn) { rn.textContent = ""; }
  }

  /* 길 안내 결과 r({points, no_path})를 굵은 선 + 화살표로. cls 는 선에 붙인다 */
  function drawRouteLine(r, cls) {
    var pts = r.points.map(function (p) { return ll(p[0], p[1]); });
    var opts = { renderer: routeRenderer, interactive: true, color: ROUTE_COLOR, weight: 7, opacity: 0.9,
                 lineCap: "round", lineJoin: "round" };
    if (cls) { opts.className = cls; }
    if (r.no_path) { opts.dashArray = "4 12"; }
    var line = L.polyline(pts, opts).addTo(routeGroup);
    routeLatLngs = pts;
    drawArrows();
    return line;
  }

  /* [자재 위치]: 모터 -> 창고 길 안내. fly: 다 보이게 맞춤 */
  function showRoute(itemId, fly) {
    var msg = $("route-msg");
    if (msg) { msg.textContent = ""; }
    var rseq = ++routeSeq;
    return api("/api/route/" + itemId).then(function (r) {
      if (rseq !== routeSeq || selectedId !== itemId) { return; }
      clearRoute();
      overlay = { kind: "route", itemId: itemId };
      var line = drawRouteLine(r);
      if (shapes) { shapes.emphasize("warehouses", r.warehouse.id); }   // 대상 창고 구역을 진하게(이름표는 구역 것)
      var m = $("route-msg");
      if (m && r.no_path) { m.textContent = "통로 미연결 — 직선 표시"; }
      var rn = $("route-notes");
      if (rn) { (r.notes || []).forEach(function (t) { rn.appendChild(el("div", "route-note", t)); }); }
      if (fly) {
        map.flyToBounds(line.getBounds(), { duration: 0.8, padding: [70, 70], maxZoom: map._drawing.max_zoom });
      }
    }).catch(function (e) {
      if (rseq !== routeSeq) { return; }
      var m = $("route-msg");
      if (m) {
        m.textContent = e.status === 404 ? (e.message === "도면 위치 없음" ? "도면 위치 없음" : "창고 미지정")
                                         : "경로를 불러오지 못했습니다";
      }
    });
  }

  /* [MPP 위치] / [단자박스·RIO 위치]: 장소 아이콘 + 점선 화살표 + 길 안내 + 글 사슬 */
  function showChain(id, fly) {
    var msg = $("chain-msg");
    if (msg) { msg.textContent = ""; }
    var rseq = ++routeSeq;
    return api("/api/chain/" + id).then(function (r) {
      if (rseq !== routeSeq || selectedId !== id) { return; }
      clearRoute();
      overlay = { kind: "chain", itemId: id };
      chainInfo = { itemId: id, type: r.type, chain: r.chain };
      renderChainText();
      var it = MapStore.get("items", id) || shown;
      var itemPos = placed(it) ? ll(it.x, it.y) : null;
      var on = r.chain.filter(function (c) { return c.placed; });
      var all = itemPos ? [itemPos] : [];
      var CHAIN = { renderer: routeRenderer, interactive: false, color: CHAIN_COLOR, weight: 2.5, opacity: 0.9,
                    dashArray: "6 7", className: "chain-link" };
      on.forEach(function (c) {
        var pos = ll(c.x, c.y);
        all.push(pos);
        L.marker(pos, { interactive: false, keyboard: false, zIndexOffset: 800,
          icon: MapIcons.placeDivIcon(c.kind, c.display || c.name) }).addTo(routeGroup);
      });
      if (itemPos && on.length) {
        if (r.route) {
          var rl = drawRouteLine(r.route, "chain-route");
          all.push(rl.getBounds().getSouthWest(), rl.getBounds().getNorthEast());
        } else {
          L.polyline([itemPos, ll(on[0].x, on[0].y)], CHAIN).addTo(routeGroup);
        }
      }
      for (var i = 1; i < on.length; i++) {
        var a = ll(on[i - 1].x, on[i - 1].y), b = ll(on[i].x, on[i].y);
        if (a.equals(b)) { continue; }
        L.polyline([a, b], CHAIN).addTo(routeGroup);
        var pa = map.latLngToLayerPoint(a), pb = map.latLngToLayerPoint(b);
        var inner = el("div", "chain-arrow");
        inner.style.transform = "rotate(" + (Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180 / Math.PI + 90) + "deg)";
        L.marker(L.latLng((a.lat + b.lat) / 2, (a.lng + b.lng) / 2), {
          interactive: false, keyboard: false, icon: L.divIcon({ className: "", iconSize: [0, 0], html: inner })
        }).addTo(routeGroup);
      }
      var m = $("chain-msg");
      if (m && !r.chain.length) { m.textContent = "장소 정보 없음"; }
      if (fly && all.length) {
        map.flyToBounds(L.latLngBounds(all), { duration: 0.8, padding: [70, 70], maxZoom: map._drawing.max_zoom });
      }
    }).catch(function (e) {
      if (rseq !== routeSeq) { return; }
      var m = $("chain-msg");
      if (m) { m.textContent = e.status === 404 ? "이 항목은 삭제되었습니다" : "위치를 불러오지 못했습니다"; }
    });
  }

  /* 열린 경로·사슬을 확대 이동 없이 다시 그린다 */
  function redrawOverlay() {
    if (!overlay || selectedId !== overlay.itemId) { return; }
    if (overlay.kind === "route") { showRoute(overlay.itemId, false); }
    else { showChain(overlay.itemId, false); }
  }

  /* 선 위 일정한 화면 간격마다 진행 방향 삼각형(확대 단계가 바뀔 때만 다시 놓는다) */
  function drawArrows() {
    arrowLayers.forEach(function (l) { routeGroup.removeLayer(l); });
    arrowLayers = [];
    if (!routeLatLngs) { return; }
    var pts = routeLatLngs.map(function (p) { return map.latLngToLayerPoint(p); });
    var carry = ARROW_GAP / 2;
    for (var i = 1; i < pts.length && arrowLayers.length < ARROW_MAX; i++) {
      var a = pts[i - 1], b = pts[i], len = a.distanceTo(b);
      if (len === 0) { continue; }
      var ux = (b.x - a.x) / len, uy = (b.y - a.y) / len, d = carry;
      while (d <= len && arrowLayers.length < ARROW_MAX) {
        var cx = a.x + ux * d, cy = a.y + uy * d;
        var tri = [[cx + ux * 9, cy + uy * 9], [cx - ux * 9 - uy * 8, cy - uy * 9 + ux * 8],
                   [cx - ux * 9 + uy * 8, cy - uy * 9 - ux * 8]].map(function (q) { return map.layerPointToLatLng(q); });
        arrowLayers.push(L.polygon(tri, { renderer: routeRenderer, interactive: false, stroke: false,
          fillColor: ARROW_COLOR, fillOpacity: 1, className: "route-arrow" }).addTo(routeGroup));
        d += ARROW_GAP;
      }
      carry = d - len;
    }
  }

  /* ---------------------------------------------------------------- 저장소 반영 */
  function ids(list) { return list || []; }
  function anyIn(list, set) { return ids(list).some(function (x) { return set.has(typeof x === "object" ? x.id : x); }); }
  function any(list) { return ids(list).length > 0; }

  /* 열린 정보창·사슬과 관련된 장소 id(고른 장소, 사슬의 장소, 판넬이 든 전기실) */
  function chainPlaceIds() {
    var s = new Set();
    if (shown) {
      if (shown.power_place_id != null) { s.add(shown.power_place_id); }
      if (shown.signal_place_id != null) { s.add(shown.signal_place_id); }
    }
    if (chainInfo) { chainInfo.chain.forEach(function (c) { s.add(c.id); }); }
    return s;
  }

  function panelTouched(c) {
    if (!shown) { return false; }
    var up = c.upserts || {}, del = c.deletes || {}, det = c.detail || {};
    var me = new Set([shown.id]);
    if (anyIn(det.items, me) || anyIn(up.items, me) || anyIn(del.items, me)) { return true; }
    if (c.stock_changed) { return true; }
    if (shown.group) {
      var g = new Set([shown.group.id]);
      if (anyIn(det.groups, g) || anyIn(up.groups, g) || anyIn(del.groups, g)) { return true; }
    }
    var places = chainPlaceIds();
    if (anyIn(det.places, places) || anyIn(up.places, places) || anyIn(del.places, places)) { return true; }
    var st = shown.storage;
    if (st && st.warehouse_id != null) {
      var w = new Set([st.warehouse_id]);
      if (anyIn(up.warehouses, w) || anyIn(del.warehouses, w)) { return true; }
    }
    return false;
  }

  function overlayTouched(c) {
    if (!overlay) { return false; }
    var up = c.upserts || {}, del = c.deletes || {};
    if (any(up.nodes) || any(del.nodes) || any(up.edges) || any(del.edges)) { return true; }
    if (overlay.kind === "route") { return any(up.warehouses) || any(del.warehouses); }
    var places = chainPlaceIds();
    return anyIn(up.places, places) || anyIn(del.places, places);
  }

  function onStoreChange(c) {
    if (!started || suspended) { return; }
    var up = c.upserts || {}, del = c.deletes || {};
    var areas = any(up.areas) || any(del.areas);
    if (areas) {
      if (fixLevel()) { flyToLevel(); }
      applyLevel();
    }
    if (areas || any(up.items) || any(del.items)) { redrawItems(); }
    var panel = panelTouched(c), over = overlayTouched(c);
    if (panel) { refreshPanel().then(function (ok) { if (ok && overlay) { redrawOverlay(); } }); }
    else if (over) { redrawOverlay(); }
  }

  /* 저장소가 전부 다시 받았다: 단계·점·정보창을 모두 맞춘다 */
  function onStoreReset() {
    if (!started || suspended) { return; }
    if (fixLevel()) { flyToLevel(); }
    applyLevel();
    redrawItems();
    if (shown) { refreshPanel().then(function (ok) { if (ok && overlay) { redrawOverlay(); } }); }
  }

  /* ---------------------------------------------------------------- 검색 */
  function setupSearch() {
    var q = $("q"), box = $("results"), seq = 0, timer = null;

    function hide() { box.hidden = true; box.textContent = ""; }

    function run(text) {
      var my = ++seq;
      api("/api/search?q=" + encodeURIComponent(text)).then(function (list) {
        if (my !== seq) { return; }
        box.textContent = "";
        if (!list.length) { box.appendChild(el("li", "empty", "찾는 결과가 없습니다")); }
        list.forEach(function (it) {
          var li = el("li");
          li.appendChild(el("b", "", it.tag ? UI.itemLabel(it) : "(이름 없음)"));
          var sub = [it.part_no, it.placed === false ? "도면 위치 없음" : (area(it.area_id) || {}).name]
            .filter(Boolean).join(" · ");
          if (sub) { li.appendChild(el("small", "", sub)); }
          li.addEventListener("click", function () { hide(); q.blur(); goToItem(it); });
          box.appendChild(li);
        });
        box.hidden = false;
      }).catch(hide);
    }

    q.addEventListener("input", function () {          // 120ms 모아서 묻는다
      clearTimeout(timer);
      var text = q.value.trim();
      if (!text) { seq++; hide(); return; }
      timer = setTimeout(function () { run(text); }, SEARCH_MS);
    });
    q.addEventListener("focus", function () { if (box.children.length) { box.hidden = false; } });
    window.__closeSearch = function () {
      if (box.hidden) { return false; }
      hide(); q.blur(); return true;
    };
  }

  function goToItem(it) {
    if (it.placed === false || it.x == null || it.y == null) {
      selectItem(it.id, false);
      toast("도면 위치 없음");
      return;
    }
    var a = area(it.area_id), line = null, eq = null;
    if (a) {
      if (isEq(a)) { eq = a.id; line = parentOf(a); } else { line = a.id; }
    }
    if (line !== lineId || eq !== eqId || groupId != null) { setLevel(line, eq, { fly: false }); }
    selectItem(it.id, true);
  }

  /* ---------------------------------------------------------------- Esc */
  function onKey(e) {
    if (e.key !== "Escape" || suspended) { return; }
    if (!$("photo-overlay").hidden) { closeOverlay(); return; }
    if (window.__closeSearch && window.__closeSearch()) { return; }
    if (closePanel(false)) { return; }
    if (eqId != null) { setLevel(parentOf(area(eqId)), null, { fly: true }); }
    else if (lineId != null) { setLevel(null, null, { fly: true }); }
  }

  /* ---------------------------------------------------------------- 멈춤·다시 */
  function suspend() {
    if (!started || suspended) { return Promise.resolve(); }
    closePanel(true);
    suspended = true;
    detachLayers();
    currentItems = [];
    visibleIds = new Set();
    $("crumbs").hidden = true;
    $("search").hidden = true;
    return Promise.resolve();
  }

  function resume() {
    if (!started || !suspended) { return Promise.resolve(); }
    suspended = false;
    $("crumbs").hidden = false;
    $("search").hidden = false;
    attachLayers();
    fixLevel();
    return setLevel(lineId, eqId, { keepPanel: true, fly: false });
  }

  window.MapViewer = {
    start: function (m, d) {
      if (!m || !d || !d.drawing) { noDrawing(); return; }
      begin(m);
    },
    suspend: suspend,
    resume: resume,
    level: function () { return { line: lineId, equipment: eqId, item: selectedId }; }
  };

  if (window.MAP_AUTOSTART !== false) { autostart(); }
})();
