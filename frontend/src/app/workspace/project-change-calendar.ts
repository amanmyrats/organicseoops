import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { CompareChip } from './compare-chip';

const METHOD = 'change-calendar-v1';
export const SOURCES = ['pages', 'audit_issues', 'rank_moves', 'referring_domains', 'crux_regressions'] as const;
export const SOURCE_LABELS: Readonly<Record<string, string>> = {
  pages: 'Crawled pages', audit_issues: 'Audit issues', rank_moves: 'Rank moves', referring_domains: 'Referring hosts',
  crux_regressions: 'Field speed (CrUX)',
};
/** Where each source's own screen is; the calendar never deep-links by id (those screens pick snapshots themselves). */
const SOURCE_PAGES: Readonly<Record<string, string>> = {
  pages: 'site-health', audit_issues: 'site-health', rank_moves: 'rank-tracking', referring_domains: 'backlinks',
  crux_regressions: 'page-speed',
};
export const PAGE_STATES = ['new', 'lost', 'entered', 'left', 'unchanged'] as const;
/** Crawl page membership (C04.1c): new/lost only where definite; otherwise entered/left the crawled set. */
export const PAGE_LABELS: Readonly<Record<string, string>> = {
  new: 'Newly found as a page', lost: 'No longer found as a page by the crawl', entered: 'Entered the crawled set',
  left: 'Left the crawled set', unchanged: 'Found as a page in both crawls',
};
export const ISSUE_STATES = ['new', 'fixed', 'not_reevaluated', 'persisting'] as const;
export const ISSUE_LABELS: Readonly<Record<string, string>> = {
  new: 'New issues', fixed: 'Fixed', not_reevaluated: 'Not re-evaluated (not counted as fixed)', persisting: 'Persisting',
};
/** Chip tone per audit state: more issues is the declining direction; not re-evaluated stays neutral. */
const ISSUE_CHIPS: Readonly<Record<string, string>> = { new: 'declined', fixed: 'improved', not_reevaluated: 'not_comparable', persisting: 'unchanged' };
export const BAND_LABELS: Readonly<Record<string, string>> = {
  poor: 'Poor', needs_work: 'Needs work', good: 'Good', excellent: 'Excellent', not_scored: 'Not scored',
};
/** Rank moves (C04.1b/C04.3b): keywords vs their own previous sample; only the returned top 10 is collected. */
export const RANK_STATES = ['improved', 'declined', 'unchanged', 'entered', 'left', 'not_comparable', 'no_baseline'] as const;
export const RANK_LABELS: Readonly<Record<string, string>> = {
  improved: 'Improved', declined: 'Declined', unchanged: 'Unchanged', entered: 'Entered the returned top 10',
  left: 'Left the returned top 10', not_comparable: 'Still not in the returned top 10', no_baseline: 'No earlier sample to compare',
};
/** Referring hosts (C04.1d): membership of the stored 20-record sample only, never gained or lost links. */
export const HOST_STATES = ['entered', 'left', 'unchanged'] as const;
export const HOST_LABELS: Readonly<Record<string, string>> = {
  entered: 'Referring hosts that entered the stored 20-record sample', left: 'Referring hosts that left the stored 20-record sample',
  unchanged: 'Referring hosts in both samples',
};
export const SCOPE_LABELS: Readonly<Record<string, string>> = { project: 'This project', competitor: 'Competitor' };
/** CrUX (C04.3c, `material-crux-threshold-candidate-v1`): field-data candidates, never a confirmed regression. */
export const CRUX_STATES = ['material_threshold_worsening_candidate', 'below_material_change_floor', 'no_threshold_worsening_observed',
  'incomparable_source_periods', 'unknown_insufficient_eligible_periods', 'unknown_relative_zero_baseline', 'unknown_exact_numeric_precision'] as const;
export const CRUX_LABELS: Readonly<Record<string, string>> = {
  material_threshold_worsening_candidate: 'Material worsening candidate (field data)',
  below_material_change_floor: 'Worse grade, below the material change floor',
  no_threshold_worsening_observed: 'No threshold worsening observed',
  incomparable_source_periods: 'Periods not comparable',
  unknown_insufficient_eligible_periods: 'Unknown: not enough eligible periods',
  unknown_relative_zero_baseline: 'Unknown: the previous value was zero',
  unknown_exact_numeric_precision: 'Unknown: the value is too precise to compare exactly',
};
/** Chip tone per CrUX state: only a material candidate carries a tone; no worsening is never "improved". */
const CRUX_CHIPS: Readonly<Record<string, string>> = { material_threshold_worsening_candidate: 'declined', no_threshold_worsening_observed: 'unchanged' };
export const NOT_ASSESSED: Readonly<Record<string, string>> = {
  not_assessed_original_integrity_unknown: 'Not assessed: the original stored response of this older collection cannot be verified.',
  not_assessed_source_needs_review: 'Not assessed: the stored source needs review.',
  not_assessed_source_not_current: 'Not assessed: the member, key or source that collected it is no longer current.',
};
export const GRADE_LABELS: Readonly<Record<string, string>> = { good: 'Good', needs_improvement: 'Needs improvement', poor: 'Poor', unknown: 'Unknown' };
export const FORM_FACTORS: Readonly<Record<string, string>> = { PHONE: 'Phone', DESKTOP: 'Desktop', TABLET: 'Tablet' };
export const GRAINS: Readonly<Record<string, string>> = { page: 'This page', origin: 'Whole origin' };
/** Frontend copy of `change_calendar.RULES` (the served rules are English only). */
export const RULES = [
  'Days are UTC days. Each event is dated by the UTC day its later snapshot completed and is compared with that source’s previous stored snapshot, which can be older than this month; its base date is shown.',
  'One event per snapshot: several crawls on one day are never added together. A compared snapshot is an event even when nothing changed.',
  'Crawled pages, audit issues and referring hosts: a source’s first snapshot has no baseline and no counts. It is never counted as new.',
  'Crawled pages: page membership between two completed crawls. New or no longer found only where the crawl lacking the page answered it definitely, or was complete with the same seed URLs; otherwise a page entered or left the crawled set. No longer found never means deleted.',
  'Audit issues: stored site health scores only, compared with the previous stored score under the project’s current suppressions. Fixed only where the later crawl evaluated the URL, otherwise not re-evaluated. Inexact counts are lower bounds.',
  'A crawl without a site health score has no audit event: it is not scored, which is not the same as no change.',
  'Rank moves: one event per UTC day on which tracked keywords were sampled, each keyword compared with its own previous sample. Only the top 10 is collected, so entering or leaving it is never new or lost.',
  'Referring hosts: one event per stored backlink sample, compared with the previous sample of the same target. Hosts entered or left the 20-record sample; that is never a gained or lost link.',
  'Field speed (CrUX): one event per stored collection, dated by the day it was collected. Each compares its own two latest 28-day periods; a material worsening is a field-data candidate, never a confirmed regression.',
  'Each source reads a limited number of snapshots per month, newest first. When a source reaches its limit, its older events in the month are left out and this page says so.',
  'An empty day means no included source completed a snapshot that day: nothing was observed. It never means nothing changed.',
] as const;
export const MESSAGES = {
  invalid: 'Choose a valid organization and project.',
  forbidden: 'You do not have access to this project’s change calendar.',
  failed: 'The change calendar is unavailable right now. Try again.',
} as const;

