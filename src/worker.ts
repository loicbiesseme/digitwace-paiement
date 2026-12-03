// Point d'entrée Cloudflare Workers. Les fichiers de public/ sont servis par Cloudflare ;
// les requêtes restantes (l'API) sont confiées à un Durable Object unique, qui possède la base SQLite.
import { createAccountService } from './account-service.ts';
import { type Database, SCHEMA } from './database.ts';
import { createPaymentService } from './payment-service.ts';
import { type ApiResponse, createRoutes, errorResponse, MAX_BODY_BYTES, type Route, SECURITY_HEADERS } from './routes.ts';

// Types réduits à ce qui est utilisé, pour ne pas mélanger les types Workers et Node.js.
interface SqlStorage {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}
interface DurableStorage {
  sql: SqlStorage;
  transactionSync<T>(work: () => T): T;
}
interface Env {
  PAYMENTS: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
  ALLOW_FAILURE_SIMULATION?: string;
  ALLOW_TEST_FUNDS?: string;
}

/** Présente le SQLite d'un Durable Object avec la même interface que node:sqlite. */
function durableDatabase(storage: DurableStorage): Database {
  const rows = (query: string, values: unknown[] = []) => storage.sql.exec(query, ...values).toArray();
  return {
    prepare: (query) => ({
      run: (...values) => {
        rows(query, values);
        const [result] = rows('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid');
        return { changes: Number(result!.changes), lastInsertRowid: Number(result!.lastInsertRowid) };
      },
      get: (...values) => rows(query, values)[0],
      all: (...values) => rows(query, values),
    }),
    exec: (query) => void rows(query),
    close: () => {},
    transactionSync: (work) => storage.transactionSync(work),
  };
}

const toResponse = ({ status, body, headers }: ApiResponse) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'Cache-Control': 'no-store',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
      ...headers,
    },
  });

function match(route: Route, method: string, pathname: string): Record<string, string> | undefined {
  if (route.method !== method) return undefined;
  const expected = route.path.split('/');
  const actual = pathname.split('/');
  if (expected.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, part] of expected.entries()) {
    const value = actual[index]!;
    if (part.startsWith(':') && value) params[part.slice(1)] = decodeURIComponent(value);
    else if (part !== value) return undefined;
  }
  return params;
}

const badRequest = (statusCode: number) => Object.assign(new Error('Requête invalide'), { statusCode });

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw badRequest(413);
  if (!text) return undefined;
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw badRequest(415);
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest(400);
  }
}

/**
 * Une seule instance traite toute l'API : elle exécute les demandes de paiement l'une après l'autre
 * et ses transactions SQLite sont atomiques, comme avec la base locale.
 */
export class PaymentsObject {
  private readonly routes: Route[];

  constructor(state: { storage: DurableStorage }, env: Env) {
    const db = durableDatabase(state.storage);
    db.exec(SCHEMA);
    this.routes = createRoutes({
      service: createPaymentService(db),
      accounts: createAccountService(db),
      allowFailureSimulation: env.ALLOW_FAILURE_SIMULATION === '1',
      allowTestFunds: env.ALLOW_TEST_FUNDS === '1',
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      for (const route of this.routes) {
        const params = match(route, request.method, url.pathname);
        if (!params) continue;
        return toResponse(
          await route.handle({
            params,
            body: await readBody(request),
            header: (name) => request.headers.get(name) ?? undefined,
            secure: url.protocol === 'https:',
          }),
        );
      }
      return toResponse({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'Route inconnue.' } } });
    } catch (error) {
      return toResponse(errorResponse(error, (message, context) => console.error(message, context)));
    }
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.PAYMENTS.get(env.PAYMENTS.idFromName('main')).fetch(request);
  },
};
