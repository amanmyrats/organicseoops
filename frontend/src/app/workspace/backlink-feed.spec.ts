import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { BacklinkFeed, HOST_STATE_LABELS, MESSAGES, NO_FILTER, REASON_LABELS, RULES, backlinkFeedTurkish, bestLinkMatches, readBacklinkChanges } from './backlink-feed';

const SNAPSHOTS = [
  { job_id: 30, scope: 'project' as const, hostname: 'example.com', created_at: '2026-11-10T09:00:00Z' },
  { job_id: 25, scope: 'competitor' as const, hostname: 'rival.example', created_at: '2026-11-08T09:00:00Z' },
];
const side = (id: number, overrides: Record<string, unknown> = {}) => ({ job_id: id, collected_at: '2026-11-10T09:01:00+00:00',
  scope: 'project', origin: 'https://example.com', hostname: 'example.com', retained_rows: 3, has_more: true,
  excluded_records: {}, provider_reported_total: 900, provider_rows_returned: 3, ...overrides });
const row = (overrides: Record<string, unknown> = {}) => ({ url_from: 'https://a.example.org/x', url_to: 'https://example.com/guide', referring_host: 'a.example.org',
  link_kind: 'anchor', anchor: 'Guide', anchor_truncated: false, attributes: [], first_seen: '2026-10-01T00:00:00+00:00', previous_seen: null,
  last_seen: '2026-11-01T00:00:00+00:00', provider_dofollow: true, source_status_code: 404, target_status_code: 200, ...overrides });

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const lost = [row({ reason: 'source_page_gone' }), row({ url_from: 'https://<b>b</b>.example.org/y', referring_host: 'b.example.org', provider_dofollow: false,
    anchor: '', source_status_code: 200, reason: 'link_not_found_on_source_page' })];
  const fresh = [row({ url_from: 'https://c.example.org/z', referring_host: 'c.example.org', link_kind: 'image', anchor: null, source_status_code: 200 })];
  return { project_id: 9, method: 'backlink-sample-changes-v1', target: side(30),
    counts: { rows: 3, provider_new: 1, provider_lost: 2, flags_not_reported: 0 },
    lost: { reasons: { source_page_gone: 1, source_page_error: 0, source_page_redirected: 0, link_not_found_on_source_page: 1, reason_not_reported: 0 }, rows: lost },
    new: { rows: fresh },
    referring_hosts: { counts: { new: 1, lost: 2, mixed: 0, unchanged: 0, not_reported: 0 }, rows: [
      { hostname: 'a.example.org', retained_rows: 1, new_links: 0, lost_links: 1, state: 'lost' },
      { hostname: 'b.example.org', retained_rows: 1, new_links: 0, lost_links: 1, state: 'lost' },
      { hostname: 'c.example.org', retained_rows: 1, new_links: 1, lost_links: 0, state: 'new' }] },
    status_meaning: 'provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification',
    absence_meaning: 'absence_from_sample_never_proves_unlinked_or_lost', methodology: { method: 'backlink-sample-changes-v1', rules: [] }, ...overrides };
}

type Api = { projectBacklinkChanges: ReturnType<typeof vi.fn> };
async function render(api: Api, options: { language?: 'en' | 'tr'; snapshots?: typeof SNAPSHOTS; inputs?: Record<string, unknown> } = {}) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(BacklinkFeed);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('snapshots', options.snapshots ?? SNAPSHOTS);
  for (const [name, value] of Object.entries(options.inputs ?? {})) fixture.componentRef.setInput(name, value);
  if (options.language) fixture.componentRef.setInput('language', options.language);
  const picked: (number | null)[] = [];
  fixture.componentInstance.picked.subscribe((id) => picked.push(id));
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const submit = async () => {
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable(); fixture.detectChanges();
  };
  return { fixture, root, component: fixture.componentInstance, submit, picked };
}
const ok = (data: Record<string, unknown> = body()) => ({ projectBacklinkChanges: vi.fn(async () => ({ status: 200, body: data })) });

