import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { modelRecommendation } from '../model-recommendations';
import { DROP_LABELS, ERROR_LABELS, JOB_LABELS, KeywordClusterReviews, STATE_LABELS, clusterReviewTurkish, readClusterReview, readClusterReviewDraft } from './keyword-cluster-reviews';

type Result = { status: number; body: Record<string, unknown> };

const SHA = 'c'.repeat(64);
const CLUSTER = 'aaaaaaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbbbbbb';
const RULES = [
  'Code keeps a name of at most 80 characters without a link, address or markup, intents from the fixed list, and roles only for listed keywords, once each and with at most one pillar; refused parts are only counted.',
  'A brand-new platform rule.',
];
const CHOICES = [{ cluster_id: CLUSTER, hub: 'running shoes', size: 2, market: '2840 · en · Desktop' }, { cluster_id: OTHER, hub: 'trail socks', size: 1, market: '2840 · en · Desktop' }];
const review = (id: number, overrides: Record<string, unknown> = {}) => ({ id, cluster_id: CLUSTER, min_shared: 3, language: 'en', location_code: 2840,
  language_code: 'en', device: 'desktop', hub: 'running shoes', members: ['running shoes', 'best running shoes'], members_total: 2, label: 'ai_drafted',
  state: 'drafted', name: 'Running footwear <b>x</b>', intents: ['commercial', 'informational'],
  roles: [{ keyword: 'running shoes', role: 'pillar' }, { keyword: 'best running shoes', role: 'subpage' }],
  dropped: { unknown_intent: 1, second_pillar: 0, brand_new: 2 }, review_sha256: SHA, cluster_current: true, reviewed_by: null, reviewed_at: null,
  withdrawn_by: null, withdrawn_at: null, created_at: '2026-11-04T09:15:00+00:00', ...overrides });
const approved = (id: number, overrides: Record<string, unknown> = {}) => review(id, { state: 'approved', reviewed_by: 'another_member',
  reviewed_at: '2026-11-04T10:00:00+00:00', ...overrides });
const draft = (id: number, overrides: Record<string, unknown> = {}) => ({ id, cluster_id: CLUSTER, min_shared: 3, language: 'en', status: 'succeeded',
  error_category: '', review_id: 40, requested_by: 'you', created_at: '2026-11-04T09:14:00+00:00', ...overrides });
const list = (reviews: unknown[] = [], drafts: unknown[] = [], overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: {
  method: 'keyword-cluster-review-v1', draft_method: 'keyword-cluster-review-draft-v1', can_draft: true, can_review: true, rules: RULES,
  reviews, has_more: false, drafts, drafts_has_more: false, ...overrides } });
const research = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { project_id: 9, models: [
  { id: 3, provider_id: 1, name: 'claude-haiku-5-5', access_tier: 'standard', max_output_tokens: 2048, price_known: true },
  { id: 4, provider_id: 2, name: 'unpriced-model', access_tier: 'standard', max_output_tokens: null, price_known: false },
  { id: 5, provider_id: 1, name: 'restricted-model', access_tier: 'restricted', max_output_tokens: null, price_known: true },
], accounts: [{ id: 21, provider_id: 1, label: 'Team key', source: 'organization' }, { id: 22, provider_id: 2, label: 'Other', source: 'platform' }],
...overrides } });
const queued = (overrides: Record<string, unknown> = {}): Result => ({ status: 202, body: { rules: RULES,
  draft: draft(50, { status: 'queued', review_id: null, ...overrides }) } });
const conflict = (code: string | null, message = 'x'): Result => ({ status: 409, body: { errors: [{ message, code }] } });

const estimated = (project: number, request: Record<string, unknown>): Result => ({ status: 200, body: { project_id: project, estimate: {
  method: 'usage-forecast-v1', as_of: '2026-11-23T10:00:00+00:00', handler: request['handler'], provider: 'ai', units: 1, fits: false,
  blocked_by: ['internal_project'], commercial: { available: false, reason: 'trial_unavailable' }, internal_month: { starts_on: '2026-11-01',
    ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10, used_units: 10, remaining_units: 0,
      active_jobs: 0, active_job_limit: 5, fits_units: false, fits_active_jobs: true }] }, rules: [] } } });

