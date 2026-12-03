// Contrat de base de données commun aux deux environnements : Node.js (node:sqlite) et
// Cloudflare Workers (SQLite d'un Durable Object). Ce fichier n'importe rien de spécifique à l'un d'eux.

type Value = string | number | null;

export interface Statement {
  run(...values: Value[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...values: Value[]): unknown;
  all(...values: Value[]): unknown[];
}

export interface Database {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
  /** Fourni quand la plateforme gère elle-même les transactions (Cloudflare). */
  transactionSync?<T>(work: () => T): T;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  balance        INTEGER NOT NULL CHECK (balance >= 0),
  password_hash  TEXT NOT NULL,
  created_at     TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  expires_at  TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS login_attempts (
  username      TEXT PRIMARY KEY,
  attempts      INTEGER NOT NULL,
  locked_until  TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS payments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reference       TEXT NOT NULL UNIQUE,
  user_id         TEXT NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL,
  amount          INTEGER NOT NULL CHECK (amount > 0),
  description     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  failure_reason  TEXT CHECK (failure_reason IN ('INSUFFICIENT_FUNDS', 'PROCESSING_ERROR')),
  balance_after   INTEGER,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
) STRICT;

CREATE TABLE IF NOT EXISTS payment_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id  INTEGER NOT NULL REFERENCES payments(id),
  status      TEXT NOT NULL,
  reason      TEXT,
  created_at  TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id, id);
CREATE INDEX IF NOT EXISTS idx_events_payment ON payment_events (payment_id, id);
`;

/**
 * Exécute `work` dans une transaction. Avec node:sqlite, BEGIN IMMEDIATE prend le verrou d'écriture
 * dès le départ : deux traitements ne peuvent jamais lire puis débiter le même solde en parallèle.
 * `work` est volontairement synchrone : aucune autre requête ne peut s'intercaler.
 */
export function transaction<T>(db: Database, work: () => T): T {
  if (db.transactionSync) return db.transactionSync(work);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite a déjà annulé la transaction : on conserve l'erreur d'origine.
    }
    throw error;
  }
}
