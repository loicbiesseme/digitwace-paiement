/** Erreur métier : porte un code stable pour les clients et le statut HTTP associé. */
export class DomainError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, httpStatus: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export const invalid = (message: string) => new DomainError('VALIDATION_ERROR', 400, message);
