import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, EventEmitter, OnInit, Output, computed, input, signal } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { FIELD_LABELS, OPERATOR_LABELS, SEVERITY_LABELS, pick } from './site-health-copy';
import { History, SPARK_HEIGHT, SPARK_WIDTH, historyTable, sparkline } from './site-health-spark';
import { DataSummary } from './data-summary';

type Actor = 'you' | 'another_member' | null;
type Condition = { field: string; operator: string; value: string | number | null };
type CustomChange = { new: number; fixed: number; not_reevaluated: number; persisting: number; exact: boolean };
/** One custom issue evaluated for the crawl on screen (C01.5b detail `custom_issues`); never scored. */
export type CustomRow = { custom_issue_id: number; name: string; severity: string; scored: false;
  state: 'evaluated' | 'no_evaluated_pages' | 'invalid'; conditions: Condition[] | null; affected_urls: number | null;
  urls: string[]; urls_truncated: boolean; history: History; change: CustomChange | null };
/** A saved definition; `conditions` is the stored JSON and may no longer fit the grammar (the row then reads invalid). */
type Definition = { custom_issue_id: number; name: string; severity: string; conditions: unknown; created_by: Actor; created_at: string };
type Grammar = { text_fields: string[]; number_fields: string[]; text_operators: string[]; number_operators: string[];
  valueless_operators: string[]; severities: string[]; max_conditions: number; max_text_length: number; max_number: number;
  max_name_length: number };
type Definitions = { rows: Definition[]; max: number; grammar: Grammar };
type Draft = { field: string; operator: string; value: string };
type Item = { id: number; name: string; severity: string; conditions: Condition[] | null; definition: Definition | null; row: CustomRow | null };