function api(first: Result,overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    projectKeywordClusterReviews: vi.fn(async (): Promise<Result> => first),
    projectResearch: vi.fn(async (): Promise<Result> => research()),
    queueProjectKeywordClusterReview: vi.fn(async (): Promise<Result> => queued()),
    reviewProjectKeywordCluster: vi.fn(async (): Promise<Result> => ({ status: 200, body: { review: approved(40, { reviewed_by: 'you', cluster_current: null }) } })),
    projectUsageEstimate: vi.fn(async (_org: number, project: number, request: Record<string, unknown>): Promise<Result> => estimated(project, request)),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en', clusters: unknown[] = CHOICES) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(KeywordClusterReviews);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.componentRef.setInput('minShared', 3);
  fixture.componentRef.setInput('clusters', clusters);
  const decided = vi.fn();
  fixture.componentInstance.decided.subscribe(decided);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement, decided };
}
async function settle(fixture: ComponentFixture<KeywordClusterReviews>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));
  await fixture.whenStable(); fixture.detectChanges();
}
const el = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLInputElement & HTMLSelectElement;
async function fill(fixture: ComponentFixture<KeywordClusterReviews>, root: HTMLElement,
                    values: { cluster?: string; language?: string; model?: string; account?: string; tokens?: string; cost?: string; allow?: boolean } = {}) {
  const set = (id: string, value: string, event: string) => { const item = el(root, id); item.value = value; item.dispatchEvent(new Event(event)); };
  set('kr-cluster', values.cluster ?? CLUSTER, 'change');
  set('kr-language', values.language ?? 'en', 'change');
  set('kr-model', values.model ?? '3', 'change');
  fixture.detectChanges();
  set('kr-account', values.account ?? '21', 'change');
  set('kr-tokens', values.tokens ?? '512', 'input');
  set('kr-cost', values.cost ?? ' 0.20 ', 'input');
  const box = root.querySelector('.kr-check input') as HTMLInputElement;
  box.checked = values.allow ?? true; box.dispatchEvent(new Event('change'));
  await settle(fixture);
}
async function click(fixture: ComponentFixture<KeywordClusterReviews>, root: HTMLElement, text: string) {
  const button = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
const alertText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="alert"]')).map((item) => item.textContent).join(' ');
const statusText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="status"]')).map((item) => item.textContent).join(' ');
const sent = (mock: ReturnType<typeof api>, call: number) => (mock.queueProjectKeywordClusterReview.mock.calls[call] as unknown[])[2] as Record<string, unknown>;

describe('cluster review readers', () => {
  it('accepts drafted and approved rows and refuses malformed ones', () => {
    expect(readClusterReview(review(1))?.name).toContain('Running footwear');
    expect(readClusterReview(approved(1))?.state).toBe('approved');
    expect(readClusterReview(review(1, { cluster_current: null }))).not.toBeNull();
    expect(readClusterReview(review(1, { state: 'published' }))).toBeNull();
    expect(readClusterReview(review(1, { review_sha256: 'C'.repeat(64) }))).toBeNull();
    expect(readClusterReview(review(1, { cluster_id: 'short' }))).toBeNull();
    expect(readClusterReview(review(1, { label: 'human' }))).toBeNull();
    expect(readClusterReview(review(1, { members: [''] }))).toBeNull();
    expect(readClusterReview(review(1, { roles: [{ keyword: 'a', role: 5 }] }))).toBeNull();
    expect(readClusterReview(review(1, { dropped: { unknown_intent: -1 } }))).toBeNull();
    expect(readClusterReview(review(1, { cluster_current: 'yes' }))).toBeNull();
    expect(readClusterReview(review(1, { reviewed_by: 'a@example.com' }))).toBeNull();
    expect(readClusterReview(review(1, { state: 'approved' }))).toBeNull(); // a reviewed state without its review record
    expect(readClusterReview(review(1, { reviewed_at: '2026-11-04T10:00:00Z' }))).toBeNull(); // a draft with one
    expect(readClusterReview([])).toBeNull();
  });

  it('reads draft rows with an empty error, a null review and a null requester', () => {
    expect(readClusterReviewDraft(draft(1))?.review_id).toBe(40);
    expect(readClusterReviewDraft(draft(1, { status: 'queued', review_id: null, requested_by: null }))?.requested_by).toBeNull();
    expect(readClusterReviewDraft(draft(1, { status: 'done' }))).toBeNull();
    expect(readClusterReviewDraft(draft(1, { review_id: 0 }))).toBeNull();
    expect(readClusterReviewDraft(draft(1, { error_category: null }))).toBeNull();
    expect(readClusterReviewDraft(draft(1, { cluster_id: 'x' }))).toBeNull();
  });
});

