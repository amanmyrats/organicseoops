import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { BACKLINK_LEFT_OUT, BACKLINK_SCOPE_EMPTY, BACKLINK_SCOPE_TURKISH, BACKLINK_WHOLE_PROPERTY } from './backlink-compare';
import { ProjectBacklinks } from './project-backlinks';

const METHOD = 'dataforseo-backlink-host-sample-v1';
const proof = { scope: 'project', origin: 'https://example.com', hostname: 'example.com', source_sha256: 'a'.repeat(64) };
const sample = { scope: 'project', origin: 'https://example.com', max_cost_usd: '0.02', acknowledge_paid_disclosure: true };
const row = { url_from: 'https://blog.example.org/post', url_to: 'https://example.com/guide', referring_host: 'blog.example.org',
  link_kind: 'anchor', anchor: 'Guide', anchor_sha256: 'c'.repeat(64), anchor_truncated: false, attributes: null,
  first_seen: '2026-10-01T00:00:00+00:00', previous_seen: null, last_seen: '2026-10-20T00:00:00+00:00', provider_is_lost: false,
  provider_is_new: null, provider_is_broken: false, provider_dofollow: true, provider_is_indirect: null, source_status_code: 200,
  target_status_code: null, provider_same_page_links_count: 3 };
function job(evidence: unknown = null) {
  return { id: 5, project_id: 9, status: 'succeeded', request_key: 'backlink-key-01', selection: sample,
    source: { revision: 2, limit: 20, review_reference: 'P3A12-backlinks', target_source: proof }, source_current: true,
    created_at: '2026-10-22T10:00:00+00:00', error_category: '', cancel_requested: false, attempted: true, reported_cost_usd: '0.02', evidence };
}
const evidence = { method: METHOD, provider: 'dataforseo', provider_task_id: 'task-1', collected_at: '2026-10-22T10:01:00+00:00',
  target_source: proof, target_scope: 'selected_hostname_http_https_default_ports_no_subdomains',
  definition_reference: 'https://docs.dataforseo.com/v3/backlinks-backlinks-live/', provider_definition_version: null, market: null,
  device: null, provider_reported_total: 900, provider_rows_returned: 1, excluded_records: { internal_or_parent_host: 1 }, has_more: true,
  rows: [row], referring_hosts: [{ hostname: 'blog.example.org', retained_rows: 1 }],
  anchors: [{ anchor: 'Guide', anchor_sha256: 'c'.repeat(64), truncated: false, retained_rows: 1 }], raw_response_retained: false,
  source_sha256: 'b'.repeat(64) };
const capability = { provider: 'dataforseo', revision: 2, limit: 20, estimated_task_cost_usd: '0.02',
  reviewed_until: '2026-11-01T00:00:00+00:00', hard_provider_cost_cap: false };
function page(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, method: METHOD, can_manage: true, can_collect: true, capabilities: capability,
    targets: [{ scope: 'project', origin: 'https://example.com', hostname: 'example.com', available: true },
              { scope: 'project', origin: 'https://www.example.com', hostname: null, available: false }], targets_truncated: false,
    jobs: [job()], next_before: null, live_verified: false, automatic_repeat: false, automatic_pagination: false, ...overrides };
}

