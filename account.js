'use strict';

/*
 * chatter accounts — an email code for sign-in, the room codes you have saved,
 * friends, and the theme switch.
 *
 * Code emails are sent by the Google Apps Script in mail/: it runs under your
 * Gmail account and files every message under the "free buff" label. Put its
 * /exec URL in config.js (or paste it into the setup card once).
 *
 * With no endpoint configured the same API runs in this browser so the app is
 * still usable: codes appear on screen and accounts stay local. The banner on
 * the sign-in card says so.
 */
(function () {
  const $ = function (id) { return document.getElementById(id); };
  const CONFIG = window.CHATTER_CONFIG || {};
  const LS = {
    session: 'chatter.session',
    mail: 'chatter.mail',
    theme: 'chatter.theme',
  };
  const RESEND_SECONDS = 30;
  const COLORS = ['#2e4bff', '#b4351e', '#1f7a5c', '#7a4bc4', '#a8672a', '#0f6e8c'];

  const state = {
    session: null,
    mode: 'signin',
    step: 'email',
    email: '',
    name: '',
    busy: false,
    pendingRoom: null,
    previewCode: '',
    cooldownUntil: 0,
    cooldownTimer: null,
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

  function normEmail(value) { return String(value || '').trim().toLowerCase().slice(0, 254); }
  function validEmail(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email); }
  function cleanName(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24); }
  function cleanDigits(value) { return String(value || '').replace(/\D/g, '').slice(0, 6); }
  function cleanTitle(value) { return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 60); }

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

  /* A room shared by exactly two accounts: both sides compute the same code. */
  function dmCode(emailA, emailB) {
    const pair = [normEmail(emailA), normEmail(emailB)].sort().join('|');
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

  function note(id, message, ok) {
    const box = $(id);
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
    box.classList.toggle('ok', !!ok);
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

  /* ---------------- mail endpoint ---------------- */

  function endpoint() {
    const configured = lsGet(LS.mail) || CONFIG.mailEndpoint || '';
    return String(configured).trim().replace(/\/+$/, '');
  }

  function liveMail() { return /^https:\/\/[^\s/]+/.test(endpoint()); }

  let jsonpId = 0;
  function jsonp(url, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const name = 'chatterCb' + Date.now().toString(36) + (jsonpId += 1);
      const script = document.createElement('script');
      let done = false;

      function finish() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        delete window[name];
        if (script.parentNode) script.parentNode.removeChild(script);
      }

      const timer = setTimeout(function () { finish(); reject(new Error('timeout')); }, timeoutMs || 15000);

      window[name] = function (data) { finish(); resolve(data); };
      script.onerror = function () { finish(); reject(new Error('network')); };
      script.src = url + (url.indexOf('?') === -1 ? '?' : '&') +
        'callback=' + encodeURIComponent(name) +
        '&payload=' + encodeURIComponent(JSON.stringify(payload)) +
        '&_=' + Date.now();
      document.head.appendChild(script);
    });
  }

  function api(action, data) {
    const payload = Object.assign({ action: action }, data || {});
    if (!liveMail()) return window.CHATTER_PREVIEW.call(payload);
    return jsonp(endpoint(), payload).then(function (res) {
      if (!res || typeof res !== 'object') throw new Error('bad_response');
      return res;
    });
  }

  /* ---------------- session ---------------- */

  function cacheTitles(rooms) {
    (rooms || []).forEach(function (room) {
      if (room && room.code) lsSet('chatter.title.' + room.code, String(room.title || prettyCode(room.code)).slice(0, 60));
    });
  }

  function syncNameInputs() {
    const name = state.session ? state.session.profile.name : '';
    ['create-name', 'join-name'].forEach(function (id) {
      const input = $(id);
      if (input) input.value = name;
    });
  }

  function setSession(data) {
    state.session = {
      token: data.token,
      profile: data.profile,
      rooms: data.rooms || [],
      friends: data.friends || [],
    };
    writeJSON(LS.session, state.session);
    lsSet('chatter.name', state.session.profile.name);
    cacheTitles(state.session.rooms);
    syncNameInputs();
  }

  function clearRoomTitles() {
    try {
      Object.keys(localStorage)
        .filter(function (key) { return key.indexOf('chatter.title.') === 0; })
        .forEach(function (key) { localStorage.removeItem(key); });
    } catch (err) { /* private mode */ }
  }

  function clearSession() {
    state.session = null;
    state.previewCode = '';
    state.step = 'email';
    state.mode = 'signin';
    state.email = '';
    state.name = '';
    lsRemove(LS.session);
    lsRemove('chatter.name');
    clearRoomTitles();
    syncNameInputs();
  }

  /* ---------------- auth ui ---------------- */

  function messageFor(error) {
    switch (error) {
      case 'no_account': return 'No chatter account uses that email yet.';
      case 'account_exists': return 'That email already has an account.';
      case 'rate_limited': return 'That was quick — wait a moment before asking for another code.';
      case 'mail_failed': return 'The code could not be emailed just now. Try again in a minute.';
      case 'bad_code': return 'That code does not match. Check the email and try again.';
      case 'expired': return 'That code has expired. Send a new one.';
      case 'too_many_attempts': return 'Too many tries on that code. Send a new one.';
      case 'bad_email': return 'Enter a valid email address.';
      case 'bad_name': return 'Add the name friends will see.';
      case 'unauthorized': return 'Your session ended. Sign in again.';
      case 'self': return 'That is your own email.';
      case 'server_error': return 'The mail service had a problem. Try again.';
      default: return 'Something went wrong. Try again.';
    }
  }

  function applyPendingCopy() {
    if (state.pendingRoom) {
      $('auth-hero').textContent = 'Join ' + prettyCode(state.pendingRoom) + '.';
      $('auth-sub').textContent = 'Sign in to step into the room — we email a six-digit code.';
    } else {
      $('auth-hero').textContent = 'Sign in. Your rooms are waiting.';
      $('auth-sub').textContent = 'We email you a six-digit code — no password to remember.';
    }
  }

  function syncAuthCopy() {
    const signup = state.mode === 'signup';
    $('auth-title').textContent = signup ? 'Create your account' : 'Sign in';
    $('auth-hint').textContent = signup ? 'One email, one code, no password.' : 'Use the email on your account.';
    $('auth-name-field').hidden = !signup;
    $('auth-submit').textContent = signup ? 'Create account and email a code' : 'Email me a sign-in code';
    $('auth-switch').textContent = signup ? 'I already have an account' : 'Create an account';
  }

  function showEmailStep() {
    state.step = 'email';
    $('auth-form').hidden = false;
    $('code-form').hidden = true;
    note('auth-note', '');
    note('code-note', '');
    clearInterval(state.cooldownTimer);
    state.cooldownTimer = null;
    state.cooldownUntil = 0;
    const resendButton = $('code-resend');
    resendButton.disabled = false;
    resendButton.textContent = 'Send a new code';
    $('auth-email').value = state.email || '';
    $('auth-name').value = state.name || '';
    syncAuthCopy();
    applyPendingCopy();
  }

  function renderPreviewCode() {
    const box = $('preview-code');
    if (!state.previewCode) { box.hidden = true; box.textContent = ''; return; }
    box.textContent = 'Preview code: ';
    box.appendChild(el('strong', '', state.previewCode));
    box.hidden = false;
  }

  function showCodeStep() {
    state.step = 'code';
    $('auth-form').hidden = true;
    $('code-form').hidden = false;
    $('code-hint').textContent = 'We sent a six-digit code to ' + state.email + '. It expires in ten minutes.';
    $('code-input').value = '';
    note('code-note', '');
    renderPreviewCode();
    applyPendingCopy();
    startCooldown();
    $('code-input').focus();
  }

  function tickCooldown() {
    const button = $('code-resend');
    const left = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
    if (left > 0) {
      button.disabled = true;
      button.textContent = 'Resend in ' + left + 's';
      return;
    }
    if (state.cooldownTimer) { clearInterval(state.cooldownTimer); state.cooldownTimer = null; }
    button.disabled = false;
    button.textContent = 'Send a new code';
  }

  function startCooldown() {
    state.cooldownUntil = Date.now() + RESEND_SECONDS * 1000;
    clearInterval(state.cooldownTimer);
    tickCooldown();
    state.cooldownTimer = setInterval(tickCooldown, 500);
  }

  function setBusy(id, busy, label) {
    const button = $(id);
    if (!button) return;
    button.disabled = busy;
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (busy) {
      if (label) button.textContent = label;
      return;
    }
    if (id === 'auth-submit') syncAuthCopy();
    else if (id === 'code-submit') button.textContent = 'Verify code';
  }

  function setMode(mode, keepNote) {
    state.mode = mode === 'signup' ? 'signup' : 'signin';
    syncAuthCopy();
    if (!keepNote) note('auth-note', '');
    if (state.mode === 'signup') $('auth-name').focus();
    else $('auth-email').focus();
  }

  function showAuth() {
    $('auth-view').hidden = false;
    $('home-view').hidden = true;
    if (state.step === 'code' && state.email) showCodeStep();
    else showEmailStep();
  }

  async function submitEmail(event) {
    event.preventDefault();
    if (state.busy) return;
    const email = normEmail($('auth-email').value);
    const name = cleanName($('auth-name').value);
    if (!validEmail(email)) {
      note('auth-note', 'Enter a valid email address.');
      $('auth-email').focus();
      return;
    }
    if (state.mode === 'signup' && !name) {
      note('auth-note', 'Add the name friends will see.');
      $('auth-name').focus();
      return;
    }

    state.busy = true;
    setBusy('auth-submit', true, state.mode === 'signup' ? 'Creating…' : 'Sending…');
    try {
      const res = await api('start', { mode: state.mode, email: email, name: name });
      if (!res.ok) {
        if (res.error === 'no_account') {
          setMode('signup', true);
          note('auth-note', 'No account for that email yet — create one below.');
        } else if (res.error === 'account_exists') {
          setMode('signin', true);
          note('auth-note', 'That email already has an account — sign in instead.');
        } else {
          note('auth-note', messageFor(res.error));
        }
        return;
      }
      state.email = email;
      state.name = name;
      state.previewCode = res.previewCode || '';
      showCodeStep();
    } catch (err) {
      note('auth-note', 'Could not reach the mail service. Check your connection and try again.');
    } finally {
      state.busy = false;
      setBusy('auth-submit', false);
    }
  }

  async function submitCode(event) {
    event.preventDefault();
    if (state.busy) return;
    const code = cleanDigits($('code-input').value);
    if (code.length !== 6) {
      note('code-note', 'Enter the six digits from the email.');
      $('code-input').focus();
      return;
    }

    state.busy = true;
    setBusy('code-submit', true, 'Verifying…');
    try {
      const res = await api('verify', { email: state.email, code: code });
      if (!res.ok) {
        note('code-note', messageFor(res.error));
        if (res.error === 'expired' || res.error === 'too_many_attempts') {
          state.cooldownUntil = 0;
          tickCooldown();
        }
        return;
      }
      setSession({ token: res.token, profile: res.profile, rooms: res.rooms, friends: res.friends });
      state.previewCode = '';
      state.step = 'email';
      const pending = state.pendingRoom;
      state.pendingRoom = null;
      renderHome(!pending);
      if (pending) {
        location.hash = '#/r/' + pending;
        document.dispatchEvent(new Event('chatter:reroute'));
      }
    } catch (err) {
      note('code-note', 'Could not reach the mail service. Try again.');
    } finally {
      state.busy = false;
      setBusy('code-submit', false);
    }
  }

  async function resend() {
    if (state.busy || Date.now() < state.cooldownUntil) return;
    state.busy = true;
    try {
      const res = await api('start', { mode: state.mode, email: state.email, name: state.name });
      if (!res.ok) {
        note('code-note', messageFor(res.error));
        if (res.error === 'rate_limited') startCooldown();
        return;
      }
      state.previewCode = res.previewCode || '';
      $('code-input').value = '';
      renderPreviewCode();
      note('code-note', 'A new code is on its way.', true);
      startCooldown();
      $('code-input').focus();
    } catch (err) {
      note('code-note', 'Could not send a new code. Try again.');
    } finally {
      state.busy = false;
      tickCooldown();
    }
  }

  /* ---------------- home ---------------- */

  function renderHome(focus) {
    if (!state.session) { showAuth(); return; }
    $('auth-view').hidden = true;
    $('home-view').hidden = false;
    $('home-sub').textContent = 'Signed in as ' + state.session.profile.email + '. Every room you open is saved here.';
    syncNameInputs();
    renderRooms();
    renderFriends();
    if (focus) $('home-title').focus();
  }

  function renderRooms() {
    const list = $('rooms');
    const rooms = (state.session && state.session.rooms) || [];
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
    const friends = (state.session && state.session.friends) || [];
    list.textContent = '';
    $('friends-count').textContent = friends.length ? String(friends.length) : '';
    if (!friends.length) {
      list.appendChild(el('li', 'empty-row', 'No friends yet. Add someone by email below.'));
      return;
    }
    friends.forEach(function (friend) {
      const row = el('li', 'friend-row');
      const dot = el('span', 'friend-dot');
      dot.style.setProperty('--c', colorFor(friend.name || friend.email));
      const main = el('div', 'friend-main');
      main.appendChild(el('span', 'friend-name', friend.name || friend.email));
      main.appendChild(el('span', 'friend-email', friend.email));
      const actions = el('div', 'row-actions');
      const chat = el('button', 'btn btn-ghost', 'Chat');
      const remove = el('button', 'link-btn', 'Remove');
      const label = friend.name || friend.email;
      let armed = false;
      let disarm = null;
      chat.type = 'button';
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + label);
      chat.addEventListener('click', function () { startFriendChat(friend); });
      remove.addEventListener('click', function () {
        /* Unfriending is mutual: make the second click deliberate. */
        if (!armed) {
          armed = true;
          remove.textContent = 'Remove?';
          remove.setAttribute('aria-label', 'Confirm removing ' + label);
          toast('Click Remove? again to unfriend ' + label + '. This removes the link for both of you.');
          clearTimeout(disarm);
          disarm = setTimeout(function () {
            armed = false;
            if (remove.isConnected) {
              remove.textContent = 'Remove';
              remove.setAttribute('aria-label', 'Remove ' + label);
            }
          }, 5000);
          return;
        }
        clearTimeout(disarm);
        removeFriend(friend.email);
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
    const code = dmCode(state.session.profile.email, friend.email);
    const title = 'Chat with ' + (friend.name || friend.email);
    lsSet('chatter.title.' + code, title);
    openRoom(code, title);
  }

  async function forgetRoom(code) {
    if (!state.session) return;
    try {
      const res = await api('forgetRoom', { token: state.session.token, code: code });
      if (!res.ok) { toast('Could not forget that room.'); return; }
      state.session.rooms = res.rooms || [];
      writeJSON(LS.session, state.session);
      renderRooms();
      toast('Room removed from your list');
    } catch (err) {
      toast('Could not forget that room.');
    }
  }

  async function addFriend(event) {
    event.preventDefault();
    if (!state.session || state.busy) return;
    const email = normEmail($('friend-email').value);
    if (!validEmail(email)) { toast('Enter a valid email address.'); return; }
    if (email === state.session.profile.email) { toast('That is your own email.'); return; }

    state.busy = true;
    const button = $('friend-form').querySelector('button');
    button.disabled = true;
    try {
      const res = await api('addFriend', { token: state.session.token, email: email });
      if (!res.ok) { toast(messageFor(res.error)); return; }
      state.session.friends = res.friends || [];
      writeJSON(LS.session, state.session);
      renderFriends();
      $('friend-email').value = '';
      toast('Friend added');
    } catch (err) {
      toast('Could not add that friend. Try again.');
    } finally {
      state.busy = false;
      button.disabled = false;
    }
  }

  function removeFriend(email) {
    if (!state.session) return;
    api('removeFriend', { token: state.session.token, email: email }).then(function (res) {
      if (!res.ok) { toast('Could not remove that friend.'); return; }
      state.session.friends = res.friends || [];
      writeJSON(LS.session, state.session);
      renderFriends();
      toast('Friend removed');
    }).catch(function () { toast('Could not remove that friend.'); });
  }

  function signOut() {
    const token = state.session && state.session.token;
    if (token) api('signout', { token: token }).catch(function () { /* best effort */ });
    clearSession();
    state.pendingRoom = null;
    if (location.hash.indexOf('#/r/') === 0) location.hash = '#/';
    showAuth();
    toast('Signed out');
  }

  /* ---------------- session refresh ---------------- */

  function refreshSession() {
    if (!state.session) return;
    const token = state.session.token;
    api('session', { token: token }).then(function (res) {
      if (!res.ok) {
        if (res.error === 'unauthorized') {
          clearSession();
          if (location.hash.indexOf('#/r/') !== 0) showAuth();
        }
        return;
      }
      if (!state.session || state.session.token !== token) return;
      state.session.profile = res.profile;
      state.session.rooms = res.rooms || [];
      state.session.friends = res.friends || [];
      writeJSON(LS.session, state.session);
      lsSet('chatter.name', res.profile.name);
      cacheTitles(state.session.rooms);
      syncNameInputs();
      if (location.hash.indexOf('#/r/') === 0) renderRooms();
      else renderHome();
      document.dispatchEvent(new Event('chatter:reroute'));
    }).catch(function () { /* offline: keep using the cached account */ });
  }

  /* ---------------- mail setup ---------------- */

  function updateMailUI() {
    const live = liveMail();
    const override = lsGet(LS.mail) || '';
    $('preview-banner').hidden = live;
    /* The setup stays reachable in live mode: a typo must never trap the user. */
    $('mail-setup').hidden = false;
    $('mail-endpoint').value = override;
    $('mail-reset').hidden = !override;
    if (!live) {
      $('preview-banner').textContent = 'Preview mode: no email is sent. Your code appears on screen and accounts stay in this browser. Open Email delivery below to send real codes.';
      $('mail-status').textContent = 'Preview mode: no email is sent.';
      return;
    }
    let host = endpoint();
    try { host = new URL(endpoint()).host; } catch (err) { /* show the raw value */ }
    $('mail-status').textContent = 'Using ' + host + '. Codes are emailed and filed under the free buff label.';
  }

  function saveMailEndpoint(event) {
    event.preventDefault();
    const raw = $('mail-endpoint').value.trim();
    if (!raw) {
      lsRemove(LS.mail);
      location.reload();
      return;
    }
    if (!/^https:\/\/[^\s]+$/.test(raw)) {
      toast('Use the https Web App URL.');
      return;
    }

    const url = raw.replace(/\/+$/, '');
    const button = $('mail-form').querySelector('button');
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Checking…';
    toast('Checking the endpoint…');

    /* ping only answers after this deployment proves Gmail access and the
       "free buff" label, so a broken setup cannot be saved as working. */
    jsonp(url, { action: 'ping' }, 12000).then(function (res) {
      if (!res || typeof res !== 'object') throw new Error('bad_response');
      if (res.ok) {
        lsSet(LS.mail, url);
        toast('Endpoint saved. Gmail access confirmed.');
        setTimeout(function () { location.reload(); }, 600);
        return;
      }
      if (res.error === 'mail_failed') {
        toast('The endpoint answered, but Gmail access failed. Deploy the current Code.gs, reauthorize, then try again.');
        return;
      }
      if (res.error === 'bad_request') {
        toast('That endpoint runs an older Code.gs. Deploy the current mail/Code.gs, then try again.');
        return;
      }
      toast('The endpoint answered but could not confirm Gmail access. Try again in a minute.');
    }).catch(function () {
      toast('That URL did not answer like the Apps Script. Check the deployment and try again.');
    }).finally(function () {
      button.disabled = false;
      button.textContent = label;
    });
  }

  /* ---------------- events ---------------- */

  function wire() {
    document.querySelectorAll('[data-theme-toggle]').forEach(function (button) {
      button.addEventListener('click', toggleTheme);
    });

    $('auth-form').addEventListener('submit', submitEmail);
    $('code-form').addEventListener('submit', submitCode);
    $('code-resend').addEventListener('click', resend);

    $('auth-switch').addEventListener('click', function () {
      setMode(state.mode === 'signin' ? 'signup' : 'signin');
    });

    $('code-change').addEventListener('click', function () {
      state.step = 'email';
      state.previewCode = '';
      showEmailStep();
      $('auth-email').focus();
    });

    $('code-input').addEventListener('input', function () {
      const digits = cleanDigits(this.value);
      if (this.value !== digits) this.value = digits;
    });

    $('signout').addEventListener('click', signOut);
    $('friend-form').addEventListener('submit', addFriend);
    $('mail-form').addEventListener('submit', saveMailEndpoint);
    $('mail-reset').addEventListener('click', function () {
      lsRemove(LS.mail);
      location.reload();
    });

    document.addEventListener('chatter:needs-auth', function (event) {
      state.pendingRoom = (event.detail && event.detail.code) || null;
      state.step = 'email';
      showAuth();
    });

    document.addEventListener('chatter:room-open', function (event) {
      if (!state.session) return;
      const detail = event.detail || {};
      if (!detail.code) return;
      cacheTitles([{ code: detail.code, title: detail.title }]);
      const known = (state.session.rooms || []).filter(function (room) { return room.code === detail.code; })[0];
      if (known && known.title === (detail.title || known.title)) return;
      api('saveRoom', {
        token: state.session.token,
        code: detail.code,
        title: detail.title || prettyCode(detail.code),
      }).then(function (res) {
        if (!res || !res.ok || !res.rooms) return;
        state.session.rooms = res.rooms;
        writeJSON(LS.session, state.session);
        renderRooms();
      }).catch(function () { /* the next visit tries again */ });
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
    updateMailUI();

    const cached = readJSON(LS.session, null);
    if (cached && cached.token && cached.profile && cached.profile.email) {
      state.session = {
        token: cached.token,
        profile: cached.profile,
        rooms: cached.rooms || [],
        friends: cached.friends || [],
      };
      lsSet('chatter.name', cached.profile.name);
      cacheTitles(state.session.rooms);
    }
    syncNameInputs();

    if (state.session) renderHome();
    else showAuth();

    if (state.session) refreshSession();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
}());
