import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { urlChoice, viewQuery, writeView } from './url-state';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { briefQuery, trackQuery } from './keyword-handoff';
import { ClusterChoice, KeywordClusterReviews } from './keyword-cluster-reviews';
import { ProviderMetric } from './provider-metric';
import { SetupPreview } from './setup-preview';

const METHOD = 'keyword-clusters-v1';
export const DEFAULT_MIN_SHARED = 3;
export const SHARED_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
export const DEVICES = ['desktop', 'mobile'] as const;
export const PRESETS = ['balanced', 'commercial', 'volume'] as const;

type Member = { keyword: string; is_hub: boolean; shared_with_hub: number; results: number; ranks_in_top_10: boolean; observed_at: string;
  search_volume: number | null; keyword_difficulty: number | null; cpc_usd: string | null; provider_collected_at: string | null };
type Metrics = { members: number; members_with_volume: number; volume_total: number | null;
  difficulty: { hub: number | null; max: number | null; volume_weighted_mean: string | null };
  cpc_usd_max: string | null; traffic_potential: string | null; traffic_potential_reason: string | null; commercial_value_usd: string | null };
export type AiReview = { review_id: number; label: string; state: string; language: string; name: string; intents: string[];
  roles: { keyword: string; role: string }[]; reviewed_at: string };
export type Cluster = { cluster_id: string; hub: { keyword: string }; size: number; singleton: boolean; observed_from: string; observed_to: string;
  common_urls: { url: string; keywords: number; own: boolean }[]; common_urls_total: number; members: Member[]; members_truncated: boolean;
  metrics: Metrics; score: string | null; ai_reviews: AiReview[] };
type TooFew = { keyword: string; results: number; observed_at: string };
export type Market = { location_code: number; language_code: string; device: string; keywords_sampled: number; clusters_total: number;
  multi_keyword_clusters: number; clusters: Cluster[]; clusters_truncated: boolean; too_few_results: TooFew[]; too_few_results_total: number };
export type NotSampled = { keyword: string; location_code: number; language_code: string; device: string };
export type KeywordClusters = { project_id: number; method: string; min_shared: number; device: string | null; preset: string | null;
  markets: Market[]; not_sampled: NotSampled[]; not_sampled_total: number;
  sources: { jobs_scanned: number; jobs_scan_truncated: boolean; jobs_skipped_malformed: number; provider_jobs_used: number };
  ctr_table_reason: string | null; methodology: { method: string; rules: string[] } };
export type Filters = { minShared: number; device: string; preset: string };

/** Frontend copy of `keyword_clusters.RULES` (the served rules are English only). */
export const RULES = [
  'Keywords are grouped only when their stored Google top-10 organic results share URLs; only each keyword’s newest stored SERP is used and only SERPs of the same location, language and device are compared.',
  'Two keywords are related when their top 10 share at least the chosen number of URLs; the same page means the same scheme and host (case-insensitive), path and query.',
  'A cluster is a hub plus every unassigned keyword related to it, so every member shares at least that many URLs with the hub. Hubs are taken by most related keywords first, then keyword text, so related keywords never chain into one large group and the result does not depend on input order.',
  'A keyword whose SERP has fewer results than the chosen number cannot be related to any keyword and is listed separately, as are tracked keywords with no stored SERP yet; a keyword with enough results but no related keyword is a cluster of one.',
  'SERPs are provider samples taken on the dates shown, not a universal or personalized ranking. Shared URLs show that Google answers the keywords with the same pages, not that the keywords have the same intent.',
  'Search volume, keyword difficulty and CPC are DataForSEO estimates read from this project’s stored keyword discovery jobs (the newest job’s row per keyword, location and language, collection date shown). A keyword without one is unknown, never 0, and the provider’s difficulty is its own 0–100 top-10 scale, not ours.',
  'Volume total = the sum of the known member volumes. Difficulty = the provider’s value for the hub, the highest member value, and the volume-weighted mean over members that have both a volume and a difficulty.',
  'Traffic potential = the sum of member volume × the operator CTR table’s position-1 rate: estimated monthly clicks if the cluster’s page ranked first for every member. It is a CTR-model estimate, not a forecast. Commercial value = the sum of volume × CPC over members that have both: the provider’s ad-market value, not organic revenue.',
  'Presets only reorder clusters: volume = volume total; commercial = commercial value; balanced = traffic potential × (100 − mean difficulty) / 100. A cluster whose score is unknown comes after all scored ones in the default order.',
  'The hub keyword is each cluster’s label. An AI-drafted name, search intents and pillar/subpage roles are shown beside it, labelled as AI-drafted, only after an owner or admin approved them for this shared-URL count and only while the cluster’s keywords stay the same.',
] as const;
export const MESSAGES = {
  invalid: 'Choose a valid organization and project.',
  forbidden: 'You do not have access to this project’s keyword clusters.',
  failed: 'The keyword clusters are unavailable right now. Try again.',
} as const;
export const PRESET_HELP: Readonly<Record<string, string>> = {
  '': 'Default order: biggest clusters first.',
  balanced: 'Balanced: traffic potential × (100 − mean difficulty) / 100. Clusters without volume or difficulty come last.',
  commercial: 'Commercial: the provider’s ad-market value (volume × CPC). Clusters without volume and CPC come last.',
  volume: 'Volume: the sum of the known member search volumes. Clusters without any volume come last.',
};
export const PRESET_LABELS: Readonly<Record<string, string>> = {
  '': 'Default (biggest first)', balanced: 'Balanced', commercial: 'Commercial', volume: 'Search volume',
};
export const DEVICE_LABELS: Readonly<Record<string, string>> = { '': 'All devices', desktop: 'Desktop', mobile: 'Mobile' };
export const CTR_REASONS: Readonly<Record<string, string>> = {
  ctr_table_missing: 'No click-through-rate table is set up, so traffic potential cannot be estimated.',
  ctr_table_invalid: 'The click-through-rate table has no position-1 rate, so traffic potential cannot be estimated.',
  no_volumes: 'No member has a provider search volume yet, so traffic potential cannot be estimated.',
};
export const INTENT_LABELS: Readonly<Record<string, string>> = {
  informational: 'Informational', commercial: 'Commercial', navigational: 'Navigational', transactional: 'Transactional', local: 'Local',
};
export const ROLE_LABELS: Readonly<Record<string, string>> = { pillar: 'Pillar page', subpage: 'Subpage' };

