// Joue les scénarios A à E à travers l'API HTTP, sur un serveur temporaire et une base en mémoire.
import { randomBytes } from 'node:crypto';
import { createAccountService } from '../src/account-service.ts';
import { buildApp } from '../src/app.ts';
import { openDatabase } from '../src/db.ts';
import { createPaymentService } from '../src/payment-service.ts';

const db = openDatabase(':memory:');
const app = buildApp({
  service: createPaymentService(db),
  accounts: createAccountService(db),
  allowFailureSimulation: true,
});
const base = await app.listen({ port: 0, host: '127.0.0.1' });

async function call(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  return { status: response.status, data: (await response.json()) as any, cookie };
}

/** Crée un compte avec un mot de passe jetable et renvoie le cookie de session. */
const createUser = async (initialBalance: number) =>
  (await call('/users', { name: 'Loïc Biesseme', initialBalance, password: randomBytes(12).toString('base64url') })).cookie;

const pay = (cookie: string, amount: number, key: string, extra: Record<string, string> = {}) =>
  call('/payments', { amount }, { cookie, 'Idempotency-Key': key, ...extra });

const describe = ({ status, data }: Awaited<ReturnType<typeof call>>) => {
  const payment = data.payment;
  const outcome = payment ? `${payment.status} ${payment.failureReason ?? ''}`.trim() : data.error.code;
  return `HTTP ${status} · ${outcome} · ${data.payment?.reference ?? data.error?.reference}${data.replayed ? ' · rejoué' : ''}`;
};

const balance = async (cookie: string) => (await call('/me/balance', undefined, { cookie })).data.balance as number;

async function scenario(title: string, initial: number, play: (cookie: string) => Promise<void>) {
  console.log(`\n${title} (solde initial : ${initial} FCFA)`);
  const cookie = await createUser(initial);
  await play(cookie);
  const history = (await call('/me/payments', undefined, { cookie })).data.payments;
  console.log(`  Solde final : ${await balance(cookie)} FCFA · ${history.length} paiement(s) dans l'historique`);
}

try {
  await scenario('A. Paiement normal de 30000', 100_000, async (cookie) => {
    const result = await pay(cookie, 30_000, 'a-1');
    console.log(`  ${describe(result)}`);
    const found = await call(`/payments/${result.data.payment.reference}`, undefined, { cookie });
    console.log(`  Consultation par référence : ${found.data.events.map((e: any) => e.status).join(' puis ')}`);
  });

  await scenario('B. Solde insuffisant, tentative de 35000', 20_000, async (cookie) => {
    console.log(`  ${describe(await pay(cookie, 35_000, 'b-1'))}`);
  });

  await scenario('C. Même demande envoyée 5 fois (30000)', 100_000, async (cookie) => {
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(cookie, 30_000, 'c-1')));
    for (const result of results) console.log(`  ${describe(result)}`);
  });

  await scenario('D. Demandes simultanées de 80000 et 50000', 100_000, async (cookie) => {
    const results = await Promise.all([pay(cookie, 80_000, 'd-1'), pay(cookie, 50_000, 'd-2')]);
    for (const result of results) console.log(`  ${describe(result)}`);
  });

  await scenario('E. Panne après le débit', 100_000, async (cookie) => {
    console.log(`  ${describe(await pay(cookie, 30_000, 'e-1', { 'X-Simulate-Failure': 'true' }))}`);
    console.log(`  Solde après la panne : ${await balance(cookie)} FCFA`);
    console.log(`  Nouvelle tentative, nouvelle clé : ${describe(await pay(cookie, 30_000, 'e-2'))}`);
  });
} finally {
  await app.close();
  db.close();
}
