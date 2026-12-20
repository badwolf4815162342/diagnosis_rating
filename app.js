(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var API_URL = (CFG.API_URL || '').trim();
  var MOCK = !API_URL;
  var AUTOSAVE_MS = Math.max(5, Number(CFG.AUTOSAVE_SECONDS) || 30) * 1000;
  var LS_LAST = 'hj_last_code';
  var ANCHORS = ['Sehr schwach', 'Schwach', 'Mittel', 'Gut', 'Sehr gut'];
  var SCALE = [
    ['1', 'Sehr schwach', 'Kaum diagnostisch nützliches Verständnis'],
    ['2', 'Schwach', 'Begrenztes oder vages Verständnis, wichtige Schwächen'],
    ['3', 'Mittel', 'Einiges an bedeutsamem Verständnis, aber unvollständig oder schwach begründet'],
    ['4', 'Gut', 'Nützlich, im Allgemeinen gut begründet, kleinere Einschränkungen'],
    ['5', 'Sehr gut', 'Besonders nützliches, gut begründetes Verständnis der zentralen Schwierigkeiten']
  ];

  /* ---------- state ---------- */
  var S = {
    code: null, label: '', videos: [], diagnoses: [], byVideo: {},
    ratings: {},        // diag_id -> {rating: number|'' , reasoning: string}
    dirty: {},          // diag_id -> true (changed since last successful save)
    step: 0,            // 0 = Start, 1..N = videos, N+1 = Ende
    lastSavedAt: null, saving: false, resave: false, saveState: 'idle', timer: null
  };

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
      else if (v === true) n.setAttribute(k, '');
      else if (v !== false && v !== null && v !== undefined) n.setAttribute(k, v);
    });
    (kids || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function hhmm(d) { return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }); }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  function show(id) {
    ['screen-login', 'screen-app', 'screen-end'].forEach(function (s) { $(s).hidden = (s !== id); });
  }
  function isVideoUrl(u) { return /\.(mp4|mov|webm)$/i.test(String(u || '').split('#')[0].split('?')[0]); }
  function nVideos() { return S.videos.length; }
  function endStep() { return nVideos() + 1; }

  /* ---------- backend (real + mock) ---------- */
  var MOCK_DATA = {
    code: 'test-diag1', label: 'Test 1',
    videos: [
      { video_id: 'T1', page: 1, title: 'Testvideo A', embed_url: '' },
      { video_id: 'T2', page: 2, title: 'Testvideo B', embed_url: '' }
    ],
    diagnoses: [1, 2, 3].map(function (i) {
      return { diag_id: 'T1-' + i, video_id: 'T1', position: i, text: 'Dies ist ein Platzhaltertext (Diagnose ' + i + ' zu Testvideo A).\nBitte keine Bedeutung beimessen – nur zum Testen der Oberfläche.' };
    }).concat([1, 2, 3].map(function (i) {
      return { diag_id: 'T2-' + i, video_id: 'T2', position: i, text: 'Noch ein Platzhaltertext (Diagnose ' + i + ' zu Testvideo B). <b>Kein</b> HTML wird hier interpretiert.' };
    }))
  };

  function delay(ms, v) { return new Promise(function (r) { setTimeout(function () { r(v); }, ms); }); }

  var api = {
    load: function (code) {
      if (MOCK) {
        if (code !== MOCK_DATA.code) return delay(150, { ok: false, error: 'invalid_code' });
        var stored = {};
        try { stored = JSON.parse(lsGet('hj_mock_server_' + code) || '{}'); } catch (e) { stored = {}; }
        return delay(150, { ok: true, label: MOCK_DATA.label, videos: MOCK_DATA.videos, diagnoses: MOCK_DATA.diagnoses, ratings: stored });
      }
      return fetch(API_URL + '?action=load&code=' + encodeURIComponent(code)).then(function (r) { return r.json(); });
    },
    save: function (code, ratings, keepalive) {
      if (MOCK) {
        var stored = {};
        try { stored = JSON.parse(lsGet('hj_mock_server_' + code) || '{}'); } catch (e) { stored = {}; }
        Object.keys(ratings).forEach(function (k) { stored[k] = ratings[k]; });
        lsSet('hj_mock_server_' + code, JSON.stringify(stored));
        return delay(200, { ok: true, saved_at: new Date().toISOString() });
      }
      return fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'save', code: code, ratings: ratings }),
        keepalive: !!keepalive
      }).then(function (r) { return r.json(); });
    }
  };

  /* ---------- local mirror ---------- */
  function mirrorKey(code) { return 'hj_state_' + code; }
  function persist() {
    if (!S.code) return;
    lsSet(mirrorKey(S.code), JSON.stringify({
      ratings: S.ratings, dirty: Object.keys(S.dirty), lastSavedAt: S.lastSavedAt ? S.lastSavedAt.getTime() : null
    }));
  }
  function readMirror(code) {
    try { return JSON.parse(lsGet(mirrorKey(code)) || 'null'); } catch (e) { return null; }
  }
  function isDirty() { return Object.keys(S.dirty).length > 0; }

  /* ---------- login ---------- */
  function showLogin(code, msg) {
    stopTimer();
    show('screen-login');
    $('code-input').value = code || '';
    var err = $('login-error');
    err.hidden = !msg;
    err.textContent = msg || '';
    $('login-btn').disabled = false;
    $('code-input').focus();
  }

  function doLogin(code, auto) {
    $('login-btn').disabled = true;
    $('login-error').textContent = 'Daten werden geladen \u2026';
    $('login-error').hidden = false;
    return api.load(code).then(function (res) {
      if (!res || !res.ok) {
        if (res && res.error === 'invalid_code') {
          lsDel(LS_LAST);
          showLogin(code, 'Dieser Code ist nicht gültig.');
        } else {
          showLogin(code, 'Es ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.');
        }
        return;
      }
      startSession(code, res);
    }).catch(function () {
      showLogin(code, 'Verbindung fehlgeschlagen. Bitte prüfen Sie Ihre Internetverbindung und versuchen Sie es erneut.');
    });
  }

  function startSession(code, res) {
    S.code = code;
    S.label = res.label || '';
    S.videos = (res.videos || []).slice().sort(function (a, b) { return a.page - b.page; });
    S.diagnoses = (res.diagnoses || []).slice().sort(function (a, b) { return a.position - b.position; });
    S.byVideo = {};
    S.videos.forEach(function (v) { S.byVideo[v.video_id] = []; });
    S.diagnoses.forEach(function (d) { if (S.byVideo[d.video_id]) S.byVideo[d.video_id].push(d); });

    // merge: server wins, unless the local mirror has unsaved changes for that diagnosis
    var server = res.ratings || {};
    S.ratings = {};
    S.diagnoses.forEach(function (d) {
      var r = server[d.diag_id];
      S.ratings[d.diag_id] = { rating: r && r.rating ? Number(r.rating) : '', reasoning: r && r.reasoning ? String(r.reasoning) : '' };
    });
    S.dirty = {};
    var m = readMirror(code);
    if (m && m.dirty && m.ratings) {
      m.dirty.forEach(function (id) {
        if (S.ratings[id] && m.ratings[id]) {
          S.ratings[id] = { rating: m.ratings[id].rating || '', reasoning: m.ratings[id].reasoning || '' };
          S.dirty[id] = true;
        }
      });
    }
    S.lastSavedAt = (m && m.lastSavedAt) ? new Date(m.lastSavedAt) : null;
    S.saveState = S.lastSavedAt ? 'saved' : 'idle';
    persist();
    lsSet(LS_LAST, code);

    $('user-label').textContent = S.label ? S.label : '';
    show('screen-app');
    S.step = 0;
    render();
    startTimer();
    if (isDirty()) save({});
  }

  /* ---------- rendering ---------- */
  function pageComplete(vi) {
    var v = S.videos[vi];
    var ds = S.byVideo[v.video_id] || [];
    return ds.length > 0 && ds.every(function (d) { return S.ratings[d.diag_id].rating !== ''; });
  }

  function goto(step, scrollToDiag) {
    step = Math.max(0, Math.min(endStep(), step));
    if (isDirty()) save({});
    S.step = step;
    render(scrollToDiag);
  }

  function render(scrollToDiag) {
    renderStepper();
    if (S.step === endStep()) { renderEnd(); return; }
    show('screen-app');
    var page = $('page');
    clear(page);
    if (S.step === 0) {
      $('band-title').textContent = 'Willkommen';
      renderWelcome(page);
    } else {
      var v = S.videos[S.step - 1];
      $('band-title').textContent = 'Video ' + S.step + ' von ' + nVideos();
      renderVideo(page, v);
    }
    $('btn-back').disabled = S.step === 0;
    $('btn-next').textContent = S.step === 0 ? 'Los geht\u2019s' : 'Weiter';
    updateStatus();
    if (scrollToDiag) {
      var card = $('card-' + scrollToDiag);
      if (card) {
        card.scrollIntoView({ block: 'center' });
        card.classList.add('flash');
        setTimeout(function () { card.classList.remove('flash'); }, 1800);
        return;
      }
    }
    window.scrollTo(0, 0);
    page.focus({ preventScroll: true });
  }

  function renderStepper() {
    var ol = $('stepper');
    clear(ol);
    function item(label, step, done, aria) {
      var b = el('button', {
        type: 'button', 'aria-label': aria,
        class: (S.step === step ? 'current ' : '') + (done ? 'done' : ''),
        'aria-current': S.step === step ? 'step' : false,
        onclick: function () { goto(step); }
      }, [label, done ? el('span', { class: 'tick', 'aria-hidden': 'true', text: '\u2713' }) : null]);
      ol.appendChild(el('li', null, [b]));
    }
    item('Start', 0, false, 'Startseite');
    S.videos.forEach(function (v, i) {
      var done = pageComplete(i);
      item(String(i + 1), i + 1, done, 'Video ' + (i + 1) + (done ? ' (vollständig bewertet)' : ''));
    });
    item('Ende', endStep(), false, 'Abschluss');
  }

  function renderWelcome(page) {
    page.appendChild(el('h2', { text: 'Willkommen und vielen Dank für Ihre Unterstützung!' }));
    page.appendChild(el('p', { class: 'lead', text: 'Sie sehen nacheinander ' + nVideos() + ' kurze Videos, in denen Schülerinnen und Schüler ein Java-Programm debuggen. Zu jedem Video lesen Sie drei schriftliche Diagnosen von Lehrkräften, die dieses Video gesehen haben.' }));
    page.appendChild(el('p', { class: 'lead', text: 'Bitte beurteilen Sie jede Diagnose als Ganzes auf einer Skala von 1 bis 5 und nennen Sie kurz den Hauptgrund für Ihre Bewertung.' }));
    page.appendChild(definitionBox());
    page.appendChild(el('h3', { text: 'Bewertungsskala' }));
    var tbody = el('tbody');
    SCALE.forEach(function (r) {
      tbody.appendChild(el('tr', null, [el('td', { class: 'n', text: r[0] }), el('td', { class: 'w', text: r[1] }), el('td', { text: r[2] })]));
    });
    page.appendChild(el('table', { class: 'scale' }, [
      el('caption', { class: 'sr-only', text: 'Bewertungsskala', style: 'position:absolute;left:-9999px' }),
      el('thead', null, [el('tr', null, [el('th', { text: 'Wert' }), el('th', { text: 'Stufe' }), el('th', { text: 'Bedeutung' })])]),
      tbody
    ]));
    page.appendChild(el('h3', { text: 'Hinweise' }));
    var ul = el('ul', { class: 'hints' });
    [
      'Es gibt keine richtigen oder falschen Antworten.',
      'Bitte arbeiten Sie allein und sprechen Sie nicht mit anderen Beurteilenden über die Diagnosen.',
      'Sie können jederzeit zwischen den Seiten vor- und zurückgehen.',
      'Ihre Eingaben werden alle 30 Sekunden automatisch gespeichert. Sie können jederzeit unterbrechen und später mit Ihrem Code weitermachen.',
      'Die Diagnosen sind vertrauliche Forschungsdaten. Bitte kopieren oder teilen Sie sie nicht.'
    ].forEach(function (t) { ul.appendChild(el('li', { text: t })); });
    page.appendChild(ul);
  }

  function definitionBox() {
    return el('div', { class: 'definition' }, [
      el('h3', { text: 'Was ist eine Diagnose?' }),
      el('p', { text: 'Diagnose bezieht sich auf die Identifizierung und Interpretation der Fähigkeiten, Fehlvorstellungen, Lernbedürfnisse und Motivationszustände der SuS, um angemessene Unterrichts-Entscheidungen und Interventionen zu treffen.' })
    ]);
  }

  function renderVideo(page, v) {
    page.appendChild(el('h2', { text: 'Video ' + S.step + ' von ' + nVideos() + (v.title ? ' \u2013 ' + v.title : '') }));
    var box = el('div', { class: 'video-box' });
    if (isVideoUrl(v.embed_url)) {
      var vid = el('video', { controls: true, preload: 'metadata', src: v.embed_url });
      vid.addEventListener('error', function () {
        var note = el('p', { class: 'video-note', text: 'Das Video kann hier nicht direkt abgespielt werden. Bitte öffnen Sie es über den Knopf in einem neuen Tab.' });
        if (vid.parentNode) vid.parentNode.replaceChild(note, vid);
      });
      box.appendChild(vid);
    }
    if (v.embed_url) {
      box.appendChild(el('a', { class: 'btn btn-secondary', href: v.embed_url, target: '_blank', rel: 'noopener', text: 'Video in neuem Tab öffnen' }));
    }
    page.appendChild(box);
    page.appendChild(definitionBox());
    (S.byVideo[v.video_id] || []).forEach(function (d, i) { page.appendChild(diagCard(d, i + 1)); });
  }

  function diagCard(d, n) {
    var st = S.ratings[d.diag_id];
    var id = d.diag_id;
    var group = 'rating-' + id;
    var row = el('div', { class: 'rating-row' });
    for (var i = 1; i <= 5; i++) {
      (function (val) {
        var input = el('input', { type: 'radio', name: group, value: String(val), id: group + '-' + val, checked: st.rating === val });
        input.addEventListener('change', function () { setRating(id, val); resetBtn.hidden = false; });
        row.appendChild(el('label', { class: 'rate', for: group + '-' + val }, [
          input,
          el('span', { class: 'face' }, [el('span', { class: 'num', text: String(val) }), el('span', { class: 'anchor', text: ANCHORS[val - 1] })])
        ]));
      })(i);
    }
    var resetBtn = el('button', {
      type: 'button', class: 'reset-rating', text: 'Bewertung zurücksetzen', hidden: st.rating === '',
      onclick: function () {
        row.querySelectorAll('input').forEach(function (r) { r.checked = false; });
        setRating(id, ''); resetBtn.hidden = true;
      }
    });
    var ta = el('textarea', { id: 'reason-' + id, rows: '4', maxlength: '5000' });
    ta.value = st.reasoning;
    ta.addEventListener('input', function () { setReasoning(id, ta.value); });

    return el('section', { class: 'card', id: 'card-' + id, 'aria-labelledby': 'h-' + id }, [
      el('h3', { id: 'h-' + id, text: 'Diagnose ' + n }),
      el('p', { class: 'diag-text', text: d.text }),
      el('fieldset', { class: 'rating' }, [el('legend', { text: 'Bewertung (1 = sehr schwach, 5 = sehr gut)' }), row, resetBtn]),
      el('label', { class: 'reason-label', for: 'reason-' + id, text: 'Begründung (Hauptgrund für Ihre Bewertung)' }),
      ta
    ]);
  }

  function renderEnd() {
    show('screen-end');
    var open = [];
    S.videos.forEach(function (v, vi) {
      (S.byVideo[v.video_id] || []).forEach(function (d, di) {
        if (S.ratings[d.diag_id].rating === '') open.push({ vi: vi, di: di, id: d.diag_id });
      });
    });
    var box = $('open-items');
    clear(box);
    if (open.length) {
      box.hidden = false;
      box.appendChild(el('h2', { text: 'Noch offen' }));
      var ul = el('ul');
      open.forEach(function (o) {
        var a = el('a', { href: '#', text: 'Video ' + (o.vi + 1) + ', Diagnose ' + (o.di + 1), onclick: function (e) { e.preventDefault(); goto(o.vi + 1, o.id); } });
        ul.appendChild(el('li', null, [a]));
      });
      box.appendChild(ul);
    } else {
      box.hidden = true;
    }
    updateStatus();
    window.scrollTo(0, 0);
    $('screen-end').focus({ preventScroll: true });
  }

  /* ---------- editing ---------- */
  function setRating(id, val) { S.ratings[id].rating = val; markDirty(id); }
  function setReasoning(id, txt) { S.ratings[id].reasoning = txt; markDirty(id); }
  function markDirty(id) {
    S.dirty[id] = true;
    if (S.saveState !== 'error') S.saveState = 'dirty';
    persist();
    updateStatus();
    renderStepper();
  }
  /* ---------- saving ---------- */
  function updateStatus() {
    var t = '', cls = 'save-status';
    if (S.saveState === 'saving') t = 'Speichert \u2026';
    else if (S.saveState === 'error') { t = 'Nicht gespeichert \u2013 keine Verbindung. Wird erneut versucht.'; cls += ' error'; }
    else if (S.saveState === 'dirty') t = 'Änderungen noch nicht gespeichert';
    else if (S.lastSavedAt) { t = 'Gespeichert um ' + hhmm(S.lastSavedAt); cls += ' ok'; }
    var s = $('save-status');
    s.textContent = t; s.className = cls;
    $('end-status').textContent = t;
  }

  function save(opts) {
    opts = opts || {};
    if (!S.code) return Promise.resolve();
    if (S.saving) { S.resave = true; return Promise.resolve(); }
    var ids = Object.keys(S.dirty);
    if (!ids.length) {
      if (opts.manual) { if (!S.lastSavedAt) S.lastSavedAt = new Date(); S.saveState = 'saved'; updateStatus(); }
      return Promise.resolve();
    }
    var payload = {}, snap = {};
    ids.forEach(function (id) {
      var r = S.ratings[id];
      payload[id] = { rating: r.rating === '' ? '' : r.rating, reasoning: r.reasoning };
      snap[id] = r.rating + '\u0000' + r.reasoning;
    });
    S.saving = true; S.saveState = 'saving'; updateStatus();
    var code = S.code;
    return api.save(code, payload, !!opts.keepalive).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || 'save_failed');
      if (S.code !== code) return;
      ids.forEach(function (id) {
        var r = S.ratings[id];
        if (r && snap[id] === r.rating + '\u0000' + r.reasoning) delete S.dirty[id];
      });
      S.lastSavedAt = res.saved_at ? new Date(res.saved_at) : new Date();
      S.saveState = isDirty() ? 'dirty' : 'saved';
    }).catch(function () {
      if (S.code === code) S.saveState = 'error';
    }).then(function () {
      S.saving = false;
      persist(); updateStatus();
      if (S.resave && S.code === code) { S.resave = false; if (isDirty()) save({}); }
    });
  }

  function startTimer() {
    stopTimer();
    S.timer = setInterval(function () { if (isDirty()) save({}); }, AUTOSAVE_MS);
  }
  function stopTimer() { if (S.timer) { clearInterval(S.timer); S.timer = null; } }

  function logout() {
    var done = function () {
      stopTimer();
      lsDel(LS_LAST);
      S.code = null; S.dirty = {}; S.ratings = {};
      showLogin('', '');
    };
    if (S.code && isDirty()) save({}).then(done); else done();
  }

  /* ---------- wiring ---------- */
  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var code = $('code-input').value.trim();
    if (!code) { showLogin('', 'Dieser Code ist nicht gültig.'); return; }
    doLogin(code, false);
  });
  $('btn-back').addEventListener('click', function () { goto(S.step - 1); });
  $('btn-next').addEventListener('click', function () { goto(S.step + 1); });
  $('btn-save').addEventListener('click', function () { save({ manual: true }); });
  $('end-back').addEventListener('click', function () { goto(nVideos()); });
  $('logout-link').addEventListener('click', function (e) { e.preventDefault(); logout(); });
  $('end-logout').addEventListener('click', function (e) { e.preventDefault(); logout(); });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && S.code && isDirty()) save({ keepalive: true });
  });
  window.addEventListener('online', function () { if (S.code && isDirty()) save({}); });
  window.addEventListener('beforeunload', function (e) {
    if (S.code && isDirty()) { e.preventDefault(); e.returnValue = ''; return ''; }
  });

  /* ---------- init ---------- */
  if (MOCK) $('mock-badge').hidden = false;
  var last = lsGet(LS_LAST);
  if (last) { show('screen-login'); doLogin(last, true); }
  else showLogin('', '');
})();
