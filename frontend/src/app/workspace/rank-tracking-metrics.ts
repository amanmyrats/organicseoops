import { reviewedText } from '../translation-review';
import { Component, DestroyRef, WritableSignal, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import type { Limits, Markets, TrackedKeyword } from './project-rank-tracking';
import { RankTrackingSerp } from './rank-tracking-serp';
import { CompareChip } from './compare-chip';

/** C03.4 response (`rank_metrics.compute`); decimal values are served as strings. */
export type SerpResult = { rank_group: number; rank_absolute: number; url: string | null; domain: string | null; own: boolean; configured_competitor: boolean };
export type SerpFacts = { results: SerpResult[]; features: string[]; features_truncated: boolean;
  ai_overview: { state: string | null; cited: boolean | null; cited_hosts: string[] } };
export type Volume = { search_volume: number; job_id: number; collected_at: string | null; volume_updated_at: string | null; estimate_source: string };
export type GscRow = { position: string | null; impressions: number | null; clicks: number | null; days_with_query: number | null; reason: string | null };
export type MetricRow = { keyword_id: number; keyword: string; location_code: number; language_code: string; device: string; tags: string[];
  period_start: string | null; observed_at: string | null; position: number | null; in_top_10: boolean | null; landing_url: string | null;
  own_url_count: number | null; multiple_own_urls: boolean | null; target_url: string | null; target_mismatch: boolean | null;
  previous_period_start: string | null; previous_position: number | null; position_change: number | null; movement: string | null;
  diff_state: string | null; search_volume_estimate: Volume | null; gsc_position: GscRow | null; serp: SerpFacts | null };
export type Domain = { scope: string; domain: string | null; share_pct: string | null; keywords_in_top_10: number };
export type Scope = { reason: string | null; source: string | null; property: string | null; start: string | null; end: string | null;
  timezone: string | null; window_days: number | null; days_with_report: number | null; other_properties_with_query_evidence: number;
  keywords_with_position: number | null; keywords_without_position: number | null };
export type Summary = { keywords_total: number; keywords_observed: number; keywords_not_yet_observed: number; latest_observed_at: string | null;
  average_position: { value: string | null; keywords_in_top_10: number; keywords_not_in_top_10: number }; collected_depth: number;
  buckets: Record<string, number | null>; movement: Record<string, number>;
  cannibalization: { keywords_in_top_10: number; multiple_own_urls: number; health_pct: string | null; keywords_with_target_url: number; target_mismatch: number };
  visibility: { value_pct: string | null; reason: string | null; keywords_observed: number };
  share_of_voice: { reason: string | null; domains: Domain[]; competitors: number; keywords_with_volume: number; keywords_without_volume: number;
    competitor_origins?: { configured: number; unavailable: number; excluded_as_own: number } };
  search_console: Scope };
export type CtrTable = { version: string; as_of: string; source: string; source_url: string | null; confirmed: boolean };
export type Metrics = { summary: Summary; keywords: MetricRow[]; ctr_table: CtrTable | null; formula: Record<string, string>; notes: string[];
  configured_competitors: string[] };

const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };
export const MOVEMENTS: Record<string, string> = {
  new: 'Entered the top 10', lost: 'Fell out of the returned top 10', improved: 'Improved', declined: 'Declined', unchanged: 'Unchanged',
  not_in_top_10: 'Still not in the returned top 10', no_baseline: 'No earlier sample to compare',
};
/** C04.2b: `diff_state` (snapshot-diff-v1, C04.1b) worded as the movement it maps from. The coverage is the collected top
 * 10, so this source never serves new/lost; entered/left stay "entered/fell out of the top 10", never "new"/"lost". */
export const DIFF_STATES: Record<string, string> = {
  improved: MOVEMENTS['improved'], declined: MOVEMENTS['declined'], unchanged: MOVEMENTS['unchanged'], entered: MOVEMENTS['new'],
  left: MOVEMENTS['lost'], not_comparable: MOVEMENTS['not_in_top_10'], no_baseline: MOVEMENTS['no_baseline'],
};
const DIFF_UNKNOWN = 'Changed in a way this page does not describe yet';
export const FORMULAS: Record<string, string> = {
  average_position: 'Average position', position_change: 'Position change', movement: 'Movement',
  cannibalization_health_pct: 'Cannibalization health', visibility_pct: 'Visibility', share_of_voice_pct: 'Share of voice',
  gsc_position: 'Search Console position',
};
export const REASONS: Record<string, string> = {
  ctr_table_missing: 'Unavailable: no click-through-rate table has been entered for the platform yet.',
  ctr_table_invalid: 'Unavailable: the stored click-through-rate table is not valid.',
  no_observed_keywords: 'Unavailable: no keyword has been sampled yet.',
  no_competitors: 'Unavailable: this project has no competitor websites configured.',
  no_keywords_with_volume: 'Unavailable: no sampled keyword has a stored search volume.',
  zero_denominator: 'Unavailable: neither this project nor a competitor is in the returned top 10 of a keyword with a search volume.',
  no_search_console_source: 'No URL-prefix Search Console property on a current project website address has query data here. A domain property, or one on an earlier website address, also reads this way.',
  no_query_evidence: 'The Search Console property has no stored query report or query import yet.',
};
export const METRIC_NOTES: Record<string, string> = {
  position_is_sampled_rank_group: 'Positions are sampled organic ranks from one returned top 10 per market and device, not a universal rank.',
  not_in_top_10_not_imputed: 'A keyword not in the returned top 10 is counted apart and never given an assumed position.',
  buckets_beyond_collected_depth_not_collected: 'Samples stop at position 10, so the ranges past 10 are not collected, not zero.',
  movement_gaps_not_filled: 'Movement compares each keyword with its own previous sample; missed or paused periods are not filled in.',
  visibility_is_ctr_model_estimate_not_clicks: 'Visibility is an estimate from a click-through-rate table, not measured clicks.',
  visibility_beyond_collected_depth_adds_zero: 'A keyword not in the returned top 10 adds 0 to visibility, so it can only understate.',
  share_of_voice_volume_is_provider_estimate: 'Search volumes are provider estimates from keyword discovery runs and keep their date.',
  share_of_voice_keywords_without_volume_excluded: 'Keywords without a stored search volume are left out of share of voice and counted. A volume exists only when a keyword discovery run returned the keyword as a suggestion; the seed keyword itself never has one.',
  share_of_voice_volume_has_no_device: 'Search volumes have no device: a keyword tracked on desktop and on mobile counts twice when both are shown.',
  share_of_voice_among_configured_competitors_only: 'Share of voice is among this project and its configured competitors only. Our websites match their exact addresses; a competitor matches with or without “www.”.',
  share_of_voice_beyond_collected_depth_adds_zero: 'A website not in the returned top 10 adds 0 to share of voice.',
  gsc_position_is_impression_weighted_average: 'The Search Console position is an impression-weighted average over a date range.',
  gsc_position_is_property_wide_not_keyword_market: 'It covers the whole property, all countries and devices, web search, not the keyword’s market and device.',
  gsc_position_top_rows_only_absent_is_unknown: 'Only the stored top queries are read; a keyword not among them is unknown, not “no impressions”.',
  gsc_position_never_blended_with_sampled_rank: 'It is shown beside the sampled position and never mixed into it.',
};
const RANGES = ['1-3', '4-10', '11-20', '21-50', '51-100'];

