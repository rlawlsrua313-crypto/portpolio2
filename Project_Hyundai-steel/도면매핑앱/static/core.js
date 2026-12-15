/* 자료 저장소(MapStore)와 지도 도우미(MapApi). 서버와 "바뀐 것만" 맞추고, 바뀐 줄을 이벤트로 알린다.
   종류(type): areas items places groups warehouses nodes edges. 전부 window 에 둔다(빌드 없이 <script> 로 읽는다). */
(function () {
  "use strict";

  var TYPES = ["areas", "items", "places", "groups", "warehouses", "nodes", "edges"];
  var RESYNC_MS = 300000;
  var CHUNK = 50;

  /* ---------------------------------------------------------------- MapApi */

  /* JSON 요청. 실패하면 status·data(받은 JSON)가 달린 Error 를 던진다. */
  function api(url, options) {
    return fetch(url, options).then(function (r) {
      return r.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!r.ok) {
          var err = new Error((data && data.error) || ("요청 실패 " + r.status));
          err.status = r.status;
          err.data = data;                 // 서버가 함께 준 것(예: 그룹 넣기 409 의 conflicts)
          throw err;
        }
        return data;
      });
    });
  }

  /* 도면 그림(최대 확대 단계) 픽셀 좌표 <-> 지도 좌표 */
  function toLatLng(map, x, y) {
    return map.unproject([x, y], map._drawing.max_zoom);
  }

  function toXY(map, latlng) {
    var p = map.project(latlng, map._drawing.max_zoom);
    return [p.x, p.y];
  }

  function drawingBounds(map) {
    var d = map._drawing;
    return L.latLngBounds(toLatLng(map, 0, d.height), toLatLng(map, d.width, 0));
  }

  function tileUrl(drawing) {
    return "/tiles/{z}/{x}/{y}.png?v=" + encodeURIComponent((drawing && drawing.updated_at) || "0");
  }

  function createMap(el, drawing) {
    var map = L.map(el, {
      crs: L.CRS.Simple,
      minZoom: -2,
      maxZoom: drawing.max_zoom + 1,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
      attributionControl: false,
      doubleClickZoom: false,
      zoomControl: false,
      preferCanvas: true
    });
    L.control.zoom({ position: "bottomleft" }).addTo(map);
    map._drawing = drawing;
    var bounds = drawingBounds(map);
    L.tileLayer(tileUrl(drawing), {
      minZoom: 0,
      maxZoom: drawing.max_zoom + 1,
      maxNativeZoom: drawing.max_zoom,
      bounds: bounds,
      noWrap: true
    }).addTo(map);
    map.fitBounds(bounds);
    return map;
  }

  window.MapApi = {
    api: api, toLatLng: toLatLng, toXY: toXY, drawingBounds: drawingBounds,
    tileUrl: tileUrl, createMap: createMap
  };

  /* ---------------------------------------------------------------- MapStore */

  var tables = {};
  var listeners = { change: [], reset: [], drawing: [] };
  var syncing = null;
  var again = false;
  var loaded = false;

  function clearTables() {
    TYPES.forEach(function (t) { tables[t] = new Map(); });
  }
  clearTables();

  function emit(name, payload) {
    listeners[name].slice().forEach(function (fn) {
      try { fn(payload); } catch (e) { setTimeout(function () { throw e; }); }
    });
  }

  function emptyChange() {
    return { upserts: {}, deletes: {}, detail: {}, stock_changed: false };
  }

  function sameRow(a, b) {
    var ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) { return false; }
    for (var i = 0; i < ka.length; i++) {
      if (JSON.stringify(a[ka[i]]) !== JSON.stringify(b[ka[i]])) { return false; }
    }
    return true;
  }

  /* 서버가 준 전체 모양을 {type: [row]} 로 */
  function fromServer(m, items) {
    return {
      areas: m.areas || [], items: items || [], places: m.places || [], groups: m.groups || [],
      warehouses: m.warehouses || [], nodes: (m.walk && m.walk.nodes) || [], edges: (m.walk && m.walk.edges) || []
    };
  }

  /* 먼저 seq, 그다음 자료(그 사이 바뀐 것은 다음 sync 가 다시 준다) */
  function fetchAll() {
    return api("/api/session").then(function (s) {
      return Promise.all([api("/api/map"), api("/api/items")]).then(function (r) {
        return { seq: s.seq, map: r[0], items: r[1] };
      });
    });
  }

  function load() {
    return fetchAll().then(function (f) {
      var rows = fromServer(f.map, f.items);
      clearTables();
      TYPES.forEach(function (t) {
        rows[t].forEach(function (r) { tables[t].set(r.id, r); });
      });
      Store.drawing = f.map.drawing || null;
      Store.serverUrl = f.map.server_url || "";
      Store.seq = f.seq;
      loaded = true;
    });
  }

  function drawingKey(d) { return d ? [d.updated_at, d.width, d.height].join("|") : ""; }

  function applyChange(d) {
    var up = d.upserts || {}, del = d.deletes || {};
    TYPES.forEach(function (t) {
      (up[t] || []).forEach(function (r) { tables[t].set(r.id, r); });
      (del[t] || []).forEach(function (id) { tables[t].delete(id); });
    });
  }

  function hasAny(d) {
    var found = d.stock_changed;
    ["upserts", "deletes", "detail"].forEach(function (k) {
      var o = d[k] || {};
      Object.keys(o).forEach(function (t) { if (o[t] && o[t].length) { found = true; } });
    });
    return !!found;
  }

  function syncOnce() {
    return api("/api/changes?since=" + Store.seq).then(function (d) {
      if (d.full) {
        var before = drawingKey(Store.drawing);
        return load().then(function () { emit(drawingKey(Store.drawing) !== before ? "drawing" : "reset"); });
      }
      if (d.drawing_changed) {                      // 늘 최신 전체 상태를 가진 채로 알린다
        return load().then(function () { emit("drawing"); });
      }
      Store.seq = d.seq;
      applyChange(d);
      if (hasAny(d)) {
        emit("change", {
          upserts: d.upserts, deletes: d.deletes, detail: d.detail, stock_changed: d.stock_changed
        });
      }
    });
  }

  /* 동시에 하나만. 진행 중에 또 부르면 끝난 뒤 한 번 더(다시 하는 중에 또 부르면 또 한 번). */
  function sync() {
    if (syncing) { again = true; return syncing; }
    function loop() {
      again = false;
      return syncOnce().then(function () { if (again) { return loop(); } });
    }
    var p = loop().then(function () { syncing = null; }, function (e) { syncing = null; again = false; throw e; });
    syncing = p;
    return p;
  }

  function idle() {
    return new Promise(function (res) {
      if (window.requestIdleCallback) { window.requestIdleCallback(function () { res(); }, { timeout: 200 }); }
      else { setTimeout(res, 0); }
    });
  }

  /* 서버 전체와 비교해 다른 줄만 "change" 로. 50줄씩 나눠 훑는다. */
  function resync() {
    var wait = syncing ? syncing.catch(function () {}) : Promise.resolve();
    var startSeq;
    return wait.then(function () {
      startSeq = Store.seq;
      return fetchAll();
    }).then(function (f) {
      if (Store.seq !== startSeq) { return; }       // 그 사이 sync 가 더 새 값을 넣었다
      var rows = fromServer(f.map, f.items);
      var ch = emptyChange(), any = false;
      var jobs = [];
      TYPES.forEach(function (t) {
        var seen = {};
        for (var i = 0; i < rows[t].length; i += CHUNK) { jobs.push([t, rows[t].slice(i, i + CHUNK), seen]); }
        jobs.push([t, null, seen]);
      });
      var chain = Promise.resolve();
      jobs.forEach(function (j) {
        chain = chain.then(idle).then(function () {
          var t = j[0];
          if (j[1]) {
            j[1].forEach(function (r) {
              j[2][r.id] = true;
              var cur = tables[t].get(r.id);
              if (!cur || !sameRow(cur, r)) { (ch.upserts[t] = ch.upserts[t] || []).push(r); any = true; }
            });
          } else {
            tables[t].forEach(function (r, id) {
              if (!j[2][id]) { (ch.deletes[t] = ch.deletes[t] || []).push(id); any = true; }
            });
          }
        });
      });
      return chain.then(function () {
        if (Store.seq !== startSeq) { return; }
        var oldV = Store.drawing && Store.drawing.updated_at;
        var newV = f.map.drawing && f.map.drawing.updated_at;
        if (any) { applyChange(ch); }
        if (oldV !== newV) { Store.drawing = f.map.drawing || null; emit("drawing"); return; }
        if (any) { emit("change", ch); }
      });
    });
  }

  /* 서버 전체를 바로 다시 받아 그대로 믿는다(저장 못 한 미리 반영을 버릴 때). 진행 중인 sync 를 기다린 뒤 */
  function reload() {
    var wait = syncing ? syncing.catch(function () {}) : Promise.resolve();
    return wait.then(function () {
      var before = drawingKey(Store.drawing);
      return load().then(function () { emit(drawingKey(Store.drawing) !== before ? "drawing" : "reset"); });
    });
  }

  function applyRow(type, row) {
    tables[type].set(row.id, row);
    var up = {};
    up[type] = [row];
    emit("change", { upserts: up, deletes: {}, detail: {}, stock_changed: false });
  }

  function noteSeq(seq) {
    if (!loaded || seq === Store.seq) { return; }
    sync().catch(function () {});
  }

  var Store = {
    seq: 0, drawing: null, serverUrl: "",
    load: load, reload: reload, sync: sync, resync: resync, applyRow: applyRow, noteSeq: noteSeq,
    get: function (type, id) { return tables[type].get(id); },
    all: function (type) {
      var out = [];
      tables[type].forEach(function (r) { out.push(r); });
      return out.sort(function (a, b) { return a.id - b.id; });
    },
    on: function (name, fn) { if (listeners[name]) { listeners[name].push(fn); } },
    off: function (name, fn) {
      var l = listeners[name];
      if (l && l.indexOf(fn) >= 0) { l.splice(l.indexOf(fn), 1); }
    }
  };
  window.MapStore = Store;

  /* 안전장치: 5분마다, 그리고 화면이 다시 보일 때 */
  function safeResync() { if (loaded) { resync().catch(function () {}); } }
  setInterval(safeResync, RESYNC_MS);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") { safeResync(); }
  });
})();
