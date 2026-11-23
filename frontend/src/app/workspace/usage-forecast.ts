import { reviewedText } from '../translation-review';
import { Component, DestroyRef, computed, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';

/** C22.1b: readers and views for `usage-forecast-v1` (C22.1a). Units only: USD stays in the campaign and AI previews. */
export const USAGE_METHOD = 'usage-forecast-v1';
export type RunOut = { reason: string | null; runs_out_at: string | null; daily_burn: string | null; projected_units_at_window_end?: number };
export type OpenWindow = { scope: string; kind: string; available: true; starts_at: string; ends_at: string; unit_limit: number;
  used_units: number; remaining_units: number; lookback_started_at: string; units_in_lookback: number; forecast: RunOut };
export type ClosedWindow = { scope: string; available: false; reason: string };
export type QuotaForecast = { method: string; as_of: string; lookback_days: number; windows: (OpenWindow | ClosedWindow)[];
  by_provider: { provider: string; units_in_lookback: number }[]; rules: string[] };
export type SlotFacts = { slots_in_window?: number; slots_after_window?: number; units_in_window?: number; runs_out_at?: string | null };
export type EstimateScope = SlotFacts & { scope: string; unit_limit: number; used_units: number; remaining_units: number;
  active_jobs: number; active_job_limit: number; fits_units: boolean; fits_active_jobs: boolean };
export type EstimateCommercial = (SlotFacts & { available: true; kind: string; starts_at: string; ends_at: string; unit_limit: number;
  used_units: number; remaining_units: number; fits: boolean }) | { available: false; reason: string };
export type Repeat = { interval_minutes: number; occurrences: number };
export type UsageEstimate = { method: string; as_of: string; handler: string; provider: string; units: number; fits: boolean;
  blocked_by: string[]; commercial: EstimateCommercial; internal_month: { starts_on: string; ends_at: string; scopes: EstimateScope[] };
  rules: string[]; repeat?: Repeat & { first_at: string; last_at: string; units_per_run: number; total_units: number; runs_out_at: string | null } };

/** C22.1n: the `sync_yandex_webmaster`/`sync_bing_webmaster` job input, or `null` where their shared `validate_input` refuses it
 *  (real ISO days, 0 ≤ end − start < 31). The local history bound and "before today" use the server's date and stay launch-only. */
export function syncWindowInput(grantId: number, start: unknown, end: unknown) {
  const day = (value: unknown) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const time = Date.parse(`${value}T00:00:00Z`);
    return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value ? null : time;
  };
  const from = day(start), to = day(end), span = from === null || to === null ? -1 : (to - from) / 86_400_000;
  return Number.isSafeInteger(grantId) && grantId > 0 && span >= 0 && span < 31
    ? { grant_id: grantId, date_start: start as string, date_end: end as string } : null;
}

/** C22.1o: the AI `max_cost_usd` check every AI job validator shares (`ai_text._max_cost`): 1–3 digits, up to 6 decimals,
 *  0 < USD ≤ 100. A number input keeps `1e1` or `.5`, which the server refuses. */
export function aiCostCeiling(value: unknown) {
  return typeof value === 'string' && /^\d{1,3}(\.\d{1,6})?$/.test(value) && Number(value) > 0 && Number(value) <= 100;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isBurn = (value: unknown): value is string => typeof value === 'string' && /^\d{1,12}\.\d{2}$/.test(value);
const isRules = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isProvider = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);

/** Each known reason has a fixed shape: `exhausted` keeps a date (now), only `less_than_one_day_of_history` has no burn. */
function isRunOut(value: unknown): value is RunOut {
  if (!isRecord(value)) return false;
  const { reason, runs_out_at: date, daily_burn: burn } = value;
  switch (reason) {
    case null: case 'exhausted': return isTime(date) && isBurn(burn);
    case 'lasts_through_window': return date === null && isBurn(burn) && isCount(value['projected_units_at_window_end']);
    case 'no_recent_usage': return date === null && isBurn(burn);
    case 'less_than_one_day_of_history': return date === null && burn === null;
    default: return isText(reason) && (date === null || isTime(date)) && (burn === null || isBurn(burn));
  }
}

