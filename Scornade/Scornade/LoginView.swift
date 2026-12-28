import SwiftUI
import AuthenticationServices
import CryptoKit
import FirebaseAuth
import FirebaseCore
import GoogleSignIn

struct LoginView: View {
    @EnvironmentObject var store: Store
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss
    @State private var authError: String?
    @State private var currentNonce: String?
    @State private var isWorking = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer()

            VStack(spacing: 12) {
                // L'icône de l'app, posée dans la lueur braise qui l'éclaire.
                Image("LogoScornade")
                    .resizable()
                    .frame(width: 96, height: 96)
                    .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .shadow(color: Color(hex: "FF5A1F").opacity(0.55), radius: 28)
                Text("Scornade").font(.jmDisplay).jmTightTracking(34)
                Text("Comptez. Gagnez. Recommencez.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }

            Spacer()

            VStack(spacing: 12) {
                SignInWithAppleButton(.continue) { request in
                    request.requestedScopes = [.fullName, .email]
                    // Firebase exige un nonce haché : il lie le jeton d'identité
                    // renvoyé par Apple à cette demande précise, ce qui empêche
                    // qu'un jeton intercepté serve à se connecter ailleurs.
                    let nonce = AppleNonce.random()
                    currentNonce = nonce
                    request.nonce = AppleNonce.sha256(nonce)
                } onCompletion: { result in
                    handleApple(result)
                }
                .signInWithAppleButtonStyle(.white)
                .frame(height: 50)
                .clipShape(RoundedRectangle(cornerRadius: 12))

                HStack(spacing: 8) {
                    Rectangle().fill(Color.hairline).frame(height: 0.5)
                    Text("ou").font(.caption).foregroundStyle(.secondary)
                    Rectangle().fill(Color.hairline).frame(height: 0.5)
                }
                .padding(.vertical, 2)

                Button(action: signInWithGoogle) {
                    HStack(spacing: 10) {
                        Image(systemName: "g.circle")
                        Text("Se connecter avec Google").fontWeight(.medium)
                    }
                    .frame(maxWidth: .infinity).frame(height: 50)
                    .foregroundStyle(Color.ink)
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .disabled(isWorking)

                Button("Continuer sans compte") {
                    store.continueAsGuest()
                    dismiss()
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Color.ink)
                .frame(maxWidth: .infinity).frame(height: 44)
                .padding(.top, 4)

                Text("Un compte permet de retrouver vos parties sur vos autres appareils. Sans compte, tout reste sur cet appareil.")
                    .font(.caption2).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center).padding(.top, 4)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .background(
            ZStack {
                Color.night
                RadialGradient(colors: [Color(hex: "FF5A1F").opacity(0.35), .clear],
                               center: UnitPoint(x: 0.5, y: 0.32), startRadius: 0, endRadius: 320)
            }
            .ignoresSafeArea()
        )
        .alert("Connexion impossible", isPresented: .constant(authError != nil)) {
            Button("OK") { authError = nil }
        } message: {
            Text(authError ?? "")
        }
        // Quand la vue est présentée depuis l'onglet Joueurs pour rattacher un
        // compte à une session locale, elle se referme d'elle-même une fois la
        // connexion faite. À la racine de l'app, `dismiss()` ne fait rien.
        .onChange(of: store.currentUser) { _, user in
            if let user, !user.isGuest { dismiss() }
        }
    }

    // MARK: Google

    private func signInWithGoogle() {
        guard FirebaseSupport.isAvailable,
              let clientID = FirebaseApp.app()?.options.clientID else {
            authError = String(localized: "La connexion Google n'est pas configurée sur cette version.",
                               locale: locale)
            return
        }
        guard let presenter = topViewController() else { return }

        isWorking = true
        GIDSignIn.sharedInstance.configuration = GIDConfiguration(clientID: clientID)
        GIDSignIn.sharedInstance.signIn(withPresenting: presenter) { result, error in
            if let error {
                isWorking = false
                // Fermer la feuille Google n'est pas une erreur à signaler.
                if (error as NSError).code == GIDSignInError.canceled.rawValue { return }
                authError = error.localizedDescription
                return
            }
            guard let googleUser = result?.user,
                  let idToken = googleUser.idToken?.tokenString else {
                isWorking = false
                authError = String(localized: "Réponse Google incomplète.", locale: locale)
                return
            }
            let credential = GoogleAuthProvider.credential(
                withIDToken: idToken,
                accessToken: googleUser.accessToken.tokenString
            )
            Auth.auth().signIn(with: credential) { authResult, error in
                isWorking = false
                if let error {
                    authError = error.localizedDescription
                    return
                }
                let profile = googleUser.profile
                let uid = authResult?.user.uid ?? UUID().uuidString
                let name = profile?.name ?? "Joueur Google"
                let email = profile?.email
                // Le rappel de Firebase n'est pas garanti sur le fil principal ;
                // le Store, lui, vit sur le MainActor.
                Task { @MainActor in
                    store.signIn(id: uid, name: name, email: email, mode: .google)
                }
            }
        }
    }

    // MARK: Apple

    private func handleApple(_ result: Result<ASAuthorization, Error>) {
        switch result {
        case .success(let auth):
            guard let cred = auth.credential as? ASAuthorizationAppleIDCredential else {
                authError = String(localized: "Identifiants Apple non reconnus.", locale: locale)
                return
            }
            // Apple ne transmet le nom qu'à la toute première connexion : on le
            // capte ici, sinon on retombera sur le libellé générique.
            let name = [cred.fullName?.givenName, cred.fullName?.familyName]
                .compactMap { $0 }.joined(separator: " ")
            let displayName = name.isEmpty ? "Joueur Apple" : name

            // Le compte est désormais obligatoire : sans Firebase derrière, ouvrir
            // une session purement locale donnerait un compte qui ne synchronise
            // rien. Mieux vaut le dire que le simuler.
            guard FirebaseSupport.isAvailable,
                  let nonce = currentNonce,
                  let tokenData = cred.identityToken,
                  let token = String(data: tokenData, encoding: .utf8) else {
                currentNonce = nil
                authError = String(localized: "La connexion n'est pas configurée sur cette version.",
                                   locale: locale)
                return
            }

            let credential = OAuthProvider.appleCredential(withIDToken: token,
                                                           rawNonce: nonce,
                                                           fullName: cred.fullName)
            Auth.auth().signIn(with: credential) { authResult, error in
                currentNonce = nil
                if let error {
                    authError = error.localizedDescription
                    return
                }
                let uid = authResult?.user.uid ?? cred.user
                let email = cred.email ?? authResult?.user.email
                // Le rappel de Firebase n'est pas garanti sur le fil principal ;
                // le Store, lui, vit sur le MainActor.
                Task { @MainActor in
                    store.signIn(id: uid, name: displayName, email: email, mode: .apple)
                }
            }
        case .failure(let error):
            currentNonce = nil
            // L'utilisateur qui referme la feuille Apple n'a pas besoin d'alerte.
            if (error as? ASAuthorizationError)?.code == .canceled { return }
            authError = error.localizedDescription
        }
    }
}

/// Nonce à usage unique pour « Se connecter avec Apple » via Firebase.
enum AppleNonce {
    static func random(length: Int = 32) -> String {
        let charset = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVXYZabcdefghijklmnopqrstuvwxyz-._")
        var result = ""
        var remaining = length
        while remaining > 0 {
            var byte: UInt8 = 0
            guard SecRandomCopyBytes(kSecRandomDefault, 1, &byte) == errSecSuccess else { continue }
            if byte < charset.count {
                result.append(charset[Int(byte)])
                remaining -= 1
            }
        }
        return result
    }

    static func sha256(_ input: String) -> String {
        SHA256.hash(data: Data(input.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }
}

/// La fenêtre depuis laquelle présenter une feuille système.
///
/// La scène au premier plan d'abord ; à défaut n'importe quelle scène de
/// fenêtres, parce qu'un iPad peut n'en avoir aucune « active » tout en
/// affichant l'app. Nil veut dire qu'il n'y a rien à l'écran : c'est un cas à
/// signaler, pas à contourner.
private func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.first { $0.activationState == .foregroundActive }?.keyWindow
        ?? scenes.compactMap(\.keyWindow).first
}

/// Contrôleur à partir duquel présenter une feuille de connexion.
private func topViewController() -> UIViewController? {
    var top = keyWindow()?.rootViewController
    while let presented = top?.presentedViewController { top = presented }
    return top
}

// MARK: Reconnexion

/// Refait la connexion du compte ouvert, sans le déconnecter ni rien changer à
/// ses données.
///
/// Firebase n'efface un compte que si la connexion est récente — quelques
/// minutes. Une session restaurée au lancement ne l'est jamais : sans cette
/// reprise, la suppression de compte échouait pour presque tout le monde.
///
/// On ne passe pas par `LoginView` : s'y connecter ouvre une session, avec son
/// chargement d'espace et sa proposition d'import. Ici il s'agit seulement de
/// prouver à Firebase que c'est la même personne, sur le même compte.
@MainActor
enum Reauthentication {
    enum Failure: Error {
        /// La feuille a été refermée sans aller au bout. Ce n'est pas une
        /// panne, et ça ne se dit pas comme une panne.
        case cancelled
        /// Aucun fournisseur utilisable sur cette version.
        case unavailable
    }

    /// Redemande ses identifiants à l'utilisateur, avec le fournisseur de son
    /// compte, puis remet la connexion à neuf côté Firebase.
    static func refresh(_ user: User) async throws {
        // Le fournisseur tel que Firebase le connaît. Même choix que côté site,
        // où il se lit dans `providerData[0].providerId`.
        let credential = user.providerData.first?.providerID == "apple.com"
            ? try await appleCredential()
            : try await googleCredential()
        try await user.reauthenticate(with: credential)
    }

    private static func appleCredential() async throws -> AuthCredential {
        // La fenêtre est résolue avant d'ouvrir quoi que ce soit. Présenter
        // dans une fenêtre détachée, faute de mieux, n'affiche rien et
        // n'avertit personne : mieux vaut refuser et le dire.
        guard let anchor = keyWindow() else { throw Failure.unavailable }
        let nonce = AppleNonce.random()
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = [.fullName, .email]
        // Firebase reçoit le nonce haché par Apple et le compare au nonce en
        // clair : un jeton intercepté ne sert donc pas ailleurs.
        request.nonce = AppleNonce.sha256(nonce)

        let authorization = try await AppleReauthDelegate(anchor: anchor).run(request)
        guard let cred = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = cred.identityToken,
              let token = String(data: tokenData, encoding: .utf8) else {
            throw Failure.unavailable
        }
        return OAuthProvider.appleCredential(withIDToken: token,
                                             rawNonce: nonce,
                                             fullName: cred.fullName)
    }

    private static func googleCredential() async throws -> AuthCredential {
        guard FirebaseSupport.isAvailable,
              let clientID = FirebaseApp.app()?.options.clientID,
              let presenter = topViewController() else {
            throw Failure.unavailable
        }
        GIDSignIn.sharedInstance.configuration = GIDConfiguration(clientID: clientID)
        let result: GIDSignInResult = try await withCheckedThrowingContinuation { continuation in
            GIDSignIn.sharedInstance.signIn(withPresenting: presenter) { result, error in
                if let error {
                    let failure: Error = (error as NSError).code == GIDSignInError.canceled.rawValue
                        ? Failure.cancelled
                        : error
                    continuation.resume(throwing: failure)
                } else if let result {
                    continuation.resume(returning: result)
                } else {
                    continuation.resume(throwing: Failure.unavailable)
                }
            }
        }
        guard let idToken = result.user.idToken?.tokenString else { throw Failure.unavailable }
        return GoogleAuthProvider.credential(withIDToken: idToken,
                                             accessToken: result.user.accessToken.tokenString)
    }
}

/// Le contrôleur Apple ne retient ni son délégué ni lui-même : sans la
/// référence que cet objet garde sur soi, les deux disparaissent dès la fin de
/// `performRequests()`, la feuille ne rappelle personne, et l'attente ne finit
/// jamais. C'est aussi pourquoi `LoginView` peut se contenter de
/// `SignInWithAppleButton`, qui tient ce cycle de vie à notre place — mais ce
/// bouton est une vue, et on a besoin ici d'un appel.
private final class AppleReauthDelegate: NSObject,
                                         ASAuthorizationControllerDelegate,
                                         ASAuthorizationControllerPresentationContextProviding {
    private var continuation: CheckedContinuation<ASAuthorization, Error>?
    private var retained: AppleReauthDelegate?
    private var controller: ASAuthorizationController?
    private let anchor: ASPresentationAnchor

    init(anchor: ASPresentationAnchor) {
        self.anchor = anchor
        super.init()
    }

    /// `@MainActor` n'est pas décoratif : une méthode `async` non isolée
    /// n'hérite pas de l'acteur de son appelant, elle part sur l'exécuteur
    /// générique. Sans cette annotation, `performRequests()` — qui présente une
    /// interface — serait appelé depuis un fil d'arrière-plan. Ça compile sans
    /// un mot, et ça ne se voit qu'à l'exécution.
    @MainActor
    func run(_ request: ASAuthorizationAppleIDRequest) async throws -> ASAuthorization {
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            self.retained = self
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            self.controller = controller
            controller.performRequests()
        }
    }

    /// Une continuation se reprend une fois et une seule : tout passe par ici.
    private func finish(_ result: Result<ASAuthorization, Error>) {
        continuation?.resume(with: result)
        continuation = nil
        controller = nil
        retained = nil
    }

    func authorizationController(controller: ASAuthorizationController,
                                 didCompleteWithAuthorization authorization: ASAuthorization) {
        finish(.success(authorization))
    }

    func authorizationController(controller: ASAuthorizationController,
                                 didCompleteWithError error: Error) {
        let failure: Error = (error as? ASAuthorizationError)?.code == .canceled
            ? Reauthentication.Failure.cancelled
            : error
        finish(.failure(failure))
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        anchor
    }
}
