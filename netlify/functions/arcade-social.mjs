// ================================================================
// arcade-social — Tank Brawl's server side of the Brothers Arcade
// overlay: the member list, the messages, "Playing", and the Arcade's
// events. Runs on Netlify next to arcade-login.mjs and uses the same
// secret (ARCADE_LOGIN_KEY, an environment variable — never in the page).
//
// Tank Brawl has no always-on server, so this function is the part of
// one that talks to the Arcade, and Firebase is the live line to the
// pages: whatever the pages must hear about at once (a message, a read
// receipt, "is typing") is written into the database where they listen:
//
//   dms/ax~{a}~{b}: { last, read: { key: {id, at} }, typing: { key: time } }
//   dmlog/ax~{a}~{b}/{id, 15 digits}: { id, from, to, text, at, via? }
//
// ({a}, {b} = the two players' arc_<Arcade id> keys, sorted.) The
// messages themselves are the ARCADE's — one conversation per pair, the
// same in its Chat tab and in every Arcade game; the log above is only
// the relay of new ones.
//
// POST /arcade-presence
//   { token, stop: true }  the page is closing (its goodbye beacon):
//                          DELETE /api/presence → "Playing" ends now. 204.
//   { session }            the Arcade's member list, for the overlay's
//                          friends list (every member, with name, photo,
//                          emoji, online, game). Also catches up on any
//                          event the Events URL missed.
// POST /arcade-messages    { session, op, ... } — acts for the player the
//                          session belongs to, never anyone else:
//   op "send"    { to, text, online? } → { msg }
//   op "invite"  { to, online? }    → { msg } — the invite to my lobby is a
//                                     message from me, exactly
//                                     "<my name> invited you to play Tank Brawl"
//   (online: the page saw them online — here, in another game or on the
//    Arcade. Then, or when the Arcade's member list says so, the message
//    goes with "notify": false: only offline players get a phone
//    notification.)
//   op "history" { with, before? }  → { messages, more, seen }
//   op "read"    { with }           → { upTo, at } | {}
//   op "typing"  { to, stop? }      → {}
//   op "unread"                     → { unread: { key: n } }
//   op "import"                     → brings Tank Brawl's own old
//                                     messages (v9.5) to the Arcade, once
//   (to / with: an Arcade member id)
// POST /arcade-events      the Arcade's Events URL (signed with the key):
//                          messages sent, read and typed anywhere → the
//                          relay above. 204.
// ================================================================

import { createHmac, timingSafeEqual } from "node:crypto";

const ARCADE_URL = "https://brothers-arcade.netlify.app";
// (the game's Realtime Database — public, like js/firebase-config.js)
const DB_URL = (process.env.FIREBASE_DATABASE_URL || "https://tank-brawl-49249-default-rtdb.firebaseio.com").replace(/\/+$/, "");
const OWN_GAME = /^tank\s*brawls?$/i;
const GAME_NAME = "Tank Brawl";
const MEMBERS_TTL_MS = 15000;
const CATCH_UP_EVERY_MS = 30000;

function secret() {
  return process.env.ARCADE_LOGIN_KEY
    || globalThis.Netlify?.env?.get?.("ARCADE_LOGIN_KEY")
    || "";
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// The player a sign-in session belongs to (arcade-login.mjs signs it),
// or null. { id, name, … } — id is their Arcade member id.
function sessionPlayer(token, key) {
  if (typeof token !== "string" || token.length > 8192) return null;
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return null;
  const want = createHmac("sha256", key).update(payload).digest();
  let got;
  try { got = Buffer.from(mac, "base64url"); } catch { return null; }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data || typeof data.exp !== "number" || data.exp <= Date.now() || data.id == null) return null;
    return { ...data, id: String(data.id) };
  } catch { return null; }
}

// The same key the page uses for a player (js/social.js arcadeKeyOf).
const keyOf = (id) => `arc_${String(id).replace(/[.$#[\]/\u0000-\u001f\u007f]/g, "_")}`;
const pairOf = (a, b) => (a < b ? `ax~${a}~${b}` : `ax~${b}~${a}`);
const pad = (id) => String(id).padStart(15, "0");

