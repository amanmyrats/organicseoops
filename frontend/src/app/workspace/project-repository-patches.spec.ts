import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectRepositoryPatches } from './project-repository-patches';

const SHA = 'a'.repeat(40);
const source = { commit_sha: SHA, source_sha256: 'b'.repeat(64), source_path: 'app/main.py', source_lines: 40 };
function envelope(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, job_id: 12, method: 'repository-human-patch-review-v1', checks: 'unrun', applicability: 'unverified', source,
    can_manage: true, can_review: true, execution_available: false, grant_id: 3, grant_revision: 1, publication_available: false,
    write_grants: [], events: [], next_before: null, ...overrides };
}

async function setup(body: Record<string, unknown>) {
  const api = { repositoryPendingRequests: new Map<string, string>(), repositoryPatchPendingRequests: new Map<string, string>(),
    productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    repositoryPatches: vi.fn(async () => ({ status: 200, body })), repositoryAnalysis: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9', jobId: '12' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectRepositoryPatches);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.repositoryPatches).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('Repository patch review', () => {
  it('accepts only unrun checks with unverified applicability', async () => {
    const { component } = await setup(envelope());
    expect(component.error()).toBe('');
    for (const overrides of [{ checks: 'passed' }, { applicability: 'verified' }, { method: 'other' }, { job_id: 13 }]) {
      TestBed.resetTestingModule();
      const broken = await setup(envelope(overrides));
      expect(broken.component.error()).toBe('Private patch history unavailable. Refresh current source authority.');
    }
  });

  it('refuses write grants bound to a different commit', async () => {
    const { component } = await setup(envelope({ publication_available: true, write_grants: [{ id: 5, revision: 1, repository_id: 77,
      repository: 'example-org/site', commit_sha: 'c'.repeat(40), source_current: true }] }));
    expect(component.error()).toBe('Private patch history unavailable. Refresh current source authority.');
  });

  it('rejects drafts that claim checks ran', async () => {
    const draft = { id: 1, actor_id: 4, method: 'repository-human-patch-review-v1', checks: 'passed', reason: 'x', created_at: '2026-10-22T10:00:00+00:00',
      kind: 'draft', finding_id: 2, finding_fingerprint: 'd'.repeat(64), diff_sha256: 'e'.repeat(64), origin: 'human_supplied_unverified', ...source };
    const { component } = await setup(envelope({ events: [draft] }));
    expect(component.error()).toBe('Private patch history unavailable. Refresh current source authority.');
  });
});
