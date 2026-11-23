import { reviewedText } from '../translation-review';
import { Component, DestroyRef, computed, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import type { Markets, TrackedKeyword } from './project-rank-tracking';

/** C27.1a response (`serp_titles.project_title_rewrites` + `project_id`). The API's English `methodology` lines are not
 * shown: the panel below is keyed on `method` and written in both languages. */
export const TITLE_METHOD = 'serp-title-compare-v1';
export const TITLE_STATUSES = ['same', 'truncated', 'extended', 'shortened', 'rewritten', 'not_comparable'] as const;
export const TITLE_REASONS = ['no_shown_title', 'no_crawled_page', 'no_crawl_title'] as const;
export type TitleStatus = (typeof TITLE_STATUSES)[number];
export type TitleReason = (typeof TITLE_REASONS)[number];
const REWRITE_STATUSES: readonly TitleStatus[] = ['extended', 'shortened', 'rewritten'];
const MAX_ROWS = 200;
export type TitleRow = { keyword_id: number; keyword: string; location_code: number; language_code: string; device: string;
  observed_at: string; rank_group: number | null; url: string; shown_title: string | null; crawled_title: string | null;
  crawl_run_id: number | null; crawl_completed_at: string | null; crawl_is_newer: boolean; status: TitleStatus;
  reason: TitleReason | null; similarity: number | null };
export type TitleRewrites = { project_id: number; method: string; keywords_sampled: number; counts: Record<TitleStatus, number>;
  rewrite_count: number; rows: TitleRow[]; rows_truncated: boolean };

const STATUS_LABELS: Record<TitleStatus, string> = { same: 'Same', truncated: 'Cut for width', extended: 'Extended',
  shortened: 'Shortened', rewritten: 'Rewritten', not_comparable: 'Not comparable' };
const STATUS_TONES: Record<TitleStatus, string> = { same: 'is-success', truncated: 'is-info', extended: 'is-info',
  shortened: 'is-info', rewritten: 'is-warning', not_comparable: '' };
const REASON_LABELS: Record<TitleReason, string> = {
  no_shown_title: 'The sample did not return a title for this result, so nothing is compared. This is not “unchanged”.',
  no_crawled_page: 'No recent completed crawl fetched this URL successfully, so nothing is compared. This is not “unchanged”.',
  no_crawl_title: 'The crawled page has no title, so nothing is compared. This is not “unchanged”.',
};
const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };

