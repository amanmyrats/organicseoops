import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { By } from '@angular/platform-browser';
import { ProjectYandex } from './project-yandex';
import { ProjectYandexSync } from './project-yandex-sync';

const importPage = { project_id: 9, method: 'yandex-query-url-csv-v1', can_import: true, origins: ['https://example.com'],
  jobs: [{ id: 5, project_id: 9, handler: 'import_yandex_webmaster_csv', status: 'succeeded', created_at: '2026-10-22T10:00:00+00:00',
    updated_at: '2026-10-22T10:00:01+00:00', error_category: '', source_current: true, cancel_requested: false, evidence: null }], next_before: null };
const consent = { project_id: 9, can_manage: true, application_configured: true, has_more: false, grants: [], unknown_exchanges: [] };

const syncGrant = { id: 4, origin: 'https://example.com', revision: 2, state: 'active', refresh_unknown: false, can_report_refresh_revoked: false,
  suggested_start: '2026-10-01', suggested_end: '2026-10-19', cursor: null, scope: 'webmaster:hostinfo', expires_at: '2027-01-01T00:00:00+00:00' };

async function setup(authorization = 'https://oauth.yandex.ru/authorize?scope=webmaster%3Ahostinfo&code_challenge_method=S256&state=x',
  grants: unknown = consent) {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    yandexImports: vi.fn(async () => ({ status: 200, body: importPage as unknown as Record<string, unknown> })),
    yandexGrants: vi.fn(async () => ({ status: 200, body: grants as Record<string, unknown> })),
    startYandexConsent: vi.fn(async () => ({ status: 200, body: { authorization_url: authorization } as Record<string, unknown> })),
    yandexSyncs: vi.fn(async () => ({ status: 200, body: { project_id: 9, method: 'yandex-site-history-v1', jobs: [], next_before: null } as Record<string, unknown> })),
    startYandexSync: vi.fn(async () => ({ status: 202, body: { project_id: 9, job: { id: 12, project_id: 9, grant_id: 4, status: 'queued',
      created_at: '2026-11-23T10:00:00+00:00', date_start: '2026-10-01', date_end: '2026-10-31', source_current: true, error_category: '',
      cancel_requested: false, evidence: null } } as Record<string, unknown> })),
    revokeYandexGrant: vi.fn(), reauthenticate: vi.fn(), reportYandexRefreshRevoked: vi.fn(),
    reportYandexExchangeRevoked: vi.fn(), uploadYandex: vi.fn(),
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
  const fixture = TestBed.createComponent(ProjectYandex);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.yandexGrants).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

function originForm() {
  const form = document.createElement('form');
  form.innerHTML = '<input name="origin" value="https://example.com">';
  return { preventDefault() {}, target: form } as unknown as Event;
}

describe('Yandex Webmaster imports and consent', () => {
  afterEach(() => vi.restoreAllMocks());

  it('loads import history and consent state for configured origins', async () => {
    const { component, root } = await setup();
    expect(component.consent()?.can_manage).toBe(true);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('follows only the exact Yandex PKCE authorization dialog', async () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    for (const bad of ['https://oauth.yandex.ru.evil.example/authorize?scope=webmaster%3Ahostinfo&code_challenge_method=S256',
                       'https://oauth.yandex.ru/authorize?scope=webmaster%3Ahostinfo&code_challenge_method=plain',
                       'https://oauth.yandex.ru/authorize?scope=login%3Ainfo&code_challenge_method=S256']) {
      TestBed.resetTestingModule();
      const { component } = await setup(bad);
      await component.connect(originForm());
      expect(assign).not.toHaveBeenCalled();
      expect(component.error()).toContain('Consent could not be started');
    }
    TestBed.resetTestingModule();
    const { component } = await setup();
    await component.connect(originForm());
    expect(assign).toHaveBeenCalledOnce();
  });

  it('C22.1n/C22.1q checks the pre-filled and the drafted Yandex sync window and withdraws it outside the validator', async () => {
    const { api, fixture, root } = await setup(undefined, { ...consent, grants: [syncGrant] });
    const sync = fixture.debugElement.query(By.directive(ProjectYandexSync)).componentInstance as ProjectYandexSync;
    const form = root.querySelector('#yandex-sync-start-4')!.closest('form') as HTMLFormElement;
    const start = form.elements.namedItem('start') as HTMLInputElement, end = form.elements.namedItem('end') as HTMLInputElement;
    const change = (node: HTMLElement) => { node.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges(); };
    const fits = () => vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#yandex-sync-usage-check-4')?.textContent).toContain('This run would reserve 1 usage unit and fits'); });
    // C22.1q: the pre-filled suggested window is checked at open, before any field changes.
    const suggested = { grant_id: 4, date_start: '2026-10-01', date_end: '2026-10-19' };
    await vi.waitFor(() => { fixture.detectChanges(); expect(sync.syncEstimateInput(syncGrant)).toEqual(suggested); });
    await vi.waitFor(() => expect(api.estimateCalls).toHaveLength(1));
    expect(api.estimateCalls[0]).toEqual({ handler: 'sync_yandex_webmaster', input: suggested }); await fits();
    end.value = '2026-11-01'; change(end); expect(sync.syncEstimateInput(syncGrant)).toBeNull(); // 32 inclusive days
    end.value = '2026-10-31'; change(end);
    const input = { grant_id: 4, date_start: '2026-10-01', date_end: '2026-10-31' };
    expect(sync.syncEstimateInput(syncGrant)).toEqual(input);
    expect(sync.syncEstimateInput({ ...syncGrant, refresh_unknown: true })).toBeNull();
    sync.canManage = false; expect(sync.syncEstimateInput(syncGrant)).toBeNull(); // below MANAGE_PROJECT nothing is shown
    sync.canManage = true; expect(sync.syncEstimateInput(syncGrant)).toEqual(input);
    await vi.waitFor(() => expect(api.estimateCalls).toHaveLength(2));
    expect(api.estimateCalls[1]).toEqual({ handler: 'sync_yandex_webmaster', input }); await fits();
    expect(root.querySelector('button[aria-describedby=yandex-sync-usage-check-4]')?.textContent).toContain('Request one bounded sync');
    start.value = '2026-11-01'; change(start); expect(sync.syncEstimateInput(syncGrant)).toBeNull(); // end before start
    start.value = '2026-10-01'; change(start); expect(sync.syncEstimateInput(syncGrant)).toEqual(input);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.startYandexSync).toHaveBeenCalledOnce());
    const [, , sent] = api.startYandexSync.mock.calls[0] as unknown as [number, number, Record<string, unknown>];
    const { revision, request_key, ...body } = sent;
    expect(revision).toBe(2); expect(typeof request_key).toBe('string'); expect(body).toEqual(input);
    await vi.waitFor(() => expect(sync.message()).toContain('Sync recorded'));
    // The launch's reload clears every draft; the kept form is drafted again from the dates it still shows, not the suggested ones.
    expect(end.value).toBe('2026-10-31');
    await vi.waitFor(() => { fixture.detectChanges(); expect(sync.syncEstimateInput(syncGrant)).toEqual(input); });
    // Hidden clears the drafts; visible again drafts the kept form.
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    sync.hidden(); expect(sync.syncEstimateInput(syncGrant)).toBeNull();
    hidden.mockReturnValue(false); sync.hidden(); expect(sync.syncEstimateInput(syncGrant)).toEqual(input);
  });
});
