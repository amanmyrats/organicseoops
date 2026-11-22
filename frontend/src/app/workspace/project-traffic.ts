import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { UsageEstimateLine } from './usage-forecast';

type Scope = 'project' | 'competitor';
type Selection = { scope: Scope; origin: string; location_code: number; language_code: string; max_cost_usd: string; acknowledge_paid_disclosure: true };
type Proof = { scope: Scope; origin: string; hostname: string; source_sha256: string };
type Target = { scope: Scope; origin: string; hostname: string | null; available: boolean };
type Estimate = { estimated_monthly_organic_traffic: string | null; ranking_keyword_count: number | null;
  estimated_paid_equivalent_cost_usd: string | null; ranking_position_buckets: Record<string, number | null> | null };
type Evidence = { method: string; provider: string; provider_task_id: string; collected_at: string; target_source: Proof;
  target_scope: string; market: { location_code: number; language_code: string }; device: null; definition_reference: string;
  provider_definition_version: null; estimate: Estimate | null; raw_response_retained: false; source_sha256: string };
type Job = { id: number; project_id: number; status: string; request_key: string; selection: Selection;
  source: { revision: number; location_label: string; language_label: string; review_reference: string; target_source: Proof };
  source_current: boolean; created_at: string; error_category: string; cancel_requested: boolean;
  attempted: boolean; reported_cost_usd: string | null; evidence: Evidence | null };
type Capability = { provider: string; revision: number; estimated_task_cost_usd: string; reviewed_until: string; hard_provider_cost_cap: false;
  locations: { code: number; label: string }[]; languages: { code: string; label: string }[] };
type Page = { project_id: number; method: string; can_manage: boolean; can_collect: boolean; capabilities: Capability | null;
  targets: Target[]; targets_truncated: boolean; jobs: Job[]; next_before: number | null; live_verified: false; automatic_repeat: false; actual_traffic: false };
const METHOD = 'dataforseo-labs-traffic-estimate-v1';
const DEFINITION = 'https://docs.dataforseo.com/v3/dataforseo_labs-google-bulk_traffic_estimation-live/';
const BUCKETS: readonly [string, string][] = [['pos_1', '1'], ['pos_2_3', '2–3'], ['pos_4_10', '4–10'], ['pos_11_20', '11–20'],
  ['pos_21_30', '21–30'], ['pos_31_40', '31–40'], ['pos_41_50', '41–50'], ['pos_51_60', '51–60'], ['pos_61_70', '61–70'],
  ['pos_71_80', '71–80'], ['pos_81_90', '81–90'], ['pos_91_100', '91–100']];
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown, max = 1e9) => value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const amount = (value: unknown, max: number) => value === null || typeof value === 'string' && value.length > 0 && value.length <= 64
  && value.trim() === value && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= max;
const stamp = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const scope = (value: unknown) => value === 'project' || value === 'competitor';
const host = (value: unknown): value is string => typeof value === 'string' && value.length <= 253 && /^[a-z0-9.-]+$/.test(value);
const label = (value: unknown) => typeof value === 'string' && value.length >= 1 && value.length <= 100;
const language = (value: unknown): value is string => typeof value === 'string' && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(value);

