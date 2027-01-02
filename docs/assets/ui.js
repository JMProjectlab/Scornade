// Rendu et interactions.
//
// Un seul point de rendu : l'état change, on redessine l'écran courant. C'est
// assez rapide à cette échelle, et ça évite d'avoir à synchroniser à la main
// une douzaine de fragments de vue.

import qrcode from "./vendor/qrcode.mjs";
import { GAMES, CATEGORIES, gameById, HUES, glyph } from "./data.js";
import * as C from "./charts.js";
import * as E from "./engine.js";
import * as S from "./store.js";

const esc = (v) => String(v).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** État de navigation, hors données. */
let view = { screen: "home" };
let scratch = {};          // saisies en cours, jamais persistées
let auth = null;           // API renvoyée par initFirebase(), ou null

export function setAuth(api) { auth = api; }
export const requiresSignIn = () => Boolean(auth) && !S.state.user && !S.state.guest;

export function go(next) {
  view = next;
  scratch = {};
  render();
  document.querySelector(".content")?.scrollTo({ top: 0 });
}

// --- fragments partagés ---------------------------------------------------

function avatar(name, colorIndex, small = false) {
  const hue = HUES[colorIndex % HUES.length];
  const initials = String(name).trim().slice(0, 2).toUpperCase();
  return `<span class="avatar${small ? " sm" : ""}" style="background:${hue}22;color:${hue}"
    aria-hidden="true">${esc(initials)}</span>`;
}

function toast(message) {
  document.querySelector(".toast")?.remove();
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 2400);
}

/** Feuille de texte simple — les règles, notamment. Le texte est échappé, puis
 *  ses paragraphes sont rendus tels qu'ils ont été écrits : depuis qu'elles
 *  expliquent vraiment comment on joue, les règles font plusieurs lignes. */
function openSheet(title, body) {
  const html = String(body).split("\n").map((line) => {
    const t = line.trim();
    if (t === "") return "";
    return `<p class="${t.startsWith("•") ? "li" : ""}">${esc(t)}</p>`;
  }).join("");
  openSheetHTML(title, html);
}

/** Même feuille, mais dont le contenu est du balisage déjà construit — pour
 *  l'éditeur de manche, qui a besoin de champs de saisie. */
function openSheetHTML(title, bodyHtml) {
  const dlg = document.getElementById("sheet");
  dlg.innerHTML = `<div class="sheet-head"><h2>${esc(title)}</h2>
      <button class="ghost" data-act="close-sheet">Fermer</button></div>
    <div class="sheet-body">${bodyHtml}</div>`;
  dlg.showModal();
}

/** Corrige les points d'une manche déjà jouée. */
function openRoundEditor(session, index) {
  const round = session.rounds[index] ?? [];
  const fields = session.entrants.map((e, i) =>
    `<div class="row" style="gap:12px">
      <span class="name">${esc(e.name)}</span>
      <button class="chip fixed" data-act="flip-round-sign" data-i="${i}"
        aria-label="Changer le signe des points de ${esc(e.name)}">±</button>
      <input class="round-edit" type="text" inputmode="numeric" data-i="${i}"
        value="${round[i] ?? 0}" aria-label="Points de ${esc(e.name)}"
        style="width:90px;text-align:right"></div>`).join("");

  const detailed = (session.beloteRounds && index < session.beloteRounds.length)
    || (session.skullKingRounds && index < session.skullKingRounds.length);
  const warning = detailed
    ? `<p class="hint">Le détail de la manche (contrat, annonces, paris) sera perdu :
       seuls les points corrigés seront conservés.</p>`
    : "";

  openSheetHTML(`Manche ${index + 1}`,
    `${fields}${warning}
     <button class="btn primary" data-act="save-round" data-i="${index}">Enregistrer</button>`);
}

// --- écrans ---------------------------------------------------------------

/** Invitation reçue par lien, présentée à qui n'est pas connecté. */
function inviteIntro() {
  const inv = S.state.pendingInvite;
  if (!inv) return "";
  return `<div class="card" style="text-align:left;margin-bottom:22px">
    <p style="margin:0 0 10px"><strong>${esc(inv.name)} vous invite sur Scornade.</strong><br>
    <span class="hint">Connectez-vous pour l'ajouter à vos joueurs. Sur iPhone, l'application fait la même chose.</span></p>
    <a class="btn primary" style="text-align:center;margin-bottom:0" href="https://apps.apple.com/fr/app/id6802812197">Télécharger l'app iPhone</a></div>`;
}

function screenLogin() {
  return `<div class="login">${inviteIntro()}
    <img class="mark" src="assets/img/apple-touch-icon.png" alt="">
    <h1>Scornade</h1>
    <p class="tagline">Comptez. Gagnez. Recommencez.</p>
    <button class="btn" style="background:var(--ink);color:var(--bg)" data-act="sign-apple">
      Se connecter avec Apple</button>
    <div class="sep">ou</div>
    <button class="btn outline" data-act="sign-google">Se connecter avec Google</button>
    <button class="btn secondary" data-act="continue-guest">Continuer sans compte</button>
    <p class="legal">Un compte permet de retrouver vos parties sur vos autres appareils.
      Sans compte, tout reste sur cet appareil.<br>
      <a href="https://apps.apple.com/fr/app/id6802812197">Application iPhone</a> ·
      <a href="politique-de-confidentialite.html">Politique de confidentialité</a></p>
  </div>`;
}

/** Minuscules et sans accents : « molkky » trouve « Mölkky ». */
const fold = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Une recherche porte sur tout le catalogue, quelle que soit la catégorie :
 *  on cherche un jeu par son nom, pas dans un rayon. */
function applyGameSearch() {
  const input = document.getElementById("game-search");
  if (!input) return;
  const q = fold(input.value.trim());
  scratch.gameQuery = input.value;
  const bar = document.querySelector(".pillbar");
  if (bar) bar.hidden = q !== "";
  let shown = 0;
  document.querySelectorAll(".grid-games .gcard").forEach((card) => {
    const cat = card.dataset.cat;
    const inFilter = S.state.filter === "all" || cat === S.state.filter;
    const visible = q ? card.dataset.name.includes(q) : inFilter;
    card.hidden = !visible;
    if (visible) shown++;
  });
  const empty = document.getElementById("game-search-empty");
  if (empty) {
    empty.hidden = shown > 0;
    empty.textContent = shown ? "" : `Aucun jeu ne correspond à « ${input.value.trim()} ».`;
  }
}

function screenHome() {
  const active = S.activeSession();
  let html = "";
  // Son propre code, ouvert une fois connecté : rien à ajouter.
  if (S.state.pendingInvite?.uid === S.state.user?.id) S.state.pendingInvite = null;
  const inv = S.state.pendingInvite;
  if (inv) {
    const match = S.bestMatch(inv);
    html += `<div class="card" role="region" aria-label="Invitation">
      <p style="margin:0 0 12px"><strong>Ajouter ${esc(inv.name)} à vos joueurs ?</strong><br>
      <span class="hint">${inv.email ? esc(inv.email) + " · " : ""}${match
        ? `Sa fiche « ${esc(match.name)} » sera reliée à son compte.`
        : "Une fiche reliée à son compte sera créée."}</span></p>
      <button class="btn primary" data-act="accept-invite" data-id="${match?.id ?? ""}">Ajouter</button>
      <button class="btn secondary" data-act="dismiss-invite" style="margin-bottom:0">Ignorer</button></div>`;
  }
  const found = S.state.pendingImport;
  if (found) {
    html += `<div class="card" role="region" aria-label="Import">
      <p style="margin:0 0 12px"><strong>Importer vos parties sans compte ?</strong><br>
      <span class="hint">Ce navigateur garde ${found.players} joueur(s) et ${found.sessions} partie(s)
      créés sans compte. Un joueur du même nom que l'un des vôtres sera considéré comme la même personne.</span></p>
      <button class="btn primary" data-act="import-guest">Importer</button>
      <button class="btn secondary" data-act="skip-import" style="margin-bottom:0">Non merci</button></div>`;
  }
  if (active) {
    const line = active.entrants.map((e, i) => `${e.name} ${E.total(active, i)}`).join(" · ");
    html += `<button class="active-card" data-act="open-session" data-id="${active.id}">
      <span class="active-top"><span class="tag">EN COURS</span>
        <span class="sub">Manche ${active.rounds.length}</span></span>
      <span class="active-name">${glyph(active.gameId, 20)}${esc(active.gameName)}</span>
      <span class="active-line">${esc(line)}</span></button>`;
  }

  // La recherche filtre les cartes déjà affichées, sans redessiner l'écran :
  // le champ garde ainsi le focus et le clavier reste ouvert.
  html += `<input type="search" id="game-search" class="search" placeholder="Rechercher un jeu"
    aria-label="Rechercher un jeu" autocomplete="off" value="${esc(scratch.gameQuery ?? "")}">`;
  html += `<p class="hint" id="game-search-empty" hidden></p>`;

  html += `<div class="pillbar" role="group" aria-label="Filtrer par catégorie">` +
    CATEGORIES.map(([key, label]) =>
      `<button class="pill" data-act="filter" data-key="${key}"
        aria-pressed="${S.state.filter === key}">${label}</button>`).join("") + `</div>`;

  // Tout le catalogue est rendu, la catégorie masque le reste : la recherche
  // peut ainsi montrer un jeu hors de la catégorie choisie.
  const inFilter = (g) => S.state.filter === "all" || g.cat === S.state.filter;
  html += `<div class="grid-games">` + GAMES.map((g) =>
    `<button class="gcard" data-act="pick-game" data-id="${g.id}" data-cat="${g.cat}"
      data-name="${esc(fold(g.name))}"${inFilter(g) ? "" : " hidden"}>
      <span class="glyph">${glyph(g.id, 26)}</span>
      <span class="gname">${esc(g.name)}</span>
      <span class="gtype">${g.team ? "Équipe" : "Individuel"}</span></button>`).join("") + `</div>`;

  return html;
}