describe('BacklinkFeed', () => {
  it('loads only on request, words provider flags as reported and shows counts with denominators and stored reasons', async () => {
    const api = ok();
    const { root, submit } = await render(api);
    expect(api.projectBacklinkChanges).not.toHaveBeenCalled();
    await submit();
    expect(api.projectBacklinkChanges).toHaveBeenCalledWith(7, 9, 30);
    const counts = Array.from(root.querySelectorAll('.blf-counts')[0].querySelectorAll('li')).map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
    expect(counts).toEqual(['Reported new: 1 of 3 retained rows', 'Reported lost: 2 of 3 retained rows', 'Flags not reported: 0 of 3 retained rows']);
    expect(root.textContent).toContain('Absence from a stored sample never proves that a link was lost.');
    expect(root.textContent).toContain('Provider-reported total (provider estimate): 900');
    expect(root.textContent).toContain('The index stored the referring page as gone (404 or 410): 1');
    const tables = root.querySelectorAll('table');
    expect(tables).toHaveLength(3);
    const lostRows = Array.from(tables[0].querySelectorAll('tbody tr'));
    expect(lostRows).toHaveLength(2);
    expect(lostRows[0].textContent).toContain('The index stored the referring page as gone (404 or 410)');
    expect(lostRows[1].querySelector('th span[lang=""]')?.textContent).toBe('https://<b>b</b>.example.org/y');
    expect(lostRows[1].textContent).toContain('(empty anchor)');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    expect(Array.from(tables[1].querySelectorAll('tbody tr'))).toHaveLength(1);
    expect(Array.from(tables[2].querySelectorAll('tbody tr')).map((tr) => tr.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Reported lost'), expect.stringContaining('Reported new')]));
    for (const heading of Array.from(root.querySelectorAll('h2, h3')).map((h) => h.textContent ?? '')) expect(/\b(verified|confirmed)\b/i.test(heading)).toBe(false);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('C23.1c reads a linked snapshot once when asked, only preselects it otherwise, and drops a stale id', async () => {
    let api = ok();
    let view = await render(api, { inputs: { linked: 25, runLinked: true } });
    await vi.waitFor(() => expect(api.projectBacklinkChanges).toHaveBeenCalledWith(7, 9, 25));
    expect((view.root.querySelector('#blf-target') as HTMLSelectElement).value).toBe('25');
    expect(view.picked).toEqual([]);
    TestBed.resetTestingModule(); api = ok();
    view = await render(api, { inputs: { linked: 25 } }); // a reload keeps the choice without reading it again
    expect((view.root.querySelector('#blf-target') as HTMLSelectElement).value).toBe('25');
    expect(api.projectBacklinkChanges).not.toHaveBeenCalled();
    const select = view.root.querySelector('#blf-target') as HTMLSelectElement;
    select.value = '30'; select.dispatchEvent(new Event('change'));
    expect(view.picked).toEqual([null]);
    TestBed.resetTestingModule(); api = ok();
    view = await render(api, { inputs: { linked: 99, runLinked: true } });
    expect(api.projectBacklinkChanges).not.toHaveBeenCalled();
    expect((view.root.querySelector('#blf-target') as HTMLSelectElement).value).toBe('30');
    expect(view.picked).toEqual([null]);
  });

  it('applies the best-links filter to flagged rows only, keeps the served counts and never reads an emptied table as no links', async () => {
    const { root, submit, fixture } = await render(ok());
    await submit();
    const tick = (label: string) => {
      const input = Array.from(root.querySelectorAll<HTMLLabelElement>('.blf-filter label')).find((item) => item.textContent?.includes(label))?.querySelector('input') as HTMLInputElement;
      input.click(); fixture.detectChanges();
    };
    tick('Provider says dofollow');
    expect(root.querySelectorAll('table')[0].querySelectorAll('tbody tr')).toHaveLength(1);
    expect(root.querySelector('.blf-filter [role="status"]')?.textContent).toContain('2 of 3 flagged rows match the filter.');
    expect(root.querySelectorAll('.blf-counts')[0].textContent).toContain('Reported lost: 2 of 3 retained rows');
    expect(root.textContent).toContain('(1 of 2)');
    tick('Has anchor text'); tick('Referring page stored with a 2xx status');
    // dofollow + anchor text + 2xx: the only dofollow lost row has status 404, the new row is an image without anchor text.
    expect(root.textContent).toContain('No flagged row matches the filter.');
    expect(root.textContent).not.toContain('The provider flagged no retained row as lost.');
    const host = root.querySelector('#blf-host') as HTMLInputElement;
    host.value = 'zzz'; host.dispatchEvent(new Event('input')); fixture.detectChanges();
    (Array.from(root.querySelectorAll('.blf-filter button')).find((button) => button.textContent?.includes('Clear filter')) as HTMLButtonElement).click(); fixture.detectChanges();
    expect(root.querySelectorAll('table')[0].querySelectorAll('tbody tr')).toHaveLength(2);
    expect(root.querySelector('.blf-filter [role="status"]')).toBeNull();
  });

  it('matches rows by stored provider fields, never matching a missing field on an active criterion', () => {
    const r = row() as never;
    expect(bestLinkMatches(r, NO_FILTER)).toBe(true);
    expect(bestLinkMatches(r, { ...NO_FILTER, dofollow: true, anchorLinks: true, hasAnchor: true })).toBe(true);
    expect(bestLinkMatches(row({ provider_dofollow: null }) as never, { ...NO_FILTER, dofollow: true })).toBe(false);
    expect(bestLinkMatches(row({ source_status_code: null }) as never, { ...NO_FILTER, pageOk: true })).toBe(false);
    expect(bestLinkMatches(row({ source_status_code: 301 }) as never, { ...NO_FILTER, pageOk: true })).toBe(false);
    expect(bestLinkMatches(row({ source_status_code: 204 }) as never, { ...NO_FILTER, pageOk: true })).toBe(true);
    expect(bestLinkMatches(row({ anchor: '  ' }) as never, { ...NO_FILTER, hasAnchor: true })).toBe(false);
    expect(bestLinkMatches(row({ link_kind: 'image' }) as never, { ...NO_FILTER, anchorLinks: true })).toBe(false);
    expect(bestLinkMatches(r, { ...NO_FILTER, host: ' A.EXAMPLE ' })).toBe(true);
    expect(bestLinkMatches(r, { ...NO_FILTER, host: 'other' })).toBe(false);
  });

  it('says so when the provider flagged nothing and when the sample is empty, never "no links"', async () => {
    const quiet = body({ counts: { rows: 3, provider_new: 0, provider_lost: 0, flags_not_reported: 3 }, lost: { reasons: { reason_not_reported: 0 }, rows: [] }, new: { rows: [] },
      referring_hosts: { counts: { not_reported: 3 }, rows: [{ hostname: 'a.example.org', retained_rows: 3, new_links: 0, lost_links: 0, state: 'not_reported' }] } });
    let view = await render(ok(quiet));
    await view.submit();
    expect(view.root.textContent).toContain('The provider flagged no retained row as lost. This does not prove that no link was lost.');
    expect(view.root.textContent).toContain('The provider flagged no retained row as new. This does not prove that no link is new.');
    expect(view.root.textContent).toContain('Flags not reported: 3 of 3 retained rows');
    TestBed.resetTestingModule();
    const emptied = body({ counts: { rows: 0, provider_new: 0, provider_lost: 0, flags_not_reported: 0 }, lost: { reasons: {}, rows: [] }, new: { rows: [] },
      referring_hosts: { counts: {}, rows: [] },
      scope: { method: 'project-scope-source-filter-v1', state: 'valid', mode: 'path', path: '/blog', protocol: 'https', applied: true, rows_outside_scope: 5,
        applies_to: ['rows', 'referring_hosts', 'anchors'], property_wide: ['provider_reported_total', 'provider_rows_returned', 'excluded_records', 'has_more'], rule: 'Path scope.' } });
    view = await render(ok(emptied));
    await view.submit();
    expect(view.root.textContent).toContain('Every stored sample row falls outside the project scope, so none are shown.');
    expect(view.root.textContent).toContain('stored sample rows left out');
    expect(view.root.textContent).not.toContain('The stored sample holds no rows.');
  });

  it('rejects a foreign, mismatched or inconsistent answer whole and words 404, 400, 403 and failures as alerts', async () => {
    expect(readBacklinkChanges(body(), 9, 30)).not.toBeNull();
    expect(readBacklinkChanges(body({ project_id: 8 }), 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ method: 'other' }), 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ absence_meaning: 'absence_means_lost' }), 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ status_meaning: 'verified' }), 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ target: side(31) }), 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ counts: { rows: 3, provider_new: 1, provider_lost: 1, flags_not_reported: 0 } }), 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ lost: { reasons: { source_page_gone: 1, bogus: 1 }, rows: [] } }), 9, 30)).toBeNull();
    const unknownReason = body();
    ((unknownReason['lost'] as { rows: Record<string, unknown>[] }).rows[0])['reason'] = 'verified_gone';
    expect(readBacklinkChanges(unknownReason, 9, 30)).toBeNull();
    const withReason = body();
    ((withReason['new'] as { rows: Record<string, unknown>[] }).rows[0])['reason'] = 'source_page_gone';
    expect(readBacklinkChanges(withReason, 9, 30)).toBeNull();
    expect(readBacklinkChanges(body({ referring_hosts: { counts: { gone: 1 }, rows: [] } }), 9, 30)).toBeNull();

    const api = { projectBacklinkChanges: vi.fn(async (): Promise<{ status: number; body: Record<string, unknown> }> => ({ status: 404, body: {} })) };
    const { root, submit } = await render(api);
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.notFound);
    expect(root.querySelector('table')).toBeNull();
    api.projectBacklinkChanges.mockImplementation(async () => ({ status: 400, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.badRequest);
    api.projectBacklinkChanges.mockImplementation(async () => ({ status: 403, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.forbidden);
    api.projectBacklinkChanges.mockImplementation(async () => ({ status: 200, body: body({ project_id: 8 }) }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);
    api.projectBacklinkChanges.mockImplementation(async () => { throw new Error('offline'); });
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);
  });

  it('offers nothing to read without an eligible snapshot and drops the result when the project changes', async () => {
    const empty = await render(ok(), { snapshots: [] });
    expect(empty.root.querySelector('form')).toBeNull();
    expect(empty.root.textContent).toContain('No snapshot on this page can be read yet.');
    TestBed.resetTestingModule();
    const { root, submit, fixture } = await render(ok());
    await submit();
    expect(root.querySelector('table')).not.toBeNull();
    fixture.componentRef.setInput('projectId', 10); fixture.detectChanges();
    expect(root.querySelector('table')).toBeNull();
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...Object.values(REASON_LABELS), ...Object.values(HOST_STATE_LABELS), ...RULES, ...Object.values(MESSAGES)];
    expect(texts.filter((text) => !Object.hasOwn(backlinkFeedTurkish, text))).toEqual([]);
    const { root, submit, component, fixture } = await render(ok(), { language: 'tr' });
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
    await submit();
    (Array.from(root.querySelectorAll<HTMLLabelElement>('.blf-filter label')).find((item) => item.textContent?.includes('dofollow'))?.querySelector('input') as HTMLInputElement).click();
    fixture.detectChanges();
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.textContent).toContain('Kayıp bildirilen bağlantılar');
    expect(root.textContent).toContain('Süzgeci temizle');
    expect([...seen].filter((text) => !Object.hasOwn(backlinkFeedTurkish, text))).toEqual([]);
    expect(seen.size).toBeGreaterThan(20);
  });
});
