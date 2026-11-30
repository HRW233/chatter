'use strict';

/*
 * chatter — a room for two.
 * Transport: the public ntfy relay (no account). Live messages arrive over its
 * WebSocket feed; the backlog comes from its 12-hour message cache.
 */

(function () {
  const RELAY_HTTP = 'https://ntfy.sh';
  const RELAY_WS = 'wss://ntfy.sh';
  const TOPIC_PREFIX = 'chatter-';
  const HISTORY_SINCE = '12h';
  const PRESENCE_MIN_GAP_MS = 45000;
  const PEER_TTL_MS = 90000;
  const AWAY_GRACE_MS = 5000;
  const TYPING_TTL_MS = 4500;
  const TYPING_MIN_GAP_MS = 4000;
  const GROUP_WINDOW_MS = 4 * 60 * 1000;
  const COLORS = ['#2e4bff', '#b4351e', '#1f7a5c', '#7a4bc4', '#a8672a', '#0f6e8c'];
  const SUFFIX_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

  const $ = function (id) { return document.getElementById(id); };

  const S = {
    code: null,
    topic: null,
    me: null,
    sid: null,
    ws: null,
    attempt: 0,
    live: false,
    peers: new Map(),
    seen: new Set(),
    messages: [],
    left: new Set(),
    saidBye: false,
    away: false,
    awayTimer: null,
    sweeper: null,
    typingSentAt: 0,
    presenceAt: 0,
    reconnectTimer: null,
  };

  /* ---------------- small helpers ---------------- */

  function colorFor(name) {
    let h = 0;
    for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return COLORS[h % COLORS.length];
  }

  function slugify(text) {
    return String(text)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
  }

  function randomSuffix() {
    let out = '';
    for (let i = 0; i < 4; i += 1) {
      out += SUFFIX_ALPHABET[Math.floor(Math.random() * SUFFIX_ALPHABET.length)];
    }
    return out;
  }

  function titleFromCode(code) {
    const parts = code.split('-').filter(Boolean);
    const last = parts[parts.length - 1] || '';
    if (parts.length > 1 && last.length <= 4 && /^[a-z0-9]+$/.test(last)) parts.pop();
    const words = parts.length ? parts : [code];
    const text = words.join(' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  /* Saved rooms can carry a friendlier title than the code suggests. */
  function roomTitle(code) {
    try {
      const saved = localStorage.getItem('chatter.title.' + code);
      if (saved) return String(saved).slice(0, 60);
    } catch (err) { /* private mode */ }
    return titleFromCode(code);
  }

  function normalizeCode(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return '';
    const fromLink = raw.match(/#\/r\/([a-z0-9-]+)/);
    if (fromLink) return fromLink[1];
    return raw.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  }

  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function sameDay(a, b) {
    const x = new Date(a);
    const y = new Date(b);
    return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
  }

  function dayLabel(ts) {
    const now = Date.now();
    if (sameDay(ts, now)) return 'Today';
    if (sameDay(ts, now - 86400000)) return 'Yesterday';
    return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
  }

  function readName() {
    try { return localStorage.getItem('chatter.name') || ''; } catch (err) { return ''; }
  }

  function writeName(name) {
    try { localStorage.setItem('chatter.name', name); } catch (err) { /* private mode */ }
  }

  let toastTimer = null;
  function toast(message) {
    const box = $('toast');
    box.textContent = message;
    box.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.classList.remove('show'); }, 2400);
  }

  async function copyText(text, note) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast(note || 'Copied');
    } catch (err) {
      toast('Could not copy — select the code and copy it yourself');
    }
  }

  /* ---------------- views ---------------- */

  function showView(which) {
    $('landing').hidden = which !== 'landing';
    $('room').hidden = which !== 'room';
  }

  function route() {
    const match = location.hash.match(/^#\/r\/([a-z0-9-]{2,64})$/i);
    if (!match) { leaveRoom(); return; }
    const code = match[1].toLowerCase();
    const name = readName();
    if (!name) {
      /* The landing owns sign-in now: it can show the room we were headed to. */
      showView('landing');
      document.dispatchEvent(new CustomEvent('chatter:needs-auth', { detail: { code: code } }));
      return;
    }
    if (code !== S.code) enterRoom(code, name);
  }

  function enterRoom(code, name) {
    S.code = code;
    S.topic = TOPIC_PREFIX + code;
    S.sid = Math.random().toString(36).slice(2, 10);
    S.me = { name: name, color: colorFor(name), sid: S.sid };
    S.peers = new Map();
    S.seen = new Set();
    S.messages = [];
    S.left = new Set();
    S.saidBye = false;
    S.away = false;
    clearTimeout(S.awayTimer);
    S.awayTimer = null;
    S.attempt = 0;

    $('room-title').textContent = roomTitle(code);
    $('room-code').textContent = code;
    $('conv-title').textContent = roomTitle(code);
    $('conv-meta-code').textContent = code;
    $('typing').hidden = true;
    $('input').value = '';
    renderAll();
    renderPeople();

    document.title = roomTitle(code) + ' — chatter';
    showView('room');
    document.dispatchEvent(new CustomEvent('chatter:room-open', { detail: { code: code, title: roomTitle(code) } }));
    autoSize();
    setStatus('connecting');

    connect();
    loadHistory();

    clearInterval(S.sweeper);
    S.sweeper = setInterval(sweepPeers, 5000);

    if (window.innerWidth > 820) $('input').focus();
  }

  /* Presence posts that must survive the page going away: no error handling,
     no retries, and keepalive so the request outlives the document. */
  function postSilently(payload) {
    try {
      fetch(RELAY_HTTP + '/' + S.topic, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(function () { /* best effort */ });
    } catch (err) { /* best effort */ }
  }

  /* A bye is best effort and idempotent: the friend drops us as soon as one
     arrives, and a second bye from the same session never writes a second note.
     Only a real exit calls it — closing the tab, going back to the landing page
     — because a bye is what writes the "left the room" line. */
  function sendBye() {
    cancelAway();
    if (!S.topic || !S.me || S.saidBye) return;
    S.saidBye = true;
    S.away = false;
    postSilently({ v: 1, t: 'bye', s: S.sid, n: S.me.name });
  }

  /* A tab switch is a pause, not a departure. Wait out a short grace period
     before saying anything, so glancing at another tab publishes nothing. */
  function startAway() {
    if (!S.topic || !S.me) return;
    clearTimeout(S.awayTimer);
    S.awayTimer = setTimeout(sendAway, AWAY_GRACE_MS);
  }

  function cancelAway() {
    clearTimeout(S.awayTimer);
    S.awayTimer = null;
  }

  /* Away is the quiet half of leaving: the friend's list drops us, but nothing
     is written into the conversation. A real bye still announces afterwards. */
  function sendAway() {
    S.awayTimer = null;
    if (!S.topic || !S.me || S.away || S.saidBye) return;
    if (document.visibilityState !== 'hidden') return;
    const now = Date.now();
    S.away = true;
    S.presenceAt = now;
    postSilently({ v: 1, t: 'away', s: S.sid, n: S.me.name, c: S.me.color, ts: now });
  }

  /* Forget a departure we announced, leaving the next "here" free to go out. */
  function clearDeparture() {
    S.away = false;
    S.saidBye = false;
    S.presenceAt = 0;
  }

  /* Back after an away or a cached page restore: if the room was told we were
     gone, take it back with a single presence post. With nothing to undo, this
     publishes nothing. */
  function announceBack() {
    if (!S.topic || !S.me) return;
    if (!S.away && !S.saidBye) return;
    clearDeparture();
    sendPresence();
  }

  /* The tab is visible again: reconnect if the socket is not open, then undo
     any departure announced while it was hidden. A socket that is still
     connecting announces presence itself in onopen, so this must not post a
     second hi. */
  function resume() {
    cancelAway();
    if (S.ws && S.ws.readyState === WebSocket.OPEN) {
      announceBack();
      return;
    }
    clearDeparture();
    if (!S.ws || S.ws.readyState > 1) {
      connect();
      loadHistory();
    }
  }

  function leaveRoom() {
    sendBye();
    clearInterval(S.sweeper);
    clearTimeout(S.reconnectTimer);
    if (S.ws) {
      S.ws.onclose = null;
      S.ws.onerror = null;
      S.ws.onmessage = null;
      try { S.ws.close(); } catch (err) { /* already gone */ }
      S.ws = null;
    }
    S.code = null;
    S.topic = null;
    S.live = false;
    S.messages = [];
    S.peers = new Map();
    S.seen = new Set();
    S.left = new Set();
    S.me = null;
    document.title = 'chatter — a room for two';
    showView('landing');
  }

  /* ---------------- transport ---------------- */

  function connect() {
    clearTimeout(S.reconnectTimer);
    if (S.ws) {
      S.ws.onclose = null;
      S.ws.onerror = null;
      S.ws.onmessage = null;
      try { S.ws.close(); } catch (err) { /* noop */ }
      S.ws = null;
    }
    if (!S.topic) return;

    setStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(RELAY_WS + '/' + S.topic + '/ws');
    } catch (err) {
      scheduleReconnect();
      return;
    }
    S.ws = ws;

    ws.onopen = function () {
      S.attempt = 0;
      setStatus('live');
      sendPresence();
    };

    ws.onmessage = function (event) {
      let data;
      try { data = JSON.parse(event.data); } catch (err) { return; }
      if (!data || data.event !== 'message' || typeof data.message !== 'string') return;
      ingest(data.message, data.time ? data.time * 1000 : Date.now());
    };

    ws.onerror = function () {
      if (!S.live) setStatus('connecting');
    };

    ws.onclose = function () {
      S.ws = null;
      setStatus('offline');
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    if (!S.topic) return;
    S.attempt += 1;
    const wait = Math.min(1000 * Math.pow(2, S.attempt), 15000);
    clearTimeout(S.reconnectTimer);
    S.reconnectTimer = setTimeout(function () {
      if (!S.topic) return;
      connect();
      loadHistory();
    }, wait);
  }

  async function publish(payload) {
    const res = await fetch(RELAY_HTTP + '/' + S.topic, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error('relay responded ' + res.status);
  }

  async function loadHistory() {
    if (!S.topic) return;
    const topic = S.topic;
    try {
      const res = await fetch(RELAY_HTTP + '/' + topic + '/json?poll=1&since=' + HISTORY_SINCE, { cache: 'no-store' });
      if (!res.ok) return;
      const body = await res.text();
      if (topic !== S.topic) return;
      const lines = body.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch (err) { continue; }
        if (!event || event.event !== 'message' || typeof event.message !== 'string') continue;
        ingest(event.message, event.time ? event.time * 1000 : Date.now(), true);
      }
    } catch (err) {
      /* offline: the live socket will still deliver new messages */
    }
  }

  function ingest(raw, fallbackTs, historical) {
    let payload;
    try { payload = JSON.parse(raw); } catch (err) { return; }
    if (!payload || typeof payload !== 'object' || payload.v !== 1) return;

    if (payload.t === 'msg' && typeof payload.x === 'string') {
      addMessage({
        id: String(payload.k || ''),
        sid: String(payload.s || ''),
        name: String(payload.n || 'Guest').slice(0, 24),
        color: typeof payload.c === 'string' ? payload.c : '#82887f',
        text: payload.x.slice(0, 2000),
        ts: Number(payload.ts) || fallbackTs || Date.now(),
      });
      return;
    }

    if (payload.t === 'hi' || payload.t === 'ty' || payload.t === 'bye' || payload.t === 'away') {
      onPresence(payload, historical);
    }
  }

  /* Presence is announced by activity, not a heartbeat: the public relay caps
     how many messages an address may publish per day, so an idle tab stays quiet. */
  function sendPresence() {
    if (!S.topic || !S.me) return;
    /* A reconnect while the tab is still hidden must not undo an away. */
    if (S.away && document.visibilityState === 'hidden') return;
    S.away = false;
    S.presenceAt = Date.now();
    publish({ v: 1, t: 'hi', s: S.sid, n: S.me.name, c: S.me.color, ts: S.presenceAt }).catch(function () { /* best effort */ });
  }

  function touchPresence() {
    if (!S.topic || !S.me) return;
    if (document.visibilityState === 'hidden') return;
    /* A socket that is not open yet announces presence in its onopen; posting
       here first would send a second hi for the same return. */
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - S.presenceAt < PRESENCE_MIN_GAP_MS) return;
    sendPresence();
  }

  function onPresence(p, historical) {
    const sid = String(p.s || '');
    if (!sid || sid === S.sid) return;
    const now = Date.now();

    if (p.t === 'bye' || p.t === 'away') {
      /* Away only empties the friend's list; the room stays quiet. A cached
         backlog is history either way, so it never writes a note; a live bye
         does, once per session. */
      if (p.t === 'bye' && !historical && !S.left.has(sid)) {
        const leaving = S.peers.get(sid);
        const name = (leaving && leaving.name) || String(p.n || '').slice(0, 24) || 'Your friend';
        S.left.add(sid);
        addMessage({ note: true, text: name + ' left the room', ts: Date.now() });
      }
      S.peers.delete(sid);
      renderPeople();
      renderTyping();
      return;
    }

    const existing = S.peers.get(sid) || { name: '', color: '#82887f', typingUntil: 0 };
    const sentAt = Number(p.ts);
    const peer = {
      name: String(p.n || existing.name || 'Guest').slice(0, 24),
      color: typeof p.c === 'string' ? p.c : existing.color,
      seen: p.t === 'ty' || !sentAt ? now : Math.min(now, sentAt),
      typingUntil: p.t === 'ty' ? now + TYPING_TTL_MS : existing.typingUntil,
    };
    const isNew = !S.peers.has(sid);
    S.peers.set(sid, peer);
    if (isNew) renderPeople();
    if (p.t === 'ty') renderTyping();
  }

  function sweepPeers() {
    const now = Date.now();
    let changed = false;
    S.peers.forEach(function (peer, sid) {
      if (now - peer.seen > PEER_TTL_MS) { S.peers.delete(sid); changed = true; }
    });
    if (changed) renderPeople();
    renderTyping();
  }

  /* ---------------- messages ---------------- */

  function addMessage(m) {
    if (m.id && S.seen.has(m.id)) return;
    if (m.id) S.seen.add(m.id);

    const message = {
      id: m.id || 'anon-' + m.ts + '-' + Math.random().toString(36).slice(2, 6),
      sid: m.sid,
      name: m.name,
      color: m.color,
      text: m.text,
      ts: m.ts,
      own: m.sid === S.sid,
      note: !!m.note,
      failed: false,
    };

    const last = S.messages[S.messages.length - 1];
    const atEnd = !last || message.ts >= last.ts;
    S.messages.push(message);
    if (!atEnd) S.messages.sort(function (a, b) { return a.ts - b.ts; });

    if (atEnd) {
      const stream = $('stream');
      const empty = stream.querySelector('.empty');
      if (empty) empty.remove();
      maybeDayDivider(message);
      const node = messageNode(message);
      const prev = stream.querySelector('.msg:last-of-type');
      const before = S.messages[S.messages.length - 2];
      if (prev && before && !before.note && !message.note && shouldGroup(prev, message)) node.classList.add('grouped');
      node.classList.add('enter');
      stream.appendChild(node);
    } else {
      renderAll();
    }

    const stream = $('stream');
    const nearBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 140;
    if (message.own || nearBottom) scrollToEnd();
  }

  function shouldGroup(prevNode, message) {
    const prevTs = Number(prevNode.dataset.ts || 0);
    const prevSid = prevNode.dataset.sid || '';
    return prevSid === message.sid &&
      message.ts - prevTs < GROUP_WINDOW_MS &&
      sameDay(prevTs, message.ts);
  }

  function maybeDayDivider(message) {
    const previous = S.messages[S.messages.length - 2];
    const needsDivider = !previous || !sameDay(previous.ts, message.ts);
    if (!needsDivider) return;
    const divider = document.createElement('div');
    divider.className = 'day-divider';
    divider.textContent = dayLabel(message.ts);
    $('stream').appendChild(divider);
  }

  function messageNode(m) {
    if (m.note) {
      const line = document.createElement('p');
      line.className = 'msg-note';
      line.dataset.ts = String(m.ts);
      line.textContent = m.text;
      return line;
    }

    const wrap = document.createElement('article');
    wrap.className = 'msg ' + (m.own ? 'own' : 'them') + (m.failed ? ' failed' : '');
    wrap.dataset.id = m.id;
    wrap.dataset.ts = String(m.ts);
    wrap.dataset.sid = m.sid;

    const meta = document.createElement('div');
    meta.className = 'msg-meta';

    const name = document.createElement('span');
    name.className = 'msg-name';
    name.style.setProperty('--c', m.color);
    name.textContent = m.own ? 'You' : m.name;

    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = formatTime(m.ts);

    meta.appendChild(name);
    meta.appendChild(time);

    const text = document.createElement('p');
    text.className = 'msg-text';
    text.textContent = m.text;

    wrap.appendChild(meta);
    wrap.appendChild(text);
    return wrap;
  }

  function renderAll() {
    const stream = $('stream');
    stream.textContent = '';
    if (!S.messages.length) {
      stream.appendChild(emptyNode());
      return;
    }
    let previous = null;
    for (let i = 0; i < S.messages.length; i += 1) {
      const m = S.messages[i];
      if (!previous || !sameDay(previous.ts, m.ts)) {
        const divider = document.createElement('div');
        divider.className = 'day-divider';
        divider.textContent = dayLabel(m.ts);
        stream.appendChild(divider);
      }
      const node = messageNode(m);
      if (previous && !previous.note && !m.note && previous.sid === m.sid && m.ts - previous.ts < GROUP_WINDOW_MS && sameDay(previous.ts, m.ts)) {
        node.classList.add('grouped');
      }
      stream.appendChild(node);
      previous = m;
    }
    scrollToEnd();
  }

  function emptyNode() {
    const wrap = document.createElement('div');
    wrap.className = 'empty';

    const title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = 'The room is open.';

    const body = document.createElement('p');
    body.className = 'empty-body';
    body.textContent = 'Send the invite link to your friend. Messages appear here the moment they arrive.';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary';
    button.textContent = 'Copy invite link';
    button.addEventListener('click', copyInvite);

    wrap.appendChild(title);
    wrap.appendChild(body);
    wrap.appendChild(button);
    return wrap;
  }

  function scrollToEnd() {
    const stream = $('stream');
    requestAnimationFrame(function () { stream.scrollTop = stream.scrollHeight; });
  }

  function markFailed(id) {
    const message = S.messages.find(function (m) { return m.id === id; });
    if (!message) return;
    message.failed = true;
    const node = $('stream').querySelector('.msg[data-id="' + id + '"]');
    if (node) node.classList.add('failed');
  }

  /* ---------------- people & status ---------------- */

  function personRow(name, color, isYou) {
    const li = document.createElement('li');
    li.className = 'person';

    const dot = document.createElement('span');
    dot.className = 'person-dot';
    dot.style.setProperty('--c', color);

    const label = document.createElement('span');
    label.className = 'person-name';
    label.textContent = name;

    li.appendChild(dot);
    li.appendChild(label);
    if (isYou) {
      const tag = document.createElement('span');
      tag.className = 'person-tag';
      tag.textContent = 'you';
      li.appendChild(tag);
    }
    return li;
  }

  function renderPeople() {
    const list = $('people');
    list.textContent = '';
    const now = Date.now();
    const others = [];
    S.peers.forEach(function (peer) {
      if (now - peer.seen < PEER_TTL_MS) others.push(peer);
    });
    others.sort(function (a, b) { return a.name.localeCompare(b.name); });

    if (S.me) list.appendChild(personRow(S.me.name, S.me.color, true));
    others.forEach(function (peer) { list.appendChild(personRow(peer.name, peer.color, false)); });

    if (S.me && !others.length) {
      const empty = document.createElement('li');
      empty.className = 'people-empty';
      empty.textContent = 'No one else is here yet.';
      list.appendChild(empty);
    }
  }

  function renderTyping() {
    const now = Date.now();
    const names = [];
    S.peers.forEach(function (peer) {
      if (peer.typingUntil > now) names.push(peer.name);
    });
    const box = $('typing');
    if (!names.length) { box.hidden = true; box.textContent = ''; return; }
    const who = names.length === 1 ? names[0] + ' is typing' : names.length === 2 ? names.join(' and ') + ' are typing' : 'Several people are typing';
    box.hidden = false;
    box.textContent = who;
    const dots = document.createElement('span');
    dots.className = 'dots';
    box.appendChild(dots);
  }

  function setStatus(state) {
    S.live = state === 'live';
    const box = $('status');
    box.dataset.state = state;
    $('status-text').textContent = state === 'live' ? 'Live' : state === 'connecting' ? 'Connecting' : 'Reconnecting';
    $('conv-status').textContent = state === 'live' ? 'live' : state === 'connecting' ? 'connecting' : 'offline';
  }

  /* ---------------- actions ---------------- */

  async function sendMessage(text) {
    const clean = text.replace(/\s+$/, '');
    if (!clean || !S.topic) return;

    const id = S.sid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const ts = Date.now();

    addMessage({ id: id, sid: S.sid, name: S.me.name, color: S.me.color, text: clean, ts: ts });

    try {
      await publish({ v: 1, t: 'msg', s: S.sid, k: id, n: S.me.name, c: S.me.color, x: clean, ts: ts });
      S.presenceAt = Date.now();
    } catch (err) {
      markFailed(id);
      toast('That message did not send. Check your connection.');
    }
  }

  function inviteUrl() {
    const base = location.href.split('#')[0];
    return base + '#/r/' + S.code;
  }

  function copyInvite() {
    if (!S.code) return;
    copyText(inviteUrl(), 'Invite link copied');
  }

  function autoSize() {
    const input = $('input');
    const max = 148;
    input.style.height = 'auto';
    const border = input.offsetHeight - input.clientHeight;
    let height = Math.min(input.scrollHeight + border, max);
    input.style.height = height + 'px';
    if (input.scrollHeight > input.clientHeight && height < max) {
      height = Math.min(input.scrollHeight + border, max);
      input.style.height = height + 'px';
    }
    input.style.overflowY = input.scrollHeight > input.clientHeight ? 'auto' : 'hidden';
  }

  /* ---------------- wiring ---------------- */

  function init() {
    const saved = readName();
    if (saved) {
      $('create-name').value = saved;
      $('join-name').value = saved;
    }

    $('create-form').addEventListener('submit', function (event) {
      event.preventDefault();
      const name = $('create-name').value.trim().slice(0, 24);
      const room = $('create-room').value.trim();
      if (!name || !room) { toast('Add your name and a room name'); return; }
      const base = slugify(room) || 'room';
      const code = base + '-' + randomSuffix();
      /* Keep the name they typed, not the slug it produced. */
      try { localStorage.setItem('chatter.title.' + code, room.slice(0, 60)); } catch (err) { /* private mode */ }
      writeName(name);
      location.hash = '#/r/' + code;
      route();
    });

    $('join-form').addEventListener('submit', function (event) {
      event.preventDefault();
      const name = $('join-name').value.trim().slice(0, 24);
      const code = normalizeCode($('join-code').value);
      if (!name) { toast('Add a name so your friend knows who is talking'); return; }
      if (code.length < 2) { toast('That room code looks too short'); return; }
      writeName(name);
      location.hash = '#/r/' + code;
      route();
    });

    $('composer').addEventListener('submit', function (event) {
      event.preventDefault();
      const input = $('input');
      const text = input.value;
      if (!text.trim()) return;
      input.value = '';
      autoSize();
      sendMessage(text);
    });

    $('input').addEventListener('input', function () {
      autoSize();
      const now = Date.now();
      if (S.topic && now - S.typingSentAt > TYPING_MIN_GAP_MS) {
        S.typingSentAt = now;
        publish({ v: 1, t: 'ty', s: S.sid, n: S.me.name, c: S.me.color }).catch(function () { /* optional */ });
        touchPresence();
      }
    });

    $('input').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        $('composer').requestSubmit ? $('composer').requestSubmit() : $('composer').dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });

    $('copy-invite').addEventListener('click', copyInvite);
    $('mobile-invite').addEventListener('click', copyInvite);
    $('copy-code').addEventListener('click', function () {
      if (S.code) copyText(S.code, 'Room code copied');
    });

    window.addEventListener('focus', touchPresence);

    document.addEventListener('visibilitychange', function () {
      if (!S.topic) return;
      /* A hidden tab gets a grace period instead of an instant goodbye: a quick
         tab switch publishes nothing, and a longer one only goes "away", which
         drops us from the friend's list without a note. */
      if (document.visibilityState === 'hidden') {
        startAway();
        return;
      }
      resume();
    });

    /* persisted means the page is heading into the back/forward cache, not
       away: it may come back untouched, so this is not a departure. */
    window.addEventListener('pagehide', function (event) {
      cancelAway();
      if (event.persisted) return;
      sendBye();
    });

    window.addEventListener('pageshow', function (event) {
      if (!event.persisted || !S.topic) return;
      /* Restored into a background tab: stay quiet, or go away, instead of
         announcing presence for a tab nobody is looking at. */
      if (document.visibilityState === 'hidden') { startAway(); return; }
      resume();
    });

    if (document.fonts && document.fonts.ready) document.fonts.ready.then(autoSize);

    window.addEventListener('hashchange', route);
    document.addEventListener('chatter:reroute', route);
    route();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}());
