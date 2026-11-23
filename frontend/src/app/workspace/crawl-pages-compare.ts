import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { CompareChip, isCompareState } from './compare-chip';

/** A completed crawl the picker may offer (site-health `snapshots` + `unscored_crawls`, newest first). */
export type CrawlOption = { crawl_run_id: number; crawl_completed_at: string | null };
/** C23.1e: the page compare's choices as the Site health link holds them (`pages_base`/`pages_target`); `null` is the default. */
export type PagesLink = { base: number | null; target: number | null };
type Observation = { observation: string; status_code: number | null };
type Row = { url: string; state: string; base: Observation | null; target: Observation };
type Side = { crawl_run_id: number; crawl_completed_at: string; status: string; coverage_state: string; coverage_reasons: string[];
  pages_attempted: number; page_limit: number };
export type PagesCompare = { project_id: number; method: string; base: Side | null; target: Side; seeds_match: boolean | null;
  counts: Record<string, number>; rows: Row[] };

const METHOD = 'crawl-pages-compare-v1';
export const OBSERVATIONS = ['page', 'not_a_page', 'unknown_status', 'fetch_failed', 'not_attempted'] as const;
/** Membership states this compare can serve, in display order (improved/declined never occur for set membership). */
export const COUNTED = ['new', 'lost', 'entered', 'left', 'unchanged', 'no_baseline'] as const;
export const STATE_LABELS: Readonly<Record<string, string>> = {
  new: 'Newly found as a page', lost: 'No longer found as a page by the crawl', entered: 'Entered the crawled set',
  left: 'Left the crawled set', unchanged: 'A page in both crawls', no_baseline: 'No earlier crawl', not_comparable: 'Not comparable',
};
export const OBSERVATION_LABELS: Readonly<Record<string, string>> = {
  page: 'Page', not_a_page: 'Not a page (redirect, 404 or 410)', unknown_status: 'Unknown answer',
  fetch_failed: 'Fetch failed', not_attempted: 'Not crawled',
};
/** `diagnostics._coverage` reason codes; `job_<status>` falls back to the generic job text. */
export const REASON_LABELS: Readonly<Record<string, string>> = {
  job_partially_succeeded: 'the crawl job only partly succeeded',
  queue_remaining: 'URLs were still queued when the page limit was reached',
  sitemap_failures: 'some sitemaps could not be read',
  denied_urls: 'some sitemap URLs were refused by the crawl scope rules',
  skipped_family: 'URLs of an already well-sampled URL pattern were skipped',
  skipped_parameter_variants: 'URL variants with query parameters were skipped',
  skipped_robots: 'robots.txt disallowed some URLs',
  discovery_truncated: 'URL discovery stopped at its limit',
  page_failures: 'some page fetches failed',
};
const JOB_REASON = 'the crawl job did not fully succeed';
const OTHER_REASON = 'another coverage limit was recorded';
/** Mirrors `crawl_pages_compare.RULES` (the served rules are English only). */
export const RULES = [
  'A page is an in-scope URL (no query or fragment) that answered 2xx, or 304 reusing its earlier copy.',
  'A URL that redirected elsewhere or answered 404 or 410 is not a page in that crawl; any other answer (5xx, 429, 403 …) or a failed fetch is unknown.',
  'Newly found or no longer found only when the crawl lacking the page answered that URL with a redirect, 404 or 410, or was complete for its crawl scope with the same seed URLs as the other crawl and no unknown answer; otherwise the URL entered or left the crawled set, which says nothing about the site.',
  '“No longer found as a page by the crawl” never means the page was deleted.',
  'Without an earlier completed crawl every page reads “No earlier crawl”.',
] as const;
/** C06.2d2f: `redirected_outside_scope` pages are served as `fetch_failed` (the compare reads `error_category`). */
export const FETCH_FAILED_NOTE =
  'A failed fetch also covers a URL that redirected outside the project scope. The page it redirected to is never read or kept, so that URL reads as unknown, not as a removed page.';
