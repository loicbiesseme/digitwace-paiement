// Toutes les données affichées passent par textContent : aucune injection HTML possible.
// La session est portée par un cookie HttpOnly : ce script n'y a jamais accès.
const $ = (selector) => document.querySelector(selector);
const money = (value) => `${new Intl.NumberFormat('fr-FR').format(value)} FCFA`;
const LABELS = {
  PENDING: 'En cours',
  SUCCEEDED: 'Réussi',
  FAILED: 'Échoué',
  INSUFFICIENT_FUNDS: 'solde insuffisant',
  PROCESSING_ERROR: 'erreur de traitement',
};

function generateKey() {
  // getRandomValues fonctionne aussi hors HTTPS, contrairement à randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `web-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Clé d'idempotence de la demande en cours : gérée par la page, invisible pour l'utilisateur. */
let requestKey;
function newKey() {
  requestKey = generateKey();
}

// Les erreurs restent plus longtemps. Le délai est suspendu tant qu'on survole ou utilise le message.
const MESSAGE_DELAY = { ok: 6000, ko: 10000 };
let messageTimer;

function hideMessage() {
  clearTimeout(messageTimer);
  $('#message').hidden = true;
}

function scheduleHide() {
  clearTimeout(messageTimer);
  messageTimer = setTimeout(hideMessage, MESSAGE_DELAY[$('#message').className]);
}

function show(text, ok) {
  const message = $('#message');
  $('#message-text').textContent = text;
  message.className = ok ? 'ok' : 'ko';
  message.hidden = false;
  scheduleHide();
}

$('#message-close').addEventListener('click', hideMessage);
for (const type of ['mouseenter', 'focusin']) $('#message').addEventListener(type, () => clearTimeout(messageTimer));
for (const type of ['mouseleave', 'focusout']) $('#message').addEventListener(type, scheduleHide);

async function api(path, { method, body, headers = {} } = {}) {
  const response = await fetch(path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = response.status === 204 ? null : await response.json();
  if (data?.error?.code === 'AUTHENTICATION_REQUIRED') showGuest();
  return { ok: response.ok, data };
}

/** Revient à l'écran de connexion et efface tout ce qui concerne le compte précédent. */
function showGuest() {
  $('#account').hidden = true;
  $('#guest').hidden = false;
  $('#history').replaceChildren();
  for (const id of ['#balance', '#user-name', '#username', '#detail']) $(id).textContent = '';
  $('#detail').hidden = true;
  $('#funds-form').reset();
  $('#payment-form').reset();
  $('#concurrent-form').reset();
  $('#lookup-form').reset();
  newKey();
}

async function refresh() {
  const user = await api('/me');
  if (!user.ok) return false;
  const history = await api('/me/payments');
  if (!history.ok) return false;

  $('#guest').hidden = true;
  $('#account').hidden = false;
  $('#balance').textContent = money(user.data.balance);
  $('#user-name').textContent = user.data.name;
  $('#username').textContent = user.data.username;

  const rows = history.data.payments.map((payment) => {
    const row = document.createElement('tr');
    const link = document.createElement('button');
    link.type = 'button';
    link.textContent = payment.reference;
    link.addEventListener('click', () => lookup(payment.reference));
    const reason = payment.failureReason ? ` (${LABELS[payment.failureReason]})` : '';
    const cells = [link, money(payment.amount), LABELS[payment.status] + reason, new Date(payment.createdAt).toLocaleString('fr-FR')];
    cells.forEach((content, index) => {
      const cell = document.createElement('td');
      cell.append(content);
      if (index === 2) cell.className = payment.status === 'SUCCEEDED' ? 'ok' : 'ko';
      row.append(cell);
    });
    return row;
  });
  if (rows.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 4;
    cell.textContent = 'Aucun paiement.';
    row.append(cell);
    rows.push(row);
  }
  $('#history').replaceChildren(...rows);
  return true;
}

async function pay({ amount, description, key, simulate }) {
  const headers = { 'Idempotency-Key': key };
  if (simulate) headers['X-Simulate-Failure'] = 'true';
  const { ok, data } = await api('/payments', { body: { amount, description }, headers });
  const replay = data.replayed ? ' (demande déjà traitée, aucun nouveau débit)' : '';
  if (ok) return { ok, text: `Paiement de ${money(data.payment.amount)} réussi${replay}. Référence ${data.payment.reference}` };
  const reference = data.error.reference ? ` Référence ${data.error.reference}` : '';
  return { ok, text: `${money(amount)} : ${data.error.message}${replay}${reference}` };
}

async function lookup(reference) {
  const { ok, data } = await api(`/payments/${encodeURIComponent(reference.trim())}`);
  const detail = $('#detail');
  detail.hidden = !ok;
  if (!ok) return show(data.error.message, false);
  detail.textContent = JSON.stringify(data, null, 2);
  detail.scrollIntoView({ block: 'nearest' });
}

/** Désactive le bouton pendant l'appel et affiche les erreurs réseau. */
async function run(button, action) {
  button.disabled = true;
  try {
    await action();
  } catch {
    show('Le serveur est injoignable. Réessayez.', false);
  } finally {
    button.disabled = false;
  }
}

function onSubmit(selector, action) {
  $(selector).addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    run(event.submitter ?? form.querySelector('button'), () => action(form.elements, form));
  });
}

