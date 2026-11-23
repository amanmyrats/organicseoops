import { reviewedText } from '../translation-review';
import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import type { MetricRow, SerpFacts } from './rank-tracking-metrics';

/** EN labels only for the SERP item codes seen in the repository's fixtures; any other code is shown as served. */
export const SERP_FEATURES: Record<string, string> = {
  featured_snippet: 'Featured snippet', people_also_ask: 'People also ask', local_pack: 'Local pack', shopping: 'Shopping results', video: 'Videos',
};
export const AI_OVERVIEW: Record<string, string> = {
  absent: 'No AI Overview in this sample, so citation does not apply.',
  present_not_loaded: 'An AI Overview was shown, but its content was not loaded: citation unknown.',
  present_unknown: 'An AI Overview was shown in a form we could not read: citation unknown.',
  cited: 'An AI Overview was shown and cites our website:',
  not_cited: 'An AI Overview was shown and its full list of cited websites does not include ours.',
  loaded_unknown: 'An AI Overview was shown, but its list of cited websites is incomplete: citation unknown.',
  unknown: 'The AI Overview state of this sample is not one this page describes: citation unknown.',
};

/** Same rule as `rank_metrics.site_host`: lower case, no trailing dot, a leading `www.` is the bare host. */
export function siteHost(host: string | null) {
  const value = (host ?? '').toLowerCase().replace(/\.+$/, '');
  return value.startsWith('www.') && value.slice(4).includes('.') ? value.slice(4) : value;
}

