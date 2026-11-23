import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectRankTracking, rankTrackingTurkish, readSettings } from './project-rank-tracking';
import { CADENCES, NOTES, RankTrackingCampaign, STOP_REASONS, campaignTurkish } from './rank-tracking-campaign';
import { RankTrackingKeywords, keywordsTurkish } from './rank-tracking-keywords';
import { FORMULAS, METRIC_NOTES, MOVEMENTS, REASONS, RankTrackingMetrics, metricsTurkish, readMetrics } from './rank-tracking-metrics';
import { AI_OVERVIEW, RankTrackingSerp, SERP_FEATURES, serpTurkish } from './rank-tracking-serp';
import { BULK_REASONS, RankTrackingImport, STATUSES, importTurkish, parseCsv, readBulk, readCandidates, readCsv } from './rank-tracking-import';
import { ALERT_KINDS, RankTrackingAlerts, alertsTurkish, readAlerts } from './rank-tracking-alerts';
import { EVENT_KINDS, HISTORY_NOTES, RankTrackingHistory, historyTurkish, readHistory } from './rank-tracking-history';
import { RankTrackingVolatility, VOLATILITY_FORMULAS, VOLATILITY_NOTES, VOLATILITY_REASONS, readVolatility, volatilityTurkish } from './rank-tracking-volatility';
import { UsageForecast, usageForecastTurkish } from './usage-forecast';
import { By } from '@angular/platform-browser';

type Body = Record<string, unknown>;
const limits = { max_keywords: 500, max_tags: 10, max_tag_length: 40, cadences: ['daily', 'every_3_days', 'weekly'],
  devices: ['desktop', 'mobile'], max_monthly_budget_usd: '1000', max_bulk_rows: 100, max_gsc_candidates: 500 };
const markets = { locations: { '2840': 'United States', '2792': 'Turkey' }, languages: { en: 'English', tr: 'Turkish' } };
const campaign = (extra: Body = {}): Body => ({ cadence: 'weekly', interval_days: 7, monthly_budget_usd: '25', reserved_this_month_usd: '0.4',
  stop_reason: null, enabled: true, enabled_by: 'another_member', enabled_at: '2026-11-10T09:00:00+00:00', created_by: 'another_member',
  updated_at: '2026-11-10T09:00:00+00:00', ...extra });
const keyword = (id: number, extra: Body = {}): Body => ({ keyword_id: id, keyword: `running shoes ${id}`, location_code: 2840, language_code: 'en',
  device: 'mobile', tags: ['Brand'], target_url: 'https://site.example/shoes', market_supported: true, created_by: 'you',
  created_at: '2026-11-09T09:00:00+00:00', ...extra });
const settingsBody = (extra: Body = {}): Body => ({ project_id: 9, campaign: campaign(), keywords: [keyword(1), keyword(2, { tags: [], target_url: null, market_supported: false })],
  provider_available: true, markets, limits, ...extra });
const unavailable = (): Body => settingsBody({ provider_available: false, markets: null,
  keywords: [keyword(1, { market_supported: null })] });
const previewBody = (extra: Body = {}): Body => ({ project_id: 9, provider_available: true, estimate_source: 'provider_estimate', cadence: 'weekly',
  interval_days: 7, cadence_proposed: false, monthly_budget_usd: '25', budget_proposed: false, campaign_enabled: true, keywords_total: 2,
  supported_keywords: 1, excluded_unsupported_keywords: 1, estimated_cost_per_request_usd: '0.002', periods_per_month: 5, requests_per_month: 5,
  estimated_monthly_cost_usd: '0.01', requests_per_month_within_cap: 12500, budget_month: '2026-11', reserved_this_month_usd: '0.4',
  remaining_this_month_usd: '24.6', requests_remaining_this_month: 12300,
  formula: { requests_per_month: 'x', estimated_monthly_cost_usd: 'y' },
  platform_ceiling: { requests_per_tick: 1, tick_seconds: 60, requests_per_day: 1440, shared_by_all_projects: true },
  notes: ['estimate_not_maximum', 'monthly_cap_is_hard_limit', 'unsupported_markets_never_requested', 'platform_ceiling_shared'], ...extra });
const unavailablePreview = (): Body => previewBody({ provider_available: false, supported_keywords: null, excluded_unsupported_keywords: null,
  estimated_cost_per_request_usd: null, requests_per_month: null, estimated_monthly_cost_usd: null, requests_per_month_within_cap: null,
  requests_remaining_this_month: null });

// Built key by key from `rank_metrics.compute` (+ `competitor_origins` and `filters` from `project_metrics`).
const metricRow = (id: number, extra: Body = {}): Body => ({ keyword_id: id, keyword: `running shoes ${id}`, location_code: 2840, language_code: 'en',
  device: 'mobile', tags: ['Brand'], period_start: '2026-11-09', observed_at: '2026-11-10T08:00:00+00:00', position: 3, in_top_10: true,
  landing_url: 'https://site.example/shoes/', own_url_count: 2, multiple_own_urls: true, target_url: 'https://site.example/shoes', target_mismatch: true,
  previous_period_start: '2026-11-02', previous_position: 5, position_change: 2, movement: 'improved', diff_state: 'improved',
  search_volume_estimate: { search_volume: 1200, job_id: 4, collected_at: '2026-11-01T10:00:00+00:00', volume_updated_at: null, estimate_source: 'provider_estimate' },
  gsc_position: { position: '4.25', impressions: 300, clicks: 12, days_with_query: 20, reason: null },
  serp: { results: [
    { rank_group: 1, rank_absolute: 1, url: 'https://www.rival.example/shoes', domain: 'www.rival.example', own: false, configured_competitor: true },
    { rank_group: 3, rank_absolute: 4, url: 'https://site.example/shoes/', domain: 'site.example', own: true, configured_competitor: false },
    { rank_group: 4, rank_absolute: 5, url: null, domain: 'long.example', own: false, configured_competitor: false }],
    features: ['knowledge_graph', 'people_also_ask'], features_truncated: false,
    ai_overview: { state: 'present_loaded', cited: true, cited_hosts: ['site.example'] } }, ...extra });
const lostRow = (): Body => metricRow(2, { tags: [], period_start: '2026-11-16', position: null, in_top_10: false, landing_url: null, own_url_count: 0,
  multiple_own_urls: null, target_url: null, target_mismatch: null, previous_period_start: '2026-11-09', previous_position: 8, position_change: null,
  movement: 'lost', diff_state: 'left', search_volume_estimate: null,
  gsc_position: { position: null, impressions: null, clicks: null, days_with_query: null, reason: 'not_in_stored_top_rows' },
  serp: { results: [{ rank_group: 1, rank_absolute: 1, url: 'https://rival.example/', domain: 'rival.example', own: false, configured_competitor: true }],
    features: [], features_truncated: false, ai_overview: { state: 'absent', cited: null, cited_hosts: [] } } });
const noCtr = (method: string, extra: Body = {}): Body => ({ method, reason: 'ctr_table_missing', ...extra });
const gscScope = (extra: Body = {}): Body => ({ method: 'gsc-query-position-v1', reason: null, source: 'api_sync', connection_id: 3,
  property: 'https://site.example/', start: '2026-10-15', end: '2026-11-11', timezone: 'America/Los_Angeles', window_days: 28, days_with_report: 20,
  search_type: 'web', segmentation: 'property_wide', country: null, device: null, coverage: 'top_rows_only', other_properties_with_query_evidence: 0,
  keywords_with_position: 1, keywords_without_position: 1, ...extra });
const METRIC_NOTE_CODES = ['position_is_sampled_rank_group', 'not_in_top_10_not_imputed', 'buckets_beyond_collected_depth_not_collected',
  'movement_gaps_not_filled', 'visibility_is_ctr_model_estimate_not_clicks', 'visibility_beyond_collected_depth_adds_zero',
  'share_of_voice_volume_is_provider_estimate', 'share_of_voice_keywords_without_volume_excluded', 'share_of_voice_volume_has_no_device',
  'share_of_voice_among_configured_competitors_only', 'share_of_voice_beyond_collected_depth_adds_zero', 'gsc_position_is_impression_weighted_average',
  'gsc_position_is_property_wide_not_keyword_market', 'gsc_position_top_rows_only_absent_is_unknown', 'gsc_position_never_blended_with_sampled_rank'];
const metricsBody = (summary: Body = {}, extra: Body = {}): Body => ({ project_id: 9, method_version: 'rank-metrics-v1',
  summary: { keywords_total: 2, keywords_observed: 2, keywords_not_yet_observed: 0, latest_observed_at: '2026-11-16T08:00:00+00:00',
    average_position: { value: '3.00', keywords_in_top_10: 1, keywords_not_in_top_10: 1 }, collected_depth: 10,
    buckets: { '1-3': 1, '4-10': 0, '11-20': null, '21-50': null, '51-100': null },
    movement: { new: 0, lost: 1, improved: 1, declined: 0, unchanged: 0, not_in_top_10: 0, no_baseline: 0 },
    cannibalization: { keywords_in_top_10: 1, multiple_own_urls: 1, health_pct: '0.0', keywords_with_target_url: 1, target_mismatch: 1 },
    visibility: noCtr('ctr-visibility-v1', { value_pct: null, keywords_observed: 2, keywords_in_top_10: 1, keywords_not_in_top_10: 1 }),
    share_of_voice: noCtr('ctr-share-of-voice-v1', { domains: [], competitors: 0, keywords_observed: 2, keywords_with_volume: 1, keywords_without_volume: 1,
      volume_source: 'provider_estimate', competitor_origins: { configured: 0, unavailable: 0, excluded_as_own: 0 } }),
    search_console: gscScope(), ...summary },
  keywords: [metricRow(1), lostRow()], ctr_table: null,
  formula: { average_position: 'mean(position) over keywords observed in the returned top 10', position_change: 'previous_position − position',
    movement: 'm', cannibalization_health_pct: 'c', visibility_pct: 'v', share_of_voice_pct: 's', gsc_position: 'g' },
  notes: METRIC_NOTE_CODES, filters: { tag: null, device: null }, configured_competitors: [], ...extra });

// Built key by key from `rank_metrics.project_gsc_candidates`.
const candidate = (index: number, extra: Body = {}): Body => ({ keyword: `query ${index}`, position: '4.50', impressions: 900 - index,
  clicks: 30, days_with_query: 12, ...extra });
const candidatesBody = (extra: Body = {}): Body => ({ project_id: 9, method: 'gsc-keyword-candidates-v1', search_console: gscScope({ method: 'gsc-query-position-v1' }),
  market: { location_code: 2840, language_code: 'en', device: 'mobile' }, candidates: [candidate(0), candidate(1, { clicks: null, days_with_query: null }), candidate(2)],
  candidates_total: 3, truncated: false, excluded_already_tracked: 4, excluded_invalid: 1, remaining_capacity: 2, max_keywords: 500, max_candidates: 500, ...extra });

// Built key by key from `rank_alert_source.recent_alerts` (+ `project_id` from the view).
const lostAlert = (extra: Body = {}): Body => ({ observation_id: 41, keyword_id: 2, kind: 'lost', period_start: '2026-11-16',
  recorded_at: '2026-11-16T08:00:00+00:00', position: null, previous_observation_id: 31, previous_period_start: '2026-11-09',
  previous_position: 8, target_position: null, landing_variant_of_target: null, keyword: 'running shoes 2', location_code: 2840,
  language_code: 'en', device: 'mobile', landing_url: null, target_url: null, ...extra });
const outrankedAlert = (extra: Body = {}): Body => ({ observation_id: 40, keyword_id: 1, kind: 'outranked', period_start: '2026-11-09',
  recorded_at: '2026-11-10T08:00:00+00:00', position: 3, previous_observation_id: null, previous_period_start: null, previous_position: null,
  target_position: null, landing_variant_of_target: true, keyword: 'running shoes 1', location_code: 2840, language_code: 'en', device: 'mobile',
  landing_url: 'https://site.example/shoes/', target_url: 'https://site.example/shoes', ...extra });
const alertsBody = (extra: Body = {}): Body => ({ project_id: 9, method_version: 'rank-alerts-recent-v1', source_method: 'optional-daily-rank-alert-source-v1',
  window_days: 30, window_start: '2026-10-17T12:00:00+00:00', window_end: '2026-11-16T12:00:00+00:00', counts: { lost: 1, outranked: 1 },
  alerts: [lostAlert(), outrankedAlert()], alerts_total: 2, has_more: false, candidates_truncated: false, max_alerts: 50, max_candidates: 500, ...extra });

// Built key by key from `rank_history.keyword_history` (+ `project_id` from the view). Draft PR 71 was opened after the
// period of sample 54 began but before it was observed, so it must sit before that sample.
const point = (id: number, period: string, position: number | null, extra: Body = {}): Body => ({ observation_id: id, period_start: period,
  observed_at: `${period.slice(0, 8)}${String(Number(period.slice(8)) + 1).padStart(2, '0')}T08:00:00+00:00`, in_top_10: position !== null,
  position, landing_url: position === null ? null : 'https://site.example/shoes/', gap_before: false, ...extra });
const historyBody = (extra: Body = {}): Body => ({ project_id: 9, method: 'rank-history-v1',
  keyword: { keyword_id: 1, keyword: 'running shoes 1', location_code: 2840, language_code: 'en', device: 'mobile', target_url: 'https://site.example/shoes' },
  schedule: { cadence: 'weekly', interval_days: 7, source: 'campaign', enabled: true }, current_period_start: '2026-11-16',
  points: [point(51, '2026-10-12', 6), point(52, '2026-10-19', 4), point(53, '2026-11-02', null, { gap_before: true }), point(54, '2026-11-09', 3)],
  truncated: false, max_points: 120, trailing_gap: false,
  events: [{ kind: 'repository_draft_pr_opened', job_id: 71, created_at: '2026-11-09T12:00:00+00:00' },
    { kind: 'repository_draft_pr_opened', job_id: 70, created_at: '2026-10-14T09:00:00+00:00' }],
  events_truncated: false, max_events: 20, event_sources: { repository_draft_pr: 'stored', merge: 'not_stored', deploy: 'not_stored' },
  rules: { point: 'one point per sampled period', gap_before: 'g', trailing_gap: 't' }, notes: Object.keys(HISTORY_NOTES), ...extra });

