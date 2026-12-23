import SwiftUI

/// La barre d'onglets du bas : chaque écran principal y a sa place, au pouce,
/// au lieu de petites icônes en haut de l'accueil. L'accueil garde sa propre
/// pile de navigation (`store.path`), les autres onglets ont la leur, pour que
/// changer d'onglet ne perde pas où l'on en était.
struct RootTabView: View {
    var body: some View {
        TabView {
            HomeView()
                .tabItem { Label("Parties", systemImage: "house.fill") }

            NavigationStack { PlayersView() }
                .tabItem { Label("Joueurs", systemImage: "person.2.fill") }

            NavigationStack { StatsView() }
                .tabItem { Label("Stats", systemImage: "chart.bar.fill") }

            // L'historique porte sa propre pile : il mène aux écrans de comptage.
            HistoryView()
                .tabItem { Label("Historique", systemImage: "clock.arrow.circlepath") }

            NavigationStack { AccountView() }
                .tabItem { Label("Compte", systemImage: "person.crop.circle") }
        }
    }
}

struct HomeView: View {
    @EnvironmentObject var store: Store
    @State private var filter = "all"
    @State private var query = ""

    /// Une recherche porte sur tout le catalogue, quelle que soit la catégorie
    /// choisie : on cherche un jeu par son nom, pas dans un rayon. Casse et
    /// accents sont ignorés (« molkky » trouve « Mölkky »).
    private var games: [Game] {
        let q = query.trimmingCharacters(in: .whitespaces)
        if !q.isEmpty { return GameCatalog.all.filter { $0.name.localizedStandardContains(q) } }
        return filter == "all" ? GameCatalog.all : GameCatalog.all.filter { $0.category == filter }
    }
    private let columns = [GridItem(.adaptive(minimum: 150), spacing: 12)]

    var body: some View {
        NavigationStack(path: $store.path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let active = store.activeSession {
                        Button { store.path.append(active.id) } label: {
                            ActiveSessionCard(session: active)
                        }
                        .buttonStyle(.plain)
                    }

                    // Pendant une recherche, les catégories n'ont plus d'effet : on
                    // les masque plutôt que d'afficher un filtre ignoré.
                    if query.isEmpty {
                        ScrollView(.horizontal) {
                            HStack(spacing: 8) {
                                ForEach(GameCatalog.categories, id: \.key) { cat in
                                    FilterPill(label: cat.label, selected: filter == cat.key) {
                                        filter = cat.key
                                    }
                                }
                            }
                        }
                        .scrollIndicators(.hidden)
                    }

                    if games.isEmpty {
                        Text("Aucun jeu ne correspond à « \(query) ».")
                            .font(.subheadline).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity).padding(.top, 24)
                    }

                    LazyVGrid(columns: columns, spacing: 12) {
                        ForEach(games) { game in
                            NavigationLink(value: game) { GameCard(game: game) }
                                .buttonStyle(.plain)
                        }
                    }
                }
                .padding()
            }
            .navigationTitle("Scornade")
            .searchable(text: $query, prompt: "Rechercher un jeu")
            .nightBackground()
            .navigationDestination(for: Game.self) { game in
                NewGameView(game: game) { newID in store.path.append(newID) }
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(for: UUID.self) { id in
                ScoringDestination(sessionID: id)
            }
        }
    }
}

struct ActiveSessionCard: View {
    let session: ScoreSession
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("EN COURS").font(.caption2.weight(.semibold)).foregroundStyle(Color.brand)
                Spacer()
                Text("Manche \(session.rounds.count)").font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                GameGlyph(gameId: session.gameId, size: 17, tint: .brand)
                Text(session.gameName).font(.headline)
            }
            Text(session.entrants.indices.map { "\(session.entrants[$0].name) \(session.total($0))" }
                .joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.brandLight)
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color.brand, lineWidth: 2))
        .clipShape(RoundedRectangle(cornerRadius: 14))
    }
}

struct GameCard: View {
    let game: Game
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            GameGlyph(gameId: game.id, size: 24)
            Text(game.name).font(.subheadline.weight(.medium))
            Text(game.isTeamGame ? "Équipe" : "Individuel")
                .font(.caption2).foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.cloud)
        .clipShape(RoundedRectangle(cornerRadius: 14))
    }
}

struct FilterPill: View {
    let label: String
    let selected: Bool
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Text(LocalizedStringKey(label)).font(.subheadline)
                .padding(.horizontal, 14).padding(.vertical, 7)
                .background(selected ? Color.brandLight : Color.cloud)
                .foregroundStyle(selected ? Color.brandDark : Color.secondary)
                .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

/// L'écran de comptage d'une partie : chaque jeu a le sien, et c'est ici qu'on
/// choisit lequel. Vue à part parce que deux piles de navigation y mènent —
/// l'accueil et l'historique —, chacune dans son onglet.
struct ScoringDestination: View {
    @EnvironmentObject var store: Store
    let sessionID: UUID

    var body: some View {
        Group {
            if let s = store.session(id: sessionID), s.gameId == "coinche" {
                CoincheScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID),
                      let g = GameCatalog.game(id: s.gameId),
                      g.engine == .contractPoints, g.isTeamGame {
                BeloteScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "tarot" {
                TarotScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "papayoo" {
                PayooScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "yams" {
                YamsScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "flechettes" {
                FlechettesScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "421" {
                Game421ScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "molkky" {
                MolkkyScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "phase10" {
                Phase10ScoringView(sessionID: sessionID)
            } else if let s = store.session(id: sessionID), s.gameId == "skullking" {
                SkullKingScoringView(sessionID: sessionID)
            } else {
                ScoringView(sessionID: sessionID)
            }
        }
        // Une partie prend tout l'écran : la barre d'onglets, sous le clavier et
        // les boutons de validation, n'y serait que de l'encombrement.
        .toolbar(.hidden, for: .tabBar)
    }
}
