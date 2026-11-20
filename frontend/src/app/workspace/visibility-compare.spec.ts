import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { EXCLUSIONS, LIMITATIONS, MESSAGES, REASONS, RULES, STATE_LABELS, VisibilityCompare, readVisibilityCompare,
  visibilityCompareTurkish } from './visibility-compare';

const side = (id: number, mentioned: boolean | null, exclusion = '') => ({ sample_id: id, status: exclusion ? 'failed' : 'succeeded',
  created_at: '2026-11-10T09:00:00+00:00', collected_at: exclusion ? null : '2026-11-10T09:01:00+00:00', returned_model: 'fixture-model',
  review_revision: exclusion ? null : 1, mentioned, exclusion });
const row = (key: string, state: string, reason: string, previous: unknown, current: unknown, changes: string[] | null = previous ? [] : null,
  deciding: string[] | null = previous ? [] : null) => ({ set_id: '6f1c2a40-0000-4000-8000-000000000001', prompt_key: key,
  prompt_group: 'neutral', provider_id: 3, requested_model: 'fixture-model', state, reason, previous, current,
  context_changes: changes, deciding_changes: deciding, citation: { state: 'unavailable', reason: 'no_citation_capable_samples' } });

function body(overrides: Record<string, unknown> = {}, rows?: unknown[]): Record<string, unknown> {
  const list = rows ?? [
    row('<b>branded</b>', 'improved', '', side(11, false), side(21, true), ['set_revision'], []),
    row('neutral-service', 'declined', '', side(12, true), side(22, false)),
    row('same-service', 'unchanged', '', side(13, false), side(23, false)),
    row('ineligible', 'not_comparable', 'sample_not_eligible', side(14, null, 'unevaluated'), side(24, true), ['returned_model'], ['returned_model']),
    row('changed', 'not_comparable', 'context_changed', side(15, true), side(25, true), ['returned_model', 'set_revision'], ['returned_model']),
    row('first-only', 'no_baseline', 'no_earlier_sample', null, side(26, null, 'failed_partial_cancelled_unknown_or_not_collected')),
  ];
  const counts = Object.fromEntries(['new', 'lost', 'entered', 'left', 'improved', 'declined', 'unchanged', 'not_comparable', 'no_baseline']
    .map((state) => [state, list.filter((item) => (item as { state: string }).state === state).length]));
  return { method: 'visibility-sample-compare-v1', diff_method: 'snapshot-diff-v1', project_id: 9, metric: 'project_mentioned',
    higher_is_better: true, scope: { scanned_samples: 11, scan_limit: 200, has_more: false, samples: 'finished_samples_only_newest_first' },
    rows: list, counts, citation_measurement: 'unavailable', rules: [], limitations: LIMITATIONS, ...overrides };
}

async function render(api: { visibilityCompare: ReturnType<typeof vi.fn> }, language: 'en' | 'tr' = 'en') {
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(VisibilityCompare);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.detectChanges();
  await fixture.whenStable(); fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement, component: fixture.componentInstance };
}

