import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, inject, Input, OnChanges, signal, SimpleChanges } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { readSourceScope, SOURCE_SCOPE_TURKISH, scopedEmptyText, sourceScopeNotes } from './source-scope';

type Dimension = 'query' | 'page';
type Bucket = { bucket: string; keys: number; clicks: number; impressions: number };
type Fruit = { key: string; clicks: number; impressions: number; ctr: string; position: string; days_in_top_rows: number; exact: boolean };
type Baseline = { bucket: string; eligible_keys: number; median_ctr: string | null; reason: string | null };
type Outlier = { key: string; bucket: string; clicks: number; impressions: number; ctr: string; position: string; baseline_ctr: string;
  ctr_vs_baseline: string; clicks_below_baseline: string; days_in_top_rows: number; exact: boolean };
type Side = { clicks: number; impressions: number; position: string | null; days_in_top_rows: number };
type Decayed = { key: string; previous: Side; current: Side; exact: boolean; clicks_lost: number; clicks_change_pct: string };
type Decay = { available: boolean; reason: string | null; previous: { start: string; end: string; days_with_report: number };
  rows: Decayed[]; total: number; truncated: boolean; left_total: number };
export type SearchOpportunities = { dimension: Dimension; window_days: 7 | 28; available: boolean; reason: string | null;
  first_day: string | null; last_day: string | null; days_with_report: number; keys_in_top_rows: number | null;
  position_buckets: Bucket[]; low_hanging_fruit: Fruit[]; low_hanging_fruit_total: number; truncated: boolean;
  ctr_baselines: Baseline[]; ctr_outliers: Outlier[]; ctr_outliers_total: number; ctr_outliers_truncated: boolean;
  content_decay: Decay | null; scope?: unknown };

type Draft = { kind: string; key: string; days: 7 | 28; requestKey: string };

const METHOD = 'gsc-opportunities-v1';
const KINDS = ['low_hanging_fruit', 'ctr_outlier', 'content_decay'];

/**
 * C09.2a: read-only opportunity candidates from the stored daily top rows (`gsc-opportunities-v1`): position buckets,
 * low-hanging fruit, CTR below the project's own median, and clicks that fell while a key stayed listed. Counts are keys
 * in the stored top rows, never all keywords; every row is a candidate for human review, not proven business value.
 */
