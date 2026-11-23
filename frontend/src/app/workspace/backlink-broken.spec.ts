import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { BacklinkBroken, MESSAGES, RULES, STATE_LABELS, backlinkBrokenTurkish, readBacklinkBroken, readRecorded } from './backlink-broken';

const SNAPSHOTS = [
  { job_id: 30, scope: 'project' as const, hostname: 'example.com', created_at: '2026-11-10T09:00:00Z' },
  { job_id: 25, scope: 'competitor' as const, hostname: 'rival.example', created_at: '2026-11-08T09:00:00Z' },
];
const side = (id: number, overrides: Record<string, unknown> = {}) => ({ job_id: id, collected_at: '2026-11-10T09:01:00+00:00',
  scope: 'project', origin: 'https://example.com', hostname: 'example.com', retained_rows: 3, has_more: true,
  excluded_records: {}, provider_reported_total: 900, provider_rows_returned: 3, ...overrides });
const row = (url: string, state: string, overrides: Record<string, unknown> = {}) => ({ url, flagged_links: 2, referring_hosts: 2,
  provider_marked_broken: true, provider_target_status_codes: [404],
  sample_links: [{ url_from: 'https://<b>a</b>.example.org/x', last_seen: '2026-11-01T00:00:00+00:00' }], state,
  candidate: state === 'candidate_crawl_confirmed', suggested_action: state === 'candidate_crawl_confirmed' ? 'redirect_or_restore' : null,
  crawl_status_code: state === 'candidate_crawl_confirmed' ? 404 : state === 'provider_stale' ? 200 : null, crawl_final_url: null,
  crawl_error_category: null, crawl_redirected_to_live: false, ...overrides });

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const rows = [row('https://example.com/gone', 'candidate_crawl_confirmed'), row('https://example.com/live', 'provider_stale', { crawl_redirected_to_live: true }),
    row('https://example.com/unseen', 'not_in_crawl')];
  return { project_id: 9, method: 'backlink-broken-candidates-v1', target: side(30),
    crawl: { state: 'used', crawl_run_id: 77, completed_at: '2026-11-12T10:00:00+00:00', pages_observed: 18, page_limit: 25 },
    counts: { rows: 3, flagged_targets: 3, candidates: 1, flagged_rows_without_target_url: 0, candidate_crawl_confirmed: 1, provider_stale: 1,
      crawl_inconclusive: 0, not_in_crawl: 1, no_completed_crawl: 0 },
    rows, suggested_action: 'redirect_or_restore',
    status_meaning: 'provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification',
    absence_meaning: 'a_url_missing_from_the_crawl_or_the_sample_is_never_live_or_fixed', methodology: { method: 'backlink-broken-candidates-v1', rules: [] }, ...overrides };
}
const recordedBody = (overrides: Record<string, unknown> = {}) => ({ project_id: 9, target_job_id: 30, finding_ids: [5], candidates: 1, recorded: 1,
  skipped_out_of_scope: 0, truncated: false, crawl_run_id: 77, status: 'recorded_candidate_evidence_not_prioritized', ...overrides });

type Api = { projectBacklinkBroken: ReturnType<typeof vi.fn>; recordProjectBacklinkBrokenFindings: ReturnType<typeof vi.fn> };
async function render(api: Api, options: { language?: 'en' | 'tr'; snapshots?: typeof SNAPSHOTS; canManage?: boolean; inputs?: Record<string, unknown> } = {}) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(BacklinkBroken);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('snapshots', options.snapshots ?? SNAPSHOTS);
  fixture.componentRef.setInput('canManage', options.canManage ?? true);
  for (const [name, value] of Object.entries(options.inputs ?? {})) fixture.componentRef.setInput(name, value);
  if (options.language) fixture.componentRef.setInput('language', options.language);
  const picked: (number | null)[] = [];
  fixture.componentInstance.picked.subscribe((id) => picked.push(id));
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const settle = async () => { await fixture.whenStable(); fixture.detectChanges(); };
  const submit = async () => { (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit')); await settle(); };
  const recordButton = () => Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.includes('Record candidates as findings') || button.textContent?.includes('Adayları bulgu'));
  const record = async () => { (recordButton() as HTMLButtonElement).click(); await settle(); };
  return { fixture, root, component: fixture.componentInstance, submit, record, recordButton, picked };
}
const ok = (data: Record<string, unknown> = body(), recorded: { status: number; body: Record<string, unknown> } = { status: 201, body: recordedBody() }): Api => ({
  projectBacklinkBroken: vi.fn(async () => ({ status: 200, body: data })),
  recordProjectBacklinkBrokenFindings: vi.fn(async () => recorded) });