// Built key by key from `serp_volatility.compute` (+ `project_id` and `filters` from the view). Keyword 1's newest pair
// has an empty top 10, so its latest distance comes from the pair before it.
const volPair = (from: string, to: string, distance: string | null, edits: number | null, entered: number | null, left: number | null): Body => ({
  from_period: from, to_period: to, days_apart: 7, distance, edits, results_compared: edits === null ? null : 10, entered, left,
  reason: distance === null ? 'empty_top_10' : null });
const volatilityRow = (id: number, extra: Body = {}): Body => ({ keyword_id: id, keyword: `running shoes ${id}`, location_code: 2840,
  language_code: 'en', device: 'mobile', tags: ['Brand'], periods_sampled: 4,
  pairs: [volPair('2026-11-02', '2026-11-09', '0.200', 2, 0, 0), volPair('2026-11-09', '2026-11-16', '0.100', 1, 1, 1),
    volPair('2026-11-16', '2026-11-23', null, null, null, null)],
  pairs_with_distance: 2, mean_distance: '0.150', latest_distance: '0.100', mean_days_apart: '7.0', reason: null, ...extra });
const unpairedRow = (): Body => volatilityRow(2, { tags: [], periods_sampled: 1, pairs: [], pairs_with_distance: 0, mean_distance: null,
  latest_distance: null, mean_days_apart: null, reason: 'needs_two_sampled_periods' });
const volatilityBody = (summary: Body = {}, extra: Body = {}): Body => ({ project_id: 9, method_version: 'serp-volatility-v1',
  summary: { keywords_total: 2, keywords_with_distance: 1, keywords_without_distance: 1, mean_distance: '0.150', reason: null,
    max_pairs_per_keyword: 14, collected_depth: 10, ...summary },
  keywords: [volatilityRow(1), unpairedRow()],
  formula: { top_10: 'result URLs of one sample ordered by rank_group', distance: 'Levenshtein edit distance ÷ the longer list’s length',
    keyword_mean: 'k', project_mean: 'p' },
  notes: Object.keys(VOLATILITY_NOTES), filters: { tag: null, device: null }, ...extra });

