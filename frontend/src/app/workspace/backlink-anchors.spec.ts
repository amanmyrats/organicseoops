import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { BUCKET_LABELS, BacklinkAnchors, FLAG_LABELS, MESSAGES, REASON_LABELS, RULES, backlinkAnchorsTurkish, readBacklinkAnchors } from './backlink-anchors';

const SNAPSHOTS = [
  { job_id: 30, scope: 'project' as const, hostname: 'example.com', created_at: '2026-11-10T09:00:00Z' },
  { job_id: 25, scope: 'competitor' as const, hostname: 'rival.example', created_at: '2026-11-08T09:00:00Z' },
];
const side = (id: number) => ({ job_id: id, collected_at: '2026-11-10T09:01:00+00:00', scope: 'project', origin: 'https://example.com', hostname: 'example.com',
  retained_rows: 12, has_more: true, excluded_records: {}, provider_reported_total: 900, provider_rows_returned: 12 });
const share = (rows: number, of: number) => ({ rows, of, percent: of ? Math.round(rows * 1000 / of) / 10 : null });
const THRESHOLDS = { exact_match_percent: 20, money_anchor_percent: 40, single_anchor_percent: 30, single_anchor_min_rows: 4, status: 'draft_pending_confirmation' };

/** 12 rows, 2 without text, 10 analysed: exact 3 (30%), commercial 2 → exact + commercial 50%. */
function flagged(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { project_id: 9, method: 'backlink-anchor-profile-v1', state: 'flagged', reason: null, flags: ['exact_match_share_high', 'money_anchor_share_high'],
    counts: { rows: 12, with_anchor_text: 10, truncated_anchors: 1, no_text: 2, url: 1, branded: 2, exact_match: 3, commercial: 2, generic: 1, other: 1 },
    shares: { url: share(1, 10), branded: share(2, 10), exact_match: share(3, 10), commercial: share(2, 10), generic: share(1, 10), other: share(1, 10) },
    top_repeated_anchors: [{ anchor: '<b>best shoes</b>', rows: 3, of: 10, percent: 30 }, { anchor: 'cheap shoes', rows: 2, of: 10, percent: 20 }],
    context: { brand_aliases: 1, own_hosts: 1, keywords: 4 }, thresholds: THRESHOLDS, min_rows_with_anchor_text: 10,
    methodology: { method: 'backlink-anchor-profile-v1', buckets: [], flags: [], rules: [] }, target: side(30), ...overrides };
}
function sparse(reason: string, rows: number): Record<string, unknown> {
  const analysed = rows - 1 < 0 ? 0 : rows ? rows - 1 : 0;
  return flagged({ state: 'not_evaluated', reason, flags: [],
    counts: { rows, with_anchor_text: analysed, truncated_anchors: 0, no_text: rows - analysed, url: 0, branded: 0, exact_match: 0, commercial: 0, generic: 0, other: analysed },
    shares: { url: share(0, analysed), branded: share(0, analysed), exact_match: share(0, analysed), commercial: share(0, analysed), generic: share(0, analysed), other: share(analysed, analysed) },
    top_repeated_anchors: [] });
}

type Api = { projectBacklinkAnchors: ReturnType<typeof vi.fn> };
async function render(api: Api, options: { language?: 'en' | 'tr'; snapshots?: typeof SNAPSHOTS; inputs?: Record<string, unknown> } = {}) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(BacklinkAnchors);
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
const ok = (data: Record<string, unknown> = flagged()) => ({ projectBacklinkAnchors: vi.fn(async () => ({ status: 200, body: data })) });

