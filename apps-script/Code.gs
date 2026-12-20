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
 */

var MAX_REASONING = 5000;

function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    if (p.action !== 'load') return json_({ ok: false, error: 'bad_request' });
    var code = String(p.code || '').trim();
    var judge = findJudge_(code);
    if (!judge) return json_({ ok: false, error: 'invalid_code' });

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

    return json_({ ok: true, label: String(judge.label), videos: videos, diagnoses: diagnoses, ratings: ratings });
  } catch (err) {
    return json_({ ok: false, error: 'server_error' });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action !== 'save') return json_({ ok: false, error: 'bad_request' });
    var code = String(body.code || '').trim();
    if (!findJudge_(code)) return json_({ ok: false, error: 'invalid_code' });
    var incoming = body.ratings;
    if (!incoming || typeof incoming !== 'object') return json_({ ok: false, error: 'bad_request' });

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

function findJudge_(code) {
  if (!code) return null;
  var judges = readTab_('judges');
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
