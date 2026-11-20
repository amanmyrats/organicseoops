import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { readReportEmailDelivery, readReportEmailPreview, ReportEmailDeliveries } from './report-email-deliveries';

type Result = { status: number; body: Record<string, unknown> };

const DISCLOSURE = 'An approved report email leaves your organization. The recipient can forward it and a sent email cannot be recalled.';
const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const doc = (id: number, title: string) => ({ id, template: 'site_health_overview', title, widget_count: 1, widget_kinds: ['site_health'],
  size_bytes: 800, created_at: '2026-11-03T08:00:00Z', branded: false });
const DOCS = [doc(12, 'Weekly health'), doc(11, 'Older')];
const delivery = (id: number, overrides: Record<string, unknown> = {}) => ({ id, document_id: 12, language: 'en',
  subject: '[OrganicSEOOps] Acme: Weekly health', recipient: 'client@example.com', message_sha256: SHA, attempt: 1, retry_of: null,
  state: 'sent', error_category: '', approved_by: 'you', created_at: '2026-11-04T09:15:00+00:00', sent_at: '2026-11-04T09:16:00+00:00',
  completed_at: '2026-11-04T09:16:01+00:00', can_resend: false, ...overrides });
const viewerRow = (id: number, overrides: Record<string, unknown> = {}) =>
  delivery(id, { recipient: null, message_sha256: null, approved_by: 'another_member', ...overrides });
const list = (deliveries: unknown[] = [], overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: {
  method: 'report-email-delivery-v1', enabled: true, can_send: true, deliveries, has_more: false, disclosure: DISCLOSURE, ...overrides } });
const preview = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { recipient: 'client@example.com', language: 'en',
  subject: '[OrganicSEOOps] Acme: Weekly health', body: 'Acme report\n\nSite health (as of 2026-11-02)\n  score: 80\n<b>not markup</b>',
  message_sha256: SHA, body_bytes: 120, summary_id: null, enabled: true, disclosure: 'This message leaves your organization.', ...overrides } });
const queued = (overrides: Record<string, unknown> = {}): Result => ({ status: 202, body: { disclosure: DISCLOSURE,
  delivery: delivery(30, { state: 'queued', sent_at: null, completed_at: null, ...overrides }) } });
const conflict = (message: string): Result => ({ status: 409, body: { errors: [{ message }] } });

function api(first: Result, overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    projectReportDeliveries: vi.fn(async (): Promise<Result> => first),
    previewProjectReportDelivery: vi.fn(async (): Promise<Result> => preview()),
    approveProjectReportDelivery: vi.fn(async (): Promise<Result> => queued()),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en', documents: unknown[] = DOCS) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(ReportEmailDeliveries);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.componentRef.setInput('documents', documents);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: ComponentFixture<ReportEmailDeliveries>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));
  await fixture.whenStable(); fixture.detectChanges();
}
const el = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLInputElement & HTMLSelectElement;
async function fill(fixture: ComponentFixture<ReportEmailDeliveries>, root: HTMLElement,
                    values: { doc?: string; recipient?: string; language?: string } = {}) {
  const select = el(root, 'red-document');
  select.value = values.doc ?? '12'; select.dispatchEvent(new Event('change'));
  const recipient = el(root, 'red-recipient');
  recipient.value = values.recipient ?? ' Client@Example.com '; recipient.dispatchEvent(new Event('input'));
  const language = el(root, 'red-language');
  language.value = values.language ?? 'en'; language.dispatchEvent(new Event('change'));
  await settle(fixture);
}
async function click(fixture: ComponentFixture<ReportEmailDeliveries>, root: HTMLElement, text: string) {
  const button = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
async function acknowledge(fixture: ComponentFixture<ReportEmailDeliveries>, root: HTMLElement) {
  const box = root.querySelector('.red-check input') as HTMLInputElement;
  box.checked = true; box.dispatchEvent(new Event('change'));
  await settle(fixture);
}
const alertText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="alert"]')).map((item) => item.textContent).join(' ');
const statusText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="status"]')).map((item) => item.textContent).join(' ');

