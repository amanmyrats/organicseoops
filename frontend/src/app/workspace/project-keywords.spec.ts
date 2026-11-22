import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectKeywords } from './project-keywords';

const METHOD = 'dataforseo-google-keyword-suggestions-v1';
const sample = { engine: 'google', seed: 'seo audit', location_code: 2840, language_code: 'en', origin: 'https://example.com', max_cost_usd: '0.01' };
function job(evidence: unknown = null) {
  return { id: 5, project_id: 9, status: 'succeeded', request_key: 'keyword-key-001', selection: sample,
    source: { revision: 2, limit: 20, location_label: 'United States', language_label: 'English', review_reference: 'P3A12-keywords' },
    source_current: true, created_at: '2026-10-22T10:00:00+00:00', error_category: '', cancel_requested: false, attempted: true,
    reported_cost_usd: '0.01', evidence };
}
const evidence = { method: METHOD, provider: 'dataforseo', provider_task_id: 'task-1', collected_at: '2026-10-22T10:01:00+00:00',
  dimensions: { engine: 'google', seed: 'seo audit', location_code: 2840, language_code: 'en', origin: 'https://example.com' },
  definition_reference: 'https://docs.dataforseo.com/v3/dataforseo_labs-google-keyword_suggestions-live/', definitions_version: METHOD,
  provider_definition_version: null, provider_reported_total: 500, has_more: true, device: null, raw_response_retained: false,
  rows: [{ keyword: 'seo audit tool', search_volume: 880, volume_updated_at: '2026-10-20T10:00:00+00:00',
    monthly_searches: [{ year: 2026, month: 9, search_volume: 900 }], cpc_usd: '4.5', ads_competition: '0.7', keyword_difficulty: 41,
    difficulty_updated_at: null }], source_sha256: 'b'.repeat(64) };
const capability = { provider: 'dataforseo', engine: 'google', revision: 2, limit: 20, locations: { '2840': 'United States' },
  languages: { en: 'English' }, estimated_task_cost_usd: '0.01', reviewed_until: '2026-11-01T00:00:00+00:00', hard_provider_cost_cap: false };
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: METHOD, can_manage: true, can_collect: true, capabilities: capability, origins: ['https://example.com'],
    jobs: [job()], next_before: null, live_verified: false, automatic_repeat: false, automatic_pagination: false, ...overrides };
}

async function setup(body: Record<string, unknown> = page()) {
  const api = { keywordPendingRequests: new Map<string, string>(), productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    keywords: vi.fn(async (_o: number, _p: number, jobId = 0, data?: Record<string, unknown>) => {
      if (data && data['command'] === 'discover') return { status: 202, body: { project_id: 9, method: METHOD,
        job: { ...job(), status: 'queued', request_key: data['request_key'] } } };
      if (jobId) return { status: 200, body: { project_id: 9, method: METHOD, job: job(evidence) } };
      return { status: 200, body };
    }),
    // C22.1j: the server sizes every discovery at 1 unit (`services._usage_request`).
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => ({ status: 200, body: { project_id: 9, estimate: {
      method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00', handler: request['handler'], provider: 'dataforseo_keywords', units: 1,
      fits: false, blocked_by: ['internal_project'], commercial: { available: false, reason: 'trial_unavailable' },
      internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
        used_units: 10, remaining_units: 0, active_jobs: 0, active_job_limit: 5, fits_units: false, fits_active_jobs: true }] }, rules: [] } } as Record<string, unknown> })) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectKeywords);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('External keyword discovery', () => {
  it('separates provider estimates from Ads competition and first-party data', async () => {
    const { root } = await setup();
    expect(root.textContent).toContain('Ads competition is a separate 0–1 advertising metric');
    expect(root.querySelector('#keyword-location')?.textContent).toContain('United States');
  });

  it('submits one explicitly acknowledged discovery', async () => {
    const { api, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    (form.querySelector('#keyword-seed') as HTMLInputElement).value = ' seo audit ';
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.keywords.mock.calls.some(call => call[3])).toBe(true));
    const command = api.keywords.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect(command['acknowledge_paid_disclosure']).toBe(true);
    expect(command['command']).toBe('discover');
    expect(command['sample']).toEqual(sample);
  });

  it('C22.1j: checks usage for the exact sample the launch queues, only once the form is valid and acknowledged', async () => {
    const { api, component, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement, seed = form.querySelector('#keyword-seed') as HTMLInputElement;
    const acknowledge = form.querySelector('input[name="acknowledge"]') as HTMLInputElement;
    const change = async () => { form.dispatchEvent(new Event('change')); await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); };
    seed.value = ' seo audit '; await change();
    expect(component.selectionEstimateInput()).toBeNull(); // disclosure not ticked: the form is invalid
    seed.value = '   '; acknowledge.checked = true; await change();
    expect(component.selectionEstimateInput()).toBeNull(); // `required` accepts spaces; the launch refuses a blank seed
    expect(api.projectUsageEstimate).not.toHaveBeenCalled();
    seed.value = ' seo audit '; await change();
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    expect(api.projectUsageEstimate.mock.calls[0]).toEqual([7, 9, { handler: 'discover_external_keywords', input: sample }]);
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#keyword-usage-check')?.textContent).toContain('This run would reserve 1 usage unit, which does not fit right now'); });
    expect(form.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('keyword-usage-check');
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.keywords.mock.calls.some((call) => call[3])).toBe(true));
    expect((api.keywords.mock.calls.find((call) => call[3])![3] as Record<string, unknown>)['sample']).toEqual(api.projectUsageEstimate.mock.calls[0][2]['input']);
    await vi.waitFor(() => expect(api.keywordPendingRequests.size).toBe(0));
    expect(component.selectionEstimateInput()).toBeNull(); // the post-launch reload clears the check with the form
  });

  it('inspects estimates in a labeled table and rejects malformed difficulty', async () => {
    const { api, component, root, fixture } = await setup();
    await component.inspect(5); fixture.detectChanges();
    expect(root.querySelector('caption')?.textContent).toContain('not first-party measurements');
    expect(root.querySelector('tbody td')?.textContent).toBe('seo audit tool');
    api.keywords.mockImplementationOnce(async () => ({ status: 200, body: { project_id: 9, method: METHOD,
      job: job({ ...evidence, rows: [{ ...evidence.rows[0], keyword_difficulty: 140 }] }) } }));
    await component.inspect(5); fixture.detectChanges();
    expect(root.querySelector('caption')).toBeNull();
  });

  it('shows the separate Labs review requirement when disabled', async () => {
    const { root } = await setup(page({ capabilities: null }));
    expect(root.querySelector('form')).toBeNull();
  });
});
