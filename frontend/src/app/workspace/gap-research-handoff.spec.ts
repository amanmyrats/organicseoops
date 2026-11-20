import { GAP_RESEARCH_VERSION, handoffState, keywordResearchHandoff, linkResearchHandoff, readGapResearchHandoff, researchSourceUrl } from './gap-research-handoff';

const keyword = { version: GAP_RESEARCH_VERSION, origin: 'keyword_gap', topic: 'running shoes', language: 'en', sources: [] };
const link = { version: GAP_RESEARCH_VERSION, origin: 'link_gap', topic: null, language: null, sources: ['https://blog.example/a'] };
const read = (value: unknown) => readGapResearchHandoff({ gapResearchHandoff: value });

describe('Competitor gaps to research hand-off', () => {
  it('accepts only https pages with no credentials, query, fragment, odd port or control characters', () => {
    expect(researchSourceUrl('https://blog.example/a')).toBe('https://blog.example/a');
    expect(researchSourceUrl('https://blog.example:443/a')).toBe('https://blog.example:443/a');
    for (const bad of ['http://blog.example/a', 'https://blog.example/a?x=1', 'https://blog.example/a#f', 'https://u:p@blog.example/a',
      'https://blog.example:8443/a', 'https://blog.example/a\nb', ' https://blog.example/a', 'ftp://blog.example/a', 'not a url', '',
      `https://blog.example/${'a'.repeat(1030)}`, 'https://blog.example\\a', null, 4]) expect(researchSourceUrl(bad)).toBeNull();
  });

  it('builds a keyword draft from the keyword only and a link draft from its usable linking pages only', () => {
    expect(keywordResearchHandoff({ keyword: '  running shoes ', language_code: 'en' })).toEqual(keyword);
    expect(keywordResearchHandoff({ keyword: '   ', language_code: 'en' })).toBeNull();
    expect(keywordResearchHandoff({ keyword: 'x'.repeat(241), language_code: 'en' })).toBeNull();
    const pages = (...items: string[]) => ({ pages: items });
    expect(linkResearchHandoff({ competitors: [pages('https://blog.example/a', 'https://blog.example/q?x=1'), pages('https://blog.example/a', 'https://wiki.example/b')] }))
      .toEqual({ ...link, sources: ['https://blog.example/a', 'https://wiki.example/b'] });
    expect(linkResearchHandoff({ competitors: [pages('https://blog.example/q?x=1'), pages()] })).toBeNull();
    const many = Array.from({ length: 8 }, (_, index) => `https://blog.example/${index}`);
    expect(linkResearchHandoff({ competitors: [pages(...many)] })!.sources).toEqual(many.slice(0, 5));
  });

  it('reads router state strictly and ignores anything else', () => {
    expect(readGapResearchHandoff(handoffState(keyword as never))).toEqual(keyword);
    expect(read(link)).toEqual(link);
    expect(readGapResearchHandoff(null)).toBeNull(); expect(readGapResearchHandoff({})).toBeNull();
    expect(read([])).toBeNull(); expect(read('x')).toBeNull();
    for (const bad of [
      { ...keyword, extra: 1 }, { ...keyword, version: 'other' }, { ...keyword, origin: 'other' }, { ...keyword, topic: null },
      { ...keyword, topic: 'x'.repeat(241) }, { ...keyword, sources: ['https://blog.example/a'] }, { ...keyword, language: 5 },
      { ...link, topic: 'also a topic' }, { ...link, sources: [] }, { ...link, sources: ['http://blog.example/a'] },
      { ...link, sources: ['https://blog.example/a', 'https://blog.example/a'] },
      { ...link, sources: Array.from({ length: 6 }, (_, index) => `https://blog.example/${index}`) },
    ]) expect(read(bad)).toBeNull();
  });
});
