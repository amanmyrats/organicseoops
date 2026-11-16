import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectYandex } from './project-yandex';

const importPage = { project_id: 9, method: 'yandex-query-url-csv-v1', can_import: true, origins: ['https://example.com'],
  jobs: [{ id: 5, project_id: 9, handler: 'import_yandex_webmaster_csv', status: 'succeeded', created_at: '2026-10-22T10:00:00+00:00',
    updated_at: '2026-10-22T10:00:01+00:00', error_category: '', source_current: true, cancel_requested: false, evidence: null }], next_before: null };
const consent = { project_id: 9, can_manage: true, application_configured: true, has_more: false, grants: [], unknown_exchanges: [] };

async function setup(authorization = 'https://oauth.yandex.ru/authorize?scope=webmaster%3Ahostinfo&code_challenge_method=S256&state=x') {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    yandexImports: vi.fn(async () => ({ status: 200, body: importPage as unknown as Record<string, unknown> })),
    yandexGrants: vi.fn(async () => ({ status: 200, body: consent as unknown as Record<string, unknown> })),
    startYandexConsent: vi.fn(async () => ({ status: 200, body: { authorization_url: authorization } as Record<string, unknown> })),
    yandexSyncs: vi.fn(async () => ({ status: 200, body: { project_id: 9, method: 'yandex-site-history-v1', jobs: [], next_before: null } as Record<string, unknown> })),
    startYandexSync: vi.fn(), revokeYandexGrant: vi.fn(), reauthenticate: vi.fn(), reportYandexRefreshRevoked: vi.fn(),
    reportYandexExchangeRevoked: vi.fn(), uploadYandex: vi.fn() };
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
});
