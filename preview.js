'use strict';

/*
 * chatter preview accounts — the same actions the Apps Script in mail/ answers,
 * kept in this browser so the account UI works before Gmail delivery is set up.
 * Loaded before account.js; account.js only calls it when no mail endpoint is
 * configured.
 */
(function () {
  const KEY = 'chatter.preview';
  const codes = {};

  function normEmail(value) { return String(value || '').trim().toLowerCase().slice(0, 254); }
  function validEmail(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email); }
  function cleanName(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24); }
  function cleanDigits(value) { return String(value || '').replace(/\D/g, '').slice(0, 6); }
  function cleanTitle(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 60); }

  function readDb() {
    let db = {};
    try { db = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (err) { db = {}; }
    db.accounts = db.accounts || {};
    db.sessions = db.sessions || {};
    db.rooms = db.rooms || {};
    db.friends = db.friends || {};
    return db;
  }

  function saveDb(db) {
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (err) { /* private mode */ }
  }

  function profileOf(db, email) {
    const account = db.accounts[email];
    return { email: email, name: (account && account.name) || 'Friend' };
  }

  function roomsOf(db, email) {
    return (db.rooms[email] || []).slice().sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function friendsOf(db, email) {
    return (db.friends[email] || [])
      .filter(function (friend) { return !!db.accounts[friend]; })
      .map(function (friend) { return { email: friend, name: db.accounts[friend].name }; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); });
  }

  function handle(p) {
    const action = String(p.action || '');
    const email = normEmail(p.email);
    const db = readDb();
    const now = Date.now();

    if (action === 'start') {
      const mode = p.mode === 'signup' ? 'signup' : 'signin';
      if (!validEmail(email)) return { ok: false, error: 'bad_email' };
      if (mode === 'signup' && db.accounts[email]) return { ok: false, error: 'account_exists' };
      if (mode === 'signin' && !db.accounts[email]) return { ok: false, error: 'no_account' };
      const name = cleanName(p.name);
      if (mode === 'signup' && !name) return { ok: false, error: 'bad_name' };
      const code = String(Math.floor(100000 + Math.random() * 900000));
      codes[email] = { code: code, mode: mode, name: name, expires: now + 10 * 60 * 1000, attempts: 0 };
      return { ok: true, previewCode: code };
    }

    if (action === 'verify') {
      const entry = codes[email];
      if (!entry || entry.expires < now) return { ok: false, error: 'expired' };
      if (entry.attempts >= 5) return { ok: false, error: 'too_many_attempts' };
      entry.attempts += 1;
      if (entry.code !== cleanDigits(p.code)) return { ok: false, error: 'bad_code' };
      if (entry.mode === 'signup' && !db.accounts[email]) {
        db.accounts[email] = { name: entry.name || 'Friend', createdAt: now };
      }
      if (!db.accounts[email]) return { ok: false, error: 'no_account' };
      delete codes[email];
      const token = 'preview-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + now.toString(36);
      db.sessions[token] = { email: email, expires: now + 30 * 24 * 60 * 60 * 1000 };
      saveDb(db);
      return {
        ok: true,
        token: token,
        profile: profileOf(db, email),
        rooms: roomsOf(db, email),
        friends: friendsOf(db, email),
      };
    }

    const token = String(p.token || '');
    const session = db.sessions[token];
    if (!session || session.expires < now) return { ok: false, error: 'unauthorized' };
    const me = session.email;

    if (action === 'session') {
      return { ok: true, profile: profileOf(db, me), rooms: roomsOf(db, me), friends: friendsOf(db, me) };
    }

    if (action === 'signout') {
      delete db.sessions[token];
      saveDb(db);
      return { ok: true };
    }

    if (action === 'saveRoom') {
      const code = String(p.code || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 64);
      if (code.length < 2) return { ok: false, error: 'bad_code' };
      const title = cleanTitle(p.title) || code;
      const list = db.rooms[me] || (db.rooms[me] = []);
      const existing = list.filter(function (room) { return room.code === code; })[0];
      if (existing) {
        existing.title = title;
        existing.updatedAt = now;
      } else {
        list.push({ code: code, title: title, updatedAt: now });
      }
      saveDb(db);
      return { ok: true, rooms: roomsOf(db, me) };
    }

    if (action === 'forgetRoom') {
      db.rooms[me] = (db.rooms[me] || []).filter(function (room) { return room.code !== String(p.code || ''); });
      saveDb(db);
      return { ok: true, rooms: roomsOf(db, me) };
    }

    if (action === 'addFriend') {
      const friend = normEmail(p.email);
      if (!validEmail(friend)) return { ok: false, error: 'bad_email' };
      if (friend === me) return { ok: false, error: 'self' };
      if (!db.accounts[friend]) return { ok: false, error: 'no_account' };
      function link(a, b) {
        const list = db.friends[a] || (db.friends[a] = []);
        if (list.indexOf(b) === -1) list.push(b);
      }
      link(me, friend);
      link(friend, me);
      saveDb(db);
      return { ok: true, friends: friendsOf(db, me) };
    }

    if (action === 'removeFriend') {
      const friend = normEmail(p.email);
      db.friends[me] = (db.friends[me] || []).filter(function (item) { return item !== friend; });
      db.friends[friend] = (db.friends[friend] || []).filter(function (item) { return item !== me; });
      saveDb(db);
      return { ok: true, friends: friendsOf(db, me) };
    }

    return { ok: false, error: 'bad_request' };
  }

  function call(payload) {
    return new Promise(function (resolve) {
      setTimeout(function () {
        let result;
        try { result = handle(payload); } catch (err) { result = { ok: false, error: 'server_error' }; }
        resolve(result);
      }, 140);
    });
  }

  window.CHATTER_PREVIEW = { call: call };
}());
