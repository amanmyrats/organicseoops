import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { SearchPerformance } from './search-performance';

const day = (offset: number) => new Date(Date.UTC(2026, 9, 1 + offset)).toISOString().slice(0, 10);

function summary(window: number, overrides: Record<string, unknown> = {}) {
  const series = Array.from({ length: window }, (_, index) => index === 2
    ? { day: day(index), clicks: null, impressions: null, source: null }
    : { day: day(index), clicks: index + 1, impressions: (index + 1) * 10, source: 'api_sync' });
  return { status: 200, body: { project_id: 9, connection_id: 4, window_days: window, end: day(window - 1), series,
    current: { observed_days: window - 1, clicks: 1234, impressions: 56000, ctr: '0.022036', position: '7.43' },
    previous: null,
    top_queries: { source: 'csv_import', start: day(0), end: day(6), rows: [
      { key: '<b>airport transfer</b>', clicks: 40, impressions: 900, ctr: '0.0444', position: '3.2' }] },
    top_pages: null, ...overrides } };
}

const notCompared = (_o: number, projectId: number, connectionId: number, dimension: string, days: number) => ({ status: 200,
  body: { project_id: projectId, connection_id: connectionId, method: 'gsc-compare-v1', dimension, window_days: days,
    comparable: false, reason: 'no_api_reports', current: null, previous: null, counts: null, rows: [], rows_total: 0, truncated: false } });

const noOpportunities = (_o: number, projectId: number, connectionId: number, dimension: string, days: number) => ({ status: 200,
  body: { project_id: projectId, connection_id: connectionId, method: 'gsc-opportunities-v1', dimension, window_days: days,
    available: false, reason: 'no_api_reports', first_day: null, last_day: null, days_with_report: 0, keys_in_top_rows: null,
    position_buckets: [], low_hanging_fruit: [], low_hanging_fruit_total: 0, truncated: false, ctr_baselines: [], ctr_outliers: [],
    ctr_outliers_total: 0, ctr_outliers_truncated: false, content_decay: null } });

async function render(api: { searchPerformance: ReturnType<typeof vi.fn>; searchPerformanceCompare?: ReturnType<typeof vi.fn>;
  searchPerformanceOpportunities?: ReturnType<typeof vi.fn> }, compact = false) {
  api.searchPerformanceCompare ??= vi.fn(async (...args: [number, number, number, string, number]) => notCompared(...args));
  api.searchPerformanceOpportunities ??= vi.fn(async (...args: [number, number, number, string, number]) => noOpportunities(...args));
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(SearchPerformance);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('connectionId', 4);
  fixture.componentRef.setInput('compact', compact);
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement, component: fixture.componentInstance,
    compareApi: api.searchPerformanceCompare };
}

