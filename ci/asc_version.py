#!/usr/bin/env python3
"""Crée une version App Store par l'API, sans passer par la page web.

Pourquoi : la page web refuse de créer une version tant que le contrat
applications payantes n'est pas re-signé, alors que l'app est gratuite et
sans achat intégré. On regarde si l'API applique le même verrou.

Ne soumet rien à l'examen : crée la version, y rattache le build, écrit les
nouveautés. La soumission reste un geste séparé.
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
VERSION = os.environ["VERSION"]
BUILD = os.environ["BUILD"]
LOCALE = os.environ.get("LOCALE", "fr-FR")
WHATS_NEW = os.environ["WHATS_NEW"]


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


def appel(methode: str, chemin: str, corps=None):
    url = chemin if chemin.startswith("http") else f"{BASE}{chemin}"
    donnees = json.dumps(corps).encode() if corps is not None else None
    requete = urllib.request.Request(url, data=donnees, method=methode)
    requete.add_header("Authorization", f"Bearer {JETON}")
    if donnees:
        requete.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(requete) as reponse:
            brut = reponse.read()
            return json.loads(brut) if brut else {}
    except urllib.error.HTTPError as erreur:
        detail = erreur.read().decode()
        print(f"\n{methode} {url} → HTTP {erreur.code}", file=sys.stderr)
        print(detail, file=sys.stderr)
        # C'est la réponse qu'on cherche : le verrou du contrat, côté serveur.
        if erreur.code in (403, 409):
            for item in json.loads(detail).get("errors", []):
                print(f"\n>>> {item.get('title')} : {item.get('detail')}",
                      file=sys.stderr)
        raise SystemExit(1)


def main() -> None:
    versions = appel("GET", f"/apps/{APP_ID}/appStoreVersions?limit=5")
    print("Versions existantes :")
    for v in versions["data"]:
        a = v["attributes"]
        print(f"  {a['versionString']:10s} {a['appStoreState']}  (id {v['id']})")

    existante = next(
        (v for v in versions["data"]
         if v["attributes"]["versionString"] == VERSION),
        None,
    )

    if existante:
        version_id = existante["id"]
        print(f"\nLa version {VERSION} existe déjà (id {version_id}).")
    else:
        print(f"\nCréation de la version {VERSION}…")
        cree = appel("POST", "/appStoreVersions", {
            "data": {
                "type": "appStoreVersions",
                "attributes": {"platform": "IOS", "versionString": VERSION},
                "relationships": {
                    "app": {"data": {"type": "apps", "id": APP_ID}}
                },
            }
        })
        version_id = cree["data"]["id"]
        print(f"Créée : id {version_id}")

    builds = appel(
        "GET",
        f"/builds?filter[app]={APP_ID}&filter[version]={BUILD}&limit=1",
    )
    if not builds["data"]:
        print(f"\nBuild {BUILD} introuvable — Apple le traite peut-être "
              "encore. Réessayer dans quelques minutes.", file=sys.stderr)
        raise SystemExit(1)
    build_id = builds["data"][0]["id"]
    etat = builds["data"][0]["attributes"].get("processingState")
    print(f"\nBuild {BUILD} : id {build_id}, état {etat}")

    print("Rattachement du build à la version…")
    appel("PATCH", f"/appStoreVersions/{version_id}/relationships/build",
          {"data": {"type": "builds", "id": build_id}})

    localisations = appel(
        "GET", f"/appStoreVersions/{version_id}/appStoreVersionLocalizations")
    cible = next(
        (l for l in localisations["data"]
         if l["attributes"]["locale"] == LOCALE),
        None,
    )
    if cible is None:
        print(f"Langue {LOCALE} absente de la version.", file=sys.stderr)
        raise SystemExit(1)

    print(f"Écriture des nouveautés en {LOCALE}…")
    appel("PATCH", f"/appStoreVersionLocalizations/{cible['id']}", {
        "data": {
            "type": "appStoreVersionLocalizations",
            "id": cible["id"],
            "attributes": {"whatsNew": WHATS_NEW},
        }
    })

    print(f"\nVersion {VERSION} prête, build {BUILD} rattaché. "
          "Rien n'est soumis à l'examen.")


if __name__ == "__main__":
    main()
