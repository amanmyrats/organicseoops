import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi, ApiResult } from '../account/account-api';
import { Repeat, UsageEstimateLine, UsageForecast, readQuotaForecast, readUsageEstimate, usageForecastTurkish } from './usage-forecast';

type Body = Record<string, unknown>;
const AS_OF = '2026-11-20T12:00:00+00:00';
const RULE = 'Runs out = now + remaining units ÷ burn rate, only when that is before the window ends.';

const openWindow = (scope: string, forecast: Body, extra: Body = {}): Body => ({
  scope, kind: scope === 'commercial' ? 'trial' : 'internal_month', available: true, starts_at: '2026-11-01T00:00:00+00:00',
  ends_at: '2026-12-01T00:00:00+00:00', unit_limit: 100, used_units: 40, remaining_units: 60, lookback_started_at: '2026-11-06T12:00:00+00:00',
  units_in_lookback: 28, forecast, ...extra });
const forecastBody = (windows?: Body[], extra: Body = {}): Body => ({ project_id: 9, forecast: {
  method: 'usage-forecast-v1', as_of: AS_OF, lookback_days: 14,
  windows: windows ?? [
    openWindow('commercial', { reason: null, runs_out_at: '2026-11-25T12:00:00+00:00', daily_burn: '2.00' }),
    openWindow('internal_organization', { reason: 'lasts_through_window', runs_out_at: null, daily_burn: '2.00', projected_units_at_window_end: 50 }),
    openWindow('internal_project', { reason: 'exhausted', runs_out_at: AS_OF, daily_burn: '2.00' }, { remaining_units: 0 }),
  ],
  by_provider: [{ provider: 'crawler', units_in_lookback: 28 }], rules: [RULE, 'A future rule this page does not know.'], ...extra } });

const scope = (name: string, extra: Body = {}): Body => ({ scope: name, unit_limit: 1000, used_units: 10, remaining_units: 990,
  active_jobs: 1, active_job_limit: 5, fits_units: true, fits_active_jobs: true, ...extra });
const estimateBody = (extra: Body = {}, project = 9): Body => ({ project_id: project, estimate: {
  method: 'usage-forecast-v1', as_of: AS_OF, handler: 'crawl_site', provider: 'crawler', units: 4, fits: true, blocked_by: [],
  commercial: { available: true, kind: 'trial', starts_at: '2026-11-01T00:00:00+00:00', ends_at: '2026-11-30T00:00:00+00:00',
    unit_limit: 100, used_units: 10, remaining_units: 90, fits: true },
  internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [scope('organization'), scope('project'), scope('provider')] },
  rules: ['Nothing is saved, reserved or sent to a provider; the estimate reflects the moment it was made.'], ...extra } });

const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 5; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}

