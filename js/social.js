// ================================================================
// social.js — the signed-in account, presence and invitations.
//
// ACCOUNTS LIVE ON BROTHERS ARCADE. There is no in-game sign-up,
// password or account panel. The Arcade opens the game with a one-time
// pass on the URL (#arcade_pass=…); index.html lifts it off the address
// bar, and the game's own server (netlify/functions/arcade-login.mjs)
// checks it with the Arcade using the secret key, then hands back the
// player and a signed session so a returning player stays signed in.
// With neither a pass nor a session the game doesn't start: it sends
// the player to the Arcade to sign in.
//
// A player's profile is keyed by their ARCADE id — permanent, and the
// same in every Arcade game — and their display name always follows
// their Arcade name (re-read on every launch):
//
//   users/{arc_<arcadeId>}: {
//     name, arcadeId, photo, emoji,   // from the Arcade
//     color, pattern, patColors,      // equipped paint
//     tags, owned, ownedPatterns,     // the shop
//     xp, upgrades,                   // progression
//     status, activity, lobby,        // what friends see (overlay.js)
//     lastSeen, dnd,
//     invites: { fromKey: {code, at} },  // "join my lobby"
//   }
//   names/~members/{key}: true        // everyone who has signed in
//
// FRIENDS, MESSAGES, INVITES: the Brothers Arcade overlay (Shift + Tab,
// js/overlay.js), wired to this game by js/overlay-link.js. Every
// Arcade member is everyone's friend, and messages are the Arcade's
// (the same in every Arcade game); there is no friends screen any more.
//
// "PLAYING TANK BRAWL" on the Arcade: this page checks in with the
// Arcade every minute while it's open (visible or not), and when the
// page closes it says goodbye through /arcade-presence, which tells the
// Arcade at once (DELETE) — see startArcadePresence below.
//
// Invites surface as a drop-down banner that works on every screen,
// including mid-game.
// ================================================================

import { toast } from "./main.js";
import {
  SKINS, DEFAULT_SKIN, PATTERNS, DEFAULT_PATTERN, patternColors,
  isFreeSkin, skinUnlocked, lockReason,
} from "./skins.js";
import {
  levelFromXp, sanitize as sanitizeUpgrades, pointsLeft as upgradePointsLeft,
  pointsSpent as upgradePointsSpent, canRank as canRankUpgrade,
  MAX_SKILL_POINTS, RESET_COST as UPGRADE_RESET_COST,
} from "./upgrades.js";

// Reset marker: new Arcade accounts start stamped with the current
// version.
const WIPE_VERSION = 3;
import { ensureFirebase, joinFriendLobby } from "./online.js";
import * as overlayLink from "./overlay-link.js";
import { sfx } from "./audio.js";

const LS_NAME = "tank.account.v1";
const LS_DND = "tank.dnd.v1";
const LS_BLOCKS = "tank.blocks.v1";
const LS_VOICE = "tank.voice.v1";

// Where the Arcade lives, and the game's own sign-in route.
const ARCADE_URL = "https://brothers-arcade.netlify.app";
const LOGIN_ROUTE = "/arcade-login";
const PRESENCE_ROUTE = "/arcade-presence";
const LS_PRESENCE = "arcade_presence_token"; // (the same key arcade-login.js uses)
const PRESENCE_EVERY_MS = 60000;
// The member roster (see the header). Nested under the existing
// `names` node so no new database rule is needed.
export const ROSTER = "names/~members";

let blocks = {}; // key → true, mirrored to the account
try { blocks = JSON.parse(localStorage.getItem(LS_BLOCKS)) || {}; } catch (e) { blocks = {}; }

let account = null; // see adoptArcadePlayer for the shape
let unsubs = [];
const bannerQueue = [];
let bannerBusy = false;

/* ---------- account basics ---------- */

export function getAccount() {
  return account;
}

export function getDnd() {
  return localStorage.getItem(LS_DND) === "1";
}

// ---- blocking: hides a player's text until unblocked ----
export function isBlocked(key) {
  return !!blocks[key];
}
// A display name as the Arcade gave it, made safe to store and show:
// no control characters, single spaces, at most 32 characters (counted
// by code point so an emoji is never cut in half).
function cleanName(name) {
  const s = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(s).slice(0, 32).join("") || "Player";
}

