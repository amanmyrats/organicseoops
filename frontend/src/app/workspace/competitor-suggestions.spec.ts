import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AccountApi, ApiResult } from '../account/account-api';
import { CompetitorSuggestions } from './competitor-suggestions';

class CompetitorApi {
  role = 'owner'; patches: Record<string, unknown>[] = []; requests: Record<string, unknown>[] = []; patchStatus = 200; reads = 0;
  profileConfigured = true; reason: string | null = null; digest: string | null = 'digest-now'; checkDigest = 'digest-now';
  config: Record<string, unknown> = { project_id: 9, revision: 4, competitor_origins: ['https://www.known.example'] };
  candidates: Record<string, unknown>[] = [
    { domain: 'rival.example', keywords_present: 3, keywords_sampled: 5, presence_pct: '60.0', best_rank_group: 2, average_rank_group: '3.5',
      example_keywords: [{ keyword_id: 1, keyword: 'blue <script>alert(1)</script> widgets', rank_group: 2 }] },
    { domain: 'known.example', keywords_present: 2, keywords_sampled: 5, presence_pct: '40.0', best_rank_group: 4, average_rank_group: '5.0', example_keywords: [] },
    { domain: 'unchecked.example', keywords_present: 2, keywords_sampled: 5, presence_pct: '40.0', best_rank_group: 6, average_rank_group: '7.0', example_keywords: [] },
    { domain: 'bad domain', keywords_present: 2, keywords_sampled: 5, presence_pct: null, best_rank_group: 6, average_rank_group: null, example_keywords: [] },
  ];
  readonly domainMetricsPendingRequests = new Map<string, string>(); domainMetricReads = 0;
  async domainMetrics(_org: number, project: number): Promise<ApiResult> {
    this.domainMetricReads += 1;
    return { status: 200, body: { project_id: project, method: 'dataforseo-backlinks-domain-metrics-v1', can_manage: false, can_collect: false,
      capabilities: null, methodology: {}, candidates: [], jobs: [], next_before: null, live_verified: false, automatic_repeat: false,
      metric_meaning: 'dataforseo_estimates_under_dataforseo_names_not_our_authority_score' } };
  }
  async productLanguage(): Promise<ApiResult> { return { status: 200, body: { language: 'en', current_ui_language: 'en', current_email_language: 'en' } }; }
  async projectOnboarding(org: number, project: number): Promise<ApiResult> {
    return { status: 200, body: { project: { id: project, organization_id: org, name: 'Synthetic', role: this.role }, configuration: this.config } };
  }
  async competitorCandidates(_org: number, project: number): Promise<ApiResult> {
    this.reads += 1;
    const list = this.reason ? [] : this.candidates;
    return { status: 200, body: { project_id: project, method: 'serp-competitor-cooccurrence-v1', reason: this.reason, window_days: 90, min_sampled_keywords: 3,
      keywords_tracked: 8, keywords_sampled: 5, keywords_without_sample: 2, keywords_with_stale_sample: 1, invalid_rows: 0, excluded_as_own: 1,
      excluded_already_configured: 1, candidates: list, candidates_total: list.length, truncated: false, max_candidates: 50, rules: [] } };
  }
  jobRow() {
    return { id: 12, status: 'succeeded', error_category: '', actor: 'you', created_at: '2026-11-01T00:00:00+00:00', evidence_digest: this.checkDigest,
      output: { state: 'unverified_ai_proposal_requires_human_review', evidence_digest: this.checkDigest, domains: ['rival.example', 'dropped.example'],
        keywords_sampled: 5, returned_rows: 2, dropped: { duplicate: 1 }, not_returned: ['dropped.example'],
        verdicts: [{ domain: 'rival.example', verdict: 'same_business', type: 'direct_competitor', reason: 'Sells <b>blue widgets</b> too' }] } };
  }
  async competitorChecks(_org: number, project: number, data?: Record<string, unknown>): Promise<ApiResult> {
    if (data) this.requests.push(data);
    return { status: data ? 202 : 200, body: { method: 'competitor-same-business-check-v1', project_id: project,
      current: { evidence_digest: this.digest, domains: this.reason ? [] : ['rival.example'], profile_configured: this.profileConfigured },
      verdicts: [], types: [], drop_reasons: [], max_domains: 20, jobs: [this.jobRow()], rules: [] } };
  }
  async projectResearch(_org: number, project: number): Promise<ApiResult> {
    return { status: 200, body: { project_id: project, models: [
      { id: 2, provider_id: 1, name: 'Std model', access_tier: 'standard', max_output_tokens: 4096, price_known: true },
      { id: 3, provider_id: 1, name: 'Free model', access_tier: 'free', max_output_tokens: null, price_known: true }],
      accounts: [{ id: 5, provider_id: 1, label: 'Org account', source: 'organization' }], jobs: [] } };
  }
  estimates: Record<string, unknown>[] = [];
  async projectUsageEstimate(_org: number, project: number, request: Record<string, unknown>): Promise<ApiResult> {
    this.estimates.push(structuredClone(request));
    return { status: 200, body: { project_id: project, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-23T10:00:00+00:00',
      handler: request['handler'], provider: 'ai', units: 1, fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
      internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
        used_units: 2, remaining_units: 8, active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true }] }, rules: [] } } };
  }
  async updateProjectOnboarding(_org: number, project: number, data: Record<string, unknown>): Promise<ApiResult> {
    this.patches.push(data);
    if (this.patchStatus === 409) return { status: 409, body: { configuration: { ...this.config, revision: 9 } } };
    if (this.patchStatus !== 200) return { status: this.patchStatus, body: {} };
    this.config = { ...this.config, competitor_origins: data['competitor_origins'], revision: Number(data['revision']) + 1 };
    // The added site is now configured, so the next list leaves it out and the evidence digest changes.
    this.candidates = this.candidates.filter((row) => !(data['competitor_origins'] as string[]).includes(`https://${row['domain']}`));
    this.digest = 'digest-after';
    return { status: 200, body: { configuration: { ...this.config, project_id: project } } };
  }
}

