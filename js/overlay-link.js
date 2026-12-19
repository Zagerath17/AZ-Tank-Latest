// ================================================================
// overlay-link.js — the Brothers Arcade overlay (js/overlay.js), wired
// to Tank Brawl.
//
// The overlay is shared by every Arcade game and expects a game server
// it talks to with requests (rpc) and pushed messages. Tank Brawl has
// no always-on server — it has Firebase and two Netlify functions — so
// this file plays that part in the page:
//
//   Friends   EVERY Brothers Arcade member, minus you: those who have
//             played Tank Brawl (the roster, names/~members — their
//             profile is watched live) and those who haven't (from the
//             Arcade's member list; member: true, only "Message").
//   Status    this game's own lines — "In menu", "In a Custom lobby",
//             "Playing Custom +2", "Playing Local" — ONLY for someone who
//             is in Tank Brawl right now: their status is backed by a
//             heartbeat from the last 3 minutes, and they haven't tabbed
//             away into another Arcade game. Anyone else shows what the
//             Arcade says: "Playing <game>" in blue, "Online" in green,
//             else "Last online …". The member list comes through
//             /arcade-presence (netlify/functions/arcade-social.mjs) at
//             start and every 20 s while the overlay is open.
//   Is Online the card when a friend opens the game, once — not when
//             they only reload (they must have been gone 12 s or more).
//   Messages  the ARCADE's: one conversation per pair, the same in its
//             Chat tab and in every Arcade game (each shows just its
//             time). A message to someone who is online (here, in
//             another game, or on the Arcade) asks for no phone
//             notification — only offline players get one. Requests go through /arcade-messages,
//             which acts only for the signed-in player. New messages,
//             read receipts and "is typing" reach the page through the
//             database, where the function relays them (its own sends,
//             and the Arcade's events from other games):
//               dms/ax~{a}~{b}: { last, read: {key: {id, at}}, typing: {key: time} }
//               dmlog/ax~{a}~{b}/{id, 15 digits}: { id, from, to, text, at, via? }
//             Unread dots come from the Arcade. Tank Brawl's own messages
//             from before (v9.5) are handed to the Arcade once.
//   Lobbies   Invite (host only) is a MESSAGE from the host, exactly
//             "<host> invited you to play Tank Brawl" — the overlay shows
//             it as a card with a blue Play button (joins the lobby). It
//             can go to anyone, also someone offline or in another game:
//             it waits in their messages. Kick removes them (between
//             rounds) and keeps them out; "Join their lobby" walks you
//             into theirs. There is no Spectate in this game.
// ================================================================

import { getAccount, arcadeKeyOf, ROSTER } from "./social.js";
import {
  ensureFirebase, serverNow, lobbyView, lobbyInfo, createLobby,
  joinFriendLobby, kickFromLobby, MAX_PLAYERS,
} from "./online.js";

const GAME_NAME = "Tank Brawl";
const OWN_GAME = /^tank\s*brawls?$/i;
const ARCADE_URL = "https://brothers-arcade.netlify.app";
const OLD_INDEX = "names/~arcade";     // (v9.3's name index: early sign-ins)
const CAME_AFTER_MS = 12000;           // gone at least this long → "Is Online"
const MEMBERS_EVERY_MS = 20000;        // the Arcade's member list, while open
const TYPING_FRESH_MS = 6000;
// A status is believed only while its heartbeat (lastSeen, every minute
// while the game is open) is this fresh: a game that closed without
// saying so must not keep showing "In menu".
const FRESH_MS = 3 * 60000;
const RECHECK_MS = 15000;

// What a profile's status means here: [overlay status, default line].
const HERE = {
  online: ["online", "In menu"],
  lobby: ["in_lobby", "In a Custom lobby"],
  round: ["in_game", "Playing Custom"],
  local: ["single", "Playing Local"],
};
const inGame = (p) => !!HERE[p?.status] && serverNow() - (Number(p.lastSeen) || 0) < FRESH_MS;