// The account key for an Arcade player.
export function arcadeKeyOf(id) {
  return `arc_${String(id).replace(/[.$#[\]/\u0000-\u001f\u007f]/g, "_")}`;
}

/* ---------- Brothers Arcade sign-in ---------- */

// Ask the game's server to check a pass or a saved session.
async function arcadeCall(body) {
  const r = await fetch(LOGIN_ROUTE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await r.json(); } catch (e) { /* not JSON — e.g. no server */ }
  if (!r.ok) {
    const err = new Error(data?.error ?? `http_${r.status}`);
    err.status = r.status;
    throw err;
  }
  return data;
}

// The pass the Arcade put on the URL, lifted off by index.html before
// anything else ran. Read once.
function takeArcadePass() {
  const p = window.__arcadePass ?? null;
  window.__arcadePass = null;
  return typeof p === "string" && p ? p : null;
}

// "Playing Tank Brawl" in the Arcade, for as long as the game is open.
// The page checks in itself — every minute, visible or not (the
// Arcade's own startPresence pauses while the tab is hidden, which made
// "Playing" come and go). Closing the page says goodbye through the
// game's server, which ends "Playing" at once. With a token (fresh from
// a pass) it's remembered on this device; without one the saved one is
// used. A 401 means it expired: forgotten until the next Arcade sign-in.
let presenceTimer = 0;
let byeHooked = false;
function presenceToken() {
  try { return localStorage.getItem(LS_PRESENCE) || null; } catch (e) { return null; }
}
function checkIn() {
  const token = presenceToken();
  if (!token) return;
  fetch(`${ARCADE_URL}/api/presence`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
    keepalive: true,
  }).then((r) => {
    if (r.status === 401) {
      try { if (localStorage.getItem(LS_PRESENCE) === token) localStorage.removeItem(LS_PRESENCE); } catch (e) {}
    }
  }).catch(() => { /* the Arcade is unreachable: next minute */ });
}
function startArcadePresence(token) {
  if (token) { try { localStorage.setItem(LS_PRESENCE, token); } catch (e) {} }
  if (!presenceToken()) return;
  clearInterval(presenceTimer);
  checkIn();
  // (a reload's goodbye can reach the Arcade just after this page's
  // first check-in; a second one a moment later puts "Playing" back)
  setTimeout(checkIn, 8000);
  presenceTimer = setInterval(checkIn, PRESENCE_EVERY_MS);
  if (!byeHooked) {
    byeHooked = true;
    window.addEventListener("pagehide", (e) => {
      if (e.persisted) return;            // (kept in the back/forward cache)
      const t = presenceToken();
      if (!t) return;
      try {
        navigator.sendBeacon(PRESENCE_ROUTE, new Blob([JSON.stringify({ token: t, stop: true })], { type: "application/json" }));
      } catch (err) { /* the Arcade's own timeout ends it */ }
    });
    window.addEventListener("pageshow", (e) => { if (e.persisted) checkIn(); });
  }
}

// Turn a stored profile into the in-memory account, dropping anything
// that no longer exists (the removed special colours, old patterns).
function toAccount(key, prof, player, session) {
  const validSkin = (id) => !!SKINS[id] && !SKINS[id].reserved;
  const owned = {};
  for (const id of Object.keys(prof.owned ?? {})) if (validSkin(id)) owned[id] = true;
  const ownedPatterns = {};
  for (const id of Object.keys(prof.ownedPatterns ?? {})) if (PATTERNS[id]) ownedPatterns[id] = true;
  let pattern = PATTERNS[prof.pattern] ? prof.pattern : DEFAULT_PATTERN;
  let patColors = (Array.isArray(prof.patColors) ? prof.patColors : []).filter(validSkin).slice(0, 2);
  if (patternColors(pattern) >= 2 && patColors.length < 2) { pattern = DEFAULT_PATTERN; patColors = []; }
  return {
    key,
    arcade: true,
    arcadeId: player.id,
    name: cleanName(player.name),
    photo: player.photo ?? prof.photo ?? null,
    emoji: player.emoji ?? null,
    session,
    importedFrom: prof.importedFrom ?? null,
    dev: false,
    skin: validSkin(prof.color) ? prof.color : DEFAULT_SKIN,
    tags: Math.max(0, prof.tags ?? 0),
    owned: { ...owned, [DEFAULT_SKIN]: true },
    pattern,
    patColors,
    ownedPatterns: { ...ownedPatterns, [DEFAULT_PATTERN]: true },
    xp: prof.xp ?? 0,
    upgrades: prof.upgrades ?? {},
  };
}

