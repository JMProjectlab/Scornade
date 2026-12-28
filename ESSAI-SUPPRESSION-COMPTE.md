# Essai de la suppression de compte

À faire sur un **vrai iPhone**, avant toute publication qui touche à ce
parcours.

Le contrôle par PR compile le Swift, il ne l'exécute pas. Or trois choses ne se
voient qu'à l'exécution, et ce sont exactement les trois qui peuvent casser
ici :

- la feuille de reconnexion **s'ouvre** ;
- elle **rappelle** l'application quand on en sort ;
- la suppression **va jusqu'au bout**, serveur compris.

Une feuille qui ne s'ouvre jamais compile parfaitement. Une attente qui ne
finit pas aussi.

---

## L'avertissement, avant tout le reste

**N'essaie jamais avec le compte dont tu te sers.** Cet essai efface ses
joueurs, ses parties et le compte lui-même, sur l'appareil **et sur le
serveur**, sans retour possible.

Fabrique un compte jetable, donne-lui deux joueurs et une partie, et travaille
sur celui-là. Pour le cas Apple, un second identifiant Apple évite d'engager le
tien ; à défaut, sache que « Se connecter avec Apple » crée un compte Firebase
distinct — c'est lui qui part, ton identifiant Apple n'est pas touché, mais
tout ce que Scornade range sous lui l'est.

## Ce qu'il faut sous la main

- L'app lancée depuis Xcode sur l'iPhone, ou une version TestFlight.
  `GoogleService-Info.plist` ne vit que sur le Mac, il est hors du dépôt.
- Un compte Google jetable.
- La console Firebase ouverte sur le projet `scorenade-d6ced`, aux deux
  endroits qui font foi : **Authentication** et **Firestore**.

---

## Les sept cas

Le repère de temps qui revient partout : **quatre minutes**. C'est la marge que
`Store.recentLoginWindow` laisse avant de juger une connexion trop ancienne.
En dessous, aucune feuille ne doit s'ouvrir ; au-dessus, elle doit s'ouvrir
seule.

### 1. Sans compte

« Continuer sans compte », deux joueurs, puis onglet **Compte** → « Supprimer
mes données ».

**Attendu** : effacement immédiat, aucune feuille, aucun réseau. L'app revient
à l'écran d'entrée.

### 2. Compte, connexion récente

Se connecter, ajouter un joueur **dans la foulée**, supprimer sans attendre.

**Attendu** : **aucune feuille de reconnexion.** Tout disparaît, et la ligne du
compte disparaît de *Authentication*.

### 3. Compte Google, connexion ancienne — **le cas principal**

Se connecter, quitter l'app pour de bon, **attendre plus de quatre minutes**,
rouvrir, supprimer.

**Attendu** : la feuille Google **s'ouvre d'elle-même**. On va au bout. Tout
disparaît, le compte aussi.

C'est le cas qui était cassé : avant, la suppression échouait ici en silence et
l'app affichait un écran vide en laissant le compte en place.

### 4. Compte Apple, connexion ancienne

Même chose avec « Se connecter avec Apple ». La feuille Apple doit s'ouvrir —
Face ID ou mot de passe.

C'est le chemin le plus neuf : il passe par un `ASAuthorizationController`
conduit à la main, là où la connexion ordinaire se contente d'un bouton
système.

### 5. Refermer la feuille — **l'essai d'honnêteté**

Reprendre le cas 3 ou 4, et **refermer la feuille** sans aller au bout.

**Attendu** : l'alerte « Rien n'a été effacé : la reconnexion n'a pas été menée
à son terme. » — et les joueurs **sont toujours là**. Vérifier aussi dans
Firestore que les documents n'ont pas bougé.

Si quelque chose a disparu ici, le message ment, et c'est tout l'objet des
corrections de décembre qui tombe.

### 6. Se tromper de compte

Reprendre le cas 3, et choisir **un autre compte Google** dans la feuille.

**Attendu** : « Ce n'est pas le compte ouvert dans l'application. Recommencez
en choisissant le même compte. » Rien n'est effacé.

### 7. Hors ligne, avec un compte

Mode avion, puis supprimer.

**Attendu, et c'est une limite connue** : le bouton reste en attente, sans
message. `batch.commit()` de Firestore n'attend pas le réseau, il attend
l'accusé du serveur, et ne rend pas la main tant qu'il ne l'a pas. Ce n'est pas
une régression — c'était déjà le cas avant, mais en silence. À constater, pas à
réparer dans la foulée.

---

## Vérifier côté serveur, pas seulement à l'écran

L'app peut dire vrai et le serveur garder des traces. Les deux se regardent.

