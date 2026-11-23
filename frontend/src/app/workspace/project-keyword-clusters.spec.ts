import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { CTR_REASONS, MESSAGES, PRESET_HELP, ProjectKeywordClusters, RULES, keywordClustersTurkish, readClusters } from './project-keyword-clusters';

const member = (keyword: string, extra: Record<string, unknown> = {}) => ({ keyword, is_hub: false, shared_with_hub: 5, results: 10, ranks_in_top_10: false,
  observed_at: '2026-11-10T08:00:00+00:00', search_volume: 1000, keyword_difficulty: 40, cpc_usd: '1.50', provider_collected_at: '2026-11-01T12:00:00+00:00', ...extra });
const metrics = (extra: Record<string, unknown> = {}) => ({ members: 2, members_with_volume: 2, volume_total: 1500,
  difficulty: { hub: 45, max: 60, volume_weighted_mean: '50.0' }, cpc_usd_max: '2.50', traffic_potential: '420.0',
  traffic_potential_reason: null, commercial_value_usd: '1800.00', provider_estimate: true, ...extra });

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: 9, method: 'keyword-clusters-v1', min_shared: 3, device: null, preset: null,
    markets: [{
      location_code: 2840, language_code: 'en', device: 'desktop', keywords_sampled: 4, clusters_total: 2, multi_keyword_clusters: 1,
      clusters: [
        { cluster_id: 'aaaaaaaaaaaaaaaa', members_sha256: 'x', hub: { keyword: 'running shoes' }, size: 2, singleton: false,
          observed_from: '2026-11-08T08:00:00+00:00', observed_to: '2026-11-10T08:00:00+00:00',
          common_urls: [{ url: 'https://shop.example/shoes', keywords: 2, own: true }], common_urls_total: 3,
          members: [member('running shoes', { is_hub: true, shared_with_hub: 10, ranks_in_top_10: true }), member('best running shoes', { search_volume: null, keyword_difficulty: null, cpc_usd: null, provider_collected_at: null })],
          members_truncated: false, metrics: metrics(), score: null,
          ai_reviews: [{ review_id: 4, label: 'ai_drafted', state: 'approved', language: 'en', name: 'Running footwear', intents: ['commercial', 'informational'],
            roles: [{ keyword: 'running shoes', role: 'pillar' }, { keyword: 'best running shoes', role: 'subpage' }], reviewed_at: '2026-11-11T09:00:00+00:00' }] },
        { cluster_id: 'bbbbbbbbbbbbbbbb', members_sha256: 'y', hub: { keyword: 'trail socks' }, size: 1, singleton: true,
          observed_from: '2026-11-10T08:00:00+00:00', observed_to: '2026-11-10T08:00:00+00:00', common_urls: [], common_urls_total: 0,
          members: [member('trail socks', { is_hub: true, shared_with_hub: 10, search_volume: null, keyword_difficulty: null, cpc_usd: null, provider_collected_at: null })],
          members_truncated: false,
          metrics: metrics({ members: 1, members_with_volume: 0, volume_total: null, difficulty: { hub: null, max: null, volume_weighted_mean: null },
            cpc_usd_max: null, traffic_potential: null, traffic_potential_reason: 'no_volumes', commercial_value_usd: null }),
          score: null, ai_reviews: [] },
      ],
      clusters_truncated: false,
      too_few_results: [{ keyword: 'rare shoe', results: 2, observed_at: '2026-11-09T08:00:00+00:00' }], too_few_results_total: 3,
    }],
    not_sampled: [{ keyword: 'new boots', location_code: 2840, language_code: 'en', device: 'mobile' }], not_sampled_total: 1,
    sources: { jobs_scanned: 12, jobs_scan_truncated: false, jobs_skipped_malformed: 0, provider_jobs_used: 2 },
    ctr_table_reason: null, methodology: { method: 'keyword-clusters-v1', rules: [] }, ...overrides };
}

