import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { SearchPerformanceCompare } from './search-performance-compare';

const side = (clicks: number, impressions: number, position: string | null, days: number) =>
  ({ clicks, impressions, position, days_in_top_rows: days });

function compare(dimension: string, days: number, overrides: Record<string, unknown> = {}): { status: number; body: Record<string, unknown> } {
  return { status: 200, body: { project_id: 9, connection_id: 4, property: 'https://example.test/', method: 'gsc-compare-v1',
    diff_method: 'snapshot-diff-v1', dimension, window_days: days, timezone: 'UTC', source: 'api_sync', coverage: 'top_rows_only',
    metric: { deciding: 'clicks', higher_is_better: true }, comparable: true, reason: null,
    current: { start: '2026-10-22', end: '2026-10-28', days_with_report: days }, previous: { start: '2026-10-15', end: '2026-10-21', days_with_report: days },
    counts: { new: 0, lost: 0, entered: 1, left: 1, improved: 1, declined: 1, unchanged: 0, not_comparable: 0, no_baseline: 0 },
    rows: [
      { key: '<b>airport transfer</b>', state: 'improved', exact: true, previous: side(10, 100, '4.00', days), current: side(25, 140, '3.10', days),
        change: { clicks: 15, impressions: 40, position: '-0.90' } },
      { key: 'night bus', state: 'declined', exact: false, previous: side(8, 90, '6.00', 3), current: side(2, 70, '7.50', days),
        change: { clicks: -6, impressions: -20, position: '1.50' } },
      { key: 'ferry times', state: 'entered', exact: false, previous: null, current: side(4, 30, null, 2),
        change: { clicks: null, impressions: null, position: null } },
      { key: 'old route', state: 'left', exact: false, previous: side(3, 20, '9.00', 1), current: null,
        change: { clicks: null, impressions: null, position: null } },
    ], rows_total: 250, truncated: true, max_rows: 200, notes: [], ...overrides } };
}

async function render(api: { searchPerformanceCompare: ReturnType<typeof vi.fn> }, days: 7 | 28 | 90 = 7) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(SearchPerformanceCompare);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('connectionId', 4);
  fixture.componentRef.setInput('days', days);
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement, component: fixture.componentInstance };
}

