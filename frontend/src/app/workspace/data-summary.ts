import { Component, computed, input } from '@angular/core';
import { reviewedText } from '../translation-review';

/** One table row of a chart's data summary: the period label and its already formatted cells; `lang: ''` marks a
 * label that is customer text (C24.1b2 custom issue names). */
export type SummaryRow = { label: string; cells: string[]; lang?: string };

/** What the trend sentence states, worked out in code from the plotted values (C24.1b). */
export type TrendFacts =
  | { kind: 'empty'; total: number; gaps: number }
  | { kind: 'single'; total: number; gaps: number; value: number; at: string }
  | { kind: 'up' | 'down' | 'same'; total: number; gaps: number; first: number; firstAt: string;
      last: number; lastAt: string; min: number; max: number };

/**
 * Compares the first and the last reported value; a missing value is a gap, never zero.
 * The wording stays neutral ("rose"/"fell"), since a lower number is better for some charts (rank positions).
 */
export function trendFacts(points: readonly { label: string; value: number | null }[]): TrendFacts {
  const known = points.filter((point): point is { label: string; value: number } => point.value !== null && Number.isFinite(point.value));
  const total = points.length, gaps = total - known.length;
  if (!known.length) return { kind: 'empty', total, gaps };
  if (known.length === 1) return { kind: 'single', total, gaps, value: known[0].value, at: known[0].label };
  const first = known[0], last = known[known.length - 1], values = known.map((point) => point.value);
  return { kind: last.value > first.value ? 'up' : last.value < first.value ? 'down' : 'same', total, gaps,
    first: first.value, firstAt: first.label, last: last.value, lastAt: last.label, min: Math.min(...values), max: Math.max(...values) };
}

const SENTENCES: Readonly<Record<TrendFacts['kind'] | 'gaps', { en: string; tr: string }>> = {
  empty: { en: 'No row in this table has a value.', tr: 'Bu tablodaki hiçbir satırda değer yok.' },
  single: { en: 'Only one row has a value: {value} ({at}).', tr: 'Yalnızca bir satırda değer var: {value} ({at}).' },
  up: { en: 'Rose from {first} ({firstAt}) to {last} ({lastAt}). Lowest {min}, highest {max}.',
    tr: 'Yükseldi. İlk değer: {first} ({firstAt}). Son değer: {last} ({lastAt}). En düşük: {min}, en yüksek: {max}.' },
  down: { en: 'Fell from {first} ({firstAt}) to {last} ({lastAt}). Lowest {min}, highest {max}.',
    tr: 'Düştü. İlk değer: {first} ({firstAt}). Son değer: {last} ({lastAt}). En düşük: {min}, en yüksek: {max}.' },
  same: { en: 'The first and the last value are the same: {first} ({firstAt} and {lastAt}). Lowest {min}, highest {max}.',
    tr: 'İlk ve son değer aynı: {first} ({firstAt} ve {lastAt}). En düşük: {min}, en yüksek: {max}.' },
  gaps: { en: '{gaps} of {total} rows have no value: a gap, not zero.',
    tr: '{total} satırdan {gaps} tanesinde değer yok: bu bir boşluktur, sıfır değildir.' },
};

/** The trend sentence in English or Turkish; numbers are formatted for the language. */
export function trendSentence(facts: TrendFacts, language: 'en' | 'tr'): string {
  const format = new Intl.NumberFormat(language === 'tr' ? 'tr-TR' : 'en-US', { maximumFractionDigits: 2 });
  const values: Record<string, string> = { total: format.format(facts.total), gaps: format.format(facts.gaps) };
  for (const [key, value] of Object.entries(facts)) {
    if (key === 'kind' || key === 'total' || key === 'gaps') continue;
    values[key] = typeof value === 'number' ? format.format(value) : String(value);
  }
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
  const main = fill(SENTENCES[facts.kind][language]);
  return facts.gaps && facts.kind !== 'empty' ? `${main} ${fill(SENTENCES.gaps[language])}` : main;
}

const WORDS: Readonly<Record<TrendFacts['kind'], { en: string; tr: string }>> = {
  up: { en: 'Rose', tr: 'Yükseldi' }, down: { en: 'Fell', tr: 'Düştü' }, same: { en: 'Same', tr: 'Aynı' },
  single: { en: 'One value only', tr: 'Yalnızca bir değer' }, empty: { en: 'No value', tr: 'Değer yok' },
};

/**
 * C24.1b2: the short trend cell for one series in a table of several (one row per series): the same first-to-last
 * comparison as `trendFacts`, gaps skipped, with both values when there are two or more ("Rose: 3 → 5"; "Same" compares
 * only the first and the last value, so it never claims nothing changed in between).
 */
export function trendCell(values: readonly (number | null)[], language: 'en' | 'tr'): string {
  const facts = trendFacts(values.map((value, index) => ({ label: String(index), value })));
  const word = WORDS[facts.kind][language];
  if (facts.kind === 'empty' || facts.kind === 'single') return word;
  const format = new Intl.NumberFormat(language === 'tr' ? 'tr-TR' : 'en-US', { maximumFractionDigits: 2 });
  return `${word}: ${format.format(facts.first)} → ${format.format(facts.last)}`;
}

/**
 * C24.1b: the shared "Data summary" under a chart: a closed native <details> holding a one-line trend
 * sentence and a real table of the plotted values (the "open data summary" pattern). The chart keeps its
 * own screen-reader text; this is the visible, readable copy of the same numbers.
 */
@Component({
  selector: 'app-data-summary',
  template: `
    <details class="ds" [attr.lang]="language()">
      <summary>{{ t('Data summary') }}: {{ name() }}</summary>
      @if (sentence()) { <p class="ds-trend">{{ sentence() }}</p> }
      <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="name()">
        <table>
          <caption class="visually-hidden">{{ name() }}</caption>
          <thead><tr>@for (column of columns(); track $index) { <th scope="col">{{ column }}</th> }</tr></thead>
          <tbody>
            @for (row of rows(); track $index) {
              <tr><th scope="row" [attr.lang]="row.lang ?? null">{{ row.label }}</th>@for (cell of row.cells; track $index) { <td>{{ cell }}</td> }</tr>
            }
          </tbody>
        </table>
      </div>
    </details>
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .ds { margin: 0; }
    .ds-trend { margin-bottom: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .ds .table-scroll { margin-block: var(--space-3) var(--space-4); }
    .ds table { width: 100%; font-variant-numeric: tabular-nums; }
    .ds th[scope="row"], .ds td { white-space: nowrap; }
  `,
})
export class DataSummary {
  /** The chart's name, shown after "Data summary:" and used as the table's accessible name. */
  readonly name = input.required<string>();
  /** Column headings, the first one for the row labels; already translated by the page. */
  readonly columns = input.required<string[]>();
  readonly rows = input.required<SummaryRow[]>();
  /** The plotted value of each row, in row order; null is a gap. Left out for a table of several series (C24.1b2),
   * which then shows `note` (already translated by the page) instead of a trend sentence. */
  readonly values = input<(number | null)[] | null>(null);
  readonly note = input('');
  readonly language = input<'en' | 'tr'>('en');

  readonly sentence = computed(() => {
    const rows = this.rows(), values = this.values();
    if (!values) return this.note();
    return trendSentence(trendFacts(values.map((value, index) => ({ label: rows[index]?.label ?? '', value }))), this.language());
  });

  t(text: string) { return this.language() === 'tr' ? reviewedText(summaryTurkish, text) : text; }
}

const summaryTurkish: Readonly<Record<string, string>> = { 'Data summary': 'Veri özeti' };