describe('Competitor suggestions', () => {
  let api: CompetitorApi;
  beforeEach(() => { api = new CompetitorApi(); TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'competitors/:organizationId/:projectId', component: CompetitorSuggestions }]), { provide: AccountApi, useValue: api }] }); });
  async function screen() {
    const harness = await RouterTestingHarness.create(); const component = await harness.navigateByUrl('/competitors/7/9', CompetitorSuggestions);
    await harness.fixture.whenStable(); harness.detectChanges(); return { harness, component, root: harness.routeNativeElement! };
  }

  it('shows sites as text with evidence counts, never as confirmed competitors, and applies a current check', async () => {
    const { root, component, harness } = await screen();
    expect(component.ready()).toBe(true); expect(root.querySelectorAll('.cs-row').length).toBeGreaterThanOrEqual(4);
    expect(root.querySelector('.cs-row script')).toBeNull(); expect(root.textContent).toContain('<script>alert(1)</script>');
    expect(root.querySelector('.cs-row b')).toBeNull(); expect(root.textContent).toContain('Sells <b>blue widgets</b> too');
    expect(root.textContent).toContain('AI note, not verified:'); expect(root.textContent).toContain('These results match the current candidate list.');
    expect(root.textContent).toContain('Sites without a result:'); expect(root.textContent).toContain('Not checked: only the first sites');
    expect(root.textContent).toContain('60.0%'); expect(root.textContent).toContain('not confirmed competitors');
    expect(root.textContent).not.toContain('your competitors');
    // C19.1c: DataForSEO's domain rank and spam score section, under DataForSEO's names, read-only for this stored page.
    await harness.fixture.whenStable(); harness.detectChanges();
    expect(api.domainMetricReads).toBe(1);
    expect(root.querySelector('app-domain-metrics h2')?.textContent).toContain('Domain rank and spam score');
    expect(root.querySelectorAll('app-domain-metrics app-provider-metric')).toHaveLength(2);
  });

  it('adds one site with the exact revision-guarded PATCH, then reloads and labels older checks as stale', async () => {
    const { component, root, harness } = await screen();
    const before = api.reads;
    await component.add(api.candidates[0] as never);
    expect(api.patches).toEqual([{ revision: 4, competitor_origins: ['https://www.known.example', 'https://rival.example'] }]);
    expect(component.revision()).toBe(5); expect(api.reads).toBe(before + 1); expect(component.added()).toBe('rival.example');
    harness.detectChanges();
    expect(root.textContent).toContain('Added as a competitor origin:');
    expect(root.textContent).toContain('These results were made for an older candidate list');
    expect(root.querySelector('.cs-stale')).not.toBeNull();
  });

  it('refuses a www or scheme twin of a configured origin, a malformed name and a full list without a request', async () => {
    const { component } = await screen();
    await component.add(api.candidates[1] as never); expect(component.message()).toContain('already a competitor origin');
    await component.add(api.candidates[3] as never); expect(component.message()).toContain('cannot be added as an origin');
    component.origins.set(Array.from({ length: 50 }, (_, index) => `https://site${index}.example`));
    await component.add(api.candidates[0] as never); expect(component.message()).toContain('maximum of 50');
    expect(api.patches).toHaveLength(0);
  });

  it('loads the newest configuration on a revision conflict and reports a failed save without marking it added', async () => {
    const { component } = await screen();
    api.patchStatus = 409; await component.add(api.candidates[0] as never);
    expect(component.revision()).toBe(9); expect(component.added()).toBe(''); expect(component.message()).toContain('changed in another session');
    api.patchStatus = 400; await component.add(api.candidates[0] as never);
    expect(component.added()).toBe(''); expect(component.message()).toContain('was not saved');
  });

  it('labels a check made for another candidate list instead of applying it', async () => {
    api.checkDigest = 'digest-old'; const { root, component } = await screen();
    expect(component.shownIsCurrent()).toBe(false);
    expect(root.textContent).toContain('older candidate list'); expect(root.textContent).not.toContain('Same-business check:');
  });

  it('gives every empty reason its own text instead of an all-clear', async () => {
    for (const [reason, text] of [['no_recent_samples', 'Run rank tracking first'], ['too_few_sampled_keywords', 'Too few tracked keywords'],
      ['no_site_in_two_keywords', 'not an all-clear']] as const) {
      TestBed.resetTestingModule(); api = new CompetitorApi(); api.reason = reason; api.digest = null;
      TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'competitors/:organizationId/:projectId', component: CompetitorSuggestions }]),
        { provide: AccountApi, useValue: api }] });
      const { root } = await screen(); expect(root.querySelector('.cs-empty')?.textContent).toContain(text);
    }
  });

  it('gives viewers a read-only page: no add buttons, no launch form and no writes', async () => {
    api.role = 'viewer'; const { component, root } = await screen();
    expect(root.querySelectorAll('.cs-row button')).toHaveLength(0); expect(root.querySelector('.cs-launch')).toBeNull();
    await component.add(api.candidates[0] as never); expect(api.patches).toHaveLength(0);
  });

  it('lets a member run the check but not add a competitor, and explains a missing profile instead of showing the form', async () => {
    api.role = 'member'; let view = await screen();
    expect(view.root.querySelector('.cs-launch')).not.toBeNull(); expect(view.root.querySelectorAll('.cs-row button')).toHaveLength(0);
    TestBed.resetTestingModule(); api = new CompetitorApi(); api.profileConfigured = false;
    TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'competitors/:organizationId/:projectId', component: CompetitorSuggestions }]),
      { provide: AccountApi, useValue: api }] });
    view = await screen(); expect(view.root.querySelector('.cs-launch')).toBeNull(); expect(view.root.textContent).toContain('Set an offer, audience or seed topics');
  });

  it('queues a check with the exact selection and refuses an incomplete or over-limit one', async () => {
    const { component, harness, root } = await screen();
    component.modelId.set(2); harness.detectChanges();
    const form = root.querySelector<HTMLFormElement>('.cs-launch')!;
    const set = (name: string, value: string) => ((form.elements.namedItem(name) as HTMLInputElement).value = value);
    set('model_id', '2'); set('account_id', '5'); set('max_output_tokens', '1024'); set('max_cost_usd', '0.05');
    await component.ask({ preventDefault() {}, currentTarget: form } as unknown as SubmitEvent); expect(api.requests).toHaveLength(0);
    (form.elements.namedItem('ai_processing_permission') as HTMLInputElement).checked = true;
    set('max_output_tokens', '8192'); await component.ask({ preventDefault() {}, currentTarget: form } as unknown as SubmitEvent);
    expect(api.requests).toHaveLength(0);
    set('max_output_tokens', '1024'); await component.ask({ preventDefault() {}, currentTarget: form } as unknown as SubmitEvent);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({ ai_processing_permission: true, model_id: 2, account_id: 5, max_output_tokens: 1024, max_cost_usd: '0.05' });
    expect(Object.keys(api.requests[0]).sort()).toEqual(['account_id', 'ai_processing_permission', 'idempotency_key', 'max_cost_usd', 'max_output_tokens', 'model_id']);
    expect(String(api.requests[0]['idempotency_key'])).toMatch(/^[0-9a-f]{32}$/); expect(component.message()).toContain('Request queued');
  });

  it('C22.1p checks the exact check input for a member and stays quiet for an invalid or unticked form, a hidden form and after the launch', async () => {
    api.role = 'member'; const { component, harness, root } = await screen();
    const form = root.querySelector<HTMLFormElement>('.cs-launch')!;
    const field = <T extends HTMLElement>(name: string) => form.elements.namedItem(name) as unknown as T;
    async function edit(name: string, value?: string) {
      const node = field<HTMLInputElement>(name); if (value !== undefined) node.value = value;
      node.dispatchEvent(new Event('change', { bubbles: true })); harness.detectChanges();
      await new Promise((resolve) => setTimeout(resolve)); harness.detectChanges();
    }
    await edit('model_id', '2'); await edit('account_id', '5'); await edit('max_cost_usd', ' 0.05 ');
    expect(form.checkValidity()).toBe(false); expect(component.checkEstimateInput()).toBeNull(); // AI processing not allowed yet
    field<HTMLInputElement>('ai_processing_permission').checked = true; await edit('ai_processing_permission');
    const input = { ai_processing_permission: true, model_id: 2, account_id: 5, max_output_tokens: 1024, max_cost_usd: '0.05' };
    expect(component.checkEstimateInput()).toEqual(input);
    await vi.waitFor(() => expect(api.estimates).toHaveLength(1));
    expect(api.estimates[0]).toEqual({ handler: 'check_competitor_candidates', input });
    await vi.waitFor(() => { harness.detectChanges(); expect(root.querySelector('#cs-usage-check')?.textContent).toContain('This run would reserve 1 usage unit and fits'); });
    expect(root.querySelector('button[aria-describedby=cs-usage-check]')?.textContent).toContain('Run the check (uses one AI unit)');
    for (const cost of ['0', '0.000000', '1e1', '.5', '100.000001', '1000']) { // no HTML pattern here; `_max_cost` refuses these
      await edit('max_cost_usd', cost); expect(component.checkEstimateInput(), cost).toBeNull();
    }
    await edit('max_cost_usd', '0.05'); await edit('max_output_tokens', '4097'); expect(component.checkEstimateInput()).toBeNull();
    await edit('max_output_tokens', '1024'); expect(component.checkEstimateInput()).toEqual(input);
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true })); await harness.fixture.whenStable(); harness.detectChanges();
    expect(api.requests).toHaveLength(1);
    const { idempotency_key, ...body } = api.requests[0]; expect(typeof idempotency_key).toBe('string'); expect(body).toEqual(input);
    expect(component.checkEstimateInput()).toBeNull(); // the launch drops the draft
    // A refresh that removes the form (no profile any more) drops a new draft too, so a re-created blank form shows no line.
    await edit('max_output_tokens', '1024'); expect(component.checkEstimateInput()).toEqual(input);
    api.profileConfigured = false; await component.refreshChecks(); harness.detectChanges();
    expect(root.querySelector('.cs-launch')).toBeNull(); expect(component.checkEstimateInput()).toBeNull();
    api.profileConfigured = true; await component.refreshChecks(); harness.detectChanges();
    expect(root.querySelector('.cs-launch')).not.toBeNull(); expect(component.checkEstimateInput()).toBeNull();
  });
});