// An Arcade picture the page can load: a full address, an address on
// the Arcade's own site, or a whole data: image.
function photoUrl(p) {
  if (typeof p !== "string" || !(p = p.trim())) return null;
  if (/^data:image\//i.test(p)) return p.length <= 1_500_000 ? p : null;
  if (p.length > 2048) return null;
  try {
    const u = new URL(p, `${ARCADE_URL}/`);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch { return null; }
}

/* ---------- the Arcade ---------- */

async function arcade(method, path, body, key) {
  const r = await fetch(`${ARCADE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout?.(9000),
  });
  if (r.status === 204) return {};
  let data = null;
  try { data = await r.json(); } catch { /* no body */ }
  if (!r.ok) {
    const e = new Error(data?.error || `The Brothers Arcade answered ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return data ?? {};
}

// What the player sees for an Arcade error.
function errorOut(e) {
  if (e?.status === 429) return json({ error: "Slow down a little" }, 429);
  if (e?.status === 404) return json({ error: "They are not in the Brothers Arcade" }, 404);
  if (e?.status && e.status < 500 && e.status !== 401) return json({ error: e.message }, 400);
  if (e?.status === 401) console.log("Arcade messages: the Arcade didn't accept the key");
  return json({ error: "The Brothers Arcade could not be reached — try again" }, 502);
}

// An Arcade message as the page sees it: players by their keys here, and
// "from Fate" (via) when it was written in another Arcade game.
function msgOut(m) {
  if (!m || m.id == null) return null;
  return {
    id: Number(m.id),
    from: keyOf(m.from),
    to: keyOf(m.to),
    text: String(m.text ?? ""),
    at: Number(m.at) || 0,
    ...(typeof m.game === "string" && m.game && !OWN_GAME.test(m.game) ? { via: m.game.slice(0, 60) } : {}),
  };
}

/* ---------- the database (the live line to the pages) ---------- */

async function dbGet(path) {
  const r = await fetch(`${DB_URL}/${path}.json`, { signal: AbortSignal.timeout?.(8000) });
  if (!r.ok) throw new Error(`database ${r.status}`);
  return r.json();
}
async function dbPatch(updates) {
  if (!Object.keys(updates).length) return;
  const r = await fetch(`${DB_URL}/.json`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
    signal: AbortSignal.timeout?.(8000),
  });
  if (!r.ok) throw new Error(`database ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// Events (or our own sends / reads / typing) → the writes that put them
// in front of the pages.
function relay(events) {
  const up = {};
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "dm" && ev.msg) {
      const m = msgOut(ev.msg);
      if (!m) continue;
      const pair = pairOf(m.from, m.to);
      up[`dmlog/${pair}/${pad(m.id)}`] = m;
      const last = up[`dms/${pair}/last`];
      if (!last || last.id < m.id) up[`dms/${pair}/last`] = m;
      up[`dms/${pair}/typing/${m.from}`] = null;          // (their message ends their "typing")
    } else if (ev.type === "read" && ev.by != null && ev.with != null && Number.isFinite(Number(ev.upTo))) {
      const by = keyOf(ev.by), w = keyOf(ev.with);
      up[`dms/${pairOf(by, w)}/read/${by}`] = { id: Number(ev.upTo), at: Number(ev.at) || Date.now() };
    } else if (ev.type === "typing" && ev.from != null && ev.to != null) {
      const from = keyOf(ev.from), to = keyOf(ev.to);
      up[`dms/${pairOf(from, to)}/typing/${from}`] = ev.stop ? null : Date.now();
    }
  }
  return up;
}

/* ---------- the member list, and catching up on events ---------- */

// (kept between calls while this function instance stays warm)
let membersCache = { at: 0, members: null };
let caughtUpAt = 0;

function cleanMembers(body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.members) ? body.members : [];
  const out = [];
  for (const m of list) {
    if (!m || (typeof m.id !== "string" && typeof m.id !== "number")) continue;
    const g = typeof m.game === "string" ? m.game : typeof m.game?.name === "string" ? m.game.name : "";
    const game = g.trim().slice(0, 60) || null;
    out.push({
      id: String(m.id).slice(0, 128),
      key: keyOf(m.id),
      name: typeof m.name === "string" && m.name.trim() ? m.name.trim().slice(0, 60) : "Member",
      photo: photoUrl(m.photo),
      emoji: typeof m.emoji === "string" && m.emoji.trim() ? m.emoji.trim().slice(0, 16) : null,
      online: m.online === true || (m.online === undefined && !!game),
      game,
    });
    if (out.length >= 500) break;
  }
  return out;
}

async function members(key) {
  if (membersCache.members && Date.now() - membersCache.at < MEMBERS_TTL_MS) return membersCache.members;
  try {
    const r = await fetch(`${ARCADE_URL}/api/presence`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout?.(8000),
    });
    if (r.ok) {
      const body = await r.json().catch(() => null);
      membersCache = { at: Date.now(), members: cleanMembers(body) };
      const on = membersCache.members.filter((m) => m.online);
      // (visible in Netlify → Logs → Functions → arcade-social; no secrets)
      console.log(`Arcade members: HTTP ${r.status}, ${membersCache.members.length} members, ${on.length} online`
        + (on.length ? ` (${on.map((m) => `${m.name}${m.game ? `: ${m.game}` : ""}`).join(", ").slice(0, 300)})` : ""));
    } else {
      console.log(`Arcade members: HTTP ${r.status} — ${r.status === 404 ? "the Arcade doesn't have GET /api/presence" : r.status === 401 ? "the Arcade didn't accept the key" : "error"}`);
      if (r.status < 500) membersCache = { at: Date.now(), members: [] };
    }
  } catch (e) { console.log(`Arcade members: unreachable (${e?.message ?? e})`); }
  return membersCache.members ?? [];
}

// Events the Events URL didn't bring (a delivery failed, or it isn't set
// yet): fetched after the last one handled, which is kept in the database
// (names/~events). The very first time it only notes where the events
// are up to — nothing old is replayed.
async function catchUp(key) {
  if (Date.now() - caughtUpAt < CATCH_UP_EVERY_MS) return;
  caughtUpAt = Date.now();
  try {
    const mark = await dbGet("names/~events").catch(() => null);
    let seq = Number(mark?.seq);
    const first = !Number.isFinite(seq);
    if (first) seq = 0;
    for (let page = 0; page < 10; page++) {
      const r = await arcade("GET", `/api/messages/events?after=${seq}`, null, key);
      const evs = Array.isArray(r.events) ? r.events : [];
      const top = Math.max(seq, Number(r.last) || 0, ...evs.map((e) => Number(e.seq) || 0));
      if (!first) await dbPatch(relay(evs.filter((e) => e.type !== "typing")));
      seq = top;
      if (first || evs.length < 200) break;
    }
    await dbPatch({ "names/~events": { seq, at: Date.now() } });
  } catch (e) {
    if (e?.status !== 404) console.log(`Arcade events: couldn't catch up (${e?.message ?? e})`);
  }
}

/* ---------- Tank Brawl's own old messages (v9.5), to the Arcade once ---------- */

async function importOld(key) {
  const done = await dbGet("names/~import").catch(() => null);
  if (done) return { already: true };
  const keys = new Set(Object.keys((await dbGet("names/~members")) ?? {}));
  for (const byName of Object.values((await dbGet("names/~arcade").catch(() => null)) ?? {})) {
    if (byName && typeof byName === "object") for (const k of Object.keys(byName)) keys.add(k);
  }
  const ids = new Map();
  await Promise.all([...keys].filter((k) => k.startsWith("arc_")).map(async (k) => {
    const id = await dbGet(`users/${k}/arcadeId`).catch(() => null);
    if (typeof id === "string" && id) ids.set(k, id);
  }));
  const linked = [...ids.keys()].sort();
  const msgs = [];
  const pairs = [];
  for (let i = 0; i < linked.length; i++) for (let j = i + 1; j < linked.length; j++) pairs.push(`${linked[i]}~${linked[j]}`);
  for (let i = 0; i < pairs.length; i += 10) {
    await Promise.all(pairs.slice(i, i + 10).map(async (pair) => {
      const [log, read] = await Promise.all([
        dbGet(`dmlog/${pair}`).catch(() => null),
        dbGet(`dms/${pair}/read`).catch(() => null),
      ]);
      for (const [id, m] of Object.entries(log ?? {})) {
        if (!m || !ids.has(m.from) || !ids.has(m.to) || typeof m.text !== "string" || !m.text.trim()) continue;
        const r = read?.[m.to];
        msgs.push({
          from: ids.get(m.from), to: ids.get(m.to), text: m.text.slice(0, 1000), at: Number(m.at) || 0,
          ...(r && Number(r.id) >= Number(id) && r.at ? { readAt: Number(r.at) } : {}),
        });
      }
    }));
  }
  msgs.sort((a, b) => a.at - b.at);
  let imported = 0, skipped = 0;
  for (let i = 0; i < msgs.length; i += 500) {
    const r = await arcade("POST", "/api/messages/import", { messages: msgs.slice(i, i + 500) }, key);
    imported += r.imported || 0; skipped += r.skipped || 0;
  }
  await dbPatch({ "names/~import": { at: Date.now(), imported, skipped, found: msgs.length } });
  console.log(`Old messages brought to the Arcade: ${imported} (${skipped} already there)`);
  return { imported, skipped };
}

/* ---------- sending: phone notifications only for offline players ---------- */

// The same cleaning as the page's account name (js/social.js cleanName):
// an invite is recognised by "<sender's name> invited you to play …", so
// the name in it must be the one the overlays show.
function cleanName(name) {
  const s = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return Array.from(s).slice(0, 32).join("") || "Player";
}

// Online anywhere: the page says so (it sees Tank Brawl's own players
// live), or the Arcade's member list (still warm here) does.
function isOnline(to, pageSays) {
  if (pageSays === true) return true;
  const m = membersCache.members && Date.now() - membersCache.at < 60000
    ? membersCache.members.find((x) => x.id === to) : null;
  return !!m?.online;
}

// POST /api/messages, with "notify": false when they're online. An Arcade
// that refuses the field (a 400 that isn't one of its own errors) gets the
// message again without it.
async function sendMessage(as, to, text, notify, key) {
  try {
    return await arcade("POST", "/api/messages", notify ? { as, to, text } : { as, to, text, notify: false }, key);
  } catch (e) {
    if (notify || e?.status !== 400 || /say something|yourself/i.test(e?.message || "")) throw e;
    return arcade("POST", "/api/messages", { as, to, text }, key);
  }
}

/* ---------- the routes ---------- */

async function presenceRoute(body, key) {
  // The game is closing: "Playing" ends now.
  if (body?.stop && typeof body.token === "string" && body.token && body.token.length <= 4096) {
    try {
      await fetch(`${ARCADE_URL}/api/presence`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: body.token }),
        signal: AbortSignal.timeout?.(8000),
      });
    } catch { /* the Arcade's own timeout ends it instead */ }
    return new Response(null, { status: 204 });
  }
  if (typeof body?.session === "string") {
    if (!key) return json({ error: "not_configured" }, 500);
    if (!sessionPlayer(body.session, key)) return json({ error: "invalid_session" }, 401);
    const [list] = await Promise.all([members(key), catchUp(key)]);
    return json({ members: list });
  }
  return json({ error: "bad_request" }, 400);
}

