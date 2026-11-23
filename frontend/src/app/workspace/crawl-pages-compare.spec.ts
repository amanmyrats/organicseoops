import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { COUNTED, CrawlPagesCompare, FETCH_FAILED_NOTE, MESSAGES, OBSERVATION_LABELS, PagesLink, REASON_LABELS, RULES, STATE_LABELS,
  crawlPagesTurkish, readPagesCompare } from './crawl-pages-compare';

const CRAWLS = [
  { crawl_run_id: 30, crawl_completed_at: '2026-11-10T09:00:00Z' },
  { crawl_run_id: 20, crawl_completed_at: '2026-11-03T09:00:00Z' },
  { crawl_run_id: 10, crawl_completed_at: null },
];
const obs = (observation: string, status_code: number | null) => ({ observation, status_code });
const side = (id: number, overrides: Record<string, unknown> = {}) => ({ crawl_run_id: id, crawl_completed_at: '2026-11-10T09:00:00+00:00',
  status: 'succeeded', coverage_state: 'complete_for_crawl_scope', coverage_reasons: [], pages_attempted: 12, page_limit: 25, ...overrides });

function body(base: number, target: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { project_id: 9, method: 'crawl-pages-compare-v1', base: side(base), target: side(target), seeds_match: true,
    counts: { new: 1, lost: 1, entered: 1, left: 1, improved: 0, declined: 0, unchanged: 1, not_comparable: 0, no_baseline: 0 },
    rows: [
      { url: 'https://example.test/<b>new</b>', state: 'new', base: obs('not_a_page', 404), target: obs('page', 200) },
      { url: 'https://example.test/gone', state: 'lost', base: obs('page', 200), target: obs('not_a_page', 410) },
      { url: 'https://example.test/entered', state: 'entered', base: obs('not_attempted', null), target: obs('page', 200) },
      { url: 'https://example.test/left', state: 'left', base: obs('page', 200), target: obs('fetch_failed', null) },
      { url: 'https://example.test/', state: 'unchanged', base: obs('page', 304), target: obs('page', 200) },
    ], methodology: { method: 'crawl-pages-compare-v1', rules: [] }, ...overrides };
}

type Linked = { base: number | null; target: number | null; run: boolean; picked: (view: PagesLink) => void };
async function render(api: { projectCrawlPagesCompare: ReturnType<typeof vi.fn> }, options: { language?: 'en' | 'tr'; segment?: string; linked?: Linked } = {}) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(CrawlPagesCompare);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('crawls', CRAWLS);
  if (options.language) fixture.componentRef.setInput('language', options.language);
  if (options.segment) fixture.componentRef.setInput('segmentName', options.segment);
  if (options.linked) {
    fixture.componentRef.setInput('linkedBase', options.linked.base);
    fixture.componentRef.setInput('linkedTarget', options.linked.target);
    fixture.componentRef.setInput('runLinked', options.linked.run);
    fixture.componentInstance.picked.subscribe(options.linked.picked);
  }
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const submit = async () => {
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable(); fixture.detectChanges();
  };
  return { fixture, root, component: fixture.componentInstance, submit };
}

