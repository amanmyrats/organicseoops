import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { BACKLINK_LEFT_OUT, BACKLINK_SCOPE_EMPTY, BACKLINK_WHOLE_PROPERTY, BacklinkCompare, MESSAGES, RULES, SERVED, STATE_LABELS, backlinkCompareTurkish, readBacklinkCompare } from './backlink-compare';

const SNAPSHOTS = [
  { job_id: 30, scope: 'project' as const, hostname: 'example.com', created_at: '2026-11-10T09:00:00Z' },
  { job_id: 25, scope: 'competitor' as const, hostname: 'rival.example', created_at: '2026-11-08T09:00:00Z' },
  { job_id: 20, scope: 'project' as const, hostname: 'example.com', created_at: '2026-11-03T09:00:00Z' },
];
const side = (id: number, overrides: Record<string, unknown> = {}) => ({ job_id: id, collected_at: '2026-11-10T09:01:00+00:00',
  scope: 'project', origin: 'https://example.com', hostname: 'example.com', retained_rows: 3, has_more: true,
  excluded_records: {}, provider_reported_total: 900, provider_rows_returned: 3, ...overrides });
const attrs = (overrides: Record<string, unknown> = {}) => ({ url_to: 'https://example.com/guide', link_kind: 'anchor', anchor: 'Guide',
  anchor_truncated: false, first_seen: null, last_seen: '2026-11-01T00:00:00+00:00', provider_is_new: null, provider_is_lost: false,
  provider_dofollow: true, ...overrides });

function body(base: number | null, target: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const pages = base === null
    ? [{ key: 'https://a.example.org/x', state: 'no_baseline', previous: null, current: attrs() }]
    : [
      { key: 'https://a.example.org/<b>in</b>', state: 'entered', previous: null, current: attrs({ provider_is_lost: true, anchor: '' }) },
      { key: 'https://b.example.org/out', state: 'left', previous: attrs({ anchor: null }), current: null },
      { key: 'https://c.example.org/', state: 'unchanged', previous: attrs(), current: attrs({ anchor: 'Kept' }) },
    ];
  const hosts = base === null
    ? [{ key: 'a.example.org', state: 'no_baseline', previous: null, current: { retained_rows: 1 } }]
    : [
      { key: 'a.example.org', state: 'entered', previous: null, current: { retained_rows: 1 } },
      { key: 'b.example.org', state: 'left', previous: { retained_rows: 2 }, current: null },
      { key: 'c.example.org', state: 'unchanged', previous: { retained_rows: 1 }, current: { retained_rows: 1 } },
    ];
  const counts = (rows: { state: string }[]) => Object.fromEntries(['new', 'lost', 'entered', 'left', 'improved', 'declined', 'unchanged',
    'not_comparable', 'no_baseline'].map((state) => [state, rows.filter((row) => row.state === state).length]));
  return { project_id: 9, method: 'backlink-sample-compare-v1', base: base === null ? null : side(base, { provider_reported_total: null, has_more: null }),
    target: side(target), referring_pages: { counts: counts(pages), rows: pages }, referring_hosts: { counts: counts(hosts), rows: hosts },
    absence_meaning: 'absence_from_sample_never_proves_unlinked_or_lost', methodology: { method: 'backlink-sample-compare-v1', rules: [] }, ...overrides };
}

type Api = { projectBacklinkCompare: ReturnType<typeof vi.fn> };
async function render(api: Api, options: { language?: 'en' | 'tr'; snapshots?: typeof SNAPSHOTS; inputs?: Record<string, unknown> } = {}) {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(BacklinkCompare);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('snapshots', options.snapshots ?? SNAPSHOTS);
  for (const [name, value] of Object.entries(options.inputs ?? {})) fixture.componentRef.setInput(name, value);
  if (options.language) fixture.componentRef.setInput('language', options.language);
  const picked: { target: number | null; base: number | null }[] = [];
  fixture.componentInstance.picked.subscribe((pair) => picked.push(pair));
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const submit = async () => {
    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable(); fixture.detectChanges();
  };
  return { fixture, root, component: fixture.componentInstance, submit, picked };
}
const chipTexts = (root: HTMLElement) => Array.from(root.querySelectorAll('app-compare-chip')).map((chip) => chip.textContent?.trim() ?? '');

