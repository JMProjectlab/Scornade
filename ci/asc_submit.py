#!/usr/bin/env python3
"""Soumet une version App Store à l'examen, par l'API.

Dernier geste, et le seul qui engage : après lui, la version part chez les
examinateurs d'Apple. Le script est donc bavard sur ce qu'il trouve avant
d'agir, et refuse d'inventer une réponse de conformité export — il recopie
celle des versions déjà publiées, ou s'arrête.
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


def appel(methode: str, chemin: str, corps=None, tolere=()):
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
        if erreur.code in tolere:
            return {"_erreur": erreur.code, "_detail": detail}
        print(f"\n{methode} {url} → HTTP {erreur.code}", file=sys.stderr)
        try:
            for item in json.loads(detail).get("errors", []):
                print(f">>> {item.get('title')} : {item.get('detail')}",
                      file=sys.stderr)
        except json.JSONDecodeError:
            print(detail, file=sys.stderr)
        raise SystemExit(1)


def conformite_export(build_id: str) -> None:
    """Recopie la réponse des versions déjà publiées, ou s'arrête.

    Une réponse inventée serait une déclaration légale faite à la place de
    quelqu'un. Les builds déjà en vente portent la bonne.
    """
    build = appel("GET", f"/builds/{build_id}")
    actuelle = build["data"]["attributes"].get("usesNonExemptEncryption")
    if actuelle is not None:
        print(f"Conformité export déjà renseignée : {actuelle}")
        return

    precedents = appel(
        "GET", f"/builds?filter[app]={APP_ID}&limit=20"
        "&sort=-version&fields[builds]=version,usesNonExemptEncryption")
    reponses = {
        b["attributes"].get("usesNonExemptEncryption")
        for b in precedents["data"]
        if b["id"] != build_id
        and b["attributes"].get("usesNonExemptEncryption") is not None
    }
    if len(reponses) != 1:
        print("\nImpossible de déduire la conformité export des builds déjà "
              f"publiés (réponses trouvées : {reponses or 'aucune'}).\n"
              "C'est une déclaration légale : à renseigner à la main dans "
              "App Store Connect, pas à deviner ici.", file=sys.stderr)
        raise SystemExit(1)

    valeur = reponses.pop()
    print(f"Conformité export recopiée des builds publiés : {valeur}")
    appel("PATCH", f"/builds/{build_id}", {
        "data": {
            "type": "builds",
            "id": build_id,
            "attributes": {"usesNonExemptEncryption": valeur},
        }
    })


def main() -> None:
    versions = appel("GET", f"/apps/{APP_ID}/appStoreVersions?limit=10")
    cible = next(
        (v for v in versions["data"]
         if v["attributes"]["versionString"] == VERSION),
        None,
    )
    if cible is None:
        print(f"Version {VERSION} introuvable.", file=sys.stderr)
        raise SystemExit(1)

    version_id = cible["id"]
    etat = cible["attributes"]["appStoreState"]
    print(f"Version {VERSION} : id {version_id}, état {etat}")

    if etat not in ("PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED",
                    "REJECTED", "METADATA_REJECTED"):
        print(f"\nÉtat {etat} : la version n'est pas à soumettre. "
              "Rien n'a été fait.", file=sys.stderr)
        raise SystemExit(1)

    build = appel("GET", f"/appStoreVersions/{version_id}/build")
    if not build.get("data"):
        print("Aucun build rattaché à la version.", file=sys.stderr)
        raise SystemExit(1)
    build_id = build["data"]["id"]
    print(f"Build rattaché : {build['data']['attributes']['version']}")

    conformite_export(build_id)

    # Une soumission d'examen peut déjà exister et attendre ses éléments.
    existantes = appel(
        "GET", f"/reviewSubmissions?filter[app]={APP_ID}"
        "&filter[state]=READY_FOR_REVIEW&limit=1")
    if existantes["data"]:
        soumission_id = existantes["data"][0]["id"]
        print(f"Soumission existante reprise : {soumission_id}")
    else:
        cree = appel("POST", "/reviewSubmissions", {
            "data": {
                "type": "reviewSubmissions",
                "attributes": {"platform": "IOS"},
                "relationships": {
                    "app": {"data": {"type": "apps", "id": APP_ID}}
                },
            }
        })
        soumission_id = cree["data"]["id"]
        print(f"Soumission créée : {soumission_id}")

    elements = appel(
        "GET", f"/reviewSubmissions/{soumission_id}/items")
    deja = any(
        (e.get("relationships", {}).get("appStoreVersion", {}).get("data") or {})
        .get("id") == version_id
        for e in elements.get("data", [])
    )
    if deja:
        print("La version est déjà dans la soumission.")
    else:
        appel("POST", "/reviewSubmissionItems", {
            "data": {
                "type": "reviewSubmissionItems",
                "relationships": {
                    "reviewSubmission": {
                        "data": {"type": "reviewSubmissions",
                                 "id": soumission_id}
                    },
                    "appStoreVersion": {
                        "data": {"type": "appStoreVersions", "id": version_id}
                    },
                },
            }
        })
        print("Version ajoutée à la soumission.")

    print("\nEnvoi à l'examen…")
    appel("PATCH", f"/reviewSubmissions/{soumission_id}", {
        "data": {
            "type": "reviewSubmissions",
            "id": soumission_id,
            "attributes": {"submitted": True},
        }
    })
    print(f"Version {VERSION} soumise à l'examen d'Apple.")


if __name__ == "__main__":
    main()
