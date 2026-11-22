import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { Evidence, compareRuns, estimateTotal, localGridTurkish, mapRows, rankText, readEvidence } from './local-grid';
import { ProjectLocalGrid } from './project-local-grid';

const METHOD = 'dataforseo-google-maps-grid-v1';
const grid = { center_latitude: '40.7128000', center_longitude: '-74.0060000', size: 3, spacing_km: '2.0' };
const target = { place_ids: ['place-1'], domain: 'example.com' };
const selection = { keyword: 'pizza near me', language_code: 'en', max_cost_usd: '0.1', grid, target };
const capabilities = { provider: 'dataforseo', revision: 4, price_per_request_usd: '0.002', price_status: 'pending_confirmation',
  reviewed_until: '2026-12-01T00:00:00+00:00', hard_provider_cost_cap: false, grid_sizes: [3, 5, 7], spacing_km: { min: '0.5', max: '10' },
  languages: [{ code: 'en', label: 'English' }, { code: 'tr', label: 'Turkish' }] };
const methodology = { average_rank: 'Mean of each successful point\'s rank, where a position beyond 20 or a missing listing counts as 21. Failed points are left out and counted.',
  buckets: 'Per point: good = rank 1-3, average = rank 4-10, poor = rank 11 or beyond, including not listed.' };

function evidence(ranks: (number | null)[], average: string | null = '8.00'): Evidence {
  const points = ranks.map((_, index) => ({ index, row: Math.floor(index / 3), col: index % 3, latitude: '40.7', longitude: '-74.0',
    state: ranks[index] === null ? 'provider_task_unavailable' : 'collected' }));
  const scored = ranks.flatMap((rank, index) => rank === null ? [] : [{ index, rank, listed: rank <= 20, reported_rank: rank <= 20 ? rank : null,
    bucket: rank <= 3 ? 'good' : rank <= 10 ? 'average' : 'poor', competitors: [{ rank: 1, title: 'Rival Pizza', place_id: 'r1', domain: 'rival.com', rating: 4.5, votes: 120 }] }]);
  return { method: METHOD, keyword: 'pizza near me', language_code: 'en', collected_at: '2026-11-20T10:00:00+00:00', stop_reason: null,
    grid: { size: 3, spacing_km: '2.0', zoom: 15, center_latitude: grid.center_latitude, center_longitude: grid.center_longitude, points },
    points_total: 9, points_attempted: 9, points_not_attempted: 0, estimated_total_usd: '0.018', reported_cost_usd: '0.018',
    scoring: { method: 'local-grid-rank-v1', points_scored: scored.length, points_failed: 9 - scored.length, average_rank: average, listed_points: scored.filter((s) => s.listed).length,
      buckets: { good: scored.filter((s) => s.bucket === 'good').length, average: scored.filter((s) => s.bucket === 'average').length, poor: scored.filter((s) => s.bucket === 'poor').length },
      points: scored as never, competitors: [{ title: 'Rival Pizza', place_id: 'r1', domain: 'rival.com', points: 8, average_rank: '2.50' }], target } };
}
const LATER = evidence([1, 2, 5, 8, 12, 21, 3, 4, null], '7.00');
const EARLIER = evidence([2, 2, 9, 8, 21, 21, 3, 6, 10], '9.11');

function job(id: number, withEvidence: Evidence | null = null, status = 'succeeded') {
  return { id, project_id: 9, status, request_key: `grid-key-000${id}`, selection, source: {}, source_current: true, created_at: `2026-11-2${id}T10:00:00+00:00`,
    error_category: '', cancel_requested: false, points_attempted: 9, reported_cost_usd: '0.018', evidence: withEvidence };
}
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: METHOD, can_manage: true, can_collect: true, capabilities, methodology, jobs: [job(2), job(1)], next_before: null,
    live_verified: false, automatic_repeat: false, rank_meaning: 'provider_reported_maps_position_at_an_approximate_grid_point_not_a_real_searcher_location', ...overrides };
}

async function setup(body: Record<string, unknown> = page(), language = 'en') {
  const api = { localGridPendingRequests: new Map<string, string>(),
    productLanguage: vi.fn(async () => language === 'tr' ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } } : { status: 401, body: {} }),
    localGrid: vi.fn(async (_o: number, _p: number, jobId = 0, data?: Record<string, unknown>) => {
      if (data && data['command'] === 'run') return { status: 202, body: { project_id: 9, method: METHOD, job: { ...job(3), status: 'queued', request_key: data['request_key'] } } };
      if (jobId) return { status: 200, body: { project_id: 9, method: METHOD, job: job(jobId, jobId === 2 ? LATER : EARLIER) } };
      return { status: 200, body };
    }),
    // C22.1g: the server sizes a grid run as size² units (`services._usage_request`).
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => {
      const units = ((request['input'] as { grid: { size: number } }).grid.size) ** 2;
      return { status: 200, body: { project_id: 9, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00',
        handler: request['handler'], provider: 'dataforseo_maps', units, fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
        internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 100,
          used_units: 0, remaining_units: 100, active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true }] }, rules: [] } } as Record<string, unknown> };
    }) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectLocalGrid);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, root: fixture.nativeElement as HTMLElement };
}
const settle = async (fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) => { await fixture.whenStable(); fixture.detectChanges(); };

