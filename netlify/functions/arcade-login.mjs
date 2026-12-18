// ================================================================
// arcade-login — Tank Brawl's sign-in, via Brothers Arcade.
//
// Runs on Netlify (a serverless function), NOT in the page, because it
// holds the Arcade's secret key. The key is read from the environment
// variable ARCADE_LOGIN_KEY, set in Netlify → Site configuration →
// Environment variables. It is never sent to the browser.
//
// POST /arcade-login   (same origin as the game)
//
//   { pass }    — the one-time pass the Arcade put on the game's URL
//                 (#arcade_pass=…). Checked with the Arcade; on success
//                 returns { player, presenceToken, session }.
//
//   { session } — a session token this function handed out earlier.
//                 Lets a returning player stay signed in when they open
//                 the game directly instead of from the Arcade. Returns
//                 { player, session } with the expiry pushed forward.
//
// player = { id, name, photo, emoji, role } as the Arcade reports it.
// The session is the player (minus the photo, which can be a whole
// data: picture) signed with HMAC-SHA256 under the same secret, so
// nobody can mint one without the key. A session refresh returns no
// photo; the game keeps the one it stored at the last Arcade sign-in. Regenerating the key
// signs everyone out once; they just open the game from the Arcade again.
// ================================================================

import { createHmac, timingSafeEqual } from "node:crypto";

const VERIFY_URL = "https://brothers-arcade.netlify.app/api/verify-player";
const SESSION_DAYS = 30;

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

// The Arcade's picture: a full address, an address on the Arcade's own
// site ("/uploads/x.png"), or a whole data: image. A data: picture is
// kept WHOLE (up to ~1.5 MB) — cutting it short breaks it.
function cleanPhoto(v) {
  if (typeof v !== "string" || !(v = v.trim())) return null;
  if (/^data:image\//i.test(v)) return v.length <= 1_500_000 ? v : null;
  return v.length <= 2048 ? v : null;
}

// Keep only the fields the game uses, as plain strings.
function cleanPlayer(p) {
  if (!p || p.id == null || p.id === "") return null;
  const str = (v, max) => (v == null ? null : String(v).slice(0, max));
  return {
    id: String(p.id).slice(0, 128),
    name: str(p.name, 64) ?? "Player",
    photo: cleanPhoto(p.photo),
    emoji: str(p.emoji, 16),
    role: str(p.role, 32),
  };
}

const b64 = (buf) => Buffer.from(buf).toString("base64url");

function sign(player, key) {
  const { photo, ...who } = player; // (the picture stays out of the token)
  const payload = b64(JSON.stringify({ ...who, exp: Date.now() + SESSION_DAYS * 864e5 }));
  const mac = b64(createHmac("sha256", key).update(payload).digest());
  return `${payload}.${mac}`;
}

function verifySession(token, key) {
  if (typeof token !== "string" || token.length > 8192) return null;
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return null;
  const want = createHmac("sha256", key).update(payload).digest();
  let got;
  try { got = Buffer.from(mac, "base64url"); } catch { return null; }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
  if (!data || typeof data.exp !== "number" || data.exp < Date.now()) return null;
  const { exp, photo, ...player } = data;
  const p = cleanPlayer(player);
  if (p) delete p.photo;          // (unknown here: the game keeps its own)
  return p;
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const key = secret();
  if (!key) return json({ error: "not_configured" }, 500);

  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }

  // A fresh pass from the Arcade.
  if (typeof body?.pass === "string" && body.pass) {
    let res;
    try {
      res = await fetch(VERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ pass: body.pass }),
      });
    } catch {
      return json({ error: "arcade_unreachable" }, 502);
    }
    // Expired, already used, forged, or a bad key: all a plain "no".
    if (!res.ok) return json({ error: "invalid_pass" }, 401);
    let data;
    try { data = await res.json(); } catch { return json({ error: "invalid_pass" }, 401); }
    const player = cleanPlayer(data?.player);
    if (!player) return json({ error: "invalid_pass" }, 401);
    return json({
      player,
      presenceToken: data?.presenceToken ?? data?.player?.presenceToken ?? null,
      session: sign(player, key),
    });
  }

  // A returning player's saved session.
  if (typeof body?.session === "string" && body.session) {
    const player = verifySession(body.session, key);
    if (!player) return json({ error: "invalid_session" }, 401);
    return json({ player, session: sign(player, key) });
  }

  return json({ error: "bad_request" }, 400);
};

export const config = { path: "/arcade-login" };
