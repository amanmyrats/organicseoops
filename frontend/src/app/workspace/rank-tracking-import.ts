import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, EventEmitter, Output, computed, input, signal } from '@angular/core';
import { AccountApi } from '../account/account-api';
import type { Limits, Markets, TrackedKeyword } from './project-rank-tracking';
import { REASONS, metricsTurkish } from './rank-tracking-metrics';

type Market = { location_code: number; language_code: string; device: string };
type Candidate = { keyword: string; position: string | null; impressions: number; clicks: number | null; days_with_query: number | null };
type Scope = { reason: string | null; source: string | null; property: string | null; start: string | null; end: string | null;
  timezone: string | null; window_days: number | null; days_with_report: number | null; other_properties_with_query_evidence: number };
export type Candidates = { search_console: Scope; market: Market; candidates: Candidate[]; candidates_total: number; truncated: boolean;
  excluded_already_tracked: number; excluded_invalid: number; remaining_capacity: number; max_candidates: number };
/** One CSV data row as previewed: `error` is a client check; the server stays the authority. */
export type Draft = { row: number; keyword: string; tags: string[]; target_url: string | null; error: string | null };
type Status = 'added' | 'duplicate' | 'invalid' | 'cap_reached' | 'not_sent';
type Outcome = { keyword: string; status: Status; reason: string | null };

const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const MAX_CSV_ROWS = 500;
export const MAX_CSV_BYTES = 1024 * 1024;
export const STATUSES: Record<Status, string> = {
  added: 'Added', duplicate: 'Already tracked for this market and device', invalid: 'Not added: the row is not valid.',
  cap_reached: 'Not added: the project reached its keyword limit.', not_sent: 'Not sent: the import stopped before this row.',
};
export const BULK_REASONS: Record<string, string> = {
  not_an_object: 'Not added: the row was not in the expected shape.', unexpected_fields: 'Not added: the row was not in the expected shape.',
  invalid_keyword: 'Not added: not a plain keyword of up to 200 characters without “:”.',
  invalid_market: 'Not added: the market or device is not valid.', invalid_tags: 'Not added: the tags are not valid.',
  invalid_target_url: 'Not added: the target page is not a page of this project’s website without a query string.',
};