@Component({
  selector: 'app-rank-tracking-serp',
  template: `
    <section class="rts" aria-labelledby="rts-title">
      <h3 id="rts-title">{{ t("Returned top 10 and search features") }}</h3>
      <p class="muted">{{ t("One keyword at a time, from its latest sample: every organic result in the returned top 10, the other result types on that page and the AI Overview. Websites and addresses are provider text, shown as text and never as links.") }}</p>
      @if (!sampled().length) {
        <p class="rts-empty">{{ t("No keyword in this view has been sampled yet.") }}</p>
      } @else if (current(); as row) {
        <div class="field rts-pick"><label for="rts-keyword">{{ t("Keyword") }}</label>
          <select id="rts-keyword" (change)="choose($any($event.target).value)">
            @for (item of sampled(); track item.keyword_id) {
              <option [value]="item.keyword_id" [selected]="item.keyword_id === row.keyword_id">{{ item.keyword }} · {{ describe()(item) }}</option>
            }
          </select></div>
        @if (row.serp; as serp) {
          <p class="muted rts-when">{{ t("Sample from the period starting") }} {{ row.period_start ? day()(row.period_start) : '—' }}.
            {{ row.in_top_10 ? t("Our best position:") + ' ' + row.position : t("None of our URLs is in the returned top 10.") }}</p>
          <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Returned top 10')">
            <table class="rts-table">
              <caption>{{ t("Returned top 10 for") }} <span lang="">{{ row.keyword }}</span></caption>
              <thead><tr><th scope="col">{{ t("Position") }}</th><th scope="col">{{ t("Website") }}</th><th scope="col">{{ t("Address") }}</th></tr></thead>
              <tbody>@for (result of serp.results; track $index) {
                <tr [class.rts-own]="result.own">
                  <td>{{ result.rank_group }}</td>
                  <th scope="row"><span lang="">{{ result.domain ?? '—' }}</span>
                    @if (result.own) {&ngsp;<span class="badge">{{ t("ours") }}</span>}
                    @if (result.configured_competitor) {&ngsp;<span class="badge">{{ t("configured competitor") }}</span>}</th>
                  <td>@if (result.url !== null) { <span class="rts-url" lang="">{{ result.url }}</span> } @else { {{ t("Address too long to show") }} }</td>
                </tr>
              } @empty {
                <tr><td colspan="3">{{ t("No organic result was stored for this sample.") }}</td></tr>
              }</tbody>
            </table>
          </div>
          @if (configuredCompetitors().length) {
            @if (missing(serp); as gone) {
              @if (gone.length) {
                <p class="rts-missing">{{ t("Configured competitors not in the returned top 10:") }}
                  @for (site of gone; track site) { <span lang="">{{ site }}</span>@if (!$last) {, } }</p>
              } @else { <p class="rts-missing">{{ t("Every configured competitor is in the returned top 10.") }}</p> }
            }
          } @else { <p class="muted">{{ t("No competitor websites are configured for this project.") }}</p> }
          <h4>{{ t("Other result types on the page") }}</h4>
          @if (serp.features.length) {
            <ul class="rts-features">@for (code of serp.features; track code) {
              <li class="badge">@if (featureLabel(code); as label) { {{ t(label) }} } @else { <span lang="">{{ code }}</span> }</li>
            }</ul>
            @if (serp.features_truncated) { <p class="muted">{{ t("Only the first 40 result types are listed.") }}</p> }
          } @else { <p class="muted">{{ t("No other result types in this sample.") }}</p> }
          <h4>{{ t("AI Overview") }}</h4>
          <p class="rts-ai">{{ t(aiText(serp.ai_overview)) }}
            @if (aiKey(serp.ai_overview) === 'cited') { @for (host of serp.ai_overview.cited_hosts; track host) { <span lang="">{{ host }}</span>@if (!$last) {, } } }</p>
        }
      }
    </section>`,
  styles: `
    .rts { display: grid; gap: var(--space-2); } .rts > * { margin: 0; }
    .rts-pick { max-width: 32rem; margin: 0; } .rts-pick select { width: 100%; }
    .rts-table { min-width: 32rem; margin: 0; }
    .rts-own th, .rts-own td { background: var(--color-surface-muted); }
    .rts-url { overflow-wrap: anywhere; }
    .rts-features { display: flex; flex-wrap: wrap; gap: var(--space-1); list-style: none; padding: 0; margin: 0; }
  `,
})
export class RankTrackingSerp {
  readonly rows = input<MetricRow[]>([]);
  readonly configuredCompetitors = input<string[]>([]);
  readonly language = input<'en' | 'tr'>('en');
  /** Market and device wording from the parent, so both read the same. */
  readonly describe = input.required<(row: MetricRow) => string>();
  readonly day = input.required<(value: string) => string>();
  readonly chosen = signal<number | null>(null);
  readonly sampled = computed(() => this.rows().filter((row) => row.serp !== null));
  /** A filter or reload that drops the chosen keyword falls back to the first sampled one. */
  readonly current = computed(() => this.sampled().find((row) => row.keyword_id === this.chosen()) ?? this.sampled()[0] ?? null);
  /** C23.1d: the keyword from the page link. The address follows the keyword on screen; the first sampled one, the
   * default, is `null`. The choice itself is kept, so a filter that brings the keyword back shows (and links) it again. */
  readonly linked = input<number | null>(null);
  readonly picked = output<number | null>();
  private linkRead = false;

