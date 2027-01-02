// Synchronisation Firestore — chargée seulement si une configuration existe.
//
// Le SDK est importé dynamiquement : sans `firebase-config.js`, aucun octet
// n'est téléchargé et le site fonctionne en local. La forme des documents est
// exactement celle de l'app iOS — users/{uid}/players|sessions, avec le modèle
// sérialisé en JSON dans un champ `payload` — pour que les deux clients lisent
// et écrivent les mêmes données.

import { dropRemoved, mergeRemote, setUser, state } from "./store.js";
import { applyCatalogOverrides, cacheCatalog } from "./data.js";

const SDK = "https://www.gstatic.com/firebasejs/10.12.2";

let mods = null;
let app = null;
let auth = null;
let db = null;
let unsubPlayers = null;
let unsubSessions = null;
const pushed = { players: new Map(), sessions: new Map() };
// Documents que le serveur contenait au dernier instantané, gardés d'une visite
// à l'autre. Un document connu qui disparaît du serveur a été supprimé depuis
// un autre appareil : il est retiré ici aussi, au lieu d'être renvoyé au
// serveur, ce qui le faisait revenir partout.
let onServer = { players: new Set(), sessions: new Set() };
// Rien ne part au serveur avant d'avoir appris ce qu'il contient.
let seen = { players: false, sessions: false };
let listeningUid = null;
let initialPushDone = false;
const onServerKey = (name, userId) => `sm.onServer.${name}.${userId}`;

function readIds(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || "[]")); } catch { return new Set(); }
}

/** Lit la configuration si elle a été déposée à côté. */
async function loadConfig() {
  try {
    const m = await import("./firebase-config.js");
    const cfg = m.firebaseConfig;
    return cfg && cfg.apiKey && !String(cfg.apiKey).startsWith("REMPLACER") ? cfg : null;
  } catch {
    return null;
  }
}

export async function initFirebase() {
  const config = await loadConfig();
  if (!config) return null;

  const [core, authMod, storeMod] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  mods = { ...authMod, ...storeMod };
  app = core.initializeApp(config);
  auth = authMod.getAuth(app);
  db = storeMod.getFirestore(app);

  // Le cache local du SDK laisse l'application marcher hors ligne et rejoue les
  // écritures en attente au retour du réseau.
  try {
    await storeMod.enableIndexedDbPersistence(db);
  } catch {
    // Plusieurs onglets ouverts, ou navigateur sans IndexedDB : sans gravité.
  }

  // Le catalogue ne dépend pas du compte : il est commun à tous, et les règles
  // Firestore le laissent lire sans authentification. L'écouter ici, et non
  // depuis la branche connectée, est ce qui permet à un visiteur sans compte de
  // recevoir les corrections.
  watchCatalog();

  authMod.onAuthStateChanged(auth, (user) => {
    if (user) {
      setUser({
        id: user.uid,
        name: user.displayName || "Joueur",
        email: user.email,
        mode: user.providerData[0]?.providerId === "apple.com" ? "apple" : "google",
      });
      startListening(user.uid);
    } else {
      stopListening();
      // La session est partie sans passer par « Se déconnecter » : jeton
      // révoqué, identifiants changés, compte supprimé ailleurs. Sans ce
      // retrait, `state.sync` survivait en coquille — `signOut()` du magasin,
      // lui, le défait déjà.
      state.sync = null;
      setUser(null);
    }
  });

  return { signInGoogle, signInApple, signOut: doSignOut, isReady: true };
}

// --- Catalogue des jeux ---------------------------------------------------

let unsubCatalog = null;

/**
 * Écoute les corrections du catalogue.
 *
 * Les documents `games/{id}` redéfinissent, jeu par jeu, un libellé, des règles,
 * une catégorie ou un objectif par défaut. Une collection vide est le cas
 * normal : le catalogue embarqué s'applique alors tel quel.
 *
 * Les règles Firestore interdisent l'écriture depuis le client, donc ce flux
 * est à sens unique — l'application lit, la console corrige. La lecture, elle,
 * est ouverte sans authentification : il n'y a rien à attendre d'une connexion
 * pour une collection identique pour tout le monde.
 */
