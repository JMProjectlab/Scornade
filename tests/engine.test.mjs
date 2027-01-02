// Tests du moteur de score du site.
//
// À lancer avec `node --test tests/engine.test.mjs`. Ils portent sur
// `docs/assets/engine.js`, qui calcule la même chose que `Models.swift` :
// une règle corrigée d'un côté doit l'être de l'autre, et ces tests disent
// ce que le côté web est censé faire.

import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../docs/assets/engine.js";
import { GAMES, gameById, glyph, applyCatalogOverrides } from "../docs/assets/data.js";

const session = (over = {}) => ({
  entrants: [{ name: "A" }, { name: "B" }, { name: "C" }],
  rounds: [],
  direction: "accumulate",
  target: 0,
  higherWins: false,
  manuallyFinished: false,
  ...over,
});

// --- Phase 10 -------------------------------------------------------------

test("Phase 10 — la phase se déduit des manches validées", () => {
  const s = session({ phaseRounds: [] });
  assert.equal(E.phaseOf(s, 0), 1);
  assert.equal(E.isFinished(s), false);

  for (let r = 0; r < 9; r++) {
    s.phaseRounds.push([true, r < 8, false]);
    s.rounds.push([0, 5, 20]);
  }
  assert.equal(E.phaseOf(s, 0), 10);
  assert.equal(E.phaseOf(s, 1), 9);
  assert.equal(E.phaseOf(s, 2), 1, "qui ne passe jamais reste en phase 1");
  assert.equal(E.isFinished(s), false);
});

test("Phase 10 — c'est la dixième phase qui gagne, pas le total", () => {
  const s = session({ phaseRounds: [] });
  for (let r = 0; r < 10; r++) {
    s.phaseRounds.push([true, false, false]);
    s.rounds.push([50, 0, 0]);
  }
  assert.equal(E.phaseOf(s, 0), 11);
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 0, "A gagne malgré 500 points de pénalité");
});

test("Phase 10 — à égalité de phases, le plus petit total départage", () => {
  const s = session({ phaseRounds: [] });
  for (let r = 0; r < 10; r++) {
    s.phaseRounds.push([true, true, false]);
    s.rounds.push([10, 3, 0]);
  }
  assert.equal(E.winnerIndex(s), 1);
});

test("Phase 10 — annuler une manche rend sa phase", () => {
  const s = session({ phaseRounds: [] });
  for (let r = 0; r < 10; r++) {
    s.phaseRounds.push([true, false, false]);
    s.rounds.push([5, 5, 5]);
  }
  assert.equal(E.isFinished(s), true);

  s.phaseRounds.pop();
  s.rounds.pop();
  assert.equal(E.phaseOf(s, 0), 10);
  assert.equal(E.isFinished(s), false, "la partie repart");
});

// --- Les Cinq Rois --------------------------------------------------------

test("Les Cinq Rois — la partie tient en onze manches", () => {
  const s = session({ roundLimit: 11 });
  for (let r = 0; r < 10; r++) s.rounds.push([5, 8, 2]);
  assert.equal(E.isFinished(s), false);

  s.rounds.push([5, 8, 2]);
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 2, "le plus petit total gagne");
});

// --- Non-régression -------------------------------------------------------

test("Dékal — la partie s'arrête à 100 et le plus bas gagne", () => {
  const s = session({ target: 100, rounds: [[40, 10, 5], [70, 20, 8]] });
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 2);
});

test("un jeu à objectif ordinaire n'est pas affecté", () => {
  const s = session({ target: 500, higherWins: true, rounds: [[100, 20, 5]] });
  assert.equal(E.isFinished(s), false);
  assert.equal(E.winnerIndex(s), null);
});

test("les fléchettes comptent toujours à rebours", () => {
  const s = session({ direction: "countdown", target: 501, rounds: [[501, 60, 40]] });
  assert.equal(E.total(s, 0), 0);
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 0);
});

// --- Barre de progression -------------------------------------------------

