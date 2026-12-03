// Processus séparé, avec sa propre connexion à la base : il attend le signal "go" pour payer.
import { openDatabase } from '../src/db.ts';
import { createPaymentService } from '../src/payment-service.ts';

const { dbPath, userId, amount, key, holdMs } = JSON.parse(process.argv[2]!);
const db = openDatabase(dbPath);
const service = createPaymentService(db);

process.once('message', () => {
  const hooks = holdMs
    ? {
        // Garde le verrou d'écriture ouvert, débit non validé, pour forcer la collision.
        afterDebit: () => {
          process.send!({ type: 'holding' });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
        },
      }
    : {};
  let result: unknown;
  try {
    const { payment, replayed } = service.createPayment({ userId, amount, idempotencyKey: key }, hooks);
    result = { type: 'result', status: payment.status, reference: payment.reference, replayed };
  } catch (error) {
    result = { type: 'result', error: String(error) };
  }
  db.close();
  process.send!(result, () => process.disconnect());
});

process.send!({ type: 'ready' });
