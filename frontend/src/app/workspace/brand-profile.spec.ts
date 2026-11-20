import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AccountApi, ApiResult } from '../account/account-api';
import { BrandProfile } from './brand-profile';

const FIELDS = {
  brand_name: { configuration_field: 'brand_aliases', kind: 'list', max_proposals: 8, value_must_appear_in_quote: true },
  location: { configuration_field: 'business_locations', kind: 'list', max_proposals: 8, value_must_appear_in_quote: true },
  service_area: { configuration_field: 'service_areas', kind: 'list', max_proposals: 8, value_must_appear_in_quote: true },
  focus_topic: { configuration_field: 'seed_topics', kind: 'list', max_proposals: 8, value_must_appear_in_quote: false },
  offer: { configuration_field: 'offer', kind: 'text', max_proposals: 3, value_must_appear_in_quote: false },
  audience: { configuration_field: 'audience', kind: 'text', max_proposals: 3, value_must_appear_in_quote: false },
};

class BrandApi {
  role = 'owner'; requests: Record<string, unknown>[] = []; patches: Record<string, unknown>[] = [];
  patchStatus = 200; revision = 4;
  config: Record<string, unknown> = { project_id: 9, revision: 4, brand_aliases: ['Acme'], business_locations: [], service_areas: [],
    seed_topics: [], offer: 'Old offer text', audience: '' };
  proposals = [
    { field: 'brand_name', value: 'Acme Studio', source_url: 'https://example.invalid/about', quote: 'Welcome to <script>alert(1)</script> Acme Studio' },
    { field: 'brand_name', value: 'acme', source_url: 'javascript:alert(1)', quote: 'Acme again' },
    { field: 'offer', value: 'We sell widgets', source_url: 'https://example.invalid/', quote: 'Widgets for everyone' },
  ];
  async productLanguage(): Promise<ApiResult> { return { status: 200, body: { language: 'en', current_ui_language: 'en', current_email_language: 'en' } }; }
  async projectOnboarding(org: number, project: number): Promise<ApiResult> {
    return { status: 200, body: { project: { id: project, organization_id: org, name: 'Synthetic', role: this.role }, configuration: this.config } };
  }
  jobRow(id: number, withOutput: boolean) {
    return { id, status: 'succeeded', error_category: '', actor: 'you', created_at: '2026-11-01T00:00:00+00:00', crawl_job_id: 31,
      output: withOutput ? { state: 'unverified_ai_proposal_requires_human_review', crawl_job_id: 31, evidence_digest: 'abc',
        evidence: { pages: 3, pages_outside_scope: 1, pages_without_text: 0, truncated: false, bytes: 1200, crawl_state: 'succeeded' },
        returned_rows: 5, dropped: { quote_not_found: 2, duplicate: 0 }, proposals: this.proposals } : null };
  }
  async brandProfileProposals(_org: number, project: number, data?: Record<string, unknown>): Promise<ApiResult> {
    if (data) this.requests.push(data);
    return { status: data ? 202 : 200, body: { method: 'brand-profile-evidence-v1', project_id: project, fields: FIELDS, drop_reasons: [], rules: [],
      jobs: [this.jobRow(12, true)] } };
  }
  async projectResearch(_org: number, project: number): Promise<ApiResult> {
    return { status: 200, body: { project_id: project, models: [
      { id: 2, provider_id: 1, name: 'Std model', access_tier: 'standard', max_output_tokens: 4096, price_known: true },
      { id: 3, provider_id: 1, name: 'Free model', access_tier: 'free', max_output_tokens: null, price_known: true }],
      accounts: [{ id: 5, provider_id: 1, label: 'Org account', source: 'organization' }], jobs: [] } };
  }
  async jobs(_org: number, project: number): Promise<ApiResult> {
    return { status: 200, body: { jobs: [
      { id: 31, project_id: project, handler: 'crawl_site', status: 'succeeded', created_at: '2026-10-30T00:00:00+00:00' },
      { id: 32, project_id: project, handler: 'crawl_site', status: 'failed', created_at: '2026-10-31T00:00:00+00:00' },
      { id: 33, project_id: project, handler: 'audit_performance', status: 'succeeded', created_at: '2026-10-31T00:00:00+00:00' }], has_more: false } };
  }
  async updateProjectOnboarding(_org: number, project: number, data: Record<string, unknown>): Promise<ApiResult> {
    this.patches.push(data);
    if (this.patchStatus === 409) return { status: 409, body: { configuration: { ...this.config, revision: 9 } } };
    if (this.patchStatus !== 200) return { status: this.patchStatus, body: {} };
    const { revision, ...changes } = data; this.config = { ...this.config, ...changes, revision: Number(revision) + 1 };
    return { status: 200, body: { configuration: { ...this.config, project_id: project } } };
  }
}

