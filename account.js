'use strict';

/*
 * chatter accounts — a name and password, the room codes you have saved,
 * friends, and the theme switch.
 *
 * This is a static site with no server: accounts live in this browser. A
 * password is only ever stored as a salted PBKDF2-SHA256 hash, and nothing is
 * sent anywhere.
 */
(function () {
  const $ = function (id) { return document.getElementById(id); };
  const LS = {
    accounts: 'chatter.accounts',
    session: 'chatter.session',
    theme: 'chatter.theme',
  };
  const COLORS = ['#2e4bff', '#b4351e', '#1f7a5c', '#7a4bc4', '#a8672a', '#0f6e8c'];
  const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
  const ITERATIONS = 150000;
  const MIN_PASSWORD = 6;

  const state = {
    session: null,
    mode: 'signin',
    busy: false,
    pendingRoom: null,
  };

  /* ---------------- storage ---------------- */

  function lsGet(key) { try { return localStorage.getItem(key); } catch (err) { return null; } }
  function lsSet(key, value) { try { localStorage.setItem(key, value); } catch (err) { /* private mode */ } }
  function lsRemove(key) { try { localStorage.removeItem(key); } catch (err) { /* private mode */ } }

  function readJSON(key, fallback) {
    const raw = lsGet(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch (err) { return fallback; }
  }
  function writeJSON(key, value) { lsSet(key, JSON.stringify(value)); }

  /* ---------------- small helpers ---------------- */

  function normName(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24); }
  function nameKey(value) { return normName(value).toLowerCase(); }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function colorFor(name) {
    let h = 0;
    const text = String(name || '');
    for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
    return COLORS[h % COLORS.length];
  }

  function prettyCode(code) {
    const parts = String(code || '').split('-').filter(Boolean);
    const last = parts[parts.length - 1] || '';
    if (parts.length > 1 && last.length <= 4 && /^[a-z0-9]+$/.test(last)) parts.pop();
    const text = (parts.length ? parts : [code]).join(' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  /* A room shared by two names: both sides compute the same code. */
  function dmCode(nameA, nameB) {
    const pair = [nameKey(nameA), nameKey(nameB)].sort().join('|');
    let h = 2166136261;
    for (let i = 0; i < pair.length; i += 1) {
      h ^= pair.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'dm-' + (h >>> 0).toString(36);
  }

  let toastTimer = null;
  function toast(message) {
    const box = $('toast');
    if (!box) return;
    box.textContent = message;
    box.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.classList.remove('show'); }, 2400);
  }

  function note(message) {
    const box = $('auth-note');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
  }

  /* ---------------- theme ---------------- */

  function applyTheme(theme, persist) {
    const next = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    if (persist !== false) lsSet(LS.theme, next);
    document.querySelectorAll('[data-theme-toggle]').forEach(function (button) {
      button.textContent = next === 'dark' ? 'Light' : 'Dark';
      button.setAttribute('aria-label', next === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      button.setAttribute('aria-pressed', next === 'dark' ? 'true' : 'false');
    });
  }

  function initTheme() {
    const saved = lsGet(LS.theme);
    if (saved === 'dark' || saved === 'light') { applyTheme(saved, false); return; }
    /* No choice yet: follow the system and do not pin it until the user picks. */
    const dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    applyTheme(dark ? 'dark' : 'light', false);
  }

  function toggleTheme() {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  }

  /* ---------------- accounts ---------------- */

  function readAccounts() {
    const db = readJSON(LS.accounts, {});
    return db && typeof db === 'object' ? db : {};
  }

  function writeAccounts(db) { writeJSON(LS.accounts, db); }

  function currentAccount() {
    if (!state.session) return null;
    return readAccounts()[state.session.key] || null;
  }

  function saveAccount(account) {
    if (!state.session) return;
    const db = readAccounts();
    db[state.session.key] = account;
    writeAccounts(db);
  }

  function cryptoReady() {
    return !!(window.crypto && window.crypto.subtle && window.crypto.getRandomValues && window.TextEncoder);
  }

  function toB64(bytes) {
    const view = new Uint8Array(bytes);
    let out = '';
    for (let i = 0; i < view.length; i += 1) out += String.fromCharCode(view[i]);
    return btoa(out);
  }

  function fromB64(text) {
    const bin = atob(String(text || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function hashPassword(password, saltB64) {
    const material = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: fromB64(saltB64), iterations: ITERATIONS, hash: 'SHA-256' },
      material,
      256
    );
    return toB64(bits);
  }

  function randomSalt() {
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    return toB64(salt);
  }

  /* ---------------- session ---------------- */

  function cacheTitles(rooms) {
    (rooms || []).forEach(function (room) {
      if (room && room.code) lsSet('chatter.title.' + room.code, String(room.title || prettyCode(room.code)).slice(0, 60));
    });
  }

  function clearRoomTitles() {
    try {
      Object.keys(localStorage)
        .filter(function (key) { return key.indexOf('chatter.title.') === 0; })
        .forEach(function (key) { localStorage.removeItem(key); });
    } catch (err) { /* private mode */ }
  }

  function syncNameInputs() {
    const name = state.session ? state.session.name : '';
    ['create-name', 'join-name'].forEach(function (id) {
      const input = $(id);
      if (input) input.value = name;
    });
  }

  function startSession(account) {
    state.session = {
      key: nameKey(account.name),
      name: account.name,
      expires: Date.now() + SESSION_MS,
    };
    writeJSON(LS.session, state.session);
    lsSet('chatter.name', account.name);
    cacheTitles(account.rooms || []);
    syncNameInputs();
  }

  function clearSession() {
    state.session = null;
    state.pendingRoom = null;
    state.mode = 'signin';
    lsRemove(LS.session);
    lsRemove('chatter.name');
    clearRoomTitles();
    syncNameInputs();
  }

  /* ---------------- auth ui ---------------- */

  function applyPendingCopy() {
    if (state.pendingRoom) {
      $('auth-hero').textContent = 'Join ' + prettyCode(state.pendingRoom) + '.';
      $('auth-sub').textContent = 'Sign in to step into the room.';
    } else {
      $('auth-hero').textContent = 'Sign in. Your rooms are waiting.';
      $('auth-sub').textContent = 'Choose a name and password — no email, no codes.';
    }
  }

  function syncAuthCopy() {
    const signup = state.mode === 'signup';
    $('auth-title').textContent = signup ? 'Create your account' : 'Sign in';
    $('auth-hint').textContent = signup
      ? 'Choose a name and a password. Six characters or more.'
      : 'Use the name and password on your account.';
    $('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
    $('auth-switch').textContent = signup ? 'I already have an account' : 'Create an account';
    $('auth-password').setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
  }

  function setMode(mode, keepNote) {
    state.mode = mode === 'signup' ? 'signup' : 'signin';
    syncAuthCopy();
    if (!keepNote) note('');
    $('auth-name').focus();
  }

  function setBusy(busy) {
    const submit = $('auth-submit');
    submit.disabled = busy;
    submit.setAttribute('aria-busy', busy ? 'true' : 'false');
    $('auth-switch').disabled = busy;
    if (busy) submit.textContent = state.mode === 'signup' ? 'Creating…' : 'Signing in…';
    else syncAuthCopy();
  }

  function showAuth() {
    $('auth-view').hidden = false;
    $('home-view').hidden = true;
    state.mode = 'signin';
    $('auth-password').value = '';
    syncAuthCopy();
    applyPendingCopy();
    note('');
    $('auth-name').focus();
  }

  async function submitAuth(event) {
    event.preventDefault();
    if (state.busy) return;

    const name = normName($('auth-name').value);
    const password = $('auth-password').value;
    if (name.length < 2) {
      note('Use at least two characters for your name.');
      $('auth-name').focus();
      return;
    }
    if (password.length < MIN_PASSWORD) {
      note('Use at least six characters for your password.');
      $('auth-password').focus();
      return;
    }
    if (!cryptoReady()) {
      note('This browser cannot keep an account. Open the site over https in a modern browser.');
      return;
    }

    state.busy = true;
    setBusy(true);
    try {
      const db = readAccounts();
      const key = nameKey(name);

      if (state.mode === 'signup') {
        if (db[key]) {
          setMode('signin', true);
          note('That name is taken. Sign in instead.');
          return;
        }
        const salt = randomSalt();
        const hash = await hashPassword(password, salt);
        const account = {
          name: name,
          salt: salt,
          hash: hash,
          created: Date.now(),
          rooms: [],
          friends: [],
        };
        db[key] = account;
        writeAccounts(db);
        startSession(account);
      } else {
        const account = db[key];
        const hash = account ? await hashPassword(password, account.salt) : '';
        if (!account || hash !== account.hash) {
          note('No account matches that name and password.');
          return;
        }
        startSession(account);
      }

      $('auth-password').value = '';
      const pending = state.pendingRoom;
      state.pendingRoom = null;
      renderHome(!pending);
      if (pending) {
        location.hash = '#/r/' + pending;
        document.dispatchEvent(new Event('chatter:reroute'));
      }
    } catch (err) {
      note('Could not use this browser’s account storage. Try a normal (not private) window.');
    } finally {
      state.busy = false;
      setBusy(false);
    }
  }

  function signOut() {
    clearSession();
    if (location.hash.indexOf('#/r/') === 0) location.hash = '#/';
    showAuth();
    toast('Signed out');
  }

  /* ---------------- home ---------------- */

  function renderHome(focus) {
    if (!state.session) { showAuth(); return; }
    $('auth-view').hidden = true;
    $('home-view').hidden = false;
    $('home-sub').textContent = 'Signed in as ' + state.session.name + '. Every room you open is saved here.';
    syncNameInputs();
    renderRooms();
    renderFriends();
    if (focus) $('home-title').focus();
  }

  function renderRooms() {
    const list = $('rooms');
    const account = currentAccount();
    const rooms = (account && account.rooms ? account.rooms.slice() : []).sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    list.textContent = '';
    $('rooms-count').textContent = rooms.length ? String(rooms.length) : '';
    if (!rooms.length) {
      list.appendChild(el('li', 'empty-row', 'No saved rooms yet. Open or join one below and it appears here.'));
      return;
    }
    rooms.forEach(function (room) {
      const row = el('li', 'room-row');
      const main = el('div', 'room-row-main');
      main.appendChild(el('span', 'room-row-title', room.title || prettyCode(room.code)));
      main.appendChild(el('span', 'room-row-code', room.code));
      const actions = el('div', 'row-actions');
      const open = el('button', 'btn btn-ghost', 'Open');
      const forget = el('button', 'link-btn', 'Forget');
      open.type = 'button';
      forget.type = 'button';
      forget.setAttribute('aria-label', 'Forget ' + room.code);
      open.addEventListener('click', function () { openRoom(room.code, room.title); });
      forget.addEventListener('click', function () { forgetRoom(room.code); });
      actions.appendChild(open);
      actions.appendChild(forget);
      row.appendChild(main);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  function renderFriends() {
    const list = $('friends');
    const account = currentAccount();
    const friends = (account && account.friends ? account.friends.slice() : []).sort(function (a, b) {
      return String(a.name).localeCompare(String(b.name));
    });
    list.textContent = '';
    $('friends-count').textContent = friends.length ? String(friends.length) : '';
    if (!friends.length) {
      list.appendChild(el('li', 'empty-row', 'No friends yet. Add someone by name below.'));
      return;
    }
    friends.forEach(function (friend) {
      const row = el('li', 'friend-row');
      const dot = el('span', 'friend-dot');
      dot.style.setProperty('--c', colorFor(friend.name));
      const main = el('div', 'friend-main');
      main.appendChild(el('span', 'friend-name', friend.name));
      const actions = el('div', 'row-actions');
      const chat = el('button', 'btn btn-ghost', 'Chat');
      const remove = el('button', 'link-btn', 'Remove');
      let armed = false;
      let disarm = null;
      chat.type = 'button';
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + friend.name);
      chat.addEventListener('click', function () { startFriendChat(friend); });
      remove.addEventListener('click', function () {
        /* Removing a friend is easy to do by accident: ask for a second click. */
        if (!armed) {
          armed = true;
          remove.textContent = 'Remove?';
          remove.setAttribute('aria-label', 'Confirm removing ' + friend.name);
          toast('Click Remove? again to remove ' + friend.name + '.');
          clearTimeout(disarm);
          disarm = setTimeout(function () {
            armed = false;
            if (remove.isConnected) {
              remove.textContent = 'Remove';
              remove.setAttribute('aria-label', 'Remove ' + friend.name);
            }
          }, 5000);
          return;
        }
        clearTimeout(disarm);
        removeFriend(friend.key);
      });
      actions.appendChild(chat);
      actions.appendChild(remove);
      row.appendChild(dot);
      row.appendChild(main);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  function openRoom(code, title) {
    if (title) lsSet('chatter.title.' + code, String(title).slice(0, 60));
    state.pendingRoom = null;
    if (location.hash === '#/r/' + code) document.dispatchEvent(new Event('chatter:reroute'));
    else location.hash = '#/r/' + code;
  }

  function startFriendChat(friend) {
    if (!state.session) return;
    const code = dmCode(state.session.name, friend.name);
    const title = 'Chat with ' + friend.name;
    lsSet('chatter.title.' + code, title);
    openRoom(code, title);
  }

  function upsertRoom(code, title) {
    const account = currentAccount();
    if (!account) return;
    account.rooms = account.rooms || [];
    const now = Date.now();
    const existing = account.rooms.filter(function (room) { return room.code === code; })[0];
    if (existing) {
      if (title) existing.title = String(title).slice(0, 60);
      existing.updatedAt = now;
    } else {
      account.rooms.push({ code: code, title: String(title || prettyCode(code)).slice(0, 60), updatedAt: now });
    }
    saveAccount(account);
  }

  function forgetRoom(code) {
    const account = currentAccount();
    if (!account) return;
    account.rooms = (account.rooms || []).filter(function (room) { return room.code !== code; });
    saveAccount(account);
    renderRooms();
    toast('Room removed from your list');
  }

  function addFriend(event) {
    event.preventDefault();
    if (!state.session) return;
    const name = normName($('friend-name').value);
    if (name.length < 2) { toast('Enter the name they use in chatter.'); return; }
    const key = nameKey(name);
    if (key === state.session.key) { toast('That is your own name.'); return; }

    const account = currentAccount();
    if (!account) return;
    account.friends = account.friends || [];
    if (account.friends.some(function (friend) { return friend.key === key; })) {
      toast('Already a friend');
      return;
    }
    const existing = readAccounts()[key];
    account.friends.push({ key: key, name: existing ? existing.name : name });
    saveAccount(account);
    renderFriends();
    $('friend-name').value = '';
    toast('Friend added');
  }

  function removeFriend(key) {
    const account = currentAccount();
    if (!account) return;
    account.friends = (account.friends || []).filter(function (friend) { return friend.key !== key; });
    saveAccount(account);
    renderFriends();
    toast('Friend removed');
  }

  /* ---------------- events ---------------- */

  function wire() {
    document.querySelectorAll('[data-theme-toggle]').forEach(function (button) {
      button.addEventListener('click', toggleTheme);
    });

    $('auth-form').addEventListener('submit', submitAuth);
    $('auth-switch').addEventListener('click', function () {
      setMode(state.mode === 'signin' ? 'signup' : 'signin');
    });
    $('signout').addEventListener('click', signOut);
    $('friend-form').addEventListener('submit', addFriend);

    document.addEventListener('chatter:needs-auth', function (event) {
      state.pendingRoom = (event.detail && event.detail.code) || null;
      showAuth();
    });

    document.addEventListener('chatter:room-open', function (event) {
      if (!state.session) return;
      const detail = event.detail || {};
      if (!detail.code) return;
      cacheTitles([{ code: detail.code, title: detail.title }]);
      upsertRoom(detail.code, detail.title);
      renderRooms();
    });

    window.addEventListener('hashchange', function () {
      if (location.hash.indexOf('#/r/') === 0) return;
      state.pendingRoom = null;
      if (state.session) renderHome();
      else showAuth();
    });
  }

  /* ---------------- boot ---------------- */

  function boot() {
    initTheme();
    wire();

    const cached = readJSON(LS.session, null);
    const db = readAccounts();
    if (cached && cached.key && db[cached.key] && (!cached.expires || cached.expires > Date.now())) {
      state.session = {
        key: cached.key,
        name: db[cached.key].name,
        expires: cached.expires || 0,
      };
      lsSet('chatter.name', state.session.name);
      cacheTitles(db[cached.key].rooms || []);
      syncNameInputs();
      renderHome();
    } else {
      if (cached) lsRemove(LS.session);
      lsRemove('chatter.name');
      showAuth();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
}());
