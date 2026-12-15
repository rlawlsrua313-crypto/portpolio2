/* 보기 화면: 도면 -> 라인 -> 설비 -> 모터·센서 -> 정보창 -> 자재 위치 경로.
   window.MapViewer 로 지도·데이터를 받아 시작/새로고침/잠시 멈춤을 할 수 있다(편집 화면과 지도를 나눠 쓴다).
   window.MAP_AUTOSTART === false 이면 스스로 지도를 만들지 않는다. */
(function () {
  "use strict";

  var COLORS = { motor: "#1d6fdc", sensor: "#2e9e4f" };
  var ROUTE_COLOR = "#ef6c00";
  var LABEL_MAX = 80;

  var map = null;
  var data = null;
  var canvas = null;           // 구역과 점이 같이 쓰는 canvas 그림판
  var areaLayers = {};         // 구역 id -> L.Polygon
  var itemGroup = L.layerGroup();
  var labelGroup = L.layerGroup();
  var areaById = {};           // 구역 id -> 구역
  var lineId = null;           // 지금 보는 라인 (없으면 null)
  var eqId = null;             // 지금 보는 설비 (없으면 null)
  var suspended = false;
  var started = false;
  var currentItems = [];       // [{id, kind, tag, x, y, latlng}]
  var selectedId = null;
  var shownId = null;          // 정보창에 실제로 그려진 항목(없으면 null)
  var blinker = null;
  var routeGroup = L.layerGroup();
  var routeInfo = null;        // {latlngs}
  var loadSeq = 0;
  var selectSeq = 0;
  var routeSeq = 0;
  var routeRenderer = null;
  var crumbsEl = null;

  var $ = function (id) { return document.getElementById(id); };

  /* 마름모 점(센서): canvas 원 점을 마름모로 그린다 */
  L.Canvas.include({
    _updateDiamond: function (layer) {
      if (layer._empty()) { return; }
      var p = layer._point, r = Math.max(Math.round(layer._radius), 1) + 2, ctx = this._ctx;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - r);
      ctx.lineTo(p.x + r, p.y);
      ctx.lineTo(p.x, p.y + r);
      ctx.lineTo(p.x - r, p.y);
      ctx.closePath();
      this._fillStroke(ctx, layer);
    }
  });
  var DiamondMarker = L.CircleMarker.extend({
    _updatePath: function () { this._renderer._updateDiamond(this); }
  });

  var toastTimer = null;
  function showToast(text) {
    var t = $("toast");
    t.textContent = text;
    t.className = "";
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4000);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text != null) { e.textContent = text; }
    return e;
  }

  function ll(x, y) { return toLatLng(map, x, y); }

  /* ---------------------------------------------------------------- 시작 */
  function autostart() {
    api("/api/map").then(function (d) {
      if (!d.drawing) {
        $("no-drawing").hidden = false;
        $("search").hidden = true;
        return;
      }
      begin(createMap($("map"), d.drawing), d);
    }).catch(function (e) {
      $("no-drawing").textContent = "불러오지 못했습니다: " + e.message;
      $("no-drawing").hidden = false;
    });
  }

  function begin(m, d) {
    if (started) { return; }
    started = true;
    map = m;
    data = d;
    crumbsEl = $("crumbs");
    canvas = L.canvas({ padding: 0.5 });
    routeRenderer = L.svg();
    buildAreas();
    itemGroup.addTo(map);
    labelGroup.addTo(map);
    routeGroup.addTo(map);
    map.on("moveend zoomend", function () { refreshLabels(); drawArrows(); });
    document.addEventListener("keydown", onKey);
    $("photo-overlay").addEventListener("click", closeOverlay);
    setupSearch();
    window.__view = {
      map: map,
      areaCenter: function (id) { return areaLayers[id].getBounds().getCenter(); },
      items: function () { return currentItems; },
      itemPoint: function (id) {
        var it = currentItems.filter(function (i) { return i.id === id; })[0];
        return it ? map.latLngToContainerPoint(it.latlng) : null;
      },
      selectedId: function () { return selectedId; }
    };
    setLevel(null, null, { fly: false });
  }

  function buildAreas() {
    Object.keys(areaLayers).forEach(function (id) {
      if (map.hasLayer(areaLayers[id])) { map.removeLayer(areaLayers[id]); }
    });
    areaLayers = {};
    areaById = {};
    data.areas.forEach(addArea);
  }

  function addArea(a) {
    areaById[a.id] = a;
    if (!a.points || a.points.length < 3) { return; }
    var color = a.color || "#888888";
    var poly = L.polygon(a.points.map(function (p) { return ll(p[0], p[1]); }), {
      renderer: canvas, color: color, weight: 2, fillColor: color, fillOpacity: 0.15
    });
    poly.bindTooltip(el("span", "", a.name || ""), { permanent: true, direction: "center", className: "area-label" });
    poly.on("click", function () { onAreaClick(a); });
    areaLayers[a.id] = poly;
  }

  function isEq(a) { return !!a && a.kind === "equipment"; }

  function parentOf(a) {
    return a && a.parent_id != null && areaById[a.parent_id] && !isEq(areaById[a.parent_id]) ? a.parent_id : null;
  }

  function onAreaClick(a) {
    if (suspended) { return; }
    if (isEq(a)) { setLevel(parentOf(a), a.id, { fly: true }); }
    else { setLevel(a.id, null, { fly: true }); }
  }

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
      var eq = areaById[eqId], par = parentOf(eq);
      if (a.id === eqId) { return "main"; }
      if (par != null && a.id === par) { return "ctx"; }
      if (isEq(a) && parentOf(a) === par && par != null) { return "sib"; }
      return null;
    }
    if (lineId != null) {
      if (a.id === lineId) { return "ctx"; }
      if (isEq(a) && parentOf(a) === lineId) { return "child"; }
      return null;
    }
    if (!isEq(a) || parentOf(a) == null) { return "top"; }
    return null;
  }

  function applyLevel() {
    data.areas.forEach(function (a) {
      var layer = areaLayers[a.id];
      if (!layer) { return; }
      var r = suspended ? null : roleOf(a);
      if (!r) {
        if (map.hasLayer(layer)) { map.removeLayer(layer); }
        return;
      }
      var st = STYLE[r];
      layer.options.interactive = st.click;
      layer.setStyle({ weight: st.weight, fillOpacity: st.fillOpacity, opacity: st.opacity });
      if (!map.hasLayer(layer)) { layer.addTo(map); }
      if (r === "child" || r === "sib" || r === "main") { layer.bringToFront(); }
    });
    renderCrumbs();
  }

  function renderCrumbs() {
    if (!crumbsEl) { return; }
    crumbsEl.textContent = "";
    var steps = [{ name: "전체", line: null, eq: null }];
    var eq = eqId != null ? areaById[eqId] : null;
    var lid = lineId != null ? lineId : (eq ? parentOf(eq) : null);
    if (lid != null && areaById[lid]) { steps.push({ name: areaById[lid].name || "", line: lid, eq: null }); }
    if (eq) { steps.push({ name: eq.name || "", line: lid, eq: eq.id }); }
    steps.forEach(function (st, i) {
      if (i) { crumbsEl.appendChild(el("span", "sep", " › ")); }
      var b = el("button", "crumb" + (i === steps.length - 1 ? " cur" : ""), st.name);
      b.type = "button";
      b.addEventListener("click", function () { if (!suspended) { setLevel(st.line, st.eq, { fly: true }); } });
      crumbsEl.appendChild(b);
    });
  }

  function levelBounds() {
    var b = null;
    function add(id) {
      if (areaLayers[id]) { b = b ? b.extend(areaLayers[id].getBounds()) : L.latLngBounds(areaLayers[id].getBounds().getSouthWest(), areaLayers[id].getBounds().getNorthEast()); }
    }
    if (eqId != null) { add(eqId); }
    else if (lineId != null) {
      add(lineId);
      data.areas.forEach(function (a) { if (isEq(a) && parentOf(a) === lineId) { add(a.id); } });
    }
    return b;
  }

  function flyToLevel() {
    var b = levelBounds();
    if (b) { map.flyToBounds(b, { duration: 0.6, padding: [30, 30] }); }
    else { map.flyToBounds(drawingBounds(map), { duration: 0.6 }); }
  }

  /* ---------------------------------------------------------------- 단계 */
  function clearItems() {
    itemGroup.clearLayers();
    labelGroup.clearLayers();
    currentItems = [];
  }

  function renderItems(list) {
    clearItems();
    var layers = list.map(function (it) {
      it.latlng = ll(it.x, it.y);
      var Cls = it.kind === "sensor" ? DiamondMarker : L.CircleMarker;
      var m = new Cls(it.latlng, {
        renderer: canvas, radius: 7, color: "#fff", weight: 1.5, opacity: 1,
        fillColor: COLORS[it.kind] || COLORS.motor, fillOpacity: 1
      });
      m.on("click", function () { selectItem(it.id, true); });
      return m;
    });
    currentItems = list;
    layers.forEach(function (m) { itemGroup.addLayer(m); });
    refreshLabels();
  }

  function refreshLabels() {
    labelGroup.clearLayers();
    if (!map || suspended || !currentItems.length) { return; }
    var b = map.getBounds();
    var vis = currentItems.filter(function (it) { return b.contains(it.latlng); });
    if (vis.length > LABEL_MAX) { return; }
    vis.forEach(function (it) {
      L.marker(it.latlng, {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: "", iconSize: [0, 0], html: el("div", "tag-label", it.tag || "") })
      }).addTo(labelGroup);
    });
  }

  function itemsUrl() {
    var id = eqId != null ? eqId : lineId;
    return id != null ? "/api/area/" + id + "/items" : "/api/unassigned";
  }

  /* 단계를 바꾸고 그 단계의 점을 그린다. 점을 먼저 그리고 확대는 이어서 한다.
     o.fly: 확대 이동, o.keepPanel: 정보창 유지. 오래된 요청은 버리고 false 를 돌려준다. */
  function setLevel(line, eq, o) {
    o = o || {};
    var t0 = performance.now();
    var seq = ++loadSeq;
    if (!o.keepPanel) { closePanel(true); }
    lineId = line;
    eqId = eq;
    applyLevel();
    if (o.fly) { flyToLevel(); }
    return api(itemsUrl()).then(function (list) {
      if (seq !== loadSeq) { return false; }
      if (suspended) { return true; }
      renderItems(list);
      window.__lastAreaRenderMs = performance.now() - t0;
      return true;
    }).catch(function () {
      if (seq !== loadSeq) { return false; }
      clearItems();
      showToast("불러오기 실패 — 다시 눌러 주세요");
      return false;
    });
  }

  /* ---------------------------------------------------------------- 점 선택·정보창 */
  function clearBlink() {
    if (blinker) { map.removeLayer(blinker); blinker = null; }
  }

  function placeBlinker(latlng) {
    clearBlink();
    blinker = L.marker(latlng, {
      interactive: false, keyboard: false, zIndexOffset: 1000,
      icon: L.divIcon({ className: "blink-marker", iconSize: [26, 26], html: "<span></span>" })
    }).addTo(map);
  }

  function clearRoute() {
    routeSeq++;
    routeGroup.clearLayers();
    routeInfo = null;
  }

  function selectItem(id, fly) {
    var seq = ++selectSeq;
    clearRoute();
    selectedId = id;
    return api("/api/item/" + id).then(function (d) {
      if (seq !== selectSeq) { return; }
      openPanel();
      renderPanel(d);
      shownId = d.id != null ? d.id : id;
      var latlng = ll(d.x, d.y);
      placeBlinker(latlng);
      if (fly) {
        map.flyTo(latlng, Math.max(map.getZoom(), data.drawing.max_zoom), { duration: 0.6 });
      }
    }).catch(function (e) {
      if (seq !== selectSeq) { return; }
      openPanel();
      var p = $("panel");
      p.textContent = "";
      p.appendChild(el("p", "route-msg", "불러오지 못했습니다: " + e.message));
      p.appendChild(closeButton());
    });
  }

  function openPanel() {
    document.body.classList.add("panel-open");
    $("panel").hidden = false;
    map.invalidateSize({ pan: false });
  }

  /* fast=true 이면 확대 이동 없이 정리만 한다 */
  function closePanel(fast) {
    var wasOpen = !$("panel").hidden;
    selectSeq++;
    selectedId = null;
    shownId = null;
    clearBlink();
    clearRoute();
    if (!wasOpen) { return false; }
    $("panel").hidden = true;
    document.body.classList.remove("panel-open");
    map.invalidateSize({ pan: false });
    if (!fast && (lineId != null || eqId != null)) { flyToLevel(); }
    return true;
  }

  function closeButton() {
    var b = el("button", "close", "닫기 ✕");
    b.type = "button";
    b.addEventListener("click", function () { closePanel(false); });
    return b;
  }

  function section(panel, title) {
    panel.appendChild(el("h2", "", title));
  }

  function renderPanel(d) {
    var p = $("panel");
    p.textContent = "";
    var head = el("div", "head");
    head.appendChild(el("h1", "", d.tag || "(이름 없음)"));
    head.appendChild(el("span", "kind" + (d.kind === "sensor" ? " sensor" : ""), d.kind === "sensor" ? "센서" : "모터"));
    head.appendChild(closeButton());
    p.appendChild(head);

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

    var upd = lastUpdatedHtml(d.updated_at, d.updated_by);
    if (d.specs && d.specs.length) {
      section(p, "사양");
      if (upd) { var u1 = el("div"); u1.innerHTML = upd; p.appendChild(u1.firstChild); }
      var shown = d.specs.filter(function (s) { return s.value != null && String(s.value).trim() !== ""; });
      if (!shown.length) { p.appendChild(el("div", "muted", "등록된 사양 없음")); }
      var tb = el("table", "specs");
      shown.forEach(function (s) {
        var tr = el("tr");
        tr.appendChild(el("td", "", s.label));
        tr.appendChild(el("td", "", s.value));
        tb.appendChild(tr);
      });
      if (shown.length) { p.appendChild(tb); }
    }

    if (upd && !(d.specs && d.specs.length)) {
      var u2 = el("div"); u2.innerHTML = upd; p.appendChild(u2.firstChild);
    }

    section(p, "품번");
    p.appendChild(el("div", d.part_no ? "" : "muted", d.part_no || "품번 없음"));
    if (d.note) { p.appendChild(el("div", "muted", d.note)); }

    section(p, "예비품");
    var sw = el("div");
    sw.innerHTML = stockHtml(d.stock, d.stock_fetched_at, new Date());
    p.appendChild(sw);

    section(p, "보관 위치");
    var st = d.storage;
    var assigned = !!(st && st.warehouse_id != null && st.warehouse_name);
    var line = el("div", "wh-line");
    if (assigned) {
      line.textContent = st.warehouse_name + (st.memo ? " · " + st.memo : "");
    } else {
      line.textContent = "창고 미지정";
      line.className = "wh-line muted";
    }
    p.appendChild(line);

    var row = el("div", "route-row");
    var btn = el("button", "route-btn", "자재 위치");
    btn.type = "button";
    var msg = el("span", "route-msg");
    msg.id = "route-msg";
    if (assigned) {
      btn.addEventListener("click", function () { showRoute(d.id); });
    } else {
      btn.disabled = true;
      msg.textContent = "창고 미지정";
    }
    row.appendChild(btn);
    row.appendChild(msg);
    p.appendChild(row);
  }

  /* ---------------------------------------------------------------- 사진 크게 */
  function showPhoto(src) {
    $("photo-overlay").querySelector("img").src = src;
    $("photo-overlay").hidden = false;
  }

  function closeOverlay() {
    $("photo-overlay").hidden = true;
  }

  /* ---------------------------------------------------------------- 경로 */
  function showRoute(itemId) {
    var msg = $("route-msg");
    msg.textContent = "";
    var rseq = ++routeSeq;
    api("/api/route/" + itemId).then(function (r) {
      if (rseq !== routeSeq || selectedId !== itemId) { return; }
      clearRoute();
      routeSeq = rseq + 1;
      var pts = r.points.map(function (p) { return ll(p[0], p[1]); });
      var opts = { renderer: routeRenderer, interactive: true, color: ROUTE_COLOR, weight: 7, opacity: 0.9, lineCap: "round", lineJoin: "round" };
      if (r.no_path) { opts.dashArray = "4 12"; }
      var line = L.polyline(pts, opts).addTo(routeGroup);
      var wh = r.warehouse;
      L.marker(ll(wh.x, wh.y), {
        interactive: false, keyboard: false, zIndexOffset: 900,
        icon: L.divIcon({ className: "", iconSize: [0, 0], html: el("div", "wh-marker", "▣") })
      }).bindTooltip(el("span", "wh-label", wh.name || "창고"), { permanent: true, direction: "right", offset: [18, 0] })
        .addTo(routeGroup);
      routeInfo = { latlngs: pts };
      drawArrows();
      if (r.no_path) { msg.textContent = "통로 미연결 — 직선 표시"; }
      map.flyToBounds(line.getBounds(), { duration: 0.8, padding: [70, 70], maxZoom: data.drawing.max_zoom });
    }).catch(function (e) {
      if (rseq !== routeSeq) { return; }
      msg.textContent = e.status === 404 ? "창고 미지정" : "경로를 불러오지 못했습니다";
    });
  }

  /* 선 위 일정한 화면 간격마다 진행 방향 삼각형 */
  function drawArrows() {
    if (!routeInfo) { return; }
    routeGroup.eachLayer(function (l) { if (l._isArrow) { routeGroup.removeLayer(l); } });
    var pts = routeInfo.latlngs.map(function (p) { return map.latLngToLayerPoint(p); });
    var gap = 70, carry = gap / 2, count = 0;
    for (var i = 1; i < pts.length && count < 300; i++) {
      var a = pts[i - 1], b = pts[i];
      var len = a.distanceTo(b);
      if (len === 0) { continue; }
      var ang = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI + 90;
      var d = carry;
      while (d <= len && count < 300) {
        var t = d / len;
        var pos = map.layerPointToLatLng(L.point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t));
        var inner = el("div", "arrow");
        inner.style.transform = "rotate(" + ang + "deg)";
        var mk = L.marker(pos, {
          interactive: false, keyboard: false,
          icon: L.divIcon({ className: "", iconSize: [0, 0], html: inner })
        });
        mk._isArrow = true;
        mk.addTo(routeGroup);
        count++;
        d += gap;
      }
      carry = d - len;
    }
  }

  /* ---------------------------------------------------------------- 검색 */
  function setupSearch() {
    var q = $("q"), box = $("results"), timer = null, seq = 0;

    function hide() { box.hidden = true; box.textContent = ""; }

    q.addEventListener("input", function () {
      clearTimeout(timer);
      var text = q.value.trim();
      if (!text) { seq++; hide(); return; }
      timer = setTimeout(function () {
        var my = ++seq;
        api("/api/search?q=" + encodeURIComponent(text)).then(function (list) {
          if (my !== seq) { return; }
          box.textContent = "";
          if (!list.length) {
            box.appendChild(el("li", "empty", "찾는 결과가 없습니다"));
          }
          list.forEach(function (it) {
            var li = el("li");
            li.appendChild(document.createTextNode(it.tag || "(이름 없음)"));
            var sub = [it.part_no, (areaById[it.area_id] || {}).name].filter(Boolean).join(" · ");
            if (sub) { li.appendChild(el("small", "", sub)); }
            li.addEventListener("click", function () { hide(); q.blur(); goToItem(it); });
            box.appendChild(li);
          });
          box.hidden = false;
        }).catch(hide);
      }, 200);
    });
    q.addEventListener("focus", function () { if (box.children.length) { box.hidden = false; } });
    window.__closeSearch = function () {
      if (box.hidden) { return false; }
      hide(); q.blur(); return true;
    };
  }

  function goToItem(it) {
    var a = areaById[it.area_id], line = null, eq = null;
    if (a) {
      if (isEq(a)) { eq = a.id; line = parentOf(a); } else { line = a.id; }
    }
    var ready;
    if (line === lineId && eq === eqId && currentItems.length) {
      loadSeq++;
      ready = Promise.resolve(true);
    } else {
      ready = setLevel(line, eq, { fly: false });
    }
    var my = loadSeq;
    ready.then(function (ok) {
      if (!ok || my !== loadSeq) { return; }
      if (!currentItems.some(function (i) { return i.id === it.id; })) {
        renderItems(currentItems.concat([{ id: it.id, kind: it.kind, tag: it.tag, x: it.x, y: it.y }]));
      }
      return selectItem(it.id, true);
    });
  }

  /* ---------------------------------------------------------------- Esc */
  function onKey(e) {
    if (e.key !== "Escape" || suspended) { return; }
    if (!$("photo-overlay").hidden) { closeOverlay(); return; }
    if (window.__closeSearch && window.__closeSearch()) { return; }
    if (closePanel(false)) { return; }
    if (eqId != null) { setLevel(parentOf(areaById[eqId]), null, { fly: true }); }
    else if (lineId != null) { setLevel(null, null, { fly: true }); }
  }

  /* ---------------------------------------------------------------- 새로고침·멈춤 */
  function reload(d) {
    if (!started) { return Promise.resolve(); }
    data = d;
    buildAreas();
    var fallback = false;
    if (eqId != null) {
      var eq = areaById[eqId];
      if (isEq(eq)) { lineId = parentOf(eq); }
      else { eqId = null; fallback = true; }
    }
    if (eqId == null && lineId != null) {
      var ln = areaById[lineId];
      if (!ln || isEq(ln)) { lineId = null; fallback = true; }
    }
    var p = setLevel(lineId, eqId, { keepPanel: true, fly: false });
    if (fallback && !suspended) { flyToLevel(); }
    return p.then(function () { return refreshPanel(); });
  }

  /* 정보창이 열려 있을 때만 그 항목을 다시 읽는다. 진행 중인 항목 선택은 취소하지 않는다. */
  function refreshPanel() {
    if (shownId == null || selectedId !== shownId) { return Promise.resolve(); }
    var id = shownId, seq = selectSeq;
    return api("/api/item/" + id).then(function (d) {
      if (seq !== selectSeq || shownId !== id) { return; }
      var panel = $("panel"), top = panel.scrollTop;
      renderPanel(d);
      panel.scrollTop = top;
      placeBlinker(ll(d.x, d.y));
    }).catch(function (e) {
      if (seq !== selectSeq || shownId !== id) { return; }
      if (e.status === 404) {
        closePanel(true);
        showToast("이 항목은 삭제되었습니다");
      } else {
        showToast("정보를 새로 읽지 못했습니다");
      }
    });
  }

  function suspend() {
    if (!started || suspended) { return Promise.resolve(); }
    loadSeq++;
    closePanel(true);
    suspended = true;
    applyLevel();
    clearItems();
    $("crumbs").hidden = true;
    $("search").hidden = true;
    return Promise.resolve();
  }

  function resume() {
    if (!started || !suspended) { return Promise.resolve(); }
    suspended = false;
    $("crumbs").hidden = false;
    $("search").hidden = false;
    applyLevel();
    return setLevel(lineId, eqId, { keepPanel: true, fly: false });
  }

  window.MapViewer = {
    start: function (m, d) {
      if (!d || !d.drawing) {
        $("no-drawing").hidden = false;
        $("search").hidden = true;
        return;
      }
      begin(m, d);
    },
    reload: reload,
    suspend: suspend,
    resume: resume,
    level: function () { return { line: lineId, equipment: eqId, item: selectedId }; }
  };

  if (window.MAP_AUTOSTART !== false) { autostart(); }
})();
