import { invalid } from './errors.ts';

/**
 * Le franc CFA n'a pas de subdivision en usage : tous les montants sont des entiers.
 * Le plafond reste très en dessous de Number.MAX_SAFE_INTEGER, aucun arrondi n'est donc possible.
 */
export const MAX_AMOUNT = 1_000_000_000_000;

function parseInteger(value: unknown, field: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid(`Le champ "${field}" doit être un nombre entier de FCFA.`);
  }
  if (value < min || value > MAX_AMOUNT) {
    throw invalid(`Le champ "${field}" doit être compris entre ${min} et ${MAX_AMOUNT} FCFA.`);
  }
  return value;
}

export const parseAmount = (value: unknown) => parseInteger(value, 'amount', 1);

export const parseInitialBalance = (value: unknown) => parseInteger(value, 'initialBalance', 0);

function parseText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > maxLength) {
    throw invalid(`Le champ "${field}" est obligatoire (1 à ${maxLength} caractères).`);
  }
  return value.trim();
}

export const parseName = (value: unknown) => parseText(value, 'name', 100);

export function parseNewPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw invalid('Le mot de passe doit contenir de 8 à 128 caractères.');
  }
  return value;
}

export const parseUserId =(value: unknown) => parseText(value, 'userId', 100);

export function parseDescription(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  return parseText(value, 'description', 200);
}

export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) {
    throw invalid(
      'L\'en-tête "Idempotency-Key" est obligatoire (1 à 128 caractères : lettres, chiffres, _ . : -).',
    );
  }
  return value;
}