/**
 * C23.1d: applies a linked device filter before the first read when the served devices hold it; otherwise the filter stays
 * "All devices" and the link is corrected (`null` leaves the address).
 */
export function readLinkedDevice(linked: string | null, limits: Limits, device: WritableSignal<string>, picked: { emit(value: string | null): void }) {
  if (linked === null) return;
  if (limits.devices.includes(linked)) device.set(linked);
  else picked.emit(null);
}

@Component({
  selector: 'app-rank-tracking-metrics',
  template: `
    <section class="rtm" aria-labelledby="rtm-title">
      <h2 id="rtm-title" tabindex="-1">{{ t("Rank overview") }}</h2>
      <p class="muted">{{ t("Read from the stored samples only; nothing is requested to show this. Each keyword’s latest sample is compared with its own previous one.") }}</p>
      @if (!keywords().length) {
        <p class="rtm-empty">{{ t("No keyword is tracked yet, so there is nothing to measure.") }}</p>
      } @else {
        <div class="rtm-filters">
          <div class="field"><label for="rtm-tag">{{ t("Tag") }}</label>
            <select id="rtm-tag" (change)="setTag($any($event.target).value)">
              <option value="" [selected]="tag() === ''">{{ t("All tags") }}</option>
              @for (item of tags(); track item) { <option [value]="item" [selected]="item === tag()" lang="">{{ item }}</option> }
            </select></div>
          <div class="field"><label for="rtm-device">{{ t("Device") }}</label>
            <select id="rtm-device" (change)="setDevice($any($event.target).value)">
              <option value="" [selected]="device() === ''">{{ t("All devices") }}</option>
              @for (item of limits().devices; track item) { <option [value]="item" [selected]="item === device()">{{ t(deviceLabel(item)) }}</option> }
            </select></div>
        </div>
        @if (error()) { <p role="alert">{{ t(error()) }}</p> }
        @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the rank overview.") }}</p> }
        @if (metrics(); as m) {
          @if (!m.summary.keywords_total) {
            <p class="rtm-empty">{{ t("No tracked keyword matches these filters.") }}</p>
          } @else if (!m.summary.keywords_observed) {
            <p class="rtm-empty">{{ t("None of these keywords has been sampled yet. Results appear after the first sample of a period.") }}</p>
          } @else {
            <p class="muted rtm-period">{{ t("Latest samples: periods starting") }} {{ periodRange(m.keywords) }}. {{ t("Each keyword uses its own latest period, so a paused keyword keeps its older sample.") }}
              @if (m.summary.keywords_not_yet_observed) { {{ m.summary.keywords_not_yet_observed }} {{ t("not sampled yet.") }} }</p>
            <ul class="metric-grid rtm-tiles" [attr.aria-label]="t('Rank overview')">
              <li class="metric-tile"><span class="metric-label">{{ t("Average position") }}</span>
                <span class="metric-value">{{ m.summary.average_position.value === null ? t("None in the top 10") : dec(m.summary.average_position.value) }}</span>
                <span class="metric-hint">{{ m.summary.average_position.keywords_in_top_10 }} {{ t("in the returned top 10") }} · {{ m.summary.average_position.keywords_not_in_top_10 }} {{ t("not in it (counted apart)") }}</span></li>
              <li class="metric-tile"><span class="metric-label">{{ t("Visibility") }}</span>
                @if (m.summary.visibility.value_pct !== null) { <span class="metric-value">{{ dec(m.summary.visibility.value_pct) }} %</span> }
                @else { <span class="metric-value">{{ t("Unavailable") }}</span> }
                <span class="metric-hint">{{ m.summary.visibility.value_pct === null ? t(reason(m.summary.visibility.reason)) : t("Click-through-rate model estimate, not clicks") }}</span>
                @if (m.summary.visibility.value_pct !== null && m.ctr_table && !m.ctr_table.confirmed) { <span class="metric-hint rtm-pending">{{ t("Click-through-rate table pending confirmation") }}</span> }</li>
              <li class="metric-tile"><span class="metric-label">{{ t("Cannibalization health") }}</span>
                <span class="metric-value">{{ m.summary.cannibalization.health_pct === null ? t("None in the top 10") : dec(m.summary.cannibalization.health_pct) + ' %' }}</span>
                <span class="metric-hint">{{ m.summary.cannibalization.multiple_own_urls }} {{ t("with two or more of our URLs in the top 10") }}</span></li>
              <li class="metric-tile"><span class="metric-label">{{ t("Target page mismatch") }}</span>
                <span class="metric-value">{{ m.summary.cannibalization.target_mismatch }} / {{ m.summary.cannibalization.keywords_with_target_url }}</span>
                <span class="metric-hint">{{ t("ranking keywords with a target page that land on another URL") }}</span></li>
            </ul>
            <div class="rtm-pair">
              <table>
                <caption>{{ t("Keywords per position range") }}</caption>
                <tbody>@for (range of ranges; track range) {
                  <tr><th scope="row">{{ range }}</th><td>{{ m.summary.buckets[range] == null ? t("Not collected: samples stop at position") + ' ' + m.summary.collected_depth : m.summary.buckets[range] }}</td></tr>
                }</tbody>
              </table>
              <table>
                <caption>{{ t("Change since each keyword’s previous sample") }}</caption>
                <tbody>@for (entry of movementRows(m.summary.movement); track entry[0]) {
                  <tr><th scope="row">{{ t(movementLabel(entry[0])) }}</th><td>{{ entry[1] }}</td></tr>
                }</tbody>
              </table>
            </div>
            <h3>{{ t("Share of voice") }}</h3>
            @if (m.summary.share_of_voice.reason) {
              <p class="muted">{{ t(reason(m.summary.share_of_voice.reason)) }}</p>
            } @else {
              <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Share of voice')">
                <table class="rtm-share">
                  <caption>{{ t("Search-volume-weighted share among this project and its configured competitors") }}</caption>
                  <thead><tr><th scope="col">{{ t("Website") }}</th><th scope="col">{{ t("Share") }}</th><th scope="col">{{ t("Keywords in the top 10") }}</th></tr></thead>
                  <tbody>@for (row of m.summary.share_of_voice.domains; track $index) {
                    <tr><th scope="row"><span lang="">{{ row.domain ?? '—' }}</span>@if (row.scope === 'project') {&ngsp;<span class="badge">{{ t("this project") }}</span>}</th>
                      <td>{{ row.share_pct === null ? '—' : dec(row.share_pct) + ' %' }}</td><td>{{ row.keywords_in_top_10 }}</td></tr>
                  }</tbody>
                </table>
              </div>
            }
            <p class="muted">{{ m.summary.share_of_voice.keywords_with_volume }} {{ t("sampled keywords with a provider search volume estimate") }} · {{ m.summary.share_of_voice.keywords_without_volume }} {{ t("without one (left out)") }}.
              @if (!m.summary.share_of_voice.reason) { {{ t("Shares are rounded and may not add up to exactly 100 %.") }} }
              @if (!m.summary.share_of_voice.reason && m.ctr_table && !m.ctr_table.confirmed) { <strong class="rtm-pending">{{ t("Click-through-rate table pending confirmation") }}</strong> }
              @if (m.summary.share_of_voice.competitor_origins; as origins) { @if (origins.unavailable || origins.excluded_as_own) { {{ origins.unavailable + origins.excluded_as_own }} {{ t("configured competitor addresses are unusable or one of our own websites and are left out.") }} } }</p>
            @if (m.summary.share_of_voice.keywords_without_volume) {
              <p class="field-help rtm-volume-help">{{ t("Keywords without a stored search volume are left out of share of voice and counted. A volume exists only when a keyword discovery run returned the keyword as a suggestion; the seed keyword itself never has one.") }}</p>
            }
          }
          @if (m.summary.keywords_total) {
            <h3>{{ t("Search Console position") }}</h3>
            @if (m.summary.search_console; as gsc) {
              @if (gsc.reason) { <p class="muted rtm-gsc">{{ t(reason(gsc.reason)) }}</p> }
              @else {
                <p class="muted rtm-gsc">{{ t(gsc.source === 'csv_import' ? "From the latest Search Console import" : "From the stored daily Search Console reports") }}
                  {{ t("for") }} <span lang="">{{ gsc.property }}</span>, {{ gsc.start ? day(gsc.start) : '' }} – {{ gsc.end ? day(gsc.end) : '' }}@if (gsc.timezone) { (<span lang="">{{ gsc.timezone }}</span>)},
                  {{ t("web search, the whole property: all countries and devices.") }}
                  @if (gsc.days_with_report !== null) { {{ gsc.days_with_report }} / {{ gsc.window_days }} {{ t("days have a stored report.") }} }
                  @if (gsc.other_properties_with_query_evidence) { {{ gsc.other_properties_with_query_evidence }} {{ t("other properties also have query data; they are not mixed in.") }} }</p>
              }
            }
            @if (diffCounts(m.keywords); as counts) { @if (counts.length) {
              <div class="rtm-diff">
                <p class="rtm-diff-title" id="rtm-diff-title">{{ t("Keywords in this view by change vs each keyword’s own previous sample") }}</p>
                <ul class="rtm-chips" aria-labelledby="rtm-diff-title">@for (entry of counts; track entry[0]) {
                  <li><app-compare-chip [state]="entry[0]" [label]="t(diffLabel(entry[0])) + ': ' + entry[1]" /></li>
                }</ul>
              </div>
            } }
            <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Latest sample per keyword')">
              <table class="rtm-table">
                <caption>{{ t("Latest sample per keyword") }}</caption>
                <thead><tr><th scope="col">{{ t("Keyword") }}</th><th scope="col">{{ t("Sampled position") }}</th><th scope="col">{{ t("Change vs this keyword’s previous sample") }}</th>
                  <th scope="col">{{ t("Landing page") }}</th><th scope="col">{{ t("Target page") }}</th><th scope="col">{{ t("Search Console position") }}</th>
                  <th scope="col">{{ t("Search volume") }}</th></tr></thead>
                <tbody>@for (row of m.keywords; track row.keyword_id) {
                  <tr>
                    <th scope="row"><span lang="">{{ row.keyword }}</span><span class="rtm-sub">{{ marketText(row) }} · {{ t(deviceLabel(row.device)) }}</span></th>
                    <td>@if (row.in_top_10 === null) { {{ t("Not sampled yet") }} } @else if (row.in_top_10) { <strong>{{ row.position }}</strong> } @else { {{ t("Not in the returned top 10") }} }
                      @if (row.period_start) { <span class="rtm-sub">{{ t("Period from") }} {{ day(row.period_start) }}</span> }</td>
                    <td>@if (row.diff_state) {
                        <app-compare-chip [state]="row.diff_state" [label]="t(diffLabel(row.diff_state)) + (row.position_change ? ' (' + signed(row.position_change) + ')' : '')" /> }
                      @else { — }
                      @if (row.previous_period_start) { <span class="rtm-sub">{{ t("vs period from") }} {{ day(row.previous_period_start) }}</span> }</td>
                    <td>@if (row.landing_url) { <span class="rtm-url" lang="">{{ row.landing_url }}</span> } @else { — }
                      @if (row.multiple_own_urls) { <span class="rtm-sub">{{ row.own_url_count }} {{ t("of our URLs in the top 10") }}</span> }</td>
                    <td>@if (row.target_url) { <span class="rtm-url" lang="">{{ row.target_url }}</span> } @else { {{ t("none") }} }
                      @if (row.target_mismatch === true) { <span class="rtm-sub rtm-flag">{{ t("Lands on another URL. Another host, scheme or trailing slash counts as another URL: a canonicalization signal.") }}</span> }
                      @if (row.target_mismatch === false) { <span class="rtm-sub">{{ t("Lands on the target page") }}</span> }</td>
                    <td>@if (row.gsc_position === null) { {{ t("No Search Console query data (see above)") }} }
                      @else if (row.gsc_position.position === null) { {{ t("Unknown: not in the stored top queries") }} }
                      @else { {{ dec(row.gsc_position.position) }} <span class="rtm-sub">{{ count(row.gsc_position.impressions) }} {{ t("impressions") }}@if (row.gsc_position.clicks !== null) { · {{ count(row.gsc_position.clicks) }} {{ t("clicks") }} }</span> }</td>
                    <td>@if (row.search_volume_estimate; as volume) { {{ count(volume.search_volume) }}
                      <span class="rtm-sub">{{ t("Provider estimate") }}@if (volume.volume_updated_at ?? volume.collected_at; as date) {, {{ day(date) }}}</span> }
                      @else { {{ t("None stored") }} }</td>
                  </tr>
                }</tbody>
              </table>
            </div>
            <app-rank-tracking-serp [rows]="m.keywords" [configuredCompetitors]="m.configured_competitors" [language]="language()"
              [describe]="describeRow" [day]="dayText" [linked]="linkedSerp()" (picked)="serpPicked.emit($event)" />
          }
          <details class="rtm-method">
            <summary>{{ t("How these numbers are calculated") }}</summary>
            <dl>@for (entry of formulaRows(m.formula); track entry[0]) {
              <dt>{{ t(formulaLabel(entry[0])) }}</dt><dd lang="en">{{ entry[1] }}</dd>
            }</dl>
            <ul>@for (note of m.notes; track note) { @if (noteText(note); as text) { <li>{{ t(text) }}</li> } }</ul>
            @if (m.ctr_table; as ctr) {
              <p>{{ t("Click-through-rate table") }} <span lang="">{{ ctr.version }}</span>, {{ t("as of") }} {{ day(ctr.as_of) }}, {{ t("source:") }} <span lang="">{{ ctr.source }}</span>@if (ctr.source_url) { (<span class="rtm-url" lang="">{{ ctr.source_url }}</span>) }.
                @if (!ctr.confirmed) { <strong>{{ t("Pending confirmation: no published source address is recorded.") }}</strong> }</p>
            } @else {
              <p>{{ t("No click-through-rate table is entered, so visibility and share of voice are unavailable.") }}</p>
            }
          </details>
        }
      }
    </section>`,
  styles: `
    .rtm { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .rtm > * { margin: 0; }
    .rtm-filters { display: flex; flex-wrap: wrap; gap: var(--space-3); } .rtm-filters .field { flex: 1 1 12rem; min-width: 0; margin: 0; }
    .rtm-filters select { width: 100%; }
    .rtm-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: var(--space-3); }
    .rtm-pair table, .rtm .metric-grid { margin: 0; }
    .rtm-table { min-width: 52rem; }
    .rtm-diff-title { margin: 0 0 var(--space-2); color: var(--color-text-muted); font-size: var(--text-sm); }
    .rtm-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .rtm-sub { display: block; color: var(--color-text-muted); font-size: var(--text-xs); }
    .rtm-flag { color: var(--color-text); }
    .rtm-url { overflow-wrap: anywhere; }
    .rtm-method dl { display: grid; gap: var(--space-1); } .rtm-method dd { margin: 0 0 var(--space-2); }
  `,
  imports: [RankTrackingSerp, CompareChip],
})
export class RankTrackingMetrics {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  readonly limits = input.required<Limits>();
  /** C23.1d: the device and SERP keyword from the page link; the page owns the address, so choices go back as outputs. */
  readonly linkedDevice = input<string | null>(null);
  readonly linkedSerp = input<number | null>(null);
  readonly devicePicked = output<string | null>();
  readonly serpPicked = output<number | null>();
  readonly ranges = RANGES;
  readonly tag = signal('');
  readonly device = signal('');
  readonly loading = signal(false);
  readonly error = signal('');
  readonly metrics = signal<Metrics | null>(null);
  private linkRead = false;
  /** Filter options come from the full keyword list: a filtered response cannot list the other tags. */
  readonly tags = computed(() => {
    const seen = new Map<string, string>();
    for (const item of this.keywords()) for (const tag of item.tags) if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  });
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    // A keyword added, edited or removed changes the numbers even when the count stays the same.
    effect(() => {
      this.keywords(); this.projectId(); this.organizationId();
      untracked(() => {
        if (!this.linkRead) { this.linkRead = true; readLinkedDevice(this.linkedDevice(), this.limits(), this.device, this.devicePicked); }
        if (this.tag() && !this.tags().includes(this.tag())) this.tag.set('');
        void this.load();
      });
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(metricsTurkish, text) : text; }

  setTag(value: string) { if (value === '' || this.tags().includes(value)) { this.tag.set(value); void this.load(); } }
  setDevice(value: string) {
    if (value === '' || this.limits().devices.includes(value)) { this.device.set(value); this.devicePicked.emit(value || null); void this.load(); }
  }

  async load() {
    const generation = ++this.generation, project = this.projectId(), tag = this.tag() || undefined, device = this.device() || undefined;
    this.error.set('');
    if (!this.keywords().length) { this.metrics.set(null); this.loading.set(false); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectRankTrackingMetrics(this.organizationId(), project, tag, device);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readMetrics(result.body, project, tag ?? null, device ?? null) : null;
      if (!data) throw new Error();
      this.metrics.set(data);
    } catch {
      if (generation === this.generation) { this.metrics.set(null); this.error.set('The rank overview is unavailable right now.'); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  periodRange(rows: MetricRow[]) {
    const days = rows.map((row) => row.period_start).filter((value): value is string => !!value).sort();
    if (!days.length) return '—';
    const first = this.day(days[0]), last = this.day(days[days.length - 1]);
    return first === last ? first : `${first} – ${last}`;
  }
  movementRows(counts: Record<string, number>) { return Object.entries(counts); }
  movementLabel(code: string) { return MOVEMENTS[code] ?? code; }
  diffLabel(state: string) { return DIFF_STATES[state] ?? DIFF_UNKNOWN; }
  /** Client-side counts over every row of this (filtered) response; unsampled rows (`null`) get no state. Known states
   * keep a fixed order, unknown codes follow, each counted apart under the generic label. */
  diffCounts(rows: MetricRow[]): [string, number][] {
    const counts = new Map<string, number>(Object.keys(DIFF_STATES).map((state) => [state, 0]));
    for (const row of rows) if (row.diff_state) counts.set(row.diff_state, (counts.get(row.diff_state) ?? 0) + 1);
    return [...counts].filter(([, count]) => count > 0);
  }
  formulaRows(formula: Record<string, string>) { return Object.entries(formula); }
  formulaLabel(code: string) { return FORMULAS[code] ?? code; }
  reason(code: string | null) { return (code && REASONS[code]) || 'Unavailable for a reason this page does not describe yet.'; }
  noteText(code: string) { return METRIC_NOTES[code] ?? null; }
  deviceLabel(value: string) { return DEVICES[value] ?? value; }
  marketText(row: MetricRow) {
    const markets = this.markets();
    const location = markets?.locations[String(row.location_code)], language = markets?.languages[row.language_code];
    return `${location ?? `${this.t('location')} ${row.location_code}`} · ${language ?? row.language_code}`;
  }
  readonly describeRow = (row: MetricRow) => `${this.marketText(row)} · ${this.t(this.deviceLabel(row.device))}`;
  readonly dayText = (value: string) => this.day(value);
  private locale() { return this.language() === 'tr' ? 'tr-TR' : 'en-GB'; }
  count(value: number | null) { return value === null ? '—' : new Intl.NumberFormat(this.locale()).format(value); }
  dec(value: string) {
    const places = value.split('.')[1]?.length ?? 0;
    return new Intl.NumberFormat(this.locale(), { minimumFractionDigits: places, maximumFractionDigits: places }).format(Number(value));
  }
  signed(value: number) { return `${value > 0 ? '+' : '−'}${Math.abs(value)}`; }
  day(value: string) {
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^\d{1,9}(?:\.\d{1,2})?$/.test(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const orNull = (value: unknown, check: (item: unknown) => boolean) => value === null || check(value);
const isPosition = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 100;

function isRow(value: unknown): value is MetricRow {
  if (!isRecord(value)) return false;
  const gsc = value['gsc_position'], volume = value['search_volume_estimate'];
  return Number.isSafeInteger(value['keyword_id']) && isText(value['keyword']) && Number.isSafeInteger(value['location_code'])
    && isText(value['language_code']) && isText(value['device']) && Array.isArray(value['tags']) && value['tags'].every(isText)
    && [true, false, null].includes(value['in_top_10'] as boolean | null) && orNull(value['position'], isPosition)
    && (value['in_top_10'] === true) === (value['position'] !== null)
    && ['period_start', 'observed_at', 'landing_url', 'target_url', 'previous_period_start', 'movement', 'diff_state'].every((key) => orNull(value[key], isText))
    && orNull(value['previous_position'], isPosition) && orNull(value['position_change'], Number.isSafeInteger)
    && orNull(value['own_url_count'], isCount) && [true, false, null].includes(value['multiple_own_urls'] as boolean | null)
    && [true, false, null].includes(value['target_mismatch'] as boolean | null)
    && orNull(volume, (item) => isRecord(item) && isCount(item['search_volume']) && orNull(item['collected_at'], isText) && orNull(item['volume_updated_at'], isText))
    && orNull(gsc, (item) => isRecord(item) && orNull(item['position'], isDecimal) && orNull(item['impressions'], isCount)
      && orNull(item['clicks'], isCount) && orNull(item['days_with_query'], isCount) && orNull(item['reason'], isText))
    && orNull(value['serp'], isSerp);
}

/** Types only: provider URLs, domains, feature codes and AI Overview states are tolerated as any text
 * (`rank_absolute` counts other result types too, so it is not capped at 100). */
function isSerp(value: unknown): value is SerpFacts {
  if (!isRecord(value)) return false;
  const ai = value['ai_overview'];
  return Array.isArray(value['results']) && value['results'].every((row) => isRecord(row) && Number.isSafeInteger(row['rank_group'])
      && Number.isSafeInteger(row['rank_absolute']) && orNull(row['url'], isText) && orNull(row['domain'], isText)
      && typeof row['own'] === 'boolean' && typeof row['configured_competitor'] === 'boolean')
    && Array.isArray(value['features']) && value['features'].every(isText) && typeof value['features_truncated'] === 'boolean'
    && isRecord(ai) && orNull(ai['state'], isText) && [true, false, null].includes(ai['cited'] as boolean | null)
    && Array.isArray(ai['cited_hosts']) && ai['cited_hosts'].every(isText);
}

function isSummary(value: unknown): value is Summary {
  if (!isRecord(value)) return false;
  const average = value['average_position'], buckets = value['buckets'], movement = value['movement'], cannibal = value['cannibalization'];
  const visibility = value['visibility'], share = value['share_of_voice'], gsc = value['search_console'];
  return ['keywords_total', 'keywords_observed', 'keywords_not_yet_observed', 'collected_depth'].every((key) => isCount(value[key]))
    && isRecord(average) && orNull(average['value'], isDecimal) && isCount(average['keywords_in_top_10']) && isCount(average['keywords_not_in_top_10'])
    && isRecord(buckets) && Object.values(buckets).every((item) => orNull(item, isCount))
    && isRecord(movement) && Object.values(movement).every(isCount)
    && isRecord(cannibal) && orNull(cannibal['health_pct'], isDecimal)
    && ['keywords_in_top_10', 'multiple_own_urls', 'keywords_with_target_url', 'target_mismatch'].every((key) => isCount(cannibal[key]))
    && isRecord(visibility) && orNull(visibility['value_pct'], isDecimal) && orNull(visibility['reason'], isText)
    && (visibility['value_pct'] === null) !== (visibility['reason'] === null)
    && isRecord(share) && orNull(share['reason'], isText) && Array.isArray(share['domains'])
    && share['domains'].every((row) => isRecord(row) && isText(row['scope']) && orNull(row['domain'], isText) && orNull(row['share_pct'], isDecimal) && isCount(row['keywords_in_top_10']))
    && ['keywords_with_volume', 'keywords_without_volume'].every((key) => isCount(share[key]))
    && isRecord(gsc) && orNull(gsc['reason'], isText) && orNull(gsc['source'], isText) && orNull(gsc['property'], isText)
    && isCount(gsc['other_properties_with_query_evidence']) && orNull(gsc['days_with_report'], isCount) && orNull(gsc['window_days'], isCount);
}

/** The metrics for this project and these filters; a malformed body is rejected whole. Unknown codes and extra keys
 * are tolerated (a later version may add them) and read with a generic fallback. */
export function readMetrics(body: Record<string, unknown>, project: number, tag: string | null, device: string | null): Metrics | null {
  const filters = body['filters'], ctr = body['ctr_table'], formula = body['formula'];
  if (body['project_id'] !== project || body['method_version'] !== 'rank-metrics-v1' || !isRecord(filters)
    || (filters['tag'] === null ? tag !== null : typeof filters['tag'] !== 'string' || tag === null || filters['tag'].toLowerCase() !== tag.toLowerCase())
    || filters['device'] !== device || !isSummary(body['summary']) || !Array.isArray(body['keywords']) || !body['keywords'].every(isRow)
    || !isRecord(formula) || !Object.values(formula).every(isText) || !Array.isArray(body['notes']) || !body['notes'].every(isText)
    || !Array.isArray(body['configured_competitors']) || !body['configured_competitors'].every(isText)
    || !orNull(ctr, (item) => isRecord(item) && isText(item['version']) && isText(item['as_of']) && isText(item['source'])
      && orNull(item['source_url'], isText) && typeof item['confirmed'] === 'boolean')) return null;
  return body as unknown as Metrics;
}

export const metricsTurkish: Readonly<Record<string, string>> = {
  'Rank overview': 'Sıralama özeti',
  'Read from the stored samples only; nothing is requested to show this. Each keyword’s latest sample is compared with its own previous one.': 'Yalnızca kayıtlı örneklerden okunur; bunu göstermek için hiçbir istek yapılmaz. Her anahtar kelimenin en son örneği kendi önceki örneğiyle karşılaştırılır.',
  'No keyword is tracked yet, so there is nothing to measure.': 'Henüz takip edilen anahtar kelime yok; bu yüzden ölçülecek bir şey yok.',
  'Tag': 'Etiket',
  'All tags': 'Tüm etiketler',
  'Device': 'Cihaz',
  'All devices': 'Tüm cihazlar',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
  'Loading the rank overview.': 'Sıralama özeti yükleniyor.',
  'The rank overview is unavailable right now.': 'Sıralama özeti şu anda kullanılamıyor.',
  'No tracked keyword matches these filters.': 'Bu filtrelere uyan takip edilen anahtar kelime yok.',
  'None of these keywords has been sampled yet. Results appear after the first sample of a period.': 'Bu anahtar kelimelerin hiçbiri henüz örneklenmedi. Sonuçlar bir dönemin ilk örneğinden sonra görünür.',
  'Latest samples: periods starting': 'En son örnekler: başlangıcı şu olan dönemler:',
  'Each keyword uses its own latest period, so a paused keyword keeps its older sample.': 'Her anahtar kelime kendi en son dönemini kullanır; bu yüzden duraklatılmış bir anahtar kelime eski örneğini korur.',
  'not sampled yet.': 'henüz örneklenmedi.',
  'Average position': 'Ortalama konum',
  'None in the top 10': 'İlk 10’da hiçbiri yok',
  'in the returned top 10': 'dönen ilk 10’da',
  'not in it (counted apart)': 'içinde değil (ayrı sayılır)',
  'Visibility': 'Görünürlük',
  'Unavailable': 'Kullanılamıyor',
  'Click-through-rate model estimate, not clicks': 'Tıklama oranı modeline dayalı tahmin, tıklama değil',
  'Cannibalization health': 'Yamyamlaşma sağlığı',
  'with two or more of our URLs in the top 10': 'anahtar kelimede ilk 10’da iki veya daha fazla URL’miz var',
  'Target page mismatch': 'Hedef sayfa uyuşmazlığı',
  'ranking keywords with a target page that land on another URL': 'hedef sayfası olan ve başka bir URL’ye düşen sıralanan anahtar kelimeler',
  'Keywords per position range': 'Konum aralığına göre anahtar kelimeler',
  'Not collected: samples stop at position': 'Toplanmadı: örnekler şu konumda durur:',
  'Change since each keyword’s previous sample': 'Her anahtar kelimenin önceki örneğinden bu yana değişim',
  'Entered the top 10': 'İlk 10’a girdi',
  'Fell out of the returned top 10': 'Dönen ilk 10’dan düştü',
  'Improved': 'Yükseldi',
  'Declined': 'Geriledi',
  'Unchanged': 'Değişmedi',
  'Still not in the returned top 10': 'Hâlâ dönen ilk 10’da değil',
  'No earlier sample to compare': 'Karşılaştırılacak önceki örnek yok',
  'Share of voice': 'Ses payı',
  'Search-volume-weighted share among this project and its configured competitors': 'Bu proje ve yapılandırılmış rakipleri arasında arama hacmiyle ağırlıklandırılmış pay',
  'Website': 'Web sitesi',
  'Share': 'Pay',
  'Keywords in the top 10': 'İlk 10’daki anahtar kelimeler',
  'this project': 'bu proje',
  'sampled keywords with a provider search volume estimate': 'örneklenmiş anahtar kelimenin sağlayıcı arama hacmi tahmini var',
  'without one (left out)': 'yok (dışarıda bırakıldı)',
  'Shares are rounded and may not add up to exactly 100 %.': 'Paylar yuvarlanır ve toplamı tam olarak %100 olmayabilir.',
  'configured competitor addresses are unusable or one of our own websites and are left out.': 'yapılandırılmış rakip adresi kullanılamıyor ya da kendi web sitelerimizden biri olduğu için dışarıda bırakıldı.',
  'Search Console position': 'Search Console konumu',
  'From the latest Search Console import': 'En son Search Console içe aktarımından',
  'From the stored daily Search Console reports': 'Kayıtlı günlük Search Console raporlarından',
  'for': 'mülk:',
  'web search, the whole property: all countries and devices.': 'web araması, mülkün tamamı: tüm ülkeler ve cihazlar.',
  'days have a stored report.': 'günün kayıtlı raporu var.',
  'other properties also have query data; they are not mixed in.': 'başka mülkün de sorgu verisi var; bunlar karıştırılmaz.',
  'Latest sample per keyword': 'Anahtar kelime başına en son örnek',
  'Keyword': 'Anahtar kelime',
  'Sampled position': 'Örneklenen konum',
  'Change vs this keyword’s previous sample': 'Bu anahtar kelimenin önceki örneğine göre değişim',
  'Keywords in this view by change vs each keyword’s own previous sample': 'Bu görünümdeki anahtar kelimelerin, her birinin kendi önceki örneğine göre değişimi',
  'Changed in a way this page does not describe yet': 'Bu sayfanın henüz açıklamadığı bir şekilde değişti',
  'Landing page': 'Açılış sayfası',
  'Target page': 'Hedef sayfa',
  'Search volume': 'Arama hacmi',
  'location': 'konum',
  'Not sampled yet': 'Henüz örneklenmedi',
  'Not in the returned top 10': 'Dönen ilk 10’da değil',
  'Period from': 'Dönem başlangıcı:',
  'vs period from': 'karşılaştırılan dönem başlangıcı:',
  'of our URLs in the top 10': 'URL’miz ilk 10’da',
  'none': 'yok',
  'Lands on another URL. Another host, scheme or trailing slash counts as another URL: a canonicalization signal.': 'Başka bir URL’ye düşüyor. Farklı bir ana makine, şema veya sondaki eğik çizgi başka bir URL sayılır: bu bir kanonikleştirme sinyalidir.',
  'Lands on the target page': 'Hedef sayfaya düşüyor',
  'No Search Console query data (see above)': 'Search Console sorgu verisi yok (yukarıya bakın)',
  'Click-through-rate table pending confirmation': 'Tıklama oranı tablosu onay bekliyor',
  'Unknown: not in the stored top queries': 'Bilinmiyor: kayıtlı en iyi sorgularda yok',
  'impressions': 'gösterim',
  'clicks': 'tıklama',
  'Provider estimate': 'Sağlayıcı tahmini',
  'None stored': 'Kayıtlı değil',
  'How these numbers are calculated': 'Bu sayılar nasıl hesaplanır',
  'Position change': 'Konum değişimi',
  'Movement': 'Hareket',
  'Click-through-rate table': 'Tıklama oranı tablosu',
  'as of': 'tarih:',
  'source:': 'kaynak:',
  'Pending confirmation: no published source address is recorded.': 'Onay bekliyor: yayımlanmış bir kaynak adresi kaydedilmedi.',
  'No click-through-rate table is entered, so visibility and share of voice are unavailable.': 'Tıklama oranı tablosu girilmedi; bu yüzden görünürlük ve ses payı kullanılamıyor.',
  'Unavailable for a reason this page does not describe yet.': 'Bu sayfanın henüz açıklamadığı bir nedenle kullanılamıyor.',
  'Unavailable: no click-through-rate table has been entered for the platform yet.': 'Kullanılamıyor: platform için henüz bir tıklama oranı tablosu girilmedi.',
  'Unavailable: the stored click-through-rate table is not valid.': 'Kullanılamıyor: kayıtlı tıklama oranı tablosu geçerli değil.',
  'Unavailable: no keyword has been sampled yet.': 'Kullanılamıyor: henüz hiçbir anahtar kelime örneklenmedi.',
  'Unavailable: this project has no competitor websites configured.': 'Kullanılamıyor: bu projede yapılandırılmış rakip web sitesi yok.',
  'Unavailable: no sampled keyword has a stored search volume.': 'Kullanılamıyor: örneklenmiş hiçbir anahtar kelimenin kayıtlı arama hacmi yok.',
  'Unavailable: neither this project nor a competitor is in the returned top 10 of a keyword with a search volume.': 'Kullanılamıyor: arama hacmi olan bir anahtar kelimenin dönen ilk 10’unda ne bu proje ne de bir rakip var.',
  'No URL-prefix Search Console property on a current project website address has query data here. A domain property, or one on an earlier website address, also reads this way.': 'Burada, projenin güncel web sitesi adresindeki URL ön ekli bir Search Console mülkünün sorgu verisi yok. Alan adı mülkü veya eski bir web sitesi adresindeki mülk de böyle görünür.',
  'The Search Console property has no stored query report or query import yet.': 'Search Console mülkünün henüz kayıtlı bir sorgu raporu veya sorgu içe aktarımı yok.',
  'Positions are sampled organic ranks from one returned top 10 per market and device, not a universal rank.': 'Konumlar, pazar ve cihaz başına dönen tek bir ilk 10’dan örneklenen organik sıralamalardır; evrensel bir sıralama değildir.',
  'A keyword not in the returned top 10 is counted apart and never given an assumed position.': 'Dönen ilk 10’da olmayan bir anahtar kelime ayrı sayılır ve ona hiçbir zaman varsayılan bir konum verilmez.',
  'Samples stop at position 10, so the ranges past 10 are not collected, not zero.': 'Örnekler 10. konumda durur; bu yüzden 10’un ötesindeki aralıklar sıfır değil, toplanmamıştır.',
  'Movement compares each keyword with its own previous sample; missed or paused periods are not filled in.': 'Hareket, her anahtar kelimeyi kendi önceki örneğiyle karşılaştırır; kaçırılan veya duraklatılan dönemler doldurulmaz.',
  'Visibility is an estimate from a click-through-rate table, not measured clicks.': 'Görünürlük, ölçülmüş tıklamalar değil, bir tıklama oranı tablosundan yapılan bir tahmindir.',
  'A keyword not in the returned top 10 adds 0 to visibility, so it can only understate.': 'Dönen ilk 10’da olmayan bir anahtar kelime görünürlüğe 0 ekler; bu yüzden değer yalnızca olduğundan düşük çıkabilir.',
  'Search volumes are provider estimates from keyword discovery runs and keep their date.': 'Arama hacimleri, anahtar kelime keşfi çalıştırmalarından gelen sağlayıcı tahminleridir ve tarihlerini korur.',
  'Keywords without a stored search volume are left out of share of voice and counted. A volume exists only when a keyword discovery run returned the keyword as a suggestion; the seed keyword itself never has one.': 'Kayıtlı arama hacmi olmayan anahtar kelimeler ses payının dışında bırakılır ve sayılır. Hacim yalnızca bir anahtar kelime keşfi çalıştırması anahtar kelimeyi öneri olarak döndürdüğünde vardır; başlangıç anahtar kelimesinin kendisinin hiçbir zaman hacmi olmaz.',
  'Search volumes have no device: a keyword tracked on desktop and on mobile counts twice when both are shown.': 'Arama hacimlerinin cihazı yoktur: masaüstünde ve mobilde takip edilen bir anahtar kelime, ikisi birlikte gösterildiğinde iki kez sayılır.',
  'Share of voice is among this project and its configured competitors only. Our websites match their exact addresses; a competitor matches with or without “www.”.': 'Ses payı yalnızca bu proje ve yapılandırılmış rakipleri arasındadır. Web sitelerimiz tam adresleriyle eşleşir; bir rakip “www.” ile veya onsuz eşleşir.',
  'A website not in the returned top 10 adds 0 to share of voice.': 'Dönen ilk 10’da olmayan bir web sitesi ses payına 0 ekler.',
  'The Search Console position is an impression-weighted average over a date range.': 'Search Console konumu, bir tarih aralığı boyunca gösterimle ağırlıklandırılmış bir ortalamadır.',
  'It covers the whole property, all countries and devices, web search, not the keyword’s market and device.': 'Anahtar kelimenin pazarını ve cihazını değil; mülkün tamamını, tüm ülkeleri ve cihazları, web aramasını kapsar.',
  'Only the stored top queries are read; a keyword not among them is unknown, not “no impressions”.': 'Yalnızca kayıtlı en iyi sorgular okunur; bunların arasında olmayan bir anahtar kelime “gösterim yok” değil, bilinmiyor demektir.',
  'It is shown beside the sampled position and never mixed into it.': 'Örneklenen konumun yanında gösterilir ve hiçbir zaman onunla karıştırılmaz.',
};
