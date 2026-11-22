import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { Repeat, UsageEstimateLine } from './usage-forecast';

type Sample = { engine: string; query: string; location_code: number; language_code: string; device: string; origin: string; max_cost_usd: string };
type Row = { rank_group: number; rank_absolute: number; url: string; domain: string; matches_origin: boolean };
type Evidence = { method: string; provider: string; provider_task_id: string; observed_at: string; collected_at: string;
  os: string; source_sha256: string; features: string[]; rows: Row[] };
type Job = { id: number; project_id: number; status: string; request_key: string; selection: Sample; scheduled_for: string | null;
  source_current: boolean; created_at: string; error_category: string; cancel_requested: boolean; attempted: boolean;
  reported_cost_usd: string | null; evidence: Evidence | null };
type Schedule = { id: number; project_id: number; request_key: string; enabled: boolean; sample: Sample;
  policy: { interval_minutes: number; max_occurrences: number; total_max_cost_usd: string };
  expires_at: string; queued_occurrences: number; skipped_occurrences: number; blocked_reason: string; last_error_category: string; next_run_at: string | null };
type Capabilities = { provider: string; engine: string; revision: number; locations: Record<string, string>; languages: Record<string, string>;
  depth: number; estimated_task_cost_usd: string; reviewed_until: string; hard_provider_cost_cap: boolean };
type Page = { project_id: number; method: string; can_manage: boolean; can_collect: boolean; capabilities: Capabilities | null;
  origins: string[]; history_started_at: string | null; jobs: Job[]; next_before: number | null; schedules: Schedule[]; next_schedule_before: number | null };
type Candidate = { domain: string; engine: string; location_code: number; language_code: string; device: string; origin: string; queries: string[]; job_ids: number[] };
type Overlap = { project_id: number; method: string; inspected_jobs: number; history_truncated: boolean; candidates: Candidate[]; has_more: boolean; approval_required: boolean };
const METHOD = 'dataforseo-google-top10-v1';
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown): value is string => typeof value === 'string';
/** A USD amount `serp.money` accepts (0 < amount ≤ 1000, at most 6 places) as integer micro-dollars, or `null`. */
const micros = (value: unknown) => {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,3})(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const amount = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
  return amount > 0 && amount <= 1_000_000_000 ? amount : null;
};
/**
 * C22.1e: the paid slots of a new schedule if it were enabled right away. Enabling puts the first slot one interval
 * later and every slot must fall before the fixed lifetime ends (`serp_schedule.set_enabled`, `validate_scheduled_job`),
 * so at most ceil(lifetime ÷ interval) − 1 slots, capped by the maximum occurrences. `null` where `policy_for` refuses.
 */
export function serpScheduleRepeat(body: Record<string, unknown>, sample: Sample): Repeat | null {
  const interval = body['interval_minutes'], occurrences = body['max_occurrences'], lifetime = body['lifetime_days'];
  const cost = micros(sample.max_cost_usd), total = micros(body['total_max_cost_usd']);
  if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < 1440 || interval > 10080
    || typeof occurrences !== 'number' || !Number.isInteger(occurrences) || occurrences < 1 || occurrences > 30
    || typeof lifetime !== 'number' || !Number.isInteger(lifetime) || lifetime < 1 || lifetime > 30 || interval >= lifetime * 1440
    || cost === null || total === null || cost * occurrences > total) return null;
  return { interval_minutes: interval, occurrences: Math.min(occurrences, Math.ceil(lifetime * 1440 / interval) - 1) };
}