function screenNewGame() {
  const g = gameById(view.gameId);
  scratch.assign ??= {};
  scratch.target ??= g.target;

  const counts = Object.values(scratch.assign);
  const t1 = counts.filter((v) => v === 1).length;
  const t2 = counts.filter((v) => v === 2).length;
  const canStart = g.team ? t1 > 0 && t2 > 0 : t1 >= 2;

  let html = `<h1 style="font-size:28px;margin-bottom:6px">${esc(g.name)}</h1>
    <p class="hint">${g.team
      ? "Cliquez pour assigner à une équipe, re-cliquez pour retirer."
      : "Cliquez pour ajouter ou retirer un joueur."}
      <button class="ghost" data-act="rules" style="padding:0 4px">Voir les règles</button></p>
    <div class="card">`;

  html += S.state.players.map((p) => {
    const st = scratch.assign[p.id] ?? 0;
    let badge = `<span class="badge off">—</span>`;
    if (st === 1) badge = `<span class="badge">${g.team ? "Équipe 1" : "Sélectionné"}</span>`;
    if (st === 2) badge = `<span class="badge neutral">Équipe 2</span>`;
    return `<div class="row"><button class="score-row" style="border:none;background:none;padding:0;margin:0"
        data-act="cycle" data-id="${p.id}" aria-pressed="${st > 0}">
        ${avatar(p.name, p.colorIndex)}<span class="nm">${esc(p.name)}</span>${badge}</button></div>`;
  }).join("") || `<p class="hint" style="margin:0">Aucun joueur : ajoutez-en un ci-dessous.</p>`;

  html += `<div class="row" style="gap:10px">
      <input type="text" id="quick-player" placeholder="Nouveau joueur" aria-label="Nom du nouveau joueur">
      <button class="ghost" data-act="quick-add">Ajouter</button>
    </div></div>`;

  if (g.engine !== "grid" && g.engine !== "phase" && !g.roundLimit) {
    const step = g.target > 0 && g.target < 50 ? 1 : (g.engine === "countdown" ? 100 : 50);
    html += `<div class="section-label">Objectif</div><div class="card">
      <div style="display:flex;align-items:center;gap:14px">
        <button class="chip fixed" data-act="target" data-delta="${-step}" aria-label="Diminuer l'objectif">−</button>
        <div style="flex:1;text-align:center">
          <div class="tab" style="font-size:19px;font-weight:600">${
            scratch.target === 0 ? "Fin de partie libre" : `${scratch.target} points`}</div>
          <div style="font-size:13px;color:var(--ink-2)">${g.high ? "le + haut gagne" : "le + bas gagne"}</div>
        </div>
        <button class="chip fixed" data-act="target" data-delta="${step}" aria-label="Augmenter l'objectif">+</button>
      </div></div>`;
  }

  html += `<button class="btn primary" data-act="start" ${canStart ? "" : "disabled"}>Lancer la partie</button>`;
  // La consigne n'explique que le bouton désactivé : elle part avec lui.
  if (!canStart) {
    html += `<p class="hint" style="text-align:center">${g.team
      ? "Il faut au moins un joueur par équipe." : "Il faut au moins deux joueurs."}</p>`;
  }
  return html;
}

// --- écrans de score ------------------------------------------------------

function winnerBlock(session, detail, shareText, { belle = false, replay = "Rejouer" } = {}) {
  const w = E.winnerIndex(session);
  if (w === null) return "";
  return `<div class="share-bar">
      <button class="ghost" data-act="share" data-text="${esc(shareText)}">Partager</button></div>
    <div class="winner"><div class="cup" aria-hidden="true">🏆</div>
      <div class="wt">${esc(session.entrants[w].name)} remporte la partie !</div>
      <div class="wd">${esc(detail)}</div></div>` +
    (belle
      ? `<button class="btn primary" data-act="replay" data-keep="1">La belle (rejouer en cumulant)</button>
         <button class="btn secondary" data-act="replay">Revanche (0 – 0)</button>`
      : `<button class="btn primary" data-act="replay">${esc(replay)}</button>`) +
    // « Reprendre » ne sert qu'aux parties closes à la main : celle qui s'est
    // terminée sur l'objectif se refermerait aussitôt, tant que les points
    // n'ont pas été corrigés.
    (session.manuallyFinished
      ? `<button class="btn secondary" data-act="reopen">Reprendre la partie</button>`
      : "") +
    `<button class="btn secondary" data-act="home">Changer de jeu</button>`;
}

function historyBlock(session, label, rows) {
  if (!rows) return "";
  return `<div class="section-label">${label}</div>${rows}`;
}

function genericRows(session) {
  if (!session.rounds.length) return "";
  return session.rounds.map((r, i) => ({ r, i })).reverse().map(({ r, i }) =>
    `<div class="hist"><span class="ix">M${i + 1}</span>
      <button class="hist-open" data-act="edit-round" data-i="${i}"
        aria-label="Corriger la manche ${i + 1}">
        <span class="dt tab">${session.entrants.map((e, j) =>
          `${esc(e.name.slice(0, 3))} ${r[j] ?? 0}`).join(" · ")}</span></button>
      <button class="icon-btn" data-act="del-round" data-i="${i}"
        aria-label="Supprimer la manche ${i + 1}">✕</button></div>`).join("");
}

function scoringGeneric(session, game) {
  const fin = E.isFinished(session);
  scratch.inputs ??= session.entrants.map(() => "");

  let left = `<div class="card" style="display:flex;justify-content:space-between;font-size:15px;color:var(--ink-2)">
      <span>Manche ${session.rounds.length + (fin ? 0 : 1)}${
        session.roundLimit > 0 ? ` / ${session.roundLimit}` : ""}</span>
      ${session.target > 0 ? `<span class="tab">Objectif ${session.target}</span>` : ""}</div>`;

  session.entrants.forEach((e, i) => {
    const t = E.total(session, i);
    // Remplie vers la victoire, pas vers l'objectif : voir `E.progress`.
    const prog = E.progress(session, i);
    const lead = fin && E.winnerIndex(session) === i;
    left += `<div class="card"${lead ? ' style="outline:1.5px solid var(--blue)"' : ""}>
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
        ${avatar(e.name, e.colorIndex)}
        <div style="flex:1"><div style="font-weight:500">${esc(e.name)}</div>
        ${lead ? `<div style="font-size:13px;color:var(--blue)">Vainqueur</div>` : ""}</div>
        <div class="tab" style="font-size:26px;font-weight:600;letter-spacing:-.02em">${t}</div>
      </div>
      ${session.target > 0
        ? `<div class="track"><div class="fill" style="background:${HUES[e.colorIndex % HUES.length]};width:${prog * 100}%"></div></div>`
        : ""}</div>`;
  });

  let right = "";
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session,
      `${E.total(session, w)} pts · ${session.rounds.length} manches`,
      `🏆 ${session.entrants[w].name} remporte ${session.gameName} avec ${E.total(session, w)} points en ${session.rounds.length} manches ! Compté avec Scornade.`,
      { replay: "Rejouer (0 – 0)" });
  } else {
    right = `<div class="card"><p class="hint">Points de la manche</p>` +
      session.entrants.map((e, i) =>
        `<div class="row" style="border:none;padding:7px 0">
          ${avatar(e.name, e.colorIndex, true)}<span class="name">${esc(e.name)}</span>
          <button class="chip fixed" data-act="flip-sign" data-i="${i}"
            aria-label="Changer le signe des points de ${esc(e.name)}">±</button>
          <input type="text" inputmode="numeric" class="num short entry" data-i="${i}"
            value="${esc(scratch.inputs[i])}" placeholder="0" aria-label="Points de ${esc(e.name)}"></div>`).join("") +
      `<button class="btn primary" style="margin-top:14px" data-act="validate-generic">Valider la manche</button>
       </div>`;
  }

  return { left: left + historyBlock(session, "Historique · touchez une manche pour la corriger",
                                     genericRows(session)), right };
}

/**
 * Phase 10.
 *
 * Ce jeu ne se gagne pas aux points : on gagne en posant sa dixième phase, et
 * les points ne servent qu'à départager ceux qui y arrivent dans la même
 * manche. Une manche demande donc deux choses par joueur — sa phase est-elle
 * passée, et combien de points lui restaient en main.
 */
function scoringPhase10(session) {
  const fin = E.isFinished(session);
  scratch.inputs ??= session.entrants.map(() => "");
  scratch.phaseDone ??= session.entrants.map(() => false);

  let left = `<div class="card" style="display:flex;justify-content:space-between;font-size:15px;color:var(--ink-2)">
      <span>Manche ${session.rounds.length + (fin ? 0 : 1)}</span>
      <span class="tab">Les points départagent</span></div>`;

  left += session.entrants.map((e, i) => {
    const phase = E.phaseOf(session, i);
    return `<div class="score-row">${avatar(e.name, e.colorIndex, true)}
      <span class="nm">${esc(e.name)}<br>
        <span class="sub">${phase > 10 ? "Dix phases posées" : `Phase ${phase} sur 10`}</span></span>
      <span class="sc">${E.total(session, i)}</span></div>`;
  }).join("");

  let right = "";
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session,
      `Dix phases posées · ${E.total(session, w)} pts de pénalité`,
      `🏆 ${session.entrants[w].name} boucle les dix phases de ${session.gameName} avec ${E.total(session, w)} points de pénalité ! Compté avec Scornade.`,
      { replay: "Rejouer (0 – 0)" });
  } else {
    right = `<div class="card"><p class="hint">Phase posée, et points restés en main</p>` +
      session.entrants.map((e, i) => {
        const phase = E.phaseOf(session, i);
        return `<div class="row" style="border:none;padding:7px 0">
          <button class="chip fixed" data-act="phase-done" data-i="${i}"
            aria-pressed="${scratch.phaseDone[i]}"
            aria-label="Phase ${phase} posée par ${esc(e.name)}">${scratch.phaseDone[i] ? "✓" : "—"}</button>
          <span class="name">${esc(e.name)}<br>
            <span class="sub">Phase ${phase} — ${esc(E.PHASE10_PHASES[Math.min(phase, 10) - 1])}</span></span>
          <input type="number" inputmode="numeric" class="num short entry" data-i="${i}"
            value="${esc(scratch.inputs[i])}" placeholder="0"
            aria-label="Points restants de ${esc(e.name)}"></div>`;
      }).join("") +
      `<p class="hint">5 points par carte de 1 à 9, 10 de 10 à 12, 15 pour un « Passe », 25 pour un joker.</p>
       <button class="btn primary" data-act="validate-phase">Valider la manche</button>
       </div>`;
  }

  return { left: left + historyBlock(session, "Manches jouées", phaseRows(session)), right };
}

/** Comme `genericRows`, mais la coche dit en plus qui a posé sa phase. */
function phaseRows(session) {
  if (!session.rounds.length) return "";
  return session.rounds.map((r, i) => ({ r, i })).reverse().map(({ r, i }) =>
    `<div class="hist"><span class="ix">M${i + 1}</span>
      <button class="hist-open" data-act="edit-round" data-i="${i}"
        aria-label="Corriger la manche ${i + 1}">
        <span class="dt tab">${session.entrants.map((e, j) =>
          `${esc(e.name.slice(0, 3))} ${session.phaseRounds?.[i]?.[j] ? "✓" : "·"} ${r[j] ?? 0}`)
          .join(" · ")}</span></button>
      <button class="icon-btn" data-act="del-round" data-i="${i}"
        aria-label="Supprimer la manche ${i + 1}">✕</button></div>`).join("");
}

