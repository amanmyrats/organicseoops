import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { SearchPerformanceOpportunities } from './search-performance-opportunities';

const side = (clicks: number, impressions: number, position: string | null, days: number) =>
  ({ clicks, impressions, position, days_in_top_rows: days });

function opportunities(dimension: string, days: number, overrides: Record<string, unknown> = {}): { status: number; body: Record<string, unknown> } {
  return { status: 200, body: { project_id: 9, connection_id: 4, property: 'https://example.test/', method: 'gsc-opportunities-v1',
    dimension, window_days: days, timezone: 'UTC', source: 'api_sync', coverage: 'top_rows_only', available: true, reason: null,
    first_day: '2026-10-22', last_day: '2026-10-28', days_with_report: days, keys_in_top_rows: 1234,
    position_buckets: [
      { bucket: '1-3', keys: 10, clicks: 500, impressions: 5000 }, { bucket: '4-10', keys: 20, clicks: 300, impressions: 9000 },
      { bucket: '11-20', keys: 0, clicks: 0, impressions: 0 }, { bucket: 'unknown', keys: 2, clicks: 1, impressions: 3 }],
    low_hanging_fruit: [
      { key: '<b>airport transfer</b>', clicks: 12, impressions: 900, ctr: '0.013333', position: '6.20', days_in_top_rows: days, exact: true,
        evidence: 'search_console_api_top_rows_candidate_not_proven_business_value' },
      { key: 'night bus', clicks: 3, impressions: 400, ctr: '0.0075', position: '12.50', days_in_top_rows: 2, exact: false, evidence: 'x' }],
    low_hanging_fruit_total: 60, truncated: true, max_rows: 50,
    ctr_baselines: [{ bucket: '1-3', eligible_keys: 8, median_ctr: '0.2', reason: null },
      { bucket: '4-10', eligible_keys: 3, median_ctr: null, reason: 'too_few_peers' }],
    ctr_outliers: [{ key: 'ferry times', bucket: '1-3', clicks: 5, impressions: 500, ctr: '0.01', position: '2.10', baseline_ctr: '0.2',
      ctr_vs_baseline: '0.05', clicks_below_baseline: '95.0', days_in_top_rows: days, exact: true, evidence: 'x' }],
    ctr_outliers_total: 1, ctr_outliers_truncated: false,
    content_decay: { available: true, reason: null, previous: { start: '2026-10-15', end: '2026-10-21', days_with_report: days },
      rows: [{ key: 'old route', previous: side(100, 1000, '5.00', days), current: side(40, 900, '6.50', 3), exact: false,
        clicks_lost: 60, clicks_change_pct: '-60.0', change: { clicks: -60, impressions: -100, position: '1.50' }, evidence: 'x' }],
      total: 1, truncated: false, left_total: 4 },
    thresholds: {}, formula: {}, notes: [], ...overrides } };
}

async function render(api: Record<string, ReturnType<typeof vi.fn>>, days: 7 | 28 | 90 = 7, language: 'en' | 'tr' = 'en') {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }, provideRouter([])] });
  const fixture = TestBed.createComponent(SearchPerformanceOpportunities);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('connectionId', 4);
  fixture.componentRef.setInput('days', days);
  fixture.componentRef.setInput('language', language);
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement, component: fixture.componentInstance };
}

const served = () => vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) => opportunities(dimension, days));

