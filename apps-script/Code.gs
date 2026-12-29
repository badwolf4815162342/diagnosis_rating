/** @OnlyCurrentDoc */
/**
 * Holistic judging app – Google Apps Script backend (project A04).
 *
 * Deploy:
 *  1. Open the Google Sheet (tabs: judges, videos, diagnoses, ratings).
 *  2. Extensions ▸ Apps Script, paste this file, save.
 *  3. Deploy ▸ New deployment ▸ type "Web app".
 *     Execute as: Me   |   Who has access: Anyone
 *  4. Authorize, then copy the /exec URL into config.js (API_URL).
 *  After later edits: Deploy ▸ Manage deployments ▸ edit ▸ New version (URL stays the same).
 *
 * case_id and participant_uid from the `diagnoses` tab are never returned to the browser.
 *
 * Second mode "rubric rating" (extra tabs: rubric_coders, rubric_items, rubric_pilot1,
 * rubric_pilot2, rubric_final, rubric_ratings*, plus a case_id column in `videos`): a code found in
 * `rubric_coders` loads the rubrics and the coder's own diagnoses (in their order). There are three
 * rounds (see RUBRIC_ROUNDS), each with its own rubric tab, ratings tab and submitted_at column.
 * A missing rubric_<round> tab falls back to the tab `rubric`; ratings tabs are created on first save.
 * participant_uid and shared from `rubric_items` are never returned to the browser.
 */

var MAX_REASONING = 5000;
var RUBRIC_NUM_FIELDS = ['error', 'cause', 'process', 'motivation', 'technical', 'specificity', 'reasoning'];
var RUBRIC_TEXT_FIELDS = ['reasoning_path', 'central_finding', 'note'];
var RUBRIC_COLS = ['saved_at', 'code', 'diag_id'].concat(RUBRIC_NUM_FIELDS, ['plausibility'], RUBRIC_TEXT_FIELDS);
// items = value of the `round` column in `rubric_items` (empty counts as 'final')
var RUBRIC_ROUNDS = {
  pilot1: { items: 'pilot', rubric: 'rubric_pilot1', ratings: 'rubric_ratings_pilot1', submitted: 'submitted_at_pilot1' },
  pilot2: { items: 'pilot', rubric: 'rubric_pilot2', ratings: 'rubric_ratings_pilot2', submitted: 'submitted_at_pilot2' },
  final: { items: 'final', rubric: 'rubric_final', ratings: 'rubric_ratings', submitted: 'submitted_at' }
};

function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    if (p.action !== 'load') return json_({ ok: false, error: 'bad_request' });
    var code = String(p.code || '').trim();
    var judge = findJudge_(code);
    if (judge) return loadHolistic_(code, judge);
    var coder = findRubricCoder_(code);
    if (coder) return loadRubric_(code, coder);
    return json_({ ok: false, error: 'invalid_code' });
  } catch (err) {
    return json_({ ok: false, error: 'server_error' });
  }
}

