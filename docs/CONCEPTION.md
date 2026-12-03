# Fonctionnement et choix techniques

## Fonctionnement général

1. Un utilisateur est créé avec un nom, un solde initial et un mot de passe. Son identifiant est généré et une session s'ouvre.
2. Il demande un paiement avec un montant et, s'il le souhaite, un libellé. Chaque demande porte une **clé d'idempotence**.
3. Le serveur enregistre la demande, lui attribue une **référence unique**, puis débite le solde si celui-ci suffit.
4. L'utilisateur consulte son solde, son historique et chaque paiement avec l'évolution de son statut.

La page web et les clients en ligne de commande utilisent la même API REST.

## Architecture

| Fichier | Rôle |
|---|---|
| `public/` | application web et page de test de l'API (`/api`), en HTML, CSS et JavaScript sans framework |
| `src/routes.ts` | routes de l'API, indépendantes du serveur |
| `src/app.ts` | serveur Node.js (Fastify) |
| `src/worker.ts` | point d'entrée Cloudflare Workers |
| `src/payment-service.ts` | règles de paiement et transactions |
| `src/account-service.ts` | inscription, connexion, sessions |
| `src/password.ts` | hachage des mots de passe |
| `src/repository.ts` | requêtes SQL paramétrées |
| `src/database.ts` | schéma et transactions, communs aux deux environnements |
| `src/db.ts` | ouverture de la base sous Node.js |
| `src/validation.ts` | contrôle des entrées |
| `src/server.ts` | configuration et démarrage |

Les règles sont dans les services, testables sans serveur HTTP. Les garanties essentielles sont répétées dans la base (contraintes `CHECK` et `UNIQUE`).

## Cycle de vie d'un paiement

```
            étape 1                     étape 2 (une seule transaction)
demande  ─────────────>  PENDING  ──┬──>  SUCCEEDED                      débit effectué
                                    ├──>  FAILED (INSUFFICIENT_FUNDS)    aucun débit
                                    └──>  FAILED (PROCESSING_ERROR)      débit annulé
```

1. La demande est enregistrée en `PENDING`, avec sa référence.
2. Dans une seule transaction : relecture du paiement, débit conditionnel, passage au statut final.

Un paiement ne quitte `PENDING` qu'une fois. Chaque changement est conservé dans la table `payment_events`.

## Réponse aux règles de gestion

| Règle de l'énoncé | Mécanisme |
|---|---|
| Pas de paiement supérieur au solde | `UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?` |
| Solde jamais négatif | le débit conditionnel, et `CHECK (balance >= 0)` |
| Référence unique | 80 bits aléatoires et contrainte `UNIQUE` |
| Une même demande ne débite qu'une fois | `UNIQUE (user_id, idempotency_key)` et statut relu sous verrou avant débit |
| Demandes simultanées | transactions `BEGIN IMMEDIATE` : un seul écrivain à la fois |
| Statut permettant de suivre l'évolution | `status`, `failure_reason` et journal `payment_events` |
| Cohérence en cas d'erreur | débit et statut dans la même transaction, annulée en bloc |
| Précision des montants | entiers de FCFA, colonnes `INTEGER` en tables `STRICT`, aucun nombre à virgule |

## Demande répétée : la clé d'idempotence

Elle identifie une **intention de payer** et distingue un renvoi (double clic, coupure réseau) d'un nouveau paiement du même montant. Le client la fournit dans l'en-tête `Idempotency-Key`. Elle est propre à chaque utilisateur.

| Situation | Résultat |
|---|---|
| Même clé, même demande | le paiement existant est renvoyé, sans nouveau débit |
| Même clé, montant ou libellé différent | refus (409) |
| Même clé après un échec | le même échec est renvoyé : une nouvelle tentative demande une nouvelle clé |
| Même clé, paiement resté `PENDING` | le traitement est repris, une seule fois |

La page web gère la clé sans l'afficher : elle la conserve tant que la demande est inchangée et en crée une autre dès qu'on modifie la demande, qu'on clique sur « Nouvelle demande » ou qu'on ajoute des fonds de test.

## Demandes simultanées : laquelle passe ?

La première qui obtient le verrou d'écriture : premier arrivé, premier servi. La suivante est évaluée sur le solde mis à jour : elle échoue s'il ne suffit plus, réussit sinon.

L'ordre d'arrivée n'est pas prévisible (réseau, connexions distinctes) : avec 80 000 et 50 000 sur 100 000, l'un ou l'autre peut passer. Entre plusieurs processus, SQLite ne garantit pas de file d'attente stricte. La garantie porte sur la **cohérence**, pas sur le choix du gagnant. Une priorité serait une règle de gestion supplémentaire.

## Erreur pendant le traitement

- **Exception :** la transaction est annulée, puis le paiement est marqué `FAILED (PROCESSING_ERROR)`.
- **Arrêt brutal, ou base incapable d'écrire cet échec :** SQLite annule la transaction non validée. Le paiement reste `PENDING`, sans débit, et un nouvel envoi avec la même clé le reprend.

