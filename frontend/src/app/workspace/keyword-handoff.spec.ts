import { convertToParamMap } from '@angular/router';
import { HANDOFF_MAX_KEYWORDS, briefAngle, briefQuery, cleanKeywords, readBriefSuggestion, readTrackSuggestion, trackQuery } from './keyword-handoff';

const market = { location_code: 2840, language_code: 'en', device: 'desktop' };

describe('keyword cluster hand-off helpers', () => {
  it('cleans keywords: one line, distinct ignoring case, bounded in length and count', () => {
    expect(cleanKeywords(['  a   b ', 'A B', '', '   ', 'c'.repeat(201), 'ok'], 200, 5)).toEqual(['a b', 'ok']);
    expect(cleanKeywords(['a', 'b', 'c'], 200, 2)).toEqual(['a', 'b']);
  });

  it('puts the cluster keywords and market in the tracking link, hub first, within the cap', () => {
    const many = Array.from({ length: 30 }, (_, index) => `keyword ${index}`);
    const query = trackQuery(['hub', ...many], market);
    expect(query.keyword).toHaveLength(HANDOFF_MAX_KEYWORDS);
    expect(query.keyword[0]).toBe('hub');
    expect(query).toMatchObject(market);
  });

  it('keeps the hub out of the brief keyword list and caps it at ten', () => {
    const many = Array.from({ length: 15 }, (_, index) => `keyword ${index}`);
    const query = briefQuery('Hub', ['hub', ...many]);
    expect(query.hub).toBe('Hub');
    expect(query.keyword).toHaveLength(10);
    expect(query.keyword).not.toContain('hub');
    expect(briefQuery('x'.repeat(161), ['a'])).toEqual({ hub: '', keyword: ['a'] });
  });

  it('reads only a complete tracking suggestion from the query string', () => {
    const base = { location_code: '2840', language_code: 'pt-BR', device: 'mobile' };
    expect(readTrackSuggestion(convertToParamMap({ ...base, keyword: ['a', 'b:c', 'A'] }))).toEqual({ keywords: ['a'], location_code: 2840, language_code: 'pt-BR', device: 'mobile' });
    for (const bad of [{ ...base, keyword: [] as string[] }, { ...base, location_code: '-1', keyword: ['a'] }, { ...base, location_code: '1e3', keyword: ['a'] },
      { ...base, language_code: 'en_US', keyword: ['a'] }, { ...base, device: 'tv', keyword: ['a'] }]) {
      expect(readTrackSuggestion(convertToParamMap(bad)), JSON.stringify(bad)).toBeNull();
    }
  });

  it('reads the brief suggestion and builds a bounded angle', () => {
    expect(readBriefSuggestion(convertToParamMap({}))).toBeNull();
    const suggestion = readBriefSuggestion(convertToParamMap({ hub: 'Hub', keyword: ['hub', 'one', 'ONE', 'two'] }));
    expect(suggestion).toEqual({ hub: 'Hub', keywords: ['one', 'two'] });
    expect(briefAngle(suggestion!, 'en')).toBe('Cover the keyword group “Hub” with its related searches: one, two.');
    expect(briefAngle({ hub: 'Hub', keywords: [] }, 'tr')).toBe('“Hub” aramasını ele alın.');
    expect(Array.from(briefAngle({ hub: 'h'.repeat(160), keywords: Array(10).fill('k'.repeat(160)) }, 'en')).length).toBe(500);
  });
});
