# Tank Brawl 🎮

A top-down tank shooter for 2–8 players. Drive the hull, aim the turret
independently, fight through a maze that regenerates every round, and
reshape it as you go — drop brick walls, lay mud, and close the arena
down with a shrinking zone.

Play offline against bots on one keyboard, or open a custom lobby for
up to eight tanks. Accounts are Brothers Arcade accounts.

## The stack (and who does what)

| Piece | Job |
|---|---|
| **GitHub** | Source of truth for the code |
| **Netlify** | Hosts the site (static files, no build step) **and** two functions: `/arcade-login` (sign-in) and `arcade-social` (`/arcade-presence`, `/arcade-messages`, `/arcade-events`) |
| **Brothers Arcade** | Player accounts and sign-in, "Playing" presence, the member list, the overlay's messages (shared by every Arcade game), the overlay itself (`js/overlay.js`) |
| **Firebase Realtime Database** | Online lobbies, player profiles (progress), the live relay of new messages to the pages |
| **localStorage** | Saves each player's keybinds and settings on their device |

Everything, local battles included, needs a Brothers Arcade sign-in:
with no pass and no saved session the page sends the player to the
Arcade. Firebase itself is only loaded once someone is signed in.

## Run it locally

ES modules need a web server (double-clicking `index.html` won't work):

```bash
# from the project folder — either of these:
python3 -m http.server 8080
npx serve
```

Then open http://localhost:8080 — note that without the
`/arcade-login` function (it only runs on Netlify, or with
`netlify dev`) a local copy can't sign in and goes to the Arcade.

## Firebase setup (~5 min, needed for online play only)

1. Go to https://console.firebase.google.com → **Add project** (Analytics optional).
2. In the project: **Build → Realtime Database → Create database**.
3. In the **Rules** tab, paste this and publish:

   ```json
   {
     "rules": {
       "lobbies": { ".read": true, ".write": true },
       "users":   { ".read": true, ".write": true },
       "names":   { ".read": true, ".write": true },
       "dms":     { "$pair": { ".read": true, ".write": true } },
       "dmlog":   { "$pair": { ".read": true, ".write": true } }
     }
   }
   ```

   > These rules are open enough for development (anyone can read and
   > write under those paths) — that includes the overlay's messages
   > relay (`dms`, `dmlog`). Tighten them before a serious launch — validate
   > writes per player and lock `users` down to per-account access.

   Players sign in through Brothers Arcade, not Firebase, so these
   rules must NOT require a Firebase sign-in (`auth != null`). If your
   `users` rule checks the key's format, it must also allow keys that
   start with `arc_` (Arcade accounts). The old `uids`, `queue`, `duos`
   and `leaderboard` rules are no longer used.

4. Firebase Authentication (Email/Password) is no longer used and can
   be turned off.
5. **Project settings (gear icon) → Your apps → Web (`</>`)** → register an app.
6. Copy the `firebaseConfig` object it shows you into
   `js/firebase-config.js`, replacing the placeholders. (Firebase web
   keys are public identifiers, not secrets — committing them is
   normal. The rules are the lock.)
7. Reload the site — the online screens now work.

## Brothers Arcade sign-in

Accounts live on Brothers Arcade. When a player presses Play on the
Arcade, the game opens with `#arcade_pass=…` on the address.
`index.html` loads the Arcade's `arcade-login.js`, lifts the pass off
the address bar, and `js/social.js` posts it to **`/arcade-login`** —
a Netlify Function (`netlify/functions/arcade-login.mjs`) that checks it
with the Arcade using the secret key and returns the player plus a
signed 30-day session, so a returning player stays signed in when they
open the game directly.

- A player's profile is keyed by their Arcade id (`users/arc_<id>`), so
  progress follows them to every device.
- Their name is always their Arcade name — it's re-read every time they
  play from the Arcade. The menu shows it as a plain label.
- "Playing Tank Brawl" shows in the Arcade while the game is open: the
  page checks in with the Arcade every minute (visible or not), and
  closing it sends a goodbye beacon to **`/arcade-presence`**
  (`netlify/functions/arcade-social.mjs`), which tells the Arcade at
  once (`DELETE /api/presence`).
- Not signed in → the game doesn't start; it goes to the Arcade. A
  pass that fails shows the reason and a button back to the Arcade
  (never an automatic bounce, so it can't loop).

## The overlay (Shift + Tab)

Friends, messages and invites live in the Brothers Arcade overlay —
the same one every Arcade game has. `js/overlay.js` is the shared file
(copied as-is from the Arcade's handoff — don't edit it);
`js/overlay-link.js` connects it to this game, playing the part of the
game server the overlay expects, with `netlify/functions/arcade-social.mjs`
(the part that talks to the Arcade with the key) and Firebase (the live
line to the pages).

- **Shift + Tab** opens it anywhere (phones: the 👥 tab on the left).
  "‘Shift + Tab’ for Overlay" shows for 7 seconds when the game starts.
- **Friends** are **every Brothers Arcade member** — those who have
  played (the roster at `names/~members`) and those who haven't (from
  the Arcade's member list: they can be messaged and invited). No
  search, no requests. Each shows what they're doing: "In menu",
  "In a Custom lobby", "Playing Custom +2", "Playing Local" — only while
  they're in Tank Brawl right now (a heartbeat from the last 3 minutes,
  and not tabbed away into another Arcade game); otherwise what the
  Arcade says ("Playing Frogger 2 Online" in blue,
  "Online" in green — the member list is asked for at start and every
  20 s while the overlay is open); else "Last online …".
- **Messages are the Arcade's**: one conversation per pair, the same in
  the Arcade's Chat tab and in every Arcade game (each shows just its
  time), with "Seen" and "is typing…". A message to someone who is
  online — in Tank Brawl, another game, or on the Arcade — goes with
  `"notify": false`, so only offline players get a phone notification.
  `/arcade-messages` sends, loads and marks them read — always as the
  signed-in player. New ones reach the pages through Firebase
  (`dms/ax~{a}~{b}` and `dmlog/ax~{a}~{b}`, written by the function):
  its own sends at once, and messages from other games through the
  Arcade's **Events URL**, `https://<site>/arcade-events` (signed with
  the key; anything it misses is caught up while someone has the
  overlay open). Tank Brawl's own messages from v9.5 are handed to the
  Arcade once.
