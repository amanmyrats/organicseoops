import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { CHECKS, ContentScoresPanel, METHOD, NOTE, STATE, contentScoresTurkish, coverageStateText, readContentScores, readabilityStateText } from './content-scores';

function body(scores: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { project_id: 9, revision: { id: 41, item_id: 3, revision: 2, state: 'draft', kind: 'blog', title: 'Draft', created_at: '2026-11-20T10:00:00+00:00', is_latest: true },
    brief_id: 5, research_job_id: 6, topic: 'garden irrigation', research_language: 'en-US', language: 'en', source_access: 'read',
    scores: { method: METHOD, language: 'en', interpretation: 'separate_heuristic_checks_on_saved_text_not_a_ranking_prediction',
      readability: { id: 'flesch-reading-ease', formula: 'attacker formula', state: 'scored', value: 62.4, band: 'standard', words: 120, sentences: 8, syllables: 170 },
      topic_coverage: { id: 'topic_coverage', state: 'scored', value: 66.7, covered: 2, compared: 3, sources: 2,
        terms: [{ term: 'irrigation', sources: 2, covered: true }, { term: 'garden', sources: 2, covered: true }, { term: 'drip', sources: 2, covered: false }] },
      title_meta: [{ id: 'title_length', status: 'pass', length: 42, guideline: '30-60 characters' }, { id: 'meta_present', status: 'fail' },
        { id: 'title_mentions_topic', status: 'pass', topic_words_found: ['garden'], topic_words: ['garden', 'irrigation'] }, { id: 'unknown_check', status: 'pass' }],
      images: { id: 'image_alt_text', status: 'review', images: 3, missing: 1, empty: 1, note: 'server note' },
      combined_score: null, ...scores },
    methodology: {}, storage: 'computed_on_read_not_stored', ...extra };
}

async function setup(response: Record<string, unknown> = body(), language: 'en' | 'tr' = 'en', status = 200) {
  const api = { contentScores: vi.fn(async () => ({ status, body: response })) };
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(ContentScoresPanel);
  fixture.componentRef.setInput('organizationId', 7); fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('revisionId', 41); fixture.componentRef.setInput('language', language);
  fixture.detectChanges(); await fixture.whenStable();
  await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); fixture.detectChanges();
  return { api, fixture, root: fixture.nativeElement as HTMLElement };
}
const tidy = (node: Element | null) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('ContentScoresPanel', () => {
  it('shows the four results separately with fixed labels, no total and no server free text', async () => {
    const { api, root } = await setup();
    expect(api.contentScores).toHaveBeenCalledWith(7, 9, 41);
    const cards = [...root.querySelectorAll('.cs-card')].map(tidy);
    expect(cards.length).toBe(4);
    expect(cards[0]).toContain('62.4 / 100'); expect(cards[0]).toContain('standard'); expect(cards[0]).toContain('Flesch Reading Ease');
    expect(cards[1]).toContain('66.7%'); expect(cards[1]).toContain('2 of 3');
    expect(tidy(root.querySelector('.cs-missing'))).toBe('○drip, not in the draft');
    expect(cards[2]).toContain(`${CHECKS['title_length']} · 42 characters (guideline 30–60)`);
    expect(cards[2]).toContain(`Missing: ${CHECKS['meta_present']}`);
    expect(cards[2]).not.toContain('unknown_check');
    expect(cards[3]).toContain('3 images · 1 without alt · 1 with an empty alt');
    expect(tidy(root)).toContain(NOTE);
    expect(tidy(root)).not.toMatch(/attacker|server note|NaN|undefined/);
    expect(root.querySelectorAll('.cs-value').length).toBe(2);
    expect(tidy(root.querySelector('details'))).toContain('206.835 − 1.015 × (words ÷ sentences) − 84.6 × (syllables ÷ words)');
    expect(tidy(root.querySelector('details'))).toContain(METHOD);
  });

  it('says why a result is not scored instead of showing 0, and notes a newer revision', async () => {
    const { root } = await setup(body({
      readability: { state: 'not_enough_text', value: null, band: null, words: 12, sentences: 1 },
      topic_coverage: { id: 'topic_coverage', language: 'en', state: 'source_access_requires_manager', value: null, terms: [] },
      images: { id: 'image_alt_text', status: 'not_applicable', images: 0, missing: 0, empty: 0 },
    }, { source_access: 'source_access_requires_manager', revision: { id: 41, revision: 2, is_latest: false } }));
    const cards = [...root.querySelectorAll('.cs-card')].map(tidy);
    expect(cards[0]).toContain(STATE.notEnoughText); expect(cards[1]).toContain(STATE.managerOnly);
    expect(cards[3]).toContain('No images in the saved text. That is not a failure.');
    expect(cards.slice(0, 2).join(' ')).not.toMatch(/\b0\b/);
    expect(tidy(root)).toContain('A newer revision of this content exists.');
  });

  it('reads every non-scored coverage state, including unsupported language without a term list', () => {
    for (const [state, text] of [['no_sources', STATE.noSources], ['not_enough_terms', STATE.notEnoughTerms],
      ['sources_changed_or_unavailable', STATE.sourcesChanged], ['unsupported_language', STATE.unsupported]] as const) {
      const coverage = state === 'unsupported_language' ? { id: 'topic_coverage', state, language: 'de' } : { id: 'topic_coverage', state, value: null, terms: [] };
      const data = readContentScores(body({ topic_coverage: coverage, readability: { state: 'unsupported_language', language: 'de' } }), 9, 41);
      expect(data?.topic_coverage.state).toBe(state);
      expect(coverageStateText(state)).toBe(text);
    }
    expect(readabilityStateText('unsupported_language')).toBe(STATE.unsupported);
    expect(coverageStateText('something_new')).toBe(STATE.unknown);
  });

  it('rejects another project or revision, another method, a total and malformed values', () => {
    expect(readContentScores(body(), 9, 41)).not.toBeNull();
    expect(readContentScores(body(), 10, 41)).toBeNull();
    expect(readContentScores(body(), 9, 42)).toBeNull();
    expect(readContentScores(body({ method: 'other' }), 9, 41)).toBeNull();
    expect(readContentScores(body({ combined_score: 70 }), 9, 41)).toBeNull();
    expect(readContentScores(body({ readability: { state: 'scored', value: 140, band: 'easy', words: 1, sentences: 1, syllables: 1 } }), 9, 41)).toBeNull();
    expect(readContentScores(body({ topic_coverage: { state: 'scored', value: 50, covered: 1, compared: 2, terms: [{ term: 'a', covered: true }] } }), 9, 41)).toBeNull();
  });

  it('shows Turkish text with Turkish number formatting, and a clear error when unavailable', async () => {
    const tr = await setup(body({ language: 'tr' }, { language: 'tr' }), 'tr');
    const text = tidy(tr.root);
    expect(text).toContain('62,4 / 100'); expect(text).toContain(contentScoresTurkish[NOTE]);
    expect(text).toContain('Ateşman okunabilirliği'); expect(text).toContain('Konu kapsamı');
    expect(tr.root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    TestBed.resetTestingModule();
    const denied = await setup({ message: 'Content unavailable.' }, 'en', 404);
    expect(tidy(denied.root.querySelector('[role=alert]'))).toBe('Writing checks are unavailable for this revision right now.');
    expect(denied.root.querySelectorAll('.cs-card').length).toBe(0);
  });
});
