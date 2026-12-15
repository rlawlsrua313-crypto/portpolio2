/* 보기·편집 화면 공통 함수. 전부 window 에 둔다(빌드 없이 <script> 로 읽는다). */
(function () {
  "use strict";

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* JSON 요청. 실패하면 status 가 달린 Error 를 던진다. */
  function api(url, options) {
    return fetch(url, options).then(function (r) {
      return r.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!r.ok) {
          var err = new Error((data && data.error) || ("요청 실패 " + r.status));
          err.status = r.status;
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
      zoomControl: false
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

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function num(v) {
    var n = Number(v);
    if (v == null || isNaN(n)) { return "-"; }
    return String(Math.round(n * 100) / 100);
  }

  /* SAP 예비품 칸. stock: 행 또는 null, fetchedAt: ISO 문자열 또는 null, today: Date */
  function stockHtml(stock, fetchedAt, today) {
    if (!fetchedAt) {
      return '<div class="stock stock-none">SAP 연결 전</div>';
    }
    if (!stock) {
      return '<div class="stock stock-none">SAP 목록(D008)에 없음</div>';
    }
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
    var h = '<div class="stock">';
    h += '<div class="stock-time' + (stale ? " stock-stale" : "") + '">SAP 기준 ' + escapeHtml(when) + "</div>";
    if (stock.name || stock.spec) {
      h += '<div class="stock-name">' + escapeHtml(stock.name || "") +
        (stock.spec ? ' <span class="stock-spec">' + escapeHtml(stock.spec) + "</span>" : "") + "</div>";
    }
    h += '<div class="stock-grid">' +
      "<span>신품 C1 <b>" + num(stock.c1) + "</b></span>" +
      "<span>수리완료 C2 <b>" + num(stock.c2) + "</b></span>" +
      "<span>수리대기 C3 <b>" + num(stock.c3) + "</b></span>" +
      "<span>비평가 U0 <b>" + num(stock.u0) + "</b></span></div>";
    h += '<div class="stock-usable' + (usable === 0 ? " stock-zero" : "") + '">바로 쓸 수 있는 수량(C1+C2) <b>' +
      num(usable) + "</b></div>";
    h += '<div class="stock-total' + (low ? " stock-low" : "") + '">재고 <b>' + num(stock.total) +
      "</b> / 적정 <b>" + num(stock.proper) + "</b></div>";
    return h + "</div>";
  }

  /* 최근 수정 한 줄. 서버 시각(YYYY-MM-DDTHH:MM:SS)을 시간대 변환 없이 자른다. */
  function lastUpdatedHtml(updatedAt, updatedBy) {
    if (!updatedAt) { return ""; }
    var m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(updatedAt));
    var when = m ? m[1] + " " + m[2] : String(updatedAt);
    var who = updatedBy ? " \u00b7 " + escapeHtml(updatedBy) : "";
    return '<div class="last-updated">최근 수정 ' + escapeHtml(when) + who + "</div>";
  }

  window.lastUpdatedHtml = lastUpdatedHtml;
  window.escapeHtml = escapeHtml;
  window.api = api;
  window.createMap = createMap;
  window.tileUrl = tileUrl;
  window.toLatLng = toLatLng;
  window.toXY = toXY;
  window.drawingBounds = drawingBounds;
  window.stockHtml = stockHtml;
})();
