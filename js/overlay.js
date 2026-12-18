// Brothers Arcade overlay - Shift+Tab, like Steam's (2026-12-17).
//
// One self-contained file (its own styles, no libraries) that any game of the Brothers Arcade
// can use as it is - black, with the Arcade's yellow (#FEB902): the screen darkens, a bar along the top (the game's name, the time, how to
// close it) and the friends list on the right - every member of the Arcade, playing first, with
// what they are doing ("Playing The Garden"), then online, then offline ("Last online 2 h ago").
// Click a name: Message, Spectate, Join their lobby, Invite to your lobby, Kick from your lobby,
// View profile - as they apply. Message opens a chat window (a tab per conversation, kept on
// the server, a blue dot on the list for unread ones). Messages that come while it is closed, and a friend
// starting to play ("Is Online"), show as cards in the bottom right. While it is open no key
// reaches the game, and nothing under it can be clicked; the game keeps running.
// When the game starts, "'Shift + Tab' for Overlay" shows in the top left for 7 seconds.
//
// The page connects it to its server (see ArcadeOverlay.connect below and OVERLAY-HANDOFF.md):
//   ArcadeOverlay.connect({ rpc, me, friends, lobby, actions })   once signed in, and again
//                                                                  after every reconnect
//   ArcadeOverlay.push(msg)        every message the server pushes (it takes what it needs)
//   ArcadeOverlay.disconnected()   the connection dropped (it says "Reconnecting...")
//   ArcadeOverlay.hint()           show "'Shift + Tab' for Overlay" (the game started)
//   ArcadeOverlay.open() / close() / toggle() / isOpen()
(() => {
  if (window.ArcadeOverlay) return;                 // (loaded once; the page may load it again)

  const ACCENT = '#feb902';   // (the Brothers Arcade's yellow)
  const CSS = `
.ao-root { position: fixed; inset: 0; z-index: 2147483000; background: rgba(0, 0, 0, .66); color: #e8e8e8;
  font: 400 14px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; display: none; -webkit-tap-highlight-color: transparent; }
.ao-root.ao-open { display: block; animation: ao-fade .12s ease-out; }
@keyframes ao-fade { from { opacity: 0; } to { opacity: 1; } }
.ao-root *, .ao-toasts *, .ao-hint { box-sizing: border-box; }
.ao-root button { font: inherit; color: inherit; cursor: pointer; }
.ao-bar { position: absolute; left: 0; right: 0; top: 0; height: 46px; display: flex; align-items: center; gap: 16px; padding: 0 16px;
  background: #000; border-bottom: 1px solid ${ACCENT}; }
.ao-game { color: ${ACCENT}; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; font-size: 13px; }
.ao-clock { margin-left: auto; color: #fff; font-weight: 600; font-variant-numeric: tabular-nums; }
.ao-keys { color: #8a8a8a; font-size: 12px; }
.ao-x { background: none; border: 1px solid ${ACCENT}; border-radius: 6px; width: 30px; height: 30px; padding: 0; display: grid; place-items: center; color: #bbb; }
.ao-x svg { display: block; }
.ao-x:hover { border-color: ${ACCENT}; color: ${ACCENT}; }
.ao-panel { position: absolute; z-index: 1; background: #050505; border: 1px solid ${ACCENT}; border-radius: 8px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, .7); display: flex; flex-direction: column; }
.ao-panel.ao-front { z-index: 2; }
/* windows: moved by their top strip, resized by any edge or corner (remembered on this device) */
.ao-friends .ao-head, .ao-chat .ao-tabs, .ao-chead { cursor: move; touch-action: none; }
.ao-rz { position: absolute; z-index: 4; touch-action: none; }
.ao-rz-n, .ao-rz-s { left: 10px; right: 10px; height: 8px; cursor: ns-resize; }
.ao-rz-e, .ao-rz-w { top: 10px; bottom: 10px; width: 8px; cursor: ew-resize; }
.ao-rz-n { top: -4px; } .ao-rz-s { bottom: -4px; } .ao-rz-e { right: -4px; } .ao-rz-w { left: -4px; }
.ao-rz-ne, .ao-rz-nw, .ao-rz-se, .ao-rz-sw { width: 16px; height: 16px; }
.ao-rz-ne { top: -6px; right: -6px; cursor: nesw-resize; } .ao-rz-sw { bottom: -6px; left: -6px; cursor: nesw-resize; }
.ao-rz-nw { top: -6px; left: -6px; cursor: nwse-resize; } .ao-rz-se { bottom: -6px; right: -6px; cursor: nwse-resize; }
.ao-root.ao-dragging, .ao-root.ao-dragging * { user-select: none !important; -webkit-user-select: none !important; }
.ao-friends { right: 16px; top: 62px; bottom: 16px; width: 320px; }
.ao-head { display: flex; align-items: center; gap: 10px; padding: 10px 12px; background: #0c0c0c; border-radius: 7px 7px 0 0; border-bottom: 1px solid ${ACCENT}; }
.ao-title { color: ${ACCENT}; font-weight: 800; letter-spacing: .1em; font-size: 12px; text-transform: uppercase; }
.ao-count { margin-left: auto; color: #8a8a8a; font-size: 12px; }
.ao-me { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-bottom: 1px solid ${ACCENT}; }
.ao-me .ao-name { font-weight: 700; }
.ao-list { flex: 1; overflow-y: auto; padding: 4px 0 10px; scrollbar-color: #2a2a2a transparent; }
.ao-group { padding: 10px 12px 4px; color: ${ACCENT}; font-size: 11px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; opacity: .85; }
.ao-row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 12px; background: none; border: 0; text-align: left; }
.ao-row:hover, .ao-row.ao-sel { background: #1d1606; }
.ao-av { flex: none; width: 34px; height: 34px; border-radius: 50%; background: #1b1b1b; display: grid; place-items: center; overflow: hidden;
  color: #000; font-weight: 800; font-size: 15px; position: relative; }
.ao-av img { width: 100%; height: 100%; object-fit: cover; }
.ao-av.ao-emoji { background: #1b1b1b !important; font-size: 20px; color: #fff; }
.ao-who { flex: 1; min-width: 0; }
.ao-name { display: block; color: ${ACCENT}; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ao-sub { display: block; font-size: 12px; color: #8a8a8a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ao-offline .ao-name, .ao-tab.ao-offline .ao-tname { color: #9a9a9a; }
.ao-row.ao-offline .ao-av, .ao-chead.ao-offline .ao-av { opacity: .55; }
.ao-sub.ao-s-play { color: #5aaeff; }         /* playing in this game: "Playing The Garden +1" */
.ao-sub.ao-s-here { color: #5aaeff; }         /* in this game's menus: "In menu", "In a Race lobby" */
.ao-sub.ao-s-other { color: #5aaeff; }        /* another Arcade game: "Playing 'Fate'" */
.ao-sub.ao-s-on { color: #3ddc6b; }           /* online in the Arcade, no game open: "Online" */
.ao-unread { flex: none; width: 10px; height: 10px; border-radius: 50%; background: #3d9bff; box-shadow: 0 0 8px rgba(61, 155, 255, .8); }
.ao-empty { padding: 16px 12px; color: #8a8a8a; font-size: 13px; }
.ao-menu { position: absolute; z-index: 6; min-width: 200px; background: #000; border: 1px solid ${ACCENT}; border-radius: 6px; padding: 4px; box-shadow: 0 10px 30px rgba(0, 0, 0, .8); }
.ao-menu button { display: block; width: 100%; text-align: left; padding: 8px 12px; background: none; border: 0; border-radius: 4px; color: #e8e8e8; }
.ao-menu button:hover, .ao-menu button:focus-visible { background: ${ACCENT}; color: #000; outline: none; }
.ao-menu .ao-mhead { padding: 6px 12px 8px; color: ${ACCENT}; font-weight: 700; border-bottom: 1px solid ${ACCENT}; margin-bottom: 4px; }
.ao-menu .ao-note { padding: 6px 12px; color: #8a8a8a; font-size: 12px; }
.ao-chat { left: 50%; top: 50%; width: min(560px, calc(100vw - 380px)); height: min(460px, calc(100vh - 120px)); transform: translate(-60%, -45%); min-width: 300px; }
.ao-tabs { display: flex; gap: 2px; padding: 6px 6px 0; background: #0c0c0c; border-bottom: 1px solid ${ACCENT}; overflow-x: auto; border-radius: 7px 7px 0 0; flex: none; }
.ao-tab { display: flex; align-items: center; gap: 6px; padding: 6px 8px 6px 10px; border: 1px solid ${ACCENT}; border-bottom: 0; border-radius: 6px 6px 0 0;
  background: #070707; color: #9a9a9a; max-width: 180px; white-space: nowrap; }
.ao-tab.ao-on { background: #1d1606; color: #fff; }
.ao-tab .ao-tname { overflow: hidden; text-overflow: ellipsis; color: ${ACCENT}; }
.ao-tab .ao-tx { border: 0; background: none; color: #777; padding: 0 2px; font-size: 14px; line-height: 1; }
.ao-tab .ao-tx:hover { color: ${ACCENT}; }
.ao-tab .ao-unread { width: 8px; height: 8px; }
.ao-chead { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid ${ACCENT}; }
.ao-msgs { flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; scrollbar-color: #2a2a2a transparent; }
.ao-more { align-self: center; background: none; border: 1px solid ${ACCENT}; border-radius: 12px; color: #9a9a9a; padding: 3px 10px; font-size: 12px; }
.ao-day { align-self: center; color: #666; font-size: 11px; margin: 6px 0 2px; }
.ao-msg { max-width: 78%; padding: 6px 10px; border-radius: 10px; background: #141414; color: #e8e8e8; white-space: pre-wrap; overflow-wrap: anywhere; align-self: flex-start; }
.ao-msg.ao-mine { align-self: flex-end; background: #241a05; border: 1px solid ${ACCENT}; }
.ao-seen { align-self: flex-end; color: #8a8a8a; font-size: 11px; margin: -2px 2px 0; }
.ao-typing { min-height: 18px; padding: 0 12px 4px; color: #9a9a9a; font-size: 12px; font-style: italic; }
.ao-typing:empty { min-height: 0; padding: 0; }
.ao-msg .ao-time { display: block; font-size: 10px; color: #6f6f6f; margin-top: 2px; text-align: right; }
.ao-send { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid ${ACCENT}; background: #080808; border-radius: 0 0 7px 7px; }
.ao-send textarea { flex: 1; resize: none; height: 38px; max-height: 120px; padding: 9px 10px; border-radius: 6px; border: 1px solid ${ACCENT}; background: #000; color: #fff;
  font: inherit; outline: none; }
.ao-send textarea:focus { border-color: ${ACCENT}; }
.ao-send button { padding: 0 16px; border-radius: 6px; border: 0; background: ${ACCENT}; color: #000; font-weight: 800; }
.ao-send button:disabled { opacity: .4; cursor: default; }
.ao-err { color: #ff8a8a; font-size: 12px; padding: 0 12px 8px; min-height: 0; }
.ao-status { position: absolute; left: 50%; top: 56px; transform: translateX(-50%); color: #ffcf6a; font-size: 13px; }
.ao-flash { position: absolute; left: 16px; bottom: 16px; color: ${ACCENT}; font-size: 13px; max-width: 50vw; }
.ao-hint { position: fixed; left: 10px; top: 8px; z-index: 2147482999; color: #fff; font: 600 13px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .9), 0 0 6px rgba(0, 0, 0, .6); pointer-events: none; transition: opacity .6s; }
.ao-hint.ao-gone { opacity: 0; }
.ao-toasts { position: fixed; right: 14px; bottom: 14px; z-index: 2147482998; display: flex; flex-direction: column; gap: 8px; align-items: flex-end; pointer-events: none; }
.ao-toast { display: flex; align-items: center; gap: 10px; width: 290px; padding: 9px 12px 9px 9px; border-radius: 8px; background: rgba(0, 0, 0, .92);
  border: 1px solid ${ACCENT}; box-shadow: 0 6px 24px rgba(0, 0, 0, .6); opacity: 0; transform: translateY(12px);
  transition: opacity .25s, transform .25s; pointer-events: auto; cursor: pointer; font: 400 13px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.ao-toast.ao-show { opacity: 1; transform: none; }
.ao-toast .ao-av { width: 38px; height: 38px; }
.ao-toast .ao-tn { color: ${ACCENT}; font-weight: 700; font-size: 14px; }
.ao-toast .ao-tt { color: #d8d8d8; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.ao-toast .ao-tt.ao-tt-on { color: #3ddc6b; }      /* "Is Online": green */
.ao-toast .ao-tk { color: #7a7a7a; font-size: 11px; margin-top: 2px; }
.ao-touch { position: fixed; left: 0; top: 38%; z-index: 2147482997; width: 34px; height: 44px; border-radius: 0 10px 10px 0; border: 1px solid ${ACCENT};
  border-left: 0; background: rgba(0, 0, 0, .72); color: ${ACCENT}; font-size: 16px; display: none; place-items: center; padding: 0; }
@media (pointer: coarse) { .ao-touch { display: grid; } }
@media (max-width: 760px) {
  .ao-friends { left: 8px; right: 8px; width: auto; top: 54px; bottom: 8px; }
  .ao-chat { left: 8px; right: 8px; top: 54px; bottom: 8px; width: auto; height: auto; transform: none; min-width: 0; z-index: 3; }
  .ao-keys { display: none; }
  .ao-rz { display: none; }
  .ao-friends .ao-head, .ao-chat .ao-tabs, .ao-chead { cursor: default; }
}`;

  // ---- state
  const S = {
    rpc: null, me: null, friends: [], lobby: null, actions: {}, gameName: document.title || 'Game',
    open: false, connected: false, chats: [], chat: null, conv: new Map(), typing: new Map(), typedAt: 0, sel: null, menu: null, clock: 0, prevFocus: null,
  };
  // (elsewhere: playing another Arcade game, f.game; arcade: online in the Arcade, no game open)
  const PLAYING = new Set(['in_game', 'single', 'editor', 'watching', 'elsewhere']);
  const HERE = new Set(['in_game', 'single', 'editor', 'watching', 'in_lobby', 'online']);   // (in this game)
  const ORDER = { in_game: 0, single: 1, editor: 1, watching: 1, elsewhere: 2, in_lobby: 3, online: 4, arcade: 5, offline: 6 };
  const STATUS = { online: 'In menu', in_lobby: 'In a lobby', in_game: 'Playing', single: 'Playing', editor: 'Building a map', watching: 'Watching', offline: 'Offline' };
  const statusOf = (f) => f.status || 'offline';
  const isPlaying = (f) => PLAYING.has(statusOf(f));

  // ---- small helpers
  const el = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids) if (k != null && k !== false) e.append(k);
    return e;
  };
  function ago(t) {
    if (!t) return 'Offline';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 90) return 'Last online just now';
    if (s < 3600) return `Last online ${Math.round(s / 60)} min ago`;
    if (s < 86400) return `Last online ${Math.round(s / 3600)} h ago`;
    const d = Math.round(s / 86400);
    return `Last online ${d} day${d === 1 ? '' : 's'} ago`;
  }
  function subOf(f) {
    const st = statusOf(f);
    if (st === 'offline') return ago(f.lastOnline);
    if (st === 'elsewhere') return `Playing ${f.game || 'a game'}`;
    if (st === 'arcade') return 'Online';                         // (on the Arcade, no game open)
    return f.activity || STATUS[st] || 'In menu';
  }
  // the colour of that line: blue doing something (here or in another game), green just online, grey offline
  function subCls(f) {
    const st = statusOf(f);
    if (st === 'offline') return 'ao-sub';
    if (st === 'elsewhere') return 'ao-sub ao-s-other';
    if (PLAYING.has(st)) return 'ao-sub ao-s-play';
    return st === 'arcade' ? 'ao-sub ao-s-on' : 'ao-sub ao-s-here';
  }
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dayOf = (t) => new Date(t).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
  const call = (t, args) => S.rpc ? S.rpc(t, args) : Promise.reject(new Error('Not connected'));

  // ---- DOM
  function closeButton() {
    const b = el('button', { class: 'ao-x', type: 'button', 'aria-label': 'Close the overlay', onclick: () => close() });
    b.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    return b;
  }
  let root, bar, clock, friendsPanel, list, meBox, countBox, chatPanel, statusBox, flashBox, toasts, hintEl, touchBtn, styleEl;
  function build() {
    if (root) return;
    styleEl = el('style', { id: 'ao-style' }); styleEl.textContent = CSS;
    root = el('div', { class: 'ao-root', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Overlay' });
    clock = el('div', { class: 'ao-clock' });
    bar = el('div', { class: 'ao-bar' },
      el('div', { class: 'ao-game', text: S.gameName }), clock,
      el('div', { class: 'ao-keys', text: 'Shift + Tab to close' }),
      closeButton());
    countBox = el('div', { class: 'ao-count' });
    meBox = el('div', { class: 'ao-me' });
    list = el('div', { class: 'ao-list' });
    friendsPanel = el('div', { class: 'ao-panel ao-friends' }, el('div', { class: 'ao-head' }, el('div', { class: 'ao-title', text: 'Friends' }), countBox), meBox, list);
    statusBox = el('div', { class: 'ao-status', role: 'status' });
    flashBox = el('div', { class: 'ao-flash', role: 'status' });
    root.append(bar, statusBox, friendsPanel, flashBox);
    windowize(friendsPanel, 'friends', () => [friendsPanel.querySelector('.ao-head')]);
    // a click on the darkened screen itself (pressed and let go there, not the end of a drag)
    // closes the overlay; any click closes an open menu
    let downOnBackdrop = false;
    root.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === root; if (S.menu && !S.menu.contains(e.target)) closeMenu(); });
    root.addEventListener('click', (e) => { if (e.target === root && downOnBackdrop) close(); downOnBackdrop = false; });
    window.addEventListener('resize', () => { place(friendsPanel, 'friends'); if (chatPanel) place(chatPanel, 'chat'); });
    // keys typed into the overlay stop here: never the game's
    for (const t of ['keydown', 'keyup', 'keypress']) root.addEventListener(t, (e) => e.stopPropagation());
    toasts = el('div', { class: 'ao-toasts', 'aria-live': 'polite' });
    touchBtn = el('button', { class: 'ao-touch', type: 'button', 'aria-label': 'Open the overlay (friends and messages)', text: '👥', onclick: () => toggle() });
  }
  // (the page's body can be replaced - the lobby turning into the game in place: put them back)
  function attach() {
    build();
    if (!styleEl.isConnected) document.head.appendChild(styleEl);
    for (const e of [root, toasts, touchBtn]) if (!e.isConnected && document.body) document.body.appendChild(e);
  }

  // ---- windows: the friends list and the chat move like desktop windows (drag the top strip)
  // and resize from any edge or corner; where and how big they were left is kept on this
  // device (localStorage 'ao.windows') and used every time the overlay opens, in any page and
  // after coming back to the game. On a phone-sized screen they stay full screen.
  const WKEY = 'ao.windows', BAR = 46;
  const MIN = { friends: [240, 240], chat: [300, 260] };
  let geo = {};
  try { geo = JSON.parse(localStorage.getItem(WKEY) || '{}') || {}; } catch (e) { geo = {}; }
  const saveGeo = () => { try { localStorage.setItem(WKEY, JSON.stringify(geo)); } catch (e) { /* private mode: this visit only */ } };
  const phone = () => !!(window.matchMedia && matchMedia('(max-width: 760px)').matches);
  // (put a window where it was left - kept inside the screen, whatever its size now)
  function place(panel, name) {
    const g = geo[name], st = panel.style;
    if (!g || phone()) { st.left = st.top = st.width = st.height = st.right = st.bottom = st.transform = ''; return; }
    const vw = window.innerWidth, vh = window.innerHeight;
    const w = Math.round(Math.min(Math.max(g.w, MIN[name][0]), vw)), h = Math.round(Math.min(Math.max(g.h, MIN[name][1]), vh - BAR));
    const x = Math.round(Math.min(Math.max(0, g.x), vw - w)), y = Math.round(Math.min(Math.max(BAR, g.y), vh - h));
    Object.assign(st, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`, right: 'auto', bottom: 'auto', transform: 'none' });
  }
  function front(panel) { for (const p of root.querySelectorAll('.ao-panel')) p.classList.toggle('ao-front', p === panel); }
  function windowize(panel, name, handles) {
    for (const d of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) panel.append(el('div', { class: `ao-rz ao-rz-${d}`, 'data-rz': d, 'aria-hidden': 'true' }));
    place(panel, name);
    panel.addEventListener('pointerdown', (e) => {
      front(panel);
      if (e.button !== 0 || phone()) return;
      const rz = e.target.getAttribute && e.target.getAttribute('data-rz');
      const grab = !rz && handles().some((h) => h && h.contains(e.target)) && !e.target.closest('button, textarea, input, a, .ao-tx');
      if (!rz && !grab) return;
      e.preventDefault();                          // (no text selected while dragging)
      const r = panel.getBoundingClientRect(), sx = e.clientX, sy = e.clientY, [mw, mh] = MIN[name];
      let moved = false;
      const move = (ev) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;   // (a click on a tab stays a click)
        moved = true; root.classList.add('ao-dragging');
        let x = r.left, y = r.top, w = r.width, h = r.height;
        if (rz) {
          if (rz.includes('e')) w = Math.max(mw, r.width + dx);
          if (rz.includes('s')) h = Math.max(mh, r.height + dy);
          if (rz.includes('w')) { w = Math.max(mw, r.width - dx); x = r.right - w; }
          if (rz.includes('n')) { h = Math.max(mh, r.height - dy); y = r.bottom - h; }
        } else { x += dx; y += dy; }
        geo[name] = { x, y, w, h };
        place(panel, name);
      };
      const up = () => {
        window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', up, true);
        root.classList.remove('ao-dragging');
        if (!moved) return;
        // (keep what is on screen, after keeping it inside the screen)
        const b = panel.getBoundingClientRect();
        geo[name] = { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) };
        saveGeo();
        // (the click that ends a drag does nothing: not a tab, not the darkened screen)
        const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', eat, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', eat, true), 0);
      };
      window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true); window.addEventListener('pointercancel', up, true);
    });
  }

  // ---- opening and closing
  function open() {
    attach();
    if (S.open) return;
    S.open = true;
    S.prevFocus = document.activeElement;
    try { S.prevFocus && S.prevFocus.blur && S.prevFocus.blur(); } catch (e) { /* */ }
    root.classList.add('ao-open');
    tick(); S.clock = setInterval(tick, 1000);
    render();
    if (S.chat) renderChat(true);
  }
  function close() {
    if (!S.open) return;
    S.open = false;
    closeMenu();
    root.classList.remove('ao-open');
    clearInterval(S.clock);
    try { if (S.prevFocus && S.prevFocus.isConnected && S.prevFocus.focus) S.prevFocus.focus(); } catch (e) { /* */ }
  }
  function toggle() { S.open ? close() : open(); }
  function tick() { clock.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }

  // Shift+Tab, before anything else on the page sees it; while open, no key reaches the game.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (!e.repeat) toggle();
      return;
    }
    if (!S.open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); if (S.menu) closeMenu(); else close(); return; }
    if (root.contains(e.target)) {
      // typing in the overlay: the key does its normal thing there (letters, Tab, Enter on a
      // button) but no listener of the game sees it - not even one listening early (capture),
      // e.g. the game's own "T: chat". (So the message box's Enter is handled here too.)
      e.stopImmediatePropagation();
      if (chatBits && e.target === chatBits.input && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMsg(); }
      return;
    }
    e.preventDefault(); e.stopImmediatePropagation();
  }, true);
  window.addEventListener('keypress', (e) => {
    if (!S.open) return;
    if (!root.contains(e.target)) e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  // (a key let go while it is open still reaches the game, so no key stays held down in it)

  // ---- the friends list
  function render() {
    if (!root || !S.open) return;
    statusBox.textContent = S.connected ? '' : 'Reconnecting…';
    if (S.me) meBox.replaceChildren(avatar(S.me, 'ao-av'), el('div', { class: 'ao-who' }, el('span', { class: 'ao-name', text: S.me.username }), el('span', { class: S.me.status ? subCls(S.me) : 'ao-sub ao-s-here', text: S.me.status ? subOf(S.me) : 'In menu' })));
    const fs = [...S.friends].sort((a, b) => (ORDER[statusOf(a)] - ORDER[statusOf(b)]) || a.username.localeCompare(b.username));
    const playing = fs.filter(isPlaying), online = fs.filter((f) => !isPlaying(f) && statusOf(f) !== 'offline'), offline = fs.filter((f) => statusOf(f) === 'offline');
    countBox.textContent = `${playing.length + online.length} online`;
    const rows = [];
    const group = (name, arr) => { if (!arr.length) return; rows.push(el('div', { class: 'ao-group', text: `${name} (${arr.length})` })); for (const f of arr) rows.push(row(f)); };
    group('Playing', playing); group('Online', online); group('Offline', offline);
    if (!fs.length) rows.push(el('div', { class: 'ao-empty', text: 'No other brother has played yet: they show up here once they do.' }));
    const top = list.scrollTop;
    list.replaceChildren(...rows);
    list.scrollTop = top;
  }
  function row(f) {
    const cls = statusOf(f) === 'offline' ? 'ao-offline' : 'ao-online';
    const b = el('button', { class: `ao-row ${cls}${S.sel === f.id ? ' ao-sel' : ''}`, type: 'button', 'aria-haspopup': 'menu', 'data-id': String(f.id),
      'aria-label': `${f.username}, ${subOf(f)}${f.unread ? ', unread messages' : ''}` },
      avatar(f, 'ao-av'),
      el('span', { class: 'ao-who' }, el('span', { class: 'ao-name', text: f.username }), el('span', { class: subCls(f), text: subOf(f), title: subOf(f) })),
      f.unread ? el('span', { class: 'ao-unread', title: 'Unread messages' }) : null);
    b.addEventListener('click', (e) => { e.stopPropagation(); openMenu(f, b); });
    return b;
  }

  // ---- what you can do with a friend
  function myLobby() { return S.lobby && S.me && S.lobby.members && S.lobby.members.some((m) => m.userId === S.me.id) ? S.lobby : null; }
  function openMenu(f, anchor) {
    closeMenu();
    S.sel = f.id;
    const st = statusOf(f), here = HERE.has(st), lob = myLobby(), inMine = !!lob && lob.members.some((m) => m.userId === f.id), host = !!lob && lob.hostId === S.me?.id, A = S.actions;
    const item = (text, fn) => el('button', { type: 'button', role: 'menuitem', text, onclick: (e) => { e.stopPropagation(); closeMenu(); fn(); } });
    const items = [item('Message', () => openChat(f))];
    if (A.spectate && (st === 'in_game' || (st === 'single' && f.watchable))) items.push(item('Spectate', () => act(() => A.spectate(f))));
    if (A.join && st === 'in_lobby' && !inMine) items.push(item('Join their lobby', () => act(() => A.join(f))));
    const lobbies = A.lobbies !== false;              // (a game without lobbies: actions.lobbies = false)
    if (lobbies && here && !inMine && (!lob || host)) items.push(item('Invite to your lobby', () => invite(f)));
    if (lobbies && host && inMine) items.push(item('Kick from your lobby', () => kick(f)));
    if (A.profile && !f.member) items.push(item('View profile', () => act(() => A.profile(f))));   // (f.member: in the Arcade, no account in this game)
    const notes = [];
    if (lobbies && here && !inMine && lob && !host) notes.push(el('div', { class: 'ao-note', text: 'Only your lobby’s host can invite.' }));
    if (st === 'single' && !f.watchable && A.spectate) notes.push(el('div', { class: 'ao-note', text: 'Their game can’t be watched right now.' }));
    const m = S.menu = el('div', { class: 'ao-menu', role: 'menu' }, el('div', { class: 'ao-mhead', text: f.username }), ...items, ...notes);
    root.appendChild(m);
    const r = anchor.getBoundingClientRect(), mw = 220;
    m.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, r.left - mw - 8 > 8 ? r.left - mw - 8 : r.left))}px`;
    m.style.top = `${Math.max(54, Math.min(window.innerHeight - m.offsetHeight - 8, r.top))}px`;
    render();
    m.querySelector('button')?.focus();
  }
  // (open, with that friend's options)
  function showFriend(id) {
    const g = friend(id);
    if (!g) return;
    open();
    const r = list.querySelector(`[data-id="${id}"]`);
    if (r) { r.scrollIntoView({ block: 'nearest' }); openMenu(g, r); }
  }
  function closeMenu() { if (S.menu) { S.menu.remove(); S.menu = null; } if (S.sel != null) { S.sel = null; render(); } }
  async function act(fn) { try { await fn(); } catch (e) { flash(e.message || String(e), true); } }
  async function invite(f) {
    try {
      let lob = myLobby();
      if (!lob) { const r = await call('lobby.create'); lob = S.lobby = r.lobby || null; if (!lob) throw new Error('Could not make a lobby'); }
      await call('lobby.invite', { lobbyId: lob.id, userId: f.id });
      flash(`Invited ${f.username} to your lobby.${S.actions.lobbyNote ? ' ' + S.actions.lobbyNote : ''}`);
    } catch (e) { flash(e.message, true); }
  }
  async function kick(f) {
    const lob = myLobby();
    if (!lob || !confirm(`Kick ${f.username} from your lobby?`)) return;
    try { await call('lobby.kick', { lobbyId: lob.id, userId: f.id }); flash(`${f.username} was removed from your lobby.`); } catch (e) { flash(e.message, true); }
  }
  let flashTimer = 0;
  function flash(text, bad = false) {
    attach();
    flashBox.textContent = text; flashBox.style.color = bad ? '#ff8a8a' : ACCENT;
    clearTimeout(flashTimer); flashTimer = setTimeout(() => { flashBox.textContent = ''; }, 5000);
    if (!S.open) toast({ name: bad ? 'Couldn’t do that' : S.gameName, text });
  }

  // ---- direct messages
  function conv(id) {
    let c = S.conv.get(id);
    if (!c) { c = { msgs: [], loaded: false, more: false, loading: null, draft: '' }; S.conv.set(id, c); }
    return c;
  }
  function friend(id) { return S.friends.find((f) => f.id === id) || null; }
  function openChat(f) {
    if (!S.chats.includes(f.id)) S.chats.push(f.id);
    S.chat = f.id;
    open();
    renderChat(true);
    if (chatPanel) front(chatPanel);                 // (the chat comes to the front, over the friends list)
    load(f.id);
    markRead(f.id);
  }
  function closeChat(id) {
    S.chats = S.chats.filter((x) => x !== id);
    if (S.chat === id) S.chat = S.chats[S.chats.length - 1] ?? null;
    renderChat(true);
  }
  async function load(id, older = false) {
    const c = conv(id);
    if (c.loading || (c.loaded && !older)) return;
    const before = older && c.msgs.length ? c.msgs[0].id : undefined;
    c.loading = call('dm.history', { userId: id, before }).then((r) => {
      const have = new Set(c.msgs.map((m) => m.id));
      c.msgs = [...(r.messages || []).filter((m) => !have.has(m.id)), ...c.msgs].sort((a, b) => a.id - b.id);
      c.more = !!r.more; c.loaded = true;
      if (r.seen && (!c.seen || r.seen.id >= c.seen.id)) c.seen = r.seen;
      if (S.chat === id) renderChat(!older);
    }).catch((e) => { if (S.chat === id) chatErr(e.message); }).finally(() => { c.loading = null; });
  }
  function markRead(id) {
    const f = friend(id);
    if (f && f.unread) { f.unread = 0; render(); renderTabs(); }
    call('dm.read', { userId: id }).catch(() => {});
  }
  let chatBits = null;
  function renderChat(scroll) {
    if (!root) return;
    if (S.chat == null) { if (chatPanel) chatPanel.remove(); chatPanel = null; chatBits = null; return; }
    if (!chatPanel) {
      const msgs = el('div', { class: 'ao-msgs', role: 'log', 'aria-live': 'polite' });
      const input = el('textarea', { rows: '1', maxlength: '1000', placeholder: 'Message…', 'aria-label': 'Message' });
      const send = el('button', { type: 'button', text: 'Send' });
      const err = el('div', { class: 'ao-err', role: 'alert' });
      const tabs = el('div', { class: 'ao-tabs', role: 'tablist' });
      const head = el('div', { class: 'ao-chead' });
      const typing = el('div', { class: 'ao-typing', 'aria-live': 'polite' });
      chatPanel = el('div', { class: 'ao-panel ao-chat' }, tabs, head, msgs, typing, err, el('div', { class: 'ao-send' }, input, send));
      chatBits = { msgs, input, send, err, tabs, head, typing };
      const go = () => sendMsg();
      send.addEventListener('click', go);
      input.addEventListener('input', () => { conv(S.chat).draft = input.value; input.style.height = '38px'; input.style.height = `${Math.min(120, input.scrollHeight + 2)}px`; send.disabled = !input.value.trim();
        // ("You are typing", to them: at most every 3 s while there is text)
        if (input.value.trim() && Date.now() - S.typedAt > 3000) { S.typedAt = Date.now(); S.typingTo = S.chat; call('dm.typing', { userId: S.chat }).catch(() => {}); }
        // ("stopped typing": the box emptied, or 5 s without a key)
        clearTimeout(S.typingIdle);
        if (S.typingTo != null) {
          const stop = () => { if (S.typingTo == null) return; call('dm.typing', { userId: S.typingTo, stop: true }).catch(() => {}); S.typingTo = null; S.typedAt = 0; };
          if (!input.value.trim()) stop(); else S.typingIdle = setTimeout(stop, 5000);
        }
      });
      root.appendChild(chatPanel);
      windowize(chatPanel, 'chat', () => [chatBits.tabs, chatBits.head]);
    }
    renderTabs();
    const f = friend(S.chat) || { id: S.chat, username: '…' };
    chatBits.head.className = `ao-chead ${statusOf(f) === 'offline' ? 'ao-offline' : 'ao-online'}`;
    chatBits.head.replaceChildren(avatar(f, 'ao-av'),
      el('div', { class: 'ao-who' }, el('span', { class: 'ao-name', text: f.username }), el('span', { class: subCls(f), text: subOf(f) })));
    const c = conv(S.chat), b = chatBits;
    const out = [];
    if (c.more) out.push(el('button', { class: 'ao-more', type: 'button', text: 'Earlier messages', onclick: () => load(S.chat, true) }));
    if (!c.loaded) out.push(el('div', { class: 'ao-day', text: 'Loading…' }));
    else if (!c.msgs.length) out.push(el('div', { class: 'ao-day', text: `Say hi to ${f.username}!` }));
    let day = '';
    // (read receipt: under the last of your messages they have read)
    const seenMsg = c.seen ? [...c.msgs].reverse().find((m) => m.from === S.me?.id && m.id <= c.seen.id) : null;
    for (const m of c.msgs) {
      const d = dayOf(m.at);
      if (d !== day) { day = d; out.push(el('div', { class: 'ao-day', text: d })); }
      // (m.via: sent from another Arcade game - "11:09 PM · from Fate")
      out.push(el('div', { class: `ao-msg${m.from === S.me?.id ? ' ao-mine' : ''}` }, m.text, el('span', { class: 'ao-time', text: m.via ? `${hhmm(m.at)} · from ${m.via}` : hhmm(m.at) })));
      if (m === seenMsg) out.push(el('div', { class: 'ao-seen', text: `Seen ${hhmm(c.seen.at)}` }));
    }
    renderTyping();
    const atEnd = b.msgs.scrollHeight - b.msgs.scrollTop - b.msgs.clientHeight < 40;
    b.msgs.replaceChildren(...out);
    if (scroll || atEnd) b.msgs.scrollTop = b.msgs.scrollHeight;
    if (b.input.dataset.for !== String(S.chat)) { b.input.dataset.for = String(S.chat); b.input.value = c.draft; b.err.textContent = ''; }
    b.send.disabled = !b.input.value.trim();
    if (S.open && document.activeElement !== b.input && !S.menu) b.input.focus({ preventScroll: true });
  }
  // "Ann is typing…" under the conversation, while they are (6 s after their last keystroke)
  let typingTimer = 0;
  function renderTyping() {
    if (!chatBits) return;
    const until = S.typing.get(S.chat) || 0, f = friend(S.chat);
    chatBits.typing.textContent = until > Date.now() && f ? `${f.username} is typing…` : '';
    clearTimeout(typingTimer);
    if (until > Date.now()) typingTimer = setTimeout(renderTyping, until - Date.now() + 50);
  }
  function renderTabs() {
    if (!chatBits) return;
    chatBits.tabs.replaceChildren(...S.chats.map((id) => {
      const f = friend(id) || { username: '…' };
      const t = el('div', { class: `ao-tab${id === S.chat ? ' ao-on' : ''}${statusOf(f) === 'offline' ? ' ao-offline' : ''}`, role: 'tab', 'aria-selected': id === S.chat ? 'true' : 'false' },
        el('span', { class: 'ao-tname', text: f.username }), f.unread ? el('span', { class: 'ao-unread', title: 'Unread messages' }) : null,
        el('button', { class: 'ao-tx', type: 'button', 'aria-label': `Close the chat with ${f.username}`, text: '×', onclick: (e) => { e.stopPropagation(); closeChat(id); } }));
      t.addEventListener('click', () => { S.chat = id; renderChat(true); load(id); markRead(id); });
      return t;
    }));
  }
  function chatErr(text) { if (chatBits) chatBits.err.textContent = text || ''; }
  async function sendMsg() {
    const b = chatBits, id = S.chat;
    if (!b || id == null) return;
    const text = b.input.value.trim();
    if (!text) return;
    b.send.disabled = true; chatErr('');
    try {
      const r = await call('dm.send', { userId: id, text });
      addMsg(r.msg);
      b.input.value = ''; conv(id).draft = ''; b.input.style.height = '38px';
      S.typingTo = null; S.typedAt = 0; clearTimeout(S.typingIdle);   // (the message itself ends their "typing")
      renderChat(true);
    } catch (e) { chatErr(e.message); b.send.disabled = false; }
  }
  function addMsg(m) {
    if (!m || !S.me) return;
    const other = m.from === S.me.id ? m.to : m.from, c = conv(other);
    if (!c.msgs.some((x) => x.id === m.id)) c.msgs.push(m);
    c.msgs.sort((a, b) => a.id - b.id);
    return other;
  }

  // ---- cards in the bottom right: a friend starting to play, a message
  function toast({ name, text, sub, onclick, avatarOf, online }) {
    attach();
    const card = el('div', { class: 'ao-toast', role: 'status' },
      avatarOf ? avatar(avatarOf, 'ao-av') : null,
      el('div', { class: 'ao-who' }, el('div', { class: 'ao-tn', text: name }), text ? el('div', { class: online ? 'ao-tt ao-tt-on' : 'ao-tt', text }) : null, sub ? el('div', { class: 'ao-tk', text: sub }) : null));
    card.addEventListener('click', () => { card.remove(); if (onclick) onclick(); });
    toasts.appendChild(card);
    while (toasts.children.length > 4) toasts.firstChild.remove();
    requestAnimationFrame(() => card.classList.add('ao-show'));
    setTimeout(() => { card.classList.remove('ao-show'); setTimeout(() => card.remove(), 300); }, 6000);
  }
  // A person's picture - always the Brothers Arcade's, never the game's own: their Arcade photo
  // (friend.photo: the server serves it from the game's own site), else their Arcade emoji,
  // else the first letter of their name.
  function avatar(who, cls) {
    const p = typeof who === 'string' ? (S.friends.find((f) => f.username === who) || (S.me && S.me.username === who ? S.me : { username: who })) : (who || {});
    const name = p.username || '?';
    const box = el('span', { class: cls, 'aria-hidden': 'true', text: name.slice(0, 1).toUpperCase() });
    box.style.background = '#2a2a2a'; box.style.color = '#fff';
    const letter = () => { box.classList.remove('ao-emoji'); box.textContent = name.slice(0, 1).toUpperCase(); };
    // (always the Brothers Arcade picture: their photo, else their Arcade emoji, else the letter)
    const fallback = () => { if (p.emoji) { box.textContent = p.emoji; box.classList.add('ao-emoji'); } };
    if (p.photo) {
      const img = new Image(); img.alt = '';
      img.onload = () => { box.textContent = ''; box.classList.remove('ao-emoji'); box.style.background = '#000'; box.append(img); };
      img.onerror = () => { letter(); fallback(); };
      img.src = p.photo;
    } else fallback();
    return box;
  }

  // ---- the hint when the game starts: 7 seconds, small white text, no background
  function hint() {
    if (!document.body) return;
    if (hintEl) hintEl.remove();
    const touch = window.matchMedia && matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
    hintEl = el('div', { class: 'ao-hint', text: touch ? 'Tap 👥 for Overlay' : '‘Shift + Tab’ for Overlay' });
    attach();
    document.body.appendChild(hintEl);
    const mine = hintEl;
    setTimeout(() => mine.classList.add('ao-gone'), 6400);
    setTimeout(() => mine.remove(), 7000);
  }

  // ---- the page's connection
  function connect({ rpc, me, friends, lobby, actions, gameName } = {}) {
    attach();
    S.rpc = rpc || S.rpc; S.me = me || S.me; S.connected = true;
    if (Array.isArray(friends)) S.friends = friends.map((f) => ({ ...f }));
    if (lobby !== undefined) S.lobby = lobby;
    if (actions) S.actions = actions;
    if (gameName && gameName !== S.gameName) { S.gameName = gameName; if (bar) bar.querySelector('.ao-game').textContent = gameName; }
    // (conversations already open: anything new since)
    for (const id of S.chats) { const c = conv(id); c.loaded = false; load(id); }
    render(); renderTabs();
  }
  function disconnected() { S.connected = false; render(); }
  function push(m) {
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'push.friends': if (Array.isArray(m.friends)) { S.friends = m.friends.map((f) => ({ ...f })); render(); renderTabs(); } break;
      case 'push.presence': {
        if (S.me && m.userId === S.me.id) { S.me.status = m.status; S.me.activity = m.activity; render(); break; }   // (you)
        const f = friend(m.userId);
        if (f) {
          Object.assign(f, { status: m.status, activity: m.activity, game: m.game, watchable: m.watchable, results: m.results });
          if (m.lastOnline !== undefined) f.lastOnline = m.lastOnline;
          if (m.username) f.username = m.username;
        }
        // a friend started playing (the server says so once per session: it is the Arcade's "Playing")
        if (m.came && (m.username || f)) {
          const name = m.username || f.username;
          toast({ name, text: 'Is Online', online: true, avatarOf: f || name, onclick: () => showFriend(m.userId) });
        }
        render(); if (S.chat === m.userId) renderChat(false);
        break;
      }
      case 'push.friendRenamed': { const f = friend(m.userId); if (f) { f.username = m.username; render(); renderTabs(); } break; }
      case 'push.me': if (m.user && S.me) { S.me = { ...S.me, ...m.user }; render(); } break;
      case 'push.lobby': S.lobby = m.lobby || null; render(); break;
      case 'push.kicked': case 'push.lobbyClosed': if (!S.lobby || S.lobby.id === m.lobbyId) S.lobby = null; render(); break;
      case 'push.dm': {
        const other = addMsg(m.msg);
        if (other == null) break;
        if (m.msg.from === other) S.typing.delete(other);            // (their message is here: no longer typing)
        const mine = m.msg.from === S.me?.id;
        const seen = S.open && S.chat === other && document.visibilityState === 'visible';
        if (!mine) {
          if (seen) markRead(other);
          else {
            const f = friend(other); if (f) f.unread = (f.unread || 0) + 1;
            const name = m.from?.username || f?.username || 'A friend';
            if (!S.open) toast({ name, text: m.msg.text, sub: 'Shift + Tab to reply', avatarOf: f || name, onclick: () => { const g = friend(other); if (g) openChat(g); } });
          }
        }
        render(); if (S.chat === other) renderChat(false); else renderTabs();
        break;
      }
      case 'push.dmTyping': {
        if (m.stop) S.typing.delete(m.userId); else S.typing.set(m.userId, Date.now() + 6000);
        if (S.chat === m.userId) renderTyping();
        break;
      }
      case 'push.dmSeen': {
        const c = conv(m.userId);
        if (!c.seen || m.id >= c.seen.id) c.seen = { id: m.id, at: m.at };
        if (S.chat === m.userId) renderChat(false);
        break;
      }
      case 'push.dmRead': { const f = friend(m.userId); if (f) { f.unread = 0; render(); renderTabs(); } break; }
      default: break;
    }
  }

  // (tests: a friend's action by name, as from their menu)
  const _act = (name, what) => { const f = S.friends.find((x) => x.username === name); if (!f || !S.actions[what]) throw new Error(`no ${what} for ${name}`); return S.actions[what](f); };
  window.ArcadeOverlay = { connect, push, disconnected, hint, open, close, toggle, isOpen: () => S.open, toast, _state: S, _act };
  if (document.body) attach(); else document.addEventListener('DOMContentLoaded', attach, { once: true });
})();