## Authentification et droits

Non demandée par l'énoncé, ajoutée parce qu'une opération financière doit être liée à une personne identifiée.

| Sujet | Mécanisme |
|---|---|
| Identifiant | généré : premier mot du nom et 4 chiffres, par exemple `loic-4821` |
| Mot de passe | 8 à 128 caractères, haché avec `scrypt` et un sel propre à chaque compte |
| Session | jeton aléatoire de 256 bits, valable 1 heure, dont seule l'empreinte est stockée |
| Cookie | `HttpOnly`, `SameSite=Strict`, et `Secure` en HTTPS |
| Essais répétés | 5 tentatives, puis blocage de 5 minutes ; la tentative est comptée avant la vérification |
| Droits | l'utilisateur est déduit de la session ; le paiement d'autrui répond « introuvable » |

L'identifiant étant court, le blocage est nécessaire. Sa contrepartie : un tiers peut bloquer temporairement le compte de quelqu'un.

## API

🔒 : session requise (cookie reçu à l'inscription ou à la connexion).

| Méthode et route | Rôle | Réponses |
|---|---|---|
| `POST /users` `{name, initialBalance, password}` | Créer un utilisateur et ouvrir sa session | 201, 400 |
| `POST /sessions` `{username, password}` | Se connecter | 201, 401, 429 |
| `DELETE /sessions` | Se déconnecter | 204 |
| `GET /me` 🔒 | Fiche de l'utilisateur | 200, 401 |
| `GET /me/balance` 🔒 | Solde disponible | 200, 401 |
| `GET /me/payments` 🔒 | Historique, du plus récent au plus ancien | 200, 401 |
| `POST /payments` 🔒 `{amount, description?}` | Payer, en-tête `Idempotency-Key` obligatoire | 201, 200, 400, 401, 409, 422, 500 |
| `GET /payments/:reference` 🔒 | Un de ses paiements et l'évolution de son statut | 200, 401, 404 |
| `POST /me/test-funds` 🔒 `{amount}` | Outil de test : ajouter des fonds fictifs | 200, 400, 401 ; 404 si désactivé |
| `GET /config` | Outils de test activés | 200 |

Codes de `POST /payments` : 201 réussi · 200 demande déjà traitée avec succès · 422 solde insuffisant · 409 clé réutilisée pour une demande différente · 500 erreur de traitement, sans débit.

## Choix techniques

| Choix | Raison | Contrepartie |
|---|---|---|
| TypeScript et Node.js | typage des données et un seul langage pour le serveur et la page | |
| SQLite | transactions ACID sans serveur à installer ; mode WAL, `synchronous = FULL`, attente du verrou jusqu'à 5 secondes | un seul écrivain à la fois |
| `node:sqlite` | intégré à Node, aucune compilation native | encore expérimental dans Node 22 |
| Fastify | léger et facile à tester sans réseau | |
| Validation écrite à la main | aucune conversion implicite : `"30000"` est refusé | un peu plus de code |
| Montants entiers, plafonnés à 1 000 milliards | le franc CFA s'utilise sans centimes ; aucun arrondi possible | une seule devise |

L'API du pilote SQLite est synchrone : dans un processus, aucune requête ne s'intercale au milieu d'une transaction. Entre processus, c'est le verrou de SQLite qui protège, ce que vérifient les tests de concurrence.

La police de la page (Nunito, licence SIL OFL) est servie par l'application.

## Deux environnements d'exécution

Les règles, les requêtes SQL et les routes sont les mêmes partout.

| | Node.js (local, tests) | Cloudflare Workers (en ligne) |
|---|---|---|
| Serveur HTTP | Fastify | `fetch` du Worker |
| Base | `node:sqlite`, dans un fichier | SQLite d'un Durable Object |
| Transactions | `BEGIN IMMEDIATE` | `transactionSync` |
| Demandes simultanées | verrou d'écriture de SQLite | une instance unique exécute les demandes l'une après l'autre |
| Fichiers de la page | servis par Fastify | servis par Cloudflare |

Les tests automatisés s'exécutent sous Node.js. Une instance unique est un choix simple et cohérent ; elle limite en contrepartie le débit.

## Limites et évolutions

- Le solde initial est choisi à l'inscription pour répondre à l'énoncé ; il proviendrait en réalité d'un dépôt vérifié.
- L'ajout de fonds est un outil de test désactivé par défaut, ni idempotent ni historisé.
- Pas de récupération ni de changement de mot de passe, de double authentification ni de rôle administrateur.
- Seules les connexions sont limitées en nombre d'essais, pas les créations de comptes ni les autres requêtes.
- Pas de prestataire de paiement externe : son appel devrait se faire hors transaction, avec réservation des fonds, clé d'idempotence et réconciliation.
- Pas de reprise automatique des paiements restés `PENDING`.
- Pas de remboursements, de transferts, de plusieurs devises ni de comptabilité en partie double.
- Pour plusieurs serveurs, PostgreSQL avec verrouillage par ligne serait le choix naturel.
