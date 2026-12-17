// ================================================================
// social.js — accounts, friends, and invitations.
//
// ACCOUNTS LIVE ON BROTHERS ARCADE. There is no in-game sign-up or
// password any more. The Arcade opens the game with a one-time pass on
// the URL (#arcade_pass=…); index.html lifts it off the address bar,
// and the game's own server (netlify/functions/arcade-login.mjs) checks
// it with the Arcade using the secret key, then hands back the player
// and a signed session so a returning player stays signed in.
//
// A player's profile is keyed by their ARCADE id — permanent, and the
// same in every Arcade game — and their display name always follows
// their Arcade name (re-read on every launch from the Arcade):
//
//   users/{arc_<arcadeId>}: {
//     name, arcadeId, photo, emoji,   // from the Arcade
//     color, pattern, patColors,      // equipped paint
//     tags, owned, ownedPatterns,     // the shop
//     xp, upgrades,                   // progression
//     status, lobby, lastSeen, dnd,   // presence
//     friends:  { otherKey: true },
//     requests: { fromKey: ts },          // incoming friend requests
//     joinreqs: { fromKey: ts },          // "let me into your lobby"
//     invites:  { fromKey: {code, at} },  // "join my lobby"
//     importedFrom,                   // old Tank Brawl account, if any
//   }
//   names/~arcade/{nameKey}/{key}: true   // friend search by name
//
// OLD Tank Brawl accounts (email + password, keyed by username) can be
// brought over ONCE from the account panel: the old login is checked,
// its progress and friends are merged into the Arcade account, and the
// old profile is stamped movedTo so it can't be claimed twice.
//
// Notifications surface as a drop-down banner that works on every
// screen, including mid-game.
// ================================================================

import { toast, tankSVG, hydrateTankIcons, showScreen, onEnter, onLeave, paintVar, esc } from "./main.js";
import {
  SKINS, DEFAULT_SKIN, PATTERNS, DEFAULT_PATTERN, patternColors,
  isFreeSkin, skinUnlocked, lockReason,
} from "./skins.js";
import {
  levelFromXp, sanitize as sanitizeUpgrades, pointsLeft as upgradePointsLeft,
  pointsSpent as upgradePointsSpent, canRank as canRankUpgrade,
  MAX_SKILL_POINTS, RESET_COST as UPGRADE_RESET_COST,
} from "./upgrades.js";

// Reset marker. Old accounts whose stored wipeVersion is lower had
// their currency and purchases cleared; an import from one of those
// carries only XP, upgrades and friends. New Arcade accounts start
// stamped with the current version.
const WIPE_VERSION = 3;
import { ensureFirebase, joinLobby, lobbyInfo, MAX_PLAYERS } from "./online.js";
import { sfx } from "./audio.js";

const LS_NAME = "tank.account.v1";
const LS_DND = "tank.dnd.v1";
const LS_NOREQ = "tank.noreq.v1";
const LS_BLOCKS = "tank.blocks.v1";
const LS_VOICE = "tank.voice.v1";

// Where the Arcade lives, and the game's own sign-in route.
const ARCADE_URL = "https://brothers-arcade.netlify.app";
const LOGIN_ROUTE = "/arcade-login";
// Friend search index: names/~arcade/{nameKey}/{accountKey}. Nested
// under the existing `names` node so no new database rule is needed;
// "~" can't appear in an old username, so it can't collide with one.
const NAME_INDEX = "names/~arcade";

let blocks = {}; // key → true, mirrored to the account
try { blocks = JSON.parse(localStorage.getItem(LS_BLOCKS)) || {}; } catch (e) { blocks = {}; }

let account = null; // see adoptArcadePlayer for the shape
let auth = null;    // lazy Firebase Auth — ONLY for the one-time import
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

export function getNoRequests() {
  return localStorage.getItem(LS_NOREQ) === "1";
}