type PageEvent = { source: 'pages'; at: string; crawl_run_id: number; base: { crawl_run_id: number; at: string; coverage_state: string } | null;
  counts: Record<string, number> | null; seeds_match: boolean | null; coverage_state: string; status: string; site_health_scored: boolean };
type AuditEvent = { source: 'audit_issues'; at: string; crawl_run_id: number; score: number | null; band: string;
  base: { crawl_run_id: number; at: string; score: number | null } | null; counts: Record<string, number> | null; exact: boolean | null;
  score_change: number | null };
type RankEvent = { source: 'rank_moves'; at: string; date: string; keywords_sampled: number;
  base: { per_keyword: true; earliest_period_start: string; latest_period_start: string } | null; counts: Record<string, number> };
type HostEvent = { source: 'referring_domains'; at: string; job_id: number; scope: string; hostname: string | null;
  base: { job_id: number; at: string } | null; counts: Record<string, number> | null; baseline_not_loaded: boolean };
type Period = { start: string; end: string };
type CruxSide = { p75: number | string | null; grade: string; state: string };
type CruxMetric = { metric: string; unit: string; state: string; absolute_increase: string | null; previous: CruxSide | null; current: CruxSide | null };
type CruxEvent = { source: 'crux_regressions'; at: string; observation_id: number; job_id: number; state: string;
  form_factor: string | null; observed_grain: string | null; origin_fallback: boolean | null; period_contract: string | null;
  base: Period | null; period: Period | null; counts: Record<string, number> | null; metrics: CruxMetric[]; same_periods_as: number | null };
type OtherEvent = { source: string; at: string };
export type CalendarEvent = PageEvent | AuditEvent | RankEvent | HostEvent | CruxEvent | OtherEvent;
/** One label–value line of an event; `data` values (hostnames) are shown untranslated with `lang=""`. */
type Pair = { label: string; value: string; data?: boolean };
type SourceInfo = { source: string; method: string; truncated: boolean };
export type Calendar = { project_id: number; method: string; month: string; timezone: 'UTC'; sources: SourceInfo[];
  sources_not_included: string[]; days: { date: string; events: CalendarEvent[] }[]; methodology: { method: string } };
type Cell = { date: string; day: number; future: boolean; events: CalendarEvent[]; sources: { source: string; count: number }[] };

/**
 * C04.3d1–d2: one project's changes per UTC day (`change-calendar-v1`), a month at a time, every source worded with its
 * own C04.1x vocabulary (entered/left never new/lost; CrUX candidates never confirmed regressions) and linked to its screen.
 * One request per month: a language switch or a day choice never refetches (CrUX events read private artifacts).
 */
