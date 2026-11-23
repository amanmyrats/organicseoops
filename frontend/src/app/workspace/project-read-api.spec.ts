import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectReadApi, readApiTurkish, readSettings, readToken } from './project-read-api';

type Result = { status: number; body: Record<string, unknown> };

const TOKEN = `osr1_${'Ab3_-'.repeat(8)}xyz`;
const DISCLOSURE = 'Anyone holding this token can read this project\'s stored results through the read API.';
const RESOURCES = ['/api/read/v1/project/', '/api/read/v1/site-health/', '/api/read/v1/site-health/<crawl_run_id>/'];
const row = (id: number, overrides: Record<string, unknown> = {}) => ({ id, name: 'Weekly script', created_at: '2026-11-20T08:00:00+00:00',
  expires_at: '2026-12-20T10:30:00+00:00', last_used_at: null, revoked_at: null, state: 'active', creator: 'you', ...overrides });
const list = (tokens: unknown[] = [], overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: {
  project_id: 9, method: 'project-read-token-v1', api_version: 'project-read-api-v1', max_active: 10, max_days: 90,
  resources: RESOURCES, tokens, disclosure: DISCLOSURE, ...overrides } });

function api(first: Result | (() => Promise<Result>), overrides: Record<string, ReturnType<typeof vi.fn>> = {}, language: 'en' | 'tr' = 'en') {
  return {
    productLanguage: vi.fn(async () => language === 'tr'
      ? { status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } as Record<string, unknown> }
      : { status: 401, body: {} as Record<string, unknown> }),
    projectReadTokens: typeof first === 'function' ? vi.fn(first) : vi.fn(async (): Promise<Result> => first),
    createProjectReadToken: vi.fn(async (): Promise<Result> => ({ status: 201, body: { token_row: row(5, { name: 'CI reader' }), disclosure: DISCLOSURE, token: TOKEN } })),
    revokeProjectReadToken: vi.fn(async (): Promise<Result> => ({ status: 200, body: { token_row: row(3, { state: 'revoked', revoked_at: '2026-11-23T00:00:00+00:00' }) } })),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>) {
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: mock },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectReadApi);
  fixture.detectChanges();
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
  await fixture.whenStable(); fixture.detectChanges();
}
type Fixture = Awaited<ReturnType<typeof render>>['fixture'];
const el = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLInputElement;
async function fillForm(fixture: Fixture, root: HTMLElement, values: { name?: string; days?: string; ack?: boolean } = {}) {
  const name = el(root, 'ra-name');
  name.value = values.name ?? '  CI reader '; name.dispatchEvent(new Event('input'));
  const days = el(root, 'ra-days');
  days.value = values.days ?? '30'; days.dispatchEvent(new Event('input'));
  const ack = root.querySelector('.ra-check input') as HTMLInputElement;
  ack.checked = values.ack ?? true; ack.dispatchEvent(new Event('change'));
  await settle(fixture);
}
async function submit(fixture: Fixture, root: HTMLElement) {
  (root.querySelector('button[type="submit"]') as HTMLButtonElement).click();
  await settle(fixture);
}
async function click(fixture: Fixture, root: HTMLElement, text: string) {
  const button = Array.from(root.querySelectorAll('button')).find((item) => item.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
const alertText = (root: HTMLElement) => root.querySelector('[role="alert"]')?.textContent ?? '';

describe('readToken and readSettings', () => {
  it('accept a summary and refuse malformed, inconsistent or foreign answers', () => {
    expect(readToken(row(1))?.id).toBe(1);
    expect(readToken(row(1, { state: 'other' }))).toBeNull();
    expect(readToken(row(1, { creator: 'someone@example.com' }))).toBeNull();
    expect(readToken(row(1, { state: 'revoked' }))).toBeNull();
    expect(readToken(row(1, { revoked_at: '2026-11-21T00:00:00+00:00' }))).toBeNull();
    expect(readToken(row(1, { name: '' }))).toBeNull();
    expect(readToken(row(1, { last_used_at: 5 }))).toBeNull();
    expect(readSettings(list([row(1)]).body, 9)?.tokens).toHaveLength(1);
    expect(readSettings(list([row(1)]).body, 10)).toBeNull();
    expect(readSettings(list([], { resources: ['https://other.example/api/'] }).body, 9)).toBeNull();
    expect(readSettings(list([], { max_days: 0 }).body, 9)).toBeNull();
  });
});

describe('ProjectReadApi', () => {
  it('lists tokens with state, issuer, expiry and last use, and offers revoke for active rows only', async () => {
    const mock = api(list([row(3, { last_used_at: '2026-11-22T09:15:00+00:00' }),
      row(2, { state: 'revoked', revoked_at: '2026-11-21T00:00:00+00:00', creator: 'another_member', name: '<b>Old</b>' }),
      row(1, { state: 'expired', expires_at: '2026-11-01T00:00:00+00:00' })]));
    const { root } = await render(mock);
    expect(mock.projectReadTokens).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('h1')?.textContent).toBe('API and MCP access');
    expect(root.querySelector('.ra-server-note')?.textContent).toBe(DISCLOSURE);
    expect(root.querySelector('.ra-disclosure')?.textContent).toContain('owner or admin role ends');
    const rows = Array.from(root.querySelectorAll('.ra-list li'));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('active');
    expect(rows[0].textContent).toContain('issued by you');
    expect(rows[0].textContent).toContain('2026-12-20 10:30 UTC');
    expect(rows[0].textContent).toContain('last used about 2026-11-22 09:15 UTC');
    expect(rows[0].querySelectorAll('button')).toHaveLength(1);
    expect(rows[1].textContent).toContain('issued by another owner or admin');
    expect(rows[1].querySelector('strong')?.textContent).toBe('<b>Old</b>');
    expect(rows[1].querySelector('b')).toBeNull();
    expect(rows[1].querySelector('button')).toBeNull();
    expect(rows[2].textContent).toContain('never used');
    expect(rows[2].querySelector('button')).toBeNull();
    expect(root.textContent).toContain('Active tokens: 1 of 10.');
  });

  it('shows API and MCP usage with a placeholder variable and the server resource list', async () => {
    const { root } = await render(api(list()));
    const blocks = Array.from(root.querySelectorAll('pre code')).map((item) => item.textContent ?? '');
    expect(blocks[0]).toBe(`curl -H "Authorization: Bearer $ORGANICSEOOPS_READ_TOKEN" \\\n  ${location.origin}/api/read/v1/project/`);
    expect(blocks[1]).toContain(`curl -X POST ${location.origin}/api/read/v1/mcp/`);
    expect(blocks[1]).toContain('-H "Accept: application/json, text/event-stream"');
    expect(blocks[1]).toContain(`'{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`);
    expect(Array.from(root.querySelectorAll('.ra-paths code')).map((item) => item.textContent)).toEqual(RESOURCES);
    expect(root.querySelector('.ra-pairs')?.textContent).toContain('Streamable HTTP');
  });

  it('shows the managed-by-owners state for a member (403) without a form, token list or error', async () => {
    const { root } = await render(api({ status: 403, body: {} }));
    expect(root.textContent).toContain('Read tokens are managed by owners and admins');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('.ra-list')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    ['another method', list([], { method: 'x' })],
    ['another project', list([], { project_id: 10 })],
    ['an empty disclosure', list([], { disclosure: '' })],
    ['a malformed row', list([{ id: 'x' }])],
    ['a server error', { status: 500, body: {} }],
  ])('shows an error state with a retry and no form for %s', async (_name, first) => {
    const mock = api(first as Result);
    const { fixture, root } = await render(mock);
    expect(alertText(root)).toContain('Read tokens are unavailable right now.');
    expect(root.querySelector('form')).toBeNull();
    mock.projectReadTokens.mockResolvedValueOnce(list([row(3)]));
    await click(fixture, root, 'Retry');
    expect(root.querySelectorAll('.ra-list li')).toHaveLength(1);
  });

  it('issues a token with the exact command, shows it once and never stores it or puts it in the examples', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    expect(root.textContent).toContain('No read tokens yet');
    await fillForm(fixture, root);
    await submit(fixture, root);
    expect(mock.createProjectReadToken).toHaveBeenCalledOnce();
    const [org, project, command] = mock.createProjectReadToken.mock.calls[0] as unknown as [number, number, Record<string, unknown>];
    expect([org, project]).toEqual([7, 9]);
    expect(command).toEqual({ name: 'CI reader', expires_days: 30, request_key: expect.stringMatching(/^rt[0-9a-f-]{36}$/) });
    expect(el(root, 'ra-token').value).toBe(TOKEN);
    expect(root.querySelector('[role="status"]')?.textContent).toContain('not shown again');
    expect(root.querySelectorAll('.ra-list li')).toHaveLength(1);
    expect(root.querySelector('.ra-list')?.textContent).not.toContain(TOKEN);
    expect(Array.from(root.querySelectorAll('pre')).some((item) => item.textContent?.includes(TOKEN))).toBe(false);
    expect((root.querySelector('.ra-check input') as HTMLInputElement).checked).toBe(false);
    expect(JSON.stringify(Object.assign({}, localStorage, sessionStorage))).not.toContain(TOKEN);
    await click(fixture, root, 'I have copied it, hide the token');
    expect(root.querySelector('#ra-token')).toBeNull();
    expect(root.textContent).not.toContain(TOKEN);
  });

  it('copies through the clipboard and says so, or asks for a manual copy when it fails', async () => {
    const { fixture, root } = await render(api(list()));
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    await fillForm(fixture, root); await submit(fixture, root);
    await click(fixture, root, 'Copy token');
    expect(write).toHaveBeenCalledExactlyOnceWith(TOKEN);
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Token copied.');
    write.mockRejectedValueOnce(new Error('denied'));
    await click(fixture, root, 'Copy token');
    expect(alertText(root)).toContain('copy it by hand');
  });

  it('keeps one request key for an identical retry and a new one when the name or expiry changes', async () => {
    const unconfirmed = vi.fn(async (): Promise<Result> => ({ status: 502, body: {} }));
    const mock = api(list(), { createProjectReadToken: unconfirmed });
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root); await submit(fixture, root);
    expect(alertText(root)).toContain('could not be confirmed');
    expect(Array.from(root.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Reload read tokens')).toBe(true);
    await submit(fixture, root);
    await fillForm(fixture, root, { days: '7' }); await submit(fixture, root);
    const keys = unconfirmed.mock.calls.map((call) => (call as unknown as [number, number, Record<string, unknown>])[2]['request_key']);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(root.querySelector('#ra-token')).toBeNull();
  });

  it('treats a replay (200, token_unavailable) as issued without a token', async () => {
    const mock = api(list(), { createProjectReadToken: vi.fn(async (): Promise<Result> => ({ status: 200,
      body: { token_row: row(5, { name: 'CI reader' }), disclosure: DISCLOSURE, token_unavailable: 'This request was already issued' } })) });
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root); await submit(fixture, root);
    expect(root.querySelector('#ra-token')).toBeNull();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('not shown again');
    expect(root.querySelectorAll('.ra-list li')).toHaveLength(1);
  });

  it.each([
    ['a row with another name', { status: 201, body: { token_row: row(5, { name: 'Other' }), token: TOKEN } }],
    ['a row issued by someone else', { status: 201, body: { token_row: row(5, { name: 'CI reader', creator: 'another_member' }), token: TOKEN } }],
    ['a malformed token', { status: 201, body: { token_row: row(5, { name: 'CI reader' }), token: 'osr1_short' } }],
    ['a created answer without a token', { status: 201, body: { token_row: row(5, { name: 'CI reader' }) } }],
    ['a replay without the notice', { status: 200, body: { token_row: row(5, { name: 'CI reader' }) } }],
  ])('does not show a token for %s', async (_name, answer) => {
    const { fixture, root } = await render(api(list(), { createProjectReadToken: vi.fn(async () => answer) }));
    await fillForm(fixture, root); await submit(fixture, root);
    expect(root.querySelector('#ra-token')).toBeNull();
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.ra-list')).toBeNull();
  });

  it('refuses bad input before any request', async () => {
    const mock = api(list());
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root, { name: '   ' }); await submit(fixture, root);
    expect(alertText(root)).toContain('1 to 80 characters');
    await fillForm(fixture, root, { days: '91' }); await submit(fixture, root);
    expect(alertText(root)).toContain('1 to 90 days');
    await fillForm(fixture, root, { days: '1.5' }); await submit(fixture, root);
    expect(alertText(root)).toContain('1 to 90 days');
    await fillForm(fixture, root, { ack: false }); await submit(fixture, root);
    expect(alertText(root)).toContain('token risk');
    expect(mock.createProjectReadToken).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'plan allows access'], [404, 'project is unavailable'], [409, 'revoke an unused token'], [429, 'Too many read token requests'],
  ])('explains a %i answer to the create request', async (status, text) => {
    const { fixture, root } = await render(api(list(), { createProjectReadToken: vi.fn(async () => ({ status, body: {} })) }));
    await fillForm(fixture, root); await submit(fixture, root);
    expect(alertText(root)).toContain(text);
    expect(root.querySelector('#ra-token')).toBeNull();
  });

  it('revokes only after a second confirming click, keeps an uncopied token and shows the row as revoked', async () => {
    const mock = api(list([row(3)]));
    const { fixture, root } = await render(mock);
    await fillForm(fixture, root); await submit(fixture, root);
    await click(fixture, root, 'Revoke');
    expect(mock.revokeProjectReadToken).not.toHaveBeenCalled();
    await click(fixture, root, 'Keep it');
    const buttons = Array.from(root.querySelectorAll('.ra-list button'));
    expect(buttons).toHaveLength(2);
    (buttons[1] as HTMLButtonElement).click(); await settle(fixture);
    await click(fixture, root, 'Yes, revoke it');
    expect(mock.revokeProjectReadToken).toHaveBeenCalledExactlyOnceWith(7, 9, 3);
    const revoked = Array.from(root.querySelectorAll('.ra-list li')).find((item) => item.textContent?.includes('Weekly script'));
    expect(revoked?.textContent).toContain('revoked');
    expect(revoked?.querySelector('button')).toBeNull();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Token revoked.');
    expect(el(root, 'ra-token').value).toBe(TOKEN);
  });

  it.each([
    ['another token id in the answer', { status: 200, body: { token_row: row(4, { state: 'revoked', revoked_at: '2026-11-23T00:00:00+00:00' }) } }],
    ['a token that is still active', { status: 200, body: { token_row: row(3) } }],
    ['a server error', { status: 500, body: {} }],
  ])('does not mark a row revoked for %s and offers a reload', async (_name, answer) => {
    const { fixture, root } = await render(api(list([row(3)]), { revokeProjectReadToken: vi.fn(async () => answer) }));
    await click(fixture, root, 'Revoke'); await click(fixture, root, 'Yes, revoke it');
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.ra-list li')?.textContent).toContain('active');
    expect(Array.from(root.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Reload read tokens')).toBe(true);
  });

  it('explains revoke 404, 403 and 429 answers', async () => {
    for (const [status, text] of [[404, 'no longer exists'], [403, 'Only owners and admins can revoke'], [429, 'Too many read token requests']] as const) {
      TestBed.resetTestingModule();
      const { fixture, root } = await render(api(list([row(3)]), { revokeProjectReadToken: vi.fn(async () => ({ status, body: {} })) }));
      await click(fixture, root, 'Revoke'); await click(fixture, root, 'Yes, revoke it');
      expect(alertText(root)).toContain(text);
    }
  });

  it('clears the shown token on a reload', async () => {
    const { fixture, root } = await render(api(list()));
    await fillForm(fixture, root); await submit(fixture, root);
    expect(el(root, 'ra-token').value).toBe(TOKEN);
    await fixture.componentInstance.reload(); await settle(fixture);
    expect(root.querySelector('#ra-token')).toBeNull();
  });

  it('shows Turkish text and dates, keeps the server disclosure marked as English and translates every fixed string', async () => {
    const { root } = await render(api(list([row(3)]), {}, 'tr'));
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h1')?.textContent).toBe('API ve MCP erişimi');
    expect(root.querySelector('.ra-list li')?.textContent).toContain('20.12.2026');
    expect(root.querySelector('.ra-list li')?.textContent).toContain('etkin');
    expect(root.querySelector('.ra-server-note')?.getAttribute('lang')).toBe('en');
    expect(root.querySelector('button[type="submit"]')?.textContent).toBe('Okuma belirteci oluştur');
    expect(root.textContent).toContain('Etkin belirteçler: 1 / 10.');
    expect(Object.values(readApiTurkish).every((text) => text.trim().length > 0)).toBe(true);
  });
});