// ---- blocking: hides a player's text until unblocked ----
export function isBlocked(key) {
  return !!blocks[key];
}
export function setNoRequests(on) {
  localStorage.setItem(LS_NOREQ, on ? "1" : "0");
  if (account) {
    ensureFirebase()
      .then((f) => f.set(f.ref(f.db, `users/${account.key}/noRequests`), !!on))
      .catch(() => {});
  }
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

// The search key for a name: case-insensitive, and stripped of the
// characters a database key can't hold.
function nameKeyOf(name) {
  return cleanName(name).toLowerCase().replace(/[.$#[\]/]/g, "_");
}

// The account key for an Arcade player.
function arcadeKeyOf(id) {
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

// Show "Playing Tank Brawl" in the Arcade while the game is open. With
// a token (fresh from a pass) it starts a new check-in; without one the
// Arcade reuses the token it remembered on this device.
function startArcadePresence(token) {
  try {
    if (!window.ArcadeLogin?.startPresence) return;
    if (token) window.ArcadeLogin.startPresence(token);
    else window.ArcadeLogin.startPresence();
  } catch (e) { /* presence is cosmetic */ }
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
    photo: player.photo ?? null,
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
// profile on first sight, and always bring the name (and avatar) in
// line with the Arcade, re-indexing it for friend search.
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
    [`users/${key}/photo`]: player.photo ?? null,
    [`users/${key}/emoji`]: player.emoji ?? null,
    [`${NAME_INDEX}/${nameKeyOf(name)}/${key}`]: true,
  };
  if (!prof) {
    prof = {};
    updates[`users/${key}/createdAt`] = Date.now();
    updates[`users/${key}/wipeVersion`] = WIPE_VERSION;
    updates[`users/${key}/color`] = DEFAULT_SKIN;
  } else if (prof.name && nameKeyOf(prof.name) !== nameKeyOf(name)) {
    // Renamed on the Arcade: the old name stops finding them.
    updates[`${NAME_INDEX}/${nameKeyOf(prof.name)}/${key}`] = null;
  }
  // A worn colour that no longer exists (a removed special) goes back
  // to the default on the profile too, so friends see the right tank.
  if (prof.color && (!SKINS[prof.color] || SKINS[prof.color].reserved)) {
    updates[`users/${key}/color`] = DEFAULT_SKIN;
  }
  await f.update(f.ref(f.db), updates);

  account = toAccount(key, prof, { ...player, name }, session);
  saveAccount();
  // Their cloud-saved preferences come back with them.
  if (typeof prof.dnd === "boolean") localStorage.setItem(LS_DND, prof.dnd ? "1" : "0");
  if (typeof prof.noRequests === "boolean") localStorage.setItem(LS_NOREQ, prof.noRequests ? "1" : "0");
  if (prof.blocks && typeof prof.blocks === "object") {
    blocks = prof.blocks;
    try { localStorage.setItem(LS_BLOCKS, JSON.stringify(blocks)); } catch (e) {}
  }
  await goOnline();
  refreshLoginButton();
  return account;
}

// Forget the account on THIS device. The profile stays in the cloud,
// and opening the game from the Arcade signs them straight back in.
export function signOut(quiet = false) {
  if (account) setStatus("offline");
  stopListening();
  account = null;
  localStorage.removeItem(LS_NAME);
  localStorage.removeItem(LS_DND);
  localStorage.removeItem(LS_NOREQ);
  localStorage.removeItem(LS_BLOCKS);
  localStorage.removeItem(LS_VOICE);
  blocks = {};
  refreshLoginButton();
  if (!quiet) toast("Signed out on this device — open Tank Brawl from Brothers Arcade to sign back in.", 5000);
}
// Older callers used this name.
export const logout = () => signOut();

function refreshLoginButton() {
  const btn = document.getElementById("menu-login");
  if (!btn) return;
  btn.textContent = account
    ? `${account.emoji || "👤"} ${account.name}`
    : "👤 Sign in";
}

/* ---------- one-time import of an OLD Tank Brawl account ---------- */

// Firebase Auth is only loaded for this: checking an old email +
// password once, so its progress can be brought over.
async function ensureAuth() {
  if (auth) return auth;
  const f = await ensureFirebase();
  const m = await import(`${f.base}/firebase-auth.js`).catch(() => {
    throw new Error("Couldn't load the old sign-in service — check your connection.");
  });
  auth = {
    auth: m.getAuth(f.app),
    signIn: m.signInWithEmailAndPassword,
    signOut: m.signOut,
  };
  return auth;
}

function authErrorText(e) {
  const c = e?.code ?? "";
  if (c.includes("invalid-credential") || c.includes("wrong-password") || c.includes("user-not-found")) {
    return "Wrong email or password for the old account.";
  }
  if (c.includes("too-many-requests")) return "Too many attempts — wait a minute, then try again.";
  if (c.includes("invalid-email")) return "That doesn't look like an email address.";
  return e?.message ?? "Couldn't check the old account.";
}

// An old sign-in identifier: an email passes through; an old username
// resolves through the old name registry (names/{nameKey} → key).
async function resolveEmail(identifier) {
  const id = (identifier ?? "").trim();
  if (!id) throw new Error("Enter your old email or username.");
  if (id.includes("@")) return id;
  const f = await ensureFirebase();
  const legacyKey = id.toLowerCase();
  const reg = (await f.get(f.ref(f.db, `names/${legacyKey.replace(/[.$#[\]/]/g, "_")}`))).val();
  const acctKey = typeof reg === "string" ? reg : legacyKey;
  const email = (await f.get(f.ref(f.db, `users/${acctKey}/email`))).val();
  if (!email) throw new Error("No email on file for that old username — use the email instead.");
  return email;
}

// Merge an old account into the signed-in Arcade account, once. XP and
// tags add together, owned colours and patterns combine, the old
// equipped look is kept if this account is still wearing the defaults,
// and every friendship moves across (both sides).
export async function importLegacyAccount(identifier, password) {
  if (!account) throw new Error("Sign in with Brothers Arcade first.");
  if (account.importedFrom) throw new Error("This account already brought old progress over.");
  if (!password) throw new Error("Enter your old password.");
  const a = await ensureAuth();
  const email = await resolveEmail(identifier);
  let cred;
  try { cred = await a.signIn(a.auth, email, password); }
  catch (e) { throw new Error(authErrorText(e)); }

  try {
    const f = await ensureFirebase();
    const get = async (path) => (await f.get(f.ref(f.db, path))).val();
    const oldKey = await get(`uids/${cred.user.uid}`);
    if (!oldKey) throw new Error("That login has no Tank Brawl profile to bring over.");
    const old = (await get(`users/${oldKey}`)) ?? {};
    if (old.movedTo) throw new Error("That old account was already brought over to an Arcade account.");
    const mine = (await get(`users/${account.key}`)) ?? {};
    if (mine.importedFrom) throw new Error("This account already brought old progress over.");

    // Shop data from before the last wipe was already zeroed on that
    // account's side; an account that never signed in again still has
    // it on file, so honour the wipe here.
    const shopOk = (old.wipeVersion ?? 0) >= WIPE_VERSION;
    const validSkin = (id) => !!SKINS[id] && !SKINS[id].reserved;
    const owned = { ...(mine.owned ?? {}) };
    if (shopOk) for (const id of Object.keys(old.owned ?? {})) if (validSkin(id)) owned[id] = true;
    const ownedPatterns = { ...(mine.ownedPatterns ?? {}) };
    if (shopOk) for (const id of Object.keys(old.ownedPatterns ?? {})) if (PATTERNS[id]) ownedPatterns[id] = true;
    const ownsMerged = (id) => id === DEFAULT_SKIN || isFreeSkin(id) || !!owned[id];

    const u = `users/${account.key}`;
    const updates = {
      [`${u}/xp`]: (mine.xp ?? 0) + Math.max(0, old.xp ?? 0),
      [`${u}/tags`]: (mine.tags ?? 0) + (shopOk ? Math.max(0, old.tags ?? 0) : 0),
      [`${u}/owned`]: Object.keys(owned).length ? owned : null,
      [`${u}/ownedPatterns`]: Object.keys(ownedPatterns).length ? ownedPatterns : null,
      [`${u}/importedFrom`]: oldKey,
      [`users/${oldKey}/movedTo`]: account.key,
      [`users/${oldKey}/status`]: "offline",
    };
    // Skill points: keep this account's build if it has one, otherwise
    // take the old one (it's re-checked against the new level anyway).
    if (!upgradePointsSpent(mine.upgrades ?? {}) && old.upgrades) {
      updates[`${u}/upgrades`] = old.upgrades;
    }
    // The old look, if this account hasn't picked one of its own yet.
    if (shopOk && (!mine.color || mine.color === DEFAULT_SKIN) && validSkin(old.color) && ownsMerged(old.color)) {
      updates[`${u}/color`] = old.color;
    }
    if (shopOk && (!mine.pattern || mine.pattern === DEFAULT_PATTERN) && PATTERNS[old.pattern]
        && ownedPatterns[old.pattern]) {
      const cols = (Array.isArray(old.patColors) ? old.patColors : []).filter((c) => validSkin(c) && ownsMerged(c)).slice(0, 2);
      if (patternColors(old.pattern) < 2 || cols.length === 2) {
        updates[`${u}/pattern`] = old.pattern;
        updates[`${u}/patColors`] = cols;
      }
    }
    // Blocks carry over too.
    if (old.blocks && typeof old.blocks === "object") {
      for (const k of Object.keys(old.blocks)) updates[`${u}/blocks/${k}`] = true;
    }
    // Friends, on both sides. A friend who already moved to the Arcade
    // is followed to their new account; their link to the OLD key is
    // replaced with one to the new key. A friend who hasn't moved yet
    // keeps a link here, and gets the matching fix when they import.
    for (const fk of Object.keys(old.friends ?? {})) {
      const prof = await get(`users/${fk}/name`);
      if (prof == null) continue; // deleted account
      const target = (await get(`users/${fk}/movedTo`)) ?? fk;
      if (target === account.key || target === oldKey) continue;
      updates[`${u}/friends/${target}`] = true;
      updates[`users/${target}/friends/${account.key}`] = true;
      updates[`users/${target}/friends/${oldKey}`] = null;
      if (target !== fk) updates[`users/${fk}/friends/${oldKey}`] = null;
    }
    await f.update(f.ref(f.db), updates);

    // Re-read so the device shows exactly what's stored.
    const merged = (await get(`users/${account.key}`)) ?? {};
    account = toAccount(account.key, merged, {
      id: account.arcadeId, name: account.name, photo: account.photo, emoji: account.emoji,
    }, account.session);
    if (merged.blocks && typeof merged.blocks === "object") {
      blocks = merged.blocks;
      try { localStorage.setItem(LS_BLOCKS, JSON.stringify(blocks)); } catch (e) {}
    }
    saveAccount();
    try { const m = await import("./online.js"); await m.syncMyLook(); } catch (e) { /* not in a lobby */ }
    return { xp: merged.xp ?? 0, tags: merged.tags ?? 0 };
  } finally {
    // The old login is never kept around.
    try { await a.signOut(a.auth); } catch (e) { /* fine */ }
  }
}

// The account panel: who you are, where your name comes from, the
// one-time import, and signing out.
function openAccountPanel() {
  if (!account) return;
  const modal = document.getElementById("account-modal");
  if (!modal) return;
  document.getElementById("acct-who").textContent = `${account.emoji ? `${account.emoji} ` : ""}${account.name}`;
  const msg = document.getElementById("acct-msg");
  msg.textContent = "";
  const importBox = document.getElementById("acct-import");
  const importedNote = document.getElementById("acct-imported");
  const identEl = document.getElementById("acct-old-ident");
  const passEl = document.getElementById("acct-old-pass");
  const goBtn = document.getElementById("acct-import-go");
  const paintImport = () => {
    if (importBox) importBox.hidden = !!account?.importedFrom;
    if (importedNote) importedNote.hidden = !account?.importedFrom;
  };
  paintImport();
  if (identEl) identEl.value = "";
  if (passEl) passEl.value = "";
  modal.hidden = false;

  const close = () => { modal.hidden = true; cleanup(); };
  const onImport = async () => {
    msg.textContent = "";
    goBtn.disabled = true;
    try {
      const r = await importLegacyAccount(identEl.value, passEl.value);
      msg.style.color = "#4bd08a";
      msg.textContent = `Old progress brought over — you now have ${r.xp} XP and ${r.tags} tags.`;
      paintImport();
    } catch (e) {
      msg.style.color = "#ff6a4d";
      msg.textContent = e?.message ?? "Couldn't bring that account over.";
    } finally {
      goBtn.disabled = false;
      if (passEl) passEl.value = ""; // never leave a password sitting in the DOM
    }
  };
  const onLogout = () => { close(); signOut(); };

  const logoutBtn = document.getElementById("acct-logout");
  const closeBtn = document.getElementById("acct-close");
  const closeX = document.getElementById("acct-x");
  const onBackdrop = (e) => { if (e.target === modal) close(); };
  goBtn?.addEventListener("click", onImport);
  logoutBtn.addEventListener("click", onLogout);
  closeBtn.addEventListener("click", close);
  closeX?.addEventListener("click", close);
  modal.addEventListener("click", onBackdrop);
  function cleanup() {
    goBtn?.removeEventListener("click", onImport);
    logoutBtn.removeEventListener("click", onLogout);
    closeBtn.removeEventListener("click", close);
    closeX?.removeEventListener("click", close);
    modal.removeEventListener("click", onBackdrop);
    if (passEl) passEl.value = "";
  }
}

/* ---------- presence ---------- */

async function goOnline() {
  if (!account) return;
  try {
    const f = await ensureFirebase();
    const meRef = f.ref(f.db, `users/${account.key}`);
    await f.update(meRef, {
      status: "online",
      lobby: null,
      dnd: getDnd(),
      noRequests: getNoRequests(),
      lastSeen: f.serverTimestamp(),
    });
    f.onDisconnect(f.ref(f.db, `users/${account.key}/status`)).set("offline");
    f.onDisconnect(f.ref(f.db, `users/${account.key}/lobby`)).set(null);
    startListening();
    startHeartbeat();
  } catch (e) { /* offline play still works */ }
}

// Keep lastSeen fresh while the tab is active, so a friend's "last
// active" time reflects roughly when they were really last around
// (the onDisconnect leaves lastSeen at its most recent beat).
let heartbeatTimer = 0;
function startHeartbeat() {
  clearInterval(heartbeatTimer);
  const beat = () => {
    if (!account || document.hidden) return;
    ensureFirebase()
      .then((f) => f.update(f.ref(f.db, `users/${account.key}`), { lastSeen: f.serverTimestamp() }))
      .catch(() => {});
  };
  heartbeatTimer = setInterval(beat, 60000);
}

// "online" | "offline" | "lobby" | "round" (lobbyCode only matters for "lobby")
export function setStatus(status, lobbyCode = null) {
  if (!account) return;
  const key = account.key;
  ensureFirebase()
    .then((f) => f.update(f.ref(f.db, `users/${key}`), {
      status,
      lobby: status === "lobby" ? lobbyCode : null,
      lastSeen: f.serverTimestamp(),
    }))
    .catch(() => {});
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

export async function toggleInvitePanel() {
  const panel = document.getElementById("lobby-social-list");
  if (!panel.hidden) { panel.hidden = true; return; }
  const info = lobbyInfo();
  if (!account || !info) return;
  panel.hidden = false;
  panel.innerHTML = `<li class="hint">Loading friends…</li>`;
  try {
    const f = await ensureFirebase();
    const fs = await f.get(f.ref(f.db, `users/${account.key}/friends`));
    const keys = Object.keys(fs.val() ?? {});
    const profiles = (await Promise.all(keys.map((k) => fetchProfile(f, k)))).filter(Boolean);
    const invitable = profiles.filter((p) => p.status && p.status !== "offline" && p.lobby !== info.code);
    if (!invitable.length) {
      panel.innerHTML = `<li class="hint">No friends online right now.</li>`;
      return;
    }
    const room = info.players < MAX_PLAYERS;
    panel.innerHTML = invitable.map((p) => `
      <li class="friend-row" style="${paintVar(p.color)}">
        ${tankSVG({ color: p.color, pattern: p.pattern, patColors: p.patColors })}
        <span class="friend-name">${esc(p.name ?? p.key)}</span>
        <button class="btn btn-small" data-invite="${esc(p.key)}" ${room && !p.dnd ? "" : "disabled"}>
          ${!room ? "LOBBY FULL" : p.dnd ? "DND" : "INVITE"}
        </button>
      </li>`).join("");
    panel.querySelectorAll("[data-invite]").forEach((btn) => {
      const p = invitable.find((x) => x.key === btn.dataset.invite) ?? { name: "them" };
      btn.addEventListener("click", async () => {
        try {
          const f2 = await ensureFirebase();
          await f2.set(f2.ref(f2.db, `users/${btn.dataset.invite}/invites/${account.key}`), {
            code: lobbyInfo()?.code,
            at: Date.now(),
          });
          toast(`Invite sent to ${p.name}.`);
          btn.disabled = true;
          // Job done — fold the list away again. Leaving it open covers
          // the lobby roster, which is the thing you actually want to
          // watch after inviting someone: their arrival.
          panel.hidden = true;
        } catch (e) { toast("Couldn't send the invite."); }
      });
    });
  } catch (e) {
    panel.innerHTML = `<li class="hint">Couldn't load friends.</li>`;
  }
}

/* ---------- live listeners: requests, join asks, invites ---------- */

const seen = { requests: new Set(), joinreqs: new Set(), invites: new Set() };

function startListening() {
  stopListening();
  ensureFirebase().then((f) => {
    const listen = (node, handler) => {
      const un = f.onValue(f.ref(f.db, `users/${account.key}/${node}`), (snap) => {
        const val = snap.val() ?? {};
        for (const [from, data] of Object.entries(val)) {
          const tag = `${node}:${from}:${data?.at ?? data}`;
          if (seen[node].has(tag)) continue;
          seen[node].add(tag);
          handler(from, data, f);
        }
      });
      unsubs.push(un);
    };

    listen("requests", (from, _d, fb2) => {
      if (getDnd() || getNoRequests()) return; // silent — the tab still lists them
      fb2.get(fb2.ref(fb2.db, `users/${from}/name`)).then((s) => {
        const who = s.val() ?? from;
        showBanner(`${who} wants to be your friend`, "ACCEPT", () => {
          fb2.update(fb2.ref(fb2.db), {
            [`users/${account.key}/friends/${from}`]: true,
            [`users/${from}/friends/${account.key}`]: true,
            [`users/${account.key}/requests/${from}`]: null,
          }).catch(() => {});
          toast(`You and ${who} are friends now.`);
        }, () => {
          fb2.remove(fb2.ref(fb2.db, `users/${account.key}/requests/${from}`)).catch(() => {});
        });
      });
    });

    listen("joinreqs", (from, _d, fb2) => {
      if (getDnd()) return; // join requests don't come through on DND
      const info = lobbyInfo();
      fb2.remove(fb2.ref(fb2.db, `users/${account.key}/joinreqs/${from}`)).catch(() => {});
      if (!info) return; // not in a lobby any more — nothing to offer
      fb2.get(fb2.ref(fb2.db, `users/${from}/name`)).then((s) => {
        const who = s.val() ?? from;
        // Accept walks them STRAIGHT into the lobby — no second
        // handshake on their side.
        showBanner(`${who} wants to join your lobby`, "ACCEPT", () => {
          if (!lobbyInfo()) { toast("You're not in a lobby any more."); return; }
          if (lobbyInfo().players >= MAX_PLAYERS) { toast("Your lobby is full."); return; }
          fb2.set(fb2.ref(fb2.db, `users/${from}/invites/${account.key}`), {
            code: lobbyInfo().code,
            at: Date.now(),
            auto: true, // they asked — accepting means they're IN
          }).catch(() => {});
        });
      });
    });

    listen("invites", (from, data, fb2) => {
      fb2.remove(fb2.ref(fb2.db, `users/${account.key}/invites/${from}`)).catch(() => {});
      if (!data?.code) return;
      if (data.auto) {
        // This is the answer to OUR join request — straight in.
        joinLobby(String(data.code))
          .then(() => toast("They accepted — you're in!"))
          .catch((e) => toast(e?.message ?? "Couldn't join that lobby."));
        return;
      }
      fb2.get(fb2.ref(fb2.db, `users/${from}/name`)).then((s) => {
        const who = s.val() ?? from;
        // Team invites belonged to 2v2, which no longer exists. An old
        // one still sitting in the database is silently dropped rather
        // than offered.
        if (data.kind === "duo") return;
        showBanner(`${who} invited you to lobby ${data.code}`, "JOIN", async () => {
          try {
            await joinLobby(String(data.code));
          } catch (e) {
            toast(e?.message ?? "Couldn't join that lobby.");
          }
        });
      });
    });
  }).catch(() => {});
}

function stopListening() {
  for (const un of unsubs) { try { un(); } catch (e) {} }
  unsubs = [];
}

/* ---------- the Social screen ---------- */

async function fetchProfile(f, key) {
  const s = await f.get(f.ref(f.db, `users/${key}`));
  if (!s.exists()) return null;
  const p = { key, ...s.val() };
  // An old account that was brought over to Brothers Arcade: show (and
  // link to) the account it moved to instead.
  if (p.movedTo && p.movedTo !== key) {
    const n = await f.get(f.ref(f.db, `users/${p.movedTo}`));
    if (n.exists()) return { key: p.movedTo, movedFrom: key, ...n.val() };
  }
  return p;
}

// If a friend's old account moved to the Arcade, point my link at the
// new account so the list (and invites) follow them. Best-effort.
function repairMovedFriends(f, profiles) {
  const updates = {};
  for (const p of profiles) {
    if (!p?.movedFrom || !account) continue;
    updates[`users/${account.key}/friends/${p.movedFrom}`] = null;
    updates[`users/${account.key}/friends/${p.key}`] = true;
    updates[`users/${p.key}/friends/${account.key}`] = true;
  }
  if (Object.keys(updates).length) f.update(f.ref(f.db), updates).catch(() => {});
}

// Name + Arcade emoji for a list row, escaped for markup.
function nameHtml(p) {
  const emoji = p?.emoji ? `${esc(p.emoji)} ` : "";
  return `${emoji}${esc(p?.name ?? p?.key ?? "Player")}`;
}

// A short "time since" for a past epoch-ms timestamp.
function relTime(ts) {
  if (!ts) return null;
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 45) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  const w = Math.floor(d / 7);
  if (w < 5) return `${w}w ago`;
  return "a while ago";
}

function statusLabel(p) {
  if (!p || p.status === "offline" || !p.status) {
    const seen = relTime(p?.lastSeen);
    return ["offline", seen ? `Last seen ${seen}` : "Offline"];
  }
  if (p.status === "round") return ["round", "In a round"];
  if (p.status === "lobby") return ["lobby", "In a lobby"];
  return ["online", "Online"];
}

async function renderFriends() {
  const host = document.getElementById("friends-list");
  if (!account) {
    host.innerHTML = `<li class="hint">Open Tank Brawl from Brothers Arcade to sign in and make friends.</li>`;
    return;
  }
  host.innerHTML = `<li class="hint">Loading…</li>`;
  try {
    const f = await ensureFirebase();
    const fs = await f.get(f.ref(f.db, `users/${account.key}/friends`));
    const keys = Object.keys(fs.val() ?? {});
    if (!keys.length) {
      host.innerHTML = `<li class="hint">No friends yet — try the ADD FRIENDS tab.</li>`;
      return;
    }
    const profiles = (await Promise.all(keys.map((k) => fetchProfile(f, k))))
      .filter((p) => p && p.key !== account.key);
    repairMovedFriends(f, profiles);
    // A friend reached through both their old and new key shows once.
    const seenKeys = new Set();
    host.innerHTML = profiles.filter((p) => !seenKeys.has(p.key) && seenKeys.add(p.key)).map((p) => {
      const [cls, label] = statusLabel(p);
      const canAsk = cls === "lobby" && !p.dnd;
      const why = p.dnd ? " · Do Not Disturb" : "";
      return `
        <li class="friend-row" style="${paintVar(p.color)}">
          ${tankSVG({ color: p.color, pattern: p.pattern, patColors: p.patColors })}
          <span class="friend-name">${nameHtml(p)}
            <em class="status status-${cls}">● ${label}${why}</em></span>
          <button class="btn btn-small" data-ask="${esc(p.key)}" ${canAsk ? "" : "disabled"}>
            ASK TO JOIN
          </button>
        </li>`;
    }).join("");

    host.querySelectorAll("[data-ask]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const f2 = await ensureFirebase();
          await f2.set(f2.ref(f2.db, `users/${btn.dataset.ask}/joinreqs/${account.key}`), Date.now());
          toast("Asked to join — waiting on them.");
        } catch (e) { toast("Couldn't send the request."); }
      });
    });
  } catch (e) {
    host.innerHTML = `<li class="hint">Couldn't load friends — check your connection.</li>`;
  }
}