function saveAccount() {
  if (account) localStorage.setItem(LS_NAME, JSON.stringify(account));
}

// A verified Arcade player becomes the signed-in account: create the
// profile on first sight, and always bring the name (and picture) in
// line with the Arcade.
async function adoptArcadePlayer(player, session) {
  const key = arcadeKeyOf(player.id);
  const name = cleanName(player.name);
  if (account && account.key !== key) {
    // A different Arcade player on this device: hand over cleanly.
    setStatus("offline");
    stopListening();
  }
  const f = await ensureFirebase();
  let prof = (await f.get(f.ref(f.db, `users/${key}`))).val();
  const updates = {
    [`users/${key}/name`]: name,
    [`users/${key}/arcadeId`]: String(player.id),
    [`users/${key}/emoji`]: player.emoji ?? null,
  };
  // The picture comes with a fresh Arcade sign-in only (a session
  // refresh carries none): keep the stored one otherwise.
  if ("photo" in player) updates[`users/${key}/photo`] = player.photo ?? null;
  // The roster entry is written separately, so a database rule that
  // rejects it costs the friends list, not the whole sign-in.
  const roster = { [`${ROSTER}/${key}`]: true };
  if (!prof) {
    prof = {};
    updates[`users/${key}/createdAt`] = Date.now();
    updates[`users/${key}/wipeVersion`] = WIPE_VERSION;
    updates[`users/${key}/color`] = DEFAULT_SKIN;
  }
  // A worn colour that no longer exists (a removed special) goes back
  // to the default on the profile too, so friends see the right tank.
  if (prof.color && (!SKINS[prof.color] || SKINS[prof.color].reserved)) {
    updates[`users/${key}/color`] = DEFAULT_SKIN;
  }
  await f.update(f.ref(f.db), updates);
  await f.update(f.ref(f.db), roster).catch((e) => {
    console.warn("Tank Brawl: couldn't join the member roster —", e?.message ?? e);
  });

  account = toAccount(key, prof, { ...player, name }, session);
  saveAccount();
  // Their cloud-saved preferences come back with them.
  if (typeof prof.dnd === "boolean") localStorage.setItem(LS_DND, prof.dnd ? "1" : "0");
  if (prof.blocks && typeof prof.blocks === "object") {
    blocks = prof.blocks;
    try { localStorage.setItem(LS_BLOCKS, JSON.stringify(blocks)); } catch (e) {}
  }
  await goOnline();
  refreshLoginButton();
  overlayLink.start(account);
  return account;
}

// Forget the account on THIS device (an expired or revoked session).
// The profile stays in the cloud; the Arcade signs them straight back in.
function signOut() {
  if (account) setStatus("offline");
  unhookPresence();
  clearInterval(heartbeatTimer);
  stopListening();
  overlayLink.stop();
  account = null;
  localStorage.removeItem(LS_NAME);
  localStorage.removeItem(LS_DND);
  localStorage.removeItem(LS_BLOCKS);
  localStorage.removeItem(LS_VOICE);
  blocks = {};
  refreshLoginButton();
}

// The menu shows who's signed in — just the name, not a button.
function refreshLoginButton() {
  const el = document.getElementById("menu-login");
  if (el) el.textContent = account ? account.name : "";
}

/* ---------- the sign-in gate ---------- */

// The game is only usable once Brothers Arcade has signed you in.
function openGate() {
  document.documentElement.classList.add("signed-in");
}

