import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { ProviderMetric } from './provider-metric';
import { UsageEstimateLine } from './usage-forecast';

type Sample = { engine: string; seed: string; location_code: number; language_code: string; origin: string; max_cost_usd: string };
type Month = { year: number; month: number; search_volume: number | null };
type Row = { keyword: string; search_volume: number | null; volume_updated_at: string | null;
  monthly_searches: Month[] | null; cpc_usd: string | null; ads_competition: string | null;
  keyword_difficulty: number | null; difficulty_updated_at: null };
type Evidence = { method: string; provider: string; provider_task_id: string; collected_at: string;
  dimensions: Omit<Sample, 'max_cost_usd'>; definition_reference: string; definitions_version: string; provider_definition_version: null;
  provider_reported_total: number | null; has_more: boolean; device: null; raw_response_retained: false;
  rows: Row[]; source_sha256: string };
type Job = { id: number; project_id: number; status: string; request_key: string; selection: Sample;
  source: { revision: number; limit: number; location_label: string; language_label: string; review_reference: string };
  source_current: boolean; created_at: string; error_category: string; cancel_requested: boolean;
  attempted: boolean; reported_cost_usd: string | null; evidence: Evidence | null };
type Capability = { provider: string; engine: string; revision: number; limit: number;
  locations: Record<string, string>; languages: Record<string, string>; estimated_task_cost_usd: string; reviewed_until: string; hard_provider_cost_cap: false };
type Page = { project_id: number; method: string; can_manage: boolean; can_collect: boolean; capabilities: Capability | null;
  origins: string[]; jobs: Job[]; next_before: number | null; live_verified: false; automatic_repeat: false; automatic_pagination: false };
const METHOD = 'dataforseo-google-keyword-suggestions-v1';
const DEFINITION = 'https://docs.dataforseo.com/v3/dataforseo_labs-google-keyword_suggestions-live/';
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown, max = 1e12) => value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const amount = (value: unknown, max: number) => value === null || typeof value === 'string' && value.length <= 64 && value.trim() === value && value.length > 0 && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= max;
const timestamp = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const labels = (value: unknown): value is Record<string, string> => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length > 0 && Object.keys(value).length <= 100
  && Object.entries(value).every(([key, label]) => key.length > 0 && key.length <= 20 && typeof label === 'string' && label.length > 0 && label.length <= 100);