function watchCatalog() {
  unsubCatalog?.();
  unsubCatalog = mods.onSnapshot(mods.collection(db, "games"), (snap) => {
    const overrides = {};
    snap.forEach((doc) => { overrides[doc.id] = doc.data(); });
    const changed = applyCatalogOverrides(overrides);
    cacheCatalog(overrides);
    // Rien ne sert de tout redessiner si aucun jeu n'a bougé : les écrans de
    // score sont pleins de champs de saisie qui perdraient le focus.
    if (changed > 0) state.onCatalogChange?.();
  }, () => { /* hors ligne : le cache local a déjà été appliqué au démarrage */ });
}

// --- Connexion ------------------------------------------------------------

/** Le fournisseur qui correspond à un `providerId` Firebase. */
function providerFor(providerId) {
  if (providerId === "apple.com") {
    const provider = new mods.OAuthProvider("apple.com");
    provider.addScope("email");
    provider.addScope("name");
    return provider;
  }
  return new mods.GoogleAuthProvider();
}

async function signInGoogle() {
  await mods.signInWithPopup(auth, providerFor("google.com"));
}

async function signInApple() {
  await mods.signInWithPopup(auth, providerFor("apple.com"));
}

/** Refait la connexion du compte ouvert, avec son propre fournisseur. */
async function reauthenticate(user) {
  await mods.reauthenticateWithPopup(user, providerFor(user.providerData[0]?.providerId));
}

async function doSignOut() {
  stopListening();
  await mods.signOut(auth);
}

// --- Écoute et envoi ------------------------------------------------------

function decode(snapshot) {
  const out = [];
  snapshot.forEach((doc) => {
    const raw = doc.data()?.payload;
    if (typeof raw !== "string") return;
    try { out.push(JSON.parse(raw)); } catch { /* document illisible, ignoré */ }
  });
  return out;
}

/** Inscrit les documents du serveur dans le registre des envois. Sans ça, une
 *  fiche reçue du serveur puis supprimée ici (fusion, suppression) n'était
 *  jamais effacée côté serveur, et l'instantané suivant la faisait revenir. */
function remember(snapshot, name, skip = new Set()) {
  snapshot.forEach((doc) => {
    const raw = doc.data()?.payload;
    if (typeof raw === "string" && !skip.has(doc.id.toUpperCase())) pushed[name].set(doc.id, raw);
  });
}

// Une fiche supprimée laisse une trace dans la collection des joueurs : un
// document `supprime-<identifiant>`, sans `payload`, que les versions
// précédentes ignorent. Tout appareil qui la voit retire la fiche et efface
// le document qu'un appareil resté en retard aurait renvoyé.
const TOMB = "supprime-";

function tombstones(snapshot) {
  const out = new Set();
  snapshot.forEach((doc) => { if (doc.id.startsWith(TOMB)) out.add(doc.id.slice(TOMB.length).toUpperCase()); });
  return out;
}

/** Pose la trace et efface la fiche, sans attendre la lecture du serveur. */
async function forget(id) {
  const user = auth?.currentUser;
  if (!user) return;
  const players = mods.collection(mods.doc(db, "users", user.uid), "players");
  const upper = String(id).toUpperCase();
  const batch = mods.writeBatch(db);
  batch.set(mods.doc(players, TOMB + upper), { deleted: upper, updatedAt: mods.serverTimestamp() });
  batch.delete(mods.doc(players, upper));
  batch.delete(mods.doc(players, upper.toLowerCase()));
  pushed.players.delete(upper);
  pushed.players.delete(upper.toLowerCase());
  try { await batch.commit(); } catch { /* Firestore rejouera au retour du réseau */ }
}

