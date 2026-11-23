import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { urlChoice, urlId, viewQuery, writeView } from './url-state';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { AREA_LABELS, AREA_NOT_IN_CRAWL, BAND_LABELS, EVIDENCE_CHECKS, ISSUE_COPY, IssueCopy, METHOD_RULES, SEVERITY_LABELS, SITE_LEVEL_CHECKS, aiThresholdsText,
  pick } from './site-health-copy';
import { CrawlOption, CrawlPagesCompare, PagesLink } from './crawl-pages-compare';
import { CustomRow, SiteHealthCustomIssues, isCustomRow } from './site-health-custom-issues';
import { DataSummary } from './data-summary';
import { MethodNoticeBanner } from './method-notice';
import { SetupPreview } from './setup-preview';
import { History, SPARK_HEIGHT, SPARK_WIDTH, historyTable, sparkline } from './site-health-spark';

const METHOD = 'site-health-v1';
export const AREAS = ['crawlability', 'https_tls', 'international', 'performance', 'internal_links', 'schema', 'on_page', 'ai_readiness'] as const;
const SEVERITIES = ['error', 'warning', 'notice'] as const;
const BANDS = ['poor', 'needs_work', 'good', 'excellent', 'not_scored'];

type Severity = typeof SEVERITIES[number];
export type Summary = { snapshot_id: number; crawl_run_id: number; score: number | null; band: string; stored_score: number | null;
  stored_band: string; score_exact: boolean; coverage_state: string | null; pages_evaluated: number | null;
  crawl_completed_at: string | null; created_at: string | null };
type Unscored = { crawl_run_id: number; crawl_completed_at: string; pages_observed: number; page_limit: number; status: string };
type Methodology = { method_version: string; formula: string; weights: Record<Severity, number>; bands: { max: number; band: string }[];
  ai_readiness_thresholds?: unknown };
type Actor = 'you' | 'another_member' | null;
/** A saved URL path segment (C01.5a). List, detail and compare echo it only when `?segment=` was asked for. */
type Segment = { segment_id: number; name: string; path_prefix: string; created_by: Actor; created_at: string };
type Segments = { rows: Segment[]; max: number };
type ListResult = { snapshots: Summary[]; has_more: boolean; active_suppressions: number; unscored_crawls: Unscored[];
  unscored_has_more: boolean; methodology: Methodology; segment?: Segment };
type Change = { new: number; fixed: number; not_reevaluated: number; persisting: number; exact: boolean };
/** Inside a segment `affected_exact: false` makes `affected_urls` (and so `active_urls`) a lower bound. */
type Issue = { issue_type: string; area: string; severity: Severity; affected_urls: number; active_urls: number; suppressed_urls: number;
  unscored_urls: number; urls: string[]; urls_truncated: boolean; type_suppressed: boolean; suppression_counts_exact: boolean;
  history: History; change: Change | null; affected_exact?: boolean };
type Fixed = { issue_type: string; area: string; severity: Severity; fixed_urls: string[]; not_reevaluated_urls: string[];
  history: History; change: Change | null };
type Area = { state: 'evaluated' | 'not_evaluated'; score: number | null; band: string };
type Detail = { snapshot: Summary; previous: Summary | null; coverage: { state: string; pages_attempted?: number; pages_observed?: number;
  page_limit?: number; pages_evaluated?: number; checks_not_run: string[] }; areas: Record<string, Area>; exact: boolean;
  pages_with_errors: number; pages_with_warnings_only: number; issues: Issue[]; fixed_issue_types: Fixed[];
  score_history: { crawl_run_id: number; score: number | null; band: string; crawl_completed_at: string | null }[];
  segment?: Segment; segment_counts_exact?: boolean; custom_issues: CustomRow[] };
type Suppression = { suppression_id: number; issue_type: string; url: string | null; scope: 'url' | 'issue_type'; reason: string;
  created_by: Actor; created_at: string; active: boolean; revoked_by: Actor; revoked_at: string | null };
type Suppressions = { rows: Suppression[]; has_more: boolean };
/** Counts and URL lists are present only when `state` is "compared"; the other states carry a reason instead. */
type CompareRow = { issue_type: string; area: string; severity: Severity; base_affected: number; target_affected: number;
  state: 'compared' | 'not_comparable' | 'suppressed'; reason: string | null; exact: boolean; new: number; fixed: number;
  not_reevaluated: number; persisting: number; suppressed_urls: number; new_on_unevaluated_base_urls: number;
  new_urls: string[]; fixed_urls: string[]; not_reevaluated_urls: string[] };
type Comparison = { base: Summary; target: Summary; score_change: number | null; exact: boolean; max_urls_per_list: number;
  totals: { new: number; fixed: number; not_reevaluated: number; persisting: number }; issue_types: CompareRow[]; segment?: Segment };
const COUNT_KEYS = ['new', 'fixed', 'not_reevaluated', 'persisting'] as const;

export { sparkline } from './site-health-spark';

