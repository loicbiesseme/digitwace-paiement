import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DomainError } from '../src/errors.ts';
import { seedUser, setup } from './helpers.ts';

const withCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code;

test('A. paiement normal : enregistré, solde mis à jour', () => {
  const { service, user, pay, balance } = setup(100_000);

  const { payment, replayed } = pay(30_000, 'a-1');

  assert.equal(replayed, false);
  assert.equal(payment.status, 'SUCCEEDED');
  assert.equal(payment.balanceAfter, 70_000);
  assert.equal(balance(), 70_000);
  assert.deepEqual(service.getPayment(payment.reference).events.map((e) => e.status), ['PENDING', 'SUCCEEDED']);
  assert.deepEqual(service.listPayments(user.id).map((p) => p.reference), [payment.reference]);
});

test('B. solde insuffisant : paiement FAILED, solde intact', () => {
  const { service, user, pay, balance } = setup(20_000);

  const { payment } = pay(35_000, 'b-1');

  assert.equal(payment.status, 'FAILED');
  assert.equal(payment.failureReason, 'INSUFFICIENT_FUNDS');
  assert.equal(balance(), 20_000);
  assert.equal(service.listPayments(user.id).length, 1);
});

test('payer exactement tout le solde est autorisé, 1 FCFA de plus ne passe pas', () => {
  const { pay, balance } = setup(20_000);

  assert.equal(pay(20_000, 'k-1').payment.status, 'SUCCEEDED');
  assert.equal(pay(1, 'k-2').payment.status, 'FAILED');
  assert.equal(balance(), 0);
});

test('C. la même demande répétée ne débite qu\'une fois', () => {
  const { service, user, pay, balance } = setup(100_000);

  const results = Array.from({ length: 5 }, () => pay(30_000, 'c-1'));

  assert.equal(new Set(results.map((r) => r.payment.reference)).size, 1);
  assert.deepEqual(results.map((r) => r.replayed), [false, true, true, true, true]);
  assert.equal(balance(), 70_000);
  assert.equal(service.listPayments(user.id).length, 1);
});

test('C. une demande identique conclut le paiement entre ses deux étapes : un seul débit', () => {
  const { service, user, pay, balance } = setup(100_000);
  let other: ReturnType<typeof pay> | undefined;

  const first = pay(30_000, 'c-3', { beforeSettle: () => { other = pay(30_000, 'c-3'); } });

  assert.equal(other?.replayed, false);
  assert.equal(first.replayed, true);
  assert.equal(first.payment.reference, other?.payment.reference);
  assert.equal(service.listPayments(user.id).length, 1);
  assert.equal(balance(), 70_000);
});

test('C. même clé avec un autre montant : refusé sans débit', () => {
  const { pay, balance } = setup(100_000);
  pay(30_000, 'c-2');

  assert.throws(() => pay(40_000, 'c-2'), withCode('IDEMPOTENCY_CONFLICT'));
  assert.equal(balance(), 70_000);
});

test('C. la clé est propre à chaque utilisateur', () => {
  const { db, service, pay } = setup(100_000);
  const other = seedUser(db, 50_000);

  const first = pay(10_000, 'commune');
  const second = service.createPayment({ userId: other.id, amount: 10_000, idempotencyKey: 'commune' });

  assert.notEqual(first.payment.reference, second.payment.reference);
  assert.equal(service.getUser(other.id).balance, 40_000);
});

test('E. panne après le débit : débit annulé, paiement FAILED', () => {
  const { service, user, pay, balance } = setup(100_000);
  const crash = { afterDebit: () => { throw new Error('panne'); } };

  assert.throws(() => pay(30_000, 'e-1', crash), withCode('PROCESSING_ERROR'));

  assert.equal(balance(), 100_000);
  const [payment] = service.listPayments(user.id);
  assert.equal(payment?.status, 'FAILED');
  assert.equal(payment?.failureReason, 'PROCESSING_ERROR');

  // Rejouer la même clé rend le même échec ; une nouvelle clé permet de réessayer.
  assert.equal(pay(30_000, 'e-1').payment.status, 'FAILED');
  assert.equal(balance(), 100_000);
  assert.equal(pay(30_000, 'e-2').payment.status, 'SUCCEEDED');
  assert.equal(balance(), 70_000);
});

test('E. paiement resté PENDING (arrêt brutal) : repris une seule fois par la même demande', () => {
  const { db, service, user, pay, balance } = setup(100_000);
  // La panne survient et la base refuse aussi d'écrire l'échec : le paiement reste PENDING.
  db.exec(`CREATE TRIGGER block_failure BEFORE UPDATE ON payments WHEN NEW.status = 'FAILED'
           BEGIN SELECT RAISE(ABORT, 'base indisponible'); END`);
  assert.throws(() => pay(30_000, 'e-3', { afterDebit: () => { throw new Error('panne'); } }));
  assert.equal(service.listPayments(user.id)[0]?.status, 'PENDING');
  assert.equal(balance(), 100_000);
  db.exec('DROP TRIGGER block_failure');

  assert.equal(pay(30_000, 'e-3').payment.status, 'SUCCEEDED');
  assert.equal(pay(30_000, 'e-3').replayed, true);
  assert.equal(balance(), 70_000);
});

test('les montants non entiers, nuls, négatifs ou textuels sont refusés', () => {
  const { service, user, pay, balance } = setup(100_000);

  for (const amount of [0, -5, 10.5, '1000', Number.NaN, Infinity, 1e15, null, undefined]) {
    assert.throws(() => pay(amount, 'v-1'), withCode('VALIDATION_ERROR'), `montant ${String(amount)}`);
  }
  assert.equal(balance(), 100_000);
  assert.equal(service.listPayments(user.id).length, 0);
});

test('utilisateur ou référence inconnus', () => {
  const { service } = setup();

  assert.throws(() => service.getUser('inconnu'), withCode('USER_NOT_FOUND'));
  assert.throws(() => service.listPayments('inconnu'), withCode('USER_NOT_FOUND'));
  assert.throws(() => service.getPayment('PAY-INCONNU'), withCode('PAYMENT_NOT_FOUND'));
  assert.throws(
    () => service.createPayment({ userId: 'inconnu', amount: 1, idempotencyKey: 'x' }),
    withCode('USER_NOT_FOUND'),
  );
});

test('la base refuse un solde négatif et une référence en double', () => {
  const { db, pay } = setup(100_000);
  pay(1_000, 'db-1');
  pay(1_000, 'db-2');

  assert.throws(() => db.exec('UPDATE users SET balance = -1'), /CHECK constraint/);
  assert.throws(() => db.exec("UPDATE payments SET reference = 'PAY-IDENTIQUE'"), /UNIQUE constraint/);
});
