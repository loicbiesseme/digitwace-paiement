# Guide de test

Quatre façons de vérifier les fonctionnalités : les tests automatisés, la page web, la page de test de l'API et la ligne de commande. L'installation est décrite dans le [README](../README.md).

## 1. Tests automatisés

Aucun serveur à démarrer, et la base de l'application n'est pas touchée.

### Les scénarios de l'énoncé

```powershell
npm run test:scenarios
```

Le fichier `test/enonce.test.ts` rejoue les scénarios A à E avec les montants de l'énoncé, à travers un vrai serveur HTTP. Résultat attendu : 6 tests réussis (le scénario D est joué dans les deux ordres d'envoi).

| Scénario | Situation | Ce que le test exige |
|---|---|---|
| A. Paiement normal | 100 000, paiement de 30 000 | paiement enregistré et consultable, statut `PENDING` puis `SUCCEEDED`, solde 70 000 |
| B. Solde insuffisant | 20 000, tentative de 35 000 | refus 422, paiement `FAILED`, solde 20 000 |
| C. Demande répétée | même demande 5 fois en même temps, puis une 6e | une seule référence, un seul paiement, solde 70 000 |
| D. Demandes simultanées | 100 000, 80 000 et 50 000 | une réussite et un refus, solde égal à 100 000 moins le montant débité |
| E. Erreur pendant le traitement | panne après le débit | paiement `FAILED`, solde 100 000, une nouvelle demande aboutit |

### Toute la suite

```powershell
npm test
```

Résultat attendu : tous les tests passent (`fail 0`).

```powershell
npm run typecheck
```

Au-delà des scénarios ci-dessus, la suite couvre les cas limites :

| Sujet | Ce qui est vérifié | Fichiers |
|---|---|---|
| A. Paiement normal | statut, solde, historique, consultation par référence | `test/scenarios.test.ts`, `test/api.test.ts` |
| B. Solde insuffisant | paiement `FAILED`, solde intact, cas limite du solde exact | `test/scenarios.test.ts` |
| C. Demande répétée | refus si la demande diffère, demande identique intercalée entre les deux étapes, 6 processus en parallèle | `test/scenarios.test.ts`, `test/concurrency.test.ts` |
| D. Demandes simultanées | processus séparés, collision forcée sur le verrou, 8 paiements concurrents | `test/concurrency.test.ts` |
| E. Erreur de traitement | exception après le débit, écriture de l'échec impossible, processus tué avant validation | `test/scenarios.test.ts`, `test/concurrency.test.ts` |
| Montants et références | valeurs refusées, utilisateur ou paiement inconnu, contraintes de la base | `test/scenarios.test.ts` |
| Connexion et droits | mots de passe hachés, blocage des essais répétés, expiration, isolation entre comptes | `test/auth.test.ts`, `test/api.test.ts` |

### Démonstration en une commande

Joue les scénarios A à E à travers l'API, sur une base temporaire, et affiche les réponses et les soldes.

```powershell
npm run demo
```

## 2. Page web

Démarrer avec les outils de test, puis ouvrir http://127.0.0.1:3000.

```powershell
npm run start:test
```

Pour créer un compte : un nom, un solde initial et un mot de passe d'au moins 8 caractères. L'identifiant de connexion est généré et affiché sous le solde. Se déconnecter avant d'en créer un autre.

Les montants sont libres. Ceux ci-dessous sont ceux de l'énoncé.

### Fonctionnalités demandées

| Fonctionnalité | Action | Résultat attendu |
|---|---|---|
| Créer un utilisateur avec un solde | « Créer un compte » avec 100 000 | le compte s'ouvre avec 100 000 FCFA |
| Effectuer un paiement | « Paiement », 30 000, « Payer » | succès, solde 70 000 FCFA |
| Consulter un paiement | « Rechercher un paiement » avec la référence, ou clic sur la référence dans l'historique | montant, statut et évolution `PENDING` puis `SUCCEEDED` |
| Consulter l'historique | section « Historique » | tous les paiements, du plus récent au plus ancien |
| Consulter le solde | section « Solde disponible », « Actualiser » | solde à jour |

### Scénarios

| Scénario | Étapes | Résultat attendu |
|---|---|---|
| **A.** Paiement normal | compte à 100 000, payer 30 000 | paiement « Réussi », solde 70 000 |
| **B.** Solde insuffisant | compte à 20 000, payer 35 000 | « Solde insuffisant », paiement « Échoué » dans l'historique, solde 20 000 |
| **C.** Demande répétée | après A, cliquer de nouveau sur « Payer » sans rien modifier | « demande déjà traitée, aucun nouveau débit », solde toujours 70 000 |
| **D.** Demandes simultanées | compte à 100 000, « Deux paiements en même temps » : 80 000 et 50 000 | un seul réussit ; solde 20 000 ou 50 000 selon celui traité en premier |
| **E.** Erreur de traitement | compte à 100 000, cocher « Simuler une panne », payer 30 000 | échec « erreur de traitement », solde toujours 100 000 |
| **E.** Nouvel essai | décocher la case, « Payer » | succès, solde 70 000 |