async function renderRequests() {
  const host = document.getElementById("requests-list");
  if (!account) {
    host.innerHTML = `<li class="hint">Open Tank Brawl from Brothers Arcade to sign in first.</li>`;
    return;
  }
  host.innerHTML = `<li class="hint">Loading…</li>`;
  try {
    const f = await ensureFirebase();
    const rs = await f.get(f.ref(f.db, `users/${account.key}/requests`));
    const keys = Object.keys(rs.val() ?? {});
    if (!keys.length) {
      host.innerHTML = `<li class="hint">No pending requests.</li>`;
      return;
    }
    const profiles = await Promise.all(keys.map((k) => fetchProfile(f, k)));
    host.innerHTML = profiles.map((p, i) => {
      const key = keys[i];
      return `
        <li class="friend-row" style="${paintVar(p?.color)}">
          ${tankSVG({ color: p?.color, pattern: p?.pattern, patColors: p?.patColors })}
          <span class="friend-name">${nameHtml(p ?? { name: key })}</span>
          <button class="btn btn-small" data-req-yes="${esc(key)}">ACCEPT</button>
          <button class="btn btn-small" data-req-no="${esc(key)}">DECLINE</button>
        </li>`;
    }).join("");

    host.querySelectorAll("[data-req-yes]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const from = btn.dataset.reqYes;
        try {
          const f2 = await ensureFirebase();
          await f2.update(f2.ref(f2.db), {
            [`users/${account.key}/friends/${from}`]: true,
            [`users/${from}/friends/${account.key}`]: true,
            [`users/${account.key}/requests/${from}`]: null,
          });
          toast("Friend added.");
        } catch (e) { toast("Couldn't accept — connection?"); }
        renderRequests();
      });
    });
    host.querySelectorAll("[data-req-no]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const f2 = await ensureFirebase();
          await f2.remove(f2.ref(f2.db, `users/${account.key}/requests/${btn.dataset.reqNo}`));
        } catch (e) {}
        renderRequests();
      });
    });
  } catch (e) {
    host.innerHTML = `<li class="hint">Couldn't load requests — check your connection.</li>`;
  }
}