// A pass that didn't go through, with no saved account to fall back
// on: say so, with a way back to the Arcade (never an automatic
// bounce, which could loop if the Arcade relaunches straight away).
function gateError(why) {
  document.documentElement.classList.remove("signed-in");
  const text = document.getElementById("gate-text");
  if (text) {
    text.textContent = "Brothers Arcade sign-in didn't go through. Go back to the Arcade and "
      + `press Play on Tank Brawl again.${why ? ` (${why})` : ""}`;
  }
  const go = document.getElementById("gate-go");
  if (go) { go.href = ARCADE_URL; go.hidden = false; }
}

function goToArcade() {
  location.replace(ARCADE_URL);
}

/* ---------- presence ---------- */

async function goOnline() {
  if (!account) return;
  try {
    const f = await ensureFirebase();
    want = { status: "online", lobby: null, activity: null };
    hookPresence(f);
    hookAway();
    await writePresence(f);
    startListening();
    startHeartbeat();
  } catch (e) { /* offline play still works */ }
}

// What I'm doing, as friends should see it (setStatus keeps it).
let want = { status: "online", lobby: null, activity: null };
function writePresence(f) {
  if (!account) return Promise.resolve();
  lastStatus = `${want.status}|${want.lobby ?? ""}|${want.activity ?? ""}|`;
  return f.update(f.ref(f.db, `users/${account.key}`), {
    status: want.status,
    activity: want.activity ?? null,
    lobby: want.lobby ?? null,
    away: (typeof document !== "undefined" && document.hidden) || null,
    dnd: getDnd(),
    lastSeen: f.serverTimestamp(),
  });
}

// "away": the game's tab is in the background (on a phone: another app
// or tab is in front). Friends then see the Arcade's "Playing <game>" if
// they're in another Arcade game, rather than this game's "In menu".
let awayHooked = false;
function hookAway() {
  if (awayHooked || typeof document === "undefined" || !document.addEventListener) return;
  awayHooked = true;
  document.addEventListener("visibilitychange", () => {
    if (!account) return;
    const key = account.key;
    ensureFirebase()
      .then((f) => f.update(f.ref(f.db, `users/${key}`), { away: document.hidden || null, lastSeen: f.serverTimestamp() }))
      .catch(() => {});
  });
}

// "Mark me offline when I'm gone" (onDisconnect) is carried out by the
// database the moment a connection drops — and then FORGOTTEN. Phones
// drop and remake connections all the time, so it is given again every
// time the connection (re)opens, followed by what I'm doing now (the
// drop has just marked me offline). Given once only, the first blip
// left every later status behind for good when the game closed:
// friends saw "In menu" for hours.
let presenceUnsub = null;
let presenceKey = null;
function hookPresence(f) {
  const key = account?.key;
  if (!key || presenceKey === key) return;
  try { presenceUnsub?.(); } catch (e) { /* gone */ }
  presenceKey = key;
  presenceUnsub = f.onValue(f.ref(f.db, ".info/connected"), (snap) => {
    if (snap.val() !== true || account?.key !== key) return;
    const meRef = f.ref(f.db, `users/${key}`);
    Promise.resolve(f.onDisconnect(meRef).update({ status: "offline", activity: null, lobby: null, away: null, lastSeen: f.serverTimestamp() }))
      .then(() => writePresence(f))
      .catch(() => {});
  });
}
function unhookPresence() {
  try { presenceUnsub?.(); } catch (e) { /* gone */ }
  presenceUnsub = null;
  presenceKey = null;
}

// Keep lastSeen fresh while the game is open — hidden tab or not — every
// minute. Friends trust "In menu", "In a Custom lobby" and so on only
// while it's fresh (overlay-link.js): a status nobody is backing up any
// more is shown as what the Arcade says instead.
let heartbeatTimer = 0;
function startHeartbeat() {
  clearInterval(heartbeatTimer);
  const beat = () => {
    if (!account) return;
    ensureFirebase()
      .then((f) => f.update(f.ref(f.db, `users/${account.key}`), { lastSeen: f.serverTimestamp() }))
      .catch(() => {});
  };
  heartbeatTimer = setInterval(beat, 60000);
}

