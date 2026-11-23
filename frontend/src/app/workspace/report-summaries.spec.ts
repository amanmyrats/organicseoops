import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { readReportSummary, readReportSummaryDraft, ReportSummaries } from './report-summaries';

type Result = { status: number; body: Record<string, unknown> };

const SHA = 'c'.repeat(64);
const RULES = [
  "Only the report's email sections (section kind, as-of date, evidence label, up to 12 figures, comparison and limitations per widget) are sent to the selected model; no crawled text, query, URL, title or organization name.",
  'A brand-new platform rule.',
];
const doc = (id: number, title: string) => ({ id, template: 'site_health_overview', title, widget_count: 1, widget_kinds: ['site_health'],
  size_bytes: 800, created_at: '2026-11-03T08:00:00Z', branded: false });
const DOCS = [doc(12, 'Weekly health'), doc(11, 'Older')];
const summary = (id: number, overrides: Record<string, unknown> = {}) => ({ id, document_id: 12, language: 'en', state: 'drafted',
  sentences: [{ widget: 1, section_label: 'Site health', text: 'The site health score was 80 on 2026-11-02. <b>not markup</b>' }],
  sentences_sha256: SHA, dropped: { unknown_widget: 0, text_refused: 1, number_not_in_widget: 2, over_limit: 0 }, reviewed_by: null,
  reviewed_at: null, withdrawn_by: null, withdrawn_at: null, created_at: '2026-11-04T09:15:00+00:00', ...overrides });
const approved = (id: number, overrides: Record<string, unknown> = {}) => summary(id, { state: 'approved', reviewed_by: 'another_member',
  reviewed_at: '2026-11-04T10:00:00+00:00', ...overrides });
const draft = (id: number, overrides: Record<string, unknown> = {}) => ({ id, document_id: 12, language: 'en', status: 'succeeded',
  error_category: '', summary_id: 40, requested_by: 'you', created_at: '2026-11-04T09:14:00+00:00', ...overrides });
const list = (summaries: unknown[] = [], drafts: unknown[] = [], overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: {
  method: 'report-summary-v1', draft_method: 'report-summary-draft-v1', can_review: true, rules: RULES, summaries, has_more: false,
  drafts, drafts_has_more: false, ...overrides } });
const research = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { project_id: 9, models: [
  { id: 3, provider_id: 1, name: 'claude-sonnet-5-5', access_tier: 'standard', max_output_tokens: 2048, price_known: true },
  { id: 4, provider_id: 2, name: 'unpriced-model', access_tier: 'standard', max_output_tokens: null, price_known: false },
  { id: 5, provider_id: 1, name: 'restricted-model', access_tier: 'restricted', max_output_tokens: null, price_known: true },
], accounts: [{ id: 21, provider_id: 1, label: 'Team key', source: 'organization' }, { id: 22, provider_id: 2, label: 'Other', source: 'platform' }],
...overrides } });
const queued = (overrides: Record<string, unknown> = {}): Result => ({ status: 202, body: { rules: RULES,
  draft: draft(50, { status: 'queued', summary_id: null, ...overrides }) } });

const estimated = (project: number, request: Record<string, unknown>): Result => ({ status: 200, body: { project_id: project, estimate: {
  method: 'usage-forecast-v1', as_of: '2026-11-23T10:00:00+00:00', handler: request['handler'], provider: 'ai', units: 1, fits: true,
  blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' }, internal_month: { starts_on: '2026-11-01',
    ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10, used_units: 2, remaining_units: 8,
      active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true }] }, rules: [] } } });