// --- Skull King ----------------------------------------------------------

/** Cartes distribuées à la manche en cours : une de plus à chaque manche. */
const skCards = (session) =>
  Math.max(1, Math.min(E.SKULL_KING_ROUNDS, session.rounds.length + 1));

const SK_BONUS_LABELS = {
  fourteens: "14 de couleur",
  blackFourteen: "14 noir",
  piratesCaught: "Pirate pris par le Skull King",
  mermaidsCaught: "Sirène prise par un Pirate",
  kingCaught: "Skull King pris par une Sirène",
};

function skForm(session) {
  scratch.sk ??= {
    bids: session.entrants.map(() => 0),
    tricks: session.entrants.map(() => 0),
    bonuses: session.entrants.map(() => ({})),
    open: null,
  };
  return scratch.sk;
}

/** La manche telle qu'elle serait enregistrée, pour en montrer les points. */
function skRound(session) {
  const f = skForm(session);
  return { cards: skCards(session), bids: f.bids, tricks: f.tricks, bonuses: f.bonuses };
}

function skCounter(act, i, value, extra = "") {
  return `<span class="sk-count">
    <button class="chip fixed" data-act="${act}" data-i="${i}" data-d="-1"${extra}
      aria-label="Retirer un">−</button>
    <span class="tab sk-val">${value}</span>
    <button class="chip fixed" data-act="${act}" data-i="${i}" data-d="1"${extra}
      aria-label="Ajouter un">+</button></span>`;
}

function skBonusRows(session, i) {
  const f = skForm(session);
  const rows = E.SKULL_KING_BONUSES.map((b) => {
    const v = f.bonuses[i]?.[b.key] ?? 0;
    return `<div class="row" style="border:none;padding:5px 0">
      <span class="name" style="font-size:13px">${esc(SK_BONUS_LABELS[b.key])}
        <span class="sub">+${b.value}</span></span>
      ${skCounter("sk-bonus", i, v, ` data-k="${b.key}"`)}</div>`;
  }).join("");
  // Encadrées : sans ça, les cinq lignes flottaient entre deux joueurs sans
  // qu'on voie à qui elles appartenaient.
  return `<div class="sk-primes">${rows}</div>`;
}

/**
 * Skull King.
 *
 * Le décompte ne ressemble à aucun autre jeu du catalogue : on ne marque pas
 * les plis ramassés, on tient ou on manque un pari. Une manche demande donc
 * trois choses par joueur — son pari, ses plis, ses primes — et l'écran montre
 * en permanence ce que ça donne en points, parce qu'aucun joueur ne devine de
 * tête qu'un pari de 3 manqué d'un pli coûte 10 points quand il en rapportait
 * 60.
 *
 * Les primes ne sont ouvertes qu'au pari tenu : saisies sur un pari manqué,
 * elles restent affichées mais ne comptent pas, et l'écran le dit.
 */

function scoringSkullKing(session) {
  const fin = E.isFinished(session);
  const cards = skCards(session);
  const f = skForm(session);
  const deltas = E.skullKingDeltas(skRound(session), session.entrants.length);
  const tricksSum = f.tricks.reduce((a, v) => a + v, 0);
  const bidsSum = f.bids.reduce((a, v) => a + v, 0);

  let left = `<div class="card" style="display:flex;justify-content:space-between;font-size:15px;color:var(--ink-2)">
      <span>Manche ${session.rounds.length + (fin ? 0 : 1)} / ${E.SKULL_KING_ROUNDS}</span>
      <span class="tab">${fin ? "Partie terminée" : `${cards} carte${cards > 1 ? "s" : ""}`}</span></div>`;

  const totals = session.entrants.map((_, i) => E.total(session, i));
  const lead = totals.indexOf(Math.max(...totals));
  left += session.entrants.map((e, i) =>
    `<div class="score-row">${avatar(e.name, e.colorIndex, true)}
      <span class="nm">${esc(e.name)}</span>
      ${session.rounds.length && i === lead ? `<span style="color:var(--yellow)">♛</span>` : ""}
      <span class="sc">${totals[i]}</span></div>`).join("");

  let right = "";
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session,
      `${E.total(session, w)} pts · ${session.rounds.length} manches`,
      `🏆 ${session.entrants[w].name} remporte Skull King avec ${E.total(session, w)} points ! Compté avec Scornade.`,
      { replay: "Rejouer (0 – 0)" });
  } else {
    right = `<div class="card"><p class="hint">Pari annoncé, puis plis réalisés</p>` +
      session.entrants.map((e, i) => {
        const made = E.skullKingMade(f.bids[i], f.tricks[i]);
        const bonus = E.skullKingBonusPoints(f.bonuses[i]);
        const d = deltas[i];
        return `<div class="sk-player">
          <div class="row" style="border:none;padding:6px 0">
            ${avatar(e.name, e.colorIndex, true)}<span class="name">${esc(e.name)}</span>
            <span class="tab" style="font-weight:500;color:${d >= 0 ? "var(--green)" : "var(--red)"}">${d >= 0 ? "+" : ""}${d}</span>
          </div>
          <div class="row" style="border:none;padding:0 0 6px;gap:10px">
            <span class="sub">Pari</span>${skCounter("sk-bid", i, f.bids[i])}
            <span class="sub">Plis</span>${skCounter("sk-tricks", i, f.tricks[i])}
          </div>
          <button class="chip" data-act="sk-primes" data-i="${i}" aria-expanded="${f.open === i}">
            Primes ${bonus ? `+${bonus}` : "—"} ${f.open === i ? "▾" : "▸"}</button>
          ${!made && bonus ? `<span class="sub" style="color:var(--red)">pari manqué : primes perdues</span>` : ""}
          ${f.open === i ? skBonusRows(session, i) : ""}
        </div>`;
      }).join("") +
      `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px">
         <span class="sub">Paris : ${bidsSum}</span>
         <span class="tab" style="font-weight:500;color:${tricksSum === cards ? "var(--green)" : "var(--red)"}">${tricksSum} / ${cards} plis</span>
       </div>
       <button class="btn primary" style="margin-top:12px" data-act="validate-sk"
         ${tricksSum > cards ? "disabled" : ""}>Valider la manche</button>
       ${tricksSum > cards
         ? `<p class="hint" style="margin:10px 0 0">Une manche de ${cards} carte${cards > 1 ? "s" : ""} ne distribue pas plus de ${cards} pli${cards > 1 ? "s" : ""}.</p>`
         : tricksSum < cards
           ? `<p class="hint" style="margin:10px 0 0">Il manque ${cards - tricksSum} pli${cards - tricksSum > 1 ? "s" : ""} : normal seulement si le Kraken en a emporté un.</p>`
           : ""}
       </div>`;
  }

  return { left: left + historyBlock(session, "Manches jouées", skRows(session)), right };
}

/** « Jim 2/2 +40 » : le pari, les plis, et ce que ça a donné. */
function skRows(session) {
  if (!session.rounds.length) return "";
  return session.rounds.map((r, i) => ({ r, i })).reverse().map(({ r, i }) => {
    const sk = session.skullKingRounds?.[i];
    return `<div class="hist"><span class="ix">M${i + 1}</span>
      <button class="hist-open" data-act="edit-round" data-i="${i}"
        aria-label="Corriger la manche ${i + 1}">
        <span class="dt tab">${session.entrants.map((e, j) => {
          const bid = sk?.bids?.[j], tricks = sk?.tricks?.[j];
          const detail = sk ? `${bid}/${tricks} ` : "";
          return `${esc(e.name.slice(0, 3))} ${detail}${(r[j] ?? 0) >= 0 ? "+" : ""}${r[j] ?? 0}`;
        }).join(" · ")}</span></button>
      <button class="icon-btn" data-act="del-round" data-i="${i}"
        aria-label="Supprimer la manche ${i + 1}">✕</button></div>`;
  }).join("");
}

// Le complément à 250 va au joueur qu'on n'a pas saisi, et non au dernier de la
// liste : celui qui n'a rien ramassé n'est presque jamais le dernier joueur.
// Si plusieurs cases sont vides, la case active tranche, sinon la dernière vide.
// Sans case vide, on recalcule celle qui a le curseur, à défaut la dernière.
function payooFillIndex(inputs, focus) {
  const blanks = inputs.reduce((a, v, i) => (String(v).trim() === "" ? [...a, i] : a), []);
  const focused = Number.isInteger(focus) && focus >= 0 && focus < inputs.length ? focus : null;
  if (blanks.length) return blanks.includes(focused) ? focused : blanks[blanks.length - 1];
  return focused ?? inputs.length - 1;
}