// What friends see you doing (the overlay):
//   "online"  in the menus          → "In menu"
//   "lobby"   in a Custom lobby     → "In a Custom lobby"
//   "round"   in a Custom match     → activity, e.g. "Playing Custom +2"
//   "local"   a Local game          → "Playing Local"
//   "offline"
// lobbyCode only matters for "lobby" (it's how "Join their lobby"
// finds you). The same value isn't written twice in a row.
let lastStatus = "";
export function setStatus(status, lobbyCode = null, activity = null) {
  if (!account) return;
  const key = account.key;
  const lobby = status === "lobby" ? lobbyCode : null;
  const sig = `${status}|${lobby ?? ""}|${activity ?? ""}|`;
  overlayLink.selfStatus(status, activity);
  if (status !== "offline") want = { status, lobby, activity };
  if (sig === lastStatus) return;
  lastStatus = sig;
  ensureFirebase()
    .then((f) => f.update(f.ref(f.db, `users/${key}`), {
      status,
      activity: activity ?? null,
      lobby,
      lastSeen: f.serverTimestamp(),
    }))
    .catch(() => { lastStatus = ""; });
}

// The lobby you're in changed (online.js): the overlay's Invite / Kick
// follow it.
export function lobbyChanged(view) {
  overlayLink.lobby(view);
}

/* ---------- the shop: tags, ownership, equipped paint ---------- */

// The paint this device wears. Signed out, that's always the default —
// paint is account property, earned and bought.
export function getSkin() {
  return account?.skin ?? DEFAULT_SKIN;
}

// The equipped pattern id (or "solid") and the two colours it paints
// with. Returned together so the renderer/roster can carry them.
export function getPattern() {
  return account?.pattern ?? DEFAULT_PATTERN;
}
export function getPatternColors() {
  return Array.isArray(account?.patColors) ? account.patColors.slice(0, 2) : [];
}
export function ownsPattern(id) {
  if (id === DEFAULT_PATTERN) return true;
  return !!account?.ownedPatterns?.[id];
}
export function ownedPatterns() {
  return { ...(account?.ownedPatterns ?? {}), [DEFAULT_PATTERN]: true };
}

// There are no dev accounts. Kept so any caller still gets "no".
export function isDev() {
  return false;
}

export function getTags() {
  return account?.tags ?? 0;
}

// A skin is owned if it costs nothing (red and the three extra
// primaries) or has been explicitly bought. Free paint being owned from
// the start is what makes Dark Red buyable on day one and what lets
// Bronze ask only for the six primaries you actually pay for.
export function ownsSkin(id) {
  if (id === DEFAULT_SKIN || isFreeSkin(id)) return true;
  return !!account?.owned?.[id];
}

export function ownedSkins() {
  const free = {};
  for (const id of Object.keys(SKINS)) if (isFreeSkin(id)) free[id] = true;
  return { ...free, ...(account?.owned ?? {}), [DEFAULT_SKIN]: true };
}

// Wear paint you already own.
export async function equipSkin(id) {
  if (!account) throw new Error("Sign in through Brothers Arcade to change your paint.");
  if (!SKINS[id] || SKINS[id].reserved) throw new Error("That paint doesn't exist.");
  if (!ownsSkin(id)) throw new Error("You don't own that paint yet.");
  account.skin = id;
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  const f = await ensureFirebase();
  await f.set(f.ref(f.db, `users/${account.key}/color`), id);
}

// Buy paint. The unlock chain and the price are both checked here, not
// just in the UI — the button being enabled is never the authority.
export async function buySkin(id) {
  if (!account) throw new Error("Sign in through Brothers Arcade to use the shop.");
  const skin = SKINS[id];
  if (!skin || skin.reserved) throw new Error("That paint doesn't exist.");
  if (ownsSkin(id)) throw new Error("You already own that.");
  // Everything this colour stands on has to be owned first. Checked
  // against live ownership, so a stale render can't sell a locked tile.
  if (!skinUnlocked(id, ownsSkin)) {
    throw new Error(lockReason(id, ownsSkin) || `${skin.name} is still locked.`);
  }
  const cost = skin.cost ?? 0;
  const f = await ensureFirebase();
  if (account.tags < cost) throw new Error(`Not enough tags — you need ${cost - account.tags} more.`);
  // Re-read the balance before spending: tags are earned on other
  // devices too, and the cached number can be stale.
  const live = (await f.get(f.ref(f.db, `users/${account.key}/tags`))).val() ?? 0;
  if (live < cost) {
    account.tags = Math.max(0, live);
    throw new Error(`Not enough tags — you need ${cost - live} more.`);
  }
  await f.update(f.ref(f.db), {
    [`users/${account.key}/tags`]: live - cost,
    [`users/${account.key}/owned/${id}`]: true,
  });
  // A lobby holds its own copy of what everyone is wearing, so tell it.
  try { const m = await import("./online.js"); await m.syncMyLook(); }
  catch (e) { /* not in a lobby, or it's already gone */ }
  account.tags = live - cost;
  account.owned = { ...(account.owned ?? {}), [id]: true };
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  return account.tags;
}