@Component({
  selector: 'app-project-traffic', imports: [RouterLink, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="traffic-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t('Return to project dashboard') }}</a></p>
        <span class="eyebrow">{{ t('Optional provider estimate') }}</span>
        <h1 id="traffic-title">{{ t('Modeled organic traffic estimates') }}</h1>
        <p class="lead">{{ t('Request one DataForSEO Labs estimate of monthly Google organic clicks for a configured project or competitor hostname in one reviewed market and language. The provider models it from its own keyword database, rankings and click-through assumptions. It is not actual visits, sessions or first-party analytics, and it never replaces Search Console or GA4 data.') }}</p>
      </header>
      <p><a [href]="definition" target="_blank" rel="noopener noreferrer">{{ t('Provider estimate definitions (opens a new tab)') }}</a></p>
      @if (loading()) { <p role="status" class="is-loading">{{ t('Loading private estimate access and history.') }}</p> }
      @if (error()) { <p role="alert" class="alert alert-danger">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" class="alert alert-info">{{ t(message()) }}</p> }
      @if (page(); as data) {
        @if (data.capabilities; as capability) {
          <ul class="metric-grid">
            <li class="metric-tile"><span class="metric-label">{{ t('Estimated exposure per request') }}</span><span class="metric-value">USD {{ capability.estimated_task_cost_usd }}</span><span class="metric-hint">{{ t('Not a provider-enforced cap') }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t('Operator review expires') }}</span><span class="metric-value" lang="">{{ capability.reviewed_until.slice(0, 10) }}</span><span class="metric-hint">{{ t('Commercial and terms review') }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t('Reviewed markets') }}</span><span class="metric-value">{{ capability.locations.length }}</span><span class="metric-hint">{{ capability.languages.length }} {{ t('languages') }}</span></li>
          </ul>
          <p class="muted">{{ t('SERP, keyword, backlink and traffic estimate requests share one monthly reservation and provider slot. Accepted reservations remain consumed for the month after cancellation, failure or deletion. An unknown or excessive reported cost disables this capability pending operator review.') }}</p>
          @if (data.can_manage && data.can_collect) {
            <form #selectionForm class="card stack" (submit)="submit($event)" (change)="draftSelection($event)">
              <h2>{{ t('Request one estimate') }}</h2>
              <label for="traffic-target">{{ t('Explicit configured hostname selection') }}</label>
              <select id="traffic-target" name="target" required aria-describedby="traffic-target-help"><option value="">{{ t('Choose a current target') }}</option>
                @for (target of data.targets; track target.scope + ':' + target.origin) {
                  <option [value]="target.scope + ':' + target.origin" [disabled]="!target.available">{{ t(target.scope === 'project' ? 'Project' : 'Competitor') }} · {{ target.origin }} · {{ target.available ? t('eligible syntax') : t('unavailable profile') }}</option>
                }
              </select>
              <p id="traffic-target-help" class="field-help">{{ t('Eligibility here checks syntax only; current authority and the original source proof are checked again before the request. The hostname is sent as provider target without stripping www, merging subdomains or broadening it.') }}</p>
              @if (data.targets_truncated) { <p class="field-help">{{ t('Only the first100 configured project targets are listed; additional targets are not shown.') }}</p> }
              <label for="traffic-location">{{ t('Reviewed market') }}</label>
              <select id="traffic-location" name="location" required><option value="">{{ t('Choose a reviewed market') }}</option>
                @for (item of capability.locations; track item.code) { <option [value]="item.code">{{ item.label }}</option> }
              </select>
              <label for="traffic-language">{{ t('Reviewed language') }}</label>
              <select id="traffic-language" name="language" required><option value="">{{ t('Choose a reviewed language') }}</option>
                @for (item of capability.languages; track item.code) { <option [value]="item.code">{{ item.label }}</option> }
              </select>
              <label for="traffic-cost">{{ t('Maximum reserved estimated exposure, USD') }}</label>
              <input id="traffic-cost" name="cost" type="number" min="0.000001" max="1000" step="0.000001" required [value]="capability.estimated_task_cost_usd" aria-describedby="traffic-cost-help">
              <p id="traffic-cost-help" class="field-help">{{ t('One paid request for one target, organic results only. No schedule, retry, comparison purchase or website request. Credentials and raw provider responses are not retained.') }}</p>
              <label class="check-row"><input name="acknowledge" type="checkbox" required> {{ t('I am authorized to disclose this configured hostname to DataForSEO, accept paid estimated exposure and retain the returned estimate privately, including customer export. I understand it is a modeled estimate, not measured traffic.') }}</label>
              <div id="traffic-usage-check">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="estimate_organic_traffic" [jobInput]="selectionEstimateInput()" />
              </div>
              <div class="button-row"><button type="submit" aria-describedby="traffic-usage-check" [disabled]="busy() || loading()">{{ t('Request one traffic estimate · maximum1 internal unit') }}</button></div>
            </form>
          } @else { <p class="alert alert-info">{{ t('New paid estimates require current manager access and an active organization allowance. Historical estimates remain available to project readers.') }}</p> }
        } @else {
          <div class="alert alert-warning"><strong class="alert-title">{{ t('Pending confirmation') }}</strong>{{ t('Traffic estimates stay off until the operator separately reviews Labs traffic-estimation access, one-target pricing, commercial justification and retention/export terms in protected staff configuration. Other DataForSEO capabilities do not enable it.') }}</div>
        }
        <h2>{{ t('Dated estimates') }}</h2>
        <ul class="record-list">@for (job of data.jobs; track job.id) {
          <li class="card">
            <p><strong>{{ t('Estimate') }} {{ job.id }}</strong> · <span [class]="statusClass(job.status)" lang="en">{{ job.status }}</span> · {{ t(job.selection.scope === 'project' ? 'Project' : 'Competitor') }} · <span lang="">{{ job.source.target_source.hostname }}</span></p>
            <p class="muted">{{ job.source.location_label }} · {{ job.source.language_label }} · {{ job.created_at }}</p>
            <p>{{ t('Request key:') }} <span lang="">{{ job.request_key }}</span>.
              {{ job.attempted ? t('Provider request attempted.') : t('No paid attempt recorded.') }} {{ t('Reported cost USD:') }} {{ job.reported_cost_usd ?? t('unknown') }}. <span lang="en">{{ job.error_category }}</span></p>
            <div class="button-row">
              @if (job.source_current) { <button type="button" [disabled]="busy() || loading()" (click)="inspect(job.id)">{{ t('Inspect estimate') }} {{ job.id }}</button> }
              @else { <p>{{ t('Original target authority or configuration changed; the estimate is withheld.') }}</p> }
              @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
                <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="cancel(job.id)">{{ t('Cancel estimate') }} {{ job.id }}</button>
              }
            </div>
            @if (job.cancel_requested) { <p>{{ t('Cancellation requested. An already sent request can still be charged; no unknown request is retried automatically.') }}</p> }
          </li>
        } @empty { <li class="empty-state"><strong>{{ t('No estimates yet') }}</strong><span>{{ t('Missing estimates are unknown, not zero traffic.') }}</span></li> }</ul>
        <div class="button-row">
          @if (data.next_before !== null) { <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(data.next_before)">{{ t('Older estimates') }}</button> }
          @if (before !== null) { <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load()">{{ t('Newest estimates') }}</button> }
        </div>
      }
      @for (key of pending(); track key) { <p class="alert alert-warning">{{ t('Unconfirmed request:') }} <span lang="">{{ key }}</span>.
        <button type="button" [disabled]="busy() || loading()" (click)="load(null, key)">{{ t('Look up this request without another paid call') }}</button></p> }
      @if (selected(); as job) {
        <section class="card" aria-labelledby="traffic-detail">
          <h2 id="traffic-detail">{{ t('Estimate') }} {{ job.id }} · <span lang="">{{ job.source.target_source.hostname }}</span></h2>
          @if (job.evidence; as evidence) {
            <p class="muted">{{ t('Collected:') }} {{ evidence.collected_at }} {{ t('· provider task:') }} <span lang="">{{ evidence.provider_task_id }}</span> · {{ job.source.location_label }} · {{ job.source.language_label }}</p>
            @if (evidence.estimate; as estimate) {
              <ul class="metric-grid">
                <li class="metric-tile"><span class="metric-label">{{ t('Modeled monthly organic clicks') }}</span><span class="metric-value">{{ display(estimate.estimated_monthly_organic_traffic) }}</span><span class="metric-hint">{{ t('Provider estimate, not visits') }}</span></li>
                <li class="metric-tile"><span class="metric-label">{{ t('Ranking keywords in provider database') }}</span><span class="metric-value">{{ display(estimate.ranking_keyword_count) }}</span><span class="metric-hint">{{ t('One market and language') }}</span></li>
                <li class="metric-tile"><span class="metric-label">{{ t('Paid-search equivalent value') }}</span><span class="metric-value">{{ estimate.estimated_paid_equivalent_cost_usd === null ? '—' : 'USD ' + display(estimate.estimated_paid_equivalent_cost_usd) }}</span><span class="metric-hint">{{ t('Not revenue or spend') }}</span></li>
              </ul>
              @if (estimate.ranking_position_buckets; as buckets) {
                <h3>{{ t('Provider ranking positions') }}</h3>
                <ul class="bar-list">@for (bucket of bucketRows(buckets); track bucket.key) {
                  <li><span>{{ t('Positions') }} {{ bucket.label }}</span><span class="bar-value">{{ bucket.value ?? t('unknown') }}</span>
                    <span class="bar-track" aria-hidden="true"><span class="bar-fill" [style.width.%]="bucket.share"></span></span></li>
                }</ul>
              }
            } @else { <p class="empty-state"><strong>{{ t('No estimate returned') }}</strong><span>{{ t('The provider returned no metrics for this target, market and language. This never means zero traffic.') }}</span></p> }
            <p class="muted">{{ t('Compare only estimates with the same method, market, language and provider definition. Changes between estimates can reflect provider database or model updates rather than real traffic changes. Use first-party analytics for measured outcomes.') }}</p>
            <p class="muted">{{ t('Private response fingerprint:') }} <code lang="">{{ evidence.source_sha256 }}</code></p>
          } @else { <p>{{ t('No deliverable estimate yet. Refresh history and current target access.') }}</p> }
        </section>
      }
      <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(before)">{{ t('Refresh current access and history') }}</button></div>
    </section>`,
  styles: `section{overflow-wrap:anywhere}form{display:grid;gap:.65rem;max-width:52rem}.record-list{display:grid;gap:var(--space-3);padding:0;list-style:none}code{white-space:pre-wrap;overflow-wrap:anywhere}`,
})
export class ProjectTraffic implements OnInit {
  readonly definition = DEFINITION;
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(trafficTurkish, text) : text; }
  @ViewChild('selectionForm') form?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  readonly page = signal<Page | null>(null); readonly selected = signal<Job | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  /** C22.1j: the exact `estimate_organic_traffic` input the launch queues (its `estimate`); `null` while the launch would refuse. */
  readonly selectionEstimateInput = signal<Record<string, unknown> | null>(null);
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Modeled organic traffic estimates')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId')); void this.load();
    });
    this.destroy.onDestroy(() => this.clear());
  }
  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }
  private clear() {
    ++this.generation; this.form?.nativeElement.reset(); this.page.set(null); this.selected.set(null); this.selectionEstimateInput.set(null);
    this.loading.set(false); this.busy.set(false); this.error.set(''); this.message.set('');
  }
  @HostListener('document:visibilitychange') hidden() { if (document.hidden) this.clear(); }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  private prefix() { return `${this.organizationId}:${this.projectId}:`; }
  pending() { return [...this.api.trafficPendingRequests].filter(([key]) => key.startsWith(this.prefix())).map(([, key]) => key); }
  display(value: string | number | null) {
    if (value === null) return '—';
    return new Intl.NumberFormat(this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US', { maximumFractionDigits: 2 }).format(Number(value));
  }
  statusClass(status: string) {
    return 'status-pill ' + (status === 'succeeded' ? 'is-success' : status === 'failed' ? 'is-danger' : status === 'cancelled' ? '' : 'is-info');
  }
  bucketRows(buckets: Record<string, number | null>) {
    const max = Math.max(1, ...BUCKETS.map(([key]) => buckets[key] ?? 0));
    return BUCKETS.map(([key, text]) => ({ key, label: text, value: buckets[key] ?? null, share: Math.round(((buckets[key] ?? 0) / max) * 100) }));
  }
  private validEstimate(value: unknown): value is Estimate | null {
    if (value === null) return true;
    const estimate = value as Estimate, buckets = estimate?.ranking_position_buckets;
    return !!estimate && typeof estimate === 'object' && amount(estimate.estimated_monthly_organic_traffic, 1e12)
      && count(estimate.ranking_keyword_count) && amount(estimate.estimated_paid_equivalent_cost_usd, 1e12)
      && (buckets === null || !!buckets && typeof buckets === 'object' && !Array.isArray(buckets) && Object.keys(buckets).length === BUCKETS.length
        && BUCKETS.every(([key]) => count(buckets[key])));
  }
  private validJob(value: unknown): value is Job {
    if (!value || typeof value !== 'object') return false;
    const job = value as Job, choice = job.selection, proof = job.source?.target_source, evidence = job.evidence;
    if (!positive(job.id) || job.project_id !== this.projectId || typeof job.status !== 'string' || typeof job.request_key !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_.-]{7,63}$/.test(job.request_key) || !stamp(job.created_at)
      || typeof job.source_current !== 'boolean' || typeof job.error_category !== 'string' || typeof job.attempted !== 'boolean'
      || typeof job.cancel_requested !== 'boolean' || !amount(job.reported_cost_usd, 1e6) || !choice || !scope(choice.scope)
      || typeof choice.origin !== 'string' || choice.acknowledge_paid_disclosure !== true || !positive(choice.location_code)
      || !language(choice.language_code) || typeof choice.max_cost_usd !== 'string' || !amount(choice.max_cost_usd, 1000) || Number(choice.max_cost_usd) <= 0
      || !job.source || !positive(job.source.revision) || !label(job.source.location_label) || !label(job.source.language_label)
      || !label(job.source.review_reference) || !proof || proof.scope !== choice.scope
      || proof.origin !== choice.origin || !host(proof.hostname) || !hash(proof.source_sha256)) return false;
    if (evidence === null) return true;
    return job.source_current && job.status === 'succeeded' && evidence?.method === METHOD && evidence.provider === 'dataforseo'
      && typeof evidence.provider_task_id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(evidence.provider_task_id)
      && stamp(evidence.collected_at) && evidence.definition_reference === DEFINITION && evidence.provider_definition_version === null
      && evidence.target_scope === 'selected_hostname_as_provider_target_no_www_stripping_or_subdomain_merge'
      && !!evidence.target_source && Object.keys(evidence.target_source).length === 4
      && Object.entries(proof).every(([key, v]) => evidence.target_source[key as keyof Proof] === v)
      && !!evidence.market && evidence.market.location_code === choice.location_code && evidence.market.language_code === choice.language_code
      && evidence.device === null && evidence.raw_response_retained === false && hash(evidence.source_sha256) && this.validEstimate(evidence.estimate);
  }
  private validCapability(capability: Capability | null) {
    return capability === null || !!capability && capability.provider === 'dataforseo' && positive(capability.revision)
      && typeof capability.estimated_task_cost_usd === 'string' && amount(capability.estimated_task_cost_usd, 1000) && Number(capability.estimated_task_cost_usd) > 0
      && stamp(capability.reviewed_until) && capability.hard_provider_cost_cap === false
      && Array.isArray(capability.locations) && capability.locations.length <= 100 && capability.locations.every((row) => row && positive(row.code) && label(row.label))
      && Array.isArray(capability.languages) && capability.languages.length <= 100 && capability.languages.every((row) => row && language(row.code) && label(row.label));
  }
  async load(before: number | null = null, key?: string) {
    this.clear(); this.before = before;
    if (document.hidden || this.destroy.destroyed || !positive(this.organizationId) || !positive(this.projectId)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.trafficEstimates(this.organizationId, this.projectId, 0, undefined,
        key ? { request_key: key } : before === null ? {} : { before: String(before) });
      if (!this.current(generation)) return;
      const data = response.body as unknown as Page;
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== METHOD || typeof data.can_manage !== 'boolean'
        || typeof data.can_collect !== 'boolean' || data.live_verified !== false || data.automatic_repeat !== false || data.actual_traffic !== false
        || typeof data.targets_truncated !== 'boolean' || !Array.isArray(data.targets) || data.targets.length > 150 || !data.targets.every((row) => row && scope(row.scope) && typeof row.origin === 'string'
          && row.origin.length <= 240 && typeof row.available === 'boolean' && (row.available ? host(row.hostname) : row.hostname === null))
        || !Array.isArray(data.jobs) || data.jobs.length > 20 || !data.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || data.next_before !== null && !positive(data.next_before) || !this.validCapability(data.capabilities)) throw new Error();
      this.page.set(data);
      if (key && data.jobs.length) {
        for (const [entry, pending] of this.api.trafficPendingRequests) if (entry.startsWith(this.prefix()) && pending === key) this.api.trafficPendingRequests.delete(entry);
        this.message.set('Original request found. Inspect its separate estimate outcome.');
      } else if (key) this.message.set('No committed request found. Keep the original key and resubmit only the unchanged selection.');
    } catch { if (this.current(generation)) this.error.set('Private traffic estimate history unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }
  /** The body the submit hashes and sends (without `command`/`request_key`); `null` while the page cannot collect or a
   *  target, reviewed market or language is missing. */
  private selection(form: HTMLFormElement) {
    const page = this.page(), capability = page?.capabilities;
    if (!page?.can_manage || !page.can_collect || !capability) return null;
    const fields = new FormData(form);
    const target = page.targets.find((row) => `${row.scope}:${row.origin}` === fields.get('target') && row.available);
    const location = capability.locations.find((row) => String(row.code) === fields.get('location'));
    const lang = capability.languages.find((row) => row.code === fields.get('language'));
    if (!target || !location || !lang) return null;
    const estimate = { scope: target.scope, origin: target.origin, location_code: location.code, language_code: lang.code,
      max_cost_usd: String(fields.get('cost') ?? ''), acknowledge_paid_disclosure: fields.get('acknowledge') === 'on' };
    return { estimate, revision: capability.revision };
  }
  /** Form-level `change`: the usage check follows the queued `estimate` once the form is valid and the disclosure ticked (the
   *  validator requires `acknowledge_paid_disclosure: true`). Never `reportValidity()`. */
  draftSelection(event: Event) {
    const form = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (generation !== this.generation || this.busy() || this.loading()) return;
      const data = form.isConnected && form.checkValidity() ? this.selection(form) : null;
      this.selectionEstimateInput.set(data?.estimate.acknowledge_paid_disclosure ? data.estimate : null);
    });
  }
  async submit(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, page = this.page(), capability = page?.capabilities;
    if (this.busy() || this.loading() || document.hidden || !page?.can_manage || !page.can_collect || !capability || !form.reportValidity()) return;
    const data = this.selection(form), generation = this.generation;
    if (!data) return;
    const estimate = data.estimate;
    this.busy.set(true); this.error.set(''); this.message.set(''); this.selected.set(null);
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
      if (!this.current(generation)) return;
      const entry = this.prefix() + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.trafficPendingRequests.get(entry);
      if (!key) {
        if (this.pending().length >= 20) throw new Error();
        key = crypto.randomUUID(); this.api.trafficPendingRequests.set(entry, key);
      }
      const response = await this.api.trafficEstimates(this.organizationId, this.projectId, 0, { command: 'estimate', request_key: key, ...data });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private estimate data cleared. Refresh current authority.'); return; }
      const job = response.body['job'];
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job)
        || job.request_key !== key || Object.entries(estimate).some(([name, value]) => job.selection[name as keyof Selection] !== value)) throw new Error();
      this.api.trafficPendingRequests.delete(entry); form.reset(); await this.load();
      if (this.current(generation + 1)) this.message.set('Estimate request recorded. Refresh history for completion; no paid request is retried automatically.');
    } catch { if (this.current(generation)) this.error.set('Estimate request unconfirmed. Look up its original key before changing or resubmitting it.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async inspect(id: number) {
    if (this.busy() || this.loading() || document.hidden) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.trafficEstimates(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== id) throw new Error();
      this.selected.set(job);
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Estimate withheld or unavailable. Refresh current target and project access.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async cancel(id: number) {
    if (this.busy() || this.loading() || document.hidden || !this.page()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.trafficEstimates(this.organizationId, this.projectId, id, { command: 'cancel' });
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== id) throw new Error();
      await this.load(this.before);
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Cancellation unconfirmed. Refresh estimate history before another decision.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const trafficTurkish: Readonly<Record<string, string>> = {
  'Return to project dashboard': 'Proje panosuna dön',
  'Optional provider estimate': 'İsteğe bağlı sağlayıcı tahmini',
  'Modeled organic traffic estimates': 'Modellenmiş organik trafik tahminleri',
  'Request one DataForSEO Labs estimate of monthly Google organic clicks for a configured project or competitor hostname in one reviewed market and language. The provider models it from its own keyword database, rankings and click-through assumptions. It is not actual visits, sessions or first-party analytics, and it never replaces Search Console or GA4 data.': 'Yapılandırılmış bir proje veya rakip ana makine adı için, incelenmiş tek pazar ve dilde aylık Google organik tıklamalarının tek DataForSEO Labs tahminini isteyin. Sağlayıcı bunu kendi anahtar kelime veritabanı, sıralamaları ve tıklama oranı varsayımlarıyla modeller. Gerçek ziyaret, oturum veya birinci taraf analitik değildir ve Search Console veya GA4 verilerinin yerini asla almaz.',
  'Provider estimate definitions (opens a new tab)': 'Sağlayıcı tahmin tanımları (yeni sekmede açılır)',
  'Loading private estimate access and history.': 'Özel tahmin erişimi ve geçmişi yükleniyor.',
  'Estimated exposure per request': 'İstek başına tahmini maliyet riski',
  'Not a provider-enforced cap': 'Sağlayıcının uyguladığı üst sınır değildir',
  'Operator review expires': 'Operatör incelemesinin bitişi',
  'Commercial and terms review': 'Ticari ve koşul incelemesi',
  'Reviewed markets': 'İncelenmiş pazarlar',
  'languages': 'dil',
  'SERP, keyword, backlink and traffic estimate requests share one monthly reservation and provider slot. Accepted reservations remain consumed for the month after cancellation, failure or deletion. An unknown or excessive reported cost disables this capability pending operator review.': 'SERP, anahtar kelime, geri bağlantı ve trafik tahmini istekleri tek aylık rezervasyonu ve sağlayıcı istek yuvasını paylaşır. Kabul edilen rezervasyonlar iptal, başarısızlık veya silme sonrasında da ay boyunca tüketilmiş kalır. Bilinmeyen veya aşırı bildirilen maliyet, operatör incelemesine kadar bu özelliği devre dışı bırakır.',
  'Request one estimate': 'Tek tahmin iste',
  'Explicit configured hostname selection': 'Yapılandırılmış ana makine adını açıkça seçin',
  'Choose a current target': 'Güncel bir hedef seçin',
  'Project': 'Proje',
  'Competitor': 'Rakip',
  'eligible syntax': 'uygun sözdizimi',
  'unavailable profile': 'kullanılamayan profil',
  'Eligibility here checks syntax only; current authority and the original source proof are checked again before the request. The hostname is sent as provider target without stripping www, merging subdomains or broadening it.': 'Buradaki uygunluk yalnızca sözdizimini kontrol eder; güncel yetki ve ilk kaynak kanıtı istekten önce yeniden kontrol edilir. Ana makine adı www kaldırılmadan, alt alan adları birleştirilmeden veya genişletilmeden sağlayıcı hedefi olarak gönderilir.',
  'Only the first100 configured project targets are listed; additional targets are not shown.': 'Yalnızca yapılandırılmış ilk 100 proje hedefi listelenir; ek hedefler gösterilmez.',
  'Reviewed market': 'İncelenmiş pazar',
  'Choose a reviewed market': 'İncelenmiş bir pazar seçin',
  'Reviewed language': 'İncelenmiş dil',
  'Choose a reviewed language': 'İncelenmiş bir dil seçin',
  'Maximum reserved estimated exposure, USD': 'Ayrılan en fazla tahmini maliyet riski, USD',
  'One paid request for one target, organic results only. No schedule, retry, comparison purchase or website request. Credentials and raw provider responses are not retained.': 'Tek hedef için tek ücretli istek, yalnızca organik sonuçlar. Zamanlama, yeniden deneme, karşılaştırma satın alımı veya web sitesi isteği yoktur. Kimlik bilgileri ve ham sağlayıcı yanıtları saklanmaz.',
  'I am authorized to disclose this configured hostname to DataForSEO, accept paid estimated exposure and retain the returned estimate privately, including customer export. I understand it is a modeled estimate, not measured traffic.': 'Bu yapılandırılmış ana makine adını DataForSEO’ya açıklamaya yetkiliyim, tahmini ücret riskini kabul ediyorum ve dönen tahmini müşteri dışa aktarımı dahil özel olarak saklamaya yetkiliyim. Bunun ölçülmüş trafik değil, modellenmiş bir tahmin olduğunu anlıyorum.',
  'Request one traffic estimate · maximum1 internal unit': 'Tek trafik tahmini iste · en fazla 1 dahili birim',
  'New paid estimates require current manager access and an active organization allowance. Historical estimates remain available to project readers.': 'Yeni ücretli tahminler güncel yönetici erişimi ve etkin kuruluş kullanım hakkı gerektirir. Tarihsel tahminler proje okuyucularına açık kalır.',
  'Pending confirmation': 'Onay bekleniyor',
  'Traffic estimates stay off until the operator separately reviews Labs traffic-estimation access, one-target pricing, commercial justification and retention/export terms in protected staff configuration. Other DataForSEO capabilities do not enable it.': 'Operatör korumalı personel yapılandırmasında Labs trafik tahmini erişimini, tek hedef fiyatlandırmasını, ticari gerekçeyi ve saklama/dışa aktarma koşullarını ayrıca inceleyene kadar trafik tahminleri kapalı kalır. Diğer DataForSEO özellikleri bunu etkinleştirmez.',
  'Dated estimates': 'Tarihli tahminler',
  'Estimate': 'Tahmin',
  'Request key:': 'İstek anahtarı:',
  'Provider request attempted.': 'Sağlayıcı isteği denendi.',
  'No paid attempt recorded.': 'Ücretli deneme kaydı yok.',
  'Reported cost USD:': 'Bildirilen maliyet USD:',
  'unknown': 'bilinmiyor',
  'Inspect estimate': 'Tahmini incele',
  'Original target authority or configuration changed; the estimate is withheld.': 'İlk hedef yetkisi veya yapılandırması değişti; tahmin gösterilmiyor.',
  'Cancel estimate': 'Tahmin isteğini iptal et',
  'Cancellation requested. An already sent request can still be charged; no unknown request is retried automatically.': 'İptal istendi. Zaten gönderilmiş istek yine de ücretlendirilebilir; sonucu bilinmeyen istek otomatik olarak yeniden denenmez.',
  'No estimates yet': 'Henüz tahmin yok',
  'Missing estimates are unknown, not zero traffic.': 'Eksik tahminler bilinmeyen durumdur; sıfır trafik değildir.',
  'Older estimates': 'Daha eski tahminler',
  'Newest estimates': 'En yeni tahminler',
  'Unconfirmed request:': 'Doğrulanmamış istek:',
  'Look up this request without another paid call': 'Başka ücretli çağrı yapmadan bu isteği ara',
  'Collected:': 'Alınma zamanı:',
  '· provider task:': '· sağlayıcı görevi:',
  'Modeled monthly organic clicks': 'Modellenmiş aylık organik tıklama',
  'Provider estimate, not visits': 'Sağlayıcı tahmini, ziyaret değil',
  'Ranking keywords in provider database': 'Sağlayıcı veritabanındaki sıralanan anahtar kelimeler',
  'One market and language': 'Tek pazar ve dil',
  'Paid-search equivalent value': 'Ücretli arama eşdeğer değeri',
  'Not revenue or spend': 'Gelir veya harcama değildir',
  'Provider ranking positions': 'Sağlayıcı sıralama konumları',
  'Positions': 'Konumlar',
  'No estimate returned': 'Tahmin dönmedi',
  'The provider returned no metrics for this target, market and language. This never means zero traffic.': 'Sağlayıcı bu hedef, pazar ve dil için metrik döndürmedi. Bu asla sıfır trafik anlamına gelmez.',
  'Compare only estimates with the same method, market, language and provider definition. Changes between estimates can reflect provider database or model updates rather than real traffic changes. Use first-party analytics for measured outcomes.': 'Yalnızca aynı yöntem, pazar, dil ve sağlayıcı tanımına sahip tahminleri karşılaştırın. Tahminler arasındaki değişiklikler gerçek trafik değişikliği yerine sağlayıcı veritabanı veya model güncellemelerini yansıtabilir. Ölçülmüş sonuçlar için birinci taraf analitiği kullanın.',
  'Private response fingerprint:': 'Özel yanıt parmak izi:',
  'No deliverable estimate yet. Refresh history and current target access.': 'Henüz teslim edilebilir tahmin yok. Geçmişi ve güncel hedef erişimini yenileyin.',
  'Refresh current access and history': 'Güncel erişimi ve geçmişi yenile',
  'Original request found. Inspect its separate estimate outcome.': 'İlk istek bulundu. Ayrı tahmin sonucunu inceleyin.',
  'No committed request found. Keep the original key and resubmit only the unchanged selection.': 'Kaydedilmiş istek bulunamadı. İlk anahtarı saklayın ve yalnızca değişmemiş seçimi yeniden gönderin.',
  'Private traffic estimate history unavailable. Refresh current project access.': 'Özel trafik tahmini geçmişi kullanılamıyor. Güncel proje erişimini yenileyin.',
  'Private estimate data cleared. Refresh current authority.': 'Özel tahmin verileri temizlendi. Güncel yetkiyi yenileyin.',
  'Estimate request recorded. Refresh history for completion; no paid request is retried automatically.': 'Tahmin isteği kaydedildi. Tamamlanma durumunu görmek için geçmişi yenileyin; ücretli istek otomatik olarak yeniden denenmez.',
  'Estimate request unconfirmed. Look up its original key before changing or resubmitting it.': 'Tahmin isteği doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce ilk anahtarını arayın.',
  'Estimate withheld or unavailable. Refresh current target and project access.': 'Tahmin gösterilmiyor veya kullanılamıyor. Güncel hedef ve proje erişimini yenileyin.',
  'Cancellation unconfirmed. Refresh estimate history before another decision.': 'İptal doğrulanmadı. Yeni karar vermeden önce tahmin geçmişini yenileyin.',
};
