//
//  ScornadeTests.swift
//  ScornadeTests
//
//  Created by Jimmy Mieuzet on 15/06/2026.
//

import XCTest
@testable import Scornade

final class ScornadeTests: XCTestCase {

    // MARK: Fabriques

    private func entrants(_ names: String...) -> [Entrant] {
        names.enumerated().map { Entrant(name: $1, colorIndex: $0, playerIds: []) }
    }

    private func session(gameId: String, target: Int = 0, higherWins: Bool = false,
                         roundLimit: Int? = nil, phases: Bool = false) -> ScoreSession {
        ScoreSession(gameId: gameId, gameName: gameId, symbol: "",
                     target: target, higherWins: higherWins, direction: .accumulate,
                     entrants: entrants("A", "B", "C"),
                     roundLimit: roundLimit,
                     phaseRounds: phases ? [] : nil)
    }

    // MARK: Phase 10 — la dixième phase fait le vainqueur, pas les points

    func testPhaseCountsFromValidatedRounds() {
        var s = session(gameId: "phase10", phases: true)
        XCTAssertEqual(s.phase(of: 0), 1)

        for r in 0..<9 {
            s.phaseRounds?.append([true, r < 8, false])
            s.rounds.append([0, 5, 20])
        }
        XCTAssertEqual(s.phase(of: 0), 10)
        XCTAssertEqual(s.phase(of: 1), 9)
        XCTAssertEqual(s.phase(of: 2), 1, "Un joueur qui ne passe jamais reste en phase 1")
        XCTAssertFalse(s.isFinished)
    }

    func testGameEndsOnTenthPhaseNotOnPoints() {
        var s = session(gameId: "phase10", phases: true)
        for _ in 0..<10 {
            s.phaseRounds?.append([true, false, false])
            s.rounds.append([50, 0, 0])
        }
        XCTAssertEqual(s.phase(of: 0), 11)
        XCTAssertTrue(s.isFinished)
        XCTAssertEqual(s.winnerIndex, 0,
                       "Le vainqueur est celui qui a posé ses dix phases, même avec le plus gros passif")
    }

    func testPointsBreakTieBetweenFinishers() {
        var s = session(gameId: "phase10", phases: true)
        for _ in 0..<10 {
            s.phaseRounds?.append([true, true, false])
            s.rounds.append([10, 3, 0])
        }
        XCTAssertEqual(s.winnerIndex, 1, "À égalité de phases, le plus petit total gagne")
    }

    func testUndoingARoundGivesThePhaseBack() {
        var s = session(gameId: "phase10", phases: true)
        for _ in 0..<10 {
            s.phaseRounds?.append([true, false, false])
            s.rounds.append([5, 5, 5])
        }
        XCTAssertTrue(s.isFinished)

        s.phaseRounds?.removeLast()
        s.rounds.removeLast()
        XCTAssertEqual(s.phase(of: 0), 10)
        XCTAssertFalse(s.isFinished, "La partie repart si la manche qui la finissait est annulée")
    }

    // MARK: Les Cinq Rois — onze manches, ni plus ni moins

    func testRoundLimitEndsTheGame() {
        var s = session(gameId: "cinqrois", roundLimit: 11)
        for _ in 0..<10 { s.rounds.append([5, 8, 2]) }
        XCTAssertFalse(s.isFinished)

        s.rounds.append([5, 8, 2])
        XCTAssertTrue(s.isFinished)
        XCTAssertEqual(s.winnerIndex, 2, "Le plus petit total gagne")
    }

    // MARK: Belote — le litige à 81 partout

    private func deal(taker: Int = 0, points: [Int] = [81, 81],
                      belote: [Bool] = [false, false], capot: Int? = nil,
                      pending: Int = 0) -> BeloteRound {
        BeloteRound(takerTeam: taker, suit: "♠", cardPoints: points,
                    belote: belote, capotTeam: capot, pending: pending)
    }

    func testLitigeLeavesTheTakerWithNothing() {
        let r = deal()
        XCTAssertTrue(r.isLitige)
        XCTAssertEqual(r.deltas(), [0, 81],
                       "Le preneur ne marque rien, la défense marque ses 81 points")
        XCTAssertEqual(deal(taker: 1).deltas(), [81, 0])
    }

