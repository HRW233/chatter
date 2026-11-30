const fs = require('fs');
const vm = require('vm');
const crypto = require('crypto');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + JSON.stringify(extra) : '')); }
}

function makeSheet(name) {
  return {
    name, rows: [],
    getLastRow() { return this.rows.length; },
    appendRow(row) { this.rows.push(row.slice()); },
    getDataRange() { return { getValues: () => this.rows.map(r => r.slice()) }; },
    getRange(row, col) {
      const self = this;
      return { setValue(v) {
        while (self.rows.length < row) self.rows.push([]);
        const r = self.rows[row - 1];
        while (r.length < col) r.push('');
        r[col - 1] = v;
      } };
    },
    deleteRow(row) { this.rows.splice(row - 1, 1); }
  };
}
const book = {
  sheets: {},
  getSheetByName(n) { return this.sheets[n] || null; },
  insertSheet(n) { const s = makeSheet(n); this.sheets[n] = s; return s; },
  getId() { return 'sheet-id'; }
};
const props = {};
const labels = [];
const sent = [];
const drafts = [];
let labelFailures = 0;
let sendFailure = false;
let createLabelFailure = false;

function makeLabel(name) {
  return {
    name,
    addToThread(thread) {
      if (labelFailures > 0) { labelFailures -= 1; throw new Error('label broken'); }
      thread.labels = thread.labels || [];
      if (thread.labels.indexOf(name) === -1) thread.labels.push(name);
    }
  };
}

const sandbox = {
  console,
  SpreadsheetApp: { create: () => book, openById: () => book },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
  Utilities: {
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
    computeDigest: (alg, value) => Array.from(crypto.createHash('sha256').update(String(value)).digest()).map(b => (b > 127 ? b - 256 : b)),
    getUuid: () => crypto.randomUUID()
  },
  ContentService: {
    MimeType: { JAVASCRIPT: 'JS', JSON: 'JSON' },
    createTextOutput: text => ({ text, mime: '', setMimeType(t) { this.mime = t; return this; } })
  },
  MailApp: { getRemainingDailyQuota: () => 100 },
  GmailApp: {
    getUserLabelByName: n => labels.find(l => l.name === n) || null,
    createLabel: n => { if (createLabelFailure) throw new Error('label create broken'); const l = makeLabel(n); labels.push(l); return l; },
    createDraft: (to, subject, body, opts) => {
      const thread = { labels: [], subject };
      const draft = {
        deleted: false,
        getMessage() { return { getThread() { return thread; } }; },
        deleteDraft() { this.deleted = true; },
        send() {
          if (sendFailure) throw new Error('send broken');
          /* Gmail deletes the draft and creates a new sent message; custom labels
             the draft may have carried do not survive. */
          thread.labels = ['SENT'];
          const message = {
            to, subject, body, opts, thread, trashed: false,
            getThread() { return thread; },
            moveToTrash() { this.trashed = true; }
          };
          sent.push(message);
          return message;
        }
      };
      drafts.push(draft);
      return draft;
    }
  },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) }
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('mail/Code.gs', 'utf8'), sandbox, { filename: 'Code.gs' });

const handle = sandbox.handle;
const start = (p) => handle(Object.assign({ action: 'start' }, p));
const verify = (p) => handle(Object.assign({ action: 'verify' }, p));
const codeRows = () => (book.sheets.codes ? book.sheets.codes.rows.length : 0);
const lastSent = () => sent[sent.length - 1];
function codeFromMail(msg) {
  const m = String(msg.body).match(/\b(\d{6})\b/);
  return m ? m[1] : '';
}

