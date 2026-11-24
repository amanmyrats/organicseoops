import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { RankTrackingTitleRewrites, TITLE_STATUSES, readTitleRewrites, titleRewritesTurkish } from './rank-tracking-title-rewrites';

type Body = Record<string, unknown>;
const KEYWORDS = [{ keyword_id: 1, keyword: 'shoes' }] as never;
const MARKETS = { locations: { '2840': 'United States' }, languages: { en: 'English' } } as never;

function row(extra: Body = {}): Body {
  return { keyword_id: 1, keyword: 'running shoes', location_code: 2840, language_code: 'en', device: 'mobile',
    observed_at: '2026-11-20T10:00:00+00:00', rank_group: 3, url: 'https://shop.example.com/shoes', shown_title: 'Best shoes | Acme',
    crawled_title: 'Best shoes', crawl_run_id: 5, crawl_completed_at: '2026-11-18T10:00:00+00:00', crawl_is_newer: false,
    status: 'extended', reason: null, similarity: null, ...extra };
}
const rewritten = (extra: Body = {}) => row({ shown_title: 'Waterproof coats', crawled_title: 'Rain jackets', status: 'rewritten', similarity: 0.25, ...extra });
const missing = (reason: string, extra: Body = {}) => row({ status: 'not_comparable', reason, ...extra });
function body(rows: Body[] = [row()], extra: Body = {}): Body {
  const counts = Object.fromEntries(TITLE_STATUSES.map((status) => [status, rows.filter((item) => item['status'] === status).length]));
  const rewrites = counts['extended'] + counts['shortened'] + counts['rewritten'];
  return { project_id: 9, method: 'serp-title-compare-v1', keywords_sampled: 1, counts, rewrite_count: rewrites, rows,
    rows_truncated: false, methodology: ['English line from the server that the page must not show.'],
    basis: 'provider_reported_title_for_one_sampled_search_vs_latest_crawl_not_universal', ...extra };
}