type Options = { query?: Record<string, string | string[]>; role?: string; language?: 'en' | 'tr'; settings?: Body; preview?: Body; metrics?: Body; candidates?: Body; alerts?: Body; history?: Body; volatility?: Body };
async function setup(options: Options = {}) {
  const api = {
    productLanguage: vi.fn(async () => options.language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Body }
      : { status: 401, body: {} as Body }),
    organizations: vi.fn(async () => ({ status: 200, body: { organizations: [{ id: 7, name: 'Agency', role: options.role ?? 'viewer', is_suspended: false }] } as Body })),
    // A fresh object per read, as a real reload parses new JSON.
    projectRankTracking: vi.fn(async () => ({ status: 200, body: structuredClone(options.settings ?? settingsBody()) })),
    projectRankTrackingCostPreview: vi.fn(async (_o: number, _p: number, cadence?: string, budget?: string) => ({ status: 200,
      body: { ...(options.preview ?? previewBody()), ...(cadence ? { cadence, cadence_proposed: true } : {}),
        ...(budget ? { monthly_budget_usd: budget, budget_proposed: true } : {}) } as Body })),
    // The filters are echoed as the API does.
    projectRankTrackingMetrics: vi.fn(async (_o: number, _p: number, tag?: string, device?: string) => ({ status: 200,
      body: { ...structuredClone(options.metrics ?? metricsBody()), filters: { tag: tag ?? null, device: device ?? null } } as Body })),
    projectRankTrackingVolatility: vi.fn(async (_o: number, _p: number, tag?: string, device?: string) => ({ status: 200,
      body: { ...structuredClone(options.volatility ?? volatilityBody()), filters: { tag: tag ?? null, device: device ?? null } } as Body })),
    // C27.1b: the title section reads stored data; the page spec only needs it to answer (the section has its own spec).
    projectRankTrackingTitleRewrites: vi.fn(async () => ({ status: 200, body: { project_id: 9, method: 'serp-title-compare-v1',
      keywords_sampled: 0, counts: { same: 0, truncated: 0, extended: 0, shortened: 0, rewritten: 0, not_comparable: 0 },
      rewrite_count: 0, rows: [], rows_truncated: false } as Body })),
    projectRankTrackingAlerts: vi.fn(async () => ({ status: 200, body: structuredClone(options.alerts ?? alertsBody()) })),
    // C22.1: the forecast card reads only for owners and admins.
    projectUsageForecast: vi.fn(async () => ({ status: 200, body: { project_id: 9, forecast: { method: 'usage-forecast-v1',
      as_of: '2026-11-20T12:00:00+00:00', lookback_days: 14, windows: [{ scope: 'commercial', available: false, reason: 'trial_unavailable' }],
      by_provider: [], rules: [] } } as Body })),
    // The history child reads only after a pick; the keyword is echoed as the API does.
    projectRankTrackingHistory: vi.fn(async (_o: number, _p: number, keywordId: number) => {
      const body = structuredClone(options.history ?? historyBody());
      return { status: 200, body: { ...body, keyword: { ...(body['keyword'] as Body), keyword_id: keywordId } } as Body };
    }),
    saveProjectRankTrackingCampaign: vi.fn(async () => ({ status: 200, body: { project_id: 9, campaign: campaign() } as Body })),
    addProjectTrackedKeyword: vi.fn(async () => ({ status: 201, body: { project_id: 9, keyword: keyword(3) } as Body })),
    updateProjectTrackedKeyword: vi.fn(async () => ({ status: 200, body: { project_id: 9, keyword: keyword(1) } as Body })),
    deleteProjectTrackedKeyword: vi.fn(async (_o: number, _p: number, id: number) => ({ status: 200, body: { project_id: 9, deleted_keyword_id: id } as Body })),
    // The market is echoed as the API does.
    projectRankTrackingGscCandidates: vi.fn(async (_o: number, _p: number, location: number, language: string, device: string) => ({ status: 200,
      body: { ...structuredClone(options.candidates ?? candidatesBody()), market: { location_code: location, language_code: language, device } } as Body })),
    bulkAddProjectTrackedKeywords: vi.fn(async (_o: number, _p: number, rows: Body[]) => ({ status: 200,
      body: { project_id: 9, counts: {}, results: rows.map((_row, index) => ({ index, status: 'added', reason: null, keyword: keyword(10 + index) })) } as Body })),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable(),
      snapshot: { queryParamMap: convertToParamMap(options.query ?? {}) } } }] });
  // C23.1d: the page writes its view into the address; the spy keeps the test router still.
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ProjectRankTracking);
  fixture.detectChanges();
  await vi.waitFor(() => expect(api.projectRankTracking).toHaveBeenCalled());
  await settle(fixture);
  return { api, fixture, navigate, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 5; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const cells = (row: Element) => Array.from(row.children).map(text).join(' ');
function enter(fixture: { detectChanges(): void }, node: Element | null, value: string, event = 'input') {
  const field = node as HTMLInputElement | HTMLSelectElement;
  field.value = value; field.dispatchEvent(new Event(event)); fixture.detectChanges();
}
function tick(fixture: { detectChanges(): void }, node: Element | null) { (node as HTMLInputElement).click(); fixture.detectChanges(); }
const importer = (fixture: ComponentFixture<unknown>) =>
  fixture.debugElement.query(By.directive(RankTrackingImport)).componentInstance as RankTrackingImport;
const submit = (form: Element | null) =>(form as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
const button = (root: HTMLElement, label: string) => Array.from(root.querySelectorAll('button')).find((node) => text(node) === label) as HTMLButtonElement;

describe('ProjectRankTracking (C03.6a setup)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the schedule, estimate and keywords to a viewer without any manager control', async () => {
    const { root, api } = await setup();
    expect(api.projectRankTracking).toHaveBeenCalledWith(7, 9);
    expect(api.projectRankTrackingCostPreview).toHaveBeenCalledWith(7, 9, undefined, undefined);
    expect(text(root.querySelector('h1'))).toBe('Rank tracking');
    // C24.1c: this page's dated method banner (the device split), and only that one.
    expect(Array.from(root.querySelectorAll('aside.method-notice')).map(text)).toEqual([expect.stringContaining('since Nov 16, 2026')]);
    expect(text(root.querySelector('aside.method-notice'))).toContain('Desktop and mobile are tracked as separate series');
    expect(text(root.querySelector('.rtc-state'))).toContain('On');
    expect(text(root.querySelector('.rtc-state'))).toContain('Weekly · cap USD 25 per month');
    expect(text(root)).toContain('switched on by another member');
    expect(text(root.querySelector('.metric-grid'))).toContain('USD 0.01');
    expect(text(root)).toContain('1 keyword is in a market the platform has not reviewed');
    expect(text(root.querySelector('.rtk-list'))).toContain('running shoes 1');
    expect(text(root.querySelector('.rtk-list'))).toContain('United States (2840) · English (en) · Mobile');
    expect(text(root.querySelector('.rtk-list'))).toContain('Market not reviewed');
    expect(root.querySelectorAll('form').length).toBe(0);
    expect(root.querySelectorAll('.rtk-list button').length).toBe(0);
  });

  it('shows the organization-wide usage forecast to owners and admins only (C22.1)', async () => {
    const viewer = await setup();
    expect(viewer.api.projectUsageForecast).not.toHaveBeenCalled();
    expect(viewer.root.querySelector('app-usage-forecast')).toBeNull();
    TestBed.resetTestingModule();
    const owner = await setup({ role: 'owner' });
    expect(owner.api.projectUsageForecast).toHaveBeenCalledWith(7, 9);
    expect(text(owner.root.querySelector('app-usage-forecast h2'))).toBe('Usage allowance forecast');
    expect(text(owner.root.querySelector('app-usage-forecast .metric-tile'))).toContain('No active trial or verified subscription');
  });

  it('never enables sampling without the acknowledgement and sends it only when ticked', async () => {
    const { root, fixture, api } = await setup({ role: 'owner', settings: settingsBody({ campaign: null }) });
    expect(text(root)).toContain('No schedule is saved yet');
    const form = root.querySelector('.rtc-form')!;
    enter(fixture, form.querySelector('#rtc-budget'), '12.50');
    tick(fixture, form.querySelector('.check-row input'));
    submit(form); await settle(fixture);
    expect(api.saveProjectRankTrackingCampaign).not.toHaveBeenCalled();
    expect(text(root.querySelector('.rtc-form [role="alert"]'))).toContain('Tick the paid request acknowledgement');
    tick(fixture, form.querySelector('.rtc-ack input'));
    submit(form); await settle(fixture);
    expect(api.saveProjectRankTrackingCampaign).toHaveBeenCalledWith(7, 9, 'weekly', '12.50', true, true);
    expect(api.projectRankTracking).toHaveBeenCalledTimes(2);
    // After a reload the acknowledgement is unticked again.
    expect((root.querySelector('.rtc-ack input') as HTMLInputElement).checked).toBe(false);

    api.saveProjectRankTrackingCampaign.mockResolvedValueOnce({ status: 400, body: { message: 'x' } as Body });
    tick(fixture, root.querySelector('.rtc-ack input'));
    submit(root.querySelector('.rtc-form')); await settle(fixture);
    expect(text(root.querySelector('.rtc-form [role="alert"]'))).toContain('verified email address');
    api.saveProjectRankTrackingCampaign.mockResolvedValueOnce({ status: 403, body: {} as Body });
    submit(root.querySelector('.rtc-form')); await settle(fixture);
    expect(text(root.querySelector('.rtc-form [role="alert"]'))).toContain('Only owners and admins');
  });

  it('saves a switched-off schedule without the acknowledgement and previews draft values', async () => {
    const { root, fixture, api } = await setup({ role: 'admin', settings: settingsBody({ campaign: campaign({ enabled: false }) }) });
    const form = root.querySelector('.rtc-form')!;
    enter(fixture, form.querySelector('#rtc-cadence'), 'daily', 'change'); await settle(fixture);
    // Only values that differ from the stored schedule are proposed.
    expect(api.projectRankTrackingCostPreview).toHaveBeenLastCalledWith(7, 9, 'daily', undefined);
    expect(text(root)).toContain('Showing the values in the form; they are not saved yet.');
    enter(fixture, form.querySelector('#rtc-cadence'), 'weekly', 'change'); await settle(fixture);
    expect(api.projectRankTrackingCostPreview).toHaveBeenLastCalledWith(7, 9, undefined, undefined);
    expect(text(root)).not.toContain('Showing the values in the form');
    enter(fixture, form.querySelector('#rtc-cadence'), 'daily', 'change'); await settle(fixture);
    enter(fixture, form.querySelector('#rtc-budget'), '0'); enter(fixture, form.querySelector('#rtc-budget'), '0', 'change'); await settle(fixture);
    expect(api.projectRankTrackingCostPreview).toHaveBeenLastCalledWith(7, 9, 'daily', undefined);
    expect(form.querySelector('#rtc-budget')!.getAttribute('aria-invalid')).toBe('true');
    submit(form); await settle(fixture);
    expect(api.saveProjectRankTrackingCampaign).not.toHaveBeenCalled();
    enter(fixture, form.querySelector('#rtc-budget'), '40');
    submit(form); await settle(fixture);
    expect(api.saveProjectRankTrackingCampaign).toHaveBeenCalledWith(7, 9, 'daily', '40', false, false);
  });

  it('keeps an unsaved schedule draft and its estimate when a keyword change reloads the page', async () => {
    const { root, fixture, api } = await setup({ role: 'owner', settings: settingsBody({ campaign: campaign({ enabled: false }) }) });
    const budget = () => root.querySelector('#rtc-budget') as HTMLInputElement;
    enter(fixture, budget(), '60'); enter(fixture, budget(), '60', 'change'); await settle(fixture);
    expect(api.projectRankTrackingCostPreview).toHaveBeenLastCalledWith(7, 9, undefined, '60');
    const add = root.querySelector('form[aria-labelledby="rtk-add-title"]')!;
    enter(fixture, add.querySelector('#rtk-keyword'), 'boots');
    enter(fixture, add.querySelector('#rtk-location'), '2840', 'change');
    enter(fixture, add.querySelector('#rtk-language'), 'en', 'change');
    submit(add); await settle(fixture);
    expect(api.projectRankTracking).toHaveBeenCalledTimes(2);
    expect(budget().value).toBe('60');
    expect(api.projectRankTrackingCostPreview).toHaveBeenLastCalledWith(7, 9, undefined, '60');
  });

  it('words a missing cap without calling it unavailable', async () => {
    const { root } = await setup({ role: 'owner', settings: settingsBody({ campaign: null }), preview: previewBody({ monthly_budget_usd: null,
      requests_per_month_within_cap: null, remaining_this_month_usd: null, requests_remaining_this_month: null, reserved_this_month_usd: '0' }) });
    const tiles = text(root.querySelector('.metric-grid'));
    expect(tiles).toContain('A cap is required before sampling can be switched on.');
    expect(tiles).toContain('No cap set');
    expect(tiles).not.toContain('Unavailable');
  });

  it('words paused and switched-off states, with a fallback for an unknown reason', async () => {
    const paused = await setup({ settings: settingsBody({ campaign: campaign({ stop_reason: 'budget_cap_reached' }) }) });
    expect(text(paused.root.querySelector('.rtc-state'))).toContain('Paused');
    expect(text(paused.root)).toContain('The monthly budget cap is reached.');
    TestBed.resetTestingModule();
    const off = await setup({ settings: settingsBody({ campaign: campaign({ enabled: false, stop_reason: 'some_new_code' }) }) });
    expect(text(off.root.querySelector('.rtc-state'))).toContain('Switched off');
    expect(text(off.root)).toContain('Sampling stopped for a reason this page does not describe yet. (some_new_code)');
  });

  it('shows "Unavailable", never 0, and code inputs while collection is unavailable', async () => {
    const { root, fixture, api } = await setup({ role: 'owner', settings: unavailable(), preview: unavailablePreview() });
    expect(text(root)).toContain('Search result collection is not available on this platform right now');
    const tiles = text(root.querySelector('.metric-grid'));
    expect(tiles).toContain('Unavailable');
    expect(tiles).not.toMatch(/Requests per month 0/);
    expect(text(root.querySelector('.rtk-list'))).toContain('Market not checked');
    const form = root.querySelector('.rtk-form')!;
    expect(form.querySelector('input#rtk-location')).not.toBeNull();
    enter(fixture, form.querySelector('#rtk-keyword'), '  trail   shoes ');
    enter(fixture, form.querySelector('#rtk-location'), '2792');
    enter(fixture, form.querySelector('#rtk-language'), 'tr');
    enter(fixture, form.querySelector('#rtk-tags'), 'Brand, , Sale');
    submit(form); await settle(fixture);
    expect(api.addProjectTrackedKeyword).toHaveBeenCalledWith(7, 9, { keyword: 'trail shoes', location_code: 2792, language_code: 'tr',
      device: 'desktop', tags: ['Brand', 'Sale'], target_url: null });
  });

  it('adds with a reviewed market, handles 409 and 400, and edits or deletes with confirmation', async () => {
    const { root, fixture, api } = await setup({ role: 'owner' });
    let form = root.querySelector('form[aria-labelledby="rtk-add-title"]')!;
    submit(form); await settle(fixture);
    expect(api.addProjectTrackedKeyword).not.toHaveBeenCalled();
    enter(fixture, form.querySelector('#rtk-keyword'), 'site:example.com');
    submit(form); await settle(fixture);
    expect(text(form.querySelector('[role="alert"]'))).toContain('without “:”');
    enter(fixture, form.querySelector('#rtk-keyword'), 'boots');
    enter(fixture, form.querySelector('#rtk-location'), '2840', 'change');
    enter(fixture, form.querySelector('#rtk-language'), 'en', 'change');
    enter(fixture, form.querySelector('#rtk-url'), 'https://site.example/boots');
    api.addProjectTrackedKeyword.mockResolvedValueOnce({ status: 409, body: {} as Body });
    submit(form); await settle(fixture);
    expect(text(form.querySelector('[role="alert"]'))).toContain('already tracked');
    api.addProjectTrackedKeyword.mockResolvedValueOnce({ status: 400, body: {} as Body });
    submit(form); await settle(fixture);
    expect(text(form.querySelector('[role="alert"]'))).toContain('without a query string');
    submit(form); await settle(fixture);
    expect(api.addProjectTrackedKeyword).toHaveBeenLastCalledWith(7, 9, { keyword: 'boots', location_code: 2840, language_code: 'en',
      device: 'desktop', tags: [], target_url: 'https://site.example/boots' });
    expect(text(root)).toContain('Keyword added.');

    button(root, 'Edit tags and target page').click(); fixture.detectChanges();
    form = root.querySelector('.rtk-list form')!;
    expect((form.querySelector('#rtk-edit-tags-1') as HTMLInputElement).value).toBe('Brand');
    enter(fixture, form.querySelector('#rtk-edit-tags-1'), 'Brand, Sale');
    enter(fixture, form.querySelector('#rtk-edit-url-1'), '  ');
    submit(form); await settle(fixture);
    expect(api.updateProjectTrackedKeyword).toHaveBeenCalledWith(7, 9, 1, { tags: ['Brand', 'Sale'], target_url: null });

    button(root, 'Stop tracking').click(); fixture.detectChanges();
    expect(api.deleteProjectTrackedKeyword).not.toHaveBeenCalled();
    expect(text(root.querySelector('.rtk-confirm'))).toContain('Its stored rank history is deleted too');
    button(root, 'Cancel').click(); fixture.detectChanges();
    expect(root.querySelector('.rtk-confirm')).toBeNull();
    button(root, 'Stop tracking').click(); fixture.detectChanges();
    button(root, 'Stop tracking and delete history').click(); await settle(fixture);
    expect(api.deleteProjectTrackedKeyword).toHaveBeenCalledWith(7, 9, 1);
    expect(text(root)).toContain('Its rank history was deleted.');
  });

  it('offers the untracked keywords of a cluster hand-off to managers and only fills the form, never adding by itself', async () => {
    // Keyword 1 ("running shoes 1", 2840/en/mobile) is already tracked for that market, so only the other two are offered.
    const query = { keyword: ['running shoes 1', 'Trail socks', 'trail SOCKS', 'site:evil.example', 'boots'], location_code: '2840', language_code: 'en', device: 'mobile' };
    const { root, fixture, api, component } = await setup({ role: 'owner', query });
    expect(component.suggestion()?.keywords).toEqual(['running shoes 1', 'Trail socks', 'boots']);
    const panel = root.querySelector('.rtk-suggest') as HTMLElement;
    expect(text(panel.querySelector('h3'))).toBe('Suggested from a keyword cluster');
    expect(Array.from(panel.querySelectorAll('li')).map((item) => text(item.querySelector('span')))).toEqual(['Trail socks', 'boots']);
    expect(text(panel)).toContain('location 2840 · en · Mobile');
    expect(text(panel)).toContain('nothing is added until you submit it');
    tick(fixture, Array.from(panel.querySelectorAll('button'))[1]); await settle(fixture);
    expect(api.addProjectTrackedKeyword).not.toHaveBeenCalled();
    expect((root.querySelector('#rtk-keyword') as HTMLInputElement).value).toBe('boots');
    expect((root.querySelector('#rtk-location') as HTMLSelectElement).value).toBe('2840');
    expect((root.querySelector('#rtk-language') as HTMLSelectElement).value).toBe('en');
    expect((root.querySelector('#rtk-device') as HTMLSelectElement).value).toBe('mobile');
    submit(root.querySelector('form[aria-labelledby="rtk-add-title"]')); await settle(fixture);
    expect(api.addProjectTrackedKeyword).toHaveBeenCalledOnce();
    expect(api.addProjectTrackedKeyword).toHaveBeenCalledWith(7, 9, { keyword: 'boots', location_code: 2840, language_code: 'en',
      device: 'mobile', tags: [], target_url: null });
  });

  it('ignores a malformed hand-off and shows no suggestion to a viewer', async () => {
    const malformed: Record<string, string | string[]>[] = [{ keyword: ['boots'], location_code: '0', language_code: 'en', device: 'mobile' },
      { keyword: ['boots'], location_code: '2840', language_code: 'not a language', device: 'mobile' },
      { keyword: ['boots'], location_code: '2840', language_code: 'en', device: 'tablet' },
      { keyword: ['a:b', ' '], location_code: '2840', language_code: 'en', device: 'mobile' },
      { location_code: '2840', language_code: 'en', device: 'mobile' }];
    for (const query of malformed) {
      TestBed.resetTestingModule();
      const { root, component } = await setup({ role: 'owner', query });
      expect(component.suggestion(), JSON.stringify(query)).toBeNull();
      expect(root.querySelector('.rtk-suggest')).toBeNull();
    }
    TestBed.resetTestingModule();
    const { root } = await setup({ role: 'viewer', query: { keyword: ['boots'], location_code: '2840', language_code: 'en', device: 'mobile' } });
    expect(root.querySelector('.rtk-suggest')).toBeNull();
    expect(root.querySelector('form[aria-labelledby="rtk-add-title"]')).toBeNull();
  });

  it('words the cluster hand-off in Turkish', async () => {
    const { root } = await setup({ role: 'owner', language: 'tr',
      query: { keyword: ['boots'], location_code: '2840', language_code: 'en', device: 'mobile' } });
    const panel = root.querySelector('.rtk-suggest') as HTMLElement;
    expect(text(panel.querySelector('h3'))).toBe('Bir anahtar kelime kümesinden öneriler');
    expect(text(panel)).toContain('Formu doldur');
    expect(text(panel)).toContain('siz göndermeden hiçbir şey eklenmez');
    for (const item of ['Suggested from a keyword cluster', 'These keywords are not tracked yet for', 'Fill the form', 'Fill the form with',
      'Choosing one only fills the form below; nothing is added until you submit it.']) expect(Object.hasOwn(keywordsTurkish, item), item).toBe(true);
  });

  it('rejects a foreign project, malformed rows and markets that contradict availability', async () => {
    expect(readSettings(settingsBody(), 9)).not.toBeNull();
    expect(readSettings(unavailable(), 9)).not.toBeNull();
    for (const body of [settingsBody({ project_id: 10 }), settingsBody({ markets: null }), { ...unavailable(), markets },
      settingsBody({ keywords: [keyword(1), keyword(1)] }), settingsBody({ keywords: [keyword(1, { location_code: '2840' })] }),
      settingsBody({ campaign: campaign({ enabled_by: 'someone@example.com' }) }), settingsBody({ limits: { ...limits, cadences: [] } })]) {
      expect(readSettings(body, 9)).toBeNull();
    }
    TestBed.resetTestingModule();
    const { root } = await setup({ settings: settingsBody({ project_id: 10 }) });
    expect(text(root.querySelector('[role="alert"]'))).toBe('Rank tracking is unavailable for this project.');
    expect(root.querySelector('app-rank-tracking-keywords')).toBeNull();
  });

  it('has Turkish for every interface string', async () => {
    const seen = new Map<object, Set<string>>();
    for (const [type, table] of [[ProjectRankTracking, rankTrackingTurkish], [RankTrackingCampaign, campaignTurkish],
      [RankTrackingKeywords, keywordsTurkish], [RankTrackingMetrics, metricsTurkish], [RankTrackingSerp, serpTurkish],
      [RankTrackingImport, importTurkish], [RankTrackingAlerts, alertsTurkish], [RankTrackingHistory, historyTurkish],
      [RankTrackingVolatility, volatilityTurkish], [UsageForecast, usageForecastTurkish]] as const) {
      const strings = new Set<string>(); seen.set(table, strings);
      const original = type.prototype.t;
      vi.spyOn(type.prototype, 't').mockImplementation(function (this: unknown, value: string) { strings.add(value); return original.call(this, value); });
    }
    const { root, fixture } = await setup({ role: 'owner', language: 'tr',
      settings: settingsBody({ campaign: campaign({ stop_reason: 'budget_cap_reached' }) }) });
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(text(root.querySelector('h1'))).toBe('Sıralama takibi');
    tick(fixture, root.querySelector('.rtc-form .check-row input'));
    button(root, 'Etiketleri ve hedef sayfayı düzenle').click(); fixture.detectChanges();
    // The import: Search Console candidates for a market, a selection and a result, then the file preview.
    enter(fixture, root.querySelector('#rti-location'), '2840', 'change');
    enter(fixture, root.querySelector('#rti-language'), 'en', 'change');
    button(root, 'Search Console sorgularını göster').click(); await settle(fixture);
    tick(fixture, root.querySelector('.rti tbody input'));
    button(root, 'Seçilen anahtar kelimeleri ekle').click(); await settle(fixture);
    tick(fixture, root.querySelector('.rti-source input[value="csv"]'));
    importer(fixture).previewCsv('keyword;tags\nshoes;a|b\nsite:x;\n'); fixture.detectChanges();
    enter(fixture, root.querySelector('#rth-keyword'), '1', 'change'); await settle(fixture);
    TestBed.resetTestingModule();
    await setup({ role: 'viewer', language: 'tr', settings: unavailable(), preview: unavailablePreview() });
    for (const [table, strings] of seen) {
      expect([...strings].filter((value) => !Object.hasOwn(table, value))).toEqual([]);
    }
    for (const value of [...Object.values(CADENCES), ...Object.values(STOP_REASONS), ...Object.values(NOTES),
      // Messages the rendered runs above do not reach.
      'Paused', 'Switched off', 'Off', 'Not set', 'No cap set', 'A cap is required before sampling can be switched on.', 'Sampling stopped for a reason this page does not describe yet.',
      'The cost estimate is unavailable right now. Nothing is requested without a saved, switched-on schedule.',
      'Enter a monthly budget cap above 0 and at most USD 1000, for example 25 or 12.50.',
      'Tick the paid request acknowledgement to switch on scheduled sampling.',
      'Schedule saved and switched on. Samples are requested in the background under the monthly cap.',
      'Schedule saved. Scheduled sampling is off.', 'Only owners and admins can change rank tracking.',
      'The schedule was not saved. Choose a cadence and a cap up to USD 1000; switching it on also needs the paid request acknowledgement and a verified email address on your account.',
      'The schedule could not be saved. Try again.', 'Showing the values in the form; they are not saved yet.',
      'keyword is in a market the platform has not reviewed and is never requested.', 'a former member', 'you', 'Date unknown']) {
      expect(Object.hasOwn(campaignTurkish, value), value).toBe(true);
    }
    for (const value of ['Use fewer tags: the limit is shown under the field.', 'Shorten each tag to the length shown under the field.',
      'Enter a plain keyword of up to 200 characters without “:”.', 'Choose a location and a language.', 'Choose desktop or mobile.',
      'Keyword added. It is sampled in the current period once the schedule is on.', 'This keyword is already tracked for this market and device.',
      'Only owners and admins can change rank tracking.',
      'The keyword was not added. Check the keyword, market and tags, and use a target page on this project’s website without a query string. A project tracks at most 500 keywords.',
      'The keyword could not be added. Try again.', 'Keyword updated.', 'This keyword is no longer tracked. The list has been refreshed.',
      'Not saved. Check the tags and use a target page on this project’s website without a query string.',
      'The keyword could not be updated. Try again.', 'Keyword no longer tracked. Its rank history was deleted.',
      'The keyword could not be removed. Try again.', 'No keyword is tracked yet', 'Add the keywords you want to follow below.',
      'An owner or admin can add keywords.', 'This project tracks the most keywords allowed. Stop tracking one to add another.',
      'Stop tracking this keyword? Its stored rank history is deleted too; the raw search result records stay.',
      'Stop tracking and delete history', 'Cancel', 'another member', 'a former member', 'Date unknown', 'location']) {
      expect(Object.hasOwn(keywordsTurkish, value), value).toBe(true);
    }
    for (const value of ['Choose a valid organization and project.', 'Rank tracking is unavailable for this project.']) {
      expect(Object.hasOwn(rankTrackingTurkish, value), value).toBe(true);
    }
    for (const value of [...Object.values(MOVEMENTS), ...Object.values(FORMULAS), ...Object.values(REASONS), ...Object.values(METRIC_NOTES),
      // Messages the rendered runs above do not reach.
      'No keyword is tracked yet, so there is nothing to measure.', 'Loading the rank overview.', 'The rank overview is unavailable right now.',
      'No tracked keyword matches these filters.', 'None of these keywords has been sampled yet. Results appear after the first sample of a period.',
      'not sampled yet.', 'None in the top 10', 'Click-through-rate model estimate, not clicks', 'Search-volume-weighted share among this project and its configured competitors',
      'Website', 'Share', 'Keywords in the top 10', 'this project', 'Shares are rounded and may not add up to exactly 100 %.',
      'configured competitor addresses are unusable or one of our own websites and are left out.', 'From the latest Search Console import',
      'other properties also have query data; they are not mixed in.', 'Not sampled yet', 'Lands on the target page', 'none', 'location',
      'No Search Console query data (see above)', 'Click-through-rate table pending confirmation',
      'Pending confirmation: no published source address is recorded.', 'Click-through-rate table', 'as of', 'source:',
      'Unavailable for a reason this page does not describe yet.', 'Changed in a way this page does not describe yet']) {
      expect(Object.hasOwn(metricsTurkish, value), value).toBe(true);
    }
    for (const value of [...Object.values(SERP_FEATURES), ...Object.values(AI_OVERVIEW),
      // Messages the rendered runs above do not reach.
      'No keyword in this view has been sampled yet.', 'None of our URLs is in the returned top 10.', 'Our best position:', 'ours',
      'configured competitor', 'Address too long to show', 'No organic result was stored for this sample.',
      'Configured competitors not in the returned top 10:', 'Every configured competitor is in the returned top 10.',
      'No competitor websites are configured for this project.', 'Only the first 40 result types are listed.', 'No other result types in this sample.']) {
      expect(Object.hasOwn(serpTurkish, value), value).toBe(true);
    }
    for (const value of [...Object.values(STATUSES), ...Object.values(BULK_REASONS), ...Object.values(REASONS).filter((item) => item.includes('Search Console')),
      // Messages the rendered runs above do not reach.
      'Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR.',
      'Choose a location, a language and a device first.', 'Search Console queries are unavailable right now. Try again.',
      'Search Console queries are unavailable for a reason this page does not describe yet.', 'From the latest Search Console import',
      'Only the', 'queries with the most impressions are listed, of', 'No query is left to propose for this market and device.',
      'Loading Search Console queries.', 'Adding keywords.', 'unknown', 'Ignored columns:', 'No keyword', 'Repeats an earlier row of this file',
      'More cells than the header line: quote a keyword that contains the separator',
      'Too many tags or a tag that is too long', 'The target page is not a web address', 'The file is larger than 1 MB. Split it and import the parts.',
      'The file is not UTF-8 text. Save it as “CSV UTF-8” and choose it again.', 'The file has a quoted field that never closes.',
      'The first line must name a keyword column.', 'The file has no keyword rows.', 'The file has more than 500 rows. Split it and import the parts.',
      'Too many tags: the limit is shown under the field.', 'A tag is too long or has control characters.', 'Only owners and admins can change rank tracking.',
      'The import was rejected. Nothing after the rows listed as added was sent.',
      'The import stopped because the server did not answer as expected. Try again for the rows not sent.', 'Date unknown']) {
      expect(Object.hasOwn(importTurkish, value), value).toBe(true);
    }
    for (const value of [...Object.values(ALERT_KINDS),
      // Messages the rendered runs above do not reach.
      'No keyword is tracked yet, so there are no rank alerts.', 'Loading recent rank alerts.', 'Recent rank alerts are unavailable right now.',
      'at least {count}', 'Rank alert', 'Only the newest {count} samples were read, so older days in the window were not read. The counts cover those samples only.',
      'Showing the newest {shown} of {total} alerts.', 'Showing the newest {shown} of at least {total} alerts.',
      'No keyword fell out of the returned top 10 or was outranked by another of our URLs in the stored samples of the last {days} days.',
      'The keywords of these alerts are no longer tracked.', 'Desktop', 'location', 'Previous position: {position}.',
      'Target page position: {position}.', 'Compared with the period from {period}.', 'A rank change this page does not describe yet.']) {
      expect(Object.hasOwn(alertsTurkish, value), value).toBe(true);
    }
    for (const value of [...Object.values(HISTORY_NOTES), ...Object.values(EVENT_KINDS),
      // Messages the rendered runs above do not reach.
      'No keyword is tracked yet, so there is no rank history.', 'Loading the rank history.', 'This keyword is no longer tracked. The list has been refreshed.',
      'The rank history is unavailable right now.', 'No sample of this keyword is stored yet. Points appear after its first sample.',
      'No sample since the period from {period}: at least one whole period of the current schedule passed without one.',
      'Showing the newest {count} periods; older samples are not shown.',
      'Only the newest {count} markers are shown; older draft pull requests in this range are not shown.',
      'This app opened no draft pull request for this project since the oldest period shown.',
      'Gap: no sample in the latest completed period of the current schedule.', 'Rule', 'A change marker this page does not describe yet, {date}.',
      'No schedule is saved, so gaps are judged against the default schedule: one sample every {days} days.',
      'Gaps are judged against the current schedule: one sample a day.', 'Scheduled sampling is off right now.', 'location', 'Desktop',
      'No sample of the {count} shown was in the returned top 10.', 'Only one sample was in the returned top 10: position {position} (period from {period}).',
      'Moved up from position {first} (period from {firstAt}) to position {last} (period from {lastAt}). Best position {best}, worst {worst}.',
      'Moved down from position {first} (period from {firstAt}) to position {last} (period from {lastAt}). Best position {best}, worst {worst}.',
      'Position {first} in the first and the last sample in the top 10 (periods from {firstAt} and {lastAt}). Best position {best}, worst {worst}.',
      '{outside} of {total} samples were not in the returned top 10: they are samples, not gaps, and are left out of this comparison.']) {
      expect(Object.hasOwn(historyTurkish, value), value).toBe(true);
    }
    for (const value of [...Object.values(VOLATILITY_FORMULAS), ...Object.values(VOLATILITY_REASONS), ...Object.values(VOLATILITY_NOTES),
      // Messages the rendered runs above do not reach.
      'No keyword is tracked yet, so there is nothing to compare.', 'Loading search result volatility.',
      'Search result volatility is unavailable right now.', 'No tracked keyword matches these filters.', 'Not available yet',
      'Not available for a reason this page does not describe yet.', 'Desktop', 'location']) {
      expect(Object.hasOwn(volatilityTurkish, value), value).toBe(true);
    }
  });
});