| Où | Quoi |
|---|---|
| **Authentication** | La ligne du compte disparaît aux cas 2, 3 et 4. Elle **reste** aux cas 5 et 6. L'identifiant du compte (*User UID*) se lit dans cette même liste. |
| **Firestore** | `users/{uid}` : les sous-collections `players` et `sessions` doivent être vides. Un document qui traîne est un défaut. |

---

## Deux pannes se ressemblent, et n'ont pas la même cause

Si la suppression reste en plan, tout se joue sur une distinction que l'écran
ne donne pas tout seul : **la feuille ne s'est pas ouverte**, ou **elle s'est
ouverte et n'a jamais rappelé l'application**. Deux causes différentes, deux
corrections différentes.

Trois gestes suffisent à les séparer.

**1. Fais défiler l'écran.** C'est le signe décisif.

- L'interface répond → le fil principal va bien. L'attente vient de la
  continuation, qui n'a pas été reprise : le rappel n'est jamais arrivé.
- Rien ne répond, l'app est figée → c'est le fil principal qui est bloqué.
  Autre défaut, autre endroit.

**2. Compte jusqu'à cinq après avoir confirmé.** Si rien n'est apparu —
ni feuille, ni Face ID, ni alerte — la feuille n'a pas été demandée, ou le
système a refusé de la présenter.

**3. Regarde la console Xcode.** C'est pour cela qu'on lance depuis Xcode
plutôt que par TestFlight : c'est le seul endroit où l'erreur se lit. Une
erreur `AuthenticationServices` y apparaît quand le système refuse la demande.

Si une **alerte** s'affiche, ce n'est aucune des deux : ce n'est pas une panne,
c'est un cas prévu. Lis-la, elle nomme lequel.

### Le tableau des quatre issues

| Ce que tu observes | Ce que c'est |
|---|---|
| Rien en cinq secondes, le bouton tourne, **l'écran répond** | La feuille n'a jamais été présentée. Voir `keyWindow()` et la console. |
| Rien, et **l'écran ne répond plus** | Le fil principal est bloqué. |
| La feuille s'ouvre, tu vas au bout, elle se referme, **le bouton tourne toujours** | Le rappel n'est pas arrivé : continuation jamais reprise, délégué libéré trop tôt. |
| La feuille s'ouvre et se referme **aussitôt, toute seule** | Le système a refusé la demande. L'erreur est dans la console. |

---

## Si un cas échoue, par où commencer

| Ce qu'on voit | Où regarder |
|---|---|
| La feuille ne s'ouvre jamais, le bouton reste en attente sans fin | `keyWindow()` n'a rien trouvé, ou le délégué a été libéré avant le rappel — la continuation n'est alors jamais reprise. |
| La feuille s'ouvre et l'app se fige | Isolation : quelque chose touche à l'interface hors du fil principal. |
| « Supprimé » à l'écran, mais le compte est encore dans la console | Le chemin `accountOnly` n'a pas été pris, ou son message a été perdu. |
| Un message parle d'effacement alors que les données sont là, ou l'inverse | C'est le défaut même que ce parcours corrige. À traiter en priorité. |

---

## Ce que cet essai ne couvre pas, et qui reste à trancher

**Le jeton « Se connecter avec Apple » n'est pas révoqué.**

Apple l'écrit, dans son annonce du 24 mai 2022 sur l'obligation de suppression
de compte :

> If your app offers Sign in with Apple, you'll need to use the Sign in with
> Apple REST API to revoke user tokens when deleting an account.

Scornade supprime le compte Firebase, mais n'appelle rien de tel.

**Ce n'est pas une nouveauté de cette version, et c'est important pour juger
l'urgence.** « Se connecter avec Apple » est présent depuis au moins le commit
`8118c4c` du 22/12 — code et autorisation `com.apple.developer.applesignin`,
identiques à aujourd'hui. La version en vente est donc passée par l'examen
d'Apple avec cette connexion et sans révocation du jeton. Il y a un précédent
d'acceptation : la dette est réelle, elle n'a pas bloqué jusqu'ici. Apple ne
relève pas tout à chaque passage, ce qui ne garantit rien pour le prochain.

Le SDK Firebase 12.17.0 expose pourtant ce qu'il faut :

```swift
open func revokeToken(withAuthorizationCode authorizationCode: String) async throws
```

Le code d'autorisation se capte à la connexion, pas au moment de la
suppression : le brancher demande donc de le conserver, ce qui touche
`LoginView` autant que `Store`. **C'est un autre sujet, et une autre PR.** Il
est noté ici pour qu'il ne se perde pas — pas pour être traité pendant l'essai.

Reste aussi hors de portée : le même parcours **sur le site**, où la
reconnexion passe par une fenêtre surgissante et non par une feuille système.
Les navigateurs qui bloquent les fenêtres surgissantes méritent leur propre
passage.