async function setup(body: Record<string, unknown> = page(), query: Record<string, string> = {}) {
  const read = () => vi.fn(async () => ({ status: 404, body: {} as Record<string, unknown> }));
  const api = { projectBacklinkCompare: read(), projectBacklinkChanges: read(), projectBacklinkBroken: read(), projectBacklinkAnchors: read(), backlinkPendingRequests: new Map<string, string>(), productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    domainMetricsPendingRequests: new Map<string, string>(),
    domainMetrics: vi.fn(async (_o: number, project: number) => ({ status: 200, body: { project_id: project, method: 'dataforseo-backlinks-domain-metrics-v1',
      can_manage: false, can_collect: false, capabilities: null, methodology: {}, candidates: [], jobs: [], next_before: null, live_verified: false,
      automatic_repeat: false, metric_meaning: 'dataforseo_estimates_under_dataforseo_names_not_our_authority_score' } })),
    backlinks: vi.fn(async (_o: number, _p: number, jobId = 0, data?: Record<string, unknown>) => {
      if (data && data['command'] === 'observe') return { status: 202, body: { project_id: 9, method: METHOD,
        job: { ...job(), status: 'queued', request_key: data['request_key'] } } };
      if (jobId) return { status: 200, body: { project_id: 9, method: METHOD, job: job(evidence) } };
      return { status: 200, body };
    }),
    // C22.1j: the server sizes every backlink snapshot at 1 unit (`services._usage_request`).
    projectUsageEstimate: vi.fn(async (_o: number, _p: number, request: Record<string, unknown>) => ({ status: 200, body: { project_id: 9, estimate: {
      method: 'usage-forecast-v1', as_of: '2026-11-20T12:00:00+00:00', handler: request['handler'], provider: 'dataforseo_backlinks', units: 1,
      fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
      internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
        used_units: 2, remaining_units: 8, active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true }] }, rules: [] } } as Record<string, unknown> })) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable(),
      snapshot: { queryParamMap: convertToParamMap(query) } } }] });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(ProjectBacklinks);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, navigate, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('External backlink index observations', () => {
  it('explains sample limits and disables www/IP targets', async () => {
    const { root } = await setup();
    expect(root.textContent).toContain('This is not a complete backlink profile');
    const options = [...root.querySelectorAll<HTMLOptionElement>('#backlink-target option')];
    expect(options.map(option => option.disabled)).toEqual([false, false, true]);
  });

  it('C19.1c shows the DataForSEO domain rank and spam score section for the same project, off until an operator enables it', async () => {
    const { api, fixture, root } = await setup();
    await vi.waitFor(() => expect(api.domainMetrics).toHaveBeenCalledWith(7, 9, 0, undefined, {}));
    await fixture.whenStable(); fixture.detectChanges();
    expect(root.querySelector('app-domain-metrics h2')?.textContent).toContain('Domain rank and spam score');
    expect(root.querySelectorAll('app-domain-metrics app-provider-metric')).toHaveLength(2);
    expect(root.querySelector('app-domain-metrics')?.textContent).toContain('off until an operator enters and reviews the DataForSEO prices');
  });

  it('shows the operator-review state when backlinks are not enabled', async () => {
    const { root } = await setup(page({ capabilities: null }));
    // No paid collection form (the sample compare's own picker form stays).
    expect(root.querySelector('#backlink-target')).toBeNull();
    expect(root.textContent).toContain('Backlink collection is disabled until the operator separately reviews');
  });

  it('C22.1j: checks usage for the exact sample the launch queues, only once a target is chosen and the disclosure ticked', async () => {
    const { api, component, fixture, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement, target = form.querySelector('#backlink-target') as HTMLSelectElement;
    const change = async () => { form.dispatchEvent(new Event('change')); await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); };
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true; await change();
    expect(component.selectionEstimateInput()).toBeNull(); // no target chosen: the form is invalid
    target.value = 'project:https://example.com';
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = false; await change();
    expect(component.selectionEstimateInput()).toBeNull(); // the validator requires `acknowledge_paid_disclosure: true`
    expect(api.projectUsageEstimate).not.toHaveBeenCalled();
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true; await change();
    await vi.waitFor(() => expect(api.projectUsageEstimate).toHaveBeenCalledTimes(1));
    expect(api.projectUsageEstimate.mock.calls[0]).toEqual([7, 9, { handler: 'collect_backlink_index', input: sample }]);
    await vi.waitFor(() => { fixture.detectChanges(); expect(root.querySelector('#backlink-usage-check')?.textContent).toContain('This run would reserve 1 usage unit and fits the current allowance and ceilings.'); });
    expect(form.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')).toBe('backlink-usage-check');
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.backlinks.mock.calls.some((call) => call[3])).toBe(true));
    expect((api.backlinks.mock.calls.find((call) => call[3])![3] as Record<string, unknown>)['sample']).toEqual(api.projectUsageEstimate.mock.calls[0][2]['input']);
    await vi.waitFor(() => expect(api.backlinkPendingRequests.size).toBe(0));
    expect(component.selectionEstimateInput()).toBeNull(); // the post-launch reload clears the check with the form
  });

  it('submits one exact sample and clears its pending key', async () => {
    const { api, root } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    (form.querySelector('#backlink-target') as HTMLSelectElement).value = 'project:https://example.com';
    (form.querySelector('input[name="acknowledge"]') as HTMLInputElement).checked = true;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.backlinks.mock.calls.some(call => call[3])).toBe(true));
    const command = api.backlinks.mock.calls.find(call => call[3])![3] as Record<string, unknown>;
    expect(command['command']).toBe('observe');
    expect(command['sample']).toEqual(sample);
    await vi.waitFor(() => expect(api.backlinkPendingRequests.size).toBe(0));
  });

  it('inspects a snapshot with provider flags labeled and absence never treated as loss', async () => {
    const { component, root, fixture } = await setup();
    await component.inspect(5); fixture.detectChanges();
    expect(root.textContent).toContain('Observed referring hosts within this retained sample only');
    expect(root.textContent).toContain('Coverage is partial or unknown; no next page is purchased.');
    expect(root.textContent).toContain('Provider flags — lost: no');
    expect(root.textContent).toContain('internal_or_parent_host');
  });

  it('offers only succeeded snapshots with a current source to the sample compare', async () => {
    const { component, root } = await setup(page({ jobs: [job(), { ...job(), id: 6, status: 'queued' }, { ...job(), id: 4, source_current: false }] }));
    expect(component.compareSnapshots()).toEqual([{ job_id: 5, scope: 'project', hostname: 'example.com', created_at: '2026-10-22T10:00:00+00:00' }]);
    const targets = Array.from(root.querySelectorAll<HTMLOptionElement>('#blc-target option')).map((option) => option.value);
    expect(targets).toEqual(['5']);
  });

  const rival = { ...job(), id: 3, selection: { ...sample, scope: 'competitor', origin: 'https://rival.example' },
    source: { ...job().source, target_source: { ...proof, scope: 'competitor', origin: 'https://rival.example', hostname: 'rival.example' } } };
  const history = () => page({ jobs: [job(), { ...job(), id: 4 }, rival] });
  const linkWrite = (queryParams: Record<string, string | null>) =>
    expect.objectContaining({ queryParams, queryParamsHandling: 'merge', replaceUrl: true });
  const value = (root: HTMLElement, id: string) => (root.querySelector(id) as HTMLSelectElement).value;

  it('C23.1c restores linked panel snapshots, reads each resolved one once and drops ids a panel cannot show', async () => {
    const { api, fixture, navigate, root } = await setup(history(), { org: '7', compare_base: '4', feed: '4', broken: '3', anchors: '99' });
    await vi.waitFor(() => expect(api.projectBacklinkChanges).toHaveBeenCalledWith(7, 9, 4));
    expect(api.projectBacklinkCompare).toHaveBeenCalledWith(7, 9, 5, 4);
    expect(api.projectBacklinkBroken).not.toHaveBeenCalled(); // a competitor snapshot is never a broken-link target
    expect(api.projectBacklinkAnchors).not.toHaveBeenCalled(); // not on this list: the panel default stays, unread
    await fixture.whenStable(); fixture.detectChanges();
    expect([value(root, '#blc-target'), value(root, '#blc-base'), value(root, '#blf-target'), value(root, '#blb-target'), value(root, '#bla-target')])
      .toEqual(['5', '4', '4', '5', '5']);
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ compare: null, compare_base: '4', feed: '4', broken: null, anchors: null }));
  });

  it('C23.1c writes all panel keys on each choice and keeps the choices across a reload without reading them', async () => {
    const { api, component, fixture, navigate, root } = await setup(history(), { org: '7' });
    expect(navigate).not.toHaveBeenCalled();
    const choose = (id: string, option: string) => {
      const select = root.querySelector(id) as HTMLSelectElement; select.value = option; select.dispatchEvent(new Event('change')); fixture.detectChanges();
    };
    choose('#bla-target', '4'); choose('#blc-target', '4');
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ compare: '4', compare_base: null, feed: null, broken: null, anchors: '4' }));
    await component.load(); await fixture.whenStable(); fixture.detectChanges();
    expect([value(root, '#blc-target'), value(root, '#bla-target'), value(root, '#blf-target')]).toEqual(['4', '4', '5']);
    expect(navigate).toHaveBeenCalledTimes(2);
    for (const read of [api.projectBacklinkCompare, api.projectBacklinkChanges, api.projectBacklinkBroken, api.projectBacklinkAnchors]) expect(read).not.toHaveBeenCalled();
    choose('#bla-target', '5'); // the default leaves the address
    expect(navigate).toHaveBeenLastCalledWith([], linkWrite({ compare: '4', compare_base: null, feed: null, broken: null, anchors: null }));
  });

  it('withholds a snapshot whose links leave the selected host', async () => {
    const { api, component, root, fixture } = await setup();
    api.backlinks.mockImplementationOnce(async () => ({ status: 200, body: { project_id: 9, method: METHOD,
      job: job({ ...evidence, rows: [{ ...row, url_to: 'https://elsewhere.example.net/' }] }) } }));
    await component.inspect(5); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Snapshot withheld or unavailable');
  });

  it('C06.2d2 words the snapshot scope block in EN and TR and never reads a scope-emptied sample as no backlinks', async () => {
    const block = (overrides: Record<string, unknown> = {}) => ({ method: 'project-scope-source-filter-v1', state: 'valid', mode: 'path',
      path: '/guide', protocol: 'https', applied: true, rows_outside_scope: 3, applies_to: ['rows', 'referring_hosts', 'anchors'],
      property_wide: ['provider_reported_total', 'provider_rows_returned', 'excluded_records', 'has_more'], rule: 'Path scope.', ...overrides });
    const emptied = { rows: [], referring_hosts: [], anchors: [] };
    async function inspected(language: 'en' | 'tr', patch: Record<string, unknown>, scope?: unknown) {
      TestBed.resetTestingModule();
      const { api, component, root, fixture } = await setup();
      component.productLanguage.set(language);
      api.backlinks.mockImplementationOnce(async () => ({ status: 200, body: { project_id: 9, method: METHOD,
        job: { ...job({ ...evidence, ...patch }), ...(scope === undefined ? {} : { scope }) } } }));
      const seen = new Set<string>(), original = component.t.bind(component);
      vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
      await component.inspect(5); fixture.detectChanges();
      return { text: root.textContent ?? '', seen: [...seen] };
    }
    const turkish = (seen: string[]) => seen.filter((text) => !Object.hasOwn(BACKLINK_SCOPE_TURKISH, text) && /project scope|sample rows left out/i.test(text));
    const none = ['No retained referring hosts', 'No known retained anchors', 'No supported retained rows'];

    // Applied with rows left: stored sample rows (never links or pages) and a whole-property label for the provider figures.
    let result = await inspected('en', {}, block());
    expect(result.text).toContain(`Filtered to the project scope: 3 ${BACKLINK_LEFT_OUT}`);
    expect(result.text).toContain(BACKLINK_WHOLE_PROPERTY);
    result = await inspected('tr', {}, block());
    expect(result.text).toContain('Proje kapsamına göre süzüldü: 3 kayıtlı örneklem satırı dışarıda bırakıldı');
    expect(result.text).toContain('Tüm mülk: sağlayıcının bildirdiği toplamlar');
    expect(turkish(result.seen)).toEqual([]);

    // The scope emptied the sample: each empty list says so instead of "no retained rows" or "no anchors".
    result = await inspected('en', emptied, block({ rows_outside_scope: 1 }));
    expect(result.text.split(BACKLINK_SCOPE_EMPTY)).toHaveLength(4);
    for (const text of none) expect(result.text).not.toContain(text);
    result = await inspected('tr', emptied, block({ rows_outside_scope: 1 }));
    expect(result.text).toContain('Kayıtlı örneklem satırlarının tümü proje kapsamının dışında kalıyor');
    expect(turkish(result.seen)).toEqual([]);

    // An invalid stored scope withholds every row and says so.
    const withheld = block({ state: 'invalid_scope_rows_withheld', mode: null, path: null, protocol: null, rows_outside_scope: 1 });
    result = await inspected('en', emptied, withheld);
    expect(result.text).toContain('The stored project scope is invalid, so these page rows are withheld');
    expect(result.text.split('No rows are shown while the project scope is invalid.')).toHaveLength(4);
    for (const text of none) expect(result.text).not.toContain(text);
    result = await inspected('tr', emptied, withheld);
    expect(result.text).toContain('Proje kapsamı geçersiz olduğu sürece satır gösterilmez.');
    expect(turkish(result.seen)).toEqual([]);

    // Nothing was left out of a sample that really had no rows: the reader's own lines stay.
    result = await inspected('en', emptied, block({ rows_outside_scope: 0 }));
    for (const text of none) expect(result.text).toContain(text);
    expect(result.text).not.toContain(BACKLINK_SCOPE_EMPTY);

    // No block (default scope, competitor sample) and a malformed block read as absent: no scope note.
    for (const scope of [undefined, { state: 'bogus' }]) {
      result = await inspected('en', {}, scope);
      expect(result.text).not.toContain('project scope');
      expect(result.text).not.toContain('Whole property');
    }
  });
});
