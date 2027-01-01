import Foundation
import Combine
import SwiftUI
import FirebaseAuth
import FirebaseFirestore

@MainActor
final class Store: ObservableObject {
    @Published var players: [Player] = []
    @Published var sessions: [ScoreSession] = []
    @Published var path = NavigationPath()
    @Published var currentUser: UserAccount?

    private let userKey = "sm.user"

    // MARK: Espaces de stockage local
    //
    // Un espace par compte, plus un pour le mode sans compte. Avant, tout
    // vivait sous deux clés communes : en changeant de compte, les joueurs et
    // les parties du compte précédent restaient en mémoire, puis partaient
    // sur le serveur du suivant. C'est ce qui recopiait « Manon » d'un compte
    // Google vers un compte Apple. Désormais, rien ne passe d'un espace à
    // l'autre sans que l'utilisateur l'ait accepté (voir `resolveGuestImport`).

    private static let guestSpace = "guest"
    private let legacyPlayersKey = "sm.players"
    private let legacySessionsKey = "sm.sessions"

    /// L'espace du compte ouvert ; nil tant que personne n'est connecté.
    private var space: String? {
        guard let u = currentUser else { return nil }
        return u.isGuest ? Self.guestSpace : u.id
    }
    private func playersKey(_ space: String) -> String { "sm.players.\(space)" }
    private func sessionsKey(_ space: String) -> String { "sm.sessions.\(space)" }
    private func declinedImportKey(_ space: String) -> String { "sm.guestImport.declined.\(space)" }

    /// Ce qui existe en mode sans compte et manque au compte qui vient de se
    /// connecter. Non nil : l'app demande s'il faut l'importer.
    @Published var pendingGuestImport: GuestImport?

    struct GuestImport: Identifiable {
        let id = UUID()
        let players: Int
        let sessions: Int
    }

    // MARK: Firestore
    //
    // Arborescence : users/{uid}/players/{id} et users/{uid}/sessions/{id}.
    // Chaque document porte le modèle sérialisé en JSON dans un champ `payload`,
    // plus un `updatedAt` pour l'ordonnancement. Firestore n'accepte pas les
    // tableaux de tableaux, or `rounds` et `yamsGrid` en sont : le JSON évite
    // d'avoir à les envelopper, et donne au futur client web exactement la même
    // forme de données qu'ici.
    //
    // Conséquence assumée : la réconciliation se fait au document entier, pas au
    // champ. Deux appareils qui modifient la même partie en même temps s'écrasent
    // (le dernier écrit gagne). C'est acceptable tant qu'une partie est tenue par
    // un seul appareil à la fois ; le partage à plusieurs demandera un vrai
    // découpage en sous-collection de manches.

    // nonisolated : lus depuis decodeAll, qui tourne hors du MainActor.
    private nonisolated static let payloadField = "payload"
    /// Une fiche supprimée laisse une trace dans la collection des joueurs :
    /// un document `supprime-<identifiant>`, sans `payload`, que les versions
    /// précédentes ignorent. Tout appareil qui la voit retire la fiche et
    /// efface le document qu'un appareil resté en retard aurait renvoyé.
    private nonisolated static let tombstonePrefix = "supprime-"
    private nonisolated static let updatedAtField = "updatedAt"

    private lazy var db = Firestore.firestore()
    private var playersListener: ListenerRegistration?
    private var sessionsListener: ListenerRegistration?
    private var catalogListener: ListenerRegistration?

    /// Change de valeur quand le catalogue est corrigé depuis Firestore.
    ///
    /// `GameCatalog.all` n'est pas observable — c'est un type statique lu un
    /// peu partout. Publier ici suffit à faire redessiner les écrans, qui
    /// observent déjà le store.
    @Published private(set) var catalogRevision = 0

    /// Dernier JSON réellement envoyé pour chaque document, pour ne pousser que
    /// ce qui a changé plutôt que la collection entière à chaque sauvegarde.
    private var pushedPlayers: [String: String] = [:]
    /// Fiches supprimées ici (suppression, fusion) que le serveur renvoie
    /// encore. Un instantané parti avant l'effacement arrive parfois après :
    /// sans cette liste, il remettait aussitôt la fiche dans le carnet.
    private var deletedPlayerIDs: Set<UUID> = []
    /// Fiches supprimées d'après les traces lues sur le serveur.
    private var tombstonedPlayerIDs: Set<UUID> = []
    private var pushedSessions: [String: String] = [:]

    /// Documents que le serveur contenait au dernier instantané, gardés d'un
    /// lancement à l'autre. Un document connu qui disparaît du serveur a été
    /// supprimé depuis un autre appareil : il est retiré ici aussi, au lieu
    /// d'être renvoyé au serveur, ce qui le faisait revenir partout.
    private var serverPlayerIDs: Set<String> = []
    private var serverSessionIDs: Set<String> = []
    /// Rien ne part au serveur avant d'avoir appris ce qu'il contient : sinon
    /// les fiches supprimées ailleurs repartiraient avant d'être reconnues.
    private var playersSnapshotSeen = false
    private var sessionsSnapshotSeen = false
    private var syncReady: Bool { playersSnapshotSeen && sessionsSnapshotSeen }
    private var initialPushDone = false
    private func serverIDsKey(_ kind: String, _ space: String) -> String { "sm.onServer.\(kind).\(space)" }

    /// Sans compte Firebase authentifié — mode local compris — il n'y a rien à
    /// synchroniser : le stockage de l'appareil fait seul office de mémoire.
    private var syncEnabled: Bool {
        FirebaseSupport.isAvailable && Auth.auth().currentUser != nil && currentUser != nil
    }

