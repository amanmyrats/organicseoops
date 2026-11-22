import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { CELL, DomainMetrics, METHOD, domainMetricsTurkish, estimateUsd, readDomainMetricsJob } from './domain-metrics';
import { PROVIDER_METRICS } from './provider-metric';

const selection = { targets: [{ scope: 'project', origin: 'https://example.com' }, { scope: 'competitor', origin: 'https://rival.example' },
  { scope: 'competitor', origin: 'https://gone.example' }], max_cost_usd: '0.05', acknowledge_paid_disclosure: true };
function job(overrides: Record<string, unknown> = {}) {
  return { id: 5, project_id: 9, status: 'succeeded', request_key: 'metrics-key-01', created_at: '2026-11-20T10:00:00+00:00', error_category: '',
    cancel_requested: false, requests_attempted: 2, reported_cost_usd: '0.0406', source_current: false, selection, source: {}, evidence: null, ...overrides };
}
const evidence = { method: METHOD, provider: 'dataforseo', collected_at: '2026-11-20T10:01:00+00:00', rank_scale: 'one_hundred',
  definition_references: { domain_rank: 'https://attacker.example/', spam_score: 'https://attacker.example/' },
  requests: { domain_rank: 'collected', spam_score: 'provider_task_unavailable' },
  targets: [{ scope: 'project', origin: 'https://example.com', hostname: 'example.com', domain_rank: 0, spam_score: null, source_current: true },
    { scope: 'competitor', origin: 'https://rival.example', hostname: 'rival.example', domain_rank: null, spam_score: null, source_current: true },
    { scope: 'competitor', origin: 'https://gone.example', hostname: 'gone.example', domain_rank: null, spam_score: null, source_current: false }],
  stop_reason: null, estimated_total_usd: '0.04018', reported_cost_usd: '0.0406' };
const capability = { provider: 'dataforseo', revision: 3, price_per_request_usd: '0.02', price_per_target_usd: '0.00003', price_status: 'pending_confirmation',
  requests_per_run: 2, max_targets: 25, reviewed_until: '2026-12-01T00:00:00+00:00', hard_provider_cost_cap: false };
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: METHOD, can_manage: false, can_collect: false, capabilities: capability, methodology: {}, candidates: [],
    jobs: [job()], next_before: null, live_verified: false, automatic_repeat: false,
    metric_meaning: 'dataforseo_estimates_under_dataforseo_names_not_our_authority_score', ...overrides };
}