    func testBeloteSurvivesALitige() {
        XCTAssertEqual(deal(belote: [true, false]).deltas(), [20, 81],
                       "La belote du preneur reste acquise")
        XCTAssertEqual(deal(belote: [false, true]).deltas(), [0, 101])
    }

    func testLitigePointsGoToTheWinnerOfTheNextDeal() {
        var s = session(gameId: "belote", target: 501, higherWins: true)
        s.beloteRounds = [deal()]
        XCTAssertEqual(s.belotePending, 81, "Les 81 points du preneur restent en jeu")

        XCTAssertEqual(deal(points: [100, 62], pending: 81).deltas(), [181, 62],
                       "Contrat tenu : le preneur encaisse les points en jeu")
        XCTAssertEqual(deal(points: [70, 92], pending: 81).deltas(), [0, 243],
                       "Preneur dedans : la défense encaisse les 162 et les points en jeu")
        XCTAssertEqual(deal(points: [0, 0], capot: 1, pending: 81).deltas(), [0, 333],
                       "Capot : l'auteur du capot encaisse les points en jeu")
    }

    func testLitigesStackUpAndAreClearedByADecidedDeal() {
        var s = session(gameId: "belote", target: 501, higherWins: true)
        s.beloteRounds = [deal(), deal(pending: 81)]
        XCTAssertEqual(s.belotePending, 162, "Deux litiges de suite mettent 162 points en jeu")

        s.beloteRounds = [deal(), deal(points: [100, 62], pending: 81)]
        XCTAssertEqual(s.belotePending, 0, "Une donne tranchée solde l'ardoise")

        s.beloteRounds = []
        XCTAssertEqual(s.belotePending, 0)
    }

    func testOrdinaryDealsAreUnchangedByTheLitigeRule() {
        XCTAssertEqual(deal(points: [100, 62]).deltas(), [100, 62])
        XCTAssertEqual(deal(points: [82, 80]).deltas(), [82, 80], "82 pile tient le contrat")
        XCTAssertEqual(deal(points: [80, 82]).deltas(), [0, 162], "80 chute, tout part à la défense")
        XCTAssertEqual(deal(points: [0, 0], capot: 0).deltas(), [252, 0])
        XCTAssertFalse(deal(points: [100, 62]).isLitige)
    }

    func testDealsSavedBeforeTheLitigeRuleStillCount() {
        let old = BeloteRound(takerTeam: 0, suit: "♠", cardPoints: [100, 62],
                              belote: [false, false], capotTeam: nil)
        XCTAssertEqual(old.deltas(), [100, 62],
                       "Une donne enregistrée sans points en jeu se compte comme avant")
    }

    // MARK: Non-régression sur les jeux existants

    func testTargetGamesAreUnaffected() {
        var dekal = session(gameId: "dekal", target: 100)
        dekal.rounds = [[40, 10, 5], [70, 20, 8]]
        XCTAssertTrue(dekal.isFinished, "Dékal s'arrête dès qu'un joueur atteint 100")
        XCTAssertEqual(dekal.winnerIndex, 2)

        var uno = session(gameId: "uno", target: 500, higherWins: true)
        uno.rounds = [[100, 20, 5]]
        XCTAssertFalse(uno.isFinished)
        XCTAssertNil(uno.winnerIndex)
    }

    // MARK: Mölkky — les ratés appartiennent à la partie, pas à l'écran

    private func molkkySession() -> ScoreSession {
        var s = ScoreSession(gameId: "molkky", gameName: "Mölkky", symbol: "",
                             target: 50, higherWins: true, direction: .accumulate,
                             entrants: entrants("A", "B", "C"))
        s.molkkyMisses = [0, 0, 0]
        s.molkkyOut = [false, false, false]
        return s
    }

    func testThreeMissesInARowEliminate() {
        var s = molkkySession()
        for _ in 0..<2 { s.recordMolkkyThrow(player: 0, delta: 0, missed: true) }
        XCTAssertFalse(s.isOut(0), "Deux ratés ne suffisent pas")
        s.recordMolkkyThrow(player: 0, delta: 0, missed: true)
        XCTAssertTrue(s.isOut(0))
        XCTAssertFalse(s.isOut(1), "L'élimination ne touche que le joueur qui a raté")
    }

