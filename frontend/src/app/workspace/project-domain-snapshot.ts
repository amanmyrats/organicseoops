import { reviewedText } from '../translation-review';
import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { BACKLINK_SCOPE_TURKISH, BACKLINK_WHOLE_PROPERTY, backlinkScopeNotes, backlinkWholeProperty } from './backlink-compare';
import { BAND_LABELS } from './site-health-copy';

/** C14.2: page over the C14.1a `GET …/domain-snapshot/` (stored evidence only; opening it never calls a provider).
 * Only the envelope and what the builder sets itself (`state`, `label`) are pinned; provider pass-through text is
 * tolerated. Each block is read on its own, so one malformed block reads "could not be read" without hiding the rest. */
export const SNAPSHOT_METHOD = 'domain-snapshot-v1';
type Scope = 'project' | 'competitor';
export type SnapshotTarget = { scope: Scope; origin: string; hostname: string | null; available: boolean };
export type SnapshotMarket = { location_code: number; language_code: string; location_label: string | null; language_label: string | null };
export type SnapshotListing = { targets: SnapshotTarget[]; targets_truncated: boolean; markets: SnapshotMarket[] };
type Missing = { state: 'unavailable'; reason: string } | { state: 'unreadable' };
export type OrganicBlock = Missing | { state: 'available'; collected_at: string | null; location_label: string | null; language_label: string | null;
  traffic: string | null; keywords: number | null; paid: string | null; buckets: Record<string, number | null> | null;
  top3: number | null; top10: number | null };
export type BacklinkBlock = Missing | { state: 'available'; collected_at: string | null; total: number | null; rows: number; hosts: number;
  dofollow: number; nofollow: number; unknown: number; fresh: number; lost: number; broken: number; has_more: boolean | null; scope: unknown };
export type CrawlBlock = Missing | { state: 'available'; collected_at: string | null; score: number | null; band: string | null;
  exact: boolean; partial: boolean; pages: number };
export type Snapshot = { target: { scope: Scope; origin: string; hostname: string }; location_code: number; language_code: string;
  organic: OrganicBlock; intent: Missing; backlinks: BacklinkBlock; crawl: CrawlBlock };

const BUCKETS: readonly [string, string][] = [['pos_1', '1'], ['pos_2_3', '2–3'], ['pos_4_10', '4–10'], ['pos_11_20', '11–20'],
  ['pos_21_30', '21–30'], ['pos_31_40', '31–40'], ['pos_41_50', '41–50'], ['pos_51_60', '51–60'], ['pos_61_70', '61–70'],
  ['pos_71_80', '71–80'], ['pos_81_90', '81–90'], ['pos_91_100', '91–100']];
const REASONS: Record<string, string> = {
  no_stored_estimate_for_this_market: 'No traffic estimate is stored for this host in this market and language. This is unknown, not zero.',
  stored_estimate_source_changed: 'The stored estimate was made for a target or setting that has changed since, so it is withheld.',
  provider_returned_no_estimate: 'The provider returned no estimate for this host, market and language. This never means zero traffic.',
  no_stored_backlink_sample: 'No backlink sample is stored for this host. This is unknown, not zero links.',
  stored_backlink_source_changed: 'The stored backlink sample was made for a target or setting that has changed since, so it is withheld.',
  stored_backlink_sample_unreadable: 'The stored backlink sample could not be read, so nothing is shown.',
  competitors_are_not_crawled: 'Competitors are never crawled for this snapshot. Crawl facts exist only for this project’s own hosts.',
  no_scored_crawl_yet: 'No crawl of this project has a health score yet.',
  no_stored_per_domain_intent_source: 'No per-domain intent source is stored, so the intent split is not shown. It needs an optional provider intent sample that is not set up yet.',
};
const LINKS: Record<string, [string, string]> = {
  no_stored_estimate_for_this_market: ['traffic-estimates', 'Open traffic estimates'],
  provider_returned_no_estimate: ['traffic-estimates', 'Open traffic estimates'],
  no_stored_backlink_sample: ['backlinks', 'Open backlinks'],
  no_scored_crawl_yet: ['site-health', 'Open site health'],
};

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const orNull = (value: unknown, check: (item: unknown) => boolean) => value === null || value === undefined || check(value);
const text = (value: unknown, max = 200) => typeof value === 'string' && value.length >= 1 && value.length <= max;
const stamp = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const amount = (value: unknown) => typeof value === 'string' && value.length <= 64 && value.trim() === value && value !== ''
  && Number.isFinite(Number(value)) && Number(value) >= 0;
const language = (value: unknown): value is string => typeof value === 'string' && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(value);
const isScope = (value: unknown): value is Scope => value === 'project' || value === 'competitor';
const host = (value: unknown): value is string => typeof value === 'string' && value.length <= 253 && /^[a-z0-9.-]+$/.test(value);
const optionalText = (value: unknown) => (text(value, 100) ? value as string : null);