/** Ouvre le compte après une inscription ou une connexion réussie. */
async function enter(form, result, text) {
  if (!result.ok) return show(result.data.error.message, false);
  form.reset();
  showGuest();
  await refresh();
  show(text(result.data), true);
}

onSubmit('#user-form', async (fields, form) => {
  const result = await api('/users', {
    body: { name: fields.name.value, initialBalance: Number(fields.initialBalance.value), password: fields.password.value },
  });
  await enter(form, result, (user) => `Compte créé. Notez votre identifiant : ${user.username}`);
});

onSubmit('#login-form', async (fields, form) => {
  const result = await api('/sessions', { body: { username: fields.username.value, password: fields.password.value } });
  await enter(form, result, (user) => `Bonjour ${user.name}.`);
});

onSubmit('#payment-form', async (fields) => {
  const result = await pay({
    amount: Number(fields.amount.value),
    description: fields.description.value,
    key: requestKey,
    simulate: fields.simulate.checked,
  });
  show(result.text, result.ok);
  await refresh();
});

onSubmit('#lookup-form', (fields) => lookup(fields.reference.value));

onSubmit('#funds-form', async (fields, form) => {
  const amount = Number(fields.amount.value);
  const { ok, data } = await api('/me/test-funds', { body: { amount } });
  if (!ok) return show(data.error.message, false);
  form.reset();
  // Le solde a changé : un paiement refusé auparavant doit pouvoir être retenté.
  newKey();
  show(`${money(amount)} ajoutés au solde.`, true);
  await refresh();
});

$('#new-key').addEventListener('click', newKey);
$('#refresh').addEventListener('click', (event) => run(event.currentTarget, refresh));

$('#logout').addEventListener('click', (event) =>
  run(event.currentTarget, async () => {
    await api('/sessions', { method: 'DELETE' });
    showGuest();
    show('Vous êtes déconnecté.', true);
  }),
);

// Modifier la demande en fait une nouvelle : elle reçoit donc une nouvelle clé.
$('#payment-form').addEventListener('input', newKey);

onSubmit('#concurrent-form', async (fields) => {
  // Deux demandes distinctes, chacune avec sa clé, même si les montants sont identiques.
  const results = await Promise.all(
    [fields.first, fields.second].map((field) =>
      pay({ amount: Number(field.value), description: 'Test simultané', key: generateKey() }),
    ),
  );
  show(results.map((r) => r.text).join('\n'), results.every((r) => r.ok));
  await refresh();
});

api('/config').then(({ data }) => {
  $('#failure-option').hidden = !data.failureSimulation;
  $('#funds-form').hidden = !data.testFunds;
});

// Au chargement : le compte si la session est encore valide, sinon l'écran de connexion.
newKey();
fetch('/me')
  .then(async (response) => {
    if (!response.ok || !(await refresh())) showGuest();
  })
  .catch(() => {
    showGuest();
    show('Le serveur est injoignable.', false);
  });
