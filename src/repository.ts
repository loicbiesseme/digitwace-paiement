import type { Database } from './database.ts';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';
export type FailureReason = 'INSUFFICIENT_FUNDS' | 'PROCESSING_ERROR';

export interface User {
  id: string;
  username: string;
  name: string;
  balance: number;
  createdAt: string;
}

export interface Payment {
  id: number;
  reference: string;
  userId: string;
  idempotencyKey: string;
  amount: number;
  description: string;
  status: PaymentStatus;
  failureReason: FailureReason | null;
  balanceAfter: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentEvent {
  status: PaymentStatus;
  reason: FailureReason | null;
  at: string;
}

// L'empreinte du mot de passe est volontairement absente : elle ne sort que par findCredentials.
const USER_COLUMNS = 'users.id, username, name, balance, created_at AS createdAt';
const PAYMENT_COLUMNS = `
  id, reference, user_id AS userId, idempotency_key AS idempotencyKey, amount, description, status,
  failure_reason AS failureReason, balance_after AS balanceAfter,
  created_at AS createdAt, updated_at AS updatedAt`;

/** Accès aux données. Aucune règle métier ici, uniquement du SQL paramétré. */
export function createRepository(db: Database) {
  // node:sqlite renvoie des objets sans prototype : on les recopie en objets ordinaires.
  const one = <T>(row: unknown) => (row ? ({ ...(row as object) } as T) : undefined);
  const many = <T>(rows: unknown[]) => rows.map((row) => ({ ...(row as object) }) as T);

  const addEvent = (paymentId: number, status: PaymentStatus, reason: FailureReason | null, at: string) => {
    db.prepare('INSERT INTO payment_events (payment_id, status, reason, created_at) VALUES (?, ?, ?, ?)')
      .run(paymentId, status, reason, at);
  };

  const findPayment = (where: string, ...values: (string | number)[]) =>
    one<Payment>(db.prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE ${where}`).get(...values));

  return {
    insertUser(user: User, passwordHash: string) {
      db.prepare(
        'INSERT INTO users (id, username, name, balance, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(user.id, user.username, user.name, user.balance, passwordHash, user.createdAt);
    },

    findUser: (id: string) => one<User>(db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id)),

    usernameExists: (username: string) =>
      db.prepare('SELECT 1 FROM users WHERE username = ?').get(username) !== undefined,

    findCredentials: (username: string) =>
      one<{ id: string; passwordHash: string }>(
        db.prepare('SELECT id, password_hash AS passwordHash FROM users WHERE username = ?').get(username),
      ),

    insertSession(tokenHash: string, userId: string, expiresAt: string) {
      db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash, userId, expiresAt);
    },

    findSessionUser: (tokenHash: string, now: string) =>
      one<User>(
        db
          .prepare(
            `SELECT ${USER_COLUMNS} FROM sessions JOIN users ON users.id = sessions.user_id
             WHERE token_hash = ? AND expires_at > ?`,
          )
          .get(tokenHash, now),
      ),

    deleteSession(tokenHash: string) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    },

    deleteExpiredSessions(now: string) {
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    },

    findLoginAttempts: (username: string) =>
      one<{ attempts: number; lockedUntil: string | null }>(
        db
          .prepare('SELECT attempts, locked_until AS lockedUntil FROM login_attempts WHERE username = ?')
          .get(username),
      ),

    saveLoginAttempts(username: string, attempts: number, lockedUntil: string | null) {
      db.prepare(
        `INSERT INTO login_attempts (username, attempts, locked_until) VALUES (?, ?, ?)
         ON CONFLICT (username) DO UPDATE SET attempts = excluded.attempts, locked_until = excluded.locked_until`,
      ).run(username, attempts, lockedUntil);
    },

    clearLoginAttempts(username: string) {
      db.prepare('DELETE FROM login_attempts WHERE username = ?').run(username);
    },

    /** Débit conditionnel : ne modifie rien si le solde est insuffisant. */
    debit(userId: string, amount: number): boolean {
      const result = db
        .prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?')
        .run(amount, userId, amount);
      return Number(result.changes) === 1;
    },

    /** Crédit conditionnel : ne modifie rien si le solde dépassait le plafond. */
    credit(userId: string, amount: number, maxBalance: number): boolean {
      const result = db
        .prepare('UPDATE users SET balance = balance + ? WHERE id = ? AND balance <= ?')
        .run(amount, userId, maxBalance - amount);
      return Number(result.changes) === 1;
    },

    insertPendingPayment(input: {
      reference: string;
      userId: string;
      idempotencyKey: string;
      amount: number;
      description: string;
      at: string;
    }): Payment {
      const result = db
        .prepare(
          `INSERT INTO payments
             (reference, user_id, idempotency_key, amount, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
        )
        .run(input.reference, input.userId, input.idempotencyKey, input.amount, input.description, input.at, input.at);
      const id = Number(result.lastInsertRowid);
      addEvent(id, 'PENDING', null, input.at);
      return findPayment('id = ?', id)!;
    },

    findPaymentById: (id: number) => findPayment('id = ?', id),
    findPaymentByReference: (reference: string) => findPayment('reference = ?', reference),
    findPaymentByKey: (userId: string, key: string) =>
      findPayment('user_id = ? AND idempotency_key = ?', userId, key),

    listPayments: (userId: string) =>
      many<Payment>(
        db.prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE user_id = ? ORDER BY id DESC`).all(userId),
      ),

    listEvents: (paymentId: number) =>
      many<PaymentEvent>(
        db
          .prepare('SELECT status, reason, created_at AS at FROM payment_events WHERE payment_id = ? ORDER BY id')
          .all(paymentId),
      ),

    /** Un paiement ne quitte PENDING qu'une seule fois. */
    settlePayment(
      id: number,
      outcome: { status: 'SUCCEEDED'; balanceAfter: number } | { status: 'FAILED'; reason: FailureReason },
      at: string,
    ): boolean {
      const reason = outcome.status === 'FAILED' ? outcome.reason : null;
      const balanceAfter = outcome.status === 'SUCCEEDED' ? outcome.balanceAfter : null;
      const result = db
        .prepare(
          `UPDATE payments SET status = ?, failure_reason = ?, balance_after = ?, updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
        )
        .run(outcome.status, reason, balanceAfter, at, id);
      if (Number(result.changes) !== 1) return false;
      addEvent(id, outcome.status, reason, at);
      return true;
    },
  };
}
