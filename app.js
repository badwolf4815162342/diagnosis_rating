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

  // rubric mode: the three coding rounds; `items` = which diagnoses of the coder the round uses
  var ROUNDS = [
    { key: 'pilot1', name: 'Pilot Coding I', items: 'pilot' },
    { key: 'pilot2', name: 'Pilot Coding II', items: 'pilot' },
    { key: 'final', name: 'Final Coding', items: 'final' }
  ];

  /* ---------- state ---------- */
  var S = {
    mode: 'holistic',   // 'holistic' | 'rubric'
    code: null, label: '', videos: [], diagnoses: [], byVideo: {},
    rubric: null, items: [],   // rubric mode: parsed rubric + the coder's diagnoses (in order)
    ratings: {},        // holistic: diag_id -> {rating: number|'' , reasoning: string}; rubric: see RUBRIC_FIELDS
    dirty: {},          // diag_id -> true (changed since last successful save)
    step: 0,            // 0 = Start, 1..N = videos / diagnoses, N+1 = Ende
    lastSavedAt: null, saving: false, resave: false, saveState: 'idle', timer: null,
    submittedAt: null,  // Date once the answers were sent to the team (from the server)
    resubmit: false,    // ratings changed after submission in this session
    submitting: false, submitError: '',
    st: null,           // active answer store: S itself (holistic) or S.rounds[round] (rubric)
    rounds: null,       // rubric mode: round key -> store with its own items, rubric, ratings, save and submit state
    round: null         // rubric mode: the open round (null = round selection page)
  };
  S.st = S;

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
  function dateTime(d) {
    if (!d || isNaN(d.getTime())) return '';
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ', ' + hhmm(d) + ' Uhr';
  }
  function parseDate(v) { if (!v) return null; var d = new Date(v); return isNaN(d.getTime()) ? null : d; }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  function show(id) {
    ['screen-login', 'screen-app', 'screen-end'].forEach(function (s) { $(s).hidden = (s !== id); });
  }
  function isVideoUrl(u) { return /\.(mp4|mov|webm)$/i.test(String(u || '').split('#')[0].split('?')[0]); }
  function nVideos() { return S.videos.length; }
  function nPages() { return S.mode === 'rubric' ? S.items.length : S.videos.length; }
  function endStep() { return nPages() + 1; }
  function roundName(key) {
    for (var i = 0; i < ROUNDS.length; i++) if (ROUNDS[i].key === key) return ROUNDS[i].name;
    return '';
  }
  function newStore(key) {
    return {
      round: key, items: [], rubric: null, ratings: {}, dirty: {},
      server: {},   // diag_id -> truthy if the Sheet already has a rating row for it
      prefill: {},  // diag_id -> true: unsaved copy from Pilot Coding I, not yet edited by the coder
      lastSavedAt: null, saving: false, resave: false, saveState: 'idle',
      submittedAt: null, resubmit: false, submitting: false, submitError: ''
    };
  }
  function allStores() { return S.rounds ? ROUNDS.map(function (r) { return S.rounds[r.key]; }) : [S]; }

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

  /* Rubric mode (mock): SHORT fake placeholder only. The real rubric comes from the Sheet via the API. */
  var MOCK_RUBRIC_LABEL = 'Test Rubrik';
  function isMockRubric(code) { return /^test-rubric/i.test(String(code || '')); }
  function MR(c, k, key, label, text, example) {
    return { component: c, kind: k, key: key || '', label: label || '', text: text || '', example: example || '' };
  }
  var MOCK_RUBRIC = [
    MR('intro', 'text', '', '', 'Platzhalter: Einleitungstext der Rubrik (Absatz 1).'),
    MR('intro', 'text', '', '', 'Platzhalter: Einleitungstext der Rubrik (Absatz 2).'),
    MR('C1', 'title', '', '1 Platzhalter Komponente', '0/1 pro Dimension'),
    MR('C1', 'source', '', '', 'Text'),
    MR('C1', 'desc', '', '', 'Platzhalter-Beschreibung der Komponente 1.'),
    MR('C1', 'dimension', 'error', 'Error type', 'Platzhalter-Frage zur Dimension 1.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C1', 'dimension', 'cause', 'Cause', 'Platzhalter-Frage zur Dimension 2.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C1', 'dimension', 'process', 'Debugging process', 'Platzhalter-Frage zur Dimension 3.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C1', 'dimension', 'motivation', 'Motivation and affect', 'Platzhalter-Frage zur Dimension 4.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C1', 'rule', '', '', 'Platzhalter-Regel A.'),
    MR('C1', 'rule', '', '', 'Platzhalter-Regel B.'),
    MR('C2', 'title', '', '2 Platzhalter Komponente', '0\u20132'),
    MR('C2', 'source', '', '', 'Text + Video'),
    MR('C2', 'desc', '', '', 'Platzhalter-Beschreibung der Komponente 2.'),
    MR('C2', 'level', '2', 'Stufe zwei', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C2', 'level', '1', 'Stufe eins', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C2', 'level', '0', 'Stufe null', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C2', 'rule', '', '', 'Platzhalter-Regel.'),
    MR('C3', 'title', '', '3 Platzhalter Komponente', '0\u20132'),
    MR('C3', 'source', '', '', 'Text'),
    MR('C3', 'desc', '', '', 'Platzhalter-Beschreibung der Komponente 3.'),
    MR('C3', 'level', '2', 'Stufe zwei', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C3', 'level', '1', 'Stufe eins', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C3', 'level', '0', 'Stufe null', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C3', 'rule', '', '', 'Platzhalter-Regel.'),
    MR('C4', 'title', '', '4 Platzhalter Komponente', '0\u20133'),
    MR('C4', 'source', '', '', 'Text'),
    MR('C4', 'desc', '', '', 'Platzhalter-Beschreibung der Komponente 4.'),
    MR('C4', 'definition', 'claim', 'Claim', 'Platzhalter-Definition des Elements.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'definition', 'grounds', 'Grounds (data)', 'Platzhalter-Definition des Elements.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'definition', 'warrant', 'Warrant', 'Platzhalter-Definition des Elements.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'definition', 'rebuttal', 'Rebuttal', 'Platzhalter-Definition des Elements.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'tree', 'Q1', 'Platzhalter-Frage 1?', 'Platzhalter-Hilfetext zu Frage 1.', '0'),
    MR('C4', 'tree', 'Q2', 'Platzhalter-Frage 2?', 'Platzhalter-Hilfetext zu Frage 2.', '1'),
    MR('C4', 'tree', 'Q3', 'Platzhalter-Frage 3?', 'Platzhalter-Hilfetext zu Frage 3.', '2'),
    MR('C4', 'level', '0', 'Stufe null', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'level', '1', 'Stufe eins', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'level', '2', 'Stufe zwei', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'level', '3', 'Stufe drei', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'edge', '1', 'Platzhalter-Grenzfallregel', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'edge', 'not coded', 'Platzhalter-Grenzfallregel', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C4', 'rule', '', '', 'Platzhalter-Regel 1.'),
    MR('C4', 'rule', '', '', 'Platzhalter-Regel 2.'),
    MR('C5', 'title', '', '5 Platzhalter Komponente', '2 / 1 / 0 / U / N/A'),
    MR('C5', 'source', '', '', 'Text + Video'),
    MR('C5', 'desc', '', '', 'Platzhalter-Beschreibung der Komponente 5.'),
    MR('C5', 'step', '1', 'Platzhalter-Schritt 1', 'Platzhalter-Beschreibung des Schritts.'),
    MR('C5', 'step', '2', 'Platzhalter-Schritt 2', 'Platzhalter-Beschreibung des Schritts.'),
    MR('C5', 'level', '2', 'Stufe zwei', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C5', 'level', '1', 'Stufe eins', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C5', 'level', '0', 'Stufe null', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C5', 'level', 'U', 'Unbestimmt', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C5', 'level', 'NA', 'Kein Befund', 'Platzhalter-Definition.', '\u201ePlatzhalter-Beispiel\u201c'),
    MR('C5', 'rule', '', '', 'Platzhalter-Regel.')
  ];
  var MOCK_RUBRIC_ITEMS = [1, 2, 3, 4].map(function (i) {
    return {
      diag_id: 'M' + i, order: i, case_id: i <= 2 ? 'Case 01' : 'Case 02',
      text: 'Dies ist ein Platzhaltertext (Testdiagnose ' + i + ').\nKeine echten Daten \u2013 nur zum Testen der Oberfl\u00e4che. <b>Kein</b> HTML wird interpretiert.',
      video_url: i <= 2 ? 'https://example.org/platzhalter-video' : ''
    };
  });

  // Pilot II rubric: a copy of the placeholder rubric with a few differences, to test the red marks.
  var MOCK_RUBRIC_PILOT2 = (function () {
    var rows = MOCK_RUBRIC.map(function (r) { return MR(r.component, r.kind, r.key, r.label, r.text, r.example); });
    function find(c, kind, key, text) {
      return rows.filter(function (r) { return r.component === c && r.kind === kind && r.key === (key || '') && (!text || r.text === text); })[0];
    }
    find('intro', 'text', '', 'Platzhalter: Einleitungstext der Rubrik (Absatz 2).').text = 'Platzhalter: GE\u00c4NDERTER Einleitungstext (Absatz 2).';
    find('C1', 'dimension', 'cause').label = 'Cause (neu gefasst)';
    find('C2', 'level', '1').label = 'Stufe eins (neu)';
    rows.splice(rows.indexOf(find('C3', 'rule')) + 1, 0, MR('C3', 'rule', '', '', 'Platzhalter: NEUE Regel.'));
    rows.splice(rows.indexOf(find('C4', 'rule', '', 'Platzhalter-Regel 2.')), 1);
    return rows;
  })();
  var MOCK_PILOT_ITEMS = [['P1', 'Case 13'], ['P2', 'Case 25'], ['P3', 'Case 01']].map(function (p, i) {
    return {
      diag_id: p[0], order: i + 1, case_id: p[1],
      text: 'Dies ist ein Platzhaltertext (Pilot-Testdiagnose ' + (i + 1) + ').\nKeine echten Daten \u2013 nur zum Testen der Oberfl\u00e4che.',
      video_url: p[1] === 'Case 01' ? 'https://example.org/platzhalter-video' : ''
    };
  });
  // mock storage keys; the final round keeps the key names used before there were rounds
  function mockKey(prefix, code, round) { return prefix + code + (round && round !== 'final' ? '_' + round : ''); }
  function parseJson(t) { try { return JSON.parse(t || 'null'); } catch (e) { return null; } }

  function delay(ms, v) { return new Promise(function (r) { setTimeout(function () { r(v); }, ms); }); }

  var api = {
    load: function (code) {
      if (MOCK) {
        if (isMockRubric(code)) {
          var rs = {}, sub = {};
          ROUNDS.forEach(function (r) {
            rs[r.key] = parseJson(lsGet(mockKey('hj_mock_rubric_server_', code, r.key))) || {};
            sub[r.key] = lsGet(mockKey('hj_mock_submitted_', code, r.key)) || '';
          });
          return delay(150, {
            ok: true, mode: 'rubric', label: MOCK_RUBRIC_LABEL, coder: 'A',
            rubrics: { pilot1: MOCK_RUBRIC, pilot2: MOCK_RUBRIC_PILOT2, final: MOCK_RUBRIC },
            items: { pilot: MOCK_PILOT_ITEMS, final: MOCK_RUBRIC_ITEMS }, ratings: rs, submitted_at: sub
          });
        }
        if (code !== MOCK_DATA.code) return delay(150, { ok: false, error: 'invalid_code' });
        var stored = {};
        try { stored = JSON.parse(lsGet('hj_mock_server_' + code) || '{}'); } catch (e) { stored = {}; }
        return delay(150, { ok: true, label: MOCK_DATA.label, videos: MOCK_DATA.videos, diagnoses: MOCK_DATA.diagnoses, ratings: stored, submitted_at: lsGet('hj_mock_submitted_' + code) || '' });
      }
      return fetch(API_URL + '?action=load&code=' + encodeURIComponent(code)).then(function (r) { return r.json(); });
    },
    // extra (rubric mode only): { round: key, prefill: [diag_ids that must not overwrite an existing row] }
    save: function (code, ratings, keepalive, extra) {
      if (MOCK) {
        var mkey = isMockRubric(code) ? mockKey('hj_mock_rubric_server_', code, extra && extra.round) : 'hj_mock_server_' + code;
        var stored = parseJson(lsGet(mkey)) || {};
        Object.keys(ratings).forEach(function (k) {
          if (stored[k] && extra && extra.prefill.indexOf(k) >= 0) return;
          stored[k] = ratings[k];
        });
        lsSet(mkey, JSON.stringify(stored));
        return delay(200, { ok: true, saved_at: new Date().toISOString() });
      }
      var body = { action: 'save', code: code, ratings: ratings };
      if (extra) {
        body.round = extra.round;
        if (extra.prefill.length) body.prefill = extra.prefill;
      }
      return fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body),
        keepalive: !!keepalive
      }).then(function (r) { return r.json(); });
    },
    submit: function (code, round) {
      if (MOCK) {
        var rub = isMockRubric(code);
        var stored = parseJson(lsGet(rub ? mockKey('hj_mock_rubric_server_', code, round) : 'hj_mock_server_' + code)) || {};
        var missing = 0;
        if (rub) {
          (round === 'final' ? MOCK_RUBRIC_ITEMS : MOCK_PILOT_ITEMS).forEach(function (it) {
            var r = stored[it.diag_id] || {};
            if (!RUBRIC_FIELDS_REQUIRED.every(function (f) { return r[f] !== '' && r[f] !== null && r[f] !== undefined; })) missing++;
          });
        } else {
          MOCK_DATA.diagnoses.forEach(function (d) { if (!(stored[d.diag_id] && Number(stored[d.diag_id].rating) >= 1)) missing++; });
        }
        if (missing) return delay(200, { ok: false, error: 'incomplete', missing: missing });
        var ts = new Date().toISOString();
        lsSet(mockKey('hj_mock_submitted_', code, round), ts);
        return delay(200, { ok: true, submitted_at: ts });
      }
      return fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'submit', code: code, round: round || undefined })
      }).then(function (r) { return r.json(); });
    }
  };
  var RUBRIC_FIELDS_REQUIRED = ['error', 'cause', 'process', 'motivation', 'technical', 'specificity', 'reasoning', 'plausibility'];

  /* ---------- local mirror ---------- */
  function mirrorKey(st) { return S.mode === 'rubric' ? 'hj_rstate_' + S.code + '_' + st.round : 'hj_state_' + S.code; }
  function persist(st) {
    st = st || S.st;
    if (!S.code || !st) return;
    var o = { ratings: st.ratings, dirty: Object.keys(st.dirty), lastSavedAt: st.lastSavedAt ? st.lastSavedAt.getTime() : null };
    if (st.prefill) o.prefill = Object.keys(st.prefill);
    lsSet(mirrorKey(st), JSON.stringify(o));
  }
  function readMirror(st) { return parseJson(lsGet(mirrorKey(st))); }
  // server wins, unless the local mirror has unsaved changes for that diagnosis
  function mergeMirror(st, m, norm, server) {
    if (m && m.dirty && m.ratings) {
      var pre = m.prefill || [];
      m.dirty.forEach(function (id) {
        var isPrefill = pre.indexOf(id) >= 0;
        if (isPrefill && server[id]) return; // an untouched prefill never replaces a stored rating
        if (st.ratings[id] && m.ratings[id]) {
          st.ratings[id] = norm(m.ratings[id]);
          st.dirty[id] = true;
          if (isPrefill) st.prefill[id] = true;
        }
      });
    }
    st.lastSavedAt = (m && m.lastSavedAt) ? new Date(m.lastSavedAt) : null;
    st.saveState = st.lastSavedAt ? 'saved' : 'idle';
  }
  function isDirty(st) { st = st || S.st; return !!st && Object.keys(st.dirty).length > 0; }
  function anyDirty() { return allStores().some(function (st) { return isDirty(st); }); }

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
    var rubricMode = res.mode === 'rubric';
    // a backend without the round fields would write pilot ratings into the final tab -> refuse
    if (rubricMode && !(res.rubrics && res.items && res.ratings)) {
      showLogin(code, 'Der Server ist noch nicht auf dem neuesten Stand. Bitte informieren Sie das Team.');
      return;
    }
    S.mode = rubricMode ? 'rubric' : 'holistic';
    S.code = code;
    S.label = res.label || '';
    S.ratings = {};
    S.dirty = {};
    S.st = S; S.rounds = null; S.round = null; S.rubric = null; S.items = [];
    S.submittedAt = null; S.resubmit = false; S.submitting = false; S.submitError = '';
    if (rubricMode) {
      S.videos = []; S.diagnoses = []; S.byVideo = {};
      var rounds = {};
      ROUNDS.forEach(function (r) { rounds[r.key] = rubricStore(r, res); });
      S.rounds = rounds;
      lsDel('hj_rstate_' + code); // mirror from before there were rounds (taken over into Final Coding)
    } else {
      var server = res.ratings || {};
      S.submittedAt = parseDate(res.submitted_at);
      S.videos = (res.videos || []).slice().sort(function (a, b) { return a.page - b.page; });
      S.diagnoses = (res.diagnoses || []).slice().sort(function (a, b) { return a.position - b.position; });
      S.byVideo = {};
      S.videos.forEach(function (v) { S.byVideo[v.video_id] = []; });
      S.diagnoses.forEach(function (d) { if (S.byVideo[d.video_id]) S.byVideo[d.video_id].push(d); });
      S.diagnoses.forEach(function (d) {
        var r = server[d.diag_id];
        S.ratings[d.diag_id] = { rating: r && r.rating ? Number(r.rating) : '', reasoning: r && r.reasoning ? String(r.reasoning) : '' };
      });
      mergeMirror(S, readMirror(S), function (r) { return { rating: r.rating || '', reasoning: r.reasoning || '' }; }, server);
    }
    allStores().forEach(function (st) { persist(st); });
    lsSet(LS_LAST, code);

    $('user-label').textContent = S.label ? S.label : '';
    startTimer();
    if (rubricMode) {
      showRounds();
    } else {
      show('screen-app');
      S.step = 0;
      render();
    }
    allStores().forEach(function (st) { if (isDirty(st)) save({}, st); });
  }

  function rubricStore(r, res) {
    var st = newStore(r.key);
    var server = res.ratings[r.key] || {};
    st.items = (res.items[r.items] || []).slice().sort(function (a, b) { return a.order - b.order; });
    // red marks exist only in Pilot Coding II (compared with the Pilot Coding I rubric)
    st.rubric = parseRubric(res.rubrics[r.key] || [], r.key === 'pilot2' ? (res.rubrics.pilot1 || []) : null);
    st.items.forEach(function (d) { st.ratings[d.diag_id] = normRubric(server[d.diag_id]); });
    Object.keys(server).forEach(function (id) { st.server[id] = true; });
    st.submittedAt = parseDate(res.submitted_at && res.submitted_at[r.key]);
    var m = readMirror(st) || (r.key === 'final' ? parseJson(lsGet('hj_rstate_' + S.code)) : null);
    mergeMirror(st, m, normRubric, server);
    return st;
  }

  /* ---------- round selection (rubric mode) ---------- */
  function showRounds() {
    S.round = null; S.st = null; S.items = []; S.rubric = null; S.step = 0;
    show('screen-app');
    renderRounds();
    window.scrollTo(0, 0);
    $('page').focus({ preventScroll: true });
  }

  function renderRounds() {
    $('stepper-wrap').hidden = true;
    $('footbar').hidden = true;
    $('round-link').hidden = true;
    $('band-title').textContent = 'Runde w\u00e4hlen';
    var page = $('page');
    clear(page);
    page.appendChild(el('h2', { text: 'Welche Runde m\u00f6chten Sie bearbeiten?' }));
    var list = el('div', { class: 'round-list' });
    ROUNDS.forEach(function (r) {
      var st = S.rounds[r.key];
      var n = st.items.length;
      var done = st.items.filter(function (d) { return itemState(d.diag_id, st) === 'done'; }).length;
      var when = dateTime(st.submittedAt);
      list.appendChild(el('button', { type: 'button', class: 'round-card', id: 'round-' + r.key, onclick: function () { openRound(r.key); } }, [
        el('span', { class: 'round-name', text: r.name }),
        el('span', { class: 'round-progress', text: n ? done + ' von ' + n + ' vollst\u00e4ndig bewertet' : 'Noch keine Diagnosen hinterlegt' }),
        when ? el('span', { class: 'round-sent', text: 'Gesendet am ' + when }) : null,
        st.saveState === 'error' ? el('span', { class: 'round-unsaved', text: 'Nicht gespeichert \u2013 wird erneut versucht.' }) : null
      ]));
    });
    page.appendChild(list);
  }

  function openRound(key) {
    S.round = key;
    S.st = S.rounds[key];
    S.items = S.st.items;
    S.rubric = S.st.rubric;
    if (key === 'pilot2') prefillPilot2();
    S.step = 0;
    show('screen-app');
    render();
    if (isDirty()) save({});
  }

  function switchRound() {
    if (isDirty()) save({});
    showRounds();
  }

  // Pilot Coding II starts as a copy of Pilot Coding I; existing Pilot II ratings are never touched.
  function prefillPilot2() {
    var p1 = S.rounds.pilot1, p2 = S.rounds.pilot2;
    p2.items.forEach(function (d) {
      var id = d.diag_id;
      if (p2.server[id] || p2.dirty[id] || hasRating(p2.ratings[id])) return;
      var src = p1.ratings[id];
      if (!src || !hasRating(src)) return;
      p2.ratings[id] = normRubric(src);
      p2.dirty[id] = true;
      p2.prefill[id] = true;
      if (p2.saveState !== 'error') p2.saveState = 'dirty';
    });
    persist(p2);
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
    $('stepper-wrap').hidden = false;
    $('footbar').hidden = false;
    $('round-link').hidden = S.mode !== 'rubric';
    renderStepper();
    if (S.step === endStep()) { renderEnd(); return; }
    show('screen-app');
    var page = $('page');
    clear(page);
    var prefix = S.mode === 'rubric' ? roundName(S.round) + ' \u00b7 ' : '';
    if (S.step === 0) {
      $('band-title').textContent = prefix + 'Willkommen';
      if (S.mode === 'rubric') renderRubricWelcome(page); else renderWelcome(page);
    } else if (S.mode === 'rubric') {
      var it = S.items[S.step - 1];
      $('band-title').textContent = prefix + 'Diagnose ' + S.step + ' von ' + nPages() + (it.case_id ? ' \u00b7 ' + it.case_id : '');
      renderRubricItem(page, it, S.step);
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
    var rub = S.mode === 'rubric';
    ol.className = 'stepper' + (rub ? ' compact' : '');
    $('stepper-wrap').className = 'stepper-wrap' + (rub ? ' static' : '');
    $('stepper-legend').hidden = !rub;
    if (rub) { renderRubricStepper(ol); return; }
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
    $('end-back').textContent = S.mode === 'rubric' ? 'Zur\u00fcck zu den Diagnosen' : 'Zur\u00fcck zu den Videos';
    $('end-round').hidden = $('end-rounds').hidden = S.mode !== 'rubric';
    $('end-round').textContent = S.mode === 'rubric' ? roundName(S.round) : '';
    var open = [];
    if (S.mode === 'rubric') {
      S.items.forEach(function (d, i) {
        if (itemState(d.diag_id) !== 'done') open.push({ step: i + 1, id: d.diag_id, label: 'Diagnose ' + (i + 1) + (d.case_id ? ' (' + d.case_id + ')' : ''), partial: itemState(d.diag_id) === 'partial' });
      });
    } else S.videos.forEach(function (v, vi) {
      (S.byVideo[v.video_id] || []).forEach(function (d, di) {
        if (S.ratings[d.diag_id].rating === '') open.push({ step: vi + 1, id: d.diag_id, label: 'Video ' + (vi + 1) + ', Diagnose ' + (di + 1) });
      });
    });
    var total = S.mode === 'rubric' ? S.items.length : S.diagnoses.length;
    $('screen-end').classList.toggle('end-incomplete', open.length > 0);
    if (open.length) {
      $('end-title').textContent = 'Noch nicht ganz fertig';
      $('end-text').textContent = 'Danke f\u00fcr Ihre bisherige Arbeit! Ihre Bewertungen sind gespeichert, aber ' + (open.length === 1 ? 'eine Diagnose ist' : open.length + ' von ' + total + ' Diagnosen sind') + ' noch nicht vollst\u00e4ndig bewertet. Bitte holen Sie das nach und senden Sie danach Ihre Antworten an das Team.';
    } else {
      $('end-title').textContent = 'Vielen Dank!';
      $('end-text').textContent = 'Ihre Bewertungen sind gespeichert. Mit Ihrem Code k\u00f6nnen Sie jederzeit zur\u00fcckkehren und Angaben \u00e4ndern.';
    }
    var box = $('open-items');
    clear(box);
    if (open.length) {
      box.hidden = false;
      box.appendChild(el('h2', { text: 'Noch offen: ' + open.length + ' von ' + total }));
      var ul = el('ul');
      open.forEach(function (o) {
        var a = el('a', { href: '#', text: o.label, onclick: function (e) { e.preventDefault(); goto(o.step, o.id); } });
        ul.appendChild(el('li', null, [a, o.partial ? ' (teilweise bewertet)' : null]));
      });
      box.appendChild(ul);
    } else {
      box.hidden = true;
    }
    var empty = S.mode === 'rubric' && total === 0;
    if (empty) {
      $('end-title').textContent = 'Noch keine Diagnosen';
      $('end-text').textContent = 'F\u00fcr diese Runde sind noch keine Diagnosen hinterlegt.';
    }
    renderSubmit(open.length === 0);
    $('submit-area').hidden = empty;
    updateStatus();
    window.scrollTo(0, 0);
    $('screen-end').focus({ preventScroll: true });
  }

  /* ---------- submit to team ---------- */
  function renderSubmit(complete) {
    var box = $('submit-area');
    clear(box);
    box.hidden = false;
    box.classList.toggle('submit-locked', !complete);
    if (!complete) {
      box.appendChild(el('h2', { text: 'Antworten senden' }));
      box.appendChild(el('p', { text: 'Der Knopf wird aktiv, sobald alle Diagnosen vollst\u00e4ndig bewertet sind.' }));
      box.appendChild(el('button', { type: 'button', class: 'btn btn-primary', disabled: true, text: 'Antworten an das Team senden' }));
      return;
    }
    var st = S.st;
    var sent = !!st.submittedAt;
    var when = dateTime(st.submittedAt);
    if (sent) {
      box.appendChild(el('h2', { text: 'Gesendet' }));
      box.appendChild(el('p', { role: 'status', text: 'Vielen Dank! Ihre Antworten wurden ' + (when ? 'am ' + when + ' ' : '') + 'an das Team gesendet.' }));
      if (st.resubmit) {
        box.appendChild(el('p', null, [
          'Sie haben seitdem Angaben ge\u00e4ndert. ',
          el('button', { type: 'button', class: 'submit-resend', text: 'Erneut senden', disabled: st.submitting, onclick: doSubmit })
        ]));
      }
    } else {
      box.appendChild(el('h2', { text: 'Alles bewertet' }));
      box.appendChild(el('p', { text: S.mode === 'rubric' ? 'Alle Diagnosen sind vollst\u00e4ndig bewertet. Wenn Sie fertig sind, senden Sie Ihre Antworten bitte an das Team.' : 'Alle Diagnosen sind bewertet. Wenn Sie fertig sind, senden Sie Ihre Antworten bitte an das Team.' }));
      box.appendChild(el('button', {
        type: 'button', id: 'submit-btn', class: 'btn btn-primary', disabled: st.submitting,
        text: st.submitting ? 'Wird gesendet \u2026' : 'Antworten an das Team senden', onclick: doSubmit
      }));
    }
    if (st.submitError) box.appendChild(el('p', { class: 'submit-error', role: 'alert', text: st.submitError }));
  }

  function waitSaved(st, n) {
    if (!st.saving || n > 100) return Promise.resolve();
    return delay(200).then(function () { return waitSaved(st, n + 1); });
  }

  function doSubmit() {
    var st = S.st;
    if (!st || st.submitting || !S.code) return;
    var code = S.code;
    function stale() { return S.code !== code || allStores().indexOf(st) < 0; }
    st.submitting = true; st.submitError = '';
    renderSubmit(true);
    waitSaved(st, 0).then(function () { return save({}, st); }).then(function () { return waitSaved(st, 0); }).then(function () {
      if (isDirty(st)) { var e = new Error('unsaved'); e.userMsg = 'Ihre \u00c4nderungen konnten nicht gespeichert werden. Bitte pr\u00fcfen Sie Ihre Internetverbindung und versuchen Sie es erneut.'; throw e; }
      return api.submit(code, st.round);
    }).then(function (res) {
      if (stale()) return;
      if (res && res.ok) {
        st.submittedAt = parseDate(res.submitted_at) || new Date();
        st.resubmit = false;
        return;
      }
      var err = res && res.error;
      var e = new Error(err || 'submit_failed');
      if (err === 'incomplete') e.userMsg = 'Es sind noch nicht alle Diagnosen vollst\u00e4ndig bewertet' + (res.missing ? ' (' + res.missing + ' offen)' : '') + '. Bitte erg\u00e4nzen Sie die fehlenden Angaben.';
      else if (err === 'busy') e.userMsg = 'Der Server ist gerade ausgelastet. Bitte versuchen Sie es in einem Moment erneut.';
      else e.userMsg = 'Das Senden ist fehlgeschlagen. Bitte versuchen Sie es sp\u00e4ter erneut.';
      throw e;
    }).catch(function (e) {
      if (stale()) return;
      st.submitError = (e && e.userMsg) || 'Verbindung fehlgeschlagen. Bitte pr\u00fcfen Sie Ihre Internetverbindung und versuchen Sie es erneut.';
    }).then(function () {
      if (stale()) return;
      st.submitting = false;
      if (S.st === st) { if (S.step === endStep()) renderEnd(); }
      else if (S.rounds && !S.round) renderRounds();
    });
  }

  /* ================= rubric mode ================= */
  var RUBRIC_FIELDS = ['error', 'cause', 'process', 'motivation', 'technical', 'specificity', 'reasoning', 'reasoning_path', 'plausibility', 'central_finding', 'note'];
  var C1_FIELDS = ['error', 'cause', 'process', 'motivation'];
  var C1_DEFAULT = { error: 'Error type', cause: 'Cause', process: 'Debugging process', motivation: 'Motivation and affect' };
  var PL_VALUES = ['2', '1', '0', 'U', 'NA'];
  var TOULMIN_COLORS = { claim: '#2563eb', grounds: '#059669', warrant: '#d97706', rebuttal: '#c026d3' };

  function tx(v) { return v === null || v === undefined ? '' : String(v); }

  function emptyRubricRating() {
    return { error: '', cause: '', process: '', motivation: '', technical: '', specificity: '', reasoning: '', reasoning_path: '', plausibility: '', central_finding: '', note: '' };
  }
  function normRubric(r) {
    r = r || {};
    var o = emptyRubricRating();
    function num(v, max) {
      if (v === '' || v === null || v === undefined) return '';
      var n = Number(v);
      return isFinite(n) && Math.floor(n) === n && n >= 0 && n <= max ? n : '';
    }
    C1_FIELDS.forEach(function (f) { o[f] = num(r[f], 1); });
    // C1 is all-or-nothing: once any dimension is set, the others count as 0
    if (C1_FIELDS.some(function (f) { return o[f] !== ''; })) C1_FIELDS.forEach(function (f) { if (o[f] === '') o[f] = 0; });
    o.technical = num(r.technical, 2);
    o.specificity = num(r.specificity, 2);
    o.reasoning = num(r.reasoning, 3);
    var p = tx(r.plausibility).trim().toUpperCase();
    if (p === 'N/A') p = 'NA';
    o.plausibility = PL_VALUES.indexOf(p) >= 0 ? p : '';
    ['reasoning_path', 'central_finding', 'note'].forEach(function (f) { o[f] = tx(r[f]); });
    return o;
  }

  function hasRating(r) { return RUBRIC_FIELDS.some(function (f) { return r[f] !== '' && r[f] !== null && r[f] !== undefined; }); }

  // rows with an id made of component + kind + key + running number among rows with the same three
  function indexRubric(rows) {
    var seen = {};
    return (rows || []).map(function (r) {
      var row = {
        component: tx(r.component).trim(), kind: tx(r.kind).trim(), key: tx(r.key).trim(),
        label: tx(r.label), text: tx(r.text), example: tx(r.example), mark: ''
      };
      if (row.kind === 'text' && row.component !== 'intro') row.kind = 'desc';
      var base = [row.component, row.kind, row.key].join('\u0001');
      seen[base] = (seen[base] || 0) + 1;
      return { id: base + '\u0001' + seen[base], row: row };
    });
  }
  // With `prev`: marks rows that differ from / are new compared with `prev` ('changed') and appends
  // the rows that only exist in `prev` ('removed'). Without it, no row is marked.
  function markRubric(rows, prev) {
    var cur = indexRubric(rows);
    var out = cur.map(function (x) { return x.row; });
    if (!prev) return out;
    function clean(v) { return v.replace(/\r\n?/g, '\n').trim(); }
    var old = indexRubric(prev), byId = {}, used = {};
    old.forEach(function (x) { byId[x.id] = x.row; });
    cur.forEach(function (x) {
      var o = byId[x.id];
      used[x.id] = true;
      if (!o || ['label', 'text', 'example'].some(function (f) { return clean(o[f]) !== clean(x.row[f]); })) x.row.mark = 'changed';
    });
    old.forEach(function (x) {
      if (used[x.id]) return;
      x.row.mark = 'removed';
      out.push(x.row);
    });
    return out;
  }

  function parseRubric(rows, prev) {
    var R = { intro: [], comps: {} };
    markRubric(rows, prev).forEach(function (row) {
      var c = row.component, k = row.kind;
      if (c === 'intro') { if (k === 'text' && row.text) R.intro.push(row); return; }
      if (!c) return;
      var C = R.comps[c] || (R.comps[c] = { title: null, source: null, oldSource: null, desc: [], dimension: [], level: [], rule: [], definition: [], tree: [], edge: [], step: [], changed: false });
      if (k === 'title') { if (row.mark !== 'removed') C.title = row; }
      else if (k === 'source') { if (row.mark === 'removed') C.oldSource = row; else C.source = row; }
      else if (C[k] && Array.isArray(C[k])) C[k].push(row);
      else return;
      if (row.mark && k !== 'tree') C.changed = true; // tree rows are not displayed
    });
    return R;
  }
  function comp(c) { return (S.rubric && S.rubric.comps[c]) || null; }
  function levelRow(c, key) {
    var C = comp(c);
    if (!C) return null;
    for (var i = 0; i < C.level.length; i++) if (C.level[i].key === String(key) && C.level[i].mark !== 'removed') return C.level[i];
    return null;
  }
  // red "geändert" / "entfernt" tag next to a marked rubric row
  function changeTag(mark) {
    return mark ? el('span', { class: 'chg-tag', text: mark === 'removed' ? 'entfernt' : 'ge\u00e4ndert' }) : null;
  }
  function marked(base, mark) { return mark ? base + ' ' + mark : base; }

  /* completeness: C1 touched + C2 + C3 + C4 + C5 plausibility */
  function itemState(id, st) {
    var r = (st || S.st).ratings[id];
    var n = [r.error !== '', r.technical !== '', r.specificity !== '', r.reasoning !== '', r.plausibility !== ''].filter(Boolean).length;
    if (n === 5) return 'done';
    return (n > 0 || r.note || r.central_finding) ? 'partial' : '';
  }

  function renderRubricStepper(ol) {
    function chip(label, step, state, aria) {
      var b = el('button', {
        type: 'button', 'aria-label': aria,
        class: (S.step === step ? 'current ' : '') + (state || ''),
        'aria-current': S.step === step ? 'step' : false,
        onclick: function () { goto(step); }
      }, [label, state === 'done' ? el('span', { class: 'tick', 'aria-hidden': 'true', text: '\u2713' }) : null]);
      ol.appendChild(el('li', null, [b]));
    }
    chip('Start', 0, '', 'Startseite');
    S.items.forEach(function (d, i) {
      var st = itemState(d.diag_id);
      chip(String(i + 1), i + 1, st, 'Diagnose ' + (i + 1) + (st === 'done' ? ' (vollst\u00e4ndig bewertet)' : st === 'partial' ? ' (teilweise bewertet)' : ''));
    });
    chip('Ende', endStep(), '', 'Abschluss');
    var lg = $('stepper-legend');
    var nDone = S.items.filter(function (d) { return itemState(d.diag_id) === 'done'; }).length;
    lg.textContent = nDone + ' von ' + S.items.length + ' vollst\u00e4ndig bewertet \u00b7 \u2713 = vollst\u00e4ndig \u00b7 gestrichelt = begonnen';
  }

  function renderRubricWelcome(page) {
    var n = S.items.length;
    page.appendChild(el('h2', { text: 'Willkommen zur Rubrik-Bewertung \u2013 ' + roundName(S.round) }));
    if (S.round === 'pilot2') {
      page.appendChild(el('div', { class: 'change-hint', role: 'note' }, [
        el('p', { text: 'Rot markiert = in der Rubrik seit Pilot Coding I ge\u00e4ndert. Ihre Werte aus Pilot Coding I sind vorausgef\u00fcllt \u2013 bitte pr\u00fcfen und dort anpassen, wo die \u00c4nderung Ihre Bewertung betrifft.' })
      ]));
    }
    if (!n) page.appendChild(el('p', { class: 'lead', text: 'F\u00fcr diese Runde sind noch keine Diagnosen hinterlegt.' }));
    page.appendChild(el('p', { class: 'lead', text: 'Sie bewerten nacheinander ' + n + ' Diagnosen in der vorgegebenen Reihenfolge anhand der Rubrik. Jede Diagnose wird auf f\u00fcnf Komponenten bewertet.' }));
    page.appendChild(el('h3', { text: 'Hinweise' }));
    var ul = el('ul', { class: 'hints' });
    [
      'Reihenfolge: Bewerten Sie zuerst die Komponenten 1\u20134 allein anhand des Diagnosetextes, danach die Plausibilit\u00e4t (Komponente 5) mit Hilfe des Videos.',
      'Zu jeder Komponente finden Sie unter \u201eRubrik anzeigen\u201c die Rubrik mit Definitionen, Regeln und Beispielen.',
      'Sie k\u00f6nnen jederzeit zwischen den Diagnosen vor- und zur\u00fcckgehen.',
      'Ihre Eingaben werden alle ' + Math.round(AUTOSAVE_MS / 1000) + ' Sekunden automatisch gespeichert; mit \u201eSpeichern\u201c speichern Sie sofort. Sie k\u00f6nnen jederzeit unterbrechen und sp\u00e4ter mit Ihrem Code weitermachen.',
      'Die Diagnosen und die Rubrik sind vertrauliche Forschungsdaten. Bitte kopieren oder teilen Sie sie nicht.'
    ].forEach(function (t) { ul.appendChild(el('li', { text: t })); });
    page.appendChild(ul);
    page.appendChild(definitionBox());
    if (S.rubric && S.rubric.intro.length) {
      page.appendChild(el('h3', { text: 'Rubrik \u2013 \u00dcberblick' }));
      S.rubric.intro.forEach(function (r) { page.appendChild(el('p', { class: marked('rubric-intro', r.mark) }, [r.text, changeTag(r.mark)])); });
    }
  }

  function safeUrl(u) { return /^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : ''; }

  function renderRubricItem(page, it, n) {
    var id = it.diag_id;
    var url = safeUrl(it.video_url);
    var btn = url
      ? el('a', { class: 'btn btn-secondary', href: url, target: '_blank', rel: 'noopener', text: 'Video (' + it.case_id + ') in neuem Tab \u00f6ffnen' })
      : el('p', { class: 'video-note', text: 'Kein Video-Link hinterlegt' });
    page.appendChild(el('section', { class: 'card', id: 'card-' + id, 'aria-labelledby': 'h-' + id }, [
      el('h3', { id: 'h-' + id, text: 'Diagnose ' + n + ' von ' + S.items.length + (it.case_id ? ' \u00b7 ' + it.case_id : '') }),
      el('p', { class: 'diag-text', text: it.text }),
      btn
    ]));
    page.appendChild(compSection('C1', 'Komponente 1', c1Input(id)));
    page.appendChild(compSection('C2', 'Komponente 2', levelRadios(id, 'technical', 'C2', ['2', '1', '0'], 'Bewertung Komponente 2')));
    page.appendChild(compSection('C3', 'Komponente 3', levelRadios(id, 'specificity', 'C3', ['2', '1', '0'], 'Bewertung Komponente 3')));
    page.appendChild(compSection('C4', 'Komponente 4', levelRadios(id, 'reasoning', 'C4', ['3', '2', '1', '0'], 'Bewertung Komponente 4')));
    page.appendChild(compSection('C5', 'Komponente 5', c5Input(id)));
    var ta = el('textarea', { id: 'note-' + id, rows: '3', maxlength: '5000' });
    var rec = S.st.ratings[id];
    ta.value = rec.note;
    ta.addEventListener('input', function () { rec.note = ta.value; markDirty(id); });
    page.appendChild(el('section', { class: 'comp' }, [
      el('label', { class: 'reason-label', for: 'note-' + id, text: 'Notiz / schwierige Entscheidung' }),
      ta
    ]));
  }

  function compSection(c, fallback, input) {
    var C = comp(c);
    var t = C && C.title;
    var title = t ? t.label : fallback;
    var scale = t ? t.text : '';
    var changed = !!(C && C.changed);
    return el('section', { class: changed ? 'comp has-changes' : 'comp', 'aria-label': title }, [
      el('h4', { class: marked('comp-title', t && t.mark) }, [
        title, changeTag(t && t.mark),
        scale ? el('span', { class: 'comp-scale', text: scale }) : null,
        changed ? el('span', { class: 'comp-badge', text: 'Rubrik ge\u00e4ndert' }) : null
      ]),
      rubricPanel(c),
      el('div', { class: 'comp-input' }, [input])
    ]);
  }

  function badge(key, text) {
    return el('span', { class: 'tb b-' + key, text: text });
  }

  // data = rubric rows (for the change marks), cells(row) = the cell contents
  function rtable(heads, data, cells) {
    var body = el('tbody');
    data.forEach(function (d) {
      body.appendChild(el('tr', { class: d.mark || false }, cells(d).map(function (c, i) {
        return el('td', null, [c, i === 0 ? changeTag(d.mark) : null]);
      })));
    });
    return el('div', { class: 'rtable-wrap' }, [
      el('table', { class: 'rtable' }, [
        el('thead', null, [el('tr', null, heads.map(function (h) { return el('th', { text: h }); }))]),
        body
      ])
    ]);
  }
  function strong(t) { return el('strong', { text: t }); }
  function span(t) { return el('span', { class: 'pl', text: t }); }

  function rubricPanel(c) {
    var C = comp(c);
    if (!C) return null;
    var body = el('div', { class: 'rubric-body' });
    [C.source, C.oldSource].forEach(function (r) {
      if (r && (r.text || r.label)) body.appendChild(el('p', { class: marked('rsource', r.mark) }, [strong('Quelle: '), r.text || r.label, changeTag(r.mark)]));
    });
    C.desc.forEach(function (r) { body.appendChild(el('p', { class: marked('pl', r.mark) }, [r.text, changeTag(r.mark)])); });
    if (C.step.length) {
      body.appendChild(el('h5', { text: 'Schritte' }));
      var ol = el('ol');
      C.step.forEach(function (s) { ol.appendChild(el('li', { class: s.mark || false }, [strong(s.label), s.text ? ': ' : null, s.text ? span(s.text) : null, changeTag(s.mark)])); });
      body.appendChild(ol);
    }
    if (C.dimension.length) {
      body.appendChild(el('h5', { text: 'Dimensionen' }));
      body.appendChild(rtable(['Dimension', 'Definition', 'Beispiel'], C.dimension, function (d) { return [strong(d.label), span(d.text), span(d.example)]; }));
    }
    if (C.level.length) {
      body.appendChild(el('h5', { text: 'Stufen' }));
      body.appendChild(rtable(['Stufe', 'Definition', 'Beispiel'], C.level, function (l) {
        return [strong(l.key + (l.label ? ' \u00b7 ' + l.label : '')), span(l.text), span(l.example)];
      }));
    }
    if (C.definition.length) {
      body.appendChild(el('h5', { text: 'Elemente' }));
      body.appendChild(rtable(['Element', 'Definition', 'Beispiel'], C.definition, function (d) {
        return [badge(d.key, d.label || d.key), span(d.text), span(d.example)];
      }));
    }
    if (C.edge.length) {
      body.appendChild(el('h5', { text: 'Grenzf\u00e4lle' }));
      // edge rows: key = level (or "not coded"), label = rule, text = example
      body.appendChild(rtable(['Stufe', 'Regel', 'Beispiel'], C.edge, function (e) { return [strong(e.key), span(e.label), span(e.text)]; }));
    }
    if (C.rule.length) {
      body.appendChild(el('h5', { text: 'Regeln' }));
      var rl = el('ol', { class: 'rules' });
      C.rule.forEach(function (r) { rl.appendChild(el('li', { class: marked('pl', r.mark) }, [r.text, changeTag(r.mark)])); });
      body.appendChild(rl);
    }
    return el('details', { class: 'rubric-details' }, [el('summary', { text: 'Rubrik anzeigen' }), body]);
  }

  /* generic segmented radio group */
  function radioGroup(name, opts, current, onChange, withReset) {
    var row = el('div', { class: 'seg' });
    var resetBtn = null;
    opts.forEach(function (o) {
      var input = el('input', { type: 'radio', name: name, value: o.v, id: name + '-' + o.v, checked: current === o.v });
      input.addEventListener('change', function () { if (resetBtn) resetBtn.hidden = false; onChange(o.v); });
      row.appendChild(el('label', { class: 'rate', for: name + '-' + o.v }, [
        input,
        el('span', { class: marked('face', o.mark) }, [el('span', { class: 'num', text: o.num }), o.sub ? el('span', { class: 'anchor', text: o.sub }) : null, changeTag(o.mark)])
      ]));
    });
    var wrap = el('div', null, [row]);
    if (withReset) {
      resetBtn = el('button', {
        type: 'button', class: 'reset-rating', text: 'Bewertung zur\u00fccksetzen', hidden: current === '',
        onclick: function () {
          row.querySelectorAll('input').forEach(function (r) { r.checked = false; });
          resetBtn.hidden = true; onChange('');
        }
      });
      wrap.appendChild(resetBtn);
    }
    return {
      node: wrap,
      set: function (v) { row.querySelectorAll('input').forEach(function (r) { r.checked = (r.value === v); }); if (resetBtn) resetBtn.hidden = (v === ''); }
    };
  }

  function levelOpt(c, key, num) {
    var row = levelRow(c, key);
    return { v: key, num: num, sub: row ? row.label : '', mark: row ? row.mark : '' };
  }

  function levelRadios(id, field, c, keys, legend) {
    var st = S.st.ratings[id];
    var opts = keys.map(function (k) { return levelOpt(c, k, k); });
    var g = radioGroup('rr-' + id + '-' + field, opts, st[field] === '' ? '' : String(st[field]), function (v) {
      st[field] = v === '' ? '' : Number(v);
      markDirty(id);
    }, true);
    return el('fieldset', { class: 'rating' }, [el('legend', { text: legend }), g.node]);
  }

  /* C1: four checkboxes + "no dimension" (all zero) */
  function c1Input(id) {
    var st = S.st.ratings[id];
    var C = comp('C1');
    var labels = {}, marks = {};
    C1_FIELDS.forEach(function (f) {
      labels[f] = C1_DEFAULT[f];
      if (C) C.dimension.forEach(function (d) {
        if (d.key !== f || d.mark === 'removed') return;
        if (d.label) labels[f] = d.label;
        marks[f] = d.mark;
      });
    });
    var cbs = {};
    var none = el('input', { type: 'checkbox', id: 'c1-' + id + '-none' });
    var hint = el('p', { class: 'c1-hint' });
    function touched() { return st.error !== ''; }
    function sync() {
      C1_FIELDS.forEach(function (f) { cbs[f].checked = st[f] === 1; });
      none.checked = touched() && C1_FIELDS.every(function (f) { return st[f] === 0; });
      hint.textContent = touched() ? '' : 'Noch nicht bewertet \u2013 Dimensionen ankreuzen oder \u201eKeine Dimension\u201c w\u00e4hlen.';
      reset.hidden = !touched();
    }
    var box = el('fieldset', { class: 'rating c1' }, [el('legend', { text: 'Angesprochene Dimensionen' })]);
    C1_FIELDS.forEach(function (f) {
      var cb = el('input', { type: 'checkbox', id: 'c1-' + id + '-' + f });
      cb.addEventListener('change', function () {
        C1_FIELDS.forEach(function (g) { st[g] = cbs[g].checked ? 1 : 0; });
        markDirty(id); sync();
      });
      cbs[f] = cb;
      box.appendChild(el('label', { class: marked('chk', marks[f]), for: 'c1-' + id + '-' + f }, [cb, el('span', { text: labels[f] }), changeTag(marks[f])]));
    });
    none.addEventListener('change', function () {
      C1_FIELDS.forEach(function (g) { st[g] = none.checked ? 0 : ''; });
      markDirty(id); sync();
    });
    box.appendChild(el('label', { class: 'chk chk-none', for: 'c1-' + id + '-none' }, [none, el('span', { text: 'Keine Dimension (alle 0)' })]));
    var reset = el('button', {
      type: 'button', class: 'reset-rating', text: 'Bewertung zur\u00fccksetzen',
      onclick: function () { C1_FIELDS.forEach(function (g) { st[g] = ''; }); markDirty(id); sync(); }
    });
    box.appendChild(hint);
    box.appendChild(reset);
    sync();
    return box;
  }

  /* C5: central finding + plausibility */
  function c5Input(id) {
    var st = S.st.ratings[id];
    var ta = el('textarea', { id: 'cf-' + id, rows: '2', maxlength: '5000' });
    ta.value = st.central_finding;
    ta.addEventListener('input', function () { st.central_finding = ta.value; markDirty(id); });
    var defs = [['2', '2'], ['1', '1'], ['0', '0'], ['U', 'U'], ['NA', 'N/A']];
    var opts = defs.map(function (d) { return levelOpt('C5', d[0], d[1]); });
    var g = radioGroup('rr-' + id + '-plausibility', opts, st.plausibility, function (v) {
      st.plausibility = v; markDirty(id);
    }, true);
    return el('div', null, [
      el('label', { class: 'reason-label', for: 'cf-' + id, text: 'Schritt 1: Zentraler Befund (Stichworte)' }),
      ta,
      el('fieldset', { class: 'rating c5-step2' }, [el('legend', { text: 'Schritt 2: Zentralen Befund am Video bewerten' }), g.node])
    ]);
  }

  /* ---------- editing ---------- */
  function setRating(id, val) { S.ratings[id].rating = val; markDirty(id); }
  function setReasoning(id, txt) { S.ratings[id].reasoning = txt; markDirty(id); }
  function markDirty(id) {
    var st = S.st;
    st.dirty[id] = true;
    if (st.prefill) delete st.prefill[id]; // edited by the coder: a normal change now
    if (st.submittedAt) st.resubmit = true;
    if (st.saveState !== 'error') st.saveState = 'dirty';
    persist(st);
    updateStatus();
    renderStepper();
  }
  /* ---------- saving ---------- */
  function updateStatus() {
    var st = S.st;
    if (!st) return;
    var t = '', cls = 'save-status';
    if (st.saveState === 'saving') t = 'Speichert \u2026';
    else if (st.saveState === 'error') { t = 'Nicht gespeichert \u2013 keine Verbindung. Wird erneut versucht.'; cls += ' error'; }
    else if (st.saveState === 'dirty') t = 'Änderungen noch nicht gespeichert';
    else if (st.lastSavedAt) { t = 'Gespeichert um ' + hhmm(st.lastSavedAt); cls += ' ok'; }
    var s = $('save-status');
    s.textContent = t; s.className = cls;
    $('end-status').textContent = t;
  }

  // saves one store (default: the open one); each round saves into its own Sheet tab
  function save(opts, st) {
    opts = opts || {};
    st = st || S.st;
    if (!S.code || !st) return Promise.resolve();
    if (st.saving) { st.resave = true; return Promise.resolve(); }
    var ids = Object.keys(st.dirty);
    if (!ids.length) {
      if (opts.manual) { if (!st.lastSavedAt) st.lastSavedAt = new Date(); st.saveState = 'saved'; updateStatus(); }
      return Promise.resolve();
    }
    var rubric = S.mode === 'rubric';
    var payload = {}, snap = {};
    ids.forEach(function (id) {
      var r = st.ratings[id];
      if (rubric) {
        payload[id] = JSON.parse(JSON.stringify(r));
        snap[id] = JSON.stringify(r);
      } else {
        payload[id] = { rating: r.rating === '' ? '' : r.rating, reasoning: r.reasoning };
        snap[id] = r.rating + '\u0000' + r.reasoning;
      }
    });
    var extra = rubric ? { round: st.round, prefill: ids.filter(function (id) { return st.prefill[id]; }) } : null;
    st.saving = true; st.saveState = 'saving'; updateStatus();
    var code = S.code;
    function current() { return S.code === code && allStores().indexOf(st) >= 0; }
    return api.save(code, payload, !!opts.keepalive, extra).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || 'save_failed');
      if (!current()) return;
      ids.forEach(function (id) {
        var r = st.ratings[id];
        if (rubric) st.server[id] = true;
        if (r && snap[id] === (rubric ? JSON.stringify(r) : r.rating + '\u0000' + r.reasoning)) {
          delete st.dirty[id];
          if (rubric) delete st.prefill[id];
        }
      });
      st.lastSavedAt = res.saved_at ? new Date(res.saved_at) : new Date();
      st.saveState = isDirty(st) ? 'dirty' : 'saved';
    }).catch(function () {
      if (current()) st.saveState = 'error';
    }).then(function () {
      st.saving = false;
      if (!current()) return;
      persist(st); updateStatus();
      if (S.rounds && !S.round) renderRounds();
      if (st.resave) { st.resave = false; if (isDirty(st)) save({}, st); }
    });
  }

  function saveAll(opts) {
    return Promise.all(allStores().filter(function (st) { return isDirty(st); }).map(function (st) { return save(opts, st); }));
  }

  function startTimer() {
    stopTimer();
    S.timer = setInterval(function () { saveAll({}); }, AUTOSAVE_MS);
  }
  function stopTimer() { if (S.timer) { clearInterval(S.timer); S.timer = null; } }

  function logout() {
    var done = function () {
      stopTimer();
      lsDel(LS_LAST);
      S.code = null; S.dirty = {}; S.ratings = {}; S.mode = 'holistic'; S.rubric = null; S.items = [];
      S.st = S; S.rounds = null; S.round = null;
      S.submittedAt = null; S.resubmit = false; S.submitting = false; S.submitError = '';
      showLogin('', '');
    };
    if (S.code && anyDirty()) saveAll({}).then(done); else done();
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
  $('end-back').addEventListener('click', function () { goto(nPages()); });
  $('round-link').addEventListener('click', function (e) { e.preventDefault(); switchRound(); });
  $('end-rounds').addEventListener('click', function (e) { e.preventDefault(); switchRound(); });
  $('logout-link').addEventListener('click', function (e) { e.preventDefault(); logout(); });
  $('end-logout').addEventListener('click', function (e) { e.preventDefault(); logout(); });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && S.code) saveAll({ keepalive: true });
  });
  window.addEventListener('online', function () { if (S.code) saveAll({}); });
  window.addEventListener('beforeunload', function (e) {
    if (S.code && anyDirty()) { e.preventDefault(); e.returnValue = ''; return ''; }
  });

  /* ---------- init ---------- */
  if (MOCK) $('mock-badge').hidden = false;
  var last = lsGet(LS_LAST);
  if (last) { show('screen-login'); doLogin(last, true); }
  else showLogin('', '');
})();
