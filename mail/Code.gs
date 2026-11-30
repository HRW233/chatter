/**
 * chatter accounts + mail — a Google Apps Script web app.
 *
 * Create a standalone script at script.google.com, paste this file in,
 * deploy it as a Web app, and put the /exec URL in config.js.
 * See mail/README.md for the five-minute setup.
 *
 * It sends every sign-in code from your own Gmail account and files the sent
 * message under the "free buff" label (created on first use).
 *
 * Actions (all called over JSONP, see doGet):
 *   start, verify, session, signout, ping,
 *   saveRoom, forgetRoom, addFriend, removeFriend
 */

var LABEL_NAME = 'free buff';
var SITE_URL = 'https://hrw233.github.io/chatter/';
var CODE_TTL_MS = 10 * 60 * 1000;
var SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
var RESEND_MS = 30 * 1000;
var CODE_LIMIT_PER_HOUR = 5;
var HOURLY_LIMIT = 40;
var ATTEMPT_LIMIT = 5;

var SHEETS = {
  accounts: ['email', 'name', 'created'],
  codes: ['email', 'mode', 'name', 'hash', 'salt', 'expires', 'attempts', 'used', 'created'],
  sessions: ['hash', 'email', 'expires', 'created'],
  rooms: ['email', 'code', 'title', 'updated'],
  friends: ['email', 'friend', 'created']
};

/* ---------------- web entry points ---------------- */

function doGet(e) {
  var params = (e && e.parameter) || {};
  var callback = String(params.callback || '');
  var out;
  try {
    var payload = params.payload ? JSON.parse(params.payload) : {};
    out = handle(payload);
  } catch (err) {
    console.error(err);
    out = fail('server_error');
  }
  var json = JSON.stringify(out);
  if (callback && /^[A-Za-z_$][A-Za-z0-9_$]{0,80}$/.test(callback)) {
    return ContentService
      .createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function handle(payload) {
  var action = String((payload && payload.action) || '');
  var lock = LockService.getScriptLock();
  var locked = false;
  try { locked = lock.tryLock(8000); } catch (err) { locked = false; }
  if (!locked) return fail('rate_limited');

  try {
    switch (action) {
      case 'start': return startCode(payload);
      case 'verify': return verifyCode(payload);
      case 'session': return sessionAction(payload);
      case 'ping': return pingAction();
      case 'signout': return signOutAction(payload);
      case 'saveRoom': return saveRoomAction(payload);
      case 'forgetRoom': return forgetRoomAction(payload);
      case 'addFriend': return addFriendAction(payload);
      case 'removeFriend': return removeFriendAction(payload);
      default: return fail('bad_request');
    }
  } catch (err) {
    console.error(err);
    return fail('server_error');
  } finally {
    lock.releaseLock();
  }
}

function fail(error) { return { ok: false, error: error }; }

/* ---------------- storage ---------------- */

var _book = null;

function book() {
  if (_book) return _book;

  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('CHATTER_SHEET');
  if (!id) {
    var created = SpreadsheetApp.create('chatter accounts');
    id = created.getId();
    props.setProperty('CHATTER_SHEET', id);
  }

  _book = SpreadsheetApp.openById(id);
  Object.keys(SHEETS).forEach(function (name) {
    var sheet = _book.getSheetByName(name);
    if (!sheet) sheet = _book.insertSheet(name);
    if (sheet.getLastRow() === 0) sheet.appendRow(SHEETS[name]);
  });
  return _book;
}

function table(name) {
  var sheet = book().getSheetByName(name);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return [];
  var head = values.shift();
  var rows = [];
  for (var i = 0; i < values.length; i += 1) {
    var raw = values[i];
    var row = { _row: i + 2 };
    var empty = true;
    for (var j = 0; j < head.length; j += 1) {
      var key = String(head[j]);
      row[key] = raw[j];
      if (raw[j] !== '' && raw[j] !== null && raw[j] !== undefined) empty = false;
    }
    if (!empty) rows.push(row);
  }
  return rows;
}

function addRow(name, values) {
  var sheet = book().getSheetByName(name);
  var row = SHEETS[name].map(function (key) {
    return values[key] === undefined || values[key] === null ? '' : values[key];
  });
  sheet.appendRow(row);
  return sheet.getLastRow();
}

function writeCell(name, rowNumber, key, value) {
  var col = SHEETS[name].indexOf(key) + 1;
  if (col < 1) return;
  book().getSheetByName(name).getRange(rowNumber, col).setValue(value);
}

function deleteRow(name, rowNumber) {
  if (!rowNumber || rowNumber < 2) return;
  book().getSheetByName(name).deleteRow(rowNumber);
}

function findRow(name, key, value) {
  var rows = table(name);
  for (var i = 0; i < rows.length; i += 1) {
    if (String(rows[i][key]) === String(value)) return rows[i];
  }
  return null;
}

/* ---------------- helpers ---------------- */

function normEmail(value) { return String(value || '').trim().toLowerCase().slice(0, 254); }
function validEmail(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email); }
function cleanName(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24); }
function cleanTitle(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 60); }
function cleanCode(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 64);
}
function digits(value) { return String(value || '').replace(/\D/g, '').slice(0, 6); }

