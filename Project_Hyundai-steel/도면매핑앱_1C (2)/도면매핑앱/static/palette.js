/* 편집 팔레트(끌어다 놓기)와 `배치 안 된 항목`·`구역 미지정` 배지·펼침 목록.
   window.MapPalette.attach(map, hooks) / detach() / refreshUnplaced() / highlight(ref) / closeLists().
   hooks = {run(key, fn), post(tbl, row), toastErr(e), placeNames(kind), onCreated(type, id), onPlaced(type, id),
            select(type, id), focus(type, id)}
   type 은 "item" | "place". 저장은 모두 hooks.run 으로(1-B 저장 줄·실패 표시를 그대로 쓴다).
   목록은 자료 저장소(MapStore)에서 바로 만든다(서버에 따로 묻지 않음). */
(function () {
  "use strict";

  var toXY = MapApi.toXY;

  var NEW_TYPE = "application/x-map-new";
  var UNPLACED_TYPE = "application/x-map-unplaced";
  var KINDS = [["motor", "모터"], ["sensor", "센서"], ["mpp", "MPP"], ["elec_room", "전기실"],
               ["terminal_box", "단자박스"], ["rio", "RIO"]];
  var PLACE_LABEL = { mpp: "MPP", elec_room: "전기실", terminal_box: "단자박스", rio: "RIO" };
  var LISTS = {
    unplaced: { title: "배치 안 된 항목", icon: "unplaced" },
    unassigned: { title: "구역 미지정", icon: "unassigned" }
  };

  var map = null, hooks = null, opId = 0;
  var open = null;                        // 열려 있는 목록 이름
  var sigs = { unplaced: null, unassigned: null };
  var $ = function (id) { return document.getElementById(id); };
  var el = UI.el;

  /* ---------------------------------------------------------------- 도구 줄 만들기 (한 번) */
  function buildPalette() {
    var box = $("palette");
    box.textContent = "";
    KINDS.forEach(function (k) {
      var b = UI.button({ cls: "tool pal", tip: k[1] + "\n도면으로 끌어다 놓습니다" });
      b.id = "pal-" + k[0];
      b.setAttribute("data-kind", k[0]);
      b.setAttribute("aria-label", k[1]);
      b.draggable = true;
      b.appendChild(MapIcons.paletteSvg(k[0]));
      b.addEventListener("dragstart", function (e) {
        e.dataTransfer.setData(NEW_TYPE, k[0]);
        e.dataTransfer.effectAllowed = "copy";
        dragging(true);
      });
      b.addEventListener("dragend", function () { dragging(false); });
      box.appendChild(b);
    });
  }

  function buildLists() {
    var group = $("tools-lists");
    group.textContent = "";
    Object.keys(LISTS).forEach(function (name) {
      var o = LISTS[name];
      var b = UI.button({ icon: o.icon, tip: o.title, cls: "tool" });
      b.id = "btn-" + name;
      b.setAttribute("aria-label", o.title);
      b.setAttribute("aria-expanded", "false");
      b.appendChild(el("span", "badge zero", "0"));
      b.addEventListener("click", function () { if (hooks) { toggle(name); } });
      group.appendChild(b);
      var fly = $(name + "-list");
      fly.textContent = "";
      var head = el("div", "fly-head");
      head.appendChild(el("span", "fly-title", o.title));
      var x = UI.button({ icon: "close", tip: "닫기 (Esc)", cls: "ghost fly-x" });
      x.addEventListener("click", function () { close(name); });
      head.appendChild(x);
      fly.appendChild(head);
      fly.appendChild(el("ul"));
      /* 목록 위에 놓아도 그 아래 도면 자리에 놓인다(끌 때 목록은 비쳐 보인다) */
      fly.addEventListener("dragover", onDragOver);
      fly.addEventListener("drop", onDrop);
    });
  }

  /* 끄는 동안 펼침 목록을 비치게(그 아래 도면이 보이게). dragstart 안에서 바로 바꾸면 끌기가 끊길 수 있어 다음 틱에 */
  function dragging(on) {
    setTimeout(function () { document.body.classList.toggle("dnd", on); }, 0);
  }

  /* ---------------------------------------------------------------- 새로 만들기·놓기 */
  function uniqueName(kind) {
    var base = "새 " + PLACE_LABEL[kind];
    var taken = {};
    (hooks.placeNames(kind) || []).forEach(function (n) { taken[String(n).trim().toLowerCase()] = 1; });
    var name = base, i = 2;
    while (taken[name.toLowerCase()]) { name = base + " " + (i++); }
    return name;
  }

  function create(kind, xy) {
    var isItem = kind === "motor" || kind === "sensor";
    var row = isItem ? { kind: kind, tag: "", note: "", x: xy[0], y: xy[1] }
      : { kind: kind, name: uniqueName(kind), note: "", x: xy[0], y: xy[1] };
    hooks.run("new-" + (++opId), function () { return hooks.post(isItem ? "items" : "places", row); })
      .then(function (r) { return hooks.onCreated(isItem ? "item" : "place", r.id); })
      .catch(hooks.toastErr);
  }

  function placeExisting(ref, xy) {
    var parts = String(ref).split(":");
    var type = parts[0], id = Number(parts[1]);
    if ((type !== "item" && type !== "place") || !isFinite(id)) { return; }
    hooks.run("place-" + (++opId), function () {
      return hooks.post(type === "item" ? "items" : "places", { id: id, x: xy[0], y: xy[1] });
    }).then(function () { return hooks.onPlaced(type, id); }).catch(hooks.toastErr);
  }

  /* value 는 새로 만들 종류 또는 `item:<id>` / `place:<id>`. 화면 좌표 → 도면 좌표 */
  function dropValue(newKind, unplacedRef, clientX, clientY) {
    if (!map || !hooks) { return; }
    var pt = map.mouseEventToContainerPoint({ clientX: clientX, clientY: clientY });
    var xy = toXY(map, map.containerPointToLatLng(pt));
    if (newKind) { create(newKind, xy); } else if (unplacedRef) { placeExisting(unplacedRef, xy); }
  }

  function onDragOver(e) {
    var t = e.dataTransfer && e.dataTransfer.types ? Array.prototype.slice.call(e.dataTransfer.types) : [];
    if (t.indexOf(NEW_TYPE) >= 0 || t.indexOf(UNPLACED_TYPE) >= 0) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  }

  function onDrop(e) {
    document.body.classList.remove("dnd");
    var dt = e.dataTransfer;
    if (!dt) { return; }
    var kind = dt.getData(NEW_TYPE), ref = dt.getData(UNPLACED_TYPE);
    if (!kind && !ref) { return; }
    e.preventDefault();
    e.stopPropagation();
    dropValue(kind, ref, e.clientX, e.clientY);
  }

  /* ---------------------------------------------------------------- 목록 내용 (저장소에서) */
  function placed(r) { return typeof r.x === "number" && typeof r.y === "number"; }

  /* 태그, 그다음 순번(그룹 모터는 태그를 함께 쓴다), 그다음 id 차례 */
  function byTag(a, b) {
    var ta = a.tag == null ? "" : String(a.tag), tb = b.tag == null ? "" : String(b.tag);
    if (ta !== tb) { return ta < tb ? -1 : 1; }
    var sa = a.seq == null ? Infinity : a.seq, sb = b.seq == null ? Infinity : b.seq;
    if (sa !== sb) { return sa < sb ? -1 : 1; }
    return a.id - b.id;
  }

  function rowsOf(name) {
    var items = MapStore.all("items");
    if (name === "unassigned") {
      return items.filter(function (r) { return placed(r) && r.area_id == null; }).sort(byTag).map(function (r) {
        return { ref: "item:" + r.id, type: "item", id: r.id, kind: r.kind, label: UI.itemLabel(r) || "(이름 없음)" };
      });
    }
    var out = items.filter(function (r) { return !placed(r); }).sort(byTag).map(function (r) {
      return { ref: "item:" + r.id, type: "item", id: r.id, kind: r.kind, label: UI.itemLabel(r) || "(이름 없음)" };
    });
    MapStore.all("places").forEach(function (p) {
      if (p.kind === "elec_panel" || placed(p)) { return; }
      out.push({ ref: "place:" + p.id, type: "place", id: p.id, kind: p.kind, label: p.display || p.name || "(이름 없음)" });
    });
    return out;
  }

  function listRow(name, r) {
    var li = el("li");
    li.setAttribute("data-ref", r.ref);
    li.appendChild(MapIcons.paletteSvg(r.kind));
    li.appendChild(el("span", "", r.label));
    if (name === "unplaced") {
      li.draggable = true;
      li.addEventListener("dragstart", function (e) {
        e.dataTransfer.setData(UNPLACED_TYPE, r.ref);
        e.dataTransfer.effectAllowed = "copy";
        dragging(true);
      });
      li.addEventListener("dragend", function () { dragging(false); });
      li.addEventListener("click", function () { if (hooks) { hooks.select(r.type, r.id); } });
    } else {
      li.addEventListener("click", function () { if (hooks) { hooks.focus(r.type, r.id); } });
    }
    return li;
  }

  /* 배지 숫자와 목록. 줄이 바뀐 때만 목록을 다시 만든다. 비면 닫는다 */
  function render(name) {
    var rows = rowsOf(name);
    var b = $("btn-" + name).querySelector(".badge");
    b.textContent = String(rows.length);
    b.classList.toggle("zero", rows.length === 0);
    var sig = rows.map(function (r) { return r.ref + "\u0001" + r.kind + "\u0001" + r.label; }).join("\u0002");
    if (sig !== sigs[name]) {
      sigs[name] = sig;
      var ul = $(name + "-list").querySelector("ul");
      ul.textContent = "";
      rows.forEach(function (r) { ul.appendChild(listRow(name, r)); });
    }
    if (!rows.length && open === name) { close(name); }
  }

  function renderAll() {
    if (!hooks) { return; }
    render("unplaced");
    render("unassigned");
  }

  function onStore() { renderAll(); }

  /* ---------------------------------------------------------------- 펼침 목록 열기·닫기 */
  function show(name) {
    if (open && open !== name) { close(open); }
    open = name;
    $(name + "-list").hidden = false;
    $("btn-" + name).setAttribute("aria-expanded", "true");
  }

  function close(name) {
    $(name + "-list").hidden = true;
    $("btn-" + name).setAttribute("aria-expanded", "false");
    if (open === name) { open = null; }
  }

  function toggle(name) {
    if (open === name) { close(name); return; }
    render(name);
    if ($("btn-" + name).querySelector(".badge").textContent === "0") { return; }   // 빈 목록은 열지 않는다
    show(name);
  }

  /* Esc: 열린 목록이 있으면 닫고 true */
  function closeLists() {
    if (!open) { return false; }
    close(open);
    return true;
  }

  function refreshUnplaced() {
    if (!hooks) { return Promise.resolve(); }
    return MapStore.sync().catch(function () {}).then(renderAll);
  }

  /* 목록 편집 표에서 배치 안 된 항목을 두 번 눌렀을 때: 목록을 펼치고 그 줄을 강조 */
  function highlight(ref) {
    return refreshUnplaced().then(function () {
      if (!hooks) { return; }
      var ul = $("unplaced-list").querySelector("ul");
      Array.prototype.forEach.call(ul.querySelectorAll("li.hl"), function (x) { x.classList.remove("hl"); });
      var li = ul.querySelector("li[data-ref='" + ref + "']");
      if (!li) { return; }
      show("unplaced");
      li.classList.add("hl");
      if (li.scrollIntoView) { li.scrollIntoView({ block: "nearest" }); }
    });
  }

  /* ---------------------------------------------------------------- 붙이기 */
  function attach(m, h) {
    if (hooks) { detach(); }
    map = m;
    hooks = h;
    if (map) {
      var c = map.getContainer();
      c.addEventListener("dragover", onDragOver);
      c.addEventListener("drop", onDrop);
    }
    MapStore.on("change", onStore);
    MapStore.on("reset", onStore);
    MapStore.on("drawing", onStore);
    sigs = { unplaced: null, unassigned: null };
    renderAll();
  }

  function detach() {
    if (map) {
      var c = map.getContainer();
      c.removeEventListener("dragover", onDragOver);
      c.removeEventListener("drop", onDrop);
    }
    MapStore.off("change", onStore);
    MapStore.off("reset", onStore);
    MapStore.off("drawing", onStore);
    if (open) { close(open); }
    map = null;
    hooks = null;
    document.body.classList.remove("dnd");
  }

  buildPalette();
  buildLists();

  window.MapPalette = {
    attach: attach, detach: detach, refreshUnplaced: refreshUnplaced, highlight: highlight, closeLists: closeLists,
    _dropAt: function (kind, x, y) { dropValue(kind, "", x, y); },          // 시험용: 같은 처리 경로
    _dropUnplacedAt: function (ref, x, y) { dropValue("", ref, x, y); }
  };
})();
