// Définition déclarative des tests de la page /api.
// Chaque test est autonome : il crée ses propres comptes jetables, puis vérifie les réponses.
// Les {{variables}} sont remplacées au moment de l'envoi.

const check = (label, test) => ({ label, test });
const status = (expected) => check(`le statut HTTP est ${expected}`, (r) => r.status === expected);
const balanceIs = (expected) => check(`le solde est ${expected}`, (r) => r.json?.balance === expected);

function account(initialBalance) {
  return {
    name: `Préparation : créer un utilisateur avec un solde de ${initialBalance}`,
    method: 'POST',
    path: '/users',
    body: { name: 'Loïc Biesseme', initialBalance, password: '{{password}}' },
    checks: [status(201), balanceIs(initialBalance)],
    save: (r) => ({ username: r.json?.username }),
  };
}

const paymentRequest = (amount, key, headers = {}) => ({
  method: 'POST',
  path: '/payments',
  headers: { ...(key ? { 'Idempotency-Key': key } : {}), ...headers },
  body: { amount },
});

/** Paiement dont le résultat attendu découle du solde disponible. */
function pay(amount, key, available, name = `Payer ${amount}`) {
  const accepted = amount <= available;
  const expected = accepted ? 'SUCCEEDED' : 'FAILED';
  return {
    name,
    ...paymentRequest(amount, key),
    checks: [status(accepted ? 201 : 422), check(`le paiement est ${expected}`, (r) => r.json?.payment?.status === expected)],
    save: (r) => ({ reference: r.json?.payment?.reference }),
  };
}

const getBalance = (expected, name = 'Consulter le solde') => ({
  name, method: 'GET', path: '/me/balance', checks: [status(200), balanceIs(expected)],
});

const getHistory = (count, name = 'Consulter l\'historique') => ({
  name,
  method: 'GET',
  path: '/me/payments',
  checks: [status(200), check(`l'historique contient ${count} paiement(s)`, (r) => r.json?.payments?.length === count)],
});

const getPayment = (amount, expected, events, name = 'Consulter le paiement par sa référence') => ({
  name,
  method: 'GET',
  path: '/payments/{{reference}}',
  checks: [
    status(200),
    check(`le montant est ${amount}`, (r) => r.json?.payment?.amount === amount),
    check(`le statut est ${expected}`, (r) => r.json?.payment?.status === expected),
    check(`l'évolution est ${events.join(' puis ')}`, (r) => r.json?.events?.map((e) => e.status).join() === events.join()),
  ],
});

const logout = { name: 'Se déconnecter', method: 'DELETE', path: '/sessions', checks: [status(204)] };

const login = (password, expected, name) => ({
  name, method: 'POST', path: '/sessions', body: { username: '{{username}}', password }, checks: [status(expected)],
});

const BALANCE = { key: 'balance', label: 'Solde initial', value: 100000 };
const AMOUNT = { key: 'amount', label: 'Montant', value: 30000 };
const after = (balance, amount) => (amount <= balance ? balance - amount : balance);
const outcome = (balance, amount) => (amount <= balance ? 'SUCCEEDED' : 'FAILED');