describe('SearchPerformanceOpportunities', () => {
  it('shows buckets, fruit, outliers and decay with candidate wording, lower bounds and truncation, and switches dimension', async () => {
    const api = { searchPerformanceOpportunities: served() };
    const { root, fixture } = await render(api);
    expect(api.searchPerformanceOpportunities).toHaveBeenCalledWith(7, 9, 4, 'query', 7);
    expect(root.textContent).toContain('not proven business value');
    expect(root.textContent).toContain('1,234 keys in the stored top rows');
    expect(root.textContent).toContain('not current rankings');
    const tables = Array.from(root.querySelectorAll('table'));
    expect(tables).toHaveLength(5);
    // Buckets: the unknown bucket is worded, never hidden or merged.
    expect(tables[0].textContent).toContain('No usable position');
    // Untrusted keys render as text, never markup or links.
    const fruit = Array.from(tables[1].querySelectorAll('tbody tr'));
    expect(fruit[0].querySelector('th span[lang=""]')?.textContent).toBe('<b>airport transfer</b>');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    expect(fruit[0].querySelector('.spo-partial')).toBeNull();
    expect(fruit[1].querySelector('.spo-partial')?.textContent).toContain('lower bounds');
    expect(fruit[0].textContent).toContain('1.33%');
    expect(root.textContent).toContain('Showing 2 of 60 keys.');
    // A bucket without enough peers shows its reason, never "no outliers".
    expect(tables[2].textContent).toContain('20%');
    expect(tables[2].textContent).toContain('Too few keys to compare');
    expect(tables[3].querySelector('tbody tr')?.textContent).toContain('ferry times');
    expect(tables[3].querySelector('tbody tr')?.textContent).toContain('95.0');
    // Decay: observed change, and keys that left the top rows are counted apart.
    expect(tables[4].querySelector('tbody tr')?.textContent).toContain('100 → 40');
    expect(tables[4].querySelector('tbody tr')?.textContent).toContain('-60.0%');
    expect(tables[4].querySelector('.spo-partial')?.textContent).toContain('lower bounds');
    expect(root.textContent).toContain('An observed change, not its cause.');
    expect(root.textContent).toContain('4 keys left the stored top rows. They are not counted as decayed.');
    expect(root.textContent).toContain('not a proven conflict');

    root.querySelectorAll<HTMLButtonElement>('.spo-toggle button')[1].click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(api.searchPerformanceOpportunities).toHaveBeenLastCalledWith(7, 9, 4, 'page', 7);
    expect(root.querySelectorAll('table')[1].querySelector('thead th')?.textContent).toBe('Page');
  });

  it('explains every unavailable reason and a missing earlier window without calling it "no decay"', async () => {
    const api = { searchPerformanceOpportunities: vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) =>
      opportunities(dimension, days, { available: false, reason: 'incomplete_window_coverage', days_with_report: 20, keys_in_top_rows: null,
        position_buckets: [], low_hanging_fruit: [], low_hanging_fruit_total: 0, truncated: false, ctr_baselines: [], ctr_outliers: [],
        ctr_outliers_total: 0, content_decay: null })) };
    const { root, fixture, component } = await render(api, 28);
    expect(root.querySelector('.empty-state')?.textContent).toContain('20/28');
    expect(root.querySelector('[role="alert"]')).toBeNull();
    api.searchPerformanceOpportunities.mockResolvedValue(opportunities('query', 28, { available: false,
      reason: 'query_rows_need_url_prefix_property', position_buckets: [], low_hanging_fruit: [], low_hanging_fruit_total: 0,
      ctr_baselines: [], ctr_outliers: [], content_decay: null }));
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('.empty-state')?.textContent).toContain('Use pages instead');

    api.searchPerformanceOpportunities.mockResolvedValue(opportunities('query', 28, { content_decay: {
      available: false, reason: 'incomplete_previous_window_coverage', previous: { start: '2026-09-03', end: '2026-09-30', days_with_report: 20 },
      rows: [], total: 0, truncated: false, left_total: 0 } }));
    await component.load(); fixture.detectChanges();
    expect(root.textContent).toContain('This is not the same as no decay.');
    expect(root.textContent).toContain('20/28');
    expect(root.textContent).not.toContain('No key in the stored top rows fell that far.');
  });

  it('never requests 90 days and rejects another project, connection, method, dimension or window as an error', async () => {
    const api = { searchPerformanceOpportunities: served() };
    const { root, fixture, component } = await render(api, 28);
    fixture.componentRef.setInput('days', 90); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    expect(api.searchPerformanceOpportunities).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain('available for the 7 and 28 day ranges');
    expect(root.querySelector('table')).toBeNull();

    fixture.componentRef.setInput('days', 7); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    for (const override of [{ project_id: 10 }, { connection_id: 5 }, { method: 'gsc-opportunities-v2' }, { window_days: 28 }, { dimension: 'page' },
      { low_hanging_fruit: [{ key: 1 }] }, { content_decay: { available: true } }]) {
      api.searchPerformanceOpportunities.mockResolvedValue(opportunities('query', 7, override));
      await component.load(); fixture.detectChanges();
      expect(root.querySelector('[role="alert"]')).not.toBeNull();
      expect(root.querySelector('table')).toBeNull();
    }
    api.searchPerformanceOpportunities.mockResolvedValue({ status: 404, body: { error: 'x' } });
    await component.load(); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('unavailable');
  });

  it('renders in Turkish without leaving English headings or reasons behind', async () => {
    const api = { searchPerformanceOpportunities: served() };
    const { root } = await render(api, 7, 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h3')?.textContent).toBe('Kayıtlı üst satırlardaki fırsatlar');
    const text = root.textContent ?? '';
    for (const english of ['Low-hanging fruit', 'Position buckets', 'Falling clicks', 'Too few keys to compare', 'How these are calculated',
      'not proven business value', 'Showing']) expect(text).not.toContain(english);
    expect(text).toContain('Kolay kazanımlar');
    expect(text).toContain('Karşılaştırmak için çok az anahtar');
  });
});