describe('RankTrackingVolatility (C21.1b SERP volatility)', () => {
  afterEach(() => vi.restoreAllMocks());
  const section = (root: HTMLElement) => root.querySelector('.rtv') as HTMLElement;

  it('shows the project mean and each keyword’s distances with the sample spacing and the method', async () => {
    const { root, api } = await setup();
    expect(api.projectRankTrackingVolatility).toHaveBeenCalledWith(7, 9, undefined, undefined);
    const panel = section(root);
    expect(text(panel.querySelector('h2'))).toBe('Search result volatility');
    expect(panel.querySelectorAll('form').length).toBe(0);
    expect(Array.from(panel.querySelectorAll('.rtv-tiles .metric-value')).map(text)).toEqual(['0.150', '1 / 2']);
    expect(text(panel.querySelector('.rtv-tiles'))).toContain('Mean of 1 keyword means; each keyword counts once.');
    expect(text(panel.querySelector('.rtv-tiles'))).toContain('1 without two comparable samples yet');
    expect(text(panel.querySelector('.rtv-limits'))).toContain('at most its newest 14 pairs of consecutive samples');
    expect(text(panel.querySelector('.rtv-scope'))).toContain('not a market-wide volatility index, with no ranking or traffic guarantee');
    const rows = Array.from(panel.querySelectorAll('.rtv-table tbody tr'));
    expect(rows.length).toBe(2);
    const first = Array.from(rows[0].children).map(text);
    expect(first[0]).toContain('running shoes 1');
    expect(first[0]).toContain('United States · English · Mobile');
    expect(first[1]).toBe('0.150');
    // The latest distance and its dates come from the newest pair with a distance, not the newest pair (empty top 10).
    expect(first[2]).toContain('0.100');
    expect(first[2]).toContain('16 Nov 2026 vs 9 Nov 2026');
    expect(first[2]).toContain('Edits: 1 of 10 positions · entered: 1 · left: 1');
    expect(first[2]).not.toContain('23 Nov 2026');
    expect(first[3]).toContain('7.0 days on average');
    expect(first[3]).toContain('Latest pair: 7 days apart');
    expect(first[4]).toContain('2 of 3');
    expect(first[4]).toContain('4 sampled periods read');
    expect(cells(rows[1])).toContain('Only one sampled period so far; a distance needs two. — — 0 of 0');
    expect(panel.querySelector('.rtv-table thead th')?.getAttribute('scope')).toBe('col');
    // A descriptive number: no "per day" wording, no bands or labels, no success/warning colours.
    expect(text(panel.querySelector('.rtv-table'))).not.toMatch(/per day|stable|volatile/i);
    expect(panel.querySelectorAll('.is-success, .is-warning, .is-danger, .badge').length).toBe(0);
    const method = panel.querySelector('.rtv-method')!;
    expect(text(method.querySelector('dt'))).toBe('Top 10 of one sample');
    expect(method.querySelector('dd')?.getAttribute('lang')).toBe('en');
    expect(text(method)).toContain('Levenshtein edit distance ÷ the longer list’s length');
    expect(text(method)).toContain('not a market-wide volatility index');
    expect(text(method)).toContain('two results swapping places is 2 edits');
  });

  it('filters by tag and device, tells the empty states apart and never shows 0 for no data', async () => {
    const { root, fixture, api } = await setup();
    const panel = section(root);
    expect(Array.from(panel.querySelectorAll('#rtv-tag option')).map(text)).toEqual(['All tags', 'Brand']);
    enter(fixture, panel.querySelector('#rtv-tag'), 'Brand', 'change'); await settle(fixture);
    expect(api.projectRankTrackingVolatility).toHaveBeenLastCalledWith(7, 9, 'Brand', undefined);
    api.projectRankTrackingVolatility.mockResolvedValueOnce({ status: 200, body: volatilityBody({ keywords_total: 0, keywords_with_distance: 0,
      keywords_without_distance: 0, mean_distance: null, reason: 'no_keyword_with_two_sampled_periods' }, { keywords: [], filters: { tag: 'brand', device: 'desktop' } }) });
    enter(fixture, panel.querySelector('#rtv-device'), 'desktop', 'change'); await settle(fixture);
    expect(api.projectRankTrackingVolatility).toHaveBeenLastCalledWith(7, 9, 'Brand', 'desktop');
    expect(text(panel)).toContain('No tracked keyword matches these filters.');
    expect(panel.querySelector('.rtv-table')).toBeNull();
    // A response for other filters is rejected rather than shown as these.
    api.projectRankTrackingVolatility.mockResolvedValueOnce({ status: 200, body: volatilityBody() });
    enter(fixture, panel.querySelector('#rtv-device'), 'mobile', 'change'); await settle(fixture);
    expect(text(panel.querySelector('[role="alert"]'))).toBe('Search result volatility is unavailable right now.');

    TestBed.resetTestingModule();
    // Two sampled periods whose only pair has an empty top 10: spacing is known, distance is not.
    const emptyPair = volatilityRow(3, { periods_sampled: 2, pairs: [volPair('2026-11-16', '2026-11-23', null, null, null, null)],
      pairs_with_distance: 0, mean_distance: null, latest_distance: null, mean_days_apart: '7.0', reason: 'no_pair_with_results' });
    const single = await setup({ volatility: volatilityBody({ keywords_total: 2, keywords_with_distance: 0, keywords_without_distance: 2,
      mean_distance: null, reason: 'no_keyword_with_two_sampled_periods' }, { keywords: [unpairedRow(), emptyPair] }) });
    const tiles = text(section(single.root).querySelector('.rtv-tiles'));
    expect(tiles).toContain('Not available yet');
    expect(tiles).toContain('No keyword has two comparable samples yet.');
    expect(tiles).not.toMatch(/0\.000/);
    const emptyCells = Array.from(section(single.root).querySelectorAll('.rtv-table tbody tr')[1].children).map(text);
    expect(emptyCells.slice(1)).toEqual(['No two consecutive samples both returned results, so there is nothing to compare.', '—',
      '7.0 days on average', '0 of 1 2 sampled periods read']);

    TestBed.resetTestingModule();
    const none = await setup({ settings: settingsBody({ keywords: [] }) });
    expect(none.api.projectRankTrackingVolatility).not.toHaveBeenCalled();
    expect(text(section(none.root))).toContain('No keyword is tracked yet, so there is nothing to compare.');
  });

  it('rejects malformed volatility, keeps a real 0 and formats Turkish numbers', async () => {
    expect(readVolatility(volatilityBody(), 9, null, null)).not.toBeNull();
    expect(readVolatility({ ...volatilityBody(), filters: { tag: 'brand', device: null } }, 9, 'Brand', null)).not.toBeNull();
    expect(readVolatility(volatilityBody({}, { extra: 1, notes: ['some_new_note'] }), 9, null, null)).not.toBeNull();
    const same = volatilityRow(1, { pairs: [volPair('2026-11-02', '2026-11-09', '0.000', 0, 0, 0)], pairs_with_distance: 1,
      mean_distance: '0.000', latest_distance: '0.000' });
    expect(readVolatility(volatilityBody({ mean_distance: '0.000' }, { keywords: [same, unpairedRow()] }), 9, null, null)).not.toBeNull();
    for (const body of [volatilityBody({}, { project_id: 10 }), volatilityBody({}, { method_version: 'serp-volatility-v2' }),
      volatilityBody({ mean_distance: '0.15' }), volatilityBody({ mean_distance: '1.500' }), volatilityBody({ reason: 'x' }),
      volatilityBody({ keywords_total: 3 }), volatilityBody({}, { keywords: [volatilityRow(1), volatilityRow(1)], }),
      volatilityBody({}, { keywords: [volatilityRow(1, { pairs_with_distance: 3 }), unpairedRow()] }),
      volatilityBody({}, { keywords: [volatilityRow(1, { reason: 'no_observations' }), unpairedRow()] }),
      volatilityBody({}, { keywords: [volatilityRow(1, { mean_days_apart: null }), unpairedRow()] }),
      volatilityBody({}, { keywords: [volatilityRow(1, { pairs: [volPair('2026-11-02', '2026-11-09', '0.100', null, 0, 0)], pairs_with_distance: 1 }), unpairedRow()] })]) {
      expect(readVolatility(body, 9, null, null)).toBeNull();
    }
    expect(readVolatility(volatilityBody(), 9, 'Brand', null)).toBeNull();
    expect(readVolatility(volatilityBody(), 9, null, 'mobile')).toBeNull();

    const { root } = await setup({ language: 'tr' });
    const panel = section(root);
    expect(text(panel.querySelector('h2'))).toBe('Arama sonucu oynaklığı');
    expect(Array.from(panel.querySelectorAll('.rtv-tiles .metric-value')).map(text)).toEqual(['0,150', '1 / 2']);
    expect(text(panel.querySelector('.rtv-table tbody tr td:nth-of-type(3)'))).toContain('ortalama 7,0 gün');
  });
});

