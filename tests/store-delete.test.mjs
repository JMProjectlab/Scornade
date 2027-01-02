// La suppression de compte, côté site.
//
// Ces essais tiennent une promesse écrite dans la politique de confidentialité
// publiée : « Cette action efface immédiatement et irréversiblement vos joueurs
// et vos parties […] et, si vous avez un compte, sur le serveur ainsi que le
// compte lui-même. » Ce qui compte ici n'est donc pas seulement qu'elle
// réussisse, mais qu'elle ne fasse jamais croire à une réussite.
//
// Le cas qui a motivé ces essais : l'écran annonçait « Données supprimées »
// même quand le serveur avait refusé.

import { test } from "node:test";
import assert from "node:assert/strict";

// `store.js` est écrit pour un navigateur : il lui faut un localStorage.
globalThis.localStorage = (() => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
})();

const S = await import("../docs/assets/store.js");

/** Un compte ouvert, deux joueurs, une partie, et une synchronisation donnée. */
function poser({ user = { id: "u1", name: "Jimmy", mode: "google" }, deleteAll } = {}) {
  localStorage.clear();
  S.state.user = user;
  S.state.players = [{ id: "p1", name: "Manon" }, { id: "p2", name: "Rémi" }];
  S.state.sessions = [{ id: "s1", game: "belote" }];
  S.state.sync = deleteAll ? { deleteAll, push() {}, stop() {}, forget() {} } : null;
  const space = user ? user.id : "guest";
  localStorage.setItem(`sm.players.${space}`, JSON.stringify(S.state.players));
  localStorage.setItem(`sm.sessions.${space}`, JSON.stringify(S.state.sessions));
  localStorage.setItem("sm.user", JSON.stringify(user));
  return space;
}

const videEnLocal = (space) =>
  S.state.players.length === 0 &&
  S.state.sessions.length === 0 &&
  S.state.user === null &&
  localStorage.getItem(`sm.players.${space}`) === null &&
  localStorage.getItem(`sm.sessions.${space}`) === null &&
  localStorage.getItem("sm.user") === null;

test("sans compte, l'effacement local suffit et n'échoue pas", async () => {
  const space = poser({ user: null, deleteAll: null });
  await S.deleteEverything();
  assert.ok(videEnLocal(space), "l'appareil doit être vidé");
});

// Le compte est là, la synchronisation non : ni au démarrage du site, où le SDK
// arrive après le premier rendu, ni hors ligne, où il n'arrive jamais. Le
// bouton « Supprimer mes données », lui, est affiché dès ce premier rendu.
test("un compte sans synchronisation : rien n'est effacé, et l'erreur remonte", async () => {
  const space = poser({ deleteAll: null });
  await assert.rejects(() => S.deleteEverything(), (e) => {
    assert.equal(e.code, "sync/unavailable", "l'écran distingue ce cas par ce code");
    assert.equal(e.dataDeleted, false, "rien n'est parti du serveur");
    return true;
  });
  assert.equal(S.state.players.length, 2, "les joueurs doivent rester");
  assert.equal(S.state.sessions.length, 1, "les parties doivent rester");
  assert.ok(S.state.user, "le compte doit rester ouvert");
  assert.notEqual(localStorage.getItem(`sm.players.${space}`), null,
                  "le stockage local ne doit pas être touché");
  assert.notEqual(localStorage.getItem("sm.user"), null,
                  "le compte ne doit pas être oublié : il est toujours sur le serveur");
});

test("le serveur accepte : tout est effacé des deux côtés", async () => {
  let appele = 0;
  const space = poser({ deleteAll: async () => { appele++; } });
  await S.deleteEverything();
  assert.equal(appele, 1, "le serveur doit être sollicité une fois");
  assert.ok(videEnLocal(space), "l'appareil doit être vidé");
  assert.equal(S.state.sync, null);
});

test("le serveur refuse avant d'effacer : rien ne bouge, et l'erreur remonte", async () => {
  const space = poser({
    deleteAll: async () => {
      const e = new Error("refus");
      e.code = "auth/popup-closed-by-user";
      e.dataDeleted = false;
      throw e;
    },
  });
  await assert.rejects(() => S.deleteEverything(), /refus/);
  assert.equal(S.state.players.length, 2, "les joueurs doivent rester");
  assert.equal(S.state.sessions.length, 1, "les parties doivent rester");
  assert.ok(S.state.user, "le compte doit rester ouvert");
  assert.equal(localStorage.getItem(`sm.players.${space}`) !== null, true,
               "le stockage local ne doit pas être touché");
});

test("les documents sont partis mais pas le compte : l'appareil est vidé et l'erreur remonte", async () => {
  // Sans cela, les parties resteraient ici et le prochain envoi les
  // renverrait sur le serveur dont elles viennent d'être retirées.
  const space = poser({
    deleteAll: async () => {
      const e = new Error("compte récalcitrant");
      e.code = "auth/requires-recent-login";
      e.dataDeleted = true;
      throw e;
    },
  });
  await assert.rejects(() => S.deleteEverything(), /récalcitrant/);
  assert.ok(videEnLocal(space), "l'appareil doit tout de même être vidé");
});

// La synchronisation est là, mais la session Firebase qu'elle portait a disparu
// depuis : jeton révoqué, identifiants changés, compte supprimé depuis un autre
// appareil. Le SDK prévient par son écouteur, et `deleteAll` n'a plus personne à
// qui parler — elle se terminait alors sans rien faire, et l'écran annonçait
// « Données supprimées » pour un compte intact sur le serveur.
test("la session a été perdue : rien n'est effacé, et l'erreur remonte", async () => {
  let appele = 0;
  const space = poser({ deleteAll: async () => { appele++; } });
  S.state.sync.hasSession = () => false;
  await assert.rejects(() => S.deleteEverything(), (e) => {
    assert.equal(e.code, "sync/unavailable", "l'écran distingue ce cas par ce code");
    assert.equal(e.dataDeleted, false, "rien n'est parti du serveur");
    return true;
  });
  assert.equal(appele, 0, "le serveur ne doit même pas être sollicité");
  assert.equal(S.state.players.length, 2, "les joueurs doivent rester");
  assert.equal(S.state.sessions.length, 1, "les parties doivent rester");
  assert.ok(S.state.user, "le compte doit rester ouvert");
  assert.notEqual(localStorage.getItem(`sm.players.${space}`), null,
                  "le stockage local ne doit pas être touché");
  assert.notEqual(localStorage.getItem("sm.user"), null,
                  "le compte ne doit pas être oublié : il est toujours sur le serveur");
});

test("la session est vivante : la suppression va jusqu'au serveur", async () => {
  let appele = 0;
  const space = poser({ deleteAll: async () => { appele++; } });
  S.state.sync.hasSession = () => true;
  await S.deleteEverything();
  assert.equal(appele, 1, "le serveur doit être sollicité une fois");
  assert.ok(videEnLocal(space), "l'appareil doit être vidé");
});