function isWindow(value: unknown): value is OpenWindow | ClosedWindow {
  if (!isRecord(value) || !isText(value['scope'])) return false;
  if (value['available'] === false) return value['scope'] === 'commercial' && isText(value['reason']);
  return value['available'] === true && isText(value['kind']) && isTime(value['starts_at']) && isTime(value['ends_at'])
    && isTime(value['lookback_started_at']) && ['unit_limit', 'used_units', 'remaining_units', 'units_in_lookback'].every((key) => isCount(value[key]))
    && (value['remaining_units'] as number) <= (value['unit_limit'] as number) && isRunOut(value['forecast']);
}

/** The forecast for this project; a malformed body is rejected whole. Unknown reasons and extra keys are tolerated. */
export function readQuotaForecast(body: Record<string, unknown>, project: number): QuotaForecast | null {
  const value = body['forecast'];
  if (body['project_id'] !== project || !isRecord(value) || value['method'] !== USAGE_METHOD || !isTime(value['as_of'])
    || !isCount(value['lookback_days']) || !Array.isArray(value['windows']) || !value['windows'].every(isWindow)
    || new Set(value['windows'].map((row) => row.scope)).size !== value['windows'].length || !Array.isArray(value['by_provider'])
    || !value['by_provider'].every((row) => isRecord(row) && isProvider(row['provider']) && isCount(row['units_in_lookback']))
    || !isRules(value['rules'])) return null;
  return value as unknown as QuotaForecast;
}

function hasSlots(value: Record<string, unknown>, repeat: boolean) {
  if (!repeat) return true;
  return ['slots_in_window', 'slots_after_window', 'units_in_window'].every((key) => isCount(value[key]))
    && (value['runs_out_at'] === null || isTime(value['runs_out_at']));
}

function isScope(value: unknown, repeat: boolean): value is EstimateScope {
  return isRecord(value) && isText(value['scope'])
    && ['unit_limit', 'used_units', 'remaining_units', 'active_jobs', 'active_job_limit'].every((key) => isCount(value[key]))
    && typeof value['fits_units'] === 'boolean' && typeof value['fits_active_jobs'] === 'boolean' && hasSlots(value, repeat);
}

function isCommercial(value: unknown, repeat: boolean): value is EstimateCommercial {
  if (!isRecord(value)) return false;
  if (value['available'] === false) return isText(value['reason']);
  return value['available'] === true && isText(value['kind']) && isTime(value['starts_at']) && isTime(value['ends_at'])
    && ['unit_limit', 'used_units', 'remaining_units'].every((key) => isCount(value[key])) && typeof value['fits'] === 'boolean'
    && hasSlots(value, repeat);
}

/** The estimate for exactly this project, handler and repeat; `fits` must agree with `blocked_by`. */
export function readUsageEstimate(body: Record<string, unknown>, project: number, handler: string, repeat: Repeat | null): UsageEstimate | null {
  const value = body['estimate'];
  if (body['project_id'] !== project || !isRecord(value) || value['method'] !== USAGE_METHOD || value['handler'] !== handler
    || !isTime(value['as_of']) || !isProvider(value['provider']) || !isCount(value['units']) || typeof value['fits'] !== 'boolean'
    || !Array.isArray(value['blocked_by']) || !value['blocked_by'].every(isText) || value['fits'] !== !value['blocked_by'].length
    || !isCommercial(value['commercial'], repeat !== null) || !isRules(value['rules'])) return null;
  const month = value['internal_month'];
  if (!isRecord(month) || !isTime(month['ends_at']) || typeof month['starts_on'] !== 'string' || !Array.isArray(month['scopes'])
    || !month['scopes'].every((row) => isScope(row, repeat !== null))) return null;
  const series = value['repeat'];
  if (repeat === null ? series !== undefined : !isRecord(series) || series['interval_minutes'] !== repeat.interval_minutes
    || series['occurrences'] !== repeat.occurrences || !isTime(series['first_at']) || !isTime(series['last_at'])
    || series['units_per_run'] !== value['units'] || !isCount(series['total_units'])
    || (series['runs_out_at'] !== null && !isTime(series['runs_out_at']))) return null;
  return value as unknown as UsageEstimate;
}

