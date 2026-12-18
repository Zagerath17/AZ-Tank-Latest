// ================================================================
// overlay-link.js — the Brothers Arcade overlay (js/overlay.js), wired
// to Tank Brawl.
//
// The overlay is shared by every Arcade game and expects a game server
// it talks to with requests (rpc) and pushed messages. Tank Brawl has
// no game server — it has Firebase — so this file plays that part in
// the page: it answers the overlay's requests from the database and
// turns database changes into the overlay's pushes.
//
//   Friends   every Brothers Arcade member who has played (the roster,
//             names/~members), minus you. Each one's profile is watched
//             live: what they're doing, their name and Arcade picture.
//   Status    in this game: "In menu", "In a Custom lobby",
//             "Playing Custom +2", "Playing Local"; not in this game,
//             what the Arcade says (another game in blue, "Online" in
//             green — polled through /arcade-presence while the overlay
//             is open); else "Last online …".
//   Is Online the card when a friend opens the game, once — not when
//             they only reload (they must have been gone 12 s or more).
//   Messages  kept in the database, so they're on every device:
//               dmlog/{a~b}/{id}: { from, to, text, at }   the messages
//               dms/{a~b}: { last,                         newest one
//                            read:   { key: {id, at} },    read receipts
//                            typing: { key: time } }       "is typing…"
//             ({a~b} = the two account keys, sorted.) Ids are numbers
//             that grow with time, so they sort as the overlay expects.
//   Lobbies   Invite (host only) drops an invite in their inbox — the
//             JOIN banner in social.js; Kick removes them (between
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

// What a profile's status means here: [overlay status, default line].
const HERE = {
  online: ["online", "In menu"],
  lobby: ["in_lobby", "In a Custom lobby"],
  round: ["in_game", "Playing Custom"],
  local: ["single", "Playing Local"],
};
const inGame = (p) => !!HERE[p?.status];

let me = null;            // my account key while linked
let f = null;             // the Firebase bundle
let unsubs = [];
let gen = 0;              // bumped on every start/stop: stale callbacks bail
const friends = new Map(); // key → see watchFriend
let elsewhere = new Map(); // key → { game } (another Arcade game) | {} (just online)
let selfShown = { status: "online", activity: "In menu" };
let lobbyNow = null;
let lobbySig = "null";
let membersAt = 0;
let wasOpen = false;
let timer = 0;
let hinted = false;
let friendsPushTimer = 0;
const sendTimes = [];      // (messages: at most 6 in 10 s)

const O = () => window.ArcadeOverlay ?? null;
function push(m) { try { O()?.push(m); } catch (e) { /* cosmetic */ } }

const pairOf = (a, b) => (a < b ? `${a}~${b}` : `${b}~${a}`);
const nameOf = (p) => String(p?.name ?? "Player");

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

function shownOf(key, prof) {
  const h = HERE[prof?.status];
  if (h) return { status: h[0], activity: prof.activity || h[1] };
  const e = elsewhere.get(key);
  if (!e) return { status: "offline" };
  return e.game ? { status: "elsewhere", game: e.game } : { status: "arcade" };
}

function friendObj(key) {
  const fr = friends.get(key);
  const p = fr?.prof ?? {};
  const sh = shownOf(key, p);
  return {
    id: key,
    username: nameOf(p),
    photo: photoUrl(p.photo),
    emoji: p.emoji || undefined,
    ...sh,
    lastOnline: sh.status === "offline" ? (p.lastSeen ?? null) : undefined,
    unread: fr?.unread ? 1 : undefined,
  };
}

function list() {
  return [...friends.entries()].filter(([, fr]) => fr.prof).map(([k]) => friendObj(k));
}