describe('report email readers', () => {
  it('accepts owner and viewer rows and refuses malformed ones', () => {
    expect(readReportEmailDelivery(delivery(1))?.id).toBe(1);
    expect(readReportEmailDelivery(viewerRow(1))?.recipient).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { state: 'bounced' }))).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { message_sha256: 'A'.repeat(64) }))).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { attempt: 0 }))).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { language: 'de' }))).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { approved_by: 'x@example.com' }))).toBeNull();
    // A re-send offered without the address and digest it binds, or for a sent row, is refused.
    expect(readReportEmailDelivery(viewerRow(1, { state: 'failed', can_resend: true }))).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { can_resend: true }))).toBeNull();
    expect(readReportEmailDelivery(delivery(1, { state: 'unknown', can_resend: true }))?.can_resend).toBe(true);
    expect(readReportEmailDelivery([])).toBeNull();
  });

  it('reads a preview only with a lowercase digest, a body and a disclosure', () => {
    expect(readReportEmailPreview(preview().body)?.message_sha256).toBe(SHA);
    expect(readReportEmailPreview(preview({ message_sha256: 'x' }).body)).toBeNull();
    expect(readReportEmailPreview(preview({ body: '' }).body)).toBeNull();
    expect(readReportEmailPreview(preview({ summary_id: 0 }).body)).toBeNull();
    expect(readReportEmailPreview(preview({ enabled: 'yes' }).body)).toBeNull();
    expect(readReportEmailPreview(preview({ disclosure: '' }).body)).toBeNull();
  });
});