@Component({
  selector: 'app-project-site-health',
  imports: [RouterLink, SiteHealthCustomIssues, CrawlPagesCompare, DataSummary, MethodNoticeBanner, SetupPreview],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="sh-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Technical checks") }}</span>
        <h1 id="sh-title">{{ t("Site health") }}</h1>
        <p class="lead">{{ t("One score per crawl, from the pages that crawl evaluated, with every issue, why it matters and how to fix it. The formula is open below.") }}</p>
      </header>
      <app-method-notice segment="site-health" [language]="uiLanguage()" />
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" class="alert alert-success">{{ t(message()) }}</p> }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span><span class="skeleton skeleton-short"></span></div>
        <p role="status" class="is-loading">{{ t("Loading site health for this project.") }}</p>
      }
      @if (list(); as data) {
        @if (!data.snapshots.length) {
          <div class="empty-state">
            <strong>{{ t("No health score yet") }}</strong>
            @if (data.unscored_crawls.length) {
              <span>{{ t(canManage() ? "Calculate a score for one of the completed crawls below." : "An owner or admin can calculate a score for the completed crawls below.") }}</span>
            } @else {
              <span>{{ t("A score needs a completed crawl of this website. Run the first audit to crawl it.") }}</span>
              <a class="button-link" [routerLink]="['/app/first-audit', organizationId, projectId]">{{ t("Open the first audit") }}</a>
            }
          </div>
          <app-setup-preview shape="score" [language]="uiLanguage()" />
        } @else {
          <div class="filter-bar">
            <div class="field">
              <label for="sh-crawl">{{ t("Crawl") }}</label>
              <select id="sh-crawl" [disabled]="busy()" (change)="selectCrawl($any($event.target).value)">
                @for (item of data.snapshots; track item.crawl_run_id) {
                  <option [value]="item.crawl_run_id" [selected]="item.crawl_run_id === selected()">{{ when(item.crawl_completed_at) }} · {{ scoreText(item.score) }}</option>
                }
              </select>
            </div>
            <div class="field">
              <label for="sh-segment">{{ t("Segment") }}</label>
              <select id="sh-segment" [disabled]="busy()" (change)="selectSegment($any($event.target).value)">
                <option value="" [selected]="segmentId() === null">{{ t("Whole site") }}</option>
                @for (item of segmentOptions(); track item.segment_id) {
                  <option [value]="item.segment_id" [selected]="item.segment_id === segmentId()">{{ item.name }} · {{ item.path_prefix }}</option>
                }
              </select>
            </div>
            @if (data.has_more) { <p class="field-help sh-more">{{ t("The 20 most recent scored crawls are listed.") }}</p> }
          </div>
          @if (data.segment; as seg) {
            <p class="alert alert-info sh-segment-note"><strong>{{ t("Segment") }}: <span lang="">{{ seg.name }}</span> (<span class="sh-path" lang="">{{ seg.path_prefix }}</span>)</strong>
              {{ t("Scores, issues and comparisons on this page count only pages whose URL path is this path or continues below it, on every host of this project. Suppressions still apply to the whole project.") }}</p>
          }
          @if (detailLoading()) {
            <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
            <p role="status" class="is-loading">{{ t("Loading this crawl's health score.") }}</p>
          }
          @if (detailError()) { <p role="alert">{{ t("This crawl's health score is unavailable. Try again or choose another crawl.") }}</p> }
          @if (detail(); as d) {
            <div class="sh-overview">
              <div [class]="'card sh-score band-' + d.snapshot.band">
                <span class="metric-label">{{ t("Health score") }}</span>
                <p class="sh-score-value">
                  @if (d.snapshot.score !== null) { <strong>{{ d.snapshot.score }}</strong><span class="sh-score-max">/ 100</span> }
                  @else { <strong>—</strong> }
                </p>
                <p class="cluster sh-score-meta">
                  <span [class]="'status-pill ' + bandClass(d.snapshot.band)">{{ bandLabel(d.snapshot.band) }}</span>
                  @if (scoreDelta(d); as delta) {
                    <span class="sh-delta" [class.is-up]="delta.value > 0" [class.is-down]="delta.value < 0">{{ delta.text }}</span>
                  }
                </p>
                @if (data.segment; as seg) { <span class="metric-hint">{{ t("Segment") }}: <span lang="">{{ seg.name }}</span></span> }
                @if (d.snapshot.score === null) { <p class="field-help">{{ t(data.segment ? "No page of this segment was evaluated in this crawl, so the segment has no score. This is not a clean result." : "No page was evaluated in this crawl, so there is no score. This is not a clean result.") }}</p> }
                @if (d.score_history.length > 1) {
                  <div class="sh-trend">
                    <svg class="sh-spark sh-spark-wide" [attr.viewBox]="'0 0 ' + sparkWidth + ' ' + sparkHeight" aria-hidden="true" focusable="false">
                      @for (segment of scoreSpark(d).segments; track $index) { <polyline [attr.points]="segment" /> }
                      @for (dot of scoreSpark(d).dots; track $index) { <circle [attr.cx]="dot.x" [attr.cy]="dot.y" r="2" /> }
                    </svg>
                    <span class="visually-hidden">{{ t("Score in the last crawls, oldest first:") }} {{ historyText(scoreValues(d)) }}</span>
                    <span class="metric-hint" aria-hidden="true">{{ t("Last") }} {{ d.score_history.length }} {{ t("crawls") }}</span>
                  </div>
                  @if (scoreSummary(); as summary) {
                    <app-data-summary [name]="t('Health score in the last crawls')" [columns]="summary.columns" [rows]="summary.rows"
                      [values]="summary.values" [language]="uiLanguage()" />
                  }
                }
              </div>
              <ul class="metric-grid sh-facts" [attr.aria-label]="t('Crawl facts')">
                <li class="metric-tile"><span class="metric-label">{{ t("Pages evaluated") }}</span>
                  <span class="metric-value">{{ d.snapshot.pages_evaluated ?? '—' }}</span>
                  <span class="metric-hint">{{ coverageText(d.coverage.state) }}</span></li>
                <li class="metric-tile"><span class="metric-label">{{ t("Pages with errors") }}</span>
                  <span class="metric-value">{{ d.pages_with_errors }}</span>
                  <span class="metric-hint">{{ t("Count as 0 in the score") }}</span></li>
                <li class="metric-tile"><span class="metric-label">{{ t("Pages with warnings only") }}</span>
                  <span class="metric-value">{{ d.pages_with_warnings_only }}</span>
                  <span class="metric-hint">{{ t("Count as half in the score") }}</span></li>
                <li class="metric-tile"><span class="metric-label">{{ t("Crawl completed") }}</span>
                  <span class="metric-value sh-date">{{ when(d.snapshot.crawl_completed_at) }}</span>
                  <span class="metric-hint">{{ t("Crawl") }} #{{ d.snapshot.crawl_run_id }}</span></li>
              </ul>
            </div>
            @if (d.snapshot.stored_score !== d.snapshot.score) {
              <p class="alert alert-info">{{ t(data.segment ? "Suppressed issues are left out of this score. This segment's score without suppressions:" : "Suppressed issues are left out of this score. Score stored when the crawl was scored:") }} {{ scoreText(d.snapshot.stored_score) }}.</p>
            }
            @if (!d.exact) { <p class="alert alert-warning">{{ t("This score is approximate: an older stored crawl lists only part of its affected URLs.") }}</p> }
            @if (d.segment_counts_exact === false) { <p class="alert alert-warning">{{ t("Some issue counts in this segment are lower bounds: each issue stores only its first URLs in alphabetical order, and a URL past that cut-off cannot be placed in a segment.") }}</p> }
            @if (d.coverage.state === 'partial') {
              <div class="alert alert-warning"><strong class="alert-title">{{ t("Partial crawl") }}</strong>
                {{ t("Checks that need the whole site did not run:") }}
                <span>@for (name of notRun(d, false); track name; let last = $last) { {{ issueCopy(name).title }}{{ last ? '.' : ',' }} }</span></div>
            }
            @if (notRun(d, true).length) {
              <p class="field-help">{{ t("Checks without the evidence they need in this crawl did not run, so no issue is assumed:") }}
                @for (name of notRun(d, true); track name; let last = $last) { {{ issueCopy(name).title }}{{ last ? '.' : ',' }} }</p>
            }

            <section aria-labelledby="sh-areas-title">
              <h2 id="sh-areas-title">{{ t("Areas") }}</h2>
              <ul class="metric-grid sh-areas">
                @for (area of areaList; track area) {
                  <li class="metric-tile" [class.is-muted]="d.areas[area].state !== 'evaluated'">
                    <span class="metric-label">{{ areaLabel(area) }}</span>
                    @if (d.areas[area].state === 'evaluated' && d.areas[area].score !== null) {
                      <span class="metric-value">{{ d.areas[area].score }}</span>
                      <span><span [class]="'status-pill ' + bandClass(d.areas[area].band)">{{ bandLabel(d.areas[area].band) }}</span></span>
                    } @else {
                      <span class="metric-value sh-na">—</span>
                      <span class="metric-hint">{{ t("Not evaluated") }} · {{ areaReason(area) }}</span>
                    }
                  </li>
                }
              </ul>
            </section>

            <section aria-labelledby="sh-issues-title">
              <div class="cluster sh-section-head"><h2 id="sh-issues-title">{{ t("Issues") }}</h2>
                <span class="badge">{{ d.issues.length }} {{ t("issue types") }}</span></div>
              @if (d.issues.length) {
                <div class="filter-bar">
                  <div class="field">
                    <label for="sh-severity">{{ t("Severity") }}</label>
                    <select id="sh-severity" (change)="setFilter('severity', $any($event.target).value)">
                      <option value="all" [selected]="severityFilter() === 'all'">{{ t("All severities") }}</option>
                      @for (level of severities; track level) { <option [value]="level" [selected]="severityFilter() === level">{{ severityLabel(level) }}</option> }
                    </select>
                  </div>
                  <div class="field">
                    <label for="sh-area">{{ t("Area") }}</label>
                    <select id="sh-area" (change)="setFilter('area', $any($event.target).value)">
                      <option value="all" [selected]="areaFilter() === 'all'">{{ t("All areas") }}</option>
                      @for (area of issueAreas(); track area) { <option [value]="area" [selected]="areaFilter() === area">{{ areaLabel(area) }}</option> }
                    </select>
                  </div>
                </div>
              }
              <ul class="record-list sh-issues">
                @for (issue of filteredIssues(); track issue.issue_type) {
                  <li [class.is-suppressed]="issue.type_suppressed">
                    <div class="sh-issue-head">
                      <span [class]="'status-pill ' + severityClass(issue.severity)">{{ severityLabel(issue.severity) }}</span>
                      <h3>{{ issueCopy(issue.issue_type).title }}</h3>
                      <span class="badge">{{ areaLabel(issue.area) }}</span>
                    </div>
                    <div class="sh-issue-stats">
                      <p class="sh-count">@if (issue.affected_exact === false) { {{ t("at least") }} }<strong>{{ issue.active_urls }}</strong> {{ t(issue.active_urls === 1 ? "affected URL" : "affected URLs") }}
                        @if (issue.suppressed_urls) { <span class="muted"> · {{ issue.suppression_counts_exact ? '' : t("at least") + ' ' }}{{ issue.suppressed_urls }} {{ t("suppressed") }}</span> }</p>
                      @if (issue.change; as change) {
                        <p class="cluster sh-change">
                          @if (change.new) { <span class="badge is-danger">{{ atLeast(change) }}+{{ change.new }} {{ t("new") }}</span> }
                          @if (change.fixed) { <span class="badge is-success">{{ atLeast(change) }}{{ change.fixed }} {{ t("fixed") }}</span> }
                          @if (change.not_reevaluated) { <span class="badge">{{ atLeast(change) }}{{ change.not_reevaluated }} {{ t("not re-evaluated") }}</span> }
                          @if (!change.new && !change.fixed && !change.not_reevaluated) {
                            <span class="muted">{{ t(change.exact ? "No change since the previous crawl" : "Change since the previous crawl unknown: this issue stores only its first URLs.") }}</span>
                          }
                        </p>
                      }
                      @if (issue.history.length > 1) {
                        <span class="sh-spark-wrap">
                          <svg class="sh-spark" [attr.viewBox]="'0 0 ' + sparkWidth + ' ' + sparkHeight" aria-hidden="true" focusable="false">
                            @for (segment of spark(issue.history).segments; track $index) { <polyline [attr.points]="segment" /> }
                            @for (dot of spark(issue.history).dots; track $index) { <circle [attr.cx]="dot.x" [attr.cy]="dot.y" r="2" /> }
                          </svg>
                          <span class="visually-hidden">{{ t("Affected URLs in the last crawls, oldest first:") }} {{ historyText(issue.history) }}</span>
                        </span>
                      }
                    </div>
                    @if (issue.type_suppressed) { <p class="muted">{{ t("Suppressed for this project: listed, not scored.") }}</p> }
                    @if (siteLevel(issue.issue_type)) { <p class="muted">{{ t("A site-level file, not a page: listed, never scored.") }}</p> }
                    @else if (issue.unscored_urls) { <p class="muted">{{ issue.unscored_urls }} {{ t("on pages this crawl did not evaluate: listed, not scored.") }}</p> }
                    <details>
                      <summary>{{ t("Why it matters and how to fix it") }}</summary>
                      <p><strong>{{ t("Why it matters") }}</strong> {{ issueCopy(issue.issue_type).why }}</p>
                      <p><strong>{{ t("How to fix it") }}</strong> {{ issueCopy(issue.issue_type).fix }}</p>
                    </details>
                    <details>
                      <summary>{{ t("Affected URLs") }} ({{ issue.affected_exact === false ? t("at least") + ' ' : '' }}{{ issue.affected_urls }})</summary>
                      <ul class="sh-urls">@for (url of issue.urls; track url) {
                        <li><span lang="">{{ url }}</span>@if (isUrlSuppressed(issue.issue_type, url)) { {{ ' ' }}<span class="badge sh-url-flag">{{ t("suppressed") }}</span> }</li>
                      }</ul>
                      @if (issue.urls_truncated) {
                        @if (data.segment) { <p class="field-help">{{ t("Each issue stores only its first URLs in alphabetical order; the URLs of this segment among them are listed.") }}</p> }
                        @else { <p class="field-help">{{ t("The first") }} {{ issue.urls.length }} {{ t("URLs in alphabetical order are stored for each issue.") }}</p> }
                      }
                    </details>
                    @if (canManage() && !issue.type_suppressed) {
                      @if (suppressFor() === issue.issue_type) {
                        <form class="sh-suppress" [attr.aria-label]="t('Suppress') + ': ' + issueCopy(issue.issue_type).title" (submit)="$event.preventDefault(); suppress(issue.issue_type, $index)">
                          <p class="sh-suppress-intro">{{ t("A suppressed issue stays listed but is left out of the score. You can revoke it at any time.") }}
                            @if (data.segment) { {{ t("It applies to the whole project, not only this segment.") }} }</p>
                          <div class="field">
                            <label [for]="'sh-scope-' + $index">{{ t("What to suppress") }}</label>
                            <select [id]="'sh-scope-' + $index" [disabled]="busy()" (change)="suppressScope.set($any($event.target).value)">
                              <option value="" [selected]="suppressScope() === ''">{{ t("The whole issue type, on every URL") }}</option>
                              @for (url of suppressibleUrls(issue); track url) { <option [value]="url" [selected]="suppressScope() === url">{{ url }}</option> }
                            </select>
                          </div>
                          <div class="field">
                            <label [for]="'sh-reason-' + $index">{{ t("Reason (required)") }}</label>
                            <textarea [id]="'sh-reason-' + $index" maxlength="500" required [disabled]="busy()" [attr.aria-describedby]="'sh-reason-help-' + $index"
                              (input)="suppressReason.set($any($event.target).value)"></textarea>
                            <p class="field-help" [id]="'sh-reason-help-' + $index">{{ t("Say why this is not a real problem for this site, for example an intentional redirect. Up to 500 characters.") }} {{ suppressReason().length }} / 500</p>
                          </div>
                          @if (formError()) { <p role="alert" class="field-error">{{ t(formError()) }}</p> }
                          <div class="button-row">
                            <button type="submit" class="button-small" [disabled]="busy() || !suppressReason().trim()">{{ t("Save suppression") }}</button>
                            <button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="closeSuppress($index)">{{ t("Cancel") }}</button>
                          </div>
                        </form>
                      } @else {
                        <p class="sh-actions"><button type="button" class="secondary-button button-small" [id]="'sh-suppress-' + $index" [disabled]="busy()"
                          (click)="openSuppress(issue.issue_type, $index)" [attr.aria-label]="t('Suppress') + ': ' + issueCopy(issue.issue_type).title">{{ t("Suppress") }}</button></p>
                      }
                    }
                  </li>
                } @empty {
                  <li class="empty-state">
                    @if (d.issues.length) { <strong>{{ t("No issue matches these filters") }}</strong> }
                    @else {
                      <strong>{{ t("No issues found on the evaluated pages") }}</strong>
                      <span>{{ t("Only the pages and checks this crawl covered are included; areas marked “not evaluated” were not checked.") }}</span>
                    }
                  </li>
                }
              </ul>
              @if (issueSummary(); as summary) {
                <app-data-summary [name]="t('Affected URLs per issue in the last crawls')" [columns]="summary.columns"
                  [rows]="summary.rows" [note]="t(historyNote)" [language]="uiLanguage()" />
              }
            </section>

            @if (d.fixed_issue_types.length) {
              <section aria-labelledby="sh-fixed-title">
                <h2 id="sh-fixed-title">{{ t("Gone since the previous crawl") }}</h2>
                <p class="muted">{{ t("These issue types no longer appear. A URL the new crawl did not evaluate is not counted as fixed.") }}</p>
                <ul class="record-list">
                  @for (item of d.fixed_issue_types; track item.issue_type) {
                    <li class="sh-fixed">
                      <div class="sh-issue-head">
                        <span [class]="'status-pill ' + severityClass(item.severity)">{{ severityLabel(item.severity) }}</span>
                        <h3>{{ issueCopy(item.issue_type).title }}</h3>
                        <span class="badge">{{ areaLabel(item.area) }}</span>
                      </div>
                      <p class="cluster sh-change">
                        @if (fixedCount(item)) { <span class="badge is-success">{{ item.change ? atLeast(item.change) : '' }}{{ fixedCount(item) }} {{ t("fixed") }}</span> }
                        @if (staleCount(item)) { <span class="badge">{{ item.change ? atLeast(item.change) : '' }}{{ staleCount(item) }} {{ t("not re-evaluated") }}</span> }
                      </p>
                    </li>
                  }
                </ul>
              </section>
            }
          }

          <!-- Outside the detail block so a crawl switch never discards an editor draft. -->
          <app-site-health-custom-issues [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
            [canManage]="canManage()" [rows]="detail()?.custom_issues ?? null" [segmentName]="data.segment?.name ?? null"
            [crawls]="crawlLabels()" (changed)="customChanged()" />

          @if (data.snapshots.length > 1) {
            <section aria-labelledby="sh-compare-title">
              <h2 id="sh-compare-title">{{ t("Compare two crawls") }}</h2>
              <p class="muted">{{ t("New issues appear in the second crawl but not in the first. Fixed issues were evaluated again in the second crawl and are gone; a URL the second crawl did not evaluate is listed apart, never as fixed.") }}</p>
              <form class="filter-bar" (submit)="$event.preventDefault(); compare()">
                <div class="field">
                  <label for="sh-base">{{ t("First crawl") }}</label>
                  <select id="sh-base" [disabled]="compareLoading()" (change)="pickCompare('base', +$any($event.target).value)">
                    @for (item of data.snapshots; track item.crawl_run_id) {
                      <option [value]="item.crawl_run_id" [selected]="item.crawl_run_id === compareBaseId()">{{ when(item.crawl_completed_at) }} · {{ scoreText(item.score) }}</option>
                    }
                  </select>
                </div>
                <div class="field">
                  <label for="sh-target">{{ t("Second crawl") }}</label>
                  <select id="sh-target" [disabled]="compareLoading()" (change)="pickCompare('target', +$any($event.target).value)">
                    @for (item of data.snapshots; track item.crawl_run_id) {
                      <option [value]="item.crawl_run_id" [selected]="item.crawl_run_id === compareTargetId()">{{ when(item.crawl_completed_at) }} · {{ scoreText(item.score) }}</option>
                    }
                  </select>
                </div>
                <button type="submit" class="sh-compare-button" [disabled]="compareLoading() || compareBaseId() === null || compareBaseId() === compareTargetId()">{{ t("Compare") }}</button>
              </form>
              @if (compareLoading()) { <p role="status" class="is-loading">{{ t("Comparing the two crawls.") }}</p> }
              @if (compareError()) { <p role="alert">{{ t(compareError()) }}</p> }
              @if (comparison(); as c) {
                <div class="card sh-compare-summary">
                  <p class="muted sh-compare-crawls">{{ t("First crawl") }}: {{ when(c.base.crawl_completed_at) }} · {{ t("Second crawl") }}: {{ when(c.target.crawl_completed_at) }}</p>
                  @if (c.segment; as seg) { <p class="muted sh-compare-segment">{{ t("Segment") }}: <span lang="">{{ seg.name }}</span> (<span class="sh-path" lang="">{{ seg.path_prefix }}</span>)</p> }
                  <p class="sh-compare-scores"><span class="metric-label">{{ t("Health score") }}</span>
                    <strong>{{ scoreText(c.base.score) }} → {{ scoreText(c.target.score) }}</strong>
                    @if (c.score_change !== null) {
                      <span class="sh-delta" [class.is-up]="c.score_change > 0" [class.is-down]="c.score_change < 0">{{ changeText(c.score_change) }}</span>
                    }
                  </p>
                  <p class="cluster sh-change">
                    @if (c.exact || c.totals.new) { <span class="badge is-danger">{{ atLeast(c) }}+{{ c.totals.new }} {{ t("new") }}</span> }
                    @if (c.exact || c.totals.fixed) { <span class="badge is-success">{{ atLeast(c) }}{{ c.totals.fixed }} {{ t("fixed") }}</span> }
                    @if (c.exact || c.totals.not_reevaluated) { <span class="badge">{{ atLeast(c) }}{{ c.totals.not_reevaluated }} {{ t("not re-evaluated") }}</span> }
                    @if (c.exact || c.totals.persisting) { <span class="badge">{{ atLeast(c) }}{{ c.totals.persisting }} {{ t("persisting") }}</span> }
                  </p>
                  @if (!c.exact) { <p class="field-help">{{ t("Some issues list only their first affected URLs, so these counts are lower bounds.") }}</p> }
                </div>
                <ul class="record-list sh-compare">
                  @for (row of c.issue_types; track row.issue_type) {
                    <li>
                      <div class="sh-issue-head">
                        <span [class]="'status-pill ' + severityClass(row.severity)">{{ severityLabel(row.severity) }}</span>
                        <h3>{{ issueCopy(row.issue_type).title }}</h3>
                        <span class="badge">{{ areaLabel(row.area) }}</span>
                      </div>
                      @if (row.state === 'compared') {
                        <p class="cluster sh-change">
                          @if (row.new) { <span class="badge is-danger">{{ atLeast(row) }}+{{ row.new }} {{ t("new") }}</span> }
                          @if (row.fixed) { <span class="badge is-success">{{ atLeast(row) }}{{ row.fixed }} {{ t("fixed") }}</span> }
                          @if (row.not_reevaluated) { <span class="badge">{{ atLeast(row) }}{{ row.not_reevaluated }} {{ t("not re-evaluated") }}</span> }
                          @if (row.persisting) { <span class="badge">{{ atLeast(row) }}{{ row.persisting }} {{ t("persisting") }}</span> }
                          @if (!row.exact && !row.new && !row.fixed && !row.not_reevaluated && !row.persisting) {
                            <span class="muted">{{ t("Counts unknown: this issue stores only its first URLs, and its changes fall past that cut-off.") }}</span>
                          }
                        </p>
                        @if (row.suppressed_urls) { <p class="muted">{{ row.suppressed_urls }} {{ t(row.suppressed_urls === 1 ? "suppressed URL is left out." : "suppressed URLs are left out.") }}</p> }
                        @if (row.new_on_unevaluated_base_urls) { <p class="muted">{{ row.new_on_unevaluated_base_urls }} {{ t(row.new_on_unevaluated_base_urls === 1 ? "new URL was not evaluated in the first crawl, so it may not be new." : "new URLs were not evaluated in the first crawl, so they may not be new.") }}</p> }
                        @for (group of urlGroups(row); track group.label) {
                          <details>
                            <summary>{{ t(group.label) }} ({{ group.count }})</summary>
                            <ul class="sh-urls">@for (url of group.urls; track url) { <li lang="">{{ url }}</li> }</ul>
                            @if (group.urls.length < group.count) { <p class="field-help">{{ t("Only the first") }} {{ group.urls.length }} {{ t("URLs are listed.") }}</p> }
                          </details>
                        }
                      } @else if (row.state === 'suppressed') {
                        <p class="muted">{{ t("Suppressed for this project, so not compared.") }}</p>
                      } @else {
                        <p class="muted">{{ notComparableText(row.reason, row.issue_type) }}</p>
                      }
                    </li>
                  } @empty {
                    <li class="empty-state"><strong>{{ t("No issue changed between these crawls") }}</strong></li>
                  }
                </ul>
              }
            </section>
          }

          <section aria-labelledby="sh-seg-title">
            <h2 id="sh-seg-title" tabindex="-1">{{ t("URL segments") }}</h2>
            <p class="muted">{{ t("A segment scores one part of the site, such as /blog, from the same stored crawls. Choose it under “Segment” above.") }}</p>
            @if (segmentError()) { <p role="alert">{{ t(segmentError()) }}</p> }
            @if (segmentsError()) {
              <p role="alert">{{ t("Segments are unavailable right now. The whole-site score above is not affected.") }}</p>
            } @else if (segments(); as s) {
              <ul class="record-list sh-segments">
                @for (item of s.rows; track item.segment_id) {
                  <li>
                    <div class="sh-issue-head">
                      <h3 lang="">{{ item.name }}</h3>
                      <span class="badge sh-path" lang="">{{ item.path_prefix }}</span>
                      @if (item.segment_id === segmentId()) { <span class="status-pill is-info">{{ t("Shown above") }}</span> }
                    </div>
                    <p class="muted">{{ t("Created by") }} {{ actorText(item.created_by) }} · {{ when(item.created_at) }}</p>
                    @if (canManage()) {
                      <p class="sh-actions"><button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="deleteSegment(item)"
                        [attr.aria-label]="t('Delete segment') + ': ' + item.name + ' · ' + item.path_prefix">{{ t("Delete segment") }}</button></p>
                    }
                  </li>
                } @empty {
                  <li class="empty-state"><strong>{{ t("No segment is saved in this project") }}</strong>
                    <span>{{ t(canManage() ? "Add one below to score a part of the site on its own." : "An owner or admin can add segments.") }}</span></li>
                }
              </ul>
              @if (canManage()) {
                @if (s.rows.length >= s.max) {
                  <p class="field-help">{{ t("This project has the most segments allowed. Delete one to add another.") }} ({{ s.rows.length }} / {{ s.max }})</p>
                } @else {
                  <form class="sh-segment-form"[attr.aria-label]="t('Add a segment')" (submit)="$event.preventDefault(); createSegment()">
                    <div class="field">
                      <label for="sh-seg-name">{{ t("Segment name") }}</label>
                      <input id="sh-seg-name" type="text" maxlength="80" required autocomplete="off" [disabled]="busy()" [value]="segmentName()"
                        (input)="segmentName.set($any($event.target).value)">
                    </div>
                    <div class="field">
                      <label for="sh-seg-path">{{ t("URL path") }}</label>
                      <input id="sh-seg-path" type="text" maxlength="200" required autocomplete="off" spellcheck="false" lang="" placeholder="/blog"
                        aria-describedby="sh-seg-path-help" [disabled]="busy()" [value]="segmentPath()" (input)="segmentPath.set($any($event.target).value)">
                      <p class="field-help" id="sh-seg-path-help">{{ t("Starts with /. It covers that path and every page below it: /blog covers /blog and /blog/post, never /blogger. No query or #fragment.") }}</p>
                    </div>
                    @if (segmentFormError()) { <p role="alert" class="field-error">{{ t(segmentFormError()) }}</p> }
                    <div class="button-row">
                      <button type="submit" class="button-small" [disabled]="busy() || !segmentName().trim() || !segmentPath().trim()">{{ t("Save segment") }}</button>
                      <span class="field-help">{{ s.rows.length }} / {{ s.max }}</span>
                    </div>
                  </form>
                }
              }
            } @else {
              <p role="status" class="is-loading">{{ t("Loading segments.") }}</p>
            }
          </section>

          <section aria-labelledby="sh-supp-title">
            <h2 id="sh-supp-title" tabindex="-1">{{ t("Suppressed issues") }}</h2>
            <p class="muted">{{ t("Each suppression keeps its reason, who made it and when. Revoking one puts the issue back into the score.") }}</p>
            @if (revokeError()) { <p role="alert">{{ t(revokeError()) }}</p> }
            @if (suppressionsError()) {
              <p role="alert">{{ t("Suppressions are unavailable right now. The scores above still leave suppressed issues out.") }}</p>
            } @else if (suppressions(); as s) {
              <ul class="record-list sh-suppressions">
                @for (item of s.rows; track item.suppression_id) {
                  <li [class.is-revoked]="!item.active">
                    <div class="sh-issue-head">
                      <span [class]="'status-pill ' + (item.active ? 'is-info' : '')">{{ t(item.active ? "Active" : "Revoked") }}</span>
                      <h3>{{ issueCopy(item.issue_type).title }}</h3>
                      <span class="badge">{{ t(item.url === null ? "Whole issue type" : "One URL") }}</span>
                    </div>
                    @if (item.url !== null) { <p class="sh-supp-url" lang="">{{ item.url }}</p> }
                    <p><strong>{{ t("Reason") }}:</strong> <span class="sh-reason" lang="">{{ item.reason }}</span></p>
                    <p class="muted">{{ t("Suppressed by") }} {{ actorText(item.created_by) }} · {{ when(item.created_at) }}
                      @if (!item.active) { <br>{{ t("Revoked by") }} {{ actorText(item.revoked_by) }} · {{ when(item.revoked_at) }} }</p>
                    @if (canManage() && item.active) {
                      <p class="sh-actions"><button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="revoke(item)"
                        [attr.aria-label]="t('Revoke') + ': ' + issueCopy(item.issue_type).title + (item.url === null ? '' : ' · ' + item.url)">{{ t("Revoke") }}</button></p>
                    }
                  </li>
                } @empty {
                  <li class="empty-state"><strong>{{ t("No issue is suppressed in this project") }}</strong>
                    @if (canManage()) { <span>{{ t("Use “Suppress” on an issue that is intentional for this site.") }}</span> }</li>
                }
              </ul>
              @if (s.has_more) { <p class="field-help">{{ t("The 200 most recent suppressions are listed.") }}</p> }
            } @else {
              <p role="status" class="is-loading">{{ t("Loading suppressions.") }}</p>
            }
          </section>
        }

        @if (data.unscored_crawls.length) {
          <section aria-labelledby="sh-unscored-title">
            <h2 id="sh-unscored-title">{{ t("Completed crawls without a score") }}</h2>
            @if (!canManage()) { <p class="muted">{{ t("An owner or admin can calculate a score for these crawls.") }}</p> }
            <ul class="record-list">
              @for (run of data.unscored_crawls; track run.crawl_run_id) {
                <li class="sh-unscored">
                  <div>
                    <strong>{{ when(run.crawl_completed_at) }}</strong>
                    <span class="muted"> · {{ t("Crawl") }} #{{ run.crawl_run_id }} · {{ run.pages_observed }} / {{ run.page_limit }} {{ t("pages observed") }}</span>
                    @if (run.status === 'partially_succeeded') { <span class="badge is-warning">{{ t("Partial") }}</span> }
                  </div>
                  @if (canManage()) {
                    <button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="build(run.crawl_run_id)"
                      [attr.aria-label]="t('Calculate health score') + ': ' + when(run.crawl_completed_at)">{{ t("Calculate health score") }}</button>
                  }
                </li>
              }
            </ul>
            @if (data.unscored_has_more) { <p class="field-help">{{ t("The 20 most recent crawls without a score are listed.") }}</p> }
          </section>
        }

        @if (pageCompareCrawls().length) {
          <app-crawl-pages-compare [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
            [crawls]="pageCompareCrawls()" [segmentName]="data.segment?.name ?? null"
            [linkedBase]="pagesLink().base" [linkedTarget]="pagesLink().target" [runLinked]="pagesRun()" (picked)="pickPages($event)" />
        }

        <details class="card sh-method">
          <summary>{{ t("How the score is calculated") }}</summary>
          <p><code lang="en">{{ data.methodology.formula }}</code></p>
          <ul>@for (rule of rules(); track $index) { <li>{{ rule }}</li> }</ul>
          <dl class="sh-bands">
            @for (row of bandRows(); track row.band) {
              <div><dt><span [class]="'status-pill ' + bandClass(row.band)">{{ bandLabel(row.band) }}</span></dt><dd>{{ row.from }}–{{ row.to }}</dd></div>
            }
          </dl>
          @if (aiThresholds(); as thresholds) { <p class="field-help">{{ thresholds }}</p> }
          <p class="field-help">{{ t("Weights") }}: {{ severityLabel('error') }} {{ number(data.methodology.weights.error) }} · {{ severityLabel('warning') }} {{ number(data.methodology.weights.warning) }} · {{ severityLabel('notice') }} {{ number(data.methodology.weights.notice) }}. {{ t("Method") }} <span lang="en">{{ data.methodology.method_version }}</span>.</p>
        </details>
      }
      <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load()">{{ t("Refresh") }}</button></div>
    </section>`,
  styles: `
    .sh-overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); gap: var(--space-4); align-items: stretch; margin-block: var(--space-6); }
    .sh-score { display: grid; align-content: start; gap: var(--space-2); margin: 0; border-top: 4px solid var(--color-border-strong); }
    .sh-score.band-poor { border-top-color: var(--color-danger); }
    .sh-score.band-needs_work { border-top-color: var(--color-warning); }
    .sh-score.band-good, .sh-score.band-excellent { border-top-color: var(--color-success); }
    .sh-score > * { margin: 0; }
    .sh-score-value { display: flex; align-items: baseline; gap: var(--space-2); font-family: var(--font-display); line-height: 1; }
    .sh-score-value strong { font-size: var(--text-display); font-variant-numeric: tabular-nums; }
    .sh-score-max { color: var(--color-text-muted); font-size: var(--text-lg); }
    .sh-delta { color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-semibold); }
    .sh-delta.is-up { color: var(--color-success); } .sh-delta.is-down { color: var(--color-danger); }
    .sh-trend { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); margin-top: var(--space-2); }
    .sh-facts { align-content: start; margin: 0; }
    .sh-date { font-size: var(--text-lg); }
    .sh-areas .is-muted { background: var(--color-surface-muted); }
    .sh-na { color: var(--color-text-subtle); }
    .sh-section-head { margin-bottom: var(--space-3); } .sh-section-head h2 { margin: 0; }
    .sh-more { margin: 0; align-self: center; }
    .sh-issues > li, .sh-fixed { display: grid; gap: var(--space-2); }
    .sh-issues > li > *, .sh-fixed > * { margin: 0; }
    .sh-issues > li.is-suppressed { border-style: dashed; background: var(--color-surface-muted); }
    .sh-issue-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .sh-issue-head h3 { flex: 1 1 14rem; margin: 0; font-size: var(--text-base); }
    .sh-issue-stats { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); }
    .sh-issue-stats > p { margin: 0; }
    .sh-count strong { font-size: var(--text-lg); font-variant-numeric: tabular-nums; }
    .sh-change { gap: var(--space-2); margin: 0; }
    .sh-spark-wrap { display: inline-flex; margin-left: auto; }
    .sh-spark { width: 96px; height: 28px; overflow: visible; }
    .sh-spark polyline { fill: none; stroke: var(--color-chart-1); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .sh-spark circle { fill: var(--color-chart-1); }
    .sh-urls { display: grid; gap: var(--space-1); margin: 0; padding-left: var(--space-5); font-family: var(--font-mono); font-size: var(--text-xs); }
    .workspace-panel .sh-urls > li + li { margin-top: 0; }
    .sh-url-flag { margin-left: var(--space-2); font-family: var(--font-sans); }
    .sh-actions { margin: 0; }
    .sh-suppress, .sh-segment-form { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    :is(.sh-suppress, .sh-segment-form) > *, :is(.sh-suppress, .sh-segment-form) .field { margin: 0; }
    .sh-suppress select { max-width: 100%; }
    .sh-compare-button { align-self: end; }
    .sh-compare-summary { display: grid; gap: var(--space-2); margin-block: var(--space-4); }
    .sh-compare-summary > * { margin: 0; }
    .sh-compare-scores { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2) var(--space-3); }
    .sh-compare-scores strong { font-size: var(--text-lg); font-variant-numeric: tabular-nums; }
    :is(.sh-compare, .sh-suppressions, .sh-segments) > li { display: grid; gap: var(--space-2); }
    :is(.sh-compare, .sh-suppressions, .sh-segments) > li > * { margin: 0; }
    .sh-path { font-family: var(--font-mono); overflow-wrap: anywhere; }
    .sh-suppressions > li.is-revoked { background: var(--color-surface-muted); }
    .sh-supp-url { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
    .sh-reason { overflow-wrap: anywhere; white-space: pre-line; }
    .sh-unscored { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
    .sh-method { margin-top: var(--space-8); padding: 0; }
    .sh-method ul { display: grid; gap: var(--space-2); padding-left: var(--space-5); }
    .sh-method code { overflow-wrap: anywhere; }
    .sh-bands { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
    .sh-bands > div { display: flex; align-items: center; gap: var(--space-2); } .sh-bands dd { margin: 0; font-variant-numeric: tabular-nums; }
  `,
})
export class ProjectSiteHealth implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(siteHealthTurkish, text) : text; }
  readonly areaList = AREAS;
  readonly severities = SEVERITIES;
  readonly sparkWidth = SPARK_WIDTH;
  readonly sparkHeight = SPARK_HEIGHT;
  readonly historyNote = 'One row per issue listed above, oldest crawl first. “not run” means the check did not run in that crawl: a gap, not zero. The trend compares the first and the last crawl in which the check ran; a count marked “at least” is a lower bound and gets no trend.';
  organizationId = 0;
  projectId = 0;
  private generation = 0;
  private detailGeneration = 0;
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  readonly list = signal<ListResult | null>(null);
  readonly role = signal('');
  readonly canManage = computed(() => ['owner', 'admin'].includes(this.role()));
  readonly selected = signal<number | null>(null);
  readonly detail = signal<Detail | null>(null);
  /** C24.1b: the score trend's data summary, oldest crawl first like the sparkline. */
  readonly scoreSummary = computed(() => {
    const detail = this.detail();
    if (!detail || detail.score_history.length < 2) return null;
    return { columns: [this.t('Crawl'), this.t('Crawl completed'), this.t('Health score')],
      rows: detail.score_history.map((item) => ({ label: `${this.t('Crawl')} #${item.crawl_run_id}`,
        cells: [this.when(item.crawl_completed_at), item.score === null ? this.bandLabel(item.band) : `${item.score} / 100`] })),
      values: this.scoreValues(detail) };
  });
  /** C24.1b2: the crawls of the score history, oldest first; the issue and custom-issue histories use the same crawls. */
  readonly crawlLabels = computed(() => (this.detail()?.score_history ?? []).map((item) => `${this.t('Crawl')} #${item.crawl_run_id}`));
  /** C24.1b2: affected URLs of every issue row on screen that draws a sparkline, one page-level table. */
  readonly issueSummary = computed(() => historyTable(this.crawlLabels(),
    this.filteredIssues().filter((issue) => issue.history.length > 1)
      .map((issue) => ({ name: this.issueCopy(issue.issue_type).title, history: issue.history, lowerBound: issue.affected_exact === false })),
    { first: this.t('Issue'), trend: this.t('Trend'), missing: this.t('not run'), atLeast: this.t('at least'),
      noTrend: this.t('Lower bound: no trend') }, this.uiLanguage()));
  readonly detailLoading = signal(false);
  readonly detailError = signal(false);
  readonly severityFilter = signal('all');
  readonly areaFilter = signal('all');
  readonly issueAreas = computed(() => AREAS.filter((area) => this.detail()?.issues.some((issue) => issue.area === area)));
  readonly filteredIssues = computed(() => (this.detail()?.issues ?? []).filter((issue) =>
    (this.severityFilter() === 'all' || issue.severity === this.severityFilter())
    && (this.areaFilter() === 'all' || issue.area === this.areaFilter())));
  readonly rules = computed(() => METHOD_RULES[this.list()?.methodology.method_version ?? '']?.[this.uiLanguage()] ?? []);
  readonly aiThresholds = computed(() => aiThresholdsText(this.list()?.methodology.ai_readiness_thresholds, this.uiLanguage()));
  readonly bandRows = computed(() => {
    let from = 0;
    return (this.list()?.methodology.bands ?? []).map((row) => { const item = { band: row.band, from, to: row.max }; from = row.max + 1; return item; });
  });
  private suppressionGeneration = 0;
  private compareGeneration = 0;
  readonly suppressions = signal<Suppressions | null>(null);
  readonly suppressionsError = signal(false);
  readonly revokeError = signal('');
  readonly suppressFor = signal<string | null>(null);
  readonly suppressScope = signal('');
  readonly suppressReason = signal('');
  readonly formError = signal('');
  /** Active suppressions as `issue_type\nurl` keys (an empty url is the whole type). */
  readonly activeSuppressions = computed(() => new Set((this.suppressions()?.rows ?? []).filter((row) => row.active)
    .map((row) => `${row.issue_type}\n${row.url ?? ''}`)));
  /** The segment every score read uses; kept across Refresh, scoring and suppression changes, reset on a project change. */
  readonly segmentId = signal<number | null>(null);
  private segmentGeneration = 0;
  readonly segments = signal<Segments | null>(null);
  readonly segmentsError = signal(false);
  readonly segmentError = signal('');
  readonly segmentName = signal('');
  readonly segmentPath = signal('');
  readonly segmentFormError = signal('');
  /** Saved segments, or only the segment the list echoes when the segment list is unavailable. */
  readonly segmentOptions = computed(() => this.segments()?.rows ?? (this.list()?.segment ? [this.list()!.segment!] : []));
  /** C04.2c: every completed crawl the list knows (scored and unscored), newest first; stable while the ids are unchanged. */
  readonly pageCompareCrawls = computed<CrawlOption[]>(() => {
    const data = this.list(), seen = new Set<number>(), rows: CrawlOption[] = [];
    for (const item of [...(data?.snapshots ?? []), ...(data?.unscored_crawls ?? [])]) {
      if (seen.has(item.crawl_run_id)) continue;
      seen.add(item.crawl_run_id); rows.push({ crawl_run_id: item.crawl_run_id, crawl_completed_at: item.crawl_completed_at });
    }
    const time = (item: CrawlOption) => (item.crawl_completed_at ? Date.parse(item.crawl_completed_at) : NaN) || 0;
    return rows.sort((a, b) => time(b) - time(a) || b.crawl_run_id - a.crawl_run_id);
  }, { equal: (a, b) => a.length === b.length && a.every((item, i) => item.crawl_run_id === b[i].crawl_run_id
    && item.crawl_completed_at === b[i].crawl_completed_at) });
  readonly compareBase = signal<number | null>(null);
  readonly compareTarget = signal<number | null>(null);
  readonly comparison = signal<Comparison | null>(null);
  readonly compareLoading = signal(false);
  readonly compareError = signal('');
  /** The second crawl defaults to the crawl on screen, the first to the scored crawl before it; the two never match. */
  readonly compareTargetId = computed(() => this.stored(this.compareTarget()) ?? this.selected());
  readonly compareBaseId = computed(() => {
    const target = this.compareTargetId(), chosen = this.stored(this.compareBase()), rows = this.list()?.snapshots ?? [];
    if (chosen !== null && chosen !== target) return chosen;
    const index = rows.findIndex((row) => row.crawl_run_id === target);
    return (rows[index + 1] ?? rows.find((row) => row.crawl_run_id !== target))?.crawl_run_id ?? null;
  });

  /** C23.1: view state read from the link (`crawl`, `segment`, `severity`, `area`), consumed by the first crawl that opens. */
  private wanted: { severity: string; area: string } = { severity: 'all', area: 'all' };
  /** C23.1e: the score compare pair a link names (`base`/`target`), consumed by the first list that loads. */
  private wantedCompare: { base: number | null; target: number | null } | null = null;
  /** C23.1e: the page compare's choices (`pages_base`/`pages_target`), kept across reloads and fed back to the re-created panel. */
  readonly pagesLink = signal<PagesLink>({ base: null, target: null });
  /** C23.1e: the page compare runs a linked pair only on the first list after the link opened. */
  readonly pagesRun = signal(false);
  private pagesRunPending = false;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef,
              private readonly host: ElementRef<HTMLElement>, title: Title, private readonly router: Router) {
    effect(() => title.setTitle(`${this.t('Site health')} — OrganicSEOOps`));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      const query = this.route.snapshot.queryParamMap;
      this.segmentId.set(urlId(query, 'segment')); this.segmentName.set(''); this.segmentPath.set('');
      this.wanted = { severity: urlChoice(query, 'severity', SEVERITIES, 'all'), area: urlChoice(query, 'area', AREAS, 'all') };
      const base = urlId(query, 'base'), target = urlId(query, 'target');
      this.wantedCompare = base === null && target === null ? null : { base, target };
      this.pagesLink.set({ base: urlId(query, 'pages_base'), target: urlId(query, 'pages_target') });
      this.pagesRunPending = this.pagesLink().base !== null || this.pagesLink().target !== null;
      void this.load(urlId(query, 'crawl'));
    });
  }

  /** The shareable link holds ids and fixed choices only (never URLs, names or reasons); defaults are left out. */
  private syncUrl() {
    const compare = this.compareLink(), pages = this.pagesLink();
    writeView(this.router, viewQuery({ crawl: this.selected(), segment: this.segmentId(),
      severity: this.severityFilter(), area: this.areaFilter(), base: compare.base, target: compare.target,
      pages_base: pages.base, pages_target: pages.target }, { severity: 'all', area: 'all' }), this.destroy);
  }

  /** The score compare's own choices; a side left on its default (or a base the target overrode) stays out of the link. */
  private compareLink() {
    const base = this.stored(this.compareBase()), target = this.stored(this.compareTarget());
    return { base: base !== null && base === this.compareBaseId() ? base : null, target };
  }

  /** The page compare's choice, or its correction of a linked pair it could not show; written only when it changes. */
  pickPages(view: PagesLink) {
    const current = this.pagesLink();
    if (current.base === view.base && current.target === view.target) return;
    this.pagesLink.set(view);
    this.syncUrl();
  }

  /**
   * Applies a linked score compare pair to the list that just loaded (scored crawls only; an equal base is dropped) and
   * returns it when every linked side resolved, so the caller runs that comparison once.
   */
  private applyLinkedCompare(): { base: number; target: number } | null {
    const linked = this.wantedCompare;
    this.wantedCompare = null;
    if (!linked) return null;
    const target = this.stored(linked.target), base = this.stored(linked.base);
    if (target !== null) this.compareTarget.set(target);
    if (base !== null && base !== this.compareTargetId()) this.compareBase.set(base);
    const view = this.compareLink();
    if (view.base !== linked.base || view.target !== linked.target) return null;
    const pair = { base: this.compareBaseId(), target: this.compareTargetId() };
    return pair.base !== null && pair.target !== null ? { base: pair.base, target: pair.target } : null;
  }

  setFilter(kind: 'severity' | 'area', value: string) {
    if (kind === 'severity') this.severityFilter.set(SEVERITIES.some((item) => item === value) ? value : 'all');
    else this.areaFilter.set(this.issueAreas().some((item) => item === value) ? value : 'all');
    this.syncUrl();
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  private clear() {
    this.generation++; this.detailGeneration++;
    this.list.set(null); this.detail.set(null); this.selected.set(null); this.role.set('');
    this.error.set(''); this.detailError.set(false); this.detailLoading.set(false); this.loading.set(false);
    this.severityFilter.set('all'); this.areaFilter.set('all');
    this.suppressionGeneration++; this.compareGeneration++;
    this.suppressions.set(null); this.suppressionsError.set(false); this.revokeError.set('');
    this.suppressFor.set(null); this.suppressScope.set(''); this.suppressReason.set(''); this.formError.set('');
    this.compareBase.set(null); this.compareTarget.set(null); this.comparison.set(null);
    this.compareLoading.set(false); this.compareError.set(''); this.pagesRun.set(false);
    this.segmentGeneration++; this.segments.set(null); this.segmentsError.set(false); this.segmentError.set(''); this.segmentFormError.set('');
  }

  /** `[]` for the whole site or `[segmentId]`, so whole-site calls keep their exact arguments. */
  private segmentArg(): [] | [number] {
    const id = this.segmentId();
    return id === null ? [] : [id];
  }

  async load(select: number | null = null) {
    this.clear(); this.message.set('');
    const generation = this.generation, organization = this.organizationId, project = this.projectId, segment = this.segmentId();
    if (![organization, project].every((id) => Number.isSafeInteger(id) && id > 0)) { this.error.set('Choose a valid organization and project.'); return; }
    this.loading.set(true);
    try {
      const [result, organizations] = await Promise.allSettled([this.api.projectSiteHealth(organization, project, ...this.segmentArg()),
        this.api.organizations(), this.loadSegments()]);
      if (generation !== this.generation) return;
      if (segment !== null && result.status === 'fulfilled' && result.value.status === 404) {
        // The segment was deleted elsewhere: fall back to the whole site instead of retrying a dead id.
        this.segmentId.set(null); this.syncUrl();
        await this.load(select);
        if (this.list()) this.message.set('That segment no longer exists. The whole site is shown.');
        return;
      }
      const data = result.status === 'fulfilled' && result.value.status === 200 ? readList(result.value.body, project, segment) : null;
      if (!data) throw new Error();
      if (organizations.status === 'fulfilled' && organizations.value.status === 200 && Array.isArray(organizations.value.body['organizations'])) {
        const row = (organizations.value.body['organizations'] as Record<string, unknown>[]).find((item) => item?.['id'] === organization);
        this.role.set(row && row['is_suspended'] !== true && typeof row['role'] === 'string' ? row['role'] : '');
      }
      this.list.set(data);
      this.pagesRun.set(this.pagesRunPending); this.pagesRunPending = false;
      const first = data.snapshots.find((item) => item.crawl_run_id === select) ?? data.snapshots[0];
      // The compare target defaults to the crawl on screen, so a linked pair is applied once that crawl is known.
      if (first) this.selected.set(first.crawl_run_id);
      const linked = this.applyLinkedCompare();
      if (first) { void this.selectCrawl(first.crawl_run_id); void this.loadSuppressions(); }
      // After selectCrawl, whose start drops a comparison built on defaults: a linked pair that resolved is read once.
      if (linked) void this.compare(linked.base, linked.target);
    } catch {
      if (generation === this.generation) this.error.set('Site health is unavailable for this project.');
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  /** `refresh` reloads the crawl on screen in place (after a suppression change) instead of blanking it. */
  async selectCrawl(value: number | string, refresh = false) {
    const crawl = Number(value);
    if (!this.list()?.snapshots.some((item) => item.crawl_run_id === crawl)) return;
    const generation = ++this.detailGeneration, project = this.projectId, segment = this.segmentId();
    this.selected.set(crawl); this.detailError.set(false);
    if (!refresh) {
      this.detail.set(null); this.detailLoading.set(true); this.suppressFor.set(null);
      // A link's filters apply to the first crawl that opens; choosing another crawl starts from all issues again.
      this.severityFilter.set(this.wanted.severity); this.areaFilter.set(this.wanted.area);
      this.wanted = { severity: 'all', area: 'all' };
      // The compare defaults follow the crawl on screen, so a result built on them no longer matches the selects.
      if (this.compareBase() === null || this.compareTarget() === null) this.clearComparison();
      this.syncUrl();
    }
    try {
      const result = await this.api.projectSiteHealthDetail(this.organizationId, project, crawl, ...this.segmentArg());
      if (generation !== this.detailGeneration) return;
      const detail = result.status === 200 ? readDetail(result.body, project, crawl, segment) : null;
      if (!detail) throw new Error();
      this.detail.set(detail);
      // A linked area this crawl has no issue in would leave the select without its option and the list empty.
      if (this.areaFilter() !== 'all' && !this.issueAreas().some((area) => area === this.areaFilter())) { this.areaFilter.set('all'); this.syncUrl(); }
    } catch {
      if (generation === this.detailGeneration) { this.detail.set(null); this.detailError.set(true); }
    } finally {
      if (generation === this.detailGeneration) this.detailLoading.set(false);
    }
  }

  async build(crawlRunId: number) {
    if (!this.canManage() || this.busy()) return;
    const generation = this.generation;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      const result = await this.api.buildProjectSiteHealth(this.organizationId, this.projectId, crawlRunId);
      if (generation !== this.generation) return;
      const snapshot = result.body['snapshot'] as Record<string, unknown> | undefined;
      if ((result.status === 201 || result.status === 200) && result.body['project_id'] === this.projectId && snapshot?.['crawl_run_id'] === crawlRunId) {
        await this.load(crawlRunId);
        this.message.set('Health score calculated for this crawl.');
      } else {
        this.error.set(result.status === 403 ? 'Only owners and admins can calculate a health score.'
          : result.status === 404 ? 'This crawl is no longer available for scoring. Refresh the page.'
            : result.status === 409 ? 'The crawl evidence is unavailable or changed, so no score was stored.'
              : 'The health score could not be calculated. Try again.');
      }
    } catch {
      if (generation === this.generation) this.error.set('The health score could not be calculated. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  async loadSuppressions() {
    const generation = ++this.suppressionGeneration, project = this.projectId;
    try {
      const result = await this.api.projectSiteHealthSuppressions(this.organizationId, project);
      if (generation !== this.suppressionGeneration) return;
      const data = result.status === 200 ? readSuppressions(result.body, project) : null;
      this.suppressions.set(data); this.suppressionsError.set(!data);
    } catch {
      if (generation === this.suppressionGeneration) { this.suppressions.set(null); this.suppressionsError.set(true); }
    }
  }

  /** Scores, issues and comparisons follow the chosen segment; the crawl on screen is kept, an open comparison is dropped. */
  async selectSegment(value: string) {
    const id = value === '' ? null : Number(value);
    if (id !== null && !this.segmentOptions().some((item) => item.segment_id === id)) return;
    if (id === this.segmentId()) return;
    this.segmentId.set(id);
    await this.load(this.selected());
    this.syncUrl();
    // The reload re-renders the selector, so keyboard users get it back instead of losing focus to the page.
    this.focusLater('sh-segment');
  }

  async loadSegments() {
    const generation = ++this.segmentGeneration, project = this.projectId;
    try {
      const result = await this.api.projectSiteHealthSegments(this.organizationId, project);
      if (generation !== this.segmentGeneration) return;
      const data = result.status === 200 ? readSegments(result.body, project) : null;
      this.segments.set(data); this.segmentsError.set(!data);
    } catch {
      if (generation === this.segmentGeneration) { this.segments.set(null); this.segmentsError.set(true); }
    }
  }

  async createSegment() {
    if (!this.canManage() || this.busy()) return;
    const name = this.segmentName().trim(), path = this.segmentPath().trim();
    if (!name || !path) { this.segmentFormError.set('Enter a name and a URL path such as /blog.'); return; }
    if (!path.startsWith('/')) { this.segmentFormError.set('A URL path starts with /, for example /blog.'); return; }
    const generation = this.generation;
    this.busy.set(true); this.segmentFormError.set(''); this.segmentError.set(''); this.message.set('');
    try {
      const result = await this.api.createProjectSiteHealthSegment(this.organizationId, this.projectId, name, path);
      if (generation !== this.generation) return;
      const row = result.body['segment'];
      if (result.status === 201 && result.body['project_id'] === this.projectId && isSegment(row)) {
        this.segmentName.set(''); this.segmentPath.set('');
        this.message.set('Segment saved. Choose it under “Segment” to score only its pages.');
        await this.loadSegments();
      } else if (result.status === 409) {
        this.segmentFormError.set('A segment with this path already exists. The list of segments has been refreshed.');
        await this.loadSegments();
      } else {
        this.segmentFormError.set(result.status === 403 ? 'Only owners and admins can manage segments.'
          : result.status === 400 ? 'The segment was not saved. Enter a name of up to 80 characters and a URL path such as /blog of up to 200 characters, not / itself; a project keeps at most 20 segments.'
            : 'The segment could not be saved. Try again.');
      }
    } catch {
      if (generation === this.generation) this.segmentFormError.set('The segment could not be saved. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  async deleteSegment(item: Segment) {
    if (!this.canManage() || this.busy()) return;
    const generation = this.generation, shown = item.segment_id === this.segmentId();
    this.busy.set(true); this.segmentError.set(''); this.segmentFormError.set(''); this.message.set('');
    try {
      const result = await this.api.deleteProjectSiteHealthSegment(this.organizationId, this.projectId, item.segment_id);
      if (generation !== this.generation) return;
      const gone = result.status === 200 && result.body['project_id'] === this.projectId && result.body['deleted_segment_id'] === item.segment_id;
      if (gone || result.status === 404) {
        if (shown) {
          // The scores on screen belong to that segment: show the whole site again.
          this.segmentId.set(null);
          await this.load(this.selected());
        } else {
          await this.loadSegments();
        }
        if (generation === this.generation || shown) {
          if (gone) this.message.set(shown ? 'Segment deleted. The whole site is shown.' : 'Segment deleted. Stored scores are unchanged.');
          else this.segmentError.set('This segment no longer exists. The list of segments has been refreshed.');
          this.focusLater('sh-seg-title');
        }
      } else {
        this.segmentError.set(result.status === 403 ? 'Only owners and admins can manage segments.' : 'The segment could not be deleted. Try again.');
      }
    } catch {
      if (generation === this.generation) this.segmentError.set('The segment could not be deleted. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  /** After a suppression change every effective number moves: refetch the list, the crawl on screen, the list of
   * suppressions and an open comparison, in place. */
  private async refreshAfterChange() {
    const generation = this.generation, project = this.projectId, segment = this.segmentId();
    try {
      const result = await this.api.projectSiteHealth(this.organizationId, project, ...this.segmentArg());
      if (generation !== this.generation) return;
      const data = result.status === 200 ? readList(result.body, project, segment) : null;
      if (data) this.list.set(data); else this.error.set('Some numbers could not be refreshed. Refresh the page.');
    } catch {
      if (generation === this.generation) this.error.set('Some numbers could not be refreshed. Refresh the page.');
    }
    if (generation !== this.generation) return;
    const selected = this.selected(), open = this.comparison();
    await Promise.all([selected === null ? null : this.selectCrawl(selected, true), this.loadSuppressions(),
      open ? this.compare(open.base.crawl_run_id, open.target.crawl_run_id) : null]);
  }

  /** A saved or deleted custom issue changes only the custom rows: reload the crawl on screen in place. */
  customChanged() {
    const selected = this.selected();
    if (selected !== null) void this.selectCrawl(selected, true);
  }

  openSuppress(issueType: string, index: number) {
    if (!this.canManage()) return;
    this.suppressFor.set(issueType); this.suppressScope.set(''); this.suppressReason.set(''); this.formError.set('');
    this.focusLater(`sh-scope-${index}`);
  }

  closeSuppress(index: number | null) {
    this.suppressFor.set(null); this.suppressScope.set(''); this.suppressReason.set(''); this.formError.set('');
    if (index !== null) this.focusLater(`sh-suppress-${index}`);
  }

  async suppress(issueType: string, index: number) {
    if (!this.canManage() || this.busy()) return;
    const reason = this.suppressReason().trim(), url = this.suppressScope() || null;
    if (!reason) { this.formError.set('Give a reason for this suppression.'); return; }
    const generation = this.generation;
    this.busy.set(true); this.formError.set(''); this.message.set(''); this.revokeError.set('');
    try {
      const result = await this.api.suppressProjectSiteHealthIssue(this.organizationId, this.projectId, issueType, url, reason);
      if (generation !== this.generation) return;
      const row = result.body['suppression'];
      if (result.status === 201 && result.body['project_id'] === this.projectId && isSuppression(row)
          && row.issue_type === issueType && row.url === url && row.active) {
        this.closeSuppress(index);
        this.message.set(url === null ? 'This issue type is suppressed and left out of the score.'
          : 'This URL is suppressed for this issue and left out of the score.');
        await this.refreshAfterChange();
      } else if (result.status === 409) {
        this.formError.set('This issue is already suppressed. The list of suppressions has been refreshed.');
        await this.loadSuppressions();
      } else {
        this.formError.set(result.status === 403 ? 'Only owners and admins can suppress issues.'
          : result.status === 400 ? 'The suppression was not saved. Choose this issue or one of its page URLs, give a reason of up to 500 characters, and keep fewer than 500 active suppressions.'
            : 'The suppression could not be saved. Try again.');
      }
    } catch {
      if (generation === this.generation) this.formError.set('The suppression could not be saved. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  async revoke(item: Suppression) {
    if (!this.canManage() || this.busy() || !item.active) return;
    const generation = this.generation;
    this.busy.set(true); this.revokeError.set(''); this.message.set('');
    try {
      const result = await this.api.revokeProjectSiteHealthSuppression(this.organizationId, this.projectId, item.suppression_id);
      if (generation !== this.generation) return;
      const row = result.body['suppression'];
      if (result.status === 200 && result.body['project_id'] === this.projectId && isSuppression(row)
          && row.suppression_id === item.suppression_id && !row.active) {
        this.message.set('Suppression revoked. The issue counts in the score again.');
        await this.refreshAfterChange();
        this.focusLater('sh-supp-title');
      } else if (result.status === 404) {
        this.revokeError.set('This suppression is no longer active. The page has been refreshed.');
        await this.refreshAfterChange();
      } else {
        this.revokeError.set(result.status === 403 ? 'Only owners and admins can revoke a suppression.'
          : 'The suppression could not be revoked. Try again.');
      }
    } catch {
      if (generation === this.generation) this.revokeError.set('The suppression could not be revoked. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  async compare(base = this.compareBaseId(), target = this.compareTargetId()) {
    if (base === null || target === null || base === target) { this.compareError.set('Choose two different scored crawls.'); return; }
    const generation = ++this.compareGeneration, project = this.projectId, segment = this.segmentId();
    this.compareLoading.set(true); this.compareError.set('');
    try {
      const result = await this.api.compareProjectSiteHealth(this.organizationId, project, base, target, ...this.segmentArg());
      if (generation !== this.compareGeneration) return;
      const data = result.status === 200 ? readComparison(result.body, project, base, target, segment) : null;
      this.comparison.set(data);
      if (!data) {
        this.compareError.set(result.status === 400 ? 'Choose two different scored crawls.'
          : result.status === 404 ? 'One of these crawls no longer has a stored score. Refresh the page.'
            : result.status === 409 ? 'These crawls cannot be compared.' : 'The comparison is unavailable. Try again.');
      }
    } catch {
      if (generation === this.compareGeneration) { this.comparison.set(null); this.compareError.set('The comparison is unavailable. Try again.'); }
    } finally {
      if (generation === this.compareGeneration) this.compareLoading.set(false);
    }
  }

  /** Picking the crawl the other side shows swaps the two, so both sides never name the same crawl. */
  pickCompare(side: 'base' | 'target', value: number) {
    if (this.stored(value) === null) return;
    const current = side === 'base' ? this.compareBaseId() : this.compareTargetId();
    const other = side === 'base' ? this.compareTargetId() : this.compareBaseId();
    if (value === other) (side === 'base' ? this.compareTarget : this.compareBase).set(current);
    (side === 'base' ? this.compareBase : this.compareTarget).set(value);
    this.clearComparison();
    this.syncUrl();
  }
  /** A shown result always matches the two selects; a changed choice drops it until Compare runs again. */
  private clearComparison() {
    this.compareGeneration++; this.comparison.set(null); this.compareError.set(''); this.compareLoading.set(false);
  }
  private stored(crawl: number | null) {
    return crawl !== null && this.list()?.snapshots.some((item) => item.crawl_run_id === crawl) ? crawl : null;
  }
  private focusLater(id: string) {
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>(`#${id}`)?.focus());
  }
  isUrlSuppressed(issueType: string, url: string) { return this.activeSuppressions().has(`${issueType}\n${url}`); }
  suppressibleUrls(issue: Issue) { return issue.urls.filter((url) => !this.isUrlSuppressed(issue.issue_type, url)); }
  actorText(actor: Actor) { return this.t(actor === 'you' ? 'you' : actor === 'another_member' ? 'another member' : 'a former member'); }
  changeText(value: number) {
    return value === 0 ? this.t('No score change') : `${value > 0 ? '+' : '−'}${Math.abs(value)} ${this.t('points')}`;
  }
  siteLevel(issueType: string) { return SITE_LEVEL_CHECKS.has(issueType); }
  notRun(detail: Detail, evidence: boolean) { return detail.coverage.checks_not_run.filter((name) => EVIDENCE_CHECKS.has(name) === evidence); }
  notComparableText(reason: string | null, issueType = '') {
    if (EVIDENCE_CHECKS.has(issueType)) {
      return this.t(reason === 'check_not_run_in_base' ? 'Not comparable: this check had no evidence in the first crawl, or that crawl was scored before the check existed.'
        : reason === 'check_not_run_in_target' ? 'Not comparable: this check had no evidence in the second crawl, or that crawl was scored before the check existed.'
          : 'Not comparable: this check did not run in either crawl.');
    }
    return this.t(reason === 'check_not_run_in_base' ? 'Not comparable: this check needs a complete crawl and did not run in the first crawl.'
      : reason === 'check_not_run_in_target' ? 'Not comparable: this check needs a complete crawl and did not run in the second crawl.'
        : 'Not comparable: this check needs a complete crawl and did not run in either crawl.');
  }
  urlGroups(row: CompareRow) {
    return ([['New URLs', row.new_urls, row.new], ['Fixed URLs', row.fixed_urls, row.fixed],
      ['URLs not re-evaluated', row.not_reevaluated_urls, row.not_reevaluated]] as const)
      .filter(([, urls]) => urls.length).map(([label, urls, count]) => ({ label, urls, count }));
  }

  issueCopy(issueType: string): IssueCopy {
    return pick(ISSUE_COPY, issueType, this.uiLanguage())
      ?? { title: issueType.replace(/_candidate$/, '').replace(/_/g, ' '), why: this.t('No description is available for this issue type yet.'), fix: '' };
  }
  areaLabel(area: string) { return pick(AREA_LABELS, area, this.uiLanguage()) ?? area; }
  areaReason(area: string) { return pick(AREA_NOT_IN_CRAWL, area, this.uiLanguage()) ?? this.t('No check for this area ran in this crawl.'); }
  bandLabel(band: string) { return pick(BAND_LABELS, band, this.uiLanguage()) ?? band; }
  bandClass(band: string) { return band === 'poor' ? 'is-danger' : band === 'needs_work' ? 'is-warning' : band === 'good' || band === 'excellent' ? 'is-success' : ''; }
  severityLabel(severity: string) { return pick(SEVERITY_LABELS, severity, this.uiLanguage()) ?? severity; }
  severityClass(severity: string) { return severity === 'error' ? 'is-danger' : severity === 'warning' ? 'is-warning' : 'is-info'; }
  scoreText(score: number | null) { return score === null ? this.t('not scored') : `${score} / 100`; }
  coverageText(state: string | null) {
    return this.t(state === 'complete_for_crawl_scope' ? 'Complete for the crawl scope' : state === 'partial' ? 'Partial crawl' : 'Coverage unknown');
  }
  atLeast(change: { exact: boolean }) { return change.exact ? '' : this.t('at least') + ' '; }
  fixedCount(item: Fixed) { return item.change ? item.change.fixed : item.fixed_urls.length; }
  staleCount(item: Fixed) { return item.change ? item.change.not_reevaluated : item.not_reevaluated_urls.length; }
  number(value: number) { return this.uiLanguage() === 'tr' ? String(value).replace('.', ',') : String(value); }
  spark(values: History) { return sparkline(values); }
  scoreValues(detail: Detail) { return detail.score_history.map((item) => item.score); }
  scoreSpark(detail: Detail) { return sparkline(this.scoreValues(detail), 100); }
  historyText(values: History) { return values.map((value) => value === null ? this.t('not run') : String(value)).join(', '); }
  scoreDelta(detail: Detail) {
    const before = detail.previous?.score, after = detail.snapshot.score;
    if (before === null || before === undefined || after === null) return null;
    const value = after - before;
    return { value, text: value === 0 ? this.t('No change since the previous crawl')
      : `${value > 0 ? '+' : '−'}${Math.abs(value)} ${this.t('since the previous crawl')}` };
  }
  when(value: string | null) {
    if (!value) return this.t('Date unknown');
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return this.t('Date unknown');
    return `${new Intl.DateTimeFormat(this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date)} UTC`;
  }
}

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isScore = (value: unknown) => value === null || Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 100;
const isText = (value: unknown) => value === null || typeof value === 'string';
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isHistory = (value: unknown) => Array.isArray(value) && value.length <= 10 && value.every((item) => item === null || isCount(item));
const isUrls = (value: unknown) => Array.isArray(value) && value.length <= 100 && value.every((item) => typeof item === 'string');

function isSummary(value: unknown): value is Summary {
  return isRecord(value) && isId(value['snapshot_id']) && isId(value['crawl_run_id']) && isScore(value['score'])
    && typeof value['band'] === 'string' && BANDS.includes(value['band']) && isScore(value['stored_score'])
    && typeof value['score_exact'] === 'boolean' && isText(value['coverage_state'])
    && (value['pages_evaluated'] === null || isCount(value['pages_evaluated'])) && isText(value['crawl_completed_at']);
}

function isChange(value: unknown): value is Change | null {
  return value === null || isRecord(value) && ['new', 'fixed', 'not_reevaluated', 'persisting'].every((key) => isCount(value[key]))
    && typeof value['exact'] === 'boolean';
}

const ACTORS: unknown[] = ['you', 'another_member', null];
function isSegment(value: unknown): value is Segment {
  return isRecord(value) && isId(value['segment_id']) && typeof value['name'] === 'string' && value['name'].trim() !== ''
    && typeof value['path_prefix'] === 'string' && value['path_prefix'].startsWith('/') && ACTORS.includes(value['created_by'])
    && typeof value['created_at'] === 'string';
}

/** A read made for a segment must echo exactly that segment; a whole-site read must not carry one. */
function echoesSegment(body: Record<string, unknown>, segment: number | null) {
  return segment === null ? !Object.hasOwn(body, 'segment') : isSegment(body['segment']) && body['segment'].segment_id === segment;
}

function readSegments(body: Record<string, unknown>, project: number): Segments | null {
  const rows = body['segments'], max = body['max_segments'];
  if (body['project_id'] !== project || !isId(max) || !Array.isArray(rows) || rows.length > max || !rows.every(isSegment)
      || new Set(rows.map((row) => row.segment_id)).size !== rows.length) return null;
  return { rows, max };
}

function readList(body: Record<string, unknown>, project: number, segment: number | null = null): ListResult | null {
  const method = body['methodology'];
  if (!echoesSegment(body, segment)) return null;
  if (body['project_id'] !== project || body['method_version'] !== METHOD || !Array.isArray(body['snapshots'])
      || body['snapshots'].length > 20 || !body['snapshots'].every(isSummary) || typeof body['has_more'] !== 'boolean'
      || !isCount(body['active_suppressions']) || !Array.isArray(body['unscored_crawls']) || body['unscored_crawls'].length > 20
      || typeof body['unscored_has_more'] !== 'boolean' || !isRecord(method) || method['method_version'] !== METHOD
      || typeof method['formula'] !== 'string' || !isRecord(method['weights'])
      || !SEVERITIES.every((key) => typeof (method['weights'] as Record<string, unknown>)[key] === 'number')
      || !Array.isArray(method['bands']) || !method['bands'].every((row) => isRecord(row) && isCount(row['max']) && typeof row['band'] === 'string')) return null;
  if (!body['unscored_crawls'].every((row) => isRecord(row) && isId(row['crawl_run_id']) && typeof row['crawl_completed_at'] === 'string'
      && isCount(row['pages_observed']) && isCount(row['page_limit']) && typeof row['status'] === 'string')) return null;
  return body as unknown as ListResult;
}

function readDetail(body: Record<string, unknown>, project: number, crawl: number, segment: number | null = null): Detail | null {
  const coverage = body['coverage'], areas = body['areas'];
  if (!echoesSegment(body, segment) || !(body['segment_counts_exact'] === undefined || typeof body['segment_counts_exact'] === 'boolean')) return null;
  if (body['project_id'] !== project || body['method_version'] !== METHOD || !isSummary(body['snapshot'])
      || body['snapshot'].crawl_run_id !== crawl || !(body['previous'] === null || isSummary(body['previous']))
      || !isRecord(coverage) || typeof coverage['state'] !== 'string' || !Array.isArray(coverage['checks_not_run'])
      || !coverage['checks_not_run'].every((name) => typeof name === 'string')
      || !isRecord(areas) || !AREAS.every((area) => { const row = areas[area];
        return isRecord(row) && ['evaluated', 'not_evaluated'].includes(row['state'] as string) && isScore(row['score']) && typeof row['band'] === 'string'; })
      || typeof body['exact'] !== 'boolean' || !isCount(body['pages_with_errors']) || !isCount(body['pages_with_warnings_only'])
      || !Array.isArray(body['issues']) || !Array.isArray(body['fixed_issue_types']) || !Array.isArray(body['score_history'])
      || body['score_history'].length > 10) return null;
  const severity = (value: unknown) => SEVERITIES.includes(value as Severity);
  if (!body['issues'].every((row) => isRecord(row) && typeof row['issue_type'] === 'string' && typeof row['area'] === 'string'
      && severity(row['severity']) && ['affected_urls', 'active_urls', 'suppressed_urls', 'unscored_urls'].every((key) => isCount(row[key]))
      && isUrls(row['urls']) && typeof row['urls_truncated'] === 'boolean' && typeof row['type_suppressed'] === 'boolean'
      && typeof row['suppression_counts_exact'] === 'boolean' && isHistory(row['history']) && isChange(row['change'])
      && (row['affected_exact'] === undefined || typeof row['affected_exact'] === 'boolean'))) return null;
  if (!body['fixed_issue_types'].every((row) => isRecord(row) && typeof row['issue_type'] === 'string' && typeof row['area'] === 'string'
      && severity(row['severity']) && isUrls(row['fixed_urls']) && isUrls(row['not_reevaluated_urls'])
      && isHistory(row['history']) && isChange(row['change']))) return null;
  if (!body['score_history'].every((row) => isRecord(row) && isId(row['crawl_run_id']) && isScore(row['score'])
      && typeof row['band'] === 'string' && isText(row['crawl_completed_at']))) return null;
  // Custom issues (C01.5b) are served on every detail read, segment reads included, and are never scored.
  const custom = body['custom_issues'];
  if (!Array.isArray(custom) || custom.length > 20 || !custom.every(isCustomRow)
      || new Set(custom.map((row) => row.custom_issue_id)).size !== custom.length) return null;
  return body as unknown as Detail;
}

function isSuppression(value: unknown): value is Suppression {
  return isRecord(value) && isId(value['suppression_id']) && typeof value['issue_type'] === 'string' && isText(value['url'])
    && value['scope'] === (typeof value['url'] === 'string' ? 'url' : 'issue_type') && typeof value['reason'] === 'string'
    && ACTORS.includes(value['created_by']) && typeof value['created_at'] === 'string' && typeof value['active'] === 'boolean'
    && ACTORS.includes(value['revoked_by']) && isText(value['revoked_at']) && value['active'] === (value['revoked_at'] === null);
}

function readSuppressions(body: Record<string, unknown>, project: number): Suppressions | null {
  const rows = body['suppressions'];
  if (body['project_id'] !== project || !Array.isArray(rows) || rows.length > 200 || !rows.every(isSuppression)
      || typeof body['has_more'] !== 'boolean') return null;
  return { rows, has_more: body['has_more'] };
}

function readComparison(body: Record<string, unknown>, project: number, base: number, target: number,
                        segment: number | null = null): Comparison | null {
  const totals = body['totals'];
  if (!echoesSegment(body, segment)) return null;
  if (body['project_id'] !== project || body['method_version'] !== METHOD || !isSummary(body['base']) || !isSummary(body['target'])
      || body['base'].crawl_run_id !== base || body['target'].crawl_run_id !== target
      || !(body['score_change'] === null || Number.isSafeInteger(body['score_change'])) || !isRecord(totals)
      || !COUNT_KEYS.every((key) => isCount(totals[key])) || typeof body['exact'] !== 'boolean'
      || !isCount(body['max_urls_per_list']) || !Array.isArray(body['issue_types'])) return null;
  if (!body['issue_types'].every((row) => isRecord(row) && typeof row['issue_type'] === 'string' && typeof row['area'] === 'string'
      && SEVERITIES.includes(row['severity'] as Severity) && isCount(row['base_affected']) && isCount(row['target_affected'])
      && typeof row['exact'] === 'boolean'
      && (row['state'] === 'compared'
        ? row['reason'] === null && [...COUNT_KEYS, 'suppressed_urls', 'new_on_unevaluated_base_urls'].every((key) => isCount(row[key]))
          && ['new_urls', 'fixed_urls', 'not_reevaluated_urls'].every((key) => isUrls(row[key]))
        : (row['state'] === 'not_comparable' || row['state'] === 'suppressed') && typeof row['reason'] === 'string'))) return null;
  return body as unknown as Comparison;
}

export const siteHealthTurkish: Readonly<Record<string, string>> = {
  'Site health': 'Site sağlığı',
  'Return to project dashboard': 'Proje panosuna dön',
  'Technical checks': 'Teknik kontroller',
  'One score per crawl, from the pages that crawl evaluated, with every issue, why it matters and how to fix it. The formula is open below.': 'Her tarama için, o taramanın değerlendirdiği sayfalardan tek bir puan; her sorun, neden önemli olduğu ve nasıl düzeltileceğiyle birlikte. Formül aşağıda açıkça gösterilir.',
  'Loading site health for this project.': 'Bu projenin site sağlığı yükleniyor.',
  'No health score yet': 'Henüz sağlık puanı yok',
  'Calculate a score for one of the completed crawls below.': 'Aşağıdaki tamamlanmış taramalardan biri için puan hesaplayın.',
  'An owner or admin can calculate a score for the completed crawls below.': 'Aşağıdaki tamamlanmış taramalar için puanı bir sahip veya yönetici hesaplayabilir.',
  'A score needs a completed crawl of this website. Run the first audit to crawl it.': 'Puan için bu web sitesinin tamamlanmış bir taraması gerekir. Taramak için ilk denetimi çalıştırın.',
  'Open the first audit': 'İlk denetimi aç',
  'Crawl': 'Tarama',
  'The 20 most recent scored crawls are listed.': 'Puanlanmış en son 20 tarama listelenir.',
  "Loading this crawl's health score.": 'Bu taramanın sağlık puanı yükleniyor.',
  "This crawl's health score is unavailable. Try again or choose another crawl.": 'Bu taramanın sağlık puanı kullanılamıyor. Yeniden deneyin veya başka bir tarama seçin.',
  'Health score': 'Sağlık puanı',
  'Health score in the last crawls': 'Son taramalardaki sağlık puanı',
  'Affected URLs per issue in the last crawls': 'Son taramalarda sorun başına etkilenen URL sayısı',
  'Issue': 'Sorun',
  'Trend': 'Eğilim',
  'Lower bound: no trend': 'Alt sınır: eğilim yok',
  'One row per issue listed above, oldest crawl first. “not run” means the check did not run in that crawl: a gap, not zero. The trend compares the first and the last crawl in which the check ran; a count marked “at least” is a lower bound and gets no trend.': 'Yukarıda listelenen her sorun için bir satır; en eski tarama önce gelir. “çalışmadı”, kontrolün o taramada çalışmadığı anlamına gelir: bu bir boşluktur, sıfır değildir. Eğilim, kontrolün çalıştığı ilk ve son taramayı karşılaştırır; “en az” ile işaretlenen sayı bir alt sınırdır ve eğilim gösterilmez.',
  'No page was evaluated in this crawl, so there is no score. This is not a clean result.': 'Bu taramada hiçbir sayfa değerlendirilmedi, bu yüzden puan yok. Bu, sorunsuz bir sonuç anlamına gelmez.',
  'Score in the last crawls, oldest first:': 'Son taramalardaki puan, en eskiden başlayarak:',
  'Last': 'Son',
  'crawls': 'tarama',
  'Crawl facts': 'Tarama bilgileri',
  'Pages evaluated': 'Değerlendirilen sayfalar',
  'Pages with errors': 'Hatalı sayfalar',
  'Count as 0 in the score': 'Puanda 0 sayılır',
  'Pages with warnings only': 'Yalnızca uyarısı olan sayfalar',
  'Count as half in the score': 'Puanda yarım sayılır',
  'Crawl completed': 'Tarama tamamlandı',
  'Suppressed issues are left out of this score. Score stored when the crawl was scored:': 'Bastırılan sorunlar bu puana dahil edilmez. Tarama puanlandığında saklanan puan:',
  'This score is approximate: an older stored crawl lists only part of its affected URLs.': 'Bu puan yaklaşıktır: daha eski bir kayıtlı tarama, etkilenen URL’lerinin yalnızca bir kısmını listeler.',
  'Partial crawl': 'Kısmi tarama',
  'Checks that need the whole site did not run:': 'Sitenin tamamını gerektiren kontroller çalışmadı:',
  'Checks without the evidence they need in this crawl did not run, so no issue is assumed:': 'Bu taramada ihtiyaç duydukları kanıt olmayan kontroller çalışmadı; bu yüzden sorun olmadığı varsayılmaz:',
  'Not comparable: this check had no evidence in the first crawl, or that crawl was scored before the check existed.': 'Karşılaştırılamaz: bu kontrol için birinci taramada kanıt yoktu ya da o tarama kontrol eklenmeden önce puanlandı.',
  'Not comparable: this check had no evidence in the second crawl, or that crawl was scored before the check existed.': 'Karşılaştırılamaz: bu kontrol için ikinci taramada kanıt yoktu ya da o tarama kontrol eklenmeden önce puanlandı.',
  'Not comparable: this check did not run in either crawl.': 'Karşılaştırılamaz: bu kontrol iki taramada da çalışmadı.',
  'Areas': 'Alanlar',
  'Not evaluated': 'Değerlendirilmedi',
  'No check for this area ran in this crawl.': 'Bu taramada bu alan için kontrol çalışmadı.',
  'Issues': 'Sorunlar',
  'issue types': 'sorun türü',
  'Severity': 'Önem derecesi',
  'All severities': 'Tüm önem dereceleri',
  'Area': 'Alan',
  'All areas': 'Tüm alanlar',
  'affected URL': 'etkilenen URL',
  'affected URLs': 'etkilenen URL',
  'at least': 'en az',
  'suppressed': 'bastırıldı',
  'new': 'yeni',
  'fixed': 'düzeldi',
  'not re-evaluated': 'yeniden değerlendirilmedi',
  'No change since the previous crawl': 'Önceki taramadan bu yana değişiklik yok',
  'since the previous crawl': 'önceki taramadan bu yana',
  'Affected URLs in the last crawls, oldest first:': 'Son taramalarda etkilenen URL’ler, en eskiden başlayarak:',
  'Suppressed for this project: listed, not scored.': 'Bu proje için bastırıldı: listelenir, puanlanmaz.',
  'on pages this crawl did not evaluate: listed, not scored.': 'tanesi bu taramanın değerlendirmediği sayfalarda: listelenir, puanlanmaz.',
  'A site-level file, not a page: listed, never scored.': 'Sayfa değil, site düzeyinde bir dosya: listelenir, asla puanlanmaz.',
  'Why it matters and how to fix it': 'Neden önemli ve nasıl düzeltilir',
  'Why it matters': 'Neden önemli',
  'How to fix it': 'Nasıl düzeltilir',
  'Affected URLs': 'Etkilenen URL’ler',
  'The first': 'Her sorun için alfabetik sıradaki ilk',
  'URLs in alphabetical order are stored for each issue.': 'URL saklanır.',
  'No issue matches these filters': 'Bu filtrelere uyan sorun yok',
  'No issues found on the evaluated pages': 'Değerlendirilen sayfalarda sorun bulunmadı',
  'Only the pages and checks this crawl covered are included; areas marked “not evaluated” were not checked.': 'Yalnızca bu taramanın kapsadığı sayfalar ve kontroller dahildir; “değerlendirilmedi” olarak işaretlenen alanlar kontrol edilmedi.',
  'Gone since the previous crawl': 'Önceki taramadan bu yana kaybolanlar',
  'These issue types no longer appear. A URL the new crawl did not evaluate is not counted as fixed.': 'Bu sorun türleri artık görünmüyor. Yeni taramanın değerlendirmediği bir URL düzelmiş sayılmaz.',
  'Completed crawls without a score': 'Puanı olmayan tamamlanmış taramalar',
  'An owner or admin can calculate a score for these crawls.': 'Bu taramalar için puanı bir sahip veya yönetici hesaplayabilir.',
  'pages observed': 'sayfa gözlendi',
  'Partial': 'Kısmi',
  'Calculate health score': 'Sağlık puanını hesapla',
  'The 20 most recent crawls without a score are listed.': 'Puanı olmayan en son 20 tarama listelenir.',
  'How the score is calculated': 'Puan nasıl hesaplanır',
  'Weights': 'Ağırlıklar',
  'Method': 'Yöntem',
  'Refresh': 'Yenile',
  'Choose a valid organization and project.': 'Geçerli bir kuruluş ve proje seçin.',
  'Site health is unavailable for this project.': 'Bu proje için site sağlığı kullanılamıyor.',
  'Health score calculated for this crawl.': 'Bu tarama için sağlık puanı hesaplandı.',
  'Only owners and admins can calculate a health score.': 'Sağlık puanını yalnızca sahipler ve yöneticiler hesaplayabilir.',
  'This crawl is no longer available for scoring. Refresh the page.': 'Bu tarama artık puanlanamıyor. Sayfayı yenileyin.',
  'The crawl evidence is unavailable or changed, so no score was stored.': 'Tarama kanıtı kullanılamıyor veya değişti, bu yüzden puan saklanmadı.',
  'The health score could not be calculated. Try again.': 'Sağlık puanı hesaplanamadı. Yeniden deneyin.',
  'No description is available for this issue type yet.': 'Bu sorun türü için henüz açıklama yok.',
  'not scored': 'puanlanmadı',
  'Complete for the crawl scope': 'Tarama kapsamı için eksiksiz',
  'Coverage unknown': 'Kapsam bilinmiyor',
  'not run': 'çalışmadı',
  'Date unknown': 'Tarih bilinmiyor',
  'Suppress': 'Bastır',
  'A suppressed issue stays listed but is left out of the score. You can revoke it at any time.': 'Bastırılan sorun listede kalır ama puana dahil edilmez. İstediğiniz zaman geri alabilirsiniz.',
  'What to suppress': 'Neyi bastıracaksınız',
  'The whole issue type, on every URL': 'Tüm URL’lerde bu sorun türünün tamamı',
  'Reason (required)': 'Gerekçe (zorunlu)',
  'Say why this is not a real problem for this site, for example an intentional redirect. Up to 500 characters.': 'Bunun bu site için neden gerçek bir sorun olmadığını yazın; örneğin bilinçli bir yönlendirme. En fazla 500 karakter.',
  'Save suppression': 'Bastırmayı kaydet',
  'Cancel': 'Vazgeç',
  'Compare two crawls': 'İki taramayı karşılaştır',
  'New issues appear in the second crawl but not in the first. Fixed issues were evaluated again in the second crawl and are gone; a URL the second crawl did not evaluate is listed apart, never as fixed.': 'Yeni sorunlar ikinci taramada görünür, birincide görünmez. Düzelen sorunlar ikinci taramada yeniden değerlendirildi ve artık yok; ikinci taramanın değerlendirmediği bir URL ayrı listelenir, hiçbir zaman düzelmiş sayılmaz.',
  'First crawl': 'Birinci tarama',
  'Second crawl': 'İkinci tarama',
  'Compare': 'Karşılaştır',
  'Comparing the two crawls.': 'İki tarama karşılaştırılıyor.',
  'persisting': 'devam ediyor',
  'Some issues list only their first affected URLs, so these counts are lower bounds.': 'Bazı sorunlar etkilenen URL’lerinin yalnızca ilk kısmını listeler, bu yüzden bu sayılar alt sınırdır.',
  'suppressed URLs are left out.': 'bastırılmış URL dahil edilmedi.',
  'suppressed URL is left out.': 'bastırılmış URL dahil edilmedi.',
  'new URLs were not evaluated in the first crawl, so they may not be new.': 'yeni URL birinci taramada değerlendirilmemişti; bu yüzden gerçekten yeni olmayabilir.',
  'new URL was not evaluated in the first crawl, so it may not be new.': 'yeni URL birinci taramada değerlendirilmemişti; bu yüzden gerçekten yeni olmayabilir.',
  'New URLs': 'Yeni URL’ler',
  'Fixed URLs': 'Düzelen URL’ler',
  'URLs not re-evaluated': 'Yeniden değerlendirilmeyen URL’ler',
  'Only the first': 'Yalnızca ilk',
  'URLs are listed.': 'URL listelenir.',
  'Suppressed for this project, so not compared.': 'Bu proje için bastırıldı, bu yüzden karşılaştırılmadı.',
  'No issue changed between these crawls': 'Bu taramalar arasında değişen sorun yok',
  'Suppressed issues': 'Bastırılan sorunlar',
  'Each suppression keeps its reason, who made it and when. Revoking one puts the issue back into the score.': 'Her bastırma; gerekçesini, kimin ve ne zaman yaptığını saklar. Geri alınan bastırmanın sorunu yeniden puana dahil edilir.',
  'Suppressions are unavailable right now. The scores above still leave suppressed issues out.': 'Bastırmalar şu anda görüntülenemiyor. Yukarıdaki puanlar bastırılan sorunları yine de dışarıda bırakır.',
  'Active': 'Etkin',
  'Revoked': 'Geri alındı',
  'Whole issue type': 'Tüm sorun türü',
  'One URL': 'Tek URL',
  'Reason': 'Gerekçe',
  'Suppressed by': 'Bastıran:',
  'Revoked by': 'Geri alan:',
  'Revoke': 'Geri al',
  'No issue is suppressed in this project': 'Bu projede bastırılmış sorun yok',
  'Use “Suppress” on an issue that is intentional for this site.': 'Bu site için bilinçli olan bir sorunda “Bastır” düğmesini kullanın.',
  'The 200 most recent suppressions are listed.': 'En son 200 bastırma listelenir.',
  'Loading suppressions.': 'Bastırmalar yükleniyor.',
  'Some numbers could not be refreshed. Refresh the page.': 'Bazı sayılar yenilenemedi. Sayfayı yenileyin.',
  'Give a reason for this suppression.': 'Bu bastırma için bir gerekçe yazın.',
  'This issue type is suppressed and left out of the score.': 'Bu sorun türü bastırıldı ve puana dahil edilmiyor.',
  'This URL is suppressed for this issue and left out of the score.': 'Bu URL bu sorun için bastırıldı ve puana dahil edilmiyor.',
  'This issue is already suppressed. The list of suppressions has been refreshed.': 'Bu sorun zaten bastırılmış. Bastırma listesi yenilendi.',
  'Only owners and admins can suppress issues.': 'Sorunları yalnızca sahipler ve yöneticiler bastırabilir.',
  'The suppression was not saved. Choose this issue or one of its page URLs, give a reason of up to 500 characters, and keep fewer than 500 active suppressions.': 'Bastırma kaydedilmedi. Bu sorunu veya sayfa URL’lerinden birini seçin, en fazla 500 karakterlik bir gerekçe yazın ve etkin bastırma sayısını 500’ün altında tutun.',
  'The suppression could not be saved. Try again.': 'Bastırma kaydedilemedi. Yeniden deneyin.',
  'Suppression revoked. The issue counts in the score again.': 'Bastırma geri alındı. Sorun yeniden puana dahil ediliyor.',
  'This suppression is no longer active. The page has been refreshed.': 'Bu bastırma artık etkin değil. Sayfa yenilendi.',
  'Only owners and admins can revoke a suppression.': 'Bastırmayı yalnızca sahipler ve yöneticiler geri alabilir.',
  'The suppression could not be revoked. Try again.': 'Bastırma geri alınamadı. Yeniden deneyin.',
  'Choose two different scored crawls.': 'Puanlanmış iki farklı tarama seçin.',
  'One of these crawls no longer has a stored score. Refresh the page.': 'Bu taramalardan birinin artık saklanmış bir puanı yok. Sayfayı yenileyin.',
  'These crawls cannot be compared.': 'Bu taramalar karşılaştırılamıyor.',
  'The comparison is unavailable. Try again.': 'Karşılaştırma kullanılamıyor. Yeniden deneyin.',
  'you': 'siz',
  'another member': 'başka bir üye',
  'a former member': 'ayrılmış bir üye',
  'No score change': 'Puan değişmedi',
  'points': 'puan',
  'Not comparable: this check needs a complete crawl and did not run in the first crawl.': 'Karşılaştırılamaz: bu kontrol eksiksiz bir tarama gerektirir ve birinci taramada çalışmadı.',
  'Not comparable: this check needs a complete crawl and did not run in the second crawl.': 'Karşılaştırılamaz: bu kontrol eksiksiz bir tarama gerektirir ve ikinci taramada çalışmadı.',
  'Not comparable: this check needs a complete crawl and did not run in either crawl.': 'Karşılaştırılamaz: bu kontrol eksiksiz bir tarama gerektirir ve iki taramada da çalışmadı.',
  'Segment': 'Bölüm',
  'Whole site': 'Tüm site',
  'Scores, issues and comparisons on this page count only pages whose URL path is this path or continues below it, on every host of this project. Suppressions still apply to the whole project.': 'Bu sayfadaki puanlar, sorunlar ve karşılaştırmalar yalnızca URL yolu bu yol olan veya bunun altında devam eden sayfaları, projenin tüm alan adlarında sayar. Bastırmalar yine tüm proje için geçerlidir.',
  'No page of this segment was evaluated in this crawl, so the segment has no score. This is not a clean result.': 'Bu taramada bu bölümün hiçbir sayfası değerlendirilmedi, bu yüzden bölümün puanı yok. Bu, sorunsuz bir sonuç anlamına gelmez.',
  "Suppressed issues are left out of this score. This segment's score without suppressions:": 'Bastırılan sorunlar bu puana dahil edilmez. Bu bölümün bastırmalar olmadan puanı:',
  'Some issue counts in this segment are lower bounds: each issue stores only its first URLs in alphabetical order, and a URL past that cut-off cannot be placed in a segment.': 'Bu bölümdeki bazı sorun sayıları alt sınırdır: her sorun yalnızca alfabetik sıradaki ilk URL’lerini saklar ve bu sınırın ötesindeki bir URL bir bölüme yerleştirilemez.',
  'Change since the previous crawl unknown: this issue stores only its first URLs.': 'Önceki taramadan bu yana değişiklik bilinmiyor: bu sorun yalnızca ilk URL’lerini saklar.',
  'Each issue stores only its first URLs in alphabetical order; the URLs of this segment among them are listed.': 'Her sorun yalnızca alfabetik sıradaki ilk URL’lerini saklar; bunlar arasından bu bölüme ait URL’ler listelenir.',
  'It applies to the whole project, not only this segment.': 'Bastırma yalnızca bu bölüme değil, tüm projeye uygulanır.',
  'Counts unknown: this issue stores only its first URLs, and its changes fall past that cut-off.': 'Sayılar bilinmiyor: bu sorun yalnızca ilk URL’lerini saklar ve değişiklikleri bu sınırın ötesinde kalıyor.',
  'URL segments': 'URL bölümleri',
  'A segment scores one part of the site, such as /blog, from the same stored crawls. Choose it under “Segment” above.': 'Bir bölüm, sitenin /blog gibi bir kısmını aynı kayıtlı taramalardan puanlar. Yukarıdaki “Bölüm” alanından seçin.',
  'Segments are unavailable right now. The whole-site score above is not affected.': 'Bölümler şu anda görüntülenemiyor. Yukarıdaki tüm site puanı bundan etkilenmez.',
  'Shown above': 'Yukarıda gösteriliyor',
  'Created by': 'Oluşturan:',
  'Delete segment': 'Bölümü sil',
  'No segment is saved in this project': 'Bu projede kayıtlı bölüm yok',
  'Add one below to score a part of the site on its own.': 'Sitenin bir kısmını ayrı puanlamak için aşağıdan bir bölüm ekleyin.',
  'An owner or admin can add segments.': 'Bölümleri bir sahip veya yönetici ekleyebilir.',
  'This project has the most segments allowed. Delete one to add another.': 'Bu proje izin verilen en fazla bölüm sayısına ulaştı. Yenisini eklemek için birini silin.',
  'Add a segment': 'Bölüm ekle',
  'Segment name': 'Bölüm adı',
  'URL path': 'URL yolu',
  'Starts with /. It covers that path and every page below it: /blog covers /blog and /blog/post, never /blogger. No query or #fragment.': '/ ile başlar. Bu yolu ve altındaki her sayfayı kapsar: /blog, /blog ve /blog/yazi sayfalarını kapsar, /blogger sayfasını asla kapsamaz. Sorgu veya #parça içermez.',
  'Save segment': 'Bölümü kaydet',
  'Loading segments.': 'Bölümler yükleniyor.',
  'That segment no longer exists. The whole site is shown.': 'Bu bölüm artık yok. Tüm site gösteriliyor.',
  'Enter a name and a URL path such as /blog.': 'Bir ad ve /blog gibi bir URL yolu girin.',
  'A URL path starts with /, for example /blog.': 'URL yolu / ile başlar; örneğin /blog.',
  'Segment saved. Choose it under “Segment” to score only its pages.': 'Bölüm kaydedildi. Yalnızca sayfalarını puanlamak için “Bölüm” alanından seçin.',
  'A segment with this path already exists. The list of segments has been refreshed.': 'Bu yola sahip bir bölüm zaten var. Bölüm listesi yenilendi.',
  'Only owners and admins can manage segments.': 'Bölümleri yalnızca sahipler ve yöneticiler yönetebilir.',
  'The segment was not saved. Enter a name of up to 80 characters and a URL path such as /blog of up to 200 characters, not / itself; a project keeps at most 20 segments.': 'Bölüm kaydedilmedi. En fazla 80 karakterlik bir ad ve en fazla 200 karakterlik, /blog gibi bir URL yolu girin (yalnızca / olamaz); bir projede en fazla 20 bölüm olabilir.',
  'The segment could not be saved. Try again.': 'Bölüm kaydedilemedi. Yeniden deneyin.',
  'Segment deleted. The whole site is shown.': 'Bölüm silindi. Tüm site gösteriliyor.',
  'Segment deleted. Stored scores are unchanged.': 'Bölüm silindi. Kayıtlı puanlar değişmedi.',
  'This segment no longer exists. The list of segments has been refreshed.': 'Bu bölüm artık yok. Bölüm listesi yenilendi.',
  'The segment could not be deleted. Try again.': 'Bölüm silinemedi. Yeniden deneyin.',
};