function loadHolistic_(code, judge) {
  // Rows without a page number only provide a video link for the rubric rounds
  // (e.g. pilot cases); they are not shown as holistic pages.
  var videos = readTab_('videos').filter(function (r) {
    return String(r.page === undefined || r.page === null ? '' : r.page).trim() !== '';
  }).map(function (r) {
    return {
      video_id: String(r.video_id).trim(),
      page: Number(r.page),
      title: String(r.title),
      embed_url: String(r.embed_url || '').trim()
    };
  }).sort(function (a, b) { return a.page - b.page; });

  var diagnoses = readTab_('diagnoses').map(function (r) {
    return {
      diag_id: String(r.diag_id).trim(),
      video_id: String(r.video_id).trim(),
      position: Number(r.position),
      text: String(r.text)
    };
  }).sort(function (a, b) {
    if (a.video_id === b.video_id) return a.position - b.position;
    return a.video_id < b.video_id ? -1 : 1;
  });

  var ratings = {};
  readTab_('ratings').forEach(function (r) {
    if (String(r.code).trim() !== code) return;
    var reasoning = String(r.reasoning === undefined || r.reasoning === null ? '' : r.reasoning);
    if (/^'[=+\-@]/.test(reasoning)) reasoning = reasoning.substring(1);
    ratings[String(r.diag_id).trim()] = {
      rating: r.rating === '' || r.rating === null ? '' : Number(r.rating),
      reasoning: reasoning
    };
  });

  return json_({ ok: true, mode: 'holistic', label: String(judge.label), videos: videos, diagnoses: diagnoses, ratings: ratings, submitted_at: submittedIso_(judge.submitted_at) });
}

function loadRubric_(code, coder) {
  var coderName = String(coder.coder).trim();

  var caseUrl = {};
  readTab_('videos').forEach(function (r) {
    var c = String(r.case_id === undefined || r.case_id === null ? '' : r.case_id).trim();
    if (c && !caseUrl[c]) caseUrl[c] = String(r.embed_url || '').trim();
  });

  // participant_uid and shared are deliberately not sent
  var items = { pilot: [], final: [] };
  coderItems_(coderName).forEach(function (r) {
    var caseId = String(r.case_id === undefined || r.case_id === null ? '' : r.case_id).trim();
    items[itemRound_(r)].push({
      diag_id: String(r.diag_id).trim(),
      order: Number(r.order),
      case_id: caseId,
      text: String(r.text === undefined || r.text === null ? '' : r.text),
      video_url: caseUrl[caseId] || ''
    });
  });
  Object.keys(items).forEach(function (k) {
    items[k].sort(function (a, b) { return a.order - b.order; });
  });

  var rubrics = {}, ratings = {}, submitted = {};
  Object.keys(RUBRIC_ROUNDS).forEach(function (round) {
    var spec = RUBRIC_ROUNDS[round];
    rubrics[round] = readRubric_(spec.rubric);
    ratings[round] = readRubricRatings_(spec.ratings, code);
    submitted[round] = submittedIso_(coder[spec.submitted]);
  });

  return json_({
    ok: true, mode: 'rubric', label: String(coder.label), coder: coderName,
    rubrics: rubrics, items: items, ratings: ratings, submitted_at: submitted
  });
}

// Rubric rows of a round tab; falls back to the tab `rubric` if the round tab is missing or empty.
function readRubric_(tabName) {
  var rows = tryReadTab_(tabName);
  if (!rows.length) rows = tryReadTab_('rubric');
  if (!rows.length) throw new Error('Missing rubric tab: ' + tabName);
  return rows.map(function (r) {
    return {
      component: String(r.component === undefined || r.component === null ? '' : r.component).trim(),
      kind: String(r.kind === undefined || r.kind === null ? '' : r.kind).trim(),
      key: String(r.key === undefined || r.key === null ? '' : r.key).trim(),
      label: String(r.label === undefined || r.label === null ? '' : r.label),
      text: String(r.text === undefined || r.text === null ? '' : r.text),
      example: String(r.example === undefined || r.example === null ? '' : r.example)
    };
  });
}

// diag_id -> rating of this code in one ratings tab (no tab yet = no ratings).
function readRubricRatings_(tabName, code) {
  var ratings = {};
  tryReadTab_(tabName).forEach(function (r) {
    if (String(r.code).trim() !== code) return;
    var o = {};
    RUBRIC_NUM_FIELDS.forEach(function (f) {
      o[f] = r[f] === '' || r[f] === null || r[f] === undefined ? '' : Number(r[f]);
    });
    o.plausibility = r.plausibility === '' || r.plausibility === null || r.plausibility === undefined ? '' : String(r.plausibility).trim();
    RUBRIC_TEXT_FIELDS.forEach(function (f) {
      var v = String(r[f] === undefined || r[f] === null ? '' : r[f]);
      if (/^'[=+\-@]/.test(v)) v = v.substring(1);
      o[f] = v;
    });
    ratings[String(r.diag_id).trim()] = o;
  });
  return ratings;
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'submit') {
      // "Antworten an das Team senden": only possible when everything is complete (checked here, server-side)
      var sCode = String(body.code || '').trim();
      var sJudge = findJudge_(sCode);
      var sCoder = sJudge ? null : findRubricCoder_(sCode);
      if (!sJudge && !sCoder) return json_({ ok: false, error: 'invalid_code' });
      var sRound = sCoder ? roundKey_(body.round) : null;
      if (sCoder && !sRound) return json_({ ok: false, error: 'bad_request' });
      if (!lock.tryLock(20000)) return json_({ ok: false, error: 'busy' });
      locked = true;
      var missing = sJudge ? countMissingHolistic_(sCode) : countMissingRubric_(sCode, sCoder, sRound);
      if (missing !== 0) return json_({ ok: false, error: 'incomplete', missing: Math.max(missing, 0) });
      var nowS = new Date();
      markSubmitted_(sJudge ? 'judges' : 'rubric_coders', sCode, nowS, sJudge ? 'submitted_at' : RUBRIC_ROUNDS[sRound].submitted);
      SpreadsheetApp.flush();
      return json_({ ok: true, submitted_at: nowS.toISOString() });
    }
    if (body.action !== 'save') return json_({ ok: false, error: 'bad_request' });
    var code = String(body.code || '').trim();
    var isJudge = !!findJudge_(code);
    var coder = isJudge ? null : findRubricCoder_(code);
    if (!isJudge && !coder) return json_({ ok: false, error: 'invalid_code' });
    var incoming = body.ratings;
    if (!incoming || typeof incoming !== 'object') return json_({ ok: false, error: 'bad_request' });

    if (coder) {
      var round = roundKey_(body.round);
      if (!round) return json_({ ok: false, error: 'bad_request' });
      var cleanRubric = validateRubric_(coder, incoming, round);
      if (cleanRubric.error) return json_({ ok: false, error: cleanRubric.error });
      if (!lock.tryLock(20000)) return json_({ ok: false, error: 'busy' });
      locked = true;
      var nowR = new Date();
      // ids listed in `prefill` are untouched copies from Pilot Coding I: never overwrite a stored row with them
      var onlyNew = {};
      if (Array.isArray(body.prefill)) body.prefill.forEach(function (id) { onlyNew[String(id)] = true; });
      upsertRubricRatings_(code, cleanRubric.clean, nowR, RUBRIC_ROUNDS[round].ratings, onlyNew);
      SpreadsheetApp.flush();
      return json_({ ok: true, saved_at: nowR.toISOString() });
    }

    var validIds = {};
    readTab_('diagnoses').forEach(function (r) { validIds[String(r.diag_id).trim()] = true; });

    var clean = {};
    var ids = Object.keys(incoming);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (!validIds[id]) return json_({ ok: false, error: 'unknown_diag' });
      var item = incoming[id] || {};
      var rating = item.rating;
      if (rating === null || rating === undefined || rating === '') {
        rating = '';
      } else {
        rating = Number(rating);
        if (!isFinite(rating) || Math.floor(rating) !== rating || rating < 1 || rating > 5) {
          return json_({ ok: false, error: 'invalid_rating' });
        }
      }
      var reasoning = String(item.reasoning === undefined || item.reasoning === null ? '' : item.reasoning);
      if (reasoning.length > MAX_REASONING) reasoning = reasoning.substring(0, MAX_REASONING);
      if (/^[=+\-@]/.test(reasoning)) reasoning = "'" + reasoning;
      clean[id] = { rating: rating, reasoning: reasoning };
    }

    if (!lock.tryLock(20000)) return json_({ ok: false, error: 'busy' });
    locked = true;

    var now = new Date();
    upsertRatings_(code, clean, now);
    SpreadsheetApp.flush();
    return json_({ ok: true, saved_at: now.toISOString() });
  } catch (err) {
    return json_({ ok: false, error: 'server_error' });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/* ---------- helpers ---------- */

// submitted_at cell (Date or text or empty) -> ISO string or ''
function submittedIso_(v) {
  if (v === undefined || v === null || v === '') return '';
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  return String(v).trim();
}

function isFilled_(v) {
  return !(v === '' || v === null || v === undefined || String(v).trim() === '');
}

// Number of diagnoses without a rating 1-5 for this judge code.
function countMissingHolistic_(code) {
  var rated = {};
  readTab_('ratings').forEach(function (r) {
    if (String(r.code).trim() !== code) return;
    var n = Number(r.rating);
    if (isFilled_(r.rating) && isFinite(n) && Math.floor(n) === n && n >= 1 && n <= 5) rated[String(r.diag_id).trim()] = true;
  });
  var seen = {}, missing = 0;
  readTab_('diagnoses').forEach(function (d) {
    var id = String(d.diag_id).trim();
    if (!id || seen[id]) return;
    seen[id] = true;
    if (!rated[id]) missing++;
  });
  return missing;
}

// Round key of a request; no round = final (requests from before there were rounds). null = unknown.
function roundKey_(v) {
  if (v === undefined || v === null || v === '') return 'final';
  var k = String(v);
  return Object.prototype.hasOwnProperty.call(RUBRIC_ROUNDS, k) ? k : null;
}

// 'pilot' or 'final' for a `rubric_items` row (empty = final).
function itemRound_(r) {
  return /^\s*pilot/i.test(String(r.round === undefined || r.round === null ? '' : r.round)) ? 'pilot' : 'final';
}

// This coder's rows of `rubric_items`; with itemRound only those of 'pilot' / 'final'.
function coderItems_(coderName, itemRound) {
  return tryReadTab_('rubric_items').filter(function (r) {
    return String(r.coder).trim() === coderName && (!itemRound || itemRound_(r) === itemRound);
  });
}

// Number of this coder's items of the round with at least one empty required rubric field
// (-1 if the round has no items at all).
function countMissingRubric_(code, coder, round) {
  var required = RUBRIC_NUM_FIELDS.concat(['plausibility']);
  var byDiag = {};
  tryReadTab_(RUBRIC_ROUNDS[round].ratings).forEach(function (r) {
    if (String(r.code).trim() === code) byDiag[String(r.diag_id).trim()] = r;
  });
  var seen = {}, total = 0, missing = 0;
  coderItems_(String(coder.coder).trim(), RUBRIC_ROUNDS[round].items).forEach(function (it) {
    var id = String(it.diag_id).trim();
    if (!id || seen[id]) return;
    seen[id] = true;
    total++;
    var r = byDiag[id];
    if (!r || !required.every(function (f) { return isFilled_(r[f]); })) missing++;
  });
  return total ? missing : -1;
}

// Writes the timestamp into the code's row of `judges` / `rubric_coders` (adds the header if needed).
function markSubmitted_(tabName, code, now, colName) {
  var sheet = sheet_(tabName);
  var head = headers_(sheet);
  var codeCol = head.indexOf('code');
  if (codeCol === -1) throw new Error(tabName + ' tab: missing column code');
  var subCol = head.indexOf(colName);
  if (subCol === -1) {
    subCol = head.length;
    if (sheet.getLastColumn() === 0) subCol = 0;
    sheet.getRange(1, subCol + 1).setValue(colName);
  }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) throw new Error(tabName + ' tab: no rows');
  var codes = sheet.getRange(2, codeCol + 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < codes.length; i++) {
    if (String(codes[i][0]).trim() === code) {
      sheet.getRange(i + 2, subCol + 1).setValue(now);
      return;
    }
  }
  throw new Error(tabName + ' tab: code row not found');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name) {
  var s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!s) throw new Error('Missing tab: ' + name);
  return s;
}

