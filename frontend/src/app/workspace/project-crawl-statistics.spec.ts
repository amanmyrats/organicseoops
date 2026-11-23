import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { REASON_LABELS } from './crawl-pages-compare';
import { LINK_STATES, MESSAGES, ProjectCrawlStatistics, RULES, SITEMAP_STATES, crawlStatisticsTurkish, readCrawlOptions, readStatistics } from './project-crawl-statistics';

const row = (url: string, relative: number, extra: Record<string, unknown> = {}) => ({
  url, score: relative / 200, relative, inbound_links: 3, outbound_links: 2, depth: 1, is_entry: false, ...extra });

function body(crawl = 31, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: 9, method: 'crawl-statistics-v1',
    crawl: { crawl_run_id: crawl, crawl_completed_at: '2026-11-10T08:00:00+00:00', status: 'succeeded', coverage_state: 'complete_for_crawl_scope',
      coverage_reasons: [], pages_attempted: 12, page_limit: 25 },
    pages_counted: 10,
    links: {
      coverage_state: 'complete_for_crawl_scope', entries: ['https://example.com/'], observed_links: 40, unobserved_internal_targets: 2,
      link_importance: { damping: 0.85, rows_total: 10, rows: [row('https://example.com/', 100, { is_entry: true, depth: 0 }), row('https://example.com/pricing', 62.5)] },
      depth: { histogram: [{ depth: 0, pages: 1 }, { depth: 1, pages: 6 }, { depth: 2, pages: 3 }], max_depth: 2,
        unreachable: { state: 'unreachable_candidate', pages: 1, urls: ['https://example.com/hidden'] } },
      single_inbound: { pages: 2, urls: ['https://example.com/a', 'https://example.com/b'] },
      no_inbound: { state: 'orphan_candidate', pages: 1, urls: [{ url: 'https://example.com/lonely', in_sitemap: true }] },
    },
    sitemap: { state: 'available', sitemap_urls: 14, truncated: false, sitemap_failures: 0, crawl_budget_reached: true, crawled_in_sitemap: 9,
      not_attempted: { pages: 5, urls: ['https://example.com/later'] }, sitemap_not_a_page: { pages: 1, urls: ['https://example.com/moved'] },
      crawled_not_in_sitemap: { pages: 1, urls: ['https://example.com/not-listed'] } },
    canonical: { pages: 10, absent: 3, self: 5, other_in_scope: 1, outside_scope: 1,
      other_examples: [{ url: 'https://example.com/copy', canonical_url: 'https://example.com/original' }] },
    hreflang: { pages: 10, pages_with_hreflang: 4, pages_without_hreflang: 6, pages_without_self_reference: 1, pages_without_x_default: 2,
      malformed_codes: 1, languages: [{ code: 'en', pages: 4 }, { code: 'tr', pages: 3 }] },
    markup: { pages: 10, pages_with_markup: 7, pages_without_markup: 3, pages_with_invalid_syntax: 1, pages_with_type_issues: 2,
      pages_with_limit_observations: 0, types: [{ type: 'Organization', pages: 7 }, { type: 'FAQPage', pages: 2 }] },
    methodology: { method: 'crawl-statistics-v1', rules: [] }, ...overrides };
}
const health = (ids: number[]) => ({ project_id: 9, snapshots: ids.slice(0, 1).map((id) => ({ crawl_run_id: id, crawl_completed_at: '2026-11-10T08:00:00+00:00' })),
  unscored_crawls: ids.slice(1).map((id, index) => ({ crawl_run_id: id, crawl_completed_at: `2026-11-0${8 - index}T08:00:00+00:00` })) });