describe('Map grid rankings', () => {
  it('renders the run form, history, the not-a-real-location note and the method text', async () => {
    const { root } = await setup();
    expect(root.querySelector('h1')?.textContent).toBe('Map grid rankings');
    expect(root.textContent).toContain('not real searcher locations');
    expect(root.querySelector('#lg-language')?.textContent).toContain('English');
    expect(root.querySelectorAll('.lg-run').length).toBe(2);
    expect(root.querySelector('.lg-method')?.textContent).toContain('counts as 21');
    expect(root.querySelector('#lg-cost-help')?.textContent).toContain('USD 0.018000');
  });

  it('shows no run form to a reader and says why', async () => {
    const { root } = await setup(page({ can_manage: false, can_collect: false }));
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('needs current manager access');
  });

  it('shows the unavailable state and an empty history when the capability is not configured', async () => {
    const { root } = await setup(page({ capabilities: null, jobs: [] }));
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('Paid grid runs are not available yet');
    expect(root.textContent).toContain('No grid runs yet.');
  });

  it('rejects a page that does not match the reviewed contract', async () => {
    const { root } = await setup(page({ capabilities: { ...capabilities, price_status: 'confirmed' } }));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded');
    expect(root.querySelector('form')).toBeNull();
  });

  it('draws the rank map with text, a bucket class and a label for every cell, and a text summary', async () => {
    const { api, fixture, root } = await setup();
    (root.querySelector('.lg-run button') as HTMLButtonElement).click();
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('table.lg-map')).not.toBeNull(); });
    expect(api.localGrid).toHaveBeenCalledWith(7, 9, 2);
    const cells = Array.from(root.querySelectorAll('td.lg-cell'));
    expect(cells.length).toBe(9);
    expect(cells[0].classList.contains('good')).toBe(true);
    expect(cells[4].classList.contains('poor')).toBe(true);
    expect(cells[5].textContent).toContain('20+');
    expect(cells[8].classList.contains('failed')).toBe(true);
    expect(cells[0].textContent).toContain('Point 1, Row 1, Column 1: rank 1, good');
    expect(root.querySelector('.lg-stats')?.textContent).toContain('7.00');
    expect(root.textContent).toContain('Rival Pizza');
  });

  it('compares a run with an earlier one on the same grid', async () => {
    const { fixture, root } = await setup();
    (root.querySelector('.lg-run button') as HTMLButtonElement).click();
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#lg-baseline')).not.toBeNull(); });
    const select = root.querySelector('#lg-baseline') as HTMLSelectElement;
    select.value = '1'; select.dispatchEvent(new Event('change'));
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.textContent).toContain('Change in average rank'); });
    expect(root.textContent).toContain('-2.11');
    expect(root.textContent).toContain('Improved points');
  });

  it('submits one acknowledged run with a request key and the exact command fields', async () => {
    const { api, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    const set = (selector: string, value: string) => { (form.querySelector(selector) as HTMLInputElement).value = value; };
    set('#lg-keyword', 'pizza near me'); set('#lg-language', 'en'); set('#lg-lat', '40.7128'); set('#lg-lng', '-74.006');
    set('#lg-places', 'place-1\nplace-1'); set('#lg-domain', 'WWW.Example.com');
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.localGrid.mock.calls.some((call) => call[3])).toBe(true));
    const command = api.localGrid.mock.calls.find((call) => call[3])![3] as Record<string, unknown>;
    expect(Object.keys(command).sort()).toEqual(['command', 'request_key', 'revision', 'run']);
    expect(command['revision']).toBe(4);
    expect(command['run']).toEqual({ keyword: 'pizza near me', language_code: 'en', max_cost_usd: '0.018000', acknowledge_paid_disclosure: true,
      grid: { center_latitude: '40.7128', center_longitude: '-74.006', size: 3, spacing_km: '2' }, target: { place_ids: ['place-1'], domain: 'example.com' } });
    expect(typeof command['request_key']).toBe('string');
    await settle(fixture);
  });

  it('does not send a run without a target business or without the paid acknowledgement', async () => {
    const { api, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    (form.querySelector('#lg-keyword') as HTMLInputElement).value = 'pizza';
    (form.querySelector('#lg-language') as HTMLSelectElement).value = 'en';
    (form.querySelector('#lg-lat') as HTMLInputElement).value = '40.7'; (form.querySelector('#lg-lng') as HTMLInputElement).value = '-74';
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(root.querySelector('.lg-error')?.textContent).toContain('at least one place ID or a hostname');
    (form.querySelector('#lg-domain') as HTMLInputElement).value = 'example.com';
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(root.querySelector('.lg-error')?.textContent).toContain('I authorize');
    expect(api.localGrid.mock.calls.some((call) => call[3])).toBe(false);
  });

  it('C22.1g: checks usage for the exact run the launch sends, only once the launch would accept it', async () => {
    const { api, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    const field = <T extends HTMLElement>(selector: string) => form.querySelector(selector) as T;
    const change = (element: HTMLElement) => element.dispatchEvent(new Event('change', { bubbles: true }));
    const check = () => root.querySelector('#lg-usage-check')?.textContent ?? '';
    const set = (selector: string, value: string) => { const element = field<HTMLInputElement>(selector); element.value = value; change(element); };
    set('#lg-keyword', 'pizza near me'); set('#lg-language', 'en'); set('#lg-lat', '40.7128'); set('#lg-lng', '-74.006'); set('#lg-domain', 'example.com');
    await settle(fixture); await new Promise((resolve) => setTimeout(resolve)); await settle(fixture);
    expect(fixture.componentInstance.runEstimateInput()).toBeNull(); // paid acknowledgement not ticked: the launch would refuse
    expect(api.projectUsageEstimate).not.toHaveBeenCalled();
    expect(root.querySelector('.lg-error')).toBeNull(); // the draft never shows the submit's form error
    const acknowledge = field<HTMLInputElement>('input[name="acknowledge"]'); acknowledge.checked = true; change(acknowledge);
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    const run = { keyword: 'pizza near me', language_code: 'en', max_cost_usd: '0.018000', acknowledge_paid_disclosure: true,
      grid: { center_latitude: '40.7128', center_longitude: '-74.006', size: 3, spacing_km: '2' }, target: { place_ids: [], domain: 'example.com' } };
    expect(api.projectUsageEstimate.mock.calls[0]).toEqual([7, 9, { handler: 'collect_local_grid', input: run }]);
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('This run would reserve 9 usage units and fits'); });
    expect(form.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('lg-usage-check');
    // A larger grid rewrites the cost field after render; the check follows with the new size and cost.
    set('#lg-size', '5');
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(2));
    const larger = { ...run, max_cost_usd: '0.050000', grid: { ...run.grid, size: 5 } };
    expect(api.projectUsageEstimate.mock.calls[1][2]).toEqual({ handler: 'collect_local_grid', input: larger });
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('This run would reserve 25 usage units and fits'); });
    // A run the launch would refuse (keyword with an operator) withdraws the line.
    set('#lg-keyword', 'pizza:near');
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).not.toContain('usage unit'); });
    expect(api.projectUsageEstimate).toHaveBeenCalledTimes(2);
    set('#lg-keyword', 'pizza near me');
    await vi.waitFor(() => { fixture.detectChanges(); expect(check()).toContain('25 usage units'); });
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.localGrid.mock.calls.some((call) => call[3])).toBe(true));
    expect((api.localGrid.mock.calls.find((call) => call[3])![3] as Record<string, unknown>)['run']).toEqual(larger);
    await settle(fixture);
  });

  it('shows Turkish text when the saved language is Turkish', async () => {
    const { root } = await setup(page(), 'tr');
    await vi.waitFor(() => expect(root.querySelector('h1')?.textContent).toBe('Harita ızgarası sıralamaları'));
    expect(root.textContent).toContain('gerçek arama yapanların konumları');
  });
});