// Find players by their Arcade name. Names aren't unique on the Arcade,
// so every account currently using that name is listed (with its emoji
// to tell them apart), each with its own Add button.
async function searchPlayer() {
  const raw = document.getElementById("friend-search").value;
  const out = document.getElementById("friend-results");
  if (!raw.trim()) { out.innerHTML = `<li class="hint">Type a player's Arcade name.</li>`; return; }
  if (!account) { out.innerHTML = `<li class="hint">Open Tank Brawl from Brothers Arcade to sign in first.</li>`; return; }
  const q = cleanName(raw);
  out.innerHTML = `<li class="hint">Searching…</li>`;
  try {
    const f = await ensureFirebase();
    const idx = (await f.get(f.ref(f.db, `${NAME_INDEX}/${nameKeyOf(q)}`))).val() ?? {};
    const keys = Object.keys(idx);
    const others = keys.filter((k) => k !== account.key);
    if (!others.length) {
      out.innerHTML = keys.includes(account.key)
        ? `<li class="hint">That's you.</li>`
        : `<li class="hint">No player named "${esc(q)}".</li>`;
      return;
    }
    const profiles = (await Promise.all(others.map((k) => fetchProfile(f, k))))
      // The index can lag a rename by one launch — only list a profile
      // that really goes by this name now.
      .filter((p) => p && p.key !== account.key && nameKeyOf(p.name ?? "") === nameKeyOf(q));
    if (!profiles.length) { out.innerHTML = `<li class="hint">No player named "${esc(q)}".</li>`; return; }
    const friendsNow = (await f.get(f.ref(f.db, `users/${account.key}/friends`))).val() ?? {};
    out.innerHTML = profiles.map((p) => {
      const already = !!friendsNow[p.key];
      const blocked = (p.dnd || p.noRequests) && !already;
      const blockLabel = p.noRequests ? "REQUESTS OFF" : "DO NOT DISTURB";
      return `
      <li class="friend-row" style="${paintVar(p.color)}">
        ${tankSVG({ color: p.color, pattern: p.pattern, patColors: p.patColors })}
        <span class="friend-name">${nameHtml(p)}</span>
        <button class="btn btn-small" data-add="${esc(p.key)}" ${already || blocked ? "disabled" : ""}>
          ${already ? "FRIENDS ✓" : blocked ? blockLabel : "ADD FRIEND"}
        </button>
      </li>`;
    }).join("");
    out.querySelectorAll("[data-add]").forEach((btn) => {
      const p = profiles.find((x) => x.key === btn.dataset.add);
      btn.addEventListener("click", async () => {
        try {
          await f.set(f.ref(f.db, `users/${p.key}/requests/${account.key}`), Date.now());
          toast(`Friend request sent to ${p.name ?? "them"}.`);
          btn.disabled = true;
        } catch (e) { toast("Couldn't send the request."); }
      });
    });
  } catch (e) {
    out.innerHTML = `<li class="hint">Search failed — check your connection.</li>`;
  }
}

