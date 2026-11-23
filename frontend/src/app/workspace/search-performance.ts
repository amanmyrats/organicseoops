import { Component, computed, Input, OnChanges, signal, SimpleChanges } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { DataSummary } from './data-summary';
import { SearchPerformanceCompare } from './search-performance-compare';
import { SearchPerformanceOpportunities } from './search-performance-opportunities';
import { isWholeProperty, readSourceScope, SOURCE_SCOPE_TURKISH, scopedEmptyText, sourceScopeNotes } from './source-scope';

type Point = { day: string; clicks: number | null; impressions: number | null; source: string | null };
type Totals = { observed_days: number; clicks: number | null; impressions: number | null; ctr: string | null; position: string | null };
type TopRow = { key: string; clicks: number; impressions: number; ctr: string | null; position: string | null };
type Top = { source: string; start: string; end: string; rows: TopRow[] };
type Summary = { window_days: number; end: string | null; series: Point[]; current: Totals | null; previous: Totals | null;
  top_queries: Top | null; top_pages: Top | null; scope?: unknown };
type Metric = 'clicks' | 'impressions';

const WIDTH = 640, HEIGHT = 200, TOP = 8;

/** D462: read-only Search Console performance from stored syncs and CSV imports. Missing days stay gaps, never zero. */
@Component({
  selector: 'app-search-performance',
  imports: [DataSummary, SearchPerformanceCompare, SearchPerformanceOpportunities],
  template: `
    <section class="sp" [attr.lang]="uiLanguage()" [attr.aria-labelledby]="'sp-title-' + connectionId">
      <div class="sp-head">
        <h2 [id]="'sp-title-' + connectionId">{{ t(compact ? 'Google search performance' : 'Search performance') }}</h2>
        <div class="sp-ranges" role="group" [attr.aria-label]="t('Date range')">
          @for (days of ranges; track days) {
            <button type="button" class="secondary-button" [attr.aria-pressed]="window() === days" [disabled]="loading()"
              (click)="setWindow(days)">{{ t(days + ' days') }}</button>
          }
        </div>
      </div>
      @if (error()) {
        <p role="alert" class="alert alert-warning">{{ t("Search performance is unavailable; this does not mean there were no clicks. Try again later.") }}</p>
      } @else if (summary(); as data) {
        @if (!data.end) {
          <div class="empty-state">
            <strong>{{ t("No performance data yet") }}</strong>
            <p>{{ t("Request a daily sync or import a Search Console Dates CSV to see clicks and impressions over time.") }}</p>
          </div>
        } @else {
          <ul class="metric-grid sp-metrics" [class.is-refreshing]="loading()" [attr.aria-label]="t('Totals for the reported days')">
            <li class="metric-tile"><span class="metric-label">{{ t("Clicks") }}</span>
              <span class="metric-value">{{ count(data.current?.clicks) }}</span>
              <span class="metric-hint">{{ change('clicks') }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t("Impressions") }}</span>
              <span class="metric-value">{{ count(data.current?.impressions) }}</span>
              <span class="metric-hint">{{ change('impressions') }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t("Average CTR") }}</span>
              <span class="metric-value">{{ percent(data.current?.ctr) }}</span>
              <span class="metric-hint">{{ t("Clicks ÷ impressions") }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t("Average position") }}</span>
              <span class="metric-value">{{ decimal(data.current?.position) }}</span>
              <span class="metric-hint">{{ t("Impression-weighted") }}</span></li>
          </ul>
          @if (totalsScopeNote(); as note) { <p class="sp-coverage sp-whole-property">{{ note }}</p> }
          <p class="sp-coverage">{{ data.current?.observed_days }} {{ t("of") }} {{ data.window_days }} {{ t("days reported, through") }} {{ date(data.end) }}.
            {{ t("Unreported days are gaps, not zero.") }}</p>
          <figure class="sp-figure" [class.is-refreshing]="loading()">
            <figcaption class="sp-figure-head">
              <span>{{ t(metric() === 'clicks' ? 'Daily clicks' : 'Daily impressions') }}</span>
              <span class="sp-metric-toggle" role="group" [attr.aria-label]="t('Chart metric')">
                <button type="button" class="secondary-button" [attr.aria-pressed]="metric() === 'clicks'" (click)="metric.set('clicks')">{{ t("Clicks") }}</button>
                <button type="button" class="secondary-button" [attr.aria-pressed]="metric() === 'impressions'" (click)="metric.set('impressions')">{{ t("Impressions") }}</button>
              </span>
            </figcaption>
            <div class="sp-plot" tabindex="0" role="group" [attr.aria-label]="chartLabel()" (keydown)="key($event)"
              (pointerleave)="active.set(null)" (blur)="active.set(null)">
              @for (tick of chart().ticks; track tick.value) {
                <span class="sp-tick" [style.top]="'calc((100% - 1.75rem) * ' + tick.y / height + ')'">{{ compactCount(tick.value) }}</span>
              }
              <div class="sp-canvas" (pointermove)="hover($event)">
                <svg [attr.viewBox]="'0 0 ' + width + ' ' + height" preserveAspectRatio="none" aria-hidden="true">
                  @for (tick of chart().ticks; track tick.value) {
                    <line class="sp-grid" x1="0" [attr.x2]="width" [attr.y1]="tick.y" [attr.y2]="tick.y" />
                  }
                  @for (path of chart().areas; track $index) { <path class="sp-area" [attr.d]="path" /> }
                  @for (path of chart().lines; track $index) { <path class="sp-line" [attr.d]="path" /> }
                  @if (activePoint(); as point) {
                    <line class="sp-crosshair" [attr.x1]="point.x" [attr.x2]="point.x" y1="0" [attr.y2]="height" />
                  }
                </svg>
                @for (dot of chart().dots; track dot.x) {
                  <span class="sp-dot" aria-hidden="true" [style.left.%]="dot.x / width * 100" [style.top.%]="dot.y / height * 100"></span>
                }
                @if (activePoint(); as point) {
                  @if (point.y !== null) {
                    <span class="sp-dot is-active" aria-hidden="true" [style.left.%]="point.x / width * 100" [style.top.%]="point.y / height * 100"></span>
                  }
                  <div class="sp-tooltip" aria-hidden="true" [class.is-flipped]="point.x > width * 0.66" [style.left.%]="point.x / width * 100">
                    <strong>{{ point.value === null ? t('Not reported') : count(point.value) }}</strong>
                    <span>{{ t(metric() === 'clicks' ? 'Clicks' : 'Impressions') }} · {{ date(point.day) }}</span>
                  </div>
                }
              </div>
              <span class="sp-axis-label is-start">{{ date(data.series[0].day) }}</span>
              <span class="sp-axis-label is-end">{{ date(data.series[data.series.length - 1].day) }}</span>
            </div>
            <p class="visually-hidden" aria-live="polite">{{ activeText() }}</p>
            <app-data-summary class="sp-table" [name]="t(metric() === 'clicks' ? 'Daily clicks' : 'Daily impressions')"
              [columns]="daily().columns" [rows]="daily().rows" [values]="chart().values" [language]="uiLanguage()" />
          </figure>
          @if (!compact) {
            <div class="sp-top-grid">
              @for (block of [{ title: 'Top queries', key: 'Query', data: data.top_queries }, { title: 'Top pages', key: 'Page', data: data.top_pages }]; track block.title) {
                <section class="sp-top" [attr.aria-label]="t(block.title)">
                  <h3>{{ t(block.title) }}</h3>
                  @if (block.key === 'Page') {
                    @for (note of scopeNotes(); track note) { <p class="sp-top-note sp-scope-note">{{ note }}</p> }
                  } @else if (wholeProperty('top_queries')) {
                    <p class="sp-top-note sp-scope-note">{{ t("Whole property: these rows are not filtered by the project scope.") }}</p>
                  }
                  @if (block.data; as report) {
                    <p class="sp-top-note">{{ t(sourceLabel(report.source)) }} · {{ dateRange(report.start, report.end) }}.
                      {{ t("Google reports top rows only; hidden rows are unknown.") }}</p>
                    @if (report.rows.length) {
                      <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t(block.title)">
                        <table>
                          <thead><tr><th scope="col">{{ t(block.key) }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Impressions") }}</th>
                            <th scope="col">{{ t("CTR") }}</th><th scope="col">{{ t("Position") }}</th></tr></thead>
                          <tbody>
                            @for (row of report.rows; track row.key) {
                              <tr><th scope="row" lang="">{{ row.key }}</th><td>{{ count(row.clicks) }}</td><td>{{ count(row.impressions) }}</td>
                                <td>{{ percent(row.ctr) }}</td><td>{{ decimal(row.position) }}</td></tr>
                            }
                          </tbody>
                        </table>
                      </div>
                    } @else { <p>{{ t((block.key === 'Page' && scopedEmpty()) || "The latest report returned no rows.") }}</p> }
                  } @else { <p class="muted">{{ t("No report recorded yet for this dimension.") }}</p> }
                </section>
              }
            </div>
            <app-search-performance-compare [organizationId]="organizationId" [projectId]="projectId" [connectionId]="connectionId"
              [days]="window()" [language]="language" />
            <app-search-performance-opportunities [organizationId]="organizationId" [projectId]="projectId" [connectionId]="connectionId"
              [days]="window()" [language]="language" />
          }
        }
      } @else if (loading()) {
        <p role="status" class="is-loading">{{ t("Loading search performance.") }}</p>
      }
    </section>
  `,
  styles: `
    .sp { display: grid; gap: var(--space-4); margin: 0; padding: 0; border: 0; }
    .sp-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
    .sp-head h2 { margin: 0; }
    .sp-ranges, .sp-metric-toggle { display: inline-flex; flex-wrap: wrap; gap: var(--space-1); }
    .sp-ranges button, .sp-metric-toggle button { min-height: 2.25rem; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-sm); }
    .sp-ranges button[aria-pressed="true"], .sp-metric-toggle button[aria-pressed="true"] {
      border-color: var(--color-accent); color: var(--color-accent); background: var(--color-accent-soft); }
    .sp-metrics { margin: 0; }
    .sp-coverage, .sp-top-note { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .is-refreshing { opacity: 0.6; transition: opacity var(--duration) var(--ease); }
    .sp-figure { display: grid; gap: var(--space-3); margin: 0; }
    .sp-figure-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2);
      color: var(--color-text); font-weight: var(--weight-semibold); }
    .sp-plot { position: relative; height: 15rem; border-radius: var(--radius-md); touch-action: pan-y; }
    .sp-plot:focus-visible { outline: 3px solid var(--color-focus, var(--color-accent)); outline-offset: 4px; }
    .sp-canvas { position: absolute; inset: 0 0 1.75rem 3rem; }
    .sp-canvas svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
    .sp-grid { stroke: var(--color-chart-track); stroke-width: 1; vector-effect: non-scaling-stroke; }
    .sp-area { fill: var(--color-chart-1); opacity: 0.1; }
    .sp-line { fill: none; stroke: var(--color-chart-1); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
    .sp-crosshair { stroke: var(--color-border-strong); stroke-width: 1; vector-effect: non-scaling-stroke; }
    .sp-dot { position: absolute; width: 8px; height: 8px; border-radius: 50%; background: var(--color-chart-1);
      box-shadow: 0 0 0 2px var(--color-surface); transform: translate(-50%, -50%); pointer-events: none; }
    .sp-dot.is-active { width: 10px; height: 10px; }
    .sp-tick { position: absolute; left: 0; width: 2.5rem; transform: translateY(-50%); color: var(--color-text-subtle);
      font-size: var(--text-xs); font-variant-numeric: tabular-nums; text-align: right; }
    .sp-axis-label { position: absolute; bottom: 0; color: var(--color-text-subtle); font-size: var(--text-xs); }
    .sp-axis-label.is-start { left: 3rem; }
    .sp-axis-label.is-end { right: 0; }
    .sp-tooltip { position: absolute; top: 0; display: grid; gap: 2px; margin-left: var(--space-3); padding: var(--space-2) var(--space-3);
      border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); box-shadow: var(--shadow-md);
      font-size: var(--text-xs); white-space: nowrap; pointer-events: none; }
    .sp-tooltip.is-flipped { transform: translateX(calc(-100% - 2 * var(--space-3))); }
    .sp-tooltip strong { color: var(--color-text); font-size: var(--text-sm); }
    .sp-tooltip span { color: var(--color-text-muted); }
    .sp-top table { width: 100%; font-variant-numeric: tabular-nums; }
    .sp-top-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); gap: var(--space-6); }
    .sp-top { display: grid; gap: var(--space-2); align-content: start; margin: 0; padding: 0; border: 0; }
    .sp-top h3 { margin: 0; }
    .sp-top th[scope="row"] { min-width: 12rem; max-width: 22rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    .sp-top td, .sp-top thead th { white-space: nowrap; }
    @media (forced-colors: active) { .sp-line { stroke: CanvasText; } .sp-dot { forced-color-adjust: none; background: CanvasText; } .sp-area { display: none; } }
  `,
})
export class SearchPerformance implements OnChanges {
  @Input() organizationId = 0; @Input() projectId = 0; @Input() connectionId = 0;
  @Input() language: 'en' | 'tr' = 'en'; @Input() compact = false;
  readonly ranges = [7, 28, 90] as const;
  readonly width = WIDTH; readonly height = HEIGHT;
  readonly window = signal<7 | 28 | 90>(28);
  readonly metric = signal<Metric>('clicks');
  readonly summary = signal<Summary | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly active = signal<number | null>(null);
  /** Mirrors the `language` input so the data summary rows are rebuilt only when the data or the language changes. */
  private readonly languageSeen = signal<'en' | 'tr'>('en');
  private request = 0;

