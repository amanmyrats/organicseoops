import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectDashboard } from './project-dashboard';
import { SetupCard } from './setup-card';
import { buildSetupSteps, canReadVerifications, setupCounts, SetupRaws, SetupStep } from './setup-progress';

type Raw = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown>): Raw => ({ status: 200, body });
const config = (extra: Record<string, unknown> = {}) => ({ target_country: 'Türkiye', target_languages: ['tr'],
  business_goal: 'Sell more', competitor_origins: [], ...extra });
const onboarding = (project = 9, extra: Record<string, unknown> = {}, role = 'owner'): Raw => ok({
  project: { id: project, organization_id: 7, name: `Project ${project}`, canonical_origin: 'https://example.test', role },
  configuration: config(extra) });
const sources = (rows: unknown[] = [], project = 9, more: unknown = false) => ok({ project_id: project, sources: rows, has_more: more });
const audit = (rows: unknown[] = [], project = 9, more: unknown = false) => ok({ project_id: project, crawl: rows, crawl_has_more: more });
const rank = (keywords: unknown[] = [], available = true, project = 9) =>
  ok({ project_id: project, keywords, provider_available: available, markets: available ? {} : null });
const verifications = (rows: unknown[] = [], more = false): Raw => ok({ verifications: rows, has_more: more });
const base = (extra: Partial<SetupRaws> = {}): SetupRaws => ({ project: 9, onboarding: onboarding(), sources: sources(),
  audit: audit(), rank: rank(), verifications: verifications(), ...extra });
const states = (raws: SetupRaws) => Object.fromEntries(buildSetupSteps(raws).map((step) => [step.id, step.state]));

