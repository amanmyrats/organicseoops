import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { urlId, viewQuery, writeView } from './url-state';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { CrawlOption, REASON_LABELS, crawlPagesTurkish } from './crawl-pages-compare';
import { SetupPreview } from './setup-preview';

const METHOD = 'crawl-statistics-v1';
type Row = { url: string; score: number; relative: number; inbound_links: number; outbound_links: number; depth: number | null; is_entry: boolean };
type UrlList = { pages: number; urls: string[] };
type NoInbound = { state: string; pages: number; urls: { url: string; in_sitemap: boolean }[] };
type Links = {
  coverage_state: string; entries: string[]; observed_links: number; unobserved_internal_targets: number;
  link_importance: { damping: number; rows: Row[]; rows_total: number };
  depth: { histogram: { depth: number; pages: number }[]; max_depth: number | null; unreachable: UrlList & { state: string } };
  single_inbound: UrlList; no_inbound: NoInbound;
};
/** `not_recorded` / `none_found` carry only a state; `available` / `partial` carry the rest. */
type Sitemap = { state: string; sitemap_urls?: number; truncated?: boolean; sitemap_failures?: number; crawl_budget_reached?: boolean;
  crawled_in_sitemap?: number; not_attempted?: UrlList; sitemap_not_a_page?: UrlList; crawled_not_in_sitemap?: UrlList | null };
type Canonical = { pages: number; absent: number; self: number; other_in_scope: number; outside_scope: number;
  other_examples: { url: string; canonical_url: string }[] };
type Hreflang = { pages: number; pages_with_hreflang: number; pages_without_hreflang: number; pages_without_self_reference: number;
  pages_without_x_default: number; malformed_codes: number; languages: { code: string; pages: number }[] };
type Markup = { pages: number; pages_with_markup: number; pages_without_markup: number; pages_with_invalid_syntax: number;
  pages_with_type_issues: number; pages_with_limit_observations: number; types: { type: string; pages: number }[] };
type CrawlSummary = { crawl_run_id: number; crawl_completed_at: string; status: string; coverage_state: string; coverage_reasons: string[];
  pages_attempted: number; page_limit: number };
export type CrawlStatistics = { project_id: number; method: string; crawl: CrawlSummary; pages_counted: number; links: Links; sitemap: Sitemap;
  canonical: Canonical; hreflang: Hreflang; markup: Markup; methodology: { method: string; rules: string[] } };
export type StatisticsAnswer = { project_id: number; method: string; crawl: null } | CrawlStatistics;

/** Frontend copy of `crawl_statistics.RULES` (the served rules are English only). */
export const RULES = [
  'Pages are crawled URLs that answered 2xx (or 304 reusing an earlier copy) without a failed fetch; a redirected request counts as the page it ended on.',
  'Link importance is a PageRank-style score over the internal links this crawl observed between its pages (damping 0.85, uniform start and teleport, a page without links shares its score evenly, self-links ignored). It is relative to this crawl only and is neither Google’s PageRank nor a backlink metric.',
  'Depth is the fewest observed internal links from a crawl start URL. A page that no observed link path reaches is an unreachable candidate only when the crawl was complete for its scope, otherwise it is unknown.',
  'Single-inbound and no-inbound counts use links from other crawled pages. A page with no inbound link is an orphan candidate relative to this crawl, never proof that no other page links to it.',
  'A sitemap URL is listed as not attempted when no crawled row requested or ended on it. The crawl budget may be the reason, so it is never reported as missing.',
  'Crawled pages that are absent from the sitemap are reported only when the sitemap was read in full.',
] as const;
export const MESSAGES = {
  invalid: 'Choose a valid organization and project.',
  forbidden: 'You do not have access to this project’s crawl statistics.',
  notFound: 'This crawl can no longer be shown, for example because it was cancelled. Choose another crawl.',
  failed: 'The crawl statistics are unavailable right now. Try again.',
} as const;
export const SITEMAP_STATES: Readonly<Record<string, string>> = {
  not_recorded: 'This crawl did not record a sitemap read, so no sitemap comparison is possible.',
  none_found: 'No sitemap URLs were found for this crawl.',
  available: 'The sitemap was read in full.',
  partial: 'The sitemap was only partly read, so the lists below can be incomplete.',
};
export const LINK_STATES: Readonly<Record<string, string>> = {
  unreachable_candidate: 'Unreachable candidates: the crawl was complete for its scope, but no observed link path reaches these pages.',
  orphan_candidate: 'Orphan candidates: the crawl was complete for its scope, and no other crawled page links to these pages.',
  unknown_partial_coverage: 'Unknown: this crawl covered only part of its scope, so a page listed here may be linked from a page that was not crawled.',
};
const FALLBACK_STATE = 'Unknown: this crawl covered only part of its scope, so a page listed here may be linked from a page that was not crawled.';

/**
 * C12.2: internal-link importance, depth, link structure, sitemap against crawled pages, and canonical / hreflang /
 * markup distributions for one completed crawl (`crawl-statistics-v1`). Everything is relative to that crawl's page
 * budget: importance is not Google's PageRank, unreachable and no-inbound pages are candidates, and a sitemap URL
 * without a crawled page is "not attempted", never "missing".
 */