// Equip a pattern you own, choosing the colours it paints with. A
// two-colour pattern needs two DIFFERENT owned colours; solid needs
// none. Colours are validated against what you actually own.
export async function equipPattern(id, colors = []) {
  if (!account) throw new Error("Sign in through Brothers Arcade to change your pattern.");
  const pat = PATTERNS[id];
  if (!pat) throw new Error("That pattern doesn't exist.");
  if (!ownsPattern(id)) throw new Error("You don't own that pattern yet.");
  const need = patternColors(id);
  let chosen = [];
  if (need >= 2) {
    chosen = (colors ?? []).slice(0, 2);
    if (chosen.length < 2) throw new Error("Pick two colours for this pattern.");
    if (chosen[0] === chosen[1]) throw new Error("Pick two DIFFERENT colours.");
    for (const c of chosen) {
      if (!ownsSkin(c)) throw new Error("You don't own one of those colours.");
    }
  }
  account.pattern = id;
  account.patColors = chosen;
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  const f = await ensureFirebase();
  await f.update(f.ref(f.db), {
    [`users/${account.key}/pattern`]: id,
    [`users/${account.key}/patColors`]: chosen,
  });
  // A lobby holds its own copy of what everyone is wearing, so tell it.
  try { const m = await import("./online.js"); await m.syncMyLook(); }
  catch (e) { /* not in a lobby, or it's already gone */ }
}

// Buy a pattern. Patterns have no gates — price is the only check,
// and it's re-read live here rather than trusted from the UI.
export async function buyPattern(id) {
  if (!account) throw new Error("Sign in through Brothers Arcade to use the shop.");
  const pat = PATTERNS[id];
  if (!pat) throw new Error("That pattern doesn't exist.");
  if (ownsPattern(id)) throw new Error("You already own that.");
  const cost = pat.cost ?? 0;
  const f = await ensureFirebase();
  const live = (await f.get(f.ref(f.db, `users/${account.key}/tags`))).val() ?? 0;
  if (live < cost) {
    account.tags = Math.max(0, live);
    throw new Error(`Not enough tags — you need ${cost - live} more.`);
  }
  await f.update(f.ref(f.db), {
    [`users/${account.key}/tags`]: live - cost,
    [`users/${account.key}/ownedPatterns/${id}`]: true,
  });
  account.tags = live - cost;
  account.ownedPatterns = { ...(account.ownedPatterns ?? {}), [id]: true };
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  return account.tags;
}

// Award tags for kills — one per player killed in a custom lobby.
export async function awardTags(kills) {
  const n = Math.max(0, Math.floor(kills ?? 0));
  if (!account || !n) return account?.tags ?? 0;
  try {
    const f = await ensureFirebase();
    const live = (await f.get(f.ref(f.db, `users/${account.key}/tags`))).val() ?? 0;
    const next = live + n;
    await f.set(f.ref(f.db, `users/${account.key}/tags`), next);
    account.tags = next;
    localStorage.setItem(LS_NAME, JSON.stringify(account));
    return next;
  } catch (e) {
    return account.tags;
  }
}

/* ---------- progression: XP, levels, skill points ---------- */

// Total XP earned, ever. Levels and skill points are DERIVED from it
// rather than stored, so the two can never disagree — and a profile
// that has been tampered with still can't produce more points than its
// XP would have earned.
export function getXp() {
  return account?.xp ?? 0;
}