// Le pied de la saisie : complément, compteur vivant, validation. Il dépend
// des cases, donc il se redessine à chaque frappe — mais lui seul. Redessiner
// l'écran entier remplaçait la case en cours de saisie, et Android rendait
// alors le curseur au début du champ : un 83 s'inscrivait 38.
function payooFoot(session) {
  const sum = scratch.inputs.reduce((a, v) => a + (parseInt(v, 10) || 0), 0);
  const exact = sum === E.PAYOO_ROUND_TOTAL;
  const fillIdx = payooFillIndex(scratch.inputs, scratch.entryFocus);
  return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px">
       <button class="chip fixed" data-act="payoo-fill">Compléter ${esc(session.entrants[fillIdx].name)} à 250</button>
       <span class="tab" style="font-weight:500;color:${exact ? "var(--green)" : "var(--red)"}">${sum} / 250</span>
     </div>
     <button class="btn primary" style="margin-top:12px" data-act="payoo-validate"
       ${exact ? "" : "disabled"}>Valider la manche</button>
     ${exact ? "" : `<p class="hint" style="margin:10px 0 0">Une manche distribue exactement 250 points.</p>`}`;
}

/** Redessine ce pied, sans toucher aux cases de saisie. */
function payooRefresh(session) {
  const foot = document.getElementById("payoo-foot");
  if (foot) foot.innerHTML = payooFoot(session);
}

function scoringPayoo(session) {
  const fin = E.isFinished(session);
  scratch.inputs ??= session.entrants.map(() => "");

  const totals = session.entrants.map((_, i) => E.total(session, i));
  const lead = totals.indexOf(Math.min(...totals));
  let left = session.entrants.map((e, i) =>
    `<div class="score-row">${avatar(e.name, e.colorIndex, true)}
      <span class="nm">${esc(e.name)}</span>
      ${session.rounds.length && i === lead ? `<span style="color:var(--yellow)">♛</span>` : ""}
      <span class="sc">${totals[i]}</span></div>`).join("");

  let right = "";
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session,
      `${E.total(session, w)} pts · ${session.rounds.length} manches`,
      `🏆 ${session.entrants[w].name} remporte Papayoo avec ${E.total(session, w)} points en ${session.rounds.length} manches ! Compté avec Scornade.`,
      { replay: "Rejouer (0 – 0)" });
  } else {
    right = `<div class="card"><p class="hint">Points ramassés cette manche</p>` +
      session.entrants.map((e, i) =>
        `<div class="row" style="border:none;padding:7px 0">
          ${avatar(e.name, e.colorIndex, true)}<span class="name">${esc(e.name)}</span>
          <input type="text" inputmode="numeric" class="num short entry" data-i="${i}"
            value="${esc(scratch.inputs[i])}" placeholder="0" aria-label="Points de ${esc(e.name)}"></div>`).join("") +
      `<div id="payoo-foot">${payooFoot(session)}</div></div>`;
  }

  return { left: left + historyBlock(session, "Manches jouées", genericRows(session)), right };
}

// Même raison qu'au Papayoo : ce pied dépend des points saisis et se redessine
// à la frappe, mais les deux cases restent en place. Les remplacer ramenait le
// curseur au début du champ sur Android, où 81 s'inscrivait 18.
function beloteFoot(session) {
  const f = scratch.belote;
  const p0 = parseInt(f.p0, 10) || 0;
  const p1 = parseInt(f.p1, 10) || 0;
  const sum = p0 + p1;
  const canValidate = f.taker !== null && f.suit !== null && (f.capot !== null || sum === 162);
  const pending = E.belotePending(session.beloteRounds ?? []);

  let out = `<p class="note${f.capot !== null || sum === 162 ? " ok" : ""}" style="margin:0 0 12px">${
      f.capot !== null ? "Capot — points automatiques"
        : sum === 162 ? `${p0} + ${p1} = 162 ✓` : `${p0} + ${p1} = ${sum} (doit faire 162)`}</p>
    <p class="hint">Annonces &amp; bonus</p><div class="chips">
      <button class="chip" data-act="b-belote" data-v="0" aria-pressed="${f.b0}">Belote É1</button>
      <button class="chip" data-act="b-belote" data-v="1" aria-pressed="${f.b1}">Belote É2</button></div>
    <div class="chips">
      <button class="chip" data-act="b-capot" data-v="0" aria-pressed="${f.capot === 0}">Capot É1</button>
      <button class="chip" data-act="b-capot" data-v="1" aria-pressed="${f.capot === 1}">Capot É2</button></div>`;

  if (canValidate) {
    const round = { takerTeam: f.taker, suit: f.suit, cardPoints: [p0, p1],
                    belote: [f.b0, f.b1], capotTeam: f.capot, pending };
    const d = E.beloteDeltas(round);
    const outcome = E.beloteOutcome(round);
    const takerName = esc(session.entrants[f.taker].name);
    const title = {
      fait: `${takerName} réussit son contrat ${f.suit}`,
      litige: `Litige — 81 partout`,
      chute: `${takerName} est dedans — chute !`,
    }[outcome];
    const cls = { fait: "ok", litige: "tie", chute: "ko" }[outcome];
    out += `<div class="result ${cls}">
      <b>${title}</b>
      ${outcome === "litige"
        ? `<p style="margin:0 0 6px;font-size:13px">${takerName} ne marque rien : ses ${E.BELOTE_LITIGE} points
           sont remis en jeu pour la donne suivante, où ${pending + E.BELOTE_LITIGE} points seront en jeu.</p>`
        : ""}
      <div class="ln"><span>Équipe 1</span><span>+${d[0]} pts</span></div>
      <div class="ln"><span>Équipe 2</span><span>+${d[1]} pts</span></div></div>`;
  }
  out += `<button class="btn primary" data-act="b-validate" ${canValidate ? "" : "disabled"}>
    Valider la donne</button>`;
  return out;
}

/** Redessine ce pied, sans toucher aux deux cases de saisie. */
function beloteRefresh(session) {
  const foot = document.getElementById("b-foot");
  if (foot) foot.innerHTML = beloteFoot(session);
}

function scoringBelote(session) {
  const fin = E.isFinished(session);
  const f = (scratch.belote ??= { taker: null, suit: null, p0: "", p1: "", b0: false, b1: false, capot: null });
  // Points laissés en jeu par un litige : ils iront au camp qui gagne la donne.
  const pending = E.belotePending(session.beloteRounds ?? []);

  let left = "";
  if (session.seriesWins) {
    left += `<p style="text-align:center;font-size:14px;font-weight:500;color:var(--blue);margin:0 0 12px">
      Manches gagnées · É1 ${session.seriesWins[0]} – ${session.seriesWins[1]} É2</p>`;
  }
  left += `<div class="teams">`;
  [0, 1].forEach((t) => {
    const tp = E.total(session, t);
    const prog = session.target > 0 ? Math.min(1, tp / session.target) : 0;
    left += `<div class="team t${t + 1}"><div class="tl">Équipe ${t + 1}</div>
      <div class="tn">${esc(session.entrants[t]?.name ?? "—")}</div>
      <div class="ts">${tp}</div>
      <div class="track"><div class="fill" style="width:${prog * 100}%"></div></div></div>`;
    if (t === 0) left += `<div class="objective">objectif<b>${session.target}</b></div>`;
  });
  left += `</div>`;

  const rows = session.beloteRounds?.length
    ? session.beloteRounds.map((r, i) => ({ r, i })).reverse().map(({ r, i }) => {
        const d = E.beloteDeltas(r);
        const outcome = E.beloteOutcome(r);
        const mark = { fait: "✓", litige: "litige", chute: "chute" }[outcome];
        const cls = { fait: "ok", litige: "tie", chute: "ko" }[outcome];
        return `<div class="hist"><span class="ix">D${i + 1}</span>
          <span class="dt">É${r.takerTeam + 1} prend ${r.suit}</span>
          <span class="st ${cls}">${mark}</span>
          <span class="tab" style="font-size:13px">${d[0]} – ${d[1]}</span>
          <button class="icon-btn" data-act="del-round" data-i="${i}"
            aria-label="Supprimer la donne ${i + 1}">✕</button></div>`;
      }).join("")
    : "";
  left += historyBlock(session, "Donnes jouées", rows);

  let right = "";
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session,
      `${E.total(session, w)} – ${E.total(session, 1 - w)} · ${session.rounds.length} donnes`,
      `🃏 ${session.entrants[w].name} remporte la Belote ${E.total(session, w)} – ${E.total(session, 1 - w)} en ${session.rounds.length} donnes ! Compté avec Scornade.`,
      { belle: true });
  } else {
    right = `<div class="card">
      <p class="hint">Qui prend ?</p><div class="chips">` +
      [0, 1].map((t) => `<button class="chip" data-act="b-taker" data-v="${t}"
        aria-pressed="${f.taker === t}">${esc(session.entrants[t].name)}</button>`).join("") +
      `</div><p class="hint">Atout</p><div class="chips">` +
      ["♠", "♥", "♦", "♣"].map((s) => `<button class="chip suit${s === "♥" || s === "♦" ? " red" : ""}"
        data-act="b-suit" data-v="${s}" aria-pressed="${f.suit === s}">${s}</button>`).join("") +
      `</div>` +
      (pending ? `<p class="note tie" style="margin:12px 0 0">${pending} points sont en jeu, laissés par le
         litige : ils reviennent au camp qui remporte cette donne.</p>` : "") +
      `<p class="hint">Points aux cartes (total 162)</p>
      <div style="display:flex;gap:12px;margin-bottom:10px">
        <div style="flex:1"><label class="field" for="b-p0">Équipe 1</label>
          <input type="text" inputmode="numeric" class="num b-pts" id="b-p0" data-t="0"
            value="${esc(f.p0)}" placeholder="0" ${f.capot !== null ? "disabled" : ""}></div>
        <div style="flex:1"><label class="field" for="b-p1">Équipe 2</label>
          <input type="text" inputmode="numeric" class="num b-pts" id="b-p1" data-t="1"
            value="${esc(f.p1)}" placeholder="0" ${f.capot !== null ? "disabled" : ""}></div>
      </div>
      <div id="b-foot">${beloteFoot(session)}</div></div>`;
  }

  return { left, right };
}

function scoringDarts(session) {
  const fin = E.isFinished(session);
  scratch.current ??= 0;
  const totals = session.entrants.map((_, i) => E.total(session, i));
  const lead = totals.indexOf(Math.min(...totals));

  const left = session.entrants.map((e, i) =>
    `<button class="score-row" data-act="pick-player" data-i="${i}" aria-pressed="${scratch.current === i}">
      ${avatar(e.name, e.colorIndex, true)}<span class="nm">${esc(e.name)}</span>
      ${session.rounds.length && i === lead ? `<span style="color:var(--blue)">◎</span>` : ""}
      <span class="sc">${totals[i]}</span></button>`).join("");

  let right;
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session, `501 → 0 · ${session.rounds.length} volées`,
      `🎯 ${session.entrants[w].name} remporte les fléchettes en ${session.rounds.length} volées ! Compté avec Scornade.`,
      { replay: "Rejouer (501)" });
  } else {
    const turnNote = E.noteForTurn(scratch.note, scratch.current);
    right = `<div class="card">
      <div style="display:flex;justify-content:space-between;margin-bottom:12px">
        <span class="hint" style="margin:0">Volée de ${esc(session.entrants[scratch.current].name)}</span>
        <span class="tab" style="font-weight:500;color:var(--blue)">reste ${E.total(session, scratch.current)}</span></div>
      <div style="display:flex;gap:8px;margin-bottom:12px">
        <input type="number" inputmode="numeric" class="num" id="dart-input"
          placeholder="Points (0–180)" aria-label="Points de la volée">
        <button class="chip fixed" data-act="dart-submit">Valider</button></div>
      <div class="chips">` +
      [26, 41, 45, 60, 85, 100, 140, 180].map((q) =>
        `<button class="chip" data-act="dart" data-v="${q}">${q}</button>`).join("") +
      `</div><div class="chips">
        <button class="chip" data-act="dart" data-v="0">Manqué (0)</button>
        <button class="chip" data-act="undo" ${session.rounds.length ? "" : "disabled"}>Annuler</button></div>
      ${turnNote ? `<p class="note">${esc(turnNote)}</p>` : ""}</div>`;
  }
  return { left, right };
}

function scoringMolkky(session) {
  const fin = E.isFinished(session);
  scratch.current ??= 0;
  const totals = session.entrants.map((_, i) => E.total(session, i));
  const lead = totals.indexOf(Math.max(...totals));

  const left = session.entrants.map((e, i) => {
    const out = session.molkkyOut?.[i];
    return `<button class="score-row${out ? " out" : ""}" data-act="pick-player" data-i="${i}"
      aria-pressed="${scratch.current === i}" ${out ? "disabled" : ""}>
      ${avatar(e.name, e.colorIndex, true)}<span class="nm">${esc(e.name)}</span>
      ${out ? `<span style="color:var(--red);font-size:13px">éliminé</span>`
            : session.rounds.length && i === lead ? `<span style="color:var(--blue)">⬤</span>` : ""}
      <span class="sc">${totals[i]}</span></button>`;
  }).join("");

  let right;
  if (fin) {
    const w = E.winnerIndex(session);
    right = winnerBlock(session, `50 points pile · ${session.rounds.length} lancers`,
      `🏆 ${session.entrants[w].name} remporte le Mölkky avec 50 points pile ! Compté avec Scornade.`);
  } else {
    const turnNote = E.noteForTurn(scratch.note, scratch.current);
    right = `<div class="card">
      <div style="display:flex;justify-content:space-between;margin-bottom:12px">
        <span class="hint" style="margin:0">Lancer de ${esc(session.entrants[scratch.current].name)}</span>
        <span class="tab" style="font-weight:500;color:var(--blue)">${E.total(session, scratch.current)} / 50</span></div>
      <div class="chips">` +
      Array.from({ length: 12 }, (_, k) => k + 1).map((q) =>
        `<button class="chip fixed" data-act="molkky" data-v="${q}">${q}</button>`).join("") +
      `</div><div class="chips">
        <button class="chip" data-act="molkky" data-v="0">Raté (0)</button>
        <button class="chip" data-act="undo" ${session.rounds.length ? "" : "disabled"}>Annuler</button></div>
      ${turnNote ? `<p class="note">${esc(turnNote)}</p>` : ""}
      <p class="hint" style="margin:12px 0 0">Trois ratés d'affilée éliminent le joueur.</p></div>`;
  }
  return { left, right };
}