let me = null;            // my account key while linked
let f = null;             // the Firebase bundle
let unsubs = [];
let gen = 0;              // bumped on every start/stop: stale callbacks bail
const friends = new Map(); // key → see watchFriend
let rosterKeys = new Set();
let memberKeys = new Set();
let selfShown = { status: "online", activity: "In menu" };
let lobbyNow = null;
let lobbySig = "null";
let membersAt = 0;
let wasOpen = false;
let timer = 0;
let hinted = false;
let friendsPushTimer = 0;
const sendTimes = [];      // (messages: at most 6 in 10 s, as the Arcade allows)

const O = () => window.ArcadeOverlay ?? null;
function push(m) { try { O()?.push(m); } catch (e) { /* cosmetic */ } }

const pairOf = (a, b) => (a < b ? `ax~${a}~${b}` : `ax~${b}~${a}`);
const pad = (id) => String(id).padStart(15, "0");

// The Arcade's picture as something an <img> can load: a whole data:
// image, a full address, or an address on the Arcade's own site.
function photoUrl(p) {
  if (typeof p !== "string" || !(p = p.trim())) return undefined;
  if (/^data:image\//i.test(p)) return p;
  try {
    const u = new URL(p, `${ARCADE_URL}/`);
    return /^https?:$/.test(u.protocol) ? u.href : undefined;
  } catch (e) { return undefined; }
}

// What the Arcade says someone is doing outside this game.
function arcadeShown(m) {
  if (!m?.online) return { status: "offline" };
  return m.game && !OWN_GAME.test(m.game) ? { status: "elsewhere", game: m.game } : { status: "arcade" };
}

// This game's own line only for someone in it right now; a tab left in
// the background while they play another Arcade game counts as that game.
function shownOf(fr, prof = fr?.prof) {
  const elsewhere = fr?.member?.online && fr.member.game && !OWN_GAME.test(fr.member.game);
  if (inGame(prof) && !(prof.away && elsewhere)) {
    const h = HERE[prof.status];
    return { status: h[0], activity: prof.activity || h[1] };
  }
  return arcadeShown(fr?.member);
}

// (names cleaned the same way as the account's own name, social.js: an
// invite is recognised by "<sender's name> invited you to play …", so the
// name in it and the one the overlay shows must be the same)
function clean(name) {
  const s = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return Array.from(s).slice(0, 32).join("") || "Player";
}
const nameOf = (fr) => clean(fr?.member?.name ?? fr?.prof?.name);
// Online anywhere: in Tank Brawl now, or online in the Arcade (there or in
// any game). Messages to them ask for no phone notification.
const onlineNow = (fr) => inGame(fr?.prof) || !!fr?.member?.online;
const memberIdOf = (fr) => (fr?.memberId ?? fr?.prof?.arcadeId ?? fr?.member?.id ?? null);
const listed = (fr) => !!(fr?.prof || fr?.member);

function friendObj(key) {
  const fr = friends.get(key);
  const p = fr?.prof;
  const sh = shownOf(fr);
  if (fr) fr.sig = JSON.stringify(sh);
  return {
    id: key,
    username: nameOf(fr),
    ...(p ? {} : { member: true }),     // (in the Arcade, never opened Tank Brawl)
    photo: photoUrl(fr?.member?.photo ?? p?.photo),
    emoji: fr?.member?.emoji || p?.emoji || undefined,
    ...sh,
    lastOnline: sh.status === "offline" ? (p?.lastSeen ?? null) : undefined,
    unread: fr?.unread ? 1 : undefined,
  };
}

function list() {
  return [...friends.entries()].filter(([, fr]) => listed(fr)).map(([k]) => friendObj(k));
}

function meObj() {
  const a = getAccount();
  return {
    id: me,
    username: clean(a?.name),
    photo: photoUrl(a?.photo),
    emoji: a?.emoji || undefined,
    status: selfShown.status,
    activity: selfShown.activity,
  };
}

function pushFriendsSoon() {
  clearTimeout(friendsPushTimer);
  friendsPushTimer = setTimeout(() => push({ t: "push.friends", friends: list() }), 80);
}

/* ---------- the game's server functions ---------- */

async function post(route, body) {
  const a = getAccount();
  if (!a?.session) throw new Error("Open Tank Brawl from the Brothers Arcade again");
  let r;
  try {
    r = await fetch(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: a.session, ...body }),
    });
  } catch (e) { throw new Error("The Brothers Arcade could not be reached — try again"); }
  let data = null;
  try { data = await r.json(); } catch (e) { /* no body */ }
  if (!r.ok) throw new Error(data?.error || "The Brothers Arcade could not be reached — try again");
  return data ?? {};
}
const messages = (op, args = {}) => post("/arcade-messages", { op, ...args });