export function getLevel() {
  return levelFromXp(getXp()).level;
}

export function getLevelInfo() {
  return levelFromXp(getXp());
}

// The player's allocation, always sanitised against what they've earned.
export function getUpgrades() {
  if (!account) return {};
  return sanitizeUpgrades(account.upgrades ?? {}, getLevel());
}

export function getSkillPointsLeft() {
  return upgradePointsLeft(getUpgrades(), getLevel());
}

// Award XP and report what happened, so the results screen can animate
// it: where the bar started, where it ended, and every level crossed.
export async function awardXp(amount) {
  const n = Math.max(0, Math.round(amount ?? 0));
  const before = getXp();
  const from = levelFromXp(before);
  if (!account || !n) return { gained: 0, from, to: from, levels: [], points: 0 };

  let next = before + n;
  try {
    const f = await ensureFirebase();
    const live = (await f.get(f.ref(f.db, `users/${account.key}/xp`))).val() ?? 0;
    next = live + n;
    await f.set(f.ref(f.db, `users/${account.key}/xp`), next);
  } catch (e) { /* offline: keep the local total moving */ }

  account.xp = next;
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  const to = levelFromXp(next);
  const levels = [];
  for (let l = from.level + 1; l <= to.level; l++) {
    levels.push({ level: l, point: l <= MAX_SKILL_POINTS });
  }
  return {
    gained: n, from, to, levels,
    points: levels.filter((x) => x.point).length,
  };
}

// Put a point into a node.
export async function rankUpgrade(key) {
  if (!account) throw new Error("Sign in through Brothers Arcade to spend skill points.");
  const alloc = getUpgrades();
  const level = getLevel();
  if (!canRankUpgrade(alloc, key, level)) {
    throw new Error(upgradePointsLeft(alloc, level) > 0
      ? "That upgrade is already at its maximum."
      : "No skill points left — level up or reset.");
  }
  alloc[key] = (alloc[key] ?? 0) + 1;
  account.upgrades = alloc;
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  try {
    const f = await ensureFirebase();
    await f.set(f.ref(f.db, `users/${account.key}/upgrades`), alloc);
  } catch (e) { /* saved locally; syncs on the next write */ }
  return alloc;
}

// Wipe the whole allocation. Costs tags, so respeccing is a decision
// rather than something you do between every round.
export async function resetUpgrades() {
  if (!account) throw new Error("Sign in through Brothers Arcade to reset your upgrades.");
  if (getUpgradesSpent() === 0) throw new Error("You haven't spent any skill points.");
  if (getTags() < UPGRADE_RESET_COST) {
    throw new Error(`A reset costs ${UPGRADE_RESET_COST} tags.`);
  }
  const tagsNext = getTags() - UPGRADE_RESET_COST;
  account.upgrades = {};
  account.tags = tagsNext;
  localStorage.setItem(LS_NAME, JSON.stringify(account));
  try {
    const f = await ensureFirebase();
    await f.update(f.ref(f.db), {
      [`users/${account.key}/upgrades`]: null,
      [`users/${account.key}/tags`]: tagsNext,
    });
  } catch (e) { /* local copy already cleared */ }
}

export function getUpgradesSpent() {
  return upgradePointsSpent(getUpgrades());
}

export function setDnd(on) {
  localStorage.setItem(LS_DND, on ? "1" : "0");
  if (account) {
    ensureFirebase()
      .then((f) => f.set(f.ref(f.db, `users/${account.key}/dnd`), !!on))
      .catch(() => {});
  }
}

/* ---------- notification banner ---------- */

function showBanner(text, yesLabel, onYes, onNo) {
  bannerQueue.push({ text, yesLabel, onYes, onNo });
  pumpBanner();
}

function pumpBanner() {
  if (bannerBusy || !bannerQueue.length) return;
  bannerBusy = true;
  const { text, yesLabel, onYes, onNo } = bannerQueue.shift();
  const el = document.getElementById("notice");
  document.getElementById("notice-text").textContent = text;
  const yes = document.getElementById("notice-yes");
  const no = document.getElementById("notice-no");
  yes.textContent = yesLabel;
  el.hidden = false;
  el.classList.add("show");
  sfx.gearSpawn();

  const done = () => {
    el.classList.remove("show");
    setTimeout(() => { el.hidden = true; bannerBusy = false; pumpBanner(); }, 250);
    yes.onclick = no.onclick = null;
    clearTimeout(timer);
  };
  yes.onclick = () => { done(); onYes?.(); };
  no.onclick = () => { done(); onNo?.(); };
  const timer = setTimeout(done, 14000); // banners don't nag forever
}

