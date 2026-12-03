import { readFileSync } from 'node:fs';
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { type AccountService, type Session, SESSION_DURATION_MS } from './account-service.ts';
import { DomainError } from './errors.ts';
import type { PaymentHooks, PaymentService } from './payment-service.ts';
import type { Payment, User } from './repository.ts';

export interface AppOptions {
  service: PaymentService;
  accounts: AccountService;
  /** Autorise l'en-tête X-Simulate-Failure, qui provoque une panne après le débit. */
  allowFailureSimulation?: boolean;
  /** Ouvre la route qui ajoute des fonds fictifs au solde. */
  allowTestFunds?: boolean;
  logger?: boolean;
}

const STATIC_FILES = [
  { url: '/', file: 'index.html', type: 'text/html; charset=utf-8' },
  { url: '/app.js', file: 'app.js', type: 'text/javascript; charset=utf-8' },
  { url: '/style.css', file: 'style.css', type: 'text/css; charset=utf-8' },
  // Page de test de l'API, à la manière de Postman.
  { url: '/api', file: 'api.html', type: 'text/html; charset=utf-8' },
  { url: '/api.js', file: 'api.js', type: 'text/javascript; charset=utf-8' },
  { url: '/api-tests.js', file: 'api-tests.js', type: 'text/javascript; charset=utf-8' },
  { url: '/api.css', file: 'api.css', type: 'text/css; charset=utf-8' },
  ...['500Medium', '700Bold', '800ExtraBold', '900Black'].map((weight) => ({
    url: `/fonts/Nunito_${weight}.ttf`,
    file: `fonts/Nunito_${weight}.ttf`,
    type: 'font/ttf',
  })),
];

const COOKIE = 'session';

/** Représentation publique : ni identifiant interne ni clé d'idempotence. */
const toPaymentView = ({ id: _id, idempotencyKey: _key, ...view }: Payment) => view;
const toUserView = ({ username, name, balance, createdAt }: User) => ({ username, name, balance, createdAt });

type Body = Record<string, unknown>;

function asObject(body: unknown): Body {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Body) : {};
}

function readToken(request: FastifyRequest): string | undefined {
  const match = request.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
  return match?.[1];
}

/** HttpOnly : illisible en JavaScript. SameSite=Strict : jamais envoyé depuis un autre site. */
function setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string, maxAgeSeconds: number) {
  // Derrière le tunnel Cloudflare, la connexion publique est en HTTPS et signalée par cet en-tête.
  const secure = request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https';
  reply.header(
    'Set-Cookie',
    `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`,
  );
}

export function buildApp({
  service,
  accounts,
  allowFailureSimulation = false,
  allowTestFunds = false,
  logger = false,
}: AppOptions) {
  const app = Fastify({ logger, bodyLimit: 10 * 1024 });

  app.addHook('onSend', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
  });

  app.setErrorHandler((error: FastifyError | DomainError, request, reply) => {
    if (error instanceof DomainError) {
      const { cause, ...details } = error.details ?? {};
      if (cause) request.log.error({ cause, ...details }, error.message);
      return reply.status(error.httpStatus).send({ error: { code: error.code, message: error.message, ...details } });
    }
    const status = error.statusCode ?? 500;
    if (status < 500) {
      return reply.status(status).send({ error: { code: 'BAD_REQUEST', message: 'Requête invalide.' } });
    }
    request.log.error(error);
    return reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Erreur interne.' } });
  });

  for (const { url, file, type } of STATIC_FILES) {
    const content = readFileSync(new URL(`../public/${file}`, import.meta.url));
    app.get(url, async (_request, reply) => {
      if (type === 'font/ttf') reply.header('Cache-Control', 'public, max-age=86400');
      return reply.type(type).send(content);
    });
  }

  app.get('/config', async () => ({ failureSimulation: allowFailureSimulation, testFunds: allowTestFunds }));

  // L'utilisateur est toujours déduit de la session, jamais d'une valeur fournie par le client.
  const currentUser = (request: FastifyRequest) => accounts.authenticate(readToken(request));

  function startSession(request: FastifyRequest, reply: FastifyReply, { user, token }: Session) {
    setSessionCookie(request, reply, token, SESSION_DURATION_MS / 1000);
    return reply.status(201).send(toUserView(user));
  }

  app.post('/users', async (request, reply) => {
    const body = asObject(request.body);
    const session = await accounts.register({
      name: body.name,
      initialBalance: body.initialBalance,
      password: body.password,
    });
    return startSession(request, reply, session);
  });

  app.post('/sessions', async (request, reply) => {
    const body = asObject(request.body);
    return startSession(request, reply, await accounts.login({ username: body.username, password: body.password }));
  });

  app.delete('/sessions', async (request, reply) => {
    accounts.logout(readToken(request));
    setSessionCookie(request, reply, '', 0);
    return reply.status(204).send();
  });

  app.get('/me', async (request) => toUserView(currentUser(request)));

  app.get('/me/balance', async (request) => {
    const user = currentUser(request);
    return { username: user.username, balance: user.balance, currency: 'XOF' };
  });

  // La route n'existe que si l'outil de test est activé.
  if (allowTestFunds) {
    app.post('/me/test-funds', async (request) => {
      const user = currentUser(request);
      return toUserView(service.addTestFunds(user.id, asObject(request.body).amount));
    });
  }

  app.get('/me/payments', async (request) => ({
    payments: service.listPayments(currentUser(request).id).map(toPaymentView),
  }));

  app.post('/payments', async (request, reply) => {
    const user = currentUser(request);
    const body = asObject(request.body);
    const hooks: PaymentHooks = {};
    if (allowFailureSimulation && request.headers['x-simulate-failure'] === 'true') {
      hooks.afterDebit = () => {
        throw new Error('Panne simulée après le débit');
      };
    }
    const { payment, replayed } = service.createPayment(
      {
        userId: user.id,
        amount: body.amount,
        description: body.description,
        idempotencyKey: request.headers['idempotency-key'],
      },
      hooks,
    );
    reply.header('Idempotent-Replayed', String(replayed));

    if (payment.status === 'SUCCEEDED') {
      return reply.status(replayed ? 200 : 201).send({ payment: toPaymentView(payment), replayed });
    }
    const insufficient = payment.failureReason === 'INSUFFICIENT_FUNDS';
    return reply.status(insufficient ? 422 : 500).send({
      error: {
        code: payment.failureReason,
        message: insufficient
          ? 'Solde insuffisant.'
          : 'Le traitement du paiement a échoué. Aucun montant n\'a été débité.',
        reference: payment.reference,
      },
      payment: toPaymentView(payment),
      replayed,
    });
  });

  app.get<{ Params: { reference: string } }>('/payments/:reference', async (request) => {
    const { payment, events } = service.getPayment(request.params.reference, currentUser(request).id);
    return { payment: toPaymentView(payment), events };
  });

  return app;
}
