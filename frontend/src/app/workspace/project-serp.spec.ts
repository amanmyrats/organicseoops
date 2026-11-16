import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectSerp } from './project-serp';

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
});