function scoringYams(session) {
  const done = E.yamsAllFilled(session) || session.manuallyFinished;
  scratch.selected ??= 0;
  const p = Math.min(scratch.selected, session.entrants.length - 1);

  const left = `<div class="pillbar">` + session.entrants.map((e, i) =>
    `<button class="pill" data-act="yams-player" data-i="${i}" aria-pressed="${scratch.selected === i}">
      ${esc(e.name)} · ${E.yamsTotal(session, i)}</button>`).join("") + `</div>`;

  if (done) {
    const totals = session.entrants.map((_, i) => E.yamsTotal(session, i));
    const w = totals.indexOf(Math.max(...totals));
    return {
      left,
      right: `<div class="share-bar"><button class="ghost" data-act="share"
          data-text="🎲 ${esc(session.entrants[w].name)} remporte le Yam's avec ${totals[w]} points ! Compté avec Scornade.">Partager</button></div>
        <div class="winner"><div class="cup" aria-hidden="true">🏆</div>
          <div class="wt">${esc(session.entrants[w].name)} remporte la partie !</div>
          <div class="wd">${totals[w]} points</div></div>
        <button class="btn primary" data-act="replay">Rejouer</button>
        <button class="btn secondary" data-act="home">Changer de jeu</button>`,
    };
  }

  let right = `<div class="card"><h2 style="font-size:19px;margin-bottom:12px">Grille de ${esc(session.entrants[p].name)}</h2>
    <div class="section-label" style="margin-top:0">Partie supérieure</div>`;
  for (let c = 0; c < 6; c++) {
    const v = E.yamsCell(session, p, c);
    right += `<div class="yrow"><span class="yl">${E.YAMS_CATEGORIES[c][0]}</span>
      <input type="number" inputmode="numeric" class="num yams-cell" data-p="${p}" data-c="${c}"
        value="${v < 0 ? "" : v}" placeholder="—" aria-label="${E.YAMS_CATEGORIES[c][0]}"></div>`;
  }
  right += `<div class="ysum${E.yamsUpper(session, p) >= 63 ? " good" : ""}">
      <span>Sous-total</span><b>${E.yamsUpper(session, p)} / 63</b></div>
    <div class="ysum${E.yamsBonus(session, p) > 0 ? " good" : ""}">
      <span>Bonus (+35 si ≥ 63)</span><b>+${E.yamsBonus(session, p)}</b></div>
    <div class="section-label">Partie inférieure</div>`;
  for (let c = 6; c < 13; c++) {
    const v = E.yamsCell(session, p, c);
    const fixed = E.YAMS_CATEGORIES[c][1];
    right += `<div class="yrow"><span class="yl">${E.YAMS_CATEGORIES[c][0]}</span>`;
    right += fixed !== null
      ? `<button class="chip fixed" data-act="yams-fixed" data-p="${p}" data-c="${c}" data-v="${fixed}"
           aria-pressed="${v === fixed}">${fixed}</button>
         <button class="chip fixed" data-act="yams-fixed" data-p="${p}" data-c="${c}" data-v="0"
           aria-pressed="${v === 0}">0</button>`
      : `<input type="number" inputmode="numeric" class="num yams-cell" data-p="${p}" data-c="${c}"
           value="${v < 0 ? "" : v}" placeholder="—" aria-label="${E.YAMS_CATEGORIES[c][0]}">`;
    right += `</div>`;
  }
  right += `<div class="ytotal"><span style="font-weight:500">TOTAL</span>
    <span class="val">${E.yamsTotal(session, p)}</span></div></div>`;

  return { left, right };
}

/** Le jeu d'une partie, ou un jeu générique reconstruit depuis la partie
 *  elle-même.
 *
 *  Une partie peut désigner un jeu que ce client ne connaît pas : synchronisée
 *  depuis un appareil à jour, ou créée pendant qu'un jeu du catalogue distant
 *  était visible. La partie porte déjà tout ce qu'il faut pour la compter — nom,
 *  objectif, sens de victoire, sens du score — et le moteur générique sait faire
 *  le reste. Mieux vaut compter la partie que planter sur son écran. */
function gameOfSession(session) {
  const known = gameById(session.gameId);
  if (known) return known;
  return {
    id: session.gameId,
    name: session.gameName || "Partie",
    cat: "societe",
    engine: "cumul",
    team: false,
    target: session.target ?? 0,
    high: session.higherWins ?? true,
    roundLimit: session.roundLimit ?? 0,
    rules: "",
  };
}

function screenScoring() {
  const session = S.sessionById(view.id);
  if (!session) return `<div class="empty">Partie introuvable.</div>`;
  const game = gameOfSession(session);

  let parts;
  if (game.id === "belote") parts = scoringBelote(session);
  else if (game.engine === "payoo") parts = scoringPayoo(session);
  else if (game.engine === "countdown") parts = scoringDarts(session);
  else if (game.engine === "molkky") parts = scoringMolkky(session);
  else if (game.engine === "grid") parts = scoringYams(session);
  else if (game.engine === "phase") parts = scoringPhase10(session);
  else if (game.engine === "skullking") parts = scoringSkullKing(session);
  else parts = scoringGeneric(session, game);

  const head = `<div style="display:flex;align-items:center;gap:12px;margin-bottom:18px">
      <button class="ghost" data-act="home">‹ Jeux</button>
      <h1 style="flex:1;font-size:24px">${esc(session.gameName)}</h1>
      ${E.isFinished(session) ? "" :
        `<button class="ghost" data-act="finish">Terminer</button>`}
    </div>`;

  return head + `<div class="split"><div>${parts.left}</div><div>${parts.right}</div></div>`;
}

function screenPlayers() {
  let html = `<h1 style="font-size:28px;margin-bottom:18px">Joueurs</h1>
    <div class="card"><div class="row" style="gap:10px;border:none;padding:0">
      <input type="text" id="new-player" placeholder="Nom du joueur" aria-label="Nom du joueur">
      <button class="ghost" data-act="add-player">Ajouter</button></div></div>`;

  if (S.state.user) {
    // Mon code joueur : les autres m'ajoutent en le scannant.
    const url = S.inviteURL(S.state.user);
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    html += `<div class="section-label">Mon code joueur</div><div class="card" style="text-align:center">
      <div class="qr" aria-label="QR code de ${esc(S.state.user.name)}" role="img">${qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true })}</div>
      <p class="hint">Faites-le scanner par un autre joueur : vous apparaîtrez dans ses joueurs. S'il n'a pas Scornade, le code l'y emmène.</p>
      <button class="btn secondary" data-act="share-code" data-url="${esc(url)}" style="margin-bottom:0">Envoyer le lien</button></div>`;
  }

  html += `<div class="card">` + (S.state.players.map((p) =>
    `<div class="row">${avatar(p.name, p.colorIndex)}
      <span class="name">${esc(p.name)}${p.linkedUid ? ` <span class="linked" title="Relié à son compte" aria-label="relié à son compte">🔗</span>` : ""}</span>
      <button class="icon-btn" data-act="del-player" data-id="${p.id}"
        aria-label="Supprimer ${esc(p.name)}">Supprimer</button></div>`).join("")
    || `<p class="hint" style="margin:0">Aucun joueur pour l'instant.</p>`) + `</div>`;

  // Deux fiches pour la même personne (« Manon » saisie deux fois) : on les réunit.
  if (S.state.players.length >= 2) {
    const opts = S.state.players.map((p) =>
      `<option value="${p.id}">${esc(p.email ? `${p.name} · ${p.email}` : p.name)}</option>`).join("");
    html += `<div class="section-label">Fusionner deux fiches</div><div class="card">
      <label class="field" for="fuse-kept">Fiche à garder</label>
      <select id="fuse-kept"><option value="">Choisir</option>${opts}</select>
      <label class="field" for="fuse-dup" style="margin-top:12px">Fiche à fusionner</label>
      <select id="fuse-dup"><option value="">Choisir</option>${opts}</select>
      <p class="hint">Les parties et les statistiques de la seconde fiche passent sur la première, puis la seconde est supprimée.</p>
      <button class="btn primary" data-act="fuse-players" style="margin-bottom:0">Fusionner</button></div>`;
  }

  html += `<div class="section-label">Apparence</div><div class="card">
    <label class="field" for="theme-select">Thème</label>
    <select id="theme-select">
      <option value="system">Automatique (système)</option>
      <option value="light">Clair</option>
      <option value="dark">Sombre</option>
    </select></div>`;

  html += `<div class="section-label">Compte</div><div class="card">`;
  if (S.state.user) {
    html += `<div class="row" style="border:none;padding:0 0 12px">
      <span class="name">${esc(S.state.user.name)}</span>
      <span class="sub">${S.state.user.mode === "apple" ? "Apple" : "Google"}</span></div>`;
  } else {
    html += `<p class="hint">Aucun compte : les parties restent dans ce navigateur.</p>`;
  }
  html += `</div>`;
  if (S.state.user) html += `<button class="btn secondary" data-act="sign-out">Se déconnecter</button>`;
  html += `<button class="btn danger" data-act="wipe">Supprimer mes données</button>`;
  return html;
}

