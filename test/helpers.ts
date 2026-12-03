import { randomUUID } from 'node:crypto';
import { type Database, openDatabase } from '../src/db.ts';
import { createPaymentService } from '../src/payment-service.ts';
import { createRepository } from '../src/repository.ts';

/** Utilisateur inséré directement, sans mot de passe utilisable : suffisant pour tester les paiements. */
export function seedUser(db: Database, balance: number) {
  const id = randomUUID();
  const user = { id, username: `test-${id}`, name: 'Loïc Biesseme', balance, createdAt: new Date().toISOString() };
  createRepository(db).insertUser(user, '!');
  return user;
}

export function setup(initialBalance = 100_000, path = ':memory:') {
  const db = openDatabase(path);
  const service = createPaymentService(db);
  const user = seedUser(db, initialBalance);
  const pay = (amount: unknown, idempotencyKey: string, hooks = {}) =>
    service.createPayment({ userId: user.id, amount, idempotencyKey }, hooks);
  const balance = () => service.getUser(user.id).balance;
  return { db, service, user, pay, balance };
}
