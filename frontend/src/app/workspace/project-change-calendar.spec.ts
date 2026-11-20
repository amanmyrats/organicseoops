import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { BAND_LABELS, CRUX_LABELS, FORM_FACTORS, GRADE_LABELS, GRAINS, HOST_LABELS, ISSUE_LABELS, MESSAGES, NOT_ASSESSED, PAGE_LABELS,
  ProjectChangeCalendar, RANK_LABELS, RULES, SCOPE_LABELS, SOURCE_LABELS, changeCalendarTurkish, readCalendar, shiftMonth } from './project-change-calendar';

const SOURCE_METHODS = [['pages', 'crawl-pages-compare-v1'], ['audit_issues', 'site-health-v1'], ['rank_moves', 'rank-metrics-v1'],
  ['referring_domains', 'backlink-sample-compare-v1'], ['crux_regressions', 'material-crux-threshold-candidate-v1']];
const pages = (at: string, crawl: number, base: number | null, extra: Record<string, unknown> = {}) => ({
  source: 'pages', snapshot_id: crawl, at, crawl_run_id: crawl, status: 'succeeded', site_health_scored: true,
  coverage_state: 'complete_for_crawl_scope', seeds_match: base === null ? null : true,
  base: base === null ? null : { crawl_run_id: base, at: '2026-10-28T08:00:00+00:00', coverage_state: 'complete_for_crawl_scope' },
  counts: base === null ? null : { new: 0, lost: 0, entered: 0, left: 0, unchanged: 4 }, ...extra });
const audit = (at: string, crawl: number, base: number | null, extra: Record<string, unknown> = {}) => ({
  source: 'audit_issues', snapshot_id: crawl + 100, at, crawl_run_id: crawl, score: 82, band: 'good',
  base: base === null ? null : { crawl_run_id: base, at: '2026-10-28T08:00:00+00:00', score: 86 },
  counts: base === null ? null : { new: 0, fixed: 0, not_reevaluated: 0, persisting: 0 },
  exact: base === null ? null : true, score_change: base === null ? null : -4, ...extra });
const hosts = (at: string, job: number, base: number | null, extra: Record<string, unknown> = {}) => ({
  source: 'referring_domains', snapshot_id: job, job_id: job, at, scope: 'competitor', hostname: 'rival.example',
  base: base === null ? null : { job_id: base, at: '2026-10-30T07:00:00+00:00' },
  counts: base === null ? null : { entered: 2, left: 1, unchanged: 5 }, baseline_not_loaded: false, ...extra });
const side = (p75: number | string, grade: string) => ({ p75, grade, state: 'observed' });
const CRUX_ZERO = Object.fromEntries(Object.keys(CRUX_LABELS).map((state) => [state, 0]));
const crux = (at: string, observation: number, extra: Record<string, unknown> = {}) => ({
  source: 'crux_regressions', snapshot_id: observation, observation_id: observation, job_id: observation - 1, at,
  method: 'material-crux-threshold-candidate-v1', state: 'assessed', form_factor: 'PHONE', observed_grain: 'page', origin_fallback: false,
  period_contract: 'weekly_28_day_windows', base: { start: '2026-10-01', end: '2026-10-28' }, period: { start: '2026-10-08', end: '2026-11-04' },
  counts: { ...CRUX_ZERO, material_threshold_worsening_candidate: 1, no_threshold_worsening_observed: 2 },
  metrics: [
    { metric: 'LCP', unit: 'ms', state: 'material_threshold_worsening_candidate', absolute_increase: '500', previous: side(2400, 'good'), current: side(2900, 'needs_improvement') },
    { metric: 'INP', unit: 'ms', state: 'no_threshold_worsening_observed', absolute_increase: null, previous: side(150, 'good'), current: side(160, 'good') },
    { metric: 'CLS', unit: 'unitless', state: 'no_threshold_worsening_observed', absolute_increase: null, previous: side('0.05', 'good'), current: side('0.10', 'good') }],
  same_periods_as: null, ...extra });
