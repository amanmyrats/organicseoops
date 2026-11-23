import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectDashboard, readHealth } from './project-dashboard';

const at = (day: number) => `2026-11-${String(day).padStart(2, '0')}T10:00:00+00:00`;
function summary(crawl: number, score: number | null, extra: Record<string, unknown> = {}) {
  const band = score === null ? 'not_scored' : score <= 30 ? 'poor' : score <= 70 ? 'needs_work' : score <= 90 ? 'good' : 'excellent';
  return { snapshot_id: crawl + 100, crawl_run_id: crawl, score, band, stored_score: score, stored_band: band, score_exact: true,
    coverage_state: 'complete_for_crawl_scope', pages_evaluated: 20, crawl_completed_at: at(crawl), created_at: at(crawl), ...extra };
}
function healthBody(project = 9, extra: Record<string, unknown> = {}) {
  return { project_id: project, method_version: 'site-health-v1', snapshots: [summary(12, 72), summary(11, 80)], has_more: false,
    active_suppressions: 0, unscored_crawls: [], unscored_has_more: false, ...extra };
}

type Options = { language?: 'en' | 'tr'; health?: (project: number) => { status: number; body: Record<string, unknown> };
  query?: Record<string, string | string[]>; lists?: Record<string, unknown[]> };