describe('C22.1 usage readers', () => {
  it('accepts each forecast reason shape and rejects malformed bodies whole', () => {
    expect(readQuotaForecast(forecastBody(), 9)?.windows).toHaveLength(3);
    expect(readQuotaForecast(forecastBody([{ scope: 'commercial', available: false, reason: 'trial_unavailable' },
      openWindow('internal_project', { reason: 'less_than_one_day_of_history', runs_out_at: null, daily_burn: null })]), 9)).not.toBeNull();
    expect(readQuotaForecast(forecastBody(), 8)).toBeNull();
    expect(readQuotaForecast(forecastBody(undefined, { method: 'usage-forecast-v2' }), 9)).toBeNull();
    // A null date without a reason, an exhausted window without its date, or a missing burn is never shown half-true.
    for (const forecast of [{ reason: null, runs_out_at: null, daily_burn: '2.00' }, { reason: 'exhausted', runs_out_at: null, daily_burn: '2.00' },
      { reason: 'no_recent_usage', runs_out_at: null, daily_burn: null }, { reason: 'lasts_through_window', runs_out_at: null, daily_burn: '1.00' }]) {
      expect(readQuotaForecast(forecastBody([openWindow('internal_project', forecast)]), 9)).toBeNull();
    }
    expect(readQuotaForecast(forecastBody([openWindow('internal_project', { reason: null, runs_out_at: AS_OF, daily_burn: '2.00' }, { remaining_units: 101 })]), 9)).toBeNull();
  });

  it('accepts an estimate only for this project, handler and repeat, with fits matching blocked_by', () => {
    expect(readUsageEstimate(estimateBody(), 9, 'crawl_site', null)?.units).toBe(4);
    expect(readUsageEstimate(estimateBody({}, 8), 9, 'crawl_site', null)).toBeNull();
    expect(readUsageEstimate(estimateBody(), 9, 'audit_performance', null)).toBeNull();
    expect(readUsageEstimate(estimateBody({ fits: true, blocked_by: ['commercial'] }), 9, 'crawl_site', null)).toBeNull();
    expect(readUsageEstimate(estimateBody({ commercial: { available: false, reason: 'trial_unavailable' }, fits: false, blocked_by: ['commercial'] }),
      9, 'crawl_site', null)?.fits).toBe(false);
    const repeat: Repeat = { interval_minutes: 1440, occurrences: 3 };
    const slots = { slots_in_window: 3, slots_after_window: 0, units_in_window: 12, runs_out_at: null };
    const series = { interval_minutes: 1440, occurrences: 3, first_at: AS_OF, last_at: AS_OF, units_per_run: 4, total_units: 12, runs_out_at: null };
    const repeated = estimateBody({ repeat: series, commercial: { ...(estimateBody()['estimate'] as Body)['commercial'] as Body, ...slots },
      internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [scope('organization', slots)] } });
    expect(readUsageEstimate(repeated, 9, 'crawl_site', repeat)?.repeat?.total_units).toBe(12);
    expect(readUsageEstimate(repeated, 9, 'crawl_site', { interval_minutes: 60, occurrences: 3 })).toBeNull();
    expect(readUsageEstimate(estimateBody(), 9, 'crawl_site', repeat)).toBeNull();
  });
});

describe('C22.1 usage forecast card', () => {
  async function card(result: ApiResult | Error, language: 'en' | 'tr' = 'en') {
    TestBed.resetTestingModule();
    const api = { projectUsageForecast: vi.fn(async () => { if (result instanceof Error) throw result; return result; }) };
    TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
    const fixture = TestBed.createComponent(UsageForecast);
    fixture.componentRef.setInput('organizationId', 7); fixture.componentRef.setInput('projectId', 9); fixture.componentRef.setInput('language', language);
    fixture.detectChanges(); await settle(fixture);
    return { api, root: fixture.nativeElement as HTMLElement };
  }

  it('shows remaining units, a run-out date only with a reason-free forecast, sources and rules', async () => {
    const { api, root } = await card({ status: 200, body: forecastBody() });
    expect(api.projectUsageForecast).toHaveBeenCalledWith(7, 9);
    const tiles = Array.from(root.querySelectorAll('.metric-tile')).map(text);
    expect(tiles[0]).toContain('Trial allowance');
    expect(tiles[0]).toContain('60 of 100 left');
    expect(tiles[0]).toMatch(/At about 2\.00 units a day, this runs out around 25 Nov 2026, 12:00 UTC\./);
    expect(tiles[1]).toContain('Organization monthly ceiling');
    expect(tiles[1]).toContain('lasts until the window ends (about 22 more units by then)');
    expect(tiles[2]).toContain('No units are left in this window.');
    expect(Array.from(root.querySelectorAll('tbody tr > *')).map(text)).toEqual(['crawler', '28']);
    expect(text(root)).toContain('not the campaign’s USD budget');
    const rules = Array.from(root.querySelectorAll('.uf-method li'));
    expect(rules.map(text)).toEqual([RULE, 'A future rule this page does not know.']);
  });

  it('reads in Turkish, keeping an unknown rule in English with its language marked', async () => {
    const { root } = await card({ status: 200, body: forecastBody() }, 'tr');
    expect(text(root.querySelector('h2'))).toBe(usageForecastTurkish['Usage allowance forecast']);
    expect(text(root)).toContain('100 birimden 60 kaldı');
    const rules = Array.from(root.querySelectorAll('.uf-method li'));
    expect(text(rules[0])).toBe(usageForecastTurkish[RULE]);
    expect(rules[0].getAttribute('lang')).toBeNull();
    expect(rules[1].getAttribute('lang')).toBe('en');
  });

  it('explains an inactive allowance, a role refusal and a failure without inventing numbers', async () => {
    let view = await card({ status: 200, body: forecastBody([{ scope: 'commercial', available: false, reason: 'billing_review_hold' },
      openWindow('internal_project', { reason: 'no_recent_usage', runs_out_at: null, daily_burn: '0.00' }, { remaining_units: 0, units_in_lookback: 0 })]) });
    expect(text(view.root.querySelector('.metric-tile'))).toContain('Billing is on review hold');
    // An empty window with no recent use is still worded as empty, not as "no run-out date".
    expect(text(view.root.querySelectorAll('.metric-tile')[1])).toContain('No units are left in this window.');
    view = await card({ status: 403, body: {} });
    expect(text(view.root)).toContain('shown to owners and admins');
    expect(view.root.querySelector('.metric-tile')).toBeNull();
    view = await card({ status: 200, body: forecastBody(undefined, { lookback_days: -1 }) });
    expect(text(view.root)).toContain('The usage forecast is unavailable right now.');
    view = await card(new Error('offline'));
    expect(text(view.root)).toContain('The usage forecast is unavailable right now.');
  });
});