describe('SearchPerformanceOpportunities title/meta Action (C09.2c)', () => {
  const PAGE = 'https://example.test/airport-transfer';
  const row = (overrides: Record<string, unknown> = {}) => ({ key: PAGE, clicks: 12, impressions: 900, ctr: '0.013333', position: '6.20',
    days_in_top_rows: 7, exact: true, evidence: 'x', ...overrides });
  const pageReport = () => opportunities('page', 7, { low_hanging_fruit: [row()], low_hanging_fruit_total: 1, truncated: false,
    ctr_outliers: [row({ key: 'https://example.test/ferries', bucket: '1-3', baseline_ctr: '0.2', ctr_vs_baseline: '0.05', clicks_below_baseline: '95.0' })] });
  const listedFinding = (overrides: Record<string, unknown> = {}) => ({ id: 31, detector: 'gsc_api_low_hanging_fruit_page',
    method_version: 'gsc-api-opportunity-row-v1', subject: PAGE, source_api_page_id: 77, source_current: true, review: null, evidence: {}, ...overrides });

  function stub(role: string, overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
    return {
      searchPerformanceOpportunities: vi.fn(async (_o: number, _p: number, _c: number, dimension: string, days: number) =>
        dimension === 'page' ? pageReport() : opportunities(dimension, days)),
      projectOnboarding: vi.fn(async () => ({ status: 200, body: { project: { id: 9, organization_id: 7, role } } })),
      recordGscOpportunityFinding: vi.fn(async () => ({ status: 201, body: { project_id: 9, connection_id: 4, finding_id: 31 } })),
      projectFindings: vi.fn(async () => ({ status: 200, body: { project_id: 9, findings: [listedFinding()], has_more: false } })),
      reviewFinding: vi.fn(async () => ({ status: 201, body: { project_id: 9, finding_id: 31, review: { id: 55, revision: 1 } } })),
      projectActions: vi.fn(async () => ({ status: 200, body: { project_id: 9, current_user_id: 3, actions: [] } })),
      saveAction: vi.fn(async (..._args: unknown[]) => ({ status: 201, body: { project_id: 9, action: { state: 'proposed', revision: 1 } } })),
      ...overrides,
    };
  }

  async function openPage(api: ReturnType<typeof stub>, language: 'en' | 'tr' = 'en') {
    const view = await render(api, 7, language);
    const settle = async () => { await view.fixture.whenStable(); view.fixture.detectChanges(); };
    view.root.querySelectorAll<HTMLButtonElement>('.spo-toggle button')[1].click();
    await settle(); await settle();
    return { ...view, settle };
  }

  const buttons = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLButtonElement>('button.spo-action'));
  const submit = async (view: Awaited<ReturnType<typeof openPage>>) => {
    view.root.querySelector<HTMLFormElement>('form.spo-draft')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await view.settle(); await view.settle();
  };

  it('offers the button on page rows to owners and admins only, never on queries, and drops the draft when the dimension changes', async () => {
    for (const role of ['viewer', 'member']) {
      TestBed.resetTestingModule();
      const view = await openPage(stub(role));
      expect(buttons(view.root)).toHaveLength(0);
    }
    TestBed.resetTestingModule();
    const api = stub('admin');
    const view = await openPage(api);
    expect(api.projectOnboarding).toHaveBeenCalledWith(7, 9);
    // One button per listed page row: low-hanging fruit, CTR outlier and falling clicks.
    expect(buttons(view.root)).toHaveLength(3);
    expect(buttons(view.root)[0].getAttribute('aria-label')).toContain(PAGE);
    buttons(view.root)[0].click(); view.fixture.detectChanges();
    expect(view.root.querySelector('form.spo-draft')).not.toBeNull();
    view.root.querySelectorAll<HTMLButtonElement>('.spo-toggle button')[0].click();
    await view.settle(); await view.settle();
    expect(buttons(view.root)).toHaveLength(0);
    expect(view.root.querySelector('form.spo-draft')).toBeNull();
  });

  it('records the finding, a human review and one refresh Action assigned to the person, then links to the Actions page', async () => {
    const api = stub('owner');
    const view = await openPage(api);
    buttons(view.root)[0].click(); view.fixture.detectChanges();
    expect(view.root.querySelector('.spo-draft')?.textContent).toContain('changes nothing on the website');
    await submit(view);
    expect(api.recordGscOpportunityFinding).toHaveBeenCalledWith(7, 9, 4, 'low_hanging_fruit', PAGE, 7);
    expect(api.reviewFinding).toHaveBeenCalledWith(7, 9, 31, 0, 'medium', 'unknown', 'unknown',
      'Title and meta review candidate from stored Search Console top rows. Not a proven cause.');
    const sent = api.saveAction.mock.calls[0] as unknown[];
    expect(sent.slice(0, 2)).toEqual([7, 9]);
    expect(sent[2]).toMatchObject({ source_type: 'opportunity', source_id: 55, state: 'proposed', action_kind: 'refresh', destination_page: '',
      assignee_id: 3, implemented_at: null });
    expect(String((sent[2] as Record<string, unknown>)['reason'])).toContain('Not a proven cause');
    expect(view.root.querySelector('form.spo-draft')).toBeNull();
    expect(view.root.querySelector('[role="status"]')?.textContent).toContain('No website change was made');
    expect(view.root.querySelector('[role="status"] a')?.getAttribute('href')).toBe('/app/actions/7/9');
    expect(view.root.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps an existing human review, and a failure after recording retries with the same request key without a second review', async () => {
    const api = stub('owner', {
      projectFindings: vi.fn(async () => ({ status: 200, body: { project_id: 9, findings: [listedFinding({ review: { id: 40, revision: 2 } })], has_more: false } })),
    });
    api.saveAction.mockRejectedValueOnce(new Error('network'));
    const view = await openPage(api);
    buttons(view.root)[0].click(); view.fixture.detectChanges();
    await submit(view);
    expect(api.reviewFinding).not.toHaveBeenCalled();
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain('Try again; nothing is duplicated.');
    expect(view.root.querySelector('form.spo-draft')).not.toBeNull();
    await submit(view);
    expect(api.recordGscOpportunityFinding).toHaveBeenCalledTimes(2);
    expect(api.saveAction).toHaveBeenCalledTimes(2);
    const [first, second] = api.saveAction.mock.calls.map((call) => call[2] as Record<string, unknown>);
    expect(first['source_id']).toBe(40);
    expect(second['request_key']).toBe(first['request_key']);
    expect(view.root.querySelector('[role="alert"]')).toBeNull();
    expect(view.root.querySelector('[role="status"]')?.textContent).toContain('Action proposed for human review');
  });

  it('stops with a message on a stale row (409) or a mismatching list, and never proposes an Action', async () => {
    const stale = stub('owner', { recordGscOpportunityFinding: vi.fn(async () => ({ status: 409, body: { error: 'x' } })) });
    let view = await openPage(stale);
    buttons(view.root)[0].click(); view.fixture.detectChanges();
    await submit(view);
    expect(view.root.querySelector('[role="alert"]')?.textContent).toContain('fully synced window');
    expect(stale.projectFindings).not.toHaveBeenCalled();
    expect(stale.saveAction).not.toHaveBeenCalled();

    TestBed.resetTestingModule();
    for (const finding of [listedFinding({ source_current: false }), listedFinding({ subject: 'https://example.test/other' }),
      listedFinding({ source_api_page_id: null }), listedFinding({ id: 99 })]) {
      TestBed.resetTestingModule();
      const api = stub('owner', { projectFindings: vi.fn(async () => ({ status: 200, body: { project_id: 9, findings: [finding], has_more: false } })) });
      view = await openPage(api);
      buttons(view.root)[0].click(); view.fixture.detectChanges();
      await submit(view);
      expect(api.reviewFinding).not.toHaveBeenCalled();
      expect(api.saveAction).not.toHaveBeenCalled();
      expect(view.root.querySelector('[role="alert"]')?.textContent).toContain('recorded, but the Action was not confirmed');
    }
  });

  it('renders the form and its messages in Turkish', async () => {
    const view = await openPage(stub('admin'), 'tr');
    expect(buttons(view.root)[0].textContent).toContain('Başlık/meta eylemi');
    buttons(view.root)[0].click(); view.fixture.detectChanges();
    const text = view.root.querySelector('.spo-draft')?.textContent ?? '';
    for (const english of ['Create a title', 'Priority', 'Acceptance criteria', 'Estimated effort', 'Cancel', 'Create Action', 'Business relevance']) {
      expect(text).not.toContain(english);
    }
    expect(text).toContain('Başlık ve meta inceleme eylemi oluştur');
    expect(view.root.querySelector<HTMLTextAreaElement>('textarea[name="reason"]')?.value).toContain('Kanıtlanmış bir neden değildir');
  });
});