@Component({
  selector: 'app-rank-tracking-import',
  template: `
    <section class="rti" aria-labelledby="rti-title">
      <h2 id="rti-title" tabindex="-1">{{ t("Import keywords") }}</h2>
      <p class="muted">{{ t("Add many keywords at once from this project’s Search Console queries or from a CSV file. One market and device applies to the whole import.") }}</p>
      <fieldset class="rti-box" [disabled]="busy()">
        <legend>{{ t("Market and device for this import") }}</legend>
        <div class="rti-fields">
          <div class="field">
            <label for="rti-location">{{ t("Location") }}</label>
            @if (markets(); as m) {
              <select id="rti-location" (change)="setMarket('location', $any($event.target).value)">
                <option value="" [selected]="location() === ''">{{ t("Choose a location") }}</option>
                @for (entry of entries(m.locations); track entry[0]) { <option lang="" [value]="entry[0]" [selected]="entry[0] === location()">{{ entry[1] }} · {{ entry[0] }}</option> }
              </select>
            } @else {
              <input id="rti-location" type="text" inputmode="numeric" autocomplete="off" maxlength="9" aria-describedby="rti-market-help"
                [value]="location()" (input)="setMarket('location', $any($event.target).value)">
            }
          </div>
          <div class="field">
            <label for="rti-language">{{ t("Language") }}</label>
            @if (markets(); as m) {
              <select id="rti-language" (change)="setMarket('language', $any($event.target).value)">
                <option value="" [selected]="languageCode() === ''">{{ t("Choose a language") }}</option>
                @for (entry of entries(m.languages); track entry[0]) { <option lang="" [value]="entry[0]" [selected]="entry[0] === languageCode()">{{ entry[1] }} · {{ entry[0] }}</option> }
              </select>
            } @else {
              <input id="rti-language" type="text" autocomplete="off" spellcheck="false" maxlength="8" lang="" aria-describedby="rti-market-help"
                [value]="languageCode()" (input)="setMarket('language', $any($event.target).value)">
            }
          </div>
          <div class="field">
            <label for="rti-device">{{ t("Device") }}</label>
            <select id="rti-device" (change)="setMarket('device', $any($event.target).value)">
              @for (item of limits().devices; track item) { <option [value]="item" [selected]="item === device()">{{ t(deviceLabel(item)) }}</option> }
            </select>
          </div>
        </div>
        @if (!markets()) { <p class="field-help" id="rti-market-help">{{ t("Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR.") }}</p> }
      </fieldset>
      <fieldset class="rti-source" [disabled]="busy()">
        <legend>{{ t("Import from") }}</legend>
        <label class="check-row"><input type="radio" name="rti-source" value="gsc" [checked]="source() === 'gsc'" (change)="source.set('gsc')"> {{ t("Search Console queries") }}</label>
        <label class="check-row"><input type="radio" name="rti-source" value="csv" [checked]="source() === 'csv'" (change)="source.set('csv')"> {{ t("CSV file") }}</label>
      </fieldset>
      <p class="field-help">{{ capacity() }} {{ t("more keywords fit in this project.") }}</p>

      @if (source() === 'gsc') {
        <div class="button-row"><button type="button" class="button-small" [disabled]="busy() || gscLoading()" (click)="loadCandidates()">{{ t("Show Search Console queries") }}</button></div>
        @if (gscLoading()) { <p role="status" class="is-loading">{{ t("Loading Search Console queries.") }}</p> }
        @if (gscError()) { <p role="alert" class="field-error">{{ t(gscError()) }}</p> }
        @if (candidates(); as c) {
          @if (c.search_console.reason) { <p class="muted">{{ t(reasonText(c.search_console.reason)) }}</p> }
          @else {
            <p class="muted">{{ t(c.search_console.source === 'csv_import' ? "From the latest Search Console import" : "From the stored daily Search Console reports") }}
              {{ t("for") }} <span lang="">{{ c.search_console.property }}</span>, {{ day(c.search_console.start) }} – {{ day(c.search_console.end) }}@if (c.search_console.timezone) { (<span lang="">{{ c.search_console.timezone }}</span>)},
              {{ t("web search, the whole property: all countries and devices. Queries carry no market or device, so the market and device above apply to every keyword you add.") }}</p>
          }
          <p class="muted">{{ c.excluded_already_tracked }} {{ t("queries are already tracked for this market and device;") }} {{ c.excluded_invalid }} {{ t("cannot be tracked (a “:”, over 200 characters or control characters).") }}
            @if (c.truncated) { {{ t("Only the") }} {{ c.candidates.length }} {{ t("queries with the most impressions are listed, of") }} {{ c.candidates_total }}. }</p>
          @if (c.candidates.length) {
            <div class="field">
              <label for="rti-gsc-tags">{{ t("Tags for these keywords (optional)") }}</label>
              <input id="rti-gsc-tags" type="text" autocomplete="off" lang="" [disabled]="busy()" aria-describedby="rti-gsc-tags-help"
                [value]="gscTags()" (input)="gscTags.set($any($event.target).value)">
              <p class="field-help" id="rti-gsc-tags-help">{{ t("Separate tags with commas; up to") }} {{ limits().max_tags }} {{ t("tags of up to") }} {{ limits().max_tag_length }} {{ t("characters each.") }}</p>
            </div>
            <div class="button-row">
              <button type="button" class="secondary-button button-small" [disabled]="busy() || !capacity()" (click)="selectTop()">{{ t("Select the top") }} {{ topCount() }}</button>
              <button type="button" class="secondary-button button-small" [disabled]="busy() || !selected().size" (click)="selected.set(empty())">{{ t("Clear selection") }}</button>
            </div>
            <p role="status">{{ selected().size }} {{ t("selected.") }} @if (selected().size >= capacity()) { {{ t("No more can be selected: the project’s keyword limit is reached with this selection.") }} }</p>
            <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Search Console queries not yet tracked')">
              <table>
                <caption>{{ t("Search Console queries not yet tracked") }}</caption>
                <thead><tr><th scope="col">{{ t("Add") }}</th><th scope="col">{{ t("Query") }}</th><th scope="col">{{ t("Impressions") }}</th>
                  <th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Average position") }}</th></tr></thead>
                <tbody>@for (item of c.candidates; track item.keyword; let i = $index) {
                  <tr><td><input type="checkbox" [attr.aria-label]="t('Add') + ': ' + item.keyword" [checked]="selected().has(i)"
                      [disabled]="busy() || (!selected().has(i) && selected().size >= capacity())" (change)="toggle(i)"></td>
                    <th scope="row" lang="">{{ item.keyword }}</th><td>{{ number(item.impressions) }}</td>
                    <td>{{ item.clicks === null ? t("unknown") : number(item.clicks) }}</td><td>{{ item.position ?? t("unknown") }}</td></tr>
                }</tbody>
              </table>
            </div>
            <div class="button-row"><button type="button" class="button-small" [disabled]="busy() || !selected().size" (click)="addSelected()">{{ t("Add selected keywords") }}</button></div>
          } @else if (!c.search_console.reason) {
            <p class="empty-state">{{ t("No query is left to propose for this market and device.") }}</p>
          }
        }
      } @else {
        <div class="field">
          <label for="rti-file">{{ t("CSV file") }}</label>
          <input id="rti-file" type="file" accept=".csv,text/csv" aria-describedby="rti-file-help" [disabled]="busy()" (change)="chooseFile($event)">
          <p class="field-help" id="rti-file-help">{{ t("UTF-8 text with a header line. A keyword column is required; optional tags (separated by |) and target_url columns. Other columns are ignored. At most 500 rows.") }}</p>
        </div>
        @if (csvError()) { <p role="alert" class="field-error">{{ t(csvError()) }}</p> }
        @if (drafts(); as rows) {
          <p role="status">{{ readyRows().length }} {{ t("rows are ready;") }} {{ rows.length - readyRows().length }} {{ t("have a problem and are not sent.") }}
            @if (ignored().length) { {{ t("Ignored columns:") }} <span lang="">{{ ignored().join(', ') }}</span>. }</p>
          <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('File preview')">
            <table>
              <caption>{{ t("File preview") }}</caption>
              <thead><tr><th scope="col">{{ t("Row") }}</th><th scope="col">{{ t("Keyword") }}</th><th scope="col">{{ t("Tags") }}</th>
                <th scope="col">{{ t("Target page") }}</th><th scope="col">{{ t("Check") }}</th></tr></thead>
              <tbody>@for (item of rows; track item.row) {
                <tr><td>{{ item.row }}</td><th scope="row" lang="">{{ item.keyword }}</th><td lang="">{{ item.tags.join(', ') }}</td>
                  <td class="rti-url" lang="">{{ item.target_url ?? '' }}</td><td>{{ t(item.error ?? 'Ready') }}</td></tr>
              }</tbody>
            </table>
          </div>
          <div class="button-row"><button type="button" class="button-small" [disabled]="busy() || !readyRows().length" (click)="addFile()">{{ t("Add the ready rows") }}</button></div>
        }
      }
      @if (busy()) { <p role="status" class="is-loading">{{ t("Adding keywords.") }}</p> }
      @if (sendError()) { <p role="alert" class="field-error">{{ t(sendError()) }}</p> }
      @if (outcomes(); as list) {
        <h3 id="rti-result" tabindex="-1">{{ t("Import result") }}</h3>
        <p>{{ t("Added") }}: {{ count('added') }} · {{ t("already tracked") }}: {{ count('duplicate') }} · {{ t("not valid") }}: {{ count('invalid') }}
          · {{ t("limit reached") }}: {{ count('cap_reached') }} · {{ t("not sent") }}: {{ count('not_sent') }}</p>
        <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Result per keyword')">
          <table><caption>{{ t("Result per keyword") }}</caption>
            <thead><tr><th scope="col">{{ t("Keyword") }}</th><th scope="col">{{ t("Result") }}</th></tr></thead>
            <tbody>@for (item of list; track $index) { <tr><th scope="row" lang="">{{ item.keyword }}</th><td>{{ t(outcomeText(item)) }}</td></tr> }</tbody>
          </table>
        </div>
      }
    </section>`,
  styles: `
    .rti { display: grid; gap: var(--space-3); } .rti > *, .rti .field { margin: 0; }
    .rti-box, .rti-source { display: grid; gap: var(--space-3); margin: 0; padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rti-source { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-5); }
    .rti-fields { display: flex; flex-wrap: wrap; gap: var(--space-3); } .rti-fields .field { flex: 1 1 11rem; min-width: 0; }
    .rti :is(select, input[type=text]) { width: 100%; max-width: 100%; }
    .rti-url { font-family: var(--font-mono); overflow-wrap: anywhere; }
    .rti h3 { margin: 0; font-size: var(--text-base); }
  `,
})
export class RankTrackingImport {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  readonly limits = input.required<Limits>();
  /** Keywords were added: the parent reads the settings again. */
  @Output() readonly changed = new EventEmitter<void>();
  readonly source = signal<'gsc' | 'csv'>('gsc');
  readonly location = signal('');
  readonly languageCode = signal('');
  readonly device = signal('desktop');
  readonly busy = signal(false);
  readonly gscLoading = signal(false);
  readonly gscError = signal('');
  readonly candidates = signal<Candidates | null>(null);
  readonly selected = signal<Set<number>>(new Set());
  readonly gscTags = signal('');
  readonly csvError = signal('');
  readonly drafts = signal<Draft[] | null>(null);
  readonly ignored = signal<string[]>([]);
  readonly readyRows = computed(() => (this.drafts() ?? []).filter((item) => item.error === null));
  readonly sendError = signal('');
  readonly outcomes = signal<Outcome[] | null>(null);
  readonly capacity = computed(() => Math.max(0, Math.min(this.limits().max_keywords - this.keywords().length,
    this.candidates()?.remaining_capacity ?? Infinity)));
  readonly topCount = computed(() => Math.min(this.capacity(), this.candidates()?.candidates.length ?? 0));
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef, private readonly host: ElementRef<HTMLElement>) {}

  t(text: string) { return this.language() === 'tr' ? reviewedText(importTurkish, text) : text; }

  /** The picked market, or null until it is complete. */
  market(): Market | null {
    const location = this.location().trim(), language = this.languageCode().trim(), device = this.device();
    if (!/^[1-9]\d{0,8}$/.test(location) || !LANGUAGE.test(language) || !this.limits().devices.includes(device)) return null;
    return { location_code: Number(location), language_code: language, device };
  }

  /** Candidates belong to one market: any change drops them and any read still under way. */
  setMarket(field: 'location' | 'language' | 'device', value: string) {
    (field === 'location' ? this.location : field === 'language' ? this.languageCode : this.device).set(value);
    this.generation++;
    this.candidates.set(null); this.selected.set(new Set()); this.gscLoading.set(false); this.gscError.set('');
  }

  async loadCandidates() {
    const market = this.market(), project = this.projectId();
    this.gscError.set('');
    if (!market) { this.gscError.set('Choose a location, a language and a device first.'); return; }
    const generation = ++this.generation;
    this.candidates.set(null); this.selected.set(new Set()); this.gscLoading.set(true);
    try {
      const result = await this.api.projectRankTrackingGscCandidates(this.organizationId(), project, market.location_code, market.language_code, market.device);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readCandidates(result.body, project, market) : null;
      if (data) this.candidates.set(data);
      else this.gscError.set(result.status === 400 ? 'Choose a location, a language and a device first.' : 'Search Console queries are unavailable right now. Try again.');
    } catch {
      if (generation === this.generation && !this.destroy.destroyed) this.gscError.set('Search Console queries are unavailable right now. Try again.');
    } finally {
      if (generation === this.generation) this.gscLoading.set(false);
    }
  }

  empty() { return new Set<number>(); }
  toggle(index: number) {
    const next = new Set(this.selected());
    if (next.has(index)) next.delete(index); else if (next.size < this.capacity()) next.add(index);
    this.selected.set(next);
  }
  selectTop() { this.selected.set(new Set(Array.from({ length: this.topCount() }, (_, index) => index))); }

  async addSelected() {
    const data = this.candidates();
    if (!data || this.busy() || !this.selected().size) return;
    const tags = splitTags(this.gscTags(), ',');
    const problem = tagProblem(tags, this.limits());
    if (problem) { this.sendError.set(problem); return; }
    // The echoed market the candidates were read for, never the picker's current value.
    const rows = [...this.selected()].sort((a, b) => a - b).map((index) => data.candidates[index]).filter(Boolean)
      .map((item) => ({ keyword: item.keyword, body: { keyword: item.keyword, ...data.market, tags } as Record<string, unknown> }));
    const added = await this.send(rows);
    if (added) { this.gscTags.set(''); await this.loadCandidates(); }
  }

  async chooseFile(event: Event) {
    const field = event.target as HTMLInputElement, file = field.files?.[0];
    this.drafts.set(null); this.ignored.set([]); this.csvError.set('');
    if (!file) return;
    // Browsers fire no change for the same file again: clear it so one file can be imported for another market.
    field.value = '';
    if (file.size > MAX_CSV_BYTES) { this.csvError.set('The file is larger than 1 MB. Split it and import the parts.'); return; }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); } catch {
      if (!this.destroy.destroyed) this.csvError.set('The file is not UTF-8 text. Save it as “CSV UTF-8” and choose it again.');
      return;
    }
    if (!this.destroy.destroyed) this.previewCsv(text);
  }

  /** Parses the file's text and shows the preview with per-row client checks. */
  previewCsv(text: string) {
    const result = readCsv(text, this.limits());
    if (typeof result === 'string') { this.drafts.set(null); this.ignored.set([]); this.csvError.set(result); return; }
    this.csvError.set(''); this.drafts.set(result.rows); this.ignored.set(result.ignored);
  }

  async addFile() {
    const market = this.market();
    if (this.busy() || !this.readyRows().length) return;
    if (!market) { this.sendError.set('Choose a location, a language and a device first.'); return; }
    const added = await this.send(this.readyRows().map((item) => ({ keyword: item.keyword, body: { keyword: item.keyword, ...market, tags: item.tags,
      ...(item.target_url === null ? {} : { target_url: item.target_url }) } as Record<string, unknown> })));
    // A stopped import keeps the preview so the rows not sent can be sent again (added ones then read "already tracked").
    if (added && !this.sendError()) this.drafts.set(null);
  }

  /** Sends the rows in chunks, one after another; a failed chunk stops the import and the rest read "not sent". */
  private async send(rows: { keyword: string; body: Record<string, unknown> }[]) {
    const project = this.projectId(), size = this.limits().max_bulk_rows;
    const outcomes: Outcome[] = rows.map((item) => ({ keyword: item.keyword, status: 'not_sent', reason: null }));
    let failure = '';
    this.busy.set(true); this.sendError.set(''); this.outcomes.set(null);
    try {
      for (let start = 0; start < rows.length; start += size) {
        const chunk = rows.slice(start, start + size);
        let status = 0, statuses: { status: Status; reason: string | null }[] | null = null;
        try {
          const result = await this.api.bulkAddProjectTrackedKeywords(this.organizationId(), project, chunk.map((item) => item.body));
          status = result.status;
          if (status === 200) statuses = readBulk(result.body, project, chunk.length);
        } catch { /* Reported below as a stopped import. */ }
        if (this.destroy.destroyed) return false;
        if (!statuses) {
          failure = status === 403 ? 'Only owners and admins can change rank tracking.'
            : status === 400 ? 'The import was rejected. Nothing after the rows listed as added was sent.'
              : 'The import stopped because the server did not answer as expected. Try again for the rows not sent.';
          break;
        }
        statuses.forEach((item, index) => { outcomes[start + index] = { keyword: chunk[index].keyword, ...item }; });
      }
    } finally {
      this.busy.set(false);
    }
    this.outcomes.set(outcomes); this.sendError.set(failure);
    const added = outcomes.some((item) => item.status === 'added');
    if (added) this.changed.emit();
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>('#rti-result')?.focus());
    return added;
  }

  count(status: Status) { return (this.outcomes() ?? []).filter((item) => item.status === status).length; }
  outcomeText(item: Outcome) {
    return item.status === 'invalid' ? BULK_REASONS[item.reason ?? ''] ?? STATUSES.invalid : STATUSES[item.status];
  }
  reasonText(code: string) { return REASONS[code] ?? 'Search Console queries are unavailable for a reason this page does not describe yet.'; }
  entries(labels: Record<string, string>) { return Object.entries(labels).sort((a, b) => a[1].localeCompare(b[1])); }
  deviceLabel(value: string) { return DEVICES[value] ?? value; }
  number(value: number) { return new Intl.NumberFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB').format(value); }
  day(value: string | null) {
    const date = value ? new Date(`${value}T00:00:00Z`) : null;
    if (!date || Number.isNaN(date.getTime())) return this.t('Date unknown');
    return new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown) => value === null || typeof value === 'string';
const isCountOrNull = (value: unknown) => value === null || isCount(value);

/** The candidates read, bound to this project and the market it was asked for; anything malformed is rejected whole. */
export function readCandidates(body: Record<string, unknown>, project: number, market: Market): Candidates | null {
  const scope = body['search_console'], echo = body['market'], list = body['candidates'];
  if (body['project_id'] !== project || body['method'] !== 'gsc-keyword-candidates-v1' || !isRecord(scope) || !isRecord(echo)
    || echo['location_code'] !== market.location_code || echo['language_code'] !== market.language_code || echo['device'] !== market.device
    || !Array.isArray(list) || typeof body['truncated'] !== 'boolean'
    || !['candidates_total', 'excluded_already_tracked', 'excluded_invalid', 'remaining_capacity', 'max_candidates'].every((key) => isCount(body[key]))
    || list.length > (body['max_candidates'] as number)) return null;
  if (!['reason', 'source', 'property', 'start', 'end', 'timezone'].every((key) => isText(scope[key]))
    || !isCountOrNull(scope['window_days']) || !isCountOrNull(scope['days_with_report']) || !isCount(scope['other_properties_with_query_evidence'])) return null;
  if (!list.every((item) => isRecord(item) && typeof item['keyword'] === 'string' && item['keyword'] !== '' && isText(item['position'])
    && Number.isSafeInteger(item['impressions']) && (item['impressions'] as number) > 0 && isCountOrNull(item['clicks'])
    && isCountOrNull(item['days_with_query']))) return null;
  return body as unknown as Candidates;
}

/** One status per sent row, in order; null when the answer does not match the chunk. */
export function readBulk(body: Record<string, unknown>, project: number, size: number) {
  const results = body['results'];
  if (body['project_id'] !== project || !Array.isArray(results) || results.length !== size) return null;
  const known: unknown[] = ['added', 'duplicate', 'invalid', 'cap_reached'];
  if (!results.every((item, index) => isRecord(item) && item['index'] === index && known.includes(item['status']) && isText(item['reason']))) return null;
  return results.map((item) => ({ status: item['status'] as Status, reason: item['reason'] as string | null }));
}

/** RFC 4180-style CSV: quoted fields, doubled quotes, line breaks inside quotes, CRLF or LF, a leading BOM. A header line
 * without a comma but with a semicolon (a Turkish-locale spreadsheet export) splits on semicolons. Null for an open quote. */
export function parseCsv(input: string): string[][] | null {
  const text = input.startsWith('﻿') ? input.slice(1) : input;
  const head = text.split(/\r?\n/, 1)[0] ?? '';
  const separator = !head.includes(',') && head.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false, started = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[index + 1] === '"') { field += '"'; index++; } else quoted = false;
    } else if (char === '"' && field === '') { quoted = true; started = true; }
    else if (char === separator) { row.push(field); field = ''; started = true; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      row.push(field); rows.push(row); row = []; field = ''; started = false;
    } else { field += char; started = true; }
  }
  if (quoted) return null;
  if (started || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const splitTags = (value: string, separator: string) => {
  const seen = new Set<string>(), tags: string[] = [];
  for (const item of value.split(separator).map((tag) => tag.trim().replace(/\s+/g, ' ')).filter((tag) => tag !== '')) {
    if (!seen.has(item.toLowerCase())) { seen.add(item.toLowerCase()); tags.push(item); }
  }
  return tags;
};
const tagProblem = (tags: string[], limits: Limits) => tags.length > limits.max_tags ? 'Too many tags: the limit is shown under the field.'
  : tags.some((tag) => tag.length > limits.max_tag_length || CONTROL.test(tag)) ? 'A tag is too long or has control characters.' : '';

/** The preview rows of a CSV file, or the message saying why the file cannot be read. */
export function readCsv(text: string, limits: Limits): { rows: Draft[]; ignored: string[] } | string {
  const table = parseCsv(text);
  if (!table) return 'The file has a quoted field that never closes.';
  const header = (table[0] ?? []).map((cell) => cell.trim().toLowerCase());
  const column = (name: string) => header.indexOf(name);
  if (column('keyword') < 0) return 'The first line must name a keyword column.';
  const data = table.slice(1).filter((cells) => cells.some((cell) => cell.trim() !== ''));
  if (!data.length) return 'The file has no keyword rows.';
  if (data.length > MAX_CSV_ROWS) return 'The file has more than 500 rows. Split it and import the parts.';
  const seen = new Set<string>();
  const rows = data.map((cells, index): Draft => {
    const cell = (name: string) => column(name) < 0 ? '' : (cells[column(name)] ?? '').trim();
    const keyword = cell('keyword').replace(/\s+/g, ' '), url = cell('target_url'), tags = splitTags(cell('tags'), '|');
    let error: string | null = null;
    if (cells.slice(header.length).some((value) => value.trim() !== '')) error = 'More cells than the header line: quote a keyword that contains the separator';
    else if (!keyword) error = 'No keyword';
    else if (keyword.length > 200 || keyword.includes(':') || CONTROL.test(keyword)) error = 'Not a plain keyword of up to 200 characters without “:”';
    else if (seen.has(keyword.toLowerCase())) error = 'Repeats an earlier row of this file';
    else if (tagProblem(tags, limits)) error = 'Too many tags or a tag that is too long';
    else if (url && (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2048)) error = 'The target page is not a web address';
    if (keyword) seen.add(keyword.toLowerCase());
    return { row: index + 1, keyword, tags, target_url: url || null, error };
  });
  const known = ['keyword', 'tags', 'target_url'];
  return { rows, ignored: header.filter((name) => name !== '' && !known.includes(name)) };
}

export const importTurkish: Readonly<Record<string, string>> = {
  'Import keywords': 'Anahtar kelimeleri içe aktar',
  'Add many keywords at once from this project’s Search Console queries or from a CSV file. One market and device applies to the whole import.': 'Bu projenin Search Console sorgularından veya bir CSV dosyasından tek seferde çok sayıda anahtar kelime ekleyin. İçe aktarmanın tamamı için tek bir pazar ve cihaz geçerlidir.',
  'Market and device for this import': 'Bu içe aktarma için pazar ve cihaz',
  'Location': 'Konum',
  'Choose a location': 'Bir konum seçin',
  'Language': 'Dil',
  'Choose a language': 'Bir dil seçin',
  'Device': 'Cihaz',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
  'Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR.': 'İncelenmiş pazarlar kullanılamıyor; bu yüzden sağlayıcının sayısal konum kodunu ve en veya pt-BR gibi bir dil kodunu girin.',
  'Import from': 'İçe aktarma kaynağı',
  'Search Console queries': 'Search Console sorguları',
  'CSV file': 'CSV dosyası',
  'more keywords fit in this project.': 'anahtar kelime daha bu projeye sığar.',
  'Show Search Console queries': 'Search Console sorgularını göster',
  'Loading Search Console queries.': 'Search Console sorguları yükleniyor.',
  'Choose a location, a language and a device first.': 'Önce bir konum, bir dil ve bir cihaz seçin.',
  'Search Console queries are unavailable right now. Try again.': 'Search Console sorguları şu anda kullanılamıyor. Yeniden deneyin.',
  [REASONS['no_search_console_source']]: metricsTurkish[REASONS['no_search_console_source']],
  [REASONS['no_query_evidence']]: metricsTurkish[REASONS['no_query_evidence']],
  'Search Console queries are unavailable for a reason this page does not describe yet.': 'Search Console sorguları, bu sayfanın henüz açıklamadığı bir nedenle kullanılamıyor.',
  'From the latest Search Console import': 'En son Search Console içe aktarmasından',
  'From the stored daily Search Console reports': 'Kayıtlı günlük Search Console raporlarından',
  'for': 'mülk:',
  'web search, the whole property: all countries and devices. Queries carry no market or device, so the market and device above apply to every keyword you add.': 'web araması, mülkün tamamı: tüm ülkeler ve cihazlar. Sorgular pazar veya cihaz taşımaz; bu yüzden yukarıdaki pazar ve cihaz eklediğiniz her anahtar kelimeye uygulanır.',
  'queries are already tracked for this market and device;': 'sorgu bu pazar ve cihaz için zaten takip ediliyor;',
  'cannot be tracked (a “:”, over 200 characters or control characters).': 'sorgu takip edilemez (“:”, 200 karakterden uzun veya kontrol karakterleri).',
  'Only the': 'Yalnızca en çok gösterim alan',
  'queries with the most impressions are listed, of': 'sorgu listeleniyor; toplam:',
  'Tags for these keywords (optional)': 'Bu anahtar kelimeler için etiketler (isteğe bağlı)',
  'Separate tags with commas; up to': 'Etiketleri virgülle ayırın; en fazla',
  'tags of up to': 'etiket, her biri en fazla',
  'characters each.': 'karakter.',
  'Select the top': 'İlk şu kadarını seç:',
  'Clear selection': 'Seçimi temizle',
  'selected.': 'seçildi.',
  'No more can be selected: the project’s keyword limit is reached with this selection.': 'Daha fazla seçilemez: bu seçimle projenin anahtar kelime sınırına ulaşılıyor.',
  'Search Console queries not yet tracked': 'Henüz takip edilmeyen Search Console sorguları',
  'Add': 'Ekle',
  'Query': 'Sorgu',
  'Impressions': 'Gösterim',
  'Clicks': 'Tıklama',
  'Average position': 'Ortalama konum',
  'unknown': 'bilinmiyor',
  'Add selected keywords': 'Seçilen anahtar kelimeleri ekle',
  'No query is left to propose for this market and device.': 'Bu pazar ve cihaz için önerilecek sorgu kalmadı.',
  'UTF-8 text with a header line. A keyword column is required; optional tags (separated by |) and target_url columns. Other columns are ignored. At most 500 rows.': 'Başlık satırı olan UTF-8 metin. keyword sütunu zorunludur; tags (| ile ayrılmış) ve target_url sütunları isteğe bağlıdır. Diğer sütunlar yok sayılır. En fazla 500 satır.',
  'rows are ready;': 'satır hazır;',
  'have a problem and are not sent.': 'satırda sorun var ve gönderilmez.',
  'Ignored columns:': 'Yok sayılan sütunlar:',
  'File preview': 'Dosya önizlemesi',
  'Row': 'Satır',
  'Keyword': 'Anahtar kelime',
  'Tags': 'Etiketler',
  'Target page': 'Hedef sayfa',
  'Check': 'Kontrol',
  'Ready': 'Hazır',
  'No keyword': 'Anahtar kelime yok',
  'More cells than the header line: quote a keyword that contains the separator': 'Başlık satırından fazla hücre var: ayırıcı içeren bir anahtar kelimeyi tırnak içine alın',
  'Not a plain keyword of up to 200 characters without “:”': '“:” içermeyen, en fazla 200 karakterlik düz bir anahtar kelime değil',
  'Repeats an earlier row of this file': 'Bu dosyanın önceki bir satırını tekrarlıyor',
  'Too many tags or a tag that is too long': 'Çok fazla etiket veya fazla uzun bir etiket',
  'The target page is not a web address': 'Hedef sayfa bir web adresi değil',
  'Add the ready rows': 'Hazır satırları ekle',
  'The file is larger than 1 MB. Split it and import the parts.': 'Dosya 1 MB’tan büyük. Bölün ve parçaları içe aktarın.',
  'The file is not UTF-8 text. Save it as “CSV UTF-8” and choose it again.': 'Dosya UTF-8 metin değil. “CSV UTF-8” olarak kaydedip yeniden seçin.',
  'The file has a quoted field that never closes.': 'Dosyada kapanmayan tırnaklı bir alan var.',
  'The first line must name a keyword column.': 'İlk satır bir keyword sütunu içermelidir.',
  'The file has no keyword rows.': 'Dosyada anahtar kelime satırı yok.',
  'The file has more than 500 rows. Split it and import the parts.': 'Dosyada 500’den fazla satır var. Bölün ve parçaları içe aktarın.',
  'Too many tags: the limit is shown under the field.': 'Çok fazla etiket: sınır alanın altında gösterilir.',
  'A tag is too long or has control characters.': 'Bir etiket fazla uzun veya kontrol karakterleri içeriyor.',
  'Adding keywords.': 'Anahtar kelimeler ekleniyor.',
  'Only owners and admins can change rank tracking.': 'Sıralama takibini yalnızca sahipler ve yöneticiler değiştirebilir.',
  'The import was rejected. Nothing after the rows listed as added was sent.': 'İçe aktarma reddedildi. Eklendi olarak listelenen satırlardan sonrası gönderilmedi.',
  'The import stopped because the server did not answer as expected. Try again for the rows not sent.': 'Sunucu beklendiği gibi yanıt vermediği için içe aktarma durdu. Gönderilmeyen satırlar için yeniden deneyin.',
  'Import result': 'İçe aktarma sonucu',
  'Added': 'Eklendi',
  'already tracked': 'zaten takip ediliyor',
  'not valid': 'geçersiz',
  'limit reached': 'sınıra ulaşıldı',
  'not sent': 'gönderilmedi',
  'Result per keyword': 'Anahtar kelime başına sonuç',
  'Result': 'Sonuç',
  'Already tracked for this market and device': 'Bu pazar ve cihaz için zaten takip ediliyor',
  'Not added: the row is not valid.': 'Eklenmedi: satır geçerli değil.',
  'Not added: the project reached its keyword limit.': 'Eklenmedi: proje anahtar kelime sınırına ulaştı.',
  'Not sent: the import stopped before this row.': 'Gönderilmedi: içe aktarma bu satırdan önce durdu.',
  'Not added: the row was not in the expected shape.': 'Eklenmedi: satır beklenen biçimde değildi.',
  'Not added: not a plain keyword of up to 200 characters without “:”.': 'Eklenmedi: “:” içermeyen, en fazla 200 karakterlik düz bir anahtar kelime değil.',
  'Not added: the market or device is not valid.': 'Eklenmedi: pazar veya cihaz geçerli değil.',
  'Not added: the tags are not valid.': 'Eklenmedi: etiketler geçerli değil.',
  'Not added: the target page is not a page of this project’s website without a query string.': 'Eklenmedi: hedef sayfa, bu projenin web sitesinde sorgu dizesi olmayan bir sayfa değil.',
  'Date unknown': 'Tarih bilinmiyor',
};
