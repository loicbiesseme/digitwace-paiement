# Mini-système de paiement

Test technique réalisé par **Loïc Biesseme**.

Une API REST et une page web pour créer des utilisateurs disposant d'un solde en FCFA, effectuer des paiements et les consulter.

TypeScript · Node.js · Fastify · SQLite (module intégré `node:sqlite`) · déployable sur Cloudflare Workers

| Livrable | Où le trouver |
|---|---|
| Code source | `src/` (serveur), `public/` (page web), `scripts/` |
| Installation et exécution | ce fichier |
| Instructions de test | [docs/TESTS.md](docs/TESTS.md) |
| Fonctionnement et choix techniques | [docs/CONCEPTION.md](docs/CONCEPTION.md) |
| Tests automatisés | `test/` |

## Prérequis

- [Node.js](https://nodejs.org) **22.13 ou plus récent**, avec npm. Pour vérifier : `node --version`.
- Aucune base de données à installer.
- Une connexion Internet pour l'installation des dépendances.

## Installation

Dans le dossier du projet :

```powershell
npm install
```

Sous Windows PowerShell, si l'exécution de scripts est bloquée, remplacer `npm` par `npm.cmd` dans toutes les commandes.

Les versions récentes de npm peuvent signaler que le script d'installation d'`esbuild` n'est pas approuvé : l'application et les tests fonctionnent sans cette approbation.

## Exécution

Pour **évaluer l'application**, avec les deux outils de test (simulation de panne et ajout de fonds fictifs) :

```powershell
npm run start:test
```

En fonctionnement normal, sans ces outils :

```powershell
npm start
```

Ouvrir ensuite http://127.0.0.1:3000 pour l'application, ou http://127.0.0.1:3000/api pour jouer les tests préparés de l'API. La base est créée automatiquement dans `data/payments.db`. `Ctrl+C` arrête le serveur.

Node affiche l'avertissement `ExperimentalWarning: SQLite is an experimental feature` : il est attendu.

### Configuration

Variables d'environnement, toutes facultatives :

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port d'écoute |
| `HOST` | `127.0.0.1` | Interface d'écoute (`0.0.0.0` pour le réseau local) |
| `DB_PATH` | `data/payments.db` | Fichier de la base |
| `ALLOW_FAILURE_SIMULATION` | désactivé | `1` active la simulation de panne seule |
| `ALLOW_TEST_FUNDS` | désactivé | `1` active l'ajout de fonds fictifs seul |

Exemple en PowerShell :

```powershell
$env:PORT = '4000'; npm start
```

Exemple sous macOS ou Linux : `PORT=4000 npm start`.

## Vérifier l'installation

Les tests automatisés et la démonstration ne demandent aucun serveur démarré.

Les scénarios A à E de l'énoncé :

```powershell
npm run test:scenarios
```

Toute la suite de tests :

```powershell
npm test
```

La démonstration, qui affiche les réponses et les soldes :

```powershell
npm run demo
```

Le détail est dans le [guide de test](docs/TESTS.md).

## Déploiement sur Cloudflare Workers

L'application s'exécute aussi sur Cloudflare Workers : les fichiers de `public/` sont servis par Cloudflare et l'API par un Durable Object doté d'une base SQLite. La configuration est dans `wrangler.jsonc`.

Depuis le tableau de bord Cloudflare, en important le dépôt GitHub dans « Workers & Pages » :

| Champ | Valeur |
|---|---|
| Nom du Worker | `digitwace-paiement` (identique à `wrangler.jsonc`) |
| Branche | `main` |
| Build command | `npm run typecheck` |
| Deploy command | `npx --yes wrangler@4.124.0 deploy` |
| Root directory | `/` |

Ou depuis un poste de travail, après `npx wrangler@4.124.0 login` :

```powershell
npm run deploy
```

Pour essayer le moteur Workers en local (http://127.0.0.1:8787) :

```powershell
npm run dev:worker
```

`wrangler.jsonc` active la simulation de panne et l'ajout de fonds pour l'évaluation. Retirer le bloc `vars` en usage normal.

## Accès public temporaire depuis son poste (facultatif)

Avec [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) installé et le serveur démarré, dans un second terminal :

```powershell
cloudflared tunnel --url http://127.0.0.1:3000
```

Une adresse en `trycloudflare.com` s'affiche. Elle fonctionne tant que le serveur et le tunnel tournent.

**Attention :** l'inscription est libre, et avec `start:test` chaque inscrit peut s'ajouter des fonds fictifs. Ne saisir aucune donnée réelle ni mot de passe utilisé ailleurs, et couper le tunnel après la démonstration.
