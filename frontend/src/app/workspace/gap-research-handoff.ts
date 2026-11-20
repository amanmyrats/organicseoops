/**
 * C07.3c: a keyword or a link-gap host is "sent" to the existing research screen as a prefilled draft. Nothing is written and
 * nothing is fetched by the gaps screen. Research is the only launch path that Briefs and Authority Prospects chain from, so the
 * person reviews the topic, the sources and the model budget there. The seed travels in router navigation state (never in the
 * URL), and the research screen reads it with `readGapResearchHandoff`, so a stale or foreign state is ignored.
 */
export const GAP_RESEARCH_STATE_KEY = 'gapResearchHandoff';
export const GAP_RESEARCH_VERSION = 'gap-research-handoff-v1';
export const MAX_HANDOFF_TOPIC = 240;
export const MAX_HANDOFF_SOURCES = 5;
const MAX_URL = 1024;

export type GapResearchHandoff = { version: typeof GAP_RESEARCH_VERSION; origin: 'keyword_gap' | 'link_gap';
  topic: string | null; language: string | null; sources: string[] };

const hasControl = (value: string) => Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** An https page with no credentials, query, fragment or odd port; the server still checks the approved origins and normalizes. */
export function researchSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > MAX_URL || value.trim() !== value || value.includes('\\')
    || hasControl(value) || value.includes('?') || value.includes('#')) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443') || !parsed.hostname) return null;
    return value;
  } catch { return null; }
}

function topicText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const topic = value.trim();
  return topic && Array.from(topic).length <= MAX_HANDOFF_TOPIC && !hasControl(topic) ? topic : null;
}

function uniqueSources(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const url = researchSourceUrl(value);
    if (url && !out.includes(url) && out.length < MAX_HANDOFF_SOURCES) out.push(url);
  }
  return out;
}

/** A tracked keyword the person can research; the provider language code is only a hint the research screen matches exactly. */
export function keywordResearchHandoff(row: { keyword: string; language_code: string }): GapResearchHandoff | null {
  const topic = topicText(row.keyword);
  return topic ? { version: GAP_RESEARCH_VERSION, origin: 'keyword_gap', topic, language: row.language_code || null, sources: [] } : null;
}

/** A referring site's sampled linking pages (third-party text, never trusted) offered as the research source list. */
export function linkResearchHandoff(row: { competitors: readonly { pages: readonly string[] }[] }): GapResearchHandoff | null {
  const sources = uniqueSources(row.competitors.flatMap((item) => item.pages));
  return sources.length ? { version: GAP_RESEARCH_VERSION, origin: 'link_gap', topic: null, language: null, sources } : null;
}

/** Strict reader for the router state the research screen receives; anything else is ignored. */
export function readGapResearchHandoff(state: unknown): GapResearchHandoff | null {
  const value = state && typeof state === 'object' ? (state as Record<string, unknown>)[GAP_RESEARCH_STATE_KEY] : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const keys = Object.keys(item).sort().join(',');
  if (keys !== 'language,origin,sources,topic,version' || item['version'] !== GAP_RESEARCH_VERSION
    || (item['origin'] !== 'keyword_gap' && item['origin'] !== 'link_gap')
    || !Array.isArray(item['sources']) || item['sources'].length > MAX_HANDOFF_SOURCES
    || !(item['language'] === null || (typeof item['language'] === 'string' && item['language'].length <= 35))) return null;
  const topic = item['topic'] === null ? null : topicText(item['topic']);
  const sources = uniqueSources(item['sources']);
  if ((item['topic'] !== null && topic === null) || sources.length !== item['sources'].length) return null;
  if (item['origin'] === 'keyword_gap' ? topic === null || sources.length : topic !== null || !sources.length) return null;
  return { version: GAP_RESEARCH_VERSION, origin: item['origin'], topic, language: item['language'] as string | null, sources };
}

/** `[state]` object for a `routerLink`. */
export const handoffState = (handoff: GapResearchHandoff) => ({ [GAP_RESEARCH_STATE_KEY]: handoff });

export const HANDOFF_TEXT = {
  keyword: 'Research this keyword',
  link: 'Research these linking pages',
  note: 'Prefilled from the competitor gaps screen. Prefilling starts nothing: check the topic and sources before you reserve work. Sources must be HTTPS pages on origins this project already approves for research; this screen never adds origins.',
} as const;

export const handoffTurkish: Readonly<Record<string, string>> = {
  [HANDOFF_TEXT.keyword]: 'Bu anahtar kelimeyi araştır',
  [HANDOFF_TEXT.link]: 'Bu bağlantı veren sayfaları araştır',
  [HANDOFF_TEXT.note]: 'Rakip boşlukları ekranından önceden dolduruldu. Önceden doldurma hiçbir şey başlatmaz: iş ayırmadan önce konuyu ve kaynakları kontrol edin. Kaynaklar, bu projenin araştırma için zaten onayladığı kaynaklardaki HTTPS sayfaları olmalıdır; bu ekran hiçbir zaman yeni kaynak eklemez.',
  'Research is where a person reviews sources, model and budget; a brief or an authority prospect can only start from a finished research job. No outreach is sent from here.':
    'Araştırma, bir kişinin kaynakları, modeli ve bütçeyi incelediği yerdir; içerik özeti veya otorite adayı yalnızca tamamlanmış bir araştırma işinden başlayabilir. Buradan hiçbir iletişim gönderilmez.',
};
