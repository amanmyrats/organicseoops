import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectRepositoryAnalysis } from './project-repository-analysis';

const grant = { id: 3, revision: 1, repository: 'example-org/site', repository_id: 77, commit_sha: 'a'.repeat(40),
  expires_at: '2026-10-22T18:00:00+00:00', source_current: true };
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: 'repository-root-manifests-v1', available: true, advisories_available: false, patch_available: false,
    can_manage: true, can_collect: true, grants: [grant], jobs: [], next_before: null, next_grant_before: null, ...overrides };
}

async function setup(body: Record<string, unknown> = page()) {
  const api = { repositoryPendingRequests: new Map<string, string>(), productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    repositoryAnalysis: vi.fn(async (_o: number, _p: number, _job = 0, data?: Record<string, unknown>) => data
      ? { status: 409, body: {} as Record<string, unknown> } : { status: 200, body }),
    projectAITextCatalog: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectRepositoryAnalysis);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.repositoryAnalysis).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

function form(fields: Record<string, string>) {
  const element = document.createElement('form');
  element.innerHTML = Object.entries(fields).map(([name, value]) => `<input name="${name}" value="${value}">`).join('');
  return { preventDefault() {}, target: element } as unknown as Event;
}

describe('Repository analysis requests', () => {
  it('sends the exact acknowledged selection and keeps an unconfirmed request key for lookup', async () => {
    const { api, component } = await setup();
    await component.submit(form({ grant: '3', acknowledge: 'on', operation: 'root_dependency_inventory' }));
    const body = api.repositoryAnalysis.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect(body).toEqual(expect.objectContaining({ command: 'analyze', grant_id: 3, grant_revision: 1, operation: 'root_dependency_inventory',
      acknowledge_read_only_analysis: true }));
    expect(body['source_path']).toBeUndefined();
    expect(api.repositoryPendingRequests.size).toBe(1);
    expect(component.error()).toContain('Analysis request unconfirmed');
  });

  it('validates selected Python paths before any request', async () => {
    const { api, component } = await setup();
    await component.submit(form({ grant: '3', acknowledge: 'on', operation: 'selected_python_call_observations', source_path: '../x.py' }));
    expect(api.repositoryAnalysis.mock.calls.some(call => call[3])).toBe(false);
    expect(component.error()).toContain('Select a relative .py path');
  });

  it('does not submit while analysis is unavailable or unacknowledged', async () => {
    const unavailable = await setup(page({ available: false }));
    await unavailable.component.submit(form({ grant: '3', acknowledge: 'on', operation: 'root_dependency_inventory' }));
    expect(unavailable.api.repositoryAnalysis.mock.calls.some(call => call[3])).toBe(false);
    TestBed.resetTestingModule();
    const { api, component } = await setup();
    await component.submit(form({ grant: '3', operation: 'root_dependency_inventory' }));
    expect(api.repositoryAnalysis.mock.calls.some(call => call[3])).toBe(false);
  });
});
