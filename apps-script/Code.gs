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
 * Second mode "rubric rating" (extra tabs: rubric_coders, rubric_items, rubric, rubric_ratings,
 * plus a case_id column in `videos`): a code found in `rubric_coders` loads the rubric, the coder's
 * own diagnoses (in their order) and saves into `rubric_ratings`. participant_uid and shared from
 * `rubric_items` are never returned to the browser.
 */

var MAX_REASONING = 5000;
var RUBRIC_NUM_FIELDS = ['error', 'cause', 'process', 'motivation', 'technical', 'specificity', 'reasoning'];
var RUBRIC_TEXT_FIELDS = ['reasoning_path', 'central_finding', 'note'];
var RUBRIC_COLS = ['saved_at', 'code', 'diag_id'].concat(RUBRIC_NUM_FIELDS, ['plausibility'], RUBRIC_TEXT_FIELDS);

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
  var videos = readTab_('videos').map(function (r) {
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
  var items = readTab_('rubric_items').filter(function (r) {
    return String(r.coder).trim() === coderName;
  }).map(function (r) {
    var caseId = String(r.case_id === undefined || r.case_id === null ? '' : r.case_id).trim();
    return {
      diag_id: String(r.diag_id).trim(),
      order: Number(r.order),
      case_id: caseId,
      text: String(r.text === undefined || r.text === null ? '' : r.text),
      video_url: caseUrl[caseId] || ''
    };
  }).sort(function (a, b) { return a.order - b.order; });

  var rubric = readTab_('rubric').map(function (r) {
    return {
      component: String(r.component === undefined || r.component === null ? '' : r.component).trim(),
      kind: String(r.kind === undefined || r.kind === null ? '' : r.kind).trim(),
      key: String(r.key === undefined || r.key === null ? '' : r.key).trim(),
      label: String(r.label === undefined || r.label === null ? '' : r.label),
      text: String(r.text === undefined || r.text === null ? '' : r.text),
      example: String(r.example === undefined || r.example === null ? '' : r.example)
    };
  });

  var ratings = {};
  readTab_('rubric_ratings').forEach(function (r) {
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

  return json_({
    ok: true, mode: 'rubric', label: String(coder.label), coder: coderName,
    rubric: rubric, items: items, ratings: ratings, submitted_at: submittedIso_(coder.submitted_at)
  });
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
      if (!lock.tryLock(20000)) return json_({ ok: false, error: 'busy' });
      locked = true;
      var missing = sJudge ? countMissingHolistic_(sCode) : countMissingRubric_(sCode, sCoder);
      if (missing > 0) return json_({ ok: false, error: 'incomplete', missing: missing });
      var nowS = new Date();
      markSubmitted_(sJudge ? 'judges' : 'rubric_coders', sCode, nowS);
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
      var cleanRubric = validateRubric_(coder, incoming);
      if (cleanRubric.error) return json_({ ok: false, error: cleanRubric.error });
      if (!lock.tryLock(20000)) return json_({ ok: false, error: 'busy' });
      locked = true;
      var nowR = new Date();
      upsertRubricRatings_(code, cleanRubric.clean, nowR);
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

// Number of this coder's items with at least one empty required rubric field.
function countMissingRubric_(code, coder) {
  var coderName = String(coder.coder).trim();
  var required = RUBRIC_NUM_FIELDS.concat(['plausibility']);
  var byDiag = {};
  tryReadTab_('rubric_ratings').forEach(function (r) {
    if (String(r.code).trim() === code) byDiag[String(r.diag_id).trim()] = r;
  });
  var seen = {}, missing = 0;
  tryReadTab_('rubric_items').forEach(function (it) {
    if (String(it.coder).trim() !== coderName) return;
    var id = String(it.diag_id).trim();
    if (!id || seen[id]) return;
    seen[id] = true;
    var r = byDiag[id];
    if (!r || !required.every(function (f) { return isFilled_(r[f]); })) missing++;
  });
  return missing;
}

// Writes the timestamp into the code's row of `judges` / `rubric_coders` (adds the header if needed).
function markSubmitted_(tabName, code, now) {
  var sheet = sheet_(tabName);
  var head = headers_(sheet);
  var codeCol = head.indexOf('code');
  if (codeCol === -1) throw new Error(tabName + ' tab: missing column code');
  var subCol = head.indexOf('submitted_at');
  if (subCol === -1) {
    subCol = head.length;
    if (sheet.getLastColumn() === 0) subCol = 0;
    sheet.getRange(1, subCol + 1).setValue('submitted_at');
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

// Validates incoming rubric ratings against the coder's own diag_ids.
// Returns {clean} or {error}.
function validateRubric_(coder, incoming) {
  var coderName = String(coder.coder).trim();
  var validIds = {};
  tryReadTab_('rubric_items').forEach(function (r) {
    if (String(r.coder).trim() === coderName) validIds[String(r.diag_id).trim()] = true;
  });
  var limits = { error: [0, 1], cause: [0, 1], process: [0, 1], motivation: [0, 1], technical: [0, 1, 2], specificity: [0, 1, 2], reasoning: [0, 1, 2, 3] };
  var clean = {};
  var ids = Object.keys(incoming);
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i];
    if (!validIds[id]) return { error: 'unknown_diag' };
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

// One row per code x diag_id in `rubric_ratings`; update if present, append otherwise.
function upsertRubricRatings_(code, clean, now) {
  var sheet = sheet_('rubric_ratings');
  var head = headers_(sheet);
  var col = {};
  head.forEach(function (h, i) { col[h] = i; });
  RUBRIC_COLS.forEach(function (h) {
    if (col[h] === undefined) throw new Error('rubric_ratings tab: missing column ' + h);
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
