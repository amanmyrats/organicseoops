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
    projectAITextCatalog: vi.fn(),
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => {
      const input = request['input'] as Record<string, unknown>, path = input['source_path'];
      return { status: 200, body: { project_id: 9, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00',
        handler: request['handler'], provider: 'repository_analysis', units: typeof path === 'string' ? 10 + path.split('/').length : 13,
        fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
        internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [] }, rules: [] } } as Record<string, unknown> };
    }) };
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

  it('C22.1d: estimates exactly the analysis input the launch queues, only once the consent is acknowledged', async () => {
    const { api, fixture, component, root } = await setup();
    const selection = root.querySelector('form') as HTMLFormElement;
    const change = (element: Element) => { element.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges(); };
    const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 500)); fixture.detectChanges(); };
    const grantField = selection.querySelector<HTMLSelectElement>('#analysis-grant')!; grantField.value = '3'; change(grantField);
    await settle();
    expect(api.projectUsageEstimate).not.toHaveBeenCalled(); // consent not acknowledged yet
    const acknowledge = () => {
      const box = selection.querySelector<HTMLInputElement>('input[name="acknowledge"]')!; box.checked = true; change(box);
    };
    acknowledge();
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    const [organizationId, projectId, inventory] = api.projectUsageEstimate.mock.calls[0];
    expect([organizationId, projectId, inventory['handler']]).toEqual([7, 9, 'analyze_repository']);
    expect(inventory['input']).toEqual({ grant_id: 3, grant_revision: 1, operation: 'root_dependency_inventory', acknowledge_read_only_analysis: true });
    expect(selection.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('analysis-usage-check');
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#analysis-usage-check')?.textContent).toContain('This run would reserve 13 usage units'); });

    // Switching the operation unticks the consent, so the previous estimate is withdrawn and nothing new is sent.
    const operation = selection.querySelector<HTMLSelectElement>('#analysis-operation')!; operation.value = 'selected_python_call_observations'; change(operation);
    await settle();
    expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1);
    expect(component.analysisEstimateInput()).toBeNull();
    expect(root.querySelector('#analysis-usage-check')?.textContent).not.toContain('13 usage units');
    selection.querySelector<HTMLInputElement>('#analysis-source-path')!.value = 'src/views.py';
    acknowledge();
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(2));
    const source = api.projectUsageEstimate.mock.calls[1][2];
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#analysis-usage-check')?.textContent).toContain('This run would reserve 12 usage units'); });
    await component.submit({ preventDefault() {}, target: selection } as unknown as Event);
    const { command, request_key: key, ...launched } = api.repositoryAnalysis.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect([command, typeof key]).toEqual(['analyze', 'string']);
    expect(source['input']).toEqual(launched);
    expect(launched).toEqual({ grant_id: 3, grant_revision: 1, operation: 'selected_python_call_observations', acknowledge_read_only_analysis: true,
      source_path: 'src/views.py' });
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