type Reply = { status: number; body: Record<string, unknown> };
async function setup(options: { stats?: (crawl?: number) => Reply; site?: Reply; language?: 'en' | 'tr'; query?: Record<string, string | string[]> } = {}) {
  const { stats = (crawl) => ({ status: 200, body: body(crawl ?? 31) }), site = { status: 200, body: health([31, 30, 29]) }, language = 'en' } = options;
  const api = {
    productLanguage: vi.fn(async () => language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    projectSiteHealth: vi.fn(async () => site),
    projectCrawlStatistics: vi.fn(async (_organization: number, _project: number, crawl?: number) => stats(crawl)),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable(),
      snapshot: { queryParamMap: convertToParamMap(options.query ?? {}) } } }] });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ProjectCrawlStatistics);
  fixture.detectChanges();
  await settle(fixture);
  return { api, fixture, navigate, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const section = (root: HTMLElement, id: string) => root.querySelector(`section[aria-labelledby="${id}"]`) as HTMLElement;

describe('ProjectCrawlStatistics', () => {
  it('shows the latest crawl: summary, importance, depth, link structure, sitemap, canonical, hreflang and markup', async () => {
    const { api, root } = await setup();
    expect(api.projectCrawlStatistics).toHaveBeenCalledWith(7, 9, undefined);
    expect(text(root.querySelector('h1'))).toBe('Crawl statistics');
    const crawl = text(section(root, 'cs-crawl-title'));
    expect(crawl).toContain('Crawl #31');
    expect(crawl).toContain('12 / 25 pages attempted · 10 counted as pages');
    expect(crawl).toContain('Complete for the crawl scope');
    expect(Array.from(root.querySelectorAll('.cs-kpis')[0].querySelectorAll('li')).map(text)).toEqual([
      'Pages counted10', 'Observed internal links40', 'Deepest page (clicks)2', 'Pages with one inbound link2', 'Pages with no inbound link1']);

    const importance = section(root, 'cs-importance');
    const rows = Array.from(importance.querySelectorAll('tbody tr')).map((item) => Array.from(item.children).map(text));
    expect(rows[0]).toEqual(['https://example.com/Start URL', '100.0', '50.0%', '3', '2', '0']);
    expect(rows[1][1]).toBe('62.5');
    expect(text(importance)).toContain('not Google’s PageRank and not a backlink metric');
    expect(text(importance)).toContain('Shown: 2 / 10');
    expect(text(importance)).toContain('never fetched, so they are not ranked: 2');

    const depth = section(root, 'cs-depth');
    expect(Array.from(depth.querySelectorAll('.cs-histogram tbody tr')).map(text)).toEqual(['0 1', '1 6', '2 3']);
    expect(text(depth)).toContain('Pages no observed link path reaches: 1');
    expect(text(depth)).toContain(LINK_STATES['unreachable_candidate']);
    expect(text(depth)).toContain('https://example.com/hidden');

    const structure = text(section(root, 'cs-structure'));
    expect(structure).toContain('Pages with exactly one inbound link: 2');
    expect(structure).toContain('https://example.com/lonelyIn the sitemap');
    expect(structure).toContain(LINK_STATES['orphan_candidate']);

    const sitemap = text(section(root, 'cs-sitemap'));
    expect(sitemap).toContain(SITEMAP_STATES['available']);
    expect(sitemap).toContain('Sitemap URLs the crawl did not attempt: 5');
    expect(sitemap).toContain('Shown: 1 / 5');
    expect(sitemap).toContain('Not attempted is not the same as missing');
    expect(sitemap).toContain('may simply not have been reached yet');
    expect(sitemap).toContain('Crawled pages that are not in the sitemap: 1');
    expect(sitemap).not.toContain('not read in full');

    expect(text(section(root, 'cs-canonical'))).toContain('https://example.com/copy → https://example.com/original');
    expect(text(section(root, 'cs-canonical'))).toContain('No canonical tag3');
    expect(Array.from(section(root, 'cs-hreflang').querySelectorAll('.cs-chips li')).map(text)).toEqual(['en · 4', 'tr · 3']);
    expect(Array.from(section(root, 'cs-markup').querySelectorAll('.cs-chips li')).map(text)).toEqual(['Organization · 7', 'FAQPage · 2']);
    expect(Array.from(root.querySelectorAll('.cs-method li')).map(text)).toHaveLength(RULES.length);
    expect(root.querySelector('.cs-method code')?.getAttribute('lang')).toBe('en');
  });

  it('names partial coverage and never calls candidates or unlisted pages proven', async () => {
    const partial = body(31, {
      crawl: { ...(body()['crawl'] as object), coverage_state: 'partial', coverage_reasons: ['queue_remaining', 'job_cancelled'] },
      links: { ...(body()['links'] as Record<string, unknown>), coverage_state: 'partial',
        depth: { histogram: [{ depth: 0, pages: 1 }], max_depth: 0, unreachable: { state: 'unknown_partial_coverage', pages: 2, urls: [] } },
        no_inbound: { state: 'unknown_partial_coverage', pages: 0, urls: [] } },
      sitemap: { ...(body()['sitemap'] as object), state: 'partial', crawled_not_in_sitemap: null } });
    const { root } = await setup({ stats: () => ({ status: 200, body: partial }) });
    const crawl = text(section(root, 'cs-crawl-title'));
    expect(crawl).toContain('Partial coverage');
    expect(crawl).toContain(REASON_LABELS['queue_remaining']);
    expect(crawl).toContain('the crawl job did not fully succeed');
    expect(text(section(root, 'cs-depth'))).toContain('Unknown: this crawl covered only part of its scope');
    expect(text(section(root, 'cs-depth'))).not.toContain('Unreachable candidates');
    const sitemap = text(section(root, 'cs-sitemap'));
    expect(sitemap).toContain(SITEMAP_STATES['partial']);
    expect(sitemap).toContain('are not reported, because the sitemap was not read in full');
    expect(sitemap).not.toContain('Crawled pages that are not in the sitemap:');
  });

  it('says so when no sitemap was recorded, no hreflang or markup exists, or no page answered', async () => {
    const base = body();
    const { root } = await setup({ stats: () => ({ status: 200, body: { ...base, sitemap: { state: 'not_recorded' },
      hreflang: { ...(base['hreflang'] as object), pages_with_hreflang: 0, languages: [] },
      markup: { ...(base['markup'] as object), pages_with_markup: 0, types: [] } } }) });
    expect(text(section(root, 'cs-sitemap'))).toBe(`Sitemap and crawled pages${SITEMAP_STATES['not_recorded']}`);
    expect(text(section(root, 'cs-hreflang'))).toContain('No crawled page declares hreflang alternates.');
    expect(text(section(root, 'cs-markup'))).toContain('No crawled page carries structured data.');
  });

  it('says so when no crawled page answered successfully', async () => {
    const { root } = await setup({ stats: () => ({ status: 200, body: { ...body(), pages_counted: 0 } }) });
    expect(text(root)).toContain('nothing to rank or count');
    expect(root.querySelector('.cs-kpis')).toBeNull();
  });

  it('shows an empty state without a completed crawl and hides the picker when the crawl list is unavailable', async () => {
    const { root } = await setup({ stats: () => ({ status: 200, body: { project_id: 9, method: 'crawl-statistics-v1', crawl: null } }),
      site: { status: 403, body: {} } });
    expect(text(root.querySelector('.empty-state'))).toContain('No completed crawl yet');
    expect(root.querySelector('a[href="/app/first-audit/7/9"]')).toBeTruthy();
    expect(root.querySelector('#cs-crawl')).toBeNull();
    expect(root.querySelector('a.button-link[href="/app/first-audit/7/9"]')).toBeTruthy();
    expect(root.querySelector('app-setup-preview figure[data-shape="kpis"] figcaption')?.textContent).toContain('not your data');
  });

  it('offers the project’s crawls and loads the chosen one; an answer for another crawl is refused', async () => {
    const { api, fixture, component, root } = await setup();
    const select = root.querySelector('#cs-crawl') as HTMLSelectElement;
    expect(Array.from(select.options).map((item) => item.value)).toEqual(['31', '30', '29']);
    expect(select.value).toBe('31');
    select.value = '30'; select.dispatchEvent(new Event('change')); await settle(fixture);
    expect(api.projectCrawlStatistics).toHaveBeenLastCalledWith(7, 9, 30);
    expect(text(section(root, 'cs-crawl-title'))).toContain('Crawl #30');
    api.projectCrawlStatistics.mockImplementationOnce(async () => ({ status: 200, body: body(99) }));
    component.choose(29); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
    expect(root.querySelector('.cs-kpis')).toBeNull();
  });

  it('words each failure, retries, and ignores a foreign project’s answer', async () => {
    let status = 403;
    const { api, fixture, component, root } = await setup({ stats: () => ({ status, body: {} }) });
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.forbidden);
    status = 404; component.choose(30); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.notFound);
    status = 500; await component.load(); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
    expect(root.querySelector('button.button-secondary')).toBeTruthy();
    api.projectCrawlStatistics.mockImplementationOnce(async () => ({ status: 200, body: { ...body(30), project_id: 10 } }));
    await component.load(); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
  });

  it('C23.1: opens the crawl a shared link names, writes a choice back, and falls back to the latest for a stale or malformed id', async () => {
    const { api, fixture, navigate, root } = await setup({ query: { crawl: '30', org: '7' } });
    expect(api.projectCrawlStatistics).toHaveBeenCalledExactlyOnceWith(7, 9, 30);
    expect(text(section(root, 'cs-crawl-title'))).toContain('Crawl #30');
    expect((root.querySelector('#cs-crawl') as HTMLSelectElement).value).toBe('30');
    expect(navigate).not.toHaveBeenCalled();
    const select = root.querySelector('#cs-crawl') as HTMLSelectElement;
    select.value = '29'; select.dispatchEvent(new Event('change')); await settle(fixture);
    expect(api.projectCrawlStatistics).toHaveBeenLastCalledWith(7, 9, 29);
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '29' }, queryParamsHandling: 'merge', replaceUrl: true }));
    TestBed.resetTestingModule();

    // A deleted or foreign crawl is a 404: the latest crawl is shown and the id leaves the address.
    const stale = await setup({ query: { crawl: '5' }, stats: (crawl) => crawl === 5 ? { status: 404, body: {} } : { status: 200, body: body(crawl ?? 31) } });
    expect(stale.api.projectCrawlStatistics.mock.calls.map((call) => call[2])).toEqual([5, undefined]);
    expect(text(section(stale.root, 'cs-crawl-title'))).toContain('Crawl #31');
    expect(stale.root.querySelector('[role="alert"]')).toBeNull();
    expect(stale.navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: null } }));
    TestBed.resetTestingModule();

    const malformed = await setup({ query: { crawl: '30x' } });
    expect(malformed.api.projectCrawlStatistics).toHaveBeenCalledExactlyOnceWith(7, 9, undefined);
  });

  it('validates what it renders', () => {
    expect(readStatistics(body(), 9, null)).not.toBeNull();
    expect(readStatistics(body(), 9, 31)).not.toBeNull();
    expect(readStatistics(body(), 9, 30)).toBeNull();
    expect(readStatistics(body(), 8, null)).toBeNull();
    expect(readStatistics({ ...body(), method: 'other' }, 9, null)).toBeNull();
    expect(readStatistics({ ...body(), pages_counted: -1 }, 9, null)).toBeNull();
    expect(readStatistics({ ...body(), sitemap: { state: 'available' } }, 9, null)).toBeNull();
    expect(readStatistics({ project_id: 9, method: 'crawl-statistics-v1', crawl: null }, 9, null)).not.toBeNull();
    expect(readStatistics({ project_id: 9, method: 'crawl-statistics-v1', crawl: null }, 9, 31)).toBeNull();
    expect(readCrawlOptions(health([29, 31, 30]), 9).map((item) => item.crawl_run_id)).toEqual([29, 31, 30]);
    expect(readCrawlOptions(health([31]), 8)).toEqual([]);
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...RULES, ...Object.values(MESSAGES), ...Object.values(SITEMAP_STATES), ...Object.values(LINK_STATES)];
    expect(texts.filter((item) => !Object.hasOwn(crawlStatisticsTurkish, item))).toEqual([]);
    const partial = body(31, {
      crawl: { ...(body()['crawl'] as object), coverage_state: 'partial', coverage_reasons: ['queue_remaining'] },
      links: { ...(body()['links'] as Record<string, unknown>),
        depth: { histogram: [], max_depth: null, unreachable: { state: 'unknown_partial_coverage', pages: 2, urls: ['https://example.com/x'] } } } });
    for (const reply of [body(), partial]) {
      TestBed.resetTestingModule();
      const { fixture, root, component } = await setup({ stats: () => ({ status: 200, body: reply }), language: 'tr' });
      const seen = new Set<string>(), original = component.t.bind(component);
      vi.spyOn(component, 't').mockImplementation((item: string) => { seen.add(item); return original(item); });
      component.answer.set(null); component.answer.set(reply as never);
      await settle(fixture);
      expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
      expect(text(root.querySelector('h1'))).toBe('Tarama istatistikleri');
      expect([...seen].filter((item) => !Object.hasOwn(crawlStatisticsTurkish, item))).toEqual([]);
      expect(seen.size).toBeGreaterThan(20);
    }
  });
});
