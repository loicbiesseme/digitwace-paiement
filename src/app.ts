// Serveur Node.js : Fastify, fichiers statiques et branchement des routes de routes.ts.
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { type ApiOptions, type ApiResponse, createRoutes, errorResponse, MAX_BODY_BYTES, SECURITY_HEADERS } from './routes.ts';

export interface AppOptions extends ApiOptions {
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

function reply(response: ApiResponse, output: FastifyReply) {
  return output.status(response.status).headers(response.headers ?? {}).send(response.body);
}

export function buildApp({ logger = false, ...options }: AppOptions) {
  const app = Fastify({ logger, bodyLimit: MAX_BODY_BYTES });

  app.addHook('onSend', async (_request, output) => {
    output.headers(SECURITY_HEADERS);
    if (!output.hasHeader('Cache-Control')) output.header('Cache-Control', 'no-store');
  });

  const logWith = (request: FastifyRequest) => (message: string, context: unknown) =>
    request.log.error({ context }, message);

  app.setErrorHandler((error, request, output) => reply(errorResponse(error, logWith(request)), output));

  for (const { url, file, type } of STATIC_FILES) {
    const content = readFileSync(new URL(`../public/${file}`, import.meta.url));
    app.get(url, async (_request, output) => {
      if (type === 'font/ttf') output.header('Cache-Control', 'public, max-age=86400');
      return output.type(type).send(content);
    });
  }

  for (const route of createRoutes(options)) {
    app.route({
      method: route.method,
      url: route.path,
      handler: async (request, output) => {
        const response = await route.handle({
          params: request.params as Record<string, string>,
          body: request.body,
          header: (name) => {
            const value = request.headers[name];
            return Array.isArray(value) ? value.join(', ') : value;
          },
          // Derrière un tunnel Cloudflare, la connexion publique est en HTTPS et signalée par cet en-tête.
          secure: request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https',
        });
        return reply(response, output);
      },
    });
  }

  return app;
}