    private var uid: String? { Auth.auth().currentUser?.uid }

    init() {
        load()
        // Les corrections déjà reçues s'appliquent avant le premier écran :
        // pas de libellé qui change sous les yeux une seconde plus tard.
        GameCatalog.loadCached()
        // Le catalogue ne dépend pas du compte : il est commun à tous, et les
        // règles Firestore le laissent lire sans authentification. L'écouter
        // ici, et non depuis la synchronisation, est ce qui permet à un
        // utilisateur « Continuer sans compte » de recevoir les corrections.
        startCatalogListener()
        startSyncIfSignedIn()
    }

    // MARK: Players

    @discardableResult
    func addPlayer(name: String, email: String?, linkedUid: String? = nil) -> Player {
        let used = Set(players.map(\.colorIndex))
        let free = (0..<Palette.pairs.count).first { !used.contains($0) } ?? players.count
        let player = Player(name: name, colorIndex: free, email: email, linkedUid: linkedUid)
        players.append(player)
        save()
        return player
    }

    // MARK: Code joueur

    /// Mon code joueur. Il faut un compte : c'est lui que le code désigne.
    var myInvite: PlayerInvite? {
        guard let u = currentUser, !u.isGuest, let uid else { return nil }
        return PlayerInvite(uid: uid, name: u.name, email: u.email)
    }

    /// La fiche qui désigne probablement la personne du code scanné : déjà
    /// reliée à son compte, sinon même e-mail, sinon même nom. Nil : aucune,
    /// il faudra créer une fiche.
    func bestMatch(for invite: PlayerInvite) -> Player? {
        if let p = players.first(where: { $0.linkedUid == invite.uid }) { return p }
        if let e = invite.email?.lowercased(),
           let p = players.first(where: { $0.linkedUid == nil && $0.email?.lowercased() == e }) { return p }
        return players.first {
            $0.linkedUid == nil && $0.name.localizedCaseInsensitiveCompare(invite.name) == .orderedSame
        }
    }

    /// Relie `existing` au compte du code scanné, ou crée une fiche reliée.
    @discardableResult
    func link(_ invite: PlayerInvite, to existing: Player?) -> Player {
        guard let existing, let i = players.firstIndex(where: { $0.id == existing.id }) else {
            return addPlayer(name: invite.name, email: invite.email, linkedUid: invite.uid)
        }
        players[i].linkedUid = invite.uid
        if players[i].email == nil { players[i].email = invite.email }
        save()
        return players[i]
    }

    func removePlayer(_ player: Player) {
        players.removeAll { $0.id == player.id }
        forgetPlayer(player.id)
        save()
    }

    /// Marque la fiche comme supprimée et force son effacement côté serveur,
    /// même si ce téléphone ne l'a jamais envoyée. Le site écrit ses
    /// identifiants en minuscules, l'app en majuscules : les deux documents
    /// possibles sont effacés.
    private func forgetPlayer(_ id: UUID) {
        deletedPlayerIDs.insert(id)
        tombstonedPlayerIDs.insert(id)
        for key in [id.uuidString, id.uuidString.lowercased()] where pushedPlayers[key] == nil {
            pushedPlayers[key] = ""
        }
        writeTombstone(for: id)
    }

    // MARK: Sessions

    @discardableResult
    func createSession(game: Game, entrants: [Entrant], target: Int) -> ScoreSession {
        var session = ScoreSession(
            gameId: game.id,
            gameName: game.name,
            symbol: game.symbol,
            target: target,
            higherWins: game.higherWins,
            direction: game.engine.direction,
            entrants: entrants,
            roundLimit: game.roundLimit > 0 ? game.roundLimit : nil,
            phaseRounds: game.engine == .phaseRace ? [] : nil
        )
        // Le tableau vide dit « cette partie se compte au pari », comme côté
        // web : le laisser nil ferait retomber l'écran sur le décompte ordinaire.
        if game.engine == .skullKing { session.skullKingRounds = [] }
        // Mölkky : les compteurs de ratés naissent avec la partie, comme côté
        // web. Les créer plus tard obligerait chaque lecteur à gérer le cas nil.
        if game.id == "molkky" {
            session.molkkyMisses = Array(repeating: 0, count: entrants.count)
            session.molkkyOut = Array(repeating: false, count: entrants.count)
        }
        sessions.insert(session, at: 0)
        save()
        return session
    }

    func session(id: UUID) -> ScoreSession? { sessions.first { $0.id == id } }

    func player(id: UUID) -> Player? { players.first { $0.id == id } }

