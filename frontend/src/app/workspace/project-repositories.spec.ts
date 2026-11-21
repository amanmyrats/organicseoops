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
    publication_configured: false, issues_configured: false, connections: [connection], next_before: null, unknown_exchanges: [], has_more_unknown: false, ...overrides };
}
const issuesConnection = { ...connection, id: 4, commit_sha: '', purpose: 'issues', permissions: { issues: 'write', metadata: 'read' } };

async function setup(body: Record<string, unknown> = page(), authorization = `https://github.com/login/oauth/authorize?scope=offline_access&code_challenge_method=S256&state=x`) {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    repositoryConnections: vi.fn(async () => ({ status: 200, body })),
    repositoryConsent: vi.fn(async (_o: number, _p: number, _data: Record<string, unknown>, _write: boolean) =>
      ({ status: 200, body: { project_id: 9, authorization_url: authorization } as Record<string, unknown> })),
    repositoryIssuesConsent: vi.fn(async (_o: number, _p: number, _data: Record<string, unknown>) =>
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

  it('shows issues connections as issue creation without code access and rejects any extra permission', async () => {
    const { root } = await setup(page({ connections: [issuesConnection, connection],
      unknown_exchanges: [{ id: 5, repository: 'example-org/site', repository_id: 77, commit_sha: '', purpose: 'issues', can_report_revoked: false }] }));
    const rows = Array.from(root.querySelectorAll('.record-list li'), (li) => li.textContent ?? '');
    expect(rows[0]).toContain('issue creation scope (no code access)');
    expect(rows[0]).toContain('No commit bound (no code access). Credential expiry');
    expect(rows[1]).toContain(`Commit ${SHA}. Credential expiry`);
    expect(rows[0]).not.toContain('read-only scope');
    expect(rows[1]).toContain('read-only scope');
    expect(rows[2]).toContain('issue creation scope (no code access)');
    TestBed.resetTestingModule();
    for (const bad of [{ ...issuesConnection, permissions: { issues: 'write', metadata: 'read', contents: 'read' } },
      { ...issuesConnection, commit_sha: SHA }, { ...connection, permissions: { contents: 'read', metadata: 'read', issues: 'write' } }]) {
      const rejected = await setup(page({ connections: [bad] }));
      expect(rejected.root.textContent).toContain('Repository connections unavailable');
      TestBed.resetTestingModule();
    }
    const unflagged = await setup({ ...page(), issues_configured: undefined });
    expect(unflagged.root.textContent).toContain('Repository connections unavailable');
  });

  it('connects issues through its own consent route with the exact body and no commit, only when configured', async () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    const off = await setup();
    await off.component.connect(consentForm('issues'));
    expect(off.api.repositoryIssuesConsent).not.toHaveBeenCalled();
    expect(off.root.textContent).toContain('issue creation is off');
    TestBed.resetTestingModule();
    const { api, component, fixture, root } = await setup(page({ application_configured: false, issues_configured: true, connections: [] }));
    expect(component.purpose()).toBe('issues');
    expect(root.querySelector<HTMLOptionElement>('option[value="primary"]')?.disabled).toBe(true);
    expect(root.querySelector('#repository-commit')).toBeNull();
    expect(root.querySelector('button[type="submit"]')?.textContent).toContain('issue creation');
    await component.connect(consentForm('issues'));
    expect(api.repositoryIssuesConsent).toHaveBeenCalledWith(7, 9, { repository: 'example-org/site', repository_id: 77,
      acknowledge_issue_creation_access: true });
    expect(api.repositoryConsent).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledOnce();
    await component.connect(consentForm('primary'));
    await component.connect(consentForm('write'));
    expect(api.repositoryConsent).not.toHaveBeenCalled();
    fixture.detectChanges();
    TestBed.resetTestingModule();
    const noPrimary = await setup(page({ application_configured: false, publication_configured: true, issues_configured: true }));
    expect(noPrimary.root.querySelector<HTMLOptionElement>('option[value="write"]')?.disabled).toBe(true);
    await noPrimary.component.connect(consentForm('write'));
    expect(noPrimary.api.repositoryConsent).not.toHaveBeenCalled();
  });
});