/**
 * Ce qu'il faut dire quand la suppression n'a pas abouti.
 *
 * Elle échouait en silence, et l'écran annonçait « Données supprimées » dans
 * tous les cas. Le message doit donc dire ce qui reste, et quoi faire.
 */
function wipeFailure(e) {
  if (e?.dataDeleted) {
    return "Vos joueurs et vos parties sont effacés, mais votre compte n'a pas pu l'être. "
      + "Reconnectez-vous, puis relancez la suppression.";
  }
  if (e?.code === "sync/unavailable") {
    return "Rien n'a été effacé : la connexion à votre compte n'est pas établie. "
      + "Vérifiez votre connexion au réseau, rouvrez le site, puis relancez la suppression.";
  }
  if (e?.code === "auth/popup-blocked") {
    return "Rien n'a été effacé : autorisez la fenêtre de reconnexion, puis relancez la suppression.";
  }
  if (e?.code === "auth/popup-closed-by-user" || e?.code === "auth/cancelled-popup-request") {
    return "Rien n'a été effacé : la reconnexion n'a pas été menée à son terme.";
  }
  if (e?.code === "auth/user-mismatch") {
    return "Rien n'a été effacé : ce n'est pas le compte ouvert ici. "
      + "Recommencez en choisissant le même compte.";
  }
  return "Rien n'a été effacé : la suppression n'a pas abouti. Vérifiez votre connexion au réseau, puis réessayez.";
}

/**
 * Les parties terminées, de la plus récente à la plus ancienne.
 *
 * Sans cet écran, une partie sortait de l'interface dès qu'on la quittait :
 * elle nourrissait encore les statistiques, mais plus rien ne permettait d'y
 * revenir pour corriger une saisie.
 */
function screenHistory() {
  const finished = S.state.sessions
    .filter(E.isFinished)
    .slice()
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  let html = `<h1 style="font-size:28px;margin-bottom:18px">Historique</h1>`;
  if (!finished.length) {
    return html + `<div class="empty">Les parties que vous aurez terminées s'afficheront ici,
      et vous pourrez y revenir pour corriger les points.</div>`;
  }

  html += `<div class="card">` + finished.map((s) => {
    const w = E.winnerIndex(s);
    const scores = s.entrants.map((e, i) => `${esc(e.name)} ${E.total(s, i)}`).join(" · ");
    const when = new Date(s.date).toLocaleDateString("fr-FR",
      { day: "numeric", month: "short", year: "numeric" });
    return `<div class="row">
      <span class="glyph" style="width:28px">${glyph(s.gameId, 20)}</span>
      <button class="hist-open" data-act="open-session" data-id="${s.id}">
        <span class="name">${esc(s.gameName)}</span>
        <span class="sub tab">${scores}</span>
      </button>
      <span class="sub" style="text-align:right">
        ${w === null ? "" : `🏆 ${esc(s.entrants[w].name)}<br>`}${when}</span>
      <button class="icon-btn" data-act="del-session" data-id="${s.id}"
        aria-label="Supprimer la partie de ${esc(s.gameName)}">✕</button></div>`;
  }).join("") + `</div>`;
  return html;
}

/**
 * Statistiques d'un joueur, filtrables.
 *
 * Trois filtres sur une seule ligne, au-dessus de tout ce qu'ils cadrent :
 * joueur, jeu, coéquipier. Tout ce qui suit se recalcule sur la même tranche,
 * pour que les chiffres ne se contredisent jamais entre deux blocs.
 */
function screenStats() {
  if (!S.state.players.length) {
    return `<h1 style="font-size:28px;margin-bottom:18px">Statistiques</h1>
      <div class="empty">Ajoutez des joueurs et terminez une partie pour voir les statistiques apparaître ici.</div>`;
  }
  scratch.statPlayer ??= S.state.players[0].id;
  const player = S.playerById(scratch.statPlayer) ?? S.state.players[0];
  scratch.statGame ??= "all";
  scratch.statMate ??= "all";

  // Toutes les parties terminées où ce joueur figure — avant les filtres jeu et
  // coéquipier, qui servent à peupler les listes déroulantes.
  const mine = S.state.sessions.filter(E.isFinished).map((s) => {
    const idx = s.entrants.findIndex((e) => e.playerIds.includes(player.id));
    return idx < 0 ? null : { s, idx, win: E.winnerIndex(s) === idx };
  }).filter(Boolean);

  const gameChoices = new Map();
  const mateChoices = new Map();
  mine.forEach(({ s, idx }) => {
    gameChoices.set(s.gameId, s.gameName);
    s.entrants[idx].playerIds.filter((id) => id !== player.id)
      .forEach((id) => mateChoices.set(id, S.playerById(id)?.name ?? "Joueur retiré"));
  });

  // Un filtre qui ne correspond plus à rien — le coéquipier a été supprimé —
  // bloquerait l'écran sur zéro partie sans dire pourquoi. On le relâche.
  if (scratch.statGame !== "all" && !gameChoices.has(scratch.statGame)) scratch.statGame = "all";
  if (scratch.statMate !== "all" && !mateChoices.has(scratch.statMate)) scratch.statMate = "all";

  const rows = mine.filter(({ s, idx }) =>
    (scratch.statGame === "all" || s.gameId === scratch.statGame) &&
    (scratch.statMate === "all" || s.entrants[idx].playerIds.includes(scratch.statMate)));

  let played = 0, won = 0;
  const perGame = new Map(), teammates = new Map(), opponents = new Map();
  rows.forEach(({ s, idx, win }) => {
    played++; if (win) won++;
    const g = perGame.get(s.gameId) ?? { name: s.gameName, p: 0, w: 0 };
    g.p++; if (win) g.w++; perGame.set(s.gameId, g);
    s.entrants[idx].playerIds.filter((id) => id !== player.id).forEach((id) => {
      const t = teammates.get(id) ?? { p: 0, w: 0 };
      t.p++; if (win) t.w++; teammates.set(id, t);
    });
    s.entrants.forEach((e, i) => {
      if (i === idx) return;
      e.playerIds.forEach((id) => {
        const o = opponents.get(id) ?? { p: 0, w: 0 };
        o.p++; if (win) o.w++; opponents.set(id, o);
      });
    });
  });
  const rate = played ? Math.round((won / played) * 100) : 0;

  const option = (v, label, sel) =>
    `<option value="${esc(v)}"${v === sel ? " selected" : ""}>${esc(label)}</option>`;

  let html = `<h1 style="font-size:28px;margin-bottom:14px">Statistiques</h1>
    <div class="filters">
      <label><span class="field">Joueur</span>
        <select id="stat-player">${S.state.players.map((p) =>
          option(p.id, p.name, player.id)).join("")}</select></label>
      <label><span class="field">Jeu</span>
        <select id="stat-game">${option("all", "Tous les jeux", scratch.statGame)}${
          [...gameChoices].map(([id, name]) => option(id, name, scratch.statGame)).join("")}</select></label>
      <label><span class="field">Coéquipier</span>
        <select id="stat-mate">${option("all", "Peu importe", scratch.statMate)}${
          [...mateChoices].map(([id, name]) => option(id, name, scratch.statMate)).join("")}</select></label>
    </div>`;

  if (!played) {
    return html + `<div class="empty">Aucune partie terminée ne correspond à ces filtres.</div>`;
  }

  // Bilan : quatre nombres et une jauge. Un camembert « gagnées / perdues »
  // dirait la même chose en moins lisible.
  html += `<div class="card">
      <div class="statgrid">
        <div><div class="v">${played}</div><div class="k">Jouées</div></div>
        <div><div class="v">${won}</div><div class="k">Gagnées</div></div>
        <div><div class="v">${played - won}</div><div class="k">Perdues</div></div>
        <div><div class="v">${rate} %</div><div class="k">Victoires</div></div>
      </div>
      ${C.meter(rate, "Taux de victoire")}</div>`;

  // L'anneau ne dit quelque chose que sur plusieurs jeux : filtré sur un seul,
  // il n'aurait qu'une part.
  const gameEntries = [...perGame.entries()]
    .map(([id, v]) => ({ key: id, label: v.name, value: v.p }))
    .sort((a, b) => b.value - a.value);

  if (gameEntries.length > 1) {
    const folded = C.foldTail(gameEntries);
    html += `<div class="section-label">Répartition des parties</div>
      <div class="card chart-card">
        ${C.donut(folded, { centerValue: played, centerLabel: played > 1 ? "parties" : "partie" })}
        ${C.donutLegend(folded)}</div>`;
  }

  // Toutes les barres de l'écran se mesurent sur la même échelle — le plus
  // grand nombre de parties jouées, quel que soit le bloc — pour qu'une
  // longueur veuille dire la même chose partout.
  const maxPlayed = Math.max(
    ...[...perGame.values(), ...teammates.values(), ...opponents.values()].map((v) => v.p), 1);

  const winBars = (entries, title, byPlayer) => {
    if (!entries.length) return "";
    return `<div class="section-label">${title}</div><div class="card">` +
      C.winBars(entries.map((e) => ({
        label: e.name,
        won: e.w,
        played: e.p,
        lead: byPlayer ? avatar(e.name, e.colorIndex ?? 0, true) : "",
      })), { maxPlayed }) + C.winBarsKey() + `</div>`;
  };

  if (perGame.size > 1) {
    html += winBars([...perGame.values()].sort((a, b) => b.p - a.p)
      .map((v) => ({ name: v.name, p: v.p, w: v.w })), "Victoires par jeu", false);
  }

  const peers = (map) => [...map.entries()].map(([id, v]) => {
    const who = S.playerById(id);
    return { name: who?.name ?? "Joueur retiré", colorIndex: who?.colorIndex ?? 0, p: v.p, w: v.w };
  }).sort((a, b) => b.p - a.p);

  html += winBars(peers(teammates), "Avec qui", true);
  html += winBars(peers(opponents), "Contre qui", true);

  // Le tableau est l'équivalent lisible sans couleur, exigé dès qu'une teinte
  // porte une information. Il n'est pas un repli : il dit exactement la même
  // chose que les graphiques.
  html += `<details class="table-view"><summary>Voir les chiffres</summary>
    <table><thead><tr><th>Jeu</th><th>Jouées</th><th>Gagnées</th><th>Taux</th></tr></thead><tbody>` +
    [...perGame.values()].sort((a, b) => b.p - a.p).map((v) =>
      `<tr><td>${esc(v.name)}</td><td class="tab">${v.p}</td><td class="tab">${v.w}</td>
        <td class="tab">${v.p ? Math.round((v.w / v.p) * 100) : 0} %</td></tr>`).join("") +
    `</tbody></table></details>`;

  return html;
}