Pour payer volontairement deux fois le même montant, cliquer sur « Nouvelle demande » entre les deux.

### Connexion et outils de test

| Vérification | Étapes | Résultat attendu |
|---|---|---|
| Reconnexion | « Se déconnecter », puis « Se connecter » avec l'identifiant et le mot de passe | solde et historique retrouvés |
| Isolation | depuis un second compte, rechercher une référence du premier | « Paiement introuvable » |
| Essais répétés | 5 mots de passe faux, puis un 6e essai | « Trop d'essais », blocage de 5 minutes |
| Ajout de fonds (test) | saisir un montant sous le solde, « Ajouter au solde » | le solde augmente |

## 3. Page de test de l'API, à la manière de Postman

Démarrer avec les outils de test (nécessaires au scénario E), puis ouvrir http://127.0.0.1:3000/api.

```powershell
npm run start:test
```

1. Choisir un test à gauche : les requêtes qu'il enverra sont affichées avant de le lancer.
2. Cliquer sur « Lancer ce test ». Chaque requête montre sa méthode, son URL, ses en-têtes, son corps, puis la réponse (statut, durée, taille, JSON, en-têtes) et les vérifications ✔ ou ✘.
3. Les montants sont modifiables : un champ vide reprend la valeur indiquée en grisé, et les résultats attendus sont recalculés.
4. « Tout lancer » joue tous les tests à la suite.

Chaque test est autonome : il crée ses propres comptes jetables, et peut donc être joué seul, dans n'importe quel ordre. Il remplace en revanche la session ouverte dans le navigateur.

| Groupe | Tests préparés |
|---|---|
| Fonctionnalités | créer un utilisateur, payer, consulter par référence, historique, solde |
| Scénarios de l'énoncé | A, B, C, D, E |
| Contrôles | montants invalides, clé réutilisée, clé absente, sans session, référence inconnue, isolation entre comptes, reconnexion, blocage après 5 essais |

« Requête libre » permet de composer et d'envoyer n'importe quelle requête à partir d'un modèle. « Ouvrir dans l'éditeur », sur une requête d'un test, la reprend pour la modifier et la renvoyer.

## 4. API en ligne de commande

Avec le serveur démarré sur le port 3000.

### Windows PowerShell

La variable `$s` conserve le cookie de session.

Créer un utilisateur :

```powershell
$u = Invoke-RestMethod -Method Post http://127.0.0.1:3000/users -SessionVariable s -ContentType 'application/json' -Body '{"name":"Loic Biesseme","initialBalance":100000,"password":"exemple-local-123"}'
```

Payer. Relancer la même ligne renvoie la même référence sans nouveau débit :

```powershell
$p = Invoke-RestMethod -Method Post http://127.0.0.1:3000/payments -WebSession $s -ContentType 'application/json' -Headers @{ 'Idempotency-Key' = 'cmd-1' } -Body '{"amount":30000}'
```

Afficher le résultat :

```powershell
$p | ConvertTo-Json
```

Consulter le paiement par sa référence :

```powershell
Invoke-RestMethod "http://127.0.0.1:3000/payments/$($p.payment.reference)" -WebSession $s | ConvertTo-Json -Depth 4
```

Consulter l'historique :

```powershell
Invoke-RestMethod http://127.0.0.1:3000/me/payments -WebSession $s | ConvertTo-Json -Depth 4
```

Consulter le solde :

```powershell
Invoke-RestMethod http://127.0.0.1:3000/me/balance -WebSession $s
```

Se reconnecter plus tard :

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:3000/sessions -SessionVariable s -ContentType 'application/json' -Body (@{ username = $u.username; password = 'exemple-local-123' } | ConvertTo-Json)
```

PowerShell signale en erreur les réponses 4xx et 5xx, par exemple un solde insuffisant (422).

### macOS, Linux ou Git Bash

Le fichier `cookies.txt` conserve la session.

```bash
curl -c cookies.txt -H 'Content-Type: application/json' -d '{"name":"Loic Biesseme","initialBalance":100000,"password":"exemple-local-123"}' http://127.0.0.1:3000/users
```

```bash
curl -i -b cookies.txt -H 'Content-Type: application/json' -H 'Idempotency-Key: cmd-1' -d '{"amount":30000}' http://127.0.0.1:3000/payments
```

```bash
curl -b cookies.txt http://127.0.0.1:3000/me/payments
```

```bash
curl -b cookies.txt http://127.0.0.1:3000/me/balance
```

Pour consulter un paiement, remplacer `REFERENCE` par une référence reçue :

```bash
curl -b cookies.txt http://127.0.0.1:3000/payments/REFERENCE
```

La liste des routes et des codes de réponse est dans la [documentation](CONCEPTION.md#api).
