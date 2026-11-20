/**
 * C06.2c/C06.2d2: the read-time `scope` block that source readers (Search Console, GA4, bot logs, backlinks) add to a
 * response in path and exact-URL scope modes. It only describes what the server already filtered; it is never trusted to
 * decide what a page may show.
 */
export type SourceScopeBlock = {
  method: string; state: 'valid' | 'invalid_scope' | 'invalid_scope_rows_withheld'; mode: string | null; path: string | null;
  protocol: string | null; applied: boolean; rows_outside_scope: number; applies_to: string[]; property_wide: string[]; rule: string;
};

const STATES = ['valid', 'invalid_scope', 'invalid_scope_rows_withheld'];
const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 20 && value.every((item) => typeof item === 'string');

/** A malformed block reads as absent, so a reader without a note still shows its rows exactly as before. */
export function readSourceScope(value: unknown): SourceScopeBlock | null {
  const block = value as SourceScopeBlock | null;
  if (!block || typeof block !== 'object' || typeof block.method !== 'string' || !STATES.includes(block.state)
    || typeof block.applied !== 'boolean' || !Number.isSafeInteger(block.rows_outside_scope) || block.rows_outside_scope < 0
    || !stringList(block.applies_to) || !stringList(block.property_wide)) return null;
  return block;
}

/** A scope that narrows (path or exact URL) or is invalid; in the default domain/subdomain scope nothing is said. */
const narrows = (scope: SourceScopeBlock) => scope.state !== 'valid' || scope.mode === 'path' || scope.mode === 'exact_url';

/**
 * Short lines for the note under a scoped table. `leftOut` names what was dropped (the reader's own wording); it is an
 * English key translated by the caller's `t`. Numbers the scope does not filter get their own label from `isWholeProperty`.
 */
export function sourceScopeNotes(scope: SourceScopeBlock | null, t: (text: string) => string, count: (value: number) => string,
  leftOut = 'stored rows left out (a row count, not a page count).'): string[] {
  if (!scope) return [];
  if (scope.state === 'invalid_scope_rows_withheld') return [t('The stored project scope is invalid, so these page rows are withheld until it is fixed in the project setup.')];
  if (scope.state === 'invalid_scope') return [t('The stored project scope is invalid; fix it in the project setup.')];
  if (!narrows(scope)) return [];
  if (scope.applied) return [`${t('Filtered to the project scope:')} ${count(scope.rows_outside_scope)} ${t(leftOut)}`];
  return scope.property_wide.length ? [t('Whole property: these rows are not filtered by the project scope.')] : [];
}

/** True when `field` is listed in `property_wide` of a narrowing (or invalid) scope, so it needs a "whole property" label. */
export function isWholeProperty(scope: SourceScopeBlock | null, field: string): boolean {
  return !!scope && narrows(scope) && scope.property_wide.includes(field);
}

/**
 * The line that replaces a reader's "no rows" message when the scope, not the report, emptied the table; null keeps the
 * reader's own message (no block, nothing left out, or a report that really had no rows). English key for the caller's `t`.
 */
export function scopedEmptyText(scope: SourceScopeBlock | null): string | null {
  if (!scope) return null;
  if (scope.state === 'invalid_scope_rows_withheld') return 'No rows are shown while the project scope is invalid.';
  return scope.applied && narrows(scope) && scope.rows_outside_scope > 0
    ? 'Every stored row falls outside the project scope, so none are shown.' : null;
}

export const SOURCE_SCOPE_TURKISH: Readonly<Record<string, string>> = {
  'The stored project scope is invalid, so these page rows are withheld until it is fixed in the project setup.':
    'Kayıtlı proje kapsamı geçersiz; bu yüzden sayfa satırları, proje kurulumunda düzeltilene kadar gösterilmiyor.',
  'The stored project scope is invalid; fix it in the project setup.': 'Kayıtlı proje kapsamı geçersiz; proje kurulumunda düzeltin.',
  'Filtered to the project scope:': 'Proje kapsamına göre süzüldü:',
  'stored rows left out (a row count, not a page count).': 'kayıtlı satır dışarıda bırakıldı (satır sayısıdır, sayfa sayısı değil).',
  'Whole property: these rows are not filtered by the project scope.': 'Tüm mülk: bu satırlar proje kapsamına göre süzülmez.',
  'No rows are shown while the project scope is invalid.': 'Proje kapsamı geçersiz olduğu sürece satır gösterilmez.',
  'Every stored row falls outside the project scope, so none are shown.':
    'Kayıtlı satırların tümü proje kapsamının dışında kalıyor; bu yüzden hiçbiri gösterilmiyor.',
};
