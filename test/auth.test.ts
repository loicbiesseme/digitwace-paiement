import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  createAccountService,
  LOCK_DURATION_MS,
  MAX_LOGIN_ATTEMPTS,
  SESSION_DURATION_MS,
} from '../src/account-service.ts';
import { openDatabase } from '../src/db.ts';
import { DomainError } from '../src/errors.ts';

const PASSWORD = 'mot-de-passe-de-test';
const withCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code;

async function setup(t: TestContext) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const time = { now: Date.parse('2026-01-01T00:00:00Z') };
  const accounts = createAccountService(db, () => time.now);
  const { user, token } = await accounts.register({ name: 'Loïc Biesseme', initialBalance: 100_000, password: PASSWORD });
  const login = (password: string, username = user.username) => accounts.login({ username, password });
  return { db, accounts, user, token, login, time };
}

test('inscription : identifiant court généré, solde initial, mot de passe jamais stocké en clair', async (t) => {
  const { db, user } = await setup(t);

  assert.match(user.username, /^loic-\d{4}$/);
  assert.equal(user.balance, 100_000);
  assert.equal('passwordHash' in user, false);
  const stored = db.prepare('SELECT password_hash AS hash FROM users').get() as { hash: string };
  assert.match(stored.hash, /^scrypt\$/);
  assert.equal(stored.hash.includes(PASSWORD), false);
});

test('inscription refusée : mot de passe trop court ou solde invalide', async (t) => {
  const { accounts } = await setup(t);
  const register = (initialBalance: unknown, password: unknown) =>
    accounts.register({ name: 'Loïc', initialBalance, password });

  await assert.rejects(register(1000, 'court'), withCode('VALIDATION_ERROR'));
  await assert.rejects(register(1000, undefined), withCode('VALIDATION_ERROR'));
  await assert.rejects(register(-1, PASSWORD), withCode('VALIDATION_ERROR'));
});

test('connexion : bon mot de passe accepté, même réponse pour mot de passe ou identifiant faux', async (t) => {
  const { accounts, user, login } = await setup(t);

  const session = await login(PASSWORD, user.username.toUpperCase());
  assert.equal(accounts.authenticate(session.token).id, user.id);
  await assert.rejects(login('mauvais-mot-de-passe'), withCode('INVALID_CREDENTIALS'));
  await assert.rejects(login(PASSWORD, 'inconnu-0000'), withCode('INVALID_CREDENTIALS'));
});

test('blocage après 5 échecs, levé après le délai', async (t) => {
  const { login, time } = await setup(t);

  for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i++) {
    await assert.rejects(login('mauvais-mot-de-passe'), withCode('INVALID_CREDENTIALS'));
  }
  await assert.rejects(login(PASSWORD), withCode('TOO_MANY_ATTEMPTS'));

  time.now += LOCK_DURATION_MS + 1;
  await login(PASSWORD);
});

test('20 essais en parallèle : seuls 5 mots de passe sont réellement vérifiés', async (t) => {
  const { login } = await setup(t);

  const results = await Promise.allSettled(Array.from({ length: 20 }, () => login('mauvais-mot-de-passe')));
  const codes = results.map((r) => (r.status === 'rejected' ? (r.reason as DomainError).code : 'ACCEPTED'));

  assert.equal(codes.filter((c) => c === 'INVALID_CREDENTIALS').length, MAX_LOGIN_ATTEMPTS);
  assert.equal(codes.filter((c) => c === 'TOO_MANY_ATTEMPTS').length, 20 - MAX_LOGIN_ATTEMPTS);
});

test('session : expire, se ferme à la déconnexion, jeton non stocké en clair', async (t) => {
  const { db, accounts, token, login, time } = await setup(t);
  const stored = db.prepare('SELECT token_hash AS hash FROM sessions').get() as { hash: string };
  assert.notEqual(stored.hash, token);

  time.now += SESSION_DURATION_MS + 1;
  assert.throws(() => accounts.authenticate(token), withCode('AUTHENTICATION_REQUIRED'));

  const fresh = await login(PASSWORD);
  accounts.logout(fresh.token);
  assert.throws(() => accounts.authenticate(fresh.token), withCode('AUTHENTICATION_REQUIRED'));
});