type Reply = { status: number; body: Record<string, unknown> };
async function setup(options: { clusters?: (filters: Record<string, unknown>) => Reply; language?: 'en' | 'tr'; query?: Record<string, string | string[]> } = {}) {
  const { clusters = () => ({ status: 200, body: body() }), language = 'en', query = {} } = options;
  const api = {
    productLanguage: vi.fn(async () => language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    projectKeywordClusters: vi.fn(async (_organization: number, _project: number, filters: Record<string, unknown> = {}) => clusters(filters)),
    projectKeywordClusterReviews: vi.fn(async () => ({ status: 200, body: { method: 'keyword-cluster-review-v1', draft_method: 'keyword-cluster-review-draft-v1',
      can_draft: false, can_review: false, rules: [], reviews: [], has_more: false, drafts: [], drafts_has_more: false } as Record<string, unknown> })),
    projectResearch: vi.fn(async () => ({ status: 200, body: {} as Record<string, unknown> })),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable(),
      snapshot: { queryParamMap: convertToParamMap(query) } } }] });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ProjectKeywordClusters);
  fixture.detectChanges();
  await settle(fixture);
  return { api, fixture, navigate, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('ProjectKeywordClusters', () => {
  it('loads with the default filters and shows clusters with provider-labelled metrics, common URLs and members', async () => {
    const { api, root } = await setup();
    expect(api.projectKeywordClusters).toHaveBeenCalledWith(7, 9, { minShared: 3 });
    expect(text(root.querySelector('h1'))).toBe('Keyword clusters');
    expect(Array.from(root.querySelectorAll('.kc-kpis li')).map(text)).toEqual([
      'Markets1', 'Keywords sampled4', 'Clusters of 2 or more1', 'Tracked, no results yet1']);
    expect(text(root.querySelector('#kc-market-0'))).toBe('Location 2840 · en · Desktop');
    const clusters = Array.from(root.querySelectorAll('.kc-cluster'));
    expect(clusters).toHaveLength(2);
    const first = text(clusters[0]);
    expect(first).toContain('running shoes');
    expect(first).toContain('2 keywords');
    expect(first).toContain('Search volume (provider estimate)1,500 (2 / 2 keywords have a volume)');
    expect(first).toContain('Hub keyword difficulty (provider)45');
    expect(first).toContain('Volume-weighted difficulty (provider)50.0');
    expect(first).toContain('Highest CPC (provider, USD)2.50');
    expect(first).toContain('Traffic potential (CTR-model estimate, clicks per month)420');
    expect(first).toContain('Commercial value (provider ad-market, USD)1,800.00');
    expect(first).toContain('https://shop.example/shoes · 2 keywords Your site');
    expect(first).toContain('Shown: 1 / 3');
    const rows = Array.from(clusters[0].querySelectorAll('tbody tr')).map((item) => Array.from(item.children).map(text));
    expect(rows[0]).toEqual(['running shoesHub', '10', '1,000', '40', '1.50', 'Yes', 'Nov 1, 2026']);
    expect(rows[1]).toEqual(['best running shoes', '5', '—', '—', '—', 'No', '—']);
    expect(text(clusters[0].querySelector('.kc-pairs'))).not.toContain('Score');
  });

  it('labels an approved AI draft as AI-drafted beside the hub label, and shows no review for a cluster without one', async () => {
    const { root } = await setup();
    const clusters = Array.from(root.querySelectorAll('.kc-cluster'));
    const ai = clusters[0].querySelector('.kc-ai') as HTMLElement;
    expect(text(ai)).toContain('AI-draftedApprovedRunning footwear');
    expect(text(ai)).toContain('approved by an owner or admin on Nov 11, 2026.');
    expect(Array.from(ai.querySelectorAll('.kc-chips li')).map(text)).toEqual(['Commercial', 'Informational']);
    expect(Array.from(ai.querySelectorAll('.kc-roles li')).map(text)).toEqual(['running shoes: Pillar page', 'best running shoes: Subpage']);
    expect(text(clusters[0].querySelector('h3'))).toBe('running shoes');
    expect(clusters[1].querySelector('.kc-ai')).toBeNull();
  });

  it('offers a brief and rank-tracking hand-off per cluster that only carries the keywords and market in the link', async () => {
    const { root } = await setup();
    const clusters = Array.from(root.querySelectorAll('.kc-cluster'));
    const links = (cluster: Element) => Array.from(cluster.querySelectorAll('.kc-handoffs a')).map((link) => ({
      label: text(link), url: new URL(link.getAttribute('href') ?? '', 'http://app.test') }));
    const [brief, track] = links(clusters[0]);
    expect(brief.label).toBe('Start a content brief');
    expect(brief.url.pathname).toBe('/app/briefs/7/9');
    expect(brief.url.searchParams.get('hub')).toBe('running shoes');
    expect(brief.url.searchParams.getAll('keyword')).toEqual(['best running shoes']);
    expect(track.label).toBe('Track these keywords');
    expect(track.url.pathname).toBe('/app/rank-tracking/7/9');
    expect(track.url.searchParams.getAll('keyword')).toEqual(['running shoes', 'best running shoes']);
    expect([track.url.searchParams.get('location_code'), track.url.searchParams.get('language_code'), track.url.searchParams.get('device')])
      .toEqual(['2840', 'en', 'desktop']);
    expect(text(clusters[0])).toContain('nothing is saved until you submit it there');
    const [singleBrief, singleTrack] = links(clusters[1]);
    expect(singleBrief.url.searchParams.get('hub')).toBe('trail socks');
    expect(singleBrief.url.searchParams.getAll('keyword')).toEqual([]);
    expect(singleTrack.url.searchParams.getAll('keyword')).toEqual(['trail socks']);
    const unsampled = root.querySelector('section[aria-labelledby="kc-unsampled"]') as HTMLElement;
    expect(text(unsampled)).toContain('They are already tracked.');
    expect(unsampled.querySelector('a')?.getAttribute('href')).toBe('/app/rank-tracking/7/9');
  });

  it('shows unknown figures as a dash with the reason, never as zero, and no member table for a single keyword', async () => {
    const { root } = await setup();
    const single = Array.from(root.querySelectorAll('.kc-cluster'))[1];
    expect(text(single)).toContain('Single keyword');
    expect(text(single)).toContain('Search volume (provider estimate)— (0 / 1 keywords have a volume)');
    expect(text(single)).toContain('Traffic potential (CTR-model estimate, clicks per month)—');
    expect(text(single)).toContain(CTR_REASONS['no_volumes']);
    expect(single.querySelector('details')).toBeNull();
  });

  it('lists keywords with too few results and tracked keywords without stored results', async () => {
    const { root } = await setup();
    const more = text(root.querySelector('.kc-more'));
    expect(more).toContain('Keywords with too few results to group (3)');
    expect(more).toContain('rare shoe · 2 results');
    expect(more).toContain('Shown: 1 / 3');
    const unsampled = text(root.querySelector('section[aria-labelledby="kc-unsampled"]'));
    expect(unsampled).toContain('Tracked keywords without stored results (1)');
    expect(unsampled).toContain('new boots · Location 2840 · en · Mobile');
    expect(text(root)).toContain('Built from 12 stored search result jobs · 2 keyword discovery jobs for provider figures');
  });

  it('sends the chosen filters, shows the preset score and its formula, and refuses an answer for other filters', async () => {
    const scored = (filters: Record<string, unknown>) => {
      const data = body({ min_shared: filters['minShared'], device: filters['device'] ?? null, preset: filters['preset'] ?? null });
      if (filters['preset']) for (const market of data['markets'] as { clusters: { score: string | null }[] }[]) market.clusters[0].score = '12345.6';
      return { status: 200, body: data };
    };
    const { api, fixture, component, root } = await setup({ clusters: scored });
    const set = (id: string, value: string) => {
      const select = root.querySelector(id) as HTMLSelectElement;
      select.value = value; select.dispatchEvent(new Event('change'));
    };
    set('#kc-shared', '5'); await settle(fixture);
    expect(api.projectKeywordClusters).toHaveBeenLastCalledWith(7, 9, { minShared: 5 });
    set('#kc-device', 'mobile'); await settle(fixture);
    expect(api.projectKeywordClusters).toHaveBeenLastCalledWith(7, 9, { minShared: 5, device: 'mobile' });
    set('#kc-preset', 'balanced'); await settle(fixture);
    expect(api.projectKeywordClusters).toHaveBeenLastCalledWith(7, 9, { minShared: 5, device: 'mobile', preset: 'balanced' });
    const clusters = Array.from(root.querySelectorAll('.kc-cluster'));
    expect(text(clusters[0].querySelector('header'))).toContain('Score: 12,345.6');
    expect(text(clusters[1].querySelector('header'))).toContain('Score: Unknown');
    expect(text(root.querySelector('#kc-preset + .field-help'))).toBe(PRESET_HELP['balanced']);
    expect((root.querySelector('#kc-shared') as HTMLSelectElement).value).toBe('5');
    api.projectKeywordClusters.mockImplementationOnce(async () => ({ status: 200, body: body() }));
    component.setShared(7); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
    expect(root.querySelector('.kc-cluster')).toBeNull();
  });

  it('C23.1: opens with the filters in a shared link, writes each choice back and ignores what is not a select value', async () => {
    const echo = (filters: Record<string, unknown>) => ({ status: 200, body: body({ min_shared: filters['minShared'], device: filters['device'] ?? null, preset: filters['preset'] ?? null }) });
    const { api, fixture, navigate, root } = await setup({ clusters: echo, query: { shared: '5', device: 'mobile', sort: 'volume', org: '7' } });
    expect(api.projectKeywordClusters).toHaveBeenCalledTimes(1);
    expect(api.projectKeywordClusters).toHaveBeenCalledWith(7, 9, { minShared: 5, device: 'mobile', preset: 'volume' });
    expect(['#kc-shared', '#kc-device', '#kc-preset'].map((id) => (root.querySelector(id) as HTMLSelectElement).value)).toEqual(['5', 'mobile', 'volume']);
    expect(root.querySelectorAll('.kc-cluster')).toHaveLength(2);
    expect(navigate).not.toHaveBeenCalled();  // Opening a link does not rewrite it.

    const select = root.querySelector('#kc-shared') as HTMLSelectElement;
    select.value = '3'; select.dispatchEvent(new Event('change')); await settle(fixture);
    expect(api.projectKeywordClusters).toHaveBeenLastCalledWith(7, 9, { minShared: 3, device: 'mobile', preset: 'volume' });
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { shared: null, device: 'mobile', sort: 'volume' },
      queryParamsHandling: 'merge', replaceUrl: true }));
    TestBed.resetTestingModule();

    // Malformed, repeated or unknown values fall back to the defaults; nothing is sent the server would not accept.
    const stale = await setup({ query: { shared: '11', device: ['mobile', 'desktop'], sort: 'Volume' } });
    expect(stale.api.projectKeywordClusters).toHaveBeenCalledWith(7, 9, { minShared: 3 });
    expect((stale.root.querySelector('#kc-shared') as HTMLSelectElement).value).toBe('3');
  });

  it('embeds the AI review panel with the shown clusters as its choices, and reloads the clusters after a decision', async () => {
    const { api, fixture, root } = await setup();
    expect(api.projectKeywordClusterReviews).toHaveBeenCalledWith(7, 9);
    expect(text(root.querySelector('app-keyword-cluster-reviews h2'))).toBe('AI cluster names');
    const panel = root.querySelector('app-keyword-cluster-reviews') as HTMLElement;
    expect(panel).toBeTruthy();
    const before = api.projectKeywordClusters.mock.calls.length;
    const { KeywordClusterReviews } = await import('./keyword-cluster-reviews');
    const reviews = fixture.debugElement.query((item) => item.componentInstance instanceof KeywordClusterReviews).componentInstance as InstanceType<typeof KeywordClusterReviews>;
    expect(reviews.clusters().map((item) => [item.cluster_id, item.hub, item.size, item.market])).toEqual([
      ['aaaaaaaaaaaaaaaa', 'running shoes', 2, '2840 · en · Desktop'], ['bbbbbbbbbbbbbbbb', 'trail socks', 1, '2840 · en · Desktop']]);
    expect(reviews.minShared()).toBe(3);
    reviews.decided.emit();
    await settle(fixture);
    expect(api.projectKeywordClusters.mock.calls.length).toBe(before + 1);
    expect(root.querySelector('app-keyword-cluster-reviews')).toBe(panel); // stays mounted while the clusters reload
  });

  it('shows an empty state without stored results and points to rank tracking', async () => {
    const { root } = await setup({ clusters: () => ({ status: 200, body: body({ markets: [], not_sampled: [], not_sampled_total: 0 }) }) });
    expect(text(root.querySelector('.empty-state'))).toContain('No stored search results yet');
    expect(root.querySelector('a[href="/app/rank-tracking/7/9"]')).toBeTruthy();
    expect(root.querySelector('app-setup-preview figure[data-shape="clusters"] figcaption')?.textContent).toContain('not your data');
    expect(root.querySelector('.kc-kpis')).toBeNull();
    expect(root.querySelector('.kc-method')).toBeTruthy();
  });

  it('says so when the scan was cut short or results were skipped, and when no CTR table exists', async () => {
    const { root } = await setup({ clusters: () => ({ status: 200, body: body({
      sources: { jobs_scanned: 1000, jobs_scan_truncated: true, jobs_skipped_malformed: 2, provider_jobs_used: 0 }, ctr_table_reason: 'ctr_table_missing' }) }) });
    expect(text(root)).toContain('Only the newest stored search results were read');
    expect(text(root)).toContain('2 stored search results could not be read and were skipped.');
    expect(text(root)).toContain(CTR_REASONS['ctr_table_missing']);
  });

  it('words each failure, retries, and ignores a foreign project’s answer', async () => {
    let status = 403;
    const { api, fixture, component, root } = await setup({ clusters: () => ({ status, body: {} }) });
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.forbidden);
    status = 500; await component.load(); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
    expect(root.querySelector('button.button-secondary')).toBeTruthy();
    api.projectKeywordClusters.mockImplementationOnce(async () => ({ status: 200, body: { ...body(), project_id: 10 } }));
    await component.load(); await settle(fixture);
    expect(text(root.querySelector('[role="alert"]'))).toBe(MESSAGES.failed);
  });

  it('validates what it renders', () => {
    const filters = { minShared: 3, device: '', preset: '' };
    expect(readClusters(body(), 9, filters)).not.toBeNull();
    expect(readClusters(body(), 8, filters)).toBeNull();
    expect(readClusters(body({ method: 'other' }), 9, filters)).toBeNull();
    expect(readClusters(body(), 9, { ...filters, minShared: 4 })).toBeNull();
    expect(readClusters(body(), 9, { ...filters, device: 'mobile' })).toBeNull();
    expect(readClusters(body({ preset: 'volume' }), 9, filters)).toBeNull();
    expect(readClusters(body({ preset: 'volume' }), 9, { ...filters, preset: 'volume' })).not.toBeNull();
    expect(readClusters(body({ not_sampled_total: -1 }), 9, filters)).toBeNull();
    const broken = body();
    (broken['markets'] as { clusters: { metrics: { volume_total: unknown } }[] }[])[0].clusters[0].metrics.volume_total = 'many';
    expect(readClusters(broken, 9, filters)).toBeNull();
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...RULES, ...Object.values(MESSAGES), ...Object.values(PRESET_HELP), ...Object.values(CTR_REASONS)];
    expect(texts.filter((item) => !Object.hasOwn(keywordClustersTurkish, item))).toEqual([]);
    const withReasons = body({ ctr_table_reason: 'ctr_table_invalid',
      sources: { jobs_scanned: 1000, jobs_scan_truncated: true, jobs_skipped_malformed: 2, provider_jobs_used: 1 } });
    for (const reply of [body(), withReasons]) {
      TestBed.resetTestingModule();
      const { fixture, root, component } = await setup({ clusters: () => ({ status: 200, body: reply }), language: 'tr' });
      const seen = new Set<string>(), original = component.t.bind(component);
      vi.spyOn(component, 't').mockImplementation((item: string) => { seen.add(item); return original(item); });
      component.answer.set(null); component.answer.set(reply as never);
      await settle(fixture);
      expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
      expect(text(root.querySelector('h1'))).toBe('Anahtar kelime kümeleri');
      expect([...seen].filter((item) => !Object.hasOwn(keywordClustersTurkish, item))).toEqual([]);
      expect(seen.size).toBeGreaterThan(20);
    }
  });
});