const NOT_ASSESSED_CRUX = { state: 'not_assessed_source_not_current', form_factor: null, observed_grain: null, origin_fallback: null,
  period_contract: null, base: null, period: null, counts: null, metrics: [] };

function body(month = '2026-11', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const days = month !== '2026-11' ? [] : [
    { date: '2026-11-03', events: [pages('2026-11-03T09:00:00+00:00', 20, null), audit('2026-11-03T09:00:00+00:00', 20, null)] },
    { date: '2026-11-06', events: [hosts('2026-11-06T07:00:00+00:00', 31, 30),
      hosts('2026-11-06T07:30:00+00:00', 32, null, { scope: 'project', hostname: 'example.com', baseline_not_loaded: true }),
      crux('2026-11-06T09:00:00+00:00', 41), crux('2026-11-06T10:00:00+00:00', 42, { same_periods_as: 41 }),
      crux('2026-11-06T11:00:00+00:00', 43, NOT_ASSESSED_CRUX)] },
    { date: '2026-11-08', events: [
      { source: 'rank_moves', snapshot_id: null, date: '2026-11-08', at: '2026-11-08T06:00:00+00:00', keywords_sampled: 6,
        base: { per_keyword: true, earliest_period_start: '2026-09-01', latest_period_start: '2026-10-01' },
        counts: { improved: 2, declined: 1, unchanged: 1, entered: 1, left: 1, not_comparable: 0, no_baseline: 0 } },
      audit('2026-11-08T08:00:00+00:00', 25, 20), audit('2026-11-08T09:00:00+00:00', 26, 25, { exact: false })] },
    { date: '2026-11-10', events: [
      pages('2026-11-10T23:30:00+00:00', 21, 20, { seeds_match: false, coverage_state: 'partial',
        counts: { new: 1, lost: 1, entered: 2, left: 1, unchanged: 5 } }),
      audit('2026-11-10T23:30:00+00:00', 21, 20, { exact: false, counts: { new: 2, fixed: 1, not_reevaluated: 3, persisting: 0 } }),
      { source: 'rank_moves', snapshot_id: null, date: '2026-11-10', at: '2026-11-10T06:00:00+00:00', keywords_sampled: 4, base: null,
        counts: { improved: 0, declined: 0, unchanged: 0, entered: 0, left: 0, not_comparable: 0, no_baseline: 4 } }] },
    { date: '2026-11-12', events: [pages('2026-11-12T10:00:00+00:00', 22, 21, { site_health_scored: false })] },
  ];
  return { project_id: 9, method: 'change-calendar-v1', month, start: `${month}-01T00:00:00+00:00`, end: `${shiftMonth(month, 1)}-01T00:00:00+00:00`,
    timezone: 'UTC', sources: SOURCE_METHODS.map(([source, method]) => ({ source, method, truncated: false })),
    sources_not_included: [], days, methodology: { method: 'change-calendar-v1', rules: [] }, ...overrides };
}

