import { randomBytes } from 'node:crypto';
import { type Database, transaction } from './database.ts';
import { DomainError, invalid } from './errors.ts';
import { createRepository, type Payment } from './repository.ts';
import { MAX_AMOUNT, parseAmount, parseDescription, parseIdempotencyKey, parseUserId } from './validation.ts';

export interface PaymentRequest {
  userId: unknown;
  amount: unknown;
  description?: unknown;
  idempotencyKey: unknown;
}

export interface PaymentHooks {
  /** Appelé entre l'enregistrement et le débit. Sert aux tests à intercaler une demande identique. */
  beforeSettle?: (payment: Payment) => void;
  /**
   * Appelé après le débit et avant la validation de la transaction.
   * Sert à simuler une panne (tests, démonstration) : lever une exception annule le débit.
   */
  afterDebit?: (payment: Payment) => void;
}

export interface PaymentResult {
  payment: Payment;
  /** Vrai si la demande avait déjà été traitée : aucun nouveau débit. */
  replayed: boolean;
}

export type PaymentService = ReturnType<typeof createPaymentService>;

export function createPaymentService(db: Database) {
  const repo = createRepository(db);
  const now = () => new Date().toISOString();
  const newReference = () => `PAY-${randomBytes(10).toString('hex').toUpperCase()}`;

  function requireUser(userId: string) {
    const user = repo.findUser(userId);
    if (!user) throw new DomainError('USER_NOT_FOUND', 404, 'Utilisateur introuvable.');
    return user;
  }

  /** Étape 1 : enregistrer la demande en PENDING, ou retrouver celle qui porte la même clé. */
  function register(userId: string, amount: number, description: string, idempotencyKey: string) {
    return transaction(db, () => {
      requireUser(userId);
      const existing = repo.findPaymentByKey(userId, idempotencyKey);
      if (existing) {
        if (existing.amount !== amount || existing.description !== description) {
          throw new DomainError(
            'IDEMPOTENCY_CONFLICT',
            409,
            'Cette clé d\'idempotence a déjà servi pour une demande différente.',
            { reference: existing.reference },
          );
        }
        return existing;
      }
      return repo.insertPendingPayment({
        reference: newReference(),
        userId,
        idempotencyKey,
        amount,
        description,
        at: now(),
      });
    });
  }

  /** Étape 2 : débit et changement de statut, indissociables dans une même transaction. */
  function settle(paymentId: number, hooks: PaymentHooks) {
    return transaction(db, () => {
      // Relu sous verrou : un autre processus a pu traiter ce paiement entre-temps.
      const payment = repo.findPaymentById(paymentId)!;
      if (payment.status !== 'PENDING') return { payment, settledHere: false };

      if (repo.debit(payment.userId, payment.amount)) {
        hooks.afterDebit?.(payment);
        const balanceAfter = repo.findUser(payment.userId)!.balance;
        repo.settlePayment(paymentId, { status: 'SUCCEEDED', balanceAfter }, now());
      } else {
        repo.settlePayment(paymentId, { status: 'FAILED', reason: 'INSUFFICIENT_FUNDS' }, now());
      }
      return { payment: repo.findPaymentById(paymentId)!, settledHere: true };
    });
  }

  function markProcessingError(paymentId: number): Payment {
    return transaction(db, () => {
      repo.settlePayment(paymentId, { status: 'FAILED', reason: 'PROCESSING_ERROR' }, now());
      return repo.findPaymentById(paymentId)!;
    });
  }

  return {
    getUser: (userId: string) => requireUser(userId),

    /**
     * Outil de test uniquement : ajoute des fonds fictifs. Ni idempotent ni historisé,
     * il ne doit pas servir de modèle à un vrai rechargement.
     */
    addTestFunds(userId: string, value: unknown) {
      const amount = parseAmount(value);
      return transaction(db, () => {
        requireUser(userId);
        if (!repo.credit(userId, amount, MAX_AMOUNT)) {
          throw invalid(`Le solde ne peut pas dépasser ${MAX_AMOUNT} FCFA.`);
        }
        return requireUser(userId);
      });
    },

    createPayment(request: PaymentRequest, hooks: PaymentHooks = {}): PaymentResult {
      const userId = parseUserId(request.userId);
      const amount = parseAmount(request.amount);
      const description = parseDescription(request.description);
      const idempotencyKey = parseIdempotencyKey(request.idempotencyKey);

      const payment = register(userId, amount, description, idempotencyKey);
      if (payment.status !== 'PENDING') return { payment, replayed: true };
      hooks.beforeSettle?.(payment);

      try {
        const outcome = settle(payment.id, hooks);
        return { payment: outcome.payment, replayed: !outcome.settledHere };
      } catch (error) {
        // La transaction de débit est annulée. On trace l'échec ; si même cette écriture échoue,
        // le paiement reste PENDING, sans débit, et la même demande pourra le reprendre.
        const current = markProcessingError(payment.id);
        // Une demande identique a pu conclure le paiement entre l'annulation et cette écriture.
        if (current.failureReason !== 'PROCESSING_ERROR') return { payment: current, replayed: true };
        throw new DomainError(
          'PROCESSING_ERROR',
          500,
          'Le traitement du paiement a échoué. Aucun montant n\'a été débité.',
          { reference: current.reference, cause: error instanceof Error ? error.message : String(error) },
        );
      }
    },

    /** Avec `ownerId`, le paiement d'un autre utilisateur est traité comme inexistant. */
    getPayment(reference: string, ownerId?: string) {
      const payment = repo.findPaymentByReference(reference);
      if (!payment || (ownerId !== undefined && payment.userId !== ownerId)) {
        throw new DomainError('PAYMENT_NOT_FOUND', 404, 'Paiement introuvable.');
      }
      return { payment, events: repo.listEvents(payment.id) };
    },

    listPayments(userId: string) {
      requireUser(userId);
      return repo.listPayments(userId);
    },
  };
}
