// ==UserScript==
// @name         粟湾课程自动连播（重庆城市科技学院）
// @name:en      Suwankj Course Auto Next
// @namespace    https://github.com/Piginn/suwankj-auto-next
// @version      2.0.5
// @description  粟湾平台（如重庆城市科技学院）课程自动连播：视频播完自动进入下一节，遇到测验节点自动跳过，支持 1~2 倍速、卡顿自恢复与运行面板。请遵守所在平台与学校的规定。
// @tag          重庆城市科技学院
// @tag          城科
// @tag          粟湾
// @tag          网课
// @tag          自动播放
// @tag          视频倍速
// @description:en Auto-advance to the next lesson when a course video ends, with speed control and a status panel.
// @author       Piginn
// @license      MIT
// @match        https://*.suwankj.com/user/node*
// @homepageURL  https://github.com/Piginn/suwankj-auto-next
// @supportURL   https://github.com/Piginn/suwankj-auto-next/issues
// @updateURL    https://cdn.jsdelivr.net/gh/Piginn/suwankj-auto-next@main/suwankj-auto-next.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/Piginn/suwankj-auto-next@main/suwankj-auto-next.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  var K_ENABLED = 'wb_auto_next_enabled';
  var K_RATE    = 'wb_playback_rate';
  var K_POS     = 'wb_panel_pos';
  var K_LOCK    = 'wb_panel_locked';
  var K_MUTE    = 'wb_muted';
  var K_DUR     = 'wb_durations';
  var K_LOG     = 'wb_watch_log';
  var K_LAST    = 'wb_last_node';
  var K_DONE    = 'wb_done_ids';

  var RATES = [1, 1.25, 1.5, 2];
  var DEFAULT_DUR = 2600;
  var STALL_MS = 20000;
  var MAX_RELOAD = 3;

  var enabled = localStorage.getItem(K_ENABLED) !== '0';
  var locked  = localStorage.getItem(K_LOCK) === '1';
  var muted   = localStorage.getItem(K_MUTE) === '1';
  var rate = parseFloat(localStorage.getItem(K_RATE));
  if (RATES.indexOf(rate) < 0) rate = 1;

  var video = null;
  var panel = null;
  var drag = null;
  var wakeLock = null;
  var titleTimer = null;
  var lastEndedAt = 0;
  var lastPos = 0;
  var lastMoveAt = Date.now();
  var stallTries = 0;
  var playFailTries = 0;
  var failStop = false;
  var autoJumping = false;
  var sessionStart = Date.now();
  var treeMarked = false;
  var lastDoneCount = -1;

  /* ---------- 存储 ---------- */

  function jget(k, d) {
    try {
      var v = JSON.parse(localStorage.getItem(k));
      return v == null ? d : v;
    } catch (e) { return d; }
  }

  function jset(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  }

  function saveDur(id, sec) {
    if (!id || !sec || !isFinite(sec) || sec <= 0) return;
    var d = jget(K_DUR, {});
    d[id] = Math.round(sec);
    jset(K_DUR, d);
  }

  function logEntry(id, title, startAt, endAt) {
    var l = jget(K_LOG, []);
    l.push({
      id: id,
      title: title,
      start: startAt,
      end: endAt,
      sec: Math.round((endAt - startAt) / 1000)
    });
    if (l.length > 300) l = l.slice(-300);
    jset(K_LOG, l);
  }

  function markDoneId(id) {
    var a = jget(K_DONE, []);
    if (a.indexOf(id) < 0) { a.push(id); jset(K_DONE, a); }
  }

  /* ---------- 课程结构 ---------- */

  function currentId() {
    var m = location.search.match(/nodeId=(\d+)/);
    return m ? m[1] : null;
  }

  function uniqueNodes() {
    var map = new Map();
    var as = document.querySelectorAll('a[href*="/user/node?nodeId="]');
    for (var i = 0; i < as.length; i++) {
      var m = (as[i].getAttribute('href') || '').match(/nodeId=(\d+)/);
      if (!m) continue;
      var title = (as[i].getAttribute('title') || as[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (!map.has(m[1])) map.set(m[1], { id: m[1], title: title });
    }
    return Array.from(map.values());
  }

  function cursor() {
    var list = uniqueNodes();
    var cur = currentId();
    var idx = -1;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === cur) { idx = i; break; }
    }
    return { list: list, idx: idx };
  }

  function isQuiz(t) {
    return /测验|考试|作业|讨论/.test(t || '');
  }

  function planNext() {
    var c = cursor();
    var skipped = [];
    for (var i = c.idx + 1; i < c.list.length; i++) {
      if (isQuiz(c.list[i].title)) { skipped.push(c.list[i].title); continue; }
      return { node: c.list[i], skipped: skipped };
    }
    return { node: null, skipped: skipped };
  }

  function pickVideo() {
    var vs = document.querySelectorAll('video');
    var best = null;
    for (var i = 0; i < vs.length; i++) {
      var v = vs[i];
      if (!v.currentSrc && !v.getAttribute('src')) continue;
      if (!best || (v.duration || 0) > (best.duration || 0)) best = v;
    }
    return best;
  }

  /* ---------- 进度估算 ---------- */

  function fmtDur(sec) {
    sec = Math.max(0, Math.round(sec));
    var h = Math.floor(sec / 3600);
    var m = Math.round((sec % 3600) / 60);
    if (h > 0) return h + 'h' + (m > 0 ? m + 'm' : '');
    return m + 'm';
  }

  function estimate(c) {
    var dur = jget(K_DUR, {});
    var known = [];
    for (var k in dur) {
      if (dur[k] > 0) known.push(dur[k]);
    }
    var avg = known.length
      ? known.reduce(function (a, b) { return a + b; }, 0) / known.length
      : DEFAULT_DUR;

    var remain = 0;
    for (var i = c.idx; i < c.list.length; i++) {
      if (isQuiz(c.list[i].title)) continue;
      remain += (dur[c.list[i].id] || avg);
    }

    if (video && video.duration && isFinite(video.duration)) {
      remain -= Math.max(0, video.duration - (video.currentTime || 0));
    }
    if (remain < 0) remain = 0;

    var realSec = remain / rate;
    var eta = new Date(Date.now() + realSec * 1000);
    var hh = ('0' + eta.getHours()).slice(-2);
    var mm = ('0' + eta.getMinutes()).slice(-2);

    return { remainSec: realSec, eta: hh + ':' + mm };
  }

  /* ---------- 唤醒锁 ---------- */

  function keepAwake() {
    if (!('wakeLock' in navigator)) return;
    if (document.visibilityState !== 'visible') return;
    if (wakeLock) return;
    navigator.wakeLock.request('screen').then(function (wl) {
      wakeLock = wl;
      wl.addEventListener('release', function () { wakeLock = null; });
    }).catch(function () {});
  }

  /* ---------- 提示音 / 通知 ---------- */

  function beep(times) {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      var ctx = new Ctx();
      var n = times || 3;
      for (var i = 0; i < n; i++) {
        var t0 = ctx.currentTime + i * 0.5;
        var o = ctx.createOscillator();
        var g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = 880;
        o.connect(g);
        g.connect(ctx.destination);
        g.gain.setValueAtTime(0.25, t0);
        g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.35);
        o.start(t0);
        o.stop(t0 + 0.36);
      }
      setTimeout(function () {
        try { ctx.close(); } catch (e) {}
      }, n * 600 + 500);
    } catch (e) {}
  }

  function flashTitle() {
    if (titleTimer) return;
    var base = document.title;
    var n = 0;
    titleTimer = setInterval(function () {
      document.title = (n % 2 === 0) ? '✓ 全部完成' : base;
      n++;
      if (n >= 20) {
        clearInterval(titleTimer);
        titleTimer = null;
        document.title = base;
      }
    }, 800);
  }

  function notifyDone() {
    beep(3);
    flashTitle();
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('课程全部播完', { body: '可以回来收尾了', tag: 'wb-done' });
      }
    } catch (e) {}
  }

  /* ---------- 播放控制 ---------- */

  function applyRate() {
    if (!video) return;
    try {
      if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
    } catch (e) {}
  }

  function applyMute() {
    if (!video) return;
    try { video.muted = muted; } catch (e) {}
  }

  function clickContinue() {
    var cands = document.querySelectorAll('button, a, span, div[role="button"]');
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      if (!el.offsetParent) continue;
      var txt = (el.textContent || '').trim();
      if (txt.length > 12) continue;
      if (/^(继续播放|继续学习|继续观看|点击继续|继续)$/.test(txt)) {
        try { el.click(); return true; } catch (e) {}
      }
    }
    return false;
  }

  function reloadSame() {
    var id = currentId();
    if (!id) return;
    var k = 'wb_reload_' + id;
    var n = parseInt(sessionStorage.getItem(k) || '0', 10);
    if (n >= MAX_RELOAD) { failStop = true; return; }
    sessionStorage.setItem(k, String(n + 1));
    location.reload();
  }

  function watchdog() {
    if (!video || !enabled || failStop) return;
    if (video.ended) return;

    if (!video.paused) {
      var cur = video.currentTime || 0;
      if (Math.abs(cur - lastPos) > 0.25) {
        lastPos = cur;
        lastMoveAt = Date.now();
        stallTries = 0;
        playFailTries = 0;
      } else if (Date.now() - lastMoveAt > STALL_MS) {
        lastMoveAt = Date.now();
        stallTries++;
        if (stallTries <= 2) {
          try { video.play(); } catch (e) {}
          if (video.readyState < 3) {
            try { video.load(); } catch (e) {}
          }
        } else {
          reloadSame();
        }
      }
    }
  }

  function onEnded() {
    if (!enabled) return;
    var now = Date.now();
    if (now - lastEndedAt < 3000) return;
    lastEndedAt = now;

    var id = currentId();
    var c = cursor();
    var title = (c.idx >= 0 && c.list[c.idx]) ? c.list[c.idx].title : '';
    if (id) {
      markDoneId(id);
      if (video && video.duration) saveDur(id, video.duration);
      logEntry(id, title, sessionStart, now);
    }

    var p = planNext();
    if (!p.node) {
      var st = panel && panel.querySelector('#wb-state');
      if (st) {
        st.textContent = '✓ 全部完成';
        st.style.color = '#34d399';
      }
      notifyDone();
      return;
    }

    autoJumping = true;
    setTimeout(function () {
      location.href = '/user/node?nodeId=' + p.node.id;
    }, 1200);
  }

  /* ---------- 面板拖动 ---------- */

  function clampIntoView() {
    if (!panel) return;
    var r = panel.getBoundingClientRect();
    var maxX = Math.max(0, window.innerWidth - r.width);
    var maxY = Math.max(0, window.innerHeight - r.height);
    var x = Math.min(Math.max(0, r.left), maxX);
    var y = Math.min(Math.max(0, r.top), maxY);
    if (Math.abs(x - r.left) > 0.5 || Math.abs(y - r.top) > 0.5) {
      panel.style.left = x + 'px';
      panel.style.top = y + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    }
  }

  function savePos() {
    if (!panel) return;
    var r = panel.getBoundingClientRect();
    jset(K_POS, { x: Math.round(r.left), y: Math.round(r.top) });
  }

  function restorePos() {
    var p = jget(K_POS, null);
    if (!p) return;
    panel.style.left = p.x + 'px';
    panel.style.top = p.y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    clampIntoView();
  }

  function startDrag(e) {
    if (locked || e.button !== 0) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    var r = panel.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height };
    panel.style.cursor = 'grabbing';
    document.addEventListener('mousemove', onDrag, true);
    document.addEventListener('mouseup', endDrag, true);
    e.preventDefault();
  }

  function onDrag(e) {
    if (!drag) return;
    var x = e.clientX - drag.dx;
    var y = e.clientY - drag.dy;
    x = Math.min(Math.max(0, x), Math.max(0, window.innerWidth - drag.w));
    y = Math.min(Math.max(0, y), Math.max(0, window.innerHeight - drag.h));
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function endDrag() {
    if (!drag) return;
    drag = null;
    panel.style.cursor = locked ? 'default' : 'grab';
    document.removeEventListener('mousemove', onDrag, true);
    document.removeEventListener('mouseup', endDrag, true);
    clampIntoView();
    savePos();
  }

  /* ---------- 目录打勾 ---------- */

  function markTree() {
    var done = jget(K_DONE, []);
    if (treeMarked && done.length === lastDoneCount) return;
    treeMarked = true;
    lastDoneCount = done.length;
    if (!done.length) return;

    for (var i = 0; i < done.length; i++) {
      var as = document.querySelectorAll('a[href*="nodeId=' + done[i] + '"]');
      for (var j = 0; j < as.length; j++) {
        var a = as[j];
        if (a.querySelector('.wb-done-mark')) continue;
        var s = document.createElement('span');
        s.className = 'wb-done-mark';
        s.textContent = ' ✓';
        s.style.color = '#34d399';
        s.style.fontWeight = '700';
        a.appendChild(s);
      }
    }
  }

  /* ---------- 日志导出 ---------- */

  function exportLog() {
    var l = jget(K_LOG, []);
    if (!l.length) { alert('还没有记录'); return; }

    var rows = [['节点ID', '标题', '开始', '结束', '时长(秒)']];
    for (var i = 0; i < l.length; i++) {
      var e = l[i];
      rows.push([
        e.id,
        '"' + String(e.title).replace(/"/g, '""') + '"',
        new Date(e.start).toLocaleString(),
        new Date(e.end).toLocaleString(),
        e.sec
      ]);
    }

    var csv = '\ufeff' + rows.map(function (r) { return r.join(','); }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'watch-log-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 2000);
  }

  /* ---------- 面板 ---------- */

  function buildPanel() {
    if (panel || !document.body) return;

    var btns = RATES.map(function (r) {
      return '<button data-rate="' + r + '" style="all:unset;cursor:pointer;padding:2px 7px;' +
        'border-radius:4px;font-size:11px;background:#374151;color:#e5e7eb">' + r + 'x</button>';
    }).join('');

    var mini = 'all:unset;cursor:pointer;font-size:11px;padding:2px 8px;border-radius:4px;' +
      'background:#374151;color:#e5e7eb;';

    panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;' +
      'background:#1f2937;color:#e5e7eb;font:12px/1.6 system-ui,"Microsoft YaHei",sans-serif;' +
      'padding:10px 12px;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.35);' +
      'max-width:310px;user-select:none;-webkit-user-select:none;cursor:grab;';

    panel.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:4px">' +
        '<div style="font-weight:600;white-space:nowrap">自动连播 <span id="wb-state"></span></div>' +
        '<button id="wb-lock" style="' + mini + 'white-space:nowrap"></button>' +
      '</div>' +
      '<div id="wb-prog" style="opacity:.9;margin-bottom:2px"></div>' +
      '<div id="wb-cur" style="opacity:.75;margin-bottom:6px"></div>' +
      '<div style="margin-bottom:6px;display:flex;gap:4px;align-items:center">' +
        '<span style="opacity:.7;margin-right:2px">倍速</span>' + btns +
      '</div>' +
      '<div style="margin-bottom:7px;display:flex;gap:4px">' +
        '<button id="wb-mute" style="' + mini + '"></button>' +
        '<button id="wb-resume" style="' + mini + '"></button>' +
        '<button id="wb-export" style="' + mini + '">导出日志</button>' +
      '</div>' +
      '<button id="wb-toggle" style="all:unset;cursor:pointer;background:#374151;color:#e5e7eb;' +
        'padding:3px 10px;border-radius:5px;font-size:12px"></button>';

    document.body.appendChild(panel);
    panel.addEventListener('mousedown', startDrag);

    panel.addEventListener('click', function (e) {
      var t = e.target;

      try {
        if (window.Notification && Notification.permission === 'default') {
          Notification.requestPermission();
        }
      } catch (err) {}

      var rb = t.closest ? t.closest('button[data-rate]') : null;
      if (rb) {
        rate = parseFloat(rb.getAttribute('data-rate'));
        localStorage.setItem(K_RATE, String(rate));
        applyRate();
        render();
        return;
      }

      if (t.id === 'wb-lock') {
        locked = !locked;
        localStorage.setItem(K_LOCK, locked ? '1' : '0');
        panel.style.cursor = locked ? 'default' : 'grab';
        render();
        return;
      }

      if (t.id === 'wb-mute') {
        muted = !muted;
        localStorage.setItem(K_MUTE, muted ? '1' : '0');
        applyMute();
        render();
        return;
      }

      if (t.id === 'wb-resume') {
        var last = localStorage.getItem(K_LAST);
        if (last) location.href = '/user/node?nodeId=' + last;
        return;
      }

      if (t.id === 'wb-export') { exportLog(); return; }

      if (t.id === 'wb-toggle') {
        enabled = !enabled;
        localStorage.setItem(K_ENABLED, enabled ? '1' : '0');
        render();
      }
    });

    panel.style.cursor = locked ? 'default' : 'grab';
    restorePos();
  }

  function render() {
    if (!panel) return;

    var st      = panel.querySelector('#wb-state');
    var prog    = panel.querySelector('#wb-prog');
    var curEl   = panel.querySelector('#wb-cur');
    var toggle  = panel.querySelector('#wb-toggle');
    var lockBtn = panel.querySelector('#wb-lock');
    var muteBtn = panel.querySelector('#wb-mute');
    var resume  = panel.querySelector('#wb-resume');

    st.textContent = failStop ? '✕ 已停' : (enabled ? '● 开' : '○ 关');
    st.style.color = failStop ? '#f87171' : (enabled ? '#34d399' : '#9ca3af');

    Array.prototype.forEach.call(panel.querySelectorAll('button[data-rate]'), function (b) {
      var on = Math.abs(parseFloat(b.getAttribute('data-rate')) - rate) < 0.01;
      b.style.background = on ? '#34d399' : '#374151';
      b.style.color = on ? '#0f172a' : '#e5e7eb';
    });

    lockBtn.textContent = locked ? '已定住' : '定住';
    lockBtn.style.background = locked ? '#34d399' : '#374151';
    lockBtn.style.color = locked ? '#0f172a' : '#e5e7eb';

    muteBtn.textContent = muted ? '取消静音' : '静音';
    muteBtn.style.background = muted ? '#34d399' : '#374151';
    muteBtn.style.color = muted ? '#0f172a' : '#e5e7eb';

    var last = localStorage.getItem(K_LAST);
    var cid = currentId();
    if (last && last !== cid) {
      resume.style.display = '';
      resume.textContent = '续播上次';
    } else {
      resume.style.display = 'none';
    }

    var c = cursor();
    var p = planNext();
    var est = estimate(c);
    var doneCount = (jget(K_DONE, [])).length;

    prog.textContent = '第 ' + (c.idx + 1) + '/' + c.list.length +
      ' 节 · 已完 ' + doneCount +
      ' · 剩 ' + fmtDur(est.remainSec) +
      ' · 预计 ' + est.eta;

    var tip = p.node
      ? ('下节：' + (p.node.title.length > 16 ? p.node.title.slice(0, 16) + '…' : p.node.title))
      : '后面没视频了';
    if (p.skipped.length) tip += '（跳过 ' + p.skipped.length + ' 个测验）';
    if (failStop) tip = '这一节连续失败 ' + MAX_RELOAD + ' 次，已停止';

    curEl.textContent = tip;
    curEl.style.color = failStop ? '#f87171' : '#e5e7eb';

    toggle.textContent = enabled ? '暂停自动跳转' : '开启自动跳转';
  }

  /* ---------- 主循环 ---------- */

  function tick() {
    buildPanel();

    if (!video || !document.contains(video)) {
      video = pickVideo();
      if (video) {
        video.addEventListener('ended', onEnded);
        video.addEventListener('playing', render);
        lastPos = video.currentTime || 0;
        lastMoveAt = Date.now();
      }
    }

    if (video) {
      applyRate();
      applyMute();

      if (video.duration && isFinite(video.duration)) {
        saveDur(currentId(), video.duration);
      }

      if (enabled && !failStop && video.paused && !video.ended) {
        var pr = video.play();
        if (pr && pr.catch) {
          pr.catch(function () {
            playFailTries++;
            if (playFailTries > 3) {
              clickContinue();
              playFailTries = 0;
            }
          });
        }
      }
    }

    watchdog();
    markTree();
    keepAwake();
    render();
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') keepAwake();
  });

  window.addEventListener('pagehide', function () {
    if (autoJumping) return;
    var id = currentId();
    if (id) localStorage.setItem(K_LAST, id);
  });

  setInterval(tick, 1000);
  window.addEventListener('load', function () {
    tick();
    keepAwake();
  });
  window.addEventListener('resize', clampIntoView);
  keepAwake();
})();
