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
    reportBingExchangeRevoked: vi.fn(), startBingSync: vi.fn() };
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

  it('rejects malformed history', async () => {
    const { root } = await setup(access(), [{ ...sync, evidence: { traffic: [] } }]);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Bing access or history is unavailable');
  });
});