function api(first: Result,overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    projectReportSummaries: vi.fn(async (): Promise<Result> => first),
    projectResearch: vi.fn(async (): Promise<Result> => research()),
    queueProjectReportSummary: vi.fn(async (): Promise<Result> => queued()),
    reviewProjectReportSummary: vi.fn(async (): Promise<Result> => ({ status: 200, body: { summary: approved(40, { reviewed_by: 'you' }) } })),
    projectUsageEstimate: vi.fn(async (_org: number, project: number, request: Record<string, unknown>): Promise<Result> => estimated(project, request)),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en', documents: unknown[] = DOCS) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(ReportSummaries);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.componentRef.setInput('documents', documents);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: ComponentFixture<ReportSummaries>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));
  await fixture.whenStable(); fixture.detectChanges();
}
const el = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLInputElement & HTMLSelectElement;
async function fill(fixture: ComponentFixture<ReportSummaries>, root: HTMLElement,
                    values: { doc?: string; language?: string; model?: string; account?: string; tokens?: string; cost?: string; allow?: boolean } = {}) {
  const set = (id: string, value: string, event: string) => { const item = el(root, id); item.value = value; item.dispatchEvent(new Event(event)); };
  set('rs-document', values.doc ?? '12', 'change');
  set('rs-language', values.language ?? 'en', 'change');
  set('rs-model', values.model ?? '3', 'change');
  fixture.detectChanges();
  set('rs-account', values.account ?? '21', 'change');
  set('rs-tokens', values.tokens ?? '1024', 'input');
  set('rs-cost', values.cost ?? ' 0.50 ', 'input');
  const box = root.querySelector('.rs-check input') as HTMLInputElement;
  box.checked = values.allow ?? true; box.dispatchEvent(new Event('change'));
  await settle(fixture);
}
async function click(fixture: ComponentFixture<ReportSummaries>, root: HTMLElement, text: string) {
  const button = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
const alertText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="alert"]')).map((item) => item.textContent).join(' ');
const statusText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="status"]')).map((item) => item.textContent).join(' ');
const keyOf = (mock: ReturnType<typeof api>, call: number) => (mock.queueProjectReportSummary.mock.calls[call] as unknown[])[2] as Record<string, unknown>;

describe('report summary readers', () => {
  it('accepts drafted, approved and withdrawn rows and refuses malformed ones', () => {
    expect(readReportSummary(summary(1))?.sentences).toHaveLength(1);
    expect(readReportSummary(approved(1))?.state).toBe('approved');
    expect(readReportSummary(summary(1, { state: 'withdrawn', reviewed_by: 'you', reviewed_at: '2026-11-04T10:00:00Z',
      withdrawn_by: 'another_member', withdrawn_at: '2026-11-05T10:00:00Z' }))?.state).toBe('withdrawn');
    expect(readReportSummary(summary(1, { dropped: {} }))?.dropped).toEqual({});
    expect(readReportSummary(summary(1, { state: 'published' }))).toBeNull();
    expect(readReportSummary(summary(1, { sentences_sha256: 'C'.repeat(64) }))).toBeNull();
    expect(readReportSummary(summary(1, { sentences: [{ widget: 0, section_label: 'x', text: 'y' }] }))).toBeNull();
    expect(readReportSummary(summary(1, { sentences: [{ widget: 1, section_label: 'x', text: 5 }] }))).toBeNull();
    expect(readReportSummary(summary(1, { dropped: { text_refused: -1 } }))).toBeNull();
    expect(readReportSummary(summary(1, { reviewed_by: 'a@example.com' }))).toBeNull();
    // A reviewed state without its review record, or a draft with one, is not a row this page trusts.
    expect(readReportSummary(summary(1, { state: 'approved' }))).toBeNull();
    expect(readReportSummary(summary(1, { reviewed_at: '2026-11-04T10:00:00Z' }))).toBeNull();
    expect(readReportSummary([])).toBeNull();
  });

  it('reads draft rows with an empty error, a null summary and a null requester', () => {
    expect(readReportSummaryDraft(draft(1))?.summary_id).toBe(40);
    expect(readReportSummaryDraft(draft(1, { status: 'queued', summary_id: null, requested_by: null }))?.requested_by).toBeNull();
    expect(readReportSummaryDraft(draft(1, { status: 'done' }))).toBeNull();
    expect(readReportSummaryDraft(draft(1, { summary_id: 0 }))).toBeNull();
    expect(readReportSummaryDraft(draft(1, { error_category: null }))).toBeNull();
    expect(readReportSummaryDraft(draft(1, { language: 'de' }))).toBeNull();
  });
});