type Reply = { status: number; body: Record<string, unknown> };
async function setup(reply: (month?: string) => Reply = (month) => ({ status: 200, body: body(month) }), language: 'en' | 'tr' = 'en') {
  const api = {
    productLanguage: vi.fn(async () => language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    projectChangeCalendar: vi.fn(async (_organization: number, _project: number, month?: string) => reply(month)),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectChangeCalendar);
  fixture.detectChanges();
  await settle(fixture);
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const dayButton = (root: HTMLElement, day: number) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('button.cal-day')).find((item) => text(item.querySelector('.cal-num')) === String(day))!;
const chips = (node: Element) => Array.from(node.querySelectorAll('.cal-chips li')).map(text);
const pairs = (node: Element) => Array.from(node.querySelectorAll('.cal-pairs > div')).map((item) => `${text(item.querySelector('dt'))}: ${text(item.querySelector('dd'))}`);
const navButton = (root: HTMLElement, label: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('.cal-nav button')).find((item) => text(item) === label)!;

describe('ProjectChangeCalendar', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-17T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('lays out the UTC month, words crawl page and audit events apart, and fetches once per month', async () => {
    const { api, fixture, root } = await setup();
    expect(api.projectChangeCalendar).toHaveBeenCalledExactlyOnceWith(7, 9, undefined);
    expect(text(root.querySelector('.cal-month'))).toBe('November 2026');
    // 1 November 2026 is a Sunday: six blanks before it in a Monday-first grid; days after today are not choosable.
    expect(root.querySelectorAll('.cal-grid > span[aria-hidden="true"]:not(.cal-weekday):not(.cal-day)')).toHaveLength(6);
    expect(root.querySelectorAll('button.cal-day')).toHaveLength(17);
    expect(root.querySelectorAll('.cal-day.is-future')).toHaveLength(13);
    expect(dayButton(root, 10).getAttribute('aria-label')).toBe('Tuesday, November 10, 2026: Events: 3');
    expect(dayButton(root, 5).getAttribute('aria-label')).toBe('Thursday, November 5, 2026: nothing observed');
    expect(Array.from(dayButton(root, 10).querySelectorAll('.cal-src')).map(text)).toEqual(['Crawled pages · 1', 'Audit issues · 1', 'Rank moves · 1']);
    // The newest day with events is open by default.
    expect(dayButton(root, 12).getAttribute('aria-pressed')).toBe('true');
    const detail = () => root.querySelector('.cal-detail')!;
    expect(text(detail())).toContain('This crawl has no site health score, so it has no audit issue event: not scored, not “no change”.');

    dayButton(root, 10).click(); fixture.detectChanges();
    expect(text(detail().querySelector('h2'))).toBe('Tuesday, November 10, 2026');
    const [page, issues, rank] = Array.from(detail().querySelectorAll('.cal-event'));
    // 23:30 UTC stays on the 10th whatever the browser's zone.
    expect(text(page.querySelector('.cal-head'))).toBe('Crawled pages · Nov 10, 2026, 11:30 PM UTC');
    expect(pairs(page)).toEqual(['Crawl: #21', 'Compared with crawl: #20', 'Base crawl completed: Oct 28, 2026, 8:00 AM UTC']);
    expect(chips(page)).toEqual(['+Newly found as a page: 1', '−No longer found as a page by the crawl: 1', '+Entered the crawled set: 2',
      '−Left the crawled set: 1', '=Found as a page in both crawls: 5']);
    expect(text(page)).toContain('different seed URLs'); expect(text(page)).toContain('At least one of the two crawls was partial.');
    expect(page.querySelector('a[href="/app/site-health/7/9"]')).not.toBeNull();
    expect(pairs(issues)).toEqual(['Health score: 82 · Good', 'Score change: -4', 'Compared with scored crawl: #20',
      'Base crawl completed: Oct 28, 2026, 8:00 AM UTC']);
    expect(chips(issues)).toEqual(['▼New issues: at least 2', '▲Fixed: at least 1', '·Not re-evaluated (not counted as fixed): at least 3']);
    expect(text(issues)).toContain('Counts are lower bounds: the stored URL lists were cut off.');
    expect(pairs(rank)).toEqual(['Keywords sampled: 4']);
    expect(chips(rank)).toEqual(['·No earlier sample to compare: 4']);
    expect(text(rank)).toContain('No keyword sampled this day had an earlier sample (no baseline).');
    expect(rank.querySelector('a[href="/app/rank-tracking/7/9"]')).not.toBeNull();
    expect(text(detail())).not.toMatch(/deleted|lost pages|lost links|no change/i);

    // A first snapshot has no baseline and no counts: never "new".
    dayButton(root, 3).click(); fixture.detectChanges();
    expect(text(detail())).toContain('No earlier completed crawl to compare with (no baseline).');
    expect(text(detail())).toContain('The first scored crawl: nothing to compare with (no baseline).');
    expect(detail().querySelector('.cal-chips')).toBeNull();
    expect(text(detail())).not.toMatch(/\bnew\b/i);

    dayButton(root, 5).click(); fixture.detectChanges();
    expect(text(detail().querySelector('h2'))).toBe('Thursday, November 5, 2026');
    expect(text(detail().querySelector('.empty-state'))).toBe('Nothing observed on this day: no included source completed a snapshot. That does not mean nothing changed.');
    expect(detail().querySelector('.cal-event')).toBeNull();
    expect(api.projectChangeCalendar).toHaveBeenCalledTimes(1);

    // The current month has no next month; the previous one is one request.
    expect(navButton(root, 'Next month').disabled).toBe(true);
    navButton(root, 'Previous month').click(); await settle(fixture);
    expect(api.projectChangeCalendar).toHaveBeenLastCalledWith(7, 9, '2026-10');
    expect(text(root.querySelector('.cal-month'))).toBe('October 2026');
    expect(text(root.querySelector('.empty-state strong'))).toBe('Nothing observed this month');
    expect(text(root.querySelector('.empty-state span'))).toBe('No included source completed a snapshot in this month. That does not mean nothing changed.');
    expect(root.querySelectorAll('button.cal-day')).toHaveLength(31);
    expect(root.querySelector('.cal-detail')).toBeNull();
    expect(navButton(root, 'Next month').disabled).toBe(false);
    expect(Array.from(root.querySelectorAll('.cal-method li')).map(text)).toEqual([...RULES]);
    expect(text(root.querySelector('.cal-method .field-help'))).toContain('Rank moves: rank-metrics-v1');
  });

  it('qualifies empty days when a source was truncated, lists sources not included, and handles errors', async () => {
    let status = 200, reply = body('2026-11', { sources: SOURCE_METHODS.map(([source, method]) => ({ source, method, truncated: source === 'pages' })),
      sources_not_included: ['crux_regressions'] });
    const { api, fixture, root } = await setup(() => ({ status, body: reply }));
    const notes = Array.from(root.querySelectorAll('.cal-note')).map(text);
    expect(notes).toEqual(['Crawled pages: the monthly limit was reached, so its older events this month are left out.',
      'Not included yet, so a day without them says nothing about them: Field speed (CrUX)']);
    dayButton(root, 5).click(); fixture.detectChanges();
    expect(text(root.querySelector('.cal-detail'))).toContain('Some sources reached their monthly limit, so their older events may be missing.');

    status = 404; await fixture.componentInstance.load(); fixture.detectChanges();
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.forbidden);
    expect(root.querySelector('.cal-grid')).toBeNull();
    status = 500; await fixture.componentInstance.load(); fixture.detectChanges();
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
    status = 200; reply = body('2026-11', { project_id: 8 });
    const retry = Array.from(root.querySelectorAll('button')).find((item) => text(item) === 'Retry')!;
    retry.click(); await settle(fixture);
    expect(api.projectChangeCalendar).toHaveBeenCalledTimes(4);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);

    expect(readCalendar(body(), 9, null)).not.toBeNull();
    expect(readCalendar(body(), 9, '2026-10')).toBeNull();
    expect(readCalendar(body('2026-11', { timezone: 'Europe/Istanbul' }), 9, null)).toBeNull();
    const day = (events: unknown[], date = '2026-11-04') => body('2026-11', { days: [{ date, events }] });
    expect(readCalendar(day([pages('2026-11-04T01:00:00Z', 5, null)], '2026-12-01'), 9, null)).toBeNull();
    expect(readCalendar(day([]), 9, null)).toBeNull();
    expect(readCalendar(day([pages('2026-11-04T01:00:00Z', 5, null, { counts: { new: 3, lost: 0, entered: 0, left: 0, unchanged: 0 } })]), 9, null)).toBeNull();
    expect(readCalendar(day([pages('2026-11-04T01:00:00Z', 5, 4, { counts: { new: -1, lost: 0, entered: 0, left: 0, unchanged: 0 } })]), 9, null)).toBeNull();
    expect(readCalendar(day([audit('2026-11-04T01:00:00Z', 5, 4, { exact: null })]), 9, null)).toBeNull();
    expect(readCalendar(day([audit('2026-11-04T01:00:00Z', 5, null, { score_change: 3 })]), 9, null)).toBeNull();
    expect(readCalendar(day([{ source: 'referring_domains', at: 'not a date' }]), 9, null)).toBeNull();
    const rank = { source: 'rank_moves', date: '2026-11-04', at: '2026-11-04T01:00:00Z', keywords_sampled: 1, base: null,
      counts: { improved: 0, declined: 0, unchanged: 0, entered: 0, left: 0, not_comparable: 0, no_baseline: 1 } };
    expect(readCalendar(day([rank]), 9, null)).not.toBeNull();
    expect(readCalendar(day([{ ...rank, counts: null }]), 9, null)).toBeNull();
    expect(readCalendar(day([{ ...rank, base: { per_keyword: true, earliest_period_start: '2026-10-01', latest_period_start: '2026-09-01' } }]), 9, null)).toBeNull();
    expect(readCalendar(day([hosts('2026-11-04T01:00:00Z', 5, null, { counts: { entered: 1, left: 0, unchanged: 0 } })]), 9, null)).toBeNull();
    expect(readCalendar(day([hosts('2026-11-04T01:00:00Z', 5, 4, { baseline_not_loaded: true })]), 9, null)).toBeNull();
    expect(readCalendar(day([crux('2026-11-04T01:00:00Z', 5, { ...NOT_ASSESSED_CRUX, metrics: crux('2026-11-04T01:00:00Z', 5).metrics })]), 9, null)).toBeNull();
    expect(readCalendar(day([crux('2026-11-04T01:00:00Z', 5, { ...NOT_ASSESSED_CRUX, state: 'no_worsening' })]), 9, null)).toBeNull();
    expect(readCalendar(day([crux('2026-11-04T01:00:00Z', 5, { counts: null })]), 9, null)).toBeNull();
    expect(readCalendar(day([crux('2026-11-04T01:00:00Z', 5, { period: { start: '2026-11-04', end: '2026-10-08' } })]), 9, null)).toBeNull();
  });

  it('words rank, referring-host and CrUX events with their own vocabulary and base', async () => {
    const { fixture, root } = await setup();
    const events = () => Array.from(root.querySelectorAll('.cal-detail .cal-event'));
    dayButton(root, 6).click(); fixture.detectChanges();
    const [competitor, notLoaded, material, repeat, notAssessed] = events();
    expect(pairs(competitor)).toEqual(['Target: Competitor', 'Host: rival.example', 'Sample: #31', 'Compared with sample: #30',
      'Base sample collected: Oct 30, 2026, 7:00 AM UTC']);
    expect(competitor.querySelectorAll('dd[lang=""]')).toHaveLength(1);
    expect(chips(competitor)).toEqual(['+Referring hosts that entered the stored 20-record sample: 2',
      '−Referring hosts that left the stored 20-record sample: 1', '=Referring hosts in both samples: 5']);
    expect(competitor.querySelector('a[href="/app/backlinks/7/9"]')).not.toBeNull();
    expect(pairs(notLoaded).slice(0, 2)).toEqual(['Target: This project', 'Host: example.com']);
    expect(text(notLoaded)).toContain('baseline not loaded. This is not necessarily its first sample.');
    expect(text(notLoaded)).not.toContain('first stored sample');
    expect(text(material.querySelector('.cal-head'))).toBe('Field speed (CrUX) · Collected on Nov 6, 2026, 9:00 AM UTC');
    expect(pairs(material)).toEqual(['Observation: #41', 'Collection job: #40', 'Device: Phone', 'Field data for: This page',
      'Previous period: Oct 1, 2026 – Oct 28, 2026', 'Latest period: Oct 8, 2026 – Nov 4, 2026']);
    const metrics = Array.from(material.querySelectorAll('.cal-metrics li'));
    expect(metrics.map((item) => text(item.querySelector('app-compare-chip')))).toEqual(['▼LCP: Material worsening candidate (field data)',
      '=INP: No threshold worsening observed', '=CLS: No threshold worsening observed']);
    expect(metrics.map((item) => text(item.querySelector('.muted')))).toEqual([
      'Previous period: 2400 ms (Good) · Latest period: 2900 ms (Needs improvement) · increase: 500 ms',
      'Previous period: 150 ms (Good) · Latest period: 160 ms (Good)', 'Previous period: 0.05 (Good) · Latest period: 0.10 (Good)']);
    expect(material.querySelector('a[href="/app/page-speed/7/9"]')).not.toBeNull();
    expect(pairs(repeat)).toContain('Repeats observation: #41');
    expect(text(repeat)).toContain('repeats the comparison of an earlier one');
    expect(text(notAssessed)).toContain('Not assessed: the member, key or source that collected it is no longer current.');
    expect(notAssessed.querySelector('.cal-metrics')).toBeNull();
    expect(text(notAssessed)).not.toMatch(/no threshold worsening|material worsening/i);
    // Chip labels never claim gained/lost links or regressions (the disclaimers below them may name those words).
    expect(Array.from(root.querySelectorAll('.cal-detail app-compare-chip')).map(text).join(' ')).not.toMatch(/regress|gained|lost|new/i);

    dayButton(root, 8).click(); fixture.detectChanges();
    const [rank, exactZero, inexactZero] = events();
    expect(pairs(rank)).toEqual(['Keywords sampled: 6', 'Previous samples from periods: Sep 1, 2026 – Oct 1, 2026']);
    expect(chips(rank)).toEqual(['▲Improved: 2', '▼Declined: 1', '=Unchanged: 1', '+Entered the returned top 10: 1', '−Left the returned top 10: 1']);
    expect(text(rank)).toContain('Each keyword is compared with its own previous sample; counts are keywords.');
    expect(text(exactZero)).toContain('No issue changed between the two scored crawls.');
    expect(text(exactZero)).not.toContain('lower bounds');
    expect(text(inexactZero)).toContain('No issue change found in the stored lists, which were cut off: this is not proof of no change.');
    expect(text(inexactZero)).toContain('Counts are lower bounds: the stored URL lists were cut off.');
  });

  it('keeps a day with events choosable when the client clock is behind the server', async () => {
    vi.setSystemTime(new Date('2026-11-11T12:00:00Z'));
    const { root } = await setup();
    expect(dayButton(root, 12)).toBeTruthy();
    expect(root.querySelectorAll('button.cal-day')).toHaveLength(12);
    expect(root.querySelectorAll('.cal-day.is-future')).toHaveLength(18);
    expect(dayButton(root, 12).getAttribute('aria-pressed')).toBe('true');
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...Object.values(SOURCE_LABELS), ...Object.values(PAGE_LABELS), ...Object.values(ISSUE_LABELS),
      ...Object.values(BAND_LABELS), ...RULES, ...Object.values(MESSAGES), ...Object.values(RANK_LABELS), ...Object.values(HOST_LABELS),
      ...Object.values(SCOPE_LABELS), ...Object.values(CRUX_LABELS), ...Object.values(NOT_ASSESSED), ...Object.values(GRADE_LABELS),
      ...Object.values(FORM_FACTORS), ...Object.values(GRAINS), 'Open page speed', 'Open backlinks', 'Another source', 'Date unknown'];
    expect(texts.filter((item) => !Object.hasOwn(changeCalendarTurkish, item))).toEqual([]);
    const reply = body('2026-11', { sources: SOURCE_METHODS.map(([source, method]) => ({ source, method, truncated: true })),
      sources_not_included: ['crux_regressions'] });
    const { fixture, root, component } = await setup(() => ({ status: 200, body: reply }), 'tr');
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((item: string) => { seen.add(item); return original(item); });
    for (const day of [3, 5, 6, 8, 12, 10]) { dayButton(root, day).click(); fixture.detectChanges(); }
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(text(root.querySelector('h1'))).toBe('Değişiklik takvimi');
    expect(text(root.querySelector('.cal-month'))).toBe('Kasım 2026');
    expect(root.textContent).toContain('Tarama artık sayfa olarak bulmadı: 1');
    expect([...seen].filter((item) => !Object.hasOwn(changeCalendarTurkish, item))).toEqual([]);
    expect(seen.size).toBeGreaterThan(30);
  });
});