@Component({
  selector: 'app-project-crawl-statistics',
  imports: [RouterLink, NgTemplateOutlet, SetupPreview],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="cs-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Technical checks") }}</span>
        <h1 id="cs-title">{{ t("Crawl statistics") }}</h1>
        <p class="lead">{{ t("How the pages of one crawl link to each other, how deep they sit, and how they line up with the sitemap, canonical tags, hreflang and structured data.") }}</p>
      </header>

      @if (crawls().length > 1) {
        <div class="filter-bar">
          <div class="field">
            <label for="cs-crawl">{{ t("Crawl") }}</label>
            <select id="cs-crawl" [disabled]="loading()" (change)="choose(+$any($event.target).value)">
              @for (item of crawls(); track item.crawl_run_id) {
                <option [value]="item.crawl_run_id" [selected]="item.crawl_run_id === shownCrawl()">{{ crawlLabel(item) }}</option>
              }
            </select>
          </div>
        </div>
      }
      @if (error()) {
        <p role="alert" class="alert alert-warning">{{ t(error()) }}</p>
        @if (error() === messages.failed) { <button type="button" class="button-secondary" (click)="load()">{{ t("Retry") }}</button> }
      }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading the crawl statistics.") }}</p>
      }

      @if (answer(); as data) {
        @if (!data.crawl) {
          <div class="empty-state">
            <strong>{{ t("No completed crawl yet") }}</strong>
            <span>{{ t("Statistics need a completed crawl of this website. Run the first audit to crawl it.") }}</span>
            <a class="button-link" [routerLink]="['/app/first-audit', organizationId, projectId]">{{ t("Open the first audit") }}</a>
          </div>
          <app-setup-preview shape="kpis" [language]="uiLanguage()" />
        } @else if (stats(); as s) {
          <section class="card cs-crawl" aria-labelledby="cs-crawl-title">
            <h2 id="cs-crawl-title">{{ t("This crawl") }}</h2>
            <p><strong>{{ when(s.crawl.crawl_completed_at) }}</strong> <span class="muted">· {{ t("Crawl") }} #{{ s.crawl.crawl_run_id }}</span></p>
            <p class="muted">{{ s.crawl.pages_attempted }} / {{ s.crawl.page_limit }} {{ t("pages attempted") }} · {{ s.pages_counted }} {{ t("counted as pages") }}</p>
            @if (s.crawl.coverage_state === 'complete_for_crawl_scope') {
              <span class="badge is-success">{{ t("Complete for the crawl scope") }}</span>
            } @else {
              <span class="badge is-warning">{{ t("Partial coverage") }}</span>
              <ul class="cs-reasons">@for (reason of s.crawl.coverage_reasons; track reason) { <li>{{ t(reasonLabel(reason)) }}</li> }</ul>
            }
            <p class="field-help">{{ t("Everything below describes this crawl only, up to its page limit. It is not a statement about the whole site.") }}</p>
          </section>

          @if (!s.pages_counted) {
            <p class="empty-state">{{ t("This crawl found no page that answered successfully, so there is nothing to rank or count.") }}</p>
          } @else {
            <ul class="cs-kpis" [attr.aria-label]="t('Link structure at a glance')">
              <li class="card"><span class="metric-label">{{ t("Pages counted") }}</span><strong class="cs-kpi">{{ s.pages_counted }}</strong></li>
              <li class="card"><span class="metric-label">{{ t("Observed internal links") }}</span><strong class="cs-kpi">{{ s.links.observed_links }}</strong></li>
              <li class="card"><span class="metric-label">{{ t("Deepest page (clicks)") }}</span><strong class="cs-kpi">{{ s.links.depth.max_depth ?? '—' }}</strong></li>
              <li class="card"><span class="metric-label">{{ t("Pages with one inbound link") }}</span><strong class="cs-kpi">{{ s.links.single_inbound.pages }}</strong></li>
              <li class="card"><span class="metric-label">{{ t("Pages with no inbound link") }}</span><strong class="cs-kpi">{{ s.links.no_inbound.pages }}</strong></li>
            </ul>

            <section class="cs-section" aria-labelledby="cs-importance">
              <h2 id="cs-importance">{{ t("Internal link importance") }}</h2>
              <p class="muted">{{ t("A PageRank-style score over the links this crawl observed. The top page is 100. It is relative to this crawl; it is not Google’s PageRank and not a backlink metric.") }}</p>
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Internal link importance')">
                <table>
                  <thead><tr><th scope="col">{{ t("URL") }}</th><th scope="col">{{ t("Importance (0–100)") }}</th><th scope="col">{{ t("Share of total") }}</th>
                    <th scope="col">{{ t("Inbound links") }}</th><th scope="col">{{ t("Outbound links") }}</th><th scope="col">{{ t("Depth") }}</th></tr></thead>
                  <tbody>
                    @for (row of s.links.link_importance.rows; track row.url) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.url }}</span>@if (row.is_entry) { <span class="badge cs-entry">{{ t("Start URL") }}</span> }</th>
                        <td><span class="cs-bar" aria-hidden="true"><span [style.width.%]="row.relative"></span></span> {{ number(row.relative, 1) }}</td>
                        <td>{{ percent(row.score) }}</td>
                        <td>{{ row.inbound_links }}</td>
                        <td>{{ row.outbound_links }}</td>
                        <td>{{ row.depth === null ? t("Not reached") : row.depth }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
              @if (s.links.link_importance.rows_total > s.links.link_importance.rows.length) {
                <p class="field-help">{{ t("Shown") }}: {{ s.links.link_importance.rows.length }} / {{ s.links.link_importance.rows_total }}</p>
              }
              @if (s.links.unobserved_internal_targets) {
                <p class="field-help">{{ t("Internal link targets that this crawl never fetched, so they are not ranked") }}: {{ s.links.unobserved_internal_targets }}</p>
              }
            </section>

            <section class="cs-section" aria-labelledby="cs-depth">
              <h2 id="cs-depth">{{ t("Crawl depth") }}</h2>
              <p class="muted">{{ t("The fewest observed internal links from a start URL to each page.") }}</p>
              @if (s.links.depth.histogram.length) {
                <table class="cs-histogram">
                  <caption class="visually-hidden">{{ t("Pages by crawl depth") }}</caption>
                  <thead><tr><th scope="col">{{ t("Depth") }}</th><th scope="col">{{ t("Pages") }}</th></tr></thead>
                  <tbody>
                    @for (bin of s.links.depth.histogram; track bin.depth) {
                      <tr>
                        <th scope="row">{{ bin.depth }}</th>
                        <td><span class="cs-bar" aria-hidden="true"><span [style.width.%]="barWidth(bin.pages, histogramMax())"></span></span> {{ bin.pages }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              } @else {
                <p class="empty-state">{{ t("No start URL was crawled as a page, so no depth can be measured.") }}</p>
              }
              <h3>{{ t("Pages no observed link path reaches") }}: {{ s.links.depth.unreachable.pages }}</h3>
              <p class="field-help">{{ t(linkState(s.links.depth.unreachable.state)) }}</p>
              <ng-container [ngTemplateOutlet]="urlList" [ngTemplateOutletContext]="{ $implicit: s.links.depth.unreachable }" />
            </section>

            <section class="cs-section" aria-labelledby="cs-structure">
              <h2 id="cs-structure">{{ t("Link structure") }}</h2>
              <h3>{{ t("Pages with exactly one inbound link") }}: {{ s.links.single_inbound.pages }}</h3>
              <p class="field-help">{{ t("Start URLs are not counted. A single link is a fragile path to a page.") }}</p>
              <ng-container [ngTemplateOutlet]="urlList" [ngTemplateOutletContext]="{ $implicit: s.links.single_inbound }" />
              <h3>{{ t("Pages with no inbound link") }}: {{ s.links.no_inbound.pages }}</h3>
              <p class="field-help">{{ t(linkState(s.links.no_inbound.state)) }}</p>
              @if (s.links.no_inbound.urls.length) {
                <ul class="cs-urls">
                  @for (item of s.links.no_inbound.urls; track item.url) {
                    <li><span lang="">{{ item.url }}</span> <span class="badge cs-entry">{{ t(item.in_sitemap ? "In the sitemap" : "Not in the sitemap") }}</span></li>
                  }
                </ul>
              }
            </section>

            <section class="cs-section" aria-labelledby="cs-sitemap">
              <h2 id="cs-sitemap">{{ t("Sitemap and crawled pages") }}</h2>
              <p class="muted">{{ t(sitemapState(s.sitemap.state)) }}</p>
              @if (s.sitemap.state === 'available' || s.sitemap.state === 'partial') {
                <dl class="cs-pairs">
                  <div><dt>{{ t("URLs in the sitemap") }}</dt><dd>{{ s.sitemap.sitemap_urls }}</dd></div>
                  <div><dt>{{ t("Crawled pages in the sitemap") }}</dt><dd>{{ s.sitemap.crawled_in_sitemap }}</dd></div>
                  <div><dt>{{ t("Sitemap files that could not be read") }}</dt><dd>{{ s.sitemap.sitemap_failures }}</dd></div>
                </dl>
                @if (s.sitemap.crawl_budget_reached) {
                  <p class="field-help">{{ t("The crawl reached its page budget, so sitemap URLs without a crawled page may simply not have been reached yet.") }}</p>
                }
                @if (s.sitemap.not_attempted; as list) {
                  <h3>{{ t("Sitemap URLs the crawl did not attempt") }}: {{ list.pages }}</h3>
                  <p class="field-help">{{ t("Not attempted is not the same as missing: the crawl never requested these URLs.") }}</p>
                  <ng-container [ngTemplateOutlet]="urlList" [ngTemplateOutletContext]="{ $implicit: list }" />
                }
                @if (s.sitemap.sitemap_not_a_page; as list) {
                  <h3>{{ t("Sitemap URLs that were crawled but are not pages") }}: {{ list.pages }}</h3>
                  <p class="field-help">{{ t("They redirected, answered 404 or 410, or failed to load.") }}</p>
                  <ng-container [ngTemplateOutlet]="urlList" [ngTemplateOutletContext]="{ $implicit: list }" />
                }
                @if (s.sitemap.crawled_not_in_sitemap; as list) {
                  <h3>{{ t("Crawled pages that are not in the sitemap") }}: {{ list.pages }}</h3>
                  <ng-container [ngTemplateOutlet]="urlList" [ngTemplateOutletContext]="{ $implicit: list }" />
                } @else {
                  <p class="field-help">{{ t("Crawled pages missing from the sitemap are not reported, because the sitemap was not read in full.") }}</p>
                }
              }
            </section>

            <section class="cs-section" aria-labelledby="cs-canonical">
              <h2 id="cs-canonical">{{ t("Canonical tags") }}</h2>
              <ul class="cs-kpis cs-kpis-small">
                <li class="card"><span class="metric-label">{{ t("No canonical tag") }}</span><strong class="cs-kpi">{{ s.canonical.absent }}</strong></li>
                <li class="card"><span class="metric-label">{{ t("Points to itself") }}</span><strong class="cs-kpi">{{ s.canonical.self }}</strong></li>
                <li class="card"><span class="metric-label">{{ t("Points to another page of the site") }}</span><strong class="cs-kpi">{{ s.canonical.other_in_scope }}</strong></li>
                <li class="card"><span class="metric-label">{{ t("Points outside the site") }}</span><strong class="cs-kpi">{{ s.canonical.outside_scope }}</strong></li>
              </ul>
              @if (s.canonical.other_examples.length) {
                <h3>{{ t("Pages whose canonical tag points to another page") }}</h3>
                <ul class="cs-urls">
                  @for (item of s.canonical.other_examples; track item.url) {
                    <li><span lang="">{{ item.url }}</span> → <span lang="">{{ item.canonical_url }}</span></li>
                  }
                </ul>
              }
            </section>

            <section class="cs-section" aria-labelledby="cs-hreflang">
              <h2 id="cs-hreflang">{{ t("Hreflang") }}</h2>
              @if (!s.hreflang.pages_with_hreflang) {
                <p class="empty-state">{{ t("No crawled page declares hreflang alternates.") }}</p>
              } @else {
                <dl class="cs-pairs">
                  <div><dt>{{ t("Pages with hreflang") }}</dt><dd>{{ s.hreflang.pages_with_hreflang }}</dd></div>
                  <div><dt>{{ t("Pages without hreflang") }}</dt><dd>{{ s.hreflang.pages_without_hreflang }}</dd></div>
                  <div><dt>{{ t("Pages that do not reference themselves") }}</dt><dd>{{ s.hreflang.pages_without_self_reference }}</dd></div>
                  <div><dt>{{ t("Pages without x-default") }}</dt><dd>{{ s.hreflang.pages_without_x_default }}</dd></div>
                  <div><dt>{{ t("Malformed language codes") }}</dt><dd>{{ s.hreflang.malformed_codes }}</dd></div>
                </dl>
                <ul class="cs-chips" [attr.aria-label]="t('Languages declared')">
                  @for (item of s.hreflang.languages; track item.code) { <li class="badge"><span lang="en">{{ item.code }}</span> · {{ item.pages }}</li> }
                </ul>
              }
            </section>

            <section class="cs-section" aria-labelledby="cs-markup">
              <h2 id="cs-markup">{{ t("Structured data") }}</h2>
              @if (!s.markup.pages_with_markup) {
                <p class="empty-state">{{ t("No crawled page carries structured data.") }}</p>
              } @else {
                <dl class="cs-pairs">
                  <div><dt>{{ t("Pages with markup") }}</dt><dd>{{ s.markup.pages_with_markup }}</dd></div>
                  <div><dt>{{ t("Pages without markup") }}</dt><dd>{{ s.markup.pages_without_markup }}</dd></div>
                  <div><dt>{{ t("Pages with invalid syntax") }}</dt><dd>{{ s.markup.pages_with_invalid_syntax }}</dd></div>
                  <div><dt>{{ t("Pages with type or shape issues") }}</dt><dd>{{ s.markup.pages_with_type_issues }}</dd></div>
                  <div><dt>{{ t("Pages where a read limit applied") }}</dt><dd>{{ s.markup.pages_with_limit_observations }}</dd></div>
                </dl>
                <ul class="cs-chips" [attr.aria-label]="t('Markup types')">
                  @for (item of s.markup.types; track item.type) { <li class="badge"><span lang="en">{{ item.type }}</span> · {{ item.pages }}</li> }
                </ul>
              }
            </section>
          }

          <details class="cs-method">
            <summary>{{ t("How these numbers are built") }}</summary>
            <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
            <p class="field-help">{{ t("Method") }} <code lang="en">{{ s.methodology.method }}</code>.</p>
          </details>
        }
      }

      <ng-template #urlList let-list>
        @if (list.urls.length) {
          <ul class="cs-urls">@for (url of list.urls; track url) { <li><span lang="">{{ url }}</span></li> }</ul>
          @if (list.pages > list.urls.length) { <p class="field-help">{{ t("Shown") }}: {{ list.urls.length }} / {{ list.pages }}</p> }
        }
      </ng-template>
    </section>
  `,
  styles: `
    .cs-crawl { display: grid; gap: var(--space-2); margin-bottom: var(--space-5); }
    .cs-crawl h2, .cs-crawl p, .cs-section h2, .cs-section h3, .cs-section p { margin: 0; }
    .cs-crawl .badge { justify-self: start; }
    .cs-reasons { margin: 0; padding-inline-start: var(--space-5); color: var(--color-text-muted); font-size: var(--text-sm); }
    .cs-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: var(--space-3); margin: 0 0 var(--space-6); padding: 0; list-style: none; }
    .cs-kpis .card { display: grid; gap: var(--space-1); margin: 0; align-content: start; }
    .cs-kpis-small { margin-bottom: 0; }
    .cs-kpi { font-size: var(--text-xl); font-variant-numeric: tabular-nums; }
    .cs-section { display: grid; gap: var(--space-3); margin-top: var(--space-8); }
    .cs-section h3 { font-size: var(--text-md); margin-top: var(--space-2); }
    .cs-bar { display: inline-block; width: 6rem; max-width: 40%; height: 0.5rem; vertical-align: middle; border-radius: var(--radius-sm);
      background: var(--color-surface-muted); overflow: hidden; margin-inline-end: var(--space-2); }
    .cs-bar > span { display: block; height: 100%; background: var(--color-accent); }
    .cs-entry { margin-inline-start: var(--space-2); }
    table { width: 100%; }
    th[scope="row"] { min-width: 10rem; max-width: 28rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td { font-variant-numeric: tabular-nums; }
    .cs-histogram { max-width: 32rem; }
    .cs-urls { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-5); overflow-wrap: anywhere; }
    .cs-pairs { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: var(--space-2) var(--space-5); margin: 0; }
    .cs-pairs div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-1) var(--space-3); min-width: 0; }
    .cs-pairs dt { color: var(--color-text-muted); }
    .cs-pairs dd { margin: 0; font-variant-numeric: tabular-nums; }
    .cs-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .cs-method { margin-top: var(--space-8); }
    .cs-method ul { display: grid; gap: var(--space-2); padding-inline-start: var(--space-5); }
    .visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  `,
})
export class ProjectCrawlStatistics implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(crawlStatisticsTurkish, text) : text; }
  readonly rules = RULES;
  readonly messages = MESSAGES;
  organizationId = 0;
  projectId = 0;
  private generation = 0;
  private crawlsRequest = 0;
  readonly loading = signal(false);
  readonly error = signal('');
  readonly answer = signal<StatisticsAnswer | null>(null);
  readonly stats = computed(() => { const data = this.answer(); return data && data.crawl ? data : null; });
  /** Completed crawls (site health list, newest first); the picker is hidden when that list is unavailable. */
  readonly crawls = signal<CrawlOption[]>([]);
  /** The crawl the person chose; null means "the latest", which the server resolves. */
  readonly chosen = signal<number | null>(null);
  readonly shownCrawl = computed(() => this.stats()?.crawl.crawl_run_id ?? this.chosen());
  readonly histogramMax = computed(() => Math.max(1, ...(this.stats()?.links.depth.histogram.map((bin) => bin.pages) ?? [])));

  /** C23.1: the crawl id a shared link asked for, until it loads or is replaced by a choice; a 404 for it falls back to the latest. */
  private linkedCrawl: number | null = null;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title,
              private readonly router: Router) {
    effect(() => title.setTitle(`${this.t('Crawl statistics')} — OrganicSEOOps`));
    destroy.onDestroy(() => this.generation++);
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      // The id is only a request: the server answers for this project's crawls only (a foreign or deleted id is a 404).
      this.linkedCrawl = urlId(this.route.snapshot.queryParamMap, 'crawl');
      this.chosen.set(this.linkedCrawl);
      this.crawls.set([]);
      void this.loadCrawls();
      void this.load();
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  /** The picker's list is a convenience: when it is unavailable the latest crawl still loads. */
  private async loadCrawls() {
    const request = ++this.crawlsRequest, project = this.projectId;
    try {
      const result = await this.api.projectSiteHealth(this.organizationId, project);
      if (request !== this.crawlsRequest || this.destroy.destroyed) return;
      this.crawls.set(result.status === 200 ? readCrawlOptions(result.body, project) : []);
    } catch { /* No picker. */ }
  }

  choose(crawl: number) {
    if (this.loading() || !Number.isSafeInteger(crawl) || crawl <= 0 || crawl === this.shownCrawl()) return;
    this.chosen.set(crawl); this.linkedCrawl = null;
    this.syncUrl(); void this.load();
  }

  /** The link holds the chosen crawl id only; "the latest" (no choice) leaves the key out. */
  private syncUrl() { writeView(this.router, viewQuery({ crawl: this.chosen() }), this.destroy); }

  /** One request per project and crawl; the answer must be this project's and, when asked for, this crawl's. */
  async load() {
    const generation = ++this.generation, organization = this.organizationId, project = this.projectId, crawl = this.chosen();
    this.answer.set(null); this.error.set('');
    if (![organization, project].every((id) => Number.isSafeInteger(id) && id > 0)) { this.error.set(MESSAGES.invalid); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectCrawlStatistics(organization, project, crawl ?? undefined);
      if (generation !== this.generation) return;
      const data = result.status === 200 ? readStatistics(result.body, project, crawl) : null;
      if (!data && result.status === 404 && crawl !== null && crawl === this.linkedCrawl) {
        // A stale or foreign linked crawl: show the latest one instead and drop the id from the address.
        this.linkedCrawl = null; this.chosen.set(null); this.syncUrl();
        void this.load();
        return;
      }
      if (!data) {
        this.error.set(result.status === 403 ? MESSAGES.forbidden : result.status === 404 && crawl !== null ? MESSAGES.notFound
          : result.status === 404 ? MESSAGES.forbidden : MESSAGES.failed);
        return;
      }
      this.answer.set(data);
    } catch {
      if (generation === this.generation) this.error.set(MESSAGES.failed);
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  reasonLabel(reason: string) {
    return REASON_LABELS[reason] ?? (reason.startsWith('job_') ? 'the crawl job did not fully succeed' : 'another coverage limit was recorded');
  }
  linkState(state: string) { return LINK_STATES[state] ?? FALLBACK_STATE; }
  sitemapState(state: string) { return SITEMAP_STATES[state] ?? SITEMAP_STATES['partial']; }
  barWidth(value: number, max: number) { return Math.round(value / max * 100); }
  number(value: number, digits: number) {
    return new Intl.NumberFormat(this.locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  }
  percent(fraction: number) {
    return new Intl.NumberFormat(this.locale(), { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(fraction);
  }
  locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }
  crawlLabel(item: CrawlOption) {
    return item.crawl_completed_at ? `${this.when(item.crawl_completed_at)} · #${item.crawl_run_id}` : `${this.t('Crawl')} #${item.crawl_run_id}`;
  }
  when(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const hasCounts = (value: unknown, keys: readonly string[]) => isRecord(value) && keys.every((key) => isCount(value[key]));
const isList = (value: unknown) => isRecord(value) && isCount(value['pages']) && isTexts(value['urls']);
const isScore = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

/** The crawls the picker offers, from the site health list; anything malformed leaves the picker out. */
export function readCrawlOptions(body: Record<string, unknown>, projectId: number): CrawlOption[] {
  if (body['project_id'] !== projectId || !Array.isArray(body['snapshots']) || !Array.isArray(body['unscored_crawls'])) return [];
  const seen = new Set<number>(), rows: CrawlOption[] = [];
  for (const item of [...body['snapshots'], ...body['unscored_crawls']]) {
    if (!isRecord(item) || !isId(item['crawl_run_id']) || !(item['crawl_completed_at'] === null || isText(item['crawl_completed_at']))) return [];
    if (seen.has(item['crawl_run_id'])) continue;
    seen.add(item['crawl_run_id']);
    rows.push({ crawl_run_id: item['crawl_run_id'], crawl_completed_at: item['crawl_completed_at'] });
  }
  const time = (item: CrawlOption) => (item.crawl_completed_at ? Date.parse(item.crawl_completed_at) : NaN) || 0;
  return rows.sort((a, b) => time(b) - time(a) || b.crawl_run_id - a.crawl_run_id);
}

function isLinks(value: unknown): value is Links {
  if (!isRecord(value)) return false;
  const importance = value['link_importance'], depth = value['depth'], noInbound = value['no_inbound'];
  return isText(value['coverage_state']) && isTexts(value['entries']) && isCount(value['observed_links']) && isCount(value['unobserved_internal_targets'])
    && isRecord(importance) && isCount(importance['rows_total']) && Array.isArray(importance['rows'])
    && importance['rows'].every((row) => isRecord(row) && isText(row['url']) && typeof row['score'] === 'number' && Number.isFinite(row['score'])
      && isScore(row['relative']) && isCount(row['inbound_links']) && isCount(row['outbound_links'])
      && (row['depth'] === null || isCount(row['depth'])) && typeof row['is_entry'] === 'boolean')
    && isRecord(depth) && Array.isArray(depth['histogram'])
    && depth['histogram'].every((bin) => isRecord(bin) && isCount(bin['depth']) && isCount(bin['pages']))
    && (depth['max_depth'] === null || isCount(depth['max_depth']))
    && isRecord(depth['unreachable']) && isText(depth['unreachable']['state']) && isList(depth['unreachable'])
    && isList(value['single_inbound'])
    && isRecord(noInbound) && isText(noInbound['state']) && isCount(noInbound['pages']) && Array.isArray(noInbound['urls'])
    && noInbound['urls'].every((item) => isRecord(item) && isText(item['url']) && typeof item['in_sitemap'] === 'boolean');
}

function isSitemap(value: unknown): value is Sitemap {
  if (!isRecord(value) || !isText(value['state'])) return false;
  if (value['state'] === 'not_recorded' || value['state'] === 'none_found') return true;
  return (value['state'] === 'available' || value['state'] === 'partial') && isCount(value['sitemap_urls'])
    && typeof value['truncated'] === 'boolean' && isCount(value['sitemap_failures']) && typeof value['crawl_budget_reached'] === 'boolean'
    && isCount(value['crawled_in_sitemap']) && isList(value['not_attempted']) && isList(value['sitemap_not_a_page'])
    && (value['crawled_not_in_sitemap'] === null || isList(value['crawled_not_in_sitemap']));
}

/**
 * The whole answer is rejected unless it is this project's and this method's and, when a crawl was asked for, that
 * crawl's; the "no crawl yet" answer is accepted only when no crawl was asked for.
 */
export function readStatistics(body: Record<string, unknown>, projectId: number, crawl: number | null): StatisticsAnswer | null {
  if (body['project_id'] !== projectId || body['method'] !== METHOD) return null;
  const summary = body['crawl'];
  if (summary === null) return crawl === null ? body as unknown as StatisticsAnswer : null;
  const canonical = body['canonical'], hreflang = body['hreflang'], markup = body['markup'], methodology = body['methodology'];
  const valid = isRecord(summary) && isId(summary['crawl_run_id']) && (crawl === null || summary['crawl_run_id'] === crawl)
    && isText(summary['crawl_completed_at']) && isText(summary['status']) && isText(summary['coverage_state']) && isTexts(summary['coverage_reasons'])
    && isCount(summary['pages_attempted']) && isCount(summary['page_limit']) && isCount(body['pages_counted'])
    && isLinks(body['links']) && isSitemap(body['sitemap'])
    && isRecord(canonical) && hasCounts(canonical, ['pages', 'absent', 'self', 'other_in_scope', 'outside_scope']) && Array.isArray(canonical['other_examples'])
    && canonical['other_examples'].every((item) => isRecord(item) && isText(item['url']) && isText(item['canonical_url']))
    && isRecord(hreflang) && hasCounts(hreflang, ['pages', 'pages_with_hreflang', 'pages_without_hreflang', 'pages_without_self_reference',
      'pages_without_x_default', 'malformed_codes']) && Array.isArray(hreflang['languages'])
    && hreflang['languages'].every((item) => isRecord(item) && isText(item['code']) && isCount(item['pages']))
    && isRecord(markup) && hasCounts(markup, ['pages', 'pages_with_markup', 'pages_without_markup', 'pages_with_invalid_syntax',
      'pages_with_type_issues', 'pages_with_limit_observations']) && Array.isArray(markup['types'])
    && markup['types'].every((item) => isRecord(item) && isText(item['type']) && isCount(item['pages']))
    && isRecord(methodology) && isText(methodology['method']);
  return valid ? body as unknown as StatisticsAnswer : null;
}

export const crawlStatisticsTurkish: Readonly<Record<string, string>> = {
  ...crawlPagesTurkish,
  'Return to project dashboard': 'Proje panosuna dön', 'Technical checks': 'Teknik kontroller', 'Crawl statistics': 'Tarama istatistikleri',
  'How the pages of one crawl link to each other, how deep they sit, and how they line up with the sitemap, canonical tags, hreflang and structured data.':
    'Bir taramanın sayfalarının birbirine nasıl bağlandığı, ne kadar derinde olduğu ve site haritası, canonical etiketleri, hreflang ve yapılandırılmış veriyle nasıl örtüştüğü.',
  'Retry': 'Yeniden dene', 'Loading the crawl statistics.': 'Tarama istatistikleri yükleniyor.',
  'No completed crawl yet': 'Henüz tamamlanmış tarama yok',
  'Statistics need a completed crawl of this website. Run the first audit to crawl it.': 'İstatistikler için bu web sitesinin tamamlanmış bir taraması gerekir. Taramak için ilk denetimi çalıştırın.',
  'Open the first audit': 'İlk denetimi aç', 'This crawl': 'Bu tarama', 'counted as pages': 'sayfa olarak sayıldı',
  'Everything below describes this crawl only, up to its page limit. It is not a statement about the whole site.':
    'Aşağıdaki her şey yalnızca bu taramayı, sayfa sınırına kadar anlatır. Tüm site hakkında bir iddia değildir.',
  'This crawl found no page that answered successfully, so there is nothing to rank or count.': 'Bu tarama başarıyla yanıt veren hiçbir sayfa bulmadı; bu yüzden sıralanacak veya sayılacak bir şey yok.',
  'Link structure at a glance': 'Bağlantı yapısına kısa bakış', 'Pages counted': 'Sayılan sayfalar', 'Observed internal links': 'Gözlenen iç bağlantılar',
  'Deepest page (clicks)': 'En derin sayfa (tıklama)', 'Pages with one inbound link': 'Tek gelen bağlantılı sayfalar', 'Pages with no inbound link': 'Gelen bağlantısı olmayan sayfalar',
  'Internal link importance': 'İç bağlantı önemi',
  'A PageRank-style score over the links this crawl observed. The top page is 100. It is relative to this crawl; it is not Google’s PageRank and not a backlink metric.':
    'Bu taramanın gözlemlediği bağlantılar üzerinden PageRank tarzı bir puan. En üstteki sayfa 100’dür. Bu taramaya göredir; Google’ın PageRank’i veya bir geri bağlantı ölçütü değildir.',
  'URL': 'URL', 'Importance (0–100)': 'Önem (0–100)', 'Share of total': 'Toplamdaki pay', 'Inbound links': 'Gelen bağlantılar', 'Outbound links': 'Giden bağlantılar',
  'Depth': 'Derinlik', 'Start URL': 'Başlangıç URL’si', 'Not reached': 'Ulaşılamadı', 'Shown': 'Gösterilen',
  'Internal link targets that this crawl never fetched, so they are not ranked': 'Bu taramanın hiç getirmediği, bu yüzden sıralanmayan iç bağlantı hedefleri',
  'Crawl depth': 'Tarama derinliği', 'The fewest observed internal links from a start URL to each page.': 'Bir başlangıç URL’sinden her sayfaya gözlenen en az iç bağlantı sayısı.',
  'Pages by crawl depth': 'Tarama derinliğine göre sayfalar', 'Pages': 'Sayfalar',
  'No start URL was crawled as a page, so no depth can be measured.': 'Hiçbir başlangıç URL’si sayfa olarak taranmadı; bu yüzden derinlik ölçülemiyor.',
  'Pages no observed link path reaches': 'Gözlenen hiçbir bağlantı yolunun ulaşmadığı sayfalar',
  'Link structure': 'Bağlantı yapısı', 'Pages with exactly one inbound link': 'Tam olarak bir gelen bağlantılı sayfalar',
  'Start URLs are not counted. A single link is a fragile path to a page.': 'Başlangıç URL’leri sayılmaz. Tek bir bağlantı, bir sayfaya giden kırılgan bir yoldur.',
  'In the sitemap': 'Site haritasında', 'Not in the sitemap': 'Site haritasında değil',
  'Sitemap and crawled pages': 'Site haritası ve taranan sayfalar', 'URLs in the sitemap': 'Site haritasındaki URL’ler',
  'Crawled pages in the sitemap': 'Site haritasındaki taranan sayfalar', 'Sitemap files that could not be read': 'Okunamayan site haritası dosyaları',
  'The crawl reached its page budget, so sitemap URLs without a crawled page may simply not have been reached yet.':
    'Tarama sayfa bütçesine ulaştı; bu yüzden taranmış sayfası olmayan site haritası URL’lerine henüz ulaşılmamış olabilir.',
  'Sitemap URLs the crawl did not attempt': 'Taramanın denemediği site haritası URL’leri',
  'Not attempted is not the same as missing: the crawl never requested these URLs.': 'Denenmedi, eksik demek değildir: tarama bu URL’leri hiç istemedi.',
  'Sitemap URLs that were crawled but are not pages': 'Taranan ama sayfa olmayan site haritası URL’leri',
  'They redirected, answered 404 or 410, or failed to load.': 'Yönlendirdiler, 404 veya 410 yanıtı verdiler ya da yüklenemediler.',
  'Crawled pages that are not in the sitemap': 'Site haritasında olmayan taranan sayfalar',
  'Crawled pages missing from the sitemap are not reported, because the sitemap was not read in full.':
    'Site haritası tam okunmadığı için, site haritasında bulunmayan taranan sayfalar raporlanmaz.',
  'Canonical tags': 'Canonical etiketleri', 'No canonical tag': 'Canonical etiketi yok', 'Points to itself': 'Kendini gösterir',
  'Points to another page of the site': 'Sitenin başka bir sayfasını gösterir', 'Points outside the site': 'Site dışını gösterir',
  'Pages whose canonical tag points to another page': 'Canonical etiketi başka bir sayfayı gösteren sayfalar',
  'Hreflang': 'Hreflang', 'No crawled page declares hreflang alternates.': 'Taranan hiçbir sayfa hreflang alternatifi bildirmiyor.',
  'Pages with hreflang': 'Hreflang’li sayfalar', 'Pages without hreflang': 'Hreflang’siz sayfalar',
  'Pages that do not reference themselves': 'Kendine başvurmayan sayfalar', 'Pages without x-default': 'x-default’suz sayfalar',
  'Malformed language codes': 'Hatalı dil kodları', 'Languages declared': 'Bildirilen diller',
  'Structured data': 'Yapılandırılmış veri', 'No crawled page carries structured data.': 'Taranan hiçbir sayfada yapılandırılmış veri yok.',
  'Pages with markup': 'İşaretlemeli sayfalar', 'Pages without markup': 'İşaretlemesiz sayfalar', 'Pages with invalid syntax': 'Geçersiz söz dizimli sayfalar',
  'Pages with type or shape issues': 'Tür veya yapı sorunlu sayfalar', 'Pages where a read limit applied': 'Okuma sınırı uygulanan sayfalar',
  'Markup types': 'İşaretleme türleri', 'How these numbers are built': 'Bu sayılar nasıl oluşturulur',
  'Pages are crawled URLs that answered 2xx (or 304 reusing an earlier copy) without a failed fetch; a redirected request counts as the page it ended on.':
    'Sayfalar, başarısız getirme olmadan 2xx (veya önceki kopyayı yeniden kullanan 304) yanıtı veren taranmış URL’lerdir; yönlendirilen bir istek, vardığı sayfa sayılır.',
  'Link importance is a PageRank-style score over the internal links this crawl observed between its pages (damping 0.85, uniform start and teleport, a page without links shares its score evenly, self-links ignored). It is relative to this crawl only and is neither Google’s PageRank nor a backlink metric.':
    'Bağlantı önemi, bu taramanın sayfaları arasında gözlemlediği iç bağlantılar üzerinden hesaplanan PageRank tarzı bir puandır (sönümleme 0,85, eşit başlangıç ve ışınlanma, bağlantısı olmayan sayfa puanını eşit paylaştırır, kendine bağlantılar yok sayılır). Yalnızca bu taramaya göredir; Google’ın PageRank’i veya bir geri bağlantı ölçütü değildir.',
  'Depth is the fewest observed internal links from a crawl start URL. A page that no observed link path reaches is an unreachable candidate only when the crawl was complete for its scope, otherwise it is unknown.':
    'Derinlik, bir tarama başlangıç URL’sinden gözlenen en az iç bağlantı sayısıdır. Gözlenen hiçbir bağlantı yolunun ulaşmadığı sayfa, yalnızca tarama kapsamı için eksiksiz olduğunda ulaşılamaz adayıdır; aksi halde bilinmez.',
  'Single-inbound and no-inbound counts use links from other crawled pages. A page with no inbound link is an orphan candidate relative to this crawl, never proof that no other page links to it.':
    'Tek gelen ve gelen bağlantısız sayıları, taranan diğer sayfalardan gelen bağlantıları kullanır. Gelen bağlantısı olmayan sayfa bu taramaya göre yetim adayıdır; başka hiçbir sayfanın ona bağlanmadığının kanıtı değildir.',
  'A sitemap URL is listed as not attempted when no crawled row requested or ended on it. The crawl budget may be the reason, so it is never reported as missing.':
    'Hiçbir taranan satır bir site haritası URL’sini istemediyse veya o URL’de bitmediyse “denenmedi” olarak listelenir. Sebep tarama bütçesi olabilir; bu yüzden asla eksik diye raporlanmaz.',
  'Crawled pages that are absent from the sitemap are reported only when the sitemap was read in full.':
    'Site haritasında bulunmayan taranan sayfalar yalnızca site haritası tam okunduğunda raporlanır.',
  [MESSAGES.invalid]: 'Geçerli bir kuruluş ve proje seçin.',
  [MESSAGES.forbidden]: 'Bu projenin tarama istatistiklerine erişiminiz yok.',
  [MESSAGES.notFound]: 'Bu tarama artık gösterilemiyor; örneğin iptal edilmiş olabilir. Başka bir tarama seçin.',
  [MESSAGES.failed]: 'Tarama istatistikleri şu anda kullanılamıyor. Yeniden deneyin.',
  [SITEMAP_STATES['not_recorded']]: 'Bu tarama bir site haritası okuması kaydetmedi; bu yüzden site haritası karşılaştırması yapılamıyor.',
  [SITEMAP_STATES['none_found']]: 'Bu tarama için site haritası URL’si bulunamadı.',
  [SITEMAP_STATES['available']]: 'Site haritası tam okundu.',
  [SITEMAP_STATES['partial']]: 'Site haritası yalnızca kısmen okundu; bu yüzden aşağıdaki listeler eksik olabilir.',
  [LINK_STATES['unreachable_candidate']]: 'Ulaşılamaz adayları: tarama kapsamı için eksiksizdi ama gözlenen hiçbir bağlantı yolu bu sayfalara ulaşmıyor.',
  [LINK_STATES['orphan_candidate']]: 'Yetim adayları: tarama kapsamı için eksiksizdi ve taranan başka hiçbir sayfa bu sayfalara bağlanmıyor.',
  [LINK_STATES['unknown_partial_coverage']]: 'Bilinmiyor: bu tarama kapsamının yalnızca bir kısmını taradı; burada listelenen bir sayfaya taranmamış bir sayfadan bağlantı verilmiş olabilir.',
};