/** The listing for this project; a wrong project or method, or a malformed row, rejects it whole. */
export function readListing(body: Record<string, unknown>, project: number): SnapshotListing | null {
  const targets = body['targets'], markets = body['markets'];
  if (body['project_id'] !== project || body['method'] !== SNAPSHOT_METHOD || typeof body['targets_truncated'] !== 'boolean'
    || !Array.isArray(targets) || targets.length > 150 || !Array.isArray(markets) || markets.length > 50) return null;
  if (!targets.every((row) => isRecord(row) && isScope(row['scope']) && text(row['origin'], 240) && typeof row['available'] === 'boolean'
    && (row['available'] ? host(row['hostname']) : row['hostname'] === null))) return null;
  if (!markets.every((row) => isRecord(row) && positive(row['location_code']) && language(row['language_code'])
    && orNull(row['location_label'], (item) => text(item, 100)) && orNull(row['language_label'], (item) => text(item, 100)))) return null;
  return { targets: targets as SnapshotTarget[], targets_truncated: body['targets_truncated'] as boolean,
    markets: (markets as Record<string, unknown>[]).map((row) => ({ location_code: row['location_code'] as number,
      language_code: row['language_code'] as string, location_label: optionalText(row['location_label']),
      language_label: optionalText(row['language_label']) })) };
}

function missing(value: Record<string, unknown>): Missing {
  return value['state'] === 'unavailable' && typeof value['reason'] === 'string' && /^[a-z0-9_]{1,80}$/.test(value['reason'])
    ? { state: 'unavailable', reason: value['reason'] } : { state: 'unreadable' };
}

export function readOrganic(value: unknown, code: number, lang: string): OrganicBlock {
  if (!isRecord(value)) return { state: 'unreadable' };
  if (value['state'] !== 'available') return missing(value);
  const market = value['market'], buckets = value['position_distribution'], summary = value['position_summary'];
  if (value['label'] !== 'provider_estimate' || !positive(value['job_id']) || !orNull(value['collected_at'], stamp) || value['device'] !== null
    || !isRecord(market) || market['location_code'] !== code || market['language_code'] !== lang
    || !orNull(value['estimated_monthly_organic_traffic'], amount) || !orNull(value['ranking_keyword_count'], count)
    || !orNull(value['estimated_paid_equivalent_cost_usd'], amount)
    || !(buckets === null || isRecord(buckets) && Object.keys(buckets).length === BUCKETS.length && BUCKETS.every(([key]) => orNull(buckets[key], count)))
    || !(summary === null || isRecord(summary) && orNull(summary['top_3'], count) && orNull(summary['top_10'], count))) return { state: 'unreadable' };
  return { state: 'available', collected_at: (value['collected_at'] as string | null) ?? null,
    location_label: optionalText(market['location_label']), language_label: optionalText(market['language_label']),
    traffic: (value['estimated_monthly_organic_traffic'] as string | null) ?? null, keywords: (value['ranking_keyword_count'] as number | null) ?? null,
    paid: (value['estimated_paid_equivalent_cost_usd'] as string | null) ?? null, buckets: buckets as Record<string, number | null> | null,
    top3: isRecord(summary) ? (summary['top_3'] as number | null) ?? null : null, top10: isRecord(summary) ? (summary['top_10'] as number | null) ?? null : null };
}

export function readBacklinks(value: unknown): BacklinkBlock {
  if (!isRecord(value)) return { state: 'unreadable' };
  if (value['state'] !== 'available') return missing(value);
  const keys = ['sample_rows', 'sample_referring_hosts', 'sample_dofollow', 'sample_nofollow', 'sample_dofollow_unknown', 'sample_new', 'sample_lost', 'sample_broken'];
  if (value['label'] !== 'provider_sample' || !positive(value['job_id']) || !orNull(value['collected_at'], stamp) || value['market'] !== null
    || value['device'] !== null || !orNull(value['provider_reported_total'], count) || !keys.every((key) => count(value[key]))
    || !orNull(value['has_more'], (item) => typeof item === 'boolean')) return { state: 'unreadable' };
  const n = (key: string) => value[key] as number, rows = n('sample_rows');
  // The flag counts are counts over the sampled rows, so none can exceed them.
  if (n('sample_dofollow') + n('sample_nofollow') + n('sample_dofollow_unknown') !== rows
    || ['sample_new', 'sample_lost', 'sample_broken'].some((key) => n(key) > rows)) return { state: 'unreadable' };
  return { state: 'available', collected_at: (value['collected_at'] as string | null) ?? null, total: (value['provider_reported_total'] as number | null) ?? null,
    rows, hosts: n('sample_referring_hosts'), dofollow: n('sample_dofollow'), nofollow: n('sample_nofollow'), unknown: n('sample_dofollow_unknown'),
    fresh: n('sample_new'), lost: n('sample_lost'), broken: n('sample_broken'), has_more: (value['has_more'] as boolean | null) ?? null, scope: value['scope'] ?? null };
}