@Component({
  selector: 'app-project-change-calendar',
  imports: [RouterLink, CompareChip],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="cc-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Overview") }}</span>
        <h1 id="cc-title">{{ t("Change calendar") }}</h1>
        <p class="lead">{{ t("What changed in this project, day by day, from the snapshots it has stored. Each change is compared with the snapshot before it.") }}</p>
      </header>
      <nav class="cal-nav" [attr.aria-label]="t('Month')">
        <button type="button" class="button-secondary" [disabled]="loading() || !previousMonth()" (click)="go(previousMonth())">{{ t("Previous month") }}</button>
        <h2 class="cal-month" aria-live="polite">{{ monthTitle() }}</h2>
        <button type="button" class="button-secondary" [disabled]="loading() || !nextMonth()" (click)="go(nextMonth())">{{ t("Next month") }}</button>
      </nav>
      @if (error()) {
        <p role="alert" class="alert alert-warning">{{ t(error()) }}</p>
        @if (error() === messages.failed) { <button type="button" class="button-secondary" (click)="load()">{{ t("Retry") }}</button> }
      }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading this month’s changes.") }}</p>
      }
      @if (calendar(); as data) {
        <p class="field-help">{{ t("Days are UTC days.") }}</p>
        @for (item of truncatedSources(); track item.source) {
          <p class="alert alert-info cal-note">{{ t(sourceLabel(item.source)) }}: {{ t("the monthly limit was reached, so its older events this month are left out.") }}</p>
        }
        @if (data.sources_not_included.length) {
          <p class="alert alert-info cal-note">{{ t("Not included yet, so a day without them says nothing about them:") }}
            @for (source of data.sources_not_included; track source; let last = $last) { {{ t(sourceLabel(source)) }}@if (!last) {, } }</p>
        }
        <div class="cal-grid" role="group" [attr.aria-label]="t('Days of the month')">
          @for (name of weekdays(); track $index) { <span class="cal-weekday" aria-hidden="true">{{ name }}</span> }
          @for (blank of leading(); track $index) { <span aria-hidden="true"></span> }
          @for (cell of cells(); track cell.date) {
            @if (cell.future) {
              <span class="cal-day is-future" aria-hidden="true"><span class="cal-num">{{ cell.day }}</span></span>
            } @else {
              <button type="button" class="cal-day" [class.has-events]="cell.events.length" [attr.aria-pressed]="cell.date === selected()"
                [attr.aria-label]="dayTitle(cell.date) + ': ' + (cell.events.length ? t('Events:') + ' ' + cell.events.length : t('nothing observed'))"
                (click)="selected.set(cell.date)">
                <span class="cal-num">{{ cell.day }}</span>
                @if (cell.events.length) {
                  <span class="cal-total">{{ cell.events.length }}</span>
                  @for (item of cell.sources; track item.source) {
                    <span class="badge cal-src" [attr.data-source]="item.source">{{ t(sourceLabel(item.source)) }} · {{ item.count }}</span>
                  }
                }
              </button>
            }
          }
        </div>
        @if (!data.days.length) {
          <div class="empty-state">
            <strong>{{ t("Nothing observed this month") }}</strong>
            <span>{{ t("No included source completed a snapshot in this month. That does not mean nothing changed.") }}</span>
          </div>
        }
        @if (selectedCell(); as cell) {
          <section class="cal-detail" aria-labelledby="cc-day">
            <h2 id="cc-day">{{ dayTitle(cell.date) }}</h2>
            @if (!cell.events.length) {
              <p class="empty-state">{{ t("Nothing observed on this day: no included source completed a snapshot. That does not mean nothing changed.") }}
                @if (truncatedSources().length) { {{ t("Some sources reached their monthly limit, so their older events may be missing.") }} }</p>
            } @else {
              <ol class="cal-events">
                @for (event of cell.events; track eventKey(event)) {
                  <li class="card cal-event">
                    <p class="cal-head"><strong>{{ t(sourceLabel(event.source)) }}</strong> · <span class="muted">{{ eventTime(event) }}</span></p>
                    @if (pairs(event); as lines) {
                      @if (lines.length) {
                        <dl class="cal-pairs">
                          @for (line of lines; track line.label) { <div><dt>{{ t(line.label) }}</dt><dd [attr.lang]="line.data ? '' : null">{{ line.value }}</dd></div> }
                        </dl>
                      }
                    }
                    @switch (event.source) {
                      @case ('pages') {
                        @let e = asPages(event);
                        @if (!e.base || !e.counts) {
                          <p class="field-help">{{ t("No earlier completed crawl to compare with (no baseline).") }}</p>
                        } @else {
                          <ul class="cal-chips">
                            @for (state of pageStates; track state) {
                              @if (e.counts[state]) { <li><app-compare-chip [state]="state" [label]="t(pageLabels[state]) + ': ' + e.counts[state]" /></li> }
                            }
                          </ul>
                          @if (!hasCounts(e.counts)) { <p class="field-help">{{ t("No page was found in either crawl.") }}</p> }
                          @if (e.seeds_match === false) { <p class="field-help">{{ t("The two crawls started from different seed URLs, so pages read as entered or left, not new or no longer found.") }}</p> }
                          @if (e.coverage_state !== 'complete_for_crawl_scope' || e.base.coverage_state !== 'complete_for_crawl_scope') {
                            <p class="field-help">{{ t("At least one of the two crawls was partial.") }}</p>
                          }
                        }
                        @if (!e.site_health_scored) { <p class="field-help">{{ t("This crawl has no site health score, so it has no audit issue event: not scored, not “no change”.") }}</p> }
                      }
                      @case ('audit_issues') {
                        @let e = asAudit(event);
                        @if (!e.base || !e.counts) {
                          <p class="field-help">{{ t("The first scored crawl: nothing to compare with (no baseline).") }}</p>
                        } @else {
                          @if (hasCounts(e.counts)) {
                            <ul class="cal-chips">
                              @for (state of issueStates; track state) {
                                @if (e.counts[state]) { <li><app-compare-chip [state]="issueChips[state]" [label]="t(issueLabels[state]) + ': ' + (e.exact === false ? t('at least') + ' ' : '') + e.counts[state]" /></li> }
                              }
                            </ul>
                          } @else {
                            <p class="field-help">{{ t(e.exact === false ? "No issue change found in the stored lists, which were cut off: this is not proof of no change." : "No issue changed between the two scored crawls.") }}</p>
                          }
                          @if (e.exact === false) { <p class="field-help">{{ t("Counts are lower bounds: the stored URL lists were cut off.") }}</p> }
                        }
                      }
                      @case ('rank_moves') {
                        @let e = asRank(event);
                        <p class="field-help">{{ t("Each keyword is compared with its own previous sample; counts are keywords.") }}</p>
                        <ul class="cal-chips">
                          @for (state of rankStates; track state) {
                            @if (e.counts[state]) { <li><app-compare-chip [state]="state" [label]="t(rankLabels[state]) + ': ' + e.counts[state]" /></li> }
                          }
                        </ul>
                        @if (!e.base) { <p class="field-help">{{ t("No keyword sampled this day had an earlier sample (no baseline).") }}</p> }
                      }
                      @case ('referring_domains') {
                        @let e = asHosts(event);
                        @if (!e.base || !e.counts) {
                          <p class="field-help">{{ t(e.baseline_not_loaded
                            ? "The earlier sample of this target was not read (scan limit reached): baseline not loaded. This is not necessarily its first sample."
                            : "The first stored sample of this target: nothing to compare with (no baseline).") }}</p>
                        } @else {
                          <ul class="cal-chips">
                            @for (state of hostStates; track state) {
                              @if (e.counts[state]) { <li><app-compare-chip [state]="state" [label]="t(hostLabels[state]) + ': ' + e.counts[state]" /></li> }
                            }
                          </ul>
                          @if (!hasCounts(e.counts)) { <p class="field-help">{{ t("Neither sample listed a referring host.") }}</p> }
                          <p class="field-help">{{ t("The sample holds the 20 most recently seen links, so a host can leave it only because newer links pushed it out. Entered or left is never a gained or lost link.") }}</p>
                        }
                      }
                      @case ('crux_regressions') {
                        @let e = asCrux(event);
                        @if (e.state !== 'assessed') {
                          <p class="field-help">{{ t(notAssessed(e.state)) }}</p>
                        } @else {
                          @if (!e.metrics.length) { <p class="field-help">{{ t("No metric was stored in this collection.") }}</p> }
                          <ul class="cal-metrics">
                            @for (metric of e.metrics; track metric.metric) {
                              <li>
                                <app-compare-chip [state]="cruxChip(metric.state)" [label]="metric.metric + ': ' + t(cruxLabel(metric.state))" />
                                <span class="muted">{{ t("Previous period") }}: {{ side(metric.previous, metric.unit) }} · {{ t("Latest period") }}: {{ side(metric.current, metric.unit) }}
                                  @if (metric.absolute_increase !== null) { · {{ t("increase") }}: {{ metric.absolute_increase }}{{ metric.unit === 'ms' ? ' ms' : '' }} }</span>
                              </li>
                            }
                          </ul>
                          @if (e.origin_fallback) { <p class="field-help">{{ t("Page data was unavailable, so these are whole-origin figures.") }}</p> }
                          @if (e.period_contract === 'not_comparable') { <p class="field-help">{{ t("The two periods are not 28-day windows a week apart, so they are not compared.") }}</p> }
                          <p class="field-help">{{ t("A material worsening candidate needs a worse grade plus the absolute and the 20% relative floor. It is field data, not a confirmed or causal regression.") }}</p>
                        }
                        @if (e.same_periods_as !== null) { <p class="field-help">{{ t("This collection repeats the comparison of an earlier one with the same page, form factor and periods (named above).") }}</p> }
                      }
                      @default {
                        <p class="field-help">{{ t("Details of this change are shown on its own page for now.") }}</p>
                      }
                    }
                    @if (sourcePage(event.source); as page) {
                      <a [routerLink]="['/app/' + page, organizationId, projectId]">{{ t(linkLabel(event.source)) }}</a>
                    }
                  </li>
                }
              </ol>
            }
          </section>
        }
      }
      <details class="cal-method">
        <summary>{{ t("How the calendar is built") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        @if (calendar(); as data) {
          <p class="field-help">{{ t("Method") }} <code lang="en">{{ data.methodology.method }}</code>;
            @for (item of data.sources; track item.source; let last = $last) { {{ t(sourceLabel(item.source)) }}: <code lang="en">{{ item.method }}</code>@if (!last) {; } }</p>
        }
      </details>
    </section>
  `,
  styles: `
    .cal-nav { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); margin-block: var(--space-4); }
    .cal-month { margin: 0; font-size: var(--text-lg); text-align: center; }
    .cal-note { margin: 0 0 var(--space-2); }
    .cal-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--space-1); margin-block: var(--space-4); }
    .cal-weekday { font-size: var(--text-xs); color: var(--color-text-muted); text-align: center; }
    .cal-day { display: flex; flex-direction: column; align-items: flex-start; gap: var(--space-1); min-height: 5.5rem; min-width: 0;
      padding: var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface);
      color: var(--color-text); font: inherit; text-align: start; cursor: pointer; }
    .cal-day.has-events { border-color: var(--color-accent-border); background: var(--color-accent-soft); }
    .cal-day[aria-pressed="true"] { border-color: var(--color-accent); box-shadow: inset 0 0 0 1px var(--color-accent); }
    .cal-day.is-future { background: var(--color-surface-muted); color: var(--color-text-subtle); cursor: default; }
    .cal-num { font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; }
    .cal-total { display: none; font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-accent); }
    .cal-src { max-width: 100%; font-size: var(--text-xs); white-space: normal; overflow-wrap: anywhere; }
    .cal-detail { display: grid; gap: var(--space-3); margin-top: var(--space-6); }
    .cal-detail h2, .cal-event p { margin: 0; }
    .cal-events { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
    .cal-event { display: grid; gap: var(--space-2); }
    .cal-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .cal-pairs { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-4); margin: 0; }
    .cal-pairs div { display: flex; flex-wrap: wrap; gap: var(--space-1); min-width: 0; }
    .cal-pairs dt { color: var(--color-text-muted); }
    .cal-pairs dt::after { content: ":"; }
    .cal-pairs dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .cal-metrics { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .cal-metrics li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
    .cal-method { margin-top: var(--space-8); }
    .cal-method ul { display: grid; gap: var(--space-2); padding-left: var(--space-5); }
    @media (max-width: 48rem) {
      .cal-day { min-height: 3rem; padding: var(--space-1); }
      .cal-src { display: none; }
      .cal-total { display: block; }
    }
  `,
})
export class ProjectChangeCalendar implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(changeCalendarTurkish, text) : text; }
  readonly rules = RULES;
  readonly messages = MESSAGES;
  readonly pageStates = PAGE_STATES;
  readonly pageLabels = PAGE_LABELS;
  readonly issueStates = ISSUE_STATES;
  readonly issueLabels = ISSUE_LABELS;
  readonly issueChips = ISSUE_CHIPS;
  readonly rankStates = RANK_STATES;
  readonly rankLabels = RANK_LABELS;
  readonly hostStates = HOST_STATES;
  readonly hostLabels = HOST_LABELS;
  organizationId = 0;
  projectId = 0;
  private generation = 0;
  readonly loading = signal(false);
  readonly error = signal('');
  readonly calendar = signal<Calendar | null>(null);
  /** The month on screen (`YYYY-MM`); null until the server names the current one. */
  readonly month = signal<string | null>(null);
  readonly selected = signal<string | null>(null);
  readonly currentMonth = signal(new Date().toISOString().slice(0, 7));
  readonly previousMonth = computed(() => { const month = this.month(); return month && month > '2000-01' ? shiftMonth(month, -1) : null; });
  readonly nextMonth = computed(() => { const month = this.month(); return month && month < this.currentMonth() ? shiftMonth(month, 1) : null; });
  readonly truncatedSources = computed(() => this.calendar()?.sources.filter((item) => item.truncated) ?? []);
  readonly cells = computed<Cell[]>(() => {
    const data = this.calendar();
    if (!data) return [];
    const [year, month] = data.month.split('-').map(Number), today = new Date().toISOString().slice(0, 10);
    const byDay = new Map(data.days.map((day) => [day.date, day.events]));
    return Array.from({ length: new Date(Date.UTC(year, month, 0)).getUTCDate() }, (_, index) => {
      const date = `${data.month}-${String(index + 1).padStart(2, '0')}`, events = byDay.get(date) ?? [];
      const counts = new Map<string, number>();
      for (const event of events) counts.set(event.source, (counts.get(event.source) ?? 0) + 1);
      // A day with events is always choosable, even when the client clock is behind the server.
      return { date, day: index + 1, future: date > today && !events.length, events,
        sources: [...counts].map(([source, count]) => ({ source, count })) };
    });
  });
  readonly leading = computed(() => {
    const data = this.calendar();
    if (!data) return [];
    const [year, month] = data.month.split('-').map(Number);
    return Array.from({ length: (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7 });
  });
  readonly selectedCell = computed(() => this.cells().find((cell) => cell.date === this.selected()) ?? null);
  readonly weekdays = computed(() => {
    const format = new Intl.DateTimeFormat(this.locale(), { weekday: 'short', timeZone: 'UTC' });
    return Array.from({ length: 7 }, (_, index) => format.format(new Date(Date.UTC(2024, 0, 1 + index))));  // 2024-01-01 was a Monday
  });
  readonly monthTitle = computed(() => {
    const month = this.calendar()?.month ?? this.month();
    if (!month) return this.t('Change calendar');
    const [year, number] = month.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, number - 1, 1)));
  });

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Change calendar')} — OrganicSEOOps`));
    destroy.onDestroy(() => this.generation++);
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      this.month.set(null);
      void this.load();
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  go(month: string | null) {
    if (month === null || this.loading()) return;
    this.month.set(month);
    void this.load();
  }

  /** One request per project and month; the answer must be this project's and, when asked for, this month's. */
  async load() {
    const generation = ++this.generation, organization = this.organizationId, project = this.projectId, month = this.month();
    this.calendar.set(null); this.selected.set(null); this.error.set('');
    if (![organization, project].every((id) => Number.isSafeInteger(id) && id > 0)) { this.error.set(MESSAGES.invalid); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectChangeCalendar(organization, project, month ?? undefined);
      if (generation !== this.generation) return;
      const data = result.status === 200 ? readCalendar(result.body, project, month) : null;
      if (!data) { this.error.set(result.status === 403 || result.status === 404 ? MESSAGES.forbidden : MESSAGES.failed); return; }
      this.currentMonth.set(new Date().toISOString().slice(0, 7));
      this.month.set(data.month);
      this.calendar.set(data);
      this.selected.set(data.days.at(-1)?.date ?? null);
    } catch {
      if (generation === this.generation) this.error.set(MESSAGES.failed);
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }
  sourceLabel(source: string) { return SOURCE_LABELS[source] ?? 'Another source'; }
  sourcePage(source: string) { return SOURCE_PAGES[source] ?? null; }
  linkLabel(source: string) {
    return source === 'pages' || source === 'audit_issues' ? 'Open site health' : source === 'rank_moves' ? 'Open rank tracking'
      : source === 'referring_domains' ? 'Open backlinks' : 'Open page speed';
  }
  bandLabel(band: string) { return BAND_LABELS[band] ?? 'Not scored'; }
  asPages(event: CalendarEvent) { return event as PageEvent; }
  asAudit(event: CalendarEvent) { return event as AuditEvent; }
  asRank(event: CalendarEvent) { return event as RankEvent; }
  asHosts(event: CalendarEvent) { return event as HostEvent; }
  asCrux(event: CalendarEvent) { return event as CruxEvent; }
  /** Events are keyed per source by their own id (C04.3d hand-off): `snapshot_id` means different things per source. */
  eventKey(event: CalendarEvent) {
    const item = event as Record<string, unknown>;
    const id = item['crawl_run_id'] ?? item['observation_id'] ?? item['job_id'] ?? item['date'] ?? event.at;
    return `${event.source}:${id}`;
  }
  eventTime(event: CalendarEvent) { return (event.source === 'crux_regressions' ? `${this.t('Collected on')} ` : '') + this.when(event.at); }
  /** The label–value lines above each event's chips, so no sentence is assembled from English-ordered fragments. */
  pairs(event: CalendarEvent): Pair[] {
    const id = (value: number) => `#${value}`;
    switch (event.source) {
      case 'pages': {
        const e = event as PageEvent;
        return [{ label: 'Crawl', value: id(e.crawl_run_id) },
          ...(e.base ? [{ label: 'Compared with crawl', value: id(e.base.crawl_run_id) }, { label: 'Base crawl completed', value: this.when(e.base.at) }] : [])];
      }
      case 'audit_issues': {
        const e = event as AuditEvent;
        return [{ label: 'Health score', value: `${e.score ?? '—'} · ${this.t(this.bandLabel(e.band))}` },
          ...(e.score_change !== null ? [{ label: 'Score change', value: this.signed(e.score_change) }] : []),
          ...(e.base ? [{ label: 'Compared with scored crawl', value: id(e.base.crawl_run_id) },
            { label: 'Base crawl completed', value: this.when(e.base.at) }] : [])];
      }
      case 'rank_moves': {
        const e = event as RankEvent;
        return [{ label: 'Keywords sampled', value: String(e.keywords_sampled) },
          ...(e.base ? [{ label: 'Previous samples from periods', value: e.base.earliest_period_start === e.base.latest_period_start
            ? this.day(e.base.earliest_period_start) : `${this.day(e.base.earliest_period_start)} – ${this.day(e.base.latest_period_start)}` }] : [])];
      }
      case 'referring_domains': {
        const e = event as HostEvent;
        return [{ label: 'Target', value: this.t(SCOPE_LABELS[e.scope] ?? 'Another target') },
          ...(e.hostname ? [{ label: 'Host', value: e.hostname, data: true }] : []), { label: 'Sample', value: id(e.job_id) },
          ...(e.base ? [{ label: 'Compared with sample', value: id(e.base.job_id) }, { label: 'Base sample collected', value: this.when(e.base.at) }] : [])];
      }
      case 'crux_regressions': {
        const e = event as CruxEvent;
        return [{ label: 'Observation', value: id(e.observation_id) }, { label: 'Collection job', value: id(e.job_id) },
          ...(e.form_factor ? [{ label: 'Device', value: this.t(FORM_FACTORS[e.form_factor] ?? 'Another device') }] : []),
          ...(e.observed_grain ? [{ label: 'Field data for', value: this.t(GRAINS[e.observed_grain] ?? 'Another scope') }] : []),
          ...(e.base ? [{ label: 'Previous period', value: this.period(e.base) }] : []),
          ...(e.period ? [{ label: 'Latest period', value: this.period(e.period) }] : []),
          ...(e.same_periods_as !== null ? [{ label: 'Repeats observation', value: id(e.same_periods_as) }] : [])];
      }
      default:
        return [];
    }
  }
  cruxLabel(state: string) { return CRUX_LABELS[state] ?? 'Another state'; }
  cruxChip(state: string) { return CRUX_CHIPS[state] ?? 'not_comparable'; }
  notAssessed(state: string) { return NOT_ASSESSED[state] ?? 'Not assessed.'; }
  /** p75 as served (CLS is an exact decimal string, never passed through Number) with its grade. */
  side(value: CruxSide | null, unit: string) {
    if (!value || value.p75 === null) return this.t('unavailable');
    return `${value.p75}${unit === 'ms' ? ' ms' : ''} (${this.t(GRADE_LABELS[value.grade] ?? 'Unknown')})`;
  }
  period(value: Period) { return `${this.day(value.start)} – ${this.day(value.end)}`; }
  /** A plain `YYYY-MM-DD` date (no time, no zone shift). */
  day(value: string) {
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, day)));
  }
  hasCounts(counts: Record<string, number>) { return Object.values(counts).some((value) => value > 0); }
  signed(value: number) { return value > 0 ? `+${value}` : String(value); }
  when(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : `${new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date)} UTC`;
  }
  dayTitle(date: string) {
    const [year, month, day] = date.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, day)));
  }
}

