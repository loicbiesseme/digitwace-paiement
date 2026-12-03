import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { createAccountService } from '../src/account-service.ts';
import { buildApp } from '../src/app.ts';
import { openDatabase } from '../src/db.ts';
import { createPaymentService } from '../src/payment-service.ts';

const PASSWORD = 'mot-de-passe-de-test';

async function api(t: TestContext, allowFailureSimulation = false, allowTestFunds = false) {
  const db = openDatabase(':memory:');
  const app = buildApp({
    service: createPaymentService(db),
    accounts: createAccountService(db),
    allowFailureSimulation,
    allowTestFunds,
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  async function register(name = 'Loïc Biesseme') {
    const response = await app.inject({
      method: 'POST',
      url: '/users',
      payload: { name, initialBalance: 100_000, password: PASSWORD },
    });
    assert.equal(response.statusCode, 201);
    const setCookie = String(response.headers['set-cookie']);
    return { response, setCookie, cookie: setCookie.split(';')[0]!, username: response.json().username as string };
  }

  const user = await register();
  const get = (url: string, cookie = user.cookie) => app.inject({ url, headers: { cookie } });
  const pay = (amount: unknown, key?: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/payments',
      headers: { cookie: user.cookie, ...(key ? { 'idempotency-key': key } : {}), ...headers },
      payload: { amount: amount as number },
    });
  const balance = async (cookie = user.cookie) => (await get('/me/balance', cookie)).json().balance as number;
  return { app, user, register, get, pay, balance };
}

test('recharge de test : absente par défaut', async (t) => {
  const { app, user, balance } = await api(t);

  const response = await app.inject({ method: 'POST', url: '/me/test-funds', headers: { cookie: user.cookie }, payload: { amount: 1000 } });

  assert.equal(response.statusCode, 404);
  assert.equal(await balance(), 100_000);
});

test('recharge de test activée : ajoute au solde, exige une session et un montant valide', async (t) => {
  const { app, user, balance } = await api(t, false, true);
  const add = (amount: unknown, cookie = user.cookie) =>
    app.inject({ method: 'POST', url: '/me/test-funds', headers: { cookie }, payload: { amount: amount as number } });

  assert.equal((await add(50_000)).json().balance, 150_000);
  assert.equal((await add(1000, '')).statusCode, 401);
  for (const amount of [0, -10, 1.5, '100', 1_000_000_000_000]) {
    assert.equal((await add(amount)).statusCode, 400, String(amount));
  }
  assert.equal(await balance(), 150_000);
});

test('parcours complet : créer, payer, consulter paiement, historique et solde', async (t) => {
  const { user, pay, get } = await api(t);
  assert.deepEqual(Object.keys(user.response.json()).sort(), ['balance', 'createdAt', 'name', 'username']);

  const paid = await pay(30_000, 'http-1');
  assert.equal(paid.statusCode, 201);
  const { reference } = paid.json().payment;

  const found = await get(`/payments/${reference}`);
  assert.equal(found.json().payment.status, 'SUCCEEDED');
  assert.equal(found.json().payment.idempotencyKey, undefined);

  assert.equal((await get('/me/payments')).json().payments.length, 1);
  assert.deepEqual((await get('/me/balance')).json(), { username: user.username, balance: 70_000, currency: 'XOF' });
});

test('connexion et déconnexion par HTTP, cookie protégé', async (t) => {
  const { app, user, get } = await api(t);
  assert.match(user.setCookie, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(user.setCookie, /Secure/);

  const login = await app.inject({
    method: 'POST',
    url: '/sessions',
    headers: { 'x-forwarded-proto': 'https' },
    payload: { username: user.username, password: PASSWORD },
  });
  assert.equal(login.statusCode, 201);
  assert.match(String(login.headers['set-cookie']), /Secure/);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  assert.equal((await get('/me', cookie)).statusCode, 200);

  const logout = await app.inject({ method: 'DELETE', url: '/sessions', headers: { cookie } });
  assert.equal(logout.statusCode, 204);
  assert.equal((await get('/me', cookie)).statusCode, 401);

  const wrong = await app.inject({ method: 'POST', url: '/sessions', payload: { username: user.username, password: 'faux-faux' } });
  assert.equal(wrong.statusCode, 401);
});

test('sans session valide, rien n\'est accessible', async (t) => {
  const { app, get } = await api(t);

  for (const cookie of ['', 'session=jeton-invente']) {
    for (const url of ['/me', '/me/balance', '/me/payments', '/payments/PAY-X']) {
      assert.equal((await get(url, cookie)).statusCode, 401, url);
    }
  }
  const payment = await app.inject({ method: 'POST', url: '/payments', headers: { 'idempotency-key': 'x' }, payload: { amount: 1 } });
  assert.equal(payment.statusCode, 401);
});

test('un utilisateur ne peut ni voir ni débiter le compte d\'un autre', async (t) => {
  const { app, register, pay, get, balance } = await api(t);
  const intruder = await register('Loïc');
  const { reference } = (await pay(30_000, 'p-1')).json().payment;

  assert.equal((await get(`/payments/${reference}`, intruder.cookie)).statusCode, 404);
  assert.equal((await get('/me/payments', intruder.cookie)).json().payments.length, 0);

  // Un userId glissé dans la requête est ignoré : seule la session compte.
  await app.inject({
    method: 'POST',
    url: '/payments',
    headers: { cookie: intruder.cookie, 'idempotency-key': 'p-2' },
    payload: { amount: 10_000, userId: 'un-autre-utilisateur' },
  });
  assert.equal(await balance(), 70_000);
  assert.equal(await balance(intruder.cookie), 90_000);
});

test('codes HTTP : rejeu 200, solde insuffisant 422, conflit 409', async (t) => {
  const { pay, balance } = await api(t);

  assert.equal((await pay(30_000, 'h-1')).statusCode, 201);
  const replay = await pay(30_000, 'h-1');
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.headers['idempotent-replayed'], 'true');

  const refused = await pay(500_000, 'h-2');
  assert.equal(refused.statusCode, 422);
  assert.equal(refused.json().error.code, 'INSUFFICIENT_FUNDS');

  assert.equal((await pay(1, 'h-1')).statusCode, 409);
  assert.equal(await balance(), 70_000);
});

test('requêtes invalides : 400 ou 404, sans effet', async (t) => {
  const { app, pay, get, balance } = await api(t);

  assert.equal((await pay(30_000)).statusCode, 400);
  assert.equal((await pay('30000', 'i-1')).statusCode, 400);
  assert.equal((await pay(10.5, 'i-2')).statusCode, 400);
  const malformed = await app.inject({ method: 'POST', url: '/users', headers: { 'content-type': 'application/json' }, payload: '{' });
  assert.equal(malformed.statusCode, 400);
  assert.equal((await get('/payments/PAY-INCONNU')).statusCode, 404);
  assert.equal(await balance(), 100_000);
});

test('la simulation de panne est ignorée si elle n\'est pas activée', async (t) => {
  const { pay } = await api(t);

  assert.equal((await pay(30_000, 's-1', { 'x-simulate-failure': 'true' })).statusCode, 201);
});

test('E. panne simulée par HTTP : 500, aucun débit, référence consultable', async (t) => {
  const { pay, get, balance } = await api(t, true);

  const failed = await pay(30_000, 's-2', { 'x-simulate-failure': 'true' });

  assert.equal(failed.statusCode, 500);
  assert.equal(failed.json().error.code, 'PROCESSING_ERROR');
  assert.equal(failed.json().error.cause, undefined);
  assert.equal(await balance(), 100_000);
  const found = await get(`/payments/${failed.json().error.reference}`);
  assert.equal(found.json().payment.status, 'FAILED');
});

test('la page web est servie', async (t) => {
  const { app } = await api(t);

  for (const url of ['/', '/app.js', '/style.css', '/api', '/api.js', '/api-tests.js', '/api.css', '/fonts/Nunito_700Bold.ttf']) {
    assert.equal((await app.inject(url)).statusCode, 200, url);
  }
});
