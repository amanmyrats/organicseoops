import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectTraffic } from './project-traffic';

const METHOD = 'dataforseo-labs-traffic-estimate-v1';
const proof = { scope: 'project', origin: 'https://example.com', hostname: 'example.com', source_sha256: 'a'.repeat(64) };
const selection = { scope: 'project', origin: 'https://example.com', location_code: 2840, language_code: 'en', max_cost_usd: '0.02',
  acknowledge_paid_disclosure: true };
const capability = { provider: 'dataforseo', revision: 3, estimated_task_cost_usd: '0.02', reviewed_until: '2026-11-01T00:00:00+00:00',
  hard_provider_cost_cap: false, locations: [{ code: 2840, label: 'United States' }], languages: [{ code: 'en', label: 'English' }] };
function job(evidence: unknown = null, status = 'succeeded') {
  return { id: 5, project_id: 9, status, request_key: 'traffic-key-0001', selection,
    source: { revision: 3, location_label: 'United States', language_label: 'English', review_reference: 'P3A12-traffic', target_source: proof },
    source_current: true, created_at: '2026-10-22T10:00:00+00:00', error_category: '', cancel_requested: false, attempted: true,
    reported_cost_usd: '0.0101', evidence };
}
function evidence(estimate: unknown) {
  return { method: METHOD, provider: 'dataforseo', provider_task_id: 'task-1', collected_at: '2026-10-22T10:01:00+00:00',
    target_source: proof, target_scope: 'selected_hostname_as_provider_target_no_www_stripping_or_subdomain_merge',
    market: { location_code: 2840, language_code: 'en' }, device: null,
    definition_reference: 'https://docs.dataforseo.com/v3/dataforseo_labs-google-bulk_traffic_estimation-live/',
    provider_definition_version: null, estimate, raw_response_retained: false, source_sha256: 'b'.repeat(64) };
}
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: METHOD, can_manage: true, can_collect: true, capabilities: capability,
    targets: [{ scope: 'project', origin: 'https://example.com', hostname: 'example.com', available: true }], targets_truncated: false,
    jobs: [job()], next_before: null, live_verified: false, automatic_repeat: false, actual_traffic: false, ...overrides };
}