function startListening(userId) {
  stopListening();
  const root = mods.doc(db, "users", userId);

  listeningUid = userId;
  onServer = { players: readIds(onServerKey("players", userId)), sessions: readIds(onServerKey("sessions", userId)) };
  seen = { players: false, sessions: false };
  initialPushDone = false;

  // Les changements de métadonnées sont écoutés : quand le cache est déjà à
  // jour, c'est le seul signal que le serveur a répondu.
  const listen = (name) => mods.onSnapshot(mods.collection(root, name), { includeMetadataChanges: true }, (snap) => {
    const tomb = name === "players" ? tombstones(snap) : new Set();
    const items = decode(snap).filter((i) => !tomb.has(String(i.id).toUpperCase()));
    if (tomb.size) {
      dropRemoved(name, [...tomb]);
      // Un appareil en retard a renvoyé une fiche supprimée : on l'efface.
      const revived = snap.docs.filter((d) => tomb.has(d.id.toUpperCase()));
      if (revived.length) {
        const batch = mods.writeBatch(db);
        revived.forEach((d) => batch.delete(d.ref));
        batch.commit().catch(() => {});
      }
    }
    if (snap.metadata.fromCache) {
      remember(snap, name, tomb);
      mergeRemote({ [name]: items });
      return;
    }
    // Un même identifiant peut exister en majuscules (app) et en minuscules
    // (site) : tant que l'une des deux écritures reste, rien n'est retiré.
    const ids = new Set(snap.docs.map((d) => d.id));
    const still = new Set(items.map((i) => String(i.id).toUpperCase()));
    const gone = [...onServer[name]].filter((id) => !ids.has(id) && !still.has(id.toUpperCase()));
    dropRemoved(name, gone);
    pushed[name].clear();
    remember(snap, name, tomb);
    onServer[name] = ids;
    try { localStorage.setItem(onServerKey(name, userId), JSON.stringify([...ids])); } catch { /* navigation privée */ }
    seen[name] = true;
    mergeRemote({ [name]: items });
    // Une seule fois : l'app et le site n'écrivent pas le JSON à l'identique,
    // et renvoyer après chaque instantané les ferait se répondre sans fin.
    if (seen.players && seen.sessions && !initialPushDone) {
      initialPushDone = true;
      push(state);
    }
  });
  unsubPlayers = listen("players");
  unsubSessions = listen("sessions");

  // `hasSession` laisse le magasin vérifier, au moment du geste, que la
  // session Firebase portée par cet objet existe toujours. Le Swift fait ce
  // contrôle directement sur `Auth.auth().currentUser` ; ici la session est
  // privée à ce module, donc elle s'expose.
  state.sync = {
    push, stop: stopListening, deleteAll, forget,
    hasSession: () => !!auth?.currentUser,
  };
}

/** Arrête la synchronisation du compte — mais pas l'écoute du catalogue, qui ne
 *  dépend d'aucun compte et survit donc à la déconnexion. */
function stopListening() {
  unsubPlayers?.(); unsubPlayers = null;
  unsubSessions?.(); unsubSessions = null;
}

/** N'écrit que les documents dont le JSON a changé depuis le dernier envoi. */
async function push(current) {
  const user = auth?.currentUser;
  if (!user || user.uid !== listeningUid || !seen.players || !seen.sessions) return;
  const root = mods.doc(db, "users", user.uid);
  const batch = mods.writeBatch(db);
  let writes = 0;

  const stage = (items, name) => {
    const cache = pushed[name];
    const present = new Set(items.map((i) => i.id));
    for (const item of items) {
      const json = JSON.stringify(item);
      if (cache.get(item.id) === json) continue;
      batch.set(mods.doc(mods.collection(root, name), item.id), {
        payload: json,
        updatedAt: mods.serverTimestamp(),
      });
      cache.set(item.id, json);
      writes++;
    }
    for (const gone of [...cache.keys()].filter((k) => !present.has(k))) {
      batch.delete(mods.doc(mods.collection(root, name), gone));
      cache.delete(gone);
      writes++;
    }
  };

  stage(current.players, "players");
  stage(current.sessions, "sessions");
  if (!writes) return;
  try { await batch.commit(); } catch { /* Firestore rejouera au retour du réseau */ }
}