/**
 * C13.3a: the project's keyword clusters (`keyword-clusters-v1`), read-only. Clusters group keywords whose stored Google
 * top 10 share URLs; the hub keyword is the label. Volume, difficulty and CPC are provider estimates, traffic potential
 * is a CTR-model estimate, and an AI-drafted name appears only after an owner or admin approved it.
 */
@Component({
  selector: 'app-project-keyword-clusters',
  imports: [RouterLink, KeywordClusterReviews, ProviderMetric, SetupPreview],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="kc-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Market research") }}</span>
        <h1 id="kc-title">{{ t("Keyword clusters") }}</h1>
        <p class="lead">{{ t("Keywords that Google answers with the same pages, grouped from the search results already stored for this project.") }}</p>
      </header>

      <form class="filter-bar" (submit)="$event.preventDefault()" [attr.aria-label]="t('Cluster filters')">
        <div class="field">
          <label for="kc-shared">{{ t("Shared pages needed") }}</label>
          <select id="kc-shared" [disabled]="loading()" (change)="setShared(+$any($event.target).value)">
            @for (count of sharedOptions; track count) { <option [value]="count" [selected]="count === filters().minShared">{{ count }}</option> }
          </select>
          <span class="field-help">{{ t("How many of the top 10 results two keywords must share to be grouped.") }}</span>
        </div>
        <div class="field">
          <label for="kc-device">{{ t("Device") }}</label>
          <select id="kc-device" [disabled]="loading()" (change)="setDevice($any($event.target).value)">
            @for (item of deviceOptions; track item) { <option [value]="item" [selected]="item === filters().device">{{ t(deviceLabel(item)) }}</option> }
          </select>
        </div>
        <div class="field">
          <label for="kc-preset">{{ t("Sort by") }}</label>
          <select id="kc-preset" [disabled]="loading()" (change)="setPreset($any($event.target).value)">
            @for (item of presetOptions; track item) { <option [value]="item" [selected]="item === filters().preset">{{ t(presetLabel(item)) }}</option> }
          </select>
          <span class="field-help">{{ t(presetHelp()) }}</span>
        </div>
      </form>

      @if (error()) {
        <p role="alert" class="alert alert-warning">{{ t(error()) }}</p>
        @if (error() === messages.failed) { <button type="button" class="button-secondary" (click)="load()">{{ t("Retry") }}</button> }
      }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading the keyword clusters.") }}</p>
      }

      @if (answer(); as data) {
        @if (!data.markets.length && !data.not_sampled_total) {
          <div class="empty-state">
            <strong>{{ t("No stored search results yet") }}</strong>
            <span>{{ t("Clusters need stored Google results for your keywords. Track keywords to collect them.") }}</span>
            <a class="button-link" [routerLink]="['/app/rank-tracking', organizationId, projectId]">{{ t("Open rank tracking") }}</a>
          </div>
          <app-setup-preview shape="clusters" [language]="uiLanguage()" />
        } @else {
          <ul class="kc-kpis" [attr.aria-label]="t('Clusters at a glance')">
            <li class="card"><span class="metric-label">{{ t("Markets") }}</span><strong class="kc-kpi">{{ data.markets.length }}</strong></li>
            <li class="card"><span class="metric-label">{{ t("Keywords sampled") }}</span><strong class="kc-kpi">{{ sampled() }}</strong></li>
            <li class="card"><span class="metric-label">{{ t("Clusters of 2 or more") }}</span><strong class="kc-kpi">{{ multi() }}</strong></li>
            <li class="card"><span class="metric-label">{{ t("Tracked, no results yet") }}</span><strong class="kc-kpi">{{ data.not_sampled_total }}</strong></li>
          </ul>

          <p class="field-help">
            {{ t("Built from") }} {{ data.sources.jobs_scanned }} {{ t("stored search result jobs") }}
            @if (data.sources.provider_jobs_used) { · {{ data.sources.provider_jobs_used }} {{ t("keyword discovery jobs for provider figures") }} }
          </p>
          @if (data.sources.jobs_scan_truncated) {
            <p class="alert alert-warning" role="status">{{ t("Only the newest stored search results were read, so older keywords may be missing.") }}</p>
          }
          @if (data.sources.jobs_skipped_malformed) {
            <p class="alert alert-warning" role="status">{{ data.sources.jobs_skipped_malformed }} {{ t("stored search results could not be read and were skipped.") }}</p>
          }
          @if (data.ctr_table_reason) { <p class="field-help">{{ t(ctrReason(data.ctr_table_reason)) }}</p> }

          @for (market of data.markets; track marketKey(market)) {
            <section class="kc-market" [attr.aria-labelledby]="'kc-market-' + $index">
              <h2 [id]="'kc-market-' + $index">{{ t("Location") }} {{ market.location_code }} · <span lang="en">{{ market.language_code }}</span> · {{ t(deviceLabel(market.device)) }}</h2>
              <p class="muted">{{ market.keywords_sampled }} {{ t("keywords sampled") }} · {{ market.clusters_total }} {{ t("clusters") }} ({{ market.multi_keyword_clusters }} {{ t("with 2 or more keywords") }})</p>
              @if (market.clusters_truncated) {
                <p class="field-help">{{ t("Shown") }}: {{ market.clusters.length }} / {{ market.clusters_total }}</p>
              }

              <ul class="kc-clusters">
                @for (cluster of market.clusters; track cluster.cluster_id) {
                  <li>
                    <article class="card kc-cluster" [attr.aria-labelledby]="'kc-cluster-' + cluster.cluster_id">
                      <header>
                        <h3 [id]="'kc-cluster-' + cluster.cluster_id"><span lang="">{{ cluster.hub.keyword }}</span></h3>
                        <span class="badge">{{ cluster.singleton ? t("Single keyword") : cluster.size + " " + t("keywords") }}</span>
                        @if (data.preset) {
                          <span class="badge is-info">{{ t("Score") }}: {{ cluster.score === null ? t("Unknown") : number(cluster.score, 1) }}</span>
                        }
                      </header>
                      <p class="field-help">{{ t("The hub keyword is the label.") }} {{ t("Results observed") }} {{ day(cluster.observed_from) }}@if (cluster.observed_to !== cluster.observed_from) { – {{ day(cluster.observed_to) }} }</p>

                      @for (review of cluster.ai_reviews; track review.review_id) {
                        <div class="kc-ai" role="group" [attr.aria-label]="t('AI-drafted suggestion')">
                          <p><span class="badge is-info">{{ t("AI-drafted") }}</span> <span class="badge is-success">{{ t("Approved") }}</span>
                            <strong [attr.lang]="review.language">{{ review.name }}</strong></p>
                          <ul class="kc-chips" [attr.aria-label]="t('Search intents')">
                            @for (intent of review.intents; track intent) { <li class="badge">{{ t(intentLabel(intent)) }}</li> }
                          </ul>
                          @if (review.roles.length) {
                            <ul class="kc-roles">
                              @for (role of review.roles; track role.keyword) { <li><span lang="">{{ role.keyword }}</span>: {{ t(roleLabel(role.role)) }}</li> }
                            </ul>
                          }
                          <p class="field-help">{{ t("Drafted by AI from the keywords and market above, and approved by an owner or admin on") }} {{ day(review.reviewed_at) }}.</p>
                        </div>
                      }

                      <dl class="kc-pairs">
                        <div><dt>{{ t("Search volume (provider estimate)") }}</dt>
                          <dd>{{ cluster.metrics.volume_total === null ? '—' : number(cluster.metrics.volume_total, 0) }}
                            <span class="muted">({{ cluster.metrics.members_with_volume }} / {{ cluster.metrics.members }} {{ t("keywords have a volume") }})</span></dd></div>
                        <div><dt>{{ t("Hub keyword difficulty (provider)") }}</dt><dd>{{ cluster.metrics.difficulty.hub ?? '—' }}</dd></div>
                        <div><dt>{{ t("Highest keyword difficulty (provider)") }}</dt><dd>{{ cluster.metrics.difficulty.max ?? '—' }}</dd></div>
                        <div><dt>{{ t("Volume-weighted difficulty (provider)") }}</dt>
                          <dd>{{ cluster.metrics.difficulty.volume_weighted_mean === null ? '—' : number(cluster.metrics.difficulty.volume_weighted_mean, 1) }}</dd></div>
                        <div><dt>{{ t("Highest CPC (provider, USD)") }}</dt><dd>{{ cluster.metrics.cpc_usd_max === null ? '—' : number(cluster.metrics.cpc_usd_max, 2) }}</dd></div>
                        <div><dt>{{ t("Traffic potential (CTR-model estimate, clicks per month)") }}</dt>
                          <dd>{{ cluster.metrics.traffic_potential === null ? '—' : number(cluster.metrics.traffic_potential, 0) }}</dd></div>
                        <div><dt>{{ t("Commercial value (provider ad-market, USD)") }}</dt>
                          <dd>{{ cluster.metrics.commercial_value_usd === null ? '—' : number(cluster.metrics.commercial_value_usd, 2) }}</dd></div>
                      </dl>
                      <p class="field-help"><app-provider-metric metric="keyword_difficulty" [language]="uiLanguage()" /></p>
                      @if (cluster.metrics.traffic_potential === null && cluster.metrics.traffic_potential_reason) {
                        <p class="field-help">{{ t(ctrReason(cluster.metrics.traffic_potential_reason)) }}</p>
                      }

                      @if (cluster.common_urls.length) {
                        <h4>{{ t("Pages Google shows for several of these keywords") }}</h4>
                        <ul class="kc-urls">
                          @for (item of cluster.common_urls; track item.url) {
                            <li><span lang="">{{ item.url }}</span> · {{ item.keywords }} {{ t("keywords") }}
                              @if (item.own) { <span class="badge is-success">{{ t("Your site") }}</span> }</li>
                          }
                        </ul>
                        @if (cluster.common_urls_total > cluster.common_urls.length) {
                          <p class="field-help">{{ t("Shown") }}: {{ cluster.common_urls.length }} / {{ cluster.common_urls_total }}</p>
                        }
                      }

                      @if (!cluster.singleton) {
                        <details class="kc-members">
                          <summary>{{ t("Keywords in this cluster") }} ({{ cluster.size }})</summary>
                          <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Keywords in this cluster') + ': ' + cluster.hub.keyword">
                            <table>
                              <thead><tr><th scope="col">{{ t("Keyword") }}</th><th scope="col">{{ t("Shared pages with the hub") }}</th>
                                <th scope="col">{{ t("Search volume") }}</th><th scope="col">{{ t("Difficulty") }}</th><th scope="col">{{ t("CPC (USD)") }}</th>
                                <th scope="col">{{ t("Your site in top 10") }}</th><th scope="col">{{ t("Provider data from") }}</th></tr></thead>
                              <tbody>
                                @for (member of cluster.members; track member.keyword) {
                                  <tr>
                                    <th scope="row"><span lang="">{{ member.keyword }}</span>@if (member.is_hub) { <span class="badge kc-hub">{{ t("Hub") }}</span> }</th>
                                    <td>{{ member.shared_with_hub }}</td>
                                    <td>{{ member.search_volume === null ? '—' : number(member.search_volume, 0) }}</td>
                                    <td>{{ member.keyword_difficulty ?? '—' }}</td>
                                    <td>{{ member.cpc_usd === null ? '—' : number(member.cpc_usd, 2) }}</td>
                                    <td>{{ member.ranks_in_top_10 ? t("Yes") : t("No") }}</td>
                                    <td>{{ member.provider_collected_at ? day(member.provider_collected_at) : '—' }}</td>
                                  </tr>
                                }
                              </tbody>
                            </table>
                          </div>
                          @if (cluster.members_truncated) {
                            <p class="field-help">{{ t("Shown") }}: {{ cluster.members.length }} / {{ cluster.size }}</p>
                          }
                        </details>
                      }

                      <div class="kc-handoffs" role="group" [attr.aria-label]="t('Next steps for this cluster')">
                        <a class="button-secondary button-small" [routerLink]="['/app/briefs', organizationId, projectId]" [queryParams]="briefQuery(cluster)">{{ t("Start a content brief") }}</a>
                        <a class="button-secondary button-small" [routerLink]="['/app/rank-tracking', organizationId, projectId]" [queryParams]="trackQuery(market, cluster)">{{ t("Track these keywords") }}</a>
                      </div>
                      <p class="field-help">{{ t("Both links only prefill a form on the next page; nothing is saved until you submit it there.") }}</p>
                    </article>
                  </li>
                }
              </ul>

              @if (market.too_few_results_total) {
                <details class="kc-more">
                  <summary>{{ t("Keywords with too few results to group") }} ({{ market.too_few_results_total }})</summary>
                  <p class="field-help">{{ t("Their stored search result has fewer pages than the shared-pages setting, so they cannot match any other keyword.") }}</p>
                  <ul class="kc-urls">
                    @for (item of market.too_few_results; track item.keyword) {
                      <li><span lang="">{{ item.keyword }}</span> · {{ item.results }} {{ t("results") }} · {{ day(item.observed_at) }}</li>
                    }
                  </ul>
                  @if (market.too_few_results_total > market.too_few_results.length) {
                    <p class="field-help">{{ t("Shown") }}: {{ market.too_few_results.length }} / {{ market.too_few_results_total }}</p>
                  }
                </details>
              }
            </section>
          }

          @if (data.not_sampled_total) {
            <section class="kc-market" aria-labelledby="kc-unsampled">
              <h2 id="kc-unsampled">{{ t("Tracked keywords without stored results") }} ({{ data.not_sampled_total }})</h2>
              <p class="muted">{{ t("These keywords are tracked but no Google result is stored for them yet, so they are not in any cluster.") }}</p>
              <ul class="kc-urls">
                @for (item of data.not_sampled; track $index) {
                  <li><span lang="">{{ item.keyword }}</span> · {{ t("Location") }} {{ item.location_code }} · <span lang="en">{{ item.language_code }}</span> · {{ t(deviceLabel(item.device)) }}</li>
                }
              </ul>
              <p class="field-help">{{ t("They are already tracked. Rank tracking shows whether the schedule is on and when they are next sampled.") }}
                <a [routerLink]="['/app/rank-tracking', organizationId, projectId]">{{ t("Open rank tracking") }}</a></p>
              @if (data.not_sampled_total > data.not_sampled.length) {
                <p class="field-help">{{ t("Shown") }}: {{ data.not_sampled.length }} / {{ data.not_sampled_total }}</p>
              }
            </section>
          }
        }

        <details class="kc-method">
          <summary>{{ t("How these numbers are built") }}</summary>
          <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
          <p class="field-help">{{ t("Method") }} <code lang="en">{{ data.methodology.method }}</code>.</p>
        </details>
      }

      @if (panelVisible()) {
        <app-keyword-cluster-reviews [organizationId]="organizationId" [projectId]="projectId" [language]="productLanguage()"
          [minShared]="answer()?.min_shared ?? filters().minShared" [clusters]="choices()" (decided)="load()" />
      }
    </section>
  `,
  styles: `
    .filter-bar { align-items: start; }
    .kc-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: var(--space-3); margin: var(--space-5) 0; padding: 0; list-style: none; }
    .kc-kpis .card { display: grid; gap: var(--space-1); margin: 0; align-content: start; }
    .kc-kpi { font-size: var(--text-xl); font-variant-numeric: tabular-nums; }
    .kc-market { display: grid; gap: var(--space-3); margin-top: var(--space-8); }
    .kc-market h2, .kc-market p, .kc-cluster h3, .kc-cluster h4, .kc-cluster p { margin: 0; }
    .kc-clusters { display: grid; gap: var(--space-4); margin: 0; padding: 0; list-style: none; }
    .kc-cluster { display: grid; gap: var(--space-3); margin: 0; }
    .kc-cluster header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .kc-cluster h3 { font-size: var(--text-lg); overflow-wrap: anywhere; }
    .kc-cluster h4 { font-size: var(--text-md); }
    .kc-ai { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .kc-ai p { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
    .kc-pairs { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: var(--space-2) var(--space-5); margin: 0; }
    .kc-pairs div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-1) var(--space-3); min-width: 0; }
    .kc-pairs dt { color: var(--color-text-muted); }
    .kc-pairs dd { margin: 0; font-variant-numeric: tabular-nums; }
    .kc-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .kc-roles, .kc-urls { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-5); overflow-wrap: anywhere; }
    .kc-hub { margin-inline-start: var(--space-2); }
    .kc-handoffs { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); }
    table { width: 100%; }
    th[scope="row"] { min-width: 10rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td { font-variant-numeric: tabular-nums; }
    .kc-method { margin-top: var(--space-8); }
    .kc-method ul { display: grid; gap: var(--space-2); padding-inline-start: var(--space-5); }
  `,
})
export class ProjectKeywordClusters implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(keywordClustersTurkish, text) : text; }
  readonly rules = RULES;
  readonly messages = MESSAGES;
  readonly sharedOptions = SHARED_OPTIONS;
  readonly deviceOptions = ['', ...DEVICES] as const;
  readonly presetOptions = ['', ...PRESETS] as const;
  organizationId = 0;
  projectId = 0;
  private generation = 0;
  readonly loading = signal(false);
  readonly error = signal('');
  readonly answer = signal<KeywordClusters | null>(null);
  readonly filters = signal<Filters>({ minShared: DEFAULT_MIN_SHARED, device: '', preset: '' });
  readonly presetHelp = computed(() => PRESET_HELP[this.filters().preset] ?? PRESET_HELP['']);
  readonly sampled = computed(() => (this.answer()?.markets ?? []).reduce((sum, market) => sum + market.keywords_sampled, 0));
  readonly multi = computed(() => (this.answer()?.markets ?? []).reduce((sum, market) => sum + market.multi_keyword_clusters, 0));
  /** The review panel stays mounted while the clusters reload (its status message must survive a decision); it is hidden for a bad route or a refused project. */
  readonly panelVisible = computed(() => this.projectReady() && this.error() !== MESSAGES.forbidden);
  /** The clusters shown, as the choices of the AI draft form. */
  readonly choices = computed<ClusterChoice[]>(() => (this.answer()?.markets ?? []).flatMap((market) => market.clusters.map((cluster) => ({
    cluster_id: cluster.cluster_id, hub: cluster.hub.keyword, size: cluster.size,
    market: `${market.location_code} · ${market.language_code} · ${DEVICE_LABELS[market.device] ?? market.device}` }))));
  private readonly projectReady = signal(false);

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title,
              private readonly router: Router) {
    effect(() => title.setTitle(`${this.t('Keyword clusters')} — OrganicSEOOps`));
    destroy.onDestroy(() => this.generation++);
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      this.projectReady.set([this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0));
      // C23.1: a shared link opens with its filters; anything that is not one of the select's own values falls back to the default.
      const query = this.route.snapshot.queryParamMap;
      this.filters.set({ minShared: Number(urlChoice(query, 'shared', SHARED_OPTIONS.map(String), String(DEFAULT_MIN_SHARED))),
        device: urlChoice(query, 'device', this.deviceOptions, ''), preset: urlChoice(query, 'sort', this.presetOptions, '') });
      void this.load();
    });
  }

  /** The link holds only the three select values; the defaults are left out. */
  private syncUrl() {
    const filters = this.filters();
    writeView(this.router, viewQuery({ shared: filters.minShared, device: filters.device, sort: filters.preset },
      { shared: DEFAULT_MIN_SHARED }), this.destroy);
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  setShared(value: number) {
    if (!(SHARED_OPTIONS as readonly number[]).includes(value) || value === this.filters().minShared) return;
    this.filters.update((filters) => ({ ...filters, minShared: value }));
    this.syncUrl(); void this.load();
  }
  setDevice(value: string) {
    if (!(this.deviceOptions as readonly string[]).includes(value) || value === this.filters().device) return;
    this.filters.update((filters) => ({ ...filters, device: value }));
    this.syncUrl(); void this.load();
  }
  setPreset(value: string) {
    if (!(this.presetOptions as readonly string[]).includes(value) || value === this.filters().preset) return;
    this.filters.update((filters) => ({ ...filters, preset: value }));
    this.syncUrl(); void this.load();
  }

  /** One request per project and filter set; an answer for another project, method or filter set is refused. */
  async load() {
    const generation = ++this.generation, organization = this.organizationId, project = this.projectId, filters = this.filters();
    this.answer.set(null); this.error.set('');
    if (![organization, project].every((id) => Number.isSafeInteger(id) && id > 0)) { this.error.set(MESSAGES.invalid); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectKeywordClusters(organization, project, {
        minShared: filters.minShared, ...(filters.device ? { device: filters.device } : {}), ...(filters.preset ? { preset: filters.preset } : {}) });
      if (generation !== this.generation) return;
      const data = result.status === 200 ? readClusters(result.body, project, filters) : null;
      if (!data) { this.error.set(result.status === 403 || result.status === 404 ? MESSAGES.forbidden : MESSAGES.failed); return; }
      this.answer.set(data);
    } catch {
      if (generation === this.generation) this.error.set(MESSAGES.failed);
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  /** C13.3c: link parameters only; the brief and the tracked keyword are saved by the person on the next page. */
  briefQuery(cluster: Cluster) { return briefQuery(cluster.hub.keyword, cluster.members.map((member) => member.keyword)); }
  trackQuery(market: Market, cluster: Cluster) {
    return trackQuery([cluster.hub.keyword, ...cluster.members.map((member) => member.keyword)], market);
  }
  marketKey(market: Market) { return `${market.location_code}/${market.language_code}/${market.device}`; }
  deviceLabel(value: string) { return DEVICE_LABELS[value] ?? value; }
  presetLabel(value: string) { return PRESET_LABELS[value] ?? value; }
  intentLabel(value: string) { return INTENT_LABELS[value] ?? value; }
  roleLabel(value: string) { return ROLE_LABELS[value] ?? value; }
  ctrReason(value: string) { return CTR_REASONS[value] ?? CTR_REASONS['ctr_table_missing']; }
  locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }
  number(value: number | string, digits: number) {
    return new Intl.NumberFormat(this.locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Number(value));
  }
  day(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? this.t('Date unknown') : new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string';
const isNumeric = (value: unknown): value is string | number => (typeof value === 'number' && Number.isFinite(value))
  || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
const orNull = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value);

function isMetrics(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const difficulty = value['difficulty'];
  return isCount(value['members']) && isCount(value['members_with_volume']) && orNull(isCount)(value['volume_total'])
    && isRecord(difficulty) && orNull(isCount)(difficulty['hub']) && orNull(isCount)(difficulty['max']) && orNull(isNumeric)(difficulty['volume_weighted_mean'])
    && orNull(isNumeric)(value['cpc_usd_max']) && orNull(isNumeric)(value['traffic_potential']) && orNull(isText)(value['traffic_potential_reason'])
    && orNull(isNumeric)(value['commercial_value_usd']);
}
const isMember = (item: unknown) => isRecord(item) && isText(item['keyword']) && typeof item['is_hub'] === 'boolean' && isCount(item['shared_with_hub'])
  && isCount(item['results']) && typeof item['ranks_in_top_10'] === 'boolean' && isText(item['observed_at']) && orNull(isCount)(item['search_volume'])
  && orNull(isCount)(item['keyword_difficulty']) && orNull(isNumeric)(item['cpc_usd']) && orNull(isText)(item['provider_collected_at']);
const isReview = (item: unknown) => isRecord(item) && isCount(item['review_id']) && isText(item['label']) && isText(item['state']) && isText(item['language'])
  && isText(item['name']) && Array.isArray(item['intents']) && item['intents'].every(isText) && isText(item['reviewed_at'])
  && Array.isArray(item['roles']) && item['roles'].every((role) => isRecord(role) && isText(role['keyword']) && isText(role['role']));
const isCluster = (item: unknown) => isRecord(item) && isText(item['cluster_id']) && isRecord(item['hub']) && isText(item['hub']['keyword'])
  && isCount(item['size']) && typeof item['singleton'] === 'boolean' && isText(item['observed_from']) && isText(item['observed_to'])
  && Array.isArray(item['common_urls']) && item['common_urls'].every((url) => isRecord(url) && isText(url['url']) && isCount(url['keywords']) && typeof url['own'] === 'boolean')
  && isCount(item['common_urls_total']) && Array.isArray(item['members']) && item['members'].every(isMember) && typeof item['members_truncated'] === 'boolean'
  && isMetrics(item['metrics']) && orNull(isNumeric)(item['score']) && Array.isArray(item['ai_reviews']) && item['ai_reviews'].every(isReview);
const isMarket = (item: unknown) => isRecord(item) && isCount(item['location_code']) && isText(item['language_code']) && isText(item['device'])
  && isCount(item['keywords_sampled']) && isCount(item['clusters_total']) && isCount(item['multi_keyword_clusters'])
  && Array.isArray(item['clusters']) && item['clusters'].every(isCluster) && typeof item['clusters_truncated'] === 'boolean'
  && Array.isArray(item['too_few_results']) && item['too_few_results'].every((row) => isRecord(row) && isText(row['keyword']) && isCount(row['results']) && isText(row['observed_at']))
  && isCount(item['too_few_results_total']);

/** The answer is refused unless it is this project's and this method's, echoes the requested filters, and every shown field has its type. */
export function readClusters(body: Record<string, unknown>, projectId: number, filters: Filters): KeywordClusters | null {
  const sources = body['sources'], methodology = body['methodology'];
  const valid = body['project_id'] === projectId && body['method'] === METHOD && body['min_shared'] === filters.minShared
    && (body['device'] ?? '') === filters.device && (body['preset'] ?? '') === filters.preset
    && Array.isArray(body['markets']) && body['markets'].every(isMarket)
    && Array.isArray(body['not_sampled']) && body['not_sampled'].every((item) => isRecord(item) && isText(item['keyword'])
      && isCount(item['location_code']) && isText(item['language_code']) && isText(item['device'])) && isCount(body['not_sampled_total'])
    && isRecord(sources) && isCount(sources['jobs_scanned']) && typeof sources['jobs_scan_truncated'] === 'boolean'
    && isCount(sources['jobs_skipped_malformed']) && isCount(sources['provider_jobs_used'])
    && orNull(isText)(body['ctr_table_reason']) && isRecord(methodology) && isText(methodology['method']);
  return valid ? body as unknown as KeywordClusters : null;
}

export const keywordClustersTurkish: Readonly<Record<string, string>> = {
  'Return to project dashboard': 'Proje panosuna dön', 'Market research': 'Pazar araştırması', 'Keyword clusters': 'Anahtar kelime kümeleri',
  'Keywords that Google answers with the same pages, grouped from the search results already stored for this project.':
    'Google’ın aynı sayfalarla yanıtladığı anahtar kelimeler; bu proje için zaten saklanan arama sonuçlarından gruplanır.',
  'Cluster filters': 'Küme filtreleri', 'Shared pages needed': 'Gereken ortak sayfa sayısı', 'Device': 'Cihaz', 'Sort by': 'Sıralama',
  'How many of the top 10 results two keywords must share to be grouped.': 'İki anahtar kelimenin gruplanması için ilk 10 sonuçtan kaçını paylaşması gerektiği.',
  'Default (biggest first)': 'Varsayılan (en büyük önce)', 'Balanced': 'Dengeli', 'Commercial': 'Ticari', 'Search volume': 'Arama hacmi',
  'All devices': 'Tüm cihazlar', 'Desktop': 'Masaüstü', 'Mobile': 'Mobil',
  [PRESET_HELP['']]: 'Varsayılan sıra: en büyük kümeler önce.',
  [PRESET_HELP['balanced']]: 'Dengeli: trafik potansiyeli × (100 − ortalama zorluk) / 100. Hacmi veya zorluğu olmayan kümeler sona kalır.',
  [PRESET_HELP['commercial']]: 'Ticari: sağlayıcının reklam pazarı değeri (hacim × TBM). Hacmi ve TBM’si olmayan kümeler sona kalır.',
  [PRESET_HELP['volume']]: 'Hacim: bilinen üye arama hacimlerinin toplamı. Hiç hacmi olmayan kümeler sona kalır.',
  'Retry': 'Yeniden dene', 'Loading the keyword clusters.': 'Anahtar kelime kümeleri yükleniyor.',
  'No stored search results yet': 'Henüz saklanan arama sonucu yok',
  'Clusters need stored Google results for your keywords. Track keywords to collect them.': 'Kümeler için anahtar kelimelerinize ait saklanmış Google sonuçları gerekir. Toplamak için anahtar kelimeleri takip edin.',
  'Open rank tracking': 'Sıralama takibini aç', 'Clusters at a glance': 'Kümelere kısa bakış', 'Markets': 'Pazarlar',
  'Keywords sampled': 'Örneklenen anahtar kelimeler', 'Clusters of 2 or more': '2 veya daha fazla kelimeli kümeler', 'Tracked, no results yet': 'Takipte, henüz sonuç yok',
  'Built from': 'Kaynak:', 'stored search result jobs': 'saklanan arama sonucu işi', 'keyword discovery jobs for provider figures': 'sağlayıcı rakamları için anahtar kelime keşif işi',
  'Only the newest stored search results were read, so older keywords may be missing.': 'Yalnızca en yeni saklanan arama sonuçları okundu; bu yüzden eski anahtar kelimeler eksik olabilir.',
  'stored search results could not be read and were skipped.': 'saklanan arama sonucu okunamadı ve atlandı.',
  'Location': 'Konum', 'keywords sampled': 'anahtar kelime örneklendi', 'clusters': 'küme', 'with 2 or more keywords': '2 veya daha fazla kelimeli', 'Shown': 'Gösterilen',
  'Single keyword': 'Tek anahtar kelime', 'keywords': 'anahtar kelime', 'Score': 'Puan', 'Unknown': 'Bilinmiyor',
  'The hub keyword is the label.': 'Etiket, merkez anahtar kelimedir.', 'Results observed': 'Sonuçların gözlendiği tarih',
  'AI-drafted suggestion': 'Yapay zekâ taslağı önerisi', 'AI-drafted': 'Yapay zekâ taslağı', 'Approved': 'Onaylandı', 'Search intents': 'Arama niyetleri',
  'Drafted by AI from the keywords and market above, and approved by an owner or admin on': 'Yukarıdaki anahtar kelimelerden ve pazardan yapay zekâ tarafından taslaklandı; bir sahip veya yönetici tarafından şu tarihte onaylandı:',
  'Informational': 'Bilgilendirici', 'Navigational': 'Yönlendirici', 'Transactional': 'İşlemsel', 'Local': 'Yerel',
  'Pillar page': 'Ana (sütun) sayfa', 'Subpage': 'Alt sayfa',
  'Search volume (provider estimate)': 'Arama hacmi (sağlayıcı tahmini)', 'keywords have a volume': 'anahtar kelimenin hacmi var',
  'Hub keyword difficulty (provider)': 'Merkez kelime zorluğu (sağlayıcı)', 'Highest keyword difficulty (provider)': 'En yüksek kelime zorluğu (sağlayıcı)',
  'Volume-weighted difficulty (provider)': 'Hacim ağırlıklı zorluk (sağlayıcı)', 'Highest CPC (provider, USD)': 'En yüksek TBM (sağlayıcı, USD)',
  'Traffic potential (CTR-model estimate, clicks per month)': 'Trafik potansiyeli (TO modeli tahmini, aylık tıklama)',
  'Commercial value (provider ad-market, USD)': 'Ticari değer (sağlayıcı reklam pazarı, USD)',
  [CTR_REASONS['ctr_table_missing']]: 'Tıklama oranı tablosu kurulmadığı için trafik potansiyeli tahmin edilemiyor.',
  [CTR_REASONS['ctr_table_invalid']]: 'Tıklama oranı tablosunda 1. sıra oranı olmadığı için trafik potansiyeli tahmin edilemiyor.',
  [CTR_REASONS['no_volumes']]: 'Hiçbir üyenin sağlayıcı arama hacmi olmadığı için trafik potansiyeli tahmin edilemiyor.',
  'Pages Google shows for several of these keywords': 'Google’ın bu anahtar kelimelerin birkaçı için gösterdiği sayfalar', 'Your site': 'Siteniz',
  'Keywords in this cluster': 'Bu kümedeki anahtar kelimeler', 'Keyword': 'Anahtar kelime', 'Shared pages with the hub': 'Merkezle ortak sayfalar',
  'Difficulty': 'Zorluk', 'CPC (USD)': 'TBM (USD)', 'Your site in top 10': 'Siteniz ilk 10’da', 'Provider data from': 'Sağlayıcı verisi tarihi',
  'Hub': 'Merkez', 'Yes': 'Evet', 'No': 'Hayır',
  'Next steps for this cluster': 'Bu küme için sonraki adımlar', 'Start a content brief': 'İçerik özeti başlat', 'Track these keywords': 'Bu anahtar kelimeleri takip et',
  'Both links only prefill a form on the next page; nothing is saved until you submit it there.': 'İki bağlantı da yalnızca sonraki sayfadaki bir formu doldurur; orada siz göndermeden hiçbir şey kaydedilmez.',
  'They are already tracked. Rank tracking shows whether the schedule is on and when they are next sampled.': 'Bunlar zaten takipte. Sıralama takibi, takvimin açık olup olmadığını ve bir sonraki örneklemenin ne zaman yapılacağını gösterir.',
  'Keywords with too few results to group': 'Gruplanamayacak kadar az sonucu olan anahtar kelimeler',
  'Their stored search result has fewer pages than the shared-pages setting, so they cannot match any other keyword.':
    'Saklanan arama sonuçlarında ortak sayfa ayarından daha az sayfa var; bu yüzden başka hiçbir anahtar kelimeyle eşleşemezler.',
  'results': 'sonuç', 'Tracked keywords without stored results': 'Saklanan sonucu olmayan takipteki anahtar kelimeler',
  'These keywords are tracked but no Google result is stored for them yet, so they are not in any cluster.':
    'Bu anahtar kelimeler takipte ama henüz saklanan bir Google sonucu yok; bu yüzden hiçbir kümede değiller.',
  'How these numbers are built': 'Bu sayılar nasıl oluşturulur', 'Method': 'Yöntem', 'Date unknown': 'Tarih bilinmiyor',
  [RULES[0]]: 'Anahtar kelimeler yalnızca saklanan Google ilk 10 organik sonuçları ortak URL içerdiğinde gruplanır; her anahtar kelimenin yalnızca en yeni saklanan SERP’i kullanılır ve yalnızca aynı konum, dil ve cihazdaki SERP’ler karşılaştırılır.',
  [RULES[1]]: 'İlk 10’ları seçilen sayıda URL paylaşan iki anahtar kelime ilişkili sayılır; aynı sayfa, aynı şema ve ana makine (büyük/küçük harf duyarsız), yol ve sorgu demektir.',
  [RULES[2]]: 'Küme, bir merkez artı onunla ilişkili henüz atanmamış her anahtar kelimedir; bu yüzden her üye merkezle en az o kadar URL paylaşır. Merkezler önce en çok ilişkili kelimeye, sonra kelime metnine göre alınır; böylece ilişkili kelimeler tek büyük grupta zincirlenmez ve sonuç girdi sırasına bağlı olmaz.',
  [RULES[3]]: 'SERP’inde seçilen sayıdan az sonuç olan anahtar kelime hiçbir kelimeyle ilişkilendirilemez ve ayrı listelenir; saklanan SERP’i henüz olmayan takipteki kelimeler de öyle. Yeterli sonucu olan ama ilişkili kelimesi olmayan kelime tek kelimelik kümedir.',
  [RULES[4]]: 'SERP’ler gösterilen tarihlerde alınmış sağlayıcı örnekleridir; evrensel veya kişiselleştirilmiş bir sıralama değildir. Ortak URL’ler, Google’ın anahtar kelimeleri aynı sayfalarla yanıtladığını gösterir; kelimelerin aynı niyete sahip olduğunu değil.',
  [RULES[5]]: 'Arama hacmi, anahtar kelime zorluğu ve TBM, bu projenin saklanan anahtar kelime keşif işlerinden okunan DataForSEO tahminleridir (kelime, konum ve dil başına en yeni işin satırı, toplanma tarihi gösterilir). Bunlardan birine sahip olmayan kelime bilinmez, asla 0 değildir; sağlayıcının zorluğu kendi 0–100 ilk 10 ölçeğidir, bizimki değil.',
  [RULES[6]]: 'Hacim toplamı = bilinen üye hacimlerinin toplamı. Zorluk = merkez için sağlayıcının değeri, en yüksek üye değeri ve hem hacmi hem zorluğu olan üyeler üzerinden hacim ağırlıklı ortalama.',
  [RULES[7]]: 'Trafik potansiyeli = üye hacmi × operatör TO tablosunun 1. sıra oranının toplamı: kümenin sayfası her üye için ilk sırada olsaydı tahmini aylık tıklama. Bir TO modeli tahminidir, öngörü değil. Ticari değer = hem hacmi hem TBM’si olan üyelerde hacim × TBM toplamı: sağlayıcının reklam pazarı değeri, organik gelir değil.',
  [RULES[8]]: 'Ön ayarlar yalnızca kümeleri yeniden sıralar: hacim = hacim toplamı; ticari = ticari değer; dengeli = trafik potansiyeli × (100 − ortalama zorluk) / 100. Puanı bilinmeyen küme, varsayılan sırada puanlı olanların hepsinden sonra gelir.',
  [RULES[9]]: 'Merkez anahtar kelime her kümenin etiketidir. Yapay zekâ taslağı ad, arama niyetleri ve ana/alt sayfa rolleri, yanında yapay zekâ taslağı olarak etiketlenmiş şekilde yalnızca bir sahip veya yönetici bu ortak URL sayısı için onayladıktan sonra ve kümenin anahtar kelimeleri aynı kaldığı sürece gösterilir.',
  [MESSAGES.invalid]: 'Geçerli bir kuruluş ve proje seçin.',
  [MESSAGES.forbidden]: 'Bu projenin anahtar kelime kümelerine erişiminiz yok.',
  [MESSAGES.failed]: 'Anahtar kelime kümeleri şu anda kullanılamıyor. Yeniden deneyin.',
};