function meObj() {
  const a = getAccount();
  return {
    id: me,
    username: a?.name ?? "Player",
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

/* ---------- requests from the overlay ---------- */

function cleanText(t) {
  return typeof t === "string"
    ? t.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, 1000)
    : "";
}

function brother(id) {
  const fr = friends.get(String(id));
  if (!fr?.prof) throw new Error("You can only message your brothers");
  return fr;
}

async function rpc(t, args = {}) {
  if (!me || !f) throw new Error("Not connected");
  const mine = me;
  switch (t) {
    case "dm.send": {
      const to = String(args.userId);
      const fr = brother(to);
      const text = cleanText(args.text);
      if (!text) throw new Error("Say something first");
      const now = Date.now();
      while (sendTimes.length && now - sendTimes[0] > 10000) sendTimes.shift();
      if (sendTimes.length >= 6) throw new Error("Slow down a little");
      sendTimes.push(now);
      const at = serverNow();
      const id = Math.max(Math.floor(at) * 1000 + Math.floor(Math.random() * 1000), (fr.lastId ?? 0) + 1);
      const msg = { id, from: mine, to, text, at };
      const pair = pairOf(mine, to);
      fr.lastId = Math.max(fr.lastId ?? 0, id);   // (this page has it already)
      await f.update(f.ref(f.db), {
        [`dmlog/${pair}/${id}`]: { from: mine, to, text, at },
        [`dms/${pair}/last`]: msg,
        [`dms/${pair}/typing/${mine}`]: null,
      });
      return { msg };
    }
    case "dm.history": {
      const other = String(args.userId);
      const fr = brother(other);
      const ref = f.ref(f.db, `dmlog/${pairOf(mine, other)}`);
      const q = Number.isFinite(args.before)
        ? f.query(ref, f.orderByKey(), f.endBefore(String(args.before)), f.limitToLast(61))
        : f.query(ref, f.orderByKey(), f.limitToLast(61));
      const rows = Object.entries((await f.get(q)).val() ?? {})
        .map(([k, m]) => ({ id: Number(k), from: m?.from, to: m?.to, text: String(m?.text ?? ""), at: m?.at ?? 0 }))
        .filter((m) => Number.isFinite(m.id))
        .sort((a, b) => a.id - b.id);
      const more = rows.length > 60;
      const seen = fr.meta?.read?.[other];
      return {
        messages: more ? rows.slice(rows.length - 60) : rows,
        more,
        seen: seen && Number.isFinite(seen.id) ? { id: seen.id, at: seen.at } : null,
      };
    }
    case "dm.read": {
      const other = String(args.userId);
      const fr = brother(other);
      fr.unread = false;
      const last = fr.meta?.last;
      if (!last?.id || last.id <= (fr.readMine ?? 0)) return {};
      fr.readMine = last.id;
      await f.set(f.ref(f.db, `dms/${pairOf(mine, other)}/read/${mine}`), { id: last.id, at: serverNow() });
      return {};
    }
    case "dm.typing": {
      const other = String(args.userId);
      brother(other);
      const r = f.ref(f.db, `dms/${pairOf(mine, other)}/typing/${mine}`);
      if (args.stop) await f.remove(r); else await f.set(r, f.serverTimestamp());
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
      if (!inGame(fr.prof)) throw new Error(`${nameOf(fr.prof)} isn't in Tank Brawl right now.`);
      if (fr.prof.dnd) throw new Error(`${nameOf(fr.prof)} has Do Not Disturb on.`);
      await f.set(f.ref(f.db, `users/${String(args.userId)}/invites/${mine}`), { code: info.code, at: serverNow() });
      return {};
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

function watchFriend(key, myGen) {
  if (friends.has(key)) return;
  const fr = {
    prof: null, wasIn: false, offSince: 0,
    meta: null, metaReady: false, lastId: 0, readMine: 0, readTheirs: 0, typingAt: 0, unread: false,
    unsubs: [],
  };
  friends.set(key, fr);

  fr.unsubs.push(f.onValue(f.ref(f.db, `users/${key}`), (snap) => {
    if (myGen !== gen || friends.get(key) !== fr) return;
    const p = snap.val();
    const before = fr.prof;
    fr.prof = p && typeof p === "object" ? p : null;
    if (!fr.prof) { pushFriendsSoon(); return; }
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
    // A new name or picture: the whole list again (the card uses them too).
    if (nameOf(before) !== nameOf(fr.prof) || before.photo !== fr.prof.photo || before.emoji !== fr.prof.emoji) {
      pushFriendsSoon();
    }
    const sh = shownOf(key, fr.prof);
    const prevSh = shownOf(key, before);
    if (!came && sh.status === prevSh.status && sh.activity === prevSh.activity && sh.game === prevSh.game
      && before.lastSeen === fr.prof.lastSeen) return;
    push({
      t: "push.presence", userId: key, username: nameOf(fr.prof), ...sh,
      lastOnline: sh.status === "offline" ? (fr.prof.lastSeen ?? null) : undefined,
      came,
    });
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
      fr.unread = !!(last && last.from === key && last.id > fr.readMine);
      if (fr.unread) pushFriendsSoon();
      return;
    }
    // New messages (fetched, so none is missed if several came at once).
    if (last && last.id > fr.lastId) {
      const after = fr.lastId;
      fr.lastId = last.id;
      fetchNew(key, after, myGen);
    }
    // Read receipts: theirs ("Seen"), and mine from another of my pages.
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
}

async function fetchNew(key, afterId, myGen) {
  try {
    const ref = f.ref(f.db, `dmlog/${pairOf(me, key)}`);
    const q = f.query(ref, f.orderByKey(), f.startAfter(String(afterId)), f.limitToLast(50));
    const rows = Object.entries((await f.get(q)).val() ?? {})
      .map(([k, m]) => ({ id: Number(k), from: m?.from, to: m?.to, text: String(m?.text ?? ""), at: m?.at ?? 0 }))
      .filter((m) => Number.isFinite(m.id) && m.id > afterId)
      .sort((a, b) => a.id - b.id);
    if (myGen !== gen) return;
    const fr = friends.get(key);
    for (const msg of rows) {
      if (msg.from === key && fr) fr.unread = true;
      push({ t: "push.dm", msg, from: { id: msg.from, username: msg.from === key ? nameOf(fr?.prof) : (getAccount()?.name ?? "") } });
    }
  } catch (e) { /* the next message brings them */ }
}

function unwatchFriend(key) {
  const fr = friends.get(key);
  if (!fr) return;
  for (const un of fr.unsubs) { try { un(); } catch (e) { /* gone */ } }
  friends.delete(key);
}

/* ---------- the Arcade: who's playing what elsewhere ---------- */

async function pollMembers() {
  const a = getAccount();
  if (!a?.session || !me) return;
  membersAt = Date.now();
  const myGen = gen;
  let members;
  try {
    const r = await fetch("/arcade-presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: a.session }),
    });
    if (!r.ok) return;
    members = (await r.json())?.members;
  } catch (e) { return; }
  if (myGen !== gen || !Array.isArray(members)) return;
  const next = new Map();
  for (const m of members) {
    if (!m?.online || m.id == null) continue;
    const game = typeof m.game === "string" && m.game && !OWN_GAME.test(m.game) ? m.game : null;
    next.set(arcadeKeyOf(m.id), game ? { game } : {});
  }
  const changed = new Set();
  for (const [k, v] of next) if (!elsewhere.has(k) || elsewhere.get(k).game !== v.game) changed.add(k);
  for (const k of elsewhere.keys()) if (!next.has(k)) changed.add(k);
  elsewhere = next;
  for (const k of changed) {
    const fr = friends.get(k);
    if (!fr?.prof || inGame(fr.prof)) continue;   // (in this game: this game's status wins)
    const sh = shownOf(k, fr.prof);
    push({ t: "push.presence", userId: k, username: nameOf(fr.prof), ...sh,
      lastOnline: sh.status === "offline" ? (fr.prof.lastSeen ?? null) : undefined });
  }
}

function tick() {
  const open = !!O()?.isOpen?.();
  if (open && (!wasOpen ? Date.now() - membersAt > 5000 : Date.now() - membersAt > MEMBERS_EVERY_MS)) pollMembers();
  wasOpen = open;
}

/* ---------- the page's side ---------- */

function connectOverlay() {
  if (!O() || !me) return;
  O().connect({
    rpc,
    me: meObj(),
    friends: list(),
    lobby: lobbyNow,
    gameName: GAME_NAME,
    actions: {
      join: async (friend) => {
        const code = friends.get(String(friend.id))?.prof?.lobby;
        await joinFriendLobby(code);
        O()?.close();
      },
      lobbyNote: "They'll get a pop-up to join.",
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
      const keys = new Set([...Object.keys(snap.val() ?? {}), ...oldKeys]);
      keys.delete(me);
      for (const k of keys) if (k.startsWith("arc_")) watchFriend(k, myGen);
      for (const k of [...friends.keys()]) if (!keys.has(k)) unwatchFriend(k);
      pushFriendsSoon();
    }));
  });

  // The connection: "Reconnecting…" while it's down, everything fresh after.
  unsubs.push(f.onValue(f.ref(f.db, ".info/connected"), (snap) => {
    if (myGen !== gen) return;
    if (snap.val() === true) connectOverlay();
    else O()?.disconnected();
  }));

  connectOverlay();
  timer = setInterval(tick, 1000);
  pollMembers();
}

export function stop() {
  gen++;
  for (const un of unsubs) { try { un(); } catch (e) { /* gone */ } }
  unsubs = [];
  for (const k of [...friends.keys()]) unwatchFriend(k);
  clearInterval(timer);
  clearTimeout(friendsPushTimer);
  elsewhere = new Map();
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