    func testASuccessfulThrowClearsTheStreak() {
        var s = molkkySession()
        s.recordMolkkyThrow(player: 0, delta: 0, missed: true)
        s.recordMolkkyThrow(player: 0, delta: 0, missed: true)
        s.recordMolkkyThrow(player: 0, delta: 7, missed: false)
        s.recordMolkkyThrow(player: 0, delta: 0, missed: true)
        XCTAssertFalse(s.isOut(0), "Le compteur repart de zéro après un lancer réussi")
        XCTAssertEqual(s.total(0), 7)
    }

    /// Le vrai défaut corrigé : ces compteurs vivaient dans l'écran. Quitter la
    /// vue ressuscitait un joueur éliminé. Ils voyagent maintenant avec la
    /// partie — donc aussi vers l'autre appareil et vers le site.
    func testEliminationsSurviveSerialisation() throws {
        var s = molkkySession()
        for _ in 0..<3 { s.recordMolkkyThrow(player: 1, delta: 0, missed: true) }
        let data = try JSONEncoder().encode(s)
        let back = try JSONDecoder().decode(ScoreSession.self, from: data)
        XCTAssertTrue(back.isOut(1))
        XCTAssertEqual(back.molkkyMisses, [0, 3, 0])

        // Les clés sont celles que le site écrit déjà : c'est le même document.
        let json = try XCTUnwrap(String(data: data, encoding: .utf8))
        XCTAssertTrue(json.contains("molkkyMisses"))
        XCTAssertTrue(json.contains("molkkyOut"))
    }

    /// Une partie enregistrée avant ce correctif n'a pas ces tableaux : elle
    /// doit continuer de se jouer, pas planter.
    func testOlderSessionsWithoutCountersStillWork() {
        var s = ScoreSession(gameId: "molkky", gameName: "Mölkky", symbol: "",
                             target: 50, higherWins: true, direction: .accumulate,
                             entrants: entrants("A", "B", "C"))
        XCTAssertFalse(s.isOut(0))
        s.recordMolkkyThrow(player: 2, delta: 0, missed: true)
        XCTAssertEqual(s.molkkyMisses, [0, 0, 1])
        XCTAssertFalse(s.isOut(2))
    }

    func testCatalogCarriesTheThreeNewGames() {
        for id in ["dekal", "phase10", "cinqrois"] {
            let game = GameCatalog.game(id: id)
            XCTAssertNotNil(game, "\(id) manque au catalogue")
            XCTAssertFalse(game?.rules.isEmpty ?? true, "\(id) n'a pas de règles")
        }
        XCTAssertEqual(GameCatalog.game(id: "cinqrois")?.roundLimit, 11)
        XCTAssertEqual(GameCatalog.game(id: "phase10")?.engine, .phaseRace)
    }

    func testCatalogCarriesDameDePique() {
        let game = GameCatalog.game(id: "damedepique")
        XCTAssertNotNil(game, "damedepique manque au catalogue")
        XCTAssertEqual(game?.engine, .cumulativePoints)
        XCTAssertEqual(game?.defaultTarget, 100)
        XCTAssertEqual(game?.higherWins, false)
    }

    func testCatalogCarriesTheTwoDecemberGames() {
        let six = GameCatalog.game(id: "6quiprend")
        XCTAssertNotNil(six, "6quiprend manque au catalogue")
        XCTAssertEqual(six?.engine, .cumulativePoints)
        XCTAssertEqual(six?.defaultTarget, 66)
        XCTAssertEqual(six?.higherWins, false)
        XCTAssertEqual(six?.roundLimit, 0, "L'objectif se règle au lancement, pas le nombre de manches")

        let princesses = GameCatalog.game(id: "rebellesprincesses")
        XCTAssertNotNil(princesses, "rebellesprincesses manque au catalogue")
        XCTAssertEqual(princesses?.engine, .cumulativePoints)
        XCTAssertEqual(princesses?.roundLimit, 5)
        XCTAssertEqual(princesses?.defaultTarget, 0)
        XCTAssertEqual(princesses?.higherWins, false)

        for id in ["6quiprend", "rebellesprincesses"] {
            XCTAssertFalse(GameCatalog.game(id: id)?.rules.isEmpty ?? true, "\(id) n'a pas de règles")
        }
    }

    // MARK: Skull King — on marque un pari, pas des plis
    //
    // Mêmes cas que `tests/engine.test.mjs` côté web : si les deux moteurs
    // divergent, l'app et le site donneront deux scores pour la même partie.