export const WINDOW_LABELS: Record<string, string> = {
  trial: 'Trial allowance', paid: 'Paid plan allowance', commercial: 'Organization allowance',
  internal_organization: 'Organization monthly ceiling', internal_project: 'Project monthly ceiling',
};
export const SCOPE_LABELS: Record<string, string> = {
  organization: 'Organization monthly ceiling', project: 'Project monthly ceiling', provider: 'Source monthly ceiling',
};
export const CLOSED_REASONS: Record<string, string> = {
  trial_unavailable: 'No active trial or verified subscription, so new usage-based work cannot start.',
  paid_unavailable: 'The subscription is not active right now, so new usage-based work cannot start.',
  billing_review_hold: 'Billing is on review hold, so new usage-based work cannot start.',
};
export const BLOCKED_LABELS: Record<string, string> = {
  commercial: 'the organization allowance', internal_organization: 'the organization monthly ceiling or active-job limit',
  internal_project: 'this project’s monthly ceiling or active-job limit', internal_provider: 'this source’s monthly ceiling or active-job limit',
};

/** Shared text helpers: one Turkish dictionary for both views. */
abstract class UsageText {
  abstract readonly language: () => 'en' | 'tr';
  t(text: string) { return this.language() === 'tr' ? reviewedText(usageForecastTurkish, text) : text; }
  /** API rules are English sentences: a known one is translated, an unknown one stays English (`lang="en"`). */
  ruleLang(rule: string) { return this.language() === 'tr' && !usageForecastTurkish[rule] ? 'en' : null; }
  fill(text: string, values: Record<string, number | string>) {
    return Object.entries(values).reduce((result, [key, value]) =>
      result.replace(`{${key}}`, typeof value === 'number' ? this.count(value) : value), this.t(text));
  }
  protected locale() { return this.language() === 'tr' ? 'tr-TR' : 'en-GB'; }
  count(value: number) { return new Intl.NumberFormat(this.locale()).format(value); }
  dec(value: string) { return new Intl.NumberFormat(this.locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value)); }
  when(value: string) {
    return `${new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(value))} UTC`;
  }
}

