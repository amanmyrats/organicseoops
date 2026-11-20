import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { Meta } from '@angular/platform-browser';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { publicAnalyticsRoutes, clientPrefixes } from '../route-inventory';
import { routes } from '../app.routes';
import { LiveReportPage, readLiveReport } from './live-report';

const TOKEN = 'Ab1_-'.repeat(8) + 'Ab1';   // 43 URL-safe characters
const widget = (overrides: Record<string, unknown> = {}) => ({
  kind: 'site_health', method: 'project-report-widgets-v1/site_health/x', as_of: '2026-11-02',
  evidence_label: 'crawl_stored_facts_deterministic_check_not_ranking_proof', source: { site_health_snapshot_id: 5 },
  data: { score: 81.5, band: 'good', pages_evaluated: 1234 }, limitations: ['Score from facts one crawl stored.'], ...overrides });
const BRANDING = { method: 'project-report-branding-v1', display_name: 'Acme Studio', primary_color: '#1f4e79', accent_color: '#0b6e4f',
  logo: { content_type: 'image/png', width: 400, height: 120 } };
const document = (id: number, overrides: Record<string, unknown> = {}) => ({ id, template: 'site_health_overview', title: 'Monthly <b>report</b>',
  created_at: `2026-11-0${id % 10}T08:30:00Z`, content_sha256: 'c'.repeat(64), widgets: [widget()], branding: null, logo_path: null, ...overrides });
const body = (doc: Record<string, unknown> = document(3), overrides: Record<string, unknown> = {}) => ({
  method: 'project-report-live-share-v1', documents_method: 'project-report-documents-v1', expires_at: '2026-12-01T00:00:00Z',
  series: { template: 'site_health_overview', title: 'Monthly <b>report</b>', widget_kinds: ['site_health'] },
  documents: [{ id: 3, created_at: '2026-11-03T08:30:00Z' }, { id: 2, created_at: '2026-11-02T08:30:00Z' }], has_more: false, document: doc,
  frozen: 'Each document is shown as stored at its creation; this link never recomputes live data.', ...overrides });
const reply = (status: number, payload: unknown = {}) => ({ status, ok: status === 200, json: async () => payload }) as unknown as Response;

async function settle(fixture: ComponentFixture<LiveReportPage>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));
  await fixture.whenStable(); fixture.detectChanges();
}

async function render(fetchMock: ReturnType<typeof vi.fn>, token = TOKEN) {
  vi.spyOn(window, 'fetch').mockImplementation(fetchMock as unknown as typeof window.fetch);
  TestBed.configureTestingModule({ providers: [{ provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ token })) } }] });
  const fixture = TestBed.createComponent(LiveReportPage);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}

afterEach(() => vi.restoreAllMocks());

describe('readLiveReport', () => {
  it('derives the viewer fields from the live answer and accepts only this token\'s logo route', () => {
    const logoPath = `/api/reports/live/${TOKEN}/documents/3/logo/`;
    const live = readLiveReport(body(document(3, { branding: BRANDING, logo_path: logoPath })), TOKEN, null)!;
    expect(live.document).toMatchObject({ id: 3, widget_count: 1, widget_kinds: ['site_health'], branded: true, size_bytes: 0 });
    expect(live.logoPath).toBe(logoPath);
    const plain = readLiveReport(body(), TOKEN, 3)!;
    expect(plain.document.branded).toBe(false);
    expect(plain.logoPath).toBeNull();
  });

  it.each([
    ['an extra top-level key', () => ({ ...body(), extra: 1 })],
    ['another method', () => body(document(3), { method: 'other' })],
    ['a missing frozen note', () => { const { frozen, ...rest } = body(); void frozen; return rest; }],
    ['a document missing a key', () => { const { logo_path, ...rest } = document(3); void logo_path; return body(rest); }],
    ['a logo path of another token', () => body(document(3, { branding: BRANDING, logo_path: `/api/reports/live/${'Z'.repeat(43)}/documents/3/logo/` }))],
    ['a logo path for another document', () => body(document(3, { branding: BRANDING, logo_path: `/api/reports/live/${TOKEN}/documents/2/logo/` }))],
    ['a logo path without branding', () => body(document(3, { logo_path: `/api/reports/live/${TOKEN}/documents/3/logo/` }))],
    ['a series title that differs from the document', () => body(document(3), { series: { template: 'site_health_overview', title: 'Other', widget_kinds: ['site_health'] } })],
    ['series kinds that differ from the widgets', () => body(document(3), { series: { template: 'site_health_overview', title: 'Monthly <b>report</b>', widget_kinds: ['rank_overview'] } })],
    ['a document absent from a complete list', () => body(document(9))],
    ['duplicate list ids', () => body(document(3), { documents: [{ id: 3, created_at: '2026-11-03T08:30:00Z' }, { id: 3, created_at: '2026-11-03T08:30:00Z' }] })],
    ['a malformed widget', () => body(document(3, { widgets: [{ kind: 'site_health' }] }))],
    ['a bad fingerprint', () => body(document(3, { content_sha256: 'xyz' }))],
    ['a bad colour', () => body(document(3, { branding: { ...BRANDING, primary_color: 'red' } }))],
  ])('rejects %s', (_label, make) => {
    expect(readLiveReport(make(), TOKEN, null)).toBeNull();
  });

  it('rejects a token that is not 43 URL-safe characters, a body that is not an object and an unexpected document id', () => {
    expect(readLiveReport(body(), 'short', null)).toBeNull();
    expect(readLiveReport([], TOKEN, null)).toBeNull();
    expect(readLiveReport(null, TOKEN, null)).toBeNull();
    expect(readLiveReport(body(), TOKEN, 2)).toBeNull();
  });

  it('allows a selected document older than the 50 listed when the list says there is more', () => {
    expect(readLiveReport(body(document(1), { has_more: true }), TOKEN, 1)).not.toBeNull();
  });
});

