import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectSerp, serpScheduleRepeat } from './project-serp';

const METHOD = 'dataforseo-google-top10-v1';
const sample = { engine: 'google', query: 'seo audit', origin: 'https://example.com', location_code: 2840, language_code: 'en',
  device: 'desktop', max_cost_usd: '0.002' };
const capabilities = { provider: 'dataforseo', engine: 'google', revision: 4, locations: { '2840': 'United States' },
  languages: { en: 'English' }, depth: 10, estimated_task_cost_usd: '0.002', reviewed_until: '2026-11-01T00:00:00+00:00',
  hard_provider_cost_cap: false };
function job(evidence: unknown = null) {
  return { id: 5, project_id: 9, status: 'succeeded', request_key: 'serp-key-0001', selection: sample, scheduled_for: null,
    source_current: true, created_at: '2026-10-22T10:00:00+00:00', error_category: '', cancel_requested: false, attempted: true,
    reported_cost_usd: '0.002', evidence };
}
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: METHOD, can_manage: true, can_collect: true, capabilities, origins: ['https://example.com'],
    history_started_at: null, jobs: [job()], next_before: null, schedules: [], next_schedule_before: null, ...overrides };
}

async function setup(body: Record<string, unknown> = page()) {
  const api = { serpPendingRequests: new Map<string, string>(), productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    serp: vi.fn(async (_o: number, _p: number, _jobId = 0, data?: Record<string, unknown>) => {
      if (data && data['command'] === 'observe') return { status: 202, body: { project_id: 9, method: METHOD,
        job: { ...job(), status: 'queued', request_key: data['request_key'] } } };
      return { status: 200, body };
    }),
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => {
      const repeat = request['repeat'] as { interval_minutes: number; occurrences: number } | undefined;
      const slots = repeat ? { slots_in_window: repeat.occurrences, slots_after_window: 0, units_in_window: repeat.occurrences, runs_out_at: null } : {};
      return { status: 200, body: { project_id: 9, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00',
        handler: request['handler'], provider: 'dataforseo_serp', units: 1, fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
        internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 40,
          used_units: 0, remaining_units: 40, active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true, ...slots }] }, rules: [],
        ...(repeat ? { repeat: { ...repeat, first_at: '2026-11-21T12:00:00+00:00', last_at: '2026-11-27T12:00:00+00:00', units_per_run: 1,
          total_units: repeat.occurrences, runs_out_at: null } } : {}) } } as Record<string, unknown> };
    }) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectSerp);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, root: fixture.nativeElement as HTMLElement };
}

describe('Search-result observations', () => {
  it('renders reviewed dimensions and history without evidence', async () => {
    const { root } = await setup();
    expect(root.querySelector('h1')?.textContent).toBe('Search-result observations and schedules');
    expect(root.querySelector('#serp-location')?.textContent).toContain('United States');
    expect(root.querySelector('#serp-device')?.textContent).toContain('Desktop · Windows');
  });

  it('rejects a capability that is not the reviewed top-10 Google profile', async () => {
    const { root } = await setup(page({ capabilities: { ...capabilities, depth: 100 } }));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Private SERP history unavailable');
  });

  it('submits one acknowledged observation with a request key', async () => {
    const { api, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    (form.querySelector('#serp-query') as HTMLInputElement).value = 'seo audit';
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.serp.mock.calls.some(call => call[3])).toBe(true));
    const command = api.serp.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect(command['command']).toBe('observe');
    expect(command['sample']).toEqual(sample);
    expect(command['acknowledge_paid_requests']).toBe(true);
    expect(typeof command['request_key']).toBe('string');
  });

  it('C22.1e: estimates the exact sample the launch sends, and a new schedule\'s slots as if enabled now', async () => {
    const { api, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    const field = <T extends HTMLInputElement | HTMLSelectElement>(selector: string) => form.querySelector(selector) as T;
    const change = (element: Element) => { element.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges(); };
    const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 500)); fixture.detectChanges(); };
    const check = () => root.querySelector('#serp-usage-check')?.textContent ?? '';
    const query = field<HTMLInputElement>('#serp-query'); query.value = 'seo audit'; change(query);
    await settle();
    expect(api.projectUsageEstimate).not.toHaveBeenCalled(); // authorization box not ticked: the launch would refuse
    const acknowledge = field<HTMLInputElement>('input[name="acknowledge"]'); acknowledge.checked = true; change(acknowledge);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    expect(api.projectUsageEstimate.mock.calls[0]).toEqual([7, 9, { handler: 'collect_serp', input: sample }]);
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('This run would reserve 1 usage unit and fits'); });
    expect(form.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('serp-usage-check');

    // A schedule without a total that covers every occurrence would be refused, so the line is withdrawn.
    const mode = field<HTMLSelectElement>('#serp-mode'); mode.value = 'create_schedule'; change(mode);
    await settle();
    expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1);
    expect(check()).not.toContain('usage unit');
    const total = field<HTMLInputElement>('#serp-total'); total.value = '0.014'; change(total);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(2));
    expect(api.projectUsageEstimate.mock.calls[1][2]).toEqual({ handler: 'collect_serp', input: sample, repeat: { interval_minutes: 1440, occurrences: 7 } });
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('7 runs would reserve 7 units in all.'); });
    expect(check()).toContain('as if you enabled it now');
    // Weekly over 14 days leaves one slot before expiry (the first slot is one interval after enabling).
    const interval = field<HTMLSelectElement>('#serp-interval'); interval.value = '10080'; change(interval);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(3));
    expect(api.projectUsageEstimate.mock.calls[2][2]['repeat']).toEqual({ interval_minutes: 10080, occurrences: 1 });
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('This run would reserve 1 usage unit and fits'); });
    expect(check()).not.toContain('runs would reserve'); // one slot: no series sentence

    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.serp.mock.calls.some(call => call[3])).toBe(true));
    const launched = api.serp.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect(launched['sample']).toEqual(api.projectUsageEstimate.mock.calls[2][2]['input']);
    expect([launched['command'], launched['interval_minutes'], launched['max_occurrences'], launched['lifetime_days'], launched['total_max_cost_usd']])
      .toEqual(['create_schedule', 10080, 7, 14, '0.014']);
  });

  it('C22.1e: counts schedule slots only for bounds the server accepts', () => {
    const bounds = (overrides: Record<string, unknown> = {}) => ({ interval_minutes: 1440, max_occurrences: 7, lifetime_days: 14, total_max_cost_usd: '0.014', ...overrides });
    expect(serpScheduleRepeat(bounds(), sample)).toEqual({ interval_minutes: 1440, occurrences: 7 });
    expect(serpScheduleRepeat(bounds({ max_occurrences: 30, total_max_cost_usd: '1' }), sample)).toEqual({ interval_minutes: 1440, occurrences: 13 });
    expect(serpScheduleRepeat(bounds({ total_max_cost_usd: '0.013999' }), sample)).toBeNull(); // 7 × 0.002 exceeds the total
    expect(serpScheduleRepeat(bounds({ total_max_cost_usd: '007' }), sample)).toBeNull(); // `money` refuses leading zeros
    expect(serpScheduleRepeat(bounds({ total_max_cost_usd: '' }), sample)).toBeNull();
    expect(serpScheduleRepeat(bounds({ interval_minutes: 10080, lifetime_days: 7 }), sample)).toBeNull(); // no slot before expiry
    expect(serpScheduleRepeat(bounds({ max_occurrences: 31 }), sample)).toBeNull();
  });
});