// --- rendu ----------------------------------------------------------------

const NAV = [
  ["home", "Jeux"],
  ["history", "Historique"],
  ["players", "Joueurs"],
  ["stats", "Statistiques"],
];

// Lien de retour vers l'atelier. La charte graphique JMprojectlab (indice F)
// le pose comme une règle pour les produits de l'atelier : la mention en
// toutes lettres, en lien vers la vitrine, par le mot et jamais par le sceau.
const SITE_FOOT = `<footer class="site-foot">
      <a href="https://jmprojectlab.fr/">Un atelier JMprojectlab</a>
    </footer>`;

export function render() {
  const root = document.getElementById("app");

  if (requiresSignIn()) {
    root.innerHTML = `<div class="shell"><div class="content">${screenLogin()}${SITE_FOOT}</div></div>`;
    return;
  }

  let body;
  switch (view.screen) {
    case "new": body = screenNewGame(); break;
    case "score": body = screenScoring(); break;
    case "history": body = screenHistory(); break;
    case "players": body = screenPlayers(); break;
    case "stats": body = screenStats(); break;
    default: body = screenHome();
  }

  const rail = `<nav class="rail" aria-label="Navigation principale">
      <div class="brand">Scornade</div>` +
    NAV.map(([key, label]) =>
      `<button class="rail-link" data-act="nav" data-screen="${key}"
        ${view.screen === key ? 'aria-current="page"' : ""}>${label}</button>`).join("") +
    `<div class="rail-foot">
      ${S.state.user ? `<button class="rail-link" data-act="sign-out">Se déconnecter</button>` : ""}
      <a class="rail-link" href="https://apps.apple.com/fr/app/id6802812197">Application iPhone</a>
      <a class="rail-link" href="politique-de-confidentialite.html">Confidentialité</a>
    </div></nav>`;

  const topbar = `<header class="topbar">
      <div class="brand">Scornade</div>` +
    NAV.filter(([k]) => k !== view.screen).map(([key, label]) =>
      `<button class="ghost" data-act="nav" data-screen="${key}">${label}</button>`).join("") +
    `</header>`;

  root.innerHTML = `<div class="shell">${rail}<div style="flex:1;display:flex;flex-direction:column">
      ${topbar}<main class="content">${body}${SITE_FOOT}</main></div></div>`;

  const themeSelect = document.getElementById("theme-select");
  if (themeSelect) themeSelect.value = S.getTheme();
  // Une synchronisation redessine l'écran : la recherche en cours s'y réapplique.
  if (scratch.gameQuery) applyGameSearch();
}

// --- interactions ---------------------------------------------------------

function currentSession() { return view.id ? S.sessionById(view.id) : null; }

function playTurn(session, outcome) {
  if (!outcome) return;
  // Le joueur qui lance, retenu avant que la main passe : c'est lui que le
  // résultat du lancer concerne, et `scratch.current` ne le désigne plus après
  // l'avance.
  const thrower = scratch.current;
  const deltas = session.entrants.map(() => 0);
  deltas[thrower] = outcome.delta;
  S.addRound(session, deltas);
  scratch.note = outcome.note ? { player: thrower, text: outcome.note } : null;
  if (outcome.advance) {
    const n = session.entrants.length;
    let next = (thrower + 1) % n;
    let guard = 0;
    while (session.molkkyOut?.[next] && guard < n) { next = (next + 1) % n; guard++; }
    scratch.current = next;
  }
}

