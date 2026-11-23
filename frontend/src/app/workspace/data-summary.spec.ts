import { TestBed } from '@angular/core/testing';
import { DataSummary, trendCell, trendFacts, trendSentence } from './data-summary';

const points = (...values: (number | null)[]) => values.map((value, index) => ({ label: `P${index + 1}`, value }));

describe('trendFacts and trendSentence', () => {
  it('compares the first and last reported values and never reads a gap as zero', () => {
    expect(trendFacts(points())).toEqual({ kind: 'empty', total: 0, gaps: 0 });
    expect(trendSentence(trendFacts(points(null, null)), 'en')).toBe('No row in this table has a value.');
    expect(trendSentence(trendFacts(points(null, 7)), 'en')).toBe('Only one row has a value: 7 (P2). 1 of 2 rows have no value: a gap, not zero.');
    expect(trendSentence(trendFacts(points(3, 9, 5)), 'en')).toBe('Rose from 3 (P1) to 5 (P3). Lowest 3, highest 9.');
    expect(trendSentence(trendFacts(points(1200, 0, null, 800)), 'en'))
      .toBe('Fell from 1,200 (P1) to 800 (P4). Lowest 0, highest 1,200. 1 of 4 rows have no value: a gap, not zero.');
    expect(trendSentence(trendFacts(points(null, 4, 9, 4)), 'en'))
      .toBe('The first and the last value are the same: 4 (P2 and P4). Lowest 4, highest 9. 1 of 4 rows have no value: a gap, not zero.');
    expect(trendFacts(points(null, 4, NaN, 6))).toMatchObject({ kind: 'up', gaps: 2, first: 4, last: 6 });
  });

  it('has Turkish sentences whose numbers take no case suffix', () => {
    expect(trendSentence(trendFacts(points(1200.5, null, 900)), 'tr'))
      .toBe('Düştü. İlk değer: 1.200,5 (P1). Son değer: 900 (P3). En düşük: 900, en yüksek: 1.200,5. 3 satırdan 1 tanesinde değer yok: bu bir boşluktur, sıfır değildir.');
    expect(trendSentence(trendFacts(points(2, 5)), 'tr')).toBe('Yükseldi. İlk değer: 2 (P1). Son değer: 5 (P2). En düşük: 2, en yüksek: 5.');
    expect(trendSentence(trendFacts(points(5, 5)), 'tr')).toBe('İlk ve son değer aynı: 5 (P1 ve P2). En düşük: 5, en yüksek: 5.');
    expect(trendSentence(trendFacts(points(null)), 'tr')).toBe('Bu tablodaki hiçbir satırda değer yok.');
    expect(trendSentence(trendFacts(points(8)), 'tr')).toBe('Yalnızca bir satırda değer var: 8 (P1).');
  });

  it('C24.1b2: gives one short trend cell per series, skipping gaps, in English and Turkish', () => {
    expect(trendCell([null, 2, 3], 'en')).toBe('Rose: 2 → 3');
    expect(trendCell([1200, null, 800], 'en')).toBe('Fell: 1,200 → 800');
    expect(trendCell([1, 4, 1], 'en')).toBe('Same: 1 → 1');
    expect(trendCell([null, 5], 'en')).toBe('One value only');
    expect(trendCell([null, null], 'en')).toBe('No value');
    expect(trendCell([1200, null, 800], 'tr')).toBe('Düştü: 1.200 → 800');
    expect(trendCell([2, 3], 'tr')).toBe('Yükseldi: 2 → 3');
    expect(trendCell([3, 3], 'tr')).toBe('Aynı: 3 → 3');
    expect(trendCell([7], 'tr')).toBe('Yalnızca bir değer');
    expect(trendCell([], 'tr')).toBe('Değer yok');
  });
});

describe('DataSummary', () => {
  async function render(language: 'en' | 'tr') {
    const fixture = TestBed.createComponent(DataSummary);
    fixture.componentRef.setInput('name', 'Daily clicks');
    fixture.componentRef.setInput('columns', ['Date', 'Clicks']);
    fixture.componentRef.setInput('rows', [{ label: 'Oct 1', cells: ['4'] }, { label: 'Oct 2', cells: ['—'] }, { label: 'Oct 3', cells: ['<b>6</b>'] }]);
    fixture.componentRef.setInput('values', [4, null, 6]);
    fixture.componentRef.setInput('language', language);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('renders a closed details with a named, captioned table of the plotted values', async () => {
    const root = await render('en');
    const details = root.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.getAttribute('lang')).toBe('en');
    expect(details.querySelector('summary')?.textContent?.trim()).toBe('Data summary: Daily clicks');
    expect(root.querySelector('.table-scroll')?.getAttribute('aria-label')).toBe('Daily clicks');
    expect(root.querySelector('caption')?.textContent).toBe('Daily clicks');
    expect(Array.from(root.querySelectorAll('thead th[scope="col"]')).map((cell) => cell.textContent)).toEqual(['Date', 'Clicks']);
    expect(Array.from(root.querySelectorAll('tbody th[scope="row"]')).map((cell) => cell.textContent)).toEqual(['Oct 1', 'Oct 2', 'Oct 3']);
    // Cells are text, never markup.
    expect(root.querySelector('tbody tr:last-child td')?.textContent).toBe('<b>6</b>');
    expect(root.querySelector('tbody b')).toBeNull();
    expect(root.querySelector('.ds-trend')?.textContent).toBe('Rose from 4 (Oct 1) to 6 (Oct 3). Lowest 4, highest 6. 1 of 3 rows have no value: a gap, not zero.');
  });

  it('follows the Turkish language', async () => {
    const root = await render('tr');
    expect(root.querySelector('details')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('summary')?.textContent?.trim()).toBe('Veri özeti: Daily clicks');
    expect(root.querySelector('.ds-trend')?.textContent).toBe(
      'Yükseldi. İlk değer: 4 (Oct 1). Son değer: 6 (Oct 3). En düşük: 4, en yüksek: 6. 3 satırdan 1 tanesinde değer yok: bu bir boşluktur, sıfır değildir.');
  });

  it('C24.1b2: shows the page note instead of a trend sentence for a table of several series, and nothing without one', () => {
    const fixture = TestBed.createComponent(DataSummary);
    fixture.componentRef.setInput('name', 'Affected URLs per issue');
    fixture.componentRef.setInput('columns', ['Issue', 'Crawl #1', 'Crawl #2', 'Trend']);
    fixture.componentRef.setInput('rows', [{ label: 'Broken links', cells: ['1', '3', 'Rose: 1 → 3'] }, { label: 'My filter', lang: '', cells: ['2', '2', 'Same: 2 → 2'] }]);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.ds-trend')).toBeNull();
    // A customer-text label is marked as having no language; a product label inherits the summary's.
    expect(Array.from(root.querySelectorAll('tbody th')).map((cell) => cell.getAttribute('lang'))).toEqual([null, '']);
    fixture.componentRef.setInput('note', 'One row per issue.');
    fixture.detectChanges();
    expect(root.querySelector('.ds-trend')?.textContent).toBe('One row per issue.');
    expect(Array.from(root.querySelectorAll('tbody tr:first-child td')).map((cell) => cell.textContent)).toEqual(['1', '3', 'Rose: 1 → 3']);
  });
});
