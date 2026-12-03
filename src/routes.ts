// Routes de l'API, indépendantes du serveur : utilisées par Fastify (Node.js) et par Cloudflare Workers.
import { type AccountService, type Session, SESSION_DURATION_MS } from './account-service.ts';
import { DomainError } from './errors.ts';
import type { PaymentHooks, PaymentService } from './payment-service.ts';
import type { Payment, User } from './repository.ts';

export interface ApiOptions {
  service: PaymentService;
  accounts: AccountService;
  /** Autorise l'en-tête X-Simulate-Failure, qui provoque une panne après le débit. */
  allowFailureSimulation?: boolean;
  /** Ouvre la route qui ajoute des fonds fictifs au solde. */
  allowTestFunds?: boolean;
}

export interface ApiRequest {
  params: Record<string, string>;
  body: unknown;
  /** Noms d'en-têtes en minuscules. */
  header: (name: string) => string | undefined;
  /** Vrai si le client est connecté en HTTPS. */
  secure: boolean;
}

export interface ApiResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Route {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  handle: (request: ApiRequest) => ApiResponse | Promise<ApiResponse>;
}

export const MAX_BODY_BYTES = 10 * 1024;

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
};

const COOKIE = 'session';

/** Représentation publique : ni identifiant interne ni clé d'idempotence. */
const toPaymentView = ({ id: _id, idempotencyKey: _key, ...view }: Payment) => view;
const toUserView = ({ username, name, balance, createdAt }: User) => ({ username, name, balance, createdAt });

type Body = Record<string, unknown>;

function asObject(body: unknown): Body {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Body) : {};
}

function readToken(request: ApiRequest): string | undefined {
  return request.header('cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`))?.[1];
}

/** HttpOnly : illisible en JavaScript. SameSite=Strict : jamais envoyé depuis un autre site. */
function sessionCookie(request: ApiRequest, token: string, maxAgeSeconds: number) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${request.secure ? '; Secure' : ''}`;
}

const ok = (body: unknown): ApiResponse => ({ status: 200, body });

/** Traduit une erreur en réponse. `log` reçoit ce qui ne doit pas sortir vers le client. */
export function errorResponse(error: unknown, log: (message: string, context: unknown) => void): ApiResponse {
  if (error instanceof DomainError) {
    const { cause, ...details } = error.details ?? {};
    if (cause) log(error.message, { cause, ...details });
    return { status: error.httpStatus, body: { error: { code: error.code, message: error.message, ...details } } };
  }
  const status = (error as { statusCode?: number }).statusCode ?? 500;
  if (status < 500) return { status, body: { error: { code: 'BAD_REQUEST', message: 'Requête invalide.' } } };
  log('Erreur interne', error);
  return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Erreur interne.' } } };
}

export function createRoutes({ service, accounts, allowFailureSimulation = false, allowTestFunds = false }: ApiOptions) {
  // L'utilisateur est toujours déduit de la session, jamais d'une valeur fournie par le client.
  const currentUser = (request: ApiRequest) => accounts.authenticate(readToken(request));

  const startSession = (request: ApiRequest, { user, token }: Session): ApiResponse => ({
    status: 201,
    body: toUserView(user),
    headers: { 'Set-Cookie': sessionCookie(request, token, SESSION_DURATION_MS / 1000) },
  });

  const routes: Route[] = [
    {
      method: 'GET',
      path: '/config',
      handle: () => ok({ failureSimulation: allowFailureSimulation, testFunds: allowTestFunds }),
    },
    {
      method: 'POST',
      path: '/users',
      handle: async (request) => {
        const body = asObject(request.body);
        return startSession(
          request,
          await accounts.register({ name: body.name, initialBalance: body.initialBalance, password: body.password }),
        );
      },
    },
    {
      method: 'POST',
      path: '/sessions',
      handle: async (request) => {
        const body = asObject(request.body);
        return startSession(request, await accounts.login({ username: body.username, password: body.password }));
      },
    },
    {
      method: 'DELETE',
      path: '/sessions',
      handle: (request) => {
        accounts.logout(readToken(request));
        return { status: 204, headers: { 'Set-Cookie': sessionCookie(request, '', 0) } };
      },
    },
    { method: 'GET', path: '/me', handle: (request) => ok(toUserView(currentUser(request))) },
    {
      method: 'GET',
      path: '/me/balance',
      handle: (request) => {
        const user = currentUser(request);
        return ok({ username: user.username, balance: user.balance, currency: 'XOF' });
      },
    },
    {
      method: 'GET',
      path: '/me/payments',
      handle: (request) => ok({ payments: service.listPayments(currentUser(request).id).map(toPaymentView) }),
    },
    {
      method: 'POST',
      path: '/payments',
      handle: (request) => {
        const user = currentUser(request);
        const body = asObject(request.body);
        const hooks: PaymentHooks = {};
        if (allowFailureSimulation && request.header('x-simulate-failure') === 'true') {
          hooks.afterDebit = () => {
            throw new Error('Panne simulée après le débit');
          };
        }
        const { payment, replayed } = service.createPayment(
          {
            userId: user.id,
            amount: body.amount,
            description: body.description,
            idempotencyKey: request.header('idempotency-key'),
          },
          hooks,
        );
        const headers = { 'Idempotent-Replayed': String(replayed) };

        if (payment.status === 'SUCCEEDED') {
          return { status: replayed ? 200 : 201, headers, body: { payment: toPaymentView(payment), replayed } };
        }
        const insufficient = payment.failureReason === 'INSUFFICIENT_FUNDS';
        return {
          status: insufficient ? 422 : 500,
          headers,
          body: {
            error: {
              code: payment.failureReason,
              message: insufficient
                ? 'Solde insuffisant.'
                : 'Le traitement du paiement a échoué. Aucun montant n\'a été débité.',
              reference: payment.reference,
            },
            payment: toPaymentView(payment),
            replayed,
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/payments/:reference',
      handle: (request) => {
        const { payment, events } = service.getPayment(request.params.reference ?? '', currentUser(request).id);
        return ok({ payment: toPaymentView(payment), events });
      },
    },
  ];

  // La route n'existe que si l'outil de test est activé.
  if (allowTestFunds) {
    routes.push({
      method: 'POST',
      path: '/me/test-funds',
      handle: (request) => {
        const user = currentUser(request);
        return ok(toUserView(service.addTestFunds(user.id, asObject(request.body).amount)));
      },
    });
  }

  return routes;
}