describe('setup progress facts', () => {
  it('reads each step from its stored fact', () => {
    expect(states(base())).toEqual({ scope: 'done', verify: 'missing', sources: 'missing', audit: 'missing', keywords: 'missing', competitors: 'missing' });
    expect(states(base({
      onboarding: onboarding(9, { competitor_origins: ['https://rival.test'] }),
      verifications: verifications([{ state: 'verified', origin: 'https://Example.test/' }]),
      sources: sources([{ state: 'active', scope_current: true }]),
      audit: audit([{ status: 'partially_succeeded' }]), rank: rank([{ id: 1 }]) })))
      .toEqual({ scope: 'done', verify: 'done', sources: 'done', audit: 'done', keywords: 'done', competitors: 'done' });
  });

  it('keeps pending, revoked, other-origin, stale and unfinished evidence as missing', () => {
    expect(states(base({
      verifications: verifications([{ state: 'pending', origin: 'https://example.test' }, { state: 'revoked', origin: 'https://example.test' },
        { state: 'verified', origin: 'https://other.test' }]),
      sources: sources([{ state: 'active', scope_current: false }, { state: 'revoked', scope_current: true }]),
      audit: audit([{ status: 'queued' }, { status: 'failed' }, { status: 'running' }]),
      onboarding: onboarding(9, { target_country: ' ', target_languages: ['  '] }) })))
      .toMatchObject({ scope: 'missing', verify: 'missing', sources: 'missing', audit: 'missing' });
  });

  it('never counts an unreadable, malformed or foreign read as missing or done', () => {
    const failed = states(base({ onboarding: null, sources: { status: 503, body: {} }, audit: null,
      rank: { status: 500, body: {} }, verifications: { status: 500, body: {} } }));
    expect(failed).toEqual({ scope: 'unavailable', verify: 'unavailable', sources: 'unavailable', audit: 'unavailable',
      keywords: 'unavailable', competitors: 'unavailable' });
    expect(setupCounts(buildSetupSteps(base({ onboarding: null, sources: null, audit: null, rank: null, verifications: null }))))
      .toEqual({ done: 0, total: 0 });
    // Another project's answers and shape errors read as unavailable.
    expect(states(base({ onboarding: onboarding(10), sources: sources([], 10), audit: audit([], 10), rank: rank([], true, 10) })))
      .toEqual({ scope: 'unavailable', verify: 'unavailable', sources: 'unavailable', audit: 'unavailable',
        keywords: 'unavailable', competitors: 'unavailable' });
    expect(states(base({ audit: audit([{ nothing: 1 }]), rank: ok({ project_id: 9, keywords: [] }),
      onboarding: onboarding(9, { target_languages: 'tr', competitor_origins: null }),
      verifications: ok({ verifications: [], has_more: 'no' }) })))
      .toMatchObject({ scope: 'unavailable', competitors: 'unavailable', audit: 'unavailable', keywords: 'unavailable', verify: 'unavailable' });
  });

  it('restricts verification to owners and admins and never lets a partial page prove "missing"', () => {
    expect(states(base({ verifications: 'skipped' }))['verify']).toBe('restricted');
    expect(states(base({ verifications: { status: 403, body: {} } }))['verify']).toBe('restricted');
    expect(['owner', 'admin'].every(canReadVerifications)).toBe(true);
    expect(['member', 'viewer', '', undefined, null].some(canReadVerifications)).toBe(false);
    expect(states(base({ verifications: verifications([], true) }))['verify']).toBe('unavailable');
    expect(states(base({ verifications: verifications([{ state: 'verified', origin: 'https://example.test' }], true) }))['verify']).toBe('done');
  });

  it('never lets a truncated crawl or source page prove "missing"', () => {
    const failed = [{ status: 'failed' }, { status: 'cancelled' }, { status: 'queued' }];
    expect(states(base({ audit: audit(failed, 9, true), sources: sources([{ state: 'revoked', scope_current: true }], 9, true) })))
      .toMatchObject({ audit: 'unavailable', sources: 'unavailable' });
    // A missing or malformed "more" flag cannot prove it either.
    expect(states(base({ audit: ok({ project_id: 9, crawl: failed }), sources: ok({ project_id: 9, sources: [] }) })))
      .toMatchObject({ audit: 'unavailable', sources: 'unavailable' });
    expect(states(base({ audit: audit(failed, 9, 'no'), sources: sources([], 9, 0) })))
      .toMatchObject({ audit: 'unavailable', sources: 'unavailable' });
    // A finished crawl or active source on the page is enough, whatever lies beyond it.
    expect(states(base({ audit: audit([...failed, { status: 'succeeded' }], 9, true),
      sources: sources([{ state: 'active', scope_current: true }], 9, true) })))
      .toMatchObject({ audit: 'done', sources: 'done' });
    expect(states(base({ audit: audit(failed, 9, false) }))['audit']).toBe('missing');
  });

  it('leaves rank tracking out of the count while SERP collection is not configured', () => {
    const steps = buildSetupSteps(base({ rank: rank([], false) }));
    expect(steps.find((step) => step.id === 'keywords')?.state).toBe('not_applicable');
    expect(setupCounts(steps)).toEqual({ done: 1, total: 5 });
  });
});