describe('ReportSummaries', () => {
  it('shows a member the cited sentences as text, refused counts and draft outcomes, with no form, picker or review', async () => {
    const mock = api(list([summary(40), approved(39, { language: 'tr', document_id: 99,
      sentences: [{ widget: 1, section_label: 'Site sağlığı', text: 'Site sağlığı puanı 80.' }] })],
    [draft(51, { status: 'failed', error_category: 'summary_output_invalid', summary_id: null, requested_by: 'another_member' }),
      draft(50, { status: 'failed', error_category: 'brand_new_code', summary_id: null }), draft(49)], { can_review: false }));
    const { root } = await render(mock);
    expect(mock.projectReportSummaries).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(mock.projectResearch).not.toHaveBeenCalled();
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('requested, approved, rejected and withdrawn by owners and admins');
    const rows = Array.from(root.querySelectorAll('.rs-list > li'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Weekly health');
    expect(rows[0].textContent).toContain('Draft, waiting for an owner or admin');
    expect(rows[0].querySelector('.rs-cite')?.textContent).toContain('Section 1: Site health');
    // Model text is text: no markup is rendered and the sentence carries its own language.
    const text = rows[0].querySelector('.rs-text') as HTMLElement;
    expect(text.textContent).toContain('<b>not markup</b>');
    expect(text.getAttribute('lang')).toBe('en');
    expect(root.querySelector('.rs-list b')).toBeNull();
    expect(rows[0].textContent).toContain('1 refused text (a link, an address or markup)');
    expect(rows[0].textContent).toContain('2 used a number or date its section does not show');
    expect(rows[0].textContent).not.toContain('cited no existing section');
    expect(rows[0].querySelector('button')).toBeNull();
    expect(rows[1].textContent).toContain('document #99');
    expect(rows[1].textContent).toContain('approved by another member');
    expect(rows[1].querySelector('.rs-text')?.getAttribute('lang')).toBe('tr');
    expect(rows[1].querySelector('button')).toBeNull();
    const jobs = Array.from(root.querySelectorAll('.rs-drafts li'));
    expect(jobs[0].textContent).toContain('no drafted sentence passed the checks');
    expect(jobs[0].textContent).toContain('requested by another member');
    // An unknown code is shown as text, not hidden.
    expect(jobs[1].textContent).toContain('brand_new_code');
    expect(jobs[2].textContent).toContain('Draft stored');
    expect(jobs[2].textContent).toContain('summary #40');
    // Known rules are translated in Turkish; an unknown one stays as English text marked as such.
    const rules = Array.from(root.querySelectorAll('.rs-rules li'));
    expect(rules).toHaveLength(2);
    expect(rules[1].textContent).toBe('A brand-new platform rule.');
  });

  it('refuses a malformed list as one error state, never a half page, and recovers on refresh', async () => {
    const broken = list([summary(40, { sentences_sha256: 'x' })]);
    const mock = api(broken);
    const { fixture, root } = await render(mock);
    expect(alertText(root)).toContain('Report summaries are unavailable right now');
    expect(root.querySelector('.rs-list')).toBeNull();
    for (const body of [{ ...list().body, method: 'other' }, { ...list().body, draft_method: 'x' }, { ...list().body, drafts: 'none' },
      { ...list().body, summaries: Array.from({ length: 51 }, (_, index) => summary(index + 1)) }]) {
      mock.projectReportSummaries.mockResolvedValueOnce({ status: 200, body });
      await click(fixture, root, 'Refresh');
      expect(alertText(root)).toContain('Report summaries are unavailable right now');
    }
    mock.projectReportSummaries.mockResolvedValueOnce(list([summary(40)]));
    await click(fixture, root, 'Refresh');
    expect(root.querySelectorAll('.rs-list > li')).toHaveLength(1);
  });

  it('offers only priced standard-access models with the advice, matches accounts and queues the exact draft once', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    expect(mock.projectResearch).toHaveBeenCalledExactlyOnceWith(7, 9);
    const models = Array.from(el(root, 'rs-model').options).map((option) => option.textContent?.trim());
    expect(models).toEqual(['Choose a model', 'claude-sonnet-5-5']);
    expect(el(root, 'rs-model').getAttribute('aria-describedby')).toBe('rs-model-help');
    expect(root.querySelector('#rs-model-help')?.textContent).toContain('claude-sonnet-5-5 ($2 / $10)');
    // Accounts follow the chosen model's provider.
    expect(el(root, 'rs-account').options).toHaveLength(1);
    await fill(fixture, root);
    expect(Array.from(el(root, 'rs-account').options).map((option) => option.textContent?.trim())).toEqual(['Choose an account', 'Team key (organization)']);
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(mock.queueProjectReportSummary).toHaveBeenCalledTimes(1);
    const [organizationId, projectId, command] = mock.queueProjectReportSummary.mock.calls[0] as unknown[];
    expect([organizationId, projectId]).toEqual([7, 9]);
    expect(command).toEqual({ idempotency_key: expect.stringMatching(/^[0-9a-f]{32}$/), document_id: 12, language: 'en',
      ai_processing_permission: true, model_id: 3, account_id: 21, max_output_tokens: 1024, max_cost_usd: '0.50' });
    expect(statusText(root)).toContain('Draft requested.');
    expect(root.querySelector('.rs-drafts li')?.textContent).toContain('Queued');
    // The permission is per request: it has to be given again.
    expect((root.querySelector('.rs-check input') as HTMLInputElement).checked).toBe(false);
  });

  it('checks the input before any request', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    for (const [values, message] of [
      [{ doc: '0' }, 'Choose a report document.'],
      [{ tokens: '5000' }, 'Enter an output-token ceiling from 256 to 4,096'],
      [{ tokens: '3000' }, 'no more than the model allows'],
      [{ tokens: '255' }, 'Enter an output-token ceiling'],
      [{ cost: '0' }, 'Enter a maximum cost above 0'],
      [{ cost: '101' }, 'Enter a maximum cost above 0'],
      [{ cost: '1e2' }, 'Enter a maximum cost above 0'],
      [{ allow: false }, 'Allow the report sections to be sent to the model.'],
    ] as const) {
      await fill(fixture, root, values);
      await click(fixture, root, 'Request a draft (uses one AI unit)');
      expect(alertText(root), message).toContain(message);
    }
    expect(mock.queueProjectReportSummary).not.toHaveBeenCalled();
  });

  it('keeps the idempotency key only across an unconfirmed answer and rotates it after any confirmed one', async () => {
    const mock = api(list(), { queueProjectReportSummary: vi.fn(async (): Promise<Result> => { throw new Error('network'); }) });
    const { fixture, root } = await render(mock);
    await fill(fixture, root);
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(alertText(root)).toContain('could not be confirmed');
    mock.queueProjectReportSummary.mockResolvedValueOnce({ status: 502, body: {} });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    mock.queueProjectReportSummary.mockResolvedValueOnce(queued());
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(keyOf(mock, 1)['idempotency_key']).toBe(keyOf(mock, 0)['idempotency_key']);
    expect(keyOf(mock, 2)['idempotency_key']).toBe(keyOf(mock, 0)['idempotency_key']);
    // After the confirmed 202, the same input (for example a new draft after a reject) is a new request.
    await fill(fixture, root);
    mock.queueProjectReportSummary.mockResolvedValueOnce({ status: 409, body: { errors: [{ message: 'x', code: 'summary_open' }] } });
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(keyOf(mock, 3)['idempotency_key']).not.toBe(keyOf(mock, 0)['idempotency_key']);
    expect(alertText(root)).toContain('already has an open summary in that language');
    // A changed input never reuses a key, even after an unconfirmed answer.
    mock.queueProjectReportSummary.mockRejectedValueOnce(new Error('network'));
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    await fill(fixture, root, { language: 'tr' });
    mock.queueProjectReportSummary.mockResolvedValueOnce(queued({ language: 'tr' }));
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    expect(keyOf(mock, 5)['idempotency_key']).not.toBe(keyOf(mock, 4)['idempotency_key']);
    expect(keyOf(mock, 5)['language']).toBe('tr');
  });

  it('explains queue refusals: in flight, unknown 409, the AI allowance, the rate limit, roles and billing', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    for (const [answer, message] of [
      [{ status: 409, body: { errors: [{ message: 'summary_in_flight', code: 'summary_in_flight' }] } }, 'already running'],
      [{ status: 409, body: { errors: [{ message: 'Report summaries need a standard-access structured-output model.', code: null }] } }, 'Choose a standard-access model with structured output.'],
      [{ status: 409, body: { errors: [{ message: 'Something new.' }] } }, 'The draft was not requested.'],
      [{ status: 429, body: { errors: [{ message: 'AI allowance unavailable.', code: 'ai_units_exhausted' }] } }, 'AI allowance of this organization'],
      [{ status: 429, body: { errors: [{ message: 'Too many report summary requests. Try again later.' }] } }, 'Too many AI requests.'],
      [{ status: 403, body: {} }, 'Only organization owners and admins'],
      [{ status: 404, body: {} }, 'plan may no longer allow them'],
      [{ status: 202, body: { draft: draft(60, { document_id: 11 }) } }, 'could not be confirmed'],
    ] as const) {
      mock.queueProjectReportSummary.mockResolvedValueOnce(answer as Result);
      await fill(fixture, root);
      await click(fixture, root, 'Request a draft (uses one AI unit)');
      expect(alertText(root), message).toContain(message);
    }
    // A mismatched 202 is never merged into the list.
    expect(root.querySelectorAll('.rs-drafts li')).toHaveLength(0);
  });

  it('says AI summaries are off until configured, and separates a failed model list from that', async () => {
    const off = api(list(), { projectResearch: vi.fn(async () => research({ models: [{ id: 4, provider_id: 2, name: 'x', access_tier: 'standard',
      max_output_tokens: null, price_known: false }] })) });
    const first = await render(off);
    expect(first.root.querySelector('form')).toBeNull();
    expect(first.root.textContent).toContain('AI summaries are off until a standard-access model');
    TestBed.resetTestingModule();
    const failed = api(list(), { projectResearch: vi.fn(async () => ({ status: 500, body: {} })) });
    const second = await render(failed);
    expect(second.root.querySelector('form')).toBeNull();
    expect(alertText(second.root)).toContain('The list of AI models is unavailable right now');
    expect(second.root.textContent).not.toContain('off until');
    failed.projectResearch.mockResolvedValueOnce(research());
    await click(second.fixture, second.root, 'Refresh');
    expect(second.root.querySelector('form')).not.toBeNull();
    TestBed.resetTestingModule();
    const empty = await render(api(list()), 'en', []);
    expect(empty.root.textContent).toContain('No report document to summarize yet');
    expect(empty.root.querySelector('form')).toBeNull();
  });

  it('notes an open summary for the chosen report and language', async () => {
    const { fixture, root } = await render(api(list([approved(40)])));
    await fill(fixture, root);
    expect(root.querySelector('.rs-open')?.textContent).toContain('already has an open summary in that language');
    await fill(fixture, root, { language: 'tr' });
    expect(root.querySelector('.rs-open')).toBeNull();
  });

  it('C22.1p checks the exact draft input and stays quiet for an invalid form, an open summary, a member and after the launch', async () => {
    const mock = api(list([approved(40)]), { queueProjectReportSummary: vi.fn(async (): Promise<Result> => queued({ language: 'tr' })) });
    const { fixture, root } = await render(mock);
    const component = fixture.componentInstance;
    await fill(fixture, root, { allow: false });
    expect(component.summaryEstimateInput()).toBeNull(); // AI processing not allowed yet
    await fill(fixture, root); // English already has an approved summary, which the form shows and the launch refuses
    expect(root.querySelector('.rs-open')).not.toBeNull(); expect(component.summaryEstimateInput()).toBeNull();
    await fill(fixture, root, { language: 'tr' });
    const input = { document_id: 12, language: 'tr', ai_processing_permission: true, model_id: 3, account_id: 21, max_output_tokens: 1024, max_cost_usd: '0.50' };
    expect(component.summaryEstimateInput()).toEqual(input);
    await vi.waitFor(() => expect(mock.projectUsageEstimate).toHaveBeenCalledTimes(1));
    expect(mock.projectUsageEstimate).toHaveBeenCalledWith(7, 9, { handler: 'draft_report_summary', input });
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#rs-usage-check')?.textContent).toContain('This run would reserve 1 usage unit and fits'); });
    expect(root.querySelector('button[aria-describedby=rs-usage-check]')?.textContent).toContain('Request a draft (uses one AI unit)');
    for (const cost of ['0', '0.000000', '1e1', '100.000001', '1000']) {
      await fill(fixture, root, { language: 'tr', cost }); expect(component.summaryEstimateInput(), cost).toBeNull();
    }
    await fill(fixture, root, { language: 'tr', tokens: '2049' }); // over the model's own 2,048 ceiling
    expect(component.summaryEstimateInput()).toBeNull();
    await fill(fixture, root, { language: 'tr' }); expect(component.summaryEstimateInput()).toEqual(input);
    await click(fixture, root, 'Request a draft (uses one AI unit)');
    const { idempotency_key, ...body } = keyOf(mock, 0); expect(typeof idempotency_key).toBe('string'); expect(body).toEqual(input);
    expect(statusText(root)).toContain('Draft requested.');
    expect(component.summaryEstimateInput()).toBeNull(); // the confirmed launch unticks the permission
    // A member (below the launch's owner/admin check) gets no form and no input.
    TestBed.resetTestingModule();
    const member = await render(api(list([], [], { can_review: false })));
    expect(member.root.querySelector('form')).toBeNull(); expect(member.fixture.componentInstance.summaryEstimateInput()).toBeNull();
  });

  it('approves the exact shown draft after a confirmation and tells the user to preview the email again', async () => {
    const mock = api(list([summary(40)]));
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Approve…');
    expect(mock.reviewProjectReportSummary).not.toHaveBeenCalled();
    expect(root.querySelector('.rs-confirm')?.textContent).toContain('Approve exactly these sentences?');
    await click(fixture, root, 'Cancel');
    expect(root.querySelector('.rs-confirm')).toBeNull();
    await click(fixture, root, 'Approve…');
    await click(fixture, root, 'Approve these sentences');
    expect(mock.reviewProjectReportSummary).toHaveBeenCalledExactlyOnceWith(7, 9, 40, { decision: 'approve', sentences_sha256: SHA });
    expect(statusText(root)).toContain('preview the email again before approving it');
    const row = root.querySelector('.rs-list > li') as HTMLElement;
    expect(row.textContent).toContain('Approved: joins later emails');
    expect(row.textContent).toContain('approved by you');
    expect(Array.from(row.querySelectorAll('button')).map((item) => item.textContent?.trim())).toEqual(['Withdraw…']);
  });

  it('withdraws an approved summary and rejects a draft, and refuses an answer that is not the decided row', async () => {
    const withdrawn = summary(39, { state: 'withdrawn', reviewed_by: 'another_member', reviewed_at: '2026-11-04T10:00:00Z',
      withdrawn_by: 'you', withdrawn_at: '2026-11-05T10:00:00Z' });
    const rejected = summary(40, { state: 'rejected', reviewed_by: 'you', reviewed_at: '2026-11-05T10:00:00Z' });
    const mock = api(list([summary(40), approved(39)]), { reviewProjectReportSummary: vi.fn(async (_o: number, _p: number, id: number) =>
      ({ status: 200, body: { summary: id === 39 ? withdrawn : rejected } })) });
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Withdraw…');
    expect(root.querySelector('.rs-confirm')?.textContent).toContain('still sends the text it was approved with');
    await click(fixture, root, 'Withdraw the summary');
    expect(mock.reviewProjectReportSummary).toHaveBeenLastCalledWith(7, 9, 39, { decision: 'withdraw', sentences_sha256: SHA });
    expect(statusText(root)).toContain('Summary withdrawn.');
    expect(statusText(root)).toContain('Preview the email again');
    await click(fixture, root, 'Reject…');
    await click(fixture, root, 'Reject the draft');
    expect(mock.reviewProjectReportSummary).toHaveBeenLastCalledWith(7, 9, 40, { decision: 'reject', sentences_sha256: SHA });
    expect(statusText(root)).toContain('Draft rejected.');
    expect(statusText(root)).not.toContain('Preview the email again');
    const rows = Array.from(root.querySelectorAll('.rs-list > li'));
    expect(rows[0].textContent).toContain('rejected by you');
    expect(rows[1].textContent).toContain('withdrawn by you');
    expect(root.querySelectorAll('.rs-list button')).toHaveLength(0);
    // An answer for another digest or state is not taken as the decision.
    TestBed.resetTestingModule();
    const odd = api(list([summary(40)]), { reviewProjectReportSummary: vi.fn(async () => ({ status: 200,
      body: { summary: approved(40, { sentences_sha256: 'd'.repeat(64) }) } })) });
    const second = await render(odd);
    await click(second.fixture, second.root, 'Approve…');
    await click(second.fixture, second.root, 'Approve these sentences');
    expect(alertText(second.root)).toContain('could not be confirmed');
    expect(second.root.querySelector('.rs-list > li')?.textContent).toContain('Draft, waiting');
  });

  it('reloads the list after a 409 and explains other review refusals', async () => {
    const mock = api(list([summary(40)]), { reviewProjectReportSummary: vi.fn(async () => ({ status: 409,
      body: { errors: [{ message: 'This summary was already reviewed.' }] } })) });
    const { fixture, root } = await render(mock);
    mock.projectReportSummaries.mockResolvedValueOnce(list([approved(40)]));
    await click(fixture, root, 'Approve…');
    await click(fixture, root, 'Approve these sentences');
    await settle(fixture); // the reload runs after the refused review's answer
    expect(mock.projectReportSummaries).toHaveBeenCalledTimes(2);
    expect(alertText(root)).toContain('changed or was already reviewed. The list was reloaded');
    expect(root.querySelector('.rs-list > li')?.textContent).toContain('approved by another member');
    for (const [status, message] of [[404, 'This summary is unavailable'], [429, 'Too many report summary requests.'],
      [403, 'Only organization owners and admins'], [500, 'could not be confirmed']] as const) {
      mock.reviewProjectReportSummary.mockResolvedValueOnce({ status, body: {} });
      await click(fixture, root, 'Withdraw…');
      await click(fixture, root, 'Withdraw the summary');
      expect(alertText(root), String(status)).toContain(message);
    }
  });

  it('shows Turkish text, Turkish rules and a Turkish default summary language', async () => {
    const { root } = await render(api(list([summary(40)], [draft(49, { status: 'failed', error_category: 'request_outcome_unknown' })])), 'tr');
    expect(root.querySelector('h2')?.textContent).toBe('Yapay zekâ rapor özetleri');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(el(root, 'rs-language').value).toBe('tr');
    expect(root.querySelector('#rs-model-help')?.textContent).toContain('Önerilen');
    const rules = Array.from(root.querySelectorAll('.rs-rules li'));
    expect(rules[0].textContent).toContain('Seçilen modele yalnızca');
    expect(rules[0].getAttribute('lang')).toBeNull();
    expect(rules[1].getAttribute('lang')).toBe('en');
    expect(root.textContent).toContain('Taslak, bir sahip veya yönetici bekleniyor');
    expect(root.textContent).toContain('model isteğinin sonucu bilinmiyor');
    expect(root.textContent).toContain('Onayla…');
  });
});