/** Firebase refuse d'effacer un compte dont la connexion remonte à plus de
 *  cinq minutes. On vérifie avec une marge. */
const RECENT_LOGIN_MS = 4 * 60 * 1000;

/**
 * Échec de la suppression, avec ce qui est déjà parti.
 *
 * L'écran doit pouvoir le dire sans mentir dans un sens ni dans l'autre :
 * « rien n'a été effacé » est faux dès que les documents sont partis.
 */
class DeleteFailed extends Error {
  constructor(cause, dataDeleted) {
    super("deleteAll");
    this.name = "DeleteFailed";
    this.cause = cause;
    this.code = cause?.code || "";
    this.dataDeleted = dataDeleted;
  }
}

/**
 * S'assure que la connexion est assez récente pour que Firebase accepte
 * d'effacer le compte, en la refaisant s'il le faut.
 *
 * Une session restaurée au lancement ne l'est jamais : sans cette étape, la
 * suppression du compte échouait pour presque tout le monde. Elle a lieu avant
 * le moindre effacement, pour que le geste reste entier — si la reconnexion
 * n'aboutit pas, ni les parties ni le compte n'ont bougé.
 */
async function ensureRecentLogin(user) {
  let authTime = 0;
  try {
    authTime = Date.parse((await user.getIdTokenResult()).authTime) || 0;
  } catch { /* jeton illisible : on refait la connexion, c'est le cas sûr */ }
  if (Date.now() - authTime < RECENT_LOGIN_MS) return;
  await reauthenticate(user);
}

/**
 * Supprime les documents, puis le compte lui-même.
 *
 * N'avale plus l'échec. La politique de confidentialité promet publiquement
 * que la suppression efface le compte : un refus doit remonter jusqu'à
 * l'écran, au lieu de laisser croire que tout est parti.
 */
async function deleteAll() {
  const user = auth?.currentUser;
  // Se terminer ici sans rien dire était une réussite annoncée pour un geste
  // jamais accompli : le magasin vidait l'appareil et l'écran affichait
  // « Données supprimées » alors que le compte et ses documents n'avaient pas
  // bougé du serveur. Le cas arrive quand la session a disparu après
  // l'installation de cet objet. Le magasin le refuse désormais en amont par
  // `hasSession` ; ce refus-ci reste la seconde barrière, au plus près du SDK.
  if (!user) {
    const absente = new Error("session absente");
    absente.code = "sync/unavailable";
    throw new DeleteFailed(absente, false);
  }
  let dataDeleted = false;
  try {
    await ensureRecentLogin(user);

    const root = mods.doc(db, "users", user.uid);
    const batch = mods.writeBatch(db);
    for (const name of ["players", "sessions"]) {
      const snap = await mods.getDocs(mods.collection(root, name));
      snap.forEach((d) => batch.delete(d.ref));
    }
    await batch.commit();
    dataDeleted = true;
    // Les caches d'envoi ne sont vidés qu'une fois le serveur d'accord : les
    // vider avant un échec aurait renvoyé les documents au prochain `push`.
    for (const name of ["players", "sessions"]) {
      pushed[name].clear();
      try { localStorage.removeItem(onServerKey(name, user.uid)); } catch { /* navigation privée */ }
    }

    try {
      await mods.deleteUser(user);
    } catch (e) {
      // Notre marge peut être plus large que celle du serveur : une dernière
      // reconnexion plutôt qu'un compte laissé derrière.
      if (e?.code !== "auth/requires-recent-login") throw e;
      await reauthenticate(user);
      await mods.deleteUser(user);
    }
  } catch (e) {
    throw new DeleteFailed(e, dataDeleted);
  }
}