export function shiftMonth(month: string, delta: number) {
  const [year, number] = month.split('-').map(Number), index = year * 12 + number - 1 + delta;
  return `${Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, '0')}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isScore = (value: unknown) => value === null || isCount(value) && (value as number) <= 100;
const hasCounts = (value: unknown, states: readonly string[]) => isRecord(value) && states.every((state) => isCount(value[state]));
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isPeriod = (value: unknown) => isRecord(value) && isDay(value['start']) && isDay(value['end']) && value['start'] <= value['end'];
const isSide = (value: unknown) => value === null || isRecord(value) && typeof value['grade'] === 'string' && typeof value['state'] === 'string'
  && (value['p75'] === null || typeof value['p75'] === 'string' || typeof value['p75'] === 'number' && Number.isFinite(value['p75']));
const isMetric = (value: unknown) => isRecord(value) && typeof value['metric'] === 'string' && typeof value['unit'] === 'string'
  && typeof value['state'] === 'string' && (value['absolute_increase'] === null || typeof value['absolute_increase'] === 'string')
  && isSide(value['previous']) && isSide(value['current']);

/** Rank moves: counts are always served (every sampled keyword has a state); the base is per keyword or absent. */
function isRankEvent(value: Record<string, unknown>) {
  const base = value['base'];
  return isDay(value['date']) && isId(value['keywords_sampled']) && hasCounts(value['counts'], RANK_STATES)
    && (base === null || isRecord(base) && base['per_keyword'] === true && isDay(base['earliest_period_start'])
      && isDay(base['latest_period_start']) && base['earliest_period_start'] <= base['latest_period_start']);
}

/** Referring hosts: base and counts together or not at all; "baseline not loaded" only without a base. */
function isHostEvent(value: Record<string, unknown>) {
  const base = value['base'];
  return isId(value['job_id']) && typeof value['scope'] === 'string' && (value['hostname'] === null || typeof value['hostname'] === 'string')
    && typeof value['baseline_not_loaded'] === 'boolean'
    && (base === null ? value['counts'] === null
      : isRecord(base) && isId(base['job_id']) && isTime(base['at']) && hasCounts(value['counts'], HOST_STATES) && value['baseline_not_loaded'] === false);
}

/** CrUX: an assessed event carries counts and metrics; a not assessed one carries neither (never "no worsening"). */
function isCruxEvent(value: Record<string, unknown>) {
  const state = value['state'], metrics = value['metrics'];
  if (!isId(value['observation_id']) || !isId(value['job_id']) || !(value['same_periods_as'] === null || isId(value['same_periods_as']))
    || !Array.isArray(metrics)) return false;
  if (state !== 'assessed') {
    return typeof state === 'string' && Object.hasOwn(NOT_ASSESSED, state) && value['counts'] === null && !metrics.length
      && value['base'] === null && value['period'] === null;
  }
  return hasCounts(value['counts'], CRUX_STATES) && metrics.every(isMetric) && typeof value['form_factor'] === 'string'
    && typeof value['observed_grain'] === 'string' && typeof value['origin_fallback'] === 'boolean'
    && (value['period_contract'] === null || typeof value['period_contract'] === 'string')
    && (value['base'] === null || isPeriod(value['base'])) && (value['period'] === null || isPeriod(value['period']));
}

/** A crawl source event: its base and counts come together or not at all (a first snapshot is never "new"). */
function isEvent(value: unknown): value is CalendarEvent {
  if (!isRecord(value) || typeof value['source'] !== 'string' || !isTime(value['at'])) return false;
  const base = value['base'];
  switch (value['source']) {
    case 'pages':
      return isId(value['crawl_run_id']) && typeof value['coverage_state'] === 'string' && typeof value['status'] === 'string'
        && typeof value['site_health_scored'] === 'boolean'
        && (base === null ? value['counts'] === null && value['seeds_match'] === null
          : isRecord(base) && isId(base['crawl_run_id']) && isTime(base['at']) && typeof base['coverage_state'] === 'string'
            && typeof value['seeds_match'] === 'boolean' && hasCounts(value['counts'], PAGE_STATES));
    case 'audit_issues':
      return isId(value['crawl_run_id']) && isScore(value['score']) && typeof value['band'] === 'string'
        && (base === null ? value['counts'] === null && value['exact'] === null && value['score_change'] === null
          : isRecord(base) && isId(base['crawl_run_id']) && isTime(base['at']) && isScore(base['score'])
            && typeof value['exact'] === 'boolean' && hasCounts(value['counts'], ISSUE_STATES)
            && (value['score_change'] === null || Number.isSafeInteger(value['score_change'])));
    case 'rank_moves':
      return isRankEvent(value);
    case 'referring_domains':
      return isHostEvent(value);
    case 'crux_regressions':
      return isCruxEvent(value);
    default:
      return true;
  }
}

/** The whole answer is rejected unless it is this project's, this method's, a UTC month (the asked one) and every day lies in it. */
export function readCalendar(body: Record<string, unknown>, projectId: number, month: string | null): Calendar | null {
  const sources = body['sources'], notIncluded = body['sources_not_included'], days = body['days'], methodology = body['methodology'];
  const label = body['month'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || body['timezone'] !== 'UTC'
    || typeof label !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(label) || (month !== null && label !== month)
    || !Array.isArray(sources) || !sources.every((item) => isRecord(item) && typeof item['source'] === 'string'
      && typeof item['method'] === 'string' && typeof item['truncated'] === 'boolean')
    || !Array.isArray(notIncluded) || !notIncluded.every((item) => typeof item === 'string')
    || !isRecord(methodology) || typeof methodology['method'] !== 'string' || !Array.isArray(days)) return null;
  let previous = '';
  for (const day of days) {
    if (!isRecord(day) || typeof day['date'] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day['date']) || !day['date'].startsWith(`${label}-`)
      || day['date'] <= previous || !Array.isArray(day['events']) || !day['events'].length || !day['events'].every(isEvent)) return null;
    previous = day['date'];
  }
  return body as unknown as Calendar;
}

export const changeCalendarTurkish: Readonly<Record<string, string>> = {
  'Return to project dashboard': 'Proje panosuna dön', 'Overview': 'Genel bakış', 'Change calendar': 'Değişiklik takvimi',
  'What changed in this project, day by day, from the snapshots it has stored. Each change is compared with the snapshot before it.':
    'Bu projede gün gün neyin değiştiği, saklanan anlık görüntülerden. Her değişiklik kendinden önceki anlık görüntüyle karşılaştırılır.',
  'Month': 'Ay', 'Previous month': 'Önceki ay', 'Next month': 'Sonraki ay', 'Retry': 'Yeniden dene',
  'Loading this month’s changes.': 'Bu ayın değişiklikleri yükleniyor.', 'Days are UTC days.': 'Günler UTC günleridir.',
  'the monthly limit was reached, so its older events this month are left out.': 'aylık sınıra ulaşıldı, bu yüzden bu ayki daha eski olayları dışarıda kaldı.',
  'Not included yet, so a day without them says nothing about them:': 'Henüz dahil değil, bu yüzden onlarsız bir gün onlar hakkında bir şey söylemez:',
  'Days of the month': 'Ayın günleri', 'Events:': 'Olaylar:', 'nothing observed': 'hiçbir şey gözlenmedi',
  'Nothing observed this month': 'Bu ay hiçbir şey gözlenmedi',
  'No included source completed a snapshot in this month. That does not mean nothing changed.':
    'Dahil edilen hiçbir kaynak bu ay bir anlık görüntü tamamlamadı. Bu, hiçbir şeyin değişmediği anlamına gelmez.',
  'Nothing observed on this day: no included source completed a snapshot. That does not mean nothing changed.':
    'Bu gün hiçbir şey gözlenmedi: dahil edilen hiçbir kaynak bir anlık görüntü tamamlamadı. Bu, hiçbir şeyin değişmediği anlamına gelmez.',
  'Some sources reached their monthly limit, so their older events may be missing.':
    'Bazı kaynaklar aylık sınırlarına ulaştı, bu yüzden daha eski olayları eksik olabilir.',
  'Crawl': 'Tarama', 'Compared with crawl': 'Karşılaştırılan tarama', 'Base crawl completed': 'Temel taramanın tamamlanması',
  'Score change': 'Puan değişimi', 'Compared with scored crawl': 'Karşılaştırılan puanlanmış tarama',
  'Keywords sampled': 'Örneklenen anahtar kelimeler', 'Previous samples from periods': 'Önceki örneklerin dönemleri',
  'Each keyword is compared with its own previous sample; counts are keywords.':
    'Her anahtar kelime kendi önceki örneğiyle karşılaştırılır; sayılar anahtar kelimelerdir.',
  'No keyword sampled this day had an earlier sample (no baseline).': 'Bu gün örneklenen hiçbir anahtar kelimenin önceki örneği yoktu (temel yok).',
  'Target': 'Hedef', 'Host': 'Ana makine', 'Sample': 'Örnek', 'Compared with sample': 'Karşılaştırılan örnek',
  'Base sample collected': 'Temel örneğin toplanması', 'Another target': 'Başka bir hedef',
  'The earlier sample of this target was not read (scan limit reached): baseline not loaded. This is not necessarily its first sample.':
    'Bu hedefin önceki örneği okunmadı (tarama sınırına ulaşıldı): temel yüklenmedi. Bu, ilk örneği olmak zorunda değildir.',
  'The first stored sample of this target: nothing to compare with (no baseline).': 'Bu hedefin saklanan ilk örneği: karşılaştırılacak bir şey yok (temel yok).',
  'Neither sample listed a referring host.': 'İki örnek de yönlendiren ana makine listelemedi.',
  'The sample holds the 20 most recently seen links, so a host can leave it only because newer links pushed it out. Entered or left is never a gained or lost link.':
    'Örnek en son görülen 20 bağlantıyı tutar, bu yüzden bir ana makine yalnızca daha yeni bağlantılar onu dışarı ittiği için çıkabilir. Girdi veya çıktı asla kazanılan veya kaybedilen bir bağlantı değildir.',
  'Collected on': 'Toplanma', 'Observation': 'Gözlem', 'Collection job': 'Toplama işi', 'Device': 'Cihaz', 'Another device': 'Başka bir cihaz',
  'Field data for': 'Saha verisinin kapsamı', 'Another scope': 'Başka bir kapsam', 'Previous period': 'Önceki dönem', 'Latest period': 'Son dönem',
  'Repeats observation': 'Tekrarlanan gözlem', 'increase': 'artış', 'unavailable': 'yok', 'Another state': 'Başka bir durum', 'Not assessed.': 'Değerlendirilmedi.',
  'No metric was stored in this collection.': 'Bu toplamada hiçbir ölçüm saklanmadı.',
  'Page data was unavailable, so these are whole-origin figures.': 'Sayfa verisi yoktu, bu yüzden bunlar tüm kaynak (origin) değerleridir.',
  'The two periods are not 28-day windows a week apart, so they are not compared.':
    'İki dönem bir hafta arayla 28 günlük pencereler değil, bu yüzden karşılaştırılmaz.',
  'A material worsening candidate needs a worse grade plus the absolute and the 20% relative floor. It is field data, not a confirmed or causal regression.':
    'Önemli kötüleşme adayı için daha kötü bir derece ile mutlak ve %20 göreli eşiğin aşılması gerekir. Bu saha verisidir, doğrulanmış veya nedensel bir gerileme değildir.',
  'This collection repeats the comparison of an earlier one with the same page, form factor and periods (named above).':
    'Bu toplama, aynı sayfa, cihaz türü ve dönemlerle daha önceki bir toplamanın karşılaştırmasını tekrarlar (yukarıda belirtildi).',
  [RANK_LABELS['improved']]: 'İyileşti', [RANK_LABELS['declined']]: 'Geriledi', [RANK_LABELS['unchanged']]: 'Değişmedi',
  [RANK_LABELS['entered']]: 'Döndürülen ilk 10’a girdi', [RANK_LABELS['left']]: 'Döndürülen ilk 10’dan çıktı',
  [RANK_LABELS['not_comparable']]: 'Hâlâ döndürülen ilk 10’da değil', [RANK_LABELS['no_baseline']]: 'Karşılaştırılacak önceki örnek yok',
  [HOST_LABELS['entered']]: 'Saklanan 20 kayıtlık örneğe giren yönlendiren ana makineler',
  [HOST_LABELS['left']]: 'Saklanan 20 kayıtlık örnekten çıkan yönlendiren ana makineler',
  [HOST_LABELS['unchanged']]: 'İki örnekte de bulunan yönlendiren ana makineler',
  [SCOPE_LABELS['project']]: 'Bu proje', [SCOPE_LABELS['competitor']]: 'Rakip',
  [CRUX_LABELS['material_threshold_worsening_candidate']]: 'Önemli kötüleşme adayı (saha verisi)',
  [CRUX_LABELS['below_material_change_floor']]: 'Daha kötü derece, önemli değişiklik eşiğinin altında',
  [CRUX_LABELS['no_threshold_worsening_observed']]: 'Eşik kötüleşmesi gözlenmedi',
  [CRUX_LABELS['incomparable_source_periods']]: 'Dönemler karşılaştırılamaz',
  [CRUX_LABELS['unknown_insufficient_eligible_periods']]: 'Bilinmiyor: yeterli uygun dönem yok',
  [CRUX_LABELS['unknown_relative_zero_baseline']]: 'Bilinmiyor: önceki değer sıfırdı',
  [CRUX_LABELS['unknown_exact_numeric_precision']]: 'Bilinmiyor: değer tam karşılaştırma için fazla hassas',
  [NOT_ASSESSED['not_assessed_original_integrity_unknown']]: 'Değerlendirilmedi: bu eski toplamanın saklanan özgün yanıtı doğrulanamıyor.',
  [NOT_ASSESSED['not_assessed_source_needs_review']]: 'Değerlendirilmedi: saklanan kaynağın incelenmesi gerekiyor.',
  [NOT_ASSESSED['not_assessed_source_not_current']]: 'Değerlendirilmedi: onu toplayan üye, anahtar veya kaynak artık geçerli değil.',
  [GRADE_LABELS['needs_improvement']]: 'İyileştirilmeli', [GRADE_LABELS['unknown']]: 'Bilinmiyor',
  [FORM_FACTORS['PHONE']]: 'Telefon', [FORM_FACTORS['DESKTOP']]: 'Masaüstü', [FORM_FACTORS['TABLET']]: 'Tablet',
  [GRAINS['page']]: 'Bu sayfa', [GRAINS['origin']]: 'Tüm kaynak (origin)',
  'No earlier completed crawl to compare with (no baseline).': 'Karşılaştırılacak daha önce tamamlanmış bir tarama yok (temel yok).',
  'No page was found in either crawl.': 'İki taramada da sayfa bulunmadı.',
  'The two crawls started from different seed URLs, so pages read as entered or left, not new or no longer found.':
    'İki tarama farklı başlangıç URL’lerinden başladı, bu yüzden sayfalar yeni veya artık bulunmuyor değil, girdi veya çıktı olarak okunur.',
  'At least one of the two crawls was partial.': 'İki taramadan en az biri kısmiydi.',
  'This crawl has no site health score, so it has no audit issue event: not scored, not “no change”.':
    'Bu taramanın site sağlığı puanı yok, bu yüzden denetim sorunu olayı da yok: puanlanmadı, “değişiklik yok” değil.',
  'Health score': 'Sağlık puanı',
  'The first scored crawl: nothing to compare with (no baseline).': 'İlk puanlanan tarama: karşılaştırılacak bir şey yok (temel yok).',
  'at least': 'en az',
  'No issue change found in the stored lists, which were cut off: this is not proof of no change.':
    'Kesilmiş saklanan listelerde sorun değişikliği bulunmadı: bu, değişiklik olmadığının kanıtı değildir.',
  'No issue changed between the two scored crawls.': 'İki puanlanmış tarama arasında hiçbir sorun değişmedi.',
  'Counts are lower bounds: the stored URL lists were cut off.': 'Sayılar alt sınırdır: saklanan URL listeleri kesildi.',
  'Details of this change are shown on its own page for now.': 'Bu değişikliğin ayrıntıları şimdilik kendi sayfasında gösterilir.',
  'Open site health': 'Site sağlığını aç', 'Open rank tracking': 'Sıralama takibini aç', 'Open backlinks': 'Geri bağlantıları aç',
  'Open page speed': 'Sayfa hızını aç', 'How the calendar is built': 'Takvim nasıl oluşturulur', 'Method': 'Yöntem',
  'Date unknown': 'Tarih bilinmiyor', 'Another source': 'Başka bir kaynak',
  [SOURCE_LABELS['pages']]: 'Taranan sayfalar', [SOURCE_LABELS['audit_issues']]: 'Denetim sorunları',
  [SOURCE_LABELS['rank_moves']]: 'Sıralama hareketleri', [SOURCE_LABELS['referring_domains']]: 'Yönlendiren ana makineler',
  [SOURCE_LABELS['crux_regressions']]: 'Saha hızı (CrUX)',
  [PAGE_LABELS['new']]: 'Yeni sayfa olarak bulundu', [PAGE_LABELS['lost']]: 'Tarama artık sayfa olarak bulmadı',
  [PAGE_LABELS['entered']]: 'Taranan kümeye girdi', [PAGE_LABELS['left']]: 'Taranan kümeden çıktı',
  [PAGE_LABELS['unchanged']]: 'İki taramada da sayfa olarak bulundu',
  [ISSUE_LABELS['new']]: 'Yeni sorunlar', [ISSUE_LABELS['fixed']]: 'Düzeltildi',
  [ISSUE_LABELS['not_reevaluated']]: 'Yeniden değerlendirilmedi (düzeltilmiş sayılmaz)', [ISSUE_LABELS['persisting']]: 'Süren',
  [BAND_LABELS['poor']]: 'Zayıf', [BAND_LABELS['needs_work']]: 'Geliştirilmeli', [BAND_LABELS['good']]: 'İyi',
  [BAND_LABELS['excellent']]: 'Mükemmel', [BAND_LABELS['not_scored']]: 'Puanlanmadı',
  [RULES[0]]: 'Günler UTC günleridir. Her olay, sonraki anlık görüntüsünün tamamlandığı UTC gününe göre tarihlenir ve o kaynağın bu aydan daha eski olabilecek önceki saklanan anlık görüntüsüyle karşılaştırılır; temel tarihi gösterilir.',
  [RULES[1]]: 'Anlık görüntü başına bir olay: bir gündeki birkaç tarama asla toplanmaz. Karşılaştırılan bir anlık görüntü hiçbir şey değişmese de bir olaydır.',
  [RULES[2]]: 'Taranan sayfalar, denetim sorunları ve yönlendiren ana makineler: bir kaynağın ilk anlık görüntüsünün temeli ve sayıları yoktur. Asla yeni sayılmaz.',
  [RULES[3]]: 'Taranan sayfalar: tamamlanmış iki tarama arasındaki sayfa üyeliği. Yeni veya artık bulunmuyor yalnızca sayfası olmayan taramanın onu kesin olarak yanıtladığı ya da aynı başlangıç URL’leriyle tam olduğu yerde; aksi halde sayfa taranan kümeye girdi veya çıktı. Artık bulunmuyor asla silindi demek değildir.',
  [RULES[4]]: 'Denetim sorunları: yalnızca saklanan site sağlığı puanları, projenin geçerli gizlemeleriyle önceki saklanan puanla karşılaştırılır. Düzeltildi yalnızca sonraki tarama URL’yi değerlendirdiyse; aksi halde yeniden değerlendirilmedi. Kesin olmayan sayılar alt sınırdır.',
  [RULES[5]]: 'Site sağlığı puanı olmayan bir taramanın denetim olayı yoktur: puanlanmamıştır, bu değişiklik yok ile aynı değildir.',
  [RULES[6]]: 'Sıralama hareketleri: izlenen anahtar kelimelerin örneklendiği her UTC günü için bir olay; her anahtar kelime kendi önceki örneğiyle karşılaştırılır. Yalnızca ilk 10 toplanır, bu yüzden oraya girmek veya oradan çıkmak asla yeni veya kayıp değildir.',
  [RULES[7]]: 'Yönlendiren ana makineler: saklanan her geri bağlantı örneği için bir olay, aynı hedefin önceki örneğiyle karşılaştırılır. Ana makineler 20 kayıtlık örneğe girdi veya çıktı; bu asla kazanılan veya kaybedilen bir bağlantı değildir.',
  [RULES[8]]: 'Saha hızı (CrUX): saklanan her toplama için bir olay, toplandığı güne göre tarihlenir. Her biri kendi en son iki 28 günlük dönemini karşılaştırır; önemli bir kötüleşme saha verisi adayıdır, asla doğrulanmış bir gerileme değildir.',
  [RULES[9]]: 'Her kaynak ayda en yeniden başlayarak sınırlı sayıda anlık görüntü okur. Bir kaynak sınırına ulaştığında, aydaki daha eski olayları dışarıda kalır ve bu sayfa bunu belirtir.',
  [RULES[10]]: 'Boş bir gün, o gün dahil edilen hiçbir kaynağın anlık görüntü tamamlamadığı anlamına gelir: hiçbir şey gözlenmedi. Asla hiçbir şeyin değişmediği anlamına gelmez.',
  [MESSAGES.invalid]: 'Geçerli bir kuruluş ve proje seçin.',
  [MESSAGES.forbidden]: 'Bu projenin değişiklik takvimine erişiminiz yok.',
  [MESSAGES.failed]: 'Değişiklik takvimi şu anda kullanılamıyor. Yeniden deneyin.',
};