describe('RankTrackingAlerts (C03.6e2 recent rank alerts)', () => {
  afterEach(() => vi.restoreAllMocks());
  const section = (root: HTMLElement) => root.querySelector('.rta') as HTMLElement;

  it('lists both kinds from the stored samples as plain text, not mail sent', async () => {
    const { root, api } = await setup();
    expect(api.projectRankTrackingAlerts).toHaveBeenCalledWith(7, 9);
    const rta = section(root);
    expect(text(rta.querySelector('h2'))).toBe('Recent rank alerts');
    expect(text(rta)).toContain('not a record of mail sent');
    expect(text(rta)).toContain('Samples recorded in the last 30 days: 17 Oct 2026 – 16 Nov 2026.');
    expect(Array.from(rta.querySelectorAll('.rta-counts li')).map(text)).toEqual(['1 Fell out of the returned top 10', '1 Another of our URLs ranked best']);
    const [lost, outranked] = Array.from(rta.querySelectorAll('.rta-item'));
    expect(text(lost)).toContain('running shoes 2');
    expect(text(lost)).toContain('United States · English · Mobile');
    expect(text(lost)).toContain('That is not the same as unranked');
    expect(text(lost)).toContain('Previous position: 8.');
    expect(text(lost)).toContain('Period from 16 Nov 2026, recorded 16 Nov 2026. Compared with the period from 9 Nov 2026.');
    expect(text(outranked)).toContain('Our best position: 3. Target page not in the returned top 10.');
    expect(text(outranked)).toContain('a canonicalization signal');
    expect(text(outranked)).toContain('First sample of this keyword');
    expect(text(outranked.querySelector('.rta-urls'))).toContain('https://site.example/shoes/');
    // Untrusted keyword text and URLs are never links; the only link is the preference page.
    expect(outranked.querySelector('.rta-urls span')?.getAttribute('lang')).toBe('');
    expect(lost.querySelector('.rta-keyword')?.getAttribute('lang')).toBe('');
    expect(Array.from(rta.querySelectorAll('a')).map((node) => node.getAttribute('href'))).toEqual(['/app/reports/7/9']);
    expect(rta.querySelector('.rta-empty')).toBeNull();
  });

  it('words a cut scan as lower bounds and never as an empty window', async () => {
    const { root } = await setup({ alerts: alertsBody({ alerts: [outrankedAlert({ target_position: 6, landing_variant_of_target: false,
      previous_observation_id: 30, previous_period_start: '2026-11-02', previous_position: 3 })], counts: { lost: 0, outranked: 63 },
      alerts_total: 63, has_more: true, candidates_truncated: true }) });
    const rta = section(root);
    expect(text(rta.querySelector('.rta-counts'))).toContain('at least 63 Another of our URLs ranked best');
    expect(text(rta)).toContain('Only the newest 500 samples were read, so older days in the window were not read.');
    expect(text(rta)).toContain('Showing the newest 1 of at least 63 alerts.');
    expect(text(rta)).toContain('Target page position: 6.');
    expect(text(rta)).not.toContain('canonicalization');
    expect(rta.querySelector('.rta-empty')).toBeNull();

    TestBed.resetTestingModule();
    const cut = section((await setup({ alerts: alertsBody({ alerts: [], counts: { lost: 0, outranked: 0 }, alerts_total: 0, candidates_truncated: true }) })).root);
    expect(cut.querySelector('.rta-empty')).toBeNull();
    expect(text(cut)).toContain('older days in the window were not read');
    TestBed.resetTestingModule();
    const empty = section((await setup({ alerts: alertsBody({ alerts: [], counts: { lost: 0, outranked: 0 }, alerts_total: 0 }) })).root);
    expect(text(empty.querySelector('.rta-empty'))).toContain('in the stored samples of the last 30 days');
  });

  it('reads again after a keyword change and rejects a body for another project or method', async () => {
    const { root, fixture, api } = await setup({ role: 'owner' });
    expect(api.projectRankTrackingAlerts).toHaveBeenCalledTimes(1);
    const add = root.querySelector('form[aria-labelledby="rtk-add-title"]')!;
    enter(fixture, add.querySelector('#rtk-keyword'), 'boots');
    enter(fixture, add.querySelector('#rtk-location'), '2840', 'change');
    enter(fixture, add.querySelector('#rtk-language'), 'en', 'change');
    submit(add); await settle(fixture);
    expect(api.addProjectTrackedKeyword).toHaveBeenCalled();
    expect(api.projectRankTrackingAlerts).toHaveBeenCalledTimes(2);

    expect(readAlerts(alertsBody(), 9)).not.toBeNull();
    expect(readAlerts(alertsBody({ alerts: [lostAlert({ kind: 'later_kind' })] }), 9)).not.toBeNull();
    for (const body of [alertsBody({ project_id: 10 }), alertsBody({ method_version: 'rank-alerts-recent-v2' }),
      alertsBody({ alerts_total: 1 }), alertsBody({ alerts: [lostAlert({ keyword: null })] }), alertsBody({ counts: { lost: -1 } }),
      alertsBody({ alerts: [outrankedAlert({ landing_url: 5 })] })]) {
      expect(readAlerts(body, 9)).toBeNull();
    }
    TestBed.resetTestingModule();
    const failed = section((await setup({ alerts: alertsBody({ project_id: 10 }) })).root);
    expect(text(failed.querySelector('[role="alert"]'))).toBe('Recent rank alerts are unavailable right now.');
    expect(failed.querySelector('.rta-list')).toBeNull();
  });
});

describe('RankTrackingHistory (C03.6f2 rank history chart)', () => {
  afterEach(() => vi.restoreAllMocks());
  const section = (root: HTMLElement) => root.querySelector('.rth') as HTMLElement;
  const choose = async (fixture: ComponentFixture<unknown>, root: HTMLElement, id: string) => {
    enter(fixture, root.querySelector('#rth-keyword'), id, 'change'); await settle(fixture);
  };

  it('reads one keyword per pick and draws samples, gaps and draft PR markers without interpolating', async () => {
    const { root, fixture, api } = await setup();
    const rth = section(root);
    expect(api.projectRankTrackingHistory).not.toHaveBeenCalled();
    expect(Array.from(rth.querySelectorAll('#rth-keyword option')).map(text)).toEqual(['Choose a keyword',
      'running shoes 1 · United States · English · Mobile', 'running shoes 2 · United States · English · Mobile']);
    await choose(fixture, root, '1');
    expect(api.projectRankTrackingHistory).toHaveBeenCalledTimes(1);
    expect(api.projectRankTrackingHistory).toHaveBeenCalledWith(7, 9, 1);
    expect(text(rth)).toContain('Gaps are judged against the current schedule: one sample every 7 days.');
    const chart = rth.querySelector('svg.rth-chart')!;
    expect(chart.getAttribute('role')).toBe('img');
    // 51–52 are joined; 53 is not in the top 10 and 54 follows it, so 54 is a lone dot with no line.
    expect(Array.from(chart.querySelectorAll('polyline')).map((node) => node.getAttribute('points'))).toEqual(['40,82 108.8,54']);
    const dots = chart.querySelectorAll('circle.rth-dot');
    expect(dots.length).toBe(3);
    expect(chart.querySelectorAll('.rth-miss').length).toBe(1);
    expect(chart.querySelectorAll('.rth-gap').length).toBe(1);
    const markers = Array.from(chart.querySelectorAll('line.rth-event'));
    expect(markers.length).toBe(2);
    // PR 71 was opened after period 54 began but before it was sampled: its marker sits before that sample.
    const late = Number(markers[1].getAttribute('x1'));
    expect(late).toBeLessThan(Number(dots[2].getAttribute('cx')));
    expect(late).toBeGreaterThan(Number(dots[1].getAttribute('cx')));
    expect(Array.from(rth.querySelectorAll('tbody tr')).map(cells)).toEqual([
      '12 Oct 2026 13 Oct 2026 6 https://site.example/shoes/',
      'Draft pull request opened by this app on 14 Oct 2026 (not a merge or deployment).',
      '19 Oct 2026 20 Oct 2026 4 https://site.example/shoes/',
      'Gap: no sample in at least one period of the current schedule.',
      '2 Nov 2026 3 Nov 2026 Not in the returned top 10 —',
      'Draft pull request opened by this app on 9 Nov 2026 (not a merge or deployment).',
      '9 Nov 2026 10 Nov 2026 3 https://site.example/shoes/']);
    // C24.1b2: the trend compares the first and last top-10 samples; the sample outside the top 10 is counted apart, never a gap.
    expect(text(rth.querySelector('.rth-trend'))).toBe('Moved up from position 6 (period from 12 Oct 2026) to position 3 (period from 9 Nov 2026). '
      + 'Best position 3, worst 6. 1 of 4 samples were not in the returned top 10: they are samples, not gaps, and are left out of this comparison.');
    expect(rth.querySelector('caption')).not.toBeNull();
    expect(rth.querySelector('tbody .rth-url')?.getAttribute('lang')).toBe('');
    expect(text(rth)).toContain('Merges and deployments are not tracked, so a marker never means the site changed.');
    // Landing URLs are text, never links; the only link is the repository page.
    expect(Array.from(rth.querySelectorAll('a')).map((node) => node.getAttribute('href'))).toEqual(['/app/repository-analysis/7/9']);
    expect(rth.querySelectorAll('.rth-method li').length).toBe(6);
  });

  it('reads the pick again when the page reloads, so gaps follow the schedule now saved', async () => {
    const { root, fixture, api, component } = await setup();
    await choose(fixture, root, '1');
    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({
      schedule: { cadence: 'daily', interval_days: 1, source: 'campaign', enabled: true } }) }));
    component.reload(); await settle(fixture);
    expect(api.projectRankTrackingHistory).toHaveBeenCalledTimes(2);
    expect(text(section(root))).toContain('one sample a day.');
  });

  it('words an empty history, trailing gaps, cut lists and the default or a switched-off schedule', async () => {
    const { root, fixture, api } = await setup();
    const rth = section(root);
    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({ points: [], events: [] }) }));
    await choose(fixture, root, '1');
    expect(text(rth.querySelector('.rth-empty'))).toContain('No sample of this keyword is stored yet.');
    expect(rth.querySelector('svg.rth-chart')).toBeNull();
    expect(rth.querySelector('table')).toBeNull();

    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({
      schedule: { cadence: 'weekly', interval_days: 7, source: 'default', enabled: false }, points: [point(51, '2026-10-12', null)],
      trailing_gap: true, truncated: true, events_truncated: true }) }));
    await choose(fixture, root, '1');
    expect(text(rth)).toContain('No schedule is saved, so gaps are judged against the default schedule: one sample every 7 days.');
    expect(text(rth)).not.toContain('Scheduled sampling is off');
    expect(text(rth)).toContain('No sample since the period from 12 Oct 2026: at least one whole period of the current schedule passed without one.');
    expect(text(rth)).toContain('Showing the newest 120 periods; older samples are not shown.');
    expect(text(rth)).toContain('Only the newest 20 markers are shown');
    const chart = rth.querySelector('svg.rth-chart')!;
    expect(chart.querySelectorAll('polyline, circle').length).toBe(0);
    expect(chart.querySelectorAll('.rth-miss').length).toBe(1);
    expect(chart.querySelectorAll('.rth-gap').length).toBe(1);
    expect(text(Array.from(rth.querySelectorAll('tbody tr')).at(-1))).toBe('Gap: no sample in the latest completed period of the current schedule.');
    expect(text(rth.querySelector('.rth-trend'))).toBe('No sample of the 1 shown was in the returned top 10.');

    // One sample in the current period: no divide by zero, the dot sits in the middle.
    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({
      keyword: { keyword_id: 2, keyword: 'running shoes 2' },
      schedule: { cadence: 'daily', interval_days: 1, source: 'campaign', enabled: false }, current_period_start: '2026-11-16',
      points: [point(55, '2026-11-16', 2)], events: [] }) }));
    await choose(fixture, root, '2');
    expect(api.projectRankTrackingHistory).toHaveBeenLastCalledWith(7, 9, 2);
    expect(text(rth)).toContain('Gaps are judged against the current schedule: one sample a day. Scheduled sampling is off right now.');
    expect(rth.querySelector('svg.rth-chart circle')?.getAttribute('cx')).toBe('212');
    expect(text(rth)).toContain('This app opened no draft pull request for this project since the oldest period shown.');
    expect(text(rth.querySelector('.rth-trend'))).toBe('Only one sample was in the returned top 10: position 2 (period from 16 Nov 2026).');
  });

  it('C24.1b2: words the trend of the top-10 samples by direction in the results, in English and Turkish', async () => {
    const { root, fixture, api } = await setup();
    const rth = section(root);
    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({
      points: [point(51, '2026-10-12', 2), point(52, '2026-10-19', 9)], events: [] }) }));
    await choose(fixture, root, '1');
    expect(text(rth.querySelector('.rth-trend'))).toBe('Moved down from position 2 (period from 12 Oct 2026) to position 9 (period from 19 Oct 2026). Best position 2, worst 9.');
    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({
      points: [point(51, '2026-10-12', 5), point(52, '2026-10-19', 1), point(53, '2026-10-26', 5)], events: [] }) }));
    await choose(fixture, root, '1');
    expect(text(rth.querySelector('.rth-trend'))).toBe('Position 5 in the first and the last sample in the top 10 (periods from 12 Oct 2026 and 26 Oct 2026). Best position 1, worst 5.');
    TestBed.resetTestingModule();
    const turkish = await setup({ language: 'tr' });
    await choose(turkish.fixture, turkish.root, '1');
    const trend = text(section(turkish.root).querySelector('.rth-trend'));
    expect(trend).toMatch(/^6\. konumdan \(.+ başlangıçlı dönem\) 3\. konuma \(.+ başlangıçlı dönem\) yükseldi\. En iyi konum: 3, en kötü: 6\. /);
    expect(trend).toContain('4 örnekten 1 tanesi dönen ilk 10’da değildi: bunlar boşluk değil örnektir ve bu karşılaştırmaya dahil edilmez.');
  });

  it('refreshes the list once for a deleted keyword and rejects a malformed or foreign body', async () => {
    const { root, fixture, api, navigate } = await setup();
    const rth = section(root);
    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 404, body: {} as Body }));
    await choose(fixture, root, '1');
    expect(text(rth.querySelector('[role="alert"]'))).toBe('This keyword is no longer tracked. The list has been refreshed.');
    expect(api.projectRankTracking).toHaveBeenCalledTimes(2);
    expect(api.projectRankTrackingHistory).toHaveBeenCalledTimes(1);
    expect((rth.querySelector('#rth-keyword') as HTMLSelectElement).value).toBe('');
    // C23.1d: the pick was linked, and the 404 takes it out of the address again.
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: expect.objectContaining({ history: null }) }));

    api.projectRankTrackingHistory.mockImplementationOnce(async () => ({ status: 200, body: historyBody({ project_id: 10 }) }));
    await choose(fixture, root, '1');
    expect(text(rth.querySelector('[role="alert"]'))).toBe('The rank history is unavailable right now.');
    expect(rth.querySelector('table')).toBeNull();

    expect(readHistory(historyBody(), 9, 1)).not.toBeNull();
    expect(readHistory(historyBody({ events: [{ kind: 'later_kind', job_id: 5, created_at: '2026-11-01T00:00:00+00:00' }], notes: ['later_note'] }), 9, 1)).not.toBeNull();
    for (const body of [historyBody({ project_id: 10 }), historyBody({ method: 'rank-history-v2' }), historyBody({ points: [point(51, '2026-10-12', 11)] }),
      historyBody({ points: [point(51, '2026-10-12', 3, { in_top_10: false })] }), historyBody({ points: [point(51, '2026-10-12', null, { in_top_10: true })] }),
      historyBody({ points: [point(52, '2026-10-19', 4), point(51, '2026-10-12', 6)] }), historyBody({ events: null }),
      historyBody({ points: [point(51, '2026-10-12', 6, { landing_url: 5 })] }), historyBody({ current_period_start: 'soon' })]) {
      expect(readHistory(body, 9, 1)).toBeNull();
    }
    expect(readHistory(historyBody(), 9, 2)).toBeNull();
  });
});