describe('VisibilityCompare', () => {
  it('words mention changes per prompt and engine, never as improved visibility, with ineligible sides not measured', async () => {
    const api = { visibilityCompare: vi.fn(async () => ({ status: 200, body: body() })) };
    const { root, fixture } = await render(api);
    expect(api.visibilityCompare).toHaveBeenCalledExactlyOnceWith(7, 9);
    const counts = Array.from(root.querySelectorAll('.vc-counts li')).map((item) => item.textContent?.trim());
    expect(counts).toEqual(['▲Mentioned in this sample, not in the previous one: 1', '▼Mentioned in the previous sample, not in this one: 1',
      '=Same in both samples: 1', '·Not comparable: 2', '·No earlier sample: 1']);
    const rows = Array.from(root.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(6);
    const cells = (index: number) => Array.from(rows[index].querySelectorAll('th, td')).map((cell) => cell.textContent?.replace(/\s+/g, ' ').trim());
    // The prompt key is untrusted text, never markup.
    expect(rows[0].querySelector('th b')).toBeNull();
    expect(cells(0)[0]).toContain('<b>branded</b>');
    expect(cells(0)[2]).toContain('Not mentioned'); expect(cells(0)[3]).toContain('Mentioned');
    const changeLines = (index: number) => Array.from(rows[index].querySelectorAll('td:last-child > span'))
      .map((item) => item.textContent?.replace(/\s+/g, ' ').trim());
    expect(changeLines(0)).toEqual(['Listed only: set revision']);
    expect(cells(3)[1]).toContain(REASONS['sample_not_eligible']);
    expect(cells(3)[2]).toContain(EXCLUSIONS['unevaluated']);
    expect(cells(4)[1]).toContain(REASONS['context_changed'] + ' returned model');
    expect(changeLines(4)).toEqual(['Deciding: returned model', 'Listed only: set revision']);
    expect(cells(5)[2]).toBe('—'); expect(cells(5)[4]).toBe('—');
    expect(cells(5)[3]).toContain(EXCLUSIONS['failed_partial_cancelled_unknown_or_not_collected']);
    expect(rows[1].querySelector('a[href="/app/visibility-samples/7/9/12"]')).not.toBeNull();
    expect(root.textContent).toContain('Citations: not measured on these text-only samples.');
    expect(root.textContent).toContain(LIMITATIONS);
    expect(root.textContent).not.toMatch(/improved visibility|visibility improved|share of voice increased/i);
    expect(root.querySelector('form')).toBeNull();
    // A language switch re-words the same answer without a new request.
    fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(api.visibilityCompare).toHaveBeenCalledTimes(1);
    expect(root.querySelector('h2')?.textContent).toBe('Önceki örneğe göre anılma değişimleri');
    expect(root.textContent).toContain('Bu örnekte anıldı, öncekinde anılmadı: 1');
  });

  it('shows the scan limit, an empty state, and worded alerts for denied or failed answers', async () => {
    const api = { visibilityCompare: vi.fn(async () => ({ status: 200, body: body({ scope: { scanned_samples: 200, scan_limit: 200, has_more: true } },
      [row('old', 'no_baseline', 'baseline_not_loaded', null, side(30, true))]) })) };
    const { root, component } = await render(api);
    expect(root.textContent?.replace(/\s+/g, ' ')).toContain('Finished samples scanned: 200 — only the newest are scanned, so older samples are not compared.');
    expect(root.textContent).toContain(REASONS['baseline_not_loaded']);
    api.visibilityCompare.mockResolvedValueOnce({ status: 200, body: body({}, []) });
    await component.load(7, 9); TestBed.tick();
    expect(root.querySelector('.empty-state')?.textContent).toContain('No finished AI answer sample yet');
    expect(root.querySelector('[role=alert]')).toBeNull();
    for (const [status, message] of [[403, MESSAGES.forbidden], [404, MESSAGES.forbidden], [500, MESSAGES.failed]] as const) {
      api.visibilityCompare.mockResolvedValueOnce({ status, body: {} });
      await component.load(7, 9); TestBed.tick();
      expect(component.result()).toBeNull();
      expect(root.querySelector('[role=alert]')?.textContent).toBe(message);
    }
    api.visibilityCompare.mockRejectedValueOnce(new Error('network'));
    await component.load(7, 9); TestBed.tick();
    expect(root.querySelector('[role=alert]')?.textContent).toBe(MESSAGES.failed);
    expect(component.loading()).toBe(false);
  });

  it('drops a late answer for a previous project', async () => {
    let resolve!: (value: unknown) => void;
    const api = { visibilityCompare: vi.fn(() => new Promise((done) => resolve = done)) };
    const { fixture, component } = await render(api);
    const late = resolve;
    fixture.componentRef.setInput('projectId', 10); fixture.detectChanges();
    late({ status: 200, body: body() }); await Promise.resolve(); await Promise.resolve();
    expect(component.result()).toBeNull();
    resolve({ status: 200, body: body({ project_id: 10 }) }); await fixture.whenStable();
    expect(component.result()?.project_id).toBe(10);
    expect(api.visibilityCompare.mock.calls).toEqual([[7, 9], [7, 10]]);
  });

  it('rejects the whole answer for another project, method or inconsistent rows', () => {
    expect(readVisibilityCompare(body(), 9)).not.toBeNull();
    const bad: Record<string, unknown>[] = [
      body({ project_id: 10 }), body({ method: 'visibility-history-v1' }), body({ citation_measurement: 'measured' }),
      body({ counts: { improved: 0 } }),
      body({}, [row('x', 'new', '', side(1, false), side(2, true))]),
      body({}, [row('x', 'improved', '', side(1, true), side(2, true))]),
      body({}, [row('x', 'declined', '', side(1, false), side(2, true))]),
      body({}, [row('x', 'improved', '', side(1, false), side(2, true), ['returned_model'], ['returned_model'])]),
      body({}, [row('x', 'unchanged', '', side(1, null, 'unevaluated'), side(2, false))]),
      body({}, [row('x', 'not_comparable', 'context_changed', side(1, true), side(2, true))]),
      body({}, [row('x', 'not_comparable', 'sample_not_eligible', side(1, true), side(2, true))]),
      body({}, [row('x', 'no_baseline', 'baseline_not_loaded', null, side(2, true))]),
      body({}, [row('x', 'no_baseline', 'no_earlier_sample', side(1, true), side(2, true))]),
      body({}, [row('x', 'unchanged', '', side(1, false), { ...side(2, false), mentioned: null })]),
      body({}, [row('x', 'unchanged', '', side(1, false), side(2, false), [], ['returned_model'])]),
      body({}, [{ ...row('x', 'unchanged', '', side(1, false), side(2, false)), citation: { state: 'measured' } }]),
    ];
    for (const item of bad) expect(readVisibilityCompare(item, 9)).toBeNull();
  });

  it('has Turkish for every label, reason, exclusion, rule and message', () => {
    for (const text of [...Object.values(STATE_LABELS), ...Object.values(REASONS), ...Object.values(EXCLUSIONS), ...RULES, LIMITATIONS,
      ...Object.values(MESSAGES)]) {
      expect(visibilityCompareTurkish[text], text).toBeTruthy();
    }
  });
});