test("la barre se remplit vers la victoire, pas vers l'objectif", () => {
  // Dame de pique : 100 points de pénalité arrêtent la partie. Le joueur à 90
  // est au bord de la défaite — sa barre doit être la plus vide, celle du
  // joueur à 5 la plus pleine.
  const s = session({ target: 100, rounds: [[90, 30, 5]] });
  assert.equal(E.progress(s, 0), 0.1);
  assert.equal(E.progress(s, 1), 0.7);
  assert.equal(E.progress(s, 2), 0.95);
});

test("la barre la plus pleine est celle du vainqueur", () => {
  // L'invariant, dans les deux sens : la carte affiche « Vainqueur » sous le
  // nom du joueur dont la barre est la plus remplie, jeu à pénalités compris.
  for (const higherWins of [true, false]) {
    const s = session({ target: 100, higherWins, rounds: [[100, 40, 10]] });
    const w = E.winnerIndex(s);
    assert.equal(w, higherWins ? 0 : 2);
    const bars = s.entrants.map((_, i) => E.progress(s, i));
    assert.equal(bars.indexOf(Math.max(...bars)), w,
      `${higherWins ? "au plus haut" : "au plus bas"} total, la barre désigne un autre joueur`);
  }
});

test("au plus haut total, la barre suit les points", () => {
  const s = session({ target: 500, higherWins: true, rounds: [[100, 20, 0]] });
  assert.equal(E.progress(s, 0), 0.2);
  assert.equal(E.progress(s, 2), 0);
});

test("la barre reste bornée quand l'objectif est dépassé", () => {
  // Un dernier coup peut faire franchir l'objectif de loin : 6 qui prend ! en
  // met 66 en jeu par manche.
  const s = session({ target: 66, rounds: [[200, 0, 0]] });
  assert.equal(E.progress(s, 0), 0);
  assert.equal(E.progress(s, 1), 1);

  const haut = session({ target: 66, higherWins: true, rounds: [[200, 0, 0]] });
  assert.equal(E.progress(haut, 0), 1);
});

test("sans objectif, il n'y a pas de barre à remplir", () => {
  // Rebelles Princesses et Les Cinq Rois se jouent en manches : la partie
  // s'arrête d'elle-même, et l'écran masque la barre plutôt que d'en inventer
  // le sens. `target` reste réglable au lancement, d'où les deux cas.
  const libre = session({ target: 0, rounds: [[14, 3, 0]] });
  assert.equal(E.progress(libre, 0), 0);
  assert.equal(E.progress(libre, 2), 0);

  const regle = session({ target: 20, rounds: [[14, 3, 0]] });
  assert.equal(E.progress(regle, 2), 1);
});

test("en compte à rebours, la barre suit le chemin parcouru", () => {
  // Les fléchettes partent de 501 et retranchent : `total` est ce qu'il reste,
  // et la barre se remplit à mesure qu'on s'approche de zéro.
  const s = session({ direction: "countdown", target: 501, rounds: [[0, 301, 501]] });
  assert.equal(E.progress(s, 0), 0);
  assert.equal(E.progress(s, 1), 301 / 501);
  assert.equal(E.progress(s, 2), 1);
  assert.equal(E.winnerIndex(s), 2);
});

// --- Catalogue ------------------------------------------------------------

test("chaque jeu du catalogue a des règles et un pictogramme qui lui est propre", () => {
  // Le repli est le même pour tous : le comparer suffit à distinguer un jeu
  // réellement dessiné d'un jeu qui retombe sur le pictogramme par défaut.
  const fallback = glyph("jeu-qui-n-existe-pas", 22);
  for (const g of GAMES) {
    assert.ok(g.rules?.length > 40, `${g.id} n'a pas de règles`);
    assert.notEqual(glyph(g.id, 22), fallback, `${g.id} n'a pas de pictogramme`);
  }
});

test("un jeu inconnu reçoit un pictogramme par défaut, pas un SVG vide", () => {
  // Un jeu venu du catalogue distant, ou une partie synchronisée depuis une
  // version plus récente : il faut dessiner quelque chose, sans quoi la case
  // vide passe pour un défaut d'affichage.
  const svg = glyph("jeu-qui-n-existe-pas", 22);
  assert.match(svg, /^<svg /);
  assert.ok(svg.includes("currentColor"), "le repli ne dessine rien");
  assert.ok(!/<svg[^>]*><\/svg>/.test(svg), "le repli est un SVG vide");
});