describe('RankTrackingMetrics (C03.6b overview and keyword table)', () => {
  afterEach(() => vi.restoreAllMocks());
  const section = (root: HTMLElement) => root.querySelector('.rtm') as HTMLElement;

  it('shows the overview, ranges, movement and per-keyword rows without inventing numbers', async () => {
    const { root, api } = await setup();
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledWith(7, 9, undefined, undefined);
    const overview = section(root);
    expect(root.querySelectorAll('form').length).toBe(0);
    expect(Array.from(overview.querySelectorAll('.rtm-tiles .metric-value')).map(text)).toEqual(['3.00', 'Unavailable', '0.0 %', '1 / 1']);
    const tiles = text(overview.querySelector('.rtm-tiles'));
    expect(tiles).toContain('1 in the returned top 10 · 1 not in it (counted apart)');
    expect(tiles).toContain('Unavailable: no click-through-rate table has been entered for the platform yet.');
    expect(text(overview.querySelector('.rtm-period'))).toContain('periods starting 9 Nov 2026 – 16 Nov 2026');
    const ranges = Array.from(overview.querySelectorAll('.rtm-pair tr')).map(cells);
    expect(ranges).toContain('1-3 1');
    expect(ranges).toContain('4-10 0');
    expect(ranges).toContain('51-100 Not collected: samples stop at position 10');
    expect(ranges).toContain('Fell out of the returned top 10 1');
    expect(ranges).toContain('No earlier sample to compare 0');
    expect(text(overview)).toContain('Unavailable: no click-through-rate table has been entered');
    expect(text(overview)).toContain('1 sampled keywords with a provider search volume estimate · 1 without one (left out)');
    expect(text(overview)).toContain('From the stored daily Search Console reports for https://site.example/, 15 Oct 2026 – 11 Nov 2026 (America/Los_Angeles)');
    expect(text(overview)).toContain('20 / 28 days have a stored report.');

    const rows = Array.from(overview.querySelectorAll('.rtm-table tbody tr'));
    expect(rows.length).toBe(2);
    const first = text(rows[0]);
    expect(first).toContain('running shoes 1');
    expect(first).toContain('United States · English · Mobile');
    expect(first).toContain('Improved (+2)');
    expect(first).toContain('2 of our URLs in the top 10');
    expect(first).toContain('Lands on another URL. Another host, scheme or trailing slash counts as another URL: a canonicalization signal.');
    expect(first).toContain('4.25 300 impressions · 12 clicks');
    expect(first).toContain('1,200 Provider estimate, 1 Nov 2026');
    const second = text(rows[1]);
    expect(second).toContain('Not in the returned top 10');
    expect(second).not.toMatch(/unranked/i);
    expect(second).toContain('Fell out of the returned top 10');
    expect(second).toContain('Unknown: not in the stored top queries');
    expect(second).toContain('None stored');
    // C04.2b: one compare chip per sampled row, worded as the movement; entered/left are never "new"/"lost".
    expect(text(overview.querySelector('.rtm-table thead'))).toContain('Change vs this keyword’s previous sample');
    const chip = (row: Element) => row.querySelector('app-compare-chip .cc');
    expect(chip(rows[0])?.getAttribute('data-state')).toBe('improved');
    expect(chip(rows[0])?.classList.contains('is-success')).toBe(true);
    expect(text(chip(rows[0]))).toBe('▲Improved (+2)');
    expect(chip(rows[1])?.getAttribute('data-state')).toBe('left');
    expect(chip(rows[1])?.classList.contains('is-warning')).toBe(false);
    expect(text(chip(rows[1]))).toBe('−Fell out of the returned top 10');
    expect(text(overview.querySelector('.rtm-table'))).not.toMatch(/\b(new|lost)\b/i);
    // Client-side counts over the rows agree with the server's movement summary (improved 1, lost → left 1).
    const counts = Array.from(overview.querySelectorAll('.rtm-diff .cc'));
    expect(counts.map((item) => [item.getAttribute('data-state'), text(item)])).toEqual([
      ['improved', '▲Improved: 1'], ['left', '−Fell out of the returned top 10: 1']]);
    expect(text(overview.querySelector('.rtm-diff-title'))).toBe('Keywords in this view by change vs each keyword’s own previous sample');
    expect(overview.querySelector('.rtm-chips')?.getAttribute('aria-labelledby')).toBe('rtm-diff-title');
    expect(rows[0].querySelector('.rtm-url')?.getAttribute('lang')).toBe('');
    expect(overview.querySelectorAll('.rtm-table a').length).toBe(0);
    expect(overview.querySelector('.rtm-table thead th')?.getAttribute('scope')).toBe('col');

    const method = overview.querySelector('.rtm-method')!;
    expect(method.querySelector('dd')?.getAttribute('lang')).toBe('en');
    expect(text(method.querySelector('dt'))).toBe('Average position');
    expect(text(method.querySelector('dd'))).toBe('mean(position) over keywords observed in the returned top 10');
    expect(text(method)).toContain('Samples stop at position 10, so the ranges past 10 are not collected, not zero.');
    expect(text(method)).toContain('No click-through-rate table is entered');
  });

  it('serves share of voice, an unconfirmed CTR table and the Search Console reasons', async () => {
    const ctr = { version: 'synthetic-1', as_of: '2026-10-01', source: 'Test table', source_url: null, confirmed: false, rates: { '1': '0.3' } };
    const { root } = await setup({ metrics: metricsBody({
      visibility: { method: 'ctr-visibility-v1', value_pct: '45.0', reason: null, keywords_observed: 2, keywords_in_top_10: 1, keywords_not_in_top_10: 1 },
      share_of_voice: { method: 'ctr-share-of-voice-v1', reason: null, competitors: 1, keywords_observed: 2, keywords_with_volume: 1,
        keywords_without_volume: 1, volume_source: 'provider_estimate', competitor_origins: { configured: 3, unavailable: 1, excluded_as_own: 1 },
        domains: [{ scope: 'project', domain: 'site.example', share_pct: '66.7', keywords_in_top_10: 1 },
          { scope: 'competitor', domain: 'rival.example', share_pct: '33.3', keywords_in_top_10: 1 }] },
      search_console: gscScope({ reason: 'no_search_console_source', source: null, property: null, start: null, end: null, timezone: null,
        window_days: null, days_with_report: null, keywords_with_position: null, keywords_without_position: null }),
    }, { ctr_table: ctr, keywords: [metricRow(1, { gsc_position: null, target_mismatch: false, landing_url: 'https://site.example/shoes' })] }) });
    const overview = section(root);
    expect(text(overview.querySelectorAll('.rtm-tiles .metric-value')[1])).toBe('45.0 %');
    expect(text(overview.querySelector('.rtm-tiles'))).toContain('Click-through-rate model estimate, not clicks');
    expect(text(overview.querySelector('.rtm-tiles'))).toContain('Click-through-rate table pending confirmation');
    expect(overview.querySelectorAll('.rtm-pending').length).toBe(2);
    expect(text(overview.querySelector('.rtm-volume-help'))).toContain('the seed keyword itself never has one');
    const shares = Array.from(overview.querySelectorAll('.rtm-share tbody tr')).map(cells);
    expect(shares.length).toBe(2);
    expect(shares[0]).toMatch(/^site\.example.*this project 66\.7 % 1$/);
    expect(shares[1]).toBe('rival.example 33.3 % 1');
    expect(text(overview)).toContain('Shares are rounded and may not add up to exactly 100 %.');
    expect(text(overview)).toContain('2 configured competitor addresses are unusable or one of our own websites');
    expect(text(overview)).toContain('No URL-prefix Search Console property on a current project website address has query data here.');
    expect(text(overview)).not.toMatch(/not connected/i);
    const row = text(overview.querySelector('.rtm-table tbody tr'));
    expect(row).toContain('No Search Console query data (see above)');
    expect(row).toContain('Lands on the target page');
    expect(text(overview.querySelector('.rtm-method'))).toContain('Click-through-rate table synthetic-1, as of 1 Oct 2026, source: Test table. Pending confirmation');
  });

  it('filters by tag and device and tells the empty states apart', async () => {
    const { root, fixture, api } = await setup();
    const overview = section(root);
    expect(Array.from(overview.querySelectorAll('#rtm-tag option')).map(text)).toEqual(['All tags', 'Brand']);
    enter(fixture, overview.querySelector('#rtm-tag'), 'Brand', 'change'); await settle(fixture);
    expect(api.projectRankTrackingMetrics).toHaveBeenLastCalledWith(7, 9, 'Brand', undefined);
    api.projectRankTrackingMetrics.mockResolvedValueOnce({ status: 200, body: metricsBody({ keywords_total: 0, keywords_observed: 0 },
      { keywords: [], filters: { tag: 'Brand', device: 'desktop' } }) });
    enter(fixture, overview.querySelector('#rtm-device'), 'desktop', 'change'); await settle(fixture);
    expect(api.projectRankTrackingMetrics).toHaveBeenLastCalledWith(7, 9, 'Brand', 'desktop');
    expect(text(overview)).toContain('No tracked keyword matches these filters.');
    expect(overview.querySelector('.rtm-table')).toBeNull();
    // A response for other filters is rejected rather than shown as these.
    api.projectRankTrackingMetrics.mockResolvedValueOnce({ status: 200, body: metricsBody() });
    enter(fixture, overview.querySelector('#rtm-device'), 'mobile', 'change'); await settle(fixture);
    expect(text(overview.querySelector('[role="alert"]'))).toBe('The rank overview is unavailable right now.');

    TestBed.resetTestingModule();
    const unsampled = await setup({ metrics: metricsBody({ keywords_observed: 0, keywords_not_yet_observed: 2 },
      { keywords: [metricRow(1, { period_start: null, observed_at: null, position: null, in_top_10: null, landing_url: null, own_url_count: null,
        multiple_own_urls: null, target_mismatch: null, previous_period_start: null, previous_position: null, position_change: null, movement: null,
        diff_state: null, serp: null })] }) });
    expect(text(section(unsampled.root))).toContain('None of these keywords has been sampled yet.');
    expect(text(section(unsampled.root).querySelector('.rtm-table'))).toContain('Not sampled yet');
    // An unsampled keyword (`diff_state: null`) gets no chip and is not counted.
    expect(section(unsampled.root).querySelector('app-compare-chip')).toBeNull();
    expect(section(unsampled.root).querySelector('.rtm-diff')).toBeNull();
    expect(section(unsampled.root).querySelector('.rtm-tiles')).toBeNull();
    // The keyword table's Search Console cells keep their scope beside them.
    expect(text(section(unsampled.root).querySelector('.rtm-gsc'))).toContain('From the stored daily Search Console reports for https://site.example/');

    TestBed.resetTestingModule();
    const none = await setup({ settings: settingsBody({ keywords: [] }) });
    expect(none.api.projectRankTrackingMetrics).not.toHaveBeenCalled();
    expect(text(section(none.root))).toContain('No keyword is tracked yet, so there is nothing to measure.');
  });

  it('rejects malformed metrics and tolerates added keys and codes', () => {
    expect(readMetrics(metricsBody(), 9, null, null)).not.toBeNull();
    expect(readMetrics(metricsBody({}, { extra: 1, notes: ['some_new_note'], keywords: [metricRow(1, { competitors: [] })] }), 9, null, null)).not.toBeNull();
    expect(readMetrics({ ...metricsBody(), filters: { tag: 'brand', device: null } }, 9, 'Brand', null)).not.toBeNull();
    expect(readMetrics(metricsBody({}, { keywords: [metricRow(1, { diff_state: 'some_new_state' })] }), 9, null, null)).not.toBeNull();
    const withoutDiff = metricRow(1); delete withoutDiff['diff_state'];
    for (const body of [metricsBody({}, { project_id: 10 }), metricsBody({}, { method_version: 'rank-metrics-v2' }),
      metricsBody({}, { keywords: [metricRow(1, { diff_state: 5 })] }), metricsBody({}, { keywords: [withoutDiff] }),
      metricsBody({}, { keywords: [metricRow(1, { position: '3' })] }), metricsBody({}, { keywords: [metricRow(1, { in_top_10: false })] }),
      metricsBody({ average_position: { value: 3, keywords_in_top_10: 1, keywords_not_in_top_10: 1 } }),
      metricsBody({ buckets: { '1-3': 0, '11-20': 'n/a' } })]) {
      expect(readMetrics(body, 9, null, null)).toBeNull();
    }
    expect(readMetrics(metricsBody(), 9, 'Brand', null)).toBeNull();
    expect(readMetrics(metricsBody(), 9, null, 'mobile')).toBeNull();
  });
});