describe('SearchPerformanceCompare', () => {
  it('words top-row states, marks lower bounds and truncation, and switches dimension', async () => {
    const api = { searchPerformanceCompare: vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) => compare(dimension, days)) };
    const { root, fixture } = await render(api);
    expect(api.searchPerformanceCompare).toHaveBeenCalledWith(7, 9, 4, 'query', 7);
    const counts = Array.from(root.querySelectorAll('.spc-counts li')).map((item) => item.textContent?.trim());
    expect(root.textContent).toContain('Counts cover only keys in the stored top rows; some sums are lower bounds, so they are not totals.');
    expect(counts).toEqual(['▲More clicks: 1', '▼Fewer clicks: 1', '+Entered the top rows: 1', '−Left the top rows: 1', '=Same clicks: 0', '·Not comparable: 0']);
    const rows = Array.from(root.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(4);
    // Untrusted keys render as text, never markup or links.
    expect(rows[0].querySelector('th span[lang=""]')?.textContent).toBe('<b>airport transfer</b>');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    expect(rows[0].querySelector('.spc-partial')).toBeNull();
    expect(rows[1].querySelector('.spc-partial')?.textContent).toContain('lower bounds');
    expect(rows[1].textContent).toContain('8 → 2 (-6)');
    // Entered/left keys are never called new or lost, and their missing side reads as unknown.
    expect(rows[2].textContent).toContain('Entered the top rows');
    expect(rows[2].textContent).toContain('— → 4 (—)');
    expect(rows[3].textContent).toContain('Left the top rows');
    const chipLabels = Array.from(root.querySelectorAll('.badge')).map((chip) => chip.textContent ?? '');
    expect(chipLabels.some((label) => /\b(new|lost)\b/i.test(label))).toBe(false);
    // Only improved/declined carry a tone; coverage states stay neutral.
    expect(rows[0].querySelector('.badge')?.classList).toContain('is-success');
    expect(rows[1].querySelector('.badge')?.classList).toContain('is-danger');
    expect(rows[2].querySelector('.badge')?.className).not.toMatch(/is-(success|danger|info|warning)/);
    expect(root.textContent).toContain('Showing 4 of 250 keys');
    expect(root.textContent).toContain('An observed change, not its cause.');

    root.querySelectorAll<HTMLButtonElement>('.spc-toggle button')[1].click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(api.searchPerformanceCompare).toHaveBeenLastCalledWith(7, 9, 4, 'page', 7);
    expect(root.querySelector('thead th')?.textContent).toBe('Page');
  });

  it('explains every not-comparable reason and never requests 90 days', async () => {
    const api = { searchPerformanceCompare: vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) =>
      compare(dimension, days, { comparable: false, reason: 'incomplete_window_coverage', counts: null, rows: [], rows_total: 0, truncated: false,
        current: { start: '2026-10-01', end: '2026-10-28', days_with_report: 26 }, previous: { start: '2026-09-03', end: '2026-09-30', days_with_report: 20 } })) };
    const { root, fixture, component } = await render(api, 28);
    expect(root.querySelector('.empty-state')?.textContent).toContain('26/28 latest, 20/28 earlier');
    expect(root.querySelector('[role="alert"]')).toBeNull();
    api.searchPerformanceCompare.mockResolvedValue(compare('query', 28, { comparable: false, reason: 'query_rows_need_url_prefix_property',
      current: null, previous: null, counts: null, rows: [], rows_total: 0, truncated: false }));
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('.empty-state')?.textContent).toContain('Compare pages instead');

    fixture.componentRef.setInput('days', 90); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    expect(api.searchPerformanceCompare).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain('available for the 7 and 28 day ranges');
    expect(root.querySelector('table, .empty-state')).toBeNull();
  });

  it('rejects another project, connection, method or window as an error', async () => {
    const api = { searchPerformanceCompare: vi.fn(async () => compare('query', 7, { connection_id: 5 })) };
    const { root, fixture, component } = await render(api);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('unavailable');
    expect(root.querySelector('table')).toBeNull();
    for (const override of [{ project_id: 10 }, { method: 'gsc-compare-v2' }, { window_days: 28 }, { dimension: 'page' }]) {
      api.searchPerformanceCompare.mockResolvedValue(compare('query', 7, override));
      await component.load(); fixture.detectChanges();
      expect(root.querySelector('[role="alert"]')).not.toBeNull();
    }
    api.searchPerformanceCompare.mockResolvedValue({ status: 400, body: { error: 'bad' } });
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('C06.2d2: notes the scope of the shown dimension and never calls a scope-emptied table "no stored rows"', async () => {
    // Mirrors `search_console_compare._scope`: page rows are scoped, query rows are whole property.
    const block = (overrides: Record<string, unknown>) => ({ method: 'project-scope-v1', state: 'valid', mode: 'path', path: '/blog',
      protocol: 'http_and_https', applied: true, rows_outside_scope: 1234, applies_to: ['rows'], property_wide: [],
      rule: 'Filtered at read time.', ...overrides });
    const queryScope = block({ applied: false, rows_outside_scope: 0, applies_to: [], property_wide: ['rows'] });
    const api = { searchPerformanceCompare: vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) =>
      compare(dimension, days, { scope: dimension === 'page' ? block({}) : queryScope })) };
    const { root, fixture, component } = await render(api);
    const notes = () => Array.from(root.querySelectorAll('.spc-scope-note')).map((note) => note.textContent);
    expect(notes()).toEqual(['Whole property: these rows are not filtered by the project scope.']);
    root.querySelectorAll<HTMLButtonElement>('.spc-toggle button')[1].click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(notes()).toEqual(['Filtered to the project scope: 1,234 stored rows left out (a row count, not a page count).']);

    const empty = { comparable: true, rows: [], rows_total: 0, truncated: false };
    api.searchPerformanceCompare.mockResolvedValue(compare('page', 7, { ...empty, scope: block({ rows_outside_scope: 40 }) }));
    await component.load(); fixture.detectChanges();
    expect(root.textContent).toContain('Every stored row falls outside the project scope, so none are shown.');
    expect(root.textContent).not.toContain('Neither period has stored top rows');
    api.searchPerformanceCompare.mockResolvedValue(compare('page', 7, { ...empty,
      scope: block({ state: 'invalid_scope_rows_withheld', mode: null, path: null, protocol: null, rows_outside_scope: 40 }) }));
    await component.load(); fixture.detectChanges();
    expect(notes()[0]).toContain('withheld until it is fixed');
    expect(root.textContent).toContain('No rows are shown while the project scope is invalid.');
    expect(root.textContent).not.toContain('Neither period has stored top rows');
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(root.textContent).toContain('Proje kapsamı geçersiz olduğu sürece satır gösterilmez.');
    fixture.componentRef.setInput('language', 'en'); fixture.detectChanges();
    // Nothing left out keeps the reader's own message.
    api.searchPerformanceCompare.mockResolvedValue(compare('page', 7, { ...empty, scope: block({ rows_outside_scope: 0 }) }));
    await component.load(); fixture.detectChanges();
    expect(root.textContent).toContain('Neither period has stored top rows for this dimension.');
  });

  it('follows the Turkish product language', async () => {
    const api = { searchPerformanceCompare: vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) => compare(dimension, days)) };
    const { root, fixture } = await render(api);
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(root.querySelector('.spc')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h3')?.textContent).toBe('Önceki döneme göre değişimler');
    expect(root.querySelector('tbody .badge')?.textContent).toContain('Daha çok tıklama');
    expect(api.searchPerformanceCompare).toHaveBeenCalledTimes(1);
  });
});
