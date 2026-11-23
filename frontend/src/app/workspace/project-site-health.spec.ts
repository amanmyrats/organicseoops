import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { AREAS, ProjectSiteHealth, siteHealthTurkish, sparkline } from './project-site-health';
import { AREA_LABELS, BAND_LABELS, EVIDENCE_CHECKS, FIELD_LABELS, ISSUE_COPY, METHOD_RULES, OPERATOR_LABELS, SEVERITY_LABELS,
  aiThresholdsText } from './site-health-copy';
import { SiteHealthCustomIssues, customIssuesTurkish } from './site-health-custom-issues';

// Mirrors CRAWL_ISSUES in backend/jobs/site_health.py (site-health-v1).
const CRAWL_ISSUES = ['observed_http_error_candidate', 'observed_redirect_chain_candidate', 'canonical_canonical_target_non_200',
  'canonical_canonical_target_noindex', 'canonical_canonical_target_redirects', 'canonical_canonical_chain',
  'canonical_raw_rendered_disagreement', 'high_variant_count_candidate', 'pagination_variant_candidate',
  'observed_internal_link_http_error_candidate', 'orphan_relative_to_complete_crawl_candidate', 'weakly_connected_candidate',
  'conflicting_raw_hreflang_candidate', 'schema_invalid_syntax_candidate', 'schema_type_shape_issue_observed_candidate',
  'raw_title_missing_candidate', 'raw_title_short_candidate', 'raw_title_excessive_candidate', 'raw_meta_description_missing_candidate',
  'raw_meta_description_short_candidate', 'raw_meta_description_excessive_candidate', 'exact_raw_html_duplicate_candidate',
  'duplicate_raw_title_candidate', 'duplicate_raw_description_candidate',
  // C02.2a/C02.2b, mirrors ai_readiness.ISSUE_TYPES in backend/jobs/ai_readiness.py.
  'ai_js_dependent_content_candidate', 'ai_heavy_raw_html_candidate', 'ai_no_json_ld_candidate', 'ai_stale_last_modified_candidate',
  'ai_llms_txt_missing_candidate'];
// Mirrors ai_readiness.THRESHOLDS in backend/jobs/ai_readiness.py (served as methodology.ai_readiness_thresholds).
const AI_THRESHOLDS = { js_dependent_content: { max_raw_to_rendered_ratio: 0.5, min_added_characters: 500,
  render_completeness: 'complete_for_supplied_html', visible_text_cap_characters: 16000 },
  heavy_raw_html: { min_bytes: 1048576, crawl_fetch_limit_bytes: 2097152 }, no_json_ld: {}, stale_last_modified: { min_age_days: 365 },
  llms_txt: { convention: 'emerging, unofficial (llmstxt.org)', scored: false } };

const at = (day: number) => `2026-11-${String(day).padStart(2, '0')}T10:00:00+00:00`;
function summary(crawl: number, score: number | null, extra: Record<string, unknown> = {}) {
  const band = score === null ? 'not_scored' : score <= 30 ? 'poor' : score <= 70 ? 'needs_work' : score <= 90 ? 'good' : 'excellent';
  return { snapshot_id: crawl + 100, crawl_run_id: crawl, score, band, stored_score: score, stored_band: band, score_exact: true,
    coverage_state: 'complete_for_crawl_scope', pages_evaluated: 20, crawl_completed_at: at(crawl), created_at: at(crawl), ...extra };
}
const methodology = { method_version: 'site-health-v1', formula: 'score = round(100 × Σ_u (1 − max_weight(u)) / pages_evaluated)',
  weights: { error: 1, warning: 0.5, notice: 0 }, bands: [{ max: 30, band: 'poor' }, { max: 70, band: 'needs_work' },
    { max: 90, band: 'good' }, { max: 100, band: 'excellent' }], rules: ['notices weigh 0'], catalog: [], source_family_areas: {} };
function listBody(extra: Record<string, unknown> = {}) {
  return { project_id: 9, method_version: 'site-health-v1', snapshots: [summary(12, 72, { stored_score: 65, stored_band: 'needs_work' }), summary(11, 80)],
    has_more: false, active_suppressions: 1, unscored_crawls: [{ crawl_run_id: 13, crawl_completed_at: at(13), pages_observed: 20,
      page_limit: 25, status: 'succeeded' }], unscored_has_more: false, methodology, ...extra };
}
function issue(issueType: string, area: string, severity: string, extra: Record<string, unknown> = {}) {
  return { issue_type: issueType, area, severity, affected_urls: 1, active_urls: 1, suppressed_urls: 0, unscored_urls: 0,
    urls: ['https://site.example/a'], urls_truncated: false, type_suppressed: false, suppression_counts_exact: true,
    history: [1, 1], change: null, ...extra };
}
function area(score: number | null) {
  return score === null ? { state: 'not_evaluated', score: null, band: 'not_scored' } : { state: 'evaluated', score, band: summary(1, score).band };
}
function detailBody(crawl = 12, extra: Record<string, unknown> = {}) {
  return { project_id: 9, method_version: 'site-health-v1',
    snapshot: summary(crawl, 72, { stored_score: 65, stored_band: 'needs_work', coverage_state: 'partial' }), previous: summary(11, 80),
    coverage: { state: 'partial', reasons: [], pages_attempted: 25, pages_observed: 20, page_limit: 25, pages_evaluated: 20,
      checks_not_run: ['duplicate_raw_title_candidate', 'orphan_relative_to_complete_crawl_candidate'] },
    areas: { crawlability: area(60), https_tls: area(null), international: area(100), performance: area(null),
      internal_links: area(100), schema: area(95), on_page: area(90), ai_readiness: area(null) },
    exact: false, pages_with_errors: 3, pages_with_warnings_only: 4,
    issues: [
      issue('observed_http_error_candidate', 'crawlability', 'error', { affected_urls: 3, active_urls: 3, unscored_urls: 1,
        urls: ['https://site.example/a', 'https://site.example/b', 'javascript:alert(1)'], history: [null, 2, 3],
        change: { new: 2, fixed: 1, not_reevaluated: 1, persisting: 1, exact: false } }),
      issue('raw_title_short_candidate', 'on_page', 'warning', { affected_urls: 2, suppressed_urls: 1 }),
      issue('weakly_connected_candidate', 'internal_links', 'notice', { history: [0, 1],
        change: { new: 0, fixed: 0, not_reevaluated: 0, persisting: 1, exact: true } }),
      issue('raw_meta_description_missing_candidate', 'on_page', 'warning', { type_suppressed: true, active_urls: 0, suppressed_urls: 1 }),
    ],
    fixed_issue_types: [{ issue_type: 'schema_invalid_syntax_candidate', area: 'schema', severity: 'error', fixed_urls: ['https://site.example/a'],
      not_reevaluated_urls: ['https://site.example/b', 'https://site.example/c'], history: [1, 3, 0],
      change: { new: 0, fixed: 1, not_reevaluated: 2, persisting: 0, exact: true } }],
    score_history: [{ crawl_run_id: 10, score: 50, band: 'needs_work', crawl_completed_at: at(10) },
      { crawl_run_id: 11, score: 80, band: 'good', crawl_completed_at: at(11) }, { crawl_run_id: crawl, score: 72, band: 'good', crawl_completed_at: at(crawl) }],
    custom_issues: [], ...extra };
}

// Mirrors grammar() in backend/jobs/site_health_custom.py (C01.5b).
const GRAMMAR = { text_fields: ['url', 'title', 'meta_description', 'canonical_url', 'meta_robots'],
  number_fields: ['status_code', 'title_length', 'meta_description_length', 'h1_count', 'internal_link_count', 'external_link_count',
    'structured_data_count', 'structured_data_error_count', 'redirect_count', 'hreflang_count'],
  text_operators: ['contains', 'not_contains', 'equals', 'is_empty', 'not_empty'], number_operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'],
  valueless_operators: ['is_empty', 'not_empty'], severities: ['error', 'warning', 'notice'], max_conditions: 10, max_text_length: 200,
  max_number: 1_000_000, max_name_length: 80 };
const THIN = [{ field: 'url', operator: 'contains', value: '/blog' }, { field: 'title_length', operator: 'lt', value: 30 }];
function definition(id: number, extra: Record<string, unknown> = {}) {
  return { custom_issue_id: id, name: 'Thin blog titles', severity: 'warning', conditions: THIN, scored: false, created_by: 'you',
    created_at: at(10), ...extra };
}
function customBody(extra: Record<string, unknown> = {}) {
  return { project_id: 9, max_custom_issues: 20, grammar: GRAMMAR, custom_issues: [definition(1),
    definition(2, { name: 'Noindex pages', severity: 'error', conditions: [{ field: 'meta_robots', operator: 'contains', value: 'noindex' }] }),
    definition(3, { name: 'Old filter', severity: 'notice', conditions: [{ field: 'word_count', operator: 'gt', value: 5 }] }),
    definition(4, { name: 'Missing H1', severity: 'error', conditions: [{ field: 'h1_count', operator: 'eq', value: 0 }], created_by: 'another_member' })],
  ...extra };
}
function customRow(id: number, extra: Record<string, unknown> = {}) {
  return { custom_issue_id: id, name: 'Thin blog titles', severity: 'warning', scored: false, state: 'evaluated', conditions: THIN,
    affected_urls: 2, urls: ['https://site.example/blog/a', 'javascript:alert(1)'], urls_truncated: true, history: [null, 3, 2],
    change: { new: 1, fixed: 1, not_reevaluated: 1, persisting: 1, exact: true }, ...extra };
}
/** Detail rows for definitions 1–3; definition 4 has no row yet (saved after this crawl was read). */
const customRows = () => [customRow(1),
  customRow(2, { name: 'Noindex pages', severity: 'error', state: 'no_evaluated_pages', conditions: [{ field: 'meta_robots', operator: 'contains', value: 'noindex' }],
    affected_urls: null, urls: [], urls_truncated: false, history: [null], change: null }),
  customRow(3, { name: 'Old filter', severity: 'notice', state: 'invalid', conditions: null, affected_urls: null, urls: [], urls_truncated: false,
    history: [null, null, null], change: null })];

function suppressionRow(id: number, extra: Record<string, unknown> = {}) {
  return { suppression_id: id, issue_type: 'raw_title_short_candidate', url: 'https://site.example/a', scope: 'url',
    reason: 'Intentional <b>short</b> title', created_by: 'you', created_at: at(12), active: true, revoked_by: null, revoked_at: null, ...extra };
}
function suppressionsBody(extra: Record<string, unknown> = {}) {
  return { project_id: 9, suppressions: [suppressionRow(5),
    suppressionRow(4, { issue_type: 'raw_meta_description_missing_candidate', url: null, scope: 'issue_type', created_by: 'another_member' }),
    suppressionRow(3, { issue_type: 'observed_http_error_candidate', active: false, created_by: null, revoked_by: 'another_member', revoked_at: at(13) })],
  has_more: false, ...extra };
}
const manyUrls = Array.from({ length: 50 }, (_, index) => `https://site.example/new-${String(index).padStart(2, '0')}`);
function compareBody(base = 11, target = 12, extra: Record<string, unknown> = {}) {
  return { project_id: 9, method_version: 'site-health-v1', base: summary(base, 80), target: summary(target, 72), score_change: -8,
    totals: { new: 52, fixed: 1, not_reevaluated: 1, persisting: 1 }, exact: false, max_urls_per_list: 50,
    issue_types: [
      { issue_type: 'observed_http_error_candidate', area: 'crawlability', severity: 'error', base_affected: 2, target_affected: 54,
        state: 'compared', reason: null, exact: false, new: 52, fixed: 1, not_reevaluated: 1, persisting: 1, suppressed_urls: 1,
        new_on_unevaluated_base_urls: 3, new_urls: manyUrls, fixed_urls: ['https://site.example/z'], not_reevaluated_urls: ['https://site.example/y'] },
      { issue_type: 'duplicate_raw_title_candidate', area: 'on_page', severity: 'warning', base_affected: 2, target_affected: 0,
        state: 'not_comparable', reason: 'check_not_run_in_target', exact: false },
      { issue_type: 'raw_meta_description_missing_candidate', area: 'on_page', severity: 'warning', base_affected: 1, target_affected: 1,
        state: 'suppressed', reason: 'issue_type_suppressed', exact: true },
    ], ...extra };
}