describe('Map grid helpers', () => {
  it('turns ranks into text and marks failed points', () => {
    expect(rankText(3)).toBe('3'); expect(rankText(21)).toBe('20+');
    const cells = mapRows(LATER).flat();
    expect(cells.map((cell) => cell.text)).toEqual(['1', '2', '5', '8', '12', '20+', '3', '4', '–']);
    expect(cells[8].state).toBe('failed');
  });

  it('compares runs of the same grid and refuses different grids', () => {
    const diff = compareRuns(EARLIER, LATER)!;
    expect(diff.averageDelta).toBe(-2.11);
    expect(diff.improved).toBe(4); expect(diff.worsened).toBe(0); expect(diff.unchanged).toBe(4); expect(diff.incomparable).toBe(1);
    expect(compareRuns(EARLIER, { ...LATER, grid: { ...LATER.grid, spacing_km: '3.0' } })).toBeNull();
  });

  it('computes the reserved cost without floating-point drift', () => {
    expect(estimateTotal(7, '0.002')).toBe('0.098000'); expect(estimateTotal(5, '0.0001')).toBe('0.002500'); expect(estimateTotal(4, '0.002')).toBeNull();
  });

  it('rejects evidence whose cells do not match the grid', () => {
    const broken = evidence([1, 2, 3, 4, 5, 6, 7, 8, 9]); broken.grid.points = broken.grid.points.slice(0, 8);
    expect(() => readEvidence(broken)).toThrow();
  });

  it('has Turkish text for every statement the page can show', () => {
    expect(Object.values(localGridTurkish).every((value) => value.length > 0)).toBe(true);
  });
});
