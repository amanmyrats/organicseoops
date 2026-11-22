import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import {
  Cell, CellState, GRID_RUN_METHOD, GridJob, GridPage, STOP_TEXT, compareRuns, estimateTotal, mapRows, readJob, readPage, rankText, localGridTurkish,
} from './local-grid';
import { UsageEstimateLine } from './usage-forecast';

const DEFINITION_URL = 'https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/';
const DONE = ['succeeded', 'partially_succeeded'];
const STATE_TEXT: Record<CellState, string> = { good: 'good', average: 'average', poor: 'poor', failed: 'failed point', not_attempted: 'not attempted' };

/** C18.2: Maps grid run form, rank heatmap, text summary, per-point competitors and a same-grid comparison. */
@Component({
  selector: 'app-project-local-grid',
  imports: [RouterLink, UsageEstimateLine],
  styles: `
    .lg { display: grid; gap: var(--space-8); }
    .lg > *, .lg-head > *, .lg-section > * { margin: 0; }
    .lg-head { display: grid; gap: var(--space-2); }
    .lg-head h1 { max-width: none; font-size: var(--text-3xl); }
    .lg-section { display: grid; gap: var(--space-4); }
    .lg-section h2 { font-size: var(--text-xl); }
    .lg-note { padding: var(--space-3) var(--space-4); border: 1px solid var(--color-info-border); border-radius: var(--radius-md); background: var(--color-info-soft); }
    .lg-meta { color: var(--color-text-muted); font-size: var(--text-sm); }
    .lg-form, .lg-panel { display: grid; gap: var(--space-3); padding: var(--space-5); border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: var(--color-surface); box-shadow: var(--shadow-sm); }
    .lg-form > *, .lg-panel > *, .lg-form .field { margin: 0; }
    .lg-form :is(input:not([type=checkbox]), select, textarea) { width: 100%; max-width: 100%; }
    .lg-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: var(--space-3); }
    .lg-check { display: flex; align-items: flex-start; gap: var(--space-2); }
    .lg-check input { margin-top: 0.25rem; }
    .lg-error { color: var(--color-danger); font-size: var(--text-sm); }
    .lg-runs { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
    .lg-run { display: grid; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); }
    .lg-run > * { margin: 0; }
    .lg-run[aria-current='true'] { border-color: var(--color-accent); box-shadow: 0 0 0 1px var(--color-accent); }
    .lg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .lg-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: var(--space-3); margin: 0; }
    .lg-stats div { padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); }
    .lg-stats dt { color: var(--color-text-muted); font-size: var(--text-sm); }
    .lg-stats dd { margin: 0; font-size: var(--text-xl); font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }
    .lg-mapwrap { overflow-x: auto; padding-bottom: var(--space-2); }
    .lg-map { border-collapse: separate; border-spacing: var(--space-1); margin: 0 auto; border: 0; width: auto; }
    .lg-map caption { padding-bottom: var(--space-2); color: var(--color-text-muted); font-size: var(--text-sm); text-align: start; caption-side: top; }
    .lg-map :is(th, td) { padding: 0; border: 0; text-align: center; }
    .lg-map th { color: var(--color-text-subtle); font-size: var(--text-xs); font-weight: var(--weight-semibold); min-width: 1.25rem; }
    .lg-cell { width: clamp(2.5rem, 11vw, 4rem); height: clamp(2.5rem, 11vw, 4rem); border: 2px solid var(--color-border); border-radius: var(--radius-md);
      font-size: var(--text-md); font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }
    .lg-cell.good, .lg-key .good { background: var(--color-success-soft); border-color: var(--color-success-border); color: var(--color-success); }
    .lg-cell.average, .lg-key .average { background: var(--color-warning-soft); border-color: var(--color-warning-border); color: var(--color-warning); }
    .lg-cell.poor, .lg-key .poor { background: var(--color-danger-soft); border-color: var(--color-danger-border); color: var(--color-danger); }
    .lg-cell.failed, .lg-cell.not_attempted, .lg-key .none { background: var(--color-surface-sunken); border-style: dashed; color: var(--color-text-subtle); }
    .lg-cell.improved { box-shadow: inset 0 -0.3rem 0 var(--color-success); } .lg-cell.worsened { box-shadow: inset 0 -0.3rem 0 var(--color-danger); }
    .lg-key { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
    .lg-key li { display: flex; align-items: center; gap: var(--space-2); }
    .lg-key span { display: inline-block; width: 1.1rem; height: 1.1rem; border: 2px solid var(--color-border); border-radius: var(--radius-sm); }
    .lg-table { overflow-x: auto; } .lg-table table { width: 100%; border-collapse: collapse; }
    .lg-table :is(th, td) { padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--color-border); text-align: start; vertical-align: top; overflow-wrap: anywhere; }
    .lg-table .num { text-align: end; font-variant-numeric: tabular-nums; }
    .lg-details summary { cursor: pointer; font-weight: var(--weight-semibold); }
    .lg-details ul { margin: var(--space-2) 0 0; padding-inline-start: var(--space-5); }
    .lg-method dt { font-weight: var(--weight-semibold); } .lg-method dd { margin: 0 0 var(--space-3); color: var(--color-text-muted); }
    .lg-mono { font-family: var(--font-mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
  `,
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-shell lg" aria-labelledby="lg-title">
      <header class="lg-head">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <h1 id="lg-title" tabindex="-1">{{ t("Map grid rankings") }}</h1>
        <p class="lead">{{ t("See where one business appears in Google Maps results across a grid of nearby points, for one keyword.") }}</p>
      </header>

      <div class="lg-note" role="note">
        <strong>{{ t("Provider positions, not real searcher locations") }}</strong>
        <p>{{ t("Ranks are Google Maps positions reported by DataForSEO for approximate grid points. They are not real searcher locations, search demand or a guarantee of what any person sees. Results change between runs.") }}</p>
      </div>

      @if (message()) { <p class="form-status" role="status">{{ t(message()) }}</p> }
      @if (error()) { <p class="form-status error" role="alert">{{ t(error()) }}</p> }

      @if (loading()) {
        <p role="status" class="is-loading">{{ t("Loading current private project access and Maps grid history.") }}</p>
      } @else if (!page()) {
        <div class="empty-state">
          <p role="status">{{ t("Maps grid history could not be loaded. Refresh current project access.") }}</p>
          <button type="button" class="secondary-button" (click)="load()">{{ t("Retry") }}</button>
        </div>
      }

      @if (page(); as data) {
        <section class="lg-section" aria-labelledby="lg-run-title">
          <h2 id="lg-run-title">{{ t("Run a new grid") }}</h2>
          @if (data.capabilities && data.can_collect && data.can_manage) {
            <form #runForm class="lg-form" novalidate (submit)="submit($event)" (change)="draftRun($event)">
              <div class="field">
                <label for="lg-keyword">{{ t("Keyword") }}</label>
                <input id="lg-keyword" name="keyword" lang="" maxlength="200" required autocomplete="off">
              </div>
              <div class="lg-fields">
                <div class="field">
                  <label for="lg-language">{{ t("Language") }}</label>
                  <select id="lg-language" name="language" required>
                    <option value="">{{ t("Choose a language") }}</option>
                    @for (item of data.capabilities.languages; track item.code) { <option lang="" [value]="item.code">{{ item.label }} · {{ item.code }}</option> }
                  </select>
                </div>
                <div class="field">
                  <label for="lg-size">{{ t("Grid size") }}</label>
                  <select id="lg-size" name="size" (change)="chooseSize($event)">
                    @for (size of data.capabilities.grid_sizes; track size) { <option [value]="size" [selected]="size === gridSize()">{{ size }} × {{ size }} · {{ size * size }} {{ t("requests") }}</option> }
                  </select>
                </div>
                <div class="field">
                  <label for="lg-spacing">{{ t("Spacing between points, km") }}</label>
                  <input id="lg-spacing" name="spacing" type="number" inputmode="decimal" required value="2" step="0.1"
                    [attr.min]="data.capabilities.spacing_km.min" [attr.max]="data.capabilities.spacing_km.max">
                </div>
              </div>
              <div class="lg-fields">
                <div class="field">
                  <label for="lg-lat">{{ t("Centre latitude") }}</label>
                  <input id="lg-lat" name="latitude" type="number" inputmode="decimal" required step="any" min="-80" max="80">
                </div>
                <div class="field">
                  <label for="lg-lng">{{ t("Centre longitude") }}</label>
                  <input id="lg-lng" name="longitude" type="number" inputmode="decimal" required step="any" min="-180" max="180">
                </div>
              </div>
              <div class="lg-fields">
                <div class="field">
                  <label for="lg-places">{{ t("Business place IDs (optional, one per line)") }}</label>
                  <textarea id="lg-places" name="places" rows="3" lang="" spellcheck="false" aria-describedby="lg-target-help"></textarea>
                </div>
                <div class="field">
                  <label for="lg-domain">{{ t("Business website hostname (optional)") }}</label>
                  <input id="lg-domain" name="domain" lang="" spellcheck="false" autocomplete="off" aria-describedby="lg-target-help">
                </div>
              </div>
              <p id="lg-target-help" class="field-help">{{ t("Enter at least one place ID or a hostname so the business can be found in the results.") }}</p>
              <div class="field">
                <label for="lg-cost">{{ t("Reserved cost limit, USD") }}</label>
                <input id="lg-cost" name="cost" type="number" inputmode="decimal" step="0.000001" min="0" required [value]="estimate()" aria-describedby="lg-cost-help">
              </div>
              <p id="lg-cost-help" class="lg-meta">
                {{ t("Estimated cost for this grid") }}: USD {{ estimate() }} ({{ gridSize() * gridSize() }} {{ t("requests") }} × USD {{ data.capabilities.price_per_request_usd }} {{ t("per request") }}).
                {{ t("The per-request price is entered by the operator and is pending confirmation. Reported charges can differ, and this is not a provider-enforced spending cap. Price review ends") }} {{ data.capabilities.reviewed_until }}.
              </p>
              <label class="lg-check"><input name="acknowledge" type="checkbox" required> <span>{{ t("I authorize sending this keyword and these coordinates to DataForSEO and accept the estimated paid cost. Actual charges can differ.") }}</span></label>
              @if (formError()) { <p class="lg-error" role="alert">{{ t(formError()) }}</p> }
              <p class="lg-meta">{{ t("A run is one paid request per point and never repeats on its own. A run cannot start while another paid provider job is unfinished.") }}</p>
              <div id="lg-usage-check">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="collect_local_grid" [jobInput]="runEstimateInput()" />
              </div>
              <div class="lg-actions"><button type="submit" aria-describedby="lg-usage-check" [disabled]="busy() || loading()">{{ busy() ? t("Starting…") : t("Run the grid") }}</button></div>
            </form>
          } @else if (!data.capabilities) {
            <div class="empty-state"><p>{{ t("Paid grid runs are not available yet. An operator must enable Maps grid runs and enter a reviewed price in the protected staff interface.") }}</p></div>
          } @else {
            <div class="empty-state"><p>{{ t("Running a grid needs current manager access and an active organization allowance. Earlier results stay visible to every reader.") }}</p></div>
          }
        </section>

        <section class="lg-section" aria-labelledby="lg-history-title">
          <h2 id="lg-history-title">{{ t("Earlier runs") }}</h2>
          @if (!data.jobs.length) {
            <div class="empty-state"><strong>{{ t("No grid runs yet.") }}</strong><p>{{ t("Run the first grid above to see a map of ranks here.") }}</p></div>
          }
          <ul class="lg-runs" [attr.aria-label]="t('Earlier runs')">
            @for (job of data.jobs; track job.id) {
              <li class="lg-run" [attr.aria-current]="selected()?.id === job.id ? 'true' : null">
                <p><strong lang="">{{ job.selection.keyword }}</strong> · <span class="status-pill">{{ t(job.status) }}</span></p>
                <p class="lg-meta">{{ job.selection.grid.size }} × {{ job.selection.grid.size }} · {{ job.selection.grid.spacing_km }} km · {{ job.created_at }} ·
                  {{ job.points_attempted }}/{{ job.selection.grid.size * job.selection.grid.size }} {{ t("points collected") }} · {{ t("reported cost USD") }} {{ job.reported_cost_usd ?? t("unknown") }}</p>
                @if (job.error_category) { <p class="lg-meta" [attr.lang]="uiLanguage()">{{ stopText(job.error_category) }}</p> }
                <div class="lg-actions">
                  @if (job.source_current) {
                    <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-label]="t('View map') + ': ' + job.selection.keyword + ' #' + job.id" (click)="open(job.id)">{{ t("View map") }}</button>
                  } @else { <span class="lg-meta">{{ t("The configuration changed since this run, so its map is withheld.") }}</span> }
                  @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
                    <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-label]="t('Cancel run') + ' #' + job.id" (click)="cancel(job.id)">{{ t("Cancel run") }}</button>
                    @if (job.cancel_requested) { <span class="lg-meta" role="status">{{ t("Cancellation requested. A request already sent can still be charged.") }}</span> }
                  }
                </div>
              </li>
            }
          </ul>
          <div class="lg-actions">
            @if (data.next_before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older runs") }}</button> }
            <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh") }}</button>
          </div>
        </section>

        @if (selected(); as job) {
          <section class="lg-section" aria-labelledby="lg-map-title">
            <h2 id="lg-map-title" tabindex="-1">{{ t("Rank map") }} · <span lang="">{{ job.selection.keyword }}</span> #{{ job.id }}</h2>
            @if (job.evidence; as evidence) {
              <p class="lg-meta">{{ t("North is at the top. Each cell is one grid point; the number is the business’s Maps position there.") }}</p>
              <div class="lg-mapwrap">
                <table class="lg-map">
                  <caption>{{ t("Rank at each grid point") }}</caption>
                  <thead><tr><td></td>@for (column of columns(evidence.grid.size); track column) { <th scope="col"><span class="visually-hidden">{{ t("Column") }} </span>{{ column }}</th> }</tr></thead>
                  <tbody>
                    @for (row of rows(); track $index; let r = $index) {
                      <tr><th scope="row"><span class="visually-hidden">{{ t("Row") }} </span>{{ r + 1 }}</th>
                        @for (cell of row; track cell.point.index) {
                          <td class="lg-cell" [class]="cell.state" [attr.title]="cellLabel(cell)"><span aria-hidden="true">{{ cell.text }}</span><span class="visually-hidden">{{ cellLabel(cell) }}</span></td>
                        }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
              <ul class="lg-key" [attr.aria-label]="t('Rank at each grid point')">
                <li><span class="good"></span>{{ t("Good, rank 1 to 3") }}</li>
                <li><span class="average"></span>{{ t("Average, rank 4 to 10") }}</li>
                <li><span class="poor"></span>{{ t("Poor, rank 11 or beyond, or not listed") }}</li>
                <li><span class="none"></span>{{ t("Not collected") }}</li>
              </ul>

              <h3>{{ t("Text summary") }}</h3>
              <dl class="lg-stats">
                <div><dt>{{ t("Average rank") }}</dt><dd>{{ evidence.scoring.average_rank ?? '–' }}</dd></div>
                <div><dt>{{ t("Points listed") }}</dt><dd>{{ evidence.scoring.listed_points }} {{ t("of") }} {{ evidence.scoring.points_scored }}</dd></div>
                <div><dt>{{ t("Good points") }}</dt><dd>{{ evidence.scoring.buckets.good }}</dd></div>
                <div><dt>{{ t("Average points") }}</dt><dd>{{ evidence.scoring.buckets.average }}</dd></div>
                <div><dt>{{ t("Poor points") }}</dt><dd>{{ evidence.scoring.buckets.poor }}</dd></div>
                <div><dt>{{ t("Points failed or not collected") }}</dt><dd>{{ evidence.scoring.points_failed + evidence.points_not_attempted }}</dd></div>
              </dl>
              <p class="lg-meta">{{ t("Keyword searched") }}: <span lang="">{{ evidence.keyword }}</span> · {{ evidence.language_code }} · {{ t("Collected") }} {{ evidence.collected_at }} ·
                {{ t("Provider-reported cost USD") }} {{ evidence.reported_cost_usd ?? t("unknown") }}.
                @if (evidence.stop_reason) { <span [attr.lang]="uiLanguage()">{{ stopText(evidence.stop_reason) }}</span> }</p>

              <h3>{{ t("Top competing places") }}</h3>
              <div class="lg-table" role="region" tabindex="0" [attr.aria-label]="t('Competing places seen at the most grid points')">
                <table>
                  <caption class="visually-hidden">{{ t("Competing places seen at the most grid points") }}</caption>
                  <thead><tr><th scope="col">{{ t("Place") }}</th><th scope="col" class="num">{{ t("Seen at points") }}</th><th scope="col" class="num">{{ t("Average position there") }}</th></tr></thead>
                  <tbody>
                    @for (place of evidence.scoring.competitors; track $index) {
                      <tr><th scope="row" lang="">{{ place.title ?? place.domain ?? place.place_id }}</th><td class="num">{{ place.points }}</td><td class="num">{{ place.average_rank }}</td></tr>
                    } @empty { <tr><td colspan="3">{{ t("No competing places were returned.") }}</td></tr> }
                  </tbody>
                </table>
              </div>

              <details class="lg-details">
                <summary>{{ t("Show the three best-ranked other places at every point") }}</summary>
                @for (cell of cells(); track cell.point.index) {
                  @if (cell.score; as score) {
                    <h4>{{ t("Point") }} {{ cell.point.index + 1 }} ({{ t("Row") }} {{ cell.point.row + 1 }}, {{ t("Column") }} {{ cell.point.col + 1 }}) · {{ t("rank") }} {{ cell.text }}</h4>
                    <ul>
                      @for (place of score.competitors; track $index) { <li lang="">#{{ place.rank }} {{ place.title ?? place.domain ?? place.place_id }}</li> }
                      @empty { <li>{{ t("No other places returned for this point.") }}</li> }
                    </ul>
                  }
                }
              </details>

              <section class="lg-panel" aria-labelledby="lg-compare-title">
                <h3 id="lg-compare-title">{{ t("Compare with an earlier run") }}</h3>
                <p class="lg-meta">{{ t("Only completed runs with the same centre, size and spacing can be compared.") }}</p>
                <div class="field">
                  <label for="lg-baseline">{{ t("Choose a run to compare") }}</label>
                  <select id="lg-baseline" [disabled]="busy()" (change)="compareWith($event)">
                    <option value="">{{ t("Choose a run to compare") }}</option>
                    @for (item of baselines(); track item.id) { <option lang="" [value]="item.id" [selected]="baseline()?.id === item.id">#{{ item.id }} · {{ item.selection.keyword }} · {{ item.created_at }}</option> }
                  </select>
                </div>
                @if (baseline() && !comparison()) { <p class="lg-meta" role="status">{{ t("These two runs used different grids, so they cannot be compared point by point.") }}</p> }
                @if (comparison(); as diff) {
                  <p class="lg-meta">{{ t("Rank 1 is best, so a lower number is an improvement. Provider results change between runs, so a difference is not proof that your work caused it.") }}</p>
                  <dl class="lg-stats">
                    <div><dt>{{ t("Earlier") }} · {{ t("Average rank") }}</dt><dd>{{ diff.averageBefore ?? '–' }}</dd></div>
                    <div><dt>{{ t("Later") }} · {{ t("Average rank") }}</dt><dd>{{ diff.averageAfter ?? '–' }}</dd></div>
                    <div><dt>{{ t("Change in average rank") }}</dt><dd>{{ diff.averageDelta === null ? '–' : (diff.averageDelta > 0 ? '+' : '') + diff.averageDelta }}</dd></div>
                    <div><dt>{{ t("Improved points") }}</dt><dd>{{ diff.improved }}</dd></div>
                    <div><dt>{{ t("Worsened points") }}</dt><dd>{{ diff.worsened }}</dd></div>
                    <div><dt>{{ t("Unchanged points") }}</dt><dd>{{ diff.unchanged }}</dd></div>
                    <div><dt>{{ t("Points not comparable") }}</dt><dd>{{ diff.incomparable }}</dd></div>
                  </dl>
                  <div class="lg-table" role="region" tabindex="0" [attr.aria-label]="t('Change at each grid point')">
                    <table>
                      <caption class="visually-hidden">{{ t("Change at each grid point") }}</caption>
                      <thead><tr><th scope="col">{{ t("Point") }}</th><th scope="col" class="num">{{ t("Earlier") }}</th><th scope="col" class="num">{{ t("Later") }}</th><th scope="col">{{ t("Change at each grid point") }}</th></tr></thead>
                      <tbody>
                        @for (change of diff.changes; track change.index) {
                          <tr><th scope="row">{{ change.index + 1 }} ({{ change.row + 1 }}, {{ change.col + 1 }})</th>
                            <td class="num">{{ change.before === null ? '–' : rankText(change.before) }}</td><td class="num">{{ change.after === null ? '–' : rankText(change.after) }}</td>
                            <td>{{ change.delta === null ? t('not comparable') : change.delta < 0 ? t('improved') + ' (' + change.delta + ')' : change.delta > 0 ? t('worsened') + ' (+' + change.delta + ')' : t('no change') }}</td></tr>
                        }
                      </tbody>
                    </table>
                  </div>
                }
              </section>
            } @else {
              <div class="empty-state"><p>{{ t("No map is available for this run.") }}</p></div>
            }
          </section>
        }

        <section class="lg-section" aria-labelledby="lg-method-title">
          <h2 id="lg-method-title">{{ t("How these numbers are made") }}</h2>
          <dl class="lg-method">
            @for (item of methodology(); track item[0]) { <dt>{{ t(item[0]) }}</dt><dd>{{ t(item[1]) }}</dd> }
          </dl>
          <p class="lg-meta">{{ t("Method local-grid-rank-v1. Provider definitions:") }} <a class="lg-mono" [href]="definitionUrl" rel="noopener noreferrer" target="_blank">{{ definitionUrl }}</a></p>
        </section>
      }
    </section>`,
})
export class ProjectLocalGrid implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(localGridTurkish, text) : text; }
  stopText(category: string) { return STOP_TEXT[category] ? this.t(STOP_TEXT[category]) : category; }
  readonly definitionUrl = DEFINITION_URL;
  readonly rankText = rankText;
  @ViewChild('runForm') form?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  readonly page = signal<GridPage | null>(null); readonly selected = signal<GridJob | null>(null); readonly baseline = signal<GridJob | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal(''); readonly formError = signal('');
  readonly gridSize = signal(3);
  /** C22.1g: the exact `collect_local_grid` input the usage check sends (the launch's `run`); `null` while the launch would refuse. */
  readonly runEstimateInput = signal<Record<string, unknown> | null>(null);
  readonly estimate = computed(() => {
    const price = this.page()?.capabilities?.price_per_request_usd;
    return (price ? estimateTotal(this.gridSize(), price) : null) ?? '0';
  });
  readonly cells = computed<Cell[]>(() => { const evidence = this.selected()?.evidence; return evidence ? mapRows(evidence).flat() : []; });
  readonly rows = computed<Cell[][]>(() => { const evidence = this.selected()?.evidence; return evidence ? mapRows(evidence) : []; });
  readonly methodology = computed<[string, string][]>(() => Object.entries(this.page()?.methodology ?? {}));
  readonly baselines = computed(() => {
    const current = this.selected(), jobs = this.page()?.jobs ?? [];
    if (!current?.evidence) return [];
    const grid = current.selection.grid;
    return jobs.filter((job) => job.id < current.id && DONE.includes(job.status) && job.source_current && job.selection.grid.size === grid.size
      && job.selection.grid.spacing_km === grid.spacing_km && job.selection.grid.center_latitude === grid.center_latitude
      && job.selection.grid.center_longitude === grid.center_longitude);
  });
  readonly comparison = computed(() => {
    const later = this.selected()?.evidence, earlier = this.baseline()?.evidence;
    return later && earlier ? compareRuns(earlier, later) : null;
  });
  columns(size: number) { return Array.from({ length: size }, (_, index) => index + 1); }
  cellLabel(cell: Cell) {
    const base = `${this.t('Point')} ${cell.point.index + 1}, ${this.t('Row')} ${cell.point.row + 1}, ${this.t('Column')} ${cell.point.col + 1}`;
    if (!cell.score) return `${base}: ${this.t(STATE_TEXT[cell.state])}`;
    return `${base}: ${this.t('rank')} ${cell.text}${cell.score.rank > 20 ? ` (${this.t('beyond the first 20 or not listed')})` : ''}, ${this.t(STATE_TEXT[cell.state])}`;
  }

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Map grid rankings')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId')); void this.load();
    });
    this.destroy.onDestroy(() => this.clear());
  }
  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }
  private clear() {
    ++this.generation; this.form?.nativeElement.reset(); this.runEstimateInput.set(null); this.page.set(null); this.selected.set(null); this.baseline.set(null);
    this.loading.set(false); this.busy.set(false); this.error.set(''); this.message.set(''); this.formError.set('');
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh access to continue.'); }
  }
  chooseSize(event: Event) { const size = Number((event.target as HTMLSelectElement).value); if ([3, 5, 7].includes(size)) this.gridSize.set(size); }

  async load(before: number | null = null) {
    this.clear(); this.before = before;
    if (document.hidden || this.destroy.destroyed || !(this.organizationId > 0) || !(this.projectId > 0)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.localGrid(this.organizationId, this.projectId, 0, undefined, before === null ? {} : { before: String(before) });
      if (!this.current(generation)) return;
      if (response.status !== 200) throw new Error();
      const data = readPage(response.body, this.projectId);
      if (data.jobs.some((job) => job.evidence !== null)) throw new Error();
      this.page.set(data);
      const sizes = data.capabilities?.grid_sizes ?? [];
      if (sizes.length && !sizes.includes(this.gridSize())) this.gridSize.set(sizes[0]);
    } catch { if (this.current(generation)) this.error.set('Maps grid history could not be loaded. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }

  private async fetchJob(jobId: number, generation: number): Promise<GridJob> {
    const response = await this.api.localGrid(this.organizationId, this.projectId, jobId);
    if (!this.current(generation)) throw new Error('stale');
    if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== GRID_RUN_METHOD) throw new Error();
    const job = readJob(response.body['job'], this.projectId);
    if (job.id !== jobId) throw new Error();
    return job;
  }
  async open(jobId: number) {
    if (this.busy() || document.hidden || !this.page()) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.baseline.set(null); this.error.set(''); this.message.set('');
    try {
      const job = await this.fetchJob(jobId, generation);
      this.selected.set(job);
      setTimeout(() => (document.getElementById('lg-map-title') as HTMLElement | null)?.focus(), 0);
    } catch { if (this.current(generation)) this.error.set('The run could not be loaded. Refresh current access.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async compareWith(event: Event) {
    const jobId = Number((event.target as HTMLSelectElement).value);
    this.baseline.set(null);
    if (!jobId || this.busy() || document.hidden || !this.selected()) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try { this.baseline.set(await this.fetchJob(jobId, generation)); }
    catch { if (this.current(generation)) this.error.set('The comparison could not be loaded.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }

  async cancel(jobId: number) {
    if (this.busy() || document.hidden || !this.page()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.localGrid(this.organizationId, this.projectId, jobId, { command: 'cancel' });
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== GRID_RUN_METHOD) throw new Error();
      this.busy.set(false);
      await this.load(this.before);
    } catch { if (this.current(generation)) this.error.set('The run could not be cancelled. Refresh its status.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }

  /** Reads and checks the form; returns the run body or a text key for the first problem. */
  private readRun(form: FormData, capability: NonNullable<GridPage['capabilities']>): { run: Record<string, unknown> } | { problem: string } {
    const keyword = String(form.get('keyword') ?? '');
    if (!keyword || keyword.length > 200 || keyword !== keyword.trim() || /[:%+]/.test(keyword) || [...keyword].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
      return { problem: 'Enter a keyword of up to 200 characters without : % or +.' };
    }
    const language = String(form.get('language') ?? '');
    const latitude = String(form.get('latitude') ?? '').trim(), longitude = String(form.get('longitude') ?? '').trim();
    const decimal = /^-?\d{1,3}(\.\d{1,7})?$/;
    if (!decimal.test(latitude) || !decimal.test(longitude) || Math.abs(Number(latitude)) > 80 || Math.abs(Number(longitude)) > 180) {
      return { problem: 'Enter a latitude between -80 and 80 and a longitude between -180 and 180.' };
    }
    const spacing = String(form.get('spacing') ?? '').trim();
    if (!/^\d{1,2}(\.\d)?$/.test(spacing) || Number(spacing) < Number(capability.spacing_km.min) || Number(spacing) > Number(capability.spacing_km.max)) {
      return { problem: 'Choose a spacing within the allowed range.' };
    }
    const placeIds = [...new Set(String(form.get('places') ?? '').split('\n').map((id) => id.trim()).filter(Boolean))];
    const domain: string | null = String(form.get('domain') ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '') || null;
    if (domain !== null && (domain.length > 253 || !/^[a-z0-9.-]+$/.test(domain))) return { problem: 'Enter a hostname such as example.com, without https:// or a path.' };
    if (placeIds.length > 5 || placeIds.some((id) => id.length > 255) || (!placeIds.length && domain === null)) {
      return { problem: 'Enter at least one place ID or a hostname so the business can be found in the results.' };
    }
    const cost = String(form.get('cost') ?? '').trim();
    const minimum = estimateTotal(this.gridSize(), capability.price_per_request_usd);
    if (!/^\d{1,6}(\.\d{1,6})?$/.test(cost) || minimum === null || Number(cost) < Number(minimum)) return { problem: 'Enter a cost limit that covers at least the estimated cost.' };
    if (form.get('acknowledge') !== 'on') return { problem: 'I authorize sending this keyword and these coordinates to DataForSEO and accept the estimated paid cost. Actual charges can differ.' };
    return { run: { keyword, language_code: language, max_cost_usd: cost, acknowledge_paid_disclosure: true,
      grid: { center_latitude: latitude, center_longitude: longitude, size: this.gridSize(), spacing_km: spacing }, target: { place_ids: placeIds, domain } } };
  }

  /** The run the submit sends, or the text key of the first problem; `null` while the page cannot collect. */
  private runRequest(element: HTMLFormElement): { run: Record<string, unknown> } | { problem: string } | null {
    const page = this.page(), capability = page?.capabilities;
    if (!page?.can_collect || !page.can_manage || !capability) return null;
    const form = new FormData(element);
    if (!capability.languages.some((item) => item.code === form.get('language'))) return { problem: 'Choose a language' };
    return this.readRun(form, capability);
  }
  /** Form-level `change`: the usage check follows the run once the launch would accept it (after the next render, so a
   *  new grid size has rewritten the cost field); it never sets the form error the submit shows. */
  draftRun(event: Event) {
    const element = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (!this.current(generation)) return;
      const read = element.isConnected ? this.runRequest(element) : null;
      this.runEstimateInput.set(read && 'run' in read ? read.run : null);
    });
  }
  async submit(event: Event) {
    event.preventDefault();
    const capability = this.page()?.capabilities;
    if (this.busy() || !capability || document.hidden) return;
    const read = this.runRequest(event.target as HTMLFormElement);
    if (!read) return;
    if ('problem' in read) { this.formError.set(read.problem); return; }
    this.formError.set('');
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      // The same unchanged form keeps its request key, so an unconfirmed paid decision can be repeated without a second charge.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(read.run)));
      if (!this.current(generation)) return;
      const fingerprint = `${this.organizationId}:${this.projectId}:` + Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
      const key = this.api.localGridPendingRequests.get(fingerprint) ?? crypto.randomUUID();
      this.api.localGridPendingRequests.set(fingerprint, key);
      const response = await this.api.localGrid(this.organizationId, this.projectId, 0, { command: 'run', run: read.run, revision: capability.revision, request_key: key });
      if (response.body['project_id'] !== this.projectId || response.body['method'] !== GRID_RUN_METHOD || response.status !== 202) throw new Error();
      const job = readJob(response.body['job'], this.projectId);
      if (job.request_key !== key) throw new Error();
      this.api.localGridPendingRequests.delete(fingerprint);
      if (!this.current(generation)) return;
      this.busy.set(false);
      await this.load();
      if (this.current(generation + 1)) this.message.set('Grid run recorded. It can take a few minutes; refresh to see progress. Nothing is repeated automatically.');
    } catch { if (this.current(generation)) this.error.set('The run was not confirmed. Look the history up before submitting again: sending the same unchanged form keeps its request key, so it cannot be charged twice.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}