    func addRound(sessionID: UUID, deltas: [Int]) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].rounds.append(deltas)
        save()
    }

    func addBeloteRound(sessionID: UUID, round: BeloteRound) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].beloteRounds = (sessions[i].beloteRounds ?? []) + [round]
        sessions[i].rounds.append(round.deltas())
        save()
    }

    func addTarotRound(sessionID: UUID, round: TarotRound) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].tarotRounds = (sessions[i].tarotRounds ?? []) + [round]
        sessions[i].rounds.append(round.deltas(players: sessions[i].entrants.count))
        save()
    }

    func addCoincheRound(sessionID: UUID, round: CoincheRound) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].coincheRounds = (sessions[i].coincheRounds ?? []) + [round]
        sessions[i].rounds.append(round.deltas())
        save()
    }

    /// Phase 10 : une manche, ce sont des points de pénalité **et** la liste de
    /// ceux qui ont posé leur phase. Les deux vont ensemble — annuler la manche
    /// doit rendre sa phase à chacun.
    func addPhaseRound(sessionID: UUID, deltas: [Int], completed: [Bool]) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        let n = sessions[i].entrants.count
        let flags = (0..<n).map { completed.indices.contains($0) && completed[$0] }
        sessions[i].phaseRounds = (sessions[i].phaseRounds ?? []) + [flags]
        sessions[i].rounds.append((0..<n).map { deltas.indices.contains($0) ? deltas[$0] : 0 })
        save()
    }

    /// Skull King : une manche, c'est le pari et les plis de chacun, et les
    /// points qui en découlent. Les deux s'écrivent ensemble — corriger les
    /// points à la main fait perdre le détail, comme à la belote.
    func addSkullKingRound(sessionID: UUID, round: SkullKingRound) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].skullKingRounds = (sessions[i].skullKingRounds ?? []) + [round]
        sessions[i].rounds.append(round.deltas(players: sessions[i].entrants.count))
        save()
    }

    /// Mölkky : un lancer, ses points et son compteur de ratés.
    ///
    /// Les deux s'écrivent ensemble ou pas du tout : une manche enregistrée
    /// sans son raté laisserait un joueur éliminable à jamais.
    func addMolkkyThrow(sessionID: UUID, player: Int, delta: Int, missed: Bool) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].recordMolkkyThrow(player: player, delta: delta, missed: missed)
        save()
    }

    func init421(sessionID: UUID, pot: Int) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].pot = pot
        sessions[i].jetons = Array(repeating: 0, count: sessions[i].entrants.count)
        save()
    }

    func charge421(sessionID: UUID, loser: Int, amount: Int) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }),
              var pot = sessions[i].pot, var j = sessions[i].jetons,
              j.indices.contains(loser) else { return }
        let move = min(amount, pot)
        pot -= move
        j[loser] += move
        sessions[i].pot = pot
        sessions[i].jetons = j
        save()
    }

    func decharge421(sessionID: UUID, winner: Int, loser: Int, amount: Int) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }),
              var j = sessions[i].jetons,
              j.indices.contains(winner), j.indices.contains(loser) else { return }
        let move = min(amount, j[winner])
        j[winner] -= move
        j[loser] += move
        sessions[i].jetons = j
        save()
    }

    func setYamsCell(sessionID: UUID, player: Int, category: Int, value: Int) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        let n = sessions[i].entrants.count
        var grid = sessions[i].yamsGrid ?? Array(repeating: Array(repeating: -1, count: 13), count: n)
        if grid.count != n { grid = Array(repeating: Array(repeating: -1, count: 13), count: n) }
        if grid.indices.contains(player), grid[player].indices.contains(category) {
            grid[player][category] = value
        }
        sessions[i].yamsGrid = grid
        save()
    }

    func deleteRound(sessionID: UUID, at index: Int) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }),
              sessions[i].rounds.indices.contains(index) else { return }
        sessions[i].rounds.remove(at: index)
        removeStructuredRound(&sessions[i], at: index)
        sessions[i].manuallyFinished = false
        save()
    }

    /// Corrige les points d'une manche déjà jouée.
    ///
    /// Aux jeux à contrat, `rounds` est calculé à partir d'un enregistrement
    /// détaillé (la donne, le contrat, les bouts…). Réécrire les deltas sans
    /// toucher à cet enregistrement les ferait diverger : l'historique
    /// afficherait une donne qui ne correspond plus aux points comptés. On
    /// supprime donc l'enregistrement détaillé de cette manche-là, ce qui la
    /// ramène à une manche ordinaire — les autres gardent leur détail.
    func updateRound(sessionID: UUID, at index: Int, deltas: [Int]) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }),
              sessions[i].rounds.indices.contains(index) else { return }
        let n = sessions[i].entrants.count
        sessions[i].rounds[index] = (0..<n).map { deltas.indices.contains($0) ? deltas[$0] : 0 }
        removeStructuredRound(&sessions[i], at: index, keepPhases: true)
        sessions[i].manuallyFinished = false
        save()
    }

    /// `keepPhases` sert à la correction de points : à Phase 10, la phase posée
    /// pendant la manche reste acquise même si son décompte était faux. La
    /// suppression d'une manche, elle, la reprend.
    private func removeStructuredRound(_ s: inout ScoreSession, at index: Int,
                                       keepPhases: Bool = false) {
        if var br = s.beloteRounds, br.indices.contains(index) {
            br.remove(at: index)
            s.beloteRounds = br
        }
        if var tr = s.tarotRounds, tr.indices.contains(index) {
            tr.remove(at: index)
            s.tarotRounds = tr
        }
        if var cr = s.coincheRounds, cr.indices.contains(index) {
            cr.remove(at: index)
            s.coincheRounds = cr
        }
        if !keepPhases, var pr = s.phaseRounds, pr.indices.contains(index) {
            pr.remove(at: index)
            s.phaseRounds = pr
        }
        if var sk = s.skullKingRounds, sk.indices.contains(index) {
            sk.remove(at: index)
            s.skullKingRounds = sk
        }
    }

    /// Rouvre une partie close à la main pour pouvoir la continuer.
    ///
    /// Une partie terminée parce qu'un joueur a atteint l'objectif reste
    /// terminée : `reachedEnd` se recalcule à partir des scores. Il faut alors
    /// corriger une manche pour repasser sous l'objectif.
    func reopen(sessionID: UUID) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].manuallyFinished = false
        save()
    }

    func setFirstDealer(sessionID: UUID, seat: Int) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].firstDealerSeat = seat
        save()
    }

    func popToRoot() { path = NavigationPath() }

    /// Rejoue une partie : remet les scores à zéro. keepSeries=true cumule les manches gagnées (la belle).
    func resetSession(sessionID: UUID, keepSeries: Bool) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        var s = sessions[i]
        if keepSeries {
            if let w = s.winnerIndex {
                var series = s.seriesWins ?? Array(repeating: 0, count: s.entrants.count)
                if series.count < s.entrants.count { series = Array(repeating: 0, count: s.entrants.count) }
                series[w] += 1
                s.seriesWins = series
            }
        } else {
            s.seriesWins = nil
        }
        s.rounds = []
        s.beloteRounds = nil
        s.tarotRounds = nil
        s.coincheRounds = nil
        s.yamsGrid = nil
        s.pot = nil
        s.jetons = nil
        // Le tableau vide dit « cette partie suit des phases » ; le mettre à nil
        // ferait retomber Phase 10 sur le décompte ordinaire.
        if s.phaseRounds != nil { s.phaseRounds = [] }
        if s.skullKingRounds != nil { s.skullKingRounds = [] }
        if s.molkkyMisses != nil {
            s.molkkyMisses = Array(repeating: 0, count: s.entrants.count)
            s.molkkyOut = Array(repeating: false, count: s.entrants.count)
        }
        s.manuallyFinished = false
        sessions[i] = s
        save()
    }

    func undoLastRound(sessionID: UUID) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }),
              !sessions[i].rounds.isEmpty else { return }
        let last = sessions[i].rounds.count - 1
        sessions[i].rounds.removeLast()
        // Sans cette ligne, la donne détaillée survivait à l'annulation et
        // l'historique d'une belote affichait une manche de plus que le score.
        removeStructuredRound(&sessions[i], at: last)
        sessions[i].manuallyFinished = false
        save()
    }

    func finish(sessionID: UUID) {
        guard let i = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[i].manuallyFinished = true
        save()
    }

    func deleteSession(id: UUID) {
        sessions.removeAll { $0.id == id }
        save()
    }

    var activeSession: ScoreSession? { sessions.first { !$0.isFinished } }

    // MARK: Auth

    func signIn(id: String, name: String, email: String?, mode: AuthMode) {
        stopSync()
        currentUser = UserAccount(id: id, name: name, email: email, mode: mode)
        saveUser()
        // L'espace de ce compte, et lui seul : rien de l'espace précédent.
        loadSpace()
        let myEmail = email?.lowercased()
        let known = players.contains {
            $0.name == name || (myEmail != nil && $0.email?.lowercased() == myEmail)
        }
        if !known { addPlayer(name: name, email: email) }
        startSyncIfSignedIn()
        offerGuestImport()
    }

    /// Ouvre une session locale, sans compte : l'application est utilisable
    /// immédiatement et tout reste sur l'appareil. `syncEnabled` reste faux
    /// puisque `Auth.auth().currentUser` est nil, donc rien ne part sur le
    /// réseau.
    ///
    /// Les parties créées ici ne sont pas perdues si l'utilisateur se connecte
    /// plus tard : la connexion propose de les importer dans le compte.
    func continueAsGuest() {
        guard currentUser == nil else { return }
        currentUser = UserAccount(id: UUID().uuidString,
                                  name: "Joueur",
                                  email: nil,
                                  mode: .guest)
        saveUser()
        loadSpace()
    }

    /// Ferme le compte sans rien effacer : ses données restent dans son espace
    /// sur l'appareil et reviendront à la prochaine connexion. Elles quittent
    /// seulement la mémoire, pour que le compte suivant ne les voie pas.
    func signOut() {
        stopSync()
        try? Auth.auth().signOut()
        currentUser = nil
        UserDefaults.standard.removeObject(forKey: userKey)
        path = NavigationPath()
        pendingGuestImport = nil
        loadSpace()
    }

    // MARK: Import des données sans compte

    private func offerGuestImport() {
        guard let space, space != Self.guestSpace,
              !UserDefaults.standard.bool(forKey: declinedImportKey(space)) else { return }
        let (guestPlayers, guestSessions) = readSpace(Self.guestSpace)
        let newPlayers = guestPlayers.filter { g in !players.contains { $0.id == g.id } }
        let newSessions = guestSessions.filter { g in !sessions.contains { $0.id == g.id } }
        guard !newPlayers.isEmpty || !newSessions.isEmpty else { return }
        pendingGuestImport = GuestImport(players: newPlayers.count, sessions: newSessions.count)
    }

    /// Accepté : les joueurs et parties sans compte rejoignent le compte, puis
    /// quittent le mode sans compte. Un joueur qui porte le même nom qu'un
    /// joueur du compte est la même personne : ses parties passent sur la fiche
    /// du compte au lieu de créer un doublon. Refusé : rien ne bouge, et la
    /// question n'est plus posée pour ce compte.
    func resolveGuestImport(accept: Bool) {
        pendingGuestImport = nil
        guard let space, space != Self.guestSpace else { return }
        guard accept else {
            UserDefaults.standard.set(true, forKey: declinedImportKey(space))
            return
        }
        let (guestPlayers, guestSessions) = readSpace(Self.guestSpace)

        var remap: [UUID: UUID] = [:]
        var merged = players
        for g in guestPlayers where !merged.contains(where: { $0.id == g.id }) {
            if let same = merged.first(where: { $0.name.localizedCaseInsensitiveCompare(g.name) == .orderedSame }) {
                remap[g.id] = same.id
            } else {
                merged.append(g)
            }
        }
        var mergedSessions = sessions
        for var g in guestSessions where !mergedSessions.contains(where: { $0.id == g.id }) {
            for j in g.entrants.indices {
                g.entrants[j].playerIds = g.entrants[j].playerIds.map { remap[$0] ?? $0 }
            }
            mergedSessions.append(g)
        }
        players = merged.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
        sessions = mergedSessions.sorted { $0.date > $1.date }
        save()

        UserDefaults.standard.removeObject(forKey: playersKey(Self.guestSpace))
        UserDefaults.standard.removeObject(forKey: sessionsKey(Self.guestSpace))
    }

    // MARK: Fusion de deux fiches

    /// Deux fiches qui désignent la même personne (« Manon » saisie deux fois)
    /// n'en font plus qu'une : les parties de `duplicate` passent sur `kept`,
    /// puis `duplicate` est supprimée. Les statistiques suivent, puisqu'elles
    /// se calculent sur les identifiants des joueurs de chaque partie.
    func fusePlayer(_ duplicate: Player, into kept: Player) {
        guard duplicate.id != kept.id else { return }
        for i in sessions.indices {
            for j in sessions[i].entrants.indices
            where sessions[i].entrants[j].playerIds.contains(duplicate.id) {
                var ids: [UUID] = []
                for id in sessions[i].entrants[j].playerIds {
                    let target = id == duplicate.id ? kept.id : id
                    if !ids.contains(target) { ids.append(target) }
                }
                sessions[i].entrants[j].playerIds = ids
                if sessions[i].entrants[j].name == duplicate.name {
                    sessions[i].entrants[j].name = kept.name
                }
            }
        }
        if let k = players.firstIndex(where: { $0.id == kept.id }) {
            if players[k].email == nil { players[k].email = duplicate.email }
            if players[k].linkedUid == nil { players[k].linkedUid = duplicate.linkedUid }
        }
        players.removeAll { $0.id == duplicate.id }
        forgetPlayer(duplicate.id)
        save()
    }

    /// Ce que la suppression n'a pas pu faire. Ces cas étaient avalés par un
    /// `try?` : l'écran se vidait, l'utilisateur croyait tout effacé, et le
    /// compte restait.
    enum DeleteFailure: Error {
        /// La feuille de reconnexion a été refermée. Rien n'a été effacé.
        case cancelled
        /// La reconnexion a eu lieu mais n'a pas suffi.
        case needsRecentLogin
        /// Le compte choisi à la reconnexion n'est pas celui qui est ouvert.
        case wrongAccount
        /// Aucune reconnexion possible ici : pas de fenêtre à l'écran, ou une
        /// configuration incomplète. Réessayer n'y changerait rien.
        case reauthUnavailable
        /// Les joueurs et les parties sont effacés, le compte non.
        case accountOnly
        /// Le serveur a refusé ou n'a pas répondu. Rien n'a été effacé.
        case server
        /// Le compte existe sur le serveur, mais la session Firebase manque à
        /// l'appel : rien n'a été effacé, et rien ne peut l'être d'ici.
        case notConnected
    }

    /// Firebase refuse d'effacer un compte dont la connexion remonte à plus de
    /// cinq minutes. On vérifie avec une marge, et le refus du serveur reste
    /// rattrapé plus bas s'il tombe malgré tout.
    private static let recentLoginWindow: TimeInterval = 4 * 60

    /// Efface toutes les données de l'utilisateur : joueurs, parties et compte,
    /// en local ET côté serveur. Action irréversible (exigée par Apple).
    ///
    /// **L'appareil n'est vidé qu'une fois le serveur d'accord.** L'ordre
    /// inverse — vider l'écran d'abord, tenter le serveur ensuite avec un
    /// `try?` — faisait disparaître les parties de l'interface en les laissant
    /// sur le serveur, et laissait le compte entier. La politique de
    /// confidentialité promet le contraire, publiquement.
    ///
    /// Sans compte, il n'y a rien sur un serveur : l'effacement local suffit et
    /// ne peut pas échouer.
    func deleteAllData() async throws {
        // Un compte serveur dont la session Firebase manque à l'appel : le SDK
        // n'a pas fini de la restaurer, elle a été perdue, ou la configuration
        // n'est pas là. Ses joueurs, ses parties et le compte sont alors sur le
        // serveur, et rien ici ne peut les y toucher. Sans ce refus, `syncEnabled`
        // était simplement faux et l'appareil se vidait en annonçant une
        // réussite que personne n'avait obtenue — le silence du `try?`, par un
        // autre chemin. Un compte local (« Continuer sans compte ») n'est pas
        // concerné : il n'a jamais rien déposé sur un serveur.
        if let account = currentUser, !account.isGuest,
           !(FirebaseSupport.isAvailable && Auth.auth().currentUser != nil) {
            throw DeleteFailure.notConnected
        }
        if syncEnabled, let user = Auth.auth().currentUser {
            // La fraîcheur de la connexion se règle avant le premier
            // effacement. Échouer ici laisse les parties et le compte entiers ;
            // échouer après le lot de suppressions laisserait un compte sans
            // données, ce que personne n'a demandé.
            let fresh = (try? await user.getIDTokenResult().authDate)
                .map { Date().timeIntervalSince($0) < Self.recentLoginWindow } ?? false
            if !fresh { try await refreshLogin(of: user) }

            let root = db.collection("users").document(user.uid)
            let batch = db.batch()
            for id in players.map(\.id.uuidString) {
                batch.deleteDocument(root.collection("players").document(id))
            }
            for id in sessions.map(\.id.uuidString) {
                batch.deleteDocument(root.collection("sessions").document(id))
            }
            do {
                try await batch.commit()
            } catch {
                // Rien n'est parti : l'appareil garde tout.
                throw DeleteFailure.server
            }

            do {
                // Le compte lui-même part avec les données : c'est ce qu'exige la
                // règle 5.1.1(v) d'Apple sur la suppression de compte depuis l'app.
                try await user.delete()
            } catch let error where (error as NSError).code == AuthErrorCode.requiresRecentLogin.rawValue {
                // Notre marge peut être plus large que celle du serveur : une
                // dernière reconnexion plutôt qu'un compte laissé derrière.
                do {
                    try await refreshLogin(of: user)
                    try await user.delete()
                } catch {
                    wipeLocalData()
                    throw DeleteFailure.accountOnly
                }
            } catch {
                // Les documents, eux, sont partis — et les écouteurs Firestore,
                // qui tournent toujours, ont déjà retiré joueurs et parties de
                // l'écran et du cache (voir `afterServerSnapshot`). Laisser
                // l'appareil en l'état ferait croire que rien n'a bougé : on le
                // vide, et l'écran dit ce qui reste. Le motif du refus ne change
                // plus le message, parce qu'il ne change pas le résultat : une
                // reconnexion refermée après ce point n'est plus un « rien n'a
                // été effacé ».
                wipeLocalData()
                throw DeleteFailure.accountOnly
            }
        }
        wipeLocalData()
    }

    /// Redemande ses identifiants à l'utilisateur, et traduit ce qui peut en
    /// sortir : refermer la feuille n'est pas une panne, et se tromper de
    /// compte non plus.
    private func refreshLogin(of user: User) async throws {
        do {
            try await Reauthentication.refresh(user)
        } catch Reauthentication.Failure.cancelled {
            throw DeleteFailure.cancelled
        } catch Reauthentication.Failure.unavailable {
            throw DeleteFailure.reauthUnavailable
        } catch let error where (error as NSError).code == AuthErrorCode.userMismatch.rawValue {
            throw DeleteFailure.wrongAccount
        } catch {
            throw DeleteFailure.needsRecentLogin
        }
    }

    /// Vide l'appareil. Toujours possible, sans aller sur le réseau : c'est la
    /// dernière étape, une fois le serveur d'accord.
    private func wipeLocalData() {
        let spaceToErase = space

        stopSync()
        players = []
        sessions = []
        currentUser = nil
        path = NavigationPath()
        pushedPlayers = [:]
        pushedSessions = [:]
        tombstonedPlayerIDs = []
        serverPlayerIDs = []
        serverSessionIDs = []
        var keys = [userKey]
        if let erased = spaceToErase {
            keys += [playersKey(erased), sessionsKey(erased),
                     serverIDsKey("players", erased), serverIDsKey("sessions", erased)]
        }
        for key in keys {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }

    private func saveUser() {
        if let u = currentUser, let d = try? JSONEncoder().encode(u) {
            UserDefaults.standard.set(d, forKey: userKey)
        }
    }

    // MARK: Persistance locale (chargement instantané, hors-ligne)

    func reloadFromCloud() { startSyncIfSignedIn() }

    private func save() {
        saveLocalCacheOnly()
        pushChanges()
    }

    private func saveLocalCacheOnly() {
        guard let space else { return }
        let enc = JSONEncoder()
        if let p = try? enc.encode(players) {
            UserDefaults.standard.set(p, forKey: playersKey(space))
        }
        if let s = try? enc.encode(sessions) {
            UserDefaults.standard.set(s, forKey: sessionsKey(space))
        }
    }

    private func load() {
        if let u = UserDefaults.standard.data(forKey: userKey),
           let decoded = try? JSONDecoder().decode(UserAccount.self, from: u) {
            currentUser = decoded
        }
        migrateLegacyCache()
        loadSpace()
    }

    /// Avant la séparation par compte, tout vivait sous deux clés communes. Ce
    /// contenu va à l'espace du compte ouvert (c'est ce qu'il affichait), ou au
    /// mode sans compte si personne n'est connecté. Il n'est copié nulle part
    /// ailleurs, puis les anciennes clés disparaissent.
    private func migrateLegacyCache() {
        let d = UserDefaults.standard
        guard d.data(forKey: legacyPlayersKey) != nil || d.data(forKey: legacySessionsKey) != nil else { return }
        let target = space ?? Self.guestSpace
        for (old, new) in [(legacyPlayersKey, playersKey(target)), (legacySessionsKey, sessionsKey(target))] {
            if let data = d.data(forKey: old), d.data(forKey: new) == nil {
                d.set(data, forKey: new)
            }
            d.removeObject(forKey: old)
        }
    }

    /// Remplace les données en mémoire par celles de l'espace courant (vide si
    /// personne n'est connecté).
    private func loadSpace() {
        pushedPlayers = [:]
        pushedSessions = [:]
        tombstonedPlayerIDs = []
        let d = UserDefaults.standard
        serverPlayerIDs = Set(space.flatMap { d.stringArray(forKey: serverIDsKey("players", $0)) } ?? [])
        serverSessionIDs = Set(space.flatMap { d.stringArray(forKey: serverIDsKey("sessions", $0)) } ?? [])
        guard let space else {
            players = []
            sessions = []
            return
        }
        let (p, s) = readSpace(space)
        players = p
        sessions = s
    }

    private func readSpace(_ space: String) -> ([Player], [ScoreSession]) {
        let d = UserDefaults.standard
        let dec = JSONDecoder()
        let p = d.data(forKey: playersKey(space)).flatMap { try? dec.decode([Player].self, from: $0) } ?? []
        let s = d.data(forKey: sessionsKey(space)).flatMap { try? dec.decode([ScoreSession].self, from: $0) } ?? []
        return (p, s)
    }

    // MARK: Synchronisation Firestore

    private func startSyncIfSignedIn() {
        stopSync()
        guard syncEnabled, let uid else { return }
        let root = db.collection("users").document(uid)

        // Un instantané parti avant un changement de compte peut arriver après :
        // il ne s'applique que si le compte qui l'a demandé est toujours ouvert.
        playersSnapshotSeen = false
        sessionsSnapshotSeen = false
        initialPushDone = false
        // Les changements de métadonnées sont écoutés : quand le cache est déjà
        // à jour, c'est le seul signal que le serveur a répondu.
        playersListener = root.collection("players").addSnapshotListener(includeMetadataChanges: true) { [weak self] snap, _ in
            guard let snap else { return }
            let tombstones = Self.tombstones(in: snap.documents)
            let all = Self.decodeAll(Player.self, from: snap.documents)
            let remote = all.filter { !tombstones.contains($0.id) }
            // Un appareil en retard a renvoyé une fiche supprimée : on l'efface.
            let revived = snap.documents.filter { doc in
                guard let id = UUID(uuidString: doc.documentID) else { return false }
                return tombstones.contains(id)
            }
            let payloads = Self.payloads(of: snap.documents)
                .filter { key, _ in
                    guard let id = UUID(uuidString: key) else { return true }
                    return !tombstones.contains(id)
                }
            let fromServer = !snap.metadata.isFromCache
            if !revived.isEmpty {
                let batch = snap.documents.first!.reference.firestore.batch()
                revived.forEach { batch.deleteDocument($0.reference) }
                batch.commit { _ in }
            }
            Task { @MainActor in
                guard let self, self.uid == uid else { return }
                self.tombstonedPlayerIDs.formUnion(tombstones)
                self.players.removeAll { tombstones.contains($0.id) }
                if fromServer {
                    let gone = Self.goneElsewhere(known: self.serverPlayerIDs, server: payloads,
                                                  stillThere: Set(remote.map(\.id)))
                    self.players.removeAll { gone.contains($0.id) }
                    self.pushedPlayers = payloads
                    self.serverPlayerIDs = Set(payloads.keys)
                    self.playersSnapshotSeen = true
                } else {
                    self.pushedPlayers.merge(payloads) { _, server in server }
                }
                self.mergePlayers(remote)
                if fromServer { self.afterServerSnapshot() }
            }
        }
        sessionsListener = root.collection("sessions").addSnapshotListener(includeMetadataChanges: true) { [weak self] snap, _ in
            guard let snap else { return }
            let remote = Self.decodeAll(ScoreSession.self, from: snap.documents)
            let payloads = Self.payloads(of: snap.documents)
            let fromServer = !snap.metadata.isFromCache
            Task { @MainActor in
                guard let self, self.uid == uid else { return }
                if fromServer {
                    let gone = Self.goneElsewhere(known: self.serverSessionIDs, server: payloads,
                                                  stillThere: Set(remote.map(\.id)))
                    self.sessions.removeAll { gone.contains($0.id) }
                    self.pushedSessions = payloads
                    self.serverSessionIDs = Set(payloads.keys)
                    self.sessionsSnapshotSeen = true
                } else {
                    self.pushedSessions.merge(payloads) { _, server in server }
                }
                self.mergeSessions(remote)
                if fromServer { self.afterServerSnapshot() }
            }
        }
    }

    /// Pose la trace de suppression et efface la fiche, tout de suite : sans
    /// attendre la première lecture du serveur, qui peut tarder.
    private func writeTombstone(for id: UUID) {
        guard syncEnabled, let uid else { return }
        let players = db.collection("users").document(uid).collection("players")
        let batch = db.batch()
        batch.setData(["deleted": id.uuidString, Self.updatedAtField: FieldValue.serverTimestamp()],
                      forDocument: players.document(Self.tombstonePrefix + id.uuidString))
        batch.deleteDocument(players.document(id.uuidString))
        batch.deleteDocument(players.document(id.uuidString.lowercased()))
        batch.commit { _ in }
    }

    /// Les fiches désignées par une trace de suppression.
    private nonisolated static func tombstones(in docs: [QueryDocumentSnapshot]) -> Set<UUID> {
        Set(docs.compactMap { doc in
            doc.documentID.hasPrefix(tombstonePrefix)
                ? UUID(uuidString: String(doc.documentID.dropFirst(tombstonePrefix.count)))
                : nil
        })
    }

    /// Mémorise ce que le serveur contient, puis envoie ce qui n'existe encore
    /// qu'ici : le premier envoi n'a lieu qu'une fois les deux collections lues.
    private func afterServerSnapshot() {
        saveLocalCacheOnly()
        if let space {
            let d = UserDefaults.standard
            d.set(Array(serverPlayerIDs), forKey: serverIDsKey("players", space))
            d.set(Array(serverSessionIDs), forKey: serverIDsKey("sessions", space))
        }
        // Une seule fois : l'app et le site n'écrivent pas le JSON à
        // l'identique, et renvoyer après chaque instantané les ferait se
        // répondre sans fin.
        guard syncReady, !initialPushDone else { return }
        initialPushDone = true
        pushChanges()
    }

    /// Ce qui a disparu du serveur alors que ce téléphone l'y avait vu : effacé
    /// depuis un autre appareil. Un même identifiant peut exister sous deux
    /// écritures (majuscules pour l'app, minuscules pour le site) ; tant que
    /// l'une des deux reste, rien n'est retiré.
    private nonisolated static func goneElsewhere(known: Set<String>, server: [String: String],
                                                  stillThere: Set<UUID>) -> Set<UUID> {
        Set(known.filter { server[$0] == nil }.compactMap(UUID.init(uuidString:)))
            .subtracting(stillThere)
    }

    /// Écoute les corrections du catalogue, avec ou sans compte.
    ///
    /// C'est en lecture seule, et la collection est la même pour tout le monde :
    /// il n'y a donc rien à attendre d'une connexion. Une collection vide est le
    /// cas normal, le catalogue embarqué s'applique alors tel quel.
    private func startCatalogListener() {
        guard FirebaseSupport.isAvailable, catalogListener == nil else { return }
        catalogListener = db.collection("games").addSnapshotListener { [weak self] snap, _ in
            guard let snap else { return }
            let entries = Self.decodeCatalog(snap.documents)
            Task { @MainActor in
                guard let self else { return }
                GameCatalog.cache(entries)
                if GameCatalog.apply(entries) { self.catalogRevision += 1 }
            }
        }
    }

    /// Les documents `games/{id}` sont des dictionnaires plats, pas le JSON
    /// encapsulé qu'on utilise pour les joueurs et les parties : ils sont
    /// rédigés à la main dans la console, autant qu'ils y soient lisibles.
    ///
    /// Rien n'est validé ici : un champ absent ou du mauvais type devient `nil`,
    /// et c'est `GameCatalog.apply` qui décide de ce qui est acceptable.
    private nonisolated static func decodeCatalog(
        _ docs: [QueryDocumentSnapshot]
    ) -> [String: GameCatalog.Entry] {
        var out: [String: GameCatalog.Entry] = [:]
        for doc in docs {
            let d = doc.data()
            out[doc.documentID] = GameCatalog.Entry(
                name: d["name"] as? String,
                rules: d["rules"] as? String,
                category: d["category"] as? String,
                defaultTarget: (d["defaultTarget"] as? NSNumber)?.intValue,
                engine: d["engine"] as? String,
                isTeamGame: d["isTeamGame"] as? Bool,
                higherWins: d["higherWins"] as? Bool,
                roundLimit: (d["roundLimit"] as? NSNumber)?.intValue,
                symbol: d["symbol"] as? String
            )
        }
        return out
    }

    /// Arrête la synchronisation du compte — mais pas l'écoute du catalogue,
    /// qui ne dépend d'aucun compte et survit donc à la déconnexion.
    private func stopSync() {
        playersListener?.remove(); playersListener = nil
        sessionsListener?.remove(); sessionsListener = nil
    }

    /// Ce que le serveur contient, document par document. Ces documents
    /// entrent dans le registre des envois : sans ça, une fiche reçue du
    /// serveur puis supprimée ici (fusion, suppression) n'était jamais effacée
    /// côté serveur, et l'instantané suivant la faisait réapparaître.
    private nonisolated static func payloads(of docs: [QueryDocumentSnapshot]) -> [String: String] {
        var out: [String: String] = [:]
        for doc in docs {
            if let json = doc[payloadField] as? String { out[doc.documentID] = json }
        }
        return out
    }

    private nonisolated static func decodeAll<T: Decodable>(_ type: T.Type,
                                                            from docs: [QueryDocumentSnapshot]) -> [T] {
        let dec = JSONDecoder()
        return docs.compactMap { doc in
            guard let json = doc[payloadField] as? String,
                  let data = json.data(using: .utf8) else { return nil }
            return try? dec.decode(T.self, from: data)
        }
    }

    /// N'envoie que les documents dont le JSON a changé, et supprime ceux qui ont
    /// disparu localement.
    private func pushChanges() {
        guard syncEnabled, syncReady, let uid else { return }
        let root = db.collection("users").document(uid)
        let enc = JSONEncoder()

        let batch = db.batch()
        var writes = 0

        func stage<T: Encodable & Identifiable>(_ items: [T],
                                                into collection: String,
                                                cache: inout [String: String]) where T.ID == UUID {
            let current = Set(items.map(\.id.uuidString))
            for item in items {
                let key = item.id.uuidString
                guard let data = try? enc.encode(item),
                      let json = String(data: data, encoding: .utf8),
                      cache[key] != json else { continue }
                batch.setData([Self.payloadField: json,
                               Self.updatedAtField: FieldValue.serverTimestamp()],
                              forDocument: root.collection(collection).document(key))
                cache[key] = json
                writes += 1
            }
            // Les clés sont relevées d'abord : on ne mute pas le dictionnaire
            // pendant qu'on le parcourt.
            let removed = cache.keys.filter { !current.contains($0) }
            for gone in removed {
                batch.deleteDocument(root.collection(collection).document(gone))
                cache[gone] = nil
                writes += 1
            }
        }

        stage(players, into: "players", cache: &pushedPlayers)
        stage(sessions, into: "sessions", cache: &pushedSessions)

        guard writes > 0 else { return }
        batch.commit { _ in /* Firestore rejoue l'écriture au retour du réseau. */ }
    }

    /// Fusionne sans jamais supprimer localement : une absence côté serveur peut
    /// simplement signifier que l'entrée locale n'a pas encore été poussée.
    private func mergePlayers(_ remote: [Player]) {
        // Une fiche supprimée reste écartée tant que le serveur la renvoie.
        deletedPlayerIDs.formIntersection(remote.map(\.id))
        guard !remote.isEmpty else { return }
        var byID = Dictionary(uniqueKeysWithValues: players.map { ($0.id, $0) })
        for p in remote where !deletedPlayerIDs.contains(p.id) && !tombstonedPlayerIDs.contains(p.id) {
            byID[p.id] = p
        }
        players = Array(byID.values).sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
        saveLocalCacheOnly()
    }

    private func mergeSessions(_ remote: [ScoreSession]) {
        guard !remote.isEmpty else { return }
        var byID = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
        for s in remote { byID[s.id] = s }
        sessions = Array(byID.values).sorted { $0.date > $1.date }
        saveLocalCacheOnly()
    }
}
