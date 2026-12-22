import SwiftUI

/// Écran de comptage de Skull King.
///
/// Ce jeu ne se compte pas aux plis ramassés : chacun annonce un pari avant de
/// jouer, et c'est le pari tenu ou manqué qui se marque. Une manche demande
/// donc trois choses par joueur — son pari, ses plis, ses primes — et l'écran
/// affiche en permanence ce que ça donne en points : personne ne devine de tête
/// qu'un pari de trois manqué d'un seul pli coûte 10 points là où il en
/// rapportait 60.
///
/// Les primes ne sont acquises qu'au pari tenu. Saisies sur un pari manqué,
/// elles restent affichées — on ne jette pas une saisie — mais elles ne
/// comptent pas, et l'écran le dit.
struct SkullKingScoringView: View {
    @EnvironmentObject var store: Store
    @Environment(\.locale) private var locale
    let sessionID: UUID

    @State private var bids: [Int] = []
    @State private var tricks: [Int] = []
    @State private var bonuses: [SkullKingBonus] = []
    /// Le joueur dont les primes sont dépliées. Une seule à la fois : cinq
    /// lignes par joueur rendraient la carte illisible.
    @State private var openBonus: Int?

    private var session: ScoreSession? { store.session(id: sessionID) }

    var body: some View {
        Group {
            if let session {
                content(session)
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "questionmark.circle").font(.largeTitle)
                    Text("Partie introuvable")
                }
                .foregroundStyle(.secondary)
            }
        }
    }

    /// Cartes distribuées à la manche en cours : une de plus à chaque manche.
    private func cards(_ session: ScoreSession) -> Int {
        max(1, min(SkullKingRound.roundCount, session.rounds.count + 1))
    }

    @ViewBuilder
    private func content(_ session: ScoreSession) -> some View {
        let _ = ensureRows(count: session.entrants.count)
        ScrollView {
            VStack(spacing: 14) {
                header(session)
                scoreboard(session)

                if session.isFinished, let w = session.winnerIndex {
                    WinnerBanner(name: session.entrants[w].name,
                                 detail: String(localized: "\(session.total(w)) pts · \(session.rounds.count) manches", locale: locale),
                                 shareText: String(localized: "🏴‍☠️ \(session.entrants[w].name) remporte \(session.gameName) avec \(session.total(w)) points ! Compté avec Scornade.", locale: locale))
                    endButtons()
                } else {
                    entryCard(session)
                }

                if !session.rounds.isEmpty {
                    history(session)
                }
            }
            .padding()
        }
        .navigationTitle(session.gameName)
        .nightBackground()
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Menu {
                    if !session.rounds.isEmpty {
                        Button {
                            store.undoLastRound(sessionID: sessionID)
                        } label: {
                            Label("Annuler la dernière manche", systemImage: "arrow.uturn.backward")
                        }
                    }
                    if session.isFinished {
                        Button {
                            store.reopen(sessionID: sessionID)
                        } label: {
                            Label("Reprendre la partie", systemImage: "play.circle")
                        }
                    } else {
                        Button {
                            store.finish(sessionID: sessionID)
                        } label: {
                            Label("Terminer la partie", systemImage: "flag.checkered")
                        }
                    }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
    }

    // MARK: En-tête

    private func header(_ session: ScoreSession) -> some View {
        let n = cards(session)
        return HStack {
            Label("Manche \(session.rounds.count + (session.isFinished ? 0 : 1)) / \(SkullKingRound.roundCount)",
                  systemImage: "arrow.triangle.2.circlepath")
            Spacer()
            Text(session.isFinished ? "Partie terminée" : "\(n) carte\(n > 1 ? "s" : "")")
                .foregroundStyle(.secondary)
        }
        .font(.subheadline)
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Color.cloud)
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    // MARK: Tableau

    private func scoreboard(_ session: ScoreSession) -> some View {
        let totals = session.entrants.indices.map { session.total($0) }
        let lead = totals.firstIndex(of: totals.max() ?? 0)
        return VStack(spacing: 8) {
            ForEach(session.entrants.indices, id: \.self) { i in
                let pair = Palette.pair(session.entrants[i].colorIndex)
                HStack(spacing: 10) {
                    Avatar(name: session.entrants[i].name,
                           colorIndex: session.entrants[i].colorIndex, size: 30)
                    Text(session.entrants[i].name).font(.subheadline).lineLimit(1)
                    if !session.rounds.isEmpty, lead == i {
                        Image(systemName: "crown.fill").font(.caption2).foregroundStyle(Color.crownGold)
                    }
                    Spacer()
                    Text("\(totals[i])").font(.jmScore(20, weight: .medium))
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(pair.bg.opacity(0.4))
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }
        }
    }

    // MARK: Saisie d'une manche

    private func entryCard(_ session: ScoreSession) -> some View {
        let n = cards(session)
        let round = buildRound(session)
        let taken = tricks.prefix(session.entrants.count).reduce(0, +)
        return VStack(alignment: .leading, spacing: 12) {
            Text("Pari annoncé, puis plis réalisés")
                .font(.caption.weight(.medium)).foregroundStyle(.secondary)

            ForEach(session.entrants.indices, id: \.self) { i in
                playerRow(session, i, round: round, cards: n)
                if i < session.entrants.count - 1 { Divider() }
            }

            HStack {
                Text("Paris : \(bids.prefix(session.entrants.count).reduce(0, +))")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text("\(taken) / \(n) pli\(n > 1 ? "s" : "")")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(taken == n ? Color.success : Color.danger)
            }

            Button { validate(session) } label: {
                Label("Valider la manche", systemImage: "checkmark").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).controlSize(.large)
            .disabled(taken > n)

            if taken > n {
                Text("Une manche de \(n) carte\(n > 1 ? "s" : "") ne distribue pas plus de \(n) pli\(n > 1 ? "s" : "").")
                    .font(.caption2).foregroundStyle(Color.danger)
            } else if taken < n {
                Text("Il manque \(n - taken) pli\(n - taken > 1 ? "s" : "") : normal seulement si le Kraken en a emporté un.")
                    .font(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(Color.cloud.opacity(0.5))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.hairline, lineWidth: 0.5))
        .clipShape(RoundedRectangle(cornerRadius: 14))
    }

    @ViewBuilder
    private func playerRow(_ session: ScoreSession, _ i: Int,
                           round: SkullKingRound, cards n: Int) -> some View {
        let delta = round.delta(i)
        let made = round.made(i)
        let bonus = value(bonuses, i, SkullKingBonus()).points
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Avatar(name: session.entrants[i].name,
                       colorIndex: session.entrants[i].colorIndex, size: 26)
                Text(session.entrants[i].name).font(.subheadline).lineLimit(1)
                Spacer()
                Text("\(delta >= 0 ? "+" : "")\(delta)")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(delta >= 0 ? Color.success : Color.danger)
            }

            HStack(spacing: 12) {
                // Un pari, comme un nombre de plis, ne sort jamais de
                // l'intervalle 0…cartes de la manche : la saisie se fait au
                // doigt, sur un écran qui défile.
                counter("Pari", value: value(bids, i, 0)) { d in
                    guard bids.indices.contains(i) else { return }
                    bids[i] = min(max(bids[i] + d, 0), n)
                }
                counter("Plis", value: value(tricks, i, 0)) { d in
                    guard tricks.indices.contains(i) else { return }
                    tricks[i] = min(max(tricks[i] + d, 0), n)
                }
            }

            HStack(spacing: 8) {
                Button {
                    openBonus = openBonus == i ? nil : i
                } label: {
                    Label(bonus > 0 ? "Primes +\(bonus)" : "Primes",
                          systemImage: openBonus == i ? "chevron.down" : "chevron.right")
                        .font(.caption)
                }
                .buttonStyle(.bordered).controlSize(.small)
                if bonus > 0, !made {
                    Text("pari manqué : primes perdues")
                        .font(.caption2).foregroundStyle(Color.danger)
                }
            }

            if openBonus == i {
                bonusRows(i)
            }
        }
        .padding(.vertical, 2)
    }

    private func bonusRows(_ i: Int) -> some View {
        VStack(spacing: 6) {
            ForEach(SkullKingBonus.kinds) { kind in
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(LocalizedStringKey(kind.label)).font(.caption).lineLimit(2)
                        Text("+\(kind.points)").font(.caption2).foregroundStyle(.secondary)
                    }
                    Spacer()
                    stepper(value: value(bonuses, i, SkullKingBonus())[keyPath: kind.path]) { d in
                        guard bonuses.indices.contains(i) else { return }
                        bonuses[i].bump(kind, by: d)
                    }
                }
            }
        }
        .padding(10)
        .background(Color.cloud.opacity(0.7))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    // MARK: Historique

    private func history(_ session: ScoreSession) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("MANCHES JOUÉES").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(Array(session.rounds.enumerated().reversed()), id: \.offset) { idx, round in
                HStack(spacing: 8) {
                    Text("M\(idx + 1)").font(.caption).foregroundStyle(.secondary)
                        .frame(width: 30, alignment: .leading)
                    Text(roundSummary(session, round, at: idx)).font(.caption).lineLimit(1)
                    Spacer()
                    Button(role: .destructive) {
                        store.deleteRound(sessionID: sessionID, at: idx)
                    } label: { Image(systemName: "trash").font(.caption) }
                    .buttonStyle(.borderless)
                }
                Divider()
            }
        }
        .padding(.top, 8)
    }

    private func endButtons() -> some View {
        VStack(spacing: 8) {
            Button { store.resetSession(sessionID: sessionID, keepSeries: false) } label: {
                Label("Rejouer (0 – 0)", systemImage: "arrow.counterclockwise").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).controlSize(.large)
            Button { store.popToRoot() } label: {
                Label("Changer de jeu", systemImage: "house").frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
        }
    }

    // MARK: Briques de saisie

    private func counter(_ label: LocalizedStringKey, value v: Int,
                         change: @escaping (Int) -> Void) -> some View {
        HStack(spacing: 6) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            stepper(value: v, change: change)
        }
    }

    private func stepper(value v: Int, change: @escaping (Int) -> Void) -> some View {
        HStack(spacing: 4) {
            Button { change(-1) } label: {
                Image(systemName: "minus").font(.caption2).frame(width: 22, height: 22)
            }
            .buttonStyle(.bordered).controlSize(.small)
            Text("\(v)").font(.subheadline.weight(.medium).monospacedDigit())
                .frame(minWidth: 18)
            Button { change(1) } label: {
                Image(systemName: "plus").font(.caption2).frame(width: 22, height: 22)
            }
            .buttonStyle(.bordered).controlSize(.small)
        }
    }

    // MARK: Helpers

    /// « Jim 2/2 +40 » : le pari, les plis, et ce que ça a donné.
    private func roundSummary(_ session: ScoreSession, _ round: [Int], at index: Int) -> String {
        let detail = session.skullKingRounds
        let sk = detail?.indices.contains(index) == true ? detail?[index] : nil
        return session.entrants.indices.map { i in
            let points = round.indices.contains(i) ? round[i] : 0
            let sign = points >= 0 ? "+" : ""
            guard let sk, sk.bids.indices.contains(i), sk.tricks.indices.contains(i) else {
                return "\(session.entrants[i].name.prefix(3)) \(sign)\(points)"
            }
            return "\(session.entrants[i].name.prefix(3)) \(sk.bids[i])/\(sk.tricks[i]) \(sign)\(points)"
        }.joined(separator: "  ")
    }

    private func value<T>(_ array: [T], _ i: Int, _ fallback: T) -> T {
        array.indices.contains(i) ? array[i] : fallback
    }

    private func ensureRows(count: Int) {
        if bids.count != count || tricks.count != count || bonuses.count != count {
            DispatchQueue.main.async {
                if bids.count != count { bids = Array(repeating: 0, count: count) }
                if tricks.count != count { tricks = Array(repeating: 0, count: count) }
                if bonuses.count != count { bonuses = Array(repeating: SkullKingBonus(), count: count) }
            }
        }
    }

    private func buildRound(_ session: ScoreSession) -> SkullKingRound {
        let n = session.entrants.count
        return SkullKingRound(
            cards: cards(session),
            bids: (0..<n).map { value(bids, $0, 0) },
            tricks: (0..<n).map { value(tricks, $0, 0) },
            bonuses: (0..<n).map { value(bonuses, $0, SkullKingBonus()) }
        )
    }

    private func validate(_ session: ScoreSession) {
        let round = buildRound(session)
        guard round.tricks.reduce(0, +) <= round.cards else { return }
        store.addSkullKingRound(sessionID: sessionID, round: round)
        let n = session.entrants.count
        bids = Array(repeating: 0, count: n)
        tricks = Array(repeating: 0, count: n)
        bonuses = Array(repeating: SkullKingBonus(), count: n)
        openBonus = nil
    }
}