export const MESSAGES = {
  notFound: 'One of these crawls can no longer be compared, for example because it was cancelled. Choose another crawl.',
  badRequest: 'Choose two different crawls from this project.',
  forbidden: 'You no longer have access to this project’s crawls.',
  failed: 'The page comparison is unavailable right now. Try again later.',
} as const;

/**
 * C04.2c: which URLs each of two crawls found as a page (`crawl-pages-compare-v1`). Membership only: "lost" is worded
 * "no longer found as a page by the crawl", entered/left say nothing about the site, and the comparison is whole-site.
 */
@Component({
  selector: 'app-crawl-pages-compare',
  imports: [CompareChip],
  template: `
    <section class="cpc" [attr.lang]="language()" aria-labelledby="cpc-title">
      <h2 id="cpc-title">{{ t("Page changes between two crawls") }}</h2>
      <p class="muted">{{ t("Compares which URLs each crawl found as a page. “No longer found as a page by the crawl” never means the page was deleted.") }}</p>
      @if (segmentName(); as seg) { <p class="field-help">{{ t("This comparison covers the whole site, not the segment shown above:") }} <span lang="">{{ seg }}</span></p> }
      @if (crawls().length < 2) {
        <p class="field-help">{{ t("Two completed crawls are needed to compare pages.") }}</p>
      } @else {
        <form class="filter-bar" (submit)="$event.preventDefault(); compare()">
          <div class="field">
            <label for="cpc-base">{{ t("Earlier crawl") }}</label>
            <select id="cpc-base" [disabled]="loading()" (change)="pick('base', +$any($event.target).value)">
              @for (item of crawls(); track item.crawl_run_id) {
                <option [value]="item.crawl_run_id" [selected]="item.crawl_run_id === baseId()">{{ crawlLabel(item) }}</option>
              }
            </select>
          </div>
          <div class="field">
            <label for="cpc-target">{{ t("Later crawl") }}</label>
            <select id="cpc-target" [disabled]="loading()" (change)="pick('target', +$any($event.target).value)">
              @for (item of crawls(); track item.crawl_run_id) {
                <option [value]="item.crawl_run_id" [selected]="item.crawl_run_id === targetId()">{{ crawlLabel(item) }}</option>
              }
            </select>
          </div>
          <button type="submit" class="cpc-submit" [disabled]="loading() || baseId() === null || baseId() === targetId()">{{ t("Compare pages") }}</button>
        </form>
        @if (loading()) { <p role="status" class="is-loading">{{ t("Comparing the pages of the two crawls.") }}</p> }
        @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
        @if (result(); as data) {
          <div class="cpc-sides">
            @for (side of sides(data); track side.label) {
              <div class="card cpc-side">
                <p class="metric-label">{{ t(side.label) }}</p>
                @if (side.summary; as s) {
                  <p><strong>{{ when(s.crawl_completed_at) }}</strong> <span class="muted">· {{ t("Crawl") }} #{{ s.crawl_run_id }}</span></p>
                  <p class="muted">{{ s.pages_attempted }} / {{ s.page_limit }} {{ t("pages attempted") }}</p>
                  @if (s.coverage_state === 'complete_for_crawl_scope') {
                    <span class="badge is-success">{{ t("Complete for the crawl scope") }}</span>
                  } @else {
                    <span class="badge is-warning">{{ t("Partial coverage") }}</span>
                    <ul class="cpc-reasons">@for (reason of s.coverage_reasons; track reason) { <li>{{ t(reasonLabel(reason)) }}</li> }</ul>
                  }
                } @else {
                  <p class="muted">{{ t("No earlier completed crawl, so no page has a baseline.") }}</p>
                }
              </div>
            }
          </div>
          @if (data.seeds_match === false) {
            <p class="field-help">{{ t("The two crawls started from different seed URLs, so a missing page is never called newly found or no longer found; it entered or left the crawled set.") }}</p>
          }
          <ul class="cpc-counts" [attr.aria-label]="t('Pages by change')">
            @for (state of counted(data); track state) {
              <li><app-compare-chip [state]="state" [label]="t(stateLabel(state)) + ': ' + (data.counts[state] ?? 0)" /></li>
            }
          </ul>
          <label class="cpc-toggle"><input type="checkbox" [checked]="showUnchanged()" (change)="showUnchanged.set($any($event.target).checked)">
            {{ t("Show pages found in both crawls") }}</label>
          @if (visibleRows(); as rows) {
            @if (rows.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Page changes')">
                <table>
                  <thead><tr><th scope="col">{{ t("URL") }}</th><th scope="col">{{ t("Change") }}</th>
                    <th scope="col">{{ t("Earlier crawl") }}</th><th scope="col">{{ t("Later crawl") }}</th></tr></thead>
                  <tbody>
                    @for (row of rows; track row.url) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.url }}</span></th>
                        <td><app-compare-chip [state]="row.state" [label]="t(stateLabel(row.state))" /></td>
                        <td>{{ observationText(row.base) }}</td>
                        <td>{{ observationText(row.target) }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else {
              <p class="empty-state">{{ t(data.rows.length ? "Every page found by either crawl was found by both." : "Neither crawl found an in-scope page.") }}</p>
            }
          }
        }
      }
      <details class="cpc-method">
        <summary>{{ t("How pages are compared") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t(fetchFailedNote) }}</p>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .cpc { display: grid; gap: var(--space-3); }
    .cpc-submit { align-self: end; }
    .cpc h2, .cpc p { margin: 0; }
    .cpc-sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: var(--space-3); }
    .cpc-side { display: grid; gap: var(--space-1); align-content: start; margin: 0; }
    .cpc-side .badge { justify-self: start; }
    .cpc-reasons { margin: 0; padding-inline-start: var(--space-5); color: var(--color-text-muted); font-size: var(--text-sm); }
    .cpc-counts { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .cpc-toggle { display: inline-flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
    table { width: 100%; }
    th[scope="row"] { min-width: 12rem; max-width: 28rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
  `,
})
export class CrawlPagesCompare {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly crawls = input<CrawlOption[]>([]);
  readonly segmentName = input<string | null>(null);
  /** C23.1e: the pair a link (or an earlier choice before a reload) names; applied only when this list holds it. */
  readonly linkedBase = input<number | null>(null);
  readonly linkedTarget = input<number | null>(null);
  /** C23.1e: compare a linked pair that resolved (only on the first list after the link opened, once per panel). */
  readonly runLinked = input(false);
  /** C23.1e: the choices as the link should hold them, after a pick or when a linked id did not resolve. */
  readonly picked = output<PagesLink>();
  readonly rules = RULES;
  readonly fetchFailedNote = FETCH_FAILED_NOTE;
  readonly method = METHOD;
  readonly base = signal<number | null>(null);
  readonly target = signal<number | null>(null);
  readonly result = signal<PagesCompare | null>(null);
  readonly loading = signal(false);
  readonly message = signal<string>('');
  readonly showUnchanged = signal(false);
  /** Defaults: the newest crawl against the one before it; a choice that left the list falls back to them. */
  readonly targetId = computed(() => this.known(this.target()) ?? this.crawls()[0]?.crawl_run_id ?? null);
  readonly baseId = computed(() => {
    const target = this.targetId(), chosen = this.known(this.base()), rows = this.crawls();
    if (chosen !== null && chosen !== target) return chosen;
    const index = rows.findIndex((row) => row.crawl_run_id === target);
    return (rows[index + 1] ?? rows.find((row) => row.crawl_run_id !== target))?.crawl_run_id ?? null;
  });
  readonly visibleRows = computed(() => {
    const data = this.result();
    return data ? data.rows.filter((row) => this.showUnchanged() || row.state !== 'unchanged') : null;
  });
  private request = 0;
  private ranLinked = false;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or crawl list drops a result that may no longer match the picker.
    effect(() => {
      this.projectId(); this.crawls();
      untracked(() => { this.request++; this.result.set(null); this.message.set(''); this.loading.set(false); this.restoreLinked(); });
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(crawlPagesTurkish, text) : text; }

  /** The explicit choices; a base the target took over (or a side on its default) stays out of the link. */
  view(): PagesLink {
    const base = this.known(this.base());
    return { base: base !== null && base === this.baseId() ? base : null, target: this.known(this.target()) };
  }

  /** A linked id is applied only when this list holds it (a base only when it differs from the target); otherwise the default stays. */
  private restoreLinked() {
    const base = this.linkedBase(), target = this.linkedTarget();
    if (base === null && target === null) return;
    if (this.known(target) !== null) this.target.set(target);
    if (this.known(base) !== null && base !== this.targetId()) this.base.set(base);
    const view = this.view();
    if (view.base !== base || view.target !== target) { this.picked.emit(view); return; }
    if (this.runLinked() && !this.ranLinked) { this.ranLinked = true; void this.compare(); }
  }

  pick(side: 'base' | 'target', value: number) {
    const other = side === 'base' ? this.targetId() : this.baseId();
    if (value === other) (side === 'base' ? this.target : this.base).set(side === 'base' ? this.baseId() : this.targetId());
    (side === 'base' ? this.base : this.target).set(value);
    this.picked.emit(this.view());
  }

  async compare() {
    const first = this.baseId(), second = this.targetId();
    if (first === null || second === null || first === second) return;
    // The list is newest first: the crawl further down is the earlier one, so "no longer found" keeps its time meaning.
    const order = this.crawls().map((item) => item.crawl_run_id);
    const [base, target] = order.indexOf(first) > order.indexOf(second) ? [first, second] : [second, first];
    const request = ++this.request, project = this.projectId();
    this.loading.set(true); this.message.set('');
    try {
      const response = await this.api.projectCrawlPagesCompare(this.organizationId(), project, target, base);
      if (request !== this.request) return;
      const body = response.status === 200 ? readPagesCompare(response.body, project, target, base) : null;
      if (body) { this.result.set(body); return; }
      this.result.set(null);
      this.message.set(response.status === 404 ? MESSAGES.notFound : response.status === 400 ? MESSAGES.badRequest
        : response.status === 403 ? MESSAGES.forbidden : MESSAGES.failed);
    } catch {
      if (request === this.request) { this.result.set(null); this.message.set(MESSAGES.failed); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  sides(data: PagesCompare) { return [{ label: 'Earlier crawl', summary: data.base }, { label: 'Later crawl', summary: data.target }]; }
  counted(data: PagesCompare) { return COUNTED.filter((state) => state !== 'no_baseline' || data.counts[state]); }
  stateLabel(state: string) { return STATE_LABELS[state] ?? STATE_LABELS['not_comparable']; }
  reasonLabel(reason: string) { return REASON_LABELS[reason] ?? (reason.startsWith('job_') ? JOB_REASON : OTHER_REASON); }

  observationText(item: Observation | null) {
    if (!item) return this.t('No earlier crawl');
    const label = this.t(OBSERVATION_LABELS[item.observation] ?? 'Unknown answer');
    return item.status_code === null ? label : `${label} · ${item.status_code}`;
  }

  crawlLabel(item: CrawlOption) {
    return item.crawl_completed_at ? `${this.when(item.crawl_completed_at)} · #${item.crawl_run_id}` : `${this.t('Crawl')} #${item.crawl_run_id}`;
  }

  when(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }

  private known(crawl: number | null) {
    return crawl !== null && this.crawls().some((item) => item.crawl_run_id === crawl) ? crawl : null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function isObservation(value: unknown): value is Observation {
  return isRecord(value) && (OBSERVATIONS as readonly unknown[]).includes(value['observation'])
    && (value['status_code'] === null || isCount(value['status_code']));
}

function isSide(value: unknown, crawl: number): value is Side {
  return isRecord(value) && value['crawl_run_id'] === crawl && typeof value['crawl_completed_at'] === 'string'
    && typeof value['status'] === 'string' && typeof value['coverage_state'] === 'string'
    && Array.isArray(value['coverage_reasons']) && value['coverage_reasons'].every((reason) => typeof reason === 'string')
    && isCount(value['pages_attempted']) && isCount(value['page_limit']);
}

/**
 * The whole answer is rejected unless it is this project's, this method's and this crawl pair's, with well-formed rows.
 * The page always sends `base`, so a served `base: null` (no baseline) is accepted only when no base was asked for.
 */
export function readPagesCompare(body: Record<string, unknown>, projectId: number, target: number, base: number | null): PagesCompare | null {
  const rows = body['rows'], counts = body['counts'], served = body['base'];
  const hasBase = served !== null;
  const baseValid = base !== null ? isSide(served, base)
    : !hasBase || (isRecord(served) && Number.isSafeInteger(served['crawl_run_id']) && isSide(served, served['crawl_run_id'] as number));
  const valid = body['project_id'] === projectId && body['method'] === METHOD && isSide(body['target'], target) && baseValid
    && (hasBase ? typeof body['seeds_match'] === 'boolean' : body['seeds_match'] === null)
    && isRecord(counts) && Object.values(counts).every(isCount)
    && Array.isArray(rows) && rows.every((row) => isRecord(row) && typeof row['url'] === 'string' && isCompareState(row['state'])
      && isObservation(row['target']) && (hasBase ? isObservation(row['base']) : row['base'] === null));
  return valid ? body as unknown as PagesCompare : null;
}

export const crawlPagesTurkish: Readonly<Record<string, string>> = {
  'Page changes between two crawls': 'İki tarama arasındaki sayfa değişimleri',
  'Compares which URLs each crawl found as a page. “No longer found as a page by the crawl” never means the page was deleted.':
    'Her taramanın hangi URL’leri sayfa olarak bulduğunu karşılaştırır. “Tarama artık sayfa olarak bulmadı” hiçbir zaman sayfanın silindiği anlamına gelmez.',
  'This comparison covers the whole site, not the segment shown above:': 'Bu karşılaştırma yukarıda gösterilen segmenti değil, tüm siteyi kapsar:',
  'Two completed crawls are needed to compare pages.': 'Sayfaları karşılaştırmak için iki tamamlanmış tarama gerekir.',
  'Earlier crawl': 'Önceki tarama', 'Later crawl': 'Sonraki tarama', 'Compare pages': 'Sayfaları karşılaştır',
  'Comparing the pages of the two crawls.': 'İki taramanın sayfaları karşılaştırılıyor.',
  'Crawl': 'Tarama', 'pages attempted': 'sayfa denendi', 'Complete for the crawl scope': 'Tarama kapsamı için eksiksiz',
  'Partial coverage': 'Kısmi kapsam', 'No earlier completed crawl, so no page has a baseline.': 'Daha önce tamamlanmış tarama yok, bu yüzden hiçbir sayfanın karşılaştırma tabanı yok.',
  'The two crawls started from different seed URLs, so a missing page is never called newly found or no longer found; it entered or left the crawled set.':
    'İki tarama farklı başlangıç URL’leriyle başladı; bu yüzden eksik bir sayfa hiçbir zaman yeni bulunan veya artık bulunmayan sayılmaz; taranan kümeye girmiş veya kümeden çıkmıştır.',
  'Pages by change': 'Değişime göre sayfalar', 'Show pages found in both crawls': 'İki taramada da bulunan sayfaları göster',
  'Page changes': 'Sayfa değişimleri', 'URL': 'URL', 'Change': 'Değişim',
  'Every page found by either crawl was found by both.': 'Taramalardan birinin bulduğu her sayfa iki taramada da bulundu.',
  'Neither crawl found an in-scope page.': 'İki tarama da kapsam içinde bir sayfa bulmadı.',
  'How pages are compared': 'Sayfalar nasıl karşılaştırılır', 'Method': 'Yöntem', 'Date unknown': 'Tarih bilinmiyor',
  'Newly found as a page': 'Yeni sayfa olarak bulundu', 'No longer found as a page by the crawl': 'Tarama artık sayfa olarak bulmadı',
  'Entered the crawled set': 'Taranan kümeye girdi', 'Left the crawled set': 'Taranan kümeden çıktı',
  'A page in both crawls': 'İki taramada da sayfa', 'No earlier crawl': 'Önceki tarama yok', 'Not comparable': 'Karşılaştırılamaz',
  'Page': 'Sayfa', 'Not a page (redirect, 404 or 410)': 'Sayfa değil (yönlendirme, 404 veya 410)', 'Unknown answer': 'Bilinmeyen yanıt',
  'Fetch failed': 'Getirme başarısız', 'Not crawled': 'Taranmadı',
  'A failed fetch also covers a URL that redirected outside the project scope. The page it redirected to is never read or kept, so that URL reads as unknown, not as a removed page.':
    'Başarısız getirme, proje kapsamı dışına yönlendiren URL’leri de kapsar. Yönlendirdiği sayfa hiç okunmaz ve saklanmaz; bu yüzden o URL kaldırılmış bir sayfa değil, bilinmeyen sayılır.',
  'the crawl job only partly succeeded': 'tarama işi yalnızca kısmen başarılı oldu',
  'URLs were still queued when the page limit was reached': 'sayfa sınırına ulaşıldığında kuyrukta hâlâ URL’ler vardı',
  'some sitemaps could not be read': 'bazı site haritaları okunamadı',
  'some sitemap URLs were refused by the crawl scope rules': 'bazı site haritası URL’leri tarama kapsamı kurallarınca reddedildi',
  'URLs of an already well-sampled URL pattern were skipped': 'zaten yeterince örneklenmiş bir URL kalıbının URL’leri atlandı',
  'URL variants with query parameters were skipped': 'sorgu parametreli URL varyantları atlandı',
  'robots.txt disallowed some URLs': 'robots.txt bazı URL’lere izin vermedi',
  'URL discovery stopped at its limit': 'URL keşfi sınırında durdu', 'some page fetches failed': 'bazı sayfa getirmeleri başarısız oldu',
  'the crawl job did not fully succeed': 'tarama işi tam olarak başarılı olmadı',
  'another coverage limit was recorded': 'başka bir kapsam sınırı kaydedildi',
  'A page is an in-scope URL (no query or fragment) that answered 2xx, or 304 reusing its earlier copy.':
    'Sayfa, 2xx veya önceki kopyasını yeniden kullanan 304 yanıtı veren, kapsam içindeki (sorgu veya parça içermeyen) bir URL’dir.',
  'A URL that redirected elsewhere or answered 404 or 410 is not a page in that crawl; any other answer (5xx, 429, 403 …) or a failed fetch is unknown.':
    'Başka yere yönlendiren veya 404 ya da 410 yanıtı veren bir URL o taramada sayfa değildir; diğer her yanıt (5xx, 429, 403 …) veya başarısız bir getirme bilinmez sayılır.',
  'Newly found or no longer found only when the crawl lacking the page answered that URL with a redirect, 404 or 410, or was complete for its crawl scope with the same seed URLs as the other crawl and no unknown answer; otherwise the URL entered or left the crawled set, which says nothing about the site.':
    'Yeni bulundu veya artık bulunmadı yalnızca sayfası olmayan tarama o URL’ye yönlendirme, 404 veya 410 ile yanıt aldığında ya da diğer taramayla aynı başlangıç URL’leriyle ve bilinmeyen yanıt olmadan tarama kapsamı için eksiksiz olduğunda denir; aksi halde URL taranan kümeye girmiş veya kümeden çıkmıştır ve bu site hakkında bir şey söylemez.',
  '“No longer found as a page by the crawl” never means the page was deleted.': '“Tarama artık sayfa olarak bulmadı” hiçbir zaman sayfanın silindiği anlamına gelmez.',
  'Without an earlier completed crawl every page reads “No earlier crawl”.': 'Daha önce tamamlanmış bir tarama yoksa her sayfa “Önceki tarama yok” olarak okunur.',
  [MESSAGES.notFound]: 'Bu taramalardan biri artık karşılaştırılamıyor; örneğin iptal edilmiş olabilir. Başka bir tarama seçin.',
  [MESSAGES.badRequest]: 'Bu projeden iki farklı tarama seçin.',
  [MESSAGES.forbidden]: 'Bu projenin taramalarına artık erişiminiz yok.',
  [MESSAGES.failed]: 'Sayfa karşılaştırması şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
};
