import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { SetupWizard } from './setup-wizard';

type Raw = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): Raw => ({ status: 200, body });
const onboarding = (project = 9, role = 'owner'): Raw => ok({
  project: { id: project, organization_id: 7, name: `Project ${project}`, canonical_origin: 'https://example.test', role },
  configuration: { target_country: 'Türkiye', target_languages: ['tr'], business_goal: 'Sell more', competitor_origins: [] } });
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function wizard(role = 'owner', overrides: Record<string, unknown> = {}, language: 'en' | 'tr' = 'en') {
  const params = new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' }));
  const api = {
    productLanguage: vi.fn(async () => language === 'tr' ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    projectOnboarding: vi.fn(async (_o: number, project: number) => onboarding(project, role)),
    projectSources: vi.fn(async (_o: number, project: number) => ok({ project_id: project, sources: [{ state: 'active', scope_current: true }], has_more: false })),
    firstProjectAudit: vi.fn(async (_o: number, project: number) => ok({ project_id: project, crawl: [], crawl_has_more: false })),
    projectRankTracking: vi.fn(async (_o: number, project: number) => ok({ project_id: project, keywords: [], provider_available: true, markets: {} })),
    originVerifications: vi.fn(async () => ok({ verifications: [{ state: 'verified', origin: 'https://example.test' }], has_more: false })),
    ...overrides,
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } }] });
  const fixture = TestBed.createComponent(SetupWizard);
  fixture.detectChanges();
  const settle = async () => { for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); } };
  await settle();
  return { api, fixture, params, settle, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('Setup wizard', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads only existing project reads and walks the six steps one at a time', async () => {
    const { api, root, component, fixture, settle } = await wizard();
    expect(api.projectSources).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(api.firstProjectAudit).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(api.projectRankTracking).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(api.originVerifications).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(text(root.querySelector('.wiz-count'))).toBe('3 of 6 steps done');
    const nav = Array.from(root.querySelectorAll('.wiz-nav-button'));
    expect(nav.map((item) => text(item.querySelector('span:nth-child(2)')))).toEqual(['Website scope and goals', 'Verify the website',
      'Connect a data source', 'Run the first audit', 'Track keywords', 'Add competitors']);
    expect(nav[0].getAttribute('aria-current')).toBe('step');
    expect(text(root.querySelector('#setup-step-title'))).toBe('Website scope and goals');
    expect(root.querySelector('.wiz-step a')?.getAttribute('href')).toBe('/app/onboarding/7/9');
    // A done step offers Next, Back is off on the first step, and nothing but reads has been called.
    const actions = () => Array.from(root.querySelectorAll('.wiz-actions button, .wiz-actions a')) as HTMLElement[];
    expect(actions().map((item) => text(item))).toEqual(['Back', 'Next', 'Refresh progress']);
    expect((actions()[0] as HTMLButtonElement).disabled).toBe(true);
    actions()[1].click(); fixture.detectChanges(); await settle();
    expect(text(root.querySelector('#setup-step-title'))).toBe('Verify the website');
    expect(root.ownerDocument.activeElement?.id).toBe('setup-step-title');
    // Skip on a step that is not done only moves on.
    component.go(3); fixture.detectChanges();
    expect(text(root.querySelector('#setup-step-title'))).toBe('Run the first audit');
    expect(actions().map((item) => text(item))).toEqual(['Back', 'Skip this step', 'Refresh progress']);
    expect(text(root.querySelector('.wiz-step'))).toContain('A crawl runs in the background and can take several minutes.');
    expect(text(root.querySelector('.wiz-step'))).toContain('Skipping only moves you on. Your setup stays as it is.');
    actions()[1].click(); fixture.detectChanges();
    expect(text(root.querySelector('#setup-step-title'))).toBe('Track keywords');
    actions()[0].click(); fixture.detectChanges();
    expect(text(root.querySelector('#setup-step-title'))).toBe('Run the first audit');
    expect(api.projectOnboarding).toHaveBeenCalledTimes(1);
    expect(api.projectSources).toHaveBeenCalledTimes(1);
  });

  it('ends on a finish link and says skipped steps stay open', async () => {
    const { root, component, fixture } = await wizard();
    component.go(5); fixture.detectChanges();
    expect(text(root.querySelector('#setup-step-title'))).toBe('Add competitors');
    const finish = root.querySelector('.wiz-actions a');
    expect([text(finish), finish?.getAttribute('href')]).toEqual(['Finish', '/app/dashboard/7/9']);
    expect(text(root.querySelector('.wiz-step'))).toContain('Steps you skipped stay open');
    component.go(6); component.go(-1); fixture.detectChanges();
    expect(component.index()).toBe(5);
  });

  it('refreshes the facts without losing the current step', async () => {
    const { api, root, component, fixture, settle } = await wizard();
    component.go(3); fixture.detectChanges();
    api.firstProjectAudit.mockImplementation(async (_o: number, project: number) =>
      ok({ project_id: project, crawl: [{ status: 'succeeded' }], crawl_has_more: false }));
    (Array.from(root.querySelectorAll('.wiz-actions button')).find((item) => text(item) === 'Refresh progress') as HTMLButtonElement).click();
    await settle();
    expect(api.firstProjectAudit).toHaveBeenCalledTimes(2);
    expect(text(root.querySelector('#setup-step-title'))).toBe('Run the first audit');
    expect(text(root.querySelector('.wiz-count'))).toBe('4 of 6 steps done');
  });

  it('makes no verification request for a member and never counts a failed or restricted step', async () => {
    const { api, root, component, fixture } = await wizard('member', {
      firstProjectAudit: vi.fn(async () => { throw new Error('down'); }),
      projectRankTracking: vi.fn(async () => ({ status: 500, body: {} as Record<string, unknown> })) });
    expect(api.originVerifications).not.toHaveBeenCalled();
    expect(text(root.querySelector('.wiz-count'))).toBe('2 of 3 steps done');
    component.go(1); fixture.detectChanges();
    expect(text(root.querySelector('.wiz-step'))).toContain('Only an owner or admin can read this step, so it is not counted for your role.');
    component.go(3); fixture.detectChanges();
    expect(text(root.querySelector('.wiz-step'))).toContain('This step could not be read just now, so it is not counted.');
    expect(root.querySelector('.wiz-step .status-pill')?.textContent).toContain('Unavailable, not counted');
  });

  it('shows no progress, and never a finished setup, when nothing could be read', async () => {
    const { root } = await wizard('owner', {
      projectSources: vi.fn(async () => ({ status: 503, body: {} as Record<string, unknown> })),
      firstProjectAudit: vi.fn(async () => ({ status: 503, body: {} as Record<string, unknown> })),
      projectRankTracking: vi.fn(async () => ({ status: 503, body: {} as Record<string, unknown> })),
      originVerifications: vi.fn(async () => ({ status: 503, body: {} as Record<string, unknown> })),
      projectOnboarding: vi.fn(async (_o: number, project: number) => ({ status: 200, body: { project: { id: project, organization_id: 7, name: 'P', role: 'owner' } } as Record<string, unknown> })) });
    expect(root.querySelector('progress')).toBeNull();
    expect(text(root)).toContain('No setup step could be read, so no progress is shown. This is not a finished setup.');
  });

  it('shows an error and no steps when the project cannot be read or is another project', async () => {
    const failed = await wizard('owner', { projectOnboarding: vi.fn(async () => ({ status: 403, body: {} as Record<string, unknown> })) });
    expect(failed.root.querySelector('[role="alert"]')?.textContent).toContain('The guided setup is unavailable or access was revoked.');
    expect(failed.root.querySelector('.wiz-step')).toBeNull();
    expect(failed.api.projectSources).not.toHaveBeenCalled();
  });

  it('clears the previous project while the next one loads', async () => {
    const { api, component, fixture, params, root, settle } = await wizard();
    let release!: () => void;
    api.projectOnboarding.mockImplementationOnce(async (_o: number, project: number) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return onboarding(project);
    });
    component.go(2);
    params.next(convertToParamMap({ organizationId: '7', projectId: '10' }));
    await settle();
    expect(component.steps()).toEqual([]);
    expect(root.querySelector('.wiz-step')).toBeNull();
    release(); await settle();
    expect(component.index()).toBe(0);
    expect(api.firstProjectAudit).toHaveBeenLastCalledWith(7, 10);
    expect(fixture.componentInstance.steps().length).toBe(6);
  });

  it('renders every string in Turkish', async () => {
    const { root, component, fixture } = await wizard('owner', {}, 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(text(root.querySelector('h1'))).toBe('Rehberli kurulum');
    expect(text(root.querySelector('.wiz-count'))).toBe('3 / 6 adım tamamlandı');
    const english = ['Guided setup', 'Project evidence', 'Walk through the six setup steps one at a time. Skipping a step here only moves you on: it never changes your setup, and nothing starts until you run it on that step’s own screen.',
      'Why this step', 'What to expect', 'Open this step', 'Back', 'Next', 'Skip this step', 'Finish', 'Refresh progress', 'Setup steps', 'Step',
      'Skipping only moves you on. Your setup stays as it is.', 'The guided setup is unavailable or access was revoked.', 'Loading the guided setup.',
      'You reached the last step. Steps you skipped stay open, and you can come back to this guide at any time.',
      ...Object.values(component.WHY), ...Object.values(component.HINTS), ...Object.values(component.TITLES), ...Object.values(component.PILLS)];
    for (const value of english) expect(component.t(value), value).not.toBe(value);
    for (const id of ['sources', 'audit', 'competitors'] as const) expect(component.t(component.slow(id)), id).not.toBe(component.slow(id));
    for (const state of ['unavailable', 'restricted', 'not_applicable'] as const) expect(component.t(component.stateNote(state)), state).not.toBe(component.stateNote(state));
    component.go(5); fixture.detectChanges();
    expect(text(root.querySelector('#setup-step-title'))).toBe('Rakip ekleyin');
  });
});
