import { Component, DestroyRef, computed, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { ProviderMetric } from './provider-metric';
import { UsageEstimateLine } from './usage-forecast';

/**
 * C19.1c: DataForSEO's domain rank and spam score for the project's own hostnames and saved competitors, shown under
 * DataForSEO's names with the provider-metric badges. Never our authority score. A value the provider did not report
 * stays empty (never 0), a failed request is said to be failed, and a target that is no longer a project origin or
 * saved competitor is withheld. Definition links come only from `provider-metric.ts`, never from a response.
 */
export const METHOD = 'dataforseo-backlinks-domain-metrics-v1';
const METRICS = ['domain_rank', 'spam_score'] as const;
type Metric = typeof METRICS[number];
type Scope = 'project' | 'competitor';
type Candidate = { scope: Scope; origin: string; hostname: string | null };
type TargetRow = { scope: Scope; origin: string; hostname: string; domain_rank: number | null; spam_score: number | null; source_current: boolean };
type Evidence = { collected_at: string; rank_scale: 'one_hundred'; requests: Record<Metric, string>; targets: TargetRow[];
  stop_reason: string | null; estimated_total_usd: string; reported_cost_usd: string | null };
export type DomainMetricsJob = { id: number; project_id: number; status: string; request_key: string; created_at: string; error_category: string;
  cancel_requested: boolean; requests_attempted: number; reported_cost_usd: string | null; source_current: boolean;
  selection: { targets: { scope: Scope; origin: string }[]; max_cost_usd: string; acknowledge_paid_disclosure: true };
  evidence: Evidence | null };
type Capability = { revision: number; price_per_request_usd: string; price_per_target_usd: string; requests_per_run: number; max_targets: number; reviewed_until: string };
export type DomainMetricsPage = { project_id: number; can_manage: boolean; can_collect: boolean; capabilities: Capability | null;
  candidates: Candidate[]; jobs: DomainMetricsJob[]; next_before: number | null };

export const STATUS_LABELS: Readonly<Record<string, string>> = {
  queued: 'Queued', running: 'Running', succeeded: 'Done', partially_succeeded: 'Partly done', failed: 'Failed', cancelled: 'Cancelled',
};
export const CELL = {
  withheld: 'Withheld: no longer one of your sites or saved competitors',
  notCollected: 'Not collected in this run',
  notReported: 'Not reported by DataForSEO',
  noBacklinks: 'no backlinks detected',
} as const;
export const RULES = [
  'Two paid requests per run: DataForSEO Backlinks bulk ranks (scale 0–100) and bulk spam score, for the hostnames you select.',
  'The values are DataForSEO’s own estimates under DataForSEO’s names. They are not our authority or trust score.',
  'Domain rank 0 means DataForSEO detected no backlinks. A hostname DataForSEO did not report stays empty, never 0.',
  'Each request reserves the operator-entered request price plus the per-target price for each hostname (both pending confirmation). The reported cost is DataForSEO’s figure.',
  'Nothing repeats automatically and no request is resent.',
] as const;

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const stamp = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const usd = (value: unknown) => typeof value === 'string' && /^[0-9]{1,6}(\.[0-9]{1,6})?$/.test(value);
const scope = (value: unknown): value is Scope => value === 'project' || value === 'competitor';
const hostname = (value: unknown): value is string => typeof value === 'string' && value.length <= 253 && /^[a-z0-9.-]+$/.test(value);
const metricValue = (value: unknown, integer: boolean) => value === null
  || typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 && (!integer || Number.isInteger(value));

/** USD decimal string to integer micro-dollars (6 places), so the prefilled limit never lands below the server's estimate. */
export function micros(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
}
export function fromMicros(value: number) {
  const fraction = String(value % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return `${Math.floor(value / 1_000_000)}${fraction ? `.${fraction}` : ''}`;
}
/** The server's estimate: requests × (request price + targets × target price), never below the smallest accepted limit. */
export function estimateUsd(capability: Capability, targets: number) {
  const total = capability.requests_per_run * (micros(capability.price_per_request_usd) + targets * micros(capability.price_per_target_usd));
  return fromMicros(Math.max(total, 1));
}

export function readDomainMetricsJob(value: unknown, projectId: number, detailed: boolean): DomainMetricsJob | null {
  if (!isRecord(value)) return null;
  const job = value as unknown as DomainMetricsJob, selection = job.selection, evidence = job.evidence;
  if (!positive(job.id) || job.project_id !== projectId || typeof job.status !== 'string' || typeof job.request_key !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9_.-]{7,63}$/.test(job.request_key) || !stamp(job.created_at) || typeof job.error_category !== 'string'
    || typeof job.cancel_requested !== 'boolean' || typeof job.source_current !== 'boolean' || !Number.isSafeInteger(job.requests_attempted)
    || job.requests_attempted < 0 || job.requests_attempted > 2 || (job.reported_cost_usd !== null && !usd(job.reported_cost_usd))
    || !isRecord(selection) || selection.acknowledge_paid_disclosure !== true || !usd(selection.max_cost_usd) || !Array.isArray(selection.targets)
    || selection.targets.length < 1 || selection.targets.length > 25
    || !selection.targets.every((row) => isRecord(row) && scope(row.scope) && typeof row.origin === 'string')) return null;
  if (evidence === null) return job;
  if (!detailed || !isRecord(evidence) || !stamp(evidence.collected_at) || evidence.rank_scale !== 'one_hundred'
    || !isRecord(evidence.requests) || !METRICS.every((metric) => typeof evidence.requests[metric] === 'string')
    || !Array.isArray(evidence.targets) || evidence.targets.length !== selection.targets.length
    || (evidence.stop_reason !== null && typeof evidence.stop_reason !== 'string')) return null;
  const rows = evidence.targets.every((row, index) => isRecord(row) && row.scope === selection.targets[index].scope
    && row.origin === selection.targets[index].origin && hostname(row.hostname) && typeof row.source_current === 'boolean'
    && metricValue(row.domain_rank, true) && metricValue(row.spam_score, false)
    && (row.source_current || row.domain_rank === null && row.spam_score === null));
  return rows ? job : null;
}

export function readDomainMetricsPage(body: Record<string, unknown>, projectId: number): DomainMetricsPage | null {
  const capability = body['capabilities'], candidates = body['candidates'], jobs = body['jobs'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || typeof body['can_manage'] !== 'boolean'
    || typeof body['can_collect'] !== 'boolean' || body['live_verified'] !== false || body['automatic_repeat'] !== false
    || body['metric_meaning'] !== 'dataforseo_estimates_under_dataforseo_names_not_our_authority_score'
    || !Array.isArray(candidates) || candidates.length > 100
    || !candidates.every((row) => isRecord(row) && scope(row['scope']) && typeof row['origin'] === 'string' && (row['hostname'] === null || hostname(row['hostname'])))
    || !Array.isArray(jobs) || jobs.length > 20 || !jobs.every((job) => readDomainMetricsJob(job, projectId, false) && (job as DomainMetricsJob).evidence === null)
    || (body['next_before'] !== null && !positive(body['next_before']))) return null;
  if (capability !== null && (!isRecord(capability) || capability['provider'] !== 'dataforseo' || !positive(capability['revision'])
    || !usd(capability['price_per_request_usd']) || !usd(capability['price_per_target_usd']) || capability['price_status'] !== 'pending_confirmation'
    || capability['requests_per_run'] !== 2 || capability['max_targets'] !== 25 || !stamp(capability['reviewed_until'])
    || capability['hard_provider_cost_cap'] !== false)) return null;
  return body as unknown as DomainMetricsPage;
}

@Component({
  selector: 'app-domain-metrics', imports: [ProviderMetric, UsageEstimateLine],
  template: `
    <section class="dm" [attr.lang]="language()" aria-labelledby="dm-title">
      <h2 id="dm-title">{{ t("Domain rank and spam score") }}</h2>
      <p class="muted">{{ t("DataForSEO’s own estimates for your sites and saved competitors, under DataForSEO’s names. They are not our authority score.") }}</p>
      <div class="dm-badges">
        <app-provider-metric metric="domain_rank" [language]="language()" />
        <app-provider-metric metric="spam_score" [language]="language()" />
      </div>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading domain rank and spam score runs.") }}</p> }
      @if (error()) { <p role="alert" class="alert alert-warning">{{ t(error()) }}</p> }
      @if (message()) { <p role="status">{{ t(message()) }}</p> }

      @if (shown(); as job) {
        @if (job.evidence; as evidence) {
          <h3>{{ t("Values from run") }} #{{ job.id }} <span class="muted">· {{ when(evidence.collected_at) }}</span></h3>
          @if (job.status === 'partially_succeeded') { <p class="field-help">{{ t("This run stopped early or one request failed, so some values were not collected.") }}</p> }
          <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Domain rank and spam score')">
            <table>
              <thead><tr><th scope="col">{{ t("Hostname") }}</th><th scope="col">{{ t("Site") }}</th>
                <th scope="col">{{ t("DataForSEO domain rank (0–100)") }}</th><th scope="col">{{ t("DataForSEO spam score (0–100)") }}</th></tr></thead>
              <tbody>
                @for (row of evidence.targets; track row.hostname) {
                  <tr>
                    <th scope="row"><span lang="">{{ row.hostname }}</span></th>
                    <td>{{ t(row.scope === 'project' ? 'Your site' : 'Competitor') }}</td>
                    @for (metric of metrics; track metric) {
                      <td [class.dm-empty]="!hasValue(evidence, row, metric)">{{ cell(evidence, row, metric) }}</td>
                    }
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <p class="field-help">{{ t("Reported cost USD:") }} {{ evidence.reported_cost_usd ?? t("unknown") }} · {{ t("Estimated USD:") }} {{ evidence.estimated_total_usd }}</p>
        }
      } @else if (page() && !loading()) { <p class="empty-state">{{ t("No domain rank or spam score values yet. Missing values are unknown, not 0.") }}</p> }

      @if (page(); as data) {
        @if (data.capabilities; as capability) {
          @if (data.can_manage && data.can_collect) {
            <form class="dm-form" (submit)="submit($event)" (change)="draftRun($event)">
              <fieldset [disabled]="busy() || loading()"><legend>{{ t("Request DataForSEO values") }}</legend>
                <p class="field-help">{{ t("Choose 1 to 25 hostnames. Each hostname is sent to DataForSEO once.") }}</p>
                <ul class="dm-choices">
                  @for (row of data.candidates; track row.scope + ':' + row.origin; let i = $index) {
                    <li><label><input type="checkbox" [checked]="isChosen(row)" [disabled]="!selectable(row)" (change)="toggle(row, $any($event.target).checked)" />
                      <span lang="">{{ row.hostname ?? row.origin }}</span> · {{ t(row.scope === 'project' ? 'Your site' : 'Competitor') }}
                      @if (row.hostname === null) { <span class="muted">· {{ t("not supported (www, IP address or port)") }}</span> }</label></li>
                  } @empty { <li>{{ t("No project hostname or saved competitor to choose.") }}</li> }
                </ul>
                <label for="dm-cost">{{ t("Cost limit, USD (estimate, pending confirmation)") }}</label>
                <input id="dm-cost" name="cost" inputmode="decimal" maxlength="11" required pattern="(0|[1-9][0-9]{0,3})(\\.[0-9]{1,6})?" [value]="estimate()" aria-describedby="dm-cost-help" />
                <p class="field-help" id="dm-cost-help">{{ t("Prefilled with 2 requests × (request price + hostnames × per-target price):") }} {{ capability.price_per_request_usd }} + {{ chosen().length }} × {{ capability.price_per_target_usd }}. {{ t("Estimates are not a provider-enforced cap. Review expires:") }} {{ when(capability.reviewed_until) }}</p>
                <label class="dm-check"><input name="acknowledge" type="checkbox" required />
                  <span>{{ t("I am authorized to send these hostnames to DataForSEO and accept the estimated paid cost.") }}</span></label>
                <div id="dm-usage-check">
                  <app-usage-estimate [organizationId]="organizationId()" [projectId]="projectId()" [language]="language()"
                    handler="collect_domain_metrics" [jobInput]="runEstimateInput()" />
                </div>
                <button type="submit" aria-describedby="dm-usage-check" [disabled]="!chosen().length">{{ t("Request domain rank and spam score") }}</button>
              </fieldset>
            </form>
          } @else { <p class="field-help">{{ t("New paid runs need manager access and an active organization allowance. Stored values stay readable.") }}</p> }
        } @else { <p class="field-help">{{ t("Domain rank and spam score runs are off until an operator enters and reviews the DataForSEO prices. Stored values stay readable.") }}</p> }

        <h3>{{ t("Runs") }}</h3>
        <ul class="record-list dm-jobs">
          @for (job of data.jobs; track job.id) {
            <li>
              <strong>{{ t("Run") }} #{{ job.id }}</strong> <span class="badge">{{ t(statusLabel(job.status)) }}</span>
              <span class="muted">· {{ when(job.created_at) }} · {{ job.selection.targets.length }} {{ t("hostnames") }} · {{ t("Reported cost USD:") }} {{ job.reported_cost_usd ?? t("unknown") }}</span>
              @if (job.error_category) { <span class="muted" lang="en">· {{ job.error_category }}</span> }
              @if (readable(job)) { <button type="button" class="button-secondary" [attr.aria-pressed]="shown()?.id === job.id" [disabled]="busy()" (click)="inspect(job.id)">{{ t("Show values") }}</button> }
              @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
                <button type="button" class="button-secondary" [disabled]="busy()" (click)="cancel(job.id)">{{ t("Cancel run") }}</button>
                @if (job.cancel_requested) { <span class="muted">{{ t("Cancellation requested. A request already sent can still be charged.") }}</span> }
              }
            </li>
          } @empty { <li>{{ t("No runs yet.") }}</li> }
        </ul>
      }
      @for (key of pending(); track key) {
        <p>{{ t("Unconfirmed request:") }} <span lang="">{{ key }}</span>
          <button type="button" class="button-secondary" [disabled]="busy() || loading()" (click)="load(key)">{{ t("Look it up without another paid call") }}</button></p>
      }
      <details class="dm-method">
        <summary>{{ t("How these values are collected") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .dm { display: grid; gap: var(--space-3); overflow-wrap: anywhere; }
    .dm h2, .dm h3, .dm p { margin: 0; }
    .dm-badges { display: grid; gap: var(--space-2); padding: var(--space-3) var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    table { width: 100%; }
    th[scope="row"] { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td.dm-empty { color: var(--color-text-muted); font-style: italic; }
    .dm-form fieldset { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .dm-form input:not([type=checkbox]) { width: min(100%, 16rem); }
    .dm-choices { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; max-height: 18rem; overflow-y: auto; }
    .dm-choices label, .dm-check { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: flex-start; }
    .dm-form button { justify-self: start; }
    .dm-jobs > li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
  `,
})
export class DomainMetrics {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly metrics = METRICS;
  readonly rules = RULES;
  readonly method = METHOD;
  readonly page = signal<DomainMetricsPage | null>(null);
  readonly shown = signal<DomainMetricsJob | null>(null);
  readonly chosen = signal<string[]>([]);
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  readonly estimate = computed(() => {
    const capability = this.page()?.capabilities;
    return capability ? estimateUsd(capability, this.chosen().length) : '';
  });
  /** C22.1g: the exact `collect_domain_metrics` input the usage check sends (the launch's `run`); `null` while the launch would refuse. */
  readonly runEstimateInput = signal<Record<string, unknown> | null>(null);
  private request = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    effect(() => {
      this.organizationId(); this.projectId();
      untracked(() => void this.load());
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(domainMetricsTurkish, text) : text; }
  statusLabel(status: string) { return STATUS_LABELS[status] ?? 'Failed'; }
  readable(job: DomainMetricsJob) { return job.status === 'succeeded' || job.status === 'partially_succeeded'; }
  private key(row: Candidate) { return `${row.scope}:${row.origin}`; }
  isChosen(row: Candidate) { return this.chosen().includes(this.key(row)); }
  /** A hostname is sent once: a second origin with the same hostname cannot be chosen while the first one is. */
  selectable(row: Candidate) {
    if (row.hostname === null) return false;
    if (this.isChosen(row)) return true;
    const taken = new Set((this.page()?.candidates ?? []).filter((item) => this.isChosen(item)).map((item) => item.hostname));
    return !taken.has(row.hostname) && this.chosen().length < 25;
  }
  toggle(row: Candidate, checked: boolean) {
    const key = this.key(row);
    this.chosen.update((keys) => checked ? (keys.includes(key) || !this.selectable(row) ? keys : [...keys, key]) : keys.filter((item) => item !== key));
  }
  hasValue(evidence: Evidence, row: TargetRow, metric: Metric) { return row.source_current && evidence.requests[metric] === 'collected' && row[metric] !== null; }
  /** Four states, never confused: a value, not reported, not collected, withheld. */
  cell(evidence: Evidence, row: TargetRow, metric: Metric) {
    if (!row.source_current) return this.t(CELL.withheld);
    if (evidence.requests[metric] !== 'collected') return this.t(CELL.notCollected);
    const value = row[metric];
    if (value === null) return this.t(CELL.notReported);
    return metric === 'domain_rank' && value === 0 ? `0 (${this.t(CELL.noBacklinks)})` : String(value);
  }
  when(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value
      : new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
  private prefix() { return `${this.organizationId()}:${this.projectId()}:`; }
  pending() { return [...this.api.domainMetricsPendingRequests].filter(([scope]) => scope.startsWith(this.prefix())).map(([, key]) => key); }

  async load(key?: string) {
    const request = ++this.request, organization = this.organizationId(), project = this.projectId();
    this.page.set(null); this.shown.set(null); this.chosen.set([]); this.runEstimateInput.set(null); this.error.set(''); this.message.set(''); this.busy.set(false);
    if (!positive(organization) || !positive(project)) return;
    this.loading.set(true);
    try {
      const response = await this.api.domainMetrics(organization, project, 0, undefined, key ? { request_key: key } : {});
      if (request !== this.request) return;
      const data = response.status === 200 ? readDomainMetricsPage(response.body, project) : null;
      if (!data) { this.error.set(response.status === 403 ? 'You no longer have access to this project.' : 'Domain rank and spam score runs are unavailable right now. Try again later.'); return; }
      this.page.set(data);
      if (key) {
        for (const [scope, value] of this.api.domainMetricsPendingRequests) if (scope.startsWith(this.prefix()) && value === key && data.jobs.length) this.api.domainMetricsPendingRequests.delete(scope);
        this.message.set(data.jobs.length ? 'Original request found.' : 'No recorded request found. Keep the key and resubmit only the unchanged selection.');
      }
      const latest = data.jobs.find((job) => this.readable(job));
      if (latest) await this.show(latest.id, request, true);
    } catch {
      if (request === this.request) this.error.set('Domain rank and spam score runs are unavailable right now. Try again later.');
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  /** Shows a run only with values; a run whose every target was removed has none (the server withholds them). */
  private async show(id: number, request: number, automatic = false) {
    const response = await this.api.domainMetrics(this.organizationId(), this.projectId(), id);
    if (request !== this.request) return;
    const job = response.status === 200 && response.body['project_id'] === this.projectId() && response.body['method'] === METHOD
      ? readDomainMetricsJob(response.body['job'], this.projectId(), true) : null;
    if (job && job.id === id && job.evidence) this.shown.set(job);
    else {
      this.shown.set(null);
      if (!automatic || !job) this.error.set('These values can no longer be shown, for example because a target or your access changed.');
    }
  }

  async inspect(id: number) {
    if (this.busy() || this.loading()) return;
    const request = this.request; this.busy.set(true); this.error.set('');
    try { await this.show(id, request); }
    catch { if (request === this.request) this.error.set('These values can no longer be shown, for example because a target or your access changed.'); }
    finally { if (request === this.request) this.busy.set(false); }
  }

  /** The decision the submit sends (without `request_key`); `null` while the page cannot collect or nothing is chosen. */
  private decision(form: HTMLFormElement) {
    const data = this.page(), capability = data?.capabilities;
    if (!data?.can_manage || !data.can_collect || !capability) return null;
    const targets = data.candidates.filter((row) => this.isChosen(row) && row.hostname !== null).map((row) => ({ scope: row.scope, origin: row.origin }));
    if (!targets.length || targets.length > 25) return null;
    const fields = new FormData(form);
    const run = { targets, max_cost_usd: String(fields.get('cost') ?? ''), acknowledge_paid_disclosure: fields.get('acknowledge') === 'on' };
    return { run, revision: capability.revision };
  }
  /** Form-level `change`: the usage check follows the run once the form is valid and the paid disclosure is ticked
   *  (after the next render, so a new hostname count has rewritten the prefilled cost; never while the fieldset is disabled). */
  draftRun(event: Event) {
    const form = event.currentTarget as HTMLFormElement, request = this.request;
    setTimeout(() => {
      if (request !== this.request || this.busy() || this.loading()) return;
      const decision = form.isConnected && form.checkValidity() ? this.decision(form) : null;
      this.runEstimateInput.set(decision?.run.acknowledge_paid_disclosure ? decision.run : null);
    });
  }

  async submit(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, data = this.page();
    if (this.busy() || this.loading() || !data?.can_manage || !data.can_collect || !data.capabilities || !form.reportValidity()) return;
    const decision = this.decision(form), request = this.request;
    if (!decision) return;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(decision)));
      if (request !== this.request) return;
      const scope = this.prefix() + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.domainMetricsPendingRequests.get(scope);
      if (!key) {
        if (this.pending().length >= 20) throw new Error();
        key = crypto.randomUUID(); this.api.domainMetricsPendingRequests.set(scope, key);
      }
      const response = await this.api.domainMetrics(this.organizationId(), this.projectId(), 0, { command: 'run', request_key: key, ...decision });
      if (request !== this.request) return;
      const job = readDomainMetricsJob(response.body['job'], this.projectId(), false);
      if (response.status !== 202 || response.body['method'] !== METHOD || !job || job.request_key !== key) throw new Error();
      this.api.domainMetricsPendingRequests.delete(scope);
      await this.load();
      if (this.request === request + 1) this.message.set('Run recorded. Refresh later for the values; no paid request is resent automatically.');
    } catch {
      if (request === this.request) this.error.set('Request unconfirmed. Look up its key before changing or resubmitting it.');
    } finally {
      if (request === this.request) this.busy.set(false);
    }
  }

  async cancel(id: number) {
    if (this.busy() || this.loading() || !this.page()?.can_manage) return;
    const request = this.request; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.domainMetrics(this.organizationId(), this.projectId(), id, { command: 'cancel' });
      if (request !== this.request) return;
      const job = readDomainMetricsJob(response.body['job'], this.projectId(), false);
      if (response.status !== 200 || !job || job.id !== id) throw new Error();
      await this.load();
    } catch {
      if (request === this.request) this.error.set('Cancellation unconfirmed. Refresh the runs before another decision.');
    } finally {
      if (request === this.request) this.busy.set(false);
    }
  }
}

export const domainMetricsTurkish: Readonly<Record<string, string>> = {
  'Domain rank and spam score': 'Alan adı sırası ve spam puanı',
  'DataForSEO’s own estimates for your sites and saved competitors, under DataForSEO’s names. They are not our authority score.':
    'Sitelerinize ve kayıtlı rakiplerinize ait, DataForSEO’nun kendi adlarıyla gösterilen tahminleri. Bunlar bizim otorite puanımız değildir.',
  'Loading domain rank and spam score runs.': 'Alan adı sırası ve spam puanı çalıştırmaları yükleniyor.',
  'Values from run': 'Çalıştırmadaki değerler',
  'This run stopped early or one request failed, so some values were not collected.': 'Bu çalıştırma erken durdu veya isteklerden biri başarısız oldu; bu nedenle bazı değerler alınmadı.',
  'Hostname': 'Ana makine adı', 'Site': 'Site', 'Your site': 'Siteniz', 'Competitor': 'Rakip',
  'DataForSEO domain rank (0–100)': 'DataForSEO alan adı sırası (0–100)',
  'DataForSEO spam score (0–100)': 'DataForSEO spam puanı (0–100)',
  'Reported cost USD:': 'Bildirilen maliyet USD:', 'Estimated USD:': 'Tahmini USD:', 'unknown': 'bilinmiyor',
  'No domain rank or spam score values yet. Missing values are unknown, not 0.': 'Henüz alan adı sırası veya spam puanı değeri yok. Eksik değerler bilinmiyor demektir, 0 değildir.',
  'Request DataForSEO values': 'DataForSEO değerlerini iste',
  'Choose 1 to 25 hostnames. Each hostname is sent to DataForSEO once.': '1 ile 25 arasında ana makine adı seçin. Her ana makine adı DataForSEO’ya bir kez gönderilir.',
  'not supported (www, IP address or port)': 'desteklenmiyor (www, IP adresi veya bağlantı noktası)',
  'No project hostname or saved competitor to choose.': 'Seçilecek proje ana makine adı veya kayıtlı rakip yok.',
  'Cost limit, USD (estimate, pending confirmation)': 'Maliyet sınırı, USD (tahmin, onay bekliyor)',
  'Prefilled with 2 requests × (request price + hostnames × per-target price):': '2 istek × (istek fiyatı + ana makine adı sayısı × hedef başına fiyat) ile önceden dolduruldu:',
  'Estimates are not a provider-enforced cap. Review expires:': 'Tahminler sağlayıcının uyguladığı bir üst sınır değildir. İncelemenin geçerlilik sonu:',
  'I am authorized to send these hostnames to DataForSEO and accept the estimated paid cost.': 'Bu ana makine adlarını DataForSEO’ya göndermeye yetkiliyim ve tahmini ücreti kabul ediyorum.',
  'Request domain rank and spam score': 'Alan adı sırası ve spam puanı iste',
  'New paid runs need manager access and an active organization allowance. Stored values stay readable.': 'Yeni ücretli çalıştırmalar yönetici erişimi ve etkin kuruluş kullanım hakkı gerektirir. Kayıtlı değerler okunabilir kalır.',
  'Domain rank and spam score runs are off until an operator enters and reviews the DataForSEO prices. Stored values stay readable.': 'Bir operatör DataForSEO fiyatlarını girip inceleyene kadar alan adı sırası ve spam puanı çalıştırmaları kapalıdır. Kayıtlı değerler okunabilir kalır.',
  'Runs': 'Çalıştırmalar', 'Run': 'Çalıştırma', 'hostnames': 'ana makine adı', 'Show values': 'Değerleri göster', 'Cancel run': 'Çalıştırmayı iptal et',
  'Cancellation requested. A request already sent can still be charged.': 'İptal istendi. Önceden gönderilmiş bir istek yine de ücretlendirilebilir.',
  'No runs yet.': 'Henüz çalıştırma yok.',
  'Unconfirmed request:': 'Doğrulanmamış istek:', 'Look it up without another paid call': 'Başka ücretli çağrı yapmadan ara',
  'How these values are collected': 'Bu değerler nasıl alınır', 'Method': 'Yöntem',
  'You no longer have access to this project.': 'Bu projeye artık erişiminiz yok.',
  'Domain rank and spam score runs are unavailable right now. Try again later.': 'Alan adı sırası ve spam puanı çalıştırmaları şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
  'Original request found.': 'İlk istek bulundu.',
  'No recorded request found. Keep the key and resubmit only the unchanged selection.': 'Kayıtlı istek bulunamadı. Anahtarı saklayın ve yalnızca değişmemiş seçimi yeniden gönderin.',
  'These values can no longer be shown, for example because a target or your access changed.': 'Bu değerler artık gösterilemiyor; örneğin bir hedef veya erişiminiz değişmiş olabilir.',
  'Run recorded. Refresh later for the values; no paid request is resent automatically.': 'Çalıştırma kaydedildi. Değerler için daha sonra yenileyin; ücretli istek otomatik olarak yeniden gönderilmez.',
  'Request unconfirmed. Look up its key before changing or resubmitting it.': 'İstek doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce anahtarını arayın.',
  'Cancellation unconfirmed. Refresh the runs before another decision.': 'İptal doğrulanmadı. Yeni karar vermeden önce çalıştırmaları yenileyin.',
  [STATUS_LABELS['queued']]: 'Sırada', [STATUS_LABELS['running']]: 'Çalışıyor', [STATUS_LABELS['succeeded']]: 'Tamamlandı',
  [STATUS_LABELS['partially_succeeded']]: 'Kısmen tamamlandı', [STATUS_LABELS['failed']]: 'Başarısız', [STATUS_LABELS['cancelled']]: 'İptal edildi',
  [CELL.withheld]: 'Gösterilmiyor: artık sitelerinizden veya kayıtlı rakiplerinizden biri değil',
  [CELL.notCollected]: 'Bu çalıştırmada alınmadı',
  [CELL.notReported]: 'DataForSEO bildirmedi',
  [CELL.noBacklinks]: 'geri bağlantı bulunmadı',
  [RULES[0]]: 'Her çalıştırmada iki ücretli istek: seçtiğiniz ana makine adları için DataForSEO Backlinks toplu sıra (0–100 ölçeği) ve toplu spam puanı.',
  [RULES[1]]: 'Değerler, DataForSEO’nun kendi adlarıyla gösterilen kendi tahminleridir. Bizim otorite veya güven puanımız değildir.',
  [RULES[2]]: 'Alan adı sırasının 0 olması DataForSEO’nun geri bağlantı bulmadığı anlamına gelir. DataForSEO’nun bildirmediği bir ana makine adı boş kalır, asla 0 olmaz.',
  [RULES[3]]: 'Her istek, operatörün girdiği istek fiyatını ve her ana makine adı için hedef başına fiyatı ayırır (ikisi de onay bekliyor). Bildirilen maliyet DataForSEO’nun rakamıdır.',
  [RULES[4]]: 'Hiçbir şey otomatik olarak tekrarlanmaz ve hiçbir istek yeniden gönderilmez.',
};