async function setup(options: Options = {}) {
  const params = new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' }));
  const empty = (key: string) => async (_organization: number, project: number) =>
    ({ status: 200, body: { project_id: project, [key]: options.lists?.[key] ?? [], has_more: false } as Record<string, unknown> });
  const api = {
    productLanguage: vi.fn(async () => options.language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    projectOnboarding: vi.fn(async (organization: number, project: number) =>
      ({ status: 200, body: { project: { id: project, organization_id: organization, name: `Project ${project}` } } as Record<string, unknown> })),
    projectSources: vi.fn(empty('sources')),
    projectFindings: vi.fn(empty('findings')),
    projectActions: vi.fn(empty('actions')),
    localAssessments: vi.fn(empty('assessments')),
    organizations: vi.fn(async () => ({ status: 200, body: { organizations: [{ id: 7, access_state: 'active' }] } as Record<string, unknown> })),
    projectSiteHealth: vi.fn(async (_organization: number, project: number) =>
      (options.health ?? ((value: number) => ({ status: 200, body: healthBody(value) })))(project)),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: params.asObservable(), snapshot: { queryParamMap: convertToParamMap(options.query ?? {}) } } }] });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ProjectDashboard);
  fixture.detectChanges();
  await settle(fixture);
  return { api, fixture, params, navigate, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const tile = (root: HTMLElement) => root.querySelector('.dash-metrics .dash-health')!;

describe('Project dashboard site health tile', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the latest effective score, band, change and a link to the page', async () => {
    const { api, root } = await setup();
    expect(api.projectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9);
    const item = tile(root);
    expect(text(item.querySelector('.metric-value'))).toBe('72 / 100');
    expect(text(item.querySelector('.status-pill'))).toBe('Good');
    expect(item.querySelector('.status-pill')?.classList).toContain('is-success');
    expect(text(item.querySelector('.dash-health-delta'))).toBe('−8 since the previous crawl');
    expect(item.querySelector('a')?.getAttribute('href')).toBe('/app/site-health/7/9');
    expect(text(item.querySelector('a'))).toBe('Open site health');
    // The existing tiles keep their order; the health tile is appended.
    expect(Array.from(root.querySelectorAll('.dash-metrics .metric-tile')).indexOf(item)).toBe(4);
    // The lead no longer denies a score that the tile now shows, and limits it to technical crawl issues.
    const lead = text(root.querySelector('.dash-lead'));
    expect(lead).not.toContain('No composite SEO score');
    expect(lead).toContain('covers technical crawl issues only');
    expect(lead).toContain('no universal rank, guaranteed outcome');
  });

  it('shows a gain, no change, and no delta when either score is missing', async () => {
    let body = healthBody(9, { snapshots: [summary(12, 85), summary(11, 80)] });
    const { component, fixture, root } = await setup({ health: () => ({ status: 200, body }) });
    expect(text(tile(root).querySelector('.dash-health-delta'))).toBe('+5 since the previous crawl');
    body = healthBody(9, { snapshots: [summary(12, 80), summary(11, 80)] });
    await component.load(); fixture.detectChanges();
    expect(text(tile(root).querySelector('.dash-health-delta'))).toBe('No change since the previous crawl');
    body = healthBody(9, { snapshots: [summary(12, 80)] });
    await component.load(); fixture.detectChanges();
    expect(tile(root).querySelector('.dash-health-delta')).toBeNull();
    body = healthBody(9, { snapshots: [summary(12, 80), summary(11, null)] });
    await component.load(); fixture.detectChanges();
    expect(tile(root).querySelector('.dash-health-delta')).toBeNull();
    body = healthBody(9, { snapshots: [summary(12, null), summary(11, 80)] });
    await component.load(); fixture.detectChanges();
    expect(text(tile(root).querySelector('.metric-value'))).toBe('—');
    expect(text(tile(root).querySelector('.status-pill'))).toBe('Not scored');
    expect(tile(root).querySelector('.dash-health-delta')).toBeNull();
    expect(text(tile(root))).toContain('No page was evaluated in the latest scored crawl. This is not a clean result.');
  });

  it('never shows an unavailable, empty or foreign list as a score', async () => {
    let result: { status: number; body: Record<string, unknown> } = { status: 503, body: {} };
    const { component, fixture, root } = await setup({ health: () => result });
    expect(text(tile(root).querySelector('.metric-value'))).toBe('—');
    expect(text(tile(root))).toContain('Unavailable, not zero');
    expect(tile(root).querySelector('a')?.getAttribute('href')).toBe('/app/site-health/7/9');
    // The rest of the dashboard still renders when site health fails.
    expect(component.error()).toBe('');
    expect(root.querySelector('#sources-title')).not.toBeNull();
    for (const body of [healthBody(10), healthBody(9, { method_version: 'site-health-v0' }),
      healthBody(9, { snapshots: [summary(12, 101)] }), healthBody(9, { snapshots: [summary(12, 72, { band: 'great' })] }),
      healthBody(9, { snapshots: [summary(12, 72), { score: 80 }] }), healthBody(9, { unscored_crawls: null })]) {
      result = { status: 200, body };
      await component.load(); fixture.detectChanges();
      expect(component.healthError()).toBe(true);
      expect(text(tile(root).querySelector('.metric-value'))).toBe('—');
      expect(text(tile(root))).toContain('Unavailable, not zero');
    }
    result = { status: 200, body: healthBody(9, { snapshots: [], unscored_crawls: [{ crawl_run_id: 13, crawl_completed_at: at(13),
      pages_observed: 20, page_limit: 25, status: 'succeeded' }] }) };
    await component.load(); fixture.detectChanges();
    expect(component.healthError()).toBe(false);
    expect(text(tile(root).querySelector('.metric-value'))).toBe('—');
    expect(text(tile(root))).toContain('No crawl scored yet. This is not a clean result.');
    expect(tile(root).querySelector('.status-pill')).toBeNull();
  });

  it('marks approximate scores and a newer crawl without a score', async () => {
    const { root } = await setup({ health: (project) => ({ status: 200, body: healthBody(project, {
      snapshots: [summary(12, 72, { score_exact: false }), summary(11, 80)],
      unscored_crawls: [{ crawl_run_id: 14, crawl_completed_at: at(14), pages_observed: 20, page_limit: 25, status: 'succeeded' }] }) }) });
    expect(text(tile(root))).toContain('Approximate: an older stored crawl lists only part of its affected URLs.');
    expect(text(tile(root))).toContain('A newer crawl has no score yet. Shown: crawl completed 12 Nov 2026 UTC.');
    // An older unscored crawl does not make the latest scored crawl stale.
    expect(readHealth(healthBody(9, { unscored_crawls: [{ crawl_run_id: 3, crawl_completed_at: at(3) }] }), 9)?.newer_unscored).toBe(false);
  });

  it('clears the previous project score when the project changes', async () => {
    let release!: () => void;
    const { api, component, fixture, params, root } = await setup();
    expect(text(tile(root).querySelector('.metric-value'))).toBe('72 / 100');
    api.projectSiteHealth.mockImplementationOnce(async (_organization: number, project: number) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { status: 200, body: healthBody(project, { snapshots: [summary(20, 40)] }) };
    });
    params.next(convertToParamMap({ organizationId: '7', projectId: '10' }));
    await settle(fixture);
    expect(component.health()).toBeNull();
    expect(root.textContent).not.toContain('72 / 100');
    release(); await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 10);
    expect(text(tile(root).querySelector('.metric-value'))).toBe('40 / 100');
    expect(tile(root).querySelector('a')?.getAttribute('href')).toBe('/app/site-health/7/10');
  });

  it('renders the tile and lead in Turkish', async () => {
    const { root, component, fixture } = await setup({ language: 'tr' });
    await settle(fixture);
    expect(component.uiLanguage()).toBe('tr');
    expect(text(tile(root).querySelector('.metric-label'))).toBe('Site sağlığı');
    expect(text(tile(root).querySelector('.status-pill'))).toBe('İyi');
    expect(text(tile(root).querySelector('.dash-health-delta'))).toBe('−8 önceki taramadan bu yana');
    expect(text(tile(root).querySelector('a'))).toBe('Site sağlığını aç');
    expect(text(root.querySelector('.dash-lead'))).toContain('Site sağlığı puanı yalnızca teknik tarama sorunlarını kapsar');
    const t = (value: string) => component.t(value);
    for (const value of ['No crawl scored yet. This is not a clean result.',
      'No page was evaluated in the latest scored crawl. This is not a clean result.',
      'Approximate: an older stored crawl lists only part of its affected URLs.',
      'A newer crawl has no score yet. Shown: crawl completed', 'No change since the previous crawl', 'Date unknown']) {
      expect(t(value)).not.toBe(value);
    }
  });
});