describe('BacklinkBroken', () => {
  it('offers only own-project snapshots, loads on request and words every state as checked or not checked, never live or fixed', async () => {
    const api = ok();
    const { root, submit } = await render(api);
    expect(root.querySelectorAll('#blb-target option')).toHaveLength(1);
    expect(api.projectBacklinkBroken).not.toHaveBeenCalled();
    await submit();
    expect(api.projectBacklinkBroken).toHaveBeenCalledWith(7, 9, 30);
    const counts = Array.from(root.querySelectorAll('.blb-counts li')).map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
    expect(counts).toEqual(['Listed targets: 3 (from 3 retained rows)', 'Crawl-confirmed candidates: 1 of 3 listed targets', 'Not checked by the crawl: 1 of 3 listed targets']);
    expect(root.textContent).toContain('Latest completed crawl:');
    expect(root.textContent).toContain('18 of 25 pages observed');
    const rows = Array.from(root.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain(STATE_LABELS['candidate_crawl_confirmed']);
    expect(rows[0].textContent).toContain('Suggested: redirect or restore this page.');
    expect(rows[1].textContent).toContain('The crawl followed a redirect to a live page.');
    expect(rows[2].textContent).toContain('Not checked: the latest crawl did not fetch this URL');
    expect(rows[2].textContent).not.toContain('Suggested');
    expect(rows[0].querySelector('span[lang=""]')?.textContent).toBe('https://example.com/gone');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    expect(root.textContent).toContain('A target the crawl did not fetch is not checked, never live and never fixed.');
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('C23.1c reads a linked own-project snapshot once, never records, and drops a competitor or stale id', async () => {
    const own = [{ ...SNAPSHOTS[0] }, { ...SNAPSHOTS[1] }, { job_id: 20, scope: 'project' as const, hostname: 'example.com', created_at: '2026-11-03T09:00:00Z' }];
    let api = ok();
    let view = await render(api, { snapshots: own, inputs: { linked: 20, runLinked: true } });
    await vi.waitFor(() => expect(api.projectBacklinkBroken).toHaveBeenCalledWith(7, 9, 20));
    expect(api.projectBacklinkBroken).toHaveBeenCalledTimes(1);
    expect(api.recordProjectBacklinkBrokenFindings).not.toHaveBeenCalled();
    expect((view.root.querySelector('#blb-target') as HTMLSelectElement).value).toBe('20');
    expect(view.picked).toEqual([]);
    view.component.pick(30);
    expect(view.picked).toEqual([null]); // the first option is the default and leaves the link
    for (const linked of [25, 99]) { // a competitor snapshot is never a broken-link target; 99 is not on the list
      TestBed.resetTestingModule(); api = ok();
      view = await render(api, { snapshots: own, inputs: { linked, runLinked: true } });
      expect(api.projectBacklinkBroken).not.toHaveBeenCalled();
      expect((view.root.querySelector('#blb-target') as HTMLSelectElement).value).toBe('30');
      expect(view.picked).toEqual([null]);
    }
  });

  it('records candidates for a manager only, shows the outcome with its denominator and skips, and never records twice at once', async () => {
    const api = ok(body(), { status: 201, body: recordedBody({ recorded: 1, candidates: 2, skipped_out_of_scope: 1, truncated: true }) });
    const view = await render(api);
    expect(view.recordButton()).toBeUndefined();
    await view.submit();
    expect(view.recordButton()?.textContent).toContain('(1)');
    expect(api.recordProjectBacklinkBrokenFindings).not.toHaveBeenCalled();
    await view.record();
    expect(api.recordProjectBacklinkBrokenFindings).toHaveBeenCalledWith(7, 9, 30);
    const status = view.root.querySelector('[role="status"].alert-success')?.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(status).toContain('Recorded findings: 1 of 2 candidates.');
    expect(status).toContain('1 were outside the project’s page scope and were skipped.');
    expect(status).toContain('record again to continue');
    TestBed.resetTestingModule();
    const viewer = await render(ok(), { canManage: false });
    await viewer.submit();
    expect(viewer.recordButton()).toBeUndefined();
    expect(viewer.root.textContent).toContain('Only a project owner or admin can record candidates as findings.');
  });

  it('cannot record without a candidate or a completed crawl, and says what is not checked', async () => {
    const none = body({ crawl: { state: 'no_completed_crawl', crawl_run_id: null, completed_at: null, pages_observed: null, page_limit: null },
      counts: { rows: 3, flagged_targets: 1, candidates: 0, flagged_rows_without_target_url: 0, candidate_crawl_confirmed: 0, provider_stale: 0,
        crawl_inconclusive: 0, not_in_crawl: 0, no_completed_crawl: 1 }, rows: [row('https://example.com/gone', 'no_completed_crawl')] });
    const api = ok(none);
    const { root, submit, recordButton } = await render(api);
    await submit();
    expect(root.textContent).toContain('This project has no completed crawl yet. No listed URL could be checked.');
    expect((recordButton() as HTMLButtonElement).disabled).toBe(true);
    expect(root.textContent).toContain('Not checked by the crawl: 1 of 1 listed targets');
    expect(api.recordProjectBacklinkBrokenFindings).not.toHaveBeenCalled();
  });

  it('says so when nothing was flagged or the sample is empty, never "no broken links"', async () => {
    const quiet = body({ counts: { rows: 3, flagged_targets: 0, candidates: 0, flagged_rows_without_target_url: 0, candidate_crawl_confirmed: 0, provider_stale: 0,
      crawl_inconclusive: 0, not_in_crawl: 0, no_completed_crawl: 0 }, rows: [] });
    const view = await render(ok(quiet));
    await view.submit();
    expect(view.root.textContent).toContain('The provider flagged no retained row as broken. This does not prove that no link target is broken.');
    TestBed.resetTestingModule();
    const empty = body({ counts: { rows: 0, flagged_targets: 0, candidates: 0, flagged_rows_without_target_url: 0, candidate_crawl_confirmed: 0, provider_stale: 0,
      crawl_inconclusive: 0, not_in_crawl: 0, no_completed_crawl: 0 }, rows: [] });
    const second = await render(ok(empty));
    await second.submit();
    expect(second.root.textContent).toContain('The stored sample holds no rows. This does not mean there are no broken links.');
  });

  it('rejects a foreign, mismatched or inconsistent answer whole', () => {
    expect(readBacklinkBroken(body(), 9, 30)).not.toBeNull();
    expect(readBacklinkBroken(body({ project_id: 8 }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ method: 'other' }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ absence_meaning: 'absence_means_fixed' }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ target: side(31) }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ target: side(30, { scope: 'competitor' }) }), 9, 30)).toBeNull();
    const counts = (patch: Record<string, number>) => ({ rows: 3, flagged_targets: 3, candidates: 1, flagged_rows_without_target_url: 0, candidate_crawl_confirmed: 1,
      provider_stale: 1, crawl_inconclusive: 0, not_in_crawl: 1, no_completed_crawl: 0, ...patch });
    expect(readBacklinkBroken(body({ counts: counts({ candidates: 2 }) }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ counts: counts({ not_in_crawl: 0, crawl_inconclusive: 1 }) }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ crawl: { state: 'used', crawl_run_id: null, completed_at: null, pages_observed: null, page_limit: null } }), 9, 30)).toBeNull();
    expect(readBacklinkBroken(body({ crawl: { state: 'no_completed_crawl', crawl_run_id: null, completed_at: null, pages_observed: null, page_limit: null } }), 9, 30)).toBeNull();
    const unknownState = body();
    (unknownState['rows'] as Record<string, unknown>[])[2]['state'] = 'verified_fixed';
    expect(readBacklinkBroken(unknownState, 9, 30)).toBeNull();
    const fakeCandidate = body();
    (fakeCandidate['rows'] as Record<string, unknown>[])[2]['candidate'] = true;
    expect(readBacklinkBroken(fakeCandidate, 9, 30)).toBeNull();
    const liveCandidate = body();
    (liveCandidate['rows'] as Record<string, unknown>[])[0]['crawl_status_code'] = 200;
    expect(readBacklinkBroken(liveCandidate, 9, 30)).toBeNull();
    const duplicate = body();
    (duplicate['rows'] as Record<string, unknown>[])[1]['url'] = 'https://example.com/gone';
    expect(readBacklinkBroken(duplicate, 9, 30)).toBeNull();
    expect(readRecorded(recordedBody(), 9, 30)?.recorded).toBe(1);
    expect(readRecorded(recordedBody({ project_id: 8 }), 9, 30)).toBeNull();
    expect(readRecorded(recordedBody({ target_job_id: 31 }), 9, 30)).toBeNull();
    expect(readRecorded(recordedBody({ recorded: 2 }), 9, 30)).toBeNull();
    expect(readRecorded(recordedBody({ finding_ids: [5, 5], recorded: 2, candidates: 2 }), 9, 30)).toBeNull();
  });

  it('words 404, 400, 403, a bad body and failures as alerts, for reading and for recording', async () => {
    const api = ok();
    api.projectBacklinkBroken.mockImplementation(async () => ({ status: 404, body: {} }));
    const { root, submit, record } = await render(api);
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.notFound);
    expect(root.querySelector('table')).toBeNull();
    api.projectBacklinkBroken.mockImplementation(async () => ({ status: 400, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.badRequest);
    api.projectBacklinkBroken.mockImplementation(async () => ({ status: 403, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.forbidden);
    api.projectBacklinkBroken.mockImplementation(async () => ({ status: 200, body: body({ project_id: 8 }) }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);
    api.projectBacklinkBroken.mockImplementation(async () => { throw new Error('offline'); });
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);

    api.projectBacklinkBroken.mockImplementation(async () => ({ status: 200, body: body() }));
    await submit();
    for (const [status, text] of [[403, MESSAGES.recordForbidden], [409, MESSAGES.recordConflict], [429, MESSAGES.recordLimited], [500, MESSAGES.recordFailed]] as const) {
      api.recordProjectBacklinkBrokenFindings.mockImplementation(async () => ({ status, body: {} }));
      await record();
      expect(root.querySelector('[role="alert"]')?.textContent).toContain(text);
      expect(root.querySelector('.alert-success')).toBeNull();
    }
    api.recordProjectBacklinkBrokenFindings.mockImplementation(async () => ({ status: 201, body: recordedBody({ project_id: 8 }) }));
    await record();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.recordFailed);
    api.recordProjectBacklinkBrokenFindings.mockImplementation(async () => { throw new Error('offline'); });
    await record();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.recordFailed);
  });

  it('offers nothing to read without an own-project snapshot and drops the result when the project changes', async () => {
    const empty = await render(ok(), { snapshots: [SNAPSHOTS[1]] });
    expect(empty.root.querySelector('form')).toBeNull();
    expect(empty.root.textContent).toContain('No own-project snapshot on this page can be read yet.');
    TestBed.resetTestingModule();
    const { root, submit, fixture } = await render(ok());
    await submit();
    expect(root.querySelector('table')).not.toBeNull();
    fixture.componentRef.setInput('projectId', 10); fixture.detectChanges();
    expect(root.querySelector('table')).toBeNull();
    expect(root.querySelector('.alert-success')).toBeNull();
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...Object.values(STATE_LABELS), ...RULES, ...Object.values(MESSAGES)];
    expect(texts.filter((text) => !Object.hasOwn(backlinkBrokenTurkish, text))).toEqual([]);
    const { root, submit, record, component } = await render(ok(), { language: 'tr' });
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
    await submit();
    await record();
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.textContent).toContain('Kırık bağlantı hedefleri');
    expect(root.textContent).toContain('Kaydedilen bulgular:');
    expect([...seen].filter((text) => !Object.hasOwn(backlinkBrokenTurkish, text))).toEqual([]);
    expect(seen.size).toBeGreaterThan(20);
  });
});