describe('CrawlPagesCompare', () => {
  it('C23.1e: compares a linked pair once, corrects a pair its list cannot show and reports every pick', async () => {
    const api = { projectCrawlPagesCompare: vi.fn(async (_o: number, _p: number, target: number, base: number) => ({ status: 200, body: body(base, target) })) };
    const picked = vi.fn();
    const { root, fixture, component } = await render(api, { linked: { base: 10, target: 20, run: true, picked } });
    expect(api.projectCrawlPagesCompare).toHaveBeenCalledExactlyOnceWith(7, 9, 20, 10);
    expect(picked).not.toHaveBeenCalled();
    expect((root.querySelector('#cpc-base') as HTMLSelectElement).value).toBe('10');
    expect((root.querySelector('#cpc-target') as HTMLSelectElement).value).toBe('20');
    expect(root.querySelector('.cpc-sides')).not.toBeNull();
    // A new crawl list (as after a suppression refresh) keeps the pair but never compares it again.
    fixture.componentRef.setInput('crawls', [...CRAWLS]); fixture.detectChanges(); await fixture.whenStable();
    expect(api.projectCrawlPagesCompare).toHaveBeenCalledOnce();
    expect(component.view()).toEqual({ base: 10, target: 20 });
    component.pick('target', 10); fixture.detectChanges();
    expect(picked).toHaveBeenLastCalledWith({ base: 20, target: 10 });

    TestBed.resetTestingModule();
    const stale = vi.fn(), fresh = { projectCrawlPagesCompare: vi.fn() };
    const second = await render(fresh, { linked: { base: 99, target: 30, run: true, picked: stale } });
    expect(fresh.projectCrawlPagesCompare).not.toHaveBeenCalled();
    expect(stale).toHaveBeenCalledExactlyOnceWith({ base: null, target: 30 });
    expect(second.component.baseId()).toBe(20);
    // Without the run flag (a reload), a linked pair is only preselected.
    TestBed.resetTestingModule();
    const quiet = { projectCrawlPagesCompare: vi.fn() };
    const third = await render(quiet, { linked: { base: 10, target: 30, run: false, picked: vi.fn() } });
    expect(quiet.projectCrawlPagesCompare).not.toHaveBeenCalled();
    expect(third.component.view()).toEqual({ base: 10, target: 30 });
  });

  it('compares on submit only, sends the earlier crawl as base, and words membership states without new/lost', async () => {
    const api = { projectCrawlPagesCompare: vi.fn(async (_o: number, _p: number, target: number, base: number) => ({ status: 200, body: body(base, target) })) };
    const { root, submit, fixture, component } = await render(api, { segment: 'Blog' });
    expect(api.projectCrawlPagesCompare).not.toHaveBeenCalled();
    expect(root.textContent).toContain('This comparison covers the whole site, not the segment shown above:');
    // Picking the older crawl as "later" still sends it as base, so "no longer found" keeps its time meaning.
    component.pick('target', 10); fixture.detectChanges();
    expect(component.targetId()).toBe(10);
    expect(component.baseId()).toBe(30);
    component.pick('base', 30); fixture.detectChanges();
    await submit();
    expect(api.projectCrawlPagesCompare).toHaveBeenCalledWith(7, 9, 30, 10);
    const counts = Array.from(root.querySelectorAll('.cpc-counts li')).map((item) => item.textContent?.trim());
    expect(counts).toEqual(['+Newly found as a page: 1', '−No longer found as a page by the crawl: 1', '+Entered the crawled set: 1',
      '−Left the crawled set: 1', '=A page in both crawls: 1']);
    let rows = Array.from(root.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(4);
    expect(rows[0].querySelector('th span[lang=""]')?.textContent).toBe('https://example.test/<b>new</b>');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    expect(rows[0].textContent).toContain('Not a page (redirect, 404 or 410) · 404');
    expect(rows[1].textContent).toContain('No longer found as a page by the crawl');
    expect(rows[2].textContent).toContain('Not crawled');
    expect(rows[3].textContent).toContain('Fetch failed');
    for (const row of rows.slice(2)) expect(/\b(new|lost|deleted)\b/i.test(row.querySelector('.badge')?.textContent ?? '')).toBe(false);
    (root.querySelector('.cpc-toggle input') as HTMLInputElement).click(); fixture.detectChanges();
    rows = Array.from(root.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(5);
    expect(rows[4].textContent).toContain('Page · 304');
  });

  it('explains partial coverage and different seeds, and treats no baseline as a state', async () => {
    const partial = side(30, { coverage_state: 'partial', coverage_reasons: ['job_partially_succeeded', 'queue_remaining', 'job_failed', 'mystery'] });
    const api = { projectCrawlPagesCompare: vi.fn(async (_o: number, _p: number, _t: number, base: number) => ({ status: 200,
      body: body(base, 30, { target: partial, seeds_match: false, counts: { entered: 1, unchanged: 0 },
        rows: [{ url: 'https://example.test/a', state: 'entered', base: obs('not_attempted', null), target: obs('page', 200) }] }) })) };
    const { root, submit } = await render(api);
    await submit();
    expect(root.textContent).toContain('Partial coverage');
    const reasons = Array.from(root.querySelectorAll('.cpc-reasons li')).map((item) => item.textContent?.trim());
    expect(reasons).toEqual(['the crawl job only partly succeeded', 'URLs were still queued when the page limit was reached',
      'the crawl job did not fully succeed', 'another coverage limit was recorded']);
    expect(root.textContent).toContain('The two crawls started from different seed URLs');
    // A served no-baseline answer (no base asked for) is a worded state, not an error.
    const noBaseline = readPagesCompare(body(20, 30, { base: null, seeds_match: null, counts: { no_baseline: 1 },
      rows: [{ url: 'https://example.test/', state: 'no_baseline', base: null, target: obs('page', 200) }] }), 9, 30, null);
    expect(noBaseline?.rows[0].state).toBe('no_baseline');
  });

  it('rejects a foreign or malformed answer whole and words 404 and failures as alerts', async () => {
    expect(readPagesCompare(body(20, 30), 9, 30, 20)).not.toBeNull();
    expect(readPagesCompare(body(20, 30, { project_id: 8 }), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(20, 30, { method: 'other' }), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(20, 31), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(21, 30), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(20, 30, { seeds_match: null }), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(20, 30, { rows: [{ url: 'x', state: 'gone', base: obs('page', 200), target: obs('page', 200) }] }), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(20, 30, { rows: [{ url: 'x', state: 'new', base: obs('maybe', 200), target: obs('page', 200) }] }), 9, 30, 20)).toBeNull();
    expect(readPagesCompare(body(20, 30, { rows: [{ url: 'x', state: 'new', base: null, target: obs('page', 200) }] }), 9, 30, 20)).toBeNull();

    const api = { projectCrawlPagesCompare: vi.fn(async (): Promise<{ status: number; body: Record<string, unknown> }> =>
      ({ status: 404, body: { detail: 'Crawl not found.' } })) };
    const { root, submit } = await render(api);
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.notFound);
    expect(root.querySelector('table')).toBeNull();
    api.projectCrawlPagesCompare.mockImplementation(async () => ({ status: 200, body: body(20, 30, { project_id: 8 }) }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);
  });

  it('has Turkish for every label, reason, rule and message, and renders Turkish', async () => {
    const texts = [...Object.values(STATE_LABELS), ...Object.values(OBSERVATION_LABELS), ...Object.values(REASON_LABELS), ...RULES,
      ...Object.values(MESSAGES), 'the crawl job did not fully succeed', 'another coverage limit was recorded', FETCH_FAILED_NOTE];
    expect(texts.filter((text) => !Object.hasOwn(crawlPagesTurkish, text))).toEqual([]);
    for (const state of COUNTED) expect(Object.hasOwn(STATE_LABELS, state)).toBe(true);
    const api = { projectCrawlPagesCompare: vi.fn(async (_o: number, _p: number, target: number, base: number) => ({ status: 200,
      body: body(base, target, { seeds_match: false,
        target: side(target, { coverage_state: 'partial', coverage_reasons: ['denied_urls', 'job_failed'] }) }) })) };
    const { root, submit, component } = await render(api, { language: 'tr', segment: 'Blog' });
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
    await submit();
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.textContent).toContain('Tarama artık sayfa olarak bulmadı');
    expect(root.querySelector('.cpc-method')?.textContent).toContain('proje kapsamı dışına yönlendiren URL’leri de kapsar');
    expect([...seen].filter((text) => !Object.hasOwn(crawlPagesTurkish, text))).toEqual([]);
    expect(seen.size).toBeGreaterThan(10);
  });
});
