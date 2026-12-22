#!/usr/bin/env python3
"""Dit où en est l'app sur App Store Connect, sans rien y changer.

Pourquoi : savoir si la version précédente est encore à l'examen ou déjà en
vente décide de la suivante — on ne crée pas une version par-dessus une
soumission en cours. La page web le dit, mais elle demande un navigateur
connecté ; ce script le demande à l'API, depuis n'importe où.

Lecture seule : aucun POST, aucun PATCH. Il ne crée rien et ne soumet rien.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request

import jwt

BASE = "https://api.appstoreconnect.apple.com/v1"
APP_ID = "6802812197"


def jeton() -> str:
    maintenant = int(time.time())
    return jwt.encode(
        {
            "iss": os.environ["ASC_API_ISSUER_ID"],
            "iat": maintenant,
            "exp": maintenant + 15 * 60,
            "aud": "appstoreconnect-v1",
        },
        os.environ["ASC_API_KEY_P8"],
        algorithm="ES256",
        headers={"kid": os.environ["ASC_API_KEY_ID"], "typ": "JWT"},
    )


JETON = jeton()


def lire(chemin: str):
    url = chemin if chemin.startswith("http") else f"{BASE}{chemin}"
    requete = urllib.request.Request(url, method="GET")
    requete.add_header("Authorization", f"Bearer {JETON}")
    try:
        with urllib.request.urlopen(requete) as reponse:
            brut = reponse.read()
            return json.loads(brut) if brut else {}
    except urllib.error.HTTPError as erreur:
        print(f"GET {url} → HTTP {erreur.code}", file=sys.stderr)
        print(erreur.read().decode("utf-8", "replace"), file=sys.stderr)
        raise SystemExit(1)


def main() -> None:
    app = lire(f"/apps/{APP_ID}")["data"]["attributes"]
    print(f"App : {app.get('name')} ({app.get('bundleId')})\n")

    print("Versions, de la plus récente à la plus ancienne :")
    versions = lire(f"/apps/{APP_ID}/appStoreVersions?limit=8")
    for v in versions["data"]:
        a = v["attributes"]
        print(f"  {a['versionString']:10s} {a['appStoreState']:28s} "
              f"créée le {a.get('createdDate', '?')[:10]}  (id {v['id']})")

    print("\nBuilds téléversés :")
    builds = lire(f"/builds?filter[app]={APP_ID}&limit=8"
                  "&sort=-uploadedDate")
    for b in builds["data"]:
        a = b["attributes"]
        print(f"  build {a['version']:4s} {a.get('processingState', '?'):12s} "
              f"expire {'oui' if a.get('expired') else 'non'}  "
              f"téléversé le {a.get('uploadedDate', '?')[:10]}")

    # L'état qui décide de la suite : une version non encore « Prête pour la
    # distribution » occupe la place, et la suivante ne se crée pas.
    # « READY_FOR_SALE » est le nom que l'API donne encore à une version en
    # vente, là où le site dit « Prête pour la distribution ». L'oublier fait
    # passer les trois versions publiées de l'app pour des versions ouvertes.
    PUBLIEES = (
        "READY_FOR_SALE", "READY_FOR_DISTRIBUTION",
        "REPLACED_WITH_NEW_VERSION", "REMOVED_FROM_SALE",
        "DEVELOPER_REMOVED_FROM_SALE", "REJECTED",
        "DEVELOPER_REJECTED", "INVALID_BINARY",
    )
    en_cours = [v["attributes"]["versionString"] for v in versions["data"]
                if v["attributes"]["appStoreState"] not in PUBLIEES]
    print()
    if en_cours:
        print(f"Version(s) encore ouverte(s) : {', '.join(en_cours)}. "
              "Une nouvelle version ne se crée pas tant que celle-ci occupe "
              "la place : complète-la, ou attends sa publication.")
    else:
        print("Aucune version ouverte : une nouvelle version peut être créée.")


if __name__ == "__main__":
    main()
