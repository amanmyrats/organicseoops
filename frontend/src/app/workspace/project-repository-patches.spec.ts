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
    repositoryPatches: vi.fn(async () => ({ status: 200, body })),
    repositoryAnalysis: vi.fn(async (_o: number, _p: number, _job: number, data?: Record<string, unknown>) => ({ status: 202,
      body: { job: { id: 30, project_id: 9, operation: data?.['operation'], request_key: data?.['request_key'] } } as Record<string, unknown> })),
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => {
      const input = request['input'] as Record<string, unknown>, segments = (path: unknown) => String(path).split('/').length;
      const units = input['operation'] === 'reviewed_python_patch_checks'
        ? 9 + [input['source_path'], input['check_path'], ...(input['support_paths'] as string[])].reduce((sum: number, path) => sum + segments(path) + 1, 0)
        : 35 + segments(input['source_path']);
      return { status: 200, body: { project_id: 9, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-23T12:00:00+00:00',
        handler: request['handler'], provider: 'repository_analysis', units, fits: true, blocked_by: [],
        commercial: { available: false, reason: 'trial_unavailable' },
        internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [] }, rules: [] } } as Record<string, unknown> };
    }) };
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

  it('C22.1i: estimates exactly the check-script and publication inputs the launches queue', async () => {
    const base = { actor_id: 4, method: 'repository-human-patch-review-v1', checks: 'unrun', reason: 'x', created_at: '2026-11-23T10:00:00+00:00' };
    const draft = { ...base, id: 1, kind: 'draft', finding_id: 2, finding_fingerprint: 'd'.repeat(64), diff_sha256: 'e'.repeat(64),
      origin: 'human_supplied_unverified', diff: '--- a/app/main.py\n', ...source };
    const review = { ...base, id: 2, kind: 'review', draft_id: 1, expected_review_id: null, decision: 'approved_for_manual_handoff', reviewer_current: true };
    const { api, fixture, component, root } = await setup(envelope({ execution_available: true, publication_available: true, draft, review,
      write_grants: [{ id: 5, revision: 1, repository_id: 77, repository: 'example-org/site', commit_sha: SHA, source_current: true }] }));
    await component.inspect(1); fixture.detectChanges();
    const change = (element: HTMLInputElement | HTMLSelectElement, value: string | boolean) => {
      if (typeof value === 'boolean') (element as HTMLInputElement).checked = value; else element.value = value;
      element.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges();
    };
    const launched = () => {
      const { command, request_key: key, ...input } = api.repositoryAnalysis.mock.calls.at(-1)![3] as Record<string, unknown>;
      expect([command, typeof key]).toEqual(['analyze', 'string']);
      return input;
    };

    const check = root.querySelector('#repository-check-entry')!.closest('form') as HTMLFormElement;
    change(check.querySelector<HTMLInputElement>('#repository-check-entry')!, 'tests/check.py');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(api.projectUsageEstimate).not.toHaveBeenCalled(); // execution not authorized yet
    change(check.querySelector<HTMLInputElement>('input[name="execute"]')!, true);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    const checkEstimate = api.projectUsageEstimate.mock.calls[0];
    expect([checkEstimate[0], checkEstimate[1], checkEstimate[2]['handler']]).toEqual([7, 9, 'analyze_repository']);
    expect(check.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('check-usage-check');
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#check-usage-check')?.textContent).toContain('This run would reserve 15 usage units'); });
    await component.runChecks({ preventDefault() {}, target: check } as unknown as SubmitEvent);
    expect(checkEstimate[2]['input']).toEqual(launched());
    expect(launched()).toEqual(expect.objectContaining({ operation: 'reviewed_python_patch_checks', check_path: 'tests/check.py', support_paths: [] }));
    expect(component.checkEstimateInput()).toBeNull(); // the launch reset the form, so the line goes with it

    const publication = root.querySelector('#publication-check-job')!.closest('form') as HTMLFormElement;
    change(publication.querySelector<HTMLInputElement>('#publication-check-job')!, '31');
    change(publication.querySelector<HTMLSelectElement>('#publication-write-grant')!, '5');
    change(publication.querySelector<HTMLInputElement>('#publication-base')!, 'main');
    change(publication.querySelector<HTMLInputElement>('input[name="publish"]')!, true);
    expect(component.publicationEstimateInput()).toBeNull(); // repository automation not authorized yet
    change(publication.querySelector<HTMLInputElement>('input[name="automation"]')!, true);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#publication-usage-check')?.textContent).toContain('This run would reserve 37 usage units'); });
    await component.publish({ preventDefault() {}, target: publication } as unknown as SubmitEvent);
    expect(api.projectUsageEstimate.mock.calls[1][2]['input']).toEqual(launched());
    expect(launched()).toEqual(expect.objectContaining({ operation: 'reviewed_python_patch_publication', check_job_id: 31, write_grant_id: 5,
      write_grant_revision: 1, base_branch: 'main' }));
    expect(component.publicationEstimateInput()).toBeNull();
  });
});