async function messagesRoute(body, key) {
  if (!key) return json({ error: "not_configured" }, 500);
  const me = sessionPlayer(body?.session, key);
  if (!me) return json({ error: "Open Tank Brawl from the Brothers Arcade again" }, 401);
  const as = me.id;
  const other = (v) => (typeof v === "string" || typeof v === "number") && String(v) && String(v).length <= 128 ? String(v) : null;
  try {
    switch (body.op) {
      case "send":
      case "invite": {
        const to = other(body.to);
        if (!to || to === as) return json({ error: "They are not in the Brothers Arcade" }, 400);
        const text = body.op === "invite"
          ? `${cleanName(me.name)} invited you to play ${GAME_NAME}`
          : String(body.text ?? "").slice(0, 4000);
        const r = await sendMessage(as, to, text, !isOnline(to, body.online), key);
        const m = msgOut(r.msg);
        if (!m) return json({ error: "The Brothers Arcade could not be reached — try again" }, 502);
        // (straight to the pages here too — the Arcade's event will say the same)
        await dbPatch(relay([{ type: "dm", msg: r.msg }])).catch((e) => console.log(`relay: ${e.message}`));
        return json({ msg: m });
      }
      case "history": {
        const w = other(body.with);
        if (!w) return json({ error: "They are not in the Brothers Arcade" }, 400);
        const q = new URLSearchParams({ as, with: w, limit: "60" });
        if (Number.isInteger(body.before)) q.set("before", String(body.before));
        const r = await arcade("GET", `/api/messages?${q}`, null, key);
        const messages = (Array.isArray(r.messages) ? r.messages : []).map(msgOut).filter(Boolean);
        const seen = r.seen && Number.isFinite(Number(r.seen.id)) ? { id: Number(r.seen.id), at: Number(r.seen.at) || 0 } : null;
        return json({ messages, more: !!r.more, seen });
      }
      case "read": {
        const w = other(body.with);
        if (!w) return json({ error: "They are not in the Brothers Arcade" }, 400);
        const r = await arcade("POST", "/api/messages/read", { as, with: w }, key);
        if (r.upTo != null) {
          await dbPatch(relay([{ type: "read", by: as, with: w, upTo: r.upTo, at: r.at }])).catch(() => {});
          return json({ upTo: Number(r.upTo), at: Number(r.at) || Date.now() });
        }
        return json({});
      }
      case "typing": {
        const to = other(body.to);
        if (!to) return json({});
        await Promise.all([
          arcade("POST", "/api/messages/typing", { as, to, stop: !!body.stop }, key).catch(() => {}),
          dbPatch(relay([{ type: "typing", from: as, to, stop: !!body.stop }])).catch(() => {}),
        ]);
        return json({});
      }
      case "unread": {
        const r = await arcade("GET", `/api/messages/unread?${new URLSearchParams({ as })}`, null, key);
        const unread = {};
        for (const [id, n] of Object.entries(r.unread ?? {})) if (Number(n) > 0) unread[keyOf(id)] = Number(n);
        return json({ unread });
      }
      case "import":
        return json(await importOld(key));
      default:
        return json({ error: "bad_request" }, 400);
    }
  } catch (e) {
    return errorOut(e);
  }
}