- **Lobbies**: the host invites — the invite is a **message** from the
  host, exactly "<host> invited you to play Tank Brawl" (written by
  `/arcade-messages`, op `invite`), shown in the chat as a card with a
  blue **Play** button that joins the lobby. Anyone can be invited, also
  someone offline or in another game: it waits in their messages (and
  the Arcade's Chat tab). Anyone can "Join their lobby", and the host
  can kick between rounds (a kicked player can't come back to that
  lobby). No spectating.
- **The pin** (top right of the chat): the chat stays on screen over
  the game after the overlay closes, until it's unpinned.
- **"Is Online"** cards pop up when a brother opens the game (not when
  they only reload).

**Setup:** in the Arcade, turn on sign-in for the game and generate a
key, and (game → Edit → Arcade login) set the **Events URL** to
`https://tank-brawls.netlify.app/arcade-events`. In Netlify → Site configuration → Environment variables, add
`ARCADE_LOGIN_KEY` with that key, then redeploy. Never put the key in
the code or commit it. Regenerating it signs everyone out once; they
just open the game from the Arcade again.

## Deploy: GitHub → Netlify

```bash
git init
git add .
git commit -m "Tank Brawl"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/tank-brawl.git
git push -u origin main
```

Then on https://app.netlify.com → **Add new site → Import an existing
project** → pick the repo. Leave the build command **empty**; the
included `netlify.toml` already sets the publish directory to the repo
root and Netlify picks up `netlify/functions/` on its own. Every push to
`main` auto-deploys. (Drag-and-drop deploys don't include functions —
deploy from Git or the Netlify CLI.)

## Default controls (rebindable in Settings)

You drive the **hull** and aim the **turret** independently:

| Action | Control |
|---|---|
| Drive hull (fwd / rev / turn) | **W S A D** |
| Aim turret | **Mouse** |
| Offense (special gun, else basic shot) | **Left-click** (Space also fires) |
| Defense (wall / armour / heal pad / mud) | **Right-click** |
| Agility (boost / phase) | **Left Shift** |

Pickups are split into three loadout categories — **offense**,
**defense** and **agility** — and a tank holds ONE item per category at
a time. Your three equipped items show as enlarged icons in the
bottom-right of the arena, each captioned with its activation control.

The hull turns with A/D while the barrel tracks your cursor, so you can
strafe past a wall while keeping your gun trained on a target. Online
opponents' turret angles are streamed alongside their position, so
everyone sees where everyone else is aiming.

On phones (no mouse), the turret tracks the hull and the on-screen
controls fire straight ahead. The game plays in landscape.

## Game modes

- **Custom** — drops you straight into your own lobby, up to **8**
  tanks. No codes: invite brothers from the overlay (Shift + Tab), or
  they pick "Join their lobby" on you. The host picks map sizes, which abilities are in rotation, how
  many can be on the field, and whether the closing zone is on. Every
  kill of another **player** pays 1 tag and 10 XP straight away (bot
  kills pay nothing).
- **Local** — up to **4** players on one keyboard, plus bots. Seat 1
  starts as a human; anyone else joins by pressing their own fire key,
  even taking over a bot mid-match.

## The shop

Player kills in custom lobbies pay **tags** (💀), and tags are the only currency. What you can
*buy* depends on what you already own, not on how good you are:

- Each shade needs the same hue one step back:
  `red → dark red → light red → pastel red → neon red → greyscale`. Red
  is free, so dark red is open from your very first tag; blue has to be
  bought before dark blue is.
- The last shelf is **Greyscale**: a seven-step ramp from Chalk down to
  Onyx. It isn't coloured, but it still hangs off the hues, so the chain
  is unbroken — Slate is what comes after Neon Blue.
- The six paid primaries (orange, yellow, green, blue, indigo, violet)
  are open from the start.

Every paint is a plain colour — the special materials (Bronze, Silver,
Gold, Platinum, Diamond, Ruby) were removed.

**Patterns** are pure economy: no gates and no prerequisites, just a
price. A two-tone pattern is worn with any two colours you own. There
are 22, priced by how much work each one is: Two Tone at 30 tags up to
Aurora at 165.

- Max 8 players (bots count). Everyone wears the paint they bought; if
  two players equipped the same colour, the earlier joiner keeps it and
  the later one is bumped to a free primary, resolved identically on
  every client.
- `onDisconnect` removes a player automatically if their tab dies; if
  the host vanishes, the oldest remaining player claims host.
- Leaving as the last player deletes the lobby.
- Every client simulates its own tank and reports its own shots and
  death; the host also drives the bots and pushes each round's seed.

## Project map

```
index.html            all screens (menus + battle arena)
css/style.css         styles (mobile-first)
js/main.js            screen router, toast, shared helpers
js/settings.js        keybinds + audio settings (localStorage)
js/local.js           offline join flow + bot seats
js/online.js          Firebase lobby flow, bots, round/shot/death sync
js/social.js          Arcade accounts, sign-in gate, presence, invites, the tag economy
js/overlay.js         the Brothers Arcade overlay (shared by every Arcade game — don't edit)
js/overlay-link.js    the overlay wired to this game: friends, messages, lobby actions
js/chat.js            lobby text chat
js/versus.js          "match starting" card + ready sync
js/shop.js            the shop UI (colours + patterns)
js/skins.js           paint catalogue, prices, the unlock chain
js/material.js        static paint shading (lighting)
js/palette.js         control slots + colour lookup for the renderer
js/tanksprite.js      canvas tank previews (shop, versus)
js/maze.js            seeded RNG, maze generation, wall + ray geometry
js/weapons.js         pickups: laser, machine gun, homing rocket, cannon
js/game.js            arena: movement, shooting, rounds, collision
js/ai.js              bot drivers (easy / medium / hard / impossible)
netlify/functions/arcade-login.mjs     Brothers Arcade sign-in (holds the secret key)
netlify/functions/arcade-social.mjs    the Arcade's member list, messages and events; "Playing" ends at once on close
js/audio.js           music + sound effects
js/firebase-config.js paste your Firebase config here
netlify.toml          Netlify config (no build step)
```

## How the battle works

- **Weapons**: crates appear on the floor a few seconds into each round.
  Drive over one and your barrel physically changes — sprite AND hitbox
  — until you fire it off.
  - **Laser**: while held, everyone sees your dashed aiming line. Fire =
    an instant bouncing beam that kills everything it crosses, including
    you if a reflection comes back.
  - **Machine gun**: 16 half-sized bouncing balls, fired manually — hold
    to spray, tap for single shots.
  - **Homing rocket**: flies straight (bouncing) for ~1.75 s, then locks
    on and HUNTS the nearest tank. Only slightly faster than a tank, so
    you CAN run, and it dies on its own after 6 seconds. Once seeking,
    touching a wall ends it. Its shooter is fair game too.
  - **Big cannon**: one slow heavy ball. On expiry — or the moment it
    hits a tank — it bursts into 22 shrapnel pieces that phase through
    walls and never expire.
  - **Mortar**: indirect fire. Plants the tank while you aim, arcs over
    everything, lands where you put the reticle. Reach is 2–9 half-cells
    (1 to 4.5 cells), steered with your movement controls.
- **Defense and agility**: brick walls, armour, heal pads and mud pits;
  boost and phase.
- **Barrel hitboxes**: the barrel is part of the tank. It blocks against
  walls (swinging your gun into a brick stops the turn) and it can be
  shot — each weapon's barrel has its own shape.
- **Maze**: seeded recursive backtracker, regenerated every round, with
  a guarantee of at least two independent routes between spawns. Some
  arenas roll a non-rectangular silhouette.
- **Wall friction**: driving into a wall at ANY angle hard-stops the
  tank. Turn away first, then drive — no sliding.
- **Hitboxes**: tanks collide as true oriented rectangles matching their
  drawn treads (SAT physics), so shots skimming a tank's side genuinely
  miss, and rotation can be blocked by a nearby wall.
- **Closing zone**: in custom lobbies the host
  decides; offline it's set on the Local screen. Cells at the rim turn red and start dealing damage, so a
  stalemate can't last.

## Bots

Four difficulties: Easy → Medium → Hard → Impossible. Bots emit exactly
the same actions a human does, so they obey identical movement,
collision and firing rules — speed and turn rate are capped at human
rates. What separates the tiers is how well they *think*: reaction time,
aim precision, movement prediction, dodge commitment, and how well they
play their abilities.

The brain runs as a pipeline: perception (nothing is known the instant
it happens — every stimulus is stamped and only becomes actionable once
that bot's reaction time has elapsed), belief (lagged target tracks),
decision (utility scoring with a commitment bonus so they don't dither),
and context steering (score every compass direction for interest and
danger, then low-pass the result so the hull sweeps instead of snapping).

Bots read the arena **as it currently stands**, not as it was generated:
a brick wall a player drops is a new dead end they route around, and mud
is a toll they'll pay only if going round costs more. Neither is known
instantly — a wall dropped in a bot's face still catches it out for a
reaction time first.

Two things about how a tank actually moves shape the navigation:

- **A tank is a rectangle that turns.** Fitting down a corridor needs
  its half-width; getting through a gap while still steering needs its
  half-*diagonal*, half as much again. Anything between those two looks
  passable and isn't, which is exactly the slot a dropped wall leaves
  beside a maze wall. Bots probe with both widths and won't commit to a
  gap they can't turn in.
- **Reverse is free.** The hull swings to whichever end is nearer, so
  straight back costs no more than straight ahead — it's *sideways*
  that needs a 90° swing. Bots weigh headings on that basis, which is
  why they reverse out of trouble instead of turning around in it.

Aiming solves the intercept properly and then eases off by skill,
rather than solving against a scaled-down velocity — the solution is
non-linear in velocity, so the old way gave weaker tiers a
systematically wrong bearing instead of a partly corrected one.

Evasion is decided once and then committed to. A shot arriving picks one
weave — the cheaper of the two ways across its line, judged on room and
on turning cost — and the bot holds it until the shot is gone, carrying
on the same way when more fire follows. Re-deciding every frame is what
makes a bot shimmy on the spot instead of dodging.