/** C23.1e: the four compare keys every Site health write carries, empty when no compare choice was made. */
const NO_COMPARE = { base: null, target: null, pages_base: null, pages_target: null };
function pagesBody(base: number | null, target: number) {
  const side = (crawl: number) => ({ crawl_run_id: crawl, crawl_completed_at: at(crawl), status: 'succeeded', coverage_state: 'complete_for_crawl_scope',
    coverage_reasons: [], pages_attempted: 20, page_limit: 25 });
  return { project_id: 9, method: 'crawl-pages-compare-v1', base: base === null ? null : side(base), target: side(target),
    seeds_match: base === null ? null : true, counts: { new: 1 },
    rows: [{ url: 'https://site.example/new', state: 'new', base: base === null ? null : { observation: 'not_a_page', status_code: 404 },
      target: { observation: 'page', status_code: 200 } }] };
}

function segmentRow(id: number, extra: Record<string, unknown> = {}) {
  return { segment_id: id, name: id === 5 ? 'Blog' : 'Docs', path_prefix: id === 5 ? '/blog' : '/docs', created_by: id === 5 ? 'you' : 'another_member',
    created_at: at(10), ...extra };
}
function segmentsBody(extra: Record<string, unknown> = {}) {
  return { project_id: 9, max_segments: 20, segments: [segmentRow(5), segmentRow(6)], ...extra };
}
/** Reads made for a segment echo it, as the API does; whole-site reads carry no `segment` key. */
const echo = (body: Record<string, unknown>, segment?: number) => segment === undefined ? body : { segment: segmentRow(segment), ...body };

type Options = { role?: string; language?: 'en' | 'tr'; list?: Record<string, unknown>;
  detail?: (crawl: number, segment?: number) => Record<string, unknown>; listStatus?: number; suppressions?: Record<string, unknown>;
  segments?: Record<string, unknown>; segmentsStatus?: number; customIssues?: Record<string, unknown>; customStatus?: number;
  query?: Record<string, string | string[]> };
