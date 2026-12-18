// ================================================================
// arcade-presence — Tank Brawl ↔ the Brothers Arcade's "Playing".
//
// Runs on Netlify next to arcade-login.mjs and uses the same secret
// (ARCADE_LOGIN_KEY, an environment variable — never in the page).
//
// POST /arcade-presence   (same origin as the game)
//
//   { token, stop: true } — the game is closing (the page's goodbye
//       beacon). Tells the Arcade at once: DELETE /api/presence with the
//       player's presence token, so "Playing Tank Brawl" ends now rather
//       than on the Arcade's own timeout. Always answers 204.
//
//   { session } — what the Arcade's members are doing outside this
//       game, for the overlay ("Playing Fate" in blue, "Online" in
//       green). Needs a valid sign-in session (see arcade-login.mjs).
//       Asks the Arcade (GET /api/presence with the key) at most every
//       15 s and answers { members: [{ id, online, game, emoji }] }.
//       Until the Arcade has that endpoint the list is just empty.
//
// The page sends the minute-by-minute check-ins (POST /api/presence)
// straight to the Arcade itself, as its arcade-login.js did.
// ================================================================

import { createHmac, timingSafeEqual } from "node:crypto";

const ARCADE_URL = "https://brothers-arcade.netlify.app";
const MEMBERS_TTL_MS = 15000;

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

// The same check as arcade-login.mjs: a session is valid if it carries
// our signature and hasn't expired.
function validSession(token, key) {
  if (typeof token !== "string" || token.length > 8192) return false;
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return false;
  const want = createHmac("sha256", key).update(payload).digest();
  let got;
  try { got = Buffer.from(mac, "base64url"); } catch { return false; }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return !!data && typeof data.exp === "number" && data.exp > Date.now() && data.id != null;
  } catch { return false; }
}

// The member list, cleaned: only what the overlay shows.
function cleanMembers(body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.members) ? body.members : [];
  const out = [];
  for (const m of list) {
    if (!m || (typeof m.id !== "string" && typeof m.id !== "number")) continue;
    const g = typeof m.game === "string" ? m.game
      : typeof m.game?.name === "string" ? m.game.name
        : typeof m.playing === "string" ? m.playing : "";
    const game = g.trim().slice(0, 60) || null;
    const online = m.online === true || (m.online === undefined && !!game);
    out.push({
      id: String(m.id).slice(0, 128),
      online,
      game,
      emoji: typeof m.emoji === "string" && m.emoji.trim() ? m.emoji.trim().slice(0, 16) : null,
    });
    if (out.length >= 500) break;
  }
  return out;
}

// (kept between calls while this function instance stays warm)
let cache = { at: 0, members: [] };

async function members(key) {
  if (Date.now() - cache.at < MEMBERS_TTL_MS) return cache.members;
  try {
    const r = await fetch(`${ARCADE_URL}/api/presence`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout?.(8000),
    });
    if (r.ok) {
      const body = await r.json().catch(() => null);
      cache = { at: Date.now(), members: cleanMembers(body) };
      const on = cache.members.filter((m) => m.online);
      // (visible in Netlify → Logs → Functions → arcade-presence; no secrets)
      console.log(`Arcade members: HTTP ${r.status}, ${cache.members.length} members, ${on.length} online`
        + (on.length ? ` (${on.map((m) => `${m.id}${m.game ? `: ${m.game}` : ""}`).join(", ").slice(0, 300)})` : "")
        + (cache.members.length ? "" : ` — answer looked like: ${JSON.stringify(body).slice(0, 200)}`));
    } else {
      console.log(`Arcade members: HTTP ${r.status} — ${r.status === 404 ? "the Arcade doesn't have GET /api/presence yet" : r.status === 401 ? "the Arcade didn't accept the key" : "error"}`);
      if (r.status < 500) cache = { at: Date.now(), members: [] }; // (not there yet: nobody elsewhere)
    }
  } catch (e) { console.log(`Arcade members: unreachable (${e?.message ?? e})`); /* keep what we had */ }
  return cache.members;
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const key = secret();

  let body;
  try { body = JSON.parse(await req.text()); } catch { return json({ error: "bad_request" }, 400); }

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
    if (!validSession(body.session, key)) return json({ error: "invalid_session" }, 401);
    return json({ members: await members(key) });
  }

  return json({ error: "bad_request" }, 400);
};

export const config = { path: "/arcade-presence" };