describe('LiveReportPage', () => {
  it('reads the newest document with a cookie-less, referrer-less request and shows it frozen, as text', async () => {
    const fetchMock = vi.fn(async () => reply(200, body(document(3, { branding: BRANDING, logo_path: `/api/reports/live/${TOKEN}/documents/3/logo/` }))));
    const { fixture, root } = await render(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/reports/live/${TOKEN}/`);
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' });
    expect(root.querySelector('h1')?.textContent).toBe('Shared report');
    expect(root.querySelector('h2')?.textContent).toBe('Monthly <b>report</b>');
    expect(root.querySelector('h2 b')).toBeNull();
    expect(root.textContent).toContain('81.5');
    expect(root.textContent).toContain('This link expires on 2026-12-01 (UTC).');
    expect(root.textContent).toContain('c'.repeat(64));
    const logo = root.querySelector('img.rdv-logo') as HTMLImageElement;
    expect(logo.getAttribute('src')).toBe(`/api/reports/live/${TOKEN}/documents/3/logo/`);
    expect(logo.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(root.querySelector('a[href]')).toBeNull();
    // The bearer token is in no text, title or status line of the page.
    expect(fixture.nativeElement.textContent).not.toContain(TOKEN);
    expect(window.document.title).not.toContain(TOKEN);
  });

  it('sets a no-referrer policy while the page is open and removes it on destroy', async () => {
    const { fixture } = await render(vi.fn(async () => reply(200, body())));
    const meta = TestBed.inject(Meta);
    expect(meta.getTag("name='referrer'")?.getAttribute('content')).toBe('no-referrer');
    fixture.destroy();
    expect(meta.getTag("name='referrer'")).toBeNull();
  });

  it('switches the report date with the chosen document id and keeps the previous one when that fails', async () => {
    const fetchMock = vi.fn(async (url: string) => url.endsWith('?document=2')
      ? reply(200, body(document(2, { created_at: '2026-11-02T08:30:00Z' }))) : reply(200, body()));
    const { fixture, root } = await render(fetchMock);
    const select = root.querySelector('#lr-date') as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent?.trim())).toEqual(['2026-11-03 08:30 UTC', '2026-11-02 08:30 UTC']);
    select.value = '2'; select.dispatchEvent(new Event('change')); await settle(fixture);
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/reports/live/${TOKEN}/?document=2`, expect.objectContaining({ credentials: 'omit' }));
    expect(root.querySelector('.rdv-meta')?.textContent).toContain('2026-11-02');
    // The next switch fails: the document on screen stays and the failure is announced.
    fetchMock.mockImplementationOnce(async () => reply(500));
    select.value = '3'; select.dispatchEvent(new Event('change')); await settle(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('The previous document is still shown');
    expect(root.querySelector('.rdv-meta')?.textContent).toContain('2026-11-02');
  });

  it('shows one unavailable answer for an expired, revoked or unknown link and keeps the token out of every text', async () => {
    const { fixture, root } = await render(vi.fn(async () => reply(404, { error: 'Shared report unavailable.' })));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('This shared report is unavailable');
    expect(root.querySelector('app-report-document-view')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain(TOKEN);
  });

  it('never sends a malformed token and shows the same unavailable answer', async () => {
    const fetchMock = vi.fn(async () => reply(200, body()));
    const { root } = await render(fetchMock, 'not-a-token');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('This shared report is unavailable');
  });

  it.each([
    [429, 'Too many requests'],
    [500, 'could not be loaded right now'],
    [302, 'could not be loaded right now'],
  ])('answers %i with its own text', async (status, text) => {
    const { root } = await render(vi.fn(async () => reply(status)));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(text);
  });

  it('answers a thrown request and a malformed body as failed, never a half page', async () => {
    const thrown = await render(vi.fn(async () => { throw new Error('network'); }));
    expect(thrown.root.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded right now');
    TestBed.resetTestingModule();
    const malformed = await render(vi.fn(async () => reply(200, { ...body(), documents: 'x' })));
    expect(malformed.root.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded right now');
    expect(malformed.root.querySelector('app-report-document-view')).toBeNull();
  });

  it('switches to Turkish without any session request and uses Turkish date and text', async () => {
    const fetchMock = vi.fn(async () => reply(200, body()));
    const { fixture, root } = await render(fetchMock);
    (root.querySelector('button[lang="tr"]') as HTMLButtonElement).click(); await settle(fixture);
    expect(root.querySelector('h1')?.textContent).toBe('Paylaşılan rapor');
    expect(root.textContent).toContain('Bu bağlantının geçerlilik bitişi: 01.12.2026 (UTC).');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('live report routing', () => {
  it('is a client-only top-level route outside the public inventory and the analytics routes', () => {
    expect(routes.some((route) => route.path === 'reports/live/:token' && !!route.loadComponent)).toBe(true);
    expect(routes.some((route) => route.path === 'reports/live' && !!route.loadComponent)).toBe(true);
    expect(clientPrefixes).toContain('reports/live');
    expect(publicAnalyticsRoutes.some((route) => route.path.startsWith('reports') || route.path.startsWith('tr/reports'))).toBe(false);
  });
});