function headers_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
}

// Rows as objects keyed by header name (not column position).
function readTab_(name) {
  var sheet = sheet_(name);
  var lastRow = sheet.getLastRow();
  var head = headers_(sheet);
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, head.length).getValues();
  var out = [];
  values.forEach(function (row) {
    var empty = row.every(function (c) { return c === '' || c === null; });
    if (empty) return;
    var o = {};
    head.forEach(function (h, i) { if (h) o[h] = row[i]; });
    out.push(o);
  });
  return out;
}

// Like readTab_, but a missing tab yields no rows instead of an error.
function tryReadTab_(name) {
  if (!SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name)) return [];
  return readTab_(name);
}

function findJudge_(code) {
  if (!code) return null;
  var judges = tryReadTab_('judges');
  for (var i = 0; i < judges.length; i++) {
    var j = judges[i];
    if (String(j.code).trim() === code && String(j.active).trim().toLowerCase() === 'yes') return j;
  }
  return null;
}

// One row per code x diag_id; update if present, append otherwise.
function upsertRatings_(code, clean, now) {
  var sheet = sheet_('ratings');
  var head = headers_(sheet);
  var col = {};
  head.forEach(function (h, i) { col[h] = i; });
  ['saved_at', 'code', 'diag_id', 'rating', 'reasoning'].forEach(function (h) {
    if (col[h] === undefined) throw new Error('ratings tab: missing column ' + h);
  });

  var existing = {};
  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var values = sheet.getRange(2, 1, lastRow - 1, head.length).getValues();
    values.forEach(function (row, idx) {
      existing[String(row[col.code]).trim() + '|' + String(row[col.diag_id]).trim()] = idx + 2;
    });
  }

  var appendRows = [];
  Object.keys(clean).forEach(function (id) {
    var item = clean[id];
    var key = code + '|' + id;
    var rowNo = existing[key];
    var row = new Array(head.length);
    for (var k = 0; k < row.length; k++) row[k] = '';
    row[col.saved_at] = now;
    row[col.code] = code;
    row[col.diag_id] = id;
    row[col.rating] = item.rating;
    row[col.reasoning] = item.reasoning;
    if (rowNo) {
      // Only overwrite the five known columns, leave any extra columns untouched.
      ['saved_at', 'code', 'diag_id', 'rating', 'reasoning'].forEach(function (h) {
        sheet.getRange(rowNo, col[h] + 1).setValue(row[col[h]]);
      });
    } else if (item.rating !== '' || item.reasoning !== '') {
      appendRows.push(row);
    }
  });

  if (appendRows.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, appendRows.length, head.length).setValues(appendRows);
  }
}