async function setup(body: Record<string, unknown> = page(), language: 'en' | 'tr' = 'en', detail: unknown = evidence) {
  const api = { domainMetricsPendingRequests: new Map<string, string>(),
    domainMetrics: vi.fn(async (_o: number, _p: number, jobId = 0, data?: Record<string, unknown>) => {
      if (data?.['command'] === 'run') return { status: 202, body: { project_id: 9, method: METHOD, job: job({ id: 6, status: 'queued', request_key: data['request_key'], requests_attempted: 0, reported_cost_usd: null }) } };
      if (jobId) return { status: 200, body: { project_id: 9, method: METHOD, job: job({ evidence: detail }) } };
      return { status: 200, body };
    }),
    // C22.1g: the server sizes every run at 2 units (bulk_ranks + bulk_spam_score; `services._usage_request`).
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => ({ status: 200, body: { project_id: 9, estimate: {
      method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00', handler: request['handler'], provider: 'dataforseo_domain_metrics', units: 2,
      fits: false, blocked_by: ['internal_project'], commercial: { available: false, reason: 'trial_unavailable' },
      internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
        used_units: 9, remaining_units: 1, active_jobs: 0, active_job_limit: 5, fits_units: false, fits_active_jobs: true }] }, rules: [] } } as Record<string, unknown> })) };
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(DomainMetrics);
  fixture.componentRef.setInput('organizationId', 7); fixture.componentRef.setInput('projectId', 9); fixture.componentRef.setInput('language', language);
  fixture.detectChanges(); await fixture.whenStable();
  await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('DomainMetrics', () => {
  it('shows both provider badges and four distinct cell states, never a missing value as 0', async () => {
    const { api, root } = await setup();
    expect(api.domainMetrics).toHaveBeenCalledWith(7, 9, 5);
    const links = [...root.querySelectorAll<HTMLAnchorElement>('app-provider-metric a')].map((link) => link.href);
    expect(links).toEqual([PROVIDER_METRICS.domain_rank.definition, PROVIDER_METRICS.spam_score.definition]);
    expect(root.textContent).not.toContain('attacker.example');
    expect(root.textContent).toContain('Provider estimate');
    const cells = [...root.querySelectorAll('tbody tr')].map((row) => [...row.querySelectorAll('td')].slice(1).map((cell) => cell.textContent?.trim()));
    expect(cells).toEqual([[`0 (${CELL.noBacklinks})`, CELL.notCollected], [CELL.notReported, CELL.notCollected], [CELL.withheld, CELL.withheld]]);
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('New paid runs need manager access');
  });

  it('lets a manager pick unique supported hostnames, prefills the exact estimate and sends the exact run', async () => {
    const candidates = [{ scope: 'project', origin: 'https://example.com', hostname: 'example.com' },
      { scope: 'project', origin: 'https://www.example.com', hostname: null },
      { scope: 'competitor', origin: 'http://example.com', hostname: 'example.com' },
      { scope: 'competitor', origin: 'https://rival.example', hostname: 'rival.example' }];
    const { api, fixture, root } = await setup(page({ can_manage: true, can_collect: true, candidates }));
    const boxes = () => [...root.querySelectorAll<HTMLInputElement>('.dm-choices input')];
    expect(boxes().map((box) => box.disabled)).toEqual([false, true, false, false]);
    boxes()[0].click(); fixture.detectChanges();
    expect(boxes().map((box) => box.disabled)).toEqual([false, true, true, false]);
    boxes()[3].click(); fixture.detectChanges();
    const cost = root.querySelector<HTMLInputElement>('#dm-cost')!;
    expect(cost.value).toBe('0.04012');
    root.querySelector<HTMLInputElement>('input[name="acknowledge"]')!.checked = true;
    root.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.domainMetrics.mock.calls.some((call) => call[3])).toBe(true));
    const command = api.domainMetrics.mock.calls.find((call) => call[3])![3] as Record<string, unknown>;
    expect(command).toEqual({ command: 'run', request_key: expect.any(String), revision: 3, run: {
      targets: [{ scope: 'project', origin: 'https://example.com' }, { scope: 'competitor', origin: 'https://rival.example' }],
      max_cost_usd: '0.04012', acknowledge_paid_disclosure: true } });
    await vi.waitFor(() => expect(api.domainMetricsPendingRequests.size).toBe(0));
  });

  it('C22.1g: checks usage for the exact run the launch sends, only once the disclosure is ticked', async () => {
    const candidates = [{ scope: 'project', origin: 'https://example.com', hostname: 'example.com' },
      { scope: 'competitor', origin: 'https://rival.example', hostname: 'rival.example' }];
    const { api, fixture, root } = await setup(page({ can_manage: true, can_collect: true, candidates }));
    const form = root.querySelector('form')!;
    const boxes = () => [...root.querySelectorAll<HTMLInputElement>('.dm-choices input')];
    const check = () => root.querySelector('#dm-usage-check')?.textContent ?? '';
    const tick = (box: HTMLInputElement) => { box.click(); fixture.detectChanges(); };
    tick(boxes()[0]);
    await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges();
    expect(fixture.componentInstance.runEstimateInput()).toBeNull(); // paid disclosure not ticked: the launch would refuse
    expect(api.projectUsageEstimate).not.toHaveBeenCalled();
    tick(root.querySelector<HTMLInputElement>('input[name="acknowledge"]')!);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    const first = { targets: [{ scope: 'project', origin: 'https://example.com' }], max_cost_usd: '0.04006', acknowledge_paid_disclosure: true };
    expect(api.projectUsageEstimate.mock.calls[0]).toEqual([7, 9, { handler: 'collect_domain_metrics', input: first }]);
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('This run would reserve 2 usage units, which does not fit right now'); });
    expect(form.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('dm-usage-check');
    // A second hostname rewrites the prefilled cost after render; the check follows with both targets and that cost.
    tick(boxes()[1]);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(2));
    const second = { ...first, targets: [...first.targets, { scope: 'competitor', origin: 'https://rival.example' }], max_cost_usd: '0.04012' };
    expect(api.projectUsageEstimate.mock.calls[1][2]['input']).toEqual(second);
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.domainMetrics.mock.calls.some((call) => call[3])).toBe(true));
    expect((api.domainMetrics.mock.calls.find((call) => call[3])![3] as Record<string, unknown>)['run']).toEqual(second);
    await vi.waitFor(() => expect(api.domainMetricsPendingRequests.size).toBe(0));
  });

  it('words everything in Turkish', async () => {
    TestBed.resetTestingModule();
    const { component, fixture, root } = await setup(page({ capabilities: null }), 'tr');
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
    fixture.componentRef.setInput('language', 'en'); fixture.detectChanges();
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect([...seen].filter((text) => !Object.hasOwn(domainMetricsTurkish, text))).toEqual([]);
    expect(root.textContent).toContain('Alan adı sırası ve spam puanı');
    expect(root.textContent).toContain('Sağlayıcı tahmini');
    expect(root.textContent).toContain(domainMetricsTurkish[CELL.withheld]);
  });

  it('treats a run whose every target was removed (no evidence) as nothing to show, never a blank table', async () => {
    const { component, fixture, root } = await setup(page(), 'en', null);
    expect(component.shown()).toBeNull();
    expect(root.querySelector('table')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.textContent).toContain('No domain rank or spam score values yet');
    await component.inspect(5); fixture.detectChanges();
    expect(component.shown()).toBeNull();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('can no longer be shown');
  });

  it('rejects another project, an off-scale value and a withheld row with values', async () => {
    const { root } = await setup(page({ project_id: 8 }));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('unavailable right now');
    expect(root.querySelector('table')).toBeNull();
    const rows = (patch: Record<string, unknown>) => ({ ...evidence, targets: [{ ...evidence.targets[0], ...patch }, ...evidence.targets.slice(1)] });
    expect(readDomainMetricsJob(job({ evidence }), 9, true)).not.toBeNull();
    expect(readDomainMetricsJob(job({ evidence: rows({ domain_rank: 101 }) }), 9, true)).toBeNull();
    expect(readDomainMetricsJob(job({ evidence: rows({ domain_rank: 1.5 }) }), 9, true)).toBeNull();
    expect(readDomainMetricsJob(job({ evidence: rows({ source_current: false, domain_rank: 4 }) }), 9, true)).toBeNull();
    expect(readDomainMetricsJob(job({ evidence }), 9, false)).toBeNull();
    expect(estimateUsd({ ...capability, price_per_request_usd: '0', price_per_target_usd: '0' }, 3)).toBe('0.000001');
  });
});