describe('SearchPerformance', () => {
  it('shows totals, keeps unreported days as gaps and never claims an unknown change', async () => {
    const api = { searchPerformance: vi.fn(async (_o: number, _p: number, _c: number, days: number) => summary(days)) };
    const { root, fixture, component, compareApi } = await render(api);
    expect(api.searchPerformance).toHaveBeenCalledWith(7, 9, 4, 28);
    const tiles = Array.from(root.querySelectorAll('.metric-tile')).map((tile) => tile.querySelector('.metric-value')?.textContent?.trim());
    expect(tiles).toEqual(['1,234', '56,000', '2.2%', '7.4']);
    expect(root.querySelector('.metric-tile .metric-hint')?.textContent).toContain('Change unknown');
    expect(root.querySelector('.sp-coverage')?.textContent).toContain('27 of 28 days reported');
    // The missing third day splits the line into two runs instead of drawing a zero.
    expect(component.chart().lines).toHaveLength(2);
    expect(component.chart().dots).toHaveLength(0);
    const rows = Array.from(root.querySelectorAll('.sp-table tbody tr'));
    expect(rows).toHaveLength(28);
    expect(rows[2].textContent).toContain('—');
    expect(rows[2].textContent).toContain('Not reported');
    // C24.1b: the table sits in the shared closed data summary, whose trend sentence follows the plotted metric.
    const daily = root.querySelector('app-data-summary.sp-table')!;
    expect(daily.querySelector('details')!.open).toBe(false);
    expect(daily.querySelector('summary')?.textContent?.trim()).toBe('Data summary: Daily clicks');
    expect(daily.querySelector('.ds-trend')?.textContent).toBe(
      'Rose from 1 (Oct 1, 2026) to 28 (Oct 28, 2026). Lowest 1, highest 28. 1 of 28 rows have no value: a gap, not zero.');
    // Untrusted query text renders as text, never markup.
    expect(root.querySelector('.sp-top th[scope="row"]')?.textContent).toBe('<b>airport transfer</b>');
    expect(root.querySelector('.sp-top b')).toBeNull();
    expect(root.textContent).toContain('No report recorded yet for this dimension.');
    // C04.2a: the full form mounts the top-row compare for the same connection and window.
    expect(compareApi).toHaveBeenCalledWith(7, 9, 4, 'query', 28);
    await fixture.whenStable(); fixture.detectChanges();
    expect(root.querySelector('app-search-performance-compare')?.textContent).toContain('CSV imports are not compared');

    const plot = root.querySelector<HTMLElement>('.sp-plot')!;
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' })); fixture.detectChanges();
    expect(root.querySelector('[aria-live="polite"]')?.textContent).toContain('28');
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' })); fixture.detectChanges();
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); fixture.detectChanges();
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); fixture.detectChanges();
    expect(root.querySelector('.sp-tooltip strong')?.textContent).toBe('Not reported');

    Array.from(root.querySelectorAll<HTMLButtonElement>('.sp-metric-toggle button'))[1].click(); fixture.detectChanges();
    expect(root.querySelector('.sp-figure-head span')?.textContent).toBe('Daily impressions');
    expect(daily.querySelector('summary')?.textContent?.trim()).toBe('Data summary: Daily impressions');
    expect(daily.querySelector('.ds-trend')?.textContent).toContain('Rose from 10 (Oct 1, 2026) to 280 (Oct 28, 2026).');
    Array.from(root.querySelectorAll<HTMLButtonElement>('.sp-ranges button'))[2].click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(api.searchPerformance).toHaveBeenLastCalledWith(7, 9, 4, 90);
    expect(root.querySelector('.sp-ranges button[aria-pressed="true"]')?.textContent).toBe('90 days');
    // The compare API accepts 7 or 28 days only: 90 makes no request and says so.
    expect(compareApi).toHaveBeenCalledTimes(1);
    expect(root.querySelector('app-search-performance-compare')?.textContent).toContain('available for the 7 and 28 day ranges');
  });

  it('reports a signed change only when both windows are fully covered', async () => {
    const api = { searchPerformance: vi.fn(async () => summary(7, {
      current: { observed_days: 7, clicks: 120, impressions: 1000, ctr: '0.12', position: '4.00' },
      previous: { observed_days: 7, clicks: 100, impressions: 1000, ctr: '0.1', position: '5.00' } })) };
    const { root } = await render(api);
    expect(root.querySelector('.metric-tile .metric-hint')?.textContent).toBe('+20% vs previous 7 days');
  });

  it('shows an empty state, an honest error and the compact dashboard form', async () => {
    const api = { searchPerformance: vi.fn(async () => summary(28, { end: null, series: [], current: null })) };
    const { root, component, fixture, compareApi } = await render(api, true);
    expect(root.querySelector('.empty-state strong')?.textContent).toBe('No performance data yet');
    expect(root.querySelector('h2')?.textContent).toBe('Google search performance');
    api.searchPerformance.mockResolvedValue({ status: 200, body: { ...summary(28).body, project_id: 10 } });
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('does not mean there were no clicks');
    api.searchPerformance.mockResolvedValue(summary(28));
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('.sp-top')).toBeNull();
    expect(root.querySelectorAll('.metric-tile')).toHaveLength(4);
    // The compact dashboard form never mounts the compare or requests it.
    expect(root.querySelector('app-search-performance-compare')).toBeNull();
    expect(compareApi).not.toHaveBeenCalled();
  });

  it('C06.2d2: notes the project scope at the top pages, labels whole-property numbers and stays silent in the default scope', async () => {
    // Mirrors `SourceScope.describe` for `search_console_performance` (backend/integrations/search_console_performance.py).
    const block = (overrides: Record<string, unknown>) => ({ method: 'project-scope-v1', state: 'valid', mode: 'path', path: '/blog',
      protocol: 'http_and_https', applied: true, rows_outside_scope: 1234, applies_to: ['top_pages'],
      property_wide: ['series', 'current', 'previous', 'top_queries'], rule: 'Filtered at read time.', ...overrides });
    const withheld = block({ state: 'invalid_scope_rows_withheld', mode: null, path: null, protocol: null, rows_outside_scope: 6 });
    const pages = (rows: unknown[]) => ({ source: 'api_sync', start: day(6), end: day(6), rows });
    const page = { key: 'https://example.test/blog/a', clicks: 3, impressions: 30, ctr: '0.1', position: '2.0' };
    const api = { searchPerformance: vi.fn(async (_o: number, _p: number, _c: number, days: number) =>
      summary(days, { top_pages: pages([page]), scope: block({}) })) };
    const { root, fixture, component } = await render(api);
    const blocks = () => root.querySelectorAll('.sp-top');
    const pageNote = () => blocks()[1].querySelector('.sp-scope-note')?.textContent;
    const pageText = () => blocks()[1].textContent ?? '';
    expect(pageNote()).toBe('Filtered to the project scope: 1,234 stored rows left out (a row count, not a page count).');
    // Totals, the daily chart and the top queries are whole-property numbers, each labelled where it is shown.
    expect(root.querySelector('.sp-whole-property')?.textContent).toBe('Whole property: the totals and the daily chart are not filtered by the project scope.');
    expect(blocks()[0].querySelector('.sp-scope-note')?.textContent).toBe('Whole property: these rows are not filtered by the project scope.');
    expect(pageText()).not.toContain('Whole property');
    // The compact dashboard form shows the same totals, so it keeps their label.
    fixture.componentRef.setInput('compact', true); fixture.detectChanges();
    expect(root.querySelector('.sp-top')).toBeNull();
    expect(root.querySelector('.sp-whole-property')?.textContent).toContain('Whole property: the totals');
    fixture.componentRef.setInput('compact', false); fixture.detectChanges();

    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(pageNote()).toContain('Proje kapsamına göre süzüldü: 1.234 kayıtlı satır dışarıda bırakıldı');
    expect(root.querySelector('.sp-whole-property')?.textContent).toBe('Tüm mülk: toplamlar ve günlük grafik proje kapsamına göre süzülmez.');
    fixture.componentRef.setInput('language', 'en'); fixture.detectChanges();

    // The backend still returns the report when the scope drops every row: the table says the scope emptied it.
    api.searchPerformance.mockResolvedValue(summary(28, { top_pages: pages([]), scope: block({ rows_outside_scope: 8 }) }));
    await component.load(); fixture.detectChanges();
    expect(pageText()).toContain('Every stored row falls outside the project scope, so none are shown.');
    expect(pageText()).not.toContain('The latest report returned no rows.');
    // An invalid stored scope withholds the rows of a report that exists; it never reads as an empty result.
    api.searchPerformance.mockResolvedValue(summary(28, { top_pages: pages([]), scope: withheld }));
    await component.load(); fixture.detectChanges();
    expect(pageNote()).toContain('withheld until it is fixed');
    expect(pageText()).toContain('No rows are shown while the project scope is invalid.');
    expect(pageText()).not.toContain('The latest report returned no rows.');
    expect(root.querySelector('.sp-whole-property')).not.toBeNull();
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(pageText()).toContain('Proje kapsamı geçersiz olduğu sürece satır gösterilmez.');
    fixture.componentRef.setInput('language', 'en'); fixture.detectChanges();
    // A scoped report that really had no rows keeps its own message.
    api.searchPerformance.mockResolvedValue(summary(28, { top_pages: pages([]), scope: block({ rows_outside_scope: 0 }) }));
    await component.load(); fixture.detectChanges();
    expect(pageText()).toContain('The latest report returned no rows.');

    // A malformed block reads as absent, and the default scope adds nothing.
    for (const scope of [block({ rows_outside_scope: -1 }), block({ mode: 'domain', applied: false, rows_outside_scope: 0, applies_to: [] })]) {
      api.searchPerformance.mockResolvedValue(summary(28, { top_pages: pages([]), scope }));
      await component.load(); fixture.detectChanges();
      expect(root.querySelector('.sp-scope-note, .sp-whole-property')).toBeNull();
      expect(pageText()).toContain('The latest report returned no rows.');
    }
  });

  it('follows the Turkish product language', async () => {
    const api = { searchPerformance: vi.fn(async () => summary(28)) };
    const { root, fixture } = await render(api);
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(root.querySelector('.sp')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Arama performansı');
    expect(root.querySelector('.metric-label')?.textContent).toBe('Tıklamalar');
    // C24.1b: a language switch rebuilds the data summary's headings and rows without a new request.
    const daily = root.querySelector('app-data-summary')!;
    expect(daily.querySelector('summary')?.textContent?.trim()).toBe('Veri özeti: Günlük tıklamalar');
    expect(Array.from(daily.querySelectorAll('thead th')).map((cell) => cell.textContent)).toEqual(['Tarih', 'Tıklamalar', 'Gösterimler', 'Kaynak']);
    expect(daily.querySelector('tbody tr')?.textContent).toContain('Google API eşitlemesi');
    expect(daily.querySelector('.ds-trend')?.textContent).toContain('28 satırdan 1 tanesinde değer yok');
    expect(api.searchPerformance).toHaveBeenCalledTimes(1);
  });
});
