import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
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

async function setup(body: Record<string, unknown> = page()) {
  const api = { backlinkPendingRequests: new Map<string, string>(), productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    backlinks: vi.fn(async (_o: number, _p: number, jobId = 0, data?: Record<string, unknown>) => {
      if (data && data['command'] === 'observe') return { status: 202, body: { project_id: 9, method: METHOD,
        job: { ...job(), status: 'queued', request_key: data['request_key'] } } };
      if (jobId) return { status: 200, body: { project_id: 9, method: METHOD, job: job(evidence) } };
      return { status: 200, body };
    }) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectBacklinks);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('External backlink index observations', () => {
  it('explains sample limits and disables www/IP targets', async () => {
    const { root } = await setup();
    expect(root.textContent).toContain('This is not a complete backlink profile');
    const options = [...root.querySelectorAll<HTMLOptionElement>('#backlink-target option')];
    expect(options.map(option => option.disabled)).toEqual([false, false, true]);
  });

  it('shows the operator-review state when backlinks are not enabled', async () => {
    const { root } = await setup(page({ capabilities: null }));
    expect(root.querySelector('form')).toBeNull();
    expect(root.textContent).toContain('Backlink collection is disabled until the operator separately reviews');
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

  it('withholds a snapshot whose links leave the selected host', async () => {
    const { api, component, root, fixture } = await setup();
    api.backlinks.mockImplementationOnce(async () => ({ status: 200, body: { project_id: 9, method: METHOD,
      job: job({ ...evidence, rows: [{ ...row, url_to: 'https://elsewhere.example.net/' }] }) } }));
    await component.inspect(5); fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Snapshot withheld or unavailable');
  });
});
