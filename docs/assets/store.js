// État de l'application et persistance.
//
// Deux couches, comme côté iOS :
//   • localStorage : lecture instantanée et fonctionnement hors ligne ;
//   • Firestore : synchronisation entre appareils, activée seulement si une
//     configuration Firebase est fournie.
//
// Sans configuration, le site reste pleinement utilisable en local. C'est ce qui
// permet de le déployer et de l'essayer avant d'avoir créé le projet Firebase.

import { HUES } from "./data.js";
import { isFinished, winnerIndex, skullKingDeltas } from "./engine.js";

const KEY_USER = "sm.user";

// Un espace de stockage par compte, plus un sans compte (« guest »). Avant,
// joueurs et parties vivaient sous deux clés communes : en changeant de
// compte, ceux du compte précédent restaient et partaient sur le serveur du
// suivant. Rien ne passe plus d'un espace à l'autre sans accord explicite.
const GUEST = "guest";
const LEGACY_PLAYERS = "sm.players";
const LEGACY_SESSIONS = "sm.sessions";
const spaceOf = (user) => (user ? user.id : GUEST);
const keyPlayers = (space) => `sm.players.${space}`;
const keySessions = (space) => `sm.sessions.${space}`;
const keyDeclined = (space) => `sm.guestImport.declined.${space}`;
const KEY_LANG = "sm.languagePreference";
const KEY_THEME = "sm.theme";
// Choix « sans compte » retenu : sans lui, l'écran de connexion reviendrait à
// chaque lancement, et l'app serait un mur pour qui ne veut pas de compte.
const KEY_GUEST = "sm.guest";

export const state = {
  players: [],
  sessions: [],
  user: null,
  /** Vrai quand « Continuer sans compte » a été choisi. Même mode que
      `AuthMode.guest` côté iOS : l'app s'utilise entièrement, en local. */
  guest: false,
  /** Données sans compte proposées à l'import après une connexion. */
  pendingImport: null,
  /** Code joueur reçu par lien (QR scanné avec l'appareil photo). */
  pendingInvite: null,
  filter: "all",
  /** Renseigné par firebase.js quand la synchronisation est active. */
  sync: null,
  /** Posé par l'amorçage : appelé quand une correction du catalogue arrive. */
  onCatalogChange: null,
};

const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
function emit() { listeners.forEach((fn) => fn()); }