  /** C24.1b: the daily values table under the chart; one row per day in the window, unreported days stay "—". */
  readonly daily = computed(() => {
    this.languageSeen();
    const series = this.summary()?.series ?? [];
    return { columns: [this.t('Date'), this.t('Clicks'), this.t('Impressions'), this.t('Source')],
      rows: series.map((point) => ({ label: this.date(point.day),
        cells: [this.count(point.clicks), this.count(point.impressions), this.t(this.sourceLabel(point.source))] })) };
  });

  readonly chart = computed(() => {
    const series = this.summary()?.series ?? [];
    const metric = this.metric();
    const values = series.map((point) => point[metric]);
    const max = niceMax(Math.max(0, ...values.filter((value): value is number => value !== null)));
    const plotHeight = HEIGHT - TOP;
    const x = (index: number) => series.length > 1 ? index * WIDTH / (series.length - 1) : WIDTH / 2;
    const y = (value: number) => TOP + plotHeight - value / max * plotHeight;
    const lines: string[] = [], areas: string[] = [], dots: { x: number; y: number }[] = [];
    let run: number[] = [];
    const flush = () => {
      if (run.length === 1) dots.push({ x: x(run[0]), y: y(values[run[0]]!) });
      if (run.length > 1) {
        const line = run.map((index, position) => `${position ? 'L' : 'M'}${x(index).toFixed(1)},${y(values[index]!).toFixed(1)}`).join('');
        lines.push(line);
        areas.push(`${line}L${x(run.at(-1)!).toFixed(1)},${TOP + plotHeight}L${x(run[0]).toFixed(1)},${TOP + plotHeight}Z`);
      }
      run = [];
    };
    values.forEach((value, index) => { if (value === null) flush(); else run.push(index); });
    flush();
    const ticks = [0, max / 2, max].map((value) => ({ value, y: y(value) }));
    return { lines, areas, dots, ticks, x, y, values };
  });

