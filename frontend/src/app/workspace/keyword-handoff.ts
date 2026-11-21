import type { ParamMap } from '@angular/router';

/**
 * C13.3c: hand-offs from the keyword clusters page. The cluster page only builds links; the target page reads the query
 * string as untrusted text, cleans it here and prefills a form the person still has to submit.
 */
export const HANDOFF_MAX_KEYWORDS = 20;
export const BRIEF_MAX_KEYWORDS = 10;
const TRACK_KEYWORD_LENGTH = 200;
const BRIEF_LINE_LENGTH = 160;
const ANGLE_LENGTH = 500;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;
const DEVICES = ['desktop', 'mobile'];

export type TrackSuggestion = { keywords: string[]; location_code: number; language_code: string; device: string };
export type BriefSuggestion = { hub: string; keywords: string[] };

/** One keyword as a single trimmed line, or '' when it is empty or longer than `max`. */
export function cleanKeyword(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > 0 && text.length <= max ? text : '';
}

/** Distinct (case-insensitive) clean keywords in order, at most `limit`. */
export function cleanKeywords(values: readonly string[], max: number, limit: number): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const value of values) {
    const keyword = cleanKeyword(value, max), key = keyword.toLowerCase();
    if (!keyword || seen.has(key)) continue;
    seen.add(key); out.push(keyword);
    if (out.length >= limit) break;
  }
  return out;
}

/** Query parameters of the "track these keywords" link: the cluster's keywords (hub first) and its market. */
export function trackQuery(keywords: readonly string[], market: { location_code: number; language_code: string; device: string }) {
  return { keyword: cleanKeywords(keywords, TRACK_KEYWORD_LENGTH, HANDOFF_MAX_KEYWORDS), location_code: market.location_code,
    language_code: market.language_code, device: market.device };
}

/** Query parameters of the "draft a brief" link: the hub keyword and the other members. */
export function briefQuery(hub: string, members: readonly string[]) {
  const [head] = cleanKeywords([hub], BRIEF_LINE_LENGTH, 1);
  const others = cleanKeywords(members, BRIEF_LINE_LENGTH, BRIEF_MAX_KEYWORDS + 1).filter((item) => item.toLowerCase() !== head?.toLowerCase());
  return { hub: head ?? '', keyword: others.slice(0, BRIEF_MAX_KEYWORDS) };
}

/** The rank-tracking suggestion in the query string, or null unless it names a market and at least one keyword. */
export function readTrackSuggestion(params: ParamMap): TrackSuggestion | null {
  const location = params.get('location_code') ?? '', language = params.get('language_code') ?? '', device = params.get('device') ?? '';
  const keywords = cleanKeywords(params.getAll('keyword'), TRACK_KEYWORD_LENGTH, HANDOFF_MAX_KEYWORDS).filter((item) => !item.includes(':'));
  if (!/^[1-9]\d{0,8}$/.test(location) || !LANGUAGE.test(language) || !DEVICES.includes(device) || !keywords.length) return null;
  return { keywords, location_code: Number(location), language_code: language, device };
}

/** The brief starting point in the query string, or null without a hub keyword. */
export function readBriefSuggestion(params: ParamMap): BriefSuggestion | null {
  const [hub] = cleanKeywords([params.get('hub') ?? ''], BRIEF_LINE_LENGTH, 1);
  if (!hub) return null;
  const keywords = cleanKeywords(params.getAll('keyword'), BRIEF_LINE_LENGTH, BRIEF_MAX_KEYWORDS + 1)
    .filter((item) => item.toLowerCase() !== hub.toLowerCase()).slice(0, BRIEF_MAX_KEYWORDS);
  return { hub, keywords };
}

/** The editable starting angle: the target keywords only, shortened to the brief's 500 characters. */
export function briefAngle(suggestion: BriefSuggestion, language: 'en' | 'tr'): string {
  const tr = language === 'tr';
  const text = suggestion.keywords.length
    ? (tr ? `“${suggestion.hub}” anahtar kelime grubunu ve ilgili aramalarını ele alın: ${suggestion.keywords.join(', ')}.`
      : `Cover the keyword group “${suggestion.hub}” with its related searches: ${suggestion.keywords.join(', ')}.`)
    : (tr ? `“${suggestion.hub}” aramasını ele alın.` : `Cover the search “${suggestion.hub}”.`);
  return Array.from(text).slice(0, ANGLE_LENGTH).join('');
}