test("gameById ne connaît pas un jeu absent du catalogue", () => {
  // Le contrat sur lequel s'appuie le repli de l'écran de score : c'est bien
  // `undefined` qu'il faut savoir rattraper, pas une exception.
  assert.equal(gameById("jeu-qui-n-existe-pas"), undefined);
});

test("les trois derniers jeux ajoutés sont bien configurés", () => {
  assert.equal(gameById("phase10").engine, "phase");
  assert.equal(gameById("cinqrois").roundLimit, 11);
  assert.equal(gameById("dekal").target, 100);
  for (const id of ["dekal", "phase10", "cinqrois"]) {
    assert.equal(gameById(id).high, false, `${id} se gagne au plus petit total`);
  }
});

test("la dame de pique se joue en 100 points, au plus petit total", () => {
  const g = gameById("damedepique");
  assert.equal(g.cat, "cartes");
  assert.equal(g.engine, "cumul");
  assert.equal(g.target, 100);
  assert.equal(g.high, false);
});

// --- Skull King -----------------------------------------------------------

const skRound = (over = {}) => ({
  cards: 5,
  bids: [0, 0, 0],
  tricks: [0, 0, 0],
  bonuses: [{}, {}, {}],
  ...over,
});

test("Skull King — un pari tenu rapporte 20 points par pli annoncé", () => {
  const r = skRound({ bids: [3, 1, 2], tricks: [3, 1, 2] });
  assert.deepEqual(E.skullKingDeltas(r, 3), [60, 20, 40]);
});

test("Skull King — un pari manqué coûte 10 points par pli d'écart", () => {
  // Au-dessus comme en dessous : c'est l'écart qui compte, pas le sens.
  const r = skRound({ bids: [3, 1, 2], tricks: [1, 3, 2] });
  assert.deepEqual(E.skullKingDeltas(r, 3), [-20, -20, 40]);
});

test("Skull King — le pari à zéro se joue sur le numéro de la manche", () => {
  const tenu = skRound({ cards: 5, bids: [0, 0, 0], tricks: [0, 1, 3] });
  assert.deepEqual(E.skullKingDeltas(tenu, 3), [50, -50, -50],
    "manqué d'un pli ou de trois, la pénalité est la même");

  const premiere = skRound({ cards: 1, bids: [0, 0, 0], tricks: [0, 1, 0] });
  assert.deepEqual(E.skullKingDeltas(premiere, 3), [10, -10, 10]);
});

test("Skull King — les primes ne s'ajoutent qu'au pari tenu", () => {
  const bonus = { fourteens: 1, blackFourteen: 1, piratesCaught: 1, mermaidsCaught: 1, kingCaught: 1 };
  assert.equal(E.skullKingBonusPoints(bonus), 10 + 20 + 30 + 20 + 40);

  const r = skRound({ bids: [2, 2, 0], tricks: [2, 1, 0], bonuses: [bonus, bonus, bonus] });
  assert.deepEqual(E.skullKingDeltas(r, 3), [40 + 120, -10, 50 + 120],
    "le pari manqué perd ses primes, le pari à zéro tenu les garde");
});

test("Skull King — une prime saisie au-delà de ce que le jeu contient est bornée", () => {
  // Trois 14 de couleur seulement, et une seule capture du Skull King.
  assert.equal(E.skullKingBonusPoints({ fourteens: 9, kingCaught: 4 }), 30 + 40);
  assert.equal(E.skullKingBonusPoints({ fourteens: -2 }), 0);
  assert.equal(E.skullKingBonusPoints(null), 0);
});

test("Skull King — la partie tient en dix manches, au plus haut total", () => {
  const g = gameById("skullking");
  assert.equal(g.engine, "skullking");
  assert.equal(g.roundLimit, E.SKULL_KING_ROUNDS);
  assert.equal(g.high, true);
  assert.equal(g.target, 0, "aucun objectif de points : ce sont les manches qui arrêtent la partie");

  const s = session({ roundLimit: E.SKULL_KING_ROUNDS, higherWins: true });
  for (let r = 0; r < 9; r++) s.rounds.push([20, -10, 0]);
  assert.equal(E.isFinished(s), false);
  s.rounds.push([20, -10, 0]);
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 0);
});