/* ---------- requests from the overlay ---------- */

function brother(id) {
  const fr = friends.get(String(id));
  if (!listed(fr)) throw new Error("They are not in the Brothers Arcade");
  return fr;
}
function memberOf(id) {
  const m = memberIdOf(brother(id));
  if (!m) throw new Error("They are not in the Brothers Arcade");
  return m;
}

async function rpc(t, args = {}) {
  if (!me || !f) throw new Error("Not connected");
  switch (t) {
    case "dm.send": {
      const fr = brother(args.userId);
      const to = memberOf(args.userId);
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) throw new Error("Say something first");
      const now = Date.now();
      while (sendTimes.length && now - sendTimes[0] > 10000) sendTimes.shift();
      if (sendTimes.length >= 6) throw new Error("Slow down a little");
      sendTimes.push(now);
      const r = await messages("send", { to, text, online: onlineNow(fr) });
      if (r.msg?.id != null) fr.lastId = Math.max(fr.lastId ?? 0, r.msg.id);   // (this page has it already)
      return { msg: r.msg };
    }
    case "dm.history": {
      const w = memberOf(args.userId);
      const r = await messages("history", { with: w, ...(Number.isInteger(args.before) ? { before: args.before } : {}) });
      return { messages: r.messages ?? [], more: !!r.more, seen: r.seen ?? null };
    }
    case "dm.read": {
      const fr = brother(args.userId);
      fr.unread = false;
      await messages("read", { with: memberOf(args.userId) });
      return {};
    }
    case "dm.typing": {
      messages("typing", { to: memberOf(args.userId), stop: !!args.stop }).catch(() => {});
      return {};
    }
    case "lobby.create": {
      if (lobbyInfo()) return { lobby: lobbyView() ?? fallbackLobby() };
      if (document.getElementById("screen-game")?.classList.contains("is-active")) {
        throw new Error("Finish your local game first.");
      }
      await createLobby();
      return { lobby: lobbyView() ?? fallbackLobby() };
    }
    case "lobby.invite": {
      const info = lobbyInfo();
      if (!info || String(args.lobbyId) !== String(info.code)) throw new Error("You're not in that lobby any more.");
      if (!info.isHost) throw new Error("Only your lobby’s host can invite.");
      if (info.players >= MAX_PLAYERS) throw new Error(`Your lobby is full — ${MAX_PLAYERS} tanks max.`);
      const fr = brother(args.userId);
      const to = memberOf(args.userId);
      if (lobbyNow?.members?.some((m) => String(m.userId) === String(args.userId))) throw new Error(`${nameOf(fr)} is already in your lobby.`);
      if (fr.prof?.dnd) throw new Error(`${nameOf(fr)} has Do Not Disturb on.`);
      // The invite is a message from me (the function writes the exact
      // text): anyone can get it — here, in another game, or offline.
      const now = Date.now();
      while (sendTimes.length && now - sendTimes[0] > 10000) sendTimes.shift();
      if (sendTimes.length >= 6) throw new Error("Slow down a little");
      sendTimes.push(now);
      const r = await messages("invite", { to, online: onlineNow(fr) });
      if (r.msg?.id != null) fr.lastId = Math.max(fr.lastId ?? 0, r.msg.id);
      return { msg: r.msg };
    }
    case "lobby.kick": {
      const info = lobbyInfo();
      if (!info || String(args.lobbyId) !== String(info.code)) throw new Error("You're not in that lobby any more.");
      await kickFromLobby(String(args.userId));
      return {};
    }
    default:
      throw new Error("Not available in this game");
  }
}