  readonly activePoint = computed(() => {
    const index = this.active(), series = this.summary()?.series ?? [];
    if (index === null || !series[index]) return null;
    const { x, y, values } = this.chart();
    const value = values[index];
    return { x: x(index), y: value === null ? null : y(value), value, day: series[index].day };
  });

  constructor(private readonly api: AccountApi) {}

  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(performanceTurkish, text) : text; }

  /** C06.2d2: what the server's `scope` block says about the top pages (empty in the default scope). */
  scopeNotes() {
    return sourceScopeNotes(this.scope(), (text) => this.t(text), (value) => this.count(value));
  }

  /** C06.2d2: an empty top-pages table caused by the scope says so instead of "the report returned no rows". */
  scopedEmpty() { return scopedEmptyText(this.scope()); }

  wholeProperty(field: string) { return isWholeProperty(this.scope(), field); }

  /** C06.2d2: "whole property" beside the totals tiles and the daily chart when the scope cannot filter them. */
  totalsScopeNote() {
    const totals = this.wholeProperty('current') || this.wholeProperty('previous'), chart = this.wholeProperty('series');
    return totals && chart ? this.t('Whole property: the totals and the daily chart are not filtered by the project scope.')
      : totals ? this.t('Whole property: the totals are not filtered by the project scope.')
        : chart ? this.t('Whole property: the daily chart is not filtered by the project scope.') : null;
  }

  private scope() { return readSourceScope(this.summary()?.scope); }

  ngOnChanges(changes: SimpleChanges) {
    if (changes['language']) this.languageSeen.set(this.uiLanguage());
    if (Object.keys(changes).some((key) => key !== 'language' && key !== 'compact')) { this.summary.set(null); void this.load(); }
  }

  setWindow(days: 7 | 28 | 90) {
    if (days === this.window()) return;
    this.window.set(days); void this.load();
  }

  async load() {
    const request = ++this.request;
    this.loading.set(true); this.error.set(false); this.active.set(null);
    try {
      const response = await this.api.searchPerformance(this.organizationId, this.projectId, this.connectionId, this.window());
      if (request !== this.request) return;
      const body = response.body;
      if (response.status !== 200 || body['project_id'] !== this.projectId || body['connection_id'] !== this.connectionId
        || !isSummary(body)) throw new Error();
      this.summary.set(body);
    } catch {
      if (request === this.request) { this.summary.set(null); this.error.set(true); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  hover(event: PointerEvent) {
    const series = this.summary()?.series ?? [];
    const target = event.currentTarget as HTMLElement;
    const box = target.getBoundingClientRect();
    if (!series.length || !box.width) return;
    const ratio = (event.clientX - box.left) / box.width;
    this.active.set(Math.min(series.length - 1, Math.max(0, Math.round(ratio * (series.length - 1)))));
  }

  key(event: KeyboardEvent) {
    const last = (this.summary()?.series.length ?? 0) - 1;
    if (last < 0) return;
    const current = this.active();
    const next = event.key === 'ArrowRight' ? Math.min(last, (current ?? -1) + 1)
      : event.key === 'ArrowLeft' ? Math.max(0, (current ?? last + 1) - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
    if (next === null) return;
    event.preventDefault();
    this.active.set(next);
  }

  activeText() {
    const point = this.activePoint();
    return point ? `${this.date(point.day)}: ${point.value === null ? this.t('Not reported') : this.count(point.value)}` : '';
  }

  chartLabel() {
    const data = this.summary();
    return `${this.t(this.metric() === 'clicks' ? 'Daily clicks' : 'Daily impressions')}, ${data?.series.length ?? 0} ${this.t('days')}. `
      + this.t('Use the left and right arrow keys to read each day, or open the data summary below.');
  }

  change(metric: Metric) {
    const data = this.summary();
    const current = data?.current?.[metric], previous = data?.previous?.[metric];
    if (current === null || current === undefined || previous === null || previous === undefined) {
      return this.t('Change unknown: the earlier period is not fully reported');
    }
    if (previous === 0) return current === 0 ? this.t('No change vs previous period') : this.t('Up from zero vs previous period');
    const delta = (current - previous) / previous;
    const formatted = new Intl.NumberFormat(this.locale(), { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(delta);
    return `${formatted} ${this.t('vs previous')} ${data!.window_days} ${this.t('days')}`;
  }

  count(value: number | null | undefined) {
    return value === null || value === undefined ? '—' : new Intl.NumberFormat(this.locale()).format(value);
  }

  compactCount(value: number) {
    return new Intl.NumberFormat(this.locale(), { notation: 'compact', maximumFractionDigits: 1 }).format(value);
  }

  percent(value: string | null | undefined) {
    const number = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(number) ? new Intl.NumberFormat(this.locale(), { style: 'percent', maximumFractionDigits: 2 }).format(number) : '—';
  }

  decimal(value: string | null | undefined) {
    const number = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(number) ? new Intl.NumberFormat(this.locale(), { maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(number) : '—';
  }

  date(value: string | null | undefined) {
    if (!value) return '—';
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(year, month - 1, day)));
  }

  dateRange(start: string, end: string) {
    return start === end ? this.date(start) : `${this.date(start)} – ${this.date(end)}`;
  }

  sourceLabel(source: string | null) {
    return source === 'api_sync' ? 'Google API sync' : source === 'csv_import' ? 'CSV import' : 'Not reported';
  }

  private locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }
}

function niceMax(value: number) {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= value)!;
  return step * magnitude;
}

function isTotals(value: unknown): value is Totals {
  const row = value as Totals;
  return !!row && typeof row === 'object' && Number.isSafeInteger(row.observed_days)
    && (row.clicks === null || Number.isSafeInteger(row.clicks)) && (row.impressions === null || Number.isSafeInteger(row.impressions))
    && (row.ctr === null || typeof row.ctr === 'string') && (row.position === null || typeof row.position === 'string');
}

function isTop(value: unknown): value is Top | null {
  if (value === null) return true;
  const top = value as Top;
  return !!top && typeof top === 'object' && typeof top.source === 'string' && typeof top.start === 'string'
    && typeof top.end === 'string' && Array.isArray(top.rows) && top.rows.length <= 10
    && top.rows.every((row) => typeof row?.key === 'string' && Number.isSafeInteger(row.clicks) && Number.isSafeInteger(row.impressions));
}

function isSummary(value: Record<string, unknown>): value is Record<string, unknown> & Summary {
  const series = value['series'];
  return [7, 28, 90].includes(value['window_days'] as number) && (value['end'] === null || typeof value['end'] === 'string')
    && Array.isArray(series) && series.length <= 90
    && series.every((point) => typeof point?.day === 'string'
      && (point.clicks === null || Number.isSafeInteger(point.clicks)) && (point.impressions === null || Number.isSafeInteger(point.impressions)))
    && (value['current'] === null || isTotals(value['current'])) && (value['previous'] === null || isTotals(value['previous']))
    && isTop(value['top_queries']) && isTop(value['top_pages']);
}

const performanceTurkish: Readonly<Record<string, string>> = {
  ...SOURCE_SCOPE_TURKISH,
  'Search performance': 'Arama performansı', 'Google search performance': 'Google arama performansı', 'Date range': 'Tarih aralığı',
  '7 days': '7 gün', '28 days': '28 gün', '90 days': '90 gün',
  'Search performance is unavailable; this does not mean there were no clicks. Try again later.':
    'Arama performansı kullanılamıyor; bu, hiç tıklama olmadığı anlamına gelmez. Daha sonra yeniden deneyin.',
  'No performance data yet': 'Henüz performans verisi yok',
  'Request a daily sync or import a Search Console Dates CSV to see clicks and impressions over time.':
    'Zaman içindeki tıklamaları ve gösterimleri görmek için günlük eşitleme isteyin veya bir Search Console Tarihler CSV dosyası içe aktarın.',
  'Totals for the reported days': 'Raporlanan günlerin toplamları', 'Clicks': 'Tıklamalar', 'Impressions': 'Gösterimler',
  'Average CTR': 'Ortalama TO', 'Clicks ÷ impressions': 'Tıklamalar ÷ gösterimler', 'Average position': 'Ortalama konum',
  'Impression-weighted': 'Gösterim ağırlıklı', 'of': '/', 'days reported, through': 'gün raporlandı, son gün',
  'Unreported days are gaps, not zero.': 'Raporlanmayan günler sıfır değil, boşluktur.', 'Daily clicks': 'Günlük tıklamalar',
  'Daily impressions': 'Günlük gösterimler', 'Chart metric': 'Grafik ölçüsü', 'Not reported': 'Raporlanmadı',
  'Date': 'Tarih',
  'Source': 'Kaynak', 'Top queries': 'En iyi sorgular', 'Top pages': 'En iyi sayfalar', 'Query': 'Sorgu', 'Page': 'Sayfa',
  'CTR': 'TO', 'Position': 'Konum', 'Google reports top rows only; hidden rows are unknown.':
    'Google yalnızca en üst satırları raporlar; gizli satırlar bilinmiyor.',
  'The latest report returned no rows.': 'Son rapor hiç satır döndürmedi.',
  'No report recorded yet for this dimension.': 'Bu boyut için henüz kayıtlı rapor yok.',
  'Loading search performance.': 'Arama performansı yükleniyor.', 'days': 'gün',
  'Use the left and right arrow keys to read each day, or open the data summary below.':
    'Her günü okumak için sol ve sağ ok tuşlarını kullanın veya aşağıdaki veri özetini açın.',
  'Change unknown: the earlier period is not fully reported': 'Değişim bilinmiyor: önceki dönem tam raporlanmadı',
  'No change vs previous period': 'Önceki döneme göre değişim yok', 'Up from zero vs previous period': 'Önceki dönemde sıfırdan yükseldi',
  'vs previous': 'önceki', 'Google API sync': 'Google API eşitlemesi', 'CSV import': 'CSV içe aktarma',
  'Whole property: the totals and the daily chart are not filtered by the project scope.':
    'Tüm mülk: toplamlar ve günlük grafik proje kapsamına göre süzülmez.',
  'Whole property: the totals are not filtered by the project scope.': 'Tüm mülk: toplamlar proje kapsamına göre süzülmez.',
  'Whole property: the daily chart is not filtered by the project scope.': 'Tüm mülk: günlük grafik proje kapsamına göre süzülmez.',
};
