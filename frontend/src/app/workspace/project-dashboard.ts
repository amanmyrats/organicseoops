import { reviewedText } from '../translation-review';
import { Title } from '@angular/platform-browser';
import { Component, DestroyRef, effect, OnInit, signal, computed } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { SearchPerformance } from './search-performance';
import { isDay, urlChoice, urlDay, viewQuery, writeView } from './url-state';
import { environment } from '../../environments/environment';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { BAND_LABELS, pick } from './site-health-copy';
import { SetupCard } from './setup-card';
import { WhatsNewCard } from './whats-new';
import { buildSetupSteps, canReadVerifications, SetupRaw, SetupStep } from './setup-progress';

type Source = { id: number; provider: string; state: string; scope_current: boolean; data_status?: string;
  latest_import?: { status: string; coverage_state: string; date_end: string; source_completeness: string } | null;
  sync?: { status: string; quota_state: string; fresh_through: string | null; error_category: string } | null };
type Finding = { id: number; subject: string; detector: string; method_version: string; confidence: string;
  source_current: boolean; detected_at: string; review: { priority: string; estimated_effort: string;
    business_relevance: string; review_reason: string } | null };
type Action = { action_id: string; state: string; action_kind: string; source_current: boolean;
  affected_urls: string[]; acceptance_criteria: string; implemented_at: string | null };
type Local = { location_label: string; eligibility: string; source_current: boolean };
/** Latest stored site health score (C01.4c); `score`/`band` are already effective under current suppressions. */
type HealthScore = { score: number | null; band: string; exact: boolean; completed_at: string | null };
type Health = { latest: HealthScore | null; previous: HealthScore | null; newer_unscored: boolean };
const HEALTH_METHOD = 'site-health-v1';
const HEALTH_BANDS = ['poor', 'needs_work', 'good', 'excellent', 'not_scored'];
/** C23.1: the values of the dashboard's fixed filter selects, the only ones a shared link may carry. */
const SOURCE_STATES = ['all', 'current', 'unavailable'] as const;
const PRIORITIES = ['all', 'high', 'medium', 'low', 'unprioritized'] as const;
const ACTION_STATES = ['all', 'proposed', 'accepted', 'in_progress', 'implemented', 'verified', 'outcome_reviewed', 'dismissed'] as const;
/** A recorded provider key (`google_search_console`, …); it is checked against the loaded sources before it filters. */
const PROVIDER_KEY = /^[a-z][a-z0-9_]{0,39}$/;
type DashboardFilter = 'sources' | 'provider' | 'priority' | 'since' | 'actions';

/** Reads the site health list for the dashboard tile; anything malformed or foreign reads as unavailable (null). */
export function readHealth(body: Record<string, unknown>, project: number): Health | null {
  const rows = body['snapshots'], unscored = body['unscored_crawls'];
  if (body['project_id'] !== project || body['method_version'] !== HEALTH_METHOD || !Array.isArray(rows)
      || !Array.isArray(unscored)) return null;
  const read = (row: unknown): HealthScore | null => {
    if (!row || typeof row !== 'object') return null;
    const item = row as Record<string, unknown>, score = item['score'], completed = item['crawl_completed_at'];
    if (!(score === null || Number.isSafeInteger(score) && (score as number) >= 0 && (score as number) <= 100)
        || typeof item['band'] !== 'string' || !HEALTH_BANDS.includes(item['band'])
        || typeof item['score_exact'] !== 'boolean' || !(completed === null || typeof completed === 'string')) return null;
    return { score: score as number | null, band: item['band'], exact: item['score_exact'], completed_at: completed as string | null };
  };
  const latest = rows.length ? read(rows[0]) : null, previous = rows.length > 1 ? read(rows[1]) : null;
  if (rows.length && !latest || rows.length > 1 && !previous) return null;
  const newest = unscored[0] as Record<string, unknown> | undefined;
  const newestAt = newest && typeof newest['crawl_completed_at'] === 'string' ? Date.parse(newest['crawl_completed_at']) : NaN;
  const latestAt = latest?.completed_at ? Date.parse(latest.completed_at) : NaN;
  return { latest, previous, newer_unscored: !Number.isNaN(newestAt) && (Number.isNaN(latestAt) || newestAt > latestAt) };
}