/* ---------- rubric mode ---------- */

function findRubricCoder_(code) {
  if (!code) return null;
  var coders = tryReadTab_('rubric_coders');
  for (var i = 0; i < coders.length; i++) {
    var c = coders[i];
    if (String(c.code).trim() === code && String(c.active).trim().toLowerCase() === 'yes') return c;
  }
  return null;
}

function rubricInt_(v, allowed) {
  if (v === null || v === undefined || v === '') return '';
  var n = Number(v);
  if (typeof v === 'boolean' || !isFinite(n) || Math.floor(n) !== n || allowed.indexOf(n) === -1) return null;
  return n;
}

// Validates incoming rubric ratings against the coder's own diag_ids of that round.
// Returns {clean} or {error}.
function validateRubric_(coder, incoming, round) {
  var validIds = {};
  coderItems_(String(coder.coder).trim(), RUBRIC_ROUNDS[round].items).forEach(function (r) {
    validIds[String(r.diag_id).trim()] = true;
  });
  var limits = { error: [0, 1], cause: [0, 1], process: [0, 1], motivation: [0, 1], technical: [0, 1, 2], specificity: [0, 1, 2], reasoning: [0, 1, 2, 3] };
  var clean = {};
  var ids = Object.keys(incoming);
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i];
    if (!Object.prototype.hasOwnProperty.call(validIds, id)) return { error: 'unknown_diag' };
    var item = incoming[id] || {};
    var o = {};
    for (var k = 0; k < RUBRIC_NUM_FIELDS.length; k++) {
      var f = RUBRIC_NUM_FIELDS[k];
      var n = rubricInt_(item[f], limits[f]);
      if (n === null) return { error: 'invalid_rating' };
      o[f] = n;
    }
    var pl = item.plausibility;
    pl = (pl === null || pl === undefined) ? '' : String(pl).trim();
    if (['', '2', '1', '0', 'U', 'NA'].indexOf(pl) === -1) return { error: 'invalid_rating' };
    o.plausibility = pl;
    for (var t = 0; t < RUBRIC_TEXT_FIELDS.length; t++) {
      var tf = RUBRIC_TEXT_FIELDS[t];
      var v = item[tf];
      if (v !== undefined && v !== null && typeof v !== 'string') return { error: 'invalid_rating' };
      v = v ? String(v) : '';
      if (v.length > MAX_REASONING) v = v.substring(0, MAX_REASONING);
      if (/^[=+\-@]/.test(v)) v = "'" + v;
      o[tf] = v;
    }
    clean[id] = o;
  }
  return { clean: clean };
}