describe('RankTrackingSerp (C03.6c2 competitors and SERP features)', () => {
  afterEach(() => vi.restoreAllMocks());
  const facts = (extra: Body = {}): Body => ({ results: [], features: [], features_truncated: false,
    ai_overview: { state: 'absent', cited: null, cited_hosts: [] }, ...extra });

  it('shows the returned top 10 per keyword, marks ours and configured competitors and lists the missing ones', async () => {
    const { root, fixture, api } = await setup({ metrics: metricsBody({}, { configured_competitors: ['rival.example', 'gone.example'] }) });
    let serp = root.querySelector('.rts') as HTMLElement;
    expect(Array.from(serp.querySelectorAll('#rts-keyword option')).map(text))
      .toEqual(['running shoes 1 · United States · English · Mobile', 'running shoes 2 · United States · English · Mobile']);
    expect(text(serp.querySelector('.rts-when'))).toBe('Sample from the period starting 9 Nov 2026. Our best position: 3');
    expect(Array.from(serp.querySelectorAll('.rts-table tbody tr')).map(cells)).toEqual([
      '1 www.rival.example configured competitor https://www.rival.example/shoes', '3 site.example ours https://site.example/shoes/',
      '4 long.example Address too long to show']);
    // `www.rival.example` is the configured `rival.example` (share-of-voice host rule); only the absent site is listed.
    expect(text(serp.querySelector('.rts-missing'))).toBe('Configured competitors not in the returned top 10: gone.example');
    const features = Array.from(serp.querySelectorAll('.rts-features li'));
    expect(features.map(text)).toEqual(['knowledge_graph', 'People also ask']);
    expect(features[0].querySelector('span')?.getAttribute('lang')).toBe('');
    expect(text(serp.querySelector('.rts-ai'))).toBe('An AI Overview was shown and cites our website: site.example');
    expect(serp.querySelectorAll('a').length).toBe(0);
    expect(serp.querySelector('.rts-url')?.getAttribute('lang')).toBe('');
    expect(serp.querySelector('.rts-table thead th')?.getAttribute('scope')).toBe('col');
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledTimes(1);

    enter(fixture, serp.querySelector('#rts-keyword'), '2', 'change');
    expect(text(serp.querySelector('.rts-when'))).toBe('Sample from the period starting 16 Nov 2026. None of our URLs is in the returned top 10.');
    expect(Array.from(serp.querySelectorAll('.rts-table tbody tr')).map(cells)).toEqual(['1 rival.example configured competitor https://rival.example/']);
    expect(text(serp.querySelector('.rts-missing'))).toBe('Configured competitors not in the returned top 10: gone.example');
    expect(text(serp)).toContain('No other result types in this sample.');
    expect(text(serp.querySelector('.rts-ai'))).toBe('No AI Overview in this sample, so citation does not apply.');
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledTimes(1);

    // A filtered reload without the chosen keyword falls back to the first sampled one.
    api.projectRankTrackingMetrics.mockResolvedValueOnce({ status: 200, body: metricsBody({}, { keywords: [metricRow(1)],
      configured_competitors: ['rival.example'], filters: { tag: 'Brand', device: null } }) });
    enter(fixture, root.querySelector('#rtm-tag'), 'Brand', 'change'); await settle(fixture);
    serp = root.querySelector('.rts') as HTMLElement;
    expect((serp.querySelector('#rts-keyword') as HTMLSelectElement).value).toBe('1');
    expect(text(serp.querySelector('.rts-missing'))).toBe('Every configured competitor is in the returned top 10.');
  });

  it('never reads an unloaded, incomplete or unknown AI Overview as not cited', async () => {
    const key = (state: string | null, cited: boolean | null) => RankTrackingSerp.prototype.aiKey({ state, cited, cited_hosts: [] });
    expect([key('absent', null), key('absent', false), key('present_not_loaded', true), key('present_unknown', false), key('present_loaded', true),
      key('present_loaded', false), key('present_loaded', null), key('some_later_state', false), key(null, null)])
      .toEqual(['absent', 'absent', 'present_not_loaded', 'present_unknown', 'cited', 'not_cited', 'loaded_unknown', 'unknown', 'unknown']);

    const { root } = await setup({ metrics: metricsBody({}, { keywords: [metricRow(1, { serp: facts({ features: ['video'], features_truncated: true,
      ai_overview: { state: 'some_later_state', cited: false, cited_hosts: [] } }) })] }) });
    const serp = root.querySelector('.rts') as HTMLElement;
    expect(text(serp.querySelector('.rts-table tbody'))).toBe('No organic result was stored for this sample.');
    expect(text(serp)).toContain('No competitor websites are configured for this project.');
    expect(Array.from(serp.querySelectorAll('.rts-features li')).map(text)).toEqual(['Videos']);
    expect(text(serp)).toContain('Only the first 40 result types are listed.');
    expect(text(serp.querySelector('.rts-ai'))).toBe('The AI Overview state of this sample is not one this page describes: citation unknown.');

    TestBed.resetTestingModule();
    const loaded = await setup({ metrics: metricsBody({}, { keywords: [metricRow(1, { serp: facts({
      ai_overview: { state: 'present_loaded', cited: null, cited_hosts: [] } }) })] }) });
    expect(text(loaded.root.querySelector('.rts-ai'))).toBe('An AI Overview was shown, but its list of cited websites is incomplete: citation unknown.');

    TestBed.resetTestingModule();
    const unsampled = await setup({ metrics: metricsBody({}, { keywords: [metricRow(1, { serp: null })] }) });
    expect(text(unsampled.root.querySelector('.rts'))).toContain('No keyword in this view has been sampled yet.');
    expect(unsampled.root.querySelector('#rts-keyword')).toBeNull();
  });

  it('validates SERP facts by type only and rejects a malformed one', () => {
    expect(readMetrics(metricsBody({}, { configured_competitors: ['rival.example'], keywords: [metricRow(1, { serp: facts({
      results: [{ rank_group: 9, rank_absolute: 140, url: null, domain: null, own: false, configured_competitor: false }],
      features: ['Some New Feature'], ai_overview: { state: 'some_later_state', cited: null, cited_hosts: [] } }) })] }), 9, null, null)).not.toBeNull();
    for (const body of [metricsBody({}, { keywords: [metricRow(1, { serp: undefined })] }),
      metricsBody({}, { keywords: [metricRow(1, { serp: facts({ results: [{ rank_group: '1', rank_absolute: 1, url: null, domain: null, own: false,
        configured_competitor: false }] }) })] }),
      metricsBody({}, { keywords: [metricRow(1, { serp: facts({ features_truncated: 'no' }) })] }),
      metricsBody({}, { keywords: [metricRow(1, { serp: facts({ ai_overview: { state: 'absent', cited: 'yes', cited_hosts: [] } }) })] }),
      metricsBody({}, { configured_competitors: undefined }), metricsBody({}, { configured_competitors: [1] })]) {
      expect(readMetrics(body, 9, null, null)).toBeNull();
    }
  });
});