export const TESTS = [
  {
    id: 'create', group: 'Fonctionnalités', title: '1. Créer un utilisateur avec un solde',
    goal: 'Un utilisateur est créé avec le solde demandé et un identifiant généré.',
    params: [BALANCE],
    steps: ({ balance }) => [account(balance)],
  },
  {
    id: 'pay', group: 'Fonctionnalités', title: '2. Effectuer un paiement',
    goal: 'Le paiement est prélevé sur le solde disponible.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [account(balance), pay(amount, 'f2', balance), getBalance(after(balance, amount))],
  },
  {
    id: 'find', group: 'Fonctionnalités', title: '3. Consulter un paiement par référence',
    goal: 'La référence reçue permet de retrouver le paiement et l\'évolution de son statut.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [
      account(balance), pay(amount, 'f3', balance),
      getPayment(amount, outcome(balance, amount), ['PENDING', outcome(balance, amount)]),
    ],
  },
  {
    id: 'history', group: 'Fonctionnalités', title: '4. Consulter l\'historique',
    goal: 'Tous les paiements de l\'utilisateur sont listés, du plus récent au plus ancien.',
    params: [BALANCE, { key: 'first', label: 'Premier montant', value: 10000 }, { key: 'second', label: 'Second montant', value: 20000 }],
    steps: ({ balance, first, second }) => {
      const history = getHistory(2);
      history.checks.push(check('le plus récent est en tête', (r) => r.json?.payments?.[0]?.amount === second));
      return [account(balance), pay(first, 'f4-1', balance), pay(second, 'f4-2', after(balance, first)), history];
    },
  },
  {
    id: 'balance', group: 'Fonctionnalités', title: '5. Consulter le solde',
    goal: 'Le solde disponible tient compte des paiements effectués.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [account(balance), pay(amount, 'f5', balance), getBalance(after(balance, amount))],
  },
  {
    id: 'A', group: 'Scénarios de l\'énoncé', title: 'A. Paiement normal',
    goal: 'Le paiement est correctement enregistré et le solde mis à jour.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [
      account(balance),
      pay(amount, 'a', balance),
      getPayment(amount, outcome(balance, amount), ['PENDING', outcome(balance, amount)]),
      getBalance(after(balance, amount)),
      getHistory(1),
    ],
  },
  {
    id: 'B', group: 'Scénarios de l\'énoncé', title: 'B. Solde insuffisant',
    goal: 'Le paiement est refusé, tracé comme échoué, et le solde ne change pas.',
    params: [{ ...BALANCE, value: 20000 }, { ...AMOUNT, value: 35000 }],
    steps: ({ balance, amount }) => [
      account(balance),
      pay(amount, 'b', balance),
      getPayment(amount, outcome(balance, amount), ['PENDING', outcome(balance, amount)]),
      getBalance(after(balance, amount)),
    ],
  },
  {
    id: 'C', group: 'Scénarios de l\'énoncé', title: 'C. Demande répétée',
    goal: 'La même demande, envoyée plusieurs fois, n\'entraîne qu\'un seul débit.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => {
      const repeatStatus = amount <= balance ? 200 : 422;
      const isReplay = (r, vars) => r.status === repeatStatus && r.json?.replayed === true && r.json?.payment?.reference === vars.reference;
      return [
        account(balance),
        pay(amount, 'c', balance, 'Première demande'),
        {
          name: 'Même demande renvoyée',
          ...paymentRequest(amount, 'c'),
          checks: [status(repeatStatus), check('même référence, aucun nouveau débit', isReplay)],
        },
        {
          name: 'Même demande envoyée 5 fois en même temps',
          parallel: Array.from({ length: 5 }, (_, i) => ({ name: `Envoi simultané ${i + 1}`, ...paymentRequest(amount, 'c') })),
          checks: [check('les 5 réponses désignent le même paiement, sans nouveau débit', (all, vars) => all.every((r) => isReplay(r, vars)))],
        },
        getHistory(1),
        getBalance(after(balance, amount)),
      ];
    },
  },
  {
    id: 'D', group: 'Scénarios de l\'énoncé', title: 'D. Demandes simultanées',
    goal: 'Deux demandes envoyées en même temps : le solde et les opérations restent cohérents.',
    params: [BALANCE, { key: 'first', label: 'Premier montant', value: 80000 }, { key: 'second', label: 'Second montant', value: 50000 }],
    steps: ({ balance, first, second }) => {
      const expected = first + second <= balance ? 2 : first <= balance || second <= balance ? 1 : 0;
      const succeeded = (all) => all.filter((r) => r.json?.payment?.status === 'SUCCEEDED');
      const finalBalance = {
        name: 'Consulter le solde',
        method: 'GET',
        path: '/me/balance',
        checks: [
          status(200),
          check('le solde égale le solde initial moins les paiements réussis', (r, vars) => r.json?.balance === balance - vars.debited),
          check('le solde n\'est pas négatif', (r) => r.json?.balance >= 0),
        ],
      };
      return [
        account(balance),
        {
          name: 'Deux demandes simultanées',
          parallel: [
            { name: `Demande de ${first}`, ...paymentRequest(first, 'd-1') },
            { name: `Demande de ${second}`, ...paymentRequest(second, 'd-2') },
          ],
          checks: [
            check(`exactement ${expected} paiement(s) réussi(s)`, (all) => succeeded(all).length === expected),
            check('les autres sont refusés pour solde insuffisant', (all) => all.every((r) => r.status === 201 || r.json?.error?.code === 'INSUFFICIENT_FUNDS')),
            check('les deux références sont différentes', (all) => new Set(all.map((r) => r.json?.payment?.reference)).size === 2),
          ],
          save: (all) => ({ debited: succeeded(all).reduce((sum, r) => sum + r.json.payment.amount, 0) }),
        },
        finalBalance,
        getHistory(2),
      ];
    },
  },
  {
    id: 'E', group: 'Scénarios de l\'énoncé', title: 'E. Erreur pendant le traitement',
    goal: 'Une panne survient après le débit : il est annulé et les données restent cohérentes.',
    needsFailure: true,
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => {
      // Sans solde suffisant, le débit n'a pas lieu et la panne placée après lui non plus.
      const reached = amount <= balance;
      return [
        account(balance),
        {
          name: 'Payer avec une panne simulée après le débit',
          ...paymentRequest(amount, 'e', { 'X-Simulate-Failure': 'true' }),
          checks: [
            status(reached ? 500 : 422),
            check('le message indique la cause', (r) => r.json?.error?.code === (reached ? 'PROCESSING_ERROR' : 'INSUFFICIENT_FUNDS')),
          ],
          save: (r) => ({ reference: r.json?.error?.reference }),
        },
        getPayment(amount, 'FAILED', ['PENDING', 'FAILED'], 'Le paiement est tracé comme échoué'),
        getBalance(balance, 'Le solde est intact'),
        pay(amount, 'e-bis', balance, 'Nouvelle demande, sans panne'),
        getBalance(after(balance, amount)),
      ];
    },
  },
  {
    id: 'invalid', group: 'Contrôles', title: 'Montants invalides',
    goal: 'Les montants décimaux, nuls, négatifs ou textuels sont refusés sans effet.',
    params: [BALANCE],
    steps: ({ balance }) => [
      account(balance),
      ...[10.5, 0, -5, '1000'].map((amount, i) => ({
        name: `Montant ${JSON.stringify(amount)}`, ...paymentRequest(amount, `inv-${i}`), checks: [status(400)],
      })),
      getBalance(balance),
      getHistory(0),
    ],
  },
  {
    id: 'conflict', group: 'Contrôles', title: 'Même clé, montant différent',
    goal: 'Une clé d\'idempotence ne peut pas servir à une autre demande.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [
      account(balance),
      pay(amount, 'k', balance),
      { name: 'Autre montant avec la même clé', ...paymentRequest(amount + 1, 'k'), checks: [status(409)] },
      getBalance(after(balance, amount)),
    ],
  },
  {
    id: 'nokey', group: 'Contrôles', title: 'Clé d\'idempotence absente',
    goal: 'Un paiement sans clé est refusé.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [
      account(balance),
      { name: 'Payer sans l\'en-tête Idempotency-Key', ...paymentRequest(amount, null), checks: [status(400)] },
      getBalance(balance),
    ],
  },
  {
    id: 'anonymous', group: 'Contrôles', title: 'Accès sans session',
    goal: 'Sans connexion, aucune donnée n\'est accessible et aucun paiement n\'est possible.',
    params: [],
    steps: () => [
      { name: 'Solde sans session', method: 'GET', path: '/me/balance', anonymous: true, checks: [status(401)] },
      { name: 'Historique sans session', method: 'GET', path: '/me/payments', anonymous: true, checks: [status(401)] },
      { name: 'Paiement sans session', ...paymentRequest(1000, 'anon'), anonymous: true, checks: [status(401)] },
    ],
  },
  {
    id: 'unknown', group: 'Contrôles', title: 'Référence inconnue',
    goal: 'Une référence qui n\'existe pas répond « introuvable ».',
    params: [],
    steps: () => [account(1000), { name: 'Chercher une référence inconnue', method: 'GET', path: '/payments/PAY-INCONNUE', checks: [status(404)] }],
  },
  {
    id: 'isolation', group: 'Contrôles', title: 'Isolation entre comptes',
    goal: 'Un utilisateur ne peut pas consulter le paiement d\'un autre.',
    params: [BALANCE, AMOUNT],
    steps: ({ balance, amount }) => [
      account(balance),
      pay(amount, 'iso', balance),
      account(balance),
      { name: 'Le second compte cherche le paiement du premier', method: 'GET', path: '/payments/{{reference}}', checks: [status(404)] },
    ],
  },
  {
    id: 'session', group: 'Contrôles', title: 'Déconnexion et reconnexion',
    goal: 'La déconnexion ferme la session ; l\'identifiant et le mot de passe la rouvrent.',
    params: [],
    steps: () => [
      account(1000),
      logout,
      { name: 'Le compte n\'est plus accessible', method: 'GET', path: '/me', checks: [status(401)] },
      login('{{password}}', 201, 'Se reconnecter'),
      { name: 'Le compte est de nouveau accessible', method: 'GET', path: '/me', checks: [status(200)] },
    ],
  },
  {
    id: 'lock', group: 'Contrôles', title: 'Blocage après 5 essais',
    goal: 'Après 5 mots de passe faux, le compte est bloqué quelques minutes.',
    params: [],
    steps: () => [
      account(1000),
      logout,
      ...Array.from({ length: 5 }, (_, i) => login('mot-de-passe-faux', 401, `Mauvais mot de passe, essai ${i + 1}`)),
      login('{{password}}', 429, 'Même le bon mot de passe est alors refusé'),
    ],
  },
];

/** Modèles de l'éditeur de requêtes libres. */
export const TEMPLATES = [
  { title: 'Créer un utilisateur', method: 'POST', path: '/users', body: { name: 'Loïc Biesseme', initialBalance: 100000, password: 'exemple-local-123' } },
  { title: 'Se connecter', method: 'POST', path: '/sessions', body: { username: 'loic-0000', password: 'exemple-local-123' } },
  { title: 'Effectuer un paiement', method: 'POST', path: '/payments', key: true, body: { amount: 30000, description: 'Facture' } },
  { title: 'Consulter un paiement (remplacer la référence)', method: 'GET', path: '/payments/PAY-REFERENCE' },
  { title: 'Consulter l\'historique', method: 'GET', path: '/me/payments' },
  { title: 'Consulter le solde', method: 'GET', path: '/me/balance' },
  { title: 'Consulter l\'utilisateur', method: 'GET', path: '/me' },
  { title: 'Se déconnecter', method: 'DELETE', path: '/sessions' },
];