@Component({
  selector: 'app-site-health-custom-issues',
  imports: [DataSummary],
  template: `
    <section aria-labelledby="shc-title">
      <div class="cluster shc-head"><h2 id="shc-title" tabindex="-1">{{ t("Custom issues") }}</h2><span class="badge">{{ t("Not scored") }}</span></div>
      <p class="muted">{{ t("Your own filters over the page facts each crawl stored, shown for the crawl on screen. They never change the score, are not part of the crawl comparison and cannot be suppressed.") }}</p>
      @if (segmentName(); as seg) { <p class="field-help">{{ t("Only pages of the segment shown above are counted:") }} <span lang="">{{ seg }}</span></p> }
      @if (message()) { <p role="status" class="alert alert-success">{{ t(message()) }}</p> }
      @if (listError()) { <p role="alert">{{ t(listError()) }}</p> }
      @if (definitionsError()) {
        <p role="alert">{{ t("Saved custom issues are unavailable right now. The score above is not affected.") }}</p>
      } @else if (!definitions()) {
        <p role="status" class="is-loading">{{ t("Loading custom issues.") }}</p>
      }
      @if (definitions() || items().length) {
        <ul class="record-list shc-list">
          @for (item of items(); track item.id) {
            <li>
              <div class="shc-row-head">
                <span [class]="'status-pill ' + severityClass(item.severity)">{{ severityLabel(item.severity) }}</span>
                <h3 lang="">{{ item.name }}</h3>
                <span class="badge">{{ t("Not scored") }}</span>
              </div>
              @if (item.conditions && item.row?.state !== 'invalid') {
                <p class="shc-label">{{ t("Pages where all of these hold:") }}</p>
                <ul class="shc-conds">
                  @for (condition of item.conditions; track $index) {
                    <li><span class="shc-field">{{ fieldLabel(condition.field) }}</span>{{ ' ' }}<span>{{ operatorLabel(condition.operator) }}</span>@if (condition.value !== null) { {{ ' ' }}<span class="shc-value" lang="">{{ valueText(condition) }}</span> }</li>
                  }
                </ul>
              } @else {
                <p class="muted">{{ t("Unavailable: this saved definition no longer fits the supported filters, so it is not evaluated. Delete it and add it again.") }}</p>
              }
              @if (item.row; as row) {
                @if (row.state === 'evaluated') {
                  <div class="shc-stats">
                    <p class="shc-count"><strong>{{ row.affected_urls }}</strong> {{ t(row.affected_urls === 1 ? "matching URL in this crawl" : "matching URLs in this crawl") }}</p>
                    @if (row.change; as change) {
                      <p class="cluster shc-change">
                        @if (change.new) { <span class="badge is-danger">+{{ change.new }} {{ t("new") }}</span> }
                        @if (change.fixed) { <span class="badge is-success">{{ change.fixed }} {{ t("fixed") }}</span> }
                        @if (change.not_reevaluated) { <span class="badge">{{ change.not_reevaluated }} {{ t("not re-evaluated") }}</span> }
                        @if (!change.new && !change.fixed && !change.not_reevaluated) { <span class="muted">{{ t("No change since the previous crawl") }}</span> }
                      </p>
                    }
                    @if (row.history.length > 1) {
                      <svg class="shc-spark" [attr.viewBox]="'0 0 ' + sparkWidth + ' ' + sparkHeight" aria-hidden="true" focusable="false">
                        @for (segment of spark(row.history).segments; track $index) { <polyline [attr.points]="segment" /> }
                        @for (dot of spark(row.history).dots; track $index) { <circle [attr.cx]="dot.x" [attr.cy]="dot.y" r="2" /> }
                      </svg>
                      <span class="visually-hidden">{{ t("Matching URLs in the last crawls, oldest first:") }} {{ historyText(row.history) }}</span>
                    }
                  </div>
                  @if (row.urls.length) {
                    <details>
                      <summary>{{ t("Matching URLs") }} ({{ row.affected_urls }})</summary>
                      <ul class="shc-urls">@for (url of row.urls; track url) { <li lang="">{{ url }}</li> }</ul>
                      @if (row.urls_truncated) { <p class="field-help">{{ t("Only the first") }} {{ row.urls.length }} {{ t("URLs are listed.") }}</p> }
                    </details>
                  }
                } @else if (row.state === 'no_evaluated_pages') {
                  <p class="muted">{{ t(segmentName() ? "No page of this segment was evaluated in this crawl, so there is no count. This is not a clean result." : "No page was evaluated in this crawl, so there is no count. This is not a clean result.") }}</p>
                }
              } @else {
                <p class="muted">{{ t("Results for the crawl on screen are not loaded.") }}</p>
              }
              @if (item.definition; as definition) {
                <p class="muted">{{ t("Created by") }} {{ actorText(definition.created_by) }} · {{ when(definition.created_at) }}</p>
                @if (canManage()) {
                  <p><button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="remove(definition)"
                    [attr.aria-label]="t('Delete custom issue') + ': ' + definition.name">{{ t("Delete custom issue") }}</button></p>
                }
              }
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No custom issue is saved in this project") }}</strong>
              <span>{{ t(canManage() ? "Add one below to list the pages that match your own conditions." : "An owner or admin can add custom issues.") }}</span></li>
          }
        </ul>
        @if (historySummary(); as summary) {
          <app-data-summary [name]="t('Matching URLs per custom issue in the last crawls')" [columns]="summary.columns"
            [rows]="summary.rows" [note]="t(historyNote)" [language]="language()" />
        }
      }
      @if (canManage()) { @if (definitions(); as defs) {
        @if (defs.rows.length >= defs.max) {
          <p class="field-help">{{ t("This project has the most custom issues allowed. Delete one to add another.") }} ({{ defs.rows.length }} / {{ defs.max }})</p>
        } @else {
          <form class="shc-form" aria-labelledby="shc-form-title" (submit)="$event.preventDefault(); save()">
            <h3 id="shc-form-title">{{ t("Add a custom issue") }}</h3>
            <div class="field">
              <label for="shc-name">{{ t("Name") }}</label>
              <input id="shc-name" type="text" required autocomplete="off" [attr.maxlength]="defs.grammar.max_name_length" [disabled]="busy()"
                [value]="name()" (input)="name.set($any($event.target).value)">
            </div>
            <div class="field">
              <label for="shc-severity">{{ t("Severity label") }}</label>
              <select id="shc-severity" aria-describedby="shc-severity-help" [disabled]="busy()" (change)="severity.set($any($event.target).value)">
                @for (level of defs.grammar.severities; track level) { <option [value]="level" [selected]="level === severity()">{{ severityLabel(level) }}</option> }
              </select>
              <p class="field-help" id="shc-severity-help">{{ t("A label only: custom issues never change the score.") }}</p>
            </div>
            <fieldset class="shc-conditions">
              <legend>{{ t("Conditions: a page is listed when all of them hold") }}</legend>
              @for (draft of drafts(); track $index; let i = $index) {
                <div class="shc-cond" role="group" [attr.aria-label]="t('Condition') + ' ' + (i + 1)">
                  <div class="field">
                    <label [for]="'shc-field-' + i">{{ t("Page fact") }}</label>
                    <select [id]="'shc-field-' + i" [disabled]="busy()" (change)="setField(i, $any($event.target).value)">
                      <optgroup [attr.label]="t('Text')">
                        @for (field of defs.grammar.text_fields; track field) { <option [value]="field" [selected]="field === draft.field">{{ fieldLabel(field) }}</option> }
                      </optgroup>
                      <optgroup [attr.label]="t('Number')">
                        @for (field of defs.grammar.number_fields; track field) { <option [value]="field" [selected]="field === draft.field">{{ fieldLabel(field) }}</option> }
                      </optgroup>
                    </select>
                  </div>
                  <div class="field">
                    <label [for]="'shc-op-' + i">{{ t("Condition") }}</label>
                    <select [id]="'shc-op-' + i" [disabled]="busy()" (change)="setOperator(i, $any($event.target).value)">
                      @for (operator of operators(draft.field); track operator) { <option [value]="operator" [selected]="operator === draft.operator">{{ operatorLabel(operator) }}</option> }
                    </select>
                  </div>
                  @if (!isValueless(draft.operator)) {
                    <div class="field">
                      <label [for]="'shc-value-' + i">{{ t(kind(draft.field) === 'number' ? "Whole number" : "Text") }}</label>
                      <input [id]="'shc-value-' + i" type="text" autocomplete="off" spellcheck="false" lang="" [disabled]="busy()"
                        [attr.inputmode]="kind(draft.field) === 'number' ? 'numeric' : null"
                        [attr.maxlength]="kind(draft.field) === 'number' ? 7 : defs.grammar.max_text_length"
                        [value]="draft.value" (input)="setValue(i, $any($event.target).value)">
                    </div>
                  }
                  @if (drafts().length > 1) {
                    <button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="removeCondition(i)"
                      [attr.aria-label]="t('Remove condition') + ' ' + (i + 1)">{{ t("Remove") }}</button>
                  }
                </div>
              }
              <p class="field-help">{{ t("Text matches ignore upper and lower case. Lengths and counts stop at the crawler's limits: 500 title and 1,000 description characters, 1,000 links and 20 structured data blocks per page.") }}</p>
              <div class="button-row">
                <button type="button" class="secondary-button button-small" [disabled]="busy() || drafts().length >= defs.grammar.max_conditions" (click)="addCondition()">{{ t("Add condition") }}</button>
                <span class="field-help">{{ drafts().length }} / {{ defs.grammar.max_conditions }}</span>
              </div>
            </fieldset>
            @if (formError()) { <p role="alert" class="field-error">{{ t(formError()) }}</p> }
            <div class="button-row">
              <button type="submit" class="button-small" [disabled]="busy() || !name().trim()">{{ t("Save custom issue") }}</button>
              <span class="field-help">{{ defs.rows.length }} / {{ defs.max }}</span>
            </div>
          </form>
        }
      } }
    </section>`,
  styles: `
    .shc-head { margin-bottom: var(--space-3); } .shc-head h2 { margin: 0; }
    .shc-list > li { display: grid; gap: var(--space-2); } .shc-list > li > * { margin: 0; }
    .shc-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .shc-row-head h3 { flex: 1 1 14rem; margin: 0; font-size: var(--text-base); }
    .shc-conds, .shc-urls { display: grid; gap: var(--space-1); margin: 0; padding-left: var(--space-5); }
    .shc-conds > li + li, .shc-urls > li + li { margin-top: 0; }
    .shc-urls { font-family: var(--font-mono); font-size: var(--text-xs); }
    .shc-field { font-weight: var(--weight-semibold); }
    .shc-value { font-family: var(--font-mono); overflow-wrap: anywhere; }
    .shc-stats { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); } .shc-stats > p { margin: 0; }
    .shc-count strong { font-size: var(--text-lg); font-variant-numeric: tabular-nums; }
    .shc-change { gap: var(--space-2); }
    .shc-spark { width: 96px; height: 28px; margin-left: auto; overflow: visible; }
    .shc-spark polyline { fill: none; stroke: var(--color-chart-1); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .shc-spark circle { fill: var(--color-chart-1); }
    .shc-form { display: grid; gap: var(--space-3); margin-top: var(--space-4); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .shc-form > *, .shc-form .field { margin: 0; }
    .shc-form h3 { font-size: var(--text-base); }
    .shc-conditions { display: grid; gap: var(--space-3); min-width: 0; }
    .shc-cond { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2) var(--space-3); padding-bottom: var(--space-3); border-bottom: 1px solid var(--color-border); }
    .shc-cond .field { flex: 1 1 11rem; min-width: 0; } .shc-cond :is(select, input) { width: 100%; max-width: 100%; }
  `,
})
export class SiteHealthCustomIssues implements OnInit {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly canManage = input(false);
  /** The crawl on screen's evaluated custom issues; null while that crawl is loading or unavailable. */
  readonly rows = input<CustomRow[] | null>(null);
  readonly segmentName = input<string | null>(null);
  /** C24.1b2: the column label of each crawl in the rows' histories, oldest first (from the page's score history). */
  readonly crawls = input<string[]>([]);
  /** A custom issue was saved or deleted: the parent reloads the crawl on screen in place. */
  @Output() readonly changed = new EventEmitter<void>();
  readonly sparkWidth = SPARK_WIDTH;
  readonly sparkHeight = SPARK_HEIGHT;
  readonly historyNote = 'One row per custom issue listed above, oldest crawl first. “no evaluated page” means that crawl evaluated no page to match: a gap, not zero. The trend compares the first and the last crawl with evaluated pages.';
  private generation = 0;
  readonly definitions = signal<Definitions | null>(null);
  readonly definitionsError = signal(false);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly listError = signal('');
  readonly formError = signal('');
  readonly name = signal('');
  readonly severity = signal('warning');
  readonly drafts = signal<Draft[]>([]);
  /** Saved definitions joined to the crawl's rows by id; the crawl's rows alone when the definitions are unavailable. */
  readonly items = computed<Item[]>(() => {
    const rows = this.rows() ?? [], defs = this.definitions();
    const byId = new Map(rows.map((row) => [row.custom_issue_id, row]));
    if (defs) return defs.rows.map((definition) => ({ id: definition.custom_issue_id, name: definition.name, severity: definition.severity,
      conditions: isConditions(definition.conditions) ? definition.conditions : null, definition, row: byId.get(definition.custom_issue_id) ?? null }));
    return this.definitionsError() ? rows.map((row) => ({ id: row.custom_issue_id, name: row.name, severity: row.severity,
      conditions: row.conditions, definition: null, row })) : [];
  });
  /** C24.1b2: matching URLs of every listed custom issue that draws a sparkline, one table under the list. */
  readonly historySummary = computed(() => historyTable(this.crawls(),
    this.items().flatMap((item) => item.row?.state === 'evaluated' && item.row.history.length > 1 ? [{ name: item.name, history: item.row.history, lang: '' }] : []),
    { first: this.t('Custom issue'), trend: this.t('Trend'), missing: this.t('no evaluated page'), atLeast: '', noTrend: '' }, this.language()));

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef, private readonly host: ElementRef<HTMLElement>) {}

  t(text: string) { return this.language() === 'tr' ? reviewedText(customIssuesTurkish, text) : text; }

  ngOnInit() { void this.load(); }

  async load() {
    const generation = ++this.generation, project = this.projectId();
    try {
      const result = await this.api.projectSiteHealthCustomIssues(this.organizationId(), project);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readDefinitions(result.body, project) : null;
      this.definitions.set(data); this.definitionsError.set(!data);
      if (data && !this.drafts().length) { this.drafts.set([this.blank(data.grammar)]); this.severity.set(data.grammar.severities.includes('warning') ? 'warning' : data.grammar.severities[0]); }
    } catch {
      if (generation === this.generation) { this.definitions.set(null); this.definitionsError.set(true); }
    }
  }

  kind(field: string): 'text' | 'number' | null {
    const grammar = this.definitions()?.grammar;
    return grammar?.text_fields.includes(field) ? 'text' : grammar?.number_fields.includes(field) ? 'number' : null;
  }
  operators(field: string) {
    const grammar = this.definitions()?.grammar, kind = this.kind(field);
    return !grammar || !kind ? [] : kind === 'text' ? grammar.text_operators : grammar.number_operators;
  }
  isValueless(operator: string) { return this.definitions()?.grammar.valueless_operators.includes(operator) ?? false; }
  private blank(grammar: Grammar): Draft {
    const field = grammar.text_fields[0];
    return { field, operator: grammar.text_operators[0], value: '' };
  }
  private update(index: number, change: (draft: Draft) => Draft) {
    this.drafts.update((rows) => rows.map((row, at) => at === index ? change(row) : row));
    this.formError.set('');
  }
  /** Switching between a text and a number field resets the operator and the value, so a stale pair never reaches the API. */
  setField(index: number, field: string) {
    if (!this.kind(field)) return;
    this.update(index, (draft) => this.kind(draft.field) === this.kind(field) ? { ...draft, field }
      : { field, operator: this.operators(field)[0], value: '' });
  }
  setOperator(index: number, operator: string) {
    this.update(index, (draft) => this.operators(draft.field).includes(operator)
      ? { ...draft, operator, value: this.isValueless(operator) ? '' : draft.value } : draft);
  }
  setValue(index: number, value: string) { this.update(index, (draft) => ({ ...draft, value })); }
  addCondition() {
    const defs = this.definitions();
    if (!defs || this.drafts().length >= defs.grammar.max_conditions) return;
    this.drafts.update((rows) => [...rows, this.blank(defs.grammar)]);
    this.focusLater(`shc-field-${this.drafts().length - 1}`);
  }
  removeCondition(index: number) {
    if (this.drafts().length <= 1) return;
    this.drafts.update((rows) => rows.filter((_, at) => at !== index));
    this.formError.set('');
    this.focusLater(`shc-field-${Math.min(index, this.drafts().length - 1)}`);
  }

  /** The API takes text as typed (1–200 characters, not blank), numbers as JSON integers and `null` for valueless operators. */
  private conditions(grammar: Grammar): Condition[] | string {
    const result: Condition[] = [];
    for (const draft of this.drafts()) {
      const kind = this.kind(draft.field);
      if (!kind || !this.operators(draft.field).includes(draft.operator)) return 'Choose a page fact and a condition for every row.';
      if (this.isValueless(draft.operator)) { result.push({ field: draft.field, operator: draft.operator, value: null }); continue; }
      if (kind === 'text') {
        if (!draft.value.trim()) return 'Enter a value for every condition that needs one.';
        if (draft.value.length > grammar.max_text_length) return 'Keep each text value to 200 characters or fewer.';
        result.push({ field: draft.field, operator: draft.operator, value: draft.value });
      } else {
        const number = draft.value.trim();
        if (!/^\d+$/.test(number) || Number(number) > grammar.max_number) return 'Enter a whole number from 0 to 1,000,000 for each number condition.';
        result.push({ field: draft.field, operator: draft.operator, value: Number(number) });
      }
    }
    return result.length ? result : 'Add at least one condition.';
  }

  async save() {
    const defs = this.definitions();
    if (!this.canManage() || this.busy() || !defs) return;
    const name = this.name().trim();
    if (!name) { this.formError.set('Enter a name for this custom issue.'); return; }
    const conditions = this.conditions(defs.grammar);
    if (typeof conditions === 'string') { this.formError.set(conditions); return; }
    const project = this.projectId();
    this.busy.set(true); this.formError.set(''); this.listError.set(''); this.message.set('');
    try {
      const result = await this.api.createProjectSiteHealthCustomIssue(this.organizationId(), project, name, this.severity(), conditions);
      if (this.destroy.destroyed) return;
      const row = result.body['custom_issue'];
      if (result.status === 201 && result.body['project_id'] === project && isDefinition(row) && row.name === name) {
        this.name.set(''); this.drafts.set([this.blank(defs.grammar)]);
        this.message.set('Custom issue saved. It is listed for every scored crawl and never changes the score.');
        await this.load();
        this.changed.emit();
        this.focusLater('shc-title');
      } else if (result.status === 409) {
        this.formError.set('A custom issue with this name already exists. The list of custom issues has been refreshed.');
        await this.load();
      } else {
        this.formError.set(result.status === 403 ? 'Only owners and admins can manage custom issues.'
          : result.status === 400 ? 'The custom issue was not saved. Enter a name of up to 80 characters and 1 to 10 complete conditions; a project keeps at most 20 custom issues.'
            : 'The custom issue could not be saved. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.formError.set('The custom issue could not be saved. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  async remove(item: Definition) {
    if (!this.canManage() || this.busy()) return;
    const project = this.projectId();
    this.busy.set(true); this.listError.set(''); this.formError.set(''); this.message.set('');
    try {
      const result = await this.api.deleteProjectSiteHealthCustomIssue(this.organizationId(), project, item.custom_issue_id);
      if (this.destroy.destroyed) return;
      const gone = result.status === 200 && result.body['project_id'] === project && result.body['deleted_custom_issue_id'] === item.custom_issue_id;
      if (gone || result.status === 404) {
        await this.load();
        this.changed.emit();
        if (gone) this.message.set('Custom issue deleted. Scores are unchanged.');
        else this.listError.set('This custom issue no longer exists. The list of custom issues has been refreshed.');
        this.focusLater('shc-title');
      } else {
        this.listError.set(result.status === 403 ? 'Only owners and admins can manage custom issues.' : 'The custom issue could not be deleted. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.listError.set('The custom issue could not be deleted. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  private focusLater(id: string) {
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>(`#${id}`)?.focus());
  }
  fieldLabel(field: string) { return pick(FIELD_LABELS, field, this.language()) ?? field; }
  operatorLabel(operator: string) { return pick(OPERATOR_LABELS, operator, this.language()) ?? operator; }
  severityLabel(severity: string) { return pick(SEVERITY_LABELS, severity, this.language()) ?? severity; }
  severityClass(severity: string) { return severity === 'error' ? 'is-danger' : severity === 'warning' ? 'is-warning' : 'is-info'; }
  valueText(condition: Condition) { return typeof condition.value === 'string' ? `“${condition.value}”` : String(condition.value); }
  actorText(actor: Actor) { return this.t(actor === 'you' ? 'you' : actor === 'another_member' ? 'another member' : 'a former member'); }
  spark(values: History) { return sparkline(values); }
  historyText(values: History) { return values.map((value) => value === null ? this.t('no evaluated page') : String(value)).join(', '); }
  when(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return this.t('Date unknown');
    return `${new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date)} UTC`;
  }
}

const SEVERITIES: unknown[] = ['error', 'warning', 'notice'];
const ACTORS: unknown[] = ['you', 'another_member', null];
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

function isConditions(value: unknown): value is Condition[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 10 && value.every((item) => isRecord(item)
    && typeof item['field'] === 'string' && typeof item['operator'] === 'string'
    && (item['value'] === null || typeof item['value'] === 'string' || Number.isSafeInteger(item['value'])));
}

function isChange(value: unknown) {
  return value === null || isRecord(value) && ['new', 'fixed', 'not_reevaluated', 'persisting'].every((key) => isCount(value[key]))
    && typeof value['exact'] === 'boolean';
}

/** An evaluated row has a count; a crawl without evaluated pages has none; an invalid stored definition has neither count nor conditions. */
export function isCustomRow(value: unknown): value is CustomRow {
  if (!isRecord(value) || !isId(value['custom_issue_id']) || typeof value['name'] !== 'string' || !value['name'].trim()
      || !SEVERITIES.includes(value['severity']) || value['scored'] !== false || typeof value['urls_truncated'] !== 'boolean'
      || !Array.isArray(value['urls']) || value['urls'].length > 100 || !isNames(value['urls'])
      || !Array.isArray(value['history']) || value['history'].length > 10 || !value['history'].every((item) => item === null || isCount(item))
      || !isChange(value['change'])) return false;
  const state = value['state'], count = value['affected_urls'];
  if (state === 'evaluated') return isCount(count) && isConditions(value['conditions']);
  if (state === 'no_evaluated_pages') return count === null && isConditions(value['conditions']);
  return state === 'invalid' && count === null && value['conditions'] === null && value['change'] === null;
}

function isDefinition(value: unknown): value is Definition {
  return isRecord(value) && isId(value['custom_issue_id']) && typeof value['name'] === 'string' && value['name'].trim() !== ''
    && typeof value['severity'] === 'string' && value['scored'] === false && ACTORS.includes(value['created_by'])
    && typeof value['created_at'] === 'string';
}

function readGrammar(value: unknown): Grammar | null {
  if (!isRecord(value) || !['text_fields', 'number_fields', 'text_operators', 'number_operators', 'severities']
    .every((key) => isNames(value[key]) && (value[key] as string[]).length > 0) || !isNames(value['valueless_operators'])
      || !['max_conditions', 'max_text_length', 'max_number', 'max_name_length'].every((key) => isId(value[key]))) return null;
  return value as unknown as Grammar;
}

/** A malformed stored `conditions` is kept (the row reads invalid and a manager can still delete it). */
function readDefinitions(body: Record<string, unknown>, project: number): Definitions | null {
  const rows = body['custom_issues'], max = body['max_custom_issues'], grammar = readGrammar(body['grammar']);
  if (body['project_id'] !== project || !isId(max) || !grammar || !Array.isArray(rows) || rows.length > max || !rows.every(isDefinition)
      || new Set(rows.map((row) => row.custom_issue_id)).size !== rows.length) return null;
  return { rows, max, grammar };
}

export const customIssuesTurkish: Readonly<Record<string, string>> = {
  'Custom issues': 'Özel sorunlar',
  'Not scored': 'Puanlanmaz',
  'Your own filters over the page facts each crawl stored, shown for the crawl on screen. They never change the score, are not part of the crawl comparison and cannot be suppressed.': 'Her taramanın sakladığı sayfa bilgileri üzerinde kendi filtreleriniz; ekrandaki tarama için gösterilir. Puanı hiçbir zaman değiştirmez, tarama karşılaştırmasına dahil edilmez ve bastırılamaz.',
  'Only pages of the segment shown above are counted:': 'Yalnızca yukarıda gösterilen bölümün sayfaları sayılır:',
  'Saved custom issues are unavailable right now. The score above is not affected.': 'Kayıtlı özel sorunlar şu anda görüntülenemiyor. Yukarıdaki puan bundan etkilenmez.',
  'Loading custom issues.': 'Özel sorunlar yükleniyor.',
  'Pages where all of these hold:': 'Bunların tümünün geçerli olduğu sayfalar:',
  'Unavailable: this saved definition no longer fits the supported filters, so it is not evaluated. Delete it and add it again.': 'Kullanılamıyor: bu kayıtlı tanım artık desteklenen filtrelere uymuyor, bu yüzden değerlendirilmiyor. Silip yeniden ekleyin.',
  'matching URL in this crawl': 'eşleşen URL (bu taramada)',
  'matching URLs in this crawl': 'eşleşen URL (bu taramada)',
  'new': 'yeni',
  'fixed': 'düzeldi',
  'not re-evaluated': 'yeniden değerlendirilmedi',
  'No change since the previous crawl': 'Önceki taramadan bu yana değişiklik yok',
  'Matching URLs in the last crawls, oldest first:': 'Son taramalarda eşleşen URL’ler, en eskiden başlayarak:',
  'Matching URLs': 'Eşleşen URL’ler',
  'Only the first': 'Yalnızca ilk',
  'URLs are listed.': 'URL listelenir.',
  'No page of this segment was evaluated in this crawl, so there is no count. This is not a clean result.': 'Bu taramada bu bölümün hiçbir sayfası değerlendirilmedi, bu yüzden sayı yok. Bu, sorunsuz bir sonuç anlamına gelmez.',
  'No page was evaluated in this crawl, so there is no count. This is not a clean result.': 'Bu taramada hiçbir sayfa değerlendirilmedi, bu yüzden sayı yok. Bu, sorunsuz bir sonuç anlamına gelmez.',
  'Results for the crawl on screen are not loaded.': 'Ekrandaki tarama için sonuçlar yüklenmedi.',
  'Created by': 'Oluşturan:',
  'Delete custom issue': 'Özel sorunu sil',
  'No custom issue is saved in this project': 'Bu projede kayıtlı özel sorun yok',
  'Add one below to list the pages that match your own conditions.': 'Kendi koşullarınıza uyan sayfaları listelemek için aşağıdan bir özel sorun ekleyin.',
  'An owner or admin can add custom issues.': 'Özel sorunları bir sahip veya yönetici ekleyebilir.',
  'This project has the most custom issues allowed. Delete one to add another.': 'Bu proje izin verilen en fazla özel sorun sayısına ulaştı. Yenisini eklemek için birini silin.',
  'Add a custom issue': 'Özel sorun ekle',
  'Name': 'Ad',
  'Severity label': 'Önem derecesi etiketi',
  'A label only: custom issues never change the score.': 'Yalnızca bir etiket: özel sorunlar puanı hiçbir zaman değiştirmez.',
  'Conditions: a page is listed when all of them hold': 'Koşullar: bir sayfa, hepsi geçerli olduğunda listelenir',
  'Condition': 'Koşul',
  'Page fact': 'Sayfa bilgisi',
  'Text': 'Metin',
  'Number': 'Sayı',
  'Whole number': 'Tam sayı',
  'Remove condition': 'Koşulu kaldır',
  'Remove': 'Kaldır',
  "Text matches ignore upper and lower case. Lengths and counts stop at the crawler's limits: 500 title and 1,000 description characters, 1,000 links and 20 structured data blocks per page.": 'Metin eşleşmelerinde büyük/küçük harf ayrımı yapılmaz. Uzunluklar ve sayılar tarayıcının sınırlarında durur: sayfa başına 500 başlık ve 1.000 açıklama karakteri, 1.000 bağlantı ve 20 yapılandırılmış veri bloğu.',
  'Add condition': 'Koşul ekle',
  'Save custom issue': 'Özel sorunu kaydet',
  'Choose a page fact and a condition for every row.': 'Her satır için bir sayfa bilgisi ve bir koşul seçin.',
  'Enter a value for every condition that needs one.': 'Değer gerektiren her koşul için bir değer girin.',
  'Keep each text value to 200 characters or fewer.': 'Her metin değerini en fazla 200 karakterde tutun.',
  'Enter a whole number from 0 to 1,000,000 for each number condition.': 'Her sayı koşulu için 0 ile 1.000.000 arasında bir tam sayı girin.',
  'Add at least one condition.': 'En az bir koşul ekleyin.',
  'Enter a name for this custom issue.': 'Bu özel sorun için bir ad girin.',
  'Custom issue saved. It is listed for every scored crawl and never changes the score.': 'Özel sorun kaydedildi. Puanlanmış her tarama için listelenir ve puanı hiçbir zaman değiştirmez.',
  'A custom issue with this name already exists. The list of custom issues has been refreshed.': 'Bu ada sahip bir özel sorun zaten var. Özel sorun listesi yenilendi.',
  'Only owners and admins can manage custom issues.': 'Özel sorunları yalnızca sahipler ve yöneticiler yönetebilir.',
  'The custom issue was not saved. Enter a name of up to 80 characters and 1 to 10 complete conditions; a project keeps at most 20 custom issues.': 'Özel sorun kaydedilmedi. En fazla 80 karakterlik bir ad ve 1 ile 10 arasında eksiksiz koşul girin; bir projede en fazla 20 özel sorun olabilir.',
  'The custom issue could not be saved. Try again.': 'Özel sorun kaydedilemedi. Yeniden deneyin.',
  'Custom issue deleted. Scores are unchanged.': 'Özel sorun silindi. Puanlar değişmedi.',
  'This custom issue no longer exists. The list of custom issues has been refreshed.': 'Bu özel sorun artık yok. Özel sorun listesi yenilendi.',
  'The custom issue could not be deleted. Try again.': 'Özel sorun silinemedi. Yeniden deneyin.',
  'you': 'siz',
  'another member': 'başka bir üye',
  'a former member': 'ayrılmış bir üye',
  'no evaluated page': 'değerlendirilen sayfa yok',
  'Matching URLs per custom issue in the last crawls': 'Son taramalarda özel sorun başına eşleşen URL sayısı',
  'Custom issue': 'Özel sorun',
  'Trend': 'Eğilim',
  'One row per custom issue listed above, oldest crawl first. “no evaluated page” means that crawl evaluated no page to match: a gap, not zero. The trend compares the first and the last crawl with evaluated pages.': 'Yukarıda listelenen her özel sorun için bir satır; en eski tarama önce gelir. “değerlendirilen sayfa yok”, o taramanın eşleştirilecek hiçbir sayfayı değerlendirmediği anlamına gelir: bu bir boşluktur, sıfır değildir. Eğilim, sayfa değerlendirilen ilk ve son taramayı karşılaştırır.',
  'Date unknown': 'Tarih bilinmiyor',
};