@Component({
  selector: 'app-project-dashboard',
  imports: [RouterLink, SearchPerformance, SetupCard, WhatsNewCard],
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-panel" aria-labelledby="dashboard-title">
      <h1 id="dashboard-title">{{ t("Dashboard") }}</h1>
      <p class="back-link"><a routerLink="/app">{{ t("Return to organization and project selection") }}</a></p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading this project's evidence. Earlier project data is cleared.") }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (!loading() && !error()) {
        <p class="dash-lead"><strong lang="">{{ projectName() }}</strong>. {{ t("Current source observations, human priorities and actions appear separately. The site health score covers technical crawl issues only, with its formula on the Site health page; no universal rank, guaranteed outcome, inferred conversion or automatic fix is calculated.") }}</p>
        <p class="dash-access">{{ t("Organization access:") }} <span class="status-pill" [class.is-success]="accessState() === 'active'" [class.is-warning]="accessState() && accessState() !== 'active'" lang="en">{{ accessState() || 'unavailable' }}</span></p>
        <p class="dash-access-note">{{ t("Trial expiry or read-only access is not evidence deletion or a reason to start new paid work.") }}</p>
        @if (accessError()) { <p role="alert" class="alert alert-warning">{{ t("Entitlement state unavailable; do not assume this project can launch work.") }}</p> }
        <app-setup-card [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [steps]="setupSteps()" />
        <app-whats-new [language]="uiLanguage()" />
        <ul class="metric-grid dash-metrics" [attr.aria-label]="t('Project at a glance')">
          <li class="metric-tile"><span class="metric-label">{{ t("Current sources") }}</span>
            <span class="metric-value">{{ sourceError() ? '—' : currentSourceCount() + ' / ' + sources().length }}</span>
            <span class="metric-hint">{{ t(sourceError() ? 'Unavailable, not zero' : 'Active in current project scope') }}</span></li>
          <li class="metric-tile"><span class="metric-label">{{ t("Finding candidates") }}</span>
            <span class="metric-value">{{ findingError() ? '—' : findings().length + (findingTruncated() ? '+' : '') }}</span>
            <span class="metric-hint">{{ findingError() ? t('Unavailable, not zero') : highPriorityCount() + ' ' + t('high human priority') }}</span></li>
          <li class="metric-tile"><span class="metric-label">{{ t("Open actions") }}</span>
            <span class="metric-value">{{ actionError() ? '—' : openActionCount() }}</span>
            <span class="metric-hint">{{ actionError() ? t('Unavailable, not zero') : actions().length + ' ' + t('recorded in total') }}</span></li>
          <li class="metric-tile"><span class="metric-label">{{ t("Local reviews") }}</span>
            <span class="metric-value">{{ localError() ? '—' : locals().length }}</span>
            <span class="metric-hint">{{ t(localError() ? 'Unavailable, not zero' : 'User-entered locations') }}</span></li>
          <li class="metric-tile dash-health"><span class="metric-label">{{ t("Site health") }}</span>
            <span class="metric-value">@if (healthScore() !== null) { {{ healthScore() }}<span class="dash-health-max"> / 100</span> } @else { — }</span>
            @if (healthError()) { <span class="metric-hint">{{ t("Unavailable, not zero") }}</span> }
            @else if (!healthLatest()) { <span class="metric-hint">{{ t("No crawl scored yet. This is not a clean result.") }}</span> }
            @else {
              <span class="metric-hint dash-health-meta">
                <span [class]="'status-pill ' + bandClass(healthLatest()!.band)">{{ bandLabel(healthLatest()!.band) }}</span>
                @if (healthDelta(); as delta) { <span class="dash-health-delta">{{ delta }}</span> }
              </span>
              @if (healthLatest()!.score === null) { <span class="metric-hint">{{ t("No page was evaluated in the latest scored crawl. This is not a clean result.") }}</span> }
              @if (!healthLatest()!.exact) { <span class="metric-hint">{{ t("Approximate: an older stored crawl lists only part of its affected URLs.") }}</span> }
              @if (health()!.newer_unscored) { <span class="metric-hint">{{ t("A newer crawl has no score yet. Shown: crawl completed") }} {{ when(healthLatest()!.completed_at) }}.</span> }
            }
            <a class="dash-health-link" [routerLink]="['/app/site-health', organizationId, projectId]">{{ t("Open site health") }}</a></li>
        </ul>
        @if (!sourceError()) {
          <section class="card dash-perf" [attr.aria-labelledby]="searchSource() ? 'sp-title-' + searchSource()!.id : 'dash-perf-title'">
            @if (searchSource(); as source) {
              <app-search-performance [organizationId]="organizationId" [projectId]="projectId" [connectionId]="source.id"
                [language]="uiLanguage()" [compact]="true" />
              <p class="dash-perf-link"><a [routerLink]="['/app/search-console', organizationId, projectId]">{{ t("Open Google Search Console for top queries, pages and syncs") }}</a></p>
            } @else {
              <h2 id="dash-perf-title">{{ t("Google search performance") }}</h2>
              <div class="empty-state">
                <strong>{{ t("See clicks and impressions over time") }}</strong>
                <p>{{ t("Connect Google Search Console or import its CSV exports to chart this website’s search performance.") }}</p>
                <a class="button-link" [routerLink]="['/app/search-console', organizationId, projectId]">{{ t("Connect Google Search Console") }}</a>
              </div>
            }
          </section>
        }
        <div class="dash-next"><nav [attr.aria-label]="t('Project review destinations')">
          <h2 class="dash-next-title">{{ t("Next steps") }}</h2>
          <div class="link-grid">
            <a [routerLink]="['/app/findings', organizationId, projectId]">{{ t("Review findings and set human priorities") }}</a>
            <a [routerLink]="['/app/onboarding', organizationId, projectId]">{{ t("Connect and manage data sources") }}</a>
            <a [routerLink]="['/app/first-audit', organizationId, projectId]">{{ t("Review first-audit progress and bounded next actions") }}</a>
            <a [routerLink]="['/app/actions', organizationId, projectId]">{{ t("Review assigned actions and outcomes") }}</a>
            <a [routerLink]="['/app/reports', organizationId, projectId]">{{ t("Export project evidence and manage report shares") }}</a>
            <a [routerLink]="['/app/report-builder', organizationId, projectId]">{{ t("Open frozen report documents") }}</a>
            @if (!environment.production) { <a [routerLink]="['/app/jobs', organizationId, projectId]">{{ t("Diagnostic job progress (development)") }}</a> }
          </div>
          <p class="dash-more">{{ t("Every other area — search engines, market research, content, local, authority, AI visibility, technical checks, competitors and repository — is in the workspace menu.") }}</p>
        </nav></div>
        <div class="dash-grid">
        <section class="card dash-card" aria-labelledby="sources-title">
          <h2 id="sources-title">{{ t("Sources and freshness") }}</h2>
          <div class="filter-bar">
            <div class="field">
              <label for="source-filter">{{ t("Filter sources by availability") }}</label>
              <select id="source-filter" [value]="sourceFilter()" (change)="setFilter('sources', $any($event.target).value)">
                <option value="all">{{ t("All source states") }}</option><option value="current">{{ t("Current scope") }}</option>
                <option value="unavailable">{{ t("Disconnected, stale or unavailable") }}</option>
              </select>
            </div>
            <div class="field">
              <label for="provider-filter">{{ t("Filter by recorded provider") }}</label>
              <select id="provider-filter" (change)="setFilter('provider', $any($event.target).value)">
                <option value="all" [selected]="providerFilter() === 'all'">{{ t("All providers") }}</option>
                @for (provider of providerChoices(); track provider) { <option lang="en" [value]="provider" [selected]="provider === providerFilter()">{{ provider }}</option> }
              </select>
            </div>
          </div>
          @if (sourceError()) { <p role="alert">{{ t("Source status unavailable; no missing source is treated as zero activity.") }}</p> }
          @else if (!sources().length) { <p>{{ t("No source record is connected. Manual onboarding and labeled CSV evidence remain possible where configured.") }}</p> }
          @else {
            @if (!filteredSources().length) { <p>{{ t("No sources match this filter; other source states remain available above.") }}</p> }
            <ul class="record-list">@for (source of filteredSources(); track source.id) {
              <li><span lang="en">{{ source.provider }} · {{ source.state }}</span> · {{ t(source.scope_current ? 'current project scope' : 'stale/foreign scope unavailable') }}.
                @if (source.latest_import) { <span> {{ t("Latest file") }} <span lang="en">{{ source.latest_import.status }} / {{ source.latest_import.coverage_state }}</span>, {{ t("through") }} {{ source.latest_import.date_end }}. {{ t("Provider completeness") }} <span lang="en">{{ source.latest_import.source_completeness }}</span>.</span> }
                @if (source.sync) { <span> {{ t("API sync") }} <span lang="en">{{ source.sync.status }}</span>; {{ t("reported fresh through") }} {{ source.sync.fresh_through || t('unknown') }}; {{ t("quota") }} <span lang="en">{{ source.sync.quota_state || 'unknown' }}</span>; {{ t("error") }} <span lang="en">{{ source.sync.error_category }}</span>{{ source.sync.error_category ? '' : t('none recorded') }}.</span> }
                @if (source.data_status) { <span> <span lang="en">{{ source.data_status }}</span> — {{ t("conversion attribution is unavailable.") }}</span> }
              </li>
            }</ul>
          }
        </section>
        <section class="card dash-card" aria-labelledby="local-title">
          <h2 id="local-title">{{ t("Local business context") }}</h2>
          @if (localError()) { <p role="alert">{{ t("Manual business review unavailable.") }}</p> }
          @else if (!locals().length) { <p>{{ t("No user-entered local assessment. Missing listing/profile facts are unknown, not an inconsistency.") }}</p> }
          @else { <p>{{ locals().length }} {{ t("manual review location(s). Provider profile eligibility and reviews remain unverified; changed configuration makes an older review stale.") }}</p> }
        </section>
        <section class="card dash-card dash-wide" aria-labelledby="priorities-title">
          <h2 id="priorities-title">{{ t("Evidence candidates and human priority") }}</h2>
          <p>{{ t("Observed rising/declining rows are only recorded comparable source candidates, not complete traffic trends. No provider access or sufficiently complete history is inferred from an empty list.") }}</p>
          <div class="filter-bar">
            <div class="field">
              <label for="priority-filter">{{ t("Filter human-reviewed priority") }}</label>
              <select id="priority-filter" [value]="priorityFilter()" (change)="setFilter('priority', $any($event.target).value)">
                <option value="all">{{ t("All priorities") }}</option><option value="high">{{ t("High") }}</option><option value="medium">{{ t("Medium") }}</option>
                <option value="low">{{ t("Low") }}</option><option value="unprioritized">{{ t("Not reviewed") }}</option>
              </select>
            </div>
            <div class="field">
              <label for="finding-date-filter">{{ t("Finding recorded on or after this UTC date") }}</label>
              <input id="finding-date-filter" type="date" [value]="findingSince()" (change)="setFilter('since', $any($event.target).value)" />
            </div>
          </div>
          @if (findingError()) { <p role="alert">{{ t("Finding evidence unavailable; this is not “no issues found”.") }}</p> }
          @else if (!findings().length) { <p>{{ t("No stored finding candidates for this project. No clean audit is implied.") }}</p> }
          @else {
            @if (!filteredFindings().length) { <p>{{ t("No finding candidate matches this filter; do not infer a clean audit.") }}</p> }
            <ul class="record-list">@for (finding of filteredFindings(); track finding.id) {
              <li><strong lang="">{{ finding.subject }}</strong> · <span lang="en">{{ finding.detector }}</span>.
                @if (finding.review) { {{ t("Human priority") }} <span lang="en">{{ finding.review.priority }}</span>, {{ t("effort") }} <span lang="en">{{ finding.review.estimated_effort }}</span>, {{ t("business relevance") }} <span lang="en">{{ finding.review.business_relevance }}</span>. }
                @else { {{ t("Not prioritized by a human") }}. }
                {{ t(finding.source_current ? 'Source current.' : 'Historical source; review unavailable.') }}
                <details><summary>{{ t("Why is this a candidate?") }}</summary>
                  <p>{{ t("Detector") }} <span lang="en">{{ finding.method_version }} · {{ finding.confidence }}</span> · {{ t("recorded") }} {{ finding.detected_at }}.
                    @if (finding.review) { <span> {{ t("Human review:") }} <span lang="">{{ finding.review.review_reason }}</span></span> }
                    {{ t("This is source-limited evidence, not a proven cause or action approval.") }}</p>
                </details>
              </li>
            }</ul>
          }
          @if (findingTruncated()) { <p>{{ t("Only the 50 most recent finding candidates are shown. Use the detailed evidence screen for context.") }}</p> }
        </section>
        <section class="card dash-card dash-wide" aria-labelledby="actions-title">
          <h2 id="actions-title">{{ t("Manual actions and outcome limits") }}</h2>
          <div class="filter-bar">
            <div class="field">
              <label for="action-filter">{{ t("Filter manual action state") }}</label>
              <select id="action-filter" [value]="actionFilter()" (change)="setFilter('actions', $any($event.target).value)">
                <option value="all">{{ t("All states") }}</option><option value="proposed">{{ t("Proposed") }}</option>
                <option value="accepted">{{ t("Accepted") }}</option><option value="in_progress">{{ t("In progress") }}</option>
                <option value="implemented">{{ t("Implementation logged") }}</option><option value="verified">{{ t("Technical review recorded") }}</option>
                <option value="outcome_reviewed">{{ t("Outcome reviewed") }}</option><option value="dismissed">{{ t("Dismissed") }}</option>
              </select>
            </div>
          </div>
          @if (actionError()) { <p role="alert">{{ t("Action history unavailable; no implementation or outcome can be assumed.") }}</p> }
          @else if (!actions().length) { <p>{{ t("No approved or recorded human action yet; a candidate is not an implementation.") }}</p> }
          @else {
            @if (!filteredActions().length) { <p>{{ t("No action has this recorded state.") }}</p> }
            <ul class="record-list">@for (action of filteredActions(); track action.action_id) {
              <li><span lang="en">{{ action.action_kind }} · {{ action.state }}</span> · {{ t(action.source_current ? 'current source' : 'stale source') }}.
                <span lang="">{{ action.affected_urls.join(', ') }}</span> · {{ t("criteria:") }} <span lang="">{{ action.acceptance_criteria }}</span>.
                {{ t(action.implemented_at ? 'Implementation logged, outcome unproven without comparable follow-up.' : 'No implementation date.') }}
                <a [routerLink]="['/app/actions', organizationId, projectId]">{{ t("Inspect approval and change history") }}</a>
                @if (action.implemented_at) { <a [routerLink]="['/app/outcomes', organizationId, projectId, action.action_id]">{{ t("Inspect source-limited follow-up") }}</a> }
              </li>
            }</ul>
          }
        </section>
        </div>
        <details class="dash-glossary">
          <summary>{{ t("Evidence and measurement glossary") }}</summary>
          <dl><dt>{{ t("Candidate") }}</dt><dd>{{ t("A versioned source observation needing human review, not an approved change.") }}</dd>
            <dt>{{ t("Unknown") }}</dt><dd>{{ t("Missing, unavailable, disconnected or incomplete evidence; never a measured zero or a clean audit.") }}</dd>
            <dt>{{ t("Source freshness") }}</dt><dd>{{ t("A reported date/coverage from one property or export; not complete search demand.") }}</dd>
            <dt>{{ t("Implementation vs verification") }}</dt><dd>{{ t("Manual change log and later technical recheck are distinct. Search before/after changes are not causal proof.") }}</dd>
            <dt>{{ t("Cost and progress") }}</dt><dd>{{ t("Review per-source jobs and usage on each source page; estimated AI spend is not a provider-reported actual charge.") }}</dd>
          </dl>
        </details>
      }
    </section>
  `,
  styles: `
    .dash-lead { max-width: var(--reading-width); color: var(--color-text-muted); }
    .dash-lead strong { color: var(--color-text); }
    .dash-access { margin: var(--space-4) 0 var(--space-1); font-size: var(--text-sm); font-weight: var(--weight-semibold); }
    .dash-access-note { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .dash-metrics { margin-block: var(--space-6); }
    .dash-next { margin: 0 0 var(--space-8); }
    .dash-next-title, .dash-card h2 { margin: 0 0 var(--space-3); font-size: var(--text-lg); }
    .dash-next .link-grid { margin-block: 0; }
    .dash-more { margin: var(--space-3) 0 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .dash-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); gap: var(--space-5); }
    .workspace-panel .dash-card { margin: 0; padding: var(--space-6); border-top: 1px solid var(--color-border); overflow-wrap: anywhere; }
    .dash-wide { grid-column: 1 / -1; }
    .dash-card .filter-bar { margin-block: var(--space-3); }
    .dash-glossary { margin-top: var(--space-6); }
    .dash-perf { display: grid; gap: var(--space-4); margin: 0 0 var(--space-8); }
    .dash-perf h2 { margin: 0; font-size: var(--text-lg); }
    .dash-perf-link { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-semibold); }
    .dash-health-max { color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-semibold); }
    .dash-health-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
    .dash-health-delta { color: var(--color-text-muted); font-variant-numeric: tabular-nums; }
    .dash-health-link { font-size: var(--text-sm); font-weight: var(--weight-semibold); }
  `,
})
export class ProjectDashboard implements OnInit {
  readonly environment = environment;
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(dashboardTurkish, text) : text; }
  readonly loading = signal(true);
  readonly error = signal('');
  readonly projectName = signal('');
  readonly accessState = signal('');
  readonly accessError = signal(false);
  readonly sourceError = signal(false);
  readonly findingError = signal(false);
  readonly actionError = signal(false);
  readonly localError = signal(false);
  readonly healthError = signal(false);
  readonly health = signal<Health | null>(null);
  /** C06.5a: "Finish setup" facts; empty until the load finishes, cleared on a project change. */
  readonly setupSteps = signal<SetupStep[]>([]);
  readonly healthLatest = computed(() => this.health()?.latest ?? null);
  readonly healthScore = computed(() => this.healthError() ? null : this.healthLatest()?.score ?? null);
  /** Change vs the previous stored snapshot, both effective under current suppressions; none when either is unscored. */
  readonly healthDelta = computed(() => {
    const after = this.healthLatest()?.score, before = this.health()?.previous?.score;
    if (after === null || after === undefined || before === null || before === undefined) return '';
    const value = after - before;
    return value === 0 ? this.t('No change since the previous crawl')
      : `${value > 0 ? '+' : '−'}${Math.abs(value)} ${this.t('since the previous crawl')}`;
  });
  readonly sources = signal<Source[]>([]);
  /** The project's Search Console property for the performance card: an active one first. */
  readonly searchSource = computed(() => {
    const google = this.sources().filter((source) => source.provider === 'google_search_console');
    return google.find((source) => source.state === 'active' && source.scope_current) ?? google[0] ?? null;
  });
  readonly findings = signal<Finding[]>([]);
  readonly actions = signal<Action[]>([]);
  readonly locals = signal<Local[]>([]);
  readonly findingTruncated = signal(false);
  readonly sourceFilter = signal('all');
  readonly providerFilter = signal('all');
  readonly priorityFilter = signal('all');
  readonly findingSince = signal('');
  readonly actionFilter = signal('all');
  readonly currentSourceCount = computed(() => this.sources().filter((item) => item.scope_current && item.state === 'active').length);
  readonly highPriorityCount = computed(() => this.findings().filter((item) => item.review?.priority === 'high').length);
  readonly openActionCount = computed(() => this.actions()
    .filter((item) => ['proposed', 'accepted', 'in_progress'].includes(item.state)).length);
  organizationId = 0;
  projectId = 0;
  private generation = 0;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi,
              private readonly destroyRef: DestroyRef, title: Title, private readonly router: Router) {
    effect(() => title.setTitle(`${this.t('Evidence and action dashboard')} — OrganicSEOOps`));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      this.generation++;
      this.projectName.set(''); this.sources.set([]); this.findings.set([]); this.actions.set([]); this.locals.set([]);
      this.accessState.set(''); this.accessError.set(false); this.health.set(null); this.healthError.set(false);
      this.setupSteps.set([]);
      this.sourceError.set(false); this.findingError.set(false); this.actionError.set(false); this.localError.set(false);
      this.error.set(''); this.loading.set(true);
      // C23.1: a shared link opens with its filters; a value that does not parse falls back to "all" (the provider is
      // checked against the loaded sources in `load()`).
      const query = this.route.snapshot.queryParamMap, provider = query.getAll('provider');
      this.sourceFilter.set(urlChoice(query, 'sources', SOURCE_STATES, 'all'));
      this.providerFilter.set(provider.length === 1 && PROVIDER_KEY.test(provider[0]) ? provider[0] : 'all');
      this.priorityFilter.set(urlChoice(query, 'priority', PRIORITIES, 'all'));
      this.findingSince.set(urlDay(query, 'since') ?? '');
      this.actionFilter.set(urlChoice(query, 'actions', ACTION_STATES, 'all'));
      if (Number.isSafeInteger(this.organizationId) && this.organizationId > 0
          && Number.isSafeInteger(this.projectId) && this.projectId > 0) void this.load();
      else { this.loading.set(false); this.error.set('Select a current authorized project.'); }
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroyRef.destroyed && result.status === 200 && isProductLanguageResult(result.body)) {
        this.productLanguage.set(result.body['language']);
      }
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  async load() {
    const generation = ++this.generation;
    this.loading.set(true); this.error.set('');
    this.projectName.set(''); this.sources.set([]); this.findings.set([]); this.actions.set([]); this.locals.set([]);
    this.accessState.set(''); this.accessError.set(false); this.health.set(null); this.healthError.set(false);
    this.setupSteps.set([]);
    this.sourceError.set(false); this.findingError.set(false);
    this.actionError.set(false); this.localError.set(false); this.findingTruncated.set(false);
    try {
      const project = await this.api.projectOnboarding(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      const details = project.body['project'] as Record<string, unknown> | undefined;
      if (project.status !== 200 || details?.['id'] !== this.projectId
          || details['organization_id'] !== this.organizationId || typeof details['name'] !== 'string') throw new Error();
      this.projectName.set(details['name']);
      // C06.5a: each setup read fails on its own (a missing or failed read is "unavailable", never a missing step).
      const raw = async (call: () => Promise<SetupRaw>): Promise<SetupRaw> => { try { return await call(); } catch { return null; } };
      const canVerify = canReadVerifications(details['role']);
      const [sources, findings, actions, locals, organizations, health, setupAudit, setupRank, setupVerify] = await Promise.allSettled([
        this.api.projectSources(this.organizationId, this.projectId),
        this.api.projectFindings(this.organizationId, this.projectId),
        this.api.projectActions(this.organizationId, this.projectId),
        this.api.localAssessments(this.organizationId, this.projectId),
        this.api.organizations(),
        this.api.projectSiteHealth(this.organizationId, this.projectId),
        raw(() => this.api.firstProjectAudit(this.organizationId, this.projectId)),
        raw(() => this.api.projectRankTracking(this.organizationId, this.projectId)),
        canVerify ? raw(() => this.api.originVerifications(this.organizationId, this.projectId)) : Promise.resolve('skipped' as const),
      ]);
      if (generation !== this.generation) return;
      const settledRaw = (item: PromiseSettledResult<SetupRaw | 'skipped'>) => item.status === 'fulfilled' ? item.value : null;
      this.setupSteps.set(buildSetupSteps({ project: this.projectId, onboarding: project,
        sources: sources.status === 'fulfilled' ? sources.value : null,
        audit: settledRaw(setupAudit) as SetupRaw, rank: settledRaw(setupRank) as SetupRaw, verifications: settledRaw(setupVerify) }));
      const healthResult = health.status === 'fulfilled' && health.value.status === 200
        ? readHealth(health.value.body, this.projectId) : null;
      if (healthResult) this.health.set(healthResult); else this.healthError.set(true);
      if (sources.status === 'fulfilled' && sources.value.status === 200
          && sources.value.body['project_id'] === this.projectId
          && Array.isArray(sources.value.body['sources'])) {
        this.sources.set((sources.value.body['sources'] as Record<string, unknown>[])
          .filter((row) => Number.isSafeInteger(row['id']) && typeof row['provider'] === 'string'
            && typeof row['state'] === 'string' && typeof row['scope_current'] === 'boolean')
          .map((row) => row as Source));
      } else this.sourceError.set(true);
      // A linked provider this project has no source for would hide every row behind a select without its option.
      if (this.providerFilter() !== 'all' && !this.providerChoices().includes(this.providerFilter())) {
        this.providerFilter.set('all'); this.syncUrl();
      }
      if (findings.status === 'fulfilled' && findings.value.status === 200
          && findings.value.body['project_id'] === this.projectId
          && Array.isArray(findings.value.body['findings'])) {
        this.findings.set((findings.value.body['findings'] as Record<string, unknown>[])
          .filter((row) => Number.isSafeInteger(row['id']) && typeof row['subject'] === 'string'
            && typeof row['detector'] === 'string' && typeof row['source_current'] === 'boolean')
          .map((row) => row as Finding));
        this.findingTruncated.set(findings.value.body['has_more'] === true);
      } else this.findingError.set(true);
      if (actions.status === 'fulfilled' && actions.value.status === 200
          && actions.value.body['project_id'] === this.projectId
          && Array.isArray(actions.value.body['actions'])) {
        this.actions.set((actions.value.body['actions'] as Record<string, unknown>[])
          .filter((row) => typeof row['action_id'] === 'string' && typeof row['state'] === 'string'
            && Array.isArray(row['affected_urls']) && typeof row['source_current'] === 'boolean')
          .map((row) => row as Action));
      } else this.actionError.set(true);
      if (locals.status === 'fulfilled' && locals.value.status === 200
          && locals.value.body['project_id'] === this.projectId
          && Array.isArray(locals.value.body['assessments'])) {
        this.locals.set((locals.value.body['assessments'] as Record<string, unknown>[])
          .filter((row) => typeof row['location_label'] === 'string'
            && typeof row['eligibility'] === 'string' && typeof row['source_current'] === 'boolean')
          .map((row) => row as Local));
      } else this.localError.set(true);
      if (organizations.status === 'fulfilled' && organizations.value.status === 200
          && Array.isArray(organizations.value.body['organizations'])) {
        const owned = (organizations.value.body['organizations'] as Record<string, unknown>[])
          .find((row) => row['id'] === this.organizationId);
        if (owned && typeof owned['access_state'] === 'string' && ['unavailable', 'pending_review', 'active', 'read_only', 'suspended']
          .includes(owned['access_state'])) this.accessState.set(owned['access_state']);
        else this.accessError.set(true);
      } else this.accessError.set(true);
    } catch {
      if (generation === this.generation) this.error.set('Dashboard context is unavailable for this project.');
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  /** C23.1: one filter choice settles; only the select's own values (or a real day) are kept and written to the link. */
  setFilter(kind: DashboardFilter, value: string) {
    const choice = <T extends string>(list: readonly T[]) => list.find((item) => item === value) ?? 'all';
    if (kind === 'sources') this.sourceFilter.set(choice(SOURCE_STATES));
    else if (kind === 'provider') this.providerFilter.set(choice(this.providerChoices()));
    else if (kind === 'priority') this.priorityFilter.set(choice(PRIORITIES));
    else if (kind === 'since') this.findingSince.set(isDay(value) ? value : '');
    else this.actionFilter.set(choice(ACTION_STATES));
    this.syncUrl();
  }

  /** The link holds the five filter values only (provider keys are recorded provider names, never customer text). */
  private syncUrl() {
    writeView(this.router, viewQuery({ sources: this.sourceFilter(), provider: this.providerFilter(), priority: this.priorityFilter(),
      since: this.findingSince(), actions: this.actionFilter() },
    { sources: 'all', provider: 'all', priority: 'all', actions: 'all' }), this.destroyRef);
  }

  filteredSources() {
    return this.sources().filter((item) => (this.providerFilter() === 'all' || item.provider === this.providerFilter())
      && (this.sourceFilter() === 'all'
        || this.sourceFilter() === 'current' && item.scope_current && item.state === 'active'
        || this.sourceFilter() === 'unavailable' && (!item.scope_current || item.state !== 'active'
          || item.data_status === 'exact_origin_attribution_unavailable')));
  }

  providerChoices() { return [...new Set(this.sources().map((item) => item.provider))]; }

  filteredFindings() {
    return this.findings().filter((item) => (!this.findingSince() || item.detected_at.slice(0, 10) >= this.findingSince())
      && (this.priorityFilter() === 'all'
        || this.priorityFilter() === 'unprioritized' && !item.review
        || item.review?.priority === this.priorityFilter()));
  }

  filteredActions() {
    return this.actions().filter((item) => this.actionFilter() === 'all' || item.state === this.actionFilter());
  }

  bandLabel(band: string) { return pick(BAND_LABELS, band, this.uiLanguage()) ?? band; }
  bandClass(band: string) { return band === 'poor' ? 'is-danger' : band === 'needs_work' ? 'is-warning' : band === 'good' || band === 'excellent' ? 'is-success' : ''; }
  when(value: string | null) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return this.t('Date unknown');
    return `${new Intl.DateTimeFormat(this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(date)} UTC`;
  }
}

const dashboardTurkish: Readonly<Record<string, string>> = {
  "Dashboard": "Pano",
  "Review findings and set human priorities": "Bulguları inceleyin ve insan önceliklerini belirleyin",
  "Connect and manage data sources": "Veri kaynaklarını bağlayın ve yönetin",
  "Open Google Search Console for top queries, pages and syncs": "En iyi sorgular, sayfalar ve eşitlemeler için Google Search Console’u açın",
  "Google search performance": "Google arama performansı",
  "See clicks and impressions over time": "Zaman içindeki tıklamaları ve gösterimleri görün",
  "Connect Google Search Console or import its CSV exports to chart this website’s search performance.": "Bu web sitesinin arama performansını grafikte görmek için Google Search Console’u bağlayın veya CSV dışa aktarmalarını içe aktarın.",
  "Connect Google Search Console": "Google Search Console’u bağla",
  "Review per-source jobs and usage on each source page; estimated AI spend is not a provider-reported actual charge.": "Kaynak başına işleri ve kullanımı her kaynağın sayfasında inceleyin; tahmini yapay zekâ harcaması, sağlayıcının bildirdiği gerçek ücret değildir.",
  "Project at a glance": "Projeye genel bakış",
  "Current sources": "Güncel kaynaklar",
  "Active in current project scope": "Güncel proje kapsamında etkin",
  "Unavailable, not zero": "Kullanılamıyor; sıfır değil",
  "Finding candidates": "Bulgu adayları",
  "high human priority": "yüksek insan önceliği",
  "Open actions": "Açık eylemler",
  "recorded in total": "toplam kayıtlı",
  "Local reviews": "Yerel incelemeler",
  "User-entered locations": "Kullanıcının girdiği konumlar",
  "Next steps": "Sonraki adımlar",
  "Every other area — search engines, market research, content, local, authority, AI visibility, technical checks, competitors and repository — is in the workspace menu.": "Diğer tüm alanlar — arama motorları, pazar araştırması, içerik, yerel, otorite, yapay zekâ görünürlüğü, teknik kontroller, rakipler ve depo — çalışma alanı menüsündedir.",
  "Evidence and action dashboard": "Kanıt ve eylem panosu",
  "Return to organization and project selection": "Kuruluş ve proje seçimine dön",
  "Loading this project's evidence. Earlier project data is cleared.": "Bu projenin kanıtları yükleniyor. Önceki proje verileri temizlendi.",
  "Current source observations, human priorities and actions appear separately. The site health score covers technical crawl issues only, with its formula on the Site health page; no universal rank, guaranteed outcome, inferred conversion or automatic fix is calculated.": "Güncel kaynak gözlemleri, insan öncelikleri ve eylemler ayrı gösterilir. Site sağlığı puanı yalnızca teknik tarama sorunlarını kapsar ve formülü Site sağlığı sayfasındadır; evrensel sıralama, garantili sonuç, çıkarımsal dönüşüm veya otomatik düzeltme hesaplanmaz.",
  "Site health": "Site sağlığı",
  "No crawl scored yet. This is not a clean result.": "Henüz puanlanmış tarama yok. Bu, sorunsuz sonuç demek değildir.",
  "No page was evaluated in the latest scored crawl. This is not a clean result.": "Son puanlanan taramada hiçbir sayfa değerlendirilmedi. Bu, sorunsuz sonuç demek değildir.",
  "Approximate: an older stored crawl lists only part of its affected URLs.": "Yaklaşık: daha eski bir kayıtlı tarama, etkilenen URL’lerinin yalnızca bir kısmını listeler.",
  "A newer crawl has no score yet. Shown: crawl completed": "Daha yeni bir taramanın henüz puanı yok. Gösterilen: taramanın tamamlanma tarihi",
  "Open site health": "Site sağlığını aç",
  "No change since the previous crawl": "Önceki taramadan bu yana değişiklik yok",
  "since the previous crawl": "önceki taramadan bu yana",
  "Date unknown": "Tarih bilinmiyor",
  "Organization access:": "Kuruluş erişimi:",
  "Trial expiry or read-only access is not evidence deletion or a reason to start new paid work.": "Deneme süresinin bitmesi veya salt okunur erişim, kanıtların silinmesi ya da yeni ücretli iş başlatma nedeni değildir.",
  "Entitlement state unavailable; do not assume this project can launch work.": "Yetki durumu kullanılamıyor; bu projenin iş başlatabildiğini varsaymayın.",
  "Project review destinations": "Proje inceleme bağlantıları",
  "Review first-audit progress and bounded next actions": "İlk denetim ilerlemesini ve sınırlı sonraki adımları incele",
  "Review assigned actions and outcomes": "Atanmış eylemleri ve sonuçları incele",
  "Export project evidence and manage report shares": "Proje kanıtlarını dışa aktar ve rapor paylaşımlarını yönet",
  "Open frozen report documents": "Dondurulmuş rapor belgelerini aç",
  "Diagnostic job progress (development)": "Tanısal iş ilerlemesi (geliştirme)",
  "Sources and freshness": "Kaynaklar ve güncellik",
  "Filter sources by availability": "Kaynakları kullanılabilirliğe göre filtrele",
  "All source states": "Tüm kaynak durumları",
  "Current scope": "Güncel kapsam",
  "Disconnected, stale or unavailable": "Bağlantısı kesilmiş, eski veya kullanılamayan",
  "Filter by recorded provider": "Kayıtlı sağlayıcıya göre filtrele",
  "All providers": "Tüm sağlayıcılar",
  "Source status unavailable; no missing source is treated as zero activity.": "Kaynak durumu kullanılamıyor; eksik kaynak sıfır etkinlik sayılmaz.",
  "No source record is connected. Manual onboarding and labeled CSV evidence remain possible where configured.": "Bağlı kaynak kaydı yok. Yapılandırıldığı yerde elle başlangıç ve etiketli CSV kanıtları kullanılabilir.",
  "No sources match this filter; other source states remain available above.": "Bu filtreye uyan kaynak yok; diğer kaynak durumları yukarıda kullanılabilir.",
  "current project scope": "güncel proje kapsamı",
  "stale/foreign scope unavailable": "eski/başka kapsam kullanılamıyor",
  "Latest file": "Son dosya",
  "through": "şu tarihe kadar",
  "Provider completeness": "Sağlayıcı bütünlüğü",
  "API sync": "API eşitlemesi",
  "reported fresh through": "bildirilen güncellik tarihi",
  "unknown": "bilinmiyor",
  "quota": "kota",
  "error": "hata",
  "none recorded": "kaydedilmemiş",
  "conversion attribution is unavailable.": "dönüşüm ilişkilendirmesi kullanılamıyor.",
  "Evidence candidates and human priority": "Kanıt adayları ve insan önceliği",
  "Observed rising/declining rows are only recorded comparable source candidates, not complete traffic trends. No provider access or sufficiently complete history is inferred from an empty list.": "Gözlenen artan/azalan satırlar yalnızca kaydedilmiş karşılaştırılabilir kaynak adaylarıdır; tam trafik eğilimleri değildir. Boş listeden sağlayıcı erişimi veya yeterince tam geçmiş çıkarılmaz.",
  "Filter human-reviewed priority": "İnsan tarafından incelenmiş önceliği filtrele",
  "All priorities": "Tüm öncelikler",
  "High": "Yüksek",
  "Medium": "Orta",
  "Low": "Düşük",
  "Not reviewed": "İncelenmemiş",
  "Finding recorded on or after this UTC date": "Bu UTC tarihinde veya sonrasında kaydedilmiş bulgu",
  "Finding evidence unavailable; this is not “no issues found”.": "Bulgu kanıtları kullanılamıyor; bu, “sorun bulunmadı” demek değildir.",
  "No stored finding candidates for this project. No clean audit is implied.": "Bu proje için saklanmış bulgu adayı yok. Sorunsuz denetim sonucu ima edilmez.",
  "No finding candidate matches this filter; do not infer a clean audit.": "Bu filtreye uyan bulgu adayı yok; sorunsuz denetim sonucu çıkarmayın.",
  "Human priority": "İnsan önceliği",
  "effort": "çaba",
  "business relevance": "işle ilgisi",
  "Not prioritized by a human": "İnsan tarafından önceliklendirilmemiş",
  "Source current.": "Kaynak güncel.",
  "Historical source; review unavailable.": "Geçmiş kaynak; inceleme kullanılamıyor.",
  "Why is this a candidate?": "Bu neden bir aday?",
  "Detector": "Tespit yöntemi",
  "recorded": "kaydedilme tarihi",
  "Human review:": "İnsan incelemesi:",
  "This is source-limited evidence, not a proven cause or action approval.": "Bu, kaynakla sınırlı kanıttır; kanıtlanmış neden veya eylem onayı değildir.",
  "Only the 50 most recent finding candidates are shown. Use the detailed evidence screen for context.": "Yalnızca en son 50 bulgu adayı gösterilir. Bağlam için ayrıntılı kanıt ekranını kullanın.",
  "Manual actions and outcome limits": "Elle yapılan eylemler ve sonuç sınırları",
  "Filter manual action state": "Elle yapılan eylem durumunu filtrele",
  "All states": "Tüm durumlar",
  "Proposed": "Önerilmiş",
  "Accepted": "Kabul edilmiş",
  "In progress": "Devam ediyor",
  "Implementation logged": "Uygulama kaydedilmiş",
  "Technical review recorded": "Teknik inceleme kaydedilmiş",
  "Outcome reviewed": "Sonuç incelenmiş",
  "Dismissed": "Reddedilmiş",
  "Action history unavailable; no implementation or outcome can be assumed.": "Eylem geçmişi kullanılamıyor; uygulama veya sonuç varsayılamaz.",
  "No approved or recorded human action yet; a candidate is not an implementation.": "Henüz onaylı veya kaydedilmiş insan eylemi yok; aday, uygulama değildir.",
  "No action has this recorded state.": "Bu kayıtlı durumda eylem yok.",
  "current source": "güncel kaynak",
  "stale source": "eski kaynak",
  "criteria:": "ölçütler:",
  "Implementation logged, outcome unproven without comparable follow-up.": "Uygulama kaydedilmiş; karşılaştırılabilir takip olmadan sonuç kanıtlanmamıştır.",
  "No implementation date.": "Uygulama tarihi yok.",
  "Inspect approval and change history": "Onay ve değişiklik geçmişini incele",
  "Inspect source-limited follow-up": "Kaynakla sınırlı takibi incele",
  "Local business context": "Yerel işletme bağlamı",
  "Manual business review unavailable.": "Elle yapılan işletme incelemesi kullanılamıyor.",
  "No user-entered local assessment. Missing listing/profile facts are unknown, not an inconsistency.": "Kullanıcının girdiği yerel değerlendirme yok. Eksik listeleme/profil bilgileri bilinmez; tutarsızlık sayılmaz.",
  "manual review location(s). Provider profile eligibility and reviews remain unverified; changed configuration makes an older review stale.": "elle incelenen konum. Sağlayıcı profili uygunluğu ve yorumları doğrulanmamıştır; değişen yapılandırma eski incelemeyi geçersiz kılar.",
  "Evidence and measurement glossary": "Kanıt ve ölçüm sözlüğü",
  "Candidate": "Aday",
  "A versioned source observation needing human review, not an approved change.": "İnsan incelemesi gerektiren sürümlenmiş kaynak gözlemi; onaylanmış değişiklik değildir.",
  "Unknown": "Bilinmiyor",
  "Missing, unavailable, disconnected or incomplete evidence; never a measured zero or a clean audit.": "Eksik, kullanılamayan, bağlantısı kesilmiş veya tamamlanmamış kanıt; asla ölçülmüş sıfır veya sorunsuz denetim sonucu değildir.",
  "Source freshness": "Kaynak güncelliği",
  "A reported date/coverage from one property or export; not complete search demand.": "Tek mülk veya dışa aktarımdan bildirilen tarih/kapsam; tam arama talebi değildir.",
  "Implementation vs verification": "Uygulama ve doğrulama",
  "Manual change log and later technical recheck are distinct. Search before/after changes are not causal proof.": "Elle tutulan değişiklik kaydı ile sonraki teknik yeniden kontrol ayrıdır. Aramadaki önce/sonra değişimleri nedensellik kanıtı değildir.",
  "Cost and progress": "Maliyet ve ilerleme",
  "Select a current authorized project.": "Güncel ve yetkili bir proje seçin.",
  "Dashboard context is unavailable for this project.": "Bu proje için pano bağlamı kullanılamıyor."
};
