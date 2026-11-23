import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectBing } from './project-bing';

const METHOD = 'bing-webmaster-stats-v1';
const grant = { id: 4, origin: 'https://example.com', kind: 'api_key', state: 'active', revision: 1, site_url: 'https://example.com/',
  expires_at: null, refresh_unknown: false, created_at: '2026-10-20T10:00:00+00:00', suggested_start: '2026-10-01',
  suggested_end: '2026-10-19', cursor: null };
function access(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, can_manage: true, enabled: true, oauth_configured: false, origins: ['https://example.com'],
    remote_access_removal: 'customer_removes_app_in_bing', has_more: false, max_window_days: 31, local_history_days: 180,
    query_row_limit: 50, unknown_exchanges: [], grants: [grant], ...overrides };
}
const sync = { id: 8, project_id: 9, grant_id: 4, status: 'partially_succeeded', created_at: '2026-10-22T10:00:00+00:00',
  error_category: 'partial_coverage', date_start: '2026-10-01', date_end: '2026-10-02', source_current: true, cancel_requested: false, evidence: null };
const evidence = { method: METHOD, provider: 'bing_webmaster', origin: 'https://example.com', site_url: 'https://example.com/',
  credential_kind: 'api_key', date_start: '2026-10-01', date_end: '2026-10-02', calendar: 'provider_returned_timestamp_offset',
  coverage: 'provider_reported_not_guaranteed_complete_or_final', query_grain: 'bing_reporting_period_not_daily', query_row_limit: 50,
  complete_window: false, sections: { traffic: 'available', queries: 'unavailable_provider_unavailable', crawl: 'available', sitemaps: 'available' },
  traffic: [{ date: '2026-10-01', source_timestamp: '/Date(1)/', clicks: 5, impressions: 70 }], queries: [], query_rows_in_window: null,
  crawl: [], sitemaps: [] };

async function setup(grants: Record<string, unknown> = access(), jobs: unknown[] = [sync]) {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    bingGrants: vi.fn(async () => ({ status: 200, body: grants })),
    bingSyncs: vi.fn(async (_o: number, _p: number, jobId = 0) => jobId
      ? { status: 200, body: { project_id: 9, job: { ...sync, evidence } } as Record<string, unknown> }
      : { status: 200, body: { project_id: 9, method: METHOD, jobs, next_before: null } as Record<string, unknown> }),
    reauthenticate: vi.fn(), connectBingApiKey: vi.fn(), startBingConsent: vi.fn(), disconnectBingGrant: vi.fn(),
    reportBingExchangeRevoked: vi.fn(),
    startBingSync: vi.fn(async () => ({ status: 202, body: { project_id: 9, job: { ...sync, id: 12, status: 'queued', error_category: '' } } as Record<string, unknown> })),
    estimateCalls: [] as Record<string, unknown>[],
    async projectUsageEstimate(_org: number, project: number, request: Record<string, unknown>) {
      this.estimateCalls.push(structuredClone(request));
      return { status: 200, body: { project_id: project, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-23T10:00:00+00:00',
        handler: request['handler'], provider: 'source_import', units: 1, fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
        internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
          used_units: 2, remaining_units: 8, active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true }] }, rules: [] } } as Record<string, unknown> };
    } };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectBing);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.bingSyncs).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('Bing Webmaster statistics', () => {
  it('labels the connector off until the operator enables it', async () => {
    const { root } = await setup(access({ enabled: false, grants: [] }), []);
    expect(root.textContent).toContain('Pending confirmation');
    expect(root.textContent).toContain('No Bing access connected');
  });

  it('shows an active grant and history without evidence', async () => {
    const { root } = await setup();
    expect(root.textContent).toContain('https://example.com');
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('inspects partial coverage with unavailable sections kept distinct from zero', async () => {
    const { component, root, fixture } = await setup();
    await component.inspect(8); fixture.detectChanges();
    expect(root.textContent).toContain('Partial provider coverage');
    expect([...root.querySelectorAll('.badge.is-warning')].map(badge => badge.textContent?.trim())).toEqual(['Queries: unavailable']);
  });

  it('C22.1n/C22.1q checks the pre-filled and the drafted sync window per grant and withdraws it outside the validator', async () => {
    const { api, component, fixture, root } = await setup();
    const form = root.querySelector('#bing-start-4')!.closest('form') as HTMLFormElement;
    const start = form.elements.namedItem('start') as HTMLInputElement, end = form.elements.namedItem('end') as HTMLInputElement;
    const change = (node: HTMLElement) => { node.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges(); };
    const fits = () => vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#bing-usage-check-4')?.textContent).toContain('This run would reserve 1 usage unit and fits'); });
    // C22.1q: the pre-filled suggested window is checked at open, before any field changes.
    const suggested = { grant_id: 4, date_start: '2026-10-01', date_end: '2026-10-19' };
    await vi.waitFor(() => { fixture.detectChanges(); expect(component.syncEstimateInput(grant as never)).toEqual(suggested); });
    await vi.waitFor(() => expect(api.estimateCalls).toHaveLength(1));
    expect(api.estimateCalls[0]).toEqual({ handler: 'sync_bing_webmaster', input: suggested }); await fits();
    end.value = '2026-11-01'; change(end); expect(component.syncEstimateInput(grant as never)).toBeNull(); // 32 inclusive days
    end.value = '2026-10-31'; change(end);
    const input = { grant_id: 4, date_start: '2026-10-01', date_end: '2026-10-31' };
    expect(component.syncEstimateInput(grant as never)).toEqual(input);
    expect(component.syncEstimateInput({ ...grant, refresh_unknown: true } as never)).toBeNull();
    expect(component.syncEstimateInput({ ...grant, state: 'verifying' } as never)).toBeNull();
    await vi.waitFor(() => expect(api.estimateCalls).toHaveLength(2));
    expect(api.estimateCalls[1]).toEqual({ handler: 'sync_bing_webmaster', input }); await fits();
    expect(root.querySelector('button[aria-describedby=bing-usage-check-4]')?.textContent).toContain('Request sync · 1 internal unit');
    start.value = '2026-11-01'; change(start); expect(component.syncEstimateInput(grant as never)).toBeNull(); // end before start
    start.value = '2026-10-01'; change(start); expect(component.syncEstimateInput(grant as never)).toEqual(input);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.startBingSync).toHaveBeenCalledOnce());
    const [, , sent] = api.startBingSync.mock.calls[0] as unknown as [number, number, Record<string, unknown>];
    const { revision, request_key, ...body } = sent;
    expect(revision).toBe(1); expect(typeof request_key).toBe('string'); expect(body).toEqual(input);
    await vi.waitFor(() => expect(component.message()).toContain('Sync recorded'));
    // The launch's reload clears every draft, then drafts the shown form again from the dates it holds.
    await vi.waitFor(() => {
      fixture.detectChanges(); const shown = root.querySelector<HTMLInputElement>('#bing-end-4')!;
      expect(component.syncEstimateInput(grant as never)).toEqual({ ...input, date_end: shown.value });
    });
    TestBed.resetTestingModule();
    const viewer = await setup(access({ can_manage: false }));
    expect(viewer.root.querySelector('#bing-start-4')).toBeNull(); expect(viewer.root.querySelector('app-usage-estimate')).toBeNull();
  });

  it('rejects malformed history', async () => {
    const { root } = await setup(access(), [{ ...sync, evidence: { traffic: [] } }]);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Bing access or history is unavailable');
  });
});