async function setup(response: { status: number; body: Body } = { status: 200, body: body() }, language: 'en' | 'tr' = 'en', keywords = KEYWORDS) {
  TestBed.resetTestingModule();
  const api = { projectRankTrackingTitleRewrites: vi.fn(async () => response) };
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(RankTrackingTitleRewrites);
  fixture.componentRef.setInput('organizationId', 7); fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language); fixture.componentRef.setInput('keywords', keywords);
  fixture.componentRef.setInput('markets', MARKETS);
  for (let index = 0; index < 4; index++) { fixture.detectChanges(); await new Promise((resolve) => setTimeout(resolve)); }
  fixture.detectChanges();
  return { api, fixture, root: fixture.nativeElement as HTMLElement };
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('RankTrackingTitleRewrites (C27.1b)', () => {
  it('shows each comparison state as text with both titles, both dates, the newer-crawl note and the caveat', async () => {
    // Django's isoformat() carries microseconds.
    const rows = [rewritten({ crawl_is_newer: true, crawl_completed_at: '2026-11-22T10:00:00.654321+00:00', observed_at: '2026-11-20T10:00:00.123456+00:00' }), row(),
      row({ status: 'same', shown_title: 'Best shoes', similarity: null }), row({ status: 'truncated', shown_title: 'Best…' }),
      row({ status: 'shortened', shown_title: 'Best' }), missing('no_shown_title', { shown_title: null }),
      missing('no_crawled_page', { crawled_title: null, crawl_run_id: null, crawl_completed_at: null }),
      missing('no_crawl_title', { crawled_title: null })];
    const { api, root } = await setup({ status: 200, body: body(rows) });
    expect(api.projectRankTrackingTitleRewrites).toHaveBeenCalledWith(7, 9);
    expect(text(root.querySelector('h2'))).toBe('Search result title rewrites');
    const table = text(root.querySelector('table'));
    for (const label of ['Rewritten', 'Extended', 'Same', 'Cut for width', 'Shortened', 'Not comparable']) expect(table).toContain(label);
    expect(table).toContain('Waterproof coats'); expect(table).toContain('Rain jackets');
    expect(table).toContain('Shared words: 25%'); expect(table).toContain('Sampled 20 Nov 2026 (UTC)');
    expect(table).toContain('Crawled 22 Nov 2026 (UTC)');
    expect(table).toContain('The crawl is newer than the sample');
    expect(table).toContain('United States · English · Mobile · position 3');
    expect(table).toContain('No title returned'); expect(table).toContain('No crawled title');
    expect(table).toContain('This is not “unchanged”.');
    expect(text(root.querySelector('.rtt-tiles'))).toContain('Titles that differ in wording3');
    expect(text(root)).toContain('not what every searcher sees');
    expect(text(root)).not.toContain('English line from the server');
    expect(text(root.querySelector('details'))).toContain('Otherwise: rewritten');
    expect(root.querySelectorAll('caption, th[scope="col"]').length).toBeGreaterThan(5);
    // Two landmarks never share one name.
    const names = Array.from(root.querySelectorAll('[aria-label], section[aria-labelledby]'))
      .filter((node) => node.matches('section, [role="region"]')).map((node) => node.getAttribute('aria-label') ?? text(root.querySelector(`#${node.getAttribute('aria-labelledby')}`)));
    expect(new Set(names).size).toBe(names.length);
    // The methodology states the share formula and keeps the intro and the caveats outside the numbered rules.
    expect(text(root.querySelector('details'))).toContain('divided by the number of distinct words in either title');
    expect(root.querySelectorAll('details ol li').length).toBe(5);
  });

  it('notes a list cut at 200 rows, in Turkish too, and says the counts cover every row', async () => {
    const many = Array.from({ length: 200 }, (_, index) => row({ url: `https://shop.example.com/${index}` }));
    const cut = body(many, { rows_truncated: true });
    (cut['counts'] as Record<string, number>)['same'] = 5;
    const english = await setup({ status: 200, body: cut });
    expect(text(english.root)).toContain('Only the first 200 rows are shown');
    expect(english.root.querySelectorAll('tbody tr').length).toBe(200);
    const turkish = await setup({ status: 200, body: cut }, 'tr');
    expect(text(turkish.root)).toContain('Yalnızca ilk 200 satır gösteriliyor');
    expect(text(turkish.root)).not.toContain('Only the first');
    // Renders 200 table rows twice; ~5 s under shared CPU load, so the 5 s default is too tight.
  }, 20_000);

  it('reads the same rows in Turkish without leaking English interface text or the server methodology', async () => {
    const { root } = await setup({ status: 200, body: body([rewritten({ crawl_is_newer: true }), missing('no_crawled_page', { crawled_title: null, crawl_run_id: null, crawl_completed_at: null })]) }, 'tr');
    expect(text(root.querySelector('h2'))).toBe('Arama sonucu başlık yeniden yazımları');
    const all = text(root);
    for (const value of ['Yeniden yazılmış', 'Karşılaştırılamaz', 'Ortak kelimeler: %25', 'değişmedi', 'Tarama örnekten daha yeni', '3. sıra',
      'Mobil', 'Tarihler', 'sitenize hiçbir şey yazılmaz']) expect(all).toContain(value);
    expect(all).not.toContain('Not comparable'); expect(all).not.toContain('Search result title rewrites');
    expect(text(root.querySelector('details'))).toContain('yeniden yazılmış');
    expect(text(root.querySelector('details'))).not.toContain('Otherwise');
  });

  it('shows empty and error states that never read as unchanged, and reads nothing without a tracked keyword', async () => {
    const empty = await setup({ status: 200, body: body([]) });
    expect(text(empty.root.querySelector('[role="status"]'))).toContain('no titles to compare');
    expect(empty.root.querySelector('table')).toBeNull();
    const bad = await setup({ status: 200, body: body([row()], { project_id: 10 }) });
    expect(text(bad.root.querySelector('[role="alert"]'))).toBe('Search result titles are unavailable right now.');
    expect(bad.root.querySelector('table')).toBeNull();
    const forbidden = await setup({ status: 403, body: { message: 'private server text' } });
    expect(text(forbidden.root)).not.toContain('private server text');
    expect(text(forbidden.root.querySelector('[role="alert"]'))).toBe('Search result titles are unavailable right now.');
    const none = await setup({ status: 200, body: body() }, 'en', [] as never);
    expect(none.api.projectRankTrackingTitleRewrites).not.toHaveBeenCalled();
    expect(text(none.root)).toContain('No keyword is tracked yet');
  });

  it('notes a list cut at 200 rows and accepts only a consistent response', () => {
    const many = Array.from({ length: 200 }, (_, index) => row({ url: `https://shop.example.com/${index}` }));
    const cut = body(many, { rows_truncated: true });
    (cut['counts'] as Record<string, number>)['same'] = 5; expect(readTitleRewrites(cut, 9)).not.toBeNull();
    expect(readTitleRewrites(body(many), 9)).not.toBeNull();
    expect(readTitleRewrites(body(many, { rows_truncated: true }), 9)).toBeNull();
    const invalid: Body[] = [body([row()], { project_id: 10 }), body([row()], { method: 'serp-title-compare-v2' }), body([row()], { rewrite_count: 0 }),
      body([row()], { rows_truncated: true }), body([row()], { counts: { same: 1 } }), body([row()], { keywords_sampled: -1 }),
      body([row({ status: 'rewriting' })]), body([row({ status: 'same', similarity: 0.5 })]), body([rewritten({ similarity: null })]),
      body([rewritten({ similarity: 1.5 })]), body([row({ reason: 'no_shown_title' })]), body([missing('no_shown_title')]),
      body([missing('no_crawled_page')]), body([missing('no_crawl_title')]), body([missing('other_reason', { shown_title: null })]),
      body([missing(null as never)]), body([row({ shown_title: '' })]), body([row({ crawl_run_id: null })]),
      body([row({ crawl_completed_at: 'yesterday' })]), body([row({ crawl_is_newer: 'no' })]), body([row({ crawl_is_newer: true, crawl_run_id: null, crawl_completed_at: null })]),
      body([row({ url: '' })]), body([row({ rank_group: -1 })]), body([row({ keyword_id: 0 })]), body([row({ observed_at: 'x' })]),
      { ...body(), rows: 'none' }, { ...body(), rows: [null] }, { ...body(), counts: null }];
    for (const value of invalid) expect(readTitleRewrites(value, 9), JSON.stringify(value).slice(0, 120)).toBeNull();
    const tooMany = body(Array.from({ length: 201 }, (_, index) => row({ url: `https://shop.example.com/${index}` })), { rows_truncated: true });
    expect(readTitleRewrites(tooMany, 9)).toBeNull();
  });

  it('has Turkish for every interface string', async () => {
    const strings = new Set<string>();
    const original = RankTrackingTitleRewrites.prototype.t;
    vi.spyOn(RankTrackingTitleRewrites.prototype, 't').mockImplementation(function (this: unknown, value: string) { strings.add(value); return original.call(this, value); });
    const rows = [rewritten({ crawl_is_newer: true, device: 'desktop' }), row({ status: 'same' }), row({ status: 'truncated' }), row({ status: 'shortened' }),
      missing('no_shown_title', { shown_title: null }), missing('no_crawled_page', { crawled_title: null, crawl_run_id: null, crawl_completed_at: null }),
      missing('no_crawl_title', { crawled_title: null })];
    await setup({ status: 200, body: body(rows) }, 'tr');
    const many = Array.from({ length: 200 }, (_, index) => row({ url: `https://shop.example.com/${index}` }));
    const cut = body(many, { rows_truncated: true });
    (cut['counts'] as Record<string, number>)['same'] = 5;
    await setup({ status: 200, body: cut }, 'tr');
    await setup({ status: 200, body: body([]) }, 'tr');
    await setup({ status: 200, body: body([row()], { project_id: 1 }) }, 'tr');
    await setup({ status: 200, body: body() }, 'tr', [] as never);
    for (const value of strings) expect(Object.hasOwn(titleRewritesTurkish, value), value).toBe(true);
    expect(strings.size).toBeGreaterThan(20);
    vi.restoreAllMocks();
  });
});
