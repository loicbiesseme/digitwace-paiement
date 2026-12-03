import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { type Database, transaction } from './database.ts';
import { DomainError } from './errors.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { createRepository, type User } from './repository.ts';
import { parseInitialBalance, parseName, parseNewPassword } from './validation.ts';

export const SESSION_DURATION_MS = 60 * 60 * 1000;
export const MAX_LOGIN_ATTEMPTS = 5;
export const LOCK_DURATION_MS = 5 * 60 * 1000;

export interface Session {
  user: User;
  token: string;
}

export type AccountService = ReturnType<typeof createAccountService>;

/** Identifiant court et lisible : premier mot du nom, puis 4 chiffres. */
function generateUsername(name: string, digits: number): string {
  const firstWord = name.split(/\s+/)[0]!;
  const base = firstWord.normalize('NFD').toLowerCase().replace(/[^a-z]/g, '').slice(0, 10) || 'client';
  return `${base}-${String(randomInt(10 ** digits)).padStart(digits, '0')}`;
}

/** Seule l'empreinte du jeton est stockée : une fuite de la base ne donne aucune session. */
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function createAccountService(db: Database, clock: () => number = Date.now) {
  const repo = createRepository(db);
  const iso = (time: number) => new Date(time).toISOString();
  // Vérifié quand l'identifiant n'existe pas, pour que la durée de réponse ne le révèle pas.
  const decoyHash = hashPassword(randomBytes(16).toString('hex'));

  function openSession(user: User): Session {
    const token = randomBytes(32).toString('base64url');
    transaction(db, () => {
      repo.deleteExpiredSessions(iso(clock()));
      repo.insertSession(hashToken(token), user.id, iso(clock() + SESSION_DURATION_MS));
    });
    return { user, token };
  }

  /**
   * Compte la tentative AVANT de vérifier le mot de passe : des essais envoyés en parallèle
   * ne peuvent donc pas dépasser la limite.
   */
  function reserveAttempt(username: string) {
    transaction(db, () => {
      const now = clock();
      const record = repo.findLoginAttempts(username);
      const lockedUntil = record?.lockedUntil ? Date.parse(record.lockedUntil) : null;
      if (lockedUntil !== null && lockedUntil > now) {
        throw new DomainError('TOO_MANY_ATTEMPTS', 429, 'Trop d\'essais. Réessayez dans quelques minutes.', {
          retryAfterSeconds: Math.ceil((lockedUntil - now) / 1000),
        });
      }
      const attempts = (lockedUntil === null ? (record?.attempts ?? 0) : 0) + 1;
      repo.saveLoginAttempts(username, attempts, attempts >= MAX_LOGIN_ATTEMPTS ? iso(now + LOCK_DURATION_MS) : null);
    });
  }

  return {
    async register(input: { name: unknown; initialBalance: unknown; password: unknown }): Promise<Session> {
      const name = parseName(input.name);
      const balance = parseInitialBalance(input.initialBalance);
      const passwordHash = await hashPassword(parseNewPassword(input.password));

      const user = transaction(db, () => {
        let digits = 4;
        let username = generateUsername(name, digits);
        // Après plusieurs collisions, on allonge le suffixe.
        for (let tries = 1; repo.usernameExists(username); tries++) {
          if (tries % 10 === 0) digits++;
          username = generateUsername(name, digits);
        }
        const created = { id: randomUUID(), username, name, balance, createdAt: iso(clock()) };
        repo.insertUser(created, passwordHash);
        return created;
      });
      return openSession(user);
    },

    async login(input: { username: unknown; password: unknown }): Promise<Session> {
      const refused = () => new DomainError('INVALID_CREDENTIALS', 401, 'Identifiant ou mot de passe incorrect.');
      const { username, password } = input;
      if (typeof username !== 'string' || typeof password !== 'string') throw refused();
      const normalized = username.trim().toLowerCase();
      if (!/^[a-z]+-\d{4,12}$/.test(normalized) || password.length > 128) throw refused();

      reserveAttempt(normalized);
      const credentials = repo.findCredentials(normalized);
      const valid = await verifyPassword(password, credentials?.passwordHash ?? (await decoyHash));
      if (!credentials || !valid) throw refused();

      repo.clearLoginAttempts(normalized);
      return openSession(repo.findUser(credentials.id)!);
    },

    /** Utilisateur correspondant à un jeton de session valide. */
    authenticate(token: string | undefined): User {
      const user = token ? repo.findSessionUser(hashToken(token), iso(clock())) : undefined;
      if (!user) throw new DomainError('AUTHENTICATION_REQUIRED', 401, 'Connexion requise.');
      return user;
    },

    logout(token: string | undefined) {
      if (token) repo.deleteSession(hashToken(token));
    },
  };
}