describe('RankTrackingImport (C03.6d2 Search Console and CSV import)', () => {  const market = { location_code: 2840, language_code: 'en', device: 'mobile' };
  const pickMarket = (fixture: { detectChanges(): void }, root: HTMLElement) => {
    enter(fixture, root.querySelector('#rti-location'), '2840', 'change');
    enter(fixture, root.querySelector('#rti-language'), 'en', 'change');
    enter(fixture, root.querySelector('#rti-device'), 'mobile', 'change');
  };

  it('is offered to managers only and reads nothing until asked', async () => {
    const viewer = await setup();
    expect(viewer.root.querySelector('app-rank-tracking-import')).toBeNull();
    TestBed.resetTestingModule();
    const { root, api, fixture } = await setup({ role: 'admin' });
    expect(root.querySelector('app-rank-tracking-import')).not.toBeNull();
    expect(api.projectRankTrackingGscCandidates).not.toHaveBeenCalled();
    button(root, 'Show Search Console queries').click(); await settle(fixture);
    expect(api.projectRankTrackingGscCandidates).not.toHaveBeenCalled();
    expect(text(root.querySelector('.rti [role="alert"]'))).toBe('Choose a location, a language and a device first.');
  });

  it('proposes queries for one market, selects within the capacity and sends the market they were read for', async () => {
    const { root, api, fixture } = await setup({ role: 'owner' });
    pickMarket(fixture, root);
    button(root, 'Show Search Console queries').click(); await settle(fixture);
    expect(api.projectRankTrackingGscCandidates).toHaveBeenCalledWith(7, 9, 2840, 'en', 'mobile');
    const section = root.querySelector('.rti')!;
    expect(text(section)).toContain('the whole property: all countries and devices');
    expect(text(section)).not.toContain('not connected');
    expect(text(section)).toContain('4 queries are already tracked for this market and device; 1 cannot be tracked');
    const rows = Array.from(section.querySelectorAll('tbody tr'));
    expect(rows.map((row) => cells(row).trim())).toEqual(['query 0 900 30 4.50', 'query 1 899 unknown 4.50', 'query 2 898 30 4.50']);
    const boxes = rows.map((row) => row.querySelector('input') as HTMLInputElement);
    expect(boxes.every((box) => !box.checked)).toBe(true);
    expect(boxes[0].getAttribute('aria-label')).toBe('Add: query 0');
    tick(fixture, boxes[0]); tick(fixture, boxes[2]);
    // remaining_capacity is 2: the third box cannot be ticked, and the page says why.
    expect(boxes[1].disabled).toBe(true);
    expect(text(section)).toContain('No more can be selected');
    enter(fixture, section.querySelector('#rti-gsc-tags'), 'Import, import , Q4');
    api.bulkAddProjectTrackedKeywords.mockResolvedValueOnce({ status: 200, body: { project_id: 9, counts: {}, results: [
      { index: 0, status: 'added', reason: null, keyword: keyword(10) }, { index: 1, status: 'duplicate', reason: null, keyword: null }] } as Body });
    button(root, 'Add selected keywords').click(); await settle(fixture);
    expect(api.bulkAddProjectTrackedKeywords).toHaveBeenCalledWith(7, 9, [
      { keyword: 'query 0', ...market, tags: ['Import', 'Q4'] }, { keyword: 'query 2', ...market, tags: ['Import', 'Q4'] }]);
    const result = Array.from(root.querySelectorAll('.rti table')).at(-1)!;
    expect(Array.from(result.querySelectorAll('tbody tr')).map(cells)).toEqual(['query 0 Added', 'query 2 Already tracked for this market and device']);
    // One settings reload for the keyword list, and the candidates are read again.
    expect(api.projectRankTracking).toHaveBeenCalledTimes(2);
    expect(api.projectRankTrackingGscCandidates).toHaveBeenCalledTimes(2);
  });

  it('words a missing source, drops candidates on a market change and rejects another market or a refusal', async () => {
    const { root, api, fixture } = await setup({ role: 'owner', candidates: candidatesBody({ candidates: [], candidates_total: 0,
      excluded_already_tracked: 0, excluded_invalid: 0, search_console: gscScope({ reason: 'no_search_console_source', source: null, property: null,
        start: null, end: null, timezone: null, window_days: null, days_with_report: null }) }) });
    pickMarket(fixture, root);
    button(root, 'Show Search Console queries').click(); await settle(fixture);
    expect(text(root.querySelector('.rti'))).toContain(REASONS['no_search_console_source']);
    expect(root.querySelector('.rti table')).toBeNull();
    enter(fixture, root.querySelector('#rti-device'), 'desktop', 'change');
    expect(text(root.querySelector('.rti'))).not.toContain(REASONS['no_search_console_source']);

    api.projectRankTrackingGscCandidates.mockResolvedValueOnce({ status: 200, body: candidatesBody({ market }) });
    button(root, 'Show Search Console queries').click(); await settle(fixture);
    expect(text(root.querySelector('.rti [role="alert"]'))).toBe('Search Console queries are unavailable right now. Try again.');
    expect(readCandidates(candidatesBody(), 9, market)).not.toBeNull();
    for (const body of [candidatesBody({ project_id: 10 }), candidatesBody({ method: 'x' }), candidatesBody({ candidates: [candidate(0, { impressions: 0 })] }),
      candidatesBody({ candidates: [candidate(0, { clicks: '3' })] }), candidatesBody({ truncated: null })]) {
      expect(readCandidates(body, 9, market)).toBeNull();
    }

    api.projectRankTrackingGscCandidates.mockResolvedValueOnce({ status: 200, body: candidatesBody({ market: { ...market, device: 'desktop' } }) });
    button(root, 'Show Search Console queries').click(); await settle(fixture);
    tick(fixture, root.querySelector('.rti tbody input'));
    api.bulkAddProjectTrackedKeywords.mockResolvedValueOnce({ status: 403, body: {} as Body });
    button(root, 'Add selected keywords').click(); await settle(fixture);
    expect(text(root.querySelector('.rti [role="alert"]'))).toBe('Only owners and admins can change rank tracking.');
    expect(Array.from(root.querySelectorAll('.rti table')).at(-1)!.textContent).toContain('Not sent: the import stopped before this row.');
    expect(api.projectRankTracking).toHaveBeenCalledTimes(1);
  });

  it('parses quoted CSV, semicolons and a BOM, and checks rows on the client', () => {
    expect(parseCsv('﻿keyword,tags\r\n"red, shoes","a|b"\r\n"say ""hi""",\n"two\nlines",x')).toEqual(
      [['keyword', 'tags'], ['red, shoes', 'a|b'], ['say "hi"', ''], ['two\nlines', 'x']]);
    expect(parseCsv('keyword;tags\nkırmızı ayakkabı;a,b\n')).toEqual([['keyword', 'tags'], ['kırmızı ayakkabı', 'a,b']]);
    expect(parseCsv('keyword\n"open')).toBeNull();
    expect(readCsv('query\nshoes', limits)).toBe('The first line must name a keyword column.');
    expect(readCsv('keyword\n\n', limits)).toBe('The file has no keyword rows.');
    expect(readCsv(`keyword\n${Array.from({ length: 501 }, (_, index) => `k${index}`).join('\n')}`, limits))
      .toBe('The file has more than 500 rows. Split it and import the parts.');
    const read = readCsv(['Keyword,Tags,Target_URL,Volume', '  red   shoes ,A| a |B,https://site.example/red,10', ',x,,', 'site:x,,,',
      'RED SHOES,,,', `k,${Array.from({ length: 11 }, (_, index) => `t${index}`).join('|')},,`, 'boots,,ftp://site.example/,', ',,,',
      'red, blue shoes,,,10'].join('\n'), limits);
    if (typeof read === 'string') throw new Error(read);
    expect(read.ignored).toEqual(['volume']);
    expect(read.rows.map((row) => [row.row, row.keyword, row.tags, row.target_url, row.error])).toEqual([
      [1, 'red shoes', ['A', 'B'], 'https://site.example/red', null], [2, '', ['x'], null, 'No keyword'],
      [3, 'site:x', [], null, 'Not a plain keyword of up to 200 characters without “:”'], [4, 'RED SHOES', [], null, 'Repeats an earlier row of this file'],
      [5, 'k', Array.from({ length: 11 }, (_, index) => `t${index}`), null, 'Too many tags or a tag that is too long'],
      [6, 'boots', [], 'ftp://site.example/', 'The target page is not a web address'],
      [7, 'red', ['blue shoes'], null, 'More cells than the header line: quote a keyword that contains the separator']]);
    expect(readBulk({ project_id: 9, results: [{ index: 0, status: 'added', reason: null }] }, 9, 1)).toEqual([{ status: 'added', reason: null }]);
    for (const body of [{ project_id: 10, results: [{ index: 0, status: 'added', reason: null }] }, { project_id: 9, results: [] },
      { project_id: 9, results: [{ index: 1, status: 'added', reason: null }] }, { project_id: 9, results: [{ index: 0, status: 'skipped', reason: null }] }]) {
      expect(readBulk(body, 9, 1)).toBeNull();
    }
  });

  it('previews a file, sends the ready rows in chunks and stops at a failed chunk', async () => {
    const { root, api, fixture } = await setup({ role: 'owner', settings: settingsBody({ limits: { ...limits, max_bulk_rows: 2 } }) });
    tick(fixture, root.querySelector('.rti-source input[value="csv"]'));
    const input = root.querySelector('#rti-file') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([new Uint8Array([0x6b, 0x0a, 0xff, 0xfe])], 'bad.csv')] });
    input.dispatchEvent(new Event('change')); await settle(fixture);
    expect(text(root.querySelector('.rti [role="alert"]'))).toContain('not UTF-8 text');
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(
      ['keyword,target_url,tags\none,https://site.example/one,\ntwo,,\nsite:x,,\nthree,,a\nfour,,\n'], 'k.csv', { type: 'text/csv' })] });
    input.dispatchEvent(new Event('change')); await settle(fixture);
    // The real file read reached the preview, and the input was cleared so the same file can be chosen again.
    expect(root.querySelector('.rti [role="alert"]')).toBeNull();
    expect(input.value).toBe('');
    expect(text(root.querySelector('.rti [role="status"]'))).toContain('4 rows are ready; 1 have a problem and are not sent.');
    expect(text(root.querySelector('.rti tbody'))).toContain('Not a plain keyword');
    button(root, 'Add the ready rows').click(); await settle(fixture);
    expect(api.bulkAddProjectTrackedKeywords).not.toHaveBeenCalled();
    expect(text(root.querySelector('.rti [role="alert"]'))).toBe('Choose a location, a language and a device first.');
    pickMarket(fixture, root);
    api.bulkAddProjectTrackedKeywords
      .mockResolvedValueOnce({ status: 200, body: { project_id: 9, counts: {}, results: [{ index: 0, status: 'invalid', reason: 'invalid_target_url', keyword: null },
        { index: 1, status: 'added', reason: null, keyword: keyword(11) }] } as Body })
      .mockRejectedValueOnce(new Error('offline'));
    button(root, 'Add the ready rows').click(); await settle(fixture);
    expect(api.bulkAddProjectTrackedKeywords).toHaveBeenCalledTimes(2);
    expect(api.bulkAddProjectTrackedKeywords).toHaveBeenNthCalledWith(1, 7, 9, [
      { keyword: 'one', ...market, tags: [], target_url: 'https://site.example/one' }, { keyword: 'two', ...market, tags: [] }]);
    expect(api.bulkAddProjectTrackedKeywords).toHaveBeenNthCalledWith(2, 7, 9, [{ keyword: 'three', ...market, tags: ['a'] }, { keyword: 'four', ...market, tags: [] }]);
    const result = Array.from(root.querySelectorAll('.rti table')).at(-1)!;
    expect(Array.from(result.querySelectorAll('tbody tr')).map(cells)).toEqual([
      `one ${BULK_REASONS['invalid_target_url']}`, 'two Added', `three ${STATUSES.not_sent}`, `four ${STATUSES.not_sent}`]);
    expect(text(root.querySelector('.rti [role="alert"]'))).toContain('The import stopped');
    expect(text(root.querySelector('.rti'))).toContain('Added: 1 · already tracked: 0 · not valid: 1 · limit reached: 0 · not sent: 2');
    expect(api.projectRankTracking).toHaveBeenCalledTimes(2);
    // The stopped import keeps its preview, so the rows can be sent again.
    expect(text(root.querySelector('.rti [role="status"]'))).toContain('4 rows are ready');
    button(root, 'Add the ready rows').click(); await settle(fixture);
    expect(api.bulkAddProjectTrackedKeywords).toHaveBeenCalledTimes(4);
    expect(root.querySelector('.rti [role="alert"]')).toBeNull();
    expect(text(root.querySelector('.rti caption'))).toBe('Result per keyword');
  });
});

describe('ProjectRankTracking (C23.1d shareable links)', () => {
  afterEach(() => vi.restoreAllMocks());
  const linkWrite = (queryParams: Record<string, string | null>) =>
    expect.objectContaining({ queryParams, queryParamsHandling: 'merge', replaceUrl: true });
  const value = (root: HTMLElement, id: string) => (root.querySelector(id) as HTMLSelectElement).value;
  const KEYS = ['overview_device', 'volatility_device', 'history', 'serp'];

  it('restores the linked devices and keywords with one read each and writes nothing', async () => {
    const { api, root, navigate } = await setup({ query: { org: '7', overview_device: 'desktop', volatility_device: 'mobile', history: '2', serp: '2' } });
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledTimes(1);
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledWith(7, 9, undefined, 'desktop');
    expect(api.projectRankTrackingVolatility).toHaveBeenCalledTimes(1);
    expect(api.projectRankTrackingVolatility).toHaveBeenCalledWith(7, 9, undefined, 'mobile');
    // D435: a linked keyword's history is read once, as a pick would (stored samples only).
    expect(api.projectRankTrackingHistory).toHaveBeenCalledTimes(1);
    expect(api.projectRankTrackingHistory).toHaveBeenCalledWith(7, 9, 2);
    expect([value(root, '#rtm-device'), value(root, '#rtv-device'), value(root, '#rth-keyword'), value(root, '#rts-keyword')])
      .toEqual(['desktop', 'mobile', '2', '2']);
    expect(text(root.querySelector('.rts-when'))).toContain('16 Nov 2026');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('falls back on malformed, unserved or stale values without reading them and cleans the address', async () => {
    const { api, root, navigate } = await setup({ settings: settingsBody({ limits: { ...limits, devices: ['desktop'] } }),
      query: { overview_device: 'mobile', volatility_device: ['desktop', 'desktop'], history: '99', serp: '1', tag: 'Brand' } });
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledTimes(1);
    expect(api.projectRankTrackingMetrics).toHaveBeenCalledWith(7, 9, undefined, undefined);
    expect(api.projectRankTrackingVolatility).toHaveBeenCalledWith(7, 9, undefined, undefined);
    expect(api.projectRankTrackingHistory).not.toHaveBeenCalled();
    // A tag link is never read: tags are customer text.
    expect([value(root, '#rtm-tag'), value(root, '#rtm-device'), value(root, '#rtv-device'), value(root, '#rth-keyword'), value(root, '#rts-keyword')])
      .toEqual(['', '', '', '', '1']);
    // The served devices lack `mobile`, keyword 99 is not tracked and keyword 1 is the SERP default: all leave the address.
    expect(navigate).toHaveBeenCalled();
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ overview_device: null, volatility_device: null, history: null, serp: null }));
  });

  it('writes all four keys on each choice, leaves defaults and the tag out and follows the SERP keyword on screen', async () => {
    const { api, fixture, root, navigate } = await setup();
    expect(navigate).not.toHaveBeenCalled();
    enter(fixture, root.querySelector('#rtm-device'), 'desktop', 'change'); await settle(fixture);
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ overview_device: 'desktop', volatility_device: null, history: null, serp: null }));
    enter(fixture, root.querySelector('#rtm-tag'), 'Brand', 'change'); await settle(fixture);
    expect(api.projectRankTrackingMetrics).toHaveBeenLastCalledWith(7, 9, 'Brand', 'desktop');
    expect(navigate).toHaveBeenCalledTimes(1);
    enter(fixture, root.querySelector('#rtv-device'), 'mobile', 'change'); await settle(fixture);
    enter(fixture, root.querySelector('#rth-keyword'), '2', 'change'); await settle(fixture);
    expect(api.projectRankTrackingHistory).toHaveBeenCalledWith(7, 9, 2);
    enter(fixture, root.querySelector('#rts-keyword'), '2', 'change'); await settle(fixture);
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ overview_device: 'desktop', volatility_device: 'mobile', history: '2', serp: '2' }));
    expect(navigate).toHaveBeenCalledTimes(4);

    // A filtered reload without the chosen SERP keyword shows the first one, so the link drops it; it comes back with the keyword.
    api.projectRankTrackingMetrics.mockResolvedValueOnce({ status: 200, body: metricsBody({}, { keywords: [metricRow(1)], filters: { tag: 'Brand', device: 'mobile' } }) });
    enter(fixture, root.querySelector('#rtm-device'), 'mobile', 'change'); await settle(fixture);
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ overview_device: 'mobile', volatility_device: 'mobile', history: '2', serp: null }));
    enter(fixture, root.querySelector('#rtm-device'), '', 'change'); await settle(fixture);
    expect(value(root, '#rts-keyword')).toBe('2');
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ overview_device: null, volatility_device: 'mobile', history: '2', serp: '2' }));

    enter(fixture, root.querySelector('#rts-keyword'), '1', 'change');
    enter(fixture, root.querySelector('#rth-keyword'), '', 'change'); await settle(fixture);
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ overview_device: null, volatility_device: 'mobile', history: null, serp: null }));
    for (const call of navigate.mock.calls) expect(Object.keys((call[1] as { queryParams: object }).queryParams).sort()).toEqual([...KEYS].sort());
  });
});
