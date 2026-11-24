import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectDomainSnapshot, snapshotTurkish } from './project-domain-snapshot';

const ORIGIN = 'https://traffic.example.com', RIVAL = 'https://rival.example.com';
const BUCKETS = ['pos_1', 'pos_2_3', 'pos_4_10', 'pos_11_20', 'pos_21_30', 'pos_31_40', 'pos_41_50', 'pos_51_60', 'pos_61_70',
  'pos_71_80', 'pos_81_90', 'pos_91_100'];
type Body = Record<string, unknown>;

function listing(changes: Body = {}): Body {
  return { project_id: 9, method: 'domain-snapshot-v1', targets_truncated: false, rules: ['server English is never shown'],
    targets: [{ scope: 'competitor', origin: RIVAL, hostname: 'rival.example.com', available: true },
      { scope: 'project', origin: 'https://bad host', hostname: null, available: false },
      { scope: 'project', origin: ORIGIN, hostname: 'traffic.example.com', available: true }],
    markets: [{ location_code: 2840, language_code: 'en', location_label: 'United States', language_label: 'English' },
      { location_code: 2276, language_code: 'de', location_label: null, language_label: null }], ...changes };
}
const organic = (changes: Body = {}): Body => ({ state: 'available', label: 'provider_estimate', provider: 'dataforseo', method: 'labs-v1', job_id: 4,
  collected_at: '2026-11-01T10:00:00+00:00', device: null, target_scope: 'any provider wording',
  market: { location_code: 2840, language_code: 'en', location_label: 'United States', language_label: 'English' },
  estimated_monthly_organic_traffic: '1234.5', ranking_keyword_count: 72, estimated_paid_equivalent_cost_usd: '987.25',
  position_distribution: Object.fromEntries(BUCKETS.map((key, index) => [key, index < 3 ? 10 - index : index === 3 ? null : 0])),
  position_summary: { top_3: 19, top_10: 27 }, estimate_meaning: 'not_actual_visits', coverage: null, ...changes });
const backlinks = (changes: Body = {}): Body => ({ state: 'available', label: 'provider_sample', provider: 'dataforseo', method: 'b-v1', job_id: 5,
  collected_at: '2026-11-03T10:00:00+00:00', market: null, device: null, coverage: 'first20_index_records', provider_reported_total: 1200,
  sample_rows: 3, sample_referring_hosts: 3, sample_dofollow: 1, sample_nofollow: 1, sample_dofollow_unknown: 1, sample_new: 1,
  sample_lost: 1, sample_broken: 1, has_more: true, scope: null, ...changes });
const crawl = (changes: Body = {}): Body => ({ state: 'available', label: 'own_crawl', method: 'site-health-v1', crawl_scope: 'whole_project_crawl',
  collected_at: '2026-11-02T08:00:00+00:00', snapshot_id: 5, crawl_run_id: 9, score: 81, band: 'good', score_exact: true,
  coverage_state: 'complete_for_crawl_scope', pages_evaluated: 40, ...changes });
function snapshot(changes: Body = {}): Body {
  return { method: 'domain-snapshot-v1', project_id: 9, target: { scope: 'project', origin: ORIGIN, hostname: 'traffic.example.com' },
    market: { location_code: 2840, language_code: 'en' }, device: null, rules: [], organic: organic(),
    intent: { state: 'unavailable', reason: 'no_stored_per_domain_intent_source' }, backlinks: backlinks(), crawl: crawl(), ...changes };
}

async function setup(list: Body = listing(), shown: Body | ((query: Body) => { status: number; body: Body }) = snapshot(), language = 'en') {
  const api = {
    productLanguage: vi.fn(async () => language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } } : { status: 401, body: {} }),
    projectDomainSnapshot: vi.fn(async (_o: number, _p: number, query?: Body) =>
      query ? (typeof shown === 'function' ? shown(query) : { status: 200, body: shown }) : { status: 200, body: list }),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectDomainSnapshot);
  fixture.detectChanges();
  await vi.waitFor(() => { fixture.detectChanges(); expect(fixture.componentInstance.loading()).toBe(false); expect(api.projectDomainSnapshot).toHaveBeenCalled(); });
  await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
const block = (root: HTMLElement, id: string) => root.querySelector(`section[aria-labelledby="${id}"]`) as HTMLElement;