test("Skull King — un total négatif reste un total", () => {
  // Dix manches ratées de bout en bout : le moteur ne plafonne pas à zéro.
  const s = session({ roundLimit: E.SKULL_KING_ROUNDS, higherWins: true });
  for (let r = 0; r < 10; r++) s.rounds.push([-10, -20, -30]);
  assert.equal(E.total(s, 2), -300);
  assert.equal(E.winnerIndex(s), 0);
});

test("6 qui prend ! se joue en 66 têtes de bœuf, au plus petit total", () => {
  const g = gameById("6quiprend");
  assert.equal(g.cat, "cartes");
  assert.equal(g.engine, "cumul");
  assert.equal(g.target, 66);
  assert.equal(g.high, false);
  assert.ok(g.rules.includes("têtes de bœuf"), "le barème doit être rappelé");

  // L'objectif se règle au lancement : la règle officielle autorise un autre
  // total, et une partie déjà enregistrée garde le sien.
  const s = session({ target: 40, higherWins: false });
  s.rounds.push([12, 5, 3]);
  assert.equal(E.isFinished(s), false);
  s.rounds.push([30, 5, 3]);
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 2);
});

test("Rebelles Princesses tient en cinq manches, au plus petit total", () => {
  const g = gameById("rebellesprincesses");
  assert.equal(g.engine, "cumul");
  assert.equal(g.roundLimit, 5);
  assert.equal(g.target, 0, "aucun objectif de points : ce sont les manches qui arrêtent");
  assert.equal(g.high, false);

  const s = session({ roundLimit: 5, higherWins: false });
  for (let r = 0; r < 4; r++) s.rounds.push([3, 1, 5]);
  assert.equal(E.isFinished(s), false);
  s.rounds.push([3, 1, 5]);
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 1);
});

// --- Mölkky : les ratés ---------------------------------------------------

test("Mölkky — trois ratés d'affilée éliminent, un lancer réussi remet à zéro", () => {
  const s = session({ molkkyMisses: [0, 0, 0], molkkyOut: [false, false, false] });
  assert.equal(E.molkkyMiss(s, 0, true), false);
  assert.equal(E.molkkyMiss(s, 0, true), false);
  assert.equal(E.molkkyMiss(s, 0, true), true, "le troisième raté élimine");
  assert.deepEqual(s.molkkyOut, [true, false, false]);

  E.molkkyMiss(s, 1, true);
  E.molkkyMiss(s, 1, true);
  E.molkkyMiss(s, 1, false);
  E.molkkyMiss(s, 1, true);
  assert.equal(s.molkkyOut[1], false, "le compteur repart de zéro après un lancer réussi");
});

test("Mölkky — une partie venue de l'app iOS n'a pas les compteurs, et ne doit pas planter", () => {
  const s = session();                       // ni molkkyMisses ni molkkyOut
  assert.doesNotThrow(() => E.molkkyMiss(s, 0, true));
  assert.deepEqual(s.molkkyMisses, [1, 0, 0]);
  assert.deepEqual(s.molkkyOut, [false, false, false]);
});

test("Mölkky — un joueur déjà éliminé ne l'est pas une seconde fois", () => {
  const s = session({ molkkyMisses: [3, 0, 0], molkkyOut: [true, false, false] });
  assert.equal(E.molkkyMiss(s, 0, true), false, "pas de second message d'élimination");
  assert.equal(s.molkkyOut[0], true);
});

// --- Le message de résultat appartient au lancer, pas au panneau ----------
//
// Défaut vu le 26/12/2026 en validant image par image la vidéo Mölkky : après
// le dépassement de Léa, « Raté ! Retour à 25 points. » restait affiché sous
// le panneau de Hugo, qui n'avait rien raté. Le message était porté par
// l'écran ; il est porté par le tour.

test("Mölkky — dépasser 50 produit le message du retour à 25", () => {
  const s = session({ rounds: [[46, 43, 0]] });
  const out = E.molkkyThrow(s, 0, 12);
  assert.equal(out.delta, -21, "46 + 12 dépasse : on retombe à 25");
  assert.equal(out.note, "Raté ! Retour à 25 points.");
  assert.equal(out.advance, true, "le dépassement passe la main");
});