describe('Setup card', () => {
  const steps = (): SetupStep[] => buildSetupSteps(base({ sources: sources([{ state: 'active', scope_current: true }]), rank: rank([], false),
    verifications: 'skipped' }));
  function card(language: 'en' | 'tr' = 'en', value: SetupStep[] = steps()) {
    const fixture = TestBed.createComponent(SetupCard);
    const component = fixture.componentInstance;
    component.organizationId = 7; component.projectId = 9; component.language = language; component.steps = value;
    component.ngOnChanges({ organizationId: {} as never, projectId: {} as never });
    fixture.detectChanges();
    return { fixture, component, root: fixture.nativeElement as HTMLElement };
  }
  const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  beforeEach(() => { TestBed.configureTestingModule({ providers: [provideRouter([])] }); try { localStorage.clear(); } catch { /* ignore */ } });
  afterEach(() => vi.restoreAllMocks());

  it('shows the counted progress, every step with its link and an honest state', () => {
    const { root } = card();
    expect(text(root.querySelector('.setup-count'))).toBe('2 of 4 steps done');
    const bar = root.querySelector('progress')!;
    expect([bar.value, bar.max, bar.getAttribute('aria-label')]).toEqual([2, 4, 'Setup progress']);
    const rows = Array.from(root.querySelectorAll('.setup-steps li'));
    expect(rows.map((row) => text(row.querySelector('a')))).toEqual(['Website scope and goals', 'Verify the website', 'Connect a data source',
      'Run the first audit', 'Track keywords', 'Add competitors']);
    expect(rows.map((row) => row.querySelector('a')?.getAttribute('href'))).toEqual(['/app/onboarding/7/9', '/app/passive-headers/7/9',
      '/app/search-console/7/9', '/app/first-audit/7/9', '/app/rank-tracking/7/9', '/app/competitor-suggestions/7/9']);
    expect(rows.map((row) => text(row.querySelector('.status-pill')))).toEqual(['Done', 'Owner or admin only, not counted', 'Done', 'To do',
      'Not available here, not counted', 'To do']);
    expect(text(root.querySelector('.setup-card'))).toContain('Viewing it never starts a crawl, audit or paid job.');
    const guide = root.querySelector('.setup-guide a');
    expect([text(guide), guide?.getAttribute('href')]).toEqual(['Open the guided setup', '/app/setup-wizard/7/9']);
  });

  it('shows no progress, and never a finished setup, when nothing could be read', () => {
    const { root } = card('en', buildSetupSteps(base({ onboarding: null, sources: null, audit: null, rank: null, verifications: null })));
    expect(root.querySelector('progress')).toBeNull();
    expect(text(root.querySelector('.setup-card'))).toContain('No setup step could be read, so no progress is shown. This is not a finished setup.');
    expect(root.querySelector('.setup-count')).toBeNull();
  });

  it('says so when every counted step is done and still lists the uncounted ones', () => {
    const { root } = card('en', buildSetupSteps(base({ onboarding: onboarding(9, { competitor_origins: ['https://a.test'] }),
      sources: sources([{ state: 'active', scope_current: true }]), audit: audit([{ status: 'succeeded' }]), rank: rank([], false),
      verifications: verifications([{ state: 'verified', origin: 'https://example.test' }]) })));
    expect(text(root.querySelector('.setup-count'))).toBe('5 of 5 steps done');
    expect(text(root.querySelector('.setup-card'))).toContain('Every counted step is done. Steps marked not counted are listed below.');
    expect(root.querySelectorAll('.setup-steps li').length).toBe(6);
  });

  it('hides per project in this browser only, keeps a way back and changes no setup state', () => {
    const { fixture, component, root } = card();
    const get = vi.spyOn(Storage.prototype, 'setItem');
    (root.querySelector('.setup-head button') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(get).toHaveBeenCalledWith('organicseoops.setup-card-hidden.7.9', '1');
    expect(root.querySelector('.setup-card')).toBeNull();
    expect(text(root.querySelector('.setup-hidden button'))).toBe('Show setup progress');
    // Another project is not hidden; the hidden one stays hidden for a fresh card.
    component.projectId = 10; component.ngOnChanges({ projectId: {} as never }); fixture.detectChanges();
    expect(root.querySelector('.setup-card')).not.toBeNull();
    expect(card().root.querySelector('.setup-card')).toBeNull();
    (card().root.querySelector('.setup-hidden button') as HTMLButtonElement).click();
    expect(card().root.querySelector('.setup-card')).not.toBeNull();
  });

  it('still works when browser storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const { fixture, root } = card();
    expect(root.querySelector('.setup-card')).not.toBeNull();
    (root.querySelector('.setup-head button') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(root.querySelector('.setup-card')).toBeNull();
  });

  it('renders every string in Turkish', () => {
    const { component, root } = card('tr');
    expect(text(root.querySelector('.setup-head h2'))).toBe('Kurulumu tamamlayın');
    expect(text(root.querySelector('.setup-count'))).toBe('2 / 4 adım tamamlandı');
    const english = Object.values({ ...component.TITLES, ...component.HINTS, ...component.PILLS });
    for (const value of [...english, 'Finish setup', 'Open the guided setup', 'Hide for now', 'Show setup progress', 'Setup progress', 'steps done',
      'Every counted step is done. Steps marked not counted are listed below.',
      'No setup step could be read, so no progress is shown. This is not a finished setup.',
      'Hiding this card does not change your setup. Viewing it never starts a crawl, audit or paid job.']) {
      expect(component.t(value), value).not.toBe(value);
    }
  });
});

describe('Dashboard setup card', () => {
  async function dashboard(role = 'owner', overrides: Record<string, unknown> = {}) {
    const params = new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' }));
    const empty = (key: string) => async (_o: number, project: number) => ({ status: 200, body: { project_id: project, [key]: [], has_more: false } as Record<string, unknown> });
    const api = {
      productLanguage: vi.fn(async () => ({ status: 401, body: {} as Record<string, unknown> })),
      projectOnboarding: vi.fn(async (_o: number, project: number) => onboarding(project, {}, role)),
      projectSources: vi.fn(empty('sources')), projectFindings: vi.fn(empty('findings')), projectActions: vi.fn(empty('actions')),
      localAssessments: vi.fn(empty('assessments')),
      organizations: vi.fn(async () => ({ status: 200, body: { organizations: [{ id: 7, access_state: 'active' }] } as Record<string, unknown> })),
      projectSiteHealth: vi.fn(async (_o: number, project: number) => ({ status: 200, body: { project_id: project, method_version: 'site-health-v1',
        snapshots: [], has_more: false, unscored_crawls: [] } as Record<string, unknown> })),
      firstProjectAudit: vi.fn(async (_o: number, project: number) => audit([{ status: 'succeeded' }], project)),
      projectRankTracking: vi.fn(async (_o: number, project: number) => rank([], true, project)),
      originVerifications: vi.fn(async () => verifications([{ state: 'verified', origin: 'https://example.test' }])),
      ...overrides,
    };
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
      { provide: ActivatedRoute, useValue: { paramMap: params.asObservable(), snapshot: { queryParamMap: convertToParamMap({}) } } }] });
    const fixture = TestBed.createComponent(ProjectDashboard);
    fixture.detectChanges();
    for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
    return { api, fixture, params, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
  }
  const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
  beforeEach(() => { try { localStorage.clear(); } catch { /* ignore */ } });
  afterEach(() => vi.restoreAllMocks());

  it('reads only existing GET endpoints, lets an owner read verifications and shows the card above the tiles', async () => {
    const { api, root } = await dashboard();
    expect(api.firstProjectAudit).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(api.projectRankTracking).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(api.originVerifications).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(text(root.querySelector('.setup-count'))).toBe('3 of 6 steps done');
    expect(root.querySelector('.setup-card')!.compareDocumentPosition(root.querySelector('.dash-metrics')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('makes no verification request for a member and leaves that step uncounted', async () => {
    const { api, root } = await dashboard('member');
    expect(api.originVerifications).not.toHaveBeenCalled();
    expect(text(root.querySelector('.setup-count'))).toBe('2 of 5 steps done');
    expect(text(root.querySelectorAll('.setup-steps li .status-pill')[1])).toBe('Owner or admin only, not counted');
  });

  it('keeps a failing read to its own step and never blocks the dashboard', async () => {
    const { root, component } = await dashboard('owner', {
      firstProjectAudit: vi.fn(async () => { throw new Error('down'); }),
      projectRankTracking: vi.fn(async () => ({ status: 500, body: {} as Record<string, unknown> })) });
    expect(component.error()).toBe('');
    expect(root.querySelector('#sources-title')).not.toBeNull();
    const pills = Array.from(root.querySelectorAll('.setup-steps li .status-pill')).map((pill) => text(pill));
    expect(pills[3]).toBe('Unavailable, not counted');
    expect(pills[4]).toBe('Unavailable, not counted');
    expect(text(root.querySelector('.setup-count'))).toBe('2 of 4 steps done');
  });

  it('clears the previous project steps while the next project loads', async () => {
    let release!: () => void;
    const { api, component, fixture, params, root } = await dashboard();
    expect(component.setupSteps().length).toBe(6);
    api.projectOnboarding.mockImplementationOnce(async (_o: number, project: number) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return onboarding(project);
    });
    params.next(convertToParamMap({ organizationId: '7', projectId: '10' }));
    for (let index = 0; index < 3; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
    expect(component.setupSteps()).toEqual([]);
    expect(root.querySelector('.setup-card')).toBeNull();
    release();
    for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
    expect(component.setupSteps().length).toBe(6);
    expect(api.firstProjectAudit).toHaveBeenLastCalledWith(7, 10);
  });
});