@Component({
  imports: [UsageEstimateLine],
  template: `<app-usage-estimate [organizationId]="7" [projectId]="9" [language]="language()" handler="crawl_site" [jobInput]="data()" />`,
})
class EstimateHost {
  readonly data = signal<Record<string, unknown> | null>({ seeds: [], page_limit: 3 });
  readonly language = signal<'en' | 'tr'>('en');
}

describe('C22.1 usage estimate line', () => {
  async function line(results: (ApiResult | Error)[]) {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
    const api = { projectUsageEstimate: vi.fn(async () => { const next = results.shift()!; if (next instanceof Error) throw next; return next; }) };
    TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
    const fixture = TestBed.createComponent(EstimateHost); fixture.detectChanges();
    return { api, fixture, root: fixture.nativeElement as HTMLElement };
  }
  afterEach(() => vi.useRealTimers());
  const flush = async (fixture: { detectChanges(): void }) => { await vi.advanceTimersByTimeAsync(450); fixture.detectChanges(); };

  it('debounces, sends the launch input and shows the fit with its details', async () => {
    const { api, fixture, root } = await line([{ status: 200, body: estimateBody() }]);
    fixture.componentInstance.data.set({ seeds: [], page_limit: 4 }); fixture.detectChanges();
    await flush(fixture);
    expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1);
    expect(api.projectUsageEstimate).toHaveBeenCalledWith(7, 9, { handler: 'crawl_site', input: { seeds: [], page_limit: 4 } });
    expect(text(root.querySelector('[role="status"]'))).toBe('This run would reserve 4 usage units and fits the current allowance and ceilings.');
    const details = text(root.querySelector('details'));
    expect(details).toContain('Trial allowance: 90 of 100 left');
    expect(details).toContain('Source monthly ceiling: 990 of 1,000 left this month; 1 of 5 active-job slots in use');
  });

  it('C22.1e: words a one-unit run in the singular, fitting or blocked', async () => {
    const { fixture, root } = await line([{ status: 200, body: estimateBody({ units: 1 }) },
      { status: 200, body: estimateBody({ units: 1, fits: false, blocked_by: ['commercial'] }) }]);
    await flush(fixture);
    expect(text(root.querySelector('[role="status"]'))).toBe('This run would reserve 1 usage unit and fits the current allowance and ceilings.');
    fixture.componentInstance.data.set({ seeds: [], page_limit: 1 }); fixture.detectChanges();
    await flush(fixture);
    expect(text(root.querySelector('.ue-block'))).toBe('This run would reserve 1 usage unit, which does not fit right now: the organization allowance. The launch would be refused until there is room.');
  });

  it('names what blocks a run, in Turkish too, and stays quiet when the check fails or the input is invalid', async () => {
    const blocked = estimateBody({ fits: false, blocked_by: ['commercial', 'internal_project'] });
    const { api, fixture, root } = await line([{ status: 200, body: blocked }, { status: 200, body: blocked }, { status: 429, body: {} }]);
    await flush(fixture);
    expect(text(root.querySelector('.ue-block'))).toContain('does not fit right now: the organization allowance and this project’s monthly ceiling or active-job limit.');
    fixture.componentInstance.language.set('tr'); fixture.componentInstance.data.set({ seeds: [], page_limit: 5 }); fixture.detectChanges();
    await flush(fixture);
    expect(text(root.querySelector('.ue-block'))).toContain('şu anda sığmaz: kuruluş kullanım hakkı ve bu projenin aylık üst sınırı veya etkin iş sınırı.');
    fixture.componentInstance.language.set('en'); fixture.componentInstance.data.set({ seeds: [], page_limit: 2 }); fixture.detectChanges();
    await flush(fixture);
    expect(text(root.querySelector('[role="status"]'))).toBe('The usage check is unavailable right now; the launch still checks the allowance.');
    expect(root.querySelector('[role="alert"]')).toBeNull();
    fixture.componentInstance.data.set(null); fixture.detectChanges();
    await flush(fixture);
    expect(api.projectUsageEstimate).toHaveBeenCalledTimes(3);
    expect(text(root.querySelector('[role="status"]'))).toBe('');
  });
});