test("le message d'un lancer ne s'affiche que pour le joueur qu'il concerne", () => {
  const note = { player: 0, text: "Raté ! Retour à 25 points." };
  assert.equal(E.noteForTurn(note, 0), "Raté ! Retour à 25 points.",
    "dans le panneau de celui qui a dépassé, le message se lit");
  assert.equal(E.noteForTurn(note, 1), null,
    "dans le panneau du joueur suivant, il a disparu");
  assert.equal(E.noteForTurn(null, 0), null);
});

test("fléchettes — le « Bust ! » ne suit pas la main non plus", () => {
  // Compte à rebours : les manches cumulent les points marqués, retranchés de
  // l'objectif. 481 marqués sur 501 laissent 20 — une volée de 60 fait bust.
  const s = session({ direction: "countdown", target: 501, rounds: [[481, 201, 301]] });
  assert.equal(E.total(s, 0), 20);
  const out = E.dartsThrow(s, 0, 60);
  assert.equal(out.note, "Bust ! La volée ne compte pas.");
  const note = { player: 0, text: out.note };
  assert.equal(E.noteForTurn(note, 1), null);
});

// --- Catalogue distant : ajouter un jeu -----------------------------------
//
// `applyCatalogOverrides` modifie `GAMES` en place. Chaque test remet donc le
// catalogue dans son état livré en supprimant ce qu'il a ajouté.

const shippedIds = GAMES.map((g) => g.id);
const resetCatalog = () => applyCatalogOverrides({});

const validGame = {
  name: "Triominos",
  engine: "points",
  category: "societe",
  defaultTarget: 400,
  higherWins: true,
  rules: "Des tuiles triangulaires à assembler.",
};

test("un identifiant inconnu avec un moteur générique ajoute un jeu", (t) => {
  t.after(resetCatalog);
  assert.equal(applyCatalogOverrides({ triominos: validGame }), 1);

  const g = gameById("triominos");
  assert.ok(g, "le jeu n'a pas été ajouté");
  assert.equal(g.name, "Triominos");
  assert.equal(g.engine, "cumul");
  assert.equal(g.target, 400);
  assert.equal(g.cat, "societe");
  assert.equal(g.roundLimit, 0);
  // Il se compte comme n'importe quel jeu générique.
  const s = session({ entrants: [{ name: "A" }, { name: "B" }], target: 400, higherWins: true });
  s.rounds = [[400, 10]];
  assert.equal(E.isFinished(s), true);
  assert.equal(E.winnerIndex(s), 0);
});

test("les moteurs à écran dédié ne sont pas ajoutables à distance", (t) => {
  t.after(resetCatalog);
  for (const engine of ["belote", "payoo", "grid", "phase", "molkky", "cumul", ""]) {
    assert.equal(
      applyCatalogOverrides({ essai: { ...validGame, engine } }), 0,
      `le moteur ${engine || "(vide)"} n'aurait pas dû passer`,
    );
    assert.equal(gameById("essai"), undefined);
  }
});

test("les trois moteurs génériques sont acceptés", (t) => {
  t.after(resetCatalog);
  const attendu = { points: "cumul", countdown: "countdown", rounds: "cumul" };
  for (const [distant, local] of Object.entries(attendu)) {
    applyCatalogOverrides({ [`jeu-${distant}`]: { ...validGame, engine: distant } });
    assert.equal(gameById(`jeu-${distant}`)?.engine, local, `moteur ${distant}`);
  }
});

test("un document incomplet ou mal formé n'ajoute rien", (t) => {
  t.after(resetCatalog);
  const refuses = {
    "sans-nom": { engine: "points" },
    "nom-vide": { engine: "points", name: "   " },
    "sans-moteur": { name: "Sans moteur" },
    "moteur-inconnu": { name: "Inconnu", engine: "quantique" },
    "Majuscules": { ...validGame },
    "espace interdit": { ...validGame },
    "accentué": { ...validGame },
  };
  for (const [id, fields] of Object.entries(refuses)) {
    assert.equal(applyCatalogOverrides({ [id]: fields }), 0, `${id} aurait dû être refusé`);
    assert.equal(gameById(id), undefined, `${id} a été ajouté`);
  }
  assert.deepEqual(GAMES.map((g) => g.id), shippedIds, "le catalogue livré a bougé");
});

