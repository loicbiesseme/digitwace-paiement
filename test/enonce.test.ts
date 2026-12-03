// Les cinq scénarios de l'énoncé, avec ses montants, de bout en bout : vrai serveur HTTP et client HTTP.
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { createAccountService } from '../src/account-service.ts';
import { buildApp } from '../src/app.ts';
import { openDatabase } from '../src/db.ts';
import { createPaymentService } from '../src/payment-service.ts';

/** Démarre l'application et crée un utilisateur disposant de `initialBalance`. */
async function userWith(t: TestContext, initialBalance: number) {
  const db = openDatabase(':memory:');
  const app = buildApp({
    service: createPaymentService(db),
    accounts: createAccountService(db),
    allowFailureSimulation: true,
  });
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await app.close();
    db.close();
  });

  let cookie = '';
  async function call(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await response.json()) as any;
    return { status: response.status, data, setCookie: response.headers.get('set-cookie') };
  }

  const created = await call('/users', { name: 'Loïc Biesseme', initialBalance, password: 'mot-de-passe-de-test' });
  assert.equal(created.status, 201);
  cookie = created.setCookie!.split(';')[0]!;

  return {
    pay: (amount: number, key: string, headers: Record<string, string> = {}) =>
      call('/payments', { amount }, { 'Idempotency-Key': key, ...headers }),
    find: async (reference: string) => (await call(`/payments/${reference}`)).data,
    history: async () => (await call('/me/payments')).data.payments as any[],
    balance: async () => (await call('/me/balance')).data.balance as number,
  };
}

test('Scénario A, paiement normal : 100000, paiement de 30000, enregistré et solde à 70000', async (t) => {
  const user = await userWith(t, 100_000);

  const paid = await user.pay(30_000, 'a');

  assert.equal(paid.status, 201);
  const { reference } = paid.data.payment;
  const found = await user.find(reference);
  assert.equal(found.payment.amount, 30_000);
  assert.equal(found.payment.status, 'SUCCEEDED');
  assert.deepEqual(found.events.map((e: any) => e.status), ['PENDING', 'SUCCEEDED']);
  assert.deepEqual((await user.history()).map((p) => p.reference), [reference]);
  assert.equal(await user.balance(), 70_000);
});

test('Scénario B, solde insuffisant : 20000, tentative de 35000, refusée sans débit', async (t) => {
  const user = await userWith(t, 20_000);

  const refused = await user.pay(35_000, 'b');

  assert.equal(refused.status, 422);
  assert.equal(refused.data.error.code, 'INSUFFICIENT_FUNDS');
  assert.equal((await user.find(refused.data.error.reference)).payment.status, 'FAILED');
  assert.equal(await user.balance(), 20_000);
});

test('Scénario C, demande répétée : envoyée plusieurs fois, un seul débit', async (t) => {
  const user = await userWith(t, 100_000);

  // D'abord cinq envois en même temps, puis un renvoi plus tard.
  const burst = await Promise.all(Array.from({ length: 5 }, () => user.pay(30_000, 'c')));
  const later = await user.pay(30_000, 'c');
  const answers = [...burst, later];

  assert.equal(answers.filter((r) => r.status === 201).length, 1);
  assert.equal(answers.filter((r) => r.status === 200 && r.data.replayed).length, 5);
  assert.equal(new Set(answers.map((r) => r.data.payment.reference)).size, 1);
  assert.equal((await user.history()).length, 1);
  assert.equal(await user.balance(), 70_000);
});

for (const [first, second] of [[80_000, 50_000], [50_000, 80_000]] as const) {
  test(`Scénario D, demandes simultanées : 100000, ${first} et ${second}, une seule réussit`, async (t) => {
    const user = await userWith(t, 100_000);

    const answers = await Promise.all([user.pay(first, 'd-1'), user.pay(second, 'd-2')]);

    assert.deepEqual(answers.map((r) => r.status).sort(), [201, 422]);
    const history = await user.history();
    assert.deepEqual(history.map((p) => p.status).sort(), ['FAILED', 'SUCCEEDED']);
    assert.equal(new Set(history.map((p) => p.reference)).size, 2);
    const debited = history.find((p) => p.status === 'SUCCEEDED').amount;
    assert.equal(await user.balance(), 100_000 - debited);
  });
}

test('Scénario E, erreur pendant le traitement : débit annulé, données cohérentes', async (t) => {
  const user = await userWith(t, 100_000);

  const failed = await user.pay(30_000, 'e', { 'X-Simulate-Failure': 'true' });

  assert.equal(failed.status, 500);
  assert.equal(failed.data.error.code, 'PROCESSING_ERROR');
  const found = await user.find(failed.data.error.reference);
  assert.equal(found.payment.status, 'FAILED');
  assert.deepEqual(found.events.map((e: any) => e.status), ['PENDING', 'FAILED']);
  assert.equal(await user.balance(), 100_000);

  // Le système reste utilisable : une nouvelle demande aboutit.
  assert.equal((await user.pay(30_000, 'e-bis')).status, 201);
  assert.equal(await user.balance(), 70_000);
});