describe('BacklinkAnchors', () => {
  it('C23.1c reads a linked snapshot once, writes a choice back and drops a stale id', async () => {
    let api = ok();
    let view = await render(api, { inputs: { linked: 25, runLinked: true } });
    await vi.waitFor(() => expect(api.projectBacklinkAnchors).toHaveBeenCalledWith(7, 9, 25));
    expect(api.projectBacklinkAnchors).toHaveBeenCalledTimes(1);
    expect(view.picked).toEqual([]);
    view.component.pick(30); view.component.pick(25);
    expect(view.picked).toEqual([null, 25]);
    TestBed.resetTestingModule(); api = ok();
    view = await render(api, { inputs: { linked: 99, runLinked: true } });
    expect(api.projectBacklinkAnchors).not.toHaveBeenCalled();
    expect((view.root.querySelector('#bla-target') as HTMLSelectElement).value).toBe('30');
    expect(view.picked).toEqual([null]);
  });

  it('loads only on request and shows flags as a prompt to review, with shares beside both counts and draft thresholds', async () => {
    const api = ok();
    const { root, submit } = await render(api);
    expect(api.projectBacklinkAnchors).not.toHaveBeenCalled();
    await submit();
    expect(api.projectBacklinkAnchors).toHaveBeenCalledWith(7, 9, 30);
    const text = root.textContent ?? '';
    expect(text).toContain('Worth reviewing by hand');
    expect(text).toContain(FLAG_LABELS['exact_match_share_high']);
    expect(text).toContain(FLAG_LABELS['money_anchor_share_high']);
    expect(text).not.toContain(FLAG_LABELS['single_anchor_dominates']);
    expect(text).toContain('not proof of a penalty or of manipulation');
    expect(text).toContain('Rows with anchor text: 10 of 12');
    const groups = Array.from(root.querySelectorAll('table')[0].querySelectorAll('tbody tr'))
      .map((tr) => Array.from(tr.querySelectorAll('th, td')).map((cell) => cell.textContent?.replace(/\s+/g, ' ').trim()));
    expect(groups).toHaveLength(7);
    expect(groups[2]).toEqual([BUCKET_LABELS['exact_match'], '3 of 10', '30%']);
    expect(groups[6]).toEqual([BUCKET_LABELS['no_text'], '2 of 12', 'Left out of every share']);
    expect(text).toContain('Draft thresholds (pending confirmation)');
    expect(text).toContain('Exact-match share at or above: 20%');
    const top = root.querySelectorAll('table')[1];
    expect(top.querySelector('th span[lang=""]')?.textContent).toBe('<b>best shoes</b>');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('says not evaluated for too few rows or an empty sample, and never reads no flags as proof', async () => {
    let view = await render(ok(sparse('too_few_rows_with_anchor_text', 6)));
    await view.submit();
    expect(view.root.textContent).toContain(REASON_LABELS['too_few_rows_with_anchor_text']);
    expect(view.root.textContent).toContain('At least 10 rows with anchor text are needed.');
    expect(view.root.textContent).not.toContain('No flag was raised');
    TestBed.resetTestingModule();
    view = await render(ok(sparse('no_rows', 0)));
    await view.submit();
    expect(view.root.textContent).toContain(REASON_LABELS['no_rows']);
    TestBed.resetTestingModule();
    view = await render(ok(flagged({ state: 'no_flags', flags: [] })));
    await view.submit();
    expect(view.root.textContent).toContain('No flag was raised in this sample. This is not proof that the anchor profile is natural');
    expect(view.root.textContent).not.toContain('Worth reviewing by hand');
    expect(view.root.querySelectorAll('table')[0].textContent).toContain('3 of 10');
  });

  it('notes a project scope and the whole-property totals', async () => {
    const scope = { method: 'project-scope-source-filter-v1', state: 'valid', mode: 'path', path: '/blog', protocol: 'https', applied: true, rows_outside_scope: 5,
      applies_to: ['rows', 'referring_hosts', 'anchors'], property_wide: ['provider_reported_total', 'provider_rows_returned', 'excluded_records', 'has_more'], rule: 'Path scope.' };
    const { root, submit } = await render(ok(flagged({ scope })));
    await submit();
    expect(root.textContent).toContain('stored sample rows left out');
    expect(root.textContent).toContain('Whole property:');
  });

  it('rejects a foreign, mismatched or inconsistent answer whole and words 404, 400, 403 and failures as alerts', async () => {
    expect(readBacklinkAnchors(flagged(), 9, 30)).not.toBeNull();
    expect(readBacklinkAnchors(sparse('no_rows', 0), 9, 30)).not.toBeNull();
    expect(readBacklinkAnchors(flagged({ project_id: 8 }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ method: 'other' }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ target: side(31) }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ state: 'proven_manipulation' }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ flags: ['penalty_risk'] }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ flags: [] }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ state: 'no_flags' }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ state: 'not_evaluated', reason: null, flags: [] }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(sparse('no_rows', 6), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ counts: { rows: 12, with_anchor_text: 10, truncated_anchors: 1, no_text: 2, url: 1, branded: 2, exact_match: 4, commercial: 2, generic: 1, other: 1 } }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ shares: { ...(flagged()['shares'] as object), exact_match: share(2, 10) } }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ shares: { ...(flagged()['shares'] as object), exact_match: { rows: 3, of: 10, percent: 99 } } }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ thresholds: { ...THRESHOLDS, status: 'confirmed' } }), 9, 30)).toBeNull();
    expect(readBacklinkAnchors(flagged({ top_repeated_anchors: [{ anchor: '', rows: 1, of: 10, percent: 10 }] }), 9, 30)).toBeNull();

    const api = { projectBacklinkAnchors: vi.fn(async (): Promise<{ status: number; body: Record<string, unknown> }> => ({ status: 404, body: {} })) };
    const { root, submit } = await render(api);
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.notFound);
    expect(root.querySelector('table')).toBeNull();
    api.projectBacklinkAnchors.mockImplementation(async () => ({ status: 400, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.badRequest);
    api.projectBacklinkAnchors.mockImplementation(async () => ({ status: 403, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.forbidden);
    api.projectBacklinkAnchors.mockImplementation(async () => ({ status: 200, body: flagged({ project_id: 8 }) }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);
    api.projectBacklinkAnchors.mockImplementation(async () => { throw new Error('offline'); });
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
    const texts = [...Object.values(BUCKET_LABELS), ...Object.values(FLAG_LABELS), ...Object.values(REASON_LABELS), ...RULES, ...Object.values(MESSAGES)];
    expect(texts.filter((text) => !Object.hasOwn(backlinkAnchorsTurkish, text))).toEqual([]);
    for (const body of [flagged(), sparse('too_few_rows_with_anchor_text', 6), flagged({ state: 'no_flags', flags: [], top_repeated_anchors: [] })]) {
      TestBed.resetTestingModule();
      const { root, submit, component } = await render(ok(body), { language: 'tr' });
      const seen = new Set<string>(), original = component.t.bind(component);
      vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
      await submit();
      expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
      expect(root.textContent).toContain('Bağlantı metni grupları');
      expect([...seen].filter((text) => !Object.hasOwn(backlinkAnchorsTurkish, text))).toEqual([]);
      expect(seen.size).toBeGreaterThan(15);
    }
  });
});