async function setup(body: Record<string, unknown> = page()) {
  const api = { trafficPendingRequests: new Map<string, string>(), productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    trafficEstimates: vi.fn(async (_o: number, _p: number, jobId = 0, data?: Record<string, unknown>) => {
      if (data && data['command'] === 'estimate') return { status: 202, body: { project_id: 9, method: METHOD,
        job: { ...job(null, 'queued'), request_key: data['request_key'] } } };
      if (jobId) return { status: 200, body: { project_id: 9, method: METHOD, job: job(evidence({ estimated_monthly_organic_traffic: '1234.5',
        ranking_keyword_count: 72, estimated_paid_equivalent_cost_usd: '987.25', ranking_position_buckets: Object.fromEntries(
          ['pos_1', 'pos_2_3', 'pos_4_10', 'pos_11_20', 'pos_21_30', 'pos_31_40', 'pos_41_50', 'pos_51_60', 'pos_61_70', 'pos_71_80',
            'pos_81_90', 'pos_91_100'].map((key, index) => [key, index < 4 ? 10 - index : 0])) })) } };
      return { status: 200, body };
    }),
    // C22.1j: the server sizes every traffic estimate at 1 unit (`services._usage_request`).
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => ({ status: 200, body: { project_id: 9, estimate: {
      method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00', handler: request['handler'], provider: 'dataforseo_traffic', units: 1,
      fits: false, blocked_by: ['internal_project'], commercial: { available: false, reason: 'trial_unavailable' },
      internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
        used_units: 10, remaining_units: 0, active_jobs: 0, active_job_limit: 5, fits_units: false, fits_active_jobs: true }] }, rules: [] } } as Record<string, unknown> })) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectTraffic);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('Optional modeled traffic estimates', () => {
  it('uses the fixed private traffic-estimate paths', async () => {
    const fetcher = vi.fn(async (_path: string, _options: RequestInit) => ({ status: 200, json: async () => ({}) }));
    const client = new AccountApi({ cookie: 'csrftoken=fixture', defaultView: { fetch: fetcher } } as unknown as Document);
    await client.trafficEstimates(7, 9); await client.trafficEstimates(7, 9, 5); await client.trafficEstimates(7, 9, 0, undefined, { before: '5' });
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/api/organizations/7/projects/9/traffic-estimates/',
      '/api/organizations/7/projects/9/traffic-estimates/jobs/5/', '/api/organizations/7/projects/9/traffic-estimates/?before=5']);
  });

  it('labels the estimate as modeled and shows history without evidence until inspected', async () => {
    const { root } = await setup();
    expect(root.querySelector('h1')?.textContent).toBe('Modeled organic traffic estimates');
    expect(root.textContent).toContain('It is not actual visits, sessions or first-party analytics');
    expect(root.querySelectorAll('.record-list > li.card')).toHaveLength(1);
    expect(root.querySelector('select#traffic-location')?.textContent).toContain('United States');
    expect(root.textContent).not.toContain('Modeled monthly organic clicks');
  });

  it('shows the pending-confirmation state when the operator has not enabled estimates', async () => {
    const { root } = await setup(page({ capabilities: null }));
    expect(root.querySelector('.alert-warning')?.textContent).toContain('Pending confirmation');
    expect(root.querySelector('form')).toBeNull();
  });

  it('rejects responses that claim actual traffic or a different method', async () => {
    for (const body of [page({ actual_traffic: true }), page({ method: 'other' }), page({ jobs: [{ ...job(), selection: { ...selection, location_code: 'x' } }] })]) {
      TestBed.resetTestingModule();
      const { root } = await setup(body);
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('Private traffic estimate history unavailable');
    }
  });

  it('C22.1j: checks usage for the exact estimate input the launch queues, only once the market is chosen and the disclosure ticked', async () => {
    const { api, component, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement, acknowledge = form.querySelector('input[name="acknowledge"]') as HTMLInputElement;
    const change = async () => { form.dispatchEvent(new Event('change')); await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); };
    (form.querySelector('#traffic-target') as HTMLSelectElement).value = 'project:https://example.com';
    (form.querySelector('#traffic-language') as HTMLSelectElement).value = 'en';
    acknowledge.checked = true; await change();
    expect(component.selectionEstimateInput()).toBeNull(); // no reviewed market chosen: the form is invalid
    (form.querySelector('#traffic-location') as HTMLSelectElement).value = '2840';
    acknowledge.checked = false; await change();
    expect(component.selectionEstimateInput()).toBeNull(); // the validator requires `acknowledge_paid_disclosure: true`
    expect(api.projectUsageEstimate).not.toHaveBeenCalled();
    acknowledge.checked = true; await change();
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    // `location_code` is the reviewed market's number, as the validator requires.
    expect(api.projectUsageEstimate.mock.calls[0]).toEqual([7, 9, { handler: 'estimate_organic_traffic', input: selection }]);
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#traffic-usage-check')?.textContent).toContain('This run would reserve 1 usage unit, which does not fit right now'); });
    expect(form.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('traffic-usage-check');
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.trafficEstimates.mock.calls.some((call) => call[3])).toBe(true));
    expect((api.trafficEstimates.mock.calls.find((call) => call[3])![3] as Record<string, unknown>)['estimate']).toEqual(api.projectUsageEstimate.mock.calls[0][2]['input']);
    await vi.waitFor(() => expect(api.trafficPendingRequests.size).toBe(0));
    expect(component.selectionEstimateInput()).toBeNull(); // the post-launch reload clears the check with the form
  });

  it('submits one exact selection with a request key and never retries automatically', async () => {
    const { api, root, fixture } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    (form.querySelector('#traffic-target') as HTMLSelectElement).value = 'project:https://example.com';
    (form.querySelector('#traffic-location') as HTMLSelectElement).value = '2840';
    (form.querySelector('#traffic-language') as HTMLSelectElement).value = 'en';
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await fixture.whenStable(); await vi.waitFor(() => expect(api.trafficEstimates.mock.calls.some(call => call[3])).toBe(true));
    const command = api.trafficEstimates.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect(command['command']).toBe('estimate');
    expect(command['estimate']).toEqual(selection);
    expect(command['revision']).toBe(3);
    expect(typeof command['request_key']).toBe('string');
    await vi.waitFor(() => expect(api.trafficPendingRequests.size).toBe(0));
  });

  it('inspects one estimate with labeled metrics and position bars', async () => {
    const { component, root, fixture } = await setup();
    await component.inspect(5); fixture.detectChanges();
    expect(root.textContent).toContain('Modeled monthly organic clicks');
    expect(root.textContent).toContain('1,234.5');
    expect(root.querySelectorAll('.bar-list > li')).toHaveLength(12);
    expect(root.textContent).toContain('Compare only estimates with the same method, market, language and provider definition');
  });
});