async function setup(options: Options = {}) {
  const api = {
    productLanguage: vi.fn(async () => options.language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    organizations: vi.fn(async () => ({ status: 200, body: { organizations: [{ id: 7, name: 'Agency', role: options.role ?? 'viewer', is_suspended: false }] } as Record<string, unknown> })),
    projectSiteHealth: vi.fn(async (_organization: number, _project: number, segment?: number) =>
      ({ status: options.listStatus ?? 200, body: echo(options.list ?? listBody(), segment) as Record<string, unknown> })),
    projectSiteHealthDetail: vi.fn(async (_organization: number, _project: number, crawl: number, segment?: number) =>
      ({ status: 200, body: echo((options.detail ?? ((value: number) => detailBody(value)))(crawl, segment), segment) as Record<string, unknown> })),
    projectSiteHealthSegments: vi.fn(async () => ({ status: options.segmentsStatus ?? 200, body: (options.segments ?? segmentsBody()) as Record<string, unknown> })),
    createProjectSiteHealthSegment: vi.fn(async (_organization: number, _project: number, name: string, path: string) =>
      ({ status: 201, body: { project_id: 9, segment: segmentRow(7, { name, path_prefix: path.replace(/\/+$/, '') }) } as Record<string, unknown> })),
    deleteProjectSiteHealthSegment: vi.fn(async (_organization: number, _project: number, id: number) =>
      ({ status: 200, body: { project_id: 9, deleted_segment_id: id } as Record<string, unknown> })),
    buildProjectSiteHealth: vi.fn(async (_organization: number, _project: number, crawl: number) =>
      ({ status: 201, body: { project_id: 9, snapshot: summary(crawl, 90) } as Record<string, unknown> })),
    projectSiteHealthSuppressions: vi.fn(async () => ({ status: 200, body: (options.suppressions ?? suppressionsBody()) as Record<string, unknown> })),
    suppressProjectSiteHealthIssue: vi.fn(async (_organization: number, _project: number, issueType: string, url: string | null, reason: string) =>
      ({ status: 201, body: { project_id: 9, suppression: suppressionRow(6, { issue_type: issueType, url, scope: url === null ? 'issue_type' : 'url', reason }) } as Record<string, unknown> })),
    revokeProjectSiteHealthSuppression: vi.fn(async (_organization: number, _project: number, id: number) =>
      ({ status: 200, body: { project_id: 9, suppression: suppressionRow(id, { active: false, revoked_by: 'you', revoked_at: at(14) }) } as Record<string, unknown> })),
    compareProjectSiteHealth: vi.fn(async (_organization: number, _project: number, base: number, target: number, segment?: number) =>
      ({ status: 200, body: echo(compareBody(base, target), segment) as Record<string, unknown> })),
    projectCrawlPagesCompare: vi.fn(async (_organization: number, _project: number, target: number, base?: number) =>
      ({ status: 200, body: pagesBody(base ?? null, target) as Record<string, unknown> })),
    projectSiteHealthCustomIssues: vi.fn(async () => ({ status: options.customStatus ?? 200,
      body: (options.customIssues ?? customBody({ custom_issues: [] })) as Record<string, unknown> })),
    createProjectSiteHealthCustomIssue: vi.fn(async (_organization: number, _project: number, name: string, severity: string, conditions: unknown[]) =>
      ({ status: 201, body: { project_id: 9, custom_issue: definition(9, { name, severity, conditions }) } as Record<string, unknown> })),
    deleteProjectSiteHealthCustomIssue: vi.fn(async (_organization: number, _project: number, id: number) =>
      ({ status: 200, body: { project_id: 9, deleted_custom_issue_id: id } as Record<string, unknown> })),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable(),
      snapshot: { queryParamMap: convertToParamMap(options.query ?? {}) } } }] });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ProjectSiteHealth);
  fixture.detectChanges();
  await vi.waitFor(() => expect(api.projectSiteHealth).toHaveBeenCalled());
  await settle(fixture);
  return { api, navigate, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const issueItem = (root: HTMLElement, title: string) =>
  Array.from(root.querySelectorAll('.sh-issues > li')).find((item) => item.querySelector('h3')?.textContent?.trim() === title)!;
const customItem = (root: HTMLElement, name: string) =>
  Array.from(root.querySelectorAll('.shc-list > li')).find((item) => item.querySelector('h3')?.textContent?.trim() === name)!;
function enter(fixture: { detectChanges(): void }, element: Element | null, value: string) {
  const control = element as HTMLInputElement | HTMLSelectElement;
  control.value = value; control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input')); fixture.detectChanges();
}

describe('Site health page', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the effective score, band, change, stored score and coverage limits', async () => {
    const { api, root } = await setup();
    expect(api.projectSiteHealth).toHaveBeenCalledWith(7, 9);
    expect(api.projectSiteHealthDetail).toHaveBeenCalledExactlyOnceWith(7, 9, 12);
    // C24.1c: this page's dated method banner (the method version), and only that one.
    expect(root.querySelectorAll('aside.method-notice').length).toBe(1);
    expect(text(root.querySelector('aside.method-notice'))).toContain('site-health-v1');
    const score = root.querySelector('.sh-score')!;
    expect(score.classList).toContain('band-good');
    expect(text(score.querySelector('.sh-score-value'))).toBe('72/ 100');
    expect(text(score)).toContain('Good');
    expect(text(score)).toContain('−8 since the previous crawl');
    expect(text(score)).toContain('Score in the last crawls, oldest first: 50, 80, 72');
    // C24.1b: a closed data summary under the score trend, with one table row per plotted crawl and a trend sentence.
    const summary = score.querySelector('app-data-summary details') as HTMLDetailsElement;
    expect(summary.open).toBe(false);
    expect(text(summary.querySelector('summary'))).toBe('Data summary: Health score in the last crawls');
    expect(Array.from(summary.querySelectorAll('tbody tr')).map((row) => Array.from(row.children).map(text))).toEqual([
      ['Crawl #10', '10 Nov 2026, 10:00 UTC', '50 / 100'], ['Crawl #11', '11 Nov 2026, 10:00 UTC', '80 / 100'],
      ['Crawl #12', '12 Nov 2026, 10:00 UTC', '72 / 100']]);
    expect(text(summary.querySelector('.ds-trend'))).toBe('Rose from 50 (Crawl #10) to 72 (Crawl #12). Lowest 50, highest 80.');
    expect(text(root)).toContain('Score stored when the crawl was scored: 65 / 100.');
    expect(text(root)).toContain('This score is approximate');
    expect(text(Array.from(root.querySelectorAll('.alert-warning')).find((node) => node.querySelector('.alert-title')))).toContain('Duplicate page titles, Pages with no internal links (orphans).');
    expect((root.querySelector('#sh-crawl') as HTMLSelectElement).options.length).toBe(2);
    // C04.2c: the page compare offers scored and unscored crawls, newest first, and asks nothing until submitted.
    const pagePicker = root.querySelector('#cpc-target') as HTMLSelectElement;
    expect(Array.from(pagePicker.options).map((option) => option.value)).toEqual(['13', '12', '11']);
    expect((root.querySelector('#cpc-base') as HTMLSelectElement).value).toBe('12');
  });

  it('never shows 100 for an area that was not evaluated', async () => {
    const { root } = await setup();
    const tiles = Array.from(root.querySelectorAll('.sh-areas li'));
    expect(tiles.length).toBe(AREAS.length);
    const tls = tiles[AREAS.indexOf('https_tls')], international = tiles[AREAS.indexOf('international')];
    expect(text(tls)).toContain('Not evaluated');
    expect(text(tls)).toContain('TLS and Headers pages');
    expect(text(tls.querySelector('.metric-value'))).toBe('—');
    expect(text(international.querySelector('.metric-value'))).toBe('100');
    expect(text(tiles[AREAS.indexOf('ai_readiness')])).toContain('Not evaluated');
  });

  it('keeps AI-readiness checks without evidence apart from whole-site checks and shows the served thresholds', async () => {
    const coverage = { state: 'partial', reasons: [], pages_attempted: 25, pages_observed: 20, page_limit: 25, pages_evaluated: 20,
      checks_not_run: ['ai_js_dependent_content_candidate', 'ai_stale_last_modified_candidate', 'duplicate_raw_title_candidate',
        'orphan_relative_to_complete_crawl_candidate'] };
    const { api, fixture, root } = await setup({ list: listBody({ methodology: { ...methodology, ai_readiness_thresholds: AI_THRESHOLDS } }),
      detail: (crawl) => detailBody(crawl, { coverage, areas: { ...detailBody().areas, ai_readiness: area(75) },
        issues: [issue('ai_heavy_raw_html_candidate', 'ai_readiness', 'warning', { history: [null, 1] }),
          issue('ai_llms_txt_missing_candidate', 'ai_readiness', 'notice', { unscored_urls: 1, history: [null, 1],
            urls: ['https://site.example/llms.txt'] })] }) });
    const partial = Array.from(root.querySelectorAll('.alert-warning')).find((node) => node.querySelector('.alert-title'));
    expect(text(partial)).toContain('Duplicate page titles, Pages with no internal links (orphans).');
    expect(text(partial)).not.toContain('JavaScript');
    expect(text(root)).toContain('Checks without the evidence they need in this crawl did not run, so no issue is assumed: '
      + 'Main content appears only after JavaScript runs, Old Last-Modified date.');
    const tile = Array.from(root.querySelectorAll('.sh-areas li'))[AREAS.indexOf('ai_readiness')];
    expect(text(tile.querySelector('.metric-value'))).toBe('75');
    const heavy = issueItem(root, 'Very large HTML document');
    expect(text(heavy)).toContain('Only the HTML is measured, not images or scripts.');
    expect(text(heavy)).toContain('Affected URLs in the last crawls, oldest first: not run, 1');
    const llms = issueItem(root, 'No llms.txt file (emerging convention)');
    expect(text(llms)).toContain('emerging, unofficial convention');
    expect(text(llms)).toContain('https://site.example/llms.txt');
    expect(text(llms)).toContain('A site-level file, not a page: listed, never scored.');
    expect(text(llms)).not.toContain('on pages this crawl did not evaluate');
    const method = text(root.querySelector('.sh-method'));
    expect(method).toContain('llms.txt is an emerging, unofficial convention');
    expect(method).toContain('under 50% of the text a complete browser render shows and the render adds at least 500 characters');
    expect(method).toContain('raw HTML of 1 MB (1,048,576 bytes) or more');
    expect(method).toContain('more than 365 days before the crawl saw the page');
    expect(method).toContain('Invalid JSON-LD stays a Structured data issue');

    api.compareProjectSiteHealth.mockResolvedValueOnce({ status: 200, body: compareBody(11, 12, { issue_types: [
      { issue_type: 'ai_heavy_raw_html_candidate', area: 'ai_readiness', severity: 'warning', base_affected: 0, target_affected: 1,
        state: 'not_comparable', reason: 'check_not_run_in_base', exact: false },
      ...compareBody().issue_types] }) as never });
    (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.compareProjectSiteHealth).toHaveBeenCalled());
    await settle(fixture);
    const rows = Array.from(root.querySelectorAll('.sh-compare > li')).map(text);
    expect(rows.find((row) => row.includes('Very large HTML document'))).toContain(
      'Not comparable: this check had no evidence in the first crawl, or that crawl was scored before the check existed.');
    expect(rows.find((row) => row.includes('Duplicate page titles'))).toContain('this check needs a complete crawl');

    // Served thresholds are the only source of the numbers; anything malformed leaves the line out.
    expect(aiThresholdsText(AI_THRESHOLDS, 'tr')).toContain('metnin %50 kadarından azını');
    expect(aiThresholdsText(AI_THRESHOLDS, 'tr')).toContain('1 MB (1.048.576 bayt)');
    for (const bad of [undefined, null, [], {}, { ...AI_THRESHOLDS, stale_last_modified: { min_age_days: '365' } },
      { ...AI_THRESHOLDS, js_dependent_content: { max_raw_to_rendered_ratio: 2, min_added_characters: 500 } }]) {
      expect(aiThresholdsText(bad, 'en')).toBeNull();
    }
    expect([...EVIDENCE_CHECKS].every((name) => CRAWL_ISSUES.includes(name))).toBe(true);
  });

  it('shows no threshold line when the methodology does not serve one', async () => {
    const { root } = await setup();
    expect(text(root.querySelector('.sh-method'))).not.toContain('AI-readiness thresholds');
  });

  it('renders issue copy, change counts, lower bounds, gaps and untrusted URLs as text', async () => {
    const { root } = await setup();
    const http = issueItem(root, 'Pages return an HTTP error');
    expect(text(http)).toContain('3 affected URLs');
    expect(text(http)).toContain('at least +2 new');
    expect(text(http)).toContain('at least 1 fixed');
    expect(text(http)).toContain('at least 1 not re-evaluated');
    expect(text(http)).toContain('1 on pages this crawl did not evaluate');
    expect(text(http)).toContain('Search engines drop pages that answer with a 4xx or 5xx status');
    expect(text(http)).toContain('Restore the page, or redirect it (301)');
    expect(text(http)).toContain('Affected URLs in the last crawls, oldest first: not run, 2, 3');
    expect(http.querySelectorAll('.sh-spark polyline').length).toBe(1);
    expect(http.querySelectorAll('.sh-spark circle').length).toBe(2);
    expect(http.querySelector('.sh-urls a')).toBeNull();
    expect(Array.from(http.querySelectorAll('.sh-urls li > span:first-child')).map((item) => item.getAttribute('lang'))).toEqual(['', '', '']);
    expect(text(http.querySelector('.sh-urls'))).toContain('javascript:alert(1)');

    const short = issueItem(root, 'Page title is very short');
    expect(short.querySelector('.sh-change')).toBeNull();
    expect(text(short)).toContain('1 affected URL · 1 suppressed');
    expect(text(short)).not.toContain('No change');
    expect(text(issueItem(root, 'Pages with very few internal links'))).toContain('No change since the previous crawl');
    const suppressed = issueItem(root, 'Missing meta description');
    expect(suppressed.classList).toContain('is-suppressed');
    expect(text(suppressed)).toContain('Suppressed for this project: listed, not scored.');

    const fixed = root.querySelector('.sh-fixed')!;
    expect(text(fixed)).toContain('Structured data cannot be parsed');
    expect(text(fixed)).toContain('1 fixed');
    expect(text(fixed)).toContain('2 not re-evaluated');
  });

  it('filters issues by severity and area', async () => {
    const { component, fixture, root } = await setup();
    component.severityFilter.set('warning'); fixture.detectChanges();
    expect(Array.from(root.querySelectorAll('.sh-issues h3')).map(text)).toEqual(['Page title is very short', 'Missing meta description']);
    component.severityFilter.set('all'); component.areaFilter.set('internal_links'); fixture.detectChanges();
    expect(Array.from(root.querySelectorAll('.sh-issues h3')).map(text)).toEqual(['Pages with very few internal links']);
    component.areaFilter.set('schema'); fixture.detectChanges();
    expect(text(root.querySelector('.sh-issues'))).toContain('No issue matches these filters');
  });

  it('C23.1: restores the crawl, segment and filters from the link and writes only ids and fixed choices back', async () => {
    const { api, navigate, fixture, root } = await setup({ query: { crawl: '11', segment: '5', severity: 'bogus', area: 'internal_links' } });
    expect(api.projectSiteHealth).toHaveBeenCalledWith(7, 9, 5);
    expect(api.projectSiteHealthDetail).toHaveBeenCalledWith(7, 9, 11, 5);
    expect((root.querySelector('#sh-segment') as HTMLSelectElement).value).toBe('5');
    expect((root.querySelector('#sh-severity') as HTMLSelectElement).value).toBe('all');
    expect(Array.from(root.querySelectorAll('.sh-issues h3')).map(text)).toEqual(['Pages with very few internal links']);
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '11', segment: '5', severity: null, area: 'internal_links',
      ...NO_COMPARE }, queryParamsHandling: 'merge', replaceUrl: true }));
    enter(fixture, root.querySelector('#sh-severity'), 'warning');
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '11', segment: '5', severity: 'warning', area: 'internal_links',
      ...NO_COMPARE }, queryParamsHandling: 'merge', replaceUrl: true }));
    for (const call of navigate.mock.calls) {
      for (const value of Object.values((call[1] as { queryParams: Record<string, string | null> }).queryParams)) expect(value === null || /^[a-z0-9_]+$/.test(value)).toBe(true);
    }
  });

  it('C23.1: ignores a malformed or stale link and falls back to the latest crawl, whole site and all issues', async () => {
    const { api, navigate, component } = await setup({ query: { crawl: '999', segment: '-3', severity: ['error', 'warning'], area: 'schema' } });
    expect(api.projectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(api.projectSiteHealthDetail).toHaveBeenCalledExactlyOnceWith(7, 9, 12);
    expect(component.severityFilter()).toBe('all');
    expect(component.areaFilter()).toBe('all');
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '12', segment: null, severity: null, area: null,
      ...NO_COMPARE }, queryParamsHandling: 'merge', replaceUrl: true }));
  });

  it('C23.1e: restores and runs both compares from the link once, keeps the page pair across a reload and writes choices back', async () => {
    const { api, navigate, fixture, root } = await setup({ query: { base: '12', target: '11', pages_base: '11', pages_target: '13' } });
    await settle(fixture);
    expect(api.compareProjectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9, 12, 11);
    expect(text(root.querySelector('.sh-compare-crawls'))).toBe('First crawl: 12 Nov 2026, 10:00 UTC · Second crawl: 11 Nov 2026, 10:00 UTC');
    expect((root.querySelector('#sh-base') as HTMLSelectElement).value).toBe('12');
    expect((root.querySelector('#sh-target') as HTMLSelectElement).value).toBe('11');
    // The page compare sends the earlier crawl (lower in the newest-first list) as base.
    expect(api.projectCrawlPagesCompare).toHaveBeenCalledExactlyOnceWith(7, 9, 13, 11);
    expect(root.querySelector('.cpc-sides')).not.toBeNull();
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '12', segment: null, severity: null, area: null,
      base: '12', target: '11', pages_base: '11', pages_target: '13' } }));

    // A segment change reloads the page: the score compare starts over, the whole-site page pair is kept, nothing runs again.
    enter(fixture, root.querySelector('#sh-segment'), '5');
    await settle(fixture);
    expect(api.compareProjectSiteHealth).toHaveBeenCalledOnce();
    expect(api.projectCrawlPagesCompare).toHaveBeenCalledOnce();
    expect((root.querySelector('#cpc-base') as HTMLSelectElement).value).toBe('11');
    expect((root.querySelector('#cpc-target') as HTMLSelectElement).value).toBe('13');
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '12', segment: '5', severity: null, area: null,
      base: null, target: null, pages_base: '11', pages_target: '13' } }));

    // Choices are written back; picking the other side's crawl swaps the two.
    enter(fixture, root.querySelector('#sh-target'), '11');
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: expect.objectContaining({ base: '12', target: '11' }) }));
    enter(fixture, root.querySelector('#cpc-target'), '12');
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: expect.objectContaining({ pages_base: '11', pages_target: '12' }) }));
    expect(api.compareProjectSiteHealth).toHaveBeenCalledOnce();
    expect(api.projectCrawlPagesCompare).toHaveBeenCalledOnce();
  });

  it('C23.1e: never reads a stale, unscored or equal compare pair from a link and cleans it from the address', async () => {
    const { api, navigate, root } = await setup({ query: { base: '13', target: '999', pages_base: '12', pages_target: '12' } });
    expect(api.compareProjectSiteHealth).not.toHaveBeenCalled();
    expect(api.projectCrawlPagesCompare).not.toHaveBeenCalled();
    expect((root.querySelector('#sh-target') as HTMLSelectElement).value).toBe('12');
    expect((root.querySelector('#cpc-target') as HTMLSelectElement).value).toBe('12');
    expect((root.querySelector('#cpc-base') as HTMLSelectElement).value).toBe('11');
    expect(navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: { crawl: '12', segment: null, severity: null, area: null,
      base: null, target: null, pages_base: null, pages_target: '12' } }));

    // One linked side is enough: the other keeps its default and the pair is compared.
    TestBed.resetTestingModule();
    const fresh = await setup({ query: { base: '11', target: ['11', '12'] } });
    await settle(fresh.fixture);
    expect(fresh.api.compareProjectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9, 11, 12);
    expect(fresh.navigate).toHaveBeenLastCalledWith([], expect.objectContaining({ queryParams: expect.objectContaining({ base: '11', target: null }) }));
  });

  it('switches crawls and keeps a missing previous crawl without change counts', async () => {
    const { api, fixture, root } = await setup({ detail: (crawl) => crawl === 11
      ? detailBody(11, { snapshot: summary(11, 80), previous: null, exact: true, fixed_issue_types: [],
        coverage: { state: 'complete_for_crawl_scope', checks_not_run: [] }, score_history: [{ crawl_run_id: 11, score: 80, band: 'good', crawl_completed_at: at(11) }],
        issues: [issue('raw_title_short_candidate', 'on_page', 'warning', { history: [1] })] })
      : detailBody(crawl) });
    const select = root.querySelector('#sh-crawl') as HTMLSelectElement;
    select.value = '11'; select.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 11);
    expect(text(root.querySelector('.sh-score-value'))).toBe('80/ 100');
    expect(text(root.querySelector('.sh-score'))).not.toContain('since the previous crawl');
    expect(root.querySelector('.sh-change')).toBeNull();
    expect(root.querySelector('.sh-spark')).toBeNull();
    expect(text(root)).not.toContain('Partial crawl');
    expect(text(root)).not.toContain('approximate');
  });

  it('hides score calculation from viewers', async () => {
    const { root } = await setup({ role: 'member' });
    expect(text(root)).toContain('Completed crawls without a score');
    expect(text(root)).toContain('An owner or admin can calculate a score for these crawls.');
    expect(root.querySelector('.sh-unscored button')).toBeNull();
  });

  it('lets an owner calculate a score for an unscored crawl and opens it', async () => {
    const { api, component, fixture, root } = await setup({ role: 'owner' });
    api.projectSiteHealth.mockResolvedValueOnce({ status: 200, body: listBody({ snapshots: [summary(13, 90), ...listBody()['snapshots'] as unknown[]],
      unscored_crawls: [] }) });
    (root.querySelector('.sh-unscored button') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(api.buildProjectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9, 13));
    await settle(fixture);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 13);
    expect(component.selected()).toBe(13);
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('Health score calculated for this crawl.');
    expect(root.querySelector('.sh-unscored')).toBeNull();
  });

  it('explains a refused calculation without changing the page', async () => {
    const { api, fixture, root } = await setup({ role: 'admin' });
    api.buildProjectSiteHealth.mockResolvedValueOnce({ status: 403, body: { errors: [{ message: 'Site health is unavailable.' }] } as never });
    (root.querySelector('.sh-unscored button') as HTMLButtonElement).click();
    await settle(fixture);
    expect(text(root.querySelector('p[role="alert"]'))).toBe('Only owners and admins can calculate a health score.');
    expect(api.projectSiteHealth).toHaveBeenCalledTimes(1);
    api.buildProjectSiteHealth.mockResolvedValueOnce({ status: 409, body: {} as never });
    (root.querySelector('.sh-unscored button') as HTMLButtonElement).click();
    await settle(fixture);
    expect(text(root.querySelector('p[role="alert"]'))).toContain('no score was stored');
  });

  it('shows empty states and an unscored crawl as not scored, never as clean', async () => {
    const empty = await setup({ list: listBody({ snapshots: [], unscored_crawls: [] }) });
    expect(text(empty.root.querySelector('.empty-state'))).toContain('No health score yet');
    expect(empty.root.querySelector('.empty-state a')?.getAttribute('href')).toBe('/app/first-audit/7/9');
    expect(empty.root.querySelector('app-setup-preview figure[data-shape="score"] figcaption')?.textContent).toContain('not your data');
    expect(empty.api.projectSiteHealthDetail).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    const none = await setup({ list: listBody({ snapshots: [summary(12, null)] }),
      detail: () => detailBody(12, { snapshot: summary(12, null, { pages_evaluated: 0 }), previous: null, issues: [], fixed_issue_types: [],
        score_history: [{ crawl_run_id: 12, score: null, band: 'not_scored', crawl_completed_at: at(12) }] }) });
    expect(text(none.root.querySelector('.sh-score-value'))).toBe('—');
    expect(text(none.root.querySelector('.sh-score'))).toContain('Not scored');
    expect(text(none.root.querySelector('.sh-score'))).toContain('This is not a clean result.');
    expect(text(none.root.querySelector('#sh-crawl option'))).toContain('not scored');
    // C24.1b: in the score trend's data summary an unscored crawl is a labelled gap, never a zero.
    TestBed.resetTestingModule();
    const gap = await setup({ list: listBody({ snapshots: [summary(12, null)] }),
      detail: () => detailBody(12, { snapshot: summary(12, null, { pages_evaluated: 0 }), previous: summary(11, 80), issues: [], fixed_issue_types: [],
        score_history: [{ crawl_run_id: 11, score: 80, band: 'good', crawl_completed_at: at(11) },
          { crawl_run_id: 12, score: null, band: 'not_scored', crawl_completed_at: at(12) }] }) });
    const gapSummary = gap.root.querySelector('.sh-score app-data-summary')!;
    expect(Array.from(gapSummary.querySelectorAll('tbody tr')).map((row) => text(row.lastElementChild))).toEqual(['80 / 100', 'Not scored']);
    expect(text(gapSummary.querySelector('.ds-trend'))).toBe('Only one row has a value: 80 (Crawl #11). 1 of 2 rows have no value: a gap, not zero.');
  });

  it('C24.1b2: lists the issue and custom-issue histories in one closed data summary per list, by crawl, with gaps and trends', async () => {
    const issues = [issue('observed_http_error_candidate', 'crawlability', 'error', { history: [null, 2, 3] }),
      issue('raw_title_short_candidate', 'on_page', 'warning', { history: [4, 4, 1] }),
      issue('weakly_connected_candidate', 'internal_links', 'notice', { history: [1, 1, 1] }),
      issue('raw_meta_description_missing_candidate', 'on_page', 'warning', { history: [3] }),
      // A segment count past the stored URL cut-off is a lower bound: "at least" and no trend direction.
      issue('raw_title_excessive_candidate', 'on_page', 'notice', { affected_exact: false, active_urls: 4, history: [1, 2, 4] })];
    const cells = (node: Element | null) => Array.from(node?.querySelectorAll('tbody tr') ?? []).map((row) => Array.from(row.children).map(text));
    const title = (name: string) => ISSUE_COPY[name].en.title;
    const { root, fixture } = await setup({ role: 'member', customIssues: customBody(),
      detail: (crawl) => detailBody(crawl, { issues, custom_issues: customRows() }) });
    const summary = root.querySelector('[aria-labelledby="sh-issues-title"] app-data-summary details') as HTMLDetailsElement;
    expect(summary.open).toBe(false);
    expect(text(summary.querySelector('summary'))).toBe('Data summary: Affected URLs per issue in the last crawls');
    expect(Array.from(summary.querySelectorAll('thead th')).map(text)).toEqual(['Issue', 'Crawl #10', 'Crawl #11', 'Crawl #12', 'Trend']);
    // A check that did not run is a labelled gap, never a zero; an issue without a sparkline (one crawl) has no row.
    expect(cells(summary)).toEqual([[title('observed_http_error_candidate'), 'not run', '2', '3', 'Rose: 2 → 3'],
      [title('raw_title_short_candidate'), '4', '4', '1', 'Fell: 4 → 1'], [title('weakly_connected_candidate'), '1', '1', '1', 'Same: 1 → 1'],
      [title('raw_title_excessive_candidate'), '1', '2', 'at least 4', 'Lower bound: no trend']]);
    expect(text(summary.querySelector('.ds-trend'))).toContain('“not run” means the check did not run in that crawl: a gap, not zero.');
    expect(text(summary.querySelector('.ds-trend'))).toContain('a count marked “at least” is a lower bound and gets no trend.');
    // The table follows the issue filters like the list above it.
    enter(fixture, root.querySelector('#sh-severity'), 'error');
    expect(cells(root.querySelector('[aria-labelledby="sh-issues-title"] app-data-summary'))).toEqual([[title('observed_http_error_candidate'), 'not run', '2', '3', 'Rose: 2 → 3']]);
    // Custom issues: only evaluated rows with a sparkline; a crawl without evaluated pages is a labelled gap.
    const custom = root.querySelector('[aria-labelledby="shc-title"] app-data-summary details') as HTMLDetailsElement;
    expect(custom.open).toBe(false);
    expect(text(custom.querySelector('summary'))).toBe('Data summary: Matching URLs per custom issue in the last crawls');
    expect(Array.from(custom.querySelectorAll('thead th')).map(text)).toEqual(['Custom issue', 'Crawl #10', 'Crawl #11', 'Crawl #12', 'Trend']);
    expect(cells(custom)).toEqual([['Thin blog titles', 'no evaluated page', '3', '2', 'Fell: 3 → 2']]);
    expect(custom.querySelector('tbody th')?.getAttribute('lang')).toBe('');
    TestBed.resetTestingModule();
    const turkish = await setup({ role: 'member', language: 'tr', customIssues: customBody(),
      detail: (crawl) => detailBody(crawl, { issues, custom_issues: customRows() }) });
    const trSummary = turkish.root.querySelector('[aria-labelledby="sh-issues-title"] app-data-summary')!;
    expect(text(trSummary.querySelector('summary'))).toBe('Veri özeti: Son taramalarda sorun başına etkilenen URL sayısı');
    expect(Array.from(trSummary.querySelectorAll('thead th')).map(text)).toEqual(['Sorun', 'Tarama #10', 'Tarama #11', 'Tarama #12', 'Eğilim']);
    expect(cells(trSummary)[0].slice(1)).toEqual(['çalışmadı', '2', '3', 'Yükseldi: 2 → 3']);
    expect(cells(trSummary)[3].slice(1)).toEqual(['1', '2', 'en az 4', 'Alt sınır: eğilim yok']);
    expect(text(trSummary.querySelector('.ds-trend'))).toContain('bu bir boşluktur, sıfır değildir');
    const trCustom = turkish.root.querySelector('[aria-labelledby="shc-title"] app-data-summary')!;
    expect(text(trCustom.querySelector('summary'))).toBe('Veri özeti: Son taramalarda özel sorun başına eşleşen URL sayısı');
    expect(cells(trCustom)).toEqual([['Thin blog titles', 'değerlendirilen sayfa yok', '3', '2', 'Düştü: 3 → 2']]);
    expect(text(trCustom.querySelector('.ds-trend'))).toContain('bu bir boşluktur, sıfır değildir');
    // A history whose length differs from the score history would mislabel the crawl columns, so there is no table.
    TestBed.resetTestingModule();
    const uneven = await setup({ detail: (crawl) => detailBody(crawl) });
    expect(uneven.root.querySelector('[aria-labelledby="sh-issues-title"] app-data-summary')).toBeNull();
  });

  it('treats malformed or foreign responses as unavailable', async () => {
    const foreign = await setup({ list: listBody({ project_id: 8 }) });
    expect(text(foreign.root.querySelector('p[role="alert"]'))).toBe('Site health is unavailable for this project.');
    expect(foreign.api.projectSiteHealthDetail).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    const broken = await setup({ detail: (crawl) => detailBody(crawl, { issues: [issue('raw_title_short_candidate', 'on_page', 'warning', { history: [-1, 2] })] }) });
    expect(text(broken.root.querySelector('p[role="alert"]'))).toContain("This crawl's health score is unavailable.");
    expect(broken.root.querySelector('.sh-score')).toBeNull();
    TestBed.resetTestingModule();
    const other = await setup({ detail: () => detailBody(99) });
    expect(other.root.querySelector('.sh-score')).toBeNull();
    TestBed.resetTestingModule();
    const denied = await setup({ listStatus: 404 });
    expect(text(denied.root.querySelector('p[role="alert"]'))).toBe('Site health is unavailable for this project.');
  });

  it('shows suppressions and the compare form to viewers without manager controls', async () => {
    const { api, root } = await setup({ role: 'member' });
    expect(api.projectSiteHealthSuppressions).toHaveBeenCalledExactlyOnceWith(7, 9);
    const rows = Array.from(root.querySelectorAll('.sh-suppressions > li'));
    expect(rows.map((row) => text(row.querySelector('.status-pill')))).toEqual(['Active', 'Active', 'Revoked']);
    expect(text(rows[0])).toContain('Page title is very short');
    expect(text(rows[0])).toContain('One URL');
    expect(text(rows[0].querySelector('.sh-supp-url'))).toBe('https://site.example/a');
    expect(text(rows[0].querySelector('.sh-reason'))).toBe('Intentional <b>short</b> title');
    expect(rows[0].querySelector('.sh-reason b')).toBeNull();
    expect(text(rows[0])).toContain('Suppressed by you');
    expect(text(rows[1])).toContain('Whole issue type');
    expect(text(rows[1])).toContain('Suppressed by another member');
    expect(rows[1].querySelector('.sh-supp-url')).toBeNull();
    expect(text(rows[2])).toContain('Suppressed by a former member');
    expect(text(rows[2])).toContain('Revoked by another member');
    expect(text(issueItem(root, 'Page title is very short').querySelector('.sh-urls'))).toContain('https://site.example/a suppressed');
    expect(text(issueItem(root, 'Pages return an HTTP error').querySelector('.sh-urls'))).not.toContain('suppressed');
    expect(root.querySelector('.sh-issues button, .sh-suppressions button, .sh-suppress')).toBeNull();
    expect(root.querySelector('#sh-base')).not.toBeNull();
    expect(text(root)).not.toContain('Use “Suppress”');
    TestBed.resetTestingModule();
    const viewer = await setup();
    expect(viewer.root.querySelectorAll('.sh-suppressions > li').length).toBe(3);
    expect(viewer.root.querySelector('#sh-base')).not.toBeNull();
    expect(viewer.root.querySelector('.sh-issues button, .sh-suppressions button, .sh-suppress')).toBeNull();
  });

  it('shows suppressions as unavailable, never as none, when they fail to load', async () => {
    const { root } = await setup({ suppressions: suppressionsBody({ project_id: 8 }) });
    expect(text(root.querySelector('[aria-labelledby="sh-supp-title"]'))).toContain('Suppressions are unavailable right now.');
    expect(text(root)).not.toContain('No issue is suppressed in this project');
    TestBed.resetTestingModule();
    const empty = await setup({ role: 'owner', suppressions: suppressionsBody({ suppressions: [] }) });
    expect(text(empty.root.querySelector('.sh-suppressions'))).toContain('No issue is suppressed in this project');
    expect(text(empty.root.querySelector('.sh-suppressions'))).toContain('Use “Suppress”');
  });

  it('lets an owner suppress a whole issue type or one URL with a required reason, then refreshes in place', async () => {
    const { api, component, fixture, root } = await setup({ role: 'owner' });
    expect(issueItem(root, 'Missing meta description').querySelector('button')).toBeNull();
    const open = issueItem(root, 'Pages return an HTTP error').querySelector('button') as HTMLButtonElement;
    expect(open.getAttribute('aria-label')).toBe('Suppress: Pages return an HTTP error');
    open.click(); await settle(fixture);
    expect(document.activeElement?.id).toBe('sh-scope-0');
    const form = () => issueItem(root, 'Pages return an HTTP error').querySelector('form.sh-suppress') as HTMLFormElement;
    const options = Array.from((form().querySelector('#sh-scope-0') as HTMLSelectElement).options).map((option) => option.value);
    expect(options).toEqual(['', 'https://site.example/a', 'https://site.example/b', 'javascript:alert(1)']);
    expect((form().querySelector('#sh-reason-0') as HTMLTextAreaElement).maxLength).toBe(500);
    const submit = form().querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const reason = form().querySelector('textarea') as HTMLTextAreaElement;
    reason.value = '   '; reason.dispatchEvent(new Event('input')); fixture.detectChanges();
    expect(submit.disabled).toBe(true);
    form().dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture);
    expect(api.suppressProjectSiteHealthIssue).not.toHaveBeenCalled();
    expect(text(form().querySelector('[role="alert"]'))).toBe('Give a reason for this suppression.');
    reason.value = '  Retired section, kept on purpose  '; reason.dispatchEvent(new Event('input')); fixture.detectChanges();
    expect(submit.disabled).toBe(false);
    form().dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.suppressProjectSiteHealthIssue).toHaveBeenCalledExactlyOnceWith(7, 9, 'observed_http_error_candidate', null, 'Retired section, kept on purpose'));
    await settle(fixture);
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('This issue type is suppressed and left out of the score.');
    expect(api.projectSiteHealth).toHaveBeenCalledTimes(2);
    expect(api.projectSiteHealthDetail).toHaveBeenCalledTimes(2);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12);
    expect(api.projectSiteHealthSuppressions).toHaveBeenCalledTimes(2);
    expect(root.querySelector('form.sh-suppress')).toBeNull();
    expect(document.activeElement?.id).toBe('sh-suppress-0');
    expect(component.detail()).not.toBeNull();

    (issueItem(root, 'Pages return an HTTP error').querySelector('button') as HTMLButtonElement).click(); fixture.detectChanges();
    const scope = form().querySelector('select') as HTMLSelectElement;
    scope.value = 'https://site.example/b'; scope.dispatchEvent(new Event('change'));
    const note = form().querySelector('textarea') as HTMLTextAreaElement;
    note.value = 'Login page'; note.dispatchEvent(new Event('input')); fixture.detectChanges();
    form().dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.suppressProjectSiteHealthIssue).toHaveBeenLastCalledWith(7, 9, 'observed_http_error_candidate', 'https://site.example/b', 'Login page'));
    await settle(fixture);
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('This URL is suppressed for this issue and left out of the score.');
  });

  it('explains refused suppressions and keeps the form open', async () => {
    const { api, fixture, root } = await setup({ role: 'admin' });
    (issueItem(root, 'Pages return an HTTP error').querySelector('button') as HTMLButtonElement).click(); fixture.detectChanges();
    const form = root.querySelector('form.sh-suppress') as HTMLFormElement;
    const reason = form.querySelector('textarea') as HTMLTextAreaElement;
    reason.value = 'Intentional'; reason.dispatchEvent(new Event('input')); fixture.detectChanges();
    api.suppressProjectSiteHealthIssue.mockResolvedValueOnce({ status: 403, body: { errors: [] } as never });
    form.dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture);
    expect(text(form.querySelector('[role="alert"]'))).toBe('Only owners and admins can suppress issues.');
    expect(api.projectSiteHealthSuppressions).toHaveBeenCalledTimes(1);
    api.suppressProjectSiteHealthIssue.mockResolvedValueOnce({ status: 409, body: { errors: [] } as never });
    form.dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture);
    expect(text(root.querySelector('form.sh-suppress [role="alert"]'))).toBe('This issue is already suppressed. The list of suppressions has been refreshed.');
    expect(api.projectSiteHealthSuppressions).toHaveBeenCalledTimes(2);
    expect(api.projectSiteHealth).toHaveBeenCalledTimes(1);
    api.suppressProjectSiteHealthIssue.mockResolvedValueOnce({ status: 400, body: { errors: [] } as never });
    form.dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture);
    expect(text(root.querySelector('form.sh-suppress [role="alert"]'))).toContain('The suppression was not saved.');
    api.suppressProjectSiteHealthIssue.mockResolvedValueOnce({ status: 201, body: { project_id: 8, suppression: suppressionRow(6) } as never });
    form.dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture);
    expect(text(root.querySelector('form.sh-suppress [role="alert"]'))).toBe('The suppression could not be saved. Try again.');
    expect(root.querySelector('p[role="status"].alert-success')).toBeNull();
    (Array.from(form.querySelectorAll('button')).find((button) => text(button) === 'Cancel') as HTMLButtonElement).click();
    await settle(fixture);
    expect(root.querySelector('form.sh-suppress')).toBeNull();
    expect(document.activeElement?.id).toBe('sh-suppress-0');
  });

  it('lets a manager revoke an active suppression and handles 403 and 404', async () => {
    const { api, fixture, root } = await setup({ role: 'owner' });
    const buttons = () => Array.from(root.querySelectorAll('.sh-suppressions button')) as HTMLButtonElement[];
    expect(buttons().length).toBe(2);
    expect(buttons()[0].getAttribute('aria-label')).toBe('Revoke: Page title is very short · https://site.example/a');
    expect(buttons()[1].getAttribute('aria-label')).toBe('Revoke: Missing meta description');
    api.revokeProjectSiteHealthSuppression.mockResolvedValueOnce({ status: 403, body: { errors: [] } as never });
    buttons()[0].click(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-supp-title"] p[role="alert"]'))).toBe('Only owners and admins can revoke a suppression.');
    expect(api.projectSiteHealth).toHaveBeenCalledTimes(1);
    api.revokeProjectSiteHealthSuppression.mockResolvedValueOnce({ status: 404, body: { errors: [] } as never });
    buttons()[0].click(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-supp-title"] p[role="alert"]'))).toBe('This suppression is no longer active. The page has been refreshed.');
    expect(api.projectSiteHealth).toHaveBeenCalledTimes(2);
    buttons()[1].click();
    await vi.waitFor(() => expect(api.revokeProjectSiteHealthSuppression).toHaveBeenLastCalledWith(7, 9, 4));
    await settle(fixture);
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('Suppression revoked. The issue counts in the score again.');
    expect(api.projectSiteHealth).toHaveBeenCalledTimes(3);
    expect(api.projectSiteHealthSuppressions).toHaveBeenCalledTimes(3);
  });

  it('compares two different scored crawls with lower bounds, non-comparable and suppressed types', async () => {
    const { api, fixture, root } = await setup();
    const base = root.querySelector('#sh-base') as HTMLSelectElement, target = root.querySelector('#sh-target') as HTMLSelectElement;
    expect(base.value).toBe('11');
    expect(target.value).toBe('12');
    (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.compareProjectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9, 11, 12));
    await settle(fixture);
    const summaryCard = root.querySelector('.sh-compare-summary')!;
    expect(text(summaryCard.querySelector('.sh-compare-crawls'))).toBe('First crawl: 11 Nov 2026, 10:00 UTC · Second crawl: 12 Nov 2026, 10:00 UTC');
    expect(text(summaryCard)).toContain('80 / 100 → 72 / 100');
    expect(text(summaryCard)).toContain('−8 points');
    expect(text(summaryCard)).toContain('at least +52 new');
    expect(text(summaryCard)).toContain('at least 1 persisting');
    expect(text(summaryCard)).toContain('these counts are lower bounds');
    const rows = Array.from(root.querySelectorAll('.sh-compare > li'));
    expect(rows.length).toBe(3);
    expect(text(rows[0])).toContain('at least +52 new');
    expect(text(rows[0])).toContain('at least 1 fixed');
    expect(text(rows[0])).toContain('1 suppressed URL is left out.');
    expect(text(rows[0])).toContain('3 new URLs were not evaluated in the first crawl');
    expect(text(rows[0])).toContain('New URLs (52)');
    expect(text(rows[0])).toContain('Only the first 50 URLs are listed.');
    expect(rows[0].querySelectorAll('.sh-urls li').length).toBe(52);
    expect(text(rows[1])).toContain('Duplicate page titles');
    expect(text(rows[1])).toContain('Not comparable: this check needs a complete crawl and did not run in the second crawl.');
    expect(text(rows[1])).not.toMatch(/\d+ (new|fixed)/);
    expect(text(rows[2])).toContain('Suppressed for this project, so not compared.');
    expect(text(rows[2])).not.toContain('at least');

    // Picking the crawl the other side shows swaps the two; both sides never name the same crawl.
    target.value = '11'; target.dispatchEvent(new Event('change')); fixture.detectChanges();
    expect(target.value).toBe('11');
    expect(base.value).toBe('12');
    // The earlier result no longer matches the selects, so it is gone until Compare runs again.
    expect(root.querySelector('.sh-compare-summary')).toBeNull();
    (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.compareProjectSiteHealth).toHaveBeenLastCalledWith(7, 9, 12, 11));
    await settle(fixture);
    expect(text(root.querySelector('.sh-compare-crawls'))).toBe('First crawl: 12 Nov 2026, 10:00 UTC · Second crawl: 11 Nov 2026, 10:00 UTC');

    // A comparison built on the defaults is dropped when the crawl on screen changes the defaults.
    const crawl = root.querySelector('#sh-crawl') as HTMLSelectElement;
    crawl.value = '11'; crawl.dispatchEvent(new Event('change')); await settle(fixture);
    expect(root.querySelector('.sh-compare-summary')).not.toBeNull();
    TestBed.resetTestingModule();
    const fresh = await setup();
    (fresh.root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fresh.fixture);
    expect(fresh.root.querySelector('.sh-compare-summary')).not.toBeNull();
    const freshCrawl = fresh.root.querySelector('#sh-crawl') as HTMLSelectElement;
    freshCrawl.value = '11'; freshCrawl.dispatchEvent(new Event('change')); await settle(fresh.fixture);
    expect(fresh.root.querySelector('.sh-compare-summary')).toBeNull();
    expect((fresh.root.querySelector('#sh-target') as HTMLSelectElement).value).toBe('11');
  });

  it('rejects foreign or refused comparisons', async () => {
    const { api, fixture, root } = await setup();
    const submit = () => (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    api.compareProjectSiteHealth.mockResolvedValueOnce({ status: 200, body: compareBody(11, 12, { project_id: 8 }) as never });
    submit(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-compare-title"] [role="alert"]'))).toBe('The comparison is unavailable. Try again.');
    expect(root.querySelector('.sh-compare-summary')).toBeNull();
    api.compareProjectSiteHealth.mockResolvedValueOnce({ status: 200, body: compareBody(10, 12) as never });
    submit(); await settle(fixture);
    expect(root.querySelector('.sh-compare-summary')).toBeNull();
    api.compareProjectSiteHealth.mockResolvedValueOnce({ status: 404, body: {} as never });
    submit(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-compare-title"] [role="alert"]'))).toBe('One of these crawls no longer has a stored score. Refresh the page.');
    api.compareProjectSiteHealth.mockResolvedValueOnce({ status: 409, body: {} as never });
    submit(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-compare-title"] [role="alert"]'))).toBe('These crawls cannot be compared.');
    TestBed.resetTestingModule();
    const single = await setup({ list: listBody({ snapshots: [summary(12, 72)] }) });
    expect(single.root.querySelector('#sh-base')).toBeNull();
  });

  it('scores a chosen segment with its own notes and lower bounds, keeps it on refresh and compares inside it', async () => {
    const { api, fixture, root } = await setup({ role: 'member', detail: (crawl, segment) => segment === undefined ? detailBody(crawl)
      : detailBody(crawl, { snapshot: summary(crawl, 70, { stored_score: 65, pages_evaluated: 4 }), segment_counts_exact: false,
        issues: [issue('observed_http_error_candidate', 'crawlability', 'error', { affected_urls: 3, active_urls: 3, affected_exact: false,
          urls: ['https://site.example/blog/a'], urls_truncated: true, change: { new: 0, fixed: 0, not_reevaluated: 0, persisting: 0, exact: false } })] }) });
    const select = root.querySelector('#sh-segment') as HTMLSelectElement;
    expect(Array.from(select.options).map(text)).toEqual(['Whole site', 'Blog · /blog', 'Docs · /docs']);
    expect(select.value).toBe('');
    expect(root.querySelector('.sh-segment-note')).toBeNull();
    const list = root.querySelector('.sh-segments')!;
    expect(Array.from(list.querySelectorAll('h3')).map(text)).toEqual(['Blog', 'Docs']);
    expect(text(list)).toContain('Created by you');
    expect(text(list)).toContain('Created by another member');
    expect(root.querySelector('.sh-segments button, .sh-segment-form')).toBeNull();

    select.value = '5'; select.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9, 5);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12, 5);
    expect((root.querySelector('#sh-segment') as HTMLSelectElement).value).toBe('5');
    expect(document.activeElement?.id).toBe('sh-segment');
    expect(text(root.querySelector('.sh-segment-note'))).toContain('Segment: Blog (/blog) Scores, issues and comparisons on this page count only pages');
    expect(text(root.querySelector('.sh-score'))).toContain('Segment: Blog');
    expect(text(root.querySelector('.sh-score-value'))).toBe('70/ 100');
    expect(text(root)).toContain("This segment's score without suppressions: 65 / 100.");
    expect(text(root)).not.toContain('Score stored when the crawl was scored');
    expect(text(root)).toContain('Some issue counts in this segment are lower bounds');
    expect(text(root.querySelector('.sh-facts .metric-value'))).toBe('4');
    const http = issueItem(root, 'Pages return an HTTP error');
    expect(text(http)).toContain('at least 3 affected URLs');
    expect(text(http)).toContain('Affected URLs (at least 3)');
    expect(text(http)).toContain('the URLs of this segment among them are listed');
    expect(text(http)).toContain('Change since the previous crawl unknown');
    expect(text(http)).not.toContain('No change since the previous crawl');
    expect(text(root.querySelector('.sh-segments'))).toContain('Shown above');

    (Array.from(root.querySelectorAll('button')).find((button) => text(button) === 'Refresh') as HTMLButtonElement).click();
    await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9, 5);
    (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.compareProjectSiteHealth).toHaveBeenLastCalledWith(7, 9, 11, 12, 5));
    await settle(fixture);
    expect(text(root.querySelector('.sh-compare-segment'))).toBe('Segment: Blog (/blog)');

    const back = root.querySelector('#sh-segment') as HTMLSelectElement;
    back.value = ''; back.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12);
    expect(root.querySelector('.sh-segment-note')).toBeNull();
    expect(root.querySelector('.sh-compare-summary')).toBeNull();
    expect(text(root)).toContain('Score stored when the crawl was scored: 65 / 100.');
  });

  it('rejects a segment echo that does not match and falls back to the whole site when the segment is gone', async () => {
    const { api, fixture, root } = await setup();
    const choose = async (value: string) => {
      const select = root.querySelector('#sh-segment') as HTMLSelectElement;
      select.value = value; select.dispatchEvent(new Event('change')); await settle(fixture);
    };
    api.projectSiteHealth.mockResolvedValueOnce({ status: 200, body: echo(listBody(), 6) as never });
    await choose('5');
    expect(text(root.querySelector('p[role="alert"]'))).toBe('Site health is unavailable for this project.');
    expect(root.querySelector('.sh-score')).toBeNull();
    await (fixture.componentInstance as ProjectSiteHealth).load();
    await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9, 5);
    expect(root.querySelector('.sh-score')).not.toBeNull();
    api.projectSiteHealthDetail.mockResolvedValueOnce({ status: 200, body: detailBody(12) as never });
    await choose('6');
    expect(text(root.querySelector('p[role="alert"]'))).toContain("This crawl's health score is unavailable.");
    api.projectSiteHealth.mockResolvedValueOnce({ status: 404, body: { errors: [] } as never });
    await choose('5');
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('That segment no longer exists. The whole site is shown.');
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9);
    expect((root.querySelector('#sh-segment') as HTMLSelectElement).value).toBe('');
    expect(root.querySelector('.sh-segment-note')).toBeNull();
    TestBed.resetTestingModule();
    const stray = await setup({ list: listBody({ segment: segmentRow(5) }) });
    expect(text(stray.root.querySelector('p[role="alert"]'))).toBe('Site health is unavailable for this project.');
    TestBed.resetTestingModule();
    const failed = await setup({ segmentsStatus: 500 });
    expect(text(failed.root.querySelector('[aria-labelledby="sh-seg-title"]'))).toContain('Segments are unavailable right now.');
    expect(text(failed.root)).not.toContain('No segment is saved');
    expect(Array.from((failed.root.querySelector('#sh-segment') as HTMLSelectElement).options).map(text)).toEqual(['Whole site']);
    expect(failed.root.querySelector('.sh-score')).not.toBeNull();
  });

  it('lets an owner add and delete segments and explains refusals', async () => {
    const { api, component, fixture, root } = await setup({ role: 'owner' });
    const form = () => root.querySelector('form.sh-segment-form') as HTMLFormElement;
    const fill = (name: string, path: string) => {
      for (const [id, value] of [['#sh-seg-name', name], ['#sh-seg-path', path]] as const) {
        const input = form().querySelector(id) as HTMLInputElement; input.value = value; input.dispatchEvent(new Event('input'));
      }
      fixture.detectChanges();
    };
    const submit = async () => { form().dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture); };
    expect(text(form())).toContain('2 / 20');
    expect((form().querySelector('#sh-seg-name') as HTMLInputElement).maxLength).toBe(80);
    expect((form().querySelector('#sh-seg-path') as HTMLInputElement).maxLength).toBe(200);
    expect((form().querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    fill('Guides', 'guides');
    await submit();
    expect(api.createProjectSiteHealthSegment).not.toHaveBeenCalled();
    expect(text(form().querySelector('[role="alert"]'))).toBe('A URL path starts with /, for example /blog.');
    fill('  Guides ', ' /guides/ ');
    await submit();
    expect(api.createProjectSiteHealthSegment).toHaveBeenCalledExactlyOnceWith(7, 9, 'Guides', '/guides/');
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('Segment saved. Choose it under “Segment” to score only its pages.');
    expect(api.projectSiteHealthSegments).toHaveBeenCalledTimes(2);
    expect(component.segmentName()).toBe('');
    expect((form().querySelector('#sh-seg-path') as HTMLInputElement).value).toBe('');
    fill('Blog again', '/blog');
    api.createProjectSiteHealthSegment.mockResolvedValueOnce({ status: 409, body: { errors: [] } as never });
    await submit();
    expect(text(form().querySelector('[role="alert"]'))).toBe('A segment with this path already exists. The list of segments has been refreshed.');
    expect(api.projectSiteHealthSegments).toHaveBeenCalledTimes(3);
    api.createProjectSiteHealthSegment.mockResolvedValueOnce({ status: 400, body: { errors: [] } as never });
    await submit();
    expect(text(form().querySelector('[role="alert"]'))).toContain('The segment was not saved.');
    api.createProjectSiteHealthSegment.mockResolvedValueOnce({ status: 403, body: { errors: [] } as never });
    await submit();
    expect(text(form().querySelector('[role="alert"]'))).toBe('Only owners and admins can manage segments.');
    api.createProjectSiteHealthSegment.mockResolvedValueOnce({ status: 201, body: { project_id: 8, segment: segmentRow(7) } as never });
    await submit();
    expect(text(form().querySelector('[role="alert"]'))).toBe('The segment could not be saved. Try again.');

    const deleteButton = (name: string) => Array.from(root.querySelectorAll('.sh-segments button'))
      .find((button) => button.getAttribute('aria-label')?.startsWith(`Delete segment: ${name}`)) as HTMLButtonElement;
    expect(deleteButton('Docs').getAttribute('aria-label')).toBe('Delete segment: Docs · /docs');
    api.deleteProjectSiteHealthSegment.mockResolvedValueOnce({ status: 403, body: { errors: [] } as never });
    deleteButton('Docs').click(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-seg-title"] p[role="alert"]'))).toBe('Only owners and admins can manage segments.');
    api.deleteProjectSiteHealthSegment.mockResolvedValueOnce({ status: 404, body: { errors: [] } as never });
    deleteButton('Docs').click(); await settle(fixture);
    expect(text(root.querySelector('[aria-labelledby="sh-seg-title"] p[role="alert"]'))).toBe('This segment no longer exists. The list of segments has been refreshed.');
    deleteButton('Docs').click(); await settle(fixture);
    expect(api.deleteProjectSiteHealthSegment).toHaveBeenLastCalledWith(7, 9, 6);
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('Segment deleted. Stored scores are unchanged.');
    expect(document.activeElement?.id).toBe('sh-seg-title');

    const select = root.querySelector('#sh-segment') as HTMLSelectElement;
    select.value = '5'; select.dispatchEvent(new Event('change')); await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9, 5);
    // A suppression made while a segment is shown refreshes the segment's numbers, not the whole site's.
    (issueItem(root, 'Pages return an HTTP error').querySelector('.sh-actions button') as HTMLButtonElement).click(); fixture.detectChanges();
    expect(text(root.querySelector('form.sh-suppress'))).toContain('It applies to the whole project, not only this segment.');
    const reason = root.querySelector('form.sh-suppress textarea') as HTMLTextAreaElement;
    reason.value = 'Intentional'; reason.dispatchEvent(new Event('input')); fixture.detectChanges();
    (root.querySelector('form.sh-suppress') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(api.suppressProjectSiteHealthIssue).toHaveBeenCalled());
    await settle(fixture);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9, 5);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12, 5);
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('This issue type is suppressed and left out of the score.');
    expect(text(root)).not.toContain('could not be refreshed');
    deleteButton('Blog').click(); await settle(fixture);
    expect(api.deleteProjectSiteHealthSegment).toHaveBeenLastCalledWith(7, 9, 5);
    expect(api.projectSiteHealth).toHaveBeenLastCalledWith(7, 9);
    expect(component.segmentId()).toBeNull();
    expect(text(root.querySelector('p[role="status"].alert-success'))).toBe('Segment deleted. The whole site is shown.');
    expect(document.activeElement?.id).toBe('sh-seg-title');

    TestBed.resetTestingModule();
    const full = await setup({ role: 'admin', segments: segmentsBody({ max_segments: 2 }) });
    expect(full.root.querySelector('form.sh-segment-form')).toBeNull();
    expect(text(full.root.querySelector('[aria-labelledby="sh-seg-title"]'))).toContain('This project has the most segments allowed. Delete one to add another. (2 / 2)');
    TestBed.resetTestingModule();
    const none = await setup({ role: 'owner', segments: segmentsBody({ segments: [] }) });
    expect(text(none.root.querySelector('.sh-segments'))).toContain('No segment is saved in this project');
    expect(text(none.root.querySelector('.sh-segments'))).toContain('Add one below');
  });

  it('reads zero counts behind a truncated list as unknown, never as no change', async () => {
    const { api, fixture, root } = await setup({ detail: (crawl) => detailBody(crawl, { issues: [issue('weakly_connected_candidate', 'internal_links', 'notice',
      { urls_truncated: true, change: { new: 0, fixed: 0, not_reevaluated: 0, persisting: 0, exact: false } })] }) });
    expect(text(issueItem(root, 'Pages with very few internal links'))).toContain('Change since the previous crawl unknown');
    expect(text(issueItem(root, 'Pages with very few internal links'))).not.toContain('No change since');
    api.compareProjectSiteHealth.mockResolvedValueOnce({ status: 200, body: compareBody(11, 12, { totals: { new: 0, fixed: 0, not_reevaluated: 0, persisting: 0 },
      issue_types: [{ issue_type: 'weakly_connected_candidate', area: 'internal_links', severity: 'notice', base_affected: 100, target_affected: 100,
        state: 'compared', reason: null, exact: false, new: 0, fixed: 0, not_reevaluated: 0, persisting: 0, suppressed_urls: 0,
        new_on_unevaluated_base_urls: 0, new_urls: [], fixed_urls: [], not_reevaluated_urls: [] }] }) as never });
    (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    const row = root.querySelector('.sh-compare > li')!;
    expect(text(row)).toContain('Counts unknown: this issue stores only its first URLs');
    expect(text(row)).not.toMatch(/at least \+?0/);
    expect(text(root.querySelector('.sh-compare-summary'))).not.toMatch(/at least \+?0/);
  });

  it('lists custom issues for the crawl on screen, unscored, with honest counts and no manager controls for a member', async () => {
    const { api, root } = await setup({ role: 'member', customIssues: customBody(), detail: (crawl) => detailBody(crawl, { custom_issues: customRows() }) });
    expect(api.projectSiteHealthCustomIssues).toHaveBeenCalledExactlyOnceWith(7, 9);
    const section = root.querySelector('[aria-labelledby="shc-title"]')!;
    expect(text(section)).toContain('They never change the score, are not part of the crawl comparison and cannot be suppressed.');
    expect(Array.from(section.querySelectorAll('.shc-list > li h3')).map(text)).toEqual(['Thin blog titles', 'Noindex pages', 'Old filter', 'Missing H1']);
    const thin = customItem(root, 'Thin blog titles');
    expect(text(thin.querySelector('.status-pill'))).toBe('Warning');
    expect(text(thin)).toContain('Not scored');
    expect(Array.from(thin.querySelectorAll('.shc-conds li')).map(text)).toEqual(['URL contains “/blog”', 'Title length (characters) < less than 30']);
    expect(text(thin)).toContain('2 matching URLs in this crawl');
    expect(text(thin)).toContain('+1 new');
    expect(text(thin)).toContain('1 fixed');
    expect(text(thin)).toContain('1 not re-evaluated');
    expect(text(thin)).toContain('Matching URLs in the last crawls, oldest first: no evaluated page, 3, 2');
    expect(thin.querySelectorAll('.shc-spark polyline').length).toBe(1);
    expect(thin.querySelector('.shc-urls a')).toBeNull();
    expect(Array.from(thin.querySelectorAll('.shc-urls li')).map((item) => item.getAttribute('lang'))).toEqual(['', '']);
    expect(text(thin.querySelector('.shc-urls'))).toContain('javascript:alert(1)');
    expect(text(thin)).toContain('Only the first 2 URLs are listed.');
    expect(text(thin)).toContain('Created by you');
    const noindex = customItem(root, 'Noindex pages');
    expect(text(noindex)).toContain('No page was evaluated in this crawl, so there is no count. This is not a clean result.');
    expect(text(noindex)).not.toContain('matching URL');
    const old = customItem(root, 'Old filter');
    expect(text(old)).toContain('Unavailable: this saved definition no longer fits the supported filters');
    expect(old.querySelector('.shc-conds')).toBeNull();
    expect(text(customItem(root, 'Missing H1'))).toContain('Results for the crawl on screen are not loaded.');
    expect(text(customItem(root, 'Missing H1'))).toContain('Created by another member');
    expect(text(customItem(root, 'Missing H1'))).not.toContain('0 matching');
    expect(section.querySelector('button, form')).toBeNull();
    expect(text(section)).not.toContain('Add one below');
    // Custom issues never reach the score, the issue list or compare.
    expect(text(root.querySelector('.sh-issues'))).not.toContain('Thin blog titles');
    expect(text(root.querySelector('.sh-method'))).toContain('Custom issues are your own saved filters');
  });

  it('keeps custom results when the saved list is unavailable, refuses malformed rows and follows the segment', async () => {
    const failed = await setup({ role: 'owner', customStatus: 500, detail: (crawl) => detailBody(crawl, { custom_issues: customRows() }) });
    const section = () => failed.root.querySelector('[aria-labelledby="shc-title"]')!;
    expect(text(section())).toContain('Saved custom issues are unavailable right now. The score above is not affected.');
    expect(text(section())).not.toContain('No custom issue is saved');
    expect(text(customItem(failed.root, 'Thin blog titles'))).toContain('2 matching URLs in this crawl');
    expect(section().querySelector('button, form')).toBeNull();
    TestBed.resetTestingModule();
    const foreign = await setup({ role: 'owner', customIssues: customBody({ project_id: 8 }) });
    expect(text(foreign.root.querySelector('[aria-labelledby="shc-title"]'))).toContain('Saved custom issues are unavailable right now.');
    expect(foreign.root.querySelector('form.shc-form')).toBeNull();
    TestBed.resetTestingModule();
    const empty = await setup({ role: 'viewer' });
    expect(text(empty.root.querySelector('.shc-list'))).toContain('No custom issue is saved in this project');
    expect(text(empty.root.querySelector('.shc-list'))).toContain('An owner or admin can add custom issues.');
    for (const bad of [customRow(1, { affected_urls: null }), customRow(1, { scored: true }), customRow(1, { state: 'invalid' }), customRow(1, { severity: 'critical' })]) {
      TestBed.resetTestingModule();
      const broken = await setup({ detail: (crawl) => detailBody(crawl, { custom_issues: [bad] }) });
      expect(text(broken.root.querySelector('p[role="alert"]'))).toContain("This crawl's health score is unavailable.");
      expect(broken.root.querySelector('.sh-score')).toBeNull();
    }
    TestBed.resetTestingModule();
    const missing = await setup({ detail: (crawl) => { const body = detailBody(crawl) as Record<string, unknown>; delete body['custom_issues']; return body; } });
    expect(missing.root.querySelector('.sh-score')).toBeNull();

    TestBed.resetTestingModule();
    const segmented = await setup({ role: 'member', customIssues: customBody(), detail: (crawl, segment) => detailBody(crawl, { custom_issues: segment === undefined ? customRows()
      : [customRow(1, { state: 'no_evaluated_pages', affected_urls: null, urls: [], urls_truncated: false, change: null })] }) });
    enter(segmented.fixture, segmented.root.querySelector('#sh-segment'), '5');
    await settle(segmented.fixture);
    expect(segmented.api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12, 5);
    const scoped = segmented.root.querySelector('[aria-labelledby="shc-title"]')!;
    expect(text(scoped)).toContain('Only pages of the segment shown above are counted: Blog');
    expect(text(customItem(segmented.root, 'Thin blog titles'))).toContain('No page of this segment was evaluated in this crawl, so there is no count.');
    expect(text(customItem(segmented.root, 'Noindex pages'))).toContain('Results for the crawl on screen are not loaded.');
  });

  it('lets an owner build a custom issue from the served grammar and save it', async () => {
    const { api, component, fixture, root } = await setup({ role: 'owner' });
    const form = () => root.querySelector('form.shc-form') as HTMLFormElement;
    const submit = async () => { form().dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture); };
    const alert = () => text(form().querySelector('[role="alert"]'));
    expect(form().getAttribute('aria-labelledby')).toBe('shc-form-title');
    expect(text(form())).toContain('0 / 20');
    expect(text(form())).toContain('1 / 10');
    expect((form().querySelector('#shc-name') as HTMLInputElement).maxLength).toBe(80);
    expect((form().querySelector('#shc-severity') as HTMLSelectElement).value).toBe('warning');
    const field = (index: number) => form().querySelector(`#shc-field-${index}`) as HTMLSelectElement;
    const operator = (index: number) => form().querySelector(`#shc-op-${index}`) as HTMLSelectElement;
    const value = (index: number) => form().querySelector(`#shc-value-${index}`) as HTMLInputElement | null;
    expect(field(0).value).toBe('url');
    expect(Array.from(field(0).querySelectorAll('optgroup')).map((group) => group.getAttribute('label'))).toEqual(['Text', 'Number']);
    expect(field(0).options.length).toBe(15);
    expect(Array.from(operator(0).options).map(text)).toEqual(['contains', 'does not contain', 'is exactly', 'is empty', 'is not empty']);
    expect(form().querySelector('label[for="shc-value-0"]')?.textContent?.trim()).toBe('Text');
    expect(value(0)!.maxLength).toBe(200);
    expect((form().querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(form().querySelector('[aria-label^="Remove condition"]')).toBeNull();

    enter(fixture, form().querySelector('#shc-name'), '  Thin blog titles ');
    await submit();
    expect(api.createProjectSiteHealthCustomIssue).not.toHaveBeenCalled();
    expect(alert()).toBe('Enter a value for every condition that needs one.');
    enter(fixture, value(0), '/blog');

    const add = () => Array.from(form().querySelectorAll('button')).find((button) => text(button) === 'Add condition') as HTMLButtonElement;
    add().click(); await settle(fixture);
    expect(document.activeElement?.id).toBe('shc-field-1');
    enter(fixture, value(1), 'stale text');
    // Moving to a number field resets the operator and the value.
    enter(fixture, field(1), 'title_length');
    expect(Array.from(operator(1).options).map((option) => option.value)).toEqual(GRAMMAR.number_operators);
    expect(operator(1).value).toBe('eq');
    expect(value(1)!.value).toBe('');
    expect(value(1)!.getAttribute('inputmode')).toBe('numeric');
    expect(form().querySelector('label[for="shc-value-1"]')?.textContent?.trim()).toBe('Whole number');
    enter(fixture, operator(1), 'lt');
    enter(fixture, value(1), '3.5');
    await submit();
    expect(alert()).toBe('Enter a whole number from 0 to 1,000,000 for each number condition.');
    enter(fixture, value(1), '1000001');
    await submit();
    expect(alert()).toBe('Enter a whole number from 0 to 1,000,000 for each number condition.');
    enter(fixture, value(1), ' 30 ');

    add().click(); await settle(fixture);
    enter(fixture, operator(2), 'is_empty');
    expect(value(2)).toBeNull();
    // A field of the same kind keeps the operator.
    enter(fixture, field(2), 'meta_robots');
    expect(operator(2).value).toBe('is_empty');
    add().click(); await settle(fixture);
    expect(text(form())).toContain('4 / 10');
    (form().querySelector('[aria-label="Remove condition 4"]') as HTMLButtonElement).click(); await settle(fixture);
    expect(form().querySelector('#shc-field-3')).toBeNull();
    enter(fixture, form().querySelector('#shc-severity'), 'error');
    await submit();
    expect(api.createProjectSiteHealthCustomIssue).toHaveBeenCalledExactlyOnceWith(7, 9, 'Thin blog titles', 'error', [
      { field: 'url', operator: 'contains', value: '/blog' }, { field: 'title_length', operator: 'lt', value: 30 },
      { field: 'meta_robots', operator: 'is_empty', value: null }]);
    const section = root.querySelector('[aria-labelledby="shc-title"]')!;
    expect(text(section.querySelector('p[role="status"].alert-success'))).toBe('Custom issue saved. It is listed for every scored crawl and never changes the score.');
    expect(api.projectSiteHealthCustomIssues).toHaveBeenCalledTimes(2);
    expect(api.projectSiteHealthDetail).toHaveBeenCalledTimes(2);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12);
    expect(component.detail()).not.toBeNull();
    expect((form().querySelector('#shc-name') as HTMLInputElement).value).toBe('');
    expect(form().querySelector('#shc-field-1')).toBeNull();
    expect(document.activeElement?.id).toBe('shc-title');

    // The add button stops at the served maximum.
    for (let index = 1; index < 10; index++) { add().click(); fixture.detectChanges(); }
    expect(form().querySelectorAll('.shc-cond').length).toBe(10);
    expect(add().disabled).toBe(true);
  });

  it('explains refused custom issue saves and deletes and hides the form at the cap', async () => {
    const { api, fixture, root } = await setup({ role: 'admin', customIssues: customBody(), detail: (crawl) => detailBody(crawl, { custom_issues: customRows() }) });
    const form = () => root.querySelector('form.shc-form') as HTMLFormElement;
    const submit = async () => { form().dispatchEvent(new Event('submit', { cancelable: true })); await settle(fixture); };
    const alert = () => text(form().querySelector('[role="alert"]'));
    enter(fixture, form().querySelector('#shc-name'), 'Thin blog titles');
    enter(fixture, form().querySelector('#shc-value-0'), '/x');
    api.createProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 409, body: { errors: [] } as never });
    await submit();
    expect(alert()).toBe('A custom issue with this name already exists. The list of custom issues has been refreshed.');
    expect(api.projectSiteHealthCustomIssues).toHaveBeenCalledTimes(2);
    expect(api.projectSiteHealthDetail).toHaveBeenCalledTimes(1);
    api.createProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 400, body: { errors: [] } as never });
    await submit();
    expect(alert()).toContain('The custom issue was not saved.');
    api.createProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 403, body: { errors: [] } as never });
    await submit();
    expect(alert()).toBe('Only owners and admins can manage custom issues.');
    api.createProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 201, body: { project_id: 8, custom_issue: definition(9) } as never });
    await submit();
    expect(alert()).toBe('The custom issue could not be saved. Try again.');
    expect(root.querySelector('[aria-labelledby="shc-title"] p[role="status"].alert-success')).toBeNull();
    expect(text(form())).toContain('4 / 20');

    const remove = (name: string) => customItem(root, name).querySelector('button') as HTMLButtonElement;
    expect(remove('Thin blog titles').getAttribute('aria-label')).toBe('Delete custom issue: Thin blog titles');
    expect(remove('Old filter')).not.toBeNull();
    const listAlert = () => text(root.querySelector('[aria-labelledby="shc-title"] > p[role="alert"]'));
    api.deleteProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 403, body: { errors: [] } as never });
    remove('Old filter').click(); await settle(fixture);
    expect(listAlert()).toBe('Only owners and admins can manage custom issues.');
    expect(api.projectSiteHealthDetail).toHaveBeenCalledTimes(1);
    api.deleteProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 404, body: { errors: [] } as never });
    remove('Old filter').click(); await settle(fixture);
    expect(listAlert()).toBe('This custom issue no longer exists. The list of custom issues has been refreshed.');
    expect(api.projectSiteHealthDetail).toHaveBeenCalledTimes(2);
    api.deleteProjectSiteHealthCustomIssue.mockResolvedValueOnce({ status: 200, body: { project_id: 8, deleted_custom_issue_id: 3 } as never });
    remove('Old filter').click(); await settle(fixture);
    expect(listAlert()).toBe('The custom issue could not be deleted. Try again.');
    remove('Old filter').click(); await settle(fixture);
    expect(api.deleteProjectSiteHealthCustomIssue).toHaveBeenLastCalledWith(7, 9, 3);
    expect(text(root.querySelector('[aria-labelledby="shc-title"] p[role="status"].alert-success'))).toBe('Custom issue deleted. Scores are unchanged.');
    expect(api.projectSiteHealthDetail).toHaveBeenCalledTimes(3);
    expect(api.projectSiteHealthDetail).toHaveBeenLastCalledWith(7, 9, 12);
    expect(document.activeElement?.id).toBe('shc-title');

    TestBed.resetTestingModule();
    const full = await setup({ role: 'owner', customIssues: customBody({ max_custom_issues: 4 }) });
    expect(full.root.querySelector('form.shc-form')).toBeNull();
    expect(text(full.root.querySelector('[aria-labelledby="shc-title"]'))).toContain('This project has the most custom issues allowed. Delete one to add another. (4 / 4)');
  });

  it('has Turkish for every interface string and every catalogued issue', async () => {
    const seen = new Set<string>();
    const original = ProjectSiteHealth.prototype.t;
    vi.spyOn(ProjectSiteHealth.prototype, 't').mockImplementation(function (this: ProjectSiteHealth, value: string) {
      seen.add(value); return original.call(this, value);
    });
    const seenCustom = new Set<string>();
    const originalCustom = SiteHealthCustomIssues.prototype.t;
    vi.spyOn(SiteHealthCustomIssues.prototype, 't').mockImplementation(function (this: SiteHealthCustomIssues, value: string) {
      seenCustom.add(value); return originalCustom.call(this, value);
    });
    const { root, fixture } = await setup({ role: 'owner', language: 'tr', customIssues: customBody(),
      detail: (crawl) => detailBody(crawl, { custom_issues: customRows() }) });
    const custom = root.querySelector('[aria-labelledby="shc-title"]')!;
    expect(text(custom.querySelector('h2'))).toBe('Özel sorunlar');
    // C24.1b: the score trend's data summary follows the page language.
    const scoreSummary = root.querySelector('.sh-score app-data-summary')!;
    expect(text(scoreSummary.querySelector('summary'))).toBe('Veri özeti: Son taramalardaki sağlık puanı');
    expect(text(scoreSummary.querySelector('.ds-trend'))).toBe('Yükseldi. İlk değer: 50 (Tarama #10). Son değer: 72 (Tarama #12). En düşük: 50, en yüksek: 80.');
    expect(Array.from(customItem(root, 'Thin blog titles').querySelectorAll('.shc-conds li')).map(text))
      .toEqual(['URL içerir “/blog”', 'Başlık uzunluğu (karakter) < küçük 30']);
    enter(fixture, custom.querySelector('#shc-field-0'), 'status_code');
    expect(text(custom.querySelector('label[for="shc-value-0"]'))).toBe('Tam sayı');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(text(root.querySelector('h1'))).toBe('Site sağlığı');
    expect(text(root)).toContain('Sayfalar HTTP hatası döndürüyor');
    expect(text(root)).toContain('Değerlendirilmedi');
    (root.querySelector('.sh-issues .sh-actions button') as HTMLButtonElement).click();
    (root.querySelector('[aria-labelledby="sh-compare-title"] form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    expect(text(root.querySelector('form.sh-suppress'))).toContain('Gerekçe (zorunlu)');
    expect(text(root.querySelector('.sh-compare'))).toContain('Karşılaştırılamaz');
    expect(text(root.querySelector('.sh-suppressions'))).toContain('Bastıran: siz');
    expect(text(root.querySelector('.sh-segments'))).toContain('Oluşturan: siz');
    const segment = root.querySelector('#sh-segment') as HTMLSelectElement;
    expect(text(segment.options[0])).toBe('Tüm site');
    segment.value = '5'; segment.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(text(root.querySelector('.sh-segment-note'))).toContain('Bölüm: Blog (/blog)');
    TestBed.resetTestingModule();
    await setup({ role: 'viewer', language: 'tr', list: listBody({ snapshots: [], unscored_crawls: [] }) });
    TestBed.resetTestingModule();
    await setup({ role: 'viewer', language: 'tr', list: listBody({ snapshots: [] }) });
    for (const message of ['Only owners and admins can calculate a health score.', 'This crawl is no longer available for scoring. Refresh the page.',
      'The crawl evidence is unavailable or changed, so no score was stored.', 'The health score could not be calculated. Try again.',
      'Health score calculated for this crawl.', 'Site health is unavailable for this project.', 'Choose a valid organization and project.',
      "This crawl's health score is unavailable. Try again or choose another crawl.", "Loading this crawl's health score.",
      'Loading site health for this project.', 'No issue matches these filters', 'No issues found on the evaluated pages',
      'Only the pages and checks this crawl covered are included; areas marked “not evaluated” were not checked.',
      'Coverage unknown', 'Date unknown', 'No check for this area ran in this crawl.', 'No description is available for this issue type yet.',
      'The first', 'URLs in alphabetical order are stored for each issue.', 'affected URL', 'not run',
      'Calculate a score for one of the completed crawls below.', 'The 20 most recent scored crawls are listed.',
      'No page was evaluated in this crawl, so there is no score. This is not a clean result.', 'Partial',
      'The 20 most recent crawls without a score are listed.', 'not scored', 'Complete for the crawl scope',
      'Some numbers could not be refreshed. Refresh the page.', 'Give a reason for this suppression.',
      'This issue type is suppressed and left out of the score.', 'This URL is suppressed for this issue and left out of the score.',
      'This issue is already suppressed. The list of suppressions has been refreshed.', 'Only owners and admins can suppress issues.',
      'The suppression was not saved. Choose this issue or one of its page URLs, give a reason of up to 500 characters, and keep fewer than 500 active suppressions.',
      'The suppression could not be saved. Try again.', 'Suppression revoked. The issue counts in the score again.',
      'This suppression is no longer active. The page has been refreshed.', 'Only owners and admins can revoke a suppression.',
      'The suppression could not be revoked. Try again.', 'Choose two different scored crawls.',
      'One of these crawls no longer has a stored score. Refresh the page.', 'These crawls cannot be compared.',
      'The comparison is unavailable. Try again.', 'Comparing the two crawls.', 'No issue changed between these crawls', 'No score change',
      'Not comparable: this check needs a complete crawl and did not run in the first crawl.',
      'Not comparable: this check needs a complete crawl and did not run in either crawl.',
      'Suppressions are unavailable right now. The scores above still leave suppressed issues out.',
      'No issue is suppressed in this project', 'Use “Suppress” on an issue that is intentional for this site.',
      'The 200 most recent suppressions are listed.', 'Loading suppressions.', 'suppressed URLs are left out.',
      'new URL was not evaluated in the first crawl, so it may not be new.',
      'No page of this segment was evaluated in this crawl, so the segment has no score. This is not a clean result.',
      "Suppressed issues are left out of this score. This segment's score without suppressions:",
      'Some issue counts in this segment are lower bounds: each issue stores only its first URLs in alphabetical order, and a URL past that cut-off cannot be placed in a segment.',
      'Change since the previous crawl unknown: this issue stores only its first URLs.',
      'Each issue stores only its first URLs in alphabetical order; the URLs of this segment among them are listed.',
      'It applies to the whole project, not only this segment.',
      'Counts unknown: this issue stores only its first URLs, and its changes fall past that cut-off.',
      'Segments are unavailable right now. The whole-site score above is not affected.', 'Shown above',
      'An owner or admin can add segments.', 'This project has the most segments allowed. Delete one to add another.',
      'Loading segments.', 'That segment no longer exists. The whole site is shown.', 'Enter a name and a URL path such as /blog.',
      'A URL path starts with /, for example /blog.', 'Segment saved. Choose it under “Segment” to score only its pages.',
      'A segment with this path already exists. The list of segments has been refreshed.', 'Only owners and admins can manage segments.',
      'The segment was not saved. Enter a name of up to 80 characters and a URL path such as /blog of up to 200 characters, not / itself; a project keeps at most 20 segments.',
      'The segment could not be saved. Try again.', 'Segment deleted. The whole site is shown.', 'Segment deleted. Stored scores are unchanged.',
      'This segment no longer exists. The list of segments has been refreshed.', 'The segment could not be deleted. Try again.',
      'Checks without the evidence they need in this crawl did not run, so no issue is assumed:',
      'Not comparable: this check had no evidence in the first crawl, or that crawl was scored before the check existed.',
      'Not comparable: this check had no evidence in the second crawl, or that crawl was scored before the check existed.',
      'Not comparable: this check did not run in either crawl.']) seen.add(message);
    expect([...seen].filter((value) => !Object.hasOwn(siteHealthTurkish, value))).toEqual([]);
    for (const message of ['Saved custom issues are unavailable right now. The score above is not affected.', 'Loading custom issues.',
      'matching URL in this crawl', 'No change since the previous crawl', 'Only pages of the segment shown above are counted:',
      'No page of this segment was evaluated in this crawl, so there is no count. This is not a clean result.',
      'No custom issue is saved in this project', 'Add one below to list the pages that match your own conditions.',
      'An owner or admin can add custom issues.', 'This project has the most custom issues allowed. Delete one to add another.',
      'Remove condition', 'Remove', 'Choose a page fact and a condition for every row.', 'Enter a value for every condition that needs one.',
      'Keep each text value to 200 characters or fewer.', 'Enter a whole number from 0 to 1,000,000 for each number condition.',
      'Add at least one condition.', 'Enter a name for this custom issue.',
      'Custom issue saved. It is listed for every scored crawl and never changes the score.',
      'A custom issue with this name already exists. The list of custom issues has been refreshed.',
      'Only owners and admins can manage custom issues.',
      'The custom issue was not saved. Enter a name of up to 80 characters and 1 to 10 complete conditions; a project keeps at most 20 custom issues.',
      'The custom issue could not be saved. Try again.', 'Custom issue deleted. Scores are unchanged.',
      'This custom issue no longer exists. The list of custom issues has been refreshed.', 'The custom issue could not be deleted. Try again.',
      'a former member', 'Date unknown']) seenCustom.add(message);
    expect([...seenCustom].filter((value) => !Object.hasOwn(customIssuesTurkish, value))).toEqual([]);
    expect(seenCustom.has('Matching URLs in the last crawls, oldest first:')).toBe(true);
    // The field and operator labels cover the backend allowlist exactly.
    expect(Object.keys(FIELD_LABELS)).toEqual([...GRAMMAR.text_fields, ...GRAMMAR.number_fields]);
    expect(Object.keys(OPERATOR_LABELS)).toEqual([...GRAMMAR.text_operators, ...GRAMMAR.number_operators]);
    for (const table of [FIELD_LABELS, OPERATOR_LABELS]) for (const entry of Object.values(table)) expect(entry.tr).not.toBe('');
    expect(Object.keys(ISSUE_COPY).sort()).toEqual([...CRAWL_ISSUES].sort());
    for (const [name, copy] of Object.entries(ISSUE_COPY)) {
      for (const field of ['title', 'why', 'fix'] as const) {
        expect(copy.en[field].length, `${name}.en.${field}`).toBeGreaterThan(5);
        expect(copy.tr[field].length, `${name}.tr.${field}`).toBeGreaterThan(5);
        expect(copy.tr[field], `${name}.${field}`).not.toBe(copy.en[field]);
      }
    }
    for (const table of [AREA_LABELS, BAND_LABELS, SEVERITY_LABELS]) for (const entry of Object.values(table)) expect(entry.tr).not.toBe('');
    expect(Object.keys(AREA_LABELS)).toEqual([...AREAS]);
    expect(METHOD_RULES['site-health-v1'].tr.length).toBe(METHOD_RULES['site-health-v1'].en.length);
  });

  it('breaks the sparkline where a check did not run', () => {
    expect(sparkline([1, null, 2, 3]).segments).toEqual(['4,17.3', '62.7,10.7 92,4']);
    expect(sparkline([5]).segments).toEqual(['48,4']);
    expect(sparkline([null, null]).segments).toEqual([]);
    expect(sparkline([0, 100], 100).dots).toEqual([{ x: 4, y: 24 }, { x: 92, y: 4 }]);
  });
});