// The Arcade's Events URL: signed with this game's key over
// "<timestamp>.<raw body>"; a timestamp more than 5 minutes off is refused.
async function eventsRoute(raw, req, key) {
  if (!key) return new Response(null, { status: 404 });
  const ts = req.headers.get("x-arcade-timestamp") ?? "";
  const sig = req.headers.get("x-arcade-signature") ?? "";
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(Date.now() - t) > 5 * 60_000) return new Response(null, { status: 401 });
  const want = `sha256=${createHmac("sha256", key).update(`${ts}.${raw}`).digest("hex")}`;
  if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return new Response(null, { status: 401 });
  let body;
  try { body = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }
  const events = Array.isArray(body?.events) ? body.events : [];
  try {
    await dbPatch(relay(events));
    const seqs = events.map((e) => Number(e?.seq)).filter(Number.isFinite);
    if (seqs.length) {
      // (the catch-up mark moves on only past a run with no gap)
      const mark = await dbGet("names/~events").catch(() => null);
      const at = Number(mark?.seq);
      if (Number.isFinite(at)) {
        let s = at;
        for (const q of [...seqs].sort((a, b) => a - b)) if (q === s + 1) s = q;
        if (s > at) await dbPatch({ "names/~events": { seq: s, at: Date.now() } });
      }
    }
  } catch (e) {
    console.log(`Arcade events: couldn't pass them on (${e?.message ?? e})`);
    return new Response(null, { status: 500 });   // (the Arcade tries once more)
  }
  return new Response(null, { status: 204 });
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const key = secret();
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const raw = await req.text();
  if (path.endsWith("/arcade-events")) return eventsRoute(raw, req, key);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "bad_request" }, 400); }
  if (path === "/arcade-messages") return messagesRoute(body, key);
  return presenceRoute(body, key);
};

export const config = { path: ["/arcade-presence", "/arcade-messages", "/arcade-events", "/api/arcade-events"] };
