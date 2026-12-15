/* 지도 그리기 층. 모터·센서·장소와 이름표는 캔버스 하나에 그리고, 바뀐 줄만 색인·그림을 고쳐 한 번만 다시 그린다.
   끌 때만 그 하나를 캔버스에서 빼 L.marker 로 들어 올린다. 구역·창고·통로는 MapShapes(L.canvas 렌더러).
   저장소(MapStore)의 "change"/"reset"/"drawing" 을 스스로 듣는다. 좌표 x,y 는 도면 픽셀(최대 확대 단계 기준). */
(function () {
  "use strict";

  var FONT = 'Pretendard, "Malgun Gothic", sans-serif';
  var ITEM_SIZE = 14;
  var PLACE_SIZE = 22;
  var HIT_RADIUS = 12;
  var DRAG_PX = 4;
  var CELL = 64;
  var PAD = 0.1;          // 화면 밖으로 더 그려 두는 몫(끄는 동안 가장자리가 비지 않게)
  var EDGE = 40;          // 캔버스 가장자리에 걸친 아이콘·이름표도 그린다
  var SLICE_MS = 4;       // 한 화면 갱신에 그리는 시간. 넘으면 다음 갱신에 이어 그린다
  var WH_COLOR = "#B26A00";  // 창고 구역: 옅은 주황 칠 + 테두리. 경로 대상은 칠 진하게·테두리 2배
  var WH_WEIGHT = 1.5, WH_FILL = 0.12, WH_FILL_EMPH = 0.28;
  var FIRST_SLICE_MS = 30; // 층의 첫 그리기(보이는 것이 없을 때): 열기 기준(멈춤 200ms) 안에서 크게
  var SKIP_PLACE = { elec_panel: true };       // 판넬은 지도에 좌표가 없다

  function emitter(target) {
    var handlers = {};
    target.on = function (name, fn) { (handlers[name] = handlers[name] || []).push(fn); return target; };
    target.off = function (name, fn) {
      var l = handlers[name] || [], i = l.indexOf(fn);
      if (i >= 0) { l.splice(i, 1); }
      return target;
    };
    target.fire = function (name, data) {
      (handlers[name] || []).slice().forEach(function (fn) {
        try { fn(data); } catch (e) { setTimeout(function () { throw e; }); }
      });
    };
  }

  function placedXY(row) {
    return row && typeof row.x === "number" && typeof row.y === "number";
  }

  /* ------------------------------------------------------------ 그림 조각 (모든 층이 함께 쓴다)
     아이콘·이름표를 한 번만 그려 두고 찍는다(글자 테두리 그리기가 가장 비싸다). 이름표는 큰 캔버스 몇 장에
     줄지어 모아 둔다(캔버스 1,000개를 만들지 않게). 조각은 CPU 캔버스(글자 쓰기가 빠르다)이고, 바뀔 때만
     그리는 캔버스 쪽으로 한 번 옮겨진다. */
  var LABEL_FONT = "12px " + FONT;
  var ICON_BOX = 64;          // 형광 그림자·순번 글자까지 들어가는 칸
  var LABEL_H = 22;
  var ATLAS_W = 1024, ATLAS_H = 512;
  var LABEL_MAX = 8000;
  var spriteDpr = 0;
  var icons = new Map();
  var labels = new Map();
  var atlas = null;           // 지금 채우는 장: {c, g, x, y}
  var fontWait = new Set();
  var maxLabelW = 0;          // 만든 이름표 중 가장 넓은 것(부분 다시 그리기 둘레)
  var spriteListeners = [];   // 조각이 바뀌면(늦게 온 글꼴) 다시 그릴 층들
  var measureCtx = document.createElement("canvas").getContext("2d");

  function cpuCanvas(w, h) {
    var c = document.createElement("canvas");
    c.width = w; c.height = h;
    return { c: c, g: c.getContext("2d", { willReadFrequently: true }) };
  }

  function spriteScale() {
    var dpr = window.devicePixelRatio || 1;
    if (dpr !== spriteDpr) { spriteDpr = dpr; icons.clear(); labels.clear(); atlas = null; }
    return dpr;
  }

  function iconSprite(type, kind, o) {
    var dpr = spriteScale();
    var k = type + "|" + kind + "|" + (o.selected ? 1 : 0) + (o.glow ? 1 : 0) + "|" + (o.seqText || "");
    var sp = icons.get(k);
    if (!sp) {
      var n = Math.ceil(ICON_BOX * dpr), cv = cpuCanvas(n, n), half = ICON_BOX / 2;
      cv.g.scale(dpr, dpr);
      var so = { selected: o.selected, glow: o.glow, seqText: o.seqText };
      if (type === "items") { MapIcons.drawItem(cv.g, kind, half, half, ITEM_SIZE, so); }
      else { MapIcons.drawPlace(cv.g, kind, half, half, PLACE_SIZE, so); }
      sp = { c: cv.c, sx: 0, sy: 0, sw: n, sh: n, w: ICON_BOX, h: ICON_BOX, ox: half, oy: half };
      icons.set(k, sp);
    }
    return sp;
  }

  function labelSprite(text) {
    var sp = labels.get(text), dpr = spriteScale();
    if (sp) { return sp; }
    if (labels.size >= LABEL_MAX) { labels.clear(); atlas = null; }
    measureCtx.font = LABEL_FONT;
    var w = Math.min(ATLAS_W / dpr, Math.ceil(measureCtx.measureText(text).width) + 8);
    var pw = Math.ceil(w * dpr), ph = Math.ceil(LABEL_H * dpr);
    if (atlas && atlas.x + pw > atlas.c.width) { atlas.x = 0; atlas.y += ph; }
    if (!atlas || atlas.y + ph > atlas.c.height) {
      atlas = cpuCanvas(Math.ceil(ATLAS_W), Math.ceil(ATLAS_H));
      atlas.x = 0; atlas.y = 0;
    }
    var g = atlas.g;
    g.setTransform(dpr, 0, 0, dpr, atlas.x, atlas.y);
    g.font = LABEL_FONT;
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.lineJoin = "round";
    g.lineWidth = 3.5;
    g.strokeStyle = "rgba(255,255,255,.92)";
    g.strokeText(text, 3, LABEL_H / 2);
    g.fillStyle = "#1b2430";
    g.fillText(text, 3, LABEL_H / 2);
    sp = { c: atlas.c, sx: atlas.x, sy: atlas.y, sw: pw, sh: ph, w: w, h: LABEL_H, ox: 3, oy: LABEL_H / 2 };
    if (w > maxLabelW) { maxLabelW = w; }
    atlas.x += pw;
    labels.set(text, sp);
    if (document.fonts && document.fonts.check && !document.fonts.check(LABEL_FONT, text)) { waitFont(text); }
    return sp;
  }

  /* 글꼴 조각이 아직 안 왔으면 모아서 한 번에 받아 온 뒤, 그 이름표들만 새 글꼴로 다시 만들고 층에 한 번 알린다 */
  var fontBatch = [];
  function waitFont(text) {
    if (fontWait.has(text)) { return; }             // 한 글자 묶음에 한 번만(받기 실패해도 되풀이하지 않게)
    fontWait.add(text);
    fontBatch.push(text);
    if (fontBatch.length > 1) { return; }
    setTimeout(function () {
      var batch = fontBatch;
      fontBatch = [];
      Promise.all(batch.map(function (t) { return document.fonts.load(LABEL_FONT, t).catch(function () {}); }))
        .then(function () {
          batch.forEach(function (t) { labels.delete(t); });
          spriteListeners.slice().forEach(function (fn) { fn(); });
        });
    }, 0);
  }

  /* 한가할 때 이름표 조각을 미리 만들어 둔다(편집 화면 첫 그리기가 1,000개를 한꺼번에 만들지 않게).
     먼저 쓰인 글자 전부의 글꼴 조각을 한 번에 받아 온 뒤 6ms 씩 나눠 만든다. */
  var warmQueue = [], warmSet = new Set(), warming = false;
  var idle = window.requestIdleCallback ? function (fn) { window.requestIdleCallback(fn, { timeout: 1000 }); }
    : function (fn) { setTimeout(fn, 16); };

  function warmLabels(texts) {
    texts.forEach(function (t) {
      if (t && !labels.has(t) && !warmSet.has(t)) { warmSet.add(t); warmQueue.push(t); }
    });
    if (warming || !warmQueue.length) { return; }
    warming = true;
    var chars = {};
    warmQueue.forEach(function (t) { for (var i = 0; i < t.length; i++) { chars[t.charAt(i)] = true; } });
    var ready = document.fonts && document.fonts.load ?
      document.fonts.load(LABEL_FONT, Object.keys(chars).join("")).catch(function () {}) : Promise.resolve();
    ready.then(function () { idle(warmStep); });
  }

  function warmStep() {
    var t0 = performance.now();
    while (warmQueue.length && performance.now() - t0 < 6) {
      var t = warmQueue.shift();
      warmSet.delete(t);
      labelSprite(t);
    }
    if (warmQueue.length) { idle(warmStep); } else { warming = false; }
  }

  function stamp(g, sp, x, y, alpha) {
    g.globalAlpha = alpha;
    g.drawImage(sp.c, sp.sx, sp.sy, sp.sw, sp.sh, Math.round(x - sp.ox), Math.round(y - sp.oy), sp.w, sp.h);
  }

  /* ------------------------------------------------------------ MapLayer */

  function create(map, opts) {
    opts = opts || {};
    var editable = !!opts.editable;
    var maxZoom = map._drawing.max_zoom;
    var self = {};
    emitter(self);

    var entries = new Map();          // "type:id" -> {type,id,row,x,y,ord,cell}. 넣은 순서가 그리는 순서.
    var grid = new Map();             // 칸 번호 -> [entry]
    var gridZoom = null;
    var ordCounter = 0;
    var filter = null;
    var labelMode = "auto";
    var styles = new Map();
    var painted = new Map();          // 보이는 캔버스의 화면 안에 그려진 것: key -> {type,id,x,y,label,style}
    var full = true;                  // 다음 그리기는 전체
    var dirty = [];                   // 둘레만 다시 그릴 것: entry 들(바뀌기 전·뒤 자리를 같이 적는다)
    var DIRTY_MAX = 150;
    var redrawCount = 0;
    var lifted = null;                // 끌려 올라간 entry
    var liftMarker = null;
    var drag = null;                  // 누르고 있는 중: {entry, cx, cy, px, py, moved}
    var justDragged = false;
    var blinkOn = true;
    var blinkTimer = null;
    var destroyed = false;

    var pane = map.getPane("mapLayerPane") || map.createPane("mapLayerPane");
    pane.style.zIndex = 450;
    pane.style.pointerEvents = "none";
    /* 캔버스 둘(보이는 것·뒤에서 그리는 것). 다 그린 뒤 바꿔 보여서, 여러 화면 갱신에 나눠 그려도 깜박이지 않는다.
       화면보다 PAD 만큼 넓게 그려 두고, 끄는(이동) 동안에는 다시 그리지 않고 지도와 함께 움직인다.
       확대 중에는 Leaflet 렌더러처럼 CSS 변형으로 늘이고, 움직임이 끝나면(moveend) 다시 그린다.
       몇 개만 바뀌면(고르기·깜박임·옮기기·다른 PC 의 몇 줄) 보이는 캔버스에서 그 둘레만 지우고 다시 찍는다. */
    function makeBuf() {
      var c = document.createElement("canvas");
      c.style.position = "absolute";
      c.style.display = "none";
      if (map._zoomAnimated) { c.className = "leaflet-zoom-animated"; }
      pane.appendChild(c);
      return { el: c, ctx: c.getContext("2d"), view: null };
    }
    var bufs = [makeBuf(), makeBuf()];
    var front = 0;
    var job = null;

    function key(type, id) { return type + ":" + id; }

    /* ---- 공간 색인: 지금 확대 단계의 화면 픽셀(세계 좌표) 기준 64px 칸 ---- */
    function scale(zoom) { return Math.pow(2, zoom - maxZoom); }

    function cellOf(entry, s) {
      return (Math.floor(entry.x * s / CELL) + 32768) * 65536 + (Math.floor(entry.y * s / CELL) + 32768);
    }

    function gridAdd(entry) {
      var l = grid.get(entry.cell);
      if (!l) { grid.set(entry.cell, l = []); }
      l.push(entry);
    }

    function gridRemove(entry) {
      var l = grid.get(entry.cell);
      if (!l) { return; }
      var i = l.indexOf(entry);
      if (i >= 0) { l.splice(i, 1); }
      if (!l.length) { grid.delete(entry.cell); }
    }

    function ensureGrid() {
      var z = map.getZoom();
      if (gridZoom === z) { return; }
      gridZoom = z;
      grid = new Map();
      var s = scale(z);
      entries.forEach(function (e) { e.cell = cellOf(e, s); gridAdd(e); });
    }

    /* ---- 자료 반영 ---- */
    function wanted(type, row) {
      if (!placedXY(row)) { return false; }
      return type !== "places" || !SKIP_PLACE[row.kind];
    }

    function remove(type, id) {
      var k = key(type, id), e = entries.get(k);
      if (!e) { return false; }
      touch(e);
      if (gridZoom !== null) { gridRemove(e); }
      entries.delete(k);
      /* 끌던 것이 저장소에서 사라졌다: 들어 올린 표시는 놓을 때까지 그대로 끈다(놓으면 저장이 실패를 알린다).
         아직 들어 올리기 전이면 끌기를 그만둔다 */
      if (drag && drag.entry === e && !lifted) { cancelLift(); }
      return true;
    }

    /* 그림에 보이는 칸만 비교한다(구역 번호 같은 다른 칸이 바뀐 것은 다시 그릴 필요가 없다) */
    function sameLook(a, b) {
      return a.x === b.x && a.y === b.y && a.kind === b.kind && a.tag === b.tag && a.name === b.name &&
        a.display === b.display && a.seq === b.seq && a.group_id === b.group_id;
    }

    function upsert(type, row) {
      var k = key(type, row.id), e = entries.get(k);
      if (!wanted(type, row)) { return remove(type, row.id); }
      if (e && sameLook(e.row, row)) { e.row = row; return false; }
      if (!e && lifted && lifted.type === type && lifted.id === row.id) {
        e = lifted;                                 // 끄는 중에 지워졌다가 다시 생겼다: 들어 올린 그것으로
        entries.set(k, e);
      }
      if (!e) {
        e = { type: type, id: row.id, ord: ++ordCounter, cell: 0 };
        entries.set(k, e);
      } else {
        touch(e);                                   // 옛 자리
        if (gridZoom !== null) { gridRemove(e); }
      }
      e.row = row; e.x = row.x; e.y = row.y;
      if (gridZoom !== null) { e.cell = cellOf(e, scale(gridZoom)); gridAdd(e); }
      touch(e);                                     // 새 자리
      return true;
    }

    function rebuild() {
      var keepLift = lifted && lifted.type + ":" + lifted.id;
      entries = new Map(); grid = new Map(); gridZoom = null;
      ["items", "places"].forEach(function (type) {
        MapStore.all(type).forEach(function (r) { upsert(type, r); });
      });
      /* 끌던 것은 새 entry 로 갈아 끼운다(옛 entry 를 들고 있으면 캔버스와 들어 올린 표시에 둘 다 보인다) */
      if (keepLift && entries.has(keepLift)) { lifted = entries.get(keepLift); }
      if (drag) {
        var dk = drag.entry.type + ":" + drag.entry.id;
        if (entries.has(dk)) { drag.entry = entries.get(dk); }
        else if (!lifted) { cancelLift(); }
      }
    }

    function onChange(c) {
      var up = c.upserts || {}, del = c.deletes || {};
      ["items", "places"].forEach(function (type) {
        (del[type] || []).forEach(function (id) { remove(type, id); });
        (up[type] || []).forEach(function (r) { upsert(type, r); });
      });
    }

    function onReset() { rebuild(); refresh(); }

    /* ---- 다시 그리기 예약: 전체(refresh) 또는 바뀐 것의 둘레만(touch). 다음 화면 갱신에 한 번 ---- */
    function touch(e) {
      if (!full) {
        if (dirty.length >= DIRTY_MAX) { full = true; dirty = []; }
        else { dirty.push({ e: e, x: e.x, y: e.y, k: key(e.type, e.id) }); }
      }
      schedule();
    }

    function refresh() { full = true; dirty = []; schedule(); }

    function flush() {
      if (destroyed) { return; }
      var f = bufs[front];
      if (full || job || !f.view || f.view.zoom !== map.getZoom()) {
        full = false; dirty = [];
        paint();
        return;
      }
      var d = dirty;
      dirty = [];
      if (d.length) { partial(f, d); }
    }

    /* ---- 그리기 ---- */
    function visible(e) { return !filter || !!filter(e.type, e.row); }

    function labelOf(e) {
      if (e.type === "items") { return UI.itemLabel(e.row); }   // 그룹 모터는 `태그 #순번`
      return String(e.row.display || e.row.name || "");
    }

    function showLabels(z) {
      return labelMode === "all" || (labelMode === "auto" && z >= maxZoom - 2);
    }

    function iconOf(e, o) { return iconSprite(e.type, e.row.kind, o); }

    function onSprites() { refresh(); }
    spriteListeners.push(onSprites);

    /* 전체 그리기를 시작한다: 뒤 캔버스를 지우고, 화면 갱신마다 SLICE_MS 씩 이어 그린 뒤 바꿔 보인다.
       그리는 중에 다시 부르면: 같은 자리면 끝까지 그린 뒤 한 번 더, 자리가 바뀌었으면 처음부터 새로 그린다. */
    function paint() {
      if (destroyed) { return; }
      var size = map.getSize(), dpr = window.devicePixelRatio || 1, z = map.getZoom();
      var pad = size.multiplyBy(PAD).round();
      var min = map.containerPointToLayerPoint(pad.multiplyBy(-1)).round();
      var origin = map.getPixelOrigin().add(min);
      if (job && job.view.zoom === z && job.size.equals(size) && job.origin.equals(origin)) {
        job.again = true;                             // 같은 자리를 그리는 중: 끝까지 그리고 한 번 더(처음부터 다시 하다 못 끝내지 않게)
        return;
      }
      redrawCount++;
      var whole = size.add(pad.multiplyBy(2));
      var b = bufs[1 - front];
      fit(b, whole, dpr);
      b.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      b.ctx.globalAlpha = 1;
      b.ctx.clearRect(0, 0, b.el.width / dpr, b.el.height / dpr);
      var list = [];
      entries.forEach(function (e) { list.push(e); });
      job = {
        buf: b, list: list, i: 0, ops: [], k: 0, painted: new Map(), s: scale(z), labels: showLabels(z),
        origin: origin, pad: pad, size: size, full: whole,
        view: { zoom: z, center: map.getCenter(), min: min, half: whole.divideBy(2), origin: origin, s: scale(z),
                labels: showLabels(z), pad: pad, size: size, full: whole }
      };
      step(job);
    }

    /* 두 단계로 나눠 그린다: 먼저 그릴 것과 조각을 모두 마련하고(이름표 모음 캔버스에 쓰기), 그다음 찍기만 한다.
       쓰기와 찍기를 섞으면 찍을 때마다 모음 캔버스 전체를 복사해 매우 느리다. */
    function step(j) {
      if (job !== j || destroyed) { return; }
      var t0 = performance.now(), n = 0;
      var slice = bufs[front].view ? SLICE_MS : FIRST_SLICE_MS;   // 아직 아무것도 안 보이면 크게 나눠 빨리 보인다
      while (j.i < j.list.length || j.k < j.ops.length) {
        if (j.i < j.list.length) { prepEntry(j, j.list[j.i++]); }
        else { var op = j.ops[j.k++]; stamp(j.buf.ctx, op[0], op[1], op[2], op[3]); }
        if ((++n & 7) === 0 && performance.now() - t0 > slice) {
          requestAnimationFrame(function () { step(j); });
          return;
        }
      }
      job = null;
      show(j);
      if (j.again) { refresh(); }
    }

    /* entry 하나를 v(그린 자리)에 찍을 조각들을 out 에 넣고, 화면 안이면 painted 에 적는다 */
    function prepEntry(j, e) { lookOf(j.view, e, j.ops, j.painted); }

    function lookOf(v, e, out, seen) {
      var k = key(e.type, e.id);
      if (e === lifted || entries.get(k) !== e) { return; }
      var cx = e.x * v.s - v.origin.x, cy = e.y * v.s - v.origin.y;
      if (cx < -EDGE || cy < -EDGE || cx > v.full.x + EDGE || cy > v.full.y + EDGE) { return; }
      if (!visible(e)) { return; }
      var st = styles.get(k) || null;
      var label = v.labels ? labelOf(e) : "";
      var o = {
        selected: !!(st && st.selected),
        glow: !!(st && (st.glow || (st.blink && blinkOn))),
        alpha: st && st.dim ? 0.35 : 1,
        seqText: st && st.seqLabel ? st.seqLabel : null
      };
      out.push([iconOf(e, o), cx, cy, o.alpha]);
      if (label) { out.push([labelSprite(label), cx + (e.type === "items" ? ITEM_SIZE : PLACE_SIZE) / 2 + 4, cy, o.alpha]); }
      var vx = cx - v.pad.x, vy = cy - v.pad.y;           // 화면 안에 보이는 것만 알린다(window.__map.drawn)
      if (seen && vx >= 0 && vy >= 0 && vx <= v.size.x && vy <= v.size.y) {
        seen.set(k, { type: e.type, id: e.id, x: e.x, y: e.y, label: label, style: st ? Object.assign({}, st) : {} });
      }
    }

    /* 보이는 캔버스에서 바뀐 것들의 둘레(아이콘 칸 + 가장 긴 이름표)만 지우고, 그 둘레에 걸친 것을 그린 순서대로 다시 찍는다 */
    function partial(f, d) {
      redrawCount++;
      var v = f.view, g = f.ctx, dpr = window.devicePixelRatio || 1, half = ICON_BOX / 2;
      if (v.labels) { d.forEach(function (x) { if (entries.get(x.k) === x.e) { labelSprite(labelOf(x.e)); } }); }
      var lw = v.labels ? maxLabelW + ITEM_SIZE : 0;      // 아이콘 오른쪽으로 뻗는 이름표 몫
      ensureGrid();
      var cand = new Set();
      g.save();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.beginPath();
      d.forEach(function (x) {
        var cx = x.x * v.s - v.origin.x, cy = x.y * v.s - v.origin.y;
        var x0 = cx - half, y0 = cy - half, x1 = cx + half + lw, y1 = cy + half;
        g.rect(x0, y0, x1 - x0, y1 - y0);
        /* 이 칸에 그림이 걸칠 수 있는 것: 중심이 [x0 - half - lw, x1 + half] × [y0 - half, y1 + half] */
        var a0 = Math.floor((x0 - half - lw + v.origin.x) / CELL), a1 = Math.floor((x1 + half + v.origin.x) / CELL);
        var b0 = Math.floor((y0 - half + v.origin.y) / CELL), b1 = Math.floor((y1 + half + v.origin.y) / CELL);
        for (var a = a0; a <= a1; a++) {
          for (var b = b0; b <= b1; b++) {
            var l = grid.get((a + 32768) * 65536 + (b + 32768));
            if (l) { l.forEach(function (e) { cand.add(e); }); }
          }
        }
      });
      g.clip();
      g.clearRect(0, 0, f.el.width / dpr, f.el.height / dpr);
      var list = Array.from(cand).sort(function (a, b) { return a.ord - b.ord; });
      var ops = [];
      list.forEach(function (e) { lookOf(v, e, ops, null); });
      ops.forEach(function (op) { stamp(g, op[0], op[1], op[2], op[3]); });
      g.restore();
      d.forEach(function (x) {                         // 바뀐 것만 painted 를 고친다
        painted.delete(x.k);
        var e = entries.get(x.k);
        if (e) { lookOf(v, e, [], painted); }
      });
    }

    /* 캔버스 크기를 맞춘다. 줄이지는 않는다(정보창 여닫기로 지도 크기가 바뀔 때마다 새로 잡으면 한 번에 수십 ms 멈춘다).
       남는 오른쪽·아래는 비어 있을 뿐이다 */
    function fit(b, whole, dpr) {
      var w = Math.round(whole.x * dpr), h = Math.round(whole.y * dpr);
      if (b.dpr === dpr && b.el.width >= w && b.el.height >= h) { return; }
      if (b.dpr === dpr) { w = Math.max(w, b.el.width); h = Math.max(h, b.el.height); }
      b.dpr = dpr;
      b.el.width = w; b.el.height = h;
      b.el.style.width = w / dpr + "px"; b.el.style.height = h / dpr + "px";
      b.ctx.clearRect(0, 0, 1, 1);                    // 여기서 바로 자리를 잡게 한다
    }

    /* 뒤 캔버스도 보이는 것과 같은 크기로 한가할 때 미리 잡아 둔다(첫 다시 그리기가 멈추지 않게) */
    function prepareBack() {
      if (destroyed) { return; }
      var f = bufs[front], b = bufs[1 - front];
      if (job || !f.dpr || (b.dpr === f.dpr && b.el.width >= f.el.width && b.el.height >= f.el.height)) { return; }
      fit(b, L.point(f.el.width / f.dpr, f.el.height / f.dpr), f.dpr);
    }

    /* 다 그린 뒤 캔버스를 바꿔 보인다. 보이는 캔버스가 판 안의 첫 캔버스가 되게 둔다 */
    function show(j) {
      var b = j.buf, old = bufs[front];
      b.view = j.view;
      place(b, map.getCenter(), map.getZoom());
      b.el.style.display = "";
      old.el.style.display = "none";
      if (pane.firstChild !== b.el) { pane.insertBefore(b.el, pane.firstChild); }
      front = bufs.indexOf(b);
      painted = j.painted;                            // 그리는 사이 바뀐 것(dirty)은 다음 갱신에 이 캔버스에서 고친다
      idle(prepareBack);
    }

    /* 그린 때의 위치·확대에서 지금(center, zoom)으로: L.Renderer._updateTransform 과 같은 계산 */
    function place(b, center, zoom) {
      var v = b.view;
      if (!v) { return; }
      var sc = map.getZoomScale(zoom, v.zoom);
      var off = v.half.multiplyBy(-sc).add(map.project(v.center, zoom)).subtract(map._getNewPixelOrigin(center, zoom));
      L.DomUtil.setTransform(b.el, off, sc);
    }

    var schedule = UI.raf(flush);

    /* ---- 찾기 ---- */
    function hit(point) {
      ensureGrid();
      var z = map.getZoom(), s = scale(z), tl = map.getPixelBounds().min;
      var wx = point.x + tl.x, wy = point.y + tl.y;
      var cx = Math.floor(wx / CELL), cy = Math.floor(wy / CELL);
      var best = null, r2 = HIT_RADIUS * HIT_RADIUS;
      for (var i = -1; i <= 1; i++) {
        for (var j = -1; j <= 1; j++) {
          var l = grid.get((cx + i + 32768) * 65536 + (cy + j + 32768));
          if (!l) { continue; }
          for (var k = 0; k < l.length; k++) {
            var e = l[k];
            if (e === lifted || (best && e.ord < best.ord)) { continue; }
            var dx = e.x * s - wx, dy = e.y * s - wy;
            if (dx * dx + dy * dy <= r2 && visible(e)) { best = e; }
          }
        }
      }
      return best ? { type: best.type, id: best.id } : null;
    }

    /* ---- 끌기: 4px 넘게 움직이면 그 하나만 L.marker 로 ---- */
    function liftIcon(kind) {
      var color = kind === "sensor" ? "#2e9e4f" : kind === "motor" ? "#1d6fdc" : "#6a1b9a";
      var radius = kind === "sensor" ? "50%" : "4px";
      return L.divIcon({
        className: "",
        iconSize: [18, 18], iconAnchor: [9, 9],
        html: '<div style="width:18px;height:18px;box-sizing:border-box;border:2px solid #fff;border-radius:' + radius +
          ';background:' + color + ';box-shadow:0 0 0 3px #c6ff00,0 2px 6px rgba(0,0,0,.4)"></div>'
      });
    }

    function cancelLift() {
      if (liftMarker) { map.removeLayer(liftMarker); liftMarker = null; }
      var was = lifted;
      lifted = null;
      drag = null;
      detachDocument();
      if (was) { touch(was); }
    }

    function dragPoint(ev) {
      return map.mouseEventToContainerPoint(ev);
    }

    function onDocMove(ev) {
      if (!drag) { return; }
      var p = dragPoint(ev);
      var nx = drag.px + p.x - drag.cx, ny = drag.py + p.y - drag.cy;
      if (!lifted) {
        if (Math.abs(p.x - drag.cx) < DRAG_PX && Math.abs(p.y - drag.cy) < DRAG_PX) { return; }
        lifted = drag.entry;
        liftMarker = L.marker(map.containerPointToLatLng([nx, ny]), {
          icon: liftIcon(lifted.type === "items" ? lifted.row.kind : lifted.row.kind),
          interactive: false, keyboard: false, zIndexOffset: 1000
        }).addTo(map);
        touch(lifted);
      }
      liftMarker.setLatLng(map.containerPointToLatLng([nx, ny]));
    }

    function onDocUp(ev) {
      var d = drag;
      detachDocument();
      drag = null;
      if (!d || !lifted) { return; }
      var p = dragPoint(ev);
      var xy = MapApi.toXY(map, map.containerPointToLatLng([d.px + p.x - d.cx, d.py + p.y - d.cy]));
      var e = lifted;
      justDragged = true;
      setTimeout(function () { justDragged = false; }, 50);
      self.fire("dragend", { type: e.type, id: e.id, x: xy[0], y: xy[1] });
      if (liftMarker) { map.removeLayer(liftMarker); liftMarker = null; }
      lifted = null;
      touch(e);
    }

    function detachDocument() {
      document.removeEventListener("mousemove", onDocMove);
      document.removeEventListener("mouseup", onDocUp);
    }

    /* 캡처 단계에서 먼저 받아, 항목을 눌렀을 때는 Leaflet 의 지도 끌기가 시작되지 않게 한다 */
    function onMouseDown(ev) {
      if (!editable || ev.button !== 0) { return; }
      if (ev.target && ev.target.closest && ev.target.closest(".leaflet-marker-icon")) { return; }  // 꼭짓점 손잡이 등
      var cp = map.mouseEventToContainerPoint(ev), h = hit(cp);
      if (!h) { return; }
      var e = entries.get(key(h.type, h.id));
      var s = scale(map.getZoom()), tl = map.getPixelBounds().min;
      ev.stopPropagation();
      ev.preventDefault();
      drag = { entry: e, cx: cp.x, cy: cp.y, px: e.x * s - tl.x, py: e.y * s - tl.y };
      document.addEventListener("mousemove", onDocMove);
      document.addEventListener("mouseup", onDocUp);
    }

    function onMapClick(ev) {
      if (justDragged) { return; }
      var h = hit(ev.containerPoint);
      if (h) { self.fire("click", { type: h.type, id: h.id, originalEvent: ev.originalEvent }); }
    }

    /* ---- 깜박임 ---- */
    function syncBlink() {
      var any = false;
      styles.forEach(function (st) { if (st.blink) { any = true; } });
      if (any && !blinkTimer) {
        blinkTimer = setInterval(function () {
          blinkOn = !blinkOn;
          styles.forEach(function (st, k) { var e = st.blink && entries.get(k); if (e) { touch(e); } });
        }, 600);
      } else if (!any && blinkTimer) {
        clearInterval(blinkTimer); blinkTimer = null; blinkOn = true;
      }
    }

    /* ---- 공개 ---- */
    self.setVisible = function (fn) { filter = fn || null; refresh(); };
    self.setStyle = function (type, id, style) {
      var k = key(type, id);
      if (style && Object.keys(style).length) { styles.set(k, style); } else { styles.delete(k); }
      syncBlink();
      var e = entries.get(k);
      if (e) { touch(e); }
    };
    self.clearStyles = function () {
      styles.forEach(function (st, k) { var e = entries.get(k); if (e) { touch(e); } });
      styles.clear();
      syncBlink();
    };
    self.labels = function (mode) { labelMode = mode; refresh(); };
    /* 끌어 옮기기를 켜고 끈다(편집: 이동·선택 도구일 때만) */
    self.setEditable = function (on) {
      editable = !!on;
      if (!editable && drag) { cancelLift(); }
    };
    self.hit = hit;
    self.refresh = refresh;
    self.destroy = function () {
      destroyed = true;
      cancelLift();
      if (blinkTimer) { clearInterval(blinkTimer); }
      job = null;
      var si = spriteListeners.indexOf(onSprites);
      if (si >= 0) { spriteListeners.splice(si, 1); }
      MapStore.off("change", onChange); MapStore.off("reset", onReset); MapStore.off("drawing", onReset);
      map.off("moveend resize viewreset", refresh);
      map.off("zoom", onZoom); map.off("zoomend", onZoomEnd); map.off("zoomanim", onZoomAnim);
      map.off("click", onMapClick);
      map.getContainer().removeEventListener("mousedown", onMouseDown, true);
      bufs.forEach(function (b) { if (b.el.parentNode) { b.el.parentNode.removeChild(b.el); } });
      if (window.__map && window.__map._layer === self) { window.__map = null; }
    };

    function onZoom() { place(bufs[front], map.getCenter(), map.getZoom()); }
    /* 확대 단계가 바뀌면 찾기 색인을 한가할 때 미리 다시 만든다(다음 누르기가 1,000개를 다시 나누지 않게) */
    function onZoomEnd() { idle(function () { if (!destroyed) { ensureGrid(); } }); }
    function onZoomAnim(ev) { place(bufs[front], ev.center, ev.zoom); }

    MapStore.on("change", onChange);
    MapStore.on("reset", onReset);
    MapStore.on("drawing", onReset);
    map.on("moveend resize viewreset", refresh);
    map.on("zoom", onZoom);
    map.on("zoomend", onZoomEnd);
    map.on("zoomanim", onZoomAnim);
    map.on("click", onMapClick);
    map.getContainer().addEventListener("mousedown", onMouseDown, true);

    rebuild();
    refresh();
    onZoomEnd();
    if (labelMode !== "none") {
      var texts = [];
      entries.forEach(function (e) { texts.push(labelOf(e)); });
      warmLabels(texts);
    }

    window.__map = {
      _layer: self,
      drawn: function () { return Array.from(painted.values()); },
      hit: function (x, y) { return hit(L.point(x, y)); },
      redraws: function () { return redrawCount; },
      painting: function () { return !!job; }       // 나눠 그리는 중(다 그리면 drawn 이 바뀐다)
    };
    return self;
  }

  /* ------------------------------------------------------------ MapShapes */

  /* 이름표(layer.options.labelText)를 캔버스 글자로 함께 그리는 렌더러 */
  var LabelCanvas = L.Canvas.extend({
    /* L.Canvas._update 와 같되, 캔버스 크기는 커질 때만 다시 잡는다(정보창 여닫기·이동 끝마다 새로 잡으면
       수십 ms 멈춘다). 남는 부분은 _clear 가 늘 통째로 지운다 */
    _update: function () {
      if (this._map._animatingZoom && this._bounds) { return; }
      L.Renderer.prototype._update.call(this);
      var b = this._bounds, c = this._container, size = b.getSize(), m = L.Browser.retina ? 2 : 1;
      L.DomUtil.setPosition(c, b.min);
      var w = m * size.x, h = m * size.y;
      if (c.width < w || c.height < h) {
        c.width = Math.max(w, c.width); c.height = Math.max(h, c.height);
        c.style.width = c.width / m + "px"; c.style.height = c.height / m + "px";
      }
      this._ctx.setTransform(m, 0, 0, m, 0, 0);
      this._ctx.translate(-b.min.x, -b.min.y);
      this.fire("update");
    },
    /* 이름표는 도형 경계 밖에 그려지므로 부분 다시 그리기를 쓰지 않고 늘 전체를 다시 그린다(도형 수십 개라 가볍다) */
    _extendRedrawBounds: function () {},
    _fillStroke: function (ctx, layer) {
      L.Canvas.prototype._fillStroke.call(this, ctx, layer);
      var text = layer.options.labelText;
      if (!text || !layer._map) { return; }
      var p = layer._point || layer._map.latLngToLayerPoint(layer.getCenter());
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
      ctx.font = "bold 13px " + FONT;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      ctx.lineWidth = 4;
      ctx.strokeStyle = "rgba(255,255,255,.92)";
      var y = layer._point ? p.y - 16 : p.y;
      ctx.strokeText(text, p.x, y);
      ctx.fillStyle = layer.options.color || "#1b2430";
      ctx.fillText(text, p.x, y);
      ctx.restore();
    }
  });

  function createShapes(map, opts) {
    opts = opts || {};
    var editable = !!opts.editable;
    var only = opts.types || null;            // 보일 종류만(예: 보기 화면은 ["areas"]). 없으면 전부
    var self = {};
    emitter(self);
    var renderer = new LabelCanvas({ padding: PAD });     // 아이콘 층과 같은 여유(넓을수록 다시 그리기가 비싸다)
    var layers = { areas: new Map(), warehouses: new Map(), nodes: new Map(), edges: new Map() };
    var KIND = { areas: "area", warehouses: "warehouse", nodes: "node", edges: "edge" };
    var emphasis = {};                        // 종류 -> 강조할 id(보기 화면의 경로 대상 창고)
    var lifted = null;                        // 끄는 동안 캔버스에서 빼 SVG 로 들어 올린 것 {type, id, ghost, on}
    var ghostRenderer = null;

    function ll(x, y) { return MapApi.toLatLng(map, x, y); }

    function build(type, row) {
      var lay = null;
      if (type === "areas") {
        if (!row.points || row.points.length < 3) { return null; }
        var line = row.kind !== "equipment";
        lay = L.polygon(row.points.map(function (p) { return ll(p[0], p[1]); }), {
          renderer: renderer, color: row.color || "#d84315", weight: line ? 2.5 : 1.5,
          fillOpacity: line ? 0.06 : 0.14, dashArray: line ? null : "6 4", labelText: row.name || ""
        });
      } else if (type === "warehouses") {
        if (!row.points || row.points.length < 3) { return null; }
        var em = emphasis.warehouses === row.id;
        lay = L.polygon(row.points.map(function (p) { return ll(p[0], p[1]); }), {
          renderer: renderer, interactive: editable, color: WH_COLOR, fillColor: WH_COLOR,
          weight: em ? WH_WEIGHT * 2 : WH_WEIGHT, fillOpacity: em ? WH_FILL_EMPH : WH_FILL, labelText: row.name || ""
        });
      } else if (type === "nodes") {
        if (!editable || !placedXY(row)) { return null; }
        lay = L.circleMarker(ll(row.x, row.y), {
          renderer: renderer, radius: 5, color: "#fff", weight: 1.5, fillColor: "#37474f", fillOpacity: 1
        });
      } else if (type === "edges") {
        var a = MapStore.get("nodes", row.a), b = MapStore.get("nodes", row.b);
        if (!editable || !a || !b) { return null; }
        lay = L.polyline([ll(a.x, a.y), ll(b.x, b.y)], { renderer: renderer, color: "#37474f", weight: 3 });
      }
      if (lay) {
        lay.on("click", function (ev) {
          self.fire("click", { type: KIND[type], id: row.id, originalEvent: ev.originalEvent });
        });
      }
      return lay;
    }

    function drop(type, id) {
      var old = layers[type].get(id);
      if (old) { map.removeLayer(old); layers[type].delete(id); }
    }

    function put(type, row) {
      drop(type, row.id);
      if (only && only.indexOf(type) < 0) { return; }
      var lay = build(type, row);
      if (!lay) { return; }
      layers[type].set(row.id, lay);
      if (lifted && lifted.type === type && lifted.id === row.id) { return; }   // 놓을 때 unlift 가 올린다
      lay.addTo(map);
      if (type === "areas" && row.kind !== "equipment") { lay.bringToBack(); }
    }

    /* 구역·창고는 바로, 통로 점·선(수백 개)은 SLICE_MS 씩 나눠 놓는다(편집 들어가기가 한 덩어리로 멈추지 않게).
       나눠 놓는 사이에 바뀐 줄은 onChange 가 이미 놓았으면 건너뛴다. */
    var buildGen = 0, destroyed = false;
    function rebuildAll() {
      var gen = ++buildGen;
      Object.keys(layers).forEach(function (t) {
        layers[t].forEach(function (l) { map.removeLayer(l); });
        layers[t].clear();
      });
      ["areas", "warehouses"].forEach(function (t) {
        MapStore.all(t).forEach(function (r) { put(t, r); });
      });
      var rest = [];
      if (editable && (!only || only.indexOf("nodes") >= 0 || only.indexOf("edges") >= 0)) {
        ["nodes", "edges"].forEach(function (t) {
          MapStore.all(t).forEach(function (r) { rest.push([t, r.id]); });
        });
      }
      var i = 0;
      (function chunk() {
        if (gen !== buildGen || destroyed) { return; }
        var t0 = performance.now();
        while (i < rest.length) {
          var t = rest[i][0], id = rest[i][1], r = MapStore.get(t, id);
          i++;
          if (r && !layers[t].has(id)) { put(t, r); }
          if (performance.now() - t0 > SLICE_MS) { setTimeout(chunk, 0); return; }
        }
      })();
    }

    function onChange(c) {
      var up = c.upserts || {}, del = c.deletes || {};
      ["areas", "warehouses", "nodes", "edges"].forEach(function (t) {
        (del[t] || []).forEach(function (id) { drop(t, id); });
      });
      ["areas", "warehouses", "nodes"].forEach(function (t) {
        (up[t] || []).forEach(function (r) { put(t, r); });
      });
      var touched = {};                         // 점이 움직였으면 그 점에 붙은 선도 다시 놓는다
      (up.nodes || []).forEach(function (n) { touched[n.id] = true; });
      (up.edges || []).forEach(function (e) { put("edges", e); });
      if ((up.nodes || []).length) {
        MapStore.all("edges").forEach(function (e) {
          if ((touched[e.a] || touched[e.b]) && !(up.edges || []).some(function (u) { return u.id === e.id; })) {
            put("edges", e);
          }
        });
      }
    }

    /* 끄는 동안 그 도형 하나만 캔버스에서 빼고 SVG 복사본(돌려준다)을 옮긴다: 캔버스는 들 때·놓을 때만 다시 그린다 */
    self.lift = function (type, id) {
      self.unlift();
      var lay = layers[type] && layers[type].get(id);
      if (!lay || !lay.getLatLngs) { return null; }
      if (!ghostRenderer) { ghostRenderer = L.svg({ padding: 0.5 }); }
      var o = L.extend({}, lay.options, { renderer: ghostRenderer, interactive: false });
      var ghost = L.polygon(lay.getLatLngs(), o).addTo(map);
      var on = map.hasLayer(lay);
      if (on) { map.removeLayer(lay); }
      lifted = { type: type, id: id, ghost: ghost, on: on };
      return ghost;
    };
    self.unlift = function () {
      var l = lifted;
      if (!l) { return; }
      lifted = null;
      map.removeLayer(l.ghost);
      var cur = layers[l.type].get(l.id);
      if (cur && l.on && !map.hasLayer(cur)) {
        cur.addTo(map);
        var r = MapStore.get(l.type, l.id);
        if (l.type === "areas" && r && r.kind !== "equipment") { cur.bringToBack(); }   // 라인은 맨 뒤(put 과 같게)
      }
    };
    /* 한 종류에서 id 하나만 강조(null 이면 풂). 다시 그려져도 남는다 */
    self.emphasize = function (type, id) {
      var old = emphasis[type];
      if (old === id) { return; }
      emphasis[type] = id;
      [old, id].forEach(function (x) {
        var r = x != null && MapStore.get(type, x);
        if (r && layers[type].has(x)) { put(type, r); }
      });
    };

    self._renderer = renderer;
    self.areaLayer = function (id) { return layers.areas.get(id) || null; };
    self.layer = function (type, id) { return (layers[type] && layers[type].get(id)) || null; };
    self.destroy = function () {
      destroyed = true;
      self.unlift();
      if (ghostRenderer) { map.removeLayer(ghostRenderer); }
      MapStore.off("change", onChange); MapStore.off("reset", rebuildAll); MapStore.off("drawing", rebuildAll);
      Object.keys(layers).forEach(function (t) { layers[t].forEach(function (l) { map.removeLayer(l); }); });
      map.removeLayer(renderer);
    };

    MapStore.on("change", onChange);
    MapStore.on("reset", rebuildAll);
    MapStore.on("drawing", rebuildAll);
    rebuildAll();
    return self;
  }

  window.MapLayer = { create: create };
  window.MapShapes = { create: createShapes };
})();