test("les valeurs manquantes reçoivent un défaut jouable", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ minimal: { name: "Minimal", engine: "points" } });

  const g = gameById("minimal");
  assert.equal(g.cat, "societe", "catégorie par défaut");
  assert.equal(g.target, 0);
  assert.equal(g.high, true, "le plus haut total gagne par défaut");
  assert.equal(g.team, false);
  assert.equal(g.rules, "");
  // Une catégorie inconnue masquerait le jeu sous tous les onglets sauf « Tous ».
  applyCatalogOverrides({ minimal: { name: "Minimal", engine: "points", category: "échecs" } });
  assert.equal(gameById("minimal").cat, "societe");
});

test("un jeu ajouté disparaît quand son document est supprimé", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ triominos: validGame });
  assert.ok(gameById("triominos"));

  assert.equal(applyCatalogOverrides({}), 1, "le retrait n'a pas été compté");
  assert.equal(gameById("triominos"), undefined);
  assert.deepEqual(GAMES.map((g) => g.id), shippedIds);
});

test("les jeux ajoutés viennent après les jeux livrés, classés par nom", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({
    zanzibar: { ...validGame, name: "Zanzibar" },
    aluette: { ...validGame, name: "Aluette" },
  });
  assert.deepEqual(GAMES.slice(shippedIds.length).map((g) => g.name), ["Aluette", "Zanzibar"]);
  assert.deepEqual(GAMES.slice(0, shippedIds.length).map((g) => g.id), shippedIds);
});

test("appliquer deux fois le même catalogue ne duplique pas le jeu", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ triominos: validGame });
  applyCatalogOverrides({ triominos: validGame });
  assert.equal(GAMES.filter((g) => g.id === "triominos").length, 1);
});

test("un jeu ajouté reste corrigeable comme un jeu livré", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ triominos: validGame });
  applyCatalogOverrides({ triominos: { ...validGame, name: "Triominos Deluxe", defaultTarget: 500 } });

  const g = gameById("triominos");
  assert.equal(g.name, "Triominos Deluxe");
  assert.equal(g.target, 500);
});

test("un jeu livré ne peut pas changer de moteur à distance", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ belote: { engine: "points", higherWins: false, isTeamGame: false } });

  const g = gameById("belote");
  assert.equal(g.engine, "belote", "le moteur d'un jeu livré a changé");
  assert.equal(g.high, true);
  assert.equal(g.team, true);
});

test("une correction retirée rend au jeu sa valeur livrée", (t) => {
  t.after(resetCatalog);
  const livre = gameById("uno").name;
  applyCatalogOverrides({ uno: { name: "Uno Flip" } });
  assert.equal(gameById("uno").name, "Uno Flip");

  // Le document supprimé de la console : on repart du catalogue livré, on ne
  // garde pas la dernière correction reçue.
  assert.equal(applyCatalogOverrides({}), 1);
  assert.equal(gameById("uno").name, livre);
});

test("le moteur d'un jeu ajouté suit son document", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ triominos: { ...validGame, engine: "points" } });
  assert.equal(gameById("triominos").engine, "cumul");

  // Contrairement à un jeu livré, un jeu ajouté est reconstruit en entier à
  // chaque application : son moteur n'est pas figé dans le code.
  applyCatalogOverrides({ triominos: { ...validGame, engine: "countdown", higherWins: false } });
  assert.equal(gameById("triominos").engine, "countdown");
  assert.equal(gameById("triominos").high, false);
});

test("un jeu ajouté dont le document devient invalide disparaît", (t) => {
  t.after(resetCatalog);
  applyCatalogOverrides({ triominos: validGame });
  assert.ok(gameById("triominos"));

  applyCatalogOverrides({ triominos: { ...validGame, engine: "quantique" } });
  assert.equal(gameById("triominos"), undefined);
  assert.deepEqual(GAMES.map((g) => g.id), shippedIds);
});