  constructor() {
    // This panel exists only while a loaded overview is on screen, so `rows` is always a served list here.
    effect(() => {
      const rows = this.sampled(), chosen = this.chosen();
      untracked(() => {
        if (!this.linkRead) {
          this.linkRead = true;
          const linked = this.linked();
          if (linked !== null && linked !== chosen && rows.some((row) => row.keyword_id === linked)) { this.chosen.set(linked); return; }
        }
        this.picked.emit(chosen !== null && chosen !== rows[0]?.keyword_id && rows.some((row) => row.keyword_id === chosen) ? chosen : null);
      });
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(serpTurkish, text) : text; }

  choose(value: string) { this.chosen.set(Number(value)); }
  featureLabel(code: string) { return SERP_FEATURES[code] ?? null; }
  missing(serp: SerpFacts) {
    const present = new Set(serp.results.filter((row) => row.configured_competitor).map((row) => siteHost(row.domain)));
    return this.configuredCompetitors().filter((site) => !present.has(siteHost(site)));
  }
  /** `cited` is read only for a loaded overview; anything else is never "not cited". */
  aiKey(ai: SerpFacts['ai_overview']) {
    if (ai.state === 'present_loaded') return ai.cited === true ? 'cited' : ai.cited === false ? 'not_cited' : 'loaded_unknown';
    return ai.state === 'absent' || ai.state === 'present_not_loaded' || ai.state === 'present_unknown' ? ai.state : 'unknown';
  }
  aiText(ai: SerpFacts['ai_overview']) { return AI_OVERVIEW[this.aiKey(ai)]; }
}

export const serpTurkish: Readonly<Record<string, string>> = {
  'Returned top 10 and search features': 'Dönen ilk 10 ve arama özellikleri',
  'One keyword at a time, from its latest sample: every organic result in the returned top 10, the other result types on that page and the AI Overview. Websites and addresses are provider text, shown as text and never as links.': 'Her seferinde bir anahtar kelime, en son örneğinden: dönen ilk 10’daki her organik sonuç, o sayfadaki diğer sonuç türleri ve AI Overview. Web siteleri ve adresler sağlayıcıdan gelen metindir; bağlantı olarak değil, metin olarak gösterilir.',
  'No keyword in this view has been sampled yet.': 'Bu görünümdeki hiçbir anahtar kelime henüz örneklenmedi.',
  'Keyword': 'Anahtar kelime',
  'Sample from the period starting': 'Örneğin dönem başlangıcı:',
  'Our best position:': 'En iyi konumumuz:',
  'None of our URLs is in the returned top 10.': 'Dönen ilk 10’da hiçbir URL’miz yok.',
  'Returned top 10': 'Dönen ilk 10',
  'Returned top 10 for': 'Şu anahtar kelime için dönen ilk 10:',
  'Position': 'Konum',
  'Website': 'Web sitesi',
  'Address': 'Adres',
  'ours': 'bizim',
  'configured competitor': 'yapılandırılmış rakip',
  'Address too long to show': 'Adres gösterilemeyecek kadar uzun',
  'No organic result was stored for this sample.': 'Bu örnek için kayıtlı organik sonuç yok.',
  'Configured competitors not in the returned top 10:': 'Dönen ilk 10’da olmayan yapılandırılmış rakipler:',
  'Every configured competitor is in the returned top 10.': 'Yapılandırılmış rakiplerin hepsi dönen ilk 10’da.',
  'No competitor websites are configured for this project.': 'Bu projede yapılandırılmış rakip web sitesi yok.',
  'Other result types on the page': 'Sayfadaki diğer sonuç türleri',
  'Only the first 40 result types are listed.': 'Yalnızca ilk 40 sonuç türü listelenir.',
  'No other result types in this sample.': 'Bu örnekte başka sonuç türü yok.',
  'AI Overview': 'AI Overview',
  'Featured snippet': 'Öne çıkan snippet',
  'People also ask': 'Kullanıcılar şunları da sordu',
  'Local pack': 'Yerel paket',
  'Shopping results': 'Alışveriş sonuçları',
  'Videos': 'Videolar',
  'No AI Overview in this sample, so citation does not apply.': 'Bu örnekte AI Overview yok; bu yüzden alıntı söz konusu değil.',
  'An AI Overview was shown, but its content was not loaded: citation unknown.': 'Bir AI Overview gösterildi ancak içeriği yüklenmedi: alıntı bilinmiyor.',
  'An AI Overview was shown in a form we could not read: citation unknown.': 'Okuyamadığımız bir biçimde AI Overview gösterildi: alıntı bilinmiyor.',
  'An AI Overview was shown and cites our website:': 'Bir AI Overview gösterildi ve web sitemizi kaynak gösteriyor:',
  'An AI Overview was shown and its full list of cited websites does not include ours.': 'Bir AI Overview gösterildi ve kaynak gösterilen web sitelerinin tam listesinde bizimki yok.',
  'An AI Overview was shown, but its list of cited websites is incomplete: citation unknown.': 'Bir AI Overview gösterildi ancak kaynak gösterilen web siteleri listesi eksik: alıntı bilinmiyor.',
  'The AI Overview state of this sample is not one this page describes: citation unknown.': 'Bu örneğin AI Overview durumu bu sayfanın açıkladığı durumlardan biri değil: alıntı bilinmiyor.',
};