// (right after making a lobby, before its first snapshot)
function fallbackLobby() {
  const info = lobbyInfo();
  if (!info) return null;
  return { id: info.code, hostId: me, members: [{ userId: me, username: getAccount()?.name ?? "Player" }] };
}

/* ---------- watching the brothers ---------- */

// Each brother: their Tank Brawl profile (if they've played), and the
// relay of the conversation with them (new messages, receipts, typing).
function watchFriend(key, myGen) {
  if (friends.has(key)) return friends.get(key);
  const fr = {
    prof: null, member: null, memberId: null, wasIn: false, offSince: 0,
    meta: null, metaReady: false, lastId: 0, readMine: 0, readTheirs: 0, typingAt: 0, unread: false,
    unsubs: [],
  };
  friends.set(key, fr);

  fr.unsubs.push(f.onValue(f.ref(f.db, `users/${key}`), (snap) => {
    if (myGen !== gen || friends.get(key) !== fr) return;
    const p = snap.val();
    const before = fr.prof;
    fr.prof = p && typeof p === "object" && p.name ? p : null;
    if (!fr.prof) { if (before) pushFriendsSoon(); return; }
    if (fr.prof.arcadeId) fr.memberId = String(fr.prof.arcadeId);
    const isIn = inGame(fr.prof);
    if (!before) {
      // First sight: nothing "came online" — note how long they've been gone.
      fr.wasIn = isIn;
      fr.offSince = isIn ? 0 : (Number(fr.prof.lastSeen) || 0);
      pushFriendsSoon();
      return;
    }
    let came;
    if (!fr.wasIn && isIn && Date.now() - fr.offSince >= CAME_AFTER_MS) came = true;
    if (fr.wasIn && !isIn) fr.offSince = Date.now();
    fr.wasIn = isIn;
    if (before.name !== fr.prof.name || before.photo !== fr.prof.photo || before.emoji !== fr.prof.emoji) pushFriendsSoon();
    pushShown(key, fr, came);
  }));

  const pair = pairOf(me, key);
  fr.unsubs.push(f.onValue(f.ref(f.db, `dms/${pair}`), (snap) => {
    if (myGen !== gen || friends.get(key) !== fr) return;
    const m = snap.val() ?? {};
    const last = m.last && Number.isFinite(m.last.id) ? m.last : null;
    const read = m.read ?? {};
    const typing = m.typing ?? {};
    fr.meta = { last, read, typing };
    if (!fr.metaReady) {
      fr.metaReady = true;
      fr.lastId = Math.max(fr.lastId, last?.id ?? 0);
      fr.readMine = read[me]?.id ?? 0;
      fr.readTheirs = read[key]?.id ?? 0;
      fr.typingAt = typing[key] ?? 0;
      return;
    }
    // New messages (fetched from the relay, so none is missed if several came at once).
    if (last && last.id > fr.lastId) {
      const after = fr.lastId;
      fr.lastId = last.id;
      fetchNew(key, after, myGen);
    }
    // Read receipts: theirs ("Seen"), and mine from another page or game.
    const rt = read[key];
    if (rt && rt.id > fr.readTheirs) {
      fr.readTheirs = rt.id;
      push({ t: "push.dmSeen", userId: key, id: rt.id, at: rt.at });
    }
    const rm = read[me];
    if (rm && rm.id > fr.readMine) {
      fr.readMine = rm.id;
      if (fr.unread && (!last || last.id <= rm.id)) {
        fr.unread = false;
        push({ t: "push.dmRead", userId: key });
      }
    }
    // "… is typing"
    const ty = typing[key] ?? 0;
    if (ty !== fr.typingAt) {
      fr.typingAt = ty;
      if (ty && serverNow() - ty < TYPING_FRESH_MS) push({ t: "push.dmTyping", userId: key });
      else if (!ty) push({ t: "push.dmTyping", userId: key, stop: true });
    }
  }));
  return fr;
}

