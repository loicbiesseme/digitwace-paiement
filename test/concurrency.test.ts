import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setup } from './helpers.ts';

const WORKER = fileURLToPath(new URL('./concurrency-worker.ts', import.meta.url));

interface Message {
  type: 'ready' | 'holding' | 'result';
  status?: string;
  reference?: string;
  replayed?: boolean;
  error?: string;
}

function fileSetup(t: TestContext, initialBalance: number) {
  const dir = mkdtempSync(join(tmpdir(), 'paiement-'));
  const dbPath = join(dir, 'test.db');
  const context = setup(initialBalance, dbPath);
  const children: ChildProcess[] = [];
  t.after(() => {
    for (const child of children) child.kill();
    context.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function start(amount: number, key: string, holdMs = 0) {
    const args = JSON.stringify({ dbPath, userId: context.user.id, amount, key, holdMs });
    const child = fork(WORKER, [args], { execArgv: ['--import', 'tsx', '--no-warnings'] });
    children.push(child);
    const waitFor = (type: Message['type']) =>
      new Promise<Message>((resolve, reject) => {
        child.on('message', (message: Message) => message.type === type && resolve(message));
        child.once('exit', (code) => reject(new Error(`processus arrêté (code ${code}) avant "${type}"`)));
      });
    const ready = waitFor('ready');
    const holding = holdMs ? waitFor('holding') : undefined;
    const result = waitFor('result');
    // Un processus tué volontairement ne rend pas de résultat : ce rejet-là est attendu.
    result.catch(() => {});
    return { ready, holding, result, go: () => child.send('go'), kill: () => child.kill('SIGKILL'), child };
  }

  return { ...context, start };
}

async function race(workers: ReturnType<ReturnType<typeof fileSetup>['start']>[]) {
  await Promise.all(workers.map((w) => w.ready));
  for (const worker of workers) worker.go();
  const results = await Promise.all(workers.map((w) => w.result));
  assert.deepEqual(results.filter((r) => r.error), []);
  return results;
}

test('D. 80000 et 50000 en même temps sur 100000 : un seul paiement réussit', async (t) => {
  const { service, user, start, balance } = fileSetup(t, 100_000);

  const results = await race([start(80_000, 'd-1'), start(50_000, 'd-2')]);

  assert.deepEqual(results.map((r) => r.status).sort(), ['FAILED', 'SUCCEEDED']);
  const succeeded = service.listPayments(user.id).filter((p) => p.status === 'SUCCEEDED');
  assert.equal(succeeded.length, 1);
  assert.equal(balance(), 100_000 - succeeded[0]!.amount);
});

test('D. collision forcée : le second attend le verrou puis voit le solde à jour', async (t) => {
  const { start, balance } = fileSetup(t, 100_000);
  const first = start(80_000, 'f-1', 500);
  const second = start(50_000, 'f-2');
  await Promise.all([first.ready, second.ready]);

  first.go();
  await first.holding; // le premier a débité mais n'a pas encore validé
  assert.equal(balance(), 100_000, 'un débit non validé reste invisible');
  second.go();

  assert.equal((await first.result).status, 'SUCCEEDED');
  assert.equal((await second.result).status, 'FAILED');
  assert.equal(balance(), 20_000);
});

test('E. processus tué après le débit, avant validation : rien n\'est débité, la demande se reprend', async (t) => {
  const { service, user, pay, start, balance } = fileSetup(t, 100_000);
  const worker = start(30_000, 'crash', 30_000);
  await worker.ready;
  worker.go();
  await worker.holding;

  const exited = new Promise((resolve) => worker.child.once('exit', resolve));
  worker.kill();
  await exited;

  assert.equal(balance(), 100_000);
  assert.equal(service.listPayments(user.id)[0]?.status, 'PENDING');
  assert.equal(pay(30_000, 'crash').payment.status, 'SUCCEEDED');
  assert.equal(service.listPayments(user.id).length, 1);
  assert.equal(balance(), 70_000);
});

test('C + D. la même demande envoyée par 6 processus : un seul débit', async (t) => {
  const { service, user, start, balance } = fileSetup(t, 100_000);

  const results = await race(Array.from({ length: 6 }, () => start(30_000, 'same')));

  assert.equal(new Set(results.map((r) => r.reference)).size, 1);
  assert.ok(results.every((r) => r.status === 'SUCCEEDED'));
  assert.equal(results.filter((r) => !r.replayed).length, 1);
  assert.equal(service.listPayments(user.id).length, 1);
  assert.equal(balance(), 70_000);
});

test('D. 8 paiements concurrents : le solde reste exact et jamais négatif', async (t) => {
  const { service, user, start, balance } = fileSetup(t, 100_000);

  const results = await race(Array.from({ length: 8 }, (_, i) => start(30_000, `m-${i}`)));

  assert.equal(results.filter((r) => r.status === 'SUCCEEDED').length, 3);
  assert.equal(results.filter((r) => r.status === 'FAILED').length, 5);
  assert.equal(service.listPayments(user.id).length, 8);
  assert.equal(balance(), 10_000);
});
