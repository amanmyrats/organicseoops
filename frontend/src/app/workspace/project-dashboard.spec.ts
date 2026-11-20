import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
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

type Options = { language?: 'en' | 'tr'; health?: (project: number) => { status: number; body: Record<string, unknown> } };
async function setup(options: Options = {}) {
  const params = new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' }));
  const empty = (key: string) => async (_organization: number, project: number) => ({ status: 200, body: { project_id: project, [key]: [], has_more: false } as Record<string, unknown> });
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
    { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectDashboard);
  fixture.detectChanges();
  await settle(fixture);
  return { api, fixture, params, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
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
