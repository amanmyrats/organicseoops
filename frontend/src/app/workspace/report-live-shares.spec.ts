import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { readLiveShare, ReportLiveShares } from './report-live-shares';

type Result = { status: number; body: Record<string, unknown> };

const TOKEN = 'A'.repeat(43);
const DISCLOSURE = 'Anyone holding this link can view every report document in its series.';
const doc = (id: number, title: string) => ({ id, template: 'site_health_overview', title, widget_count: 1, widget_kinds: ['site_health'],
  size_bytes: 800, created_at: '2026-11-03T08:00:00Z', branded: false });
const DOCS = [doc(12, 'Weekly health'), doc(11, '<b>Older</b>')];
const share = (id: number, overrides: Record<string, unknown> = {}) => ({ id, document_id: 12,
  series: { template: 'site_health_overview', title: 'Weekly health', widget_kinds: ['site_health'] },
  intended_recipient: 'client@example.com', expires_at: '2026-11-20T10:30:00+00:00', revoked_at: null, state: 'active', ...overrides });
const list = (shares: unknown[] = [], overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: {
  method: 'project-report-live-share-v1', shares, has_more: false, disclosure: DISCLOSURE, ...overrides } });

function api(first: Result, overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    projectReportLiveShares: vi.fn(async (): Promise<Result> => first),
    createProjectReportLiveShare: vi.fn(async (): Promise<Result> => ({ status: 201, body: { share: share(5), disclosure: DISCLOSURE,
      link_path: `/api/reports/live/${TOKEN}/` } })),
    revokeProjectReportLiveShare: vi.fn(async (): Promise<Result> => ({ status: 200, body: { share: share(3, { state: 'revoked', revoked_at: '2026-11-04T00:00:00+00:00' }) } })),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en', documents: unknown[] = DOCS) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(ReportLiveShares);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.componentRef.setInput('documents', documents);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: ComponentFixture<ReportLiveShares>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));
  await fixture.whenStable(); fixture.detectChanges();
}
const el = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLInputElement & HTMLSelectElement;
async function fillForm(fixture: ComponentFixture<ReportLiveShares>, root: HTMLElement, values: { doc?: string; recipient?: string; hours?: string; ack?: boolean } = {}) {
  const select = el(root, 'rls-document');
  select.value = values.doc ?? '12'; select.dispatchEvent(new Event('change'));
  const recipient = el(root, 'rls-recipient');
  recipient.value = values.recipient ?? 'Client@Example.com'; recipient.dispatchEvent(new Event('input'));
  const hours = el(root, 'rls-hours');
  hours.value = values.hours ?? '48'; hours.dispatchEvent(new Event('input'));
  const ack = root.querySelector('.rls-check input') as HTMLInputElement;
  ack.checked = values.ack ?? true; ack.dispatchEvent(new Event('change'));
  await settle(fixture);
}
async function submit(fixture: ComponentFixture<ReportLiveShares>, root: HTMLElement) {
  (root.querySelector('button[type="submit"]') as HTMLButtonElement).click();
  await settle(fixture);
}
async function click(fixture: ComponentFixture<ReportLiveShares>, root: HTMLElement, text: string) {
  const button = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
const alertText = (root: HTMLElement) => root.querySelector('[role="alert"]')?.textContent ?? '';

describe('readLiveShare', () => {
  it('accepts a summary and refuses a malformed or unknown-state row', () => {
    expect(readLiveShare(share(1))?.id).toBe(1);
    expect(readLiveShare(share(1, { state: 'other' }))).toBeNull();
    expect(readLiveShare(share(0))).toBeNull();
    expect(readLiveShare(share(1, { revoked_at: 5 }))).toBeNull();
    expect(readLiveShare({ ...share(1), series: { template: 'x', title: 'y', widget_kinds: [1] } })).toBeNull();
    expect(readLiveShare(null)).toBeNull();
  });
});

describe('ReportLiveShares', () => {
  it('lists links with their state, shows the API disclosure and offers revoke for active rows only', async () => {
    const mock = api(list([share(3), share(2, { state: 'revoked', revoked_at: '2026-11-02T00:00:00+00:00' }),
      share(1, { state: 'expired', expires_at: '2026-10-01T00:00:00+00:00', series: { template: 't', title: '<i>Old</i>', widget_kinds: [] } })]));
    const { root } = await render(mock);
    expect(mock.projectReportLiveShares).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('.rls-disclosure')?.textContent).toBe(DISCLOSURE);
    const rows = Array.from(root.querySelectorAll('.rls-list li'));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('Weekly health');
    expect(rows[0].textContent).toContain('2026-11-20 10:30 UTC');
    expect(rows[0].textContent).toContain('active');
    expect(rows[0].querySelectorAll('button')).toHaveLength(1);
    expect(rows[1].textContent).toContain('revoked');
    expect(rows[1].querySelector('button')).toBeNull();
    expect(rows[2].querySelector('strong')?.textContent).toBe('<i>Old</i>');
    expect(rows[2].querySelector('i')).toBeNull();
    expect(rows[2].querySelector('button')).toBeNull();
  });

  it('shows the managed-by-owners state for a member (403) without a form or an error', async () => {
    const { root } = await render(api({ status: 403, body: {} }));
    expect(root.textContent).toContain('managed by owners and admins');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    ['another method', list([], { method: 'x' })],
    ['a missing bound flag', { status: 200, body: { method: 'project-report-live-share-v1', shares: [], disclosure: DISCLOSURE } }],
    ['an empty disclosure', list([], { disclosure: '' })],
    ['a malformed row', list([{ id: 'x' }])],
    ['a server error', { status: 500, body: {} }],
  ])('shows an error state and no form for %s', async (_name, first) => {
    const { root } = await render(api(first as Result));
    expect(alertText(root)).toContain('Live links are unavailable right now.');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('.rls-list')).toBeNull();
  });

  it('issues a link with the exact command, shows the page URL once and never stores it', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    expect(root.querySelector('.rls-list')).toBeNull();
    expect(root.textContent).toContain('No live links yet');
    await fillForm(fixture, root);
    await submit(fixture, root);
    expect(mock.createProjectReportLiveShare).toHaveBeenCalledOnce();
    const [org, project, command] = mock.createProjectReportLiveShare.mock.calls[0] as unknown as [number, number, Record<string, unknown>];
    expect([org, project]).toEqual([7, 9]);
    expect(command).toEqual({ document_id: 12, request_key: expect.stringMatching(/^rl[0-9a-f-]{36}$/), intended_recipient: 'Client@Example.com',
      expires_hours: 48, acknowledge_link_access: true });
    expect((el(root, 'rls-link')).value).toBe(`${location.origin}/reports/live/${TOKEN}`);
    expect(root.textContent).toContain('shown only once');
    expect(root.querySelectorAll('.rls-list li')).toHaveLength(1);
    expect(root.querySelector('.rls-list')?.textContent).not.toContain(TOKEN);
    expect((root.querySelector('.rls-check input') as HTMLInputElement).checked).toBe(false);
    // The token appears only in the one input and in no browser storage.
    expect(JSON.stringify(Object.assign({}, localStorage, sessionStorage))).not.toContain(TOKEN);
    await click(fixture, root, 'I have copied it, hide the link');
    expect(root.querySelector('#rls-link')).toBeNull();
    expect(root.textContent).not.toContain(TOKEN);
  });

  it('keeps an uncopied link through a refused re-submit and through revoking another row', async () => {
    const mock = api(list([share(3)]));
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root); await submit(fixture, root);
    const url = `${location.origin}/reports/live/${TOKEN}`;
    expect(el(root, 'rls-link').value).toBe(url);
    await submit(fixture, root);  // the acknowledgement was reset by the successful issue, so this is refused client-side
    expect(alertText(root)).toContain('bearer-link risk');
    expect(el(root, 'rls-link').value).toBe(url);
    expect(mock.createProjectReportLiveShare).toHaveBeenCalledOnce();
    await click(fixture, root, 'Revoke'); await click(fixture, root, 'Yes, revoke it');
    expect(mock.revokeProjectReportLiveShare).toHaveBeenCalledOnce();
    expect(el(root, 'rls-link').value).toBe(url);
  });

  it('copies through the clipboard and says so, or asks for a manual copy when it fails', async () => {
    const { fixture, root } = await render(api(list()));
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    await fillForm(fixture, root); await submit(fixture, root);
    await click(fixture, root, 'Copy link');
    expect(write).toHaveBeenCalledExactlyOnceWith(`${location.origin}/reports/live/${TOKEN}`);
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Link copied.');
    write.mockRejectedValueOnce(new Error('denied'));
    await click(fixture, root, 'Copy link');
    expect(alertText(root)).toContain('copy it by hand');
  });

  it('keeps one request key for an identical retry and a new one when the input changes', async () => {
    const unconfirmed = vi.fn(async (): Promise<Result> => ({ status: 502, body: {} }));
    const mock = api(list(), { createProjectReportLiveShare: unconfirmed });
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root); await submit(fixture, root);
    expect(alertText(root)).toContain('could not be confirmed');
    expect(Array.from(root.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Reload live links')).toBe(true);
    await submit(fixture, root);
    await fillForm(fixture, root, { hours: '24' }); await submit(fixture, root);
    const keys = unconfirmed.mock.calls.map((call) => (call as unknown as [number, number, Record<string, unknown>])[2]['request_key']);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(root.querySelector('#rls-link')).toBeNull();
  });

  it('treats a replay (200, link_unavailable) as issued without a link', async () => {
    const mock = api(list(), { createProjectReportLiveShare: vi.fn(async (): Promise<Result> => ({ status: 200,
      body: { share: share(5), disclosure: DISCLOSURE, link_unavailable: 'This request was already issued' } })) });
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root); await submit(fixture, root);
    expect(root.querySelector('#rls-link')).toBeNull();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('not shown again');
    expect(root.querySelectorAll('.rls-list li')).toHaveLength(1);
  });

  it.each([
    ['a share for another document', { status: 201, body: { share: share(5, { document_id: 11 }), link_path: `/api/reports/live/${TOKEN}/` } }],
    ['a share for another recipient', { status: 201, body: { share: share(5, { intended_recipient: 'other@example.com' }), link_path: `/api/reports/live/${TOKEN}/` } }],
    ['a malformed link path', { status: 201, body: { share: share(5), link_path: '/api/reports/live/short/' } }],
    ['a link path for another route', { status: 201, body: { share: share(5), link_path: `/api/reports/shared/${TOKEN}/` } }],
    ['a created answer without a link', { status: 201, body: { share: share(5) } }],
    ['a replay without the notice', { status: 200, body: { share: share(5) } }],
    ['an already revoked share', { status: 201, body: { share: share(5, { state: 'revoked' }), link_path: `/api/reports/live/${TOKEN}/` } }],
  ])('does not show a link for %s', async (_name, answer) => {
    const { fixture, root } = await render(api(list(), { createProjectReportLiveShare: vi.fn(async () => answer) }));
    await fillForm(fixture, root); await submit(fixture, root);
    expect(root.querySelector('#rls-link')).toBeNull();
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.rls-list')).toBeNull();
  });

  it('refuses bad input before any request', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    await submit(fixture, root);
    expect(alertText(root)).toContain('Choose one of your report documents.');
    await fillForm(fixture, root, { recipient: 'not-an-email' }); await submit(fixture, root);
    expect(alertText(root)).toContain('email address');
    await fillForm(fixture, root, { hours: '169' }); await submit(fixture, root);
    expect(alertText(root)).toContain('1 to 168 hours');
    await fillForm(fixture, root, { hours: '1.5' }); await submit(fixture, root);
    expect(alertText(root)).toContain('1 to 168 hours');
    await fillForm(fixture, root, { ack: false }); await submit(fixture, root);
    expect(alertText(root)).toContain('bearer-link risk');
    expect(mock.createProjectReportLiveShare).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'a document you created yourself'], [404, 'project is unavailable'], [409, 'At most 10 links'], [429, 'Too many share requests'],
  ])('explains a %i answer to the create request', async (status, text) => {
    const { fixture, root } = await render(api(list(), { createProjectReportLiveShare: vi.fn(async () => ({ status, body: {} })) }));
    await fillForm(fixture, root); await submit(fixture, root);
    expect(alertText(root)).toContain(text);
    expect(root.querySelector('#rls-link')).toBeNull();
  });

  it('asks to create a document first when the project has none', async () => {
    const { root } = await render(api(list()), 'en', []);
    expect(root.textContent).toContain('No report document to share yet');
    expect(root.querySelector('form')).toBeNull();
  });

  it('revokes only after a second confirming click and then shows the row as revoked', async () => {
    const mock = api(list([share(3)]));
    const { fixture, root } = await render(mock);
    await click(fixture, root, 'Revoke');
    expect(mock.revokeProjectReportLiveShare).not.toHaveBeenCalled();
    await click(fixture, root, 'Keep it');
    await click(fixture, root, 'Revoke');
    await click(fixture, root, 'Yes, revoke it');
    expect(mock.revokeProjectReportLiveShare).toHaveBeenCalledExactlyOnceWith(7, 9, 3);
    expect(root.querySelector('.rls-list li')?.textContent).toContain('revoked');
    expect(root.querySelector('.rls-list button')).toBeNull();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Link revoked.');
  });

  it.each([
    ['another share id in the answer', { status: 200, body: { share: share(4, { state: 'revoked' }) } }],
    ['a share that is still active', { status: 200, body: { share: share(3) } }],
    ['a server error', { status: 500, body: {} }],
  ])('does not mark a row revoked for %s and offers a reload', async (_name, answer) => {
    const { fixture, root } = await render(api(list([share(3)]), { revokeProjectReportLiveShare: vi.fn(async () => answer) }));
    await click(fixture, root, 'Revoke'); await click(fixture, root, 'Yes, revoke it');
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.rls-list li')?.textContent).toContain('active');
    expect(Array.from(root.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Reload live links')).toBe(true);
  });

  it('explains revoke 404, 403 and 429 answers', async () => {
    for (const [status, text] of [[404, 'no longer exists'], [403, 'Only owners and admins can revoke'], [429, 'Too many share requests']] as const) {
      TestBed.resetTestingModule();
      const { fixture, root } = await render(api(list([share(3)]), { revokeProjectReportLiveShare: vi.fn(async () => ({ status, body: {} })) }));
      await click(fixture, root, 'Revoke'); await click(fixture, root, 'Yes, revoke it');
      expect(alertText(root)).toContain(text);
    }
  });

  it('shows the 50-row bound and reloads the list on request', async () => {
    const mock = api(list([share(3)], { has_more: true }), { projectReportLiveShares: vi.fn()
      .mockResolvedValueOnce(list([share(3)], { has_more: true })).mockResolvedValueOnce(list([share(3), share(2)])) });
    const { fixture, root } = await render(mock, 'en');
    expect(root.textContent).toContain('Only the newest 50 links are listed.');
    await fixture.componentInstance.reload(); await settle(fixture);
    expect(mock.projectReportLiveShares).toHaveBeenCalledTimes(2);
    expect(root.querySelectorAll('.rls-list li')).toHaveLength(2);
  });

  it('shows Turkish text and dates, and keeps the server disclosure marked as English', async () => {
    const { root } = await render(api(list([share(3)])), 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Canlı rapor bağlantıları');
    expect(root.querySelector('.rls-list li')?.textContent).toContain('20.11.2026');
    expect(root.querySelector('.rls-list li')?.textContent).toContain('etkin');
    expect(root.querySelector('.rls-disclosure')?.getAttribute('lang')).toBe('en');
    expect(root.querySelector('button[type="submit"]')?.textContent).toBe('Canlı bağlantı oluştur');
  });
});