@Component({
  selector: 'app-project-serp', imports: [RouterLink, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="serp-title">
      <h1 id="serp-title">{{ t("Search-result observations and schedules") }}</h1>
      <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
      <p>{{ t("DataForSEO Google organic observations are separate from webmaster average position. Each paid request observes returned top-ten organic results for one query, location, language and device. This is not a universal or personalized rank. A missing match means not observed here, not unranked.") }}</p>
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading current private project access and history.") }}</p> }
      @if (page(); as data) {
        <p>{{ t("Successful tracking history starts") }} {{ data.history_started_at ?? t("with the first successful observation") }}{{ t(". This live endpoint cannot backfill earlier dates. Missed slots remain gaps.") }}</p>
        @if (data.capabilities; as capability) {
          <p>{{ t("Estimated provider cost USD") }}{{ capability.estimated_task_cost_usd }} {{ t("per request; review expires") }} {{ capability.reviewed_until }}{{ t(". This is estimated exposure, not a provider-enforced spending cap. Only reviewed location/language codes are available. Search operators, deeper results and paid AI extras are unavailable.") }}</p>
          @if (data.can_collect && data.can_manage) {
            <form #selectionForm (submit)="submit($event)" (change)="draftSerp($event)">
              <label for="serp-query">{{ t("Tracked query") }}</label><input lang="" id="serp-query" name="query" maxlength="200" required>
              <label for="serp-origin">{{ t("Exact project origin to match") }}</label><select id="serp-origin" name="origin" required>
                @for (origin of data.origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }
              </select>
              <label for="serp-location">{{ t("Provider location") }}</label><select id="serp-location" name="location" required>
                @for (item of entries(capability.locations); track item[0]) { <option lang="" [value]="item[0]">{{ item[1] }} · {{ item[0] }}</option> }
              </select>
              <label for="serp-language">{{ t("Provider language") }}</label><select id="serp-language" name="language" required>
                @for (item of entries(capability.languages); track item[0]) { <option lang="" [value]="item[0]">{{ item[1] }} · {{ item[0] }}</option> }
              </select>
              <label for="serp-device">{{ t("Device") }}</label><select id="serp-device" name="device"><option value="desktop">{{ t("Desktop · Windows") }}</option><option value="mobile">{{ t("Mobile · Android") }}</option></select>
              <label for="serp-cost">{{ t("Reserved estimated exposure per request, USD") }}</label>
              <input id="serp-cost" name="cost" type="number" min="0.000001" max="1000" step="0.000001" required [value]="capability.estimated_task_cost_usd">
              <label for="serp-mode">{{ t("Collection choice") }}</label><select id="serp-mode" name="mode"><option value="observe">{{ t("One observation now") }}</option><option value="create_schedule">{{ t("Create a paused finite schedule") }}</option></select>
              <fieldset><legend>{{ t("New schedule bounds (used only for a schedule)") }}</legend>
                <label for="serp-interval">{{ t("Interval") }}</label><select id="serp-interval" name="interval"><option value="1440">{{ t("Daily") }}</option><option value="10080">{{ t("Weekly") }}</option></select>
                <label for="serp-occurrences">{{ t("Maximum paid occurrences") }}</label><input id="serp-occurrences" name="occurrences" type="number" min="1" max="30" value="7">
                <label for="serp-lifetime">{{ t("Fixed lifetime, days") }}</label><input id="serp-lifetime" name="lifetime" type="number" min="2" max="30" value="14">
                <label for="serp-total">{{ t("Total estimated exposure, USD") }}</label><input id="serp-total" name="total" type="number" min="0.000001" max="1000" step="0.000001">
              </fieldset>
              <p>{{ t("Accepted requests consume reserved monthly exposure even if cancelled or unsuccessful. Schedules reserve each slot when queued, stop on failure or lost access, and never buy missed observations in bulk.") }}</p>
              <label><input name="acknowledge" type="checkbox" required> {{ t("I authorize sending this query and dimensions to DataForSEO and accept estimated paid exposure. Actual charges can differ.") }}</label>
              <div id="serp-usage-check">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="collect_serp" [jobInput]="serpEstimate()?.sample ?? null" [repeat]="serpEstimate()?.repeat ?? null" />
                @if (serpEstimate()?.repeat) { <p>{{ t("For a schedule, the check counts its paid runs as if you enabled it now; enabling it later leaves fewer runs before it expires. Creating the paused schedule reserves nothing; each run reserves its unit when it is queued.") }}</p> }
              </div>
              <button type="submit" aria-describedby="serp-usage-check" [disabled]="busy() || loading()">{{ t("Record selected collection decision") }}</button>
            </form>
          } @else { <p>{{ t("Paid collection requires current manager access and an active organization allowance. Historical evidence remains available to readers.") }}</p> }
        } @else { <p>{{ t("The platform operator must configure encrypted provider credentials, reviewed capabilities, pricing and a monthly exposure budget in the protected staff interface.") }}</p> }
        <h2>{{ t("Observation history") }}</h2>
        <ul class="record-list">@for (job of data.jobs; track job.id) {
          <li>{{ t("Observation") }} {{ job.id }} · {{ job.status }} · <span lang="">{{ job.selection.query }}</span> · {{ job.selection.engine }} {{ t("· location") }} {{ job.selection.location_code }}
            · {{ job.selection.language_code }} · {{ job.selection.device }} · {{ job.created_at }}
            <p>{{ t("Request key") }} {{ job.request_key }}. {{ job.attempted ? t("Provider request attempted") : t("No recorded paid attempt") }}{{ t(". Provider-reported cost USD") }}{{ job.reported_cost_usd ?? t("unknown") }}. {{ job.error_category }}
              @if (job.scheduled_for) { {{ t("Scheduled slot") }} {{ job.scheduled_for }}. }</p>
            @if (job.source_current) { <button type="button" [disabled]="busy()" (click)="inspect(job.id)">{{ t("Inspect observation") }} {{ job.id }}</button> }
            @else { <p>{{ t("The original origin is no longer configured; evidence is withheld.") }}</p> }
            @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
              <button type="button" [disabled]="busy()" (click)="cancel(job.id)">{{ t("Cancel observation") }} {{ job.id }}</button>
              @if (job.cancel_requested) { <p>{{ t("Cancellation requested. An already sent request can still be charged.") }}</p> }
            }
          </li>
        } @empty { <li>{{ t("No observations on this page.") }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy()" (click)="load(data.next_before, scheduleBefore)">{{ t("Older observations") }}</button> }
        <h2>{{ t("Finite schedules") }}</h2>
        <ul class="record-list">@for (schedule of data.schedules; track schedule.id) {
          <li>{{ t("Schedule") }} {{ schedule.id }} · <span lang="">{{ schedule.sample.query }}</span> · {{ schedule.sample.engine }} · {{ schedule.sample.location_code }}
            · {{ schedule.sample.language_code }} · {{ schedule.sample.device }} · {{ schedule.sample.origin }}
            <p>{{ schedule.enabled ? t("Enabled") : t("Paused") }}{{ t("; expires") }} {{ schedule.expires_at }}{{ t("; next slot") }} {{ schedule.next_run_at ?? t("not enabled") }}{{ t("; queued") }} {{ schedule.queued_occurrences }}/{{ schedule.policy.max_occurrences }}{{ t("; missed") }} {{ schedule.skipped_occurrences }}{{ t(". Total estimated exposure USD") }}{{ schedule.policy.total_max_cost_usd }}. {{ schedule.blocked_reason || schedule.last_error_category }}</p>
            @if (data.can_manage) {
              <form (submit)="toggle($event, schedule)">
                @if (!schedule.enabled) { <label><input name="acknowledge" type="checkbox" required> {{ t("I authorize future paid requests under these unchanged bounds.") }}</label> }
                <button type="submit" [disabled]="busy() || !schedule.enabled && (!data.can_collect || !!schedule.blocked_reason)">{{ schedule.enabled ? t("Pause schedule") : t("Enable schedule") }} {{ schedule.id }}</button>
              </form>
            }
          </li>
        } @empty { <li>{{ t("No schedules on this page.") }}</li> }</ul>
        @if (data.next_schedule_before !== null) { <button type="button" [disabled]="busy()" (click)="load(before, data.next_schedule_before)">{{ t("Older schedules") }}</button> }
        @if (before !== null || scheduleBefore !== null) { <button type="button" [disabled]="busy()" (click)="load()">{{ t("Newest history") }}</button> }
      }
      @if (selected(); as job) {
        @if (job.evidence; as evidence) {
          <h2>{{ t("Observation") }} {{ job.id }} · {{ evidence.observed_at }}</h2>
          <p>{{ t("Provider task") }} {{ evidence.provider_task_id }}{{ t("; collected") }} {{ evidence.collected_at }}; {{ evidence.os }}{{ t(". Features:") }} {{ evidence.features.join(', ') || t("none returned") }}{{ t(". Non-organic features are labels, not organic ranks.") }}</p>
          <div class="table-scroll" role="region" [attr.aria-label]="t('SERP organic observations')" tabindex="0"><table>
            <caption>{{ t("Returned organic top-ten rows; exact origin matches are marked") }}</caption>
            <thead><tr><th scope="col">{{ t("Organic rank") }}</th><th scope="col">{{ t("Absolute result position") }}</th><th scope="col">{{ t("Observed URL") }}</th><th scope="col">{{ t("Exact origin match") }}</th></tr></thead>
            <tbody>@for (row of evidence.rows; track row.rank_group) { <tr><td lang="">{{ row.rank_group }}</td><td lang="">{{ row.rank_absolute }}</td><td lang="">{{ row.url }}</td><td [attr.lang]="uiLanguage()">{{ row.matches_origin ? t("Yes") : t("No") }}</td></tr> }
            @empty { <tr><td colspan="4">{{ t("No organic rows returned; rank is unavailable.") }}</td></tr> }</tbody>
          </table></div><p>{{ t("Private response fingerprint") }} {{ evidence.source_sha256 }}{{ t(". Raw responses are not retained.") }}</p>
        } @else { <p>{{ t("Observation") }} {{ job.id }} {{ t("has no deliverable result yet.") }} {{ job.error_category }}</p> }
      }
      <h2>{{ t("Reviewable search competitors") }}</h2>
      <button type="button" [disabled]="busy() || loading() || !page()" (click)="overlap()">{{ t("Inspect bounded SERP overlap evidence") }}</button>
      @if (candidates(); as data) {
        <p>{{ t("Inspected") }} {{ data.inspected_jobs }} {{ t("of at most100 successful observations from the last90 days.") }} {{ data.history_truncated ? t("Older records are excluded.") : '' }}
          {{ t("Domains appear for at least two distinct tracked queries within the same dimensions. This is not market share or proof of competition. Review source observations before adding a competitor in project configuration; this screen adds none automatically.") }}</p>
        <ul class="record-list">@for (item of data.candidates; track $index) {
          <li>{{ item.domain }} · {{ item.engine }} · {{ item.location_code }} · {{ item.language_code }} · {{ item.device }} · {{ item.origin }}{{ t(". Queries:") }} <span lang="">{{ item.queries.join('; ') }}</span>{{ t(". Source observation IDs:") }} {{ item.job_ids.join(', ') }}.</li>
        } @empty { <li>{{ t("No supported overlap candidates in this bounded sample.") }}</li> }</ul>
        @if (data.has_more) { <p>{{ t("Only the first20 candidates are shown.") }}</p> }
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before, scheduleBefore)">{{ t("Refresh current access and history") }}</button>
    </section>`,
  styles: `section { overflow-wrap:anywhere } form { display:grid; gap:.6rem; max-width:48rem } fieldset { display:grid; gap:.5rem } li { margin-block:1rem } button { margin: var(--space-2) var(--space-2) var(--space-2) 0; } `,
})
export class ProjectSerp implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  textLanguage(text: string) { return Object.hasOwn(serpTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(serpTurkish, text) : text; }
  @ViewChild('selectionForm') form?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null; scheduleBefore: number | null = null;
  private generation = 0;
  readonly page = signal<Page | null>(null); readonly selected = signal<Job | null>(null); readonly candidates = signal<Overlap | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  /** C22.1e: what the usage check sends: the exact `collect_serp` sample, plus the schedule's slots for a new schedule. */
  readonly serpEstimate = signal<{ sample: Sample; repeat: Repeat | null } | null>(null);
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Search-result observations and schedules')} — OrganicSEOOps`));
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
  entries(values: Record<string, string>) { return Object.entries(values); }
  private clear() {
    ++this.generation; this.form?.nativeElement.reset(); this.serpEstimate.set(null); this.page.set(null); this.selected.set(null); this.candidates.set(null);
    this.loading.set(false); this.busy.set(false); this.error.set(''); this.message.set('');
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh access to continue.'); }
  }
  private validSample(sample: Sample) {
    return sample && sample.engine === 'google' && text(sample.query) && validId(sample.location_code) && text(sample.language_code)
      && ['desktop', 'mobile'].includes(sample.device) && text(sample.origin) && text(sample.max_cost_usd);
  }
  private validJob(job: Job) {
    return job && validId(job.id) && job.project_id === this.projectId && this.validSample(job.selection) && text(job.status)
      && text(job.request_key) && text(job.created_at) && typeof job.source_current === 'boolean'
      && (job.evidence === null || job.source_current && job.evidence.method === METHOD && job.evidence.provider === 'dataforseo'
        && text(job.evidence.observed_at) && text(job.evidence.provider_task_id) && text(job.evidence.source_sha256)
        && Array.isArray(job.evidence.features) && job.evidence.features.length <= 200 && job.evidence.features.every(text)
        && Array.isArray(job.evidence.rows) && job.evidence.rows.length <= 10
        && job.evidence.rows.every((row) => row && validId(row.rank_group) && validId(row.rank_absolute) && text(row.url) && text(row.domain) && typeof row.matches_origin === 'boolean'));
  }
  private validSchedule(row: Schedule) {
    return row && validId(row.id) && row.project_id === this.projectId && this.validSample(row.sample) && typeof row.enabled === 'boolean'
      && text(row.request_key) && text(row.expires_at) && row.policy && validId(row.policy.interval_minutes)
      && validId(row.policy.max_occurrences) && text(row.policy.total_max_cost_usd) && Number.isSafeInteger(row.queued_occurrences)
      && Number.isSafeInteger(row.skipped_occurrences) && text(row.blocked_reason) && text(row.last_error_category);
  }
  async load(before: number | null = null, scheduleBefore: number | null = null) {
    this.clear(); this.before = before; this.scheduleBefore = scheduleBefore;
    if (document.hidden || this.destroy.destroyed || !validId(this.organizationId) || !validId(this.projectId)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const query: Record<string, string> = {};
      if (before !== null) query['before'] = String(before);
      if (scheduleBefore !== null) query['schedule_before'] = String(scheduleBefore);
      const response = await this.api.serp(this.organizationId, this.projectId, 0, undefined, query);
      if (!this.current(generation)) return;
      const data = response.body as unknown as Page;
      const labels = (value: Record<string, string>) => value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length <= 100 && Object.values(value).every(text);
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== METHOD
        || typeof data.can_manage !== 'boolean' || typeof data.can_collect !== 'boolean'
        || !Array.isArray(data.origins) || data.origins.length > 100 || !data.origins.every(text)
        || !Array.isArray(data.jobs) || data.jobs.length > 20 || !data.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || !Array.isArray(data.schedules) || data.schedules.length > 20 || !data.schedules.every((row) => this.validSchedule(row))
        || ![data.next_before, data.next_schedule_before].every((value) => value === null || validId(value))
        || data.capabilities !== null && (data.capabilities.provider !== 'dataforseo' || data.capabilities.engine !== 'google'
          || !validId(data.capabilities.revision) || data.capabilities.depth !== 10 || !labels(data.capabilities.locations)
          || !labels(data.capabilities.languages) || !text(data.capabilities.estimated_task_cost_usd))) throw new Error();
      this.page.set(data);
    } catch { if (this.current(generation)) this.error.set('Private SERP history unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }
  /** The launch body the submit sends (without `request_key`); `null` while the page cannot collect. */
  serpRequest(element: HTMLFormElement): { command: string; sample: Sample; body: Record<string, unknown> } | null {
    const page = this.page(); const capability = page?.capabilities;
    if (!page?.can_collect || !page.can_manage || !capability) return null;
    const form = new FormData(element);
    const sample: Sample = { engine: 'google', query: String(form.get('query') ?? ''), origin: String(form.get('origin') ?? ''),
      location_code: Number(form.get('location')), language_code: String(form.get('language') ?? ''),
      device: String(form.get('device') ?? ''), max_cost_usd: String(form.get('cost') ?? '') };
    const command = String(form.get('mode'));
    const body: Record<string, unknown> = { command, sample, revision: capability.revision, acknowledge_paid_requests: form.get('acknowledge') === 'on' };
    if (command === 'create_schedule') Object.assign(body, { interval_minutes: Number(form.get('interval')),
      max_occurrences: Number(form.get('occurrences')), lifetime_days: Number(form.get('lifetime')), total_max_cost_usd: String(form.get('total') ?? '') });
    return { command, sample, body };
  }
  /** Form-level `change`: the usage check follows the selection only while the form is valid (`checkValidity()`, so the
   *  authorization box is ticked) and, for a schedule, while its bounds pass `policy_for`. */
  draftSerp(event: Event) {
    const element = event.currentTarget as HTMLFormElement;
    const request = element.checkValidity() ? this.serpRequest(element) : null;
    if (!request) { this.serpEstimate.set(null); return; }
    const repeat = request.command === 'create_schedule' ? serpScheduleRepeat(request.body, request.sample) : null;
    this.serpEstimate.set(request.command === 'observe' || repeat ? { sample: request.sample, repeat } : null);
  }
  async submit(event: Event) {
    event.preventDefault();
    if (this.busy() || document.hidden) return;
    const request = this.serpRequest(event.target as HTMLFormElement);
    if (!request) return;
    const { command, body } = request;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.candidates.set(null); this.error.set('');
    try {
      const stable = { ...body }; delete stable['revision'];
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(stable)));
      if (!this.current(generation)) return;
      const fingerprint = `${this.organizationId}:${this.projectId}:` + Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
      const key = this.api.serpPendingRequests.get(fingerprint) ?? crypto.randomUUID();
      this.api.serpPendingRequests.set(fingerprint, key); body['request_key'] = key;
      const response = await this.api.serp(this.organizationId, this.projectId, 0, body);
      const job = response.body['job'] as Job | undefined; const schedule = response.body['schedule'] as Schedule | undefined;
      if (response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD
        || !(command === 'observe' ? response.status === 202 && job && this.validJob(job) && job.request_key === key
          : response.status === 200 && schedule && this.validSchedule(schedule) && schedule.request_key === key)) throw new Error();
      this.api.serpPendingRequests.delete(fingerprint);
      if (!this.current(generation)) return;
      await this.load();
      if (this.current(generation + 1)) this.message.set(command === 'observe' ? 'Observation recorded. Refresh history for completion. Unknown outcomes are never retried automatically.' : 'Paused finite schedule recorded. Review its bounds and explicitly enable it below.');
    } catch { if (this.current(generation)) this.error.set('Collection decision unconfirmed. Refresh history; submitting the same unchanged selection keeps its request key, including after navigation.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async inspect(jobId: number) {
    if (this.busy() || document.hidden || !this.page()) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.candidates.set(null); this.error.set('');
    try {
      const response = await this.api.serp(this.organizationId, this.projectId, jobId);
      if (!this.current(generation)) return;
      const job = response.body['job'] as Job;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== jobId) throw new Error();
      this.selected.set(job);
    } catch { if (this.current(generation)) this.error.set('Observation unavailable. Refresh current source and project access.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async cancel(jobId: number) { await this.control({ command: 'cancel' }, jobId); }
  async toggle(event: Event, schedule: Schedule) {
    event.preventDefault();
    const form = new FormData(event.target as HTMLFormElement);
    await this.control({ command: 'set_schedule', schedule_id: schedule.id, enabled: !schedule.enabled,
      acknowledge_paid_requests: form.get('acknowledge') === 'on' });
  }
  private async control(body: Record<string, unknown>, jobId = 0) {
    if (this.busy() || document.hidden || !this.page()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.candidates.set(null); this.error.set('');
    try {
      const response = await this.api.serp(this.organizationId, this.projectId, jobId, body);
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD) throw new Error();
      await this.load(this.before, this.scheduleBefore);
    } catch { if (this.current(generation)) this.error.set('Control decision unconfirmed. Refresh schedule and observation status.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async overlap() {
    if (this.busy() || document.hidden || !this.page()) return;
    const generation = this.generation; this.busy.set(true); this.candidates.set(null); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.serpOverlap(this.organizationId, this.projectId);
      if (!this.current(generation)) return;
      const data = response.body as unknown as Overlap;
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== METHOD || data.approval_required !== true
        || !Number.isSafeInteger(data.inspected_jobs) || data.inspected_jobs > 100 || !Array.isArray(data.candidates) || data.candidates.length > 20
        || !data.candidates.every((item) => item && text(item.domain) && text(item.engine) && validId(item.location_code) && text(item.language_code)
          && text(item.device) && text(item.origin) && Array.isArray(item.queries) && item.queries.length <= 100 && item.queries.every(text)
          && Array.isArray(item.job_ids) && item.job_ids.length <= 100 && item.job_ids.every(validId))) throw new Error();
      this.candidates.set(data);
    } catch { if (this.current(generation)) this.error.set('Bounded overlap evidence unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const serpTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "Search-result observations and schedules": "Arama sonucu gözlemleri ve zamanlamalar",
  "DataForSEO Google organic observations are separate from webmaster average position. Each paid request observes returned top-ten organic results for one query, location, language and device. This is not a universal or personalized rank. A missing match means not observed here, not unranked.": "DataForSEO Google organik gözlemleri, webmaster ortalama konumundan ayrıdır. Her ücretli istek tek sorgu, konum, dil ve cihaz için dönen ilk on organik sonucu gözlemler. Bu evrensel veya kişiselleştirilmiş sıralama değildir. Eşleşmenin eksik olması sıralamasızlık değil, burada gözlenmemiş olmasıdır.",
  "Loading current private project access and history.": "Güncel özel proje erişimi ve geçmişi yükleniyor.",
  "Successful tracking history starts": "Başarılı izleme geçmişinin başlangıcı:",
  ". This live endpoint cannot backfill earlier dates. Missed slots remain gaps.": ". Bu canlı uç nokta önceki tarihleri dolduramaz. Kaçırılan zamanlar boşluk olarak kalır.",
  "Estimated provider cost USD": "Tahmini sağlayıcı maliyeti USD",
  "per request; review expires": "istek başına; incelemenin bitişi",
  ". This is estimated exposure, not a provider-enforced spending cap. Only reviewed location/language codes are available. Search operators, deeper results and paid AI extras are unavailable.": ". Bu tahmini maliyet riskidir; sağlayıcının uyguladığı harcama üst sınırı değildir. Yalnızca incelenmiş konum ve dil kodları kullanılabilir. Arama operatörleri, daha derin sonuçlar ve ücretli yapay zekâ ekleri kullanılamaz.",
  "Tracked query": "İzlenen sorgu",
  "Exact project origin to match": "Eşleştirilecek tam proje kaynak adresi",
  "Provider location": "Sağlayıcı konumu",
  "Provider language": "Sağlayıcı dili",
  "Device": "Cihaz",
  "Desktop · Windows": "Masaüstü · Windows",
  "Mobile · Android": "Mobil · Android",
  "Reserved estimated exposure per request, USD": "İstek başına ayrılan tahmini maliyet, USD",
  "Collection choice": "Toplama seçimi",
  "One observation now": "Şimdi tek gözlem",
  "Create a paused finite schedule": "Duraklatılmış sonlu zamanlama oluştur",
  "New schedule bounds (used only for a schedule)": "Yeni zamanlama sınırları (yalnızca zamanlama için)",
  "Interval": "Aralık",
  "Daily": "Günlük",
  "Weekly": "Haftalık",
  "Maximum paid occurrences": "En çok ücretli çalışma sayısı",
  "Fixed lifetime, days": "Sabit geçerlilik süresi, gün",
  "Total estimated exposure, USD": "Toplam tahmini maliyet, USD",
  "Accepted requests consume reserved monthly exposure even if cancelled or unsuccessful. Schedules reserve each slot when queued, stop on failure or lost access, and never buy missed observations in bulk.": "Kabul edilen istekler iptal edilse veya başarısız olsa bile ayrılan aylık maliyet bütçesini tüketir. Zamanlamalar her çalışmanın bütçesini kuyruğa alınırken ayırır, hata veya erişim kaybında durur ve kaçırılan gözlemleri topluca satın almaz.",
  "I authorize sending this query and dimensions to DataForSEO and accept estimated paid exposure. Actual charges can differ.": "Bu sorgu ve boyutların DataForSEO'ya gönderilmesine izin veriyorum ve tahmini ücretli maliyeti kabul ediyorum. Gerçek ücretler farklı olabilir.",
  "For a schedule, the check counts its paid runs as if you enabled it now; enabling it later leaves fewer runs before it expires. Creating the paused schedule reserves nothing; each run reserves its unit when it is queued.": "Zamanlama için kontrol, ücretli çalışmaları zamanlamayı şimdi etkinleştirmişsiniz gibi sayar; daha sonra etkinleştirmek, süresi dolmadan önce daha az çalışma bırakır. Duraklatılmış zamanlamayı oluşturmak hiçbir şey ayırmaz; her çalışma kuyruğa alınırken kendi birimini ayırır.",
  "Record selected collection decision": "Seçilen toplama kararını kaydet",
  "Paid collection requires current manager access and an active organization allowance. Historical evidence remains available to readers.": "Ücretli toplama için güncel yönetici erişimi ve etkin kuruluş kullanım hakkı gerekir. Geçmiş kanıtlar okuyuculara açık kalır.",
  "The platform operator must configure encrypted provider credentials, reviewed capabilities, pricing and a monthly exposure budget in the protected staff interface.": "Platform işletmecisi korumalı personel arayüzünde şifreli sağlayıcı kimlik bilgilerini, incelenmiş yetenekleri, fiyatlandırmayı ve aylık maliyet bütçesini yapılandırmalıdır.",
  "Observation history": "Gözlem geçmişi",
  "Observation": "Gözlem",
  "· location": "· konum",
  "Request key": "İstek anahtarı",
  ". Provider-reported cost USD": ". Sağlayıcının bildirdiği maliyet USD",
  "Scheduled slot": "Planlanan zaman",
  "Inspect observation": "Gözlemi incele",
  "The original origin is no longer configured; evidence is withheld.": "Özgün kaynak adresi artık yapılandırılmamış; kanıt gösterilmiyor.",
  "Cancel observation": "Gözlemi iptal et",
  "Cancellation requested. An already sent request can still be charged.": "İptal istendi. Gönderilmiş bir istek yine de ücretlendirilebilir.",
  "No observations on this page.": "Bu sayfada gözlem yok.",
  "Older observations": "Daha eski gözlemler",
  "Finite schedules": "Sonlu zamanlamalar",
  "Schedule": "Zamanlama",
  "; expires": "; sona erme",
  "; next slot": "; sonraki çalışma",
  "; queued": "; kuyrukta",
  "; missed": "; kaçırılan",
  ". Total estimated exposure USD": ". Toplam tahmini maliyet USD",
  "I authorize future paid requests under these unchanged bounds.": "Bu değişmemiş sınırlar altındaki gelecekteki ücretli isteklere izin veriyorum.",
  "No schedules on this page.": "Bu sayfada zamanlama yok.",
  "Older schedules": "Daha eski zamanlamalar",
  "Newest history": "En yeni geçmiş",
  "Provider task": "Sağlayıcı görevi",
  "; collected": "; alınma zamanı",
  ". Features:": ". Özellikler:",
  ". Non-organic features are labels, not organic ranks.": ". Organik olmayan özellikler etiketlerdir, organik sıralamalar değildir.",
  "Returned organic top-ten rows; exact origin matches are marked": "Dönen ilk on organik satır; tam kaynak eşleşmeleri işaretlidir",
  "Organic rank": "Organik sıra",
  "Absolute result position": "Mutlak sonuç konumu",
  "Observed URL": "Gözlenen URL",
  "Exact origin match": "Tam kaynak eşleşmesi",
  "No organic rows returned; rank is unavailable.": "Organik satır dönmedi; sıra kullanılamıyor.",
  "Private response fingerprint": "Özel yanıtın parmak izi",
  ". Raw responses are not retained.": ". Ham yanıtlar saklanmaz.",
  "has no deliverable result yet.": "için henüz gösterilebilir sonuç yok.",
  "Reviewable search competitors": "İncelenebilir arama rakipleri",
  "Inspect bounded SERP overlap evidence": "Sınırlı SERP örtüşme kanıtını incele",
  "Inspected": "İncelenen",
  "of at most100 successful observations from the last90 days.": "/ son 90 gündeki en çok 100 başarılı gözlem.",
  "Domains appear for at least two distinct tracked queries within the same dimensions. This is not market share or proof of competition. Review source observations before adding a competitor in project configuration; this screen adds none automatically.": "Alan adları aynı boyutlar içinde en az iki farklı izlenen sorguda görünür. Bu pazar payı veya rekabet kanıtı değildir. Proje yapılandırmasına rakip eklemeden önce kaynak gözlemleri inceleyin; bu ekran otomatik rakip eklemez.",
  ". Queries:": ". Sorgular:",
  ". Source observation IDs:": ". Kaynak gözlem kimlikleri:",
  "No supported overlap candidates in this bounded sample.": "Bu sınırlı örneklemde desteklenen örtüşme adayı yok.",
  "Only the first20 candidates are shown.": "Yalnızca ilk 20 aday gösterilir.",
  "Refresh current access and history": "Güncel erişimi ve geçmişi yenile",
  "SERP organic observations": "SERP organik gözlemleri",
  "with the first successful observation": "ilk başarılı gözlem",
  "Provider request attempted": "Sağlayıcı isteği denendi",
  "No recorded paid attempt": "Kayıtlı ücretli deneme yok",
  "unknown": "bilinmiyor",
  "Enabled": "Etkin",
  "Paused": "Duraklatıldı",
  "not enabled": "etkin değil",
  "Pause schedule": "Zamanlamayı duraklat",
  "Enable schedule": "Zamanlamayı etkinleştir",
  "none returned": "dönmedi",
  "Yes": "Evet",
  "No": "Hayır",
  "Older records are excluded.": "Daha eski kayıtlar kapsam dışıdır.",
  "Private data cleared while hidden. Refresh access to continue.": "Ekran gizlenirken özel veriler temizlendi. Devam etmek için erişimi yenileyin.",
  "Private SERP history unavailable. Refresh current project access.": "Özel SERP geçmişi kullanılamıyor. Güncel proje erişimini yenileyin.",
  "Observation recorded. Refresh history for completion. Unknown outcomes are never retried automatically.": "Gözlem kaydedildi. Tamamlanma için geçmişi yenileyin. Sonucu bilinmeyen işlemler otomatik tekrarlanmaz.",
  "Paused finite schedule recorded. Review its bounds and explicitly enable it below.": "Duraklatılmış sonlu zamanlama kaydedildi. Sınırlarını inceleyin ve aşağıda açıkça etkinleştirin.",
  "Collection decision unconfirmed. Refresh history; submitting the same unchanged selection keeps its request key, including after navigation.": "Toplama kararı doğrulanmadı. Geçmişi yenileyin; aynı değişmemiş seçimi göndermek, sayfadan ayrıldıktan sonra da aynı istek anahtarını korur.",
  "Observation unavailable. Refresh current source and project access.": "Gözlem kullanılamıyor. Güncel kaynak ve proje erişimini yenileyin.",
  "Control decision unconfirmed. Refresh schedule and observation status.": "Kontrol kararı doğrulanmadı. Zamanlama ve gözlem durumunu yenileyin.",
  "Bounded overlap evidence unavailable. Refresh current project access.": "Sınırlı örtüşme kanıtı kullanılamıyor. Güncel proje erişimini yenileyin."
};