describe('BacklinkCompare', () => {
  it('C23.1c restores and runs a linked pair once, writes choices back and drops a base that does not pair', async () => {
    const answer = () => ({ projectBacklinkCompare: vi.fn(async (_o: number, _p: number, target: number, base?: number) =>
      ({ status: 200, body: body(base ?? null, target) })) });
    let api = answer();
    let view = await render(api, { inputs: { linkedTarget: 20, linkedBase: 30, runLinked: true } });
    await vi.waitFor(() => expect(api.projectBacklinkCompare).toHaveBeenCalledWith(7, 9, 30, 20)); // the lower id is still the base
    expect(api.projectBacklinkCompare).toHaveBeenCalledTimes(1);
    expect([view.component.targetId(), view.component.baseId()]).toEqual([20, 30]);
    expect(view.picked).toEqual([]);
    view.component.pickBase(0); view.component.pickTarget(30);
    expect(view.picked).toEqual([{ target: 20, base: null }, { target: null, base: null }]);
    TestBed.resetTestingModule(); api = answer();
    // A competitor snapshot never pairs with the project target: the automatic base stays, nothing runs and the link is corrected.
    view = await render(api, { inputs: { linkedBase: 25, runLinked: true } });
    expect(api.projectBacklinkCompare).not.toHaveBeenCalled();
    expect((view.root.querySelector('#blc-base') as HTMLSelectElement).value).toBe('0');
    expect(view.picked).toEqual([{ target: null, base: null }]);
  });

  it('pairs only the same target, sends the lower id as base and words sample states without new/lost', async () => {
    const api = { projectBacklinkCompare: vi.fn(async (_o: number, _p: number, target: number, base?: number) =>
      ({ status: 200, body: body(base ?? null, target) })) };
    const { root, submit, fixture, component } = await render(api);
    expect(api.projectBacklinkCompare).not.toHaveBeenCalled();
    // The competitor snapshot is never offered as the project target's base.
    const baseOptions = Array.from(root.querySelectorAll<HTMLOptionElement>('#blc-base option')).map((option) => option.value);
    expect(baseOptions).toEqual(['0', '20']);
    // Picking the older snapshot as "later" still sends it as base, so entered/left keep their time meaning.
    component.pickTarget(20); fixture.detectChanges();
    component.base.set(30); fixture.detectChanges();
    expect(component.baseId()).toBe(30);
    await submit();
    expect(api.projectBacklinkCompare).toHaveBeenCalledWith(7, 9, 30, 20);
    expect(root.textContent).toContain('Provider-reported total (provider estimate): 900');
    expect(root.textContent).toContain('Provider-reported total (provider estimate): unknown');
    expect(root.textContent).toContain('“Left the stored sample” can mean only that more recently seen records pushed the row out.');
    const counts = Array.from(root.querySelectorAll('.blc-counts li')).map((item) => item.textContent?.trim());
    expect(counts).toEqual(['+Entered the stored sample: 1', '−Left the stored sample: 1', '=In both samples: 1',
      '+Entered the stored sample: 1', '−Left the stored sample: 1', '=In both samples: 1']);
    for (const text of [...chipTexts(root), ...Array.from(root.querySelectorAll('h2, h3')).map((h) => h.textContent ?? '')]) {
      expect(/\b(new|lost|gained)\b/i.test(text)).toBe(false);
    }
    const tables = root.querySelectorAll('table');
    expect(tables).toHaveLength(2);
    let pageRows = Array.from(tables[1].querySelectorAll('tbody tr'));
    expect(pageRows).toHaveLength(2);
    expect(pageRows[0].querySelector('th span[lang=""]')?.textContent).toBe('https://a.example.org/<b>in</b>');
    expect(root.querySelector('tbody b, tbody a')).toBeNull();
    // An entered row may carry the provider's lost flag: shown beside the state as a provider estimate, never deciding it.
    expect(pageRows[0].textContent).toContain('Provider flags (provider estimates) — new: unknown; lost: yes');
    expect(pageRows[0].textContent).toContain('(empty anchor)');
    expect(pageRows[1].textContent).toContain('From the earlier sample');
    expect(pageRows[1].textContent).toMatch(/Anchor:\s+unknown/);
    (root.querySelector('.blc-toggle input') as HTMLInputElement).click(); fixture.detectChanges();
    pageRows = Array.from(root.querySelectorAll('table')[1].querySelectorAll('tbody tr'));
    expect(pageRows).toHaveLength(3);
    expect(pageRows[2].textContent).toContain('Kept');
  });

  it('sends no base for the automatic option and treats no baseline as a worded state', async () => {
    const api = { projectBacklinkCompare: vi.fn(async (_o: number, _p: number, target: number) => ({ status: 200, body: body(null, target) })) };
    const { root, submit } = await render(api);
    await submit();
    expect(api.projectBacklinkCompare).toHaveBeenCalledWith(7, 9, 30, undefined);
    expect(root.textContent).toContain('No earlier eligible snapshot of this target was found');
    expect(chipTexts(root)).toContain('·No earlier eligible snapshot: 1');
    expect(root.querySelector('[role="alert"]')).toBeNull();
    // With nothing eligible there is no picker, only the explanation.
    TestBed.resetTestingModule();
    const empty = await render(api, { snapshots: [] });
    expect(empty.root.querySelector('form')).toBeNull();
    expect(empty.root.textContent).toContain('No snapshot on this page can be compared yet.');
  });

  it('rejects a foreign, mismatched or new/lost answer whole and words 404, 400 and failures as alerts', async () => {
    expect(readBacklinkCompare(body(20, 30), 9, 30, 20)).not.toBeNull();
    expect(readBacklinkCompare(body(20, 30), 9, 30, undefined)).not.toBeNull();
    expect(readBacklinkCompare(body(null, 30), 9, 30, undefined)).not.toBeNull();
    expect(readBacklinkCompare(body(null, 30), 9, 30, 20)).toBeNull();
    expect(readBacklinkCompare(body(31, 30), 9, 30, undefined)).toBeNull();
    expect(readBacklinkCompare(body(20, 30, { project_id: 8 }), 9, 30, 20)).toBeNull();
    expect(readBacklinkCompare(body(20, 30, { method: 'other' }), 9, 30, 20)).toBeNull();
    expect(readBacklinkCompare(body(20, 30, { absence_meaning: 'absence_means_lost' }), 9, 30, 20)).toBeNull();
    expect(readBacklinkCompare(body(20, 31), 9, 30, 20)).toBeNull();
    expect(readBacklinkCompare(body(21, 30), 9, 30, 20)).toBeNull();
    expect(readBacklinkCompare(body(20, 30, { base: side(20, { hostname: 'rival.example' }) }), 9, 30, 20)).toBeNull();
    const lost = body(20, 30);
    (lost['referring_hosts'] as { rows: unknown[] }).rows = [{ key: 'x.example', state: 'lost', previous: { retained_rows: 1 }, current: null }];
    expect(readBacklinkCompare(lost, 9, 30, 20)).toBeNull();
    const mismatched = body(20, 30);
    (mismatched['referring_pages'] as { rows: unknown[] }).rows = [{ key: 'https://x.example/', state: 'entered', previous: attrs(), current: attrs() }];
    expect(readBacklinkCompare(mismatched, 9, 30, 20)).toBeNull();

    const api = { projectBacklinkCompare: vi.fn(async (): Promise<{ status: number; body: Record<string, unknown> }> =>
      ({ status: 404, body: { detail: 'Backlink snapshot not found.' } })) };
    const { root, submit } = await render(api);
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.notFound);
    expect(root.querySelector('table')).toBeNull();
    api.projectBacklinkCompare.mockImplementation(async () => ({ status: 400, body: {} }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.badRequest);
    api.projectBacklinkCompare.mockImplementation(async () => ({ status: 200, body: body(20, 30, { project_id: 8 }) }));
    await submit();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(MESSAGES.failed);
  });

  it('has Turkish for every label, rule and message, and renders Turkish', async () => {
    const texts = [...Object.values(STATE_LABELS), ...RULES, ...Object.values(MESSAGES), 'Not comparable'];
    expect(texts.filter((text) => !Object.hasOwn(backlinkCompareTurkish, text))).toEqual([]);
    for (const state of SERVED) expect(Object.hasOwn(STATE_LABELS, state)).toBe(true);
    const api = { projectBacklinkCompare: vi.fn(async (_o: number, _p: number, target: number, base?: number) =>
      ({ status: 200, body: body(base ?? 20, target) })) };
    const { root, submit, component, fixture } = await render(api, { language: 'tr' });
    const seen = new Set<string>(), original = component.t.bind(component);
    vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
    await submit();
    (root.querySelector('.blc-toggle input') as HTMLInputElement).click(); fixture.detectChanges();
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.textContent).toContain('Saklanan örneklemden çıktı');
    expect([...seen].filter((text) => !Object.hasOwn(backlinkCompareTurkish, text))).toEqual([]);
    expect(seen.size).toBeGreaterThan(20);
  });

  it('C06.2d2 words the project-scope block in EN and TR and never calls a scope-emptied sample empty', async () => {
    const block = (overrides: Record<string, unknown> = {}) => ({ method: 'project-scope-source-filter-v1', state: 'valid', mode: 'path',
      path: '/blog', protocol: 'https', applied: true, rows_outside_scope: 4, applies_to: ['rows', 'referring_hosts', 'anchors'],
      property_wide: ['provider_reported_total', 'provider_rows_returned', 'excluded_records', 'has_more'], rule: 'Path scope.', ...overrides });
    const none = { counts: { entered: 0, left: 0, unchanged: 0 }, rows: [] };
    const emptied = { referring_pages: none, referring_hosts: none };
    async function shown(language: 'en' | 'tr', overrides: Record<string, unknown>) {
      TestBed.resetTestingModule();
      const api = { projectBacklinkCompare: vi.fn(async (_o: number, _p: number, target: number, base?: number) =>
        ({ status: 200, body: body(base ?? 20, target, overrides) })) };
      const { root, submit, component } = await render(api, { language });
      const seen = new Set<string>(), original = component.t.bind(component);
      vi.spyOn(component, 't').mockImplementation((text: string) => { seen.add(text); return original(text); });
      await submit();
      return { text: root.textContent ?? '', untranslated: language === 'tr' ? [...seen].filter((text) => !Object.hasOwn(backlinkCompareTurkish, text)) : [] };
    }

    // Applied with rows left: the note counts stored sample rows (never links or pages) and the provider totals read "whole property".
    let result = await shown('en', { scope: block() });
    expect(result.text).toContain(`Filtered to the project scope: 4 ${BACKLINK_LEFT_OUT}`);
    expect(result.text).toContain(BACKLINK_WHOLE_PROPERTY);
    expect(result.text).not.toContain('Neither sample holds a row.');
    result = await shown('tr', { scope: block() });
    expect(result.text).toContain('Proje kapsamına göre süzüldü: 4 kayıtlı örneklem satırı dışarıda bırakıldı');
    expect(result.text).toContain('Tüm mülk: sağlayıcının bildirdiği toplamlar');
    expect(result.untranslated).toEqual([]);

    // The scope, not the sample, emptied both tables: never "Neither sample holds a row."
    result = await shown('en', { ...emptied, scope: block({ rows_outside_scope: 6 }) });
    expect(result.text).toContain(BACKLINK_SCOPE_EMPTY);
    expect(result.text).not.toContain('Neither sample holds a row.');
    result = await shown('tr', { ...emptied, scope: block({ rows_outside_scope: 6 }) });
    expect(result.text).toContain('Kayıtlı örneklem satırlarının tümü proje kapsamının dışında kalıyor');
    expect(result.untranslated).toEqual([]);

    // An invalid stored scope withholds the rows and says so.
    const withheld = block({ state: 'invalid_scope_rows_withheld', mode: null, path: null, protocol: null, rows_outside_scope: 5 });
    result = await shown('en', { ...emptied, scope: withheld });
    expect(result.text).toContain('The stored project scope is invalid, so these page rows are withheld');
    expect(result.text).toContain('No rows are shown while the project scope is invalid.');
    expect(result.text).not.toContain('Neither sample holds a row.');
    result = await shown('tr', { ...emptied, scope: withheld });
    expect(result.text).toContain('Proje kapsamı geçersiz olduğu sürece satır gösterilmez.');
    expect(result.untranslated).toEqual([]);

    // Nothing was left out of a sample that really was empty: the reader's own line stays.
    result = await shown('en', { ...emptied, scope: block({ rows_outside_scope: 0 }) });
    expect(result.text).toContain('Neither sample holds a row.');
    expect(result.text).not.toContain(BACKLINK_SCOPE_EMPTY);

    // No block (default scope, competitor sample) and a malformed block read as absent: no scope note at all.
    for (const scope of [undefined, { state: 'bogus' }, block({ mode: 'domain', applied: false, rows_outside_scope: 0 })]) {
      result = await shown('en', scope === undefined ? {} : { scope });
      expect(result.text).not.toContain('project scope');
      expect(result.text).not.toContain('Whole property');
    }
  });
});