/* ---------- shared invite helpers ---------- */

// Online, non-DND friends — for the lobby invite picker.
export async function getInvitableFriends() {
  if (!account) return [];
  const f = await ensureFirebase();
  const fs = await f.get(f.ref(f.db, `users/${account.key}/friends`));
  const keys = Object.keys(fs.val() ?? {});
  const profiles = (await Promise.all(keys.map((k) => fetchProfile(f, k)))).filter(Boolean);
  return profiles.filter((p) => p.status && p.status !== "offline");
}

// Drop an invite in a friend's inbox. `code` is the lobby code to join
// on accept.
export async function sendInvite(friendKey, code, kind = null) {
  if (!account) throw new Error("Sign in through Brothers Arcade first.");
  const f = await ensureFirebase();
  await f.set(f.ref(f.db, `users/${friendKey}/invites/${account.key}`), {
    code, at: Date.now(), ...(kind ? { kind } : {}),
  });
}

/* ---------- host's in-lobby invite panel ---------- */

/* ---------- init ---------- */

export function initSocial() {
  // Show the cached Arcade account instantly; the server confirms it
  // below. A cached OLD-style account (email/password era) is dropped:
  // those sign-ins don't exist any more.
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
        startArcadePresence(presenceToken);
        toast(was && was !== account.name
          ? `Signed in as ${account.name} (your Arcade name).`
          : `Signed in as ${account.name}.`);
      })
      .catch(() => {
        toast("Brothers Arcade sign-in didn't go through — open Tank Brawl from the Arcade again.", 5000);
        if (account) { goOnline(); startArcadePresence(); }
      });
  } else if (account?.session) {
    // Opened directly: keep the saved session alive.
    arcadeCall({ session: account.session })
      .then(({ player, session }) => adoptArcadePlayer(player, session))
      .then(() => startArcadePresence())
      .catch((e) => {
        if (e?.status === 401) signOut(); // expired or revoked
        else if (account) { goOnline(); startArcadePresence(); } // offline / no server: keep the cache
      });
  } else if (account) {
    signOut(true); // a cache without a session can't be confirmed
  }

  document.getElementById("menu-login").addEventListener("click", () => {
    if (account) openAccountPanel();
    else showScreen("screen-login");
  });
  const arcadeLink = document.getElementById("arcade-open");
  if (arcadeLink) arcadeLink.href = ARCADE_URL;

  // Social screen tabs: Friends | Requests | Add Friends
  const tabs = {
    friends: [document.getElementById("tab-friends"), document.getElementById("panel-friends")],
    requests: [document.getElementById("tab-requests"), document.getElementById("panel-requests")],
    add: [document.getElementById("tab-addfriends"), document.getElementById("panel-addfriends")],
  };
  const show = (which) => {
    for (const [name, [tab, panel]] of Object.entries(tabs)) {
      const on = name === which;
      panel.hidden = !on;
      tab.classList.toggle("is-on", on);
    }
    if (which === "friends") renderFriends();
    if (which === "requests") renderRequests();
  };
  tabs.friends[0].addEventListener("click", () => show("friends"));
  tabs.requests[0].addEventListener("click", () => show("requests"));
  tabs.add[0].addEventListener("click", () => show("add"));
  document.getElementById("friend-search-btn").addEventListener("click", searchPlayer);
  document.getElementById("friend-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") searchPlayer();
  });

  // Entering the social screen refreshes the friends list — and it
  // stays LIVE, re-polling every 10 seconds while you're looking.
  let liveTimer = 0;
  onEnter("screen-social", () => {
    show("friends");
    liveTimer = setInterval(() => {
      if (!document.getElementById("panel-friends").hidden) renderFriends();
    }, 10000);
  });
  onLeave("screen-social", () => clearInterval(liveTimer));
}
