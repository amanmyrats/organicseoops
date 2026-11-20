import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { readReportPendingDelivery, readReportSchedule, readReportScheduleRun, ReportSchedules } from './report-schedules';

type Result = { status: number; body: Record<string, unknown> };

const SHA = 'a'.repeat(64);
const DISCLOSURE = 'An approved report email leaves your organization. The recipient can forward it and a sent email cannot be recalled.';
const TEMPLATES = [{ key: 'site_health_overview', widget_kinds: ['site_health'], max_widgets: 12 }, { key: 'custom', widget_kinds: null, max_widgets: 12 }];
const DOCS = [{ id: 12, template: 'site_health_overview', title: 'Weekly health', widget_count: 1, widget_kinds: ['site_health'],
  size_bytes: 800, created_at: '2026-11-03T08:00:00Z', branded: false }];
const schedule = (id: number, overrides: Record<string, unknown> = {}) => ({ id, template: 'site_health_overview', widget_kinds: ['site_health'],
  title: 'Weekly client report', language: 'en', cadence: 'weekly', recipient_count: 2, recipients: ['a@example.com', 'b@example.com'],
  enabled: true, next_run_at: '2026-11-24T08:00:00+00:00', last_run_at: '2026-11-17T08:00:00+00:00', skipped_occurrences: 0,
  last_error_category: '', created_by: 'you', created_at: '2026-11-10T08:00:00+00:00', ...overrides });
const run = (id: number, overrides: Record<string, unknown> = {}) => ({ id, schedule_id: 3, scheduled_for: '2026-11-17T08:00:00+00:00',
  state: 'created', error_category: '', document_id: 40, created_at: '2026-11-17T08:01:00+00:00',
  sources: [{ kind: 'site_health', as_of: '2026-11-16', source: { site_health_snapshot_id: 8, crawl_run_id: '<b>x</b>' } }], ...overrides });
const pendingRow = (id: number, overrides: Record<string, unknown> = {}) => ({ id, schedule_id: 3, run_id: 5, document_id: 40, language: 'en',
  recipient: 'a@example.com', state: 'pending', error_category: '', delivery_id: null, decided_by: null, decided_at: null,
  created_at: '2026-11-17T08:01:00+00:00', can_approve: true, ...overrides });
const viewer = (row: Record<string, unknown>) => ({ ...row, recipient: null, can_approve: false });
const list = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { method: 'report-schedule-v1', enabled: true, can_manage: true,
  rules: ['Missed occurrences are not made up; a paused schedule resumes from now.'], limits: { max_enabled: 5, max_recipients: 10, cadences: ['weekly', 'monthly'] },
  schedules: [schedule(3)], has_more: false, runs: [run(5), run(4, { state: 'skipped', error_category: 'source_missing', document_id: null, sources: [] })],
  runs_has_more: false, pending: [pendingRow(7), pendingRow(6, { state: 'dropped', error_category: 'superseded', can_approve: false, decided_at: '2026-11-17T08:01:00+00:00' })],
  pending_has_more: false, disclosure: DISCLOSURE, ...overrides } });
const preview = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { recipient: 'a@example.com', language: 'en',
  subject: '[OrganicSEOOps] Acme: Weekly client report', body: 'Acme report\n<b>not markup</b>', message_sha256: SHA, body_bytes: 60,
  summary_id: null, enabled: true, disclosure: 'This message leaves your organization.', ...overrides } });
const delivery = (overrides: Record<string, unknown> = {}) => ({ id: 30, document_id: 40, language: 'en', subject: 's', recipient: 'a@example.com',
  message_sha256: SHA, attempt: 1, retry_of: null, state: 'queued', error_category: '', approved_by: 'you', created_at: '2026-11-17T09:00:00+00:00',
  sent_at: null, completed_at: null, can_resend: false, ...overrides });
const approved = (pending: Record<string, unknown> = {}, sent: Record<string, unknown> = {}): Result => ({ status: 202, body: { disclosure: DISCLOSURE,
  pending: pendingRow(7, { state: 'approved', delivery_id: 30, decided_by: 'you', decided_at: '2026-11-17T09:00:00+00:00', can_approve: false, ...pending }),
  delivery: delivery(sent) } });
const conflict = (message: string): Result => ({ status: 409, body: { errors: [{ message }] } });