/* ---------- live listeners: join asks, invites ---------- */

const seen = { invites: new Set() };

function startListening() {
  stopListening();
  const me = account?.key;
  if (!me) return;
  ensureFirebase().then((f) => {
    if (account?.key !== me) return;
    const un = f.onValue(f.ref(f.db, `users/${me}/invites`), (snap) => {
      const val = snap.val() ?? {};
      for (const [from, data] of Object.entries(val)) {
        const tag = `${from}:${data?.at ?? data}`;
        if (seen.invites.has(tag)) continue;
        seen.invites.add(tag);
        f.remove(f.ref(f.db, `users/${me}/invites/${from}`)).catch(() => {});
        if (!data?.code || data.kind === "duo") continue;   // (old 2v2 invites: dropped)
        // (an invite older than two minutes went stale while you were away)
        if (typeof data.at === "number" && Date.now() - data.at > 120000) continue;
        if (getDnd()) continue;
        f.get(f.ref(f.db, `users/${from}/name`)).then((s) => {
          const who = s.val() ?? "A brother";
          showBanner(`${who} invited you to their lobby`, "JOIN", async () => {
            try {
              await joinFriendLobby(String(data.code));
              window.ArcadeOverlay?.close();
            } catch (e) {
              toast(e?.message ?? "Couldn't join that lobby.");
            }
          });
        }).catch(() => {});
      }
    });
    unsubs.push(un);
  }).catch(() => {});
}

function stopListening() {
  for (const un of unsubs) { try { un(); } catch (e) {} }
  unsubs = [];
}

/* ---------- init ---------- */

export function initSocial() {
  // Show the cached Arcade account instantly; the server confirms it
  // below. A cached OLD-style account (email/password era) is dropped.
  account = null;
  try {
    const saved = JSON.parse(localStorage.getItem(LS_NAME));
    if (saved?.key && saved.arcade) account = { ...saved, dev: false };
    else if (saved) localStorage.removeItem(LS_NAME);
  } catch (e) { /* fresh device */ }
  refreshLoginButton();

  const pass = takeArcadePass();
  if (pass) {
    // Opened from Brothers Arcade: a fresh, one-use pass.
    arcadeCall({ pass })
      .then(async ({ player, presenceToken, session }) => {
        const was = account?.name;
        await adoptArcadePlayer(player, session);
        openGate();
        startArcadePresence(presenceToken);
        overlayLink.hint();
        if (was && was !== account.name) toast(`Signed in as ${account.name} (your Arcade name).`);
      })
      .catch((e) => {
        // The reason code makes a failed sign-in diagnosable from a
        // screenshot (e.g. PERMISSION_DENIED = database rules).
        const why = String(e?.code ?? e?.message ?? "unknown").replace(/[^\w:./ -]/g, "").slice(0, 60);
        console.warn("Tank Brawl: Arcade sign-in failed —", e);
        if (account?.session) {
          // Still signed in from before on this device: carry on.
          openGate();
          goOnline();
          overlayLink.start(account);
          startArcadePresence();
          overlayLink.hint();
        } else {
          gateError(why);
        }
      });
  } else if (account?.session) {
    // Opened directly: keep the saved session alive.
    openGate();
    overlayLink.hint();
    arcadeCall({ session: account.session })
      .then(({ player, session }) => adoptArcadePlayer(player, session))
      .then(() => startArcadePresence())
      .catch((e) => {
        if (e?.status === 401) { signOut(); goToArcade(); } // expired or revoked
        else if (account) { goOnline(); overlayLink.start(account); startArcadePresence(); } // offline / no server: keep the cache
      });
  } else {
    // Nobody signed in (index.html normally redirects before this).
    if (account) signOut();
    goToArcade();
  }
}