function sha(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
  var out = '';
  for (var i = 0; i < bytes.length; i += 1) {
    var part = (bytes[i] & 0xff).toString(16);
    out += part.length === 1 ? '0' + part : part;
  }
  return out;
}

function randomCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function randomToken() {
  return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
}

/* ---------------- account data ---------------- */

function profileOf(email) {
  var account = findRow('accounts', 'email', email);
  return { email: email, name: String((account && account.name) || 'Friend') };
}

function roomsOf(email) {
  return table('rooms')
    .filter(function (row) { return String(row.email) === email; })
    .map(function (row) {
      return {
        code: String(row.code),
        title: String(row.title || ''),
        updatedAt: Number(row.updated) || 0
      };
    })
    .sort(function (a, b) { return b.updatedAt - a.updatedAt; });
}

function friendsOf(email) {
  var names = {};
  table('accounts').forEach(function (row) {
    names[String(row.email)] = String(row.name || 'Friend');
  });
  return table('friends')
    .filter(function (row) {
      return String(row.email) === email && names[String(row.friend)];
    })
    .map(function (row) {
      return { email: String(row.friend), name: names[String(row.friend)] };
    })
    .sort(function (a, b) { return a.name.localeCompare(b.name); });
}

function sessionEmail(token) {
  var raw = String(token || '');
  if (raw.length < 20) return '';
  var hash = sha(raw);
  var now = Date.now();
  var rows = table('sessions');
  for (var i = 0; i < rows.length; i += 1) {
    if (String(rows[i].hash) !== hash) continue;
    if (Number(rows[i].expires) < now) {
      deleteRow('sessions', rows[i]._row);
      return '';
    }
    return String(rows[i].email);
  }
  return '';
}

