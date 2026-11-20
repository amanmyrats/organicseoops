import { Component, Input, OnChanges, signal, SimpleChanges } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { CompareChip, isCompareState } from './compare-chip';
import { readSourceScope, SOURCE_SCOPE_TURKISH, scopedEmptyText, sourceScopeNotes } from './source-scope';

type Dimension = 'query' | 'page';
type Side = { clicks: number; impressions: number; position: string | null; days_in_top_rows: number };
type Row = { key: string; state: string; exact: boolean; previous: Side | null; current: Side | null;
  change: { clicks: number | null; impressions: number | null; position: string | null } };
type Window = { start: string; end: string; days_with_report: number };
export type SearchCompare = { dimension: Dimension; window_days: 7 | 28; comparable: boolean; reason: string | null;
  current: Window | null; previous: Window | null; counts: Record<string, number> | null; rows: Row[]; rows_total: number;
  truncated: boolean; scope?: unknown };

const METHOD = 'gsc-compare-v1';
const COUNTED = ['improved', 'declined', 'entered', 'left', 'unchanged', 'not_comparable'] as const;
const STATE_LABELS: Readonly<Record<string, string>> = {
  improved: 'More clicks', declined: 'Fewer clicks', unchanged: 'Same clicks', entered: 'Entered the top rows',
  left: 'Left the top rows', not_comparable: 'Not comparable', no_baseline: 'No earlier period',
};

/**
 * C04.2a: query/page changes between the latest stored window and the one before (`gsc-compare-v1`). Google reports
 * daily top rows only, so keys enter or leave the stored top rows (never new or lost), sums over partial days are lower
 * bounds, and counts are changes among the stored top rows, not totals.
 */