function api(first: Result = list(), overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    projectReportSchedules: vi.fn(async (): Promise<Result> => first),
    createProjectReportSchedule: vi.fn(async (_o: number, _p: number, command: Record<string, unknown>): Promise<Result> => ({ status: 201,
      body: { schedule: schedule(9, { template: command['template'], widget_kinds: command['widget_kinds'], title: command['title'], language: command['language'],
        cadence: command['cadence'], recipients: command['recipients'], recipient_count: (command['recipients'] as unknown[]).length }), disclosure: DISCLOSURE } })),
    setProjectReportScheduleEnabled: vi.fn(async (_o: number, _p: number, id: number, enabled: boolean): Promise<Result> => ({ status: 200,
      body: { schedule: schedule(id, { enabled, next_run_at: enabled ? '2026-11-21T10:00:00+00:00' : null, last_error_category: enabled ? '' : 'paused' }) } })),
    previewProjectReportDelivery: vi.fn(async (): Promise<Result> => preview()),
    approveProjectReportPending: vi.fn(async (): Promise<Result> => approved()),
    dismissProjectReportPending: vi.fn(async (): Promise<Result> => ({ status: 200,
      body: { pending: pendingRow(7, { state: 'dismissed', decided_by: 'you', decided_at: '2026-11-17T09:00:00+00:00', can_approve: false }) } })),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en') {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(ReportSchedules);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.componentRef.setInput('documents', DOCS);
  fixture.componentRef.setInput('templates', TEMPLATES);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: ComponentFixture<ReportSchedules>) {
  for (let i = 0; i < 3; i++) { fixture.detectChanges(); await fixture.whenStable(); await new Promise((resolve) => setTimeout(resolve)); }
  fixture.detectChanges();
}
async function click(fixture: ComponentFixture<ReportSchedules>, root: HTMLElement, text: string, index = 0) {
  const button = Array.from(root.querySelectorAll('button')).filter((item) => item.textContent?.trim() === text)[index];
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
async function set(fixture: ComponentFixture<ReportSchedules>, root: HTMLElement, selector: string, value: string | boolean) {
  const element = root.querySelector(selector) as HTMLInputElement;
  if (typeof value === 'boolean') { element.checked = value; element.dispatchEvent(new Event('change')); }
  else { element.value = value; element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input')); }
  await settle(fixture);
}
async function fillCreate(fixture: ComponentFixture<ReportSchedules>, root: HTMLElement, recipients = ' A@Example.com\nb@example.com ') {
  await set(fixture, root, '#rsc-title', '  Monthly client report ');
  await set(fixture, root, '#rsc-recipients', recipients);
  await set(fixture, root, '#rsc-cadence', 'monthly');
  await set(fixture, root, '#rsc-language', 'tr');
  await set(fixture, root, '.rsc-form .rsc-check input', true);
}
const alertText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="alert"]')).map((item) => item.textContent).join(' ');
const statusText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="status"]')).map((item) => item.textContent).join(' ');
const lists = (root: HTMLElement) => Array.from(root.querySelectorAll('.rsc-list'));

describe('report schedule readers', () => {
  it('ties addresses and approvals to the role and outcomes to their state', () => {
    expect(readReportSchedule(schedule(1), true)?.recipients).toHaveLength(2);
    expect(readReportSchedule(schedule(1, { recipients: null }), false)?.recipients).toBeNull();
    expect(readReportSchedule(schedule(1), false)).toBeNull();
    expect(readReportSchedule(schedule(1, { recipients: ['a@example.com'] }), true)).toBeNull();
    expect(readReportSchedule(schedule(1, { next_run_at: null }), true)).toBeNull();
    expect(readReportSchedule(schedule(1, { enabled: false, next_run_at: null }), true)?.enabled).toBe(false);
    expect(readReportSchedule(schedule(1, { cadence: 'daily' }), true)).toBeNull();
    expect(readReportSchedule(schedule(1, { created_by: 'x@example.com' }), true)).toBeNull();
    expect(readReportScheduleRun(run(1))?.document_id).toBe(40);
    expect(readReportScheduleRun(run(1, { document_id: null }))).toBeNull();
    expect(readReportScheduleRun(run(1, { state: 'skipped', document_id: 40 }))).toBeNull();
    expect(readReportScheduleRun(run(1, { sources: [{ kind: 'site_health', as_of: null, source: 'x' }] }))).toBeNull();
    expect(readReportPendingDelivery(pendingRow(1), true)?.can_approve).toBe(true);
    expect(readReportPendingDelivery(viewer(pendingRow(1)), false)?.recipient).toBeNull();
    expect(readReportPendingDelivery(pendingRow(1), false)).toBeNull();
    expect(readReportPendingDelivery({ ...viewer(pendingRow(1)), can_approve: true }, false)).toBeNull();
    expect(readReportPendingDelivery(pendingRow(1, { state: 'dismissed' }), true)).toBeNull();
    expect(readReportPendingDelivery(pendingRow(1, { state: 'approved', can_approve: false }), true)).toBeNull();
    expect(readReportPendingDelivery(pendingRow(1, { delivery_id: 3 }), true)).toBeNull();
  });
});