@Component({
  selector: 'app-search-performance-opportunities',
  imports: [NgTemplateOutlet, RouterLink],
  template: `
    <section class="spo" [attr.lang]="uiLanguage()" [attr.aria-labelledby]="'spo-title-' + connectionId">
      <div class="spo-head">
        <h3 [id]="'spo-title-' + connectionId">{{ t("Opportunities in the stored top rows") }}</h3>
        <span class="spo-toggle" role="group" [attr.aria-label]="t('Opportunities by')">
          @for (option of dimensions; track option) {
            <button type="button" class="secondary-button" [attr.aria-pressed]="dimension() === option" [disabled]="loading()"
              (click)="setDimension(option)">{{ t(option === 'query' ? 'Queries' : 'Pages') }}</button>
          }
        </span>
      </div>
      <p class="spo-note">{{ t("Candidates from Google's stored daily top rows, for a person to review. They are not proven business value, and a key outside the top rows is unknown.") }}</p>
      @for (note of scopeNotes(); track note) { <p class="spo-note spo-scope-note">{{ note }}</p> }
      @if (days === 90) {
        <p class="spo-note">{{ t("Opportunities are available for the 7 and 28 day ranges.") }}</p>
      } @else if (error()) {
        <p role="alert" class="alert alert-warning">{{ t("Opportunities are unavailable right now. Try again later.") }}</p>
      } @else if (data(); as report) {
        @if (!report.available) {
          <div class="empty-state">
            <strong>{{ t("No opportunities for this range") }}</strong>
            <p>{{ t(reasonText(report.reason)) }}</p>
            @if (report.reason === 'incomplete_window_coverage') {
              <p>{{ t("Days with a stored report:") }} {{ count(report.days_with_report) }}/{{ report.window_days }}.</p>
            }
          </div>
        } @else {
          <p class="spo-note">{{ count(report.keys_in_top_rows) }} {{ t("keys in the stored top rows,") }} {{ range(report.first_day, report.last_day) }}.
            {{ t("Positions are Search Console averages over the window, not current rankings.") }}</p>

          <section class="spo-block" [attr.aria-label]="t('Position buckets')" [class.is-refreshing]="loading()">
            <h4>{{ t("Position buckets") }}</h4>
            <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Position buckets')">
              <table>
                <thead><tr><th scope="col">{{ t("Position") }}</th><th scope="col">{{ t("Keys") }}</th><th scope="col">{{ t("Clicks") }}</th>
                  <th scope="col">{{ t("Impressions") }}</th></tr></thead>
                <tbody>
                  @for (row of report.position_buckets; track row.bucket) {
                    <tr><th scope="row">{{ bucketLabel(row.bucket) }}</th><td>{{ count(row.keys) }}</td><td>{{ count(row.clicks) }}</td>
                      <td>{{ count(row.impressions) }}</td></tr>
                  }
                </tbody>
              </table>
            </div>
          </section>

          <section class="spo-block" [attr.aria-label]="t('Low-hanging fruit')" [class.is-refreshing]="loading()">
            <h4>{{ t("Low-hanging fruit") }}</h4>
            <p class="spo-note">{{ t("Average position 4 to 20 with at least 100 impressions in the window, most impressions first.") }}</p>
            @if (report.low_hanging_fruit.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Low-hanging fruit')">
                <table>
                  <thead><tr><th scope="col">{{ keyHeading() }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Impressions") }}</th>
                    <th scope="col">{{ t("CTR") }}</th><th scope="col">{{ t("Position") }}</th>
                    @if (offer()) { <th scope="col"><span class="visually-hidden">{{ t("Action") }}</span></th> }</tr></thead>
                  <tbody>
                    @for (row of report.low_hanging_fruit; track row.key) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.key }}</span>
                          @if (!row.exact) { <span class="spo-partial">{{ t("Not in the top rows every day: lower bounds") }}</span> }</th>
                        <td>{{ count(row.clicks) }}</td><td>{{ count(row.impressions) }}</td><td>{{ percent(row.ctr) }}</td><td>{{ decimal(row.position) }}</td>
                        @if (offer()) { <td><ng-container *ngTemplateOutlet="actionButton; context: { kind: 'low_hanging_fruit', key: row.key }" /></td> }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p>{{ t(scopedEmpty() || "No keys in the stored top rows match this rule.") }}</p> }
            @if (report.truncated) { <p class="spo-note">{{ t("Showing") }} {{ count(report.low_hanging_fruit.length) }} {{ t("of") }} {{ count(report.low_hanging_fruit_total) }} {{ t("keys.") }}</p> }
          </section>

          <section class="spo-block" [attr.aria-label]="t('CTR below the project median')" [class.is-refreshing]="loading()">
            <h4>{{ t("CTR below the project median") }}</h4>
            <p class="spo-note">{{ t("Click-through rate below half of this project's own median for the same position bucket (stored top rows). Title and meta candidates, never a comparison with industry CTR.") }}</p>
            <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Median CTR per position bucket')">
              <table>
                <thead><tr><th scope="col">{{ t("Position") }}</th><th scope="col">{{ t("Keys compared") }}</th><th scope="col">{{ t("Median CTR") }}</th></tr></thead>
                <tbody>
                  @for (row of report.ctr_baselines; track row.bucket) {
                    <tr><th scope="row">{{ bucketLabel(row.bucket) }}</th><td>{{ count(row.eligible_keys) }}</td>
                      <td>{{ row.reason ? t(baselineReason(row.reason)) : percent(row.median_ctr) }}</td></tr>
                  }
                </tbody>
              </table>
            </div>
            @if (report.ctr_outliers.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('CTR outliers')">
                <table>
                  <thead><tr><th scope="col">{{ keyHeading() }}</th><th scope="col">{{ t("CTR") }}</th><th scope="col">{{ t("Median CTR") }}</th>
                    <th scope="col">{{ t("Clicks below median") }}</th><th scope="col">{{ t("Impressions") }}</th><th scope="col">{{ t("Position") }}</th>
                    @if (offer()) { <th scope="col"><span class="visually-hidden">{{ t("Action") }}</span></th> }</tr></thead>
                  <tbody>
                    @for (row of report.ctr_outliers; track row.key) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.key }}</span>
                          @if (!row.exact) { <span class="spo-partial">{{ t("Not in the top rows every day: lower bounds") }}</span> }</th>
                        <td>{{ percent(row.ctr) }}</td><td>{{ percent(row.baseline_ctr) }}</td><td>{{ decimal(row.clicks_below_baseline) }}</td>
                        <td>{{ count(row.impressions) }}</td><td>{{ decimal(row.position) }}</td>
                        @if (offer()) { <td><ng-container *ngTemplateOutlet="actionButton; context: { kind: 'ctr_outlier', key: row.key }" /></td> }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p>{{ t("No key in a bucket with a median is below half of it.") }}</p> }
            @if (report.ctr_outliers_truncated) { <p class="spo-note">{{ t("Showing") }} {{ count(report.ctr_outliers.length) }} {{ t("of") }} {{ count(report.ctr_outliers_total) }} {{ t("keys.") }}</p> }
          </section>

          <section class="spo-block" [attr.aria-label]="t('Falling clicks')" [class.is-refreshing]="loading()">
            <h4>{{ t("Falling clicks") }}</h4>
            @if (report.content_decay; as decay) {
              @if (!decay.available) {
                <p>{{ t(decayReason(decay.reason)) }}</p>
                <p class="spo-note">{{ t("Days with a stored report:") }} {{ count(decay.previous.days_with_report) }}/{{ report.window_days }} ({{ range(decay.previous.start, decay.previous.end) }}).</p>
              } @else {
                <p class="spo-note">{{ t("Clicks fell by at least 20% (from at least 20 clicks) against the equal earlier period while the key stayed in the stored top rows. An observed change, not its cause.") }}</p>
                @if (decay.rows.length) {
                  <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Falling clicks')">
                    <table>
                      <thead><tr><th scope="col">{{ keyHeading() }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Change") }}</th>
                        <th scope="col">{{ t("Impressions") }}</th><th scope="col">{{ t("Position") }}</th>
                        @if (offer()) { <th scope="col"><span class="visually-hidden">{{ t("Action") }}</span></th> }</tr></thead>
                      <tbody>
                        @for (row of decay.rows; track row.key) {
                          <tr>
                            <th scope="row"><span lang="">{{ row.key }}</span>
                              @if (!row.exact) { <span class="spo-partial">{{ t("Not in the top rows every day: lower bounds") }}</span> }</th>
                            <td>{{ count(row.previous.clicks) }} → {{ count(row.current.clicks) }}</td>
                            <td>{{ signed(row.clicks_change_pct) }}% ({{ count(row.clicks_lost) }} {{ t("fewer clicks") }})</td>
                            <td>{{ count(row.previous.impressions) }} → {{ count(row.current.impressions) }}</td>
                            <td>{{ decimal(row.previous.position) }} → {{ decimal(row.current.position) }}</td>
                            @if (offer()) { <td><ng-container *ngTemplateOutlet="actionButton; context: { kind: 'content_decay', key: row.key }" /></td> }
                          </tr>
                        }
                      </tbody>
                    </table>
                  </div>
                } @else { <p>{{ t("No key in the stored top rows fell that far.") }}</p> }
                @if (decay.truncated) { <p class="spo-note">{{ t("Showing") }} {{ count(decay.rows.length) }} {{ t("of") }} {{ count(decay.total) }} {{ t("keys.") }}</p> }
                @if (decay.left_total) {
                  <p class="spo-note">{{ count(decay.left_total) }} {{ t("keys left the stored top rows. They are not counted as decayed.") }}</p>
                }
              }
            }
          </section>

          @if (draft(); as pick) {
            <form class="spo-draft" #draftForm (submit)="create($event)" [attr.aria-labelledby]="'spo-draft-title-' + connectionId">
              <h4 [id]="'spo-draft-title-' + connectionId" tabindex="-1">{{ t("Create a title and meta review Action") }}</h4>
              <p class="spo-note">{{ t("A person reviews this page's title and meta description. This records a review candidate from the stored top rows, not a proven cause, and changes nothing on the website. You are the assignee.") }}</p>
              <p class="spo-draft-page"><span class="spo-note">{{ t(kindLabel(pick.kind)) }}</span> <span lang="">{{ pick.key }}</span></p>
              <label>{{ t("Priority") }}
                <select name="priority"><option value="low">{{ t("Low") }}</option><option value="medium" selected>{{ t("Medium") }}</option>
                  <option value="high">{{ t("High") }}</option></select></label>
              <label>{{ t("Estimated effort") }}
                <select name="effort"><option value="unknown" selected>{{ t("Unknown") }}</option><option value="small">{{ t("Small") }}</option>
                  <option value="medium">{{ t("Medium") }}</option><option value="large">{{ t("Large") }}</option></select></label>
              <label>{{ t("Business relevance") }}
                <select name="relevance"><option value="unknown" selected>{{ t("Unknown") }}</option><option value="low">{{ t("Low") }}</option>
                  <option value="medium">{{ t("Medium") }}</option><option value="high">{{ t("High") }}</option></select></label>
              <label>{{ t("Reason") }}
                <textarea name="reason" required maxlength="240" rows="2" [value]="t(defaultReason)"></textarea></label>
              <label>{{ t("Acceptance criteria") }}
                <textarea name="criteria" required maxlength="500" rows="2" [value]="t(defaultCriteria)"></textarea></label>
              <div class="spo-draft-buttons">
                <button type="submit" [disabled]="creating()">{{ t(creating() ? "Creating…" : "Create Action") }}</button>
                <button type="button" class="secondary-button" [disabled]="creating()" (click)="cancelDraft()">{{ t("Cancel") }}</button>
              </div>
            </form>
          }
          @if (createError(); as problem) { <p role="alert" class="alert alert-warning">{{ t(problem) }}</p> }
          @if (created()) {
            <p role="status" class="spo-note">{{ t("Action proposed for human review. No website change was made.") }}
              <a [routerLink]="['/app/actions', organizationId, projectId]">{{ t("Open the Actions page") }}</a></p>
          }

          <details class="spo-method">
            <summary>{{ t("How these are calculated") }}</summary>
            <ul>
              <li>{{ t("Clicks and impressions are summed over the window; CTR is clicks ÷ impressions and position is weighted by impressions.") }}</li>
              <li>{{ t("A median needs at least 5 keys in the same position bucket with 100 or more impressions; otherwise no outliers are listed for that bucket.") }}</li>
              <li>{{ t("Rows marked as lower bounds were in the top rows on fewer days than the window.") }}</li>
            </ul>
          </details>
          <p class="spo-note">{{ t("Owners and admins can review same-query candidates from a paired report under Query and page pairs. They are for human review, not a proven conflict.") }}</p>
        }
      } @else if (loading()) {
        <p role="status" class="is-loading">{{ t("Loading opportunities.") }}</p>
      }
      <ng-template #actionButton let-kind="kind" let-key="key">
        <button type="button" class="secondary-button spo-action" [disabled]="creating()"
          [attr.aria-label]="t('Create title and meta Action for') + ' ' + key" (click)="startDraft(kind, key)">{{ t("Title/meta Action") }}</button>
      </ng-template>
    </section>
  `,
  styles: `
    .spo-draft { display: grid; gap: var(--space-3); max-width: 40rem; padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .spo-draft h4 { margin: 0; }
    .spo-draft label { display: grid; gap: var(--space-1); font-weight: var(--weight-medium); }
    .spo-draft-page { display: grid; gap: var(--space-1); margin: 0; overflow-wrap: anywhere; }
    .spo-draft-buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .spo-action { min-height: 2.25rem; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-sm); white-space: nowrap; }
    .spo { display: grid; gap: var(--space-3); margin: 0; padding: 0; border: 0; }
    .spo-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .spo-head h3, .spo-block h4 { margin: 0; }
    .spo-block { display: grid; gap: var(--space-2); align-content: start; margin: 0; padding: 0; border: 0; }
    .spo-toggle { display: inline-flex; flex-wrap: wrap; gap: var(--space-1); }
    .spo-toggle button { min-height: 2.25rem; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-sm); }
    .spo-toggle button[aria-pressed="true"] { border-color: var(--color-accent); color: var(--color-accent); background: var(--color-accent-soft); }
    .spo-note, .spo-partial { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .spo-partial { display: block; font-size: var(--text-xs); font-weight: normal; }
    .spo-method { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .is-refreshing { opacity: 0.6; transition: opacity var(--duration) var(--ease); }
    table { width: 100%; font-variant-numeric: tabular-nums; }
    th[scope="row"] { min-width: 8rem; max-width: 22rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td { white-space: nowrap; }
  `,
})
export class SearchPerformanceOpportunities implements OnChanges {
  @Input() organizationId = 0; @Input() projectId = 0; @Input() connectionId = 0;
  @Input() days: 7 | 28 | 90 = 28;
  @Input() language: 'en' | 'tr' = 'en';
  readonly dimensions: readonly Dimension[] = ['query', 'page'];
  readonly dimension = signal<Dimension>('query');
  readonly data = signal<SearchOpportunities | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly canCreate = signal(false);
  readonly draft = signal<Draft | null>(null);
  readonly creating = signal(false);
  readonly createError = signal('');
  readonly created = signal(false);
  readonly defaultReason = 'Title and meta review candidate from stored Search Console top rows. Not a proven cause.';
  readonly defaultCriteria = 'A person reviewed the page title and meta description against the queries it shows for and recorded the decision.';
  private request = 0;
  private createToken = 0;
  private roleKey = '';
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor(private readonly api: AccountApi) {}

  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(opportunitiesTurkish, text) : text; }

  ngOnChanges(changes: SimpleChanges) {
    if (Object.keys(changes).some((key) => key !== 'language')) {
      this.resetDraft();
      if (this.roleKey !== `${this.organizationId}:${this.projectId}`) this.canCreate.set(false);
      void this.load();
    }
  }

  setDimension(dimension: Dimension) {
    if (dimension === this.dimension()) return;
    this.resetDraft();
    this.dimension.set(dimension); void this.load();
  }

  /** The create-Action button is offered on page rows to owners and admins only; the server enforces the same rule. */
  offer() { return this.dimension() === 'page' && this.canCreate(); }

  kindLabel(kind: string) {
    return kind === 'ctr_outlier' ? 'CTR below the project median:' : kind === 'content_decay' ? 'Falling clicks:' : 'Low-hanging fruit:';
  }

  startDraft(kind: string, key: string) {
    const days = this.data()?.window_days;
    if (this.creating() || !this.offer() || !KINDS.includes(kind) || (days !== 7 && days !== 28)) return;
    this.createToken++;
    this.createError.set(''); this.created.set(false);
    this.draft.set({ kind, key, days, requestKey: crypto.randomUUID() });
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>('.spo-draft h4')?.focus(), 0);
  }

  cancelDraft() {
    if (this.creating()) return;
    this.draft.set(null); this.createError.set('');
  }

  private resetDraft() {
    this.createToken++;
    this.draft.set(null); this.creating.set(false); this.createError.set(''); this.created.set(false);
  }

  private async loadRole() {
    const key = `${this.organizationId}:${this.projectId}`;
    if (this.roleKey === key) return;
    this.roleKey = key; this.canCreate.set(false);
    try {
      const response = await this.api.projectOnboarding(this.organizationId, this.projectId);
      if (key !== this.roleKey) return;
      const info = (response.body as Record<string, unknown> | undefined)?.['project'] as Record<string, unknown> | undefined;
      this.canCreate.set(response.status === 200 && !!info && info['id'] === this.projectId
        && info['organization_id'] === this.organizationId && (info['role'] === 'owner' || info['role'] === 'admin'));
    } catch {
      if (key === this.roleKey) { this.canCreate.set(false); this.roleKey = ''; }
    }
  }

  /**
   * C09.2c: one explicit human action. Records the stored page row as a finding (the server recomputes every number),
   * saves a human review of it (an existing review stands), then proposes a `refresh` Action assigned to the person acting.
   * Every step is idempotent, so a retry never duplicates the finding, the review or the Action.
   */
  async create(event: Event) {
    event.preventDefault();
    const pick = this.draft();
    if (!pick || this.creating() || !this.offer()) return;
    const form = event.target as HTMLFormElement;
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const text = (name: string) => String(values.get(name) ?? '').trim();
    const [organizationId, projectId, connectionId, token] = [this.organizationId, this.projectId, this.connectionId, ++this.createToken];
    const current = () => token === this.createToken;
    this.creating.set(true); this.createError.set(''); this.created.set(false);
    let recorded = false;
    try {
      const saved = await this.api.recordGscOpportunityFinding(organizationId, projectId, connectionId, pick.kind, pick.key, pick.days);
      if (!current()) return;
      const findingId = saved.body?.['finding_id'];
      if (saved.status !== 201 || saved.body['project_id'] !== projectId || saved.body['connection_id'] !== connectionId
          || !Number.isSafeInteger(findingId) || Number(findingId) < 1) {
        this.createError.set(saved.status === 409 ? 'Choose a current opportunity row from a fully synced window. Reload the opportunities and try again.'
          : saved.status === 403 ? 'You cannot create Actions for this project.'
          : saved.status === 429 ? 'Requests are temporarily limited. Try again later.' : 'The Action could not be created. Try again later.');
        return;
      }
      recorded = true;
      const listed = await this.api.projectFindings(organizationId, projectId);
      if (!current()) return;
      const rows = listed.body?.['findings'];
      const finding = listed.status === 200 && listed.body['project_id'] === projectId && Array.isArray(rows)
        ? (rows as Record<string, unknown>[]).find((row) => row['id'] === findingId) : undefined;
      const review = finding?.['review'] as Record<string, unknown> | null | undefined;
      if (!finding || finding['source_current'] !== true || finding['subject'] !== pick.key
          || !Number.isSafeInteger(finding['source_api_page_id']) || (review !== null && typeof review !== 'object')) throw new Error();
      let reviewId = review ? review['id'] : null;
      if (!review) {
        const reviewed = await this.api.reviewFinding(organizationId, projectId, Number(findingId), 0, text('priority'),
          text('effort'), text('relevance'), text('reason'));
        if (!current()) return;
        const row = reviewed.body?.['review'] as Record<string, unknown> | undefined;
        if (reviewed.status !== 201 || reviewed.body['finding_id'] !== findingId || !row) throw new Error();
        reviewId = row['id'];
      }
      if (!Number.isSafeInteger(reviewId)) throw new Error();
      const actions = await this.api.projectActions(organizationId, projectId);
      if (!current()) return;
      const userId = actions.body?.['current_user_id'];
      if (actions.status !== 200 || actions.body['project_id'] !== projectId || !Number.isSafeInteger(userId)) throw new Error();
      const result = await this.api.saveAction(organizationId, projectId, { request_key: pick.requestKey, source_type: 'opportunity',
        source_id: reviewId, state: 'proposed', action_kind: 'refresh', destination_page: '', assignee_id: userId,
        acceptance_criteria: text('criteria'), reason: text('reason'), implemented_at: null, change_summary: '',
        verification_note: '', outcome_note: '' });
      if (!current()) return;
      const action = result.body?.['action'] as Record<string, unknown> | undefined;
      if (![200, 201].includes(result.status) || result.body['project_id'] !== projectId || !action || action['state'] !== 'proposed') throw new Error();
      this.draft.set(null); this.created.set(true);
    } catch {
      if (current()) this.createError.set(recorded
        ? 'The review candidate was recorded, but the Action was not confirmed. Try again; nothing is duplicated.'
        : 'The Action could not be created. Try again later.');
    } finally {
      if (current()) this.creating.set(false);
    }
  }

  async load() {
    const request = ++this.request, days = this.days, dimension = this.dimension();
    this.error.set(false);
    if (days !== 7 && days !== 28) { this.data.set(null); this.loading.set(false); return; }
    if (dimension === 'page') void this.loadRole();
    this.loading.set(true);
    try {
      const response = await this.api.searchPerformanceOpportunities(this.organizationId, this.projectId, this.connectionId, dimension, days);
      if (request !== this.request) return;
      const body = response.status === 200 ? readSearchOpportunities(response.body, this.projectId, this.connectionId, dimension, days) : null;
      if (!body) throw new Error();
      this.data.set(body);
    } catch {
      if (request === this.request) { this.data.set(null); this.error.set(true); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  /** The server's `scope` block for the shown dimension (empty in the default scope). */
  scopeNotes() {
    return sourceScopeNotes(readSourceScope(this.data()?.scope), (text) => this.t(text), (value) => this.count(value));
  }

  scopedEmpty() { return this.dimension() === 'page' ? scopedEmptyText(readSourceScope(this.data()?.scope)) : null; }

  keyHeading() { return this.t(this.dimension() === 'query' ? 'Query' : 'Page'); }

  bucketLabel(bucket: string) { return bucket === 'unknown' ? this.t('No usable position') : bucket; }

  reasonText(reason: string | null) {
    switch (reason) {
      case 'no_api_reports': return 'No daily query or page reports from the Google API sync are stored yet. CSV imports are not used here.';
      case 'incomplete_window_coverage': return 'The range needs a stored daily report for every day. Turn on daily query and page syncs or run a backfill.';
      case 'query_rows_need_url_prefix_property': return 'Google returns query rows only for URL-prefix properties. Use pages instead, or connect a URL-prefix property.';
      default: return 'This range has no opportunities to show yet.';
    }
  }

  baselineReason(reason: string) {
    return reason === 'too_few_peers' ? 'Too few keys to compare' : reason === 'baseline_zero' ? 'Median is zero' : 'Not available';
  }

  decayReason(reason: string | null) {
    return reason === 'incomplete_previous_window_coverage'
      ? 'The equal earlier period needs a stored daily report for every day, so falling clicks cannot be shown. This is not the same as no decay.'
      : 'Falling clicks cannot be shown yet. This is not the same as no decay.';
  }

  range(start: string | null, end: string | null) {
    if (!start || !end) return '—';
    return start === end ? this.date(start) : `${this.date(start)} – ${this.date(end)}`;
  }

  count(value: number | null | undefined) {
    return value === null || value === undefined ? '—' : new Intl.NumberFormat(this.locale()).format(value);
  }

  percent(value: string | null | undefined) {
    const number = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(number) ? new Intl.NumberFormat(this.locale(), { style: 'percent', maximumFractionDigits: 2 }).format(number) : '—';
  }

  decimal(value: string | null | undefined) {
    const number = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(number) ? new Intl.NumberFormat(this.locale(), { maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(number) : '—';
  }

  signed(value: string) {
    const number = Number(value);
    return Number.isFinite(number)
      ? new Intl.NumberFormat(this.locale(), { maximumFractionDigits: 1, minimumFractionDigits: 1, signDisplay: 'exceptZero' }).format(number) : '—';
  }

  date(value: string) {
    const [year, month, day] = value.split('-').map(Number);
    return new Intl.DateTimeFormat(this.locale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(year, month - 1, day)));
  }

  private locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }
}

const isInt = (value: unknown): value is number => Number.isSafeInteger(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isDay = (value: unknown): value is string => isText(value) && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isNullableText = (value: unknown) => value === null || isText(value);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

function isBucket(value: unknown): value is Bucket {
  const row = value as Bucket;
  return isObject(row) && isText(row.bucket) && isInt(row.keys) && isInt(row.clicks) && isInt(row.impressions);
}

function isFruit(value: unknown): value is Fruit {
  const row = value as Fruit;
  return isObject(row) && isText(row.key) && isInt(row.clicks) && isInt(row.impressions) && isText(row.ctr) && isText(row.position)
    && isInt(row.days_in_top_rows) && typeof row.exact === 'boolean';
}

function isBaseline(value: unknown): value is Baseline {
  const row = value as Baseline;
  return isObject(row) && isText(row.bucket) && isInt(row.eligible_keys) && isNullableText(row.median_ctr) && isNullableText(row.reason);
}

function isOutlier(value: unknown): value is Outlier {
  const row = value as Outlier;
  return isFruit(value) && isObject(row) && isText(row.bucket) && isText(row.baseline_ctr) && isText(row.ctr_vs_baseline)
    && isText(row.clicks_below_baseline);
}

function isSide(value: unknown): value is Side {
  const side = value as Side;
  return isObject(side) && isInt(side.clicks) && isInt(side.impressions) && isInt(side.days_in_top_rows)
    && (side.position === null || isText(side.position));
}

function isDecayed(value: unknown): value is Decayed {
  const row = value as Decayed;
  return isObject(row) && isText(row.key) && isSide(row.previous) && isSide(row.current) && typeof row.exact === 'boolean'
    && isInt(row.clicks_lost) && isText(row.clicks_change_pct);
}

function isDecay(value: unknown): value is Decay | null {
  if (value === null) return true;
  const decay = value as Decay, previous = decay?.previous;
  return isObject(decay) && typeof decay.available === 'boolean' && isNullableText(decay.reason) && isObject(previous)
    && isDay(previous.start) && isDay(previous.end) && isInt(previous.days_with_report) && Array.isArray(decay.rows)
    && decay.rows.length <= 50 && decay.rows.every(isDecayed) && isInt(decay.total) && typeof decay.truncated === 'boolean'
    && isInt(decay.left_total);
}

/** The whole answer is rejected unless it is this project's, this connection's, method's, dimension's and window's. */
export function readSearchOpportunities(body: Record<string, unknown>, projectId: number, connectionId: number, dimension: Dimension,
  days: 7 | 28): SearchOpportunities | null {
  const buckets = body['position_buckets'], fruit = body['low_hanging_fruit'], baselines = body['ctr_baselines'], outliers = body['ctr_outliers'];
  const valid = body['project_id'] === projectId && body['connection_id'] === connectionId && body['method'] === METHOD
    && body['dimension'] === dimension && body['window_days'] === days && typeof body['available'] === 'boolean'
    && isNullableText(body['reason']) && (body['first_day'] === null || isDay(body['first_day']))
    && (body['last_day'] === null || isDay(body['last_day'])) && isInt(body['days_with_report'])
    && (body['keys_in_top_rows'] === null || isInt(body['keys_in_top_rows']))
    && Array.isArray(buckets) && buckets.length <= 10 && buckets.every(isBucket)
    && Array.isArray(fruit) && fruit.length <= 50 && fruit.every(isFruit) && isInt(body['low_hanging_fruit_total'])
    && typeof body['truncated'] === 'boolean' && Array.isArray(baselines) && baselines.length <= 10 && baselines.every(isBaseline)
    && Array.isArray(outliers) && outliers.length <= 50 && outliers.every(isOutlier) && isInt(body['ctr_outliers_total'])
    && typeof body['ctr_outliers_truncated'] === 'boolean' && isDecay(body['content_decay']);
  return valid ? body as unknown as SearchOpportunities : null;
}

const opportunitiesTurkish: Readonly<Record<string, string>> = {
  ...SOURCE_SCOPE_TURKISH,
  'Opportunities in the stored top rows': 'Kayıtlı üst satırlardaki fırsatlar', 'Opportunities by': 'Fırsat ölçütü',
  'Queries': 'Sorgular', 'Pages': 'Sayfalar', 'Query': 'Sorgu', 'Page': 'Sayfa',
  "Candidates from Google's stored daily top rows, for a person to review. They are not proven business value, and a key outside the top rows is unknown.":
    "Google'ın kayıtlı günlük üst satırlarından, bir kişinin inceleyeceği adaylar. Kanıtlanmış iş değeri değildir; üst satırların dışındaki bir anahtar bilinmez.",
  'Opportunities are available for the 7 and 28 day ranges.': 'Fırsatlar 7 ve 28 günlük aralıklar için kullanılabilir.',
  'Opportunities are unavailable right now. Try again later.': 'Fırsatlar şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
  'No opportunities for this range': 'Bu aralık için fırsat yok',
  'No daily query or page reports from the Google API sync are stored yet. CSV imports are not used here.':
    'Google API eşitlemesinden henüz kayıtlı günlük sorgu veya sayfa raporu yok. CSV içe aktarmaları burada kullanılmaz.',
  'The range needs a stored daily report for every day. Turn on daily query and page syncs or run a backfill.':
    'Aralığın her günü için kayıtlı bir günlük rapor gerekir. Günlük sorgu ve sayfa eşitlemelerini açın veya geçmiş verileri doldurun.',
  'Google returns query rows only for URL-prefix properties. Use pages instead, or connect a URL-prefix property.':
    "Google sorgu satırlarını yalnızca URL öneki mülkleri için döndürür. Bunun yerine sayfaları kullanın veya bir URL öneki mülkü bağlayın.",
  'This range has no opportunities to show yet.': 'Bu aralıkta gösterilecek fırsat henüz yok.',
  'Days with a stored report:': 'Kayıtlı raporu olan günler:',
  'keys in the stored top rows,': 'anahtar kayıtlı üst satırlarda,',
  'Positions are Search Console averages over the window, not current rankings.':
    'Konumlar, aralık boyunca Search Console ortalamalarıdır; güncel sıralama değildir.',
  'Position buckets': 'Konum aralıkları', 'No usable position': 'Kullanılabilir konum yok', 'Position': 'Konum', 'Keys': 'Anahtarlar',
  'Clicks': 'Tıklamalar', 'Impressions': 'Gösterimler', 'CTR': 'TO',
  'Low-hanging fruit': 'Kolay kazanımlar',
  'Average position 4 to 20 with at least 100 impressions in the window, most impressions first.':
    'Aralıkta ortalama konumu 4 ile 20 arasında olan ve en az 100 gösterimi bulunan anahtarlar, en çok gösterim önce.',
  'Not in the top rows every day: lower bounds': 'Her gün üst satırlarda değil: alt sınırlar',
  'No keys in the stored top rows match this rule.': 'Kayıtlı üst satırlarda bu kurala uyan anahtar yok.',
  'Showing': 'Gösterilen:', 'of': '/', 'keys.': 'anahtar.',
  'CTR below the project median': 'Proje ortancasının altındaki TO',
  "Click-through rate below half of this project's own median for the same position bucket (stored top rows). Title and meta candidates, never a comparison with industry CTR.":
    'Aynı konum aralığında (kayıtlı üst satırlar) bu projenin kendi ortancasının yarısından düşük tıklama oranı. Başlık ve meta adayları; sektör TO değeriyle karşılaştırma değildir.',
  'Median CTR per position bucket': 'Konum aralığına göre ortanca TO', 'Keys compared': 'Karşılaştırılan anahtarlar',
  'Median CTR': 'Ortanca TO', 'Too few keys to compare': 'Karşılaştırmak için çok az anahtar', 'Median is zero': 'Ortanca sıfır',
  'Not available': 'Kullanılamıyor', 'CTR outliers': 'TO sapmaları', 'Clicks below median': 'Ortancanın altındaki tıklamalar',
  'No key in a bucket with a median is below half of it.': 'Ortancası olan aralıklarda ortancanın yarısından düşük anahtar yok.',
  'Falling clicks': 'Düşen tıklamalar',
  'The equal earlier period needs a stored daily report for every day, so falling clicks cannot be shown. This is not the same as no decay.':
    'Eşit uzunluktaki önceki dönemin her günü için kayıtlı rapor gerekir; bu yüzden düşen tıklamalar gösterilemiyor. Bu, düşüş olmadığı anlamına gelmez.',
  'Falling clicks cannot be shown yet. This is not the same as no decay.':
    'Düşen tıklamalar henüz gösterilemiyor. Bu, düşüş olmadığı anlamına gelmez.',
  'Clicks fell by at least 20% (from at least 20 clicks) against the equal earlier period while the key stayed in the stored top rows. An observed change, not its cause.':
    'Anahtar kayıtlı üst satırlarda kalırken tıklamalar, eşit uzunluktaki önceki döneme göre en az %20 düştü (en az 20 tıklamadan). Gözlenen bir değişimdir, nedeni değil.',
  'Change': 'Değişim', 'fewer clicks': 'daha az tıklama',
  'No key in the stored top rows fell that far.': 'Kayıtlı üst satırlarda bu kadar düşen anahtar yok.',
  'keys left the stored top rows. They are not counted as decayed.': 'anahtar kayıtlı üst satırlardan çıktı. Düşüş olarak sayılmaz.',
  'How these are calculated': 'Nasıl hesaplanır',
  'Clicks and impressions are summed over the window; CTR is clicks ÷ impressions and position is weighted by impressions.':
    'Tıklamalar ve gösterimler aralık boyunca toplanır; TO tıklamalar ÷ gösterimlerdir ve konum gösterimlerle ağırlıklandırılır.',
  'A median needs at least 5 keys in the same position bucket with 100 or more impressions; otherwise no outliers are listed for that bucket.':
    'Bir ortanca için aynı konum aralığında 100 veya daha fazla gösterimi olan en az 5 anahtar gerekir; aksi halde o aralık için sapma listelenmez.',
  'Rows marked as lower bounds were in the top rows on fewer days than the window.':
    'Alt sınır olarak işaretlenen satırlar, aralıktaki günlerden daha azında üst satırlardaydı.',
  'Owners and admins can review same-query candidates from a paired report under Query and page pairs. They are for human review, not a proven conflict.':
    'Sahipler ve yöneticiler, aynı sorgu adaylarını Sorgu ve sayfa çiftleri altındaki eşleştirilmiş rapordan inceleyebilir. İnsan incelemesi içindir; kanıtlanmış bir çakışma değildir.',
  'Loading opportunities.': 'Fırsatlar yükleniyor.',
  'Action': 'Eylem', 'Title/meta Action': 'Başlık/meta eylemi', 'Create title and meta Action for': 'Şunun için başlık ve meta eylemi oluştur:',
  'Create a title and meta review Action': 'Başlık ve meta inceleme eylemi oluştur',
  "A person reviews this page's title and meta description. This records a review candidate from the stored top rows, not a proven cause, and changes nothing on the website. You are the assignee.":
    'Bir kişi bu sayfanın başlığını ve meta açıklamasını inceler. Bu, kayıtlı üst satırlardan bir inceleme adayı kaydeder; kanıtlanmış bir neden değildir ve web sitesinde hiçbir şeyi değiştirmez. Atanan kişi sizsiniz.',
  'Low-hanging fruit:': 'Kolay kazanımlar:', 'CTR below the project median:': 'Proje ortancasının altındaki TO:', 'Falling clicks:': 'Düşen tıklamalar:',
  'Priority': 'Öncelik', 'Low': 'Düşük', 'Medium': 'Orta', 'High': 'Yüksek', 'Estimated effort': 'Tahmini efor', 'Unknown': 'Bilinmiyor',
  'Small': 'Küçük', 'Large': 'Büyük', 'Business relevance': 'İş önemi', 'Reason': 'Gerekçe', 'Acceptance criteria': 'Kabul ölçütleri',
  'Title and meta review candidate from stored Search Console top rows. Not a proven cause.':
    'Kayıtlı Search Console üst satırlarından başlık ve meta inceleme adayı. Kanıtlanmış bir neden değildir.',
  'A person reviewed the page title and meta description against the queries it shows for and recorded the decision.':
    'Bir kişi sayfa başlığını ve meta açıklamasını sayfanın göründüğü sorgularla karşılaştırarak inceledi ve kararı kaydetti.',
  'Creating…': 'Oluşturuluyor…', 'Create Action': 'Eylem oluştur', 'Cancel': 'Vazgeç',
  'Choose a current opportunity row from a fully synced window. Reload the opportunities and try again.':
    'Tam eşitlenmiş bir aralıktan güncel bir fırsat satırı seçin. Fırsatları yeniden yükleyip tekrar deneyin.',
  'You cannot create Actions for this project.': 'Bu proje için eylem oluşturamazsınız.',
  'Requests are temporarily limited. Try again later.': 'İstekler geçici olarak sınırlandı. Daha sonra yeniden deneyin.',
  'The Action could not be created. Try again later.': 'Eylem oluşturulamadı. Daha sonra yeniden deneyin.',
  'The review candidate was recorded, but the Action was not confirmed. Try again; nothing is duplicated.':
    'İnceleme adayı kaydedildi ancak eylem doğrulanamadı. Yeniden deneyin; hiçbir şey tekrarlanmaz.',
  'Action proposed for human review. No website change was made.': 'Eylem insan incelemesi için önerildi. Web sitesinde değişiklik yapılmadı.',
  'Open the Actions page': 'Eylemler sayfasını aç',
};
