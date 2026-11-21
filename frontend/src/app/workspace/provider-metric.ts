import { Component, computed, input } from '@angular/core';

/**
 * C19.1a: DataForSEO's own metrics under their own names. Never our score: each entry names the provider metric, its
 * scale and the provider's definition page, so a number is read as "DataForSEO's estimate", not as a universal rating.
 * The definition URLs come from DataForSEO's documentation pages (read 2026-11-21); they are fixed constants here, so
 * a link never takes a value from a response.
 */
export const PROVIDER_METRICS = {
  keyword_difficulty: {
    definition: 'https://dataforseo.com/help-center/what-is-keyword-difficulty-and-how-is-it-calculated',
    en: { name: 'DataForSEO keyword difficulty', scale: '0–100, logarithmic', link: 'How DataForSEO defines keyword difficulty (opens a new tab)' },
    tr: { name: 'DataForSEO anahtar kelime zorluğu', scale: '0–100, logaritmik', link: 'DataForSEO anahtar kelime zorluğunu nasıl tanımlıyor (yeni sekmede açılır)' },
  },
  domain_rank: {
    definition: 'https://dataforseo.com/help-center/what_is_rank_in_backlinks_api',
    en: { name: 'DataForSEO domain rank', scale: 'on the scale chosen for the request, 0 means no backlinks detected', link: 'How DataForSEO defines rank (opens a new tab)' },
    tr: { name: 'DataForSEO alan adı sırası', scale: 'istek için seçilen ölçekte, 0 geri bağlantı bulunmadığı anlamına gelir', link: 'DataForSEO sırayı nasıl tanımlıyor (yeni sekmede açılır)' },
  },
  spam_score: {
    definition: 'https://dataforseo.com/help-center/what-is-spam-score-and-how-is-it-calculated',
    en: { name: 'DataForSEO spam score', scale: '0–100', link: 'How DataForSEO defines spam score (opens a new tab)' },
    tr: { name: 'DataForSEO spam puanı', scale: '0–100', link: 'DataForSEO spam puanını nasıl tanımlıyor (yeni sekmede açılır)' },
  },
} as const;
export type ProviderMetricId = keyof typeof PROVIDER_METRICS;

const ESTIMATE = { en: 'Provider estimate', tr: 'Sağlayıcı tahmini' } as const;

export function providerMetricText(metric: ProviderMetricId, language: string) {
  const entry = PROVIDER_METRICS[metric];
  const text = language === 'tr' ? entry.tr : entry.en;
  return { name: text.name, scale: text.scale, link: text.link, estimate: language === 'tr' ? ESTIMATE.tr : ESTIMATE.en, definition: entry.definition };
}

/** Presentational: the host passes the metric id and the page language; the name, scale and definition link are fixed. */
@Component({
  selector: 'app-provider-metric',
  template: `<span class="pm" [attr.lang]="language() === 'tr' ? 'tr' : 'en'">
    <span class="badge is-info">{{ text().estimate }}</span>
    <span class="pm-name">{{ text().name }} · {{ text().scale }}</span>
    <a [href]="text().definition" target="_blank" rel="noopener noreferrer">{{ text().link }}</a></span>`,
  styles: `
    :host { display: block; }
    .pm { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; font-weight: 400; max-width: 100%; }
    .pm-name { overflow-wrap: anywhere; }
  `,
})
export class ProviderMetric {
  readonly metric = input.required<ProviderMetricId>();
  readonly language = input<string>('en');
  readonly text = computed(() => providerMetricText(this.metric(), this.language()));
}