describe('ReportEmailDeliveries', () => {
  it('shows a viewer the log without addresses, a form or re-send, and says who sends', async () => {
    const mock = api(list([viewerRow(4, { state: 'unknown', error_category: 'delivery_uncertain' }), viewerRow(3, { error_category: 'new_code_x' })],
      { can_send: false }));
    const { root } = await render(mock);
    expect(mock.projectReportDeliveries).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('previewed, approved and re-sent by owners and admins');
    const rows = Array.from(root.querySelectorAll('.red-list li'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('address visible to owners and admins');
    expect(rows[0].textContent).toContain('Outcome unknown, never re-sent automatically');
    expect(rows[0].textContent).toContain('the mail server did not confirm the message');
    expect(rows[0].textContent).toContain('Weekly health');
    expect(rows[0].textContent).toContain('approved by another member');
    expect(rows[0].querySelector('button')).toBeNull();
    // An unknown code is shown as text, not hidden.
    expect(rows[1].textContent).toContain('new_code_x');
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    ['another method', list([], { method: 'x' })],
    ['a missing enabled flag', { status: 200, body: { method: 'report-email-delivery-v1', can_send: true, deliveries: [], has_more: false, disclosure: DISCLOSURE } }],
    ['an empty disclosure', list([], { disclosure: '' })],
    ['a malformed row', list([{ id: 'x' }])],
    ['more than 50 rows', list(Array.from({ length: 51 }, (_v, i) => delivery(i + 1)))],
    ['a 403', { status: 403, body: {} }],
    ['a server error', { status: 500, body: {} }],
  ])('shows an error state and no form for %s', async (_name, first) => {
    const { root } = await render(api(first as Result));
    expect(alertText(root)).toContain('The email log is unavailable right now.');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('.red-list')).toBeNull();
  });

  it('previews the exact message as text, then approves that digest with the exact command', async () => {
    const mock = api(list([delivery(2, { document_id: 99 })]));
    const { fixture, root } = await render(mock);
    expect(root.querySelector('.red-disclosure')?.textContent).toBe(DISCLOSURE);
    expect(root.querySelector('.red-list li')?.textContent).toContain('document #99');
    await fill(fixture, root);
    // Nothing is previewed until asked: the preview budget is small.
    expect(mock.previewProjectReportDelivery).not.toHaveBeenCalled();
    await click(fixture, root, 'Preview the message');
    expect(mock.previewProjectReportDelivery).toHaveBeenCalledExactlyOnceWith(7, 9, { document_id: 12, recipient: 'Client@Example.com', language: 'en' });
    const body = root.querySelector('.red-body') as HTMLElement;
    expect(body.textContent).toContain('<b>not markup</b>');
    expect(body.querySelector('b')).toBeNull();
    expect(body.getAttribute('lang')).toBe('en');
    expect(root.querySelector('.red-preview')?.textContent).toContain('no AI summary');
    await click(fixture, root, 'Approve and send');
    expect(mock.approveProjectReportDelivery).not.toHaveBeenCalled();
    expect(alertText(root)).toContain('Confirm that you approve this exact message');
    await acknowledge(fixture, root);
    await click(fixture, root, 'Approve and send');
    expect(mock.approveProjectReportDelivery).toHaveBeenCalledExactlyOnceWith(7, 9, { document_id: 12, recipient: 'client@example.com',
      language: 'en', message_sha256: SHA, acknowledge_external_delivery: true });
    expect(root.querySelector('.red-preview')).toBeNull();
    const rows = Array.from(root.querySelectorAll('.red-list li'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Approved, not sent yet');
    expect(statusText(root)).toContain('refresh the log for the outcome');
    expect(statusText(root)).not.toContain('was sent');
  });

  it('drops the preview and the acknowledgement when the document, address or language changes', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    await acknowledge(fixture, root);
    const language = el(root, 'red-language');
    language.value = 'tr'; language.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(root.querySelector('.red-preview')).toBeNull();
    await click(fixture, root, 'Preview the message');
    expect(mock.previewProjectReportDelivery).toHaveBeenLastCalledWith(7, 9, { document_id: 12, recipient: 'Client@Example.com', language: 'tr' });
    // The answer is for English, so it is not this preview.
    expect(root.querySelector('.red-preview')).toBeNull();
    expect(alertText(root)).toContain('could not be confirmed');
    const recipient = el(root, 'red-recipient');
    recipient.value = 'other@example.com'; recipient.dispatchEvent(new Event('input'));
    language.value = 'en'; language.dispatchEvent(new Event('change'));
    await settle(fixture);
    await click(fixture, root, 'Preview the message');
    // The answer names another address, so it is refused too.
    expect(root.querySelector('.red-preview')).toBeNull();
  });

  it('says what a replayed approval returned: already sent, did not succeed, or being sent', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    for (const [state, text] of [['sent', 'already accepted by the mail server'], ['failed', 'nothing new was sent'],
                                 ['sending', 'already being handed to the mail server']] as const) {
      mock.approveProjectReportDelivery.mockResolvedValueOnce(queued({ state, sent_at: state === 'failed' ? null : '2026-11-04T09:16:00+00:00' }));
      await fill(fixture, root);
      await click(fixture, root, 'Preview the message');
      await acknowledge(fixture, root);
      await click(fixture, root, 'Approve and send');
      expect(statusText(root)).toContain(text);
      expect(statusText(root)).not.toContain('Approved. The platform sends it');
    }
    expect(root.querySelectorAll('.red-list li')).toHaveLength(1);
  });

  it.each([
    ['another document', { document_id: 11 }],
    ['another address', { recipient: 'other@example.com' }],
    ['another digest', { message_sha256: OTHER_SHA }],
    ['a malformed row', { attempt: 0 }],
  ])('does not count a 202 for %s', async (_name, overrides) => {
    const mock = api(list(), { approveProjectReportDelivery: vi.fn(async () => queued(overrides)) });
    const { fixture, root } = await render(mock);
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    await acknowledge(fixture, root);
    await click(fixture, root, 'Approve and send');
    expect(root.querySelectorAll('.red-list li')).toHaveLength(0);
    expect(alertText(root)).toContain('could not be confirmed');
    // The preview stays, because repeating the same approval is safe.
    expect(root.querySelector('.red-preview')).not.toBeNull();
  });

  it('re-sends an unknown row as the next attempt only while the message is unchanged', async () => {
    const prior = delivery(5, { state: 'unknown', error_category: 'delivery_uncertain', can_resend: true, language: 'tr' });
    const mock = api(list([prior]), {
      previewProjectReportDelivery: vi.fn(async () => preview({ language: 'tr' })),
      approveProjectReportDelivery: vi.fn(async () => queued({ id: 31, attempt: 2, retry_of: 5, language: 'tr' })),
    });
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Re-send');
    expect(mock.previewProjectReportDelivery).toHaveBeenCalledExactlyOnceWith(7, 9, { document_id: 12, recipient: 'client@example.com', language: 'tr' });
    expect(el(root, 'red-recipient').disabled).toBe(true);
    expect(root.querySelector('.red-body')?.getAttribute('lang')).toBe('tr');
    await acknowledge(fixture, root);
    await click(fixture, root, 'Approve and re-send');
    expect(mock.approveProjectReportDelivery).toHaveBeenCalledExactlyOnceWith(7, 9, { document_id: 12, recipient: 'client@example.com',
      language: 'tr', message_sha256: SHA, acknowledge_external_delivery: true, resend_of: 5 });
    const rows = Array.from(root.querySelectorAll('.red-list li'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('attempt 2');
    // The prior row is not offered again.
    expect(rows[1].querySelector('button')).toBeNull();
    expect(el(root, 'red-recipient').disabled).toBe(false);
  });

  it('refuses to re-send a message that changed and offers a new email instead', async () => {
    const prior = delivery(5, { state: 'failed', error_category: 'approval_expired', can_resend: true });
    const mock = api(list([prior]), { previewProjectReportDelivery: vi.fn(async () => preview({ message_sha256: OTHER_SHA, summary_id: 4 })) });
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Re-send');
    expect(root.querySelector('.red-preview')?.textContent).toContain('includes the approved AI summary');
    expect(alertText(root)).toContain('cannot be re-sent as that delivery');
    expect(root.querySelector('.red-check')).toBeNull();
    await click(fixture, root, 'Cancel re-send');
    expect(root.querySelector('.red-preview')).toBeNull();
    await click(fixture, root, 'Preview the message');
    await acknowledge(fixture, root);
    await click(fixture, root, 'Approve and send');
    expect(mock.approveProjectReportDelivery).toHaveBeenCalledExactlyOnceWith(7, 9, { document_id: 12, recipient: 'client@example.com',
      language: 'en', message_sha256: OTHER_SHA, acknowledge_external_delivery: true });
  });

  it('previews but never approves while report email is off on the platform', async () => {
    const mock = api(list([], { enabled: false }), { previewProjectReportDelivery: vi.fn(async () => preview({ enabled: false })) });
    const { fixture, root } = await render(mock);
    expect(root.textContent).toContain('off on this platform until it is configured');
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    expect(root.querySelector('.red-body')).not.toBeNull();
    expect(root.querySelector('.red-check')).toBeNull();
    expect(Array.from(root.querySelectorAll('button')).some((item) => item.textContent?.includes('Approve'))).toBe(false);
  });

  it.each([
    ['a stale digest', conflict('The message changed since the preview; preview it again.'), 'Preview it again.'],
    ['a suppressed address', conflict('This address cannot receive email.'), 'bounced or complained before'],
    ['the daily cap', conflict('This project reached the daily limit of report emails.'), '50 report emails in 24 hours'],
    ['another 409', conflict('Something new.'), 'The server refused this message.'],
    ['a 404', { status: 404, body: {} }, 'plan no longer allows sending'],
    ['a 403', { status: 403, body: {} }, 'Only organization owners and admins'],
  ])('drops the preview on approval refused by %s', async (_name, answer, text) => {
    const mock = api(list(), { approveProjectReportDelivery: vi.fn(async () => answer) });
    const { fixture, root } = await render(mock);
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    await acknowledge(fixture, root);
    await click(fixture, root, 'Approve and send');
    expect(alertText(root)).toContain(text);
    expect(root.querySelector('.red-preview')).toBeNull();
  });

  it('keeps the preview on a 429 and refuses bad input before any request', async () => {
    const mock = api(list(), { approveProjectReportDelivery: vi.fn(async () => ({ status: 429, body: {} })) });
    const { fixture, root } = await render(mock);
    await fill(fixture, root, { doc: '0' });
    await click(fixture, root, 'Preview the message');
    expect(alertText(root)).toContain('Choose a report document.');
    await fill(fixture, root, { recipient: 'not an address' });
    await click(fixture, root, 'Preview the message');
    expect(alertText(root)).toContain('Enter the recipient as an email address.');
    expect(mock.previewProjectReportDelivery).not.toHaveBeenCalled();
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    await acknowledge(fixture, root);
    await click(fixture, root, 'Approve and send');
    expect(alertText(root)).toContain('Too many report email requests.');
    expect(root.querySelector('.red-preview')).not.toBeNull();
  });

  it('shows an empty state without documents and the 50-row bound, and refreshes the log on request', async () => {
    const mock = api(list([delivery(1)], { has_more: true }));
    const { fixture, root } = await render(mock, 'en', []);
    expect(root.textContent).toContain('No report document to email yet');
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('Only the newest 50 emails are listed.');
    await click(fixture, root, 'Refresh log');
    expect(mock.projectReportDeliveries).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a bad address 409', conflict('Choose a valid recipient address.'), 'Enter the recipient as an email address.'],
    ['a 404', { status: 404, body: {} }, 'plan no longer allows sending'],
    ['a 403', { status: 403, body: {} }, 'Only organization owners and admins'],
    ['a 429', { status: 429, body: {} }, 'Too many report email requests.'],
  ])('shows no preview when the preview is refused by %s', async (_name, answer, text) => {
    const mock = api(list(), { previewProjectReportDelivery: vi.fn(async () => answer) });
    const { fixture, root } = await render(mock);
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    expect(alertText(root)).toContain(text);
    expect(root.querySelector('.red-preview')).toBeNull();
    expect(mock.approveProjectReportDelivery).not.toHaveBeenCalled();
  });

  it('keeps the form and the preview through a refresh, and the old rows when a refresh fails', async () => {
    const mock = api(list([delivery(2)]));
    const { fixture, root } = await render(mock);
    await fill(fixture, root);
    await click(fixture, root, 'Preview the message');
    mock.projectReportDeliveries.mockResolvedValueOnce(list([delivery(3, { state: 'queued', sent_at: null, completed_at: null }), delivery(2)]));
    await click(fixture, root, 'Refresh log');
    expect(root.querySelector('.red-preview')).not.toBeNull();
    // An email input sanitizes surrounding spaces itself; the typed address is still in the form.
    expect(el(root, 'red-recipient').value).toBe('Client@Example.com');
    expect(root.querySelectorAll('.red-list li')).toHaveLength(2);
    expect(mock.previewProjectReportDelivery).toHaveBeenCalledOnce();
    mock.projectReportDeliveries.mockResolvedValueOnce({ status: 500, body: {} });
    await click(fixture, root, 'Refresh log');
    expect(alertText(root)).toContain('could not be refreshed');
    expect(root.querySelectorAll('.red-list li')).toHaveLength(2);
    expect(root.querySelector('.red-preview')).not.toBeNull();
  });

  it('cancels a re-send whose row is no longer re-sendable after a refresh', async () => {
    const prior = delivery(5, { state: 'unknown', error_category: 'delivery_uncertain', can_resend: true });
    const mock = api(list([prior]));
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Re-send');
    expect(root.querySelector('.red-mode')).not.toBeNull();
    mock.projectReportDeliveries.mockResolvedValueOnce(list([delivery(6, { attempt: 2, retry_of: 5 }), { ...prior, can_resend: false }]));
    await click(fixture, root, 'Refresh log');
    expect(root.querySelector('.red-mode')).toBeNull();
    expect(root.querySelector('.red-preview')).toBeNull();
  });

  it('shows Turkish text and a Turkish date', async () => {
    const { fixture, root } = await render(api(list([delivery(2, { state: 'failed', error_category: 'organization_closed' })])), 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Rapor e-postaları');
    const row = root.querySelector('.red-list li')?.textContent ?? '';
    expect(row).toContain('04.11.2026 09:15 UTC');
    expect(row).toContain('Gönderilmedi');
    expect(row).toContain('kuruluş kapatıldı');
    expect(el(root, 'red-language').value).toBe('tr');
    await fill(fixture, root, { recipient: 'x' });
    await click(fixture, root, 'Mesajı önizle');
    expect(alertText(root)).toContain('Alıcıyı e-posta adresi olarak girin.');
  });
});