// En majuscules, comme l'app iOS : un même identifiant donne alors le même
// document Firestore des deux côtés.
export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID().toUpperCase() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`);

/** Fiches supprimées ici que le serveur renvoie encore : un instantané parti
 *  avant l'effacement ne doit pas les remettre dans le carnet. */
const deletedPlayerIds = new Set();

// --- Persistance locale ---------------------------------------------------

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* quota ou navigation privée */ }
}

export function load() {
  state.user = readJSON(KEY_USER, null);
  state.guest = localStorage.getItem(KEY_GUEST) === "1";
  migrateLegacy();
  loadSpace();
}

/** Les anciennes clés communes vont à l'espace ouvert, puis disparaissent. */
function migrateLegacy() {
  const space = spaceOf(state.user);
  [[LEGACY_PLAYERS, keyPlayers(space)], [LEGACY_SESSIONS, keySessions(space)]].forEach(([old, next]) => {
    try {
      const raw = localStorage.getItem(old);
      if (raw === null) return;
      if (localStorage.getItem(next) === null) localStorage.setItem(next, raw);
      localStorage.removeItem(old);
    } catch { /* navigation privée */ }
  });
}

function loadSpace() {
  const space = spaceOf(state.user);
  state.players = readJSON(keyPlayers(space), []);
  state.sessions = readJSON(keySessions(space), []);
}

function persistLocal() {
  const space = spaceOf(state.user);
  writeJSON(keyPlayers(space), state.players);
  writeJSON(keySessions(space), state.sessions);
}

/** Enregistre, pousse vers Firestore si branché, puis redessine. */
export function commit() {
  persistLocal();
  state.sync?.push(state);
  emit();
}

// --- Préférences ----------------------------------------------------------

export const getLanguage = () => localStorage.getItem(KEY_LANG) || "system";
export const setLanguage = (v) => { localStorage.setItem(KEY_LANG, v); emit(); };
// Le thème nuit et braise de l'icône est le défaut ; « Système » et « Clair »
// restent proposés dans les réglages.
export const getTheme = () => localStorage.getItem(KEY_THEME) || "dark";
export function setTheme(v) {
  localStorage.setItem(KEY_THEME, v);
  applyTheme();
  emit();
}
export function applyTheme() {
  const t = getTheme();
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
}

// --- Compte ---------------------------------------------------------------

export function setUser(user) {
  const changed = spaceOf(user) !== spaceOf(state.user);
  state.user = user;
  if (user) writeJSON(KEY_USER, user);
  else localStorage.removeItem(KEY_USER);
  if (changed) {
    // Chaque compte retrouve son espace, et lui seul.
    loadSpace();
    state.pendingImport = null;
    if (user) offerGuestImport();
  }
  emit();
}

/** Entre dans l'espace sans compte, et s'en souvient au prochain lancement.
 *  Les parties restent sur l'appareil ; se connecter plus tard propose de les
 *  reprendre dans le compte (voir `offerGuestImport`). */
export function continueAsGuest() {
  state.guest = true;
  localStorage.setItem(KEY_GUEST, "1");
  emit();
}

// --- Import des données sans compte --------------------------------------

function offerGuestImport() {
  const space = spaceOf(state.user);
  if (space === GUEST || localStorage.getItem(keyDeclined(space))) return;
  const players = readJSON(keyPlayers(GUEST), []).filter((g) => !state.players.some((p) => p.id === g.id));
  const sessions = readJSON(keySessions(GUEST), []).filter((g) => !state.sessions.some((s) => s.id === g.id));
  if (players.length || sessions.length) {
    state.pendingImport = { players: players.length, sessions: sessions.length };
  }
}

/**
 * Accepté : joueurs et parties sans compte rejoignent le compte, puis quittent
 * l'espace sans compte. Un joueur du même nom qu'un joueur du compte est la
 * même personne : ses parties passent sur la fiche existante. Refusé : rien ne
 * bouge, et la question n'est plus posée pour ce compte.
 */
export function resolveGuestImport(accept) {
  state.pendingImport = null;
  const space = spaceOf(state.user);
  if (space === GUEST) return emit();
  if (!accept) {
    try { localStorage.setItem(keyDeclined(space), "1"); } catch { /* navigation privée */ }
    return emit();
  }
  const same = (a, b) => a.localeCompare(b, "fr", { sensitivity: "base" }) === 0;
  const remap = new Map();
  readJSON(keyPlayers(GUEST), []).forEach((g) => {
    if (state.players.some((p) => p.id === g.id)) return;
    const twin = state.players.find((p) => same(p.name, g.name));
    if (twin) remap.set(g.id, twin.id);
    else state.players.push(g);
  });
  readJSON(keySessions(GUEST), []).forEach((g) => {
    if (state.sessions.some((s) => s.id === g.id)) return;
    g.entrants.forEach((e) => { e.playerIds = e.playerIds.map((id) => remap.get(id) ?? id); });
    state.sessions.push(g);
  });
  state.players.sort((a, b) => a.name.localeCompare(b.name));
  state.sessions.sort((a, b) => (a.date < b.date ? 1 : -1));
  [keyPlayers(GUEST), keySessions(GUEST)].forEach((k) => localStorage.removeItem(k));
  commit();
}

export function signOut() {
  state.sync?.stop();
  state.sync = null;
  // Se déconnecter ramène au choix du départ : compte, ou pas de compte.
  state.guest = false;
  localStorage.removeItem(KEY_GUEST);
  setUser(null);
}

/**
 * Efface tout, côté serveur puis localement. Irréversible.
 *
 * Le serveur d'abord : s'il refuse, rien n'est effacé ici et l'erreur remonte
 * à l'écran. L'ordre inverse vidait l'interface en laissant les parties sur le
 * serveur, sans que personne le sache.
 *
 * Sans compte, `state.sync` est nul : il n'y a rien sur un serveur, et
 * l'effacement local suffit. Avec un compte, ce même `state.sync` nul dit
 * l'inverse — le serveur est hors de portée — et la suppression est refusée
 * plutôt qu'annoncée.
 */
export async function deleteEverything() {
  const sync = state.sync;
  // Un compte, mais pas de synchronisation : le SDK n'a pas fini de démarrer,
  // ou il est injoignable. Les joueurs, les parties et le compte sont alors sur
  // le serveur, et rien ici ne peut les y toucher. Vider l'appareil
  // annoncerait une réussite que personne n'a obtenue — c'est exactement ce que
  // faisait le `catch {}` d'avant, par un autre chemin. On ne touche donc à
  // rien, et l'écran le dit.
  if (state.user && !sync) {
    const e = new Error("compte injoignable");
    e.code = "sync/unavailable";
    e.dataDeleted = false;
    throw e;
  }
  // La synchronisation est en place, mais la session Firebase qu'elle porte a
  // pu disparaître depuis : jeton révoqué, identifiants changés, compte touché
  // depuis un autre appareil. Le SDK prévient par son écouteur, qui oublie le
  // compte sans défaire l'objet de synchronisation — celui-ci reste alors une
  // coquille dont `deleteAll` n'a plus personne à qui parler. Sans ce refus
  // elle se terminait sans rien faire, l'appareil était vidé et l'écran
  // annonçait « Données supprimées », compte et documents intacts sur le
  // serveur : le même mensonge que le `catch {}`, par un troisième chemin.
  // C'est le contrôle que le Swift fait au même endroit, sur
  // `Auth.auth().currentUser` (`DeleteFailure.notConnected`).
  if (sync && typeof sync.hasSession === "function" && !sync.hasSession()) {
    const e = new Error("session perdue");
    e.code = "sync/unavailable";
    e.dataDeleted = false;
    throw e;
  }
  try {
    await sync?.deleteAll();
  } catch (e) {
    // Les documents sont déjà partis du serveur : les garder ici les y
    // renverrait au prochain envoi. On vide donc quand même, et l'écran dira
    // ce qui reste — le compte.
    if (e?.dataDeleted) wipeLocal();
    throw e;
  }
  wipeLocal();
}

/** Vide l'appareil. Toujours possible, sans aller sur le réseau. */
function wipeLocal() {
  const space = spaceOf(state.user);
  state.players = [];
  state.sessions = [];
  state.sync = null;
  [keyPlayers(space), keySessions(space), KEY_USER].forEach((k) => localStorage.removeItem(k));
  state.user = null;
  emit();
}

// --- Joueurs --------------------------------------------------------------

export function addPlayer(name, email = null, linkedUid = null) {
  const used = new Set(state.players.map((p) => p.colorIndex));
  let free = 0;
  while (free < HUES.length && used.has(free)) free++;
  if (free >= HUES.length) free = state.players.length % HUES.length;
  const player = { id: uid(), name, colorIndex: free, email };
  if (linkedUid) player.linkedUid = linkedUid;
  state.players.push(player);
  commit();
  return player;
}

// --- Code joueur ----------------------------------------------------------
//
// Le QR code « Mon code joueur » porte un lien vers ce site :
//   https://jmprojectlab.github.io/Scornade/?rejoindre=<uid>&n=<nom>&e=<e-mail>
// Scanné depuis l'app, il ajoute le joueur. Scanné avec l'appareil photo, il
// ouvre ce site, qui propose d'ajouter le joueur, et l'App Store à qui n'a pas
// l'app. Même format que PlayerInvite côté iOS.

export const INVITE_BASE = "https://jmprojectlab.github.io/Scornade/";

export function inviteURL(user) {
  const q = new URLSearchParams({ rejoindre: user.id, n: user.name });
  if (user.email) q.set("e", user.email);
  return `${INVITE_BASE}?${q}`;
}

/** Lit une invitation dans les paramètres d'une adresse ; null sinon. */
export function parseInvite(search) {
  const q = new URLSearchParams(search);
  const uidParam = q.get("rejoindre");
  const name = q.get("n");
  if (!uidParam || !name) return null;
  return { uid: uidParam, name, email: q.get("e") || null };
}

/** Fiche déjà reliée à ce compte, sinon même e-mail, sinon même nom. */
export function bestMatch(invite) {
  const free = state.players.filter((p) => !p.linkedUid);
  return state.players.find((p) => p.linkedUid === invite.uid)
    || (invite.email && free.find((p) => p.email?.toLowerCase() === invite.email.toLowerCase()))
    || free.find((p) => p.name.localeCompare(invite.name, "fr", { sensitivity: "base" }) === 0)
    || null;
}

/** Relie la fiche `existingId` au compte invité, ou crée une fiche reliée. */
export function linkInvite(invite, existingId = null) {
  const existing = existingId && playerById(existingId);
  if (!existing) return addPlayer(invite.name, invite.email, invite.uid);
  existing.linkedUid = invite.uid;
  if (!existing.email && invite.email) existing.email = invite.email;
  commit();
  return existing;
}

export function removePlayer(id) {
  state.players = state.players.filter((p) => p.id !== id);
  deletedPlayerIds.add(id);
  state.sync?.forget?.(id);
  commit();
}

export const playerById = (id) => state.players.find((p) => p.id === id);

/**
 * Deux fiches pour la même personne n'en font plus qu'une : les parties de
 * `duplicateId` passent sur `keptId`, puis la fiche en double disparaît. Les
 * statistiques suivent, puisqu'elles se calculent sur les identifiants.
 */
export function fusePlayers(duplicateId, keptId) {
  const dup = playerById(duplicateId);
  const kept = playerById(keptId);
  if (!dup || !kept || dup.id === kept.id) return;
  state.sessions.forEach((s) => s.entrants.forEach((e) => {
    if (!e.playerIds.includes(dup.id)) return;
    e.playerIds = [...new Set(e.playerIds.map((id) => (id === dup.id ? kept.id : id)))];
    if (e.name === dup.name) e.name = kept.name;
  }));
  if (!kept.email && dup.email) kept.email = dup.email;
  if (!kept.linkedUid && dup.linkedUid) kept.linkedUid = dup.linkedUid;
  state.players = state.players.filter((p) => p.id !== dup.id);
  deletedPlayerIds.add(dup.id);
  state.sync?.forget?.(dup.id);
  commit();
}

// --- Parties --------------------------------------------------------------

export function createSession(game, entrants, target) {
  const session = {
    id: uid(),
    gameId: game.id,
    gameName: game.name,
    date: new Date().toISOString(),
    target,
    higherWins: game.high,
    direction: game.engine === "countdown" ? "countdown" : "accumulate",
    entrants,
    rounds: [],
    manuallyFinished: false,
    seriesWins: null,
    beloteRounds: game.id === "belote" ? [] : null,
    yamsGrid: game.engine === "grid"
      ? entrants.map(() => Array(13).fill(-1))
      : null,
    molkkyMisses: game.engine === "molkky" ? entrants.map(() => 0) : null,
    molkkyOut: game.engine === "molkky" ? entrants.map(() => false) : null,
    roundLimit: game.roundLimit ?? 0,
    phaseRounds: game.engine === "phase" ? [] : null,
    skullKingRounds: game.engine === "skullking" ? [] : null,
  };
  state.sessions.unshift(session);
  commit();
  return session;
}

export const sessionById = (id) => state.sessions.find((s) => s.id === id);
export const activeSession = () => state.sessions.find((s) => !isFinished(s));

export function addRound(session, deltas) {
  session.rounds.push(deltas);
  commit();
}

/**
 * Phase 10 : une manche, ce sont des points de pénalité **et** la liste de ceux
 * qui ont posé leur phase. Les deux vont ensemble — annuler la manche doit
 * rendre sa phase à chacun. Même règle que `Store.addPhaseRound` côté iOS.
 */
export function addPhaseRound(session, deltas, completed) {
  session.phaseRounds ??= [];
  session.phaseRounds.push(session.entrants.map((_, i) => Boolean(completed[i])));
  session.rounds.push(session.entrants.map((_, i) => Number(deltas[i]) || 0));
  commit();
}

/**
 * Skull King : une manche, c'est le pari et les plis de chacun, et les points
 * qui en découlent. Les deux s'écrivent ensemble — corriger les points à la
 * main fait perdre le détail, comme à la belote.
 *
 * Même règle que `Store.addSkullKingRound` côté iOS.
 */
export function addSkullKingRound(session, round) {
  session.skullKingRounds ??= [];
  session.skullKingRounds.push(round);
  session.rounds.push(skullKingDeltas(round, session.entrants.length));
  commit();
}

export function undoRound(session) {
  if (!session.rounds.length) return;
  const last = session.rounds.length - 1;
  session.rounds.pop();
  // Sans ceci, la donne détaillée survivait à l'annulation et l'historique
  // d'une belote affichait une manche de plus que le score.
  dropStructuredRound(session, last);
  session.manuallyFinished = false;
  commit();
}

export function deleteRound(session, index) {
  if (index < 0 || index >= session.rounds.length) return;
  session.rounds.splice(index, 1);
  dropStructuredRound(session, index);
  session.manuallyFinished = false;
  commit();
}

/**
 * Corrige les points d'une manche déjà jouée.
 *
 * À la belote, `rounds` découle de la donne détaillée. Réécrire les points sans
 * toucher à cette donne les ferait diverger, donc on abandonne le détail de
 * cette manche-là : elle redevient une manche ordinaire, les autres gardent le
 * leur. Même règle que `Store.updateRound` côté iOS.
 */
export function updateRound(session, index, deltas) {
  if (index < 0 || index >= session.rounds.length) return;
  session.rounds[index] = session.entrants.map((_, i) => Number(deltas[i]) || 0);
  dropStructuredRound(session, index, true);
  session.manuallyFinished = false;
  commit();
}

/** `keepPhases` sert à la correction de points : à Phase 10, la phase posée
 *  pendant la manche reste acquise même si son décompte était faux. La
 *  suppression d'une manche, elle, la reprend. */
function dropStructuredRound(session, index, keepPhases = false) {
  if (session.beloteRounds && index < session.beloteRounds.length) {
    session.beloteRounds.splice(index, 1);
  }
  if (!keepPhases && session.phaseRounds && index < session.phaseRounds.length) {
    session.phaseRounds.splice(index, 1);
  }
  if (session.skullKingRounds && index < session.skullKingRounds.length) {
    session.skullKingRounds.splice(index, 1);
  }
}

/** Rouvre une partie close à la main. Une partie finie sur l'objectif reste
 *  finie tant que les scores ne redescendent pas — c'est `isFinished` qui
 *  tranche, pas ce drapeau seul. */
export function reopenSession(session) {
  session.manuallyFinished = false;
  commit();
}

export function resetSession(session, keepSeries) {
  if (keepSeries) {
    // Le vainqueur se lit avant la remise à zéro, sinon il n'y en a plus.
    const w = winnerIndex(session);
    if (w !== null) {
      const series = session.seriesWins ?? session.entrants.map(() => 0);
      series[w] += 1;
      session.seriesWins = series;
    }
  } else {
    session.seriesWins = null;
  }
  session.rounds = [];
  if (session.beloteRounds) session.beloteRounds = [];
  // Le tableau vide dit « cette partie suit des phases » ; le mettre à null
  // ferait retomber Phase 10 sur le décompte ordinaire.
  if (session.phaseRounds) session.phaseRounds = [];
  if (session.skullKingRounds) session.skullKingRounds = [];
  if (session.yamsGrid) session.yamsGrid = session.entrants.map(() => Array(13).fill(-1));
  if (session.molkkyMisses) {
    session.molkkyMisses = session.entrants.map(() => 0);
    session.molkkyOut = session.entrants.map(() => false);
  }
  session.manuallyFinished = false;
  commit();
}

export function finishSession(session) {
  session.manuallyFinished = true;
  commit();
}

export function deleteSession(id) {
  state.sessions = state.sessions.filter((s) => s.id !== id);
  commit();
}

// --- Fusion avec le serveur ----------------------------------------------

/**
 * Applique ce qui vient de Firestore. Comme sur iOS, une absence côté serveur
 * ne supprime rien : elle peut simplement signifier que l'entrée locale n'a pas
 * encore été poussée.
 */
/** Retire ce qu'un autre appareil a supprimé du serveur, sans rien renvoyer. */
export function dropRemoved(name, ids) {
  if (!ids.length) return;
  const gone = new Set(ids.map((id) => String(id).toUpperCase()));
  const kept = state[name].filter((item) => !gone.has(String(item.id).toUpperCase()));
  if (kept.length === state[name].length) return;
  state[name] = kept;
  persistLocal();
  emit();
}

export function mergeRemote({ players, sessions }) {
  if (players) {
    const remoteIds = new Set(players.map((p) => p.id));
    for (const id of deletedPlayerIds) if (!remoteIds.has(id)) deletedPlayerIds.delete(id);
  }
  if (players?.length) {
    const byId = new Map(state.players.map((p) => [p.id, p]));
    players.filter((p) => !deletedPlayerIds.has(p.id)).forEach((p) => byId.set(p.id, p));
    state.players = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  if (sessions?.length) {
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    sessions.forEach((s) => byId.set(s.id, s));
    state.sessions = [...byId.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  }
  persistLocal();
  emit();
}