    private func skRound(cards: Int = 5, bids: [Int], tricks: [Int],
                         bonuses: [SkullKingBonus]? = nil) -> SkullKingRound {
        SkullKingRound(cards: cards, bids: bids, tricks: tricks,
                       bonuses: bonuses ?? Array(repeating: SkullKingBonus(), count: bids.count))
    }

    func testSkullKingBidMadeScoresTwentyPerTrick() {
        let r = skRound(bids: [3, 1, 2], tricks: [3, 1, 2])
        XCTAssertEqual(r.deltas(players: 3), [60, 20, 40])
    }

    func testSkullKingMissedBidCostsTenPerTrickOff() {
        // Au-dessus comme en dessous : c'est l'écart qui compte, pas le sens.
        let r = skRound(bids: [3, 1, 2], tricks: [1, 3, 2])
        XCTAssertEqual(r.deltas(players: 3), [-20, -20, 40])
    }

    func testSkullKingZeroBidFollowsTheRoundNumber() {
        let tenu = skRound(cards: 5, bids: [0, 0, 0], tricks: [0, 1, 3])
        XCTAssertEqual(tenu.deltas(players: 3), [50, -50, -50],
                       "Manqué d'un pli ou de trois, la pénalité est la même")

        let premiere = skRound(cards: 1, bids: [0, 0, 0], tricks: [0, 1, 0])
        XCTAssertEqual(premiere.deltas(players: 3), [10, -10, 10])
    }

    func testSkullKingBonusesNeedTheBidMade() {
        let bonus = SkullKingBonus(fourteens: 1, blackFourteen: 1, piratesCaught: 1,
                                   mermaidsCaught: 1, kingCaught: 1)
        XCTAssertEqual(bonus.points, 10 + 20 + 30 + 20 + 40)

        let r = skRound(bids: [2, 2, 0], tricks: [2, 1, 0],
                        bonuses: [bonus, bonus, bonus])
        XCTAssertEqual(r.deltas(players: 3), [40 + 120, -10, 50 + 120],
                       "Le pari manqué perd ses primes, le pari à zéro tenu les garde")
    }

    func testSkullKingBonusIsCappedAtWhatTheDeckHolds() {
        // Trois 14 de couleur seulement, et une seule capture du Skull King.
        XCTAssertEqual(SkullKingBonus(fourteens: 9, kingCaught: 4).points, 30 + 40)
        XCTAssertEqual(SkullKingBonus(fourteens: -2).points, 0)

        var b = SkullKingBonus()
        b.bump(SkullKingBonus.kinds[0], by: -1)
        XCTAssertEqual(b.fourteens, 0, "Une prime ne descend pas sous zéro")
        for _ in 0..<9 { b.bump(SkullKingBonus.kinds[0], by: 1) }
        XCTAssertEqual(b.fourteens, 3)
    }

    func testSkullKingEndsAfterTenRounds() {
        let game = GameCatalog.game(id: "skullking")
        XCTAssertNotNil(game, "skullking manque au catalogue")
        XCTAssertEqual(game?.engine, .skullKing)
        XCTAssertEqual(game?.roundLimit, SkullKingRound.roundCount)
        XCTAssertEqual(game?.higherWins, true)
        XCTAssertEqual(game?.defaultTarget, 0,
                       "Aucun objectif de points : ce sont les manches qui arrêtent la partie")
        XCTAssertFalse(game?.rules.isEmpty ?? true)

        var s = session(gameId: "skullking", higherWins: true,
                        roundLimit: SkullKingRound.roundCount)
        for _ in 0..<9 { s.rounds.append([20, -10, 0]) }
        XCTAssertFalse(s.isFinished)
        s.rounds.append([20, -10, 0])
        XCTAssertTrue(s.isFinished)
        XCTAssertEqual(s.winnerIndex, 0)
    }

    /// Une manche détaillée se corrige en perdant son détail, comme à la belote
    /// — l'interface doit pouvoir le dire avant.
    func testSkullKingRoundIsStructured() {
        var s = session(gameId: "skullking", higherWins: true,
                        roundLimit: SkullKingRound.roundCount)
        s.skullKingRounds = [skRound(bids: [1, 0, 0], tricks: [1, 0, 0])]
        s.rounds = [[20, 50, 50]]
        XCTAssertTrue(s.hasStructuredRound(at: 0))
        XCTAssertFalse(s.hasStructuredRound(at: 1))
    }
}