@Component({
  selector: 'app-search-performance-compare',
  imports: [CompareChip],
  template: `
    <section class="spc" [attr.lang]="uiLanguage()" [attr.aria-labelledby]="'spc-title-' + connectionId">
      <div class="spc-head">
        <h3 [id]="'spc-title-' + connectionId">{{ t("Changes vs the previous period") }}</h3>
        <span class="spc-toggle" role="group" [attr.aria-label]="t('Compare by')">
          @for (option of dimensions; track option) {
            <button type="button" class="secondary-button" [attr.aria-pressed]="dimension() === option" [disabled]="loading()"
              (click)="setDimension(option)">{{ t(option === 'query' ? 'Queries' : 'Pages') }}</button>
          }
        </span>
      </div>
      <p class="spc-note">{{ t("Compares Google's stored daily top rows. A key outside them is unknown, so it can enter or leave the top rows but is never called new or lost.") }}</p>
      @for (note of scopeNotes(); track note) { <p class="spc-note spc-scope-note">{{ note }}</p> }
      @if (days === 90) {
        <p class="spc-note">{{ t("Top-row changes are available for the 7 and 28 day ranges.") }}</p>
      } @else if (error()) {
        <p role="alert" class="alert alert-warning">{{ t("Top-row changes are unavailable right now. Try again later.") }}</p>
      } @else if (compare(); as data) {
        @if (data.current && data.previous) {
          <p class="spc-note">{{ range(data.current) }} {{ t("vs") }} {{ range(data.previous) }}</p>
        }
        @if (!data.comparable) {
          <div class="empty-state">
            <strong>{{ t("No comparison for this range") }}</strong>
            <p>{{ t(reasonText(data.reason)) }}</p>
            @if (data.reason === 'incomplete_window_coverage' && data.current && data.previous) {
              <p>{{ t("Days with a stored report:") }} {{ data.current.days_with_report }}/{{ data.window_days }} {{ t("latest") }},
                {{ data.previous.days_with_report }}/{{ data.window_days }} {{ t("earlier") }}.</p>
            }
          </div>
        } @else {
          <p class="spc-note">{{ t("Counts cover only keys in the stored top rows; some sums are lower bounds, so they are not totals.") }}</p>
          <ul class="spc-counts" [class.is-refreshing]="loading()" [attr.aria-label]="t('Changes among the stored top rows')">
            @for (state of counted; track state) {
              <li><app-compare-chip [state]="state" [label]="t(stateLabel(state)) + ': ' + count(data.counts?.[state])" /></li>
            }
          </ul>
          @if (data.rows.length) {
            <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t(data.dimension === 'query' ? 'Query changes' : 'Page changes')">
              <table [class.is-refreshing]="loading()">
                <thead><tr><th scope="col">{{ t(data.dimension === 'query' ? 'Query' : 'Page') }}</th><th scope="col">{{ t("Change") }}</th>
                  <th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Impressions") }}</th><th scope="col">{{ t("Position") }}</th></tr></thead>
                <tbody>
                  @for (row of data.rows; track row.key) {
                    <tr>
                      <th scope="row"><span lang="">{{ row.key }}</span>
                        @if (!row.exact) { <span class="spc-partial">{{ t("Not in the top rows every day: lower bounds") }}</span> }</th>
                      <td><app-compare-chip [state]="row.state" [label]="t(stateLabel(row.state))" /></td>
                      <td>{{ count(row.previous?.clicks) }} → {{ count(row.current?.clicks) }} <span class="spc-delta">({{ signed(row.change.clicks) }})</span></td>
                      <td>{{ count(row.previous?.impressions) }} → {{ count(row.current?.impressions) }} <span class="spc-delta">({{ signed(row.change.impressions) }})</span></td>
                      <td>{{ decimal(row.previous?.position) }} → {{ decimal(row.current?.position) }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          } @else { <p>{{ t(scopedEmpty() || "Neither period has stored top rows for this dimension.") }}</p> }
          @if (data.truncated) { <p class="spc-note">{{ t("Showing") }} {{ count(data.rows.length) }} {{ t("of") }} {{ count(data.rows_total) }} {{ t("keys, largest clicks first.") }}</p> }
          <p class="spc-note">{{ t("Clicks decide the change; impressions and position (lower is better) are shown beside them. An observed change, not its cause.") }}</p>
        }
      } @else if (loading()) {
        <p role="status" class="is-loading">{{ t("Loading top-row changes.") }}</p>
      }
    </section>
  `,
  styles: `
    .spc { display: grid; gap: var(--space-3); margin: 0; padding: 0; border: 0; }
    .spc-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .spc-head h3 { margin: 0; }
    .spc-toggle, .spc-counts { display: inline-flex; flex-wrap: wrap; gap: var(--space-1); }
    .spc-toggle button { min-height: 2.25rem; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-sm); }
    .spc-toggle button[aria-pressed="true"] { border-color: var(--color-accent); color: var(--color-accent); background: var(--color-accent-soft); }
    .spc-counts { margin: 0; padding: 0; list-style: none; gap: var(--space-2); }
    .spc-note, .spc-partial, .spc-delta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .spc-partial { display: block; font-size: var(--text-xs); font-weight: normal; }
    .is-refreshing { opacity: 0.6; transition: opacity var(--duration) var(--ease); }
    table { width: 100%; font-variant-numeric: tabular-nums; }
    th[scope="row"] { min-width: 12rem; max-width: 22rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td { white-space: nowrap; }
  `,
})
export class SearchPerformanceCompare implements OnChanges {
  @Input() organizationId = 0; @Input() projectId = 0; @Input() connectionId = 0;
  @Input() days: 7 | 28 | 90 = 28;
  @Input() language: 'en' | 'tr' = 'en';
  readonly dimensions: readonly Dimension[] = ['query', 'page'];
  readonly counted = COUNTED;
  readonly dimension = signal<Dimension>('query');
  readonly compare = signal<SearchCompare | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);
  private request = 0;

  constructor(private readonly api: AccountApi) {}

  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(compareTurkish, text) : text; }

  ngOnChanges(changes: SimpleChanges) {
    if (Object.keys(changes).some((key) => key !== 'language')) void this.load();
  }

  setDimension(dimension: Dimension) {
    if (dimension === this.dimension()) return;
    this.dimension.set(dimension); void this.load();
  }

  async load() {
    const request = ++this.request, days = this.days, dimension = this.dimension();
    this.error.set(false);
    if (days !== 7 && days !== 28) { this.compare.set(null); this.loading.set(false); return; }
    this.loading.set(true);
    try {
      const response = await this.api.searchPerformanceCompare(this.organizationId, this.projectId, this.connectionId, dimension, days);
      if (request !== this.request) return;
      const body = response.status === 200 ? readSearchCompare(response.body, this.projectId, this.connectionId, dimension, days) : null;
      if (!body) throw new Error();
      this.compare.set(body);
    } catch {
      if (request === this.request) { this.compare.set(null); this.error.set(true); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  /** C06.2d2: the server's `scope` block for the shown dimension (empty in the default scope). */
  scopeNotes() {
    return sourceScopeNotes(readSourceScope(this.compare()?.scope), (text) => this.t(text), (value) => this.count(value));
  }

  /** C06.2d2: an empty comparable table caused by the scope says so instead of "neither period has stored top rows". */
  scopedEmpty() { return scopedEmptyText(readSourceScope(this.compare()?.scope)); }

  stateLabel(state: string) { return STATE_LABELS[state] ?? 'Not comparable'; }

  reasonText(reason: string | null) {
    switch (reason) {
      case 'no_api_reports': return 'No daily query or page reports from the Google API sync are stored yet. CSV imports are not compared.';
      case 'incomplete_window_coverage': return 'Both periods need a stored daily report for every day. Turn on daily query and page syncs or run a backfill.';
      case 'query_rows_need_url_prefix_property': return 'Google returns query rows only for URL-prefix properties. Compare pages instead, or connect a URL-prefix property.';
      default: return 'This range cannot be compared yet.';
    }
  }

  range(window: Window) { return window.start === window.end ? this.date(window.start) : `${this.date(window.start)} – ${this.date(window.end)}`; }

  count(value: number | null | undefined) {
    return value === null || value === undefined ? '—' : new Intl.NumberFormat(this.locale()).format(value);
  }

  signed(value: number | null) {
    return value === null ? '—' : new Intl.NumberFormat(this.locale(), { signDisplay: 'exceptZero' }).format(value);
  }

  decimal(value: string | null | undefined) {
    const number = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(number) ? new Intl.NumberFormat(this.locale(), { maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(number) : '—';
  }

  date(value: string) {
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(year, month - 1, day)));
  }

  private locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }
}

const isInt = (value: unknown): value is number => Number.isSafeInteger(value);
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

function isSide(value: unknown): value is Side | null {
  if (value === null) return true;
  const side = value as Side;
  return !!side && typeof side === 'object' && isInt(side.clicks) && isInt(side.impressions) && isInt(side.days_in_top_rows)
    && (side.position === null || typeof side.position === 'string');
}

function isWindow(value: unknown): value is Window | null {
  if (value === null) return true;
  const window = value as Window;
  return !!window && typeof window === 'object' && isDay(window.start) && isDay(window.end) && isInt(window.days_with_report);
}

function isRow(value: unknown): value is Row {
  const row = value as Row;
  const change = row?.change;
  return !!row && typeof row === 'object' && typeof row.key === 'string' && isCompareState(row.state) && typeof row.exact === 'boolean'
    && isSide(row.previous) && isSide(row.current) && (row.previous !== null || row.current !== null)
    && !!change && typeof change === 'object' && (change.clicks === null || isInt(change.clicks))
    && (change.impressions === null || isInt(change.impressions)) && (change.position === null || typeof change.position === 'string');
}

/** The whole answer is rejected unless it is this project's, this connection's, method's, dimension's and window's. */
export function readSearchCompare(body: Record<string, unknown>, projectId: number, connectionId: number, dimension: Dimension,
  days: 7 | 28): SearchCompare | null {
  const rows = body['rows'], counts = body['counts'];
  const valid = body['project_id'] === projectId && body['connection_id'] === connectionId && body['method'] === METHOD
    && body['dimension'] === dimension && body['window_days'] === days && typeof body['comparable'] === 'boolean'
    && (body['reason'] === null || typeof body['reason'] === 'string') && isWindow(body['current']) && isWindow(body['previous'])
    && Array.isArray(rows) && rows.length <= 200 && rows.every(isRow) && isInt(body['rows_total']) && typeof body['truncated'] === 'boolean'
    && (counts === null || (!!counts && typeof counts === 'object' && Object.values(counts).every(isInt)));
  return valid ? body as unknown as SearchCompare : null;
}

const compareTurkish: Readonly<Record<string, string>> = {
  ...SOURCE_SCOPE_TURKISH,
  'Changes vs the previous period': 'Önceki döneme göre değişimler', 'Compare by': 'Karşılaştırma ölçütü',
  'Queries': 'Sorgular', 'Pages': 'Sayfalar',
  "Compares Google's stored daily top rows. A key outside them is unknown, so it can enter or leave the top rows but is never called new or lost.":
    "Google'ın kayıtlı günlük üst satırlarını karşılaştırır. Bunların dışındaki bir anahtar bilinmez; bu yüzden üst satırlara girebilir veya çıkabilir, ama hiçbir zaman yeni ya da kayıp sayılmaz.",
  'Top-row changes are available for the 7 and 28 day ranges.': 'Üst satır değişimleri 7 ve 28 günlük aralıklar için kullanılabilir.',
  'Top-row changes are unavailable right now. Try again later.': 'Üst satır değişimleri şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
  'vs': 'ile', 'No comparison for this range': 'Bu aralık için karşılaştırma yok',
  'No daily query or page reports from the Google API sync are stored yet. CSV imports are not compared.':
    'Google API eşitlemesinden henüz kayıtlı günlük sorgu veya sayfa raporu yok. CSV içe aktarmaları karşılaştırılmaz.',
  'Both periods need a stored daily report for every day. Turn on daily query and page syncs or run a backfill.':
    'Her iki dönemin de her günü için kayıtlı bir günlük rapor gerekir. Günlük sorgu ve sayfa eşitlemelerini açın veya geçmiş verileri doldurun.',
  'Google returns query rows only for URL-prefix properties. Compare pages instead, or connect a URL-prefix property.':
    "Google sorgu satırlarını yalnızca URL öneki mülkleri için döndürür. Bunun yerine sayfaları karşılaştırın veya bir URL öneki mülkü bağlayın.",
  'This range cannot be compared yet.': 'Bu aralık henüz karşılaştırılamıyor.',
  'Days with a stored report:': 'Kayıtlı raporu olan günler:', 'latest': 'son dönem', 'earlier': 'önceki dönem',
  'Changes among the stored top rows': 'Kayıtlı üst satırlardaki değişimler',
  'Counts cover only keys in the stored top rows; some sums are lower bounds, so they are not totals.':
    'Sayılar yalnızca kayıtlı üst satırlardaki anahtarları kapsar; bazı toplamlar alt sınırdır, bu yüzden genel toplam değildir.',
  'More clicks': 'Daha çok tıklama', 'Fewer clicks': 'Daha az tıklama', 'Same clicks': 'Aynı tıklama',
  'Entered the top rows': 'Üst satırlara girdi', 'Left the top rows': 'Üst satırlardan çıktı', 'Not comparable': 'Karşılaştırılamaz',
  'No earlier period': 'Önceki dönem yok', 'Query changes': 'Sorgu değişimleri', 'Page changes': 'Sayfa değişimleri',
  'Query': 'Sorgu', 'Page': 'Sayfa', 'Change': 'Değişim', 'Clicks': 'Tıklamalar', 'Impressions': 'Gösterimler', 'Position': 'Konum',
  'Not in the top rows every day: lower bounds': 'Her gün üst satırlarda değil: alt sınırlar',
  'Neither period has stored top rows for this dimension.': 'İki dönemde de bu boyut için kayıtlı üst satır yok.',
  'Showing': 'Gösterilen:', 'of': '/', 'keys, largest clicks first.': 'anahtar, en çok tıklanan önce.',
  'Clicks decide the change; impressions and position (lower is better) are shown beside them. An observed change, not its cause.':
    'Değişimi tıklamalar belirler; gösterimler ve konum (düşük olan daha iyi) yanında gösterilir. Bu gözlenen bir değişimdir, nedeni değil.',
  'Loading top-row changes.': 'Üst satır değişimleri yükleniyor.',
};