export function bindEvents() {
  const root = document.getElementById("app");

  // La feuille modale vit à côté de `#app`, pas dedans : ses clics ne
  // remontaient donc pas jusqu'ici, et son bouton « Fermer » ne faisait rien.
  // On lui accroche le même gestionnaire.
  const onClick = (ev) => {
    const el = ev.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;

    // Un pavé numérique mobile n'a pas de touche de retour, et le champ de
    // saisie garde le focus tant qu'on tape : le clavier reste donc ouvert et
    // recouvre le bouton « Valider ». Dès qu'une action part, on relâche le
    // champ. Les valeurs sont déjà dans `scratch`,
    // écrites à l'événement `input` : rien ne se perd.
    const focused = document.activeElement;
    if (focused && focused !== el && typeof focused.blur === "function") focused.blur();
    const session = currentSession();

    switch (act) {
      case "nav": go({ screen: el.dataset.screen }); break;
      case "home": go({ screen: "home" }); break;
      case "filter": S.state.filter = el.dataset.key; render(); break;
      case "pick-game": go({ screen: "new", gameId: el.dataset.id }); break;
      case "open-session": go({ screen: "score", id: el.dataset.id }); break;

      case "rules": {
        const g = gameById(view.gameId);
        openSheet(`Règles · ${g.name}`, g.rules);
        break;
      }
      case "close-sheet": document.getElementById("sheet").close(); break;

      case "cycle": {
        const g = gameById(view.gameId);
        const id = el.dataset.id;
        const cur = scratch.assign[id] ?? 0;
        scratch.assign[id] = cur >= (g.team ? 2 : 1) ? 0 : cur + 1;
        render();
        break;
      }
      case "target": {
        scratch.target = Math.max(0, Math.min(10000, scratch.target + Number(el.dataset.delta)));
        render();
        break;
      }
      case "quick-add": {
        const input = document.getElementById("quick-player");
        const name = input.value.trim();
        if (name) { S.addPlayer(name); render(); }
        break;
      }
      case "start": {
        const g = gameById(view.gameId);
        const a = scratch.assign;
        let entrants;
        if (g.team) {
          const t1 = S.state.players.filter((p) => a[p.id] === 1);
          const t2 = S.state.players.filter((p) => a[p.id] === 2);
          entrants = [
            { name: t1.map((p) => p.name).join(" + "), colorIndex: 0, playerIds: t1.map((p) => p.id) },
            { name: t2.map((p) => p.name).join(" + "), colorIndex: 3, playerIds: t2.map((p) => p.id) },
          ];
        } else {
          entrants = S.state.players.filter((p) => a[p.id] === 1)
            .map((p) => ({ name: p.name, colorIndex: p.colorIndex, playerIds: [p.id] }));
        }
        const created = S.createSession(g, entrants, scratch.target);
        go({ screen: "score", id: created.id });
        break;
      }

      case "validate-generic": {
        S.addRound(session, scratch.inputs.map((v) => parseInt(v, 10) || 0));
        scratch.inputs = null;
        render();
        break;
      }
      // Le pavé numérique d'Android n'a pas de touche « - » : sans ce bouton,
      // un score négatif est impossible à saisir sur l'app Android, qui est ce
      // site lancé par Chrome. iOS n'a pas le problème, son clavier de saisie
      // générique est `numbersAndPunctuation`.
      case "flip-sign": {
        const i = Number(el.dataset.i);
        const v = String(scratch.inputs[i] ?? "").trim();
        scratch.inputs[i] = v.startsWith("-") ? v.slice(1) : `-${v}`;
        renderKeepingFocus();
        break;
      }
      case "flip-round-sign": {
        const field = document.querySelector(`.round-edit[data-i="${el.dataset.i}"]`);
        if (field) {
          const v = field.value.trim();
          field.value = v.startsWith("-") ? v.slice(1) : `-${v}`;
          field.focus();
        }
        break;
      }
      case "phase-done": {
        const i = Number(el.dataset.i);
        scratch.phaseDone[i] = !scratch.phaseDone[i];
        render();
        break;
      }
      case "validate-phase": {
        S.addPhaseRound(session, scratch.inputs.map((v) => parseInt(v, 10) || 0), scratch.phaseDone);
        scratch.inputs = null;
        scratch.phaseDone = null;
        render();
        break;
      }
      case "sk-bid":
      case "sk-tricks": {
        const f = skForm(session);
        const i = Number(el.dataset.i);
        const key = act === "sk-bid" ? "bids" : "tricks";
        // Un pari, comme un nombre de plis, ne dépasse pas les cartes en main.
        f[key][i] = Math.max(0, Math.min(skCards(session), f[key][i] + Number(el.dataset.d)));
        render();
        break;
      }
      case "sk-primes": {
        const f = skForm(session);
        const i = Number(el.dataset.i);
        f.open = f.open === i ? null : i;
        render();
        break;
      }
      case "sk-bonus": {
        const f = skForm(session);
        const i = Number(el.dataset.i);
        const k = el.dataset.k;
        const def = E.SKULL_KING_BONUSES.find((b) => b.key === k);
        if (!def) break;
        f.bonuses[i] ??= {};
        f.bonuses[i][k] = Math.max(0, Math.min(def.max, (f.bonuses[i][k] ?? 0) + Number(el.dataset.d)));
        render();
        break;
      }
      case "validate-sk": {
        const round = skRound(session);
        if (round.tricks.reduce((a, v) => a + v, 0) > round.cards) return;
        // Copie : `scratch` est jeté à chaque rendu, la manche enregistrée non.
        S.addSkullKingRound(session, {
          cards: round.cards,
          bids: [...round.bids],
          tricks: [...round.tricks],
          bonuses: round.bonuses.map((b) => ({ ...b })),
        });
        scratch.sk = null;
        render();
        break;
      }
      case "payoo-fill": {
        const i = payooFillIndex(scratch.inputs, scratch.entryFocus);
        const others = scratch.inputs.reduce((a, v, j) => a + (j === i ? 0 : parseInt(v, 10) || 0), 0);
        scratch.inputs[i] = String(Math.max(0, E.PAYOO_ROUND_TOTAL - others));
        render();
        break;
      }
      case "payoo-validate": {
        const values = scratch.inputs.map((v) => parseInt(v, 10) || 0);
        if (values.reduce((a, b) => a + b, 0) !== E.PAYOO_ROUND_TOTAL) return;
        S.addRound(session, values);
        scratch.inputs = null;
        scratch.entryFocus = null;
        render();
        break;
      }
      case "del-round": S.deleteRound(session, Number(el.dataset.i)); render(); break;
      case "undo": S.undoRound(session); scratch.note = null; render(); break;
      case "finish": S.finishSession(session); toast("Partie terminée."); render(); break;
      case "reopen": S.reopenSession(session); toast("Partie reprise."); render(); break;

      case "edit-round": openRoundEditor(session, Number(el.dataset.i)); break;
      case "save-round": {
        const dlg = document.getElementById("sheet");
        const deltas = [...dlg.querySelectorAll(".round-edit")]
          .map((input) => parseInt(input.value, 10) || 0);
        S.updateRound(session, Number(el.dataset.i), deltas);
        dlg.close();
        toast("Manche corrigée.");
        render();
        break;
      }

      case "del-session": {
        if (!confirm("Supprimer cette partie ? Elle disparaîtra aussi des statistiques.")) break;
        S.deleteSession(el.dataset.id);
        render();
        break;
      }
      case "replay":
        S.resetSession(session, el.dataset.keep === "1");
        scratch = {};
        render();
        break;

      case "b-taker": scratch.belote.taker = Number(el.dataset.v); render(); break;
      case "b-suit": scratch.belote.suit = el.dataset.v; render(); break;
      case "b-belote": {
        const k = el.dataset.v === "0" ? "b0" : "b1";
        scratch.belote[k] = !scratch.belote[k];
        render();
        break;
      }
      case "b-capot": {
        const v = Number(el.dataset.v);
        const f = scratch.belote;
        if (f.capot === v) { f.capot = null; f.p0 = ""; f.p1 = ""; }
        else { f.capot = v; f.p0 = "0"; f.p1 = "0"; }
        render();
        break;
      }
      case "b-validate": {
        const f = scratch.belote;
        const round = {
          takerTeam: f.taker, suit: f.suit,
          cardPoints: [parseInt(f.p0, 10) || 0, parseInt(f.p1, 10) || 0],
          belote: [f.b0, f.b1], capotTeam: f.capot,
          // Les points en jeu sont inscrits dans la donne : le détail affiché
          // reste celui qui a servi au calcul, même des mois plus tard.
          pending: E.belotePending(session.beloteRounds ?? []),
        };
        session.beloteRounds.push(round);
        S.addRound(session, E.beloteDeltas(round));
        scratch.belote = null;
        render();
        break;
      }

      case "pick-player": scratch.current = Number(el.dataset.i); render(); break;
      case "dart": playTurn(session, E.dartsThrow(session, scratch.current, Number(el.dataset.v))); render(); break;
      case "dart-submit": {
        const value = parseInt(document.getElementById("dart-input").value, 10);
        if (Number.isNaN(value)) return;
        playTurn(session, E.dartsThrow(session, scratch.current, value));
        render();
        break;
      }
      case "molkky": {
        const score = Number(el.dataset.v);
        const before = scratch.current;
        playTurn(session, E.molkkyThrow(session, before, score));
        if (E.molkkyMiss(session, before, score === 0)) {
          scratch.note = { player: before, text: "Trois ratés — joueur éliminé." };
        }
        S.commit();
        render();
        break;
      }

      case "yams-player": scratch.selected = Number(el.dataset.i); render(); break;
      case "yams-fixed": {
        session.yamsGrid[Number(el.dataset.p)][Number(el.dataset.c)] = Number(el.dataset.v);
        if (E.yamsAllFilled(session)) session.manuallyFinished = true;
        S.commit();
        render();
        break;
      }

      case "add-player": {
        const input = document.getElementById("new-player");
        const name = input.value.trim();
        if (name) { S.addPlayer(name); render(); }
        break;
      }
      case "del-player": S.removePlayer(el.dataset.id); render(); break;
      case "fuse-players": {
        const kept = document.getElementById("fuse-kept").value;
        const dup = document.getElementById("fuse-dup").value;
        if (!kept || !dup) return toast("Choisissez les deux fiches.");
        if (kept === dup) return toast("Choisissez deux fiches différentes.");
        const a = S.playerById(dup)?.name, b = S.playerById(kept)?.name;
        if (!confirm(`« ${a} » rejoint « ${b} ». Cette action ne s'annule pas.`)) return;
        S.fusePlayers(dup, kept);
        toast("Fiches fusionnées.");
        render();
        break;
      }
      case "accept-invite": {
        const inv = S.state.pendingInvite;
        S.state.pendingInvite = null;
        sessionStorage.removeItem("sm.invite");
        if (inv) { S.linkInvite(inv, el.dataset.id || null); toast(`${inv.name} ajouté à vos joueurs.`); }
        render();
        break;
      }
      case "dismiss-invite":
        S.state.pendingInvite = null;
        sessionStorage.removeItem("sm.invite");
        render();
        break;
      case "share-code": {
        const url = el.dataset.url;
        if (navigator.share) navigator.share({ title: "Mon code joueur Scornade", url }).catch(() => {});
        else navigator.clipboard?.writeText(url).then(() => toast("Lien copié."));
        break;
      }
      case "import-guest": S.resolveGuestImport(true); render(); break;
      case "skip-import": S.resolveGuestImport(false); render(); break;

      case "sign-apple": auth?.signInApple().catch((e) => toast(e.message)); break;
      case "sign-google": auth?.signInGoogle().catch((e) => toast(e.message)); break;
      case "continue-guest": S.continueAsGuest(); render(); break;
      case "sign-out":
        (auth ? auth.signOut() : Promise.resolve()).finally(() => { S.signOut(); go({ screen: "home" }); });
        break;
      case "wipe": {
        if (!confirm("Effacer définitivement vos joueurs, vos parties et votre compte ?")) return;
        S.deleteEverything().then(
          () => { toast("Données supprimées."); go({ screen: "home" }); },
          (e) => { alert(wipeFailure(e)); render(); },
        );
        break;
      }

      case "share": {
        const text = el.dataset.text;
        if (navigator.share) navigator.share({ text }).catch(() => {});
        else navigator.clipboard?.writeText(text).then(() => toast("Résultat copié."));
        break;
      }
    }
  };

  root.addEventListener("click", onClick);
  document.getElementById("sheet").addEventListener("click", onClick);

  // Retenir la case de saisie active : cliquer sur « Compléter » lui fait perdre
  // le focus avant que l'action ne s'exécute.
  root.addEventListener("focusin", (ev) => {
    if (ev.target.classList?.contains("entry")) scratch.entryFocus = Number(ev.target.dataset.i);
  });

  root.addEventListener("input", (ev) => {
    const el = ev.target;
    if (el.id === "game-search") { applyGameSearch(); return; }
    const session = currentSession();

    if (el.classList.contains("entry")) {
      scratch.inputs[Number(el.dataset.i)] = el.value;
      // Papayoo affiche un compteur vivant : seul son pied se redessine à la
      // frappe. Redessiner l'écran remplaçait la case en cours de saisie, et
      // le curseur ne revenait pas toujours où il était : sur l'app Android,
      // il retombait au début du champ et 83 s'inscrivait 38.
      if (session && gameOfSession(session).engine === "payoo") payooRefresh(session);
      return;
    }
    if (el.classList.contains("b-pts")) {
      const t = Number(el.dataset.t);
      const f = scratch.belote;
      if (el.value === "") { f[t === 0 ? "p0" : "p1"] = ""; beloteRefresh(session); return; }
      const n = Math.max(0, Math.min(162, parseInt(el.value, 10) || 0));
      f[t === 0 ? "p0" : "p1"] = String(n);
      f[t === 0 ? "p1" : "p0"] = String(162 - n);   // le complément à 162 se déduit
      // Même raison qu'au Papayoo : les deux cases restent en place. Le
      // complément est écrit dans celle d'en face, et la valeur saisie n'est
      // réécrite que si elle a été bornée — 200 devient 162.
      const other = document.getElementById(t === 0 ? "b-p1" : "b-p0");
      if (other) other.value = f[t === 0 ? "p1" : "p0"];
      if (String(n) !== el.value) el.value = String(n);
      beloteRefresh(session);
      return;
    }
    if (el.classList.contains("yams-cell")) {
      const p = Number(el.dataset.p), c = Number(el.dataset.c);
      session.yamsGrid[p][c] = el.value.trim() === "" ? -1 : Math.max(0, parseInt(el.value, 10) || 0);
      if (E.yamsAllFilled(session)) { session.manuallyFinished = true; S.commit(); render(); return; }
      S.commit();
    }
  });

  root.addEventListener("change", (ev) => {
    // Changer de joueur remet les deux autres filtres à zéro : ses jeux et ses
    // coéquipiers ne sont pas ceux du précédent, et garder la sélection
    // afficherait « aucune partie » sans raison apparente.
    if (ev.target.id === "stat-player") {
      scratch.statPlayer = ev.target.value;
      scratch.statGame = "all";
      scratch.statMate = "all";
      render();
    }
    if (ev.target.id === "stat-game") { scratch.statGame = ev.target.value; render(); }
    if (ev.target.id === "stat-mate") { scratch.statMate = ev.target.value; render(); }
    if (ev.target.id === "theme-select") S.setTheme(ev.target.value);
  });

  root.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    const id = ev.target.id;
    if (id === "dart-input") {
      const value = parseInt(ev.target.value, 10);
      if (!Number.isNaN(value)) { playTurn(currentSession(), E.dartsThrow(currentSession(), scratch.current, value)); render(); }
    }
    if (id === "new-player" || id === "quick-player") {
      const name = ev.target.value.trim();
      if (name) { S.addPlayer(name); render(); }
    }
  });
}

/** Le rendu remplace tout : on remet le curseur là où il était. */
function renderKeepingFocus() {
  const active = document.activeElement;
  const key = active?.id || (active?.classList.contains("entry") ? `entry-${active.dataset.i}` : null);
  const start = active?.selectionStart, end = active?.selectionEnd;
  render();
  if (!key) return;
  const back = key.startsWith("entry-")
    ? document.querySelector(`.entry[data-i="${key.slice(6)}"]`)
    : document.getElementById(key);
  if (!back) return;
  back.focus();
  try { back.setSelectionRange(start, end); } catch { /* input[type=number] refuse */ }
}
