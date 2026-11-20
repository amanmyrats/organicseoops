import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { HANDOFF_TEXT, GapResearchHandoff, handoffState, handoffTurkish, keywordResearchHandoff } from './gap-research-handoff';

const METHOD = 'serp-keyword-gap-v1';
export const KEYWORD_GAP_CATEGORIES = ['missing', 'untapped', 'weak', 'shared', 'strong', 'unique'] as const;
type Category = typeof KEYWORD_GAP_CATEGORIES[number];
const REASONS = ['no_configured_competitors', 'no_recent_samples', 'too_few_sampled_keywords'] as const;
const MAX_COMPETITORS = 4;
const MAX_ROWS = 500;

/** The competitor block both gap reads serve: the sites compared and every configured site the picker may offer. */
export type GapCompetitors = { selected: string[]; defaulted: boolean; configured_total: number; configured: string[]; max: number };
export type KeywordGapRow = { keyword_id: number; keyword: string; location_code: number; language_code: string; device: string;
  you: number | null; competitors: { domain: string; rank_group: number | null }[]; categories: Category[] };
export type KeywordGapResult = { project_id: number; method: string; evidence: string; reason: (typeof REASONS)[number] | null;
  window_days: number; min_sampled_keywords: number; competitors: GapCompetitors; keywords_tracked: number; keywords_sampled: number;
  keywords_without_sample: number; keywords_with_stale_sample: number; invalid_rows: number; not_in_top_10_for_anyone: number;
  counts: Record<Category, number>; rows: KeywordGapRow[]; rows_total: number; truncated: boolean; max_rows: number };