function purgeSessions(email) {
  var now = Date.now();
  table('sessions')
    .filter(function (row) { return String(row.email) === email && Number(row.expires) < now; })
    .map(function (row) { return row._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (rowNumber) { deleteRow('sessions', rowNumber); });
}

function purgeOldCodes() {
  var cutoff = Date.now() - 24 * 60 * 60 * 1000;
  table('codes')
    .filter(function (row) { return Number(row.created) < cutoff; })
    .map(function (row) { return row._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (rowNumber) { deleteRow('codes', rowNumber); });
}

/* ---------------- mail ---------------- */

function sendCodeEmail(email, code, mode, name) {
  var label = GmailApp.getUserLabelByName(LABEL_NAME);
  if (!label) label = GmailApp.createLabel(LABEL_NAME);

  var greeting = mode === 'signup' && name ? 'Hi ' + name + ',' : 'Hi,';
  var body = [
    greeting,
    '',
    'Your chatter code is ' + code + '.',
    '',
    'It expires in 10 minutes and can be used once.',
    '',
    'Sign in at ' + SITE_URL,
    '',
    'If you did not ask for this, you can ignore this email.',
    '',
    '— chatter'
  ].join('\n');

  var draft = GmailApp.createDraft(email, 'Your chatter code: ' + code, body, { name: 'chatter' });
  var message;
  try {
    message = draft.send();
  } catch (err) {
    try { draft.deleteDraft(); } catch (cleanup) { /* the draft may already be gone */ }
    throw err;
  }

  /* Gmail keeps no custom label on a draft, and the sent copy is a new message,
     so the label goes on the sent thread. Retry once, then trash the sent copy
     rather than leave a code email outside the "free buff" label. */
  try {
    label.addToThread(message.getThread());
  } catch (err) {
    try {
      label.addToThread(message.getThread());
    } catch (retryErr) {
      try { message.moveToTrash(); } catch (cleanup) { /* nothing else to do */ }
      console.error('Could not apply the "' + LABEL_NAME + '" label: ' + retryErr);
      throw retryErr;
    }
  }
}

/* ---------------- actions ---------------- */

/* Used by the site's Email delivery panel: answers only when this deployment
   can create the label and still has Gmail quota, so a broken setup cannot be
   saved as if it worked. */
function pingAction() {
  try {
    var label = GmailApp.getUserLabelByName(LABEL_NAME);
    if (!label) label = GmailApp.createLabel(LABEL_NAME);
    if (MailApp.getRemainingDailyQuota() < 1) return fail('mail_failed');
    return { ok: true };
  } catch (err) {
    console.error(err);
    return fail('mail_failed');
  }
}

function startCode(payload) {
  var email = normEmail(payload.email);
  if (!validEmail(email)) return fail('bad_email');

  var mode = payload.mode === 'signup' ? 'signup' : 'signin';
  var name = cleanName(payload.name);
  var account = findRow('accounts', 'email', email);

  if (mode === 'signup' && account) return fail('account_exists');
  if (mode === 'signin' && !account) return fail('no_account');
  if (mode === 'signup' && !name) return fail('bad_name');

  var now = Date.now();
  /* A public endpoint runs on the owner's Gmail: cap it overall, not just per address. */
  var hourAgo = now - 60 * 60 * 1000;
  var sentThisHour = table('codes').filter(function (row) {
    return Number(row.created) > hourAgo;
  }).length;
  if (sentThisHour >= HOURLY_LIMIT) return fail('rate_limited');

  var recent = table('codes').filter(function (row) {
    return String(row.email) === email && Number(row.created) > now - 60 * 60 * 1000;
  });
  if (recent.length >= CODE_LIMIT_PER_HOUR) return fail('rate_limited');
  if (recent.some(function (row) { return now - Number(row.created) < RESEND_MS; })) {
    return fail('rate_limited');
  }
  if (MailApp.getRemainingDailyQuota() < 2) return fail('mail_failed');

  var code = randomCode();
  var salt = Utilities.getUuid();
  var codeRow = addRow('codes', {
    email: email,
    mode: mode,
    name: name,
    hash: sha(code + salt),
    salt: salt,
    expires: now + CODE_TTL_MS,
    attempts: 0,
    used: 'no',
    created: now
  });

  try {
    sendCodeEmail(email, code, mode, name);
  } catch (err) {
    /* A failed send must not leave a usable code or count toward the caps. */
    deleteRow('codes', codeRow);
    console.error(err);
    return fail('mail_failed');
  }

  purgeOldCodes();
  return { ok: true };
}

function verifyCode(payload) {
  var email = normEmail(payload.email);
  var code = digits(payload.code);
  if (!validEmail(email) || code.length !== 6) return fail('bad_code');

  var now = Date.now();
  var rows = table('codes')
    .filter(function (row) { return String(row.email) === email && String(row.used) !== 'yes'; })
    .sort(function (a, b) { return Number(b.created) - Number(a.created); });

  var row = rows[0];
  if (!row) return fail('expired');
  if (Number(row.expires) < now) return fail('expired');
  if (Number(row.attempts) >= ATTEMPT_LIMIT) return fail('too_many_attempts');

  writeCell('codes', row._row, 'attempts', Number(row.attempts) + 1);
  if (sha(code + row.salt) !== String(row.hash)) return fail('bad_code');

  writeCell('codes', row._row, 'used', 'yes');
  rows.slice(1).forEach(function (other) {
    writeCell('codes', other._row, 'used', 'yes');
  });

  var account = findRow('accounts', 'email', email);
  if (!account) {
    if (String(row.mode) !== 'signup') return fail('no_account');
    addRow('accounts', {
      email: email,
      name: cleanName(row.name) || 'Friend',
      created: now
    });
  }

  var token = randomToken();
  addRow('sessions', {
    hash: sha(token),
    email: email,
    expires: now + SESSION_TTL_MS,
    created: now
  });
  purgeSessions(email);

  return {
    ok: true,
    token: token,
    profile: profileOf(email),
    rooms: roomsOf(email),
    friends: friendsOf(email)
  };
}

function sessionAction(payload) {
  var email = sessionEmail(payload.token);
  if (!email) return fail('unauthorized');
  return {
    ok: true,
    profile: profileOf(email),
    rooms: roomsOf(email),
    friends: friendsOf(email)
  };
}

function signOutAction(payload) {
  var raw = String(payload.token || '');
  if (raw.length >= 20) {
    var hash = sha(raw);
    var row = table('sessions').filter(function (item) { return String(item.hash) === hash; })[0];
    if (row) deleteRow('sessions', row._row);
  }
  return { ok: true };
}

function saveRoomAction(payload) {
  var email = sessionEmail(payload.token);
  if (!email) return fail('unauthorized');

  var code = cleanCode(payload.code);
  if (code.length < 2) return fail('bad_code');
  var title = cleanTitle(payload.title) || code;
  var now = Date.now();

  var row = table('rooms').filter(function (item) {
    return String(item.email) === email && String(item.code) === code;
  })[0];

  if (row) {
    writeCell('rooms', row._row, 'title', title);
    writeCell('rooms', row._row, 'updated', now);
  } else {
    addRow('rooms', { email: email, code: code, title: title, updated: now });
  }

  return { ok: true, rooms: roomsOf(email) };
}

function forgetRoomAction(payload) {
  var email = sessionEmail(payload.token);
  if (!email) return fail('unauthorized');

  var code = cleanCode(payload.code);
  table('rooms')
    .filter(function (row) { return String(row.email) === email && String(row.code) === code; })
    .map(function (row) { return row._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (rowNumber) { deleteRow('rooms', rowNumber); });

  return { ok: true, rooms: roomsOf(email) };
}

function addFriendAction(payload) {
  var email = sessionEmail(payload.token);
  if (!email) return fail('unauthorized');

  var friend = normEmail(payload.email);
  if (!validEmail(friend)) return fail('bad_email');
  if (friend === email) return fail('self');
  if (!findRow('accounts', 'email', friend)) return fail('no_account');

  var rows = table('friends');
  var now = Date.now();
  if (!rows.some(function (row) { return String(row.email) === email && String(row.friend) === friend; })) {
    addRow('friends', { email: email, friend: friend, created: now });
  }
  if (!rows.some(function (row) { return String(row.email) === friend && String(row.friend) === email; })) {
    addRow('friends', { email: friend, friend: email, created: now });
  }

  return { ok: true, friends: friendsOf(email) };
}

function removeFriendAction(payload) {
  var email = sessionEmail(payload.token);
  if (!email) return fail('unauthorized');
  var friend = normEmail(payload.email);

  table('friends')
    .filter(function (row) {
      return (String(row.email) === email && String(row.friend) === friend) ||
        (String(row.email) === friend && String(row.friend) === email);
    })
    .map(function (row) { return row._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (rowNumber) { deleteRow('friends', rowNumber); });

  return { ok: true, friends: friendsOf(email) };
}
