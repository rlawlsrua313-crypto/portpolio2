/* 한 화면의 세션: 맨 위 줄, 비밀번호 대화상자, 보기(Viewer) <-> 편집(Editor) 전환, 권한 넘겨주기,
   3초 상태 확인, 보기 화면 자동 새로고침. 지도는 여기서 하나 만들어 MapViewer·MapEditor 가 나눠 쓴다. */
(function () {
  "use strict";

  var api = MapApi.api, createMap = MapApi.createMap;

  var POLL_MS = 3000;
  var CLAIM_MS = 500;
  var NO_PERM = "편집 권한이 없습니다";
  var NO_PW = "편집 비밀번호가 아직 없습니다. 서버 PC에서 비밀번호변경.bat 을 실행하세요";
  var IDLE = "30분 동안 편집이 없어 편집이 끝났습니다";
  var MAXED = "8시간이 지나 편집이 끝났습니다";
  var GONE = "다른 사람이 먼저 넘겨받았습니다";
  var DRAWING_CHANGED = "도면이 바뀌었습니다 — 저장 못 한 칸을 [닫기] 하면 새 도면을 불러옵니다";
  var TAB_ASK_MS = 250;          // 같은 탭 키를 가진 다른 창이 있는지 묻고 기다리는 시간
  var CLAIM_GIVEUP_MS = 10000;   // 이만큼 claim 이 계속 실패하면 [취소]를 보여 준다

  var $ = function (id) { return document.getElementById(id); };

  var map = null;
  var viewerStarted = false;
  var role = "viewer";          // 이 창이 지금 보여 주는 상태
  var status = null;            // 마지막 GET /api/session 응답
  var ended = null;             // 서버가 한 번만 알려 주는 편집 종료 사유(보관)
  var handoverToast = false;    // 넘겨준 뒤 다음 상태 확인에서 새 편집자 이름으로 알린다
  var booted = false;
  var busy = false;             // 보기 <-> 편집 전환 중
  var polling = false, again = false, gen = 0;
  var viewerView = null;        // 편집으로 들어가기 전 보기 화면의 위치·확대
  var claimTimer = null, claiming = false, loginBusy = false, closingLogin = false;
  var loginDlg = null;
  var claimFailSince = null, claimCancellable = false;
  var reloadWanted = false;     // 저장 못 한 칸이 남아 있어 미룬 새로고침
  var pageId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var tabChecked = false;       // 이 창의 탭 키가 다른 창 것과 겹치지 않는지 확인했다
  var channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("map-edit-tab") : null;

  function tab() { return sessionStorage.getItem("editTab") || ""; }

  /* ---------------------------------------------------------------- 요청 */
  /* 편집 요청: 쿠키 + 이 창의 탭 키. 편집 권한을 잃었으면 err.lost = true 로 실패한다. */
  function editFetch(method, url, body) {
    var opt = { method: method, headers: { "X-Edit-Tab": tab() } };
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      opt.body = body;
    } else if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    return api(url, opt).catch(function (e) {
      if (e && e.status === 403 && e.message === NO_PERM) { e.lost = true; }
      throw e;
    });
  }

  /* 파일 내려받기(엑셀): 탭 키를 붙여 받아 {blob, filename} 로 돌려준다. 실패하면 editFetch 와 같은 오류. */
  function editBlob(url) {
    return fetch(url, { method: "GET", headers: { "X-Edit-Tab": tab() } }).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
          var err = new Error((data && data.error) || ("요청 실패 " + r.status));
          err.status = r.status;
          if (r.status === 403 && err.message === NO_PERM) { err.lost = true; }
          throw err;
        });
      }
      var cd = r.headers.get("Content-Disposition") || "";
      var m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
      var name = "";
      try { name = m ? decodeURIComponent(m[1]) : ""; } catch (e) { name = ""; }
      return r.blob().then(function (b) { return { blob: b, filename: name }; });
    });
  }

  function sessionPost(url, body) {
    var opt = { method: "POST", headers: { "X-Edit-Tab": tab() } };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    return api(url, opt);
  }

  /* ---------------------------------------------------------------- 알림 */
  function toast(text, isErr) { UI.toast(text, isErr ? "error" : "info", 6000); }

  /* ---------------------------------------------------------------- 맨 위 줄 */
  function nameOrIp(p) { return (p && (p.name || p.ip)) || ""; }

  function renderBar() {
    if (!status) { return; }
    var me = status.me;
    var kind = role === "editor" ? "Editor · " : "Viewer · ", nm = me.name || "이름 없음", ip = " (" + me.ip + ")";
    var r = UI.chip($("role"), { kind: "neutral", text: "", tip: kind + nm + ip });
    [["role-kind", kind], ["role-name", nm], ["role-ip", ip]].forEach(function (c) {   // 좁은 화면에서는 이름만 보이게 나눠 둔다
      var sp = document.createElement("span");
      sp.className = c[0];
      sp.textContent = c[1];
      r.appendChild(sp);
    });
    var text = "";
    if (role === "viewer") {
      if (status.same_browser) { text = "이 PC의 다른 창에서 편집 중"; }
      else if (status.editor) { text = "편집 중: " + nameOrIp(status.editor); }
    }
    var eb = $("editing-by");
    UI.chip(eb, { kind: "warn", text: text });
    eb.hidden = !text;
  }

  /* ---------------------------------------------------------------- 상태 확인 */
  function poll() {
    if (polling) { again = true; return; }
    polling = true;
    again = false;
    var my = gen;
    api("/api/session", { headers: { "X-Edit-Tab": tab() } }).then(function (st) {
      polling = false;
      if (st.ended) { ended = st.ended; }
      if (st.seq != null) { MapStore.noteSeq(st.seq); }
      if (busy) { return; }                       // 전환이 끝나면 다시 부른다
      if (my !== gen) { again = true; return; }   // 그 사이 로그인·반납 등이 있었다
      apply(st);
    }, function () {
      polling = false;
    }).then(function () {
      if (again && !busy) { again = false; poll(); }
    });
  }

  function endMessage(why, st) {
    if (why && why.reason === "idle") { return IDLE; }
    if (why && why.reason === "max") { return MAXED; }
    if (why && why.reason === "handover") {
      return "편집 권한이 " + ((st.editor && st.editor.name) || why.by || nameOrIp(st.editor)) + " 님에게 넘어갔습니다";
    }
    return NO_PERM;
  }

  function apply(st) {
    status = st;
    var server = st.me.role;
    if (role === "editor" && server !== "editor") {      // 권한이 끝났다(무활동·강제 넘김·재시작 등)
      var why = ended;
      ended = null;
      handoverToast = false;
      leave(null, function () { toast(endMessage(why, st)); });
      return;
    }
    if (role === "editor" && st.handover_requested) {
      handoverToast = true;
      leave(function () { return sessionPost("/api/session/handover_done"); });
      return;
    }
    if (role === "viewer" && server === "editor" && booted) {
      enter();
      return;
    }
    if (handoverToast && role === "viewer") {
      handoverToast = false;
      toast(endMessage(ended || { reason: "handover", by: null }, st));
      ended = null;
    }
    renderBar();
  }

  /* ---------------------------------------------------------------- 보기 */
  function drawingChanged(d) {
    if (!map) { return !!d.drawing; }
    var a = d.drawing, b = map._drawing;
    return !a || a.updated_at !== b.updated_at || a.width !== b.width || a.height !== b.height;
  }

  /* 페이지를 새로 연다. 저장 못 한 칸이 남아 있으면 [닫기] 할 때까지 미룬다. */
  function reloadPage() {
    if (MapEditor.hasOrphan()) {
      if (!reloadWanted) { toast(DRAWING_CHANGED); }
      reloadWanted = true;
      return;
    }
    (window.__reloadPage || function () { location.reload(); })();   // __reloadPage: 시험용 갈고리
  }

  /* 저장소가 가진 자료를 /api/map 과 같은 모양으로 */
  function storeMapData() {
    return {
      drawing: MapStore.drawing, areas: MapStore.all("areas"), warehouses: MapStore.all("warehouses"),
      places: MapStore.all("places"), groups: MapStore.all("groups"),
      walk: { nodes: MapStore.all("nodes"), edges: MapStore.all("edges") }, server_url: MapStore.serverUrl
    };
  }

  function showViewer() {
    return MapStore.sync().catch(function () {}).then(function () {
      var d = storeMapData();
      if (!map) {
        if (!d.drawing) { MapViewer.start(null, d); return; }
        reloadPage();
        return;
      }
      if (drawingChanged(d)) { reloadPage(); return; }
      if (!viewerStarted) {
        viewerStarted = true;
        $("no-drawing").hidden = true;
        $("search").hidden = false;
        MapViewer.start(map, d);
        return;
      }
      map.invalidateSize({ pan: false });
      if (viewerView) { map.setView(viewerView.center, viewerView.zoom, { animate: false }); }
      return MapViewer.resume();                 // 보기 화면은 저장소를 직접 듣고, 다시 서면 저장소 그대로 그린다
    });
  }

  /* ---------------------------------------------------------------- 전환 */
  function finish() {
    busy = false;
    renderBar();
    poll();
  }

  function enter() {
    if (busy) { return; }
    busy = true;
    gen++;
    role = "editor";
    closeLogin();
    renderBar();
    viewerView = map ? { center: map.getCenter(), zoom: map.getZoom() } : null;
    MapViewer.suspend().then(function () {
      return MapEditor.enable(map);
    }).then(finish, finish);
  }

  /* 입력 중인 칸 저장 -> (action: 넘겨주기 완료·반납) -> 편집 끄기 -> 보기. after 는 보기로 바뀐 뒤 부른다.
     strict 이면 action 이 실패할 때 Editor 로 남고 오류를 알린다(탭 키 유지). */
  function leave(action, after, strict) {
    if (busy) { return; }
    busy = true;
    gen++;
    var failed = false;
    MapEditor.flush().then(function () {
      if (!action) { return null; }
      return action().catch(function (e) {
        if (strict) {
          failed = true;
          toast("편집 끝내기 실패: " + (e && e.message ? e.message : e), true);
        }
      });
    }).then(function () {
      if (failed) { return; }
      sessionStorage.removeItem("editTab");
      MapEditor.disable();
      role = "viewer";
      renderBar();
      if (after) { after(); }
      return showViewer();
    }).catch(function () {}).then(finish);
  }

  function endEdit() {
    if (role !== "editor") { return; }
    leave(function () { return sessionPost("/api/session/release"); }, null, true);
  }

  /* ---------------------------------------------------------------- 비밀번호 대화상자 */
  function loginMsg(text, wait) {
    var m = $("login-msg");
    m.textContent = text;
    m.className = wait ? "wait" : "";
  }

  function openLogin() {
    if (busy || role === "editor" || loginDlg.isOpen()) { return; }
    var st = status;
    var pw = $("login-pw");
    loginDlg.open();
    pw.value = "";
    pw.disabled = false;
    $("login-ok").hidden = false;
    $("login-cancel").hidden = false;
    loginMsg("");
    loginBusy = false;
    if (st && st.password_set === false) {
      $("login-intro").textContent = "";
      pw.hidden = true;
      $("login-ok").hidden = true;
      loginMsg(NO_PW);
      $("login-cancel").focus();
      return;
    }
    pw.hidden = false;
    $("login-intro").textContent = st && st.editor
      ? nameOrIp(st.editor) + " 님이 편집 중입니다. 비밀번호를 넣으면 편집 권한을 넘겨받습니다."
      : "편집 비밀번호를 넣으세요.";
    if (st && st.same_browser) {
      $("login-intro").textContent = "이 PC의 다른 창에서 편집 중입니다. 그 창에서 [편집 끝내기]를 누르거나, 계속하면 그 창의 편집이 끝납니다.";
    }
    pw.focus();
  }

  function closeLogin() {
    stopClaim();
    loginBusy = false;
    closingLogin = true;
    loginDlg.close();
    closingLogin = false;
    $("login-pw").value = "";
  }

  function submitLogin(e) {
    e.preventDefault();
    if (loginBusy || $("login-pw").hidden) { return; }
    loginBusy = true;
    loginMsg("");
    sessionPost("/api/session/login", { password: $("login-pw").value }).then(function (d) {
      sessionStorage.setItem("editTab", d.tab);
      gen++;
      if (d.state === "granted") {
        closeLogin();
        poll();
      } else {
        waitClaim();
      }
    }, function (err) {
      loginBusy = false;
      loginMsg(err.message);
      $("login-pw").select();
    });
  }

  /* 앞사람이 넘겨줄 때까지(최대 5초) 0.5초마다 확인한다 */
  function waitClaim() {
    loginMsg("넘겨받는 중…", true);
    $("login-pw").disabled = true;
    $("login-ok").hidden = true;
    $("login-cancel").hidden = true;
    stopClaim();
    claimFailSince = null;
    claimCancellable = false;
    claimTimer = setInterval(function () {
      if (claiming) { return; }
      claiming = true;
      sessionPost("/api/session/claim").then(function (r) {
        claiming = false;
        claimFailSince = null;
        if (!claimTimer) { return; }
        if (r.state === "granted") {
          closeLogin();
          gen++;
          poll();
        } else if (r.state === "gone") {
          closeLogin();
          sessionStorage.removeItem("editTab");
          toast(GONE);
        }
      }, function () {
        claiming = false;
        var now = Date.now();
        if (claimFailSince === null) { claimFailSince = now; }
        if (!claimCancellable && now - claimFailSince >= CLAIM_GIVEUP_MS) {
          claimCancellable = true;
          $("login-cancel").hidden = false;
          $("login-cancel").focus();
          loginMsg("넘겨받는 중… 서버 응답이 없습니다. [취소]로 닫을 수 있습니다", true);
        }
      });
    }, CLAIM_MS);
  }

  function stopClaim() {
    if (claimTimer) { clearInterval(claimTimer); claimTimer = null; }
    claimCancellable = false;
    claimFailSince = null;
  }

  /* 닫기(취소·Esc·×). 넘겨받기를 기다리다 그만둘 때: 받은 탭 키는 버린다(나중에 권한이 와도 이 창은 Viewer 로 남는다).
     false 를 돌려주면 창이 닫히지 않는다(기다리는 중, 아직 취소할 수 없을 때). */
  function onLoginClose() {
    if (closingLogin) { return true; }
    if (claimTimer) {
      if (!claimCancellable) { return false; }
      sessionPost("/api/session/release").catch(function () {});
      sessionStorage.removeItem("editTab");
      gen++;
    }
    stopClaim();
    loginBusy = false;
    $("login-pw").value = "";
    return true;
  }

  function cancelLogin() { loginDlg.close(); }

  /* ---------------------------------------------------------------- 시작 */
  function wire() {
    loginDlg = UI.dialog($("login"), { onClose: onLoginClose });
    $("btn-edit").addEventListener("click", openLogin);
    $("btn-end").addEventListener("click", endEdit);
    $("login-box").addEventListener("submit", submitLogin);
    $("login-cancel").addEventListener("click", cancelLogin);
    document.addEventListener("orphan-closed", function () {
      if (reloadWanted) { location.reload(); }
    });
    if (channel) {
      channel.onmessage = function (ev) {
        var m = ev.data || {};
        if (m.type === "ask" && m.from !== pageId && tabChecked && m.tab && m.tab === tab()) {
          channel.postMessage({ type: "own", tab: m.tab, to: m.from, from: pageId });
        } else if (m.type === "own" && m.to === pageId && m.tab === tab()) {
          sessionStorage.removeItem("editTab");  // 복제된 창: 원래 창이 이 탭 키를 쓰고 있다
        }
      };
    }
  }

  /* 창 복제·닫은 탭 다시 열기는 sessionStorage(탭 키)까지 복사한다.
     같은 탭 키를 쓰는 다른 창이 살아 있으면 그 키를 버리고 Viewer 로 시작한다. */
  function checkTab() {
    if (!channel || !tab()) { tabChecked = true; return Promise.resolve(); }
    channel.postMessage({ type: "ask", tab: tab(), from: pageId });
    return new Promise(function (resolve) {
      setTimeout(function () { tabChecked = true; resolve(); }, TAB_ASK_MS);
    });
  }

  function boot() {
    wire();
    MapStore.on("drawing", function () {         // 도면이 바뀌었다: 저장소는 이미 새 자료. 화면은 페이지를 새로 연다
      if (role === "viewer" && !busy && drawingChanged(storeMapData())) { reloadPage(); }
    });
    checkTab().then(function () {
      return MapStore.load();
    }).then(function () {
      var d = storeMapData();
      if (d.drawing) {
        map = createMap($("map"), d.drawing);
        viewerStarted = true;
      }
      MapViewer.start(map, d);
    }).catch(function (e) {
      $("no-drawing").textContent = "불러오지 못했습니다: " + e.message;
      $("no-drawing").hidden = false;
    }).then(function () {
      booted = true;
      poll();
      setInterval(poll, POLL_MS);
    });
  }

  window.MapSession = {
    role: function () { return role; },
    editFetch: editFetch,
    editBlob: editBlob,
    refresh: poll,
    adoptMap: function (m) { map = m; }
  };

  boot();
})();