/** What each category means for the reader; the served `rules` are snake_case codes, so the sentences live here. */
export const CATEGORY_LABELS: Readonly<Record<Category, string>> = {
  missing: 'Missing: not in the sampled top 10 for you, in it for every selected competitor',
  untapped: 'Untapped: not in the sampled top 10 for you, in it for at least one competitor',
  weak: 'Weak: in it for you and a competitor, and your rank is worse than every competitor’s',
  shared: 'Shared: in it for you and for every selected competitor',
  strong: 'Strong: in it for you and a competitor, and your rank is better than every competitor’s',
  unique: 'Unique: in it for you, in it for no selected competitor',
};
export const KEYWORD_GAP_RULES = [
  'A site counts as ranking for a keyword only when it is in the returned top 10 of that keyword’s newest stored search-result sample. Everything else reads “not in the sampled top 10”, never “does not rank”.',
  'The categories overlap: one keyword can be in several, so their counts are not added up.',
  'A tie in rank is neither strong nor weak, so such a row is listed without those two categories.',
  'Competitors are the competitor sites configured for this project that you select here, never guessed ones.',
  'A gap is a research lead, not a confirmed opportunity.',
] as const;
export const REASON_TEXT: Readonly<Record<(typeof REASONS)[number], string>> = {
  no_configured_competitors: 'No competitor site is configured for this project, so there is nothing to compare. Add competitors first. This is not an all-clear.',
  no_recent_samples: 'No tracked keyword has a recent stored search-result sample. Run rank tracking first. This is not an all-clear.',
  too_few_sampled_keywords: 'Too few tracked keywords have a recent stored sample for a gap to be meaningful. At least this many are needed:',
};
export const MESSAGES = {
  badRequest: 'Choose up to four of the configured competitor sites.',
  forbidden: 'You no longer have access to this project’s rank-tracking data.',
  notFound: 'This project is unavailable or access was revoked.',
  failed: 'The keyword gap is unavailable right now. Try again later.',
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const rank = (value: unknown) => value === null || (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 10);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const textList = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max
  && value.every((item) => text(item, 253)) && new Set(value).size === value.length;

/** Shared by the keyword and link gap readers: the selected sites must be configured ones and match what was asked for. */
export function readGapCompetitors(value: unknown, requested: readonly string[] | null): GapCompetitors | null {
  if (!isRecord(value) || value['max'] !== MAX_COMPETITORS || typeof value['defaulted'] !== 'boolean' || !isCount(value['configured_total'])
    || !textList(value['selected'], MAX_COMPETITORS) || !textList(value['configured'], 50)) return null;
  const selected = value['selected'], configured = value['configured'];
  if (configured.length !== value['configured_total'] || !selected.every((site) => configured.includes(site))) return null;
  // With no request the server picks the first configured sites; with one it answers exactly that set.
  if (requested === null ? value['defaulted'] !== true || selected.length !== Math.min(configured.length, MAX_COMPETITORS)
    : value['defaulted'] !== false || selected.length !== requested.length || !requested.every((site) => selected.includes(site))) return null;
  return value as unknown as GapCompetitors;
}

function readRow(value: unknown, selected: string[]): KeywordGapRow | null {
  if (!isRecord(value) || !isId(value['keyword_id']) || !text(value['keyword'], 200) || !isCount(value['location_code'])
    || !text(value['language_code'], 16) || !text(value['device'], 8) || !rank(value['you'])
    || !Array.isArray(value['competitors']) || value['competitors'].length !== selected.length
    || !Array.isArray(value['categories']) || value['categories'].length > 4
    || !value['categories'].every((name) => KEYWORD_GAP_CATEGORIES.includes(name as Category))) return null;
  const ok = value['competitors'].every((item, position) => isRecord(item) && item['domain'] === selected[position] && rank(item['rank_group']));
  return ok ? value as unknown as KeywordGapRow : null;
}

/**
 * The whole answer is rejected unless it is this project's and this method's, names a competitor set that matches the request,
 * and is internally consistent (a set reason has no rows and zero counts; rows list one rank per selected site).
 */
export function readKeywordGap(body: Record<string, unknown>, projectId: number, requested: readonly string[] | null): KeywordGapResult | null {
  const competitors = readGapCompetitors(body['competitors'], requested);
  const counts = body['counts'], rows = body['rows'], reason = body['reason'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || !competitors || !isRecord(counts) || !Array.isArray(rows)
    || !(reason === null || REASONS.includes(reason as (typeof REASONS)[number]))
    || !KEYWORD_GAP_CATEGORIES.every((name) => isCount(counts[name]))
    || !['window_days', 'min_sampled_keywords', 'keywords_tracked', 'keywords_sampled', 'keywords_without_sample',
      'keywords_with_stale_sample', 'invalid_rows', 'not_in_top_10_for_anyone', 'rows_total'].every((key) => isCount(body[key]))
    || typeof body['evidence'] !== 'string' || typeof body['truncated'] !== 'boolean' || body['max_rows'] !== MAX_ROWS
    || rows.length > MAX_ROWS || (body['rows_total'] as number) < rows.length) return null;
  const read = rows.map((row) => readRow(row, competitors.selected));
  if (read.some((row) => row === null)) return null;
  if (reason !== null && (rows.length || (body['rows_total'] as number) || KEYWORD_GAP_CATEGORIES.some((name) => counts[name] !== 0))) return null;
  // The overlap diagram subtracts two counts from the total, so a body where that goes negative is not served by this method.
  if ((body['rows_total'] as number) < (counts['untapped'] as number) + (counts['unique'] as number)) return null;
  return body as unknown as KeywordGapResult;
}

/** The two-set overlap, from served counts only (never from the 500 listed rows): you only, both, competitors only. */
export function keywordOverlap(data: Pick<KeywordGapResult, 'counts' | 'rows_total'>) {
  return { youOnly: data.counts.unique, competitorsOnly: data.counts.untapped,
    both: data.rows_total - data.counts.untapped - data.counts.unique };
}

/**
 * C07.3a: the keyword gap against selected competitors from stored top-10 samples (`serp-keyword-gap-v1`). Ranks are read from
 * the newest stored sample of each tracked keyword; "not in the sampled top 10" is never "does not rank". Keywords and domains
 * are untrusted text. Nothing is fetched from a provider or written.
 */
@Component({
  selector: 'app-keyword-gap',
  imports: [RouterLink],
  template: `
    <section class="kwg" aria-labelledby="kwg-title">
      <h2 id="kwg-title">{{ t("Keyword gap") }}</h2>
      <p class="muted">{{ t("Compares where you and the selected competitors appear in the top 10 of your tracked keywords, from the newest stored search-result sample of each. A gap is a research lead, not a confirmed opportunity.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the keyword gap.") }}</p> }
      @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
      @if (result(); as data) {
        <p class="field-help">{{ t("Evidence:") }} <span lang="en">{{ data.keywords_tracked }}</span> {{ t("tracked keywords") }} ·
          <span lang="en">{{ data.keywords_sampled }}</span> {{ t("with a sample from the last") }} <span lang="en">{{ data.window_days }}</span> {{ t("days") }} ·
          <span lang="en">{{ data.keywords_without_sample }}</span> {{ t("without a sample") }} ·
          <span lang="en">{{ data.keywords_with_stale_sample }}</span> {{ t("with only an older sample") }}
          @if (data.invalid_rows) { · <span lang="en">{{ data.invalid_rows }}</span> {{ t("unreadable stored result rows left out") }} }</p>
        @if (data.reason; as reason) {
          <p class="empty-state" role="status">{{ t(reasonText(reason)) }}
            @if (reason === 'too_few_sampled_keywords') { <span lang="en">{{ data.min_sampled_keywords }}</span>. }</p>
        } @else {
          @if (overlap(data); as o) {
            <figure class="kwg-venn">
              <svg viewBox="0 0 320 160" aria-hidden="true" focusable="false">
                <circle cx="120" cy="80" r="62" class="kwg-you" />
                <circle cx="200" cy="80" r="62" class="kwg-them" />
                <text x="86" y="84" text-anchor="middle" class="kwg-num">{{ o.youOnly }}</text>
                <text x="160" y="84" text-anchor="middle" class="kwg-num">{{ o.both }}</text>
                <text x="234" y="84" text-anchor="middle" class="kwg-num">{{ o.competitorsOnly }}</text>
              </svg>
              <figcaption>
                <p class="field-help">{{ t("Overlap of keywords in the sampled top 10. The circles are not drawn to scale.") }}</p>
                <dl class="kwg-legend">
                  <div><dt>{{ t("Only you (solid outline)") }}</dt><dd>{{ o.youOnly }}</dd></div>
                  <div><dt>{{ t("You and at least one competitor") }}</dt><dd>{{ o.both }}</dd></div>
                  <div><dt>{{ t("Only competitors (dashed outline)") }}</dt><dd>{{ o.competitorsOnly }}</dd></div>
                  <div><dt>{{ t("In no one’s sampled top 10 (not listed)") }}</dt><dd>{{ data.not_in_top_10_for_anyone }}</dd></div>
                </dl>
              </figcaption>
            </figure>
          }
          <h3>{{ t("Categories") }}</h3>
          <p class="field-help">{{ t("Categories overlap, so one keyword can be in several and the counts are not added up.") }}</p>
          <div class="field kwg-filter">
            <label for="kwg-category">{{ t("Show keywords in") }}</label>
            <select id="kwg-category" (change)="category.set($any($event.target).value)">
              <option value="" [selected]="category() === ''">{{ t("All listed keywords") }} ({{ data.rows_total }})</option>
              @for (name of categories; track name) {
                <option [value]="name" [selected]="category() === name">{{ t(labels[name]) }} ({{ data.counts[name] }})</option>
              }
            </select>
          </div>
          @if (data.truncated) {
            <p class="field-help">{{ t("Showing the first") }} <span lang="en">{{ data.rows.length }}</span> {{ t("of") }} <span lang="en">{{ data.rows_total }}</span> {{ t("keywords; the list is capped. The counts above cover all of them.") }}</p>
          }
          @if (visible(); as rows) {
            @if (rows.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Keyword gap rows')">
                <table>
                  <thead><tr><th scope="col">{{ t("Keyword") }}</th><th scope="col">{{ t("Market") }}</th><th scope="col">{{ t("You") }}</th>
                    <th scope="col">{{ t("Competitors") }}</th><th scope="col">{{ t("Gap categories") }}</th></tr></thead>
                  <tbody>
                    @for (row of rows; track row.keyword_id) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.keyword }}</span></th>
                        <td class="muted"><span lang="en">{{ row.location_code }} · {{ row.language_code }} · {{ row.device }}</span></td>
                        <td>{{ rankText(row.you) }}</td>
                        <td>
                          <ul class="kwg-ranks">
                            @for (item of row.competitors; track item.domain) {
                              <li><span lang="">{{ item.domain }}</span>: {{ rankText(item.rank_group) }}</li>
                            }
                          </ul>
                        </td>
                        <td>
                          @if (row.categories.length) {
                            <ul class="kwg-cats">@for (name of row.categories; track name) { <li><span class="status-pill">{{ t(shortLabel(name)) }}</span></li> }</ul>
                          } @else { <span class="muted">{{ t("Tie or partial overlap: neither strong nor weak") }}</span> }
                          @if (research(row); as handoff) {
                            <a class="kwg-send" [routerLink]="['/app/research', organizationId(), projectId()]" [state]="state(handoff)">{{ t(sendText) }}<span class="visually-hidden"> — <span lang="">{{ row.keyword }}</span></span></a>
                          }
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p class="empty-state">{{ t("No keyword in this category.") }}</p> }
          }
        }
      }
      <details class="kwg-method">
        <summary>{{ t("How the keyword gap is read") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <ul>@for (name of categories; track name) { <li>{{ t(labels[name]) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .kwg { display: grid; gap: var(--space-3); }
    .kwg h2, .kwg h3, .kwg p { margin: 0; }
    .kwg-venn { display: grid; grid-template-columns: minmax(12rem, 20rem) 1fr; gap: var(--space-4); align-items: center; margin: 0; }
    .kwg-venn svg { width: 100%; height: auto; }
    .kwg-you { fill: var(--color-accent-soft); stroke: var(--color-chart-1); stroke-width: 3; fill-opacity: 0.8; }
    .kwg-them { fill: var(--color-warning-soft); stroke: var(--color-chart-2); stroke-width: 3; stroke-dasharray: 8 5; fill-opacity: 0.8; }
    .kwg-num { fill: var(--color-text); font-size: 22px; font-weight: 600; }
    .kwg-legend { display: grid; gap: var(--space-1); margin: 0; }
    .kwg-legend div { display: flex; justify-content: space-between; gap: var(--space-3); border-bottom: 1px solid var(--color-border); padding-block: var(--space-1); }
    .kwg-legend dt { color: var(--color-text-muted); }
    .kwg-legend dd { margin: 0; font-weight: var(--weight-semibold); }
    .kwg-filter { max-width: 36rem; }
    .kwg-filter select { width: 100%; max-width: 100%; }
    .kwg-ranks, .kwg-cats { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
    .kwg-cats { display: flex; flex-wrap: wrap; }
    .kwg-send { display: inline-block; margin-top: var(--space-2); font-size: var(--text-sm); }
    table { width: 100%; }
    th[scope="row"] { min-width: 10rem; max-width: 24rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    @media (max-width: 40rem) { .kwg-venn { grid-template-columns: 1fr; } }
  `,
})
export class KeywordGap {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** `null` = let the server use the first configured sites; otherwise the exact sites to compare (1 to 4). */
  readonly competitors = input<readonly string[] | null>(null);
  /** The picker lives on the page: it learns the configured sites from each good answer. */
  readonly loaded = output<GapCompetitors | null>();
  readonly result = signal<KeywordGapResult | null>(null);
  readonly loading = signal(false);
  readonly message = signal('');
  readonly category = signal('');
  readonly categories = KEYWORD_GAP_CATEGORIES;
  readonly labels = CATEGORY_LABELS;
  readonly rules = KEYWORD_GAP_RULES;
  readonly method = METHOD;
  readonly overlap = (data: KeywordGapResult) => keywordOverlap(data);
  readonly sendText = HANDOFF_TEXT.keyword;
  readonly state = handoffState;
  /** Only keywords a competitor holds and you do not (untapped, which includes missing) or hold worse (weak) are offered for research. */
  readonly research = (row: KeywordGapRow): GapResearchHandoff | null =>
    row.categories.includes('untapped') || row.categories.includes('weak') ? keywordResearchHandoff(row) : null;
  readonly visible = computed(() => {
    const data = this.result(), name = this.category();
    return data ? data.rows.filter((row) => !name || row.categories.includes(name as Category)) : [];
  });
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or competitor set drops the old answer and reads again; a late answer for an older request is ignored.
    effect(() => {
      const organization = this.organizationId(), project = this.projectId(), chosen = this.competitors();
      untracked(() => { this.category.set(''); void this.load(organization, project, chosen); });
    });
    destroy.onDestroy(() => this.request++);
  }

  t(value: string) { return this.language() === 'tr' ? reviewedText(keywordGapTurkish, value) : value; }
  reasonText(reason: (typeof REASONS)[number]) { return REASON_TEXT[reason]; }
  shortLabel(name: Category) { return CATEGORY_LABELS[name].split(':')[0]; }
  rankText(value: number | null) { return value === null ? this.t('not in the sampled top 10') : `#${value}`; }

  private async load(organization: number, project: number, chosen: readonly string[] | null) {
    const request = ++this.request;
    this.result.set(null); this.message.set(''); this.loading.set(true);
    try {
      const response = await this.api.projectKeywordGap(organization, project, chosen ?? []);
      if (request !== this.request) return;
      const body = response.status === 200 ? readKeywordGap(response.body, project, chosen) : null;
      if (body) { this.result.set(body); this.loaded.emit(body.competitors); return; }
      this.loaded.emit(null);
      this.message.set(response.status === 400 ? MESSAGES.badRequest : response.status === 403 ? MESSAGES.forbidden
        : response.status === 404 ? MESSAGES.notFound : MESSAGES.failed);
    } catch {
      if (request === this.request) { this.loaded.emit(null); this.message.set(MESSAGES.failed); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }
}

export const keywordGapTurkish: Readonly<Record<string, string>> = {
  ...handoffTurkish,
  'Keyword gap': 'Anahtar kelime boşluğu',
  'Compares where you and the selected competitors appear in the top 10 of your tracked keywords, from the newest stored search-result sample of each. A gap is a research lead, not a confirmed opportunity.':
    'İzlenen anahtar kelimelerinizin ilk 10’unda sizin ve seçilen rakiplerin nerede göründüğünü, her kelimenin en yeni saklanan arama sonucu örnekleminden karşılaştırır. Bir boşluk, doğrulanmış bir fırsat değil, bir araştırma ipucudur.',
  'Loading the keyword gap.': 'Anahtar kelime boşluğu yükleniyor.',
  'Evidence:': 'Kanıt:', 'tracked keywords': 'izlenen anahtar kelime', 'with a sample from the last': 'son', 'days': 'günde örneği olan',
  'without a sample': 'örneği olmayan', 'with only an older sample': 'yalnızca eski örneği olan',
  'unreadable stored result rows left out': 'okunamayan saklanmış sonuç satırı dışarıda bırakıldı',
  'Overlap of keywords in the sampled top 10. The circles are not drawn to scale.': 'Örneklenen ilk 10’daki anahtar kelimelerin örtüşmesi. Daireler ölçekli çizilmemiştir.',
  'Only you (solid outline)': 'Yalnızca siz (düz çerçeve)', 'You and at least one competitor': 'Siz ve en az bir rakip',
  'Only competitors (dashed outline)': 'Yalnızca rakipler (kesikli çerçeve)', 'In no one’s sampled top 10 (not listed)': 'Hiç kimsenin örneklenen ilk 10’unda değil (listelenmez)',
  'Categories': 'Kategoriler', 'Categories overlap, so one keyword can be in several and the counts are not added up.':
    'Kategoriler örtüşür; bir anahtar kelime birkaçında birden olabilir, bu yüzden sayılar toplanmaz.',
  'Show keywords in': 'Anahtar kelimeleri göster:', 'All listed keywords': 'Listelenen tüm anahtar kelimeler',
  'Showing the first': 'İlk', 'of': '/', 'keywords; the list is capped. The counts above cover all of them.': 'anahtar kelime gösteriliyor; liste sınırlıdır. Yukarıdaki sayılar hepsini kapsar.',
  'Keyword gap rows': 'Anahtar kelime boşluğu satırları', 'Keyword': 'Anahtar kelime', 'Market': 'Pazar', 'You': 'Siz', 'Competitors': 'Rakipler',
  'Gap categories': 'Boşluk kategorileri', 'not in the sampled top 10': 'örneklenen ilk 10’da değil',
  'Tie or partial overlap: neither strong nor weak': 'Eşitlik veya kısmi örtüşme: ne güçlü ne zayıf',
  'No keyword in this category.': 'Bu kategoride anahtar kelime yok.',
  'How the keyword gap is read': 'Anahtar kelime boşluğu nasıl okunur', 'Method': 'Yöntem',
  'Missing': 'Eksik', 'Untapped': 'Kullanılmamış', 'Weak': 'Zayıf', 'Shared': 'Ortak', 'Strong': 'Güçlü', 'Unique': 'Benzersiz',
  [CATEGORY_LABELS.missing]: 'Eksik: sizin için örneklenen ilk 10’da yok, seçilen her rakip için var',
  [CATEGORY_LABELS.untapped]: 'Kullanılmamış: sizin için örneklenen ilk 10’da yok, en az bir rakip için var',
  [CATEGORY_LABELS.weak]: 'Zayıf: sizde ve bir rakipte var, sıranız her rakibinkinden daha kötü',
  [CATEGORY_LABELS.shared]: 'Ortak: sizde ve seçilen her rakipte var',
  [CATEGORY_LABELS.strong]: 'Güçlü: sizde ve bir rakipte var, sıranız her rakibinkinden daha iyi',
  [CATEGORY_LABELS.unique]: 'Benzersiz: sizde var, seçilen hiçbir rakipte yok',
  [KEYWORD_GAP_RULES[0]]: 'Bir site, bir anahtar kelimede yalnızca o kelimenin en yeni saklanan arama sonucu örnekleminin döndürülen ilk 10’unda yer alıyorsa sıralanıyor sayılır. Diğer her durum “örneklenen ilk 10’da değil” olarak okunur, asla “sıralanmıyor” olarak değil.',
  [KEYWORD_GAP_RULES[1]]: 'Kategoriler örtüşür: bir anahtar kelime birkaçında birden olabilir, bu yüzden sayıları toplanmaz.',
  [KEYWORD_GAP_RULES[2]]: 'Sıralamada eşitlik ne güçlü ne zayıftır; bu yüzden böyle bir satır bu iki kategori olmadan listelenir.',
  [KEYWORD_GAP_RULES[3]]: 'Rakipler, burada seçtiğiniz ve bu proje için yapılandırılmış rakip siteleridir; tahmin edilen siteler değildir.',
  [KEYWORD_GAP_RULES[4]]: 'Bir boşluk, doğrulanmış bir fırsat değil, bir araştırma ipucudur.',
  [REASON_TEXT.no_configured_competitors]: 'Bu proje için yapılandırılmış bir rakip site yok, bu yüzden karşılaştıracak bir şey yok. Önce rakip ekleyin. Bu, sorun olmadığı anlamına gelmez.',
  [REASON_TEXT.no_recent_samples]: 'Hiçbir izlenen anahtar kelimenin yakın tarihli saklanmış arama sonucu örneği yok. Önce sıralama takibini çalıştırın. Bu, sorun olmadığı anlamına gelmez.',
  [REASON_TEXT.too_few_sampled_keywords]: 'Bir boşluğun anlamlı olması için yakın tarihli saklanmış örneği olan çok az izlenen anahtar kelime var. En az şu kadar gerekir:',
  [MESSAGES.badRequest]: 'Yapılandırılmış rakip sitelerinden en fazla dördünü seçin.',
  [MESSAGES.forbidden]: 'Bu projenin sıralama takibi verilerine artık erişiminiz yok.',
  [MESSAGES.notFound]: 'Bu proje kullanılamıyor veya erişim iptal edildi.',
  [MESSAGES.failed]: 'Anahtar kelime boşluğu şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
};