@Component({
  imports: [UsageEstimateLine],
  template: `<app-usage-estimate [organizationId]="7" [projectId]="9" [language]="language()" handler="sync_search_console"
    [connectionId]="connection()" [jobInput]="data()" />`,
})
class SourceEstimateHost {
  readonly data = signal<Record<string, unknown> | null>({ day: '2026-09-20', dimensions: ['page'] });
  readonly connection = signal(8);
  readonly language = signal<'en' | 'tr'>('en');
}

describe('C22.1h source estimate line', () => {
  afterEach(() => vi.useRealTimers());

  it('posts the body as is to the source, checks the source id, says a 400 is a refusal and never promises the sync', async () => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
    const sourceBody = (connection: number) => ({ ...estimateBody({ handler: 'sync_search_console', provider: 'google_search_console', units: 3 }), connection_id: connection });
    const results: ApiResult[] = [{ status: 200, body: sourceBody(8) }, { status: 200, body: sourceBody(8) },
      { status: 400, body: {} }, { status: 200, body: sourceBody(8) }];
    const api = { projectUsageEstimate: vi.fn(), projectSourceUsageEstimate: vi.fn(async () => results.shift()!) };
    TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
    const fixture = TestBed.createComponent(SourceEstimateHost); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement, host = fixture.componentInstance;
    const flush = async () => { await vi.advanceTimersByTimeAsync(450); fixture.detectChanges(); };
    await flush();
    expect(api.projectUsageEstimate).not.toHaveBeenCalled();
    expect(api.projectSourceUsageEstimate).toHaveBeenCalledWith(7, 9, 8, { day: '2026-09-20', dimensions: ['page'] });
    expect(text(root.querySelector('[role="status"]'))).toBe('This run would reserve 3 usage units and fits the current allowance and ceilings.');
    expect(text(root)).toContain('This checks usage units only: the sync can still be refused');
    // An answer for another source is not this line's estimate.
    host.connection.set(12); fixture.detectChanges(); await flush();
    expect(text(root.querySelector('[role="status"]'))).toBe('The usage check is unavailable right now; the launch still checks the allowance.');
    expect(text(root)).not.toContain('usage units only');
    host.data.set({ day: '2026-09-21', dimensions: ['query'] }); fixture.detectChanges(); await flush();
    expect(text(root.querySelector('[role="status"]'))).toBe('This source, day or report would be refused as entered, so there is no usage to show. Check them before syncing.');
    host.connection.set(8); host.language.set('tr'); fixture.detectChanges(); await flush();
    expect(text(root)).toContain('Bu yalnızca kullanım birimlerini kontrol eder');
    expect(api.projectSourceUsageEstimate).toHaveBeenCalledTimes(4);
  });
});
