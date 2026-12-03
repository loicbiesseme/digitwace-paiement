import { createAccountService } from './account-service.ts';
import { buildApp } from './app.ts';
import { openDatabase } from './db.ts';
import { createPaymentService } from './payment-service.ts';

const port = Number(process.env.PORT ?? 3000);
// Écoute locale par défaut : un tunnel Cloudflare se connecte depuis la même machine.
const host = process.env.HOST ?? '127.0.0.1';
const dbPath = process.env.DB_PATH ?? 'data/payments.db';

// `--test` (npm run start:test) active tous les outils de test. Désactivés par défaut.
const testMode = process.argv.includes('--test');

const db = openDatabase(dbPath);
const app = buildApp({
  service: createPaymentService(db),
  accounts: createAccountService(db),
  allowFailureSimulation: testMode || process.env.ALLOW_FAILURE_SIMULATION === '1',
  allowTestFunds: testMode || process.env.ALLOW_TEST_FUNDS === '1',
  logger: true,
});

app.addHook('onClose', async () => db.close());

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

await app.listen({ port, host });
