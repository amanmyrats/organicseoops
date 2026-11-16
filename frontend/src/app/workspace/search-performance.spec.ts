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

async function render(api: { searchPerformance: ReturnType<typeof vi.fn> }, compact = false) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(SearchPerformance);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('connectionId', 4);
  fixture.componentRef.setInput('compact', compact);
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement, component: fixture.componentInstance };
}

describe('SearchPerformance', () => {
  it('shows totals, keeps unreported days as gaps and never claims an unknown change', async () => {
    const api = { searchPerformance: vi.fn(async (_o: number, _p: number, _c: number, days: number) => summary(days)) };
    const { root, fixture, component } = await render(api);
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
    // Untrusted query text renders as text, never markup.
    expect(root.querySelector('.sp-top th[scope="row"]')?.textContent).toBe('<b>airport transfer</b>');
    expect(root.querySelector('.sp-top b')).toBeNull();
    expect(root.textContent).toContain('No report recorded yet for this dimension.');

    const plot = root.querySelector<HTMLElement>('.sp-plot')!;
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' })); fixture.detectChanges();
    expect(root.querySelector('[aria-live="polite"]')?.textContent).toContain('28');
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' })); fixture.detectChanges();
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); fixture.detectChanges();
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); fixture.detectChanges();
    expect(root.querySelector('.sp-tooltip strong')?.textContent).toBe('Not reported');

    Array.from(root.querySelectorAll<HTMLButtonElement>('.sp-metric-toggle button'))[1].click(); fixture.detectChanges();
    expect(root.querySelector('.sp-figure-head span')?.textContent).toBe('Daily impressions');
    Array.from(root.querySelectorAll<HTMLButtonElement>('.sp-ranges button'))[2].click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(api.searchPerformance).toHaveBeenLastCalledWith(7, 9, 4, 90);
    expect(root.querySelector('.sp-ranges button[aria-pressed="true"]')?.textContent).toBe('90 days');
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
    const { root, component, fixture } = await render(api, true);
    expect(root.querySelector('.empty-state strong')?.textContent).toBe('No performance data yet');
    expect(root.querySelector('h2')?.textContent).toBe('Google search performance');
    api.searchPerformance.mockResolvedValue({ status: 200, body: { ...summary(28).body, project_id: 10 } });
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('does not mean there were no clicks');
    api.searchPerformance.mockResolvedValue(summary(28));
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('.sp-top')).toBeNull();
    expect(root.querySelectorAll('.metric-tile')).toHaveLength(4);
  });

  it('follows the Turkish product language', async () => {
    const api = { searchPerformance: vi.fn(async () => summary(28)) };
    const { root, fixture } = await render(api);
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(root.querySelector('.sp')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Arama performansı');
    expect(root.querySelector('.metric-label')?.textContent).toBe('Tıklamalar');
    expect(api.searchPerformance).toHaveBeenCalledTimes(1);
  });
});