describe('ReportSchedules', () => {
  it('shows a viewer schedules, occurrences with their sources and waiting rows without addresses or actions', async () => {
    const mock = api(list({ can_manage: false, enabled: false,
      schedules: [schedule(3, { recipients: null, skipped_occurrences: 2, last_error_category: 'source_missing' }),
        schedule(2, { recipients: null, enabled: false, next_run_at: null, last_error_category: 'brand_new_code', created_by: 'another_member' })],
      pending: [viewer(pendingRow(7)), viewer(pendingRow(6, { state: 'dropped', error_category: 'superseded', decided_at: '2026-11-17T08:01:00+00:00' }))] }));
    const { root } = await render(mock);
    expect(mock.projectReportSchedules).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('approved or dismissed, by owners and admins');
    expect(root.textContent).toContain('make no documents and nothing can be approved');
    expect(root.textContent).not.toContain('@example.com');
    expect(Array.from(root.querySelectorAll('button')).map((item) => item.textContent?.trim())).toEqual(['Refresh schedules']);
    const [schedules, pending, runs] = lists(root);
    const first = schedules.querySelectorAll(':scope > li')[0];
    expect(first.textContent).toContain('2 recipients');
    expect(first.textContent).toContain('next occurrence 2026-11-24 08:00 UTC');
    expect(first.textContent).toContain('2 missed occurrences were not made up');
    expect(first.textContent).toContain('last occurrence skipped: a widget had no stored source');
    const second = schedules.querySelectorAll(':scope > li')[1];
    expect(second.textContent).toContain('Stopped');
    expect(second.textContent).toContain('created by another member');
    expect(second.querySelector('[lang=""]:not(strong)')?.textContent).toBe('brand_new_code');
    expect(pending.textContent).toContain('Weekly client report');
    expect(pending.textContent).toContain('address visible to owners and admins');
    expect(pending.textContent).toContain('document #40');
    expect(pending.textContent).toContain('Not sendable any more — a newer occurrence replaced it');
    expect(runs.textContent).toContain('Document created; deliveries wait for approval');
    expect(runs.textContent).toContain('No document created — a widget had no stored source');
    // The chosen source is shown as text, never markup.
    const source = runs.querySelector('.rsc-sources li');
    expect(source?.textContent).toContain('Site health · as of 2026-11-16 · site_health_snapshot_id=8, crawl_run_id=<b>x</b>');
    expect(runs.querySelector('b')).toBeNull();
    expect(root.querySelector('.rsc-rules')?.getAttribute('lang')).toBe('en');
  });

  it('creates a custom schedule with the exact trimmed command, keeps the key across an unconfirmed answer and lists the new row', async () => {
    let calls = 0;
    const mock = api();
    const create = mock.createProjectReportSchedule;
    mock.createProjectReportSchedule = vi.fn(async (o: number, p: number, command: Record<string, unknown>) => {
      if (++calls === 1) throw new Error('network');
      return create(o, p, command);
    });
    const { fixture, root } = await render(mock);
    await set(fixture, root, '#rsc-template', 'custom');
    await set(fixture, root, '.rsc-kinds label:nth-of-type(5) input', true);
    await set(fixture, root, '.rsc-kinds label:nth-of-type(1) input', true);
    await fillCreate(fixture, root);
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('could not be confirmed');
    await click(fixture, root, 'Create schedule');
    expect(mock.createProjectReportSchedule).toHaveBeenCalledTimes(2);
    const [first, second] = mock.createProjectReportSchedule.mock.calls.map((call) => call[2] as Record<string, unknown>);
    expect(first['request_key']).toMatch(/^sc[0-9a-f-]{36}$/);
    expect(second['request_key']).toBe(first['request_key']);
    expect(second).toEqual({ request_key: first['request_key'], template: 'custom', widget_kinds: ['site_health', 'backlink_sample'],
      title: 'Monthly client report', language: 'tr', recipients: ['a@example.com', 'b@example.com'], cadence: 'monthly', acknowledge_external_delivery: true });
    expect(statusText(root)).toContain('Its first document is made at the next hourly check');
    expect(lists(root)[0].querySelector('li')?.textContent).toContain('Monthly client report');
    expect((root.querySelector('#rsc-title') as HTMLInputElement).value).toBe('');
  });

  it('refuses bad input before any request, explains a replay and refuses an answer for other content', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('Enter a title of 1 to 120 characters.');
    await fillCreate(fixture, root, 'a@example.com A@example.com');
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('Each recipient address can appear once.');
    await set(fixture, root, '#rsc-recipients', 'not-an-address');
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('Enter each recipient as an email address.');
    await set(fixture, root, '#rsc-recipients', Array.from({ length: 11 }, (_v, i) => `r${i}@example.com`).join('\n'));
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('Enter 1 to 10 recipient addresses.');
    await set(fixture, root, '#rsc-recipients', 'a@example.com');
    await set(fixture, root, '.rsc-form .rsc-check input', false);
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('Confirm that these reports leave the organization');
    expect(mock.createProjectReportSchedule).not.toHaveBeenCalled();
    await set(fixture, root, '.rsc-form .rsc-check input', true);
    mock.createProjectReportSchedule.mockResolvedValueOnce({ status: 201, body: { schedule: schedule(9, { title: 'Other' }), disclosure: DISCLOSURE } });
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('could not be confirmed');
    expect(lists(root)[0].querySelectorAll(':scope > li')).toHaveLength(1);
    mock.createProjectReportSchedule.mockResolvedValueOnce({ status: 200, body: { schedule: schedule(3, { title: 'Monthly client report', language: 'tr',
      cadence: 'monthly', recipients: ['a@example.com'], recipient_count: 1 }), disclosure: DISCLOSURE } });
    await click(fixture, root, 'Create schedule');
    expect(statusText(root)).toContain('This schedule already exists; nothing new was created.');
    await fillCreate(fixture, root, 'a@example.com');
    mock.createProjectReportSchedule.mockResolvedValueOnce(conflict('This project already has 5 active report schedules.'));
    await click(fixture, root, 'Create schedule');
    expect(alertText(root)).toContain('already has 5 active report schedules. Pause one first.');
  });

  it('says a schedule made while email is off makes no documents', async () => {
    const mock = api(list({ enabled: false }));
    const { fixture, root } = await render(mock);
    await fillCreate(fixture, root, 'a@example.com');
    await click(fixture, root, 'Create schedule');
    expect(mock.createProjectReportSchedule.mock.calls[0][2]).toMatchObject({ template: 'site_health_overview', widget_kinds: ['site_health'] });
    expect(statusText(root)).toContain('It makes no documents until report email is configured');
  });

  it('pauses and resumes by id, refuses a mismatched answer and explains a creator who lost authority', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Pause');
    expect(mock.setProjectReportScheduleEnabled).toHaveBeenCalledExactlyOnceWith(7, 9, 3, false);
    expect(statusText(root)).toContain('Deliveries already waiting can still be approved or dismissed.');
    expect(lists(root)[0].textContent).toContain('paused by an owner or admin');
    // Waiting rows stay approvable after a pause.
    expect(lists(root)[1].textContent).toContain('Preview the message');
    mock.setProjectReportScheduleEnabled.mockResolvedValueOnce(conflict('The person who created this schedule can no longer send reports; create a new schedule.'));
    await click(fixture, root, 'Resume');
    expect(alertText(root)).toContain('so it cannot be resumed. Create a new schedule.');
    mock.setProjectReportScheduleEnabled.mockResolvedValueOnce({ status: 200, body: { schedule: schedule(3, { enabled: false, next_run_at: null }) } });
    await click(fixture, root, 'Resume');
    expect(alertText(root)).toContain('could not be confirmed');
    await click(fixture, root, 'Resume');
    expect(statusText(root)).toContain('Schedule resumed from now');
    expect(lists(root)[0].textContent).toContain('Active');
  });

  it('previews a waiting row with its own document, address and language, then approves that exact digest', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    // Only the undecided row offers actions.
    expect(lists(root)[1].querySelectorAll(':scope > li')[1].querySelector('button')).toBeNull();
    await click(fixture, root, 'Preview the message');
    expect(mock.previewProjectReportDelivery).toHaveBeenCalledExactlyOnceWith(7, 9, { document_id: 40, recipient: 'a@example.com', language: 'en' });
    const body = root.querySelector('.rsc-body') as HTMLElement;
    expect(body.textContent).toBe('Acme report\n<b>not markup</b>');
    expect(body.querySelector('b')).toBeNull();
    // The preview opens inside its own row and names the sources its occurrence used.
    const preview = lists(root)[1].querySelector(':scope > li .rsc-preview') as HTMLElement;
    expect(preview.textContent?.replace(/\s+/g, ' ')).toContain('Sources used: Site health (site_health_snapshot_id=8, crawl_run_id=<b>x</b>)');
    await click(fixture, root, 'Approve and send');
    // The refusal shows inside the open preview, not below the lists.
    expect(preview.querySelector('[role="alert"]')?.textContent).toContain('Confirm that you approve this exact message');
    expect(mock.approveProjectReportPending).not.toHaveBeenCalled();
    await set(fixture, root, '.rsc-preview .rsc-check input', true);
    // An answer whose delivery is not the one linked to the row counts as unconfirmed and keeps the preview.
    mock.approveProjectReportPending.mockResolvedValueOnce(approved({ delivery_id: 31 }));
    await click(fixture, root, 'Approve and send');
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.rsc-preview')).not.toBeNull();
    mock.approveProjectReportPending.mockResolvedValueOnce(approved({}, { recipient: 'b@example.com' }));
    await click(fixture, root, 'Approve and send');
    expect(alertText(root)).toContain('could not be confirmed');
    await click(fixture, root, 'Approve and send');
    expect(mock.approveProjectReportPending).toHaveBeenLastCalledWith(7, 9, 7, { message_sha256: SHA, acknowledge_external_delivery: true });
    expect(root.querySelector('.rsc-preview')).toBeNull();
    expect(statusText(root)).toContain('use Refresh log there for the outcome');
    expect(lists(root)[1].textContent).toContain('Approved; see the email log');
    expect(lists(root)[1].textContent).toContain('decided by you');
  });

  it('drops the preview and reloads on a 409, keeps it on 429, and refuses a preview for another address', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    mock.previewProjectReportDelivery.mockResolvedValueOnce(preview({ recipient: 'b@example.com' }));
    await click(fixture, root, 'Preview the message');
    expect(root.querySelector('.rsc-preview')).toBeNull();
    expect(alertText(root)).toContain('could not be confirmed');
    await click(fixture, root, 'Preview the message');
    await set(fixture, root, '.rsc-preview .rsc-check input', true);
    mock.approveProjectReportPending.mockResolvedValueOnce({ status: 429, body: {} });
    await click(fixture, root, 'Approve and send');
    expect(alertText(root)).toContain('Too many report schedule requests.');
    expect(root.querySelector('.rsc-preview')).not.toBeNull();
    mock.projectReportSchedules.mockResolvedValueOnce(list({ pending: [pendingRow(7, { state: 'dismissed', decided_by: 'another_member',
      decided_at: '2026-11-17T09:00:00+00:00', can_approve: false })] }));
    mock.approveProjectReportPending.mockResolvedValueOnce(conflict('This scheduled delivery was already decided.'));
    await click(fixture, root, 'Approve and send');
    expect(mock.projectReportSchedules).toHaveBeenCalledTimes(2);
    expect(root.querySelector('.rsc-preview')).toBeNull();
    expect(alertText(root)).toContain('no longer waiting (approved, dismissed or replaced by a newer occurrence). The list was reloaded.');
    expect(lists(root)[1].textContent).toContain('decided by another member');
  });

  it('shows that a message cannot be approved while email is off, and drops a preview whose row a refresh decided', async () => {
    const mock = api();
    mock.previewProjectReportDelivery.mockResolvedValueOnce(preview({ enabled: false }));
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Preview the message');
    expect(root.querySelector('.rsc-preview')?.textContent).toContain('cannot be approved');
    expect(Array.from(root.querySelectorAll('.rsc-preview button')).map((item) => item.textContent?.trim())).toEqual(['Close preview']);
    await click(fixture, root, 'Close preview');
    await click(fixture, root, 'Preview the message');
    expect(root.querySelector('.rsc-preview')).not.toBeNull();
    mock.projectReportSchedules.mockResolvedValueOnce(list({ pending: [pendingRow(7, { state: 'dropped', error_category: 'superseded',
      decided_at: '2026-11-24T08:01:00+00:00', can_approve: false })] }));
    await click(fixture, root, 'Refresh schedules');
    expect(root.querySelector('.rsc-preview')).toBeNull();
    mock.projectReportSchedules.mockRejectedValueOnce(new Error('offline'));
    await click(fixture, root, 'Refresh schedules');
    expect(alertText(root)).toContain('could not be refreshed');
    expect(lists(root)[0].textContent).toContain('Weekly client report');
  });

  it('dismisses only after a second confirming click and only when the answer is that row, dismissed', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Dismiss');
    expect(mock.dismissProjectReportPending).not.toHaveBeenCalled();
    await click(fixture, root, 'Cancel');
    expect(root.textContent).not.toContain('Confirm dismiss');
    await click(fixture, root, 'Dismiss');
    mock.dismissProjectReportPending.mockResolvedValueOnce({ status: 200, body: { pending: pendingRow(7) } });
    await click(fixture, root, 'Confirm dismiss');
    expect(alertText(root)).toContain('could not be confirmed');
    await click(fixture, root, 'Confirm dismiss');
    expect(mock.dismissProjectReportPending).toHaveBeenLastCalledWith(7, 9, 7);
    expect(statusText(root)).toContain('This delivery will not be sent.');
    expect(lists(root)[1].textContent).toContain('Dismissed, not sent');
    expect(lists(root)[1].querySelector('button')).toBeNull();
  });

  it.each([
    ['another method version', list({ method: 'other' })],
    ['a missing bound flag', list({ runs_has_more: undefined })],
    ['addresses shown to a viewer', list({ can_manage: false, pending: [] })],
    ['a viewer row that can be approved', list({ can_manage: false, schedules: [], pending: [{ ...viewer(pendingRow(7)), can_approve: true }] })],
    ['a skipped run with a document', list({ runs: [run(4, { state: 'skipped' })] })],
    ['more than 50 rows', list({ runs: Array.from({ length: 51 }, (_v, i) => run(i + 1)) })],
    ['unknown limits', list({ limits: { max_enabled: 5, max_recipients: 10, cadences: ['daily'] } })],
    ['a non-200 answer', { status: 403, body: {} }],
  ])('shows an error state and no rows for %s', async (_name, answer) => {
    const { root } = await render(api(answer as Result));
    expect(alertText(root)).toContain('Report schedules are unavailable right now.');
    expect(root.querySelector('.rsc-list')).toBeNull();
    expect(root.querySelector('form')).toBeNull();
  });

  it('shows Turkish text and dates, and the 50-row bounds', async () => {
    const { root } = await render(api(list({ has_more: true, pending_has_more: true, runs_has_more: true })), 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Rapor zamanlamaları');
    expect(root.textContent).toContain('Yeni zamanlama');
    expect(root.textContent).toContain('sonraki çalışma 24.11.2026 08:00 UTC');
    expect(root.textContent).toContain('Belge oluşturuldu; teslimatlar onay bekliyor');
    expect(root.textContent).toContain('Site sağlığı · tarih: 16.11.2026');
    expect(root.textContent).toContain('Yalnızca 50 zamanlama listelenir');
    expect(root.textContent).toContain('Yalnızca 50 teslimat listelenir');
    expect(root.textContent).toContain('Yalnızca en yeni 50 çalışma listelenir.');
    expect((root.querySelector('#rsc-language option[value="tr"]') as HTMLOptionElement).selected).toBe(true);
  });
});
