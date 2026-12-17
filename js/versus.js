// ================================================================
// versus.js — the "match starting" card.
//
// Shown to everyone the moment a custom-lobby match is starting, it
// doubles as a SYNC BARRIER: each client marks itself ready under
// lobbies/{code}/ready/{id}, and the round only begins once everyone's
// ready (or a short grace timeout elapses). Meanwhile it shows your
// tank against everyone else's, with each player's upgrades.
//
// (The 1v1 queue and its head-to-head win/loss records were removed.)
// ================================================================

import { paintVar, esc } from "./main.js";
import { tankSpriteCanvas } from "./tanksprite.js";
import { DEFAULT_SKIN } from "./skins.js";
import { describe as describeUpgrades } from "./upgrades.js";

// Render the versus card. roster: [{ id, name, color, bot, level, upgrades }].
export function showVersus(roster, myId, showPerks = true) {
  const host = document.getElementById("versus-body");
  const meRow = roster.find((r) => r.id === myId);
  const foes = roster.filter((r) => r.id !== myId);

  // What each side has put its skill points into. Shown BEFORE the
  // match so everyone can see what they're up against — the whole
  // point of a build being visible rather than a hidden advantage.
  const perkBlock = (r) => {
    const list = describeUpgrades(r.upgrades ?? {});
    if (!list.length) return `<span class="vs-perks"><span class="vs-perk">No upgrades</span></span>`;
    return `<span class="vs-perks">${
      list.slice(0, 6).map((d) => `<span class="vs-perk">${d.group} · ${d.short} <b>${d.ranks}</b></span>`).join("")
    }${list.length > 6 ? `<span class="vs-perk">+${list.length - 6} more</span>` : ""}</span>`;
  };

  const spriteBlock = (r, isMe) => `
    <div class="vs-fighter${isMe ? " vs-me" : ""}" style="${paintVar(r.color)}">
      <span class="vs-sprite" data-sprite="${esc(r.id)}"
            data-color="${esc(r.color)}" data-pattern="${esc(r.pattern ?? "solid")}"
            data-patcolors="${esc((r.patColors ?? []).join(","))}"></span>
      <span class="vs-name">${esc(r.name ?? "Player")}${r.level ? ` <em class="vs-lvl">L${+r.level || 0}</em>` : ""}</span>
      ${showPerks ? perkBlock(r) : ""}
    </div>`;

  const mySide = [meRow ?? { id: "me", color: DEFAULT_SKIN, name: "You" }];
  host.innerHTML = `
    <div class="vs-side">${mySide.map((r) => spriteBlock(r, r.id === myId)).join("")}</div>
    <div class="vs-mid"><span class="vs-vs">VS</span></div>
    <div class="vs-side vs-foes">${foes.map((f) => spriteBlock(f, false)).join("")}</div>`;

  // Swap the placeholders for real tank sprites (paint + pattern), so
  // the card matches the tanks you'll drive.
  host.querySelectorAll(".vs-sprite").forEach((ph) => {
    const look = {
      color: ph.dataset.color,
      pattern: ph.dataset.pattern,
      patColors: ph.dataset.patcolors ? ph.dataset.patcolors.split(",") : [],
    };
    ph.appendChild(tankSpriteCanvas(look, 64, ph.dataset.sprite));
  });
}