describe('Domain snapshot (C14.2)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads the listing and one snapshot from the fixed paths with exactly the four query keys', async () => {
    const fetcher = vi.fn(async (_path: string, _options: RequestInit) => ({ status: 200, json: async () => ({}) }));
    const client = new AccountApi({ cookie: 'csrftoken=fixture', defaultView: { fetch: fetcher } } as unknown as Document);
    await client.projectDomainSnapshot(7, 9);
    await client.projectDomainSnapshot(7, 9, { scope: 'project', origin: ORIGIN, location_code: 2840, language_code: 'en' });
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['/api/organizations/7/projects/9/domain-snapshot/',
      '/api/organizations/7/projects/9/domain-snapshot/?scope=project&origin=https%3A%2F%2Ftraffic.example.com&location_code=2840&language_code=en']);
  });

  it('opens on the first usable project host and market and names the scope next to every KPI', async () => {
    const { api, root } = await setup();
    expect(api.projectDomainSnapshot.mock.calls[1][2]).toEqual({ scope: 'project', origin: ORIGIN, location_code: 2840, language_code: 'en' });
    expect((root.querySelector('#ds-target option[disabled]') as HTMLOptionElement).textContent).toContain('not usable');
    expect(root.querySelector('#ds-market')?.textContent).toContain('location 2276 · de'); // no stored labels: the codes
    expect(root.querySelector('h2.ds-heading')?.textContent).toContain('traffic.example.com');
    const tiles = Array.from(root.querySelectorAll<HTMLElement>('.metric-tile'));
    expect(tiles).toHaveLength(10); // organic 4, backlinks 4, crawl 2
    for (const tile of tiles) expect(tile.querySelector('.ds-scope')?.textContent?.trim(), tile.textContent ?? '').toBeTruthy();
    const organicText = block(root, 'ds-organic').textContent!;
    expect(organicText).toContain('1,234.5');
    expect(organicText).toContain('19 / 27');
    expect(organicText).toContain('United States · English · device not reported by the source · collected 1 Nov 2026 (UTC)');
    expect(block(root, 'ds-organic').querySelector('h4 + .ds-scope')?.textContent).toContain('United States · English');
    expect(block(root, 'ds-organic').querySelectorAll('.bar-list > li')).toHaveLength(12);
    expect(block(root, 'ds-organic').querySelectorAll('.bar-list > li')[3].textContent).toContain('unknown'); // null bucket, never 0
    const links = block(root, 'ds-links').textContent!;
    expect(links).toContain('1,200');
    expect(links).toContain('Of 3 sampled rows');
    expect(links).toContain('No market or device (link sample) · collected 3 Nov 2026 (UTC)');
    expect(links).toContain('A link missing from it may still exist');
    const crawlText = block(root, 'ds-crawl').textContent!;
    expect(crawlText).toContain('81 / 100');
    expect(crawlText).toContain('Good');
    expect(crawlText).toContain('Our crawl, no market or device · completed 2 Nov 2026 (UTC)');
    expect(block(root, 'ds-intent').textContent).toContain('No per-domain intent source is stored');
    expect(block(root, 'ds-intent').querySelector('.metric-tile')).toBeNull();
    const method = root.querySelector('details.ds-method')!.textContent!;
    expect(method).toContain('A missing block reads unavailable with its reason, never zero.');
    expect(method).not.toContain('server English is never shown');
  });

  it('shows each missing or malformed block as unavailable on its own, never as zero', async () => {
    const { root } = await setup(listing(), snapshot({
      organic: { state: 'unavailable', reason: 'no_stored_estimate_for_this_market', market: { location_code: 2840, language_code: 'en' }, device: null },
      backlinks: backlinks({ sample_dofollow: 3 }), // flag counts that exceed the sampled rows
      crawl: { state: 'unavailable', reason: 'a_reason_this_page_does_not_know' },
      intent: { state: 'available', split: { informational: 0.5 } } }));
    const organicBlock = block(root, 'ds-organic');
    expect(organicBlock.querySelector('.metric-tile')).toBeNull();
    expect(organicBlock.textContent).toContain('No traffic estimate is stored for this host in this market and language. This is unknown, not zero.');
    expect(organicBlock.querySelector('a')?.getAttribute('href')).toBe('/app/traffic-estimates/7/9');
    expect(block(root, 'ds-links').textContent).toContain('This block could not be read, so nothing is shown. It is not zero.');
    expect(block(root, 'ds-links').querySelector('.metric-tile')).toBeNull();
    expect(block(root, 'ds-crawl').textContent).toContain('for a reason this page does not know');
    expect(block(root, 'ds-intent').textContent).toContain('This block could not be read');
    expect(root.querySelector('[role="alert"]')).toBeNull(); // the other blocks still read; no page-wide failure
  });

  it('reads a competitor without crawl facts and with null dates as "date not recorded"', async () => {
    const competitor = snapshot({ target: { scope: 'competitor', origin: RIVAL, hostname: 'rival.example.com' },
      organic: organic({ collected_at: null }), crawl: { state: 'unavailable', reason: 'competitors_are_not_crawled' } });
    const { api, component, fixture, root } = await setup(listing(), competitor);
    const select = root.querySelector('#ds-target') as HTMLSelectElement;
    select.value = `competitor:${RIVAL}`; select.dispatchEvent(new Event('change'));
    root.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
    await vi.waitFor(() => { fixture.detectChanges(); expect(component.snapshot()?.target.scope).toBe('competitor'); });
    expect(api.projectDomainSnapshot.mock.calls.at(-1)![2]).toEqual({ scope: 'competitor', origin: RIVAL, location_code: 2840, language_code: 'en' });
    expect(block(root, 'ds-crawl').textContent).toContain('Competitors are never crawled for this snapshot.');
    expect(block(root, 'ds-organic').textContent).toContain('device not reported by the source · date not recorded');
  });

  it('refuses a snapshot for another project, host or market, and a listing with another method', async () => {
    for (const body of [snapshot({ project_id: 10 }), snapshot({ target: { scope: 'project', origin: RIVAL, hostname: 'rival.example.com' } }),
      snapshot({ market: { location_code: 2276, language_code: 'de' } }), snapshot({ method: 'domain-snapshot-v2' })]) {
      TestBed.resetTestingModule();
      const { root } = await setup(listing(), body);
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('This snapshot could not be read');
      expect(root.querySelector('.ds-blocks')).toBeNull();
    }
    TestBed.resetTestingModule();
    const { api, root } = await setup(listing({ method: 'other' }));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('The domain snapshot is unavailable right now');
    expect(api.projectDomainSnapshot).toHaveBeenCalledTimes(1);
  });

  it('without a stored market shows the next steps and requests no snapshot', async () => {
    const { api, root } = await setup(listing({ markets: [] }));
    expect(api.projectDomainSnapshot).toHaveBeenCalledTimes(1);
    expect(root.querySelector('form')).toBeNull();
    const empty = root.querySelector('.ds-empty')!;
    expect(empty.textContent).toContain('No market to show yet');
    expect(Array.from(empty.querySelectorAll('a')).map((link) => link.getAttribute('href')))
      .toEqual(['/app/traffic-estimates/7/9', '/app/backlinks/7/9', '/app/site-health/7/9']);
  });

  it('refreshes the choices when the host is no longer configured', async () => {
    let calls = 0;
    const { api, root } = await setup(listing(), () => (++calls === 1 ? { status: 404, body: { message: 'Target is not configured for this project.' } }
      : { status: 200, body: snapshot() }));
    await vi.waitFor(() => expect(root.querySelector('[role="status"].alert-info')?.textContent).toContain('no longer configured'));
    // listing, 404, listing again; it stops there and never retries the snapshot by itself
    expect(api.projectDomainSnapshot).toHaveBeenCalledTimes(3);
    expect(api.projectDomainSnapshot.mock.calls[2][2]).toBeUndefined();
    expect(root.querySelector('.ds-blocks')).toBeNull();
    expect(calls).toBe(1);
  });

  it('renders Turkish with every shown string translated', async () => {
    const original = ProjectDomainSnapshot.prototype.t, used = new Set<string>();
    vi.spyOn(ProjectDomainSnapshot.prototype, 't').mockImplementation(function (this: ProjectDomainSnapshot, text: string) { used.add(text); return original.call(this, text); });
    const { root } = await setup(listing(), snapshot({ crawl: { state: 'unavailable', reason: 'no_scored_crawl_yet' } }), 'tr');
    expect(root.querySelector('h1')?.textContent).toBe('Alan adı özeti');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(block(root, 'ds-organic').textContent).toContain('1.234,5');
    expect(root.querySelector('details.ds-method')!.textContent).toContain('sıfır olarak değil');
    const missing = [...used].filter((text) => !(text in snapshotTurkish));
    expect(missing).toEqual([]);
    expect(used.size).toBeGreaterThan(40);
  });
});