describe('AI-suggested brand profile', () => {
  let api: BrandApi;
  beforeEach(() => { api = new BrandApi(); TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'brand/:organizationId/:projectId', component: BrandProfile }]), { provide: AccountApi, useValue: api }] }); });
  async function screen() {
    const harness = await RouterTestingHarness.create(); const component = await harness.navigateByUrl('/brand/7/9', BrandProfile);
    await harness.fixture.whenStable(); harness.detectChanges(); return { harness, component, root: harness.routeNativeElement! };
  }

  it('shows quotes as text, links only safe source pages and offers a project-scoped launch form to owners', async () => {
    const { root, component } = await screen();
    expect(component.ready()).toBe(true); expect(component.revision()).toBe(4);
    expect(root.querySelectorAll('.bp-row')).toHaveLength(3);
    expect(root.querySelector('.bp-quote script')).toBeNull(); expect(root.textContent).toContain('<script>alert(1)</script>');
    const links = Array.from(root.querySelectorAll<HTMLAnchorElement>('.bp-source a'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['https://example.invalid/about', 'https://example.invalid/']);
    expect(root.textContent).toContain('Old offer text'); expect(root.textContent).toContain('2 quote not found on the page');
    expect(component.crawls().map((row) => row.id)).toEqual([31]); expect(component.models().map((row) => row.id)).toEqual([2]);
    expect(root.querySelector('.bp-launch')).not.toBeNull(); expect(root.textContent).toContain('claude-sonnet-5-5');
  });

  it('appends a list value and replaces a text value with the current revision, then refuses a repeat or a stale save', async () => {
    const { component, harness } = await screen();
    await component.accept(12, 0, api.proposals[0] as never);
    expect(api.patches[0]).toEqual({ revision: 4, brand_aliases: ['Acme', 'Acme Studio'] }); expect(component.revision()).toBe(5);
    expect(component.isSaved(12, 0)).toBe(true);
    await component.accept(12, 1, api.proposals[1] as never);
    expect(api.patches).toHaveLength(1); expect(component.message()).toBe('This value is already in the profile.');
    component.edit(12, 2, '  We sell widgets and repairs  ');
    await component.accept(12, 2, api.proposals[2] as never);
    expect(api.patches[1]).toEqual({ revision: 5, offer: 'We sell widgets and repairs' }); expect(component.revision()).toBe(6);
    api.patchStatus = 409; component.edit(12, 1, 'Another Name');
    await component.accept(12, 1, api.proposals[1] as never);
    expect(component.revision()).toBe(9); expect(component.isSaved(12, 1)).toBe(false); expect(component.message()).toContain('changed in another session');
    harness.detectChanges();
  });

  it('rejects blank and control-character values without a request', async () => {
    const { component } = await screen();
    component.edit(12, 0, '   '); await component.accept(12, 0, api.proposals[0] as never);
    component.edit(12, 0, 'bad\u0007value'); await component.accept(12, 0, api.proposals[0] as never);
    expect(api.patches).toHaveLength(0); expect(component.message()).toContain('1–240');
  });

  it('gives viewers a read-only list: no launch form, no accept buttons and no writes', async () => {
    api.role = 'viewer'; const { component, root } = await screen();
    expect(component.canManage()).toBe(false); expect(root.querySelector('.bp-launch')).toBeNull();
    expect(root.querySelectorAll('.bp-row button')).toHaveLength(0);
    await component.accept(12, 0, api.proposals[0] as never); expect(api.patches).toHaveLength(0);
  });

  it('queues a request with the exact selection and refuses an incomplete one', async () => {
    const { component, harness, root } = await screen();
    component.modelId.set(2); harness.detectChanges();
    const form = root.querySelector<HTMLFormElement>('.bp-launch')!;
    const set = (name: string, value: string) => ((form.elements.namedItem(name) as HTMLInputElement).value = value);
    set('crawl_job_id', '31'); set('model_id', '2'); set('account_id', '5'); set('max_output_tokens', '2048'); set('max_cost_usd', '0.05');
    await component.ask({ preventDefault() {}, currentTarget: form } as unknown as SubmitEvent);
    expect(api.requests).toHaveLength(0);
    (form.elements.namedItem('ai_processing_permission') as HTMLInputElement).checked = true;
    await component.ask({ preventDefault() {}, currentTarget: form } as unknown as SubmitEvent);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({ crawl_job_id: 31, ai_processing_permission: true, model_id: 2, account_id: 5, max_output_tokens: 2048, max_cost_usd: '0.05' });
    expect(String(api.requests[0]['idempotency_key'])).toMatch(/^[0-9a-f]{32}$/); expect(component.message()).toContain('Request queued');
  });
});