async function fetchNew(key, afterId, myGen) {
  try {
    const ref = f.ref(f.db, `dmlog/${pairOf(me, key)}`);
    const q = f.query(ref, f.orderByKey(), f.startAfter(pad(afterId)), f.limitToLast(50));
    const rows = Object.values((await f.get(q)).val() ?? {})
      .map((m) => ({ id: Number(m?.id), from: m?.from, to: m?.to, text: String(m?.text ?? ""), at: m?.at ?? 0, ...(m?.via ? { via: m.via } : {}) }))
      .filter((m) => Number.isFinite(m.id) && m.id > afterId)
      .sort((a, b) => a.id - b.id);
    if (myGen !== gen) return;
    const fr = friends.get(key);
    for (const msg of rows) {
      if (msg.from === key && fr) fr.unread = true;
      push({ t: "push.dm", msg, from: { id: msg.from, username: msg.from === key ? nameOf(fr) : (getAccount()?.name ?? "") } });
    }
  } catch (e) { /* the next message brings them */ }
}

// What a friend is shown changed (or they came online): tell the overlay.
function pushShown(key, fr, came) {
  const sh = shownOf(fr);
  const sig = JSON.stringify(sh);
  const lastOnline = sh.status === "offline" ? (fr.prof?.lastSeen ?? null) : undefined;
  if (!came && sig === fr.sig && (sh.status !== "offline" || lastOnline === fr.lastOnlineShown)) return;
  fr.sig = sig;
  fr.lastOnlineShown = lastOnline;
  push({ t: "push.presence", userId: key, username: nameOf(fr), ...sh, lastOnline, came });
}

function unwatchFriend(key) {
  const fr = friends.get(key);
  if (!fr) return;
  for (const un of fr.unsubs) { try { un(); } catch (e) { /* gone */ } }
  friends.delete(key);
}

// Who's a friend: the roster ∪ the Arcade's member list, minus me.
function syncFriends(myGen) {
  const want = new Set([...rosterKeys, ...memberKeys]);
  want.delete(me);
  for (const k of want) if (k.startsWith("arc_")) watchFriend(k, myGen);
  for (const k of [...friends.keys()]) if (!want.has(k)) unwatchFriend(k);
  pushFriendsSoon();
}

/* ---------- the Arcade: every member, and what they're doing ---------- */

async function pollMembers() {
  if (!me) return;
  membersAt = Date.now();
  const myGen = gen;
  let list;
  try { list = (await post("/arcade-presence", {}))?.members; } catch (e) { return; }
  if (myGen !== gen || !Array.isArray(list)) return;
  let listChanged = false;
  const keys = new Set();
  for (const m of list) {
    if (!m?.id) continue;
    const key = m.key || arcadeKeyOf(m.id);
    if (key === me) continue;
    keys.add(key);
    const fr = friends.get(key) ?? watchFriend(key, myGen);
    const was = fr.member;
    fr.member = m;
    fr.memberId = String(m.id);
    if (!was) { listChanged = true; continue; }
    if (was.name !== m.name || was.photo !== m.photo || was.emoji !== m.emoji) { listChanged = true; continue; }
    if (was.online !== m.online || was.game !== m.game) pushShown(key, fr);
  }
  // (an empty answer — the Arcade unreachable — changes nobody)
  if (keys.size) {
    for (const k of memberKeys) if (!keys.has(k)) { listChanged = true; const fr = friends.get(k); if (fr) fr.member = null; }
    memberKeys = keys;
  }
  if (listChanged) syncFriends(myGen);
}

async function loadUnread(myGen) {
  try {
    const r = await messages("unread");
    if (myGen !== gen) return;
    const u = r.unread ?? {};
    for (const [k, fr] of friends) fr.unread = Number(u[k]) > 0;
    pushFriendsSoon();
  } catch (e) { /* the dots come with the next message */ }
}

let recheckAt = 0;
function tick() {
  // A status goes stale with no event to say so: look again now and then.
  if (Date.now() - recheckAt > RECHECK_MS) {
    recheckAt = Date.now();
    for (const [k, fr] of friends) {
      if (!fr.prof || fr.sig === undefined) continue;
      if (fr.wasIn && !inGame(fr.prof)) { fr.wasIn = false; fr.offSince = Date.now(); }
      if (JSON.stringify(shownOf(fr)) !== fr.sig) pushShown(k, fr);
    }
  }
  const open = !!O()?.isOpen?.();
  if (open && (!wasOpen ? Date.now() - membersAt > 5000 : Date.now() - membersAt > MEMBERS_EVERY_MS)) pollMembers();
  wasOpen = open;
}