// Ratings tab of a round; created with the header row if it does not exist yet (call under the lock).
function ratingsSheet_(tabName) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    // place the Pilot II tab right next to the Pilot I tab, so the two are easy to compare
    var before = tabName === RUBRIC_ROUNDS.pilot2.ratings ? ss.getSheetByName(RUBRIC_ROUNDS.pilot1.ratings) : null;
    sheet = before ? ss.insertSheet(tabName, before.getIndex()) : ss.insertSheet(tabName);
  }
  if (sheet.getLastRow() === 0) sheet.getRange(1, 1, 1, RUBRIC_COLS.length).setValues([RUBRIC_COLS]);
  return sheet;
}

// One row per code x diag_id in the round's ratings tab; update if present, append otherwise.
// Ids in onlyNew are only appended, never written over an existing row.
function upsertRubricRatings_(code, clean, now, tabName, onlyNew) {
  var sheet = ratingsSheet_(tabName);
  var head = headers_(sheet);
  var col = {};
  head.forEach(function (h, i) { col[h] = i; });
  RUBRIC_COLS.forEach(function (h) {
    if (col[h] === undefined) throw new Error(tabName + ' tab: missing column ' + h);
  });

  var existing = {};
  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var values = sheet.getRange(2, 1, lastRow - 1, head.length).getValues();
    values.forEach(function (row, idx) {
      existing[String(row[col.code]).trim() + '|' + String(row[col.diag_id]).trim()] = idx + 2;
    });
  }

  var appendRows = [];
  Object.keys(clean).forEach(function (id) {
    var item = clean[id];
    var rowNo = existing[code + '|' + id];
    if (rowNo && onlyNew[id]) return;
    var row = new Array(head.length);
    for (var k = 0; k < row.length; k++) row[k] = '';
    row[col.saved_at] = now;
    row[col.code] = code;
    row[col.diag_id] = id;
    RUBRIC_NUM_FIELDS.forEach(function (f) { row[col[f]] = item[f]; });
    row[col.plausibility] = item.plausibility;
    RUBRIC_TEXT_FIELDS.forEach(function (f) { row[col[f]] = item[f]; });
    if (rowNo) {
      // Only overwrite the known columns, leave any extra columns untouched.
      RUBRIC_COLS.forEach(function (h) {
        var cell = sheet.getRange(rowNo, col[h] + 1);
        if (h === 'plausibility') cell.setNumberFormat('@'); // keep "2"/"1"/"0" as text like "U"/"NA"
        cell.setValue(row[col[h]]);
      });
    } else if (hasRubricContent_(item)) {
      appendRows.push(row);
    }
  });

  if (appendRows.length) {
    var start = sheet.getLastRow() + 1;
    sheet.getRange(start, col.plausibility + 1, appendRows.length, 1).setNumberFormat('@');
    sheet.getRange(start, 1, appendRows.length, head.length).setValues(appendRows);
  }
}

function hasRubricContent_(item) {
  var any = item.plausibility !== '';
  RUBRIC_NUM_FIELDS.forEach(function (f) { if (item[f] !== '') any = true; });
  RUBRIC_TEXT_FIELDS.forEach(function (f) { if (item[f] !== '') any = true; });
  return any;
}