describe('Project dashboard "What\'s new" card (C24.1d)', () => {
  beforeEach(() => localStorage.removeItem('organicseoops.whats-new-dismissed'));
  afterEach(() => { vi.restoreAllMocks(); localStorage.removeItem('organicseoops.whats-new-dismissed'); });

  it('shows the card in the page language and keeps a dismissal for the next visit', async () => {
    const { root } = await setup({ language: 'tr' });
    const card = root.querySelector('app-whats-new section');
    expect(card?.getAttribute('lang')).toBe('tr');
    expect(text(card?.querySelector('h2'))).toBe('Yenilikler');
    (card!.querySelector('li button') as HTMLButtonElement).click();
    TestBed.resetTestingModule();
    const next = await setup();
    expect(next.root.querySelectorAll('app-whats-new li').length).toBe(2);
  });
});

describe('Project dashboard shareable filters (C23.1)', () => {
  afterEach(() => vi.restoreAllMocks());
  const review = (priority: string) => ({ priority, estimated_effort: 'low', business_relevance: 'high', review_reason: 'Checked' });
  const lists = {
    sources: [{ id: 1, provider: 'google_search_console', state: 'active', scope_current: true },
      { id: 2, provider: 'bing_webmaster', state: 'disconnected', scope_current: true }],
    findings: [{ id: 1, subject: 'Missing titles', detector: 'titles', source_current: true, detected_at: '2026-11-05T10:00:00+00:00', review: review('high') },
      { id: 2, subject: 'Old redirects', detector: 'redirects', source_current: true, detected_at: '2026-10-01T10:00:00+00:00', review: review('high') },
      { id: 3, subject: 'Thin pages', detector: 'thin', source_current: true, detected_at: '2026-11-06T10:00:00+00:00', review: null }],
    actions: [{ action_id: 'a1', state: 'accepted', action_kind: 'fix', source_current: true, affected_urls: [], acceptance_criteria: 'Done', implemented_at: null },
      { action_id: 'a2', state: 'proposed', action_kind: 'fix', source_current: true, affected_urls: [], acceptance_criteria: 'Done', implemented_at: null }],
  };
  const values = (root: HTMLElement) => ['#source-filter', '#provider-filter', '#priority-filter', '#finding-date-filter', '#action-filter']
    .map((id) => (root.querySelector(id) as HTMLSelectElement | HTMLInputElement).value);

  it('opens with the linked filters, writes each choice back with defaults left out', async () => {
    const { component, fixture, navigate, root } = await setup({ lists,
      query: { sources: 'unavailable', provider: 'bing_webmaster', priority: 'high', since: '2026-11-01', actions: 'accepted', org: '7' } });
    expect(values(root)).toEqual(['unavailable', 'bing_webmaster', 'high', '2026-11-01', 'accepted']);
    expect(component.filteredSources().map((item) => item.id)).toEqual([2]);
    expect(component.filteredFindings().map((item) => item.id)).toEqual([1]);
    expect(component.filteredActions().map((item) => item.action_id)).toEqual(['a1']);
    expect(navigate).not.toHaveBeenCalled();  // Opening a valid link does not rewrite it.

    const priority = root.querySelector('#priority-filter') as HTMLSelectElement;
    priority.value = 'all'; priority.dispatchEvent(new Event('change')); fixture.detectChanges();
    expect(component.filteredFindings().map((item) => item.id)).toEqual([1, 3]);
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParamsHandling: 'merge', replaceUrl: true,
      queryParams: { sources: 'unavailable', provider: 'bing_webmaster', priority: null, since: '2026-11-01', actions: 'accepted' } }));
    const since = root.querySelector('#finding-date-filter') as HTMLInputElement;
    since.value = ''; since.dispatchEvent(new Event('change')); fixture.detectChanges();
    expect(navigate.mock.lastCall?.[1]?.queryParams).toMatchObject({ since: null });
  });

  it('falls back to all for a malformed link or a provider this project has no source for, and removes it from the address', async () => {
    const { component, navigate, root } = await setup({ lists,
      query: { sources: 'Current', provider: 'yandex_webmaster', priority: 'urgent', since: '2026-02-30', actions: ['accepted', 'proposed'] } });
    expect(values(root)).toEqual(['all', 'all', 'all', '', 'all']);
    expect(component.filteredSources()).toHaveLength(2);
    expect(component.filteredFindings()).toHaveLength(3);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.lastCall?.[1]?.queryParams).toEqual({ sources: null, provider: null, priority: null, since: null, actions: null });
  });
});