export function readCrawl(value: unknown): CrawlBlock {
  if (!isRecord(value)) return { state: 'unreadable' };
  if (value['state'] !== 'available') return missing(value);
  const score = value['score'], band = value['band'];
  if (value['label'] !== 'own_crawl' || !orNull(value['collected_at'], stamp) || !positive(value['crawl_run_id'])
    || !orNull(score, (item) => count(item) && (item as number) <= 100) || !orNull(band, (item) => typeof item === 'string' && item in BAND_LABELS)
    || typeof value['score_exact'] !== 'boolean' || !count(value['pages_evaluated'])) return { state: 'unreadable' };
  return { state: 'available', collected_at: (value['collected_at'] as string | null) ?? null, score: (score as number | null) ?? null,
    band: (band as string | null) ?? null, exact: value['score_exact'] as boolean, partial: value['coverage_state'] === 'partial',
    pages: value['pages_evaluated'] as number };
}

/** One snapshot for exactly the requested target and market; the envelope must match, the blocks are read one by one. */
export function readSnapshot(body: Record<string, unknown>, project: number, target: SnapshotTarget, market: SnapshotMarket): Snapshot | null {
  const echoed = body['target'], echoedMarket = body['market'];
  if (body['project_id'] !== project || body['method'] !== SNAPSHOT_METHOD || body['device'] !== null || !isRecord(echoed)
    || echoed['scope'] !== target.scope || echoed['origin'] !== target.origin || echoed['hostname'] !== target.hostname || !host(echoed['hostname'])
    || !isRecord(echoedMarket) || echoedMarket['location_code'] !== market.location_code || echoedMarket['language_code'] !== market.language_code) return null;
  const intent = isRecord(body['intent']) ? missing(body['intent']) : { state: 'unreadable' as const };
  return { target: { scope: target.scope, origin: target.origin, hostname: echoed['hostname'] as string },
    location_code: market.location_code, language_code: market.language_code,
    organic: readOrganic(body['organic'], market.location_code, market.language_code), intent,
    backlinks: readBacklinks(body['backlinks']), crawl: readCrawl(body['crawl']) };
}

