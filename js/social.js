// ================================================================
// social.js — accounts, friends, and invitations.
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
//     status, lobby, lastSeen, dnd,   // presence
//     joinreqs: { fromKey: ts },          // "let me into your lobby"
//     invites:  { fromKey: {code, at} },  // "join my lobby"
//   }
//   names/~members/{key}: true        // everyone who has signed in
//
// FRIENDS: Brothers Arcade is a private group, so every member who has
// played Tank Brawl is everyone else's friend automatically — no
// search, no requests. The roster above is that list.
//
// Notifications surface as a drop-down banner that works on every
// screen, including mid-game.
// ================================================================

import { toast, tankSVG, hydrateTankIcons, onEnter, onLeave, paintVar, esc } from "./main.js";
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
import { ensureFirebase, joinLobby, lobbyInfo, MAX_PLAYERS } from "./online.js";
import { sfx } from "./audio.js";

const LS_NAME = "tank.account.v1";
const LS_DND = "tank.dnd.v1";
const LS_BLOCKS = "tank.blocks.v1";
const LS_VOICE = "tank.voice.v1";

// Where the Arcade lives, and the game's own sign-in route.
const ARCADE_URL = "https://brothers-arcade.netlify.app";
const LOGIN_ROUTE = "/arcade-login";
// The member roster (see the header). Nested under the existing
// `names` node so no new database rule is needed; "~" can't appear in
// an old username, so it can't collide with one. names/~arcade is the
// name index from v9.3 — read once more so members who signed in
// before the roster existed are still listed.
const ROSTER = "names/~members";
const OLD_INDEX = "names/~arcade";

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
  };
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
  return account;
}

// Forget the account on THIS device (an expired or revoked session).
// The profile stays in the cloud; the Arcade signs them straight back in.
function signOut() {
  if (account) setStatus("offline");
  stopListening();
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
    const meRef = f.ref(f.db, `users/${account.key}`);
    await f.update(meRef, {
      status: "online",
      lobby: null,
      dnd: getDnd(),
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
    const profiles = await brothers(f);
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

/* ---------- live listeners: join asks, invites ---------- */

const seen = { joinreqs: new Set(), invites: new Set() };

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
  return { key, ...s.val() };
}

// Every Brothers Arcade member who has played, except me.
async function rosterKeys(f) {
  const [roster, old] = await Promise.all([
    f.get(f.ref(f.db, ROSTER)).then((s) => s.val() ?? {}),
    f.get(f.ref(f.db, OLD_INDEX)).then((s) => s.val() ?? {}).catch(() => ({})),
  ]);
  const keys = new Set(Object.keys(roster));
  for (const byName of Object.values(old)) {
    if (byName && typeof byName === "object") for (const k of Object.keys(byName)) keys.add(k);
  }
  keys.delete(account?.key);
  return [...keys].filter((k) => k.startsWith("arc_"));
}

// The other members' profiles: online first, then most recently seen.
async function brothers(f) {
  const keys = await rosterKeys(f);
  const profiles = (await Promise.all(keys.map((k) => fetchProfile(f, k).catch(() => null))))
    .filter((p) => p && p.key !== account?.key);
  const live = (p) => (p.status && p.status !== "offline" ? 1 : 0);
  return profiles.sort((a, b) => live(b) - live(a)
    || (b.lastSeen ?? 0) - (a.lastSeen ?? 0)
    || String(a.name ?? "").localeCompare(String(b.name ?? "")));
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
    host.innerHTML = `<li class="hint">Signing in with Brothers Arcade…</li>`;
    return;
  }
  if (!host.innerHTML.trim()) host.innerHTML = `<li class="hint">Loading…</li>`;
  try {
    const f = await ensureFirebase();
    const profiles = await brothers(f);
    if (!profiles.length) {
      host.innerHTML = `<li class="hint">No one else has played yet — they'll show up here once they open Tank Brawl from the Arcade.</li>`;
      return;
    }
    host.innerHTML = profiles.map((p) => {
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
    host.innerHTML = `<li class="hint">Couldn't load your brothers — check your connection.</li>`;
  }
}

/* ---------- shared invite helpers ---------- */

// Online brothers — for the lobby invite picker.
export async function getInvitableFriends() {
  if (!account) return [];
  const f = await ensureFirebase();
  const profiles = await brothers(f);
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
          startArcadePresence();
        } else {
          gateError(why);
        }
      });
  } else if (account?.session) {
    // Opened directly: keep the saved session alive.
    openGate();
    arcadeCall({ session: account.session })
      .then(({ player, session }) => adoptArcadePlayer(player, session))
      .then(() => startArcadePresence())
      .catch((e) => {
        if (e?.status === 401) { signOut(); goToArcade(); } // expired or revoked
        else if (account) { goOnline(); startArcadePresence(); } // offline / no server: keep the cache
      });
  } else {
    // Nobody signed in (index.html normally redirects before this).
    if (account) signOut();
    goToArcade();
  }

  // Entering the social screen refreshes the friends list — and it
  // stays LIVE, re-polling every 10 seconds while you're looking.
  let liveTimer = 0;
  onEnter("screen-social", () => {
    document.getElementById("friends-list").innerHTML = "";
    renderFriends();
    liveTimer = setInterval(renderFriends, 10000);
  });
  onLeave("screen-social", () => clearInterval(liveTimer));
}