(async () => {
  const manifest = JSON.parse(fs.readFileSync('mail/appsscript.json', 'utf8'));
  ok('manifest grants script.send_mail', manifest.oauthScopes.indexOf('https://www.googleapis.com/auth/script.send_mail') !== -1, manifest.oauthScopes);
  ok('manifest keeps full gmail scope', manifest.oauthScopes.indexOf('https://mail.google.com/') !== -1, manifest.oauthScopes);

  const ping = handle({ action: 'ping' });
  ok('ping confirms gmail access', ping.ok === true, ping);
  ok('ping creates the free buff label', labels.length === 1 && labels[0].name === 'free buff', labels.map(l => l.name));

  sandbox.MailApp.getRemainingDailyQuota = () => 0;
  ok('ping fails with no quota', handle({ action: 'ping' }).error === 'mail_failed');
  sandbox.MailApp.getRemainingDailyQuota = () => 100;

  createLabelFailure = true;
  labels.length = 0;
  ok('ping fails without label access', handle({ action: 'ping' }).error === 'mail_failed');
  createLabelFailure = false;
  labels.length = 0;

  const samStart = start({ mode: 'signup', email: 'Sam@Example.com', name: 'Sam' });
  ok('signup start ok', samStart.ok === true, samStart);
  ok('one email sent', sent.length === 1, sent.length);
  ok('sent to lowercased email', lastSent().to === 'sam@example.com', lastSent().to);
  ok('sender name chatter', lastSent().opts && lastSent().opts.name === 'chatter');
  ok('subject carries code', /\d{6}/.test(lastSent().subject));
  ok('free buff label created', labels.length === 1 && labels[0].name === 'free buff', labels.map(l => l.name));
  ok('label on the sent thread', lastSent().thread.labels.indexOf('free buff') !== -1, lastSent().thread.labels);
  ok('sent message not trashed', lastSent().trashed === false);

  const samCode = codeFromMail(lastSent());
  const wrong = verify({ email: 'sam@example.com', code: '000000' });
  ok('wrong code rejected', wrong.ok === false && wrong.error === 'bad_code', wrong);

  const samVerify = verify({ email: 'sam@example.com', code: samCode });
  ok('verify ok', samVerify.ok === true && !!samVerify.token, samVerify);
  ok('profile name', samVerify.profile && samVerify.profile.name === 'Sam', samVerify.profile);
  const samToken = samVerify.token;

  const session = handle({ action: 'session', token: samToken });
  ok('session ok', session.ok === true && session.profile.email === 'sam@example.com');

  const saved = handle({ action: 'saveRoom', token: samToken, code: 'movie-night-x7k2', title: 'Movie night' });
  ok('room saved', saved.ok && saved.rooms.length === 1 && saved.rooms[0].code === 'movie-night-x7k2', saved);
  const savedAgain = handle({ action: 'saveRoom', token: samToken, code: 'movie-night-x7k2', title: 'Friday film' });
  ok('room upserted, not duplicated', savedAgain.rooms.length === 1 && savedAgain.rooms[0].title === 'Friday film', savedAgain.rooms);
  ok('saveRoom rejects bad code', handle({ action: 'saveRoom', token: samToken, code: '!!' }).error === 'bad_code');
  const forgotten = handle({ action: 'forgetRoom', token: samToken, code: 'movie-night-x7k2' });
  ok('room forgotten', forgotten.ok && forgotten.rooms.length === 0);

  ok('signup existing email rejected', start({ mode: 'signup', email: 'sam@example.com', name: 'Sam' }).error === 'account_exists');
  ok('signin unknown rejected', start({ mode: 'signin', email: 'nobody@example.com' }).error === 'no_account');
  ok('resend inside cooldown limited', start({ mode: 'signin', email: 'sam@example.com' }).error === 'rate_limited');

  const leeStart = start({ mode: 'signup', email: 'lee@example.com', name: 'Lee' });
  ok('second signup sent', leeStart.ok === true, leeStart);
  const leeCode = codeFromMail(lastSent());
  const leeVerify = verify({ email: 'lee@example.com', code: leeCode });
  ok('second verify ok', leeVerify.ok === true);
  const leeToken = leeVerify.token;

  const friendAdded = handle({ action: 'addFriend', token: samToken, email: 'lee@example.com' });
  ok('friend added to sam', friendAdded.ok && friendAdded.friends.length === 1 && friendAdded.friends[0].name === 'Lee', friendAdded);
  const leeFriends = handle({ action: 'session', token: leeToken }).friends;
  ok('friendship is mutual', leeFriends.length === 1 && leeFriends[0].email === 'sam@example.com', leeFriends);
  ok('self friend rejected', handle({ action: 'addFriend', token: samToken, email: 'sam@example.com' }).error === 'self');
  ok('unknown friend rejected', handle({ action: 'addFriend', token: samToken, email: 'nobody@example.com' }).error === 'no_account');
  const removed = handle({ action: 'removeFriend', token: samToken, email: 'lee@example.com' });
  ok('friend removed both sides', removed.friends.length === 0 && handle({ action: 'session', token: leeToken }).friends.length === 0);

  handle({ action: 'signout', token: samToken });
  ok('signed out token rejected', handle({ action: 'session', token: samToken }).error === 'unauthorized');

  book.sheets.codes.rows.push(['sam@example.com', 'signin', '', 'hash', 'salt', Date.now() - 1000, 0, 'no', Date.now()]);
  ok('expired code rejected', verify({ email: 'sam@example.com', code: '123456' }).error === 'expired');

  book.sheets.codes.rows.push(['sam@example.com', 'signin', '', 'hash', 'salt', Date.now() + 600000, 5, 'no', Date.now() + 5000]);
  ok('attempt cap enforced', verify({ email: 'sam@example.com', code: '123456' }).error === 'too_many_attempts');

  const jsonp = sandbox.doGet({ parameter: { callback: 'cb', payload: JSON.stringify({ action: 'session', token: 'x' }) } });
  ok('jsonp wraps json', /^cb\(\{.*\}\);$/.test(jsonp.text), jsonp.text);
  ok('jsonp sets javascript type', jsonp.mime === 'JS');
  const unsafe = sandbox.doGet({ parameter: { callback: 'alert(1)', payload: JSON.stringify({ action: 'session', token: 'x' }) } });
  ok('unsafe callback ignored', !/alert/.test(unsafe.text), unsafe.text);
  const plain = sandbox.doGet({ parameter: { payload: JSON.stringify({ action: 'session', token: 'x' }) } });
  ok('plain json without callback', JSON.parse(plain.text).error === 'unauthorized');

  /* Sending failure: no email, no code row, draft cleaned up. */
  const rowsBeforeSendFail = codeRows();
  const draftsBefore = drafts.length;
  sendFailure = true;
  const sendFail = start({ mode: 'signup', email: 'sendfail@example.com', name: 'Send' });
  sendFailure = false;
  ok('send failure reports mail_failed', sendFail.error === 'mail_failed', sendFail);
  ok('failed send deletes its draft', drafts.length === draftsBefore + 1 && drafts[drafts.length - 1].deleted === true);
  ok('failed send leaves no code row', codeRows() === rowsBeforeSendFail, { before: rowsBeforeSendFail, after: codeRows() });

  /* Post-send labelling failure: retry once, then trash the sent copy and drop the code. */
  const rowsBeforeLabelFail = codeRows();
  const sendsBefore = sent.length;
  labelFailures = 2;
  const labelFail = start({ mode: 'signup', email: 'nolabel@example.com', name: 'No' });
  labelFailures = 0;
  ok('label failure reports mail_failed', labelFail.error === 'mail_failed', labelFail);
  ok('label failure happened after the send', sent.length === sendsBefore + 1, sent.length);
  ok('unlabeled sent copy trashed', lastSent().trashed === true && lastSent().thread.labels.indexOf('free buff') === -1, lastSent().thread.labels);
  ok('failed labelling leaves no code row', codeRows() === rowsBeforeLabelFail, { before: rowsBeforeLabelFail, after: codeRows() });

  labelFailures = 1;
  const retryOk = start({ mode: 'signup', email: 'retry@example.com', name: 'Retry' });
  labelFailures = 0;
  ok('transient label failure retried', retryOk.ok === true, retryOk);
  ok('retried send is labelled', lastSent().thread.labels.indexOf('free buff') !== -1, lastSent().thread.labels);
  ok('retried send not trashed', lastSent().trashed === false);

  sandbox.MailApp.getRemainingDailyQuota = () => 0;
  const rowsBeforeQuota = codeRows();
  const sendsBeforeQuota = sent.length;
  const quota = start({ mode: 'signup', email: 'quota@example.com', name: 'Quota' });
  ok('quota guard', quota.error === 'mail_failed', quota);
  ok('quota guard sends nothing', sent.length === sendsBeforeQuota);
  ok('quota guard leaves no code row', codeRows() === rowsBeforeQuota);
  sandbox.MailApp.getRemainingDailyQuota = () => 100;

  const now2 = Date.now();
  for (let i = 0; i < 40; i++) {
    book.sheets.codes.rows.push(['seed' + i + '@example.com', 'signin', '', 'h', 's', now2 + 600000, 0, 'no', now2]);
  }
  const cap = start({ mode: 'signup', email: 'fresh@example.com', name: 'Fresh' });
  ok('global hourly cap', cap.error === 'rate_limited', cap);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