@Component({
  selector: 'app-project-domain-snapshot', imports: [NgTemplateOutlet, RouterLink],
  template: `
    <section class="workspace-panel ds" [attr.lang]="uiLanguage()" aria-labelledby="ds-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t('Return to project dashboard') }}</a></p>
        <span class="eyebrow">{{ t('Stored evidence only') }}</span>
        <h1 id="ds-title">{{ t('Domain snapshot') }}</h1>
        <p class="lead">{{ t('One view of a configured project or competitor host, joined from evidence this project already stored: a provider traffic estimate, a provider backlink sample and our own crawl. Opening it never calls a provider, starts a job or uses usage units.') }}</p>
      </header>
      @if (loading()) { <p role="status" class="is-loading">{{ t('Loading the domain snapshot.') }}</p> }
      @if (error()) { <p role="alert" class="alert alert-danger">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" class="alert alert-info">{{ t(message()) }}</p> }
      @if (listing(); as data) {
        @if (!data.markets.length) {
          <div class="empty-state ds-empty">
            <strong>{{ t('No market to show yet') }}</strong>
            <span>{{ t('A snapshot is read for one market and language, and markets come from stored traffic estimates. No estimate is stored for this project yet, so there is nothing to choose. Collect evidence first; every block then shows here without a new request.') }}</span>
            <span class="ds-links">
              <a [routerLink]="['/app/traffic-estimates', organizationId, projectId]">{{ t('Open traffic estimates') }}</a>
              <a [routerLink]="['/app/backlinks', organizationId, projectId]">{{ t('Open backlinks') }}</a>
              <a [routerLink]="['/app/site-health', organizationId, projectId]">{{ t('Open site health') }}</a>
            </span>
          </div>
        } @else {
          <form class="card ds-form" (submit)="show($event)">
            <div class="ds-field">
              <label for="ds-target">{{ t('Host') }}</label>
              <select id="ds-target" name="target" required [value]="targetKey()" (change)="targetKey.set($any($event.target).value)">
                @for (target of data.targets; track target.scope + ':' + target.origin) {
                  <option [value]="target.scope + ':' + target.origin" [disabled]="!target.available" [selected]="targetKey() === target.scope + ':' + target.origin">{{ t(target.scope === 'project' ? 'Project' : 'Competitor') }} · {{ target.hostname ?? target.origin }}@if (!target.available) { · {{ t('not usable') }} }</option>
                }
              </select>
            </div>
            <div class="ds-field">
              <label for="ds-market">{{ t('Market and language') }}</label>
              <select id="ds-market" name="market" required [value]="marketKey()" (change)="marketKey.set($any($event.target).value)" aria-describedby="ds-market-help">
                @for (market of data.markets; track marketValue(market)) {
                  <option [value]="marketValue(market)" [selected]="marketKey() === marketValue(market)">{{ marketText(market) }}</option>
                }
              </select>
            </div>
            <p id="ds-market-help" class="field-help">{{ t('Markets with a stored traffic estimate for any host of this project. The host you pick may have no estimate in that market.') }}</p>
            @if (data.targets_truncated) { <p class="field-help">{{ t('Only the first 100 project hosts are listed.') }}</p> }
            <div class="button-row"><button type="submit" [disabled]="loading()">{{ t('Show snapshot') }}</button></div>
          </form>
        }
      }
      @if (snapshot(); as s) {
        <h2 class="ds-heading"><span lang="">{{ s.target.hostname }}</span> · {{ t(s.target.scope === 'project' ? 'Project' : 'Competitor') }}</h2>
        <div class="ds-blocks">
          <section class="card ds-block" aria-labelledby="ds-organic">
            <h3 id="ds-organic">{{ t('Organic search') }} <span class="badge is-info">{{ t('Provider estimate') }}</span></h3>
            @if (s.organic; as block) {
              @if (block.state === 'available') {
                <ul class="metric-grid">
                  <li class="metric-tile"><span class="metric-label">{{ t('Modeled monthly organic clicks') }}</span><span class="metric-value">{{ number(block.traffic) }}</span>
                    <span class="metric-hint">{{ t('Provider model, not actual visits') }}</span><span class="ds-scope">{{ organicScope(s) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('Ranking keywords') }}</span><span class="metric-value">{{ number(block.keywords) }}</span>
                    <span class="metric-hint">{{ t('In the provider’s keyword database') }}</span><span class="ds-scope">{{ organicScope(s) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('Keywords in the top 3 / top 10') }}</span><span class="metric-value">{{ number(block.top3) }} / {{ number(block.top10) }}</span>
                    <span class="metric-hint">{{ t('Sums of the provider’s position buckets') }}</span><span class="ds-scope">{{ organicScope(s) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('Paid-search equivalent value') }}</span><span class="metric-value">{{ block.paid === null ? '—' : 'USD ' + number(block.paid) }}</span>
                    <span class="metric-hint">{{ t('Not revenue or spend') }}</span><span class="ds-scope">{{ organicScope(s) }}</span></li>
                </ul>
                @if (block.buckets; as buckets) {
                  <h4>{{ t('Keywords by provider position') }}</h4>
                  <p class="ds-scope">{{ organicScope(s) }}</p>
                  <ul class="bar-list">@for (bucket of bucketRows(buckets); track bucket.key) {
                    <li><span>{{ t('Positions') }} {{ bucket.label }}</span><span class="bar-value">{{ bucket.value === null ? t('unknown') : number(bucket.value) }}</span>
                      <span class="bar-track" aria-hidden="true"><span class="bar-fill" [style.width.%]="bucket.share"></span></span></li>
                  }</ul>
                }
              } @else { <ng-container *ngTemplateOutlet="gap; context: { $implicit: block }" /> }
            }
          </section>
          <section class="card ds-block" aria-labelledby="ds-intent">
            <h3 id="ds-intent">{{ t('Search intent split') }}</h3>
            <ng-container *ngTemplateOutlet="gap; context: { $implicit: s.intent }" />
          </section>
          <section class="card ds-block" aria-labelledby="ds-links">
            <h3 id="ds-links">{{ t('Backlinks') }} <span class="badge is-info">{{ t('Provider sample') }}</span></h3>
            @if (s.backlinks; as block) {
              @if (block.state === 'available') {
                <ul class="metric-grid">
                  <li class="metric-tile"><span class="metric-label">{{ t('Backlinks the provider reports') }}</span><span class="metric-value">{{ number(block.total) }}</span>
                    <span class="metric-hint">{{ t('Provider total for the host, not checked by us') }}</span><span class="ds-scope">{{ linkScope(block.collected_at) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('Referring hosts in the sample') }}</span><span class="metric-value">{{ number(block.hosts) }}</span>
                    <span class="metric-hint">{{ fill('Of {rows} sampled rows', { rows: block.rows }) }}</span><span class="ds-scope">{{ linkScope(block.collected_at) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('Follow / nofollow / unknown') }}</span><span class="metric-value">{{ number(block.dofollow) }} / {{ number(block.nofollow) }} / {{ number(block.unknown) }}</span>
                    <span class="metric-hint">{{ fill('Of {rows} sampled rows', { rows: block.rows }) }}</span><span class="ds-scope">{{ linkScope(block.collected_at) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('New / lost / broken') }}</span><span class="metric-value">{{ number(block.fresh) }} / {{ number(block.lost) }} / {{ number(block.broken) }}</span>
                    <span class="metric-hint">{{ t('Provider flags in the sample') }}</span><span class="ds-scope">{{ linkScope(block.collected_at) }}</span></li>
                </ul>
                @if (block.has_more !== false) { <p class="muted">{{ t('The sample is partial or its coverage is unknown. A link missing from it may still exist.') }}</p> }
                @for (note of scopeNotes(block.scope); track $index) { <p class="muted">{{ note }}</p> }
                @if (wholeProperty(block.scope)) { <p class="muted">{{ t(wholePropertyText) }}</p> }
              } @else { <ng-container *ngTemplateOutlet="gap; context: { $implicit: block }" /> }
            }
          </section>
          <section class="card ds-block" aria-labelledby="ds-crawl">
            <h3 id="ds-crawl">{{ t('Our crawl') }} <span class="badge is-success">{{ t('Own measurement') }}</span></h3>
            @if (s.crawl; as block) {
              @if (block.state === 'available') {
                <ul class="metric-grid">
                  <li class="metric-tile"><span class="metric-label">{{ t('Site health score') }}</span><span class="metric-value">{{ block.score === null ? '—' : block.score + ' / 100' }}</span>
                    <span class="metric-hint">{{ bandText(block.band) }}@if (!block.exact) { · {{ t('approximate') }} }</span><span class="ds-scope">{{ crawlScope(block.collected_at) }}</span></li>
                  <li class="metric-tile"><span class="metric-label">{{ t('Pages evaluated') }}</span><span class="metric-value">{{ number(block.pages) }}</span>
                    <span class="metric-hint">{{ block.partial ? t('Partial crawl') : t('Complete for the crawl scope') }}</span><span class="ds-scope">{{ crawlScope(block.collected_at) }}</span></li>
                </ul>
                <p class="muted">{{ t('The score covers the whole project crawl, every project host together, not only this host.') }}
                  <a [routerLink]="['/app/site-health', organizationId, projectId]">{{ t('Open site health') }}</a></p>
              } @else { <ng-container *ngTemplateOutlet="gap; context: { $implicit: block }" /> }
            }
          </section>
        </div>
        <details class="ds-method">
          <summary>{{ t('How this snapshot is built') }}</summary>
          <ol>@for (rule of rules(); track rule) { <li>{{ rule }}</li> }</ol>
        </details>
      }
      <ng-template #gap let-block>
        <p class="ds-gap"><strong>{{ t('Unavailable') }}</strong>
          {{ block.state === 'unreadable' ? t('This block could not be read, so nothing is shown. It is not zero.') : reasonText(block.reason) }}
          @if (block.state === 'unavailable' && link(block.reason); as target) {
            <a [routerLink]="['/app/' + target[0], organizationId, projectId]">{{ t(target[1]) }}</a>
          }</p>
      </ng-template>
    </section>`,
  styles: `
    .ds { overflow-wrap: anywhere; }
    .ds-form { display: grid; gap: var(--space-3); max-width: 52rem; grid-template-columns: repeat(auto-fit, minmax(min(14rem, 100%), 1fr)); }
    .ds-form > :is(p, .button-row) { grid-column: 1 / -1; margin: 0; }
    .ds-field { display: grid; gap: var(--space-1); }
    .ds-heading { margin-block: var(--space-6) var(--space-3); }
    .ds-blocks { display: grid; gap: var(--space-4); }
    .ds-block { display: grid; gap: var(--space-3); } .ds-block > * { margin: 0; }
    .ds-block h3 { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
    .ds-scope { display: block; color: var(--color-text-muted); font-size: var(--text-xs); margin-top: var(--space-1); }
    .ds-gap { color: var(--color-text-muted); } .ds-gap strong { color: var(--color-text); margin-inline-end: var(--space-1); }
    .ds-gap a { margin-inline-start: var(--space-2); }
    .ds-links { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
    .ds-method { margin-top: var(--space-5); } .ds-method ol { display: grid; gap: var(--space-2); padding-inline-start: var(--space-5); }
  `,
})
export class ProjectDomainSnapshot implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  organizationId = 0; projectId = 0;
  readonly listing = signal<SnapshotListing | null>(null);
  readonly snapshot = signal<Snapshot | null>(null);
  readonly targetKey = signal('');
  readonly marketKey = signal('');
  readonly loading = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  readonly rules = computed(() => METHOD_RULES[this.uiLanguage()]);
  private generation = 0;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Domain snapshot')} — OrganicSEOOps`));
  }

  t(value: string) { return this.uiLanguage() === 'tr' ? reviewedText(snapshotTurkish, value) : value; }
  fill(value: string, values: Record<string, number>) {
    return Object.entries(values).reduce((result, [key, item]) => result.replace(`{${key}}`, this.number(item)), this.t(value));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId'));
      this.message.set(''); void this.load();
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  /** Reads the targets and markets, keeps a still-listed choice, else picks the first usable project host and market, and shows it. */
  async load(show = true) {
    const generation = ++this.generation, project = this.projectId;
    this.listing.set(null); this.snapshot.set(null); this.error.set(''); this.loading.set(true);
    try {
      const result = await this.api.projectDomainSnapshot(this.organizationId, project);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readListing(result.body, project) : null;
      if (!data) throw new Error();
      this.listing.set(data);
      const usable = data.targets.filter((row) => row.available);
      if (!usable.some((row) => this.key(row) === this.targetKey()))
        this.targetKey.set(usable.length ? this.key(usable.find((row) => row.scope === 'project') ?? usable[0]) : '');
      if (!data.markets.some((row) => this.marketValue(row) === this.marketKey()))
        this.marketKey.set(data.markets.length ? this.marketValue(data.markets[0]) : '');
      this.loading.set(false);
      if (show && this.targetKey() && this.marketKey()) await this.fetchSnapshot(generation);
    } catch {
      if (generation === this.generation) this.error.set('The domain snapshot is unavailable right now. Refresh the page or check your project access.');
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  show(event: Event) {
    event.preventDefault();
    if (this.loading()) return;
    this.message.set('');
    void this.fetchSnapshot(++this.generation);
  }

  private async fetchSnapshot(generation: number) {
    const data = this.listing(), project = this.projectId;
    const target = data?.targets.find((row) => row.available && this.key(row) === this.targetKey());
    const market = data?.markets.find((row) => this.marketValue(row) === this.marketKey());
    if (!target || !market) return;
    this.snapshot.set(null); this.error.set(''); this.loading.set(true);
    try {
      const result = await this.api.projectDomainSnapshot(this.organizationId, project, { scope: target.scope, origin: target.origin,
        location_code: market.location_code, language_code: market.language_code });
      if (generation !== this.generation || this.destroy.destroyed) return;
      if (result.status === 404) {
        // The host is no longer configured: refresh the choices and stop there (no automatic retry, so no loop).
        this.loading.set(false); await this.load(false);
        if (!this.destroy.destroyed) this.message.set('That host is no longer configured for this project, so the list was refreshed.');
        return;
      }
      const snapshot = result.status === 200 ? readSnapshot(result.body, project, target, market) : null;
      if (!snapshot) throw new Error();
      this.snapshot.set(snapshot);
    } catch {
      if (generation === this.generation) this.error.set('This snapshot could not be read. Nothing is shown; refresh and try again.');
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  key(row: SnapshotTarget) { return `${row.scope}:${row.origin}`; }
  marketValue(row: SnapshotMarket) { return `${row.location_code}|${row.language_code}`; }
  marketText(row: Pick<SnapshotMarket, 'location_code' | 'language_code' | 'location_label' | 'language_label'>) {
    return `${row.location_label ?? `${this.t('location')} ${row.location_code}`} · ${row.language_label ?? row.language_code}`;
  }
  /** The listing's labels for the shown market, then the block's own, then the codes. */
  organicScope(s: Snapshot) {
    const listed = this.listing()?.markets.find((row) => row.location_code === s.location_code && row.language_code === s.language_code);
    const block = s.organic.state === 'available' ? s.organic : null;
    const market = this.marketText({ location_code: s.location_code, language_code: s.language_code,
      location_label: listed?.location_label ?? block?.location_label ?? null, language_label: listed?.language_label ?? block?.language_label ?? null });
    return `${market} · ${this.t('device not reported by the source')} · ${this.day('collected', block?.collected_at ?? null)}`;
  }
  linkScope(collected: string | null) { return `${this.t('No market or device (link sample)')} · ${this.day('collected', collected)}`; }
  crawlScope(collected: string | null) { return `${this.t('Our crawl, no market or device')} · ${this.day('completed', collected)}`; }
  reasonText(reason: string) { return this.t(REASONS[reason] ?? 'This block is unavailable for a reason this page does not know. Nothing is shown, and it is not zero.'); }
  link(reason: string) { return LINKS[reason] ?? null; }
  bandText(band: string | null) { const label = BAND_LABELS[band ?? 'not_scored'] ?? BAND_LABELS['not_scored']; return label[this.uiLanguage()]; }
  /** C06.2d2e: the sample counts follow the project's path/URL scope; the provider total does not. */
  readonly wholePropertyText = BACKLINK_WHOLE_PROPERTY;
  scopeNotes(scope: unknown) { return backlinkScopeNotes(scope, (value) => this.t(value)); }
  wholeProperty(scope: unknown) { return backlinkWholeProperty(scope); }
  bucketRows(buckets: Record<string, number | null>) {
    const max = Math.max(1, ...BUCKETS.map(([key]) => buckets[key] ?? 0));
    return BUCKETS.map(([key, label]) => ({ key, label, value: buckets[key] ?? null, share: Math.round(((buckets[key] ?? 0) / max) * 100) }));
  }
  private locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-GB'; }
  number(value: string | number | null) {
    if (value === null) return '—';
    return new Intl.NumberFormat(this.locale(), { maximumFractionDigits: 2 }).format(Number(value));
  }
  /** "collected 1 Nov 2026 (UTC)" / "completed …", or "date not recorded"; never a made-up date. */
  day(verb: 'collected' | 'completed', value: string | null) {
    const date = value === null ? null : new Date(value);
    if (!date || Number.isNaN(date.getTime())) return this.t('date not recorded');
    return `${this.t(verb)} ${new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date)} (UTC)`;
  }
}

const METHOD_RULES: Record<'en' | 'tr', string[]> = {
  en: ['Every figure comes from evidence stored earlier in this project. Opening the snapshot never calls a provider.',
    'Traffic, keyword counts and the position distribution are one provider estimate for one market and language, with the provider’s own definition. They are not actual visits and compare only within the same market and method.',
    'Keywords in the top 3 = provider positions 1 plus 2–3; top 10 adds positions 4–10. Each sum is shown only when every bucket in it is known.',
    'Backlinks are a provider sample of the selected host, with no market or device. A link missing from the sample is not proof that it does not exist.',
    'Crawl facts exist only for this project’s own crawl. Competitors are never crawled for this snapshot.',
    'A missing block reads unavailable with its reason, never zero.'],
  tr: ['Her rakam bu projede daha önce kaydedilmiş kanıttan gelir. Özeti açmak hiçbir zaman sağlayıcıya çağrı yapmaz.',
    'Trafik, anahtar kelime sayıları ve konum dağılımı, sağlayıcının kendi tanımıyla tek pazar ve dil için tek bir sağlayıcı tahminidir. Gerçek ziyaret değildir ve yalnızca aynı pazar ve yöntem içinde karşılaştırılabilir.',
    'İlk 3’teki anahtar kelimeler = sağlayıcının 1. konumu ile 2–3. konumlarının toplamı; ilk 10, buna 4–10. konumları ekler. Her toplam yalnızca içindeki tüm gruplar biliniyorsa gösterilir.',
    'Geri bağlantılar, seçilen ana makinenin pazar veya cihaz içermeyen bir sağlayıcı örneğidir. Örnekte olmayan bir bağlantı, var olmadığının kanıtı değildir.',
    'Tarama bilgileri yalnızca bu projenin kendi taraması için vardır. Rakipler bu özet için hiçbir zaman taranmaz.',
    'Eksik bir bölüm sıfır olarak değil, nedeniyle birlikte kullanılamıyor olarak gösterilir.'],
};

export const snapshotTurkish: Readonly<Record<string, string>> = {
  ...BACKLINK_SCOPE_TURKISH,
  'Return to project dashboard': 'Proje panosuna dön',
  'Stored evidence only': 'Yalnızca kayıtlı kanıt',
  'Domain snapshot': 'Alan adı özeti',
  'One view of a configured project or competitor host, joined from evidence this project already stored: a provider traffic estimate, a provider backlink sample and our own crawl. Opening it never calls a provider, starts a job or uses usage units.': 'Yapılandırılmış bir proje veya rakip ana makinesinin, bu projenin daha önce kaydettiği kanıtlardan birleştirilen tek görünümü: bir sağlayıcı trafik tahmini, bir sağlayıcı geri bağlantı örneği ve kendi taramamız. Açmak hiçbir zaman sağlayıcıya çağrı yapmaz, iş başlatmaz veya kullanım birimi harcamaz.',
  'Loading the domain snapshot.': 'Alan adı özeti yükleniyor.',
  'No market to show yet': 'Henüz gösterilecek pazar yok',
  'A snapshot is read for one market and language, and markets come from stored traffic estimates. No estimate is stored for this project yet, so there is nothing to choose. Collect evidence first; every block then shows here without a new request.': 'Özet tek bir pazar ve dil için okunur ve pazarlar kayıtlı trafik tahminlerinden gelir. Bu proje için henüz kayıtlı tahmin yok; bu yüzden seçilecek bir şey yok. Önce kanıt toplayın; ardından her bölüm yeni bir istek olmadan burada görünür.',
  'Open traffic estimates': 'Trafik tahminlerini aç',
  'Open backlinks': 'Geri bağlantıları aç',
  'Open site health': 'Site sağlığını aç',
  'Host': 'Ana makine',
  'Project': 'Proje',
  'Competitor': 'Rakip',
  'not usable': 'kullanılamaz',
  'Market and language': 'Pazar ve dil',
  'Markets with a stored traffic estimate for any host of this project. The host you pick may have no estimate in that market.': 'Bu projenin herhangi bir ana makinesi için kayıtlı trafik tahmini olan pazarlar. Seçtiğiniz ana makinenin o pazarda tahmini olmayabilir.',
  'Only the first 100 project hosts are listed.': 'Yalnızca ilk 100 proje ana makinesi listelenir.',
  'Show snapshot': 'Özeti göster',
  'Organic search': 'Organik arama',
  'Provider estimate': 'Sağlayıcı tahmini',
  'Modeled monthly organic clicks': 'Modellenmiş aylık organik tıklama',
  'Provider model, not actual visits': 'Sağlayıcı modeli, gerçek ziyaret değil',
  'Ranking keywords': 'Sıralanan anahtar kelimeler',
  'In the provider’s keyword database': 'Sağlayıcının anahtar kelime veritabanında',
  'Keywords in the top 3 / top 10': 'İlk 3 / ilk 10’daki anahtar kelimeler',
  'Sums of the provider’s position buckets': 'Sağlayıcının konum gruplarının toplamları',
  'Paid-search equivalent value': 'Ücretli arama eşdeğer değeri',
  'Not revenue or spend': 'Gelir veya harcama değildir',
  'Keywords by provider position': 'Sağlayıcı konumuna göre anahtar kelimeler',
  'Positions': 'Konumlar',
  'unknown': 'bilinmiyor',
  'Search intent split': 'Arama niyeti dağılımı',
  'Backlinks': 'Geri bağlantılar',
  'Provider sample': 'Sağlayıcı örneği',
  'Backlinks the provider reports': 'Sağlayıcının bildirdiği geri bağlantılar',
  'Provider total for the host, not checked by us': 'Ana makine için sağlayıcı toplamı, bizim tarafımızdan kontrol edilmedi',
  'Referring hosts in the sample': 'Örnekteki yönlendiren ana makineler',
  'Of {rows} sampled rows': 'Örneklenen {rows} satır içinde',
  'Follow / nofollow / unknown': 'Follow / nofollow / bilinmeyen',
  'New / lost / broken': 'Yeni / kayıp / bozuk',
  'Provider flags in the sample': 'Örnekteki sağlayıcı işaretleri',
  'The sample is partial or its coverage is unknown. A link missing from it may still exist.': 'Örnek kısmi veya kapsamı bilinmiyor. Örnekte olmayan bir bağlantı yine de var olabilir.',
  'Our crawl': 'Kendi taramamız',
  'Own measurement': 'Kendi ölçümümüz',
  'Site health score': 'Site sağlığı puanı',
  'approximate': 'yaklaşık',
  'Pages evaluated': 'Değerlendirilen sayfalar',
  'Partial crawl': 'Kısmi tarama',
  'Complete for the crawl scope': 'Tarama kapsamı için tam',
  'The score covers the whole project crawl, every project host together, not only this host.': 'Puan yalnızca bu ana makineyi değil, tüm proje ana makineleriyle birlikte projenin tüm taramasını kapsar.',
  'How this snapshot is built': 'Bu özet nasıl oluşturulur',
  'Unavailable': 'Kullanılamıyor',
  'This block could not be read, so nothing is shown. It is not zero.': 'Bu bölüm okunamadı; bu yüzden hiçbir şey gösterilmiyor. Sıfır değildir.',
  'This block is unavailable for a reason this page does not know. Nothing is shown, and it is not zero.': 'Bu bölüm, bu sayfanın bilmediği bir nedenle kullanılamıyor. Hiçbir şey gösterilmiyor ve sıfır değildir.',
  'No traffic estimate is stored for this host in this market and language. This is unknown, not zero.': 'Bu ana makine için bu pazar ve dilde kayıtlı trafik tahmini yok. Bu bilinmeyen bir durumdur, sıfır değildir.',
  'The stored estimate was made for a target or setting that has changed since, so it is withheld.': 'Kayıtlı tahmin, o zamandan beri değişen bir hedef veya ayar için yapıldı; bu yüzden gösterilmiyor.',
  'The provider returned no estimate for this host, market and language. This never means zero traffic.': 'Sağlayıcı bu ana makine, pazar ve dil için tahmin döndürmedi. Bu asla sıfır trafik anlamına gelmez.',
  'No backlink sample is stored for this host. This is unknown, not zero links.': 'Bu ana makine için kayıtlı geri bağlantı örneği yok. Bu bilinmeyen bir durumdur, sıfır bağlantı değildir.',
  'The stored backlink sample was made for a target or setting that has changed since, so it is withheld.': 'Kayıtlı geri bağlantı örneği, o zamandan beri değişen bir hedef veya ayar için yapıldı; bu yüzden gösterilmiyor.',
  'The stored backlink sample could not be read, so nothing is shown.': 'Kayıtlı geri bağlantı örneği okunamadı; bu yüzden hiçbir şey gösterilmiyor.',
  'Competitors are never crawled for this snapshot. Crawl facts exist only for this project’s own hosts.': 'Rakipler bu özet için hiçbir zaman taranmaz. Tarama bilgileri yalnızca bu projenin kendi ana makineleri için vardır.',
  'No crawl of this project has a health score yet.': 'Bu projenin hiçbir taramasının henüz sağlık puanı yok.',
  'No per-domain intent source is stored, so the intent split is not shown. It needs an optional provider intent sample that is not set up yet.': 'Alan adı başına kayıtlı niyet kaynağı yok; bu yüzden niyet dağılımı gösterilmiyor. Henüz kurulmamış isteğe bağlı bir sağlayıcı niyet örneği gerekir.',
  'That host is no longer configured for this project, so the list was refreshed.': 'Bu ana makine artık bu proje için yapılandırılmamış; bu yüzden liste yenilendi.',
  'The domain snapshot is unavailable right now. Refresh the page or check your project access.': 'Alan adı özeti şu anda kullanılamıyor. Sayfayı yenileyin veya proje erişiminizi kontrol edin.',
  'This snapshot could not be read. Nothing is shown; refresh and try again.': 'Bu özet okunamadı. Hiçbir şey gösterilmiyor; yenileyip yeniden deneyin.',
  'location': 'konum',
  'device not reported by the source': 'kaynak cihaz bildirmiyor',
  'No market or device (link sample)': 'Pazar veya cihaz yok (bağlantı örneği)',
  'Our crawl, no market or device': 'Kendi taramamız, pazar veya cihaz yok',
  'completed': 'tamamlandı',
  'collected': 'toplandı',
  'date not recorded': 'tarih kaydedilmedi',
};
