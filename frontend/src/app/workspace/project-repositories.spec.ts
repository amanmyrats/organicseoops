import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectRepositories } from './project-repositories';

const SHA = 'a'.repeat(40);
const connection = { id: 3, project_id: 9, repository: 'example-org/site', repository_id: 77, commit_sha: SHA, state: 'active',
  revision: 1, expires_at: '2026-10-22T18:00:00+00:00', source_current: true, created_at: '2026-10-22T10:00:00+00:00', purpose: 'primary',
  can_report_revoked: false, revocation_evidence: '', permissions: { contents: 'read', metadata: 'read' } };
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: 'github-readonly-consent-v1', can_manage: true, application_configured: true, analysis_available: true,
    publication_configured: false, connections: [connection], next_before: null, unknown_exchanges: [], has_more_unknown: false, ...overrides };
}

async function setup(body: Record<string, unknown> = page(), authorization = `https://github.com/login/oauth/authorize?scope=offline_access&code_challenge_method=S256&state=x`) {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    repositoryConnections: vi.fn(async () => ({ status: 200, body })),
    repositoryConsent: vi.fn(async (_o: number, _p: number, _data: Record<string, unknown>, _write: boolean) =>
      ({ status: 200, body: { project_id: 9, authorization_url: authorization } as Record<string, unknown> })),
    repositoryDisconnect: vi.fn(), reauthenticate: vi.fn(), repositoryReportRevoked: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectRepositories);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.repositoryConnections).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

function consentForm(purpose = 'primary') {
  const form = document.createElement('form');
  form.innerHTML = `<input name="repository" value="example-org/site"><input name="repository_id" value="77">
    <input name="commit_sha" value="${SHA}"><input name="purpose" value="${purpose}"><input type="checkbox" name="acknowledge" checked>`;
  return { preventDefault() {}, target: form } as unknown as Event;
}

describe('Repository connections', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects connections whose permissions exceed their purpose', async () => {
    const { root } = await setup(page({ connections: [{ ...connection, permissions: { contents: 'write', metadata: 'read' } }] }));
    expect(root.textContent).toContain('Repository connections unavailable');
  });

  it('sends the read-only acknowledgement and follows only the GitHub PKCE dialog', async () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    const { api, component } = await setup();
    await component.connect(consentForm());
    expect(api.repositoryConsent).toHaveBeenCalledWith(7, 9, { repository: 'example-org/site', repository_id: 77, commit_sha: SHA,
      acknowledge_read_only_access: true }, false);
    expect(assign).toHaveBeenCalledOnce();
    TestBed.resetTestingModule(); assign.mockClear();
    const unsafe = await setup(page(), 'https://github.com/login/oauth/authorize?scope=repo&code_challenge_method=S256');
    await unsafe.component.connect(consentForm());
    expect(assign).not.toHaveBeenCalled();
  });

  it('refuses write consent until publication is configured', async () => {
    const { api, component } = await setup();
    await component.connect(consentForm('write'));
    expect(api.repositoryConsent).not.toHaveBeenCalled();
    expect(component.error()).toContain('Consent was not confirmed');
  });
});