describe('KeywordClusterReviews', () => {
  it('shows a member who cannot draft or review the reviews as text, with no form or decision buttons', async () => {
    const mock = api(list([review(40), approved(39, { name: 'Trail socks', cluster_current: false })],
      [draft(51, { status: 'failed', error_category: 'review_output_invalid', review_id: null, requested_by: 'another_member' }),
        draft(50, { status: 'failed', error_category: 'brand_new_code', review_id: null }), draft(49)], { can_draft: false, can_review: false }));
    const { root } = await render(mock);
    expect(mock.projectResearch).not.toHaveBeenCalled();
    expect(root.querySelector('form')).toBeNull();
    expect(Array.from(root.querySelectorAll('button')).map((item) => item.textContent?.trim())).toEqual(['Refresh']);
    const rows = Array.from(root.querySelectorAll('.kr-list > li'));
    expect(rows).toHaveLength(2);
    const norm = (node: Element) => (node.textContent ?? '').replace(/\s+/g, ' ');
    expect(norm(rows[0])).toContain('Running footwear <b>x</b>'); // text, never markup
    expect(rows[0].querySelector('b')).toBeNull();
    expect(norm(rows[0])).toContain('AI-drafted');
    expect(norm(rows[0])).toContain('Draft, waiting for an owner or admin');
    expect(norm(rows[0])).toContain('Parts refused by the checks: 1 intents outside the fixed list, 2 brand_new');
    expect(Array.from(rows[0].querySelectorAll('.kr-chips li')).map((item) => item.textContent?.trim())).toEqual(['Commercial', 'Informational']);
    expect(norm(rows[0])).toContain('running shoes: Pillar page');
    expect(norm(rows[0])).toContain('Keywords the model was shown (2)');
    expect(norm(rows[1])).toContain('Keywords changed, draft again');
    expect(norm(rows[1])).toContain('approved by another member');
    const drafts = Array.from(root.querySelectorAll('.kr-drafts li')).map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
    expect(drafts[0]).toContain('requested by another member');
    expect(drafts[0]).toContain('no part of the answer passed the checks');
    expect(drafts[1]).toContain('brand_new_code');
    expect(drafts[2]).toContain('review #40');
    expect(root.querySelector('.kr-rules')?.textContent).toContain('A brand-new platform rule.');
  });

  it('lists only priced standard-access models, shows the model advice, and sends the exact draft request', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    const models = Array.from(el(root, 'kr-model').options).map((item) => item.textContent?.trim());
    expect(models).toEqual(['Choose a model', 'claude-haiku-5-5']);
    expect(root.querySelector('#kr-model-help')?.textContent).toBe(modelRecommendation('clusterNaming', 'en'));
    expect(Array.from(el(root, 'kr-cluster').options).map((item) => item.textContent?.replace(/\s+/g, ' ').trim()))
      .toEqual(['Choose a cluster', 'running shoes (2) · 2840 · en · Desktop', 'trail socks (1) · 2840 · en · Desktop']);
    await fill(fixture, root);
    expect(Array.from(el(root, 'kr-account').options).map((item) => item.textContent?.trim())).toEqual(['Choose an account', 'Team key (organization)']);
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(mock.queueProjectKeywordClusterReview).toHaveBeenCalledOnce();
    const body = sent(mock, 0);
    expect(typeof body['idempotency_key']).toBe('string');
    expect({ ...body, idempotency_key: 'k' }).toEqual({ idempotency_key: 'k', cluster_id: CLUSTER, min_shared: 3, language: 'en', ai_processing_permission: true,
      model_id: 3, account_id: 21, max_output_tokens: 512, max_cost_usd: '0.20' });
    expect(statusText(root)).toContain('Draft requested.');
    expect(root.querySelector('.kr-drafts')?.textContent).toContain('Request #50');
    expect((root.querySelector('.kr-check input') as HTMLInputElement).checked).toBe(false);
  });

  it('refuses a request before sending it when a field is missing or out of range', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('Choose a cluster.');
    await fill(fixture, root, { tokens: '100' });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('output-token ceiling');
    await fill(fixture, root, { tokens: '4096' });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('output-token ceiling'); // the model allows 2,048
    await fill(fixture, root, { cost: '0' });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('maximum cost');
    await fill(fixture, root, { allow: false });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('Allow the cluster’s keywords');
    expect(mock.queueProjectKeywordClusterReview).not.toHaveBeenCalled();
  });

  it('words each refusal of a request and keeps one idempotency key across an unconfirmed answer', async () => {
    const mock = api(list([review(40)]));
    mock.queueProjectKeywordClusterReview.mockRejectedValueOnce(new Error('network'));
    const { fixture, root } = await render(mock);
    await fill(fixture, root, { cluster: OTHER });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('Requesting the same draft again is safe');
    mock.queueProjectKeywordClusterReview.mockResolvedValueOnce(queued({ cluster_id: OTHER }));
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(sent(mock, 1)['idempotency_key']).toBe(sent(mock, 0)['idempotency_key']);
    await fill(fixture, root, { cluster: OTHER });
    for (const [reply, text] of [
      [conflict('cluster_review_open'), 'already has an open review'], [conflict('cluster_review_in_flight'), 'already running'],
      [conflict(null, 'Choose a keyword cluster'), 'The draft was not requested'], [{ status: 403, body: {} }, 'who can launch jobs'],
      [{ status: 404, body: {} }, 'plan may no longer allow'], [{ status: 429, body: { errors: [{ message: 'x', code: 'quota' }] } }, 'allowance'],
      [{ status: 429, body: {} }, 'Too many AI requests'],
    ] as [Result, string][]) {
      mock.queueProjectKeywordClusterReview.mockResolvedValueOnce(reply);
      await fill(fixture, root, { cluster: OTHER });
      await click(fixture, root, 'Request a draft (uses one AI unit)');
      expect(alertText(root), text).toContain(text);
    }
  });

  it('warns that the cluster already has an open review in that language', async () => {
    const { fixture, root } = await render(api(list([review(40)])));
    await fill(fixture, root);
    expect(root.querySelector('.kr-open')?.textContent).toContain('already has an open review');
    await fill(fixture, root, { language: 'tr' });
    expect(root.querySelector('.kr-open')).toBeNull();
  });

  it('C22.1p checks the exact draft input and stays quiet for an invalid form, an open review, no launch access and after the launch', async () => {
    const mock = api(list([review(40)]), { queueProjectKeywordClusterReview: vi.fn(async (): Promise<Result> => queued({ language: 'tr' })) });
    const { fixture, root } = await render(mock);
    const component = fixture.componentInstance;
    await fill(fixture, root, { allow: false, language: 'tr' });
    expect(component.reviewEstimateInput()).toBeNull(); // AI processing not allowed yet
    await fill(fixture, root); // English already has an open review, which the form shows and the launch refuses
    expect(root.querySelector('.kr-open')).not.toBeNull(); expect(component.reviewEstimateInput()).toBeNull();
    await fill(fixture, root, { language: 'tr' });
    const input = { cluster_id: CLUSTER, min_shared: 3, language: 'tr', ai_processing_permission: true, model_id: 3, account_id: 21,
      max_output_tokens: 512, max_cost_usd: '0.20' };
    expect(component.reviewEstimateInput()).toEqual(input);
    await vi.waitFor(() => expect(mock.projectUsageEstimate).toHaveBeenCalledTimes(1));
    expect(mock.projectUsageEstimate).toHaveBeenCalledWith(7, 9, { handler: 'draft_keyword_cluster_review', input });
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#kr-usage-check')?.textContent).toContain('This run would reserve 1 usage unit, which does not fit right now'); });
    expect(root.querySelector('button[aria-describedby=kr-usage-check]')?.textContent).toContain('Request a draft (uses one AI unit)');
    for (const cost of ['0', '0.000000', '1e1', '100.000001', '1000']) {
      await fill(fixture, root, { language: 'tr', cost }); expect(component.reviewEstimateInput(), cost).toBeNull();
    }
    await fill(fixture, root, { language: 'tr', tokens: '2049' }); // over the model's own 2,048 ceiling
    expect(component.reviewEstimateInput()).toBeNull();
    await fill(fixture, root, { language: 'tr', cluster: '' }); expect(component.reviewEstimateInput()).toBeNull();
    await fill(fixture, root, { language: 'tr' }); expect(component.reviewEstimateInput()).toEqual(input);
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    const { idempotency_key, ...body } = sent(mock, 0); expect(typeof idempotency_key).toBe('string'); expect(body).toEqual(input);
    expect(statusText(root)).toContain('Draft requested.');
    expect(component.reviewEstimateInput()).toBeNull(); // the confirmed launch unticks the permission
    // Without launch access there is no form and no input.
    TestBed.resetTestingModule();
    const reader = await render(api(list([], [], { can_draft: false, can_review: false })));
    expect(reader.root.querySelector('form')).toBeNull(); expect(reader.fixture.componentInstance.reviewEstimateInput()).toBeNull();
  });

  it('says so when no model or account is configured, and when the model list fails', async () => {
    const off = api(list(), { projectResearch: vi.fn(async () => research({ models: [] })) });
    const rendered = await render(off);
    expect(rendered.root.textContent).toContain('AI cluster names are off until');
    TestBed.resetTestingModule();
    const failed = api(list(), { projectResearch: vi.fn(async () => ({ status: 500, body: {} })) });
    const again = await render(failed);
    expect(alertText(again.root)).toContain('list of AI models is unavailable');
  });

  it('approves the exact shown draft after a confirmation, refreshes the list and tells the page to reload its clusters', async () => {
    const mock = api(list([review(40)]));
    const { fixture, root, decided } = await render(mock);
    await click(fixture, root, 'Approve…');
    expect(root.querySelector('.kr-confirm')?.textContent).toContain('Approve exactly this name');
    expect(mock.reviewProjectKeywordCluster).not.toHaveBeenCalled();
    mock.projectKeywordClusterReviews.mockResolvedValueOnce(list([approved(40, { reviewed_by: 'you' })]));
    await click(fixture, root, 'Approve this draft');
    expect(mock.reviewProjectKeywordCluster).toHaveBeenCalledExactlyOnceWith(7, 9, 40, { decision: 'approve', review_sha256: SHA });
    expect(mock.projectKeywordClusterReviews).toHaveBeenCalledTimes(2); // the list is re-read for `cluster_current`
    expect(decided).toHaveBeenCalledOnce();
    expect(statusText(root)).toContain('Name approved.');
    expect(root.querySelector('.kr-list > li')?.textContent).toContain('approved by you');
    expect(Array.from(root.querySelectorAll('button')).map((item) => item.textContent?.trim())).toContain('Withdraw…');
  });

  it('rejects and withdraws, and cancelling a confirmation sends nothing', async () => {
    const mock = api(list([review(40), approved(39)]));
    const { fixture, root, decided } = await render(mock);
    const buttons = () => Array.from(root.querySelectorAll('button')).map((item) => item.textContent?.trim());
    expect(buttons().filter((item) => item === 'Approve…')).toHaveLength(1);
    await click(fixture, root, 'Reject…');
    await click(fixture, root, 'Cancel');
    expect(mock.reviewProjectKeywordCluster).not.toHaveBeenCalled();
    expect(decided).not.toHaveBeenCalled();
    mock.reviewProjectKeywordCluster.mockResolvedValueOnce({ status: 200, body: { review: review(40, { state: 'rejected', reviewed_by: 'you', reviewed_at: '2026-11-05T10:00:00Z', cluster_current: null }) } });
    await click(fixture, root, 'Reject…');
    await click(fixture, root, 'Reject the draft');
    expect((mock.reviewProjectKeywordCluster.mock.calls[0] as unknown[])[3]).toEqual({ decision: 'reject', review_sha256: SHA });
    expect(statusText(root)).toContain('Draft rejected.');
    mock.reviewProjectKeywordCluster.mockResolvedValueOnce({ status: 200, body: { review: approved(39, { state: 'withdrawn', reviewed_by: 'you', withdrawn_by: 'you',
      withdrawn_at: '2026-11-05T11:00:00Z', cluster_current: null }) } });
    await click(fixture, root, 'Withdraw…');
    await click(fixture, root, 'Withdraw the name');
    expect((mock.reviewProjectKeywordCluster.mock.calls[1] as unknown[])[3]).toEqual({ decision: 'withdraw', review_sha256: SHA });
    expect(decided).toHaveBeenCalledTimes(2);
  });

  it('does not offer approval for a review whose cluster keywords changed, but still allows reject', async () => {
    const mock = api(list([review(40, { cluster_current: false })]));
    const { root } = await render(mock);
    const approve = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Approve…') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    const reject = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Reject…') as HTMLButtonElement;
    expect(reject.disabled).toBe(false);
    expect(root.querySelector('.kr-stale')?.textContent).toContain('Keywords changed, draft again');
  });

  it('reloads both lists when a decision is refused as changed, and words the other refusals', async () => {
    const mock = api(list([review(40)]));
    const { fixture, root, decided } = await render(mock);
    for (const [reply, text, reloads] of [
      [{ status: 403, body: {} }, 'owners and admins', false], [{ status: 404, body: {} }, 'unavailable', false],
      [{ status: 429, body: {} }, 'Too many cluster review requests', false], [{ status: 409, body: {} }, 'The lists were reloaded', true],
    ] as [Result, string, boolean][]) {
      const before = mock.projectKeywordClusterReviews.mock.calls.length;
      mock.reviewProjectKeywordCluster.mockResolvedValueOnce(reply);
      await click(fixture, root, 'Reject…');
      await click(fixture, root, 'Reject the draft');
      expect(alertText(root), text).toContain(text);
      expect(mock.projectKeywordClusterReviews.mock.calls.length - before).toBe(reloads ? 1 : 0);
    }
    expect(decided).toHaveBeenCalledOnce();
    mock.reviewProjectKeywordCluster.mockResolvedValueOnce({ status: 200, body: { review: approved(41) } }); // another review: refused
    await click(fixture, root, 'Reject…');
    await click(fixture, root, 'Reject the draft');
    expect(alertText(root)).toContain('could not be confirmed');
  });

  it('shows a load failure with a refresh button and refuses a malformed list', async () => {
    const failed = api({ status: 500, body: {} });
    const { fixture, root } = await render(failed);
    expect(alertText(root)).toContain('cluster reviews are unavailable');
    failed.projectKeywordClusterReviews.mockResolvedValueOnce(list([review(1)]));
    await click(fixture, root, 'Refresh');
    expect(root.querySelector('.kr-list')).not.toBeNull();
    TestBed.resetTestingModule();
    const wrong = await render(api(list([review(1, { review_sha256: 'bad' })])));
    expect(alertText(wrong.root)).toContain('cluster reviews are unavailable');
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...RULES.slice(0, 1), ...Object.values(STATE_LABELS), ...Object.values(JOB_LABELS), ...Object.values(ERROR_LABELS), ...Object.values(DROP_LABELS)];
    expect(texts.filter((item) => !Object.hasOwn(clusterReviewTurkish, item))).toEqual([]);
    const mock = api(list([review(40, { cluster_current: false }), approved(39, { name: 'Koşu ayakkabıları', language: 'tr' })],
      [draft(51, { status: 'failed', error_category: 'review_output_invalid', review_id: null })], { rules: RULES.slice(0, 1) }));
    const { fixture, root } = await render(mock, 'tr');
    const component = fixture.componentInstance;
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((item: string) => { seen.add(item); return original(item); });
    await fill(fixture, root, { tokens: '1' });
    await click(fixture, root, 'Taslak isteyin (bir yapay zekâ birimi kullanır)');
    await click(fixture, root, 'Reddet…');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Yapay zekâ küme adları');
    expect(root.querySelector('#kr-model-help')?.textContent).toBe(modelRecommendation('clusterNaming', 'tr'));
    expect([...seen].filter((item) => !Object.hasOwn(clusterReviewTurkish, item))).toEqual([]);
    expect(seen.size).toBeGreaterThan(25);
  });
});