@Component({
  selector: 'app-usage-forecast',
  template: `
    <section class="uf" aria-labelledby="uf-title">
      <h2 id="uf-title">{{ t("Usage allowance forecast") }}</h2>
      <p class="muted">{{ t("Internal usage units across this organization’s jobs and when each allowance would run out at the recent rate. These are usage units, not the campaign’s USD budget; nothing is reserved to show this.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the usage forecast.") }}</p> }
      @if (message()) { <p class="uf-note">{{ t(message()) }}</p> }
      @if (forecast(); as f) {
        <ul class="metric-grid uf-tiles" [attr.aria-label]="t('Usage allowance forecast')">
          @for (row of f.windows; track row.scope) {
            <li class="metric-tile">
              @if (row.available) {
                <span class="metric-label">{{ t(windowLabel(row)) }}</span>
                <span class="metric-value">{{ fill("{remaining} of {limit} left", { remaining: row.remaining_units, limit: row.unit_limit }) }}</span>
                <span class="metric-hint">{{ runOut(row) }}</span>
                <span class="metric-hint">{{ fill("{used} used in this window, which ends {end}.", { used: row.used_units, end: when(row.ends_at) }) }}</span>
              } @else {
                <span class="metric-label">{{ t("Organization allowance") }}</span>
                <span class="metric-value">{{ t("Not active") }}</span>
                <span class="metric-hint">{{ t(closedReason(row.reason)) }}</span>
              }
            </li>
          }
        </ul>
        @if (f.by_provider.length) {
          <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Units this project used per source')">
            <table class="uf-table">
              <caption>{{ fill("Units this project used per source in the last {days} days of this month", { days: f.lookback_days }) }}</caption>
              <thead><tr><th scope="col">{{ t("Source") }}</th><th scope="col">{{ t("Units") }}</th></tr></thead>
              <tbody>@for (row of f.by_provider; track row.provider) {
                <tr><th scope="row"><code lang="en">{{ row.provider }}</code></th><td>{{ count(row.units_in_lookback) }}</td></tr>
              }</tbody>
            </table>
          </div>
        } @else { <p class="muted">{{ fill("This project used no units in the last {days} days of this month.", { days: f.lookback_days }) }}</p> }
        <p class="muted uf-asof">{{ fill("As of {time}. A projection from recent use, not a limit or a guarantee.", { time: when(f.as_of) }) }}</p>
        <details class="uf-method">
          <summary>{{ t("How the forecast is calculated") }}</summary>
          <ul>@for (rule of f.rules; track rule) { <li [attr.lang]="ruleLang(rule)">{{ t(rule) }}</li> }</ul>
        </details>
      }
    </section>`,
  styles: `
    .uf { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .uf > * { margin: 0; }
    .uf .metric-grid { margin: 0; } .uf-note { color: var(--color-text-muted); }
    .uf-table { min-width: 18rem; }
    .uf-method ul { display: grid; gap: var(--space-1); padding-inline-start: var(--space-4); }
  `,
})
export class UsageForecast extends UsageText {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly loading = signal(false);
  readonly message = signal('');
  readonly forecast = signal<QuotaForecast | null>(null);
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    super();
    effect(() => { this.organizationId(); this.projectId(); untracked(() => void this.load()); });
  }

  async load() {
    const generation = ++this.generation, project = this.projectId();
    this.message.set(''); this.forecast.set(null); this.loading.set(true);
    try {
      const result = await this.api.projectUsageForecast(this.organizationId(), project);
      if (generation !== this.generation || this.destroy.destroyed) return;
      if (result.status === 403) { this.message.set('The usage forecast is shown to owners and admins because it covers the whole organization.'); return; }
      const data = result.status === 200 ? readQuotaForecast(result.body, project) : null;
      if (!data) throw new Error();
      this.forecast.set(data);
    } catch {
      if (generation === this.generation) this.message.set('The usage forecast is unavailable right now. Launches still check the allowance.');
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  windowLabel(row: OpenWindow) { return WINDOW_LABELS[row.scope === 'commercial' ? row.kind : row.scope] ?? WINDOW_LABELS[row.scope] ?? 'Usage window'; }
  closedReason(code: string) { return CLOSED_REASONS[code] ?? 'The organization allowance is not active right now.'; }
  runOut(row: OpenWindow) {
    const f = row.forecast;
    // The API checks recent use before remaining units, so an empty window with no recent use still says it is empty.
    if (row.remaining_units === 0) return this.t('No units are left in this window.');
    switch (f.reason) {
      case null: return this.fill('At about {burn} units a day, this runs out around {date}.', { burn: this.dec(f.daily_burn!), date: this.when(f.runs_out_at!) });
      case 'exhausted': return this.t('No units are left in this window.');
      case 'lasts_through_window': return this.fill('At about {burn} units a day, this lasts until the window ends (about {more} more units by then).',
        { burn: this.dec(f.daily_burn!), more: Math.max(0, (f.projected_units_at_window_end ?? 0) - row.units_in_lookback) });
      case 'no_recent_usage': return this.t('No recent use, so there is no run-out date.');
      case 'less_than_one_day_of_history': return this.t('Less than one day of use in this window, so there is no run-out date yet.');
      default: return this.t('No run-out date for a reason this page does not describe yet.');
    }
  }
}

@Component({
  selector: 'app-usage-estimate',
  template: `
    <div class="ue">
      <div class="ue-status" role="status">
        @if (loading()) { <p class="is-loading">{{ t("Checking the usage this would reserve.") }}</p> }
        @else if (refused()) { <p class="ue-quiet">{{ t("This source, day or report would be refused as entered, so there is no usage to show. Check them before syncing.") }}</p> }
        @else if (failed()) { <p class="ue-quiet">{{ t("The usage check is unavailable right now; the launch still checks the allowance.") }}</p> }
        @else if (estimate(); as e) {
          <p [class.ue-fit]="e.fits" [class.ue-block]="!e.fits">
            @if (e.fits && !e.units) { {{ t("This run reserves no usage units.") }} }
            @else if (e.fits && e.units === 1) { {{ t("This run would reserve 1 usage unit and fits the current allowance and ceilings.") }} }
            @else if (e.fits) { {{ fill("This run would reserve {units} usage units and fits the current allowance and ceilings.", { units: e.units }) }} }
            @else if (e.units === 1) { {{ fill("This run would reserve 1 usage unit, which does not fit right now: {blocked}. The launch would be refused until there is room.", { blocked: blockedText(e.blocked_by) }) }} }
            @else { {{ fill("This run would reserve {units} usage units, which does not fit right now: {blocked}. The launch would be refused until there is room.", { units: e.units, blocked: blockedText(e.blocked_by) }) }} }
          </p>
          @if (e.repeat; as r) {
            @if (r.occurrences > 1 || r.runs_out_at) {
              <p>@if (r.occurrences > 1) { {{ fill("{occurrences} runs would reserve {total} units in all.", { occurrences: r.occurrences, total: r.total_units }) }} }
                @if (r.runs_out_at) { {{ fill("The first run that would not fit is due {date}.", { date: when(r.runs_out_at) }) }} }</p>
            }
          }
        }
      </div>
      @if (!loading() && !failed() && estimate(); as e) {
        @if (connectionId() !== null) { <p class="ue-quiet">{{ t("This checks usage units only: the sync can still be refused, for example while Google access is not set up or the source is waiting for its retry time.") }}</p> }
        <details class="ue-detail">
          <summary>{{ t("Usage check details") }}</summary>
          <ul>
            <li>@if (e.commercial.available) {
                {{ t(windowLabel(e.commercial.kind)) }}: {{ fill("{remaining} of {limit} left, until {end}", { remaining: e.commercial.remaining_units, limit: e.commercial.unit_limit, end: when(e.commercial.ends_at) }) }}
              } @else { {{ t("Organization allowance") }}: {{ t(closedReason(e.commercial.reason)) }} }</li>
            @for (row of e.internal_month.scopes; track row.scope) {
              <li>{{ t(scopeLabel(row.scope)) }}: {{ fill("{remaining} of {limit} left this month; {active} of {slots} active-job slots in use", { remaining: row.remaining_units, limit: row.unit_limit, active: row.active_jobs, slots: row.active_job_limit }) }}</li>
            }
          </ul>
          <ul class="ue-rules">@for (rule of e.rules; track rule) { <li [attr.lang]="ruleLang(rule)">{{ t(rule) }}</li> }</ul>
        </details>
      }
    </div>`,
  styles: `
    .ue, .ue-status { display: grid; gap: var(--space-1); } .ue { margin-block: var(--space-2); } .ue p { margin: 0; }
    .ue-fit { color: var(--color-success, inherit); } .ue-block { color: var(--color-warning, inherit); font-weight: 600; }
    .ue-quiet { color: var(--color-text-muted); }
    .ue-detail ul { display: grid; gap: var(--space-1); padding-inline-start: var(--space-4); margin: var(--space-1) 0; }
    .ue-rules { color: var(--color-text-muted); font-size: var(--text-sm); }
  `,
})
export class UsageEstimateLine extends UsageText {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly handler = input.required<string>();
  /** The job input the launch would send; `null` means "not valid yet", so nothing is asked. */
  readonly jobInput = input<Record<string, unknown> | null>(null);
  readonly repeat = input<Repeat | null>(null);
  /** C22.1h source mode: `jobInput` is the whole `usage/estimate/sources/<id>/` body; the server builds the grant and config. No repeat. */
  readonly connectionId = input<number | null>(null);
  readonly loading = signal(false);
  readonly failed = signal(false);
  /** Source mode only: a 400 means the launch would refuse this source, day or report. */
  readonly refused = signal(false);
  readonly estimate = signal<UsageEstimate | null>(null);
  private readonly request = computed(() => {
    const data = this.jobInput();
    return data ? JSON.stringify([this.organizationId(), this.projectId(), this.handler(), data, this.repeat(), this.connectionId()]) : '';
  });
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    super();
    // Debounced: typing in a launch form must not spend the per-user estimate limit.
    effect(() => {
      const key = this.request();
      untracked(() => {
        clearTimeout(this.timer); ++this.generation;
        this.estimate.set(null); this.failed.set(false); this.refused.set(false); this.loading.set(false);
        if (key) this.timer = setTimeout(() => void this.load(), 400);
      });
    });
    destroy.onDestroy(() => clearTimeout(this.timer));
  }

  async load() {
    const generation = ++this.generation, project = this.projectId(), handler = this.handler(), data = this.jobInput();
    const connection = this.connectionId(), repeat = connection === null ? this.repeat() : null;
    if (!data) return;
    this.loading.set(true); this.failed.set(false); this.refused.set(false);
    try {
      const result = connection === null
        ? await this.api.projectUsageEstimate(this.organizationId(), project, { handler, input: data, ...(repeat ? { repeat } : {}) })
        : await this.api.projectSourceUsageEstimate(this.organizationId(), project, connection, data);
      if (generation !== this.generation || this.destroy.destroyed) return;
      if (connection !== null && result.status === 400) { this.refused.set(true); return; }
      const estimate = result.status === 200 && (connection === null || result.body['connection_id'] === connection)
        ? readUsageEstimate(result.body, project, handler, repeat) : null;
      if (!estimate) throw new Error();
      this.estimate.set(estimate);
    } catch {
      if (generation === this.generation) { this.estimate.set(null); this.failed.set(true); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  windowLabel(kind: string) { return WINDOW_LABELS[kind] ?? 'Organization allowance'; }
  scopeLabel(scope: string) { return SCOPE_LABELS[scope] ?? scope; }
  closedReason(code: string) { return CLOSED_REASONS[code] ?? 'The organization allowance is not active right now.'; }
  blockedText(codes: string[]) {
    const items = codes.map((code) => this.t(BLOCKED_LABELS[code] ?? 'another usage limit'));
    return new Intl.ListFormat(this.locale(), { type: 'conjunction' }).format(items);
  }
}

export const usageForecastTurkish: Readonly<Record<string, string>> = {
  'Usage allowance forecast': 'Kullanım hakkı tahmini',
  'Internal usage units across this organization’s jobs and when each allowance would run out at the recent rate. These are usage units, not the campaign’s USD budget; nothing is reserved to show this.': 'Bu kuruluşun işlerindeki dahili kullanım birimleri ve son kullanım hızıyla her hakkın ne zaman biteceği. Bunlar kullanım birimleridir, kampanyanın USD bütçesi değildir; bunu göstermek için hiçbir şey ayrılmaz.',
  'Loading the usage forecast.': 'Kullanım tahmini yükleniyor.',
  'The usage forecast is shown to owners and admins because it covers the whole organization.': 'Kullanım tahmini tüm kuruluşu kapsadığı için sahiplere ve yöneticilere gösterilir.',
  'The usage forecast is unavailable right now. Launches still check the allowance.': 'Kullanım tahmini şu anda kullanılamıyor. Başlatmalar kullanım hakkını yine de kontrol eder.',
  'Trial allowance': 'Deneme kullanım hakkı',
  'Paid plan allowance': 'Ücretli plan kullanım hakkı',
  'Organization allowance': 'Kuruluş kullanım hakkı',
  'Organization monthly ceiling': 'Kuruluş aylık üst sınırı',
  'Project monthly ceiling': 'Proje aylık üst sınırı',
  'Source monthly ceiling': 'Kaynak aylık üst sınırı',
  'Usage window': 'Kullanım dönemi',
  '{remaining} of {limit} left': '{limit} birimden {remaining} kaldı',
  '{used} used in this window, which ends {end}.': 'Bu dönemde {used} kullanıldı; dönem {end} tarihinde biter.',
  'Not active': 'Etkin değil',
  'No active trial or verified subscription, so new usage-based work cannot start.': 'Etkin deneme veya doğrulanmış abonelik yok; bu yüzden kullanıma dayalı yeni işler başlatılamaz.',
  'The subscription is not active right now, so new usage-based work cannot start.': 'Abonelik şu anda etkin değil; bu yüzden kullanıma dayalı yeni işler başlatılamaz.',
  'Billing is on review hold, so new usage-based work cannot start.': 'Faturalandırma inceleme beklemesinde; bu yüzden kullanıma dayalı yeni işler başlatılamaz.',
  'The organization allowance is not active right now.': 'Kuruluş kullanım hakkı şu anda etkin değil.',
  'Units this project used per source': 'Bu projenin kaynak başına kullandığı birimler',
  'Units this project used per source in the last {days} days of this month': 'Bu projenin bu ayın son {days} gününde kaynak başına kullandığı birimler',
  'Source': 'Kaynak',
  'Units': 'Birim',
  'This project used no units in the last {days} days of this month.': 'Bu proje bu ayın son {days} gününde hiç birim kullanmadı.',
  'As of {time}. A projection from recent use, not a limit or a guarantee.': '{time} itibarıyla. Son kullanımdan yapılan bir öngörüdür; bir sınır veya garanti değildir.',
  'How the forecast is calculated': 'Tahmin nasıl hesaplanır',
  'At about {burn} units a day, this runs out around {date}.': 'Günde yaklaşık {burn} birimle bu hak {date} civarında biter.',
  'No units are left in this window.': 'Bu dönemde hiç birim kalmadı.',
  'At about {burn} units a day, this lasts until the window ends (about {more} more units by then).': 'Günde yaklaşık {burn} birimle bu hak dönem sonuna kadar yeter (o zamana kadar yaklaşık {more} birim daha).',
  'No recent use, so there is no run-out date.': 'Son zamanlarda kullanım yok; bu yüzden bitiş tarihi yok.',
  'Less than one day of use in this window, so there is no run-out date yet.': 'Bu dönemde bir günden az kullanım var; bu yüzden henüz bitiş tarihi yok.',
  'No run-out date for a reason this page does not describe yet.': 'Bu sayfanın henüz açıklamadığı bir nedenle bitiş tarihi yok.',
  'Checking the usage this would reserve.': 'Bunun ayıracağı kullanım kontrol ediliyor.',
  'The usage check is unavailable right now; the launch still checks the allowance.': 'Kullanım kontrolü şu anda kullanılamıyor; başlatma kullanım hakkını yine de kontrol eder.',
  'This run reserves no usage units.': 'Bu çalıştırma hiç kullanım birimi ayırmaz.',
  'This run would reserve {units} usage units and fits the current allowance and ceilings.': 'Bu çalıştırma {units} kullanım birimi ayırır ve güncel kullanım hakkına ve üst sınırlara sığar.',
  'This run would reserve {units} usage units, which does not fit right now: {blocked}. The launch would be refused until there is room.': 'Bu çalıştırma {units} kullanım birimi ayırır ve şu anda sığmaz: {blocked}. Yer açılana kadar başlatma reddedilir.',
  'This run would reserve 1 usage unit and fits the current allowance and ceilings.': 'Bu çalıştırma 1 kullanım birimi ayırır ve güncel kullanım hakkına ve üst sınırlara sığar.',
  'This run would reserve 1 usage unit, which does not fit right now: {blocked}. The launch would be refused until there is room.': 'Bu çalıştırma 1 kullanım birimi ayırır ve şu anda sığmaz: {blocked}. Yer açılana kadar başlatma reddedilir.',
  '{occurrences} runs would reserve {total} units in all.': '{occurrences} çalıştırma toplam {total} birim ayırır.',
  'The first run that would not fit is due {date}.': 'Sığmayacak ilk çalıştırmanın zamanı: {date}.',
  'Usage check details': 'Kullanım kontrolü ayrıntıları',
  'This source, day or report would be refused as entered, so there is no usage to show. Check them before syncing.': 'Bu kaynak, gün veya rapor girildiği hâliyle reddedilir; bu yüzden gösterilecek kullanım yok. Eşitlemeden önce bunları kontrol edin.',
  'This checks usage units only: the sync can still be refused, for example while Google access is not set up or the source is waiting for its retry time.': 'Bu yalnızca kullanım birimlerini kontrol eder: eşitleme yine de reddedilebilir; örneğin Google erişimi kurulmamışken veya kaynak yeniden deneme zamanını beklerken.',
  '{remaining} of {limit} left, until {end}': '{limit} birimden {remaining} kaldı, {end} tarihine kadar',
  '{remaining} of {limit} left this month; {active} of {slots} active-job slots in use': 'Bu ay {limit} birimden {remaining} kaldı; {slots} etkin iş yerinden {active} kullanımda',
  'the organization allowance': 'kuruluş kullanım hakkı',
  'the organization monthly ceiling or active-job limit': 'kuruluş aylık üst sınırı veya etkin iş sınırı',
  'this project’s monthly ceiling or active-job limit': 'bu projenin aylık üst sınırı veya etkin iş sınırı',
  'this source’s monthly ceiling or active-job limit': 'bu kaynağın aylık üst sınırı veya etkin iş sınırı',
  'another usage limit': 'başka bir kullanım sınırı',
  // C22.1a rules text, translated by exact English sentence.
  'Nothing is saved, reserved or sent to a provider; the estimate reflects the moment it was made.': 'Hiçbir şey kaydedilmez, ayrılmaz veya bir sağlayıcıya gönderilmez; tahmin yapıldığı anı yansıtır.',
  'Units are the internal usage units the job would reserve when launched: the same count the launch uses.': 'Birimler, iş başlatıldığında ayıracağı dahili kullanım birimleridir: başlatmanın kullandığı sayının aynısıdır.',
  'A job fits only when its units are within the remaining units of the commercial window and of the internal organization, project and provider monthly ceilings, and a free active-job slot is left in each scope.': 'Bir iş yalnızca birimleri ticari dönemin ve dahili kuruluş, proje ve sağlayıcı aylık üst sınırlarının kalan birimleri içinde olduğunda ve her kapsamda boş bir etkin iş yeri kaldığında sığar.',
  'Other jobs and schedules use the same units, so a fit now is not a promise for later.': 'Diğer işler ve zamanlamalar aynı birimleri kullanır; bu yüzden şimdi sığması sonrası için bir söz değildir.',
  'A repeat counts its slots as now + k × interval, per window: slots after a window ends are not forecast.': 'Bir tekrar, çalıştırma zamanlarını dönem başına şimdi + k × aralık olarak sayar: dönem bittikten sonraki zamanlar tahmin edilmez.',
  'Provider cost in USD is not estimated here; campaign and AI previews show their own ceilings.': 'Sağlayıcının USD maliyeti burada tahmin edilmez; kampanya ve yapay zekâ önizlemeleri kendi üst sınırlarını gösterir.',
  'Burn rate = units reserved or settled in the lookback ÷ days elapsed, over the last 14 days or since the window started, whichever is shorter.': 'Tüketim hızı = geriye bakış süresinde ayrılan veya kesinleşen birimler ÷ geçen gün; son 14 gün veya dönemin başlangıcından bu yana, hangisi daha kısaysa.',
  'Runs out = now + remaining units ÷ burn rate, only when that is before the window ends.': 'Bitiş = şimdi + kalan birimler ÷ tüketim hızı; yalnızca bu, dönem bitmeden önceyse.',
  'Under one day of history or no recent use gives no date; the forecast is never invented.': 'Bir günden az geçmiş veya son zamanlarda kullanım olmaması tarih vermez; tahmin asla uydurulmaz.',
  'The forecast assumes future use matches the lookback: a descriptive projection, not a guarantee or a limit.': 'Tahmin, gelecekteki kullanımın geriye bakış süresiyle aynı olacağını varsayar: betimleyici bir öngörüdür, garanti veya sınır değildir.',
};