@Component({
  selector: 'app-rank-tracking-title-rewrites',
  template: `
    <section class="rtt" aria-labelledby="rtt-title">
      <h2 id="rtt-title" tabindex="-1">{{ t("Search result title rewrites") }}</h2>
      <p class="muted">{{ t("Compares the title tag we crawled with the title the provider reported for our result in the latest sample of each tracked keyword. Read from stored samples and crawls only; nothing is requested, changed or sent to show this.") }}</p>
      @if (!keywords().length) {
        <p class="rtt-empty">{{ t("No keyword is tracked yet, so there are no titles to compare.") }}</p>
      } @else {
        @if (error()) { <p role="alert">{{ t(error()) }}</p> }
        @if (loading()) { <p role="status" class="is-loading">{{ t("Loading search result titles.") }}</p> }
        @if (data(); as d) {
          @if (!d.rows.length) {
            <p class="rtt-empty" role="status">{{ t("No sample of a tracked keyword has one of our pages in its returned top 10 yet, so there are no titles to compare.") }}</p>
          } @else {
            <ul class="metric-grid rtt-tiles" [attr.aria-label]="t('Search result title rewrites')">
              <li class="metric-tile"><span class="metric-label">{{ t("Titles that differ in wording") }}</span>
                <span class="metric-value">{{ count(d.rewrite_count) }}</span>
                <span class="metric-hint">{{ t("Extended, shortened or rewritten; a title only cut for width is not counted.") }}</span></li>
              <li class="metric-tile"><span class="metric-label">{{ t("Keywords sampled") }}</span>
                <span class="metric-value">{{ count(d.keywords_sampled) }}</span>
                <span class="metric-hint">{{ t("Latest sample of each tracked keyword that returned one of our pages.") }}</span></li>
            </ul>
            <ul class="rtt-counts" [attr.aria-label]="t('Results by status')">@for (status of statuses; track status) {
              <li><span class="badge" [class]="tone(status)">{{ t(statusLabel(status)) }}</span> {{ count(d.counts[status]) }}</li>
            }</ul>
            @if (d.rows_truncated) {
              <p class="muted rtt-limits">{{ fill("Only the first {count} rows are shown, rewritten, extended and shortened first; the counts above cover every row.", { count: d.rows.length }) }}</p>
            }
            <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Title shown in search results next to our crawled title')">
              <table class="rtt-table">
                <caption>{{ t("Title shown in search results next to our crawled title") }}</caption>
                <thead><tr><th scope="col">{{ t("Keyword and page") }}</th><th scope="col">{{ t("Status") }}</th>
                  <th scope="col">{{ t("Shown in search results") }}</th><th scope="col">{{ t("Our crawled title") }}</th>
                  <th scope="col">{{ t("Dates") }}</th></tr></thead>
                <tbody>@for (row of d.rows; track $index) {
                  <tr>
                    <th scope="row"><span lang="">{{ row.keyword }}</span>
                      <span class="rtt-sub">{{ marketText(row) }} · {{ t(deviceLabel(row.device)) }}@if (row.rank_group !== null) { · {{ fill("position {rank}", { rank: row.rank_group }) }} }</span>
                      <span class="rtt-sub rtt-url" lang="en">{{ row.url }}</span></th>
                    <td><span class="badge" [class]="tone(row.status)">{{ t(statusLabel(row.status)) }}</span>
                      @if (row.similarity !== null) { <span class="rtt-sub">{{ fill("Shared words: {share}", { share: share(row.similarity) }) }}</span> }
                      @if (row.reason; as reason) { <span class="rtt-sub">{{ t(reasonLabel(reason)) }}</span> }</td>
                    <td>@if (row.shown_title !== null) { <span lang="">{{ row.shown_title }}</span> } @else { <span class="rtt-none">{{ t("No title returned") }}</span> }</td>
                    <td>@if (row.crawled_title !== null) { <span lang="">{{ row.crawled_title }}</span> } @else { <span class="rtt-none">{{ t("No crawled title") }}</span> }</td>
                    <td><span class="rtt-sub">{{ t("Sampled") }} {{ day(row.observed_at) }}</span>
                      @if (row.crawl_completed_at !== null) { <span class="rtt-sub">{{ t("Crawled") }} {{ day(row.crawl_completed_at) }}</span> }
                      @if (row.crawl_is_newer) { <span class="rtt-sub rtt-newer">{{ t("The crawl is newer than the sample: we may have changed the title since.") }}</span> }</td>
                  </tr>
                }</tbody>
              </table>
            </div>
          }
          <p class="muted rtt-scope">{{ t("A provider-reported title for one sampled search in one market and device, not what every searcher sees. No suggested text is made and nothing is written to your site.") }}</p>
          <details class="rtt-method">
            <summary>{{ t("How titles are compared") }}</summary>
            <p>{{ rules().intro }}</p>
            <ol>@for (rule of rules().steps; track rule) { <li>{{ rule }}</li> }</ol>
            @for (note of rules().notes; track note) { <p>{{ note }}</p> }
          </details>
        }
      }
    </section>`,
  styles: `
    .rtt { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .rtt > * { margin: 0; }
    .rtt .metric-grid { margin: 0; }
    .rtt-counts { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); list-style: none; padding: 0; margin: 0; }
    .rtt-table { min-width: 56rem; }
    .rtt-sub { display: block; color: var(--color-text-muted); font-size: var(--text-xs); margin-top: var(--space-1); }
    .rtt-url { overflow-wrap: anywhere; }
    .rtt-none { color: var(--color-text-muted); font-style: italic; }
    .rtt-newer { color: var(--color-warning); }
    .rtt-method ol { display: grid; gap: var(--space-2); padding-inline-start: var(--space-5); }
  `,
})
export class RankTrackingTitleRewrites {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  readonly statuses = TITLE_STATUSES;
  readonly loading = signal(false);
  readonly error = signal('');
  readonly data = signal<TitleRewrites | null>(null);
  /** The methodology text for the response's `method`; an unknown method is rejected by the reader, never shown. */
  readonly rules = computed(() => (METHOD_RULES[this.data()?.method ?? ''] ?? EMPTY_RULES)[this.language()]);
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    effect(() => {
      this.keywords(); this.projectId(); this.organizationId();
      untracked(() => void this.load());
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(titleRewritesTurkish, text) : text; }
  fill(text: string, values: Record<string, number | string>) {
    return Object.entries(values).reduce((result, [key, value]) =>
      result.replace(`{${key}}`, typeof value === 'number' ? this.count(value) : value), this.t(text));
  }

  async load() {
    const generation = ++this.generation, project = this.projectId();
    this.error.set('');
    if (!this.keywords().length) { this.data.set(null); this.loading.set(false); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectRankTrackingTitleRewrites(this.organizationId(), project);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readTitleRewrites(result.body, project) : null;
      if (!data) throw new Error();
      this.data.set(data);
    } catch {
      if (generation === this.generation) { this.data.set(null); this.error.set('Search result titles are unavailable right now.'); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  statusLabel(status: TitleStatus) { return STATUS_LABELS[status]; }
  reasonLabel(reason: TitleReason) { return REASON_LABELS[reason]; }
  tone(status: TitleStatus) { return STATUS_TONES[status]; }
  deviceLabel(value: string) { return DEVICES[value] ?? value; }
  marketText(row: TitleRow) {
    const markets = this.markets();
    const location = markets?.locations[String(row.location_code)], language = markets?.languages[row.language_code];
    return `${location ?? `${this.t('location')} ${row.location_code}`} · ${language ?? row.language_code}`;
  }
  private locale() { return this.language() === 'tr' ? 'tr-TR' : 'en-GB'; }
  count(value: number) { return new Intl.NumberFormat(this.locale()).format(value); }
  share(value: number) { return new Intl.NumberFormat(this.locale(), { style: 'percent', maximumFractionDigits: 0 }).format(value); }
  day(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date) + ' (UTC)';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const isText = (value: unknown): value is string => typeof value === 'string';
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const orNull = (value: unknown, check: (item: unknown) => boolean) => value === null || check(value);

function isRow(value: unknown): value is TitleRow {
  if (!isRecord(value) || !isId(value['keyword_id']) || !isText(value['keyword']) || !Number.isSafeInteger(value['location_code'])
    || !isText(value['language_code']) || !isText(value['device']) || !isTime(value['observed_at']) || !orNull(value['rank_group'], isCount)
    || !isText(value['url']) || !value['url'] || !orNull(value['shown_title'], isText) || !orNull(value['crawled_title'], isText)
    || !orNull(value['crawl_run_id'], isId) || !orNull(value['crawl_completed_at'], isTime) || typeof value['crawl_is_newer'] !== 'boolean'
    || !(TITLE_STATUSES as readonly unknown[]).includes(value['status']) || !orNull(value['reason'], (item) => (TITLE_REASONS as readonly unknown[]).includes(item))
    || !orNull(value['similarity'], (item) => typeof item === 'number' && item >= 0 && item <= 1)) return false;
  const { status, reason, similarity, shown_title: shown, crawled_title: crawled, crawl_run_id: run, crawl_completed_at: done } = value as TitleRow;
  // The crawl facts come together; a newer crawl needs its date; a title is never an empty string.
  if ((run === null) !== (done === null) || (value['crawl_is_newer'] && done === null) || shown === '' || crawled === '') return false;
  if (status === 'not_comparable') {
    // A row that was not compared always says why, never reads as "unchanged", and the reason matches the missing part.
    return similarity === null && ((reason === 'no_shown_title' && shown === null) || (reason === 'no_crawled_page' && run === null && crawled === null)
      || (reason === 'no_crawl_title' && run !== null && crawled === null && shown !== null));
  }
  return reason === null && shown !== null && crawled !== null && run !== null && (status === 'rewritten') === (similarity !== null);
}

/** The comparison for this project; a malformed body, a wrong project or an unknown method is rejected whole. Unknown extra
 * keys are tolerated (a later version may add them). */
export function readTitleRewrites(body: Record<string, unknown>, project: number): TitleRewrites | null {
  const counts = body['counts'], rows = body['rows'];
  if (body['project_id'] !== project || body['method'] !== TITLE_METHOD || !isCount(body['keywords_sampled']) || !isRecord(counts)
    || !TITLE_STATUSES.every((status) => isCount(counts[status])) || !isCount(body['rewrite_count'])
    || typeof body['rows_truncated'] !== 'boolean' || !Array.isArray(rows) || rows.length > MAX_ROWS || !rows.every(isRow)) return null;
  const typed = counts as Record<TitleStatus, number>, shown = rows as TitleRow[];
  const total = TITLE_STATUSES.reduce((sum, status) => sum + typed[status], 0);
  if (body['rewrite_count'] !== REWRITE_STATUSES.reduce((sum, status) => sum + typed[status], 0)) return null;
  // Every row is listed unless the list was cut at the cap; a cut list is exactly full and the counts cover more.
  if (body['rows_truncated'] ? shown.length !== MAX_ROWS || total <= MAX_ROWS : shown.length !== total) return null;
  if (!TITLE_STATUSES.every((status) => shown.filter((row) => row.status === status).length <= typed[status])) return null;
  return body as unknown as TitleRewrites;
}

type Rules = { intro: string; steps: string[]; notes: string[] };
const EMPTY_RULES = { en: { intro: '', steps: [], notes: [] }, tr: { intro: '', steps: [], notes: [] } };
const METHOD_RULES: Record<string, { en: Rules; tr: Rules }> = {
  [TITLE_METHOD]: {
    en: { intro: 'Both titles are normalised first (Unicode compatibility form, lower case, spaces collapsed) and then compared in this order; the first rule that applies decides.',
      steps: ['Equal: same.',
        'The shown title ends with an ellipsis and the part before it starts our title: cut for width (a display limit, not a rewrite).',
        'The shown title contains ours: extended, for example a site name added.',
        'Ours contains the shown title, or starts with it without an ellipsis: shortened.',
        'Otherwise: rewritten. The share of shared words is the number of distinct words both titles have in common divided by the number of distinct words in either title, shown as a percent.'],
      notes: ['Not comparable, and never counted as unchanged: the sample returned no title, none of the project’s latest 10 completed crawls fetched the URL with status 200, or the crawled page has no title.',
        'The shown title is the provider’s reported result title for one sampled search. The crawl can be older or newer than the sample, so a difference can also be a title we changed since.'] },
    tr: { intro: 'Başlıklar önce normalleştirilir (Unicode uyumluluk biçimi, küçük harf, boşluklar birleştirilir) ve sonra bu sırayla karşılaştırılır; uygulanan ilk kural karar verir.',
      steps: ['Eşit: aynı.',
        'Gösterilen başlık üç nokta ile bitiyor ve öncesindeki kısım bizim başlığımızla başlıyor: genişlik için kesilmiş (bir görüntüleme sınırı, yeniden yazım değil).',
        'Gösterilen başlık bizimkini içeriyor: uzatılmış, örneğin site adı eklenmiş.',
        'Bizimki gösterilen başlığı içeriyor veya üç nokta olmadan onunla başlıyor: kısaltılmış.',
        'Aksi halde: yeniden yazılmış. Ortak kelime payı, iki başlığın ortak farklı kelime sayısının, iki başlıktan herhangi birinde geçen farklı kelime sayısına bölünmesidir ve yüzde olarak gösterilir.'],
      notes: ['Karşılaştırılamaz ve hiçbir zaman değişmemiş sayılmaz: örnek başlık döndürmedi, projenin son 10 tamamlanmış taramasından hiçbiri adresi 200 durumuyla getirmedi veya taranan sayfanın başlığı yok.',
        'Gösterilen başlık, sağlayıcının tek bir örnek arama için bildirdiği sonuç başlığıdır. Tarama örnekten eski veya yeni olabilir; bu yüzden fark, sonradan bizim değiştirdiğimiz bir başlık da olabilir.'] },
  },
};

export const titleRewritesTurkish: Readonly<Record<string, string>> = {
  'Search result title rewrites': 'Arama sonucu başlık yeniden yazımları',
  'Compares the title tag we crawled with the title the provider reported for our result in the latest sample of each tracked keyword. Read from stored samples and crawls only; nothing is requested, changed or sent to show this.': 'Taradığımız başlık etiketini, takip edilen her anahtar kelimenin son örneğinde sağlayıcının sonucumuz için bildirdiği başlıkla karşılaştırır. Yalnızca kayıtlı örnekler ve taramalardan okunur; bunu göstermek için hiçbir şey istenmez, değiştirilmez veya gönderilmez.',
  'No keyword is tracked yet, so there are no titles to compare.': 'Henüz takip edilen anahtar kelime yok; bu yüzden karşılaştırılacak başlık yok.',
  'Loading search result titles.': 'Arama sonucu başlıkları yükleniyor.',
  'Search result titles are unavailable right now.': 'Arama sonucu başlıkları şu anda kullanılamıyor.',
  'No sample of a tracked keyword has one of our pages in its returned top 10 yet, so there are no titles to compare.': 'Takip edilen hiçbir anahtar kelimenin örneğinde dönen ilk 10’da sayfalarımızdan biri henüz yok; bu yüzden karşılaştırılacak başlık yok.',
  'Titles that differ in wording': 'Sözcükleri farklı olan başlıklar',
  'Extended, shortened or rewritten; a title only cut for width is not counted.': 'Uzatılmış, kısaltılmış veya yeniden yazılmış; yalnızca genişlik için kesilmiş başlık sayılmaz.',
  'Keywords sampled': 'Örneklenen anahtar kelimeler',
  'Latest sample of each tracked keyword that returned one of our pages.': 'Sayfalarımızdan birini döndüren, takip edilen her anahtar kelimenin son örneği.',
  'Results by status': 'Duruma göre sonuçlar',
  'Only the first {count} rows are shown, rewritten, extended and shortened first; the counts above cover every row.': 'Yalnızca ilk {count} satır gösteriliyor; önce yeniden yazılmış, uzatılmış ve kısaltılmış olanlar gelir. Yukarıdaki sayılar her satırı kapsar.',
  'Title shown in search results next to our crawled title': 'Arama sonuçlarında gösterilen başlık ve taradığımız başlık yan yana',
  'Keyword and page': 'Anahtar kelime ve sayfa',
  'Status': 'Durum',
  'Shown in search results': 'Arama sonuçlarında gösterilen',
  'Our crawled title': 'Taradığımız başlık',
  'Dates': 'Tarihler',
  'Same': 'Aynı',
  'Cut for width': 'Genişlik için kesilmiş',
  'Extended': 'Uzatılmış',
  'Shortened': 'Kısaltılmış',
  'Rewritten': 'Yeniden yazılmış',
  'Not comparable': 'Karşılaştırılamaz',
  'The sample did not return a title for this result, so nothing is compared. This is not “unchanged”.': 'Örnek bu sonuç için başlık döndürmedi; bu yüzden hiçbir şey karşılaştırılmadı. Bu, “değişmedi” demek değildir.',
  'No recent completed crawl fetched this URL successfully, so nothing is compared. This is not “unchanged”.': 'Yakın zamanda tamamlanan hiçbir tarama bu adresi başarıyla getirmedi; bu yüzden hiçbir şey karşılaştırılmadı. Bu, “değişmedi” demek değildir.',
  'The crawled page has no title, so nothing is compared. This is not “unchanged”.': 'Taranan sayfanın başlığı yok; bu yüzden hiçbir şey karşılaştırılmadı. Bu, “değişmedi” demek değildir.',
  'No title returned': 'Başlık döndürülmedi',
  'No crawled title': 'Taranmış başlık yok',
  'Sampled': 'Örneklendi',
  'Crawled': 'Tarandı',
  'Shared words: {share}': 'Ortak kelimeler: {share}',
  'position {rank}': '{rank}. sıra',
  'The crawl is newer than the sample: we may have changed the title since.': 'Tarama örnekten daha yeni: başlığı sonradan biz değiştirmiş olabiliriz.',
  'A provider-reported title for one sampled search in one market and device, not what every searcher sees. No suggested text is made and nothing is written to your site.': 'Tek bir pazar ve cihazdaki tek bir örnek arama için sağlayıcının bildirdiği başlıktır; her arama yapanın gördüğü değildir. Önerilen metin üretilmez ve sitenize hiçbir şey yazılmaz.',
  'How titles are compared': 'Başlıklar nasıl karşılaştırılır',
  'location': 'konum',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
};