@Component({
  selector: 'app-project-keywords', imports: [RouterLink, ProviderMetric, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="keywords-title">
      <h1 id="keywords-title">{{ t('External keyword discovery and estimates') }}</h1>
      <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t('Return to project dashboard') }}</a></p>
      <p>{{ t('DataForSEO Labs Google suggestions use a full-text match on the selected seed words. This is a bounded provider database sample, separate from Search Console queries, clicks and Analytics sessions. Suggestions are unapproved research inputs, not automatic keyword or content decisions.') }}</p>
      <p>{{ t('Monthly search volume and USD CPC are provider estimates. Organic keyword difficulty uses DataForSEO’s logarithmic 0–100 score; Ads competition is a separate 0–1 advertising metric. Neither is a universal score, ranking probability or measured project outcome. Device scope and difficulty update time are unavailable.') }}</p>
      <p><a [href]="definition" target="_blank" rel="noopener noreferrer">{{ t('Provider metric definitions (opens a new tab)') }}</a></p>
      @if (loading()) { <p role="status" class="is-loading">{{ t('Loading private keyword access and snapshots.') }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (message()) { <p role="status">{{ t(message()) }}</p> }
      @if (page(); as data) {
        @if (data.capabilities; as capability) {
          <p>{{ t('Estimated exposure per first20-row request, USD:') }} {{ capability.estimated_task_cost_usd }}{{ t('. Review expires:') }} {{ capability.reviewed_until }}.
            {{ t('The shared DataForSEO monthly reservation includes SERP. Estimates are not provider-enforced charge caps; actual charges can differ. Accepted reservations remain consumed for the month even after cancellation, failure or customer deletion. Unknown cost disables keyword collection pending operator review.') }}</p>
          @if (data.can_manage && data.can_collect) {
            <form #selectionForm (submit)="submit($event)" (change)="draftSelection($event)">
              <label for="keyword-seed">{{ t('One plain seed keyword (up to80 characters/240 UTF8 bytes)') }}</label>
              <input lang="" id="keyword-seed" name="seed" maxlength="80" required autocomplete="off">
              <label for="keyword-origin">{{ t('Exact project origin for this snapshot') }}</label>
              <select id="keyword-origin" name="origin" required>@for (origin of data.origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }</select>
              <label for="keyword-location">{{ t('Reviewed Labs location') }}</label>
              <select id="keyword-location" name="location" required>@for (item of entries(capability.locations); track item[0]) { <option lang="" [value]="item[0]">{{ item[1] }} · {{ item[0] }}</option> }</select>
              <label for="keyword-language">{{ t('Reviewed Labs language') }}</label>
              <select id="keyword-language" name="language" required>@for (item of entries(capability.languages); track item[0]) { <option lang="" [value]="item[0]">{{ item[1] }} · {{ item[0] }}</option> }</select>
              <label for="keyword-cost">{{ t('Maximum reserved estimated exposure, USD') }}</label>
              <input id="keyword-cost" name="cost" type="number" min="0.000001" max="1000" step="0.000001" required [value]="capability.estimated_task_cost_usd">
              <p>{{ t('One paid request, up to20 suggestions ordered by estimated volume. No automatic next page, extra SERP/clickstream purchase, repeat or retry. Only monthly estimates already returned by this response are retained, up to12 months per keyword; missing months and values remain unknown. Collection time is separate from provider dataset update time.') }}</p>
              <label><input name="acknowledge" type="checkbox" required> {{ t('I authorize disclosing this seed and selected market/language to DataForSEO, accept estimated paid exposure and am authorized to retain and export the returned data privately for this project.') }}</label>
              <div id="keyword-usage-check">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="discover_external_keywords" [jobInput]="selectionEstimateInput()" />
              </div>
              <button type="submit" aria-describedby="keyword-usage-check" [disabled]="busy() || loading()">{{ t('Request one keyword snapshot · maximum1 internal unit') }}</button>
            </form>
          } @else { <p>{{ t('New paid collection requires current manager access and an active organization allowance. Historical snapshots remain available to project readers.') }}</p> }
        } @else { <p>{{ t('Keyword collection is disabled until the operator separately reviews Labs access, market/language codes, first20-row pricing and retention/export terms in protected staff configuration. SERP availability does not enable this capability.') }}</p> }
        <h2>{{ t('Dated keyword snapshots') }}</h2>
        <ul class="record-list">@for (job of data.jobs; track job.id) {
          <li>{{ t('Snapshot') }} {{ job.id }} · <span lang="en">{{ job.status }}</span> · <span lang="">{{ job.selection.seed }}</span> · {{ job.created_at }}
            <p>{{ t('Market/language:') }} <span lang="">{{ job.source.location_label }} ({{ job.selection.location_code }}) · {{ job.source.language_label }} ({{ job.selection.language_code }})</span>.
              {{ t('Request key:') }} <span lang="">{{ job.request_key }}</span>.
              {{ job.attempted ? t('Provider request attempted.') : t('No paid attempt recorded.') }} {{ t('Reported cost USD:') }} {{ job.reported_cost_usd ?? t('unknown') }}.
              <span lang="en">{{ job.error_category }}</span></p>
            @if (job.source_current) { <button type="button" [disabled]="busy() || loading()" (click)="inspect(job.id)">{{ t('Inspect snapshot') }} {{ job.id }}</button> }
            @else { <p>{{ t('The original origin is no longer configured; evidence is withheld.') }}</p> }
            @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
              <button type="button" [disabled]="busy() || loading()" (click)="cancel(job.id)">{{ t('Cancel snapshot') }} {{ job.id }}</button>
              @if (job.cancel_requested) { <p>{{ t('Cancellation requested. An already sent request can still be charged; its outcome is never retried automatically.') }}</p> }
            }
          </li>
        } @empty { <li>{{ t('No keyword snapshots on this page. Missing data does not mean zero demand.') }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy() || loading()" (click)="load(data.next_before)">{{ t('Older snapshots') }}</button> }
        @if (before !== null) { <button type="button" [disabled]="busy() || loading()" (click)="load()">{{ t('Newest snapshots') }}</button> }
      }
      @for (key of pending(); track key) { <p>{{ t('Unconfirmed request:') }} <span lang="">{{ key }}</span>.
        <button type="button" [disabled]="busy() || loading()" (click)="load(null, key)">{{ t('Look up this request without another paid call') }}</button></p> }
      @if (selected(); as job) {
        <h2>{{ t('Snapshot') }} {{ job.id }}</h2>
        @if (job.evidence; as evidence) {
          <p>{{ t('Collected:') }} {{ evidence.collected_at }} {{ t('· provider task:') }} <span lang="">{{ evidence.provider_task_id }}</span>.
            {{ t('Provider-reported matching database records:') }} {{ evidence.provider_reported_total ?? t('unknown') }}.
            {{ t('This is not total search demand or a complete keyword universe.') }}
            @if (evidence.has_more) { {{ t('Coverage is partial or unknown; no subsequent page is purchased.') }} }</p>
          <div class="table-scroll" role="region" [attr.aria-label]="t('Provider keyword estimates')" tabindex="0"><table>
            <caption>{{ t('Returned provider estimates by selected market/language, not first-party measurements') }}</caption>
            <thead><tr><th scope="col">{{ t('Keyword') }}</th><th scope="col">{{ t('Estimated monthly searches') }}</th><th scope="col">{{ t('Volume dataset updated') }}</th><th scope="col">{{ t('Organic difficulty 0–100') }}<app-provider-metric metric="keyword_difficulty" [language]="uiLanguage()" /></th><th scope="col">{{ t('Ads competition 0–1') }}</th><th scope="col">{{ t('Estimated CPC USD') }}</th></tr></thead>
            <tbody>@for (row of evidence.rows; track row.keyword) { <tr><td lang="">{{ row.keyword }}</td><td>{{ row.search_volume ?? t('unavailable') }}</td><td>{{ row.volume_updated_at ?? t('unavailable') }}</td><td>{{ row.keyword_difficulty ?? t('unavailable') }}</td><td>{{ row.ads_competition ?? t('unavailable') }}</td><td>{{ row.cpc_usd ?? t('unavailable') }}</td></tr> }
              @empty { <tr><td colspan="6">{{ t('No suggestions returned in this sample. This does not prove no demand.') }}</td></tr> }</tbody>
          </table></div>
          <h3>{{ t('Only the provider-returned monthly estimates') }}</h3>
          <p>{{ t('Months are individual estimates from this snapshot, not backfilled project measurements or a comparable before/after series. Do not silently compare changed providers, methods, markets, languages or source definitions. No causal trend, traffic or backlink profile is inferred.') }}</p>
          <ul class="record-list">@for (row of evidence.rows; track row.keyword) { <li><span lang="">{{ row.keyword }}</span>:
            @if (row.monthly_searches?.length) { <ul>@for (month of row.monthly_searches; track month.year + '-' + month.month) { <li>{{ month.year }}-{{ month.month }}: {{ month.search_volume ?? t('unavailable') }}</li> }</ul> }
            @else { {{ t('Monthly history unavailable; no zero is inferred.') }} }
          </li> }</ul>
          <p>{{ t('Private response fingerprint:') }} <span lang="">{{ evidence.source_sha256 }}</span>. {{ t('Raw responses are not retained. Retaining a dated snapshot does not make provider estimates measured facts or establish provider readiness.') }}</p>
        } @else { <p>{{ t('No deliverable evidence yet. Refresh history and current source access.') }}</p> }
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before)">{{ t('Refresh current access and history') }}</button>
    </section>`,
  styles: `section{overflow-wrap:anywhere}form{display:grid;gap:.65rem;max-width:50rem}button { margin: var(--space-2) var(--space-2) var(--space-2) 0; }li{margin-block:.8rem}`,
})
export class ProjectKeywords implements OnInit {
  readonly definition = DEFINITION;
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(keywordTurkish, text) : text; }
  @ViewChild('selectionForm') form?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  readonly page = signal<Page | null>(null); readonly selected = signal<Job | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  /** C22.1j: the exact `discover_external_keywords` input the launch queues (its `sample`); `null` while the launch would refuse. */
  readonly selectionEstimateInput = signal<Record<string, unknown> | null>(null);
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('External keyword discovery and estimates')} — OrganicSEOOps`));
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
  pending() { return [...this.api.keywordPendingRequests].filter(([scope]) => scope.startsWith(this.prefix())).map(([, key]) => key); }
  entries(values: Record<string, string>) { return Object.entries(values); }
  private validJob(value: unknown): value is Job {
    if (!value || typeof value !== 'object') return false;
    const job = value as Job, sample = job.selection, evidence = job.evidence;
    if (!positive(job.id) || job.project_id !== this.projectId || typeof job.status !== 'string' || typeof job.request_key !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_.-]{7,63}$/.test(job.request_key) || !timestamp(job.created_at)
      || typeof job.source_current !== 'boolean' || typeof job.error_category !== 'string' || typeof job.attempted !== 'boolean'
      || typeof job.cancel_requested !== 'boolean' || !amount(job.reported_cost_usd, 1e6)
      || !sample || sample.engine !== 'google' || typeof sample.seed !== 'string' || sample.seed.length < 1 || sample.seed.length > 80
      || !positive(sample.location_code) || typeof sample.language_code !== 'string' || typeof sample.origin !== 'string'
      || typeof sample.max_cost_usd !== 'string' || !amount(sample.max_cost_usd, 1000) || Number(sample.max_cost_usd) <= 0
      || !job.source || !positive(job.source.revision) || job.source.limit !== 20
      || typeof job.source.location_label !== 'string' || typeof job.source.language_label !== 'string' || typeof job.source.review_reference !== 'string') return false;
    if (evidence === null) return true;
    return job.source_current && job.status === 'succeeded' && evidence?.method === METHOD && evidence.provider === 'dataforseo'
      && typeof evidence.provider_task_id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(evidence.provider_task_id)
      && timestamp(evidence.collected_at) && evidence.definition_reference === DEFINITION && evidence.definitions_version === METHOD && evidence.provider_definition_version === null
      && typeof evidence.has_more === 'boolean' && count(evidence.provider_reported_total) && evidence.device === null && evidence.raw_response_retained === false
      && !!evidence.dimensions && Object.entries(evidence.dimensions).length === 5
      && Object.entries(evidence.dimensions).every(([key, v]) => v === sample[key as keyof Sample])
      && typeof evidence.source_sha256 === 'string' && /^[0-9a-f]{64}$/.test(evidence.source_sha256)
      && Array.isArray(evidence.rows) && evidence.rows.length <= 20 && evidence.rows.every((row) => row
        && typeof row.keyword === 'string' && row.keyword.length > 0 && row.keyword.length <= 200
        && count(row.search_volume) && (row.volume_updated_at === null || timestamp(row.volume_updated_at))
        && count(row.keyword_difficulty, 100) && row.difficulty_updated_at === null && amount(row.cpc_usd, 1e6) && amount(row.ads_competition, 1)
        && (row.monthly_searches === null || Array.isArray(row.monthly_searches) && row.monthly_searches.length <= 12
          && row.monthly_searches.every((month) => month && Number.isSafeInteger(month.year) && month.year >= 2000 && month.year <= 9999
            && Number.isSafeInteger(month.month) && month.month >= 1 && month.month <= 12 && count(month.search_volume))));
  }
  async load(before: number | null = null, key?: string) {
    this.clear(); this.before = before;
    if (document.hidden || this.destroy.destroyed || !positive(this.organizationId) || !positive(this.projectId)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.keywords(this.organizationId, this.projectId, 0, undefined,
        key ? { request_key: key } : before === null ? {} : { before: String(before) });
      if (!this.current(generation)) return;
      const data = response.body as unknown as Page, capability = data.capabilities;
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== METHOD
        || typeof data.can_manage !== 'boolean' || typeof data.can_collect !== 'boolean' || data.live_verified !== false
        || data.automatic_repeat !== false || data.automatic_pagination !== false
        || !Array.isArray(data.origins) || data.origins.length > 100 || !data.origins.every((origin) => typeof origin === 'string')
        || !Array.isArray(data.jobs) || data.jobs.length > 20 || !data.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || data.next_before !== null && !positive(data.next_before)
        || capability !== null && (!capability || capability.provider !== 'dataforseo' || capability.engine !== 'google'
          || !positive(capability.revision) || capability.limit !== 20 || !labels(capability.locations) || !labels(capability.languages)
          || !amount(capability.estimated_task_cost_usd, 1000) || Number(capability.estimated_task_cost_usd) <= 0
          || !timestamp(capability.reviewed_until) || capability.hard_provider_cost_cap !== false)) throw new Error();
      this.page.set(data);
      if (key && data.jobs.length) {
        for (const [scope, pending] of this.api.keywordPendingRequests) if (scope.startsWith(this.prefix()) && pending === key) this.api.keywordPendingRequests.delete(scope);
        this.message.set('Original request found. Inspect its separate snapshot outcome.');
      } else if (key) this.message.set('No committed request found. Keep the original key and resubmit only the unchanged selection.');
    } catch { if (this.current(generation)) this.error.set('Private keyword history unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }
  /** The body the submit hashes and sends (without `command`/`request_key`); `null` while the page cannot collect. */
  private selection(form: HTMLFormElement) {
    const page = this.page(), capability = page?.capabilities;
    if (!page?.can_manage || !page.can_collect || !capability) return null;
    const fields = new FormData(form);
    const sample = { engine: 'google', seed: String(fields.get('seed') ?? '').trim(), origin: String(fields.get('origin') ?? ''),
      location_code: Number(fields.get('location')), language_code: String(fields.get('language') ?? ''), max_cost_usd: String(fields.get('cost') ?? '') };
    return { sample, revision: capability.revision, acknowledge_paid_disclosure: fields.get('acknowledge') === 'on' };
  }
  /** Form-level `change`: the usage check follows the queued `sample` once the form is valid, disclosure included, and the
   *  trimmed seed is not blank (`required` accepts spaces; the launch refuses them). Never `reportValidity()`. */
  draftSelection(event: Event) {
    const form = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (generation !== this.generation || this.busy() || this.loading()) return;
      const data = form.isConnected && form.checkValidity() ? this.selection(form) : null;
      this.selectionEstimateInput.set(data?.acknowledge_paid_disclosure && data.sample.seed ? data.sample : null);
    });
  }
  async submit(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, page = this.page(), capability = page?.capabilities;
    if (this.busy() || this.loading() || document.hidden || !page?.can_manage || !page.can_collect || !capability || !form.reportValidity()) return;
    const data = this.selection(form), generation = this.generation;
    if (!data) return;
    const sample = data.sample;
    this.busy.set(true); this.error.set(''); this.message.set(''); this.selected.set(null);
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
      if (!this.current(generation)) return;
      const scope = this.prefix() + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.keywordPendingRequests.get(scope);
      if (!key) {
        if (this.pending().length >= 20) throw new Error();
        key = crypto.randomUUID(); this.api.keywordPendingRequests.set(scope, key);
      }
      const response = await this.api.keywords(this.organizationId, this.projectId, 0, { command: 'discover', request_key: key, ...data });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private keyword data cleared. Refresh current authority.'); return; }
      const job = response.body['job'];
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD
        || !this.validJob(job) || job.request_key !== key || Object.entries(sample).some(([name, value]) => job.selection[name as keyof Sample] !== value)) throw new Error();
      this.api.keywordPendingRequests.delete(scope); form.reset(); await this.load();
      if (this.current(generation + 1)) this.message.set('Keyword request recorded. Refresh history for completion; no paid request is retried automatically.');
    } catch { if (this.current(generation)) this.error.set('Keyword request unconfirmed. Look up its original key before changing or resubmitting it.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async inspect(id: number) {
    if (this.busy() || this.loading() || document.hidden) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.keywords(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== id) throw new Error();
      this.selected.set(job);
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Snapshot withheld or unavailable. Refresh current source and project access.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async cancel(id: number) {
    if (this.busy() || this.loading() || document.hidden || !this.page()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.keywords(this.organizationId, this.projectId, id, { command: 'cancel' });
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== id) throw new Error();
      await this.load(this.before);
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Cancellation unconfirmed. Refresh keyword history before another decision.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const keywordTurkish: Readonly<Record<string, string>> = {
  'External keyword discovery and estimates': 'Harici anahtar kelime keşfi ve tahminleri',
  'Return to project dashboard': 'Proje panosuna dön',
  'DataForSEO Labs Google suggestions use a full-text match on the selected seed words. This is a bounded provider database sample, separate from Search Console queries, clicks and Analytics sessions. Suggestions are unapproved research inputs, not automatic keyword or content decisions.': 'DataForSEO Labs Google önerileri, seçilen başlangıç sözcüklerinde tam metin eşleştirmesi kullanır. Bu, Search Console sorguları, tıklamaları ve Analytics oturumlarından ayrı, sınırlı bir sağlayıcı veritabanı örneklemidir. Öneriler onaylanmamış araştırma girdileridir; otomatik anahtar kelime veya içerik kararı değildir.',
  'Monthly search volume and USD CPC are provider estimates. Organic keyword difficulty uses DataForSEO’s logarithmic 0–100 score; Ads competition is a separate 0–1 advertising metric. Neither is a universal score, ranking probability or measured project outcome. Device scope and difficulty update time are unavailable.': 'Aylık arama hacmi ve USD cinsinden tıklama başına maliyet sağlayıcı tahminleridir. Organik anahtar kelime zorluğu DataForSEO’nun logaritmik 0–100 puanını kullanır; Ads rekabeti ayrı bir 0–1 reklam ölçümüdür. Hiçbiri evrensel puan, sıralama olasılığı veya ölçülmüş proje sonucu değildir. Cihaz kapsamı ve zorluk verisinin güncellenme zamanı kullanılamıyor.',
  'Provider metric definitions (opens a new tab)': 'Sağlayıcı ölçüm tanımları (yeni sekmede açılır)',
  'Loading private keyword access and snapshots.': 'Özel anahtar kelime erişimi ve anlık görüntüler yükleniyor.',
  'Estimated exposure per first20-row request, USD:': 'İlk 20 satırlık istek başına tahmini maliyet riski, USD:',
  '. Review expires:': '. İncelemenin son geçerlilik zamanı:',
  'The shared DataForSEO monthly reservation includes SERP. Estimates are not provider-enforced charge caps; actual charges can differ. Accepted reservations remain consumed for the month even after cancellation, failure or customer deletion. Unknown cost disables keyword collection pending operator review.': 'Paylaşılan DataForSEO aylık rezervasyonu SERP işlemlerini de içerir. Tahminler sağlayıcının uyguladığı ücret üst sınırları değildir; gerçek ücretler farklı olabilir. Kabul edilen rezervasyonlar iptal, başarısızlık veya müşteri silinmesi sonrasında da ay boyunca tüketilmiş kalır. Bilinmeyen maliyet, operatör incelemesine kadar anahtar kelime alımını kapatır.',
  'One plain seed keyword (up to80 characters/240 UTF8 bytes)': 'Tek bir düz başlangıç anahtar kelimesi (en fazla 80 karakter/240 UTF8 bayt)',
  'Exact project origin for this snapshot': 'Bu anlık görüntü için kesin proje kaynak adresi',
  'Reviewed Labs location': 'İncelenmiş Labs konumu',
  'Reviewed Labs language': 'İncelenmiş Labs dili',
  'Maximum reserved estimated exposure, USD': 'Ayrılan en fazla tahmini maliyet riski, USD',
  'One paid request, up to20 suggestions ordered by estimated volume. No automatic next page, extra SERP/clickstream purchase, repeat or retry. Only monthly estimates already returned by this response are retained, up to12 months per keyword; missing months and values remain unknown. Collection time is separate from provider dataset update time.': 'Tek ücretli istek, tahmini hacme göre sıralanmış en fazla 20 öneri. Otomatik sonraki sayfa, ek SERP/tıklama akışı satın alımı, tekrar veya yeniden deneme yoktur. Yalnızca bu yanıtta zaten dönen aylık tahminler, anahtar kelime başına en fazla 12 ay saklanır; eksik aylar ve değerler bilinmeyen olarak kalır. Alım zamanı sağlayıcı veri kümesinin güncellenme zamanından ayrıdır.',
  'I authorize disclosing this seed and selected market/language to DataForSEO, accept estimated paid exposure and am authorized to retain and export the returned data privately for this project.': 'Bu başlangıç ifadesinin ve seçili pazarın/dilin DataForSEO’ya açıklanmasına izin veriyorum, tahmini ücret riskini kabul ediyorum ve dönen verileri bu proje için özel olarak saklamaya ve dışa aktarmaya yetkiliyim.',
  'Request one keyword snapshot · maximum1 internal unit': 'Tek anahtar kelime anlık görüntüsü iste · en fazla 1 dahili birim',
  'New paid collection requires current manager access and an active organization allowance. Historical snapshots remain available to project readers.': 'Yeni ücretli veri alımı güncel yönetici erişimi ve etkin kuruluş kullanım hakkı gerektirir. Tarihsel anlık görüntüler proje okuyucularına açık kalır.',
  'Keyword collection is disabled until the operator separately reviews Labs access, market/language codes, first20-row pricing and retention/export terms in protected staff configuration. SERP availability does not enable this capability.': 'Operatör korumalı personel yapılandırmasında Labs erişimini, pazar/dil kodlarını, ilk 20 satırın fiyatlandırmasını ve saklama/dışa aktarma koşullarını ayrıca inceleyene kadar anahtar kelime alımı devre dışıdır. SERP kullanılabilirliği bu özelliği etkinleştirmez.',
  'Dated keyword snapshots': 'Tarihli anahtar kelime anlık görüntüleri',
  'Snapshot': 'Anlık görüntü',
  'Market/language:': 'Pazar/dil:',
  'Request key:': 'İstek anahtarı:',
  'Provider request attempted.': 'Sağlayıcı isteği denendi.',
  'No paid attempt recorded.': 'Ücretli deneme kaydı yok.',
  'Reported cost USD:': 'Bildirilen maliyet USD:',
  'unknown': 'bilinmiyor',
  'Inspect snapshot': 'Anlık görüntüyü incele',
  'The original origin is no longer configured; evidence is withheld.': 'İlk kaynak adresi artık yapılandırılmamış; kanıt gösterilmiyor.',
  'Cancel snapshot': 'Anlık görüntü isteğini iptal et',
  'Cancellation requested. An already sent request can still be charged; its outcome is never retried automatically.': 'İptal istendi. Zaten gönderilmiş istek yine de ücretlendirilebilir; sonucu otomatik olarak yeniden denenmez.',
  'No keyword snapshots on this page. Missing data does not mean zero demand.': 'Bu sayfada anahtar kelime anlık görüntüsü yok. Eksik veri sıfır talep anlamına gelmez.',
  'Older snapshots': 'Daha eski anlık görüntüler',
  'Newest snapshots': 'En yeni anlık görüntüler',
  'Unconfirmed request:': 'Doğrulanmamış istek:',
  'Look up this request without another paid call': 'Başka ücretli çağrı yapmadan bu isteği ara',
  'Collected:': 'Alınma zamanı:',
  '· provider task:': '· sağlayıcı görevi:',
  'Provider-reported matching database records:': 'Sağlayıcının bildirdiği eşleşen veritabanı kayıtları:',
  'This is not total search demand or a complete keyword universe.': 'Bu toplam arama talebi veya eksiksiz anahtar kelime evreni değildir.',
  'Coverage is partial or unknown; no subsequent page is purchased.': 'Kapsam kısmi veya bilinmiyor; sonraki sayfa satın alınmaz.',
  'Provider keyword estimates': 'Sağlayıcı anahtar kelime tahminleri',
  'Returned provider estimates by selected market/language, not first-party measurements': 'Seçili pazar/dile göre dönen sağlayıcı tahminleri; birinci taraf ölçümler değildir',
  'Keyword': 'Anahtar kelime',
  'Estimated monthly searches': 'Tahmini aylık aramalar',
  'Volume dataset updated': 'Hacim veri kümesi güncelleme zamanı',
  'Organic difficulty 0–100': 'Organik zorluk 0–100',
  'Ads competition 0–1': 'Ads rekabeti 0–1',
  'Estimated CPC USD': 'Tahmini tıklama başına maliyet USD',
  'unavailable': 'kullanılamıyor',
  'No suggestions returned in this sample. This does not prove no demand.': 'Bu örneklemde öneri dönmedi. Bu, talep olmadığını kanıtlamaz.',
  'Only the provider-returned monthly estimates': 'Yalnızca sağlayıcının döndürdüğü aylık tahminler',
  'Months are individual estimates from this snapshot, not backfilled project measurements or a comparable before/after series. Do not silently compare changed providers, methods, markets, languages or source definitions. No causal trend, traffic or backlink profile is inferred.': 'Aylar, bu anlık görüntüdeki ayrı tahminlerdir; geriye dönük doldurulmuş proje ölçümleri veya karşılaştırılabilir önce/sonra serisi değildir. Değişmiş sağlayıcıları, yöntemleri, pazarları, dilleri veya kaynak tanımlarını sessizce karşılaştırmayın. Nedensel eğilim, trafik veya geri bağlantı profili çıkarımı yapılmaz.',
  'Monthly history unavailable; no zero is inferred.': 'Aylık geçmiş kullanılamıyor; sıfır olduğu varsayılmaz.',
  'Private response fingerprint:': 'Özel yanıt parmak izi:',
  'Raw responses are not retained. Retaining a dated snapshot does not make provider estimates measured facts or establish provider readiness.': 'Ham yanıtlar saklanmaz. Tarihli anlık görüntünün saklanması sağlayıcı tahminlerini ölçülmüş gerçeklere dönüştürmez veya sağlayıcının hazır olduğunu göstermez.',
  'No deliverable evidence yet. Refresh history and current source access.': 'Henüz teslim edilebilir kanıt yok. Geçmişi ve güncel kaynak erişimini yenileyin.',
  'Refresh current access and history': 'Güncel erişimi ve geçmişi yenile',
  'Original request found. Inspect its separate snapshot outcome.': 'İlk istek bulundu. Ayrı anlık görüntü sonucunu inceleyin.',
  'No committed request found. Keep the original key and resubmit only the unchanged selection.': 'Kaydedilmiş istek bulunamadı. İlk anahtarı saklayın ve yalnızca değişmemiş seçimi yeniden gönderin.',
  'Private keyword history unavailable. Refresh current project access.': 'Özel anahtar kelime geçmişi kullanılamıyor. Güncel proje erişimini yenileyin.',
  'Private keyword data cleared. Refresh current authority.': 'Özel anahtar kelime verileri temizlendi. Güncel yetkiyi yenileyin.',
  'Keyword request recorded. Refresh history for completion; no paid request is retried automatically.': 'Anahtar kelime isteği kaydedildi. Tamamlanma durumunu görmek için geçmişi yenileyin; ücretli istek otomatik olarak yeniden denenmez.',
  'Keyword request unconfirmed. Look up its original key before changing or resubmitting it.': 'Anahtar kelime isteği doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce ilk anahtarını arayın.',
  'Snapshot withheld or unavailable. Refresh current source and project access.': 'Anlık görüntü gösterilmiyor veya kullanılamıyor. Güncel kaynak ve proje erişimini yenileyin.',
  'Cancellation unconfirmed. Refresh keyword history before another decision.': 'İptal doğrulanmadı. Yeni karar vermeden önce anahtar kelime geçmişini yenileyin.',
};