/* ---------- the page's side ---------- */

function connectOverlay() {
  if (!O() || !me) return;
  // Esc in the pinned chat: the keyboard goes back to the game (its keys
  // are read on window, so nothing focused is what it wants).
  O().focusGame = () => { try { document.activeElement?.blur?.(); } catch (e) { /* fine */ } };
  O().connect({
    rpc,
    me: meObj(),
    friends: list(),
    lobby: lobbyNow,
    gameName: GAME_NAME,
    actions: {
      // (also the Play button on an invite: the host who sent it)
      join: async (friend) => {
        const p = friends.get(String(friend.id))?.prof;
        if (!p?.lobby || !inGame(p)) throw new Error("That lobby is closed.");
        await joinFriendLobby(p.lobby);
        O()?.close();
      },
      lobbies: true,
    },
  });
}

// Signed in (or the account changed): link the overlay to this account.
export async function start(account) {
  if (!account?.key) return;
  if (me === account.key) { push({ t: "push.me", user: meObj() }); return; }
  stop();
  me = account.key;
  const myGen = gen;
  try { f = await ensureFirebase(); } catch (e) { return; }
  if (myGen !== gen) return;

  // The roster: every brother who has played (and v9.3's early sign-ins).
  let oldKeys = [];
  f.get(f.ref(f.db, OLD_INDEX)).then((s) => {
    for (const byName of Object.values(s.val() ?? {})) {
      if (byName && typeof byName === "object") oldKeys.push(...Object.keys(byName));
    }
  }).catch(() => {}).finally(() => {
    if (myGen !== gen) return;
    unsubs.push(f.onValue(f.ref(f.db, ROSTER), (snap) => {
      if (myGen !== gen) return;
      rosterKeys = new Set([...Object.keys(snap.val() ?? {}), ...oldKeys]);
      syncFriends(myGen);
    }));
  });

  // The connection: "Reconnecting…" while it's down, everything fresh after.
  let firstConnect = true;
  unsubs.push(f.onValue(f.ref(f.db, ".info/connected"), (snap) => {
    if (myGen !== gen) return;
    if (snap.val() === true) {
      connectOverlay();
      if (!firstConnect) loadUnread(myGen);
      firstConnect = false;
    } else O()?.disconnected();
  }));

  connectOverlay();
  timer = setInterval(tick, 1000);
  pollMembers().then(() => loadUnread(myGen));

  // Tank Brawl's own messages from before the Arcade kept them: to the
  // Arcade, once (whoever gets here first; doing it twice is harmless).
  f.get(f.ref(f.db, "names/~import")).then((s) => {
    if (!s.exists() && myGen === gen) messages("import").catch(() => {});
  }).catch(() => {});
}

export function stop() {
  gen++;
  for (const un of unsubs) { try { un(); } catch (e) { /* gone */ } }
  unsubs = [];
  for (const k of [...friends.keys()]) unwatchFriend(k);
  rosterKeys = new Set();
  memberKeys = new Set();
  clearInterval(timer);
  clearTimeout(friendsPushTimer);
  if (me) O()?.disconnected();
  me = null;
}

// What I'm doing (social.setStatus): my own row in the overlay.
export function selfStatus(status, activity) {
  const h = HERE[status];
  if (!h) return;
  selfShown = { status: h[0], activity: activity || h[1] };
  if (me) push({ t: "push.presence", userId: me, self: true, ...selfShown });
}

// The lobby I'm in changed (online.js), or I left it (null).
export function lobby(view) {
  const sig = JSON.stringify(view ?? null);
  if (sig === lobbySig) return;
  lobbySig = sig;
  lobbyNow = view ?? null;
  push({ t: "push.lobby", lobby: lobbyNow });
}

// "‘Shift + Tab’ for Overlay", once, when the game first shows.
export function hint() {
  if (hinted) return;
  hinted = true;
  try { O()?.hint(); } catch (e) { /* cosmetic */ }
}
