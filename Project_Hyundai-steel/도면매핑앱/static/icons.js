/* 모터·센서·장소 아이콘 (직접 그린 단순한 모양). view.js·edit.js 가 같이 쓴다.
   drawItem·drawPlace: canvas 2D 위 그리기. placeDivIcon: 장소 DOM 아이콘. paletteSvg: 팔레트용 SVG. */
(function () {
  "use strict";

  var MOTOR = "#1d6fdc";
  var SENSOR = "#2e9e4f";
  var GLOW = "#c6ff00";
  var PLACE = {
    mpp:          { glyph: "■", color: "#6a1b9a" },
    elec_room:    { glyph: "▣", color: "#ad1457" },
    elec_panel:   { glyph: "▤", color: "#ad1457" },
    terminal_box: { glyph: "▪", color: "#00695c" },
    rio:          { glyph: "◈", color: "#e65100" }
  };

  function bodyPath(ctx, kind, x, y, size, grow) {
    ctx.beginPath();
    if (kind === "sensor") {
      ctx.arc(x, y, size * 0.36 + grow, 0, Math.PI * 2);
    } else {
      var w = size + grow * 2, h = size * 0.78 + grow * 2, r = 3 + grow;
      var x0 = x - w / 2, y0 = y - h / 2;
      ctx.moveTo(x0 + r, y0);
      ctx.lineTo(x0 + w - r, y0);
      ctx.quadraticCurveTo(x0 + w, y0, x0 + w, y0 + r);
      ctx.lineTo(x0 + w, y0 + h - r);
      ctx.quadraticCurveTo(x0 + w, y0 + h, x0 + w - r, y0 + h);
      ctx.lineTo(x0 + r, y0 + h);
      ctx.quadraticCurveTo(x0, y0 + h, x0, y0 + h - r);
      ctx.lineTo(x0, y0 + r);
      ctx.quadraticCurveTo(x0, y0, x0 + r, y0);
      ctx.closePath();
    }
  }

  /* kind: motor | sensor. opts: {selected, glow, seqText}. size 는 몸통 지름(약 14). */
  function drawItem(ctx, kind, x, y, size, opts) {
    opts = opts || {};
    size = size || 14;
    var isSensor = kind === "sensor";
    ctx.save();
    ctx.globalAlpha = opts.alpha == null ? 1 : opts.alpha;   // 앞선 도형의 투명도가 남아 있을 수 있다
    ctx.setLineDash([]);
    if (opts.selected || opts.glow) {
      ctx.shadowColor = GLOW;
      ctx.shadowBlur = 10;
      ctx.strokeStyle = GLOW;
      ctx.lineWidth = 3;
      bodyPath(ctx, kind, x, y, size, 3);
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
    if (isSensor) {
      ctx.strokeStyle = SENSOR;
      ctx.lineWidth = 1.6;
      ctx.lineCap = "round";
      var r = size * 0.36;
      for (var i = 1; i <= 2; i++) {
        ctx.beginPath();
        ctx.arc(x, y, r + 2 + i * 2.6, -0.75, 0.75);
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = "#37474f";                       // 축
      ctx.fillRect(x + size / 2 - 1, y - 1.8, size * 0.32 + 1, 3.6);
    }
    bodyPath(ctx, kind, x, y, size, 0);
    ctx.fillStyle = isSensor ? SENSOR : MOTOR;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
    if (!isSensor) {                                   // 원통 무늬
      ctx.beginPath();
      ctx.moveTo(x - size * 0.18, y - size * 0.28);
      ctx.lineTo(x - size * 0.18, y + size * 0.28);
      ctx.moveTo(x + size * 0.12, y - size * 0.28);
      ctx.lineTo(x + size * 0.12, y + size * 0.28);
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255,255,255,.7)";
      ctx.stroke();
    }
    if (opts.seqText) {
      ctx.font = "bold 14px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.lineJoin = "round";
      ctx.lineWidth = 4;
      ctx.strokeStyle = "rgba(255,255,255,.92)";
      var ty = y - size / 2 - 5;
      ctx.strokeText(opts.seqText, x, ty);
      ctx.fillStyle = "#111";
      ctx.fillText(opts.seqText, x, ty);
    }
    ctx.restore();
  }

  /* 장소 캔버스 그리기(placeDivIcon 과 같은 모양). opts: {selected, glow, alpha}. size 는 글자 크기(약 22). */
  function drawPlace(ctx, kind, x, y, size, opts) {
    opts = opts || {};
    size = size || 22;
    var spec = PLACE[kind] || PLACE.mpp;
    ctx.save();
    ctx.globalAlpha = opts.alpha == null ? 1 : opts.alpha;
    ctx.setLineDash([]);
    ctx.font = size + "px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    if (opts.selected || opts.glow) {
      ctx.shadowColor = GLOW;
      ctx.shadowBlur = 10;
      ctx.lineWidth = 5;
      ctx.strokeStyle = GLOW;
      ctx.strokeText(spec.glyph, x, y);
      ctx.shadowBlur = 0;
    }
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#ffffff";
    ctx.strokeText(spec.glyph, x, y);
    ctx.fillStyle = spec.color;
    ctx.fillText(spec.glyph, x, y);
    ctx.restore();
  }

  /* 장소 지도 표시: 아이콘 + 이름표. 글은 textContent 로만 넣는다. */
  function placeDivIcon(kind, label) {
    var spec = PLACE[kind] || PLACE.mpp;
    var box = document.createElement("div");
    box.className = "place-icon place-" + kind;
    var g = document.createElement("span");
    g.className = "place-glyph";
    g.style.color = spec.color;
    g.textContent = spec.glyph;
    var n = document.createElement("span");
    n.className = "place-name";
    n.textContent = label || "";
    box.appendChild(g);
    box.appendChild(n);
    return L.divIcon({ className: "", iconSize: [0, 0], html: box });
  }

  function paletteSvg(kind) {
    var NS = "http:" + "//www.w3.org/2000/svg";   // 이름공간 식별자일 뿐 접속하지 않는다
    function mk(tag, attrs) {
      var e = document.createElementNS(NS, tag);
      Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
      return e;
    }
    var svg = mk("svg", { width: 24, height: 24, viewBox: "0 0 24 24" });
    if (kind === "motor") {
      svg.appendChild(mk("rect", { x: 20 - 8, y: 8, width: 7, height: 4, fill: "#37474f" }));
      svg.appendChild(mk("rect", { x: 2, y: 5, width: 16, height: 14, rx: 3, fill: MOTOR, stroke: "#fff", "stroke-width": 1.5 }));
    } else if (kind === "sensor") {
      svg.appendChild(mk("circle", { cx: 10, cy: 12, r: 6, fill: SENSOR, stroke: "#fff", "stroke-width": 1.5 }));
      svg.appendChild(mk("path", { d: "M18 7 A8 8 0 0 1 18 17", fill: "none", stroke: SENSOR, "stroke-width": 1.8, "stroke-linecap": "round" }));
      svg.appendChild(mk("path", { d: "M21 4 A12 12 0 0 1 21 20", fill: "none", stroke: SENSOR, "stroke-width": 1.8, "stroke-linecap": "round" }));
    } else {
      var spec = PLACE[kind] || PLACE.mpp;
      var t = mk("text", { x: 12, y: 19, "text-anchor": "middle", "font-size": 20, fill: spec.color });
      t.textContent = spec.glyph;
      svg.appendChild(t);
    }
    return svg;
  }

  window.MapIcons = { drawItem: drawItem, drawPlace: drawPlace, placeDivIcon: placeDivIcon, paletteSvg: paletteSvg };
})();
