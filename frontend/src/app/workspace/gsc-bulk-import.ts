import { Component, computed, EventEmitter, Input, OnChanges, OnDestroy, Output, signal, SimpleChanges } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';

// C06.1c: list a Search Console grant's other properties and import the owned ones as new projects (C06.1a/b API).
export const GSC_IMPORT_STATES = ['importable', 'domain_property', 'already_configured', 'not_site_owner',
  'unverified_or_unknown_permission', 'path_prefix_or_invalid'] as const;
type ImportState = typeof GSC_IMPORT_STATES[number];
type Candidate = { site_url: string; permission_level: string; kind: 'url_prefix' | 'domain';
  origin: string | null; domain: string | null; state: ImportState };
type Listing = { as_of: string; properties: Candidate[]; counts: Record<ImportState, number>; duplicates_merged: number };
type Imported = { project_id: number; name: string; canonical_origin: string; site_url: string;
  property_kind: 'url_prefix' | 'domain'; observed_at: string };
export const GSC_IMPORT_MAX = 20;

const stateLabels: Record<ImportState, string> = {
  importable: 'Ready to import',
  domain_property: 'Domain property: choose an origin',
  already_configured: 'Already in this organization',
  not_site_owner: 'Not an owner',
  unverified_or_unknown_permission: 'Unverified or unknown access',
  path_prefix_or_invalid: 'Path or unsupported property',
};
const stateReasons: Record<ImportState, string> = {
  importable: 'This Google account owns this whole-site property and its origin is not used in this organization yet.',
  domain_property: 'This Google account owns the domain property. Choose the exact website origin the new project should use.',
  already_configured: 'Its origin is already a project origin or alias in this organization.',
  not_site_owner: 'This Google account has full or restricted access, not ownership, so the property cannot be imported.',
  unverified_or_unknown_permission: 'Search Console reports this property as unverified or with an access level this app does not recognize.',
  path_prefix_or_invalid: 'Only whole-site properties such as https://www.example.com/ can be imported; path properties are not supported yet.',
};
const listErrors: Record<string, string> = {
  forbidden: 'Only the person who connected this Google account can list and import its properties, and only as an owner or administrator with a verified email who can create projects.',
  not_found: 'This Google authorization is no longer available in this project. Reload the page.',
  reconnect: 'This Google authorization needs fresh consent. Reconnect Search Console above, then list the properties again.',
  limited: 'Search Console listing is temporarily limited. Try again later.',
  unavailable: 'Search Console is unavailable right now. Nothing was changed; try again later.',
  invalid: 'The Search Console property list could not be read. Nothing was changed; try again later.',
};
const importErrors: Record<string, string> = {
  invalid_selection: 'The selection could not be accepted. Refresh the list and choose again.',
  origin_required: 'Choose a website origin for each selected domain property.',
  origin_outside_domain: 'The origin must be the domain or one of its subdomains.',
  path_prefix_or_invalid: 'Only whole-site properties can be imported.',
  duplicate_origin: 'Each imported project needs a different origin.',
  origin_configured: 'One of the chosen origins is already used in this organization. Refresh the list; nothing was imported.',
  recheck_failed: 'A chosen property is no longer available to this Google account. Refresh the list; nothing was imported.',
  not_site_owner: 'A chosen property is no longer owned by this Google account. Refresh the list; nothing was imported.',
  project_limit: 'The organization has reached its project limit. Choose fewer properties or upgrade; nothing was imported.',
  trial_unavailable: 'Projects cannot be created while the organization has no active trial or plan. Nothing was imported.',
  paid_unavailable: 'Projects cannot be created while the organization plan is inactive. Nothing was imported.',
  billing_review_hold: 'Projects cannot be created while billing is under review. Nothing was imported.',
  capacity: 'The organization cannot create more projects right now. Nothing was imported.',
  forbidden: listErrors['forbidden'],
  not_found: listErrors['not_found'],
  reconnect: listErrors['reconnect'],
  limited: 'Search Console import is temporarily limited. Try again later; nothing was imported.',
  unavailable: 'Search Console is unavailable right now. Nothing was imported; try again later.',
};
const UNKNOWN_OUTCOME = 'The import outcome is unknown. Check the project list before importing again; no automatic retry happens.';
/** Every message held outside the template, for the Turkish completeness check. */
export const GSC_IMPORT_MESSAGES: readonly string[] = [...Object.values(stateLabels), ...Object.values(stateReasons),
  ...Object.values(listErrors), ...Object.values(importErrors), UNKNOWN_OUTCOME,
  'Enter an http or https origin with no path, for example https://www.example.com.'];

@Component({
  selector: 'app-gsc-bulk-import',
  imports: [RouterLink],
  template: `
    <section class="gsc-import" [attr.lang]="uiLanguage()" [attr.aria-labelledby]="titleId()">
      <h3 [id]="titleId()">{{ t("Import other Search Console properties as projects") }}</h3>
      <p class="field-help">{{ t("Lists the other properties this Google account can see. Only the person who connected it can list and import them, as an owner or administrator who can create projects.") }}</p>
      <p class="field-help">{{ t("Owner in Search Console when imported; ownership checks for active features still use the file challenge.") }}</p>
      <div class="cluster">
        <button type="button" class="secondary-button" [disabled]="listBusy() || importBusy()" (click)="list()">
          {{ listing() ? t("Refresh the property list") : t("List Search Console properties") }}</button>
      </div>
      @if (listBusy()) { <p role="status" class="is-loading">{{ t("Asking Search Console for this account's properties.") }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (stale() && listing()) { <p class="field-help">{{ t("This list may be out of date. Refresh it before importing again.") }}</p> }
      @if (listing(); as current) {
        <p class="field-help">{{ t("Listed at") }} <time [attr.datetime]="current.as_of">{{ utc(current.as_of) }}</time>.
          @if (current.duplicates_merged) { {{ current.duplicates_merged }} {{ t("duplicate entries were merged.") }} }</p>
        <ul class="cluster counts" [attr.aria-label]="t('Properties by import state')">
          @for (state of states; track state) {
            @if (current.counts[state]) {
              <li><span class="status-pill" [class.is-success]="state === 'importable'" [class.is-info]="state === 'domain_property'">{{ t(stateLabels[state]) }}: {{ current.counts[state] }}</span></li>
            }
          }
        </ul>
        @if (!selectable().length) {
          <p role="status">{{ t("No property from this Google account can be imported right now.") }}</p>
        } @else {
          <form (submit)="submit($event)" novalidate>
            <fieldset [disabled]="importBusy()">
              <legend>{{ t("Choose the properties to import (up to 20)") }}</legend>
              <ul class="candidates">
                @for (row of selectable(); track row.site_url; let index = $index) {
                  <li class="candidate">
                    <label class="choice">
                      <input type="checkbox" [checked]="isSelected(row)" [disabled]="!isSelected(row) && selectedCount() >= max"
                        (change)="toggle(row, $any($event.target).checked); $any($event.target).checked = isSelected(row)" />
                      <span><span lang="en" class="property">{{ row.origin ?? row.site_url }}</span>
                        <span class="status-pill" [class.is-success]="row.state === 'importable'" [class.is-info]="row.state === 'domain_property'">{{ t(stateLabels[row.state]) }}</span></span>
                    </label>
                    <p class="field-help">{{ t(stateReasons[row.state]) }}</p>
                    @if (row.state === 'domain_property' && isSelected(row)) {
                      <label [for]="fieldId(index)">{{ t("Website origin for the new project") }}</label>
                      <input [id]="fieldId(index)" type="url" inputmode="url" maxlength="2048" autocomplete="off" spellcheck="false"
                        [value]="originValue(row)" (input)="setOrigin(row, $any($event.target).value)"
                        [attr.aria-invalid]="originError(row) ? 'true' : null" [attr.aria-describedby]="fieldId(index) + '-help'" />
                      <p class="field-help" [id]="fieldId(index) + '-help'">{{ t("Use the domain or one of its subdomains, for example") }} <span lang="en">https://www.{{ row.domain }}</span>.</p>
                      @if (originError(row)) { <p class="field-error">{{ t(originError(row)) }}</p> }
                    }
                  </li>
                }
              </ul>
            </fieldset>
            <p class="field-help" aria-live="polite">{{ selectedCount() }} / {{ max }} {{ t("selected") }}</p>
            <button type="submit" [disabled]="importBusy() || !selectedCount() || stale()">{{ t("Import the selected properties as projects") }}</button>
            @if (importBusy()) { <p role="status" class="is-loading">{{ t("Checking each chosen property with Search Console again, then creating the projects. This can take a few seconds per property.") }}</p> }
          </form>
        }
        @if (unavailable().length) {
          <details>
            <summary>{{ t("Properties that cannot be imported") }} ({{ unavailable().length }})</summary>
            <ul class="record-list">
              @for (row of unavailable(); track row.site_url) {
                <li><span lang="en" class="property">{{ row.site_url }}</span> <span class="status-pill">{{ t(stateLabels[row.state]) }}</span>
                  <p class="field-help">{{ t(stateReasons[row.state]) }}</p></li>
              }
            </ul>
          </details>
        }
      }
      @if (imported(); as rows) {
        <div class="alert alert-success" role="status">
          <p class="alert-title">{{ t("Projects created:") }} {{ rows.length }}</p>
          <ul>
            @for (row of rows; track row.project_id) {
              <li><a [routerLink]="['/app/dashboard', organizationId, row.project_id]"><span lang="en">{{ row.name }}</span></a>
                · <span lang="en">{{ row.canonical_origin }}</span>.
                {{ t("Owner in Search Console of") }} <span lang="en">{{ row.canonical_origin }}</span> {{ t("when imported on") }}
                <time [attr.datetime]="row.observed_at">{{ utc(row.observed_at) }}</time>.</li>
            }
          </ul>
          <p>{{ t("Owner in Search Console when imported; ownership checks for active features still use the file challenge.") }}
            {{ t("Only projects were created: no crawl, audit, job or Search Console connection was started. Connect Search Console in each new project separately.") }}</p>
        </div>
      }
    </section>
  `,
  styles: `
    .gsc-import { display: grid; gap: var(--space-3); margin-top: var(--space-4); padding-top: var(--space-4); border-top: 1px solid var(--color-border); }
    h3 { margin: 0; }
    p { margin: 0; }
    .counts, .candidates { margin: 0; padding: 0; list-style: none; }
    fieldset { display: grid; gap: var(--space-3); min-width: 0; margin: 0; padding: 0; border: 0; }
    legend { margin-bottom: var(--space-2); font-weight: var(--weight-semibold); }
    .candidates { display: grid; gap: var(--space-3); }
    .candidate { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .choice { display: flex; align-items: flex-start; gap: var(--space-2); font-weight: var(--weight-semibold); }
    .choice input { margin-top: 0.3rem; flex: none; }
    .choice > span { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
    .property { overflow-wrap: anywhere; }
    .candidate .field-help, .record-list .field-help { margin: 0; }
    input[type="url"] { width: 100%; max-width: 32rem; }
    summary { cursor: pointer; font-weight: var(--weight-semibold); }
    li { overflow-wrap: anywhere; }
  `,
})
export class GscBulkImport implements OnChanges, OnDestroy {
  @Input() organizationId = 0;
  @Input() projectId = 0;
  @Input() grantId = 0;
  @Input() language: 'en' | 'tr' = 'en';
  /** Emitted when the server reports the grant needs reconnecting, so the parent reloads its grant list. */
  @Output() readonly grantChanged = new EventEmitter<void>();

  readonly max = GSC_IMPORT_MAX;
  readonly states = GSC_IMPORT_STATES;
  readonly stateLabels = stateLabels;
  readonly stateReasons = stateReasons;
  readonly listing = signal<Listing | null>(null);
  readonly listBusy = signal(false);
  readonly importBusy = signal(false);
  readonly error = signal('');
  readonly stale = signal(false);
  readonly selected = signal<string[]>([]);
  readonly origins = signal<Record<string, string>>({});
  readonly imported = signal<Imported[] | null>(null);
  readonly selectable = computed(() => (this.listing()?.properties ?? [])
    .filter(row => row.state === 'importable' || row.state === 'domain_property'));
  readonly unavailable = computed(() => (this.listing()?.properties ?? [])
    .filter(row => row.state !== 'importable' && row.state !== 'domain_property'));
  readonly selectedCount = computed(() => this.selected().length);
  private generation = 0;

  constructor(private readonly api: AccountApi) {}

  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(gscImportTurkish, text) : text; }
  titleId() { return `gsc-import-title-${this.grantId}`; }
  fieldId(index: number) { return `gsc-import-${this.grantId}-origin-${index}`; }
  utc(value: string) { return value.slice(0, 16).replace('T', ' ') + ' UTC'; }

  ngOnChanges(changes: SimpleChanges) {
    if (changes['organizationId'] || changes['projectId'] || changes['grantId']) this.reset();
  }
  ngOnDestroy() { this.generation++; }

  private reset() {
    this.generation++;
    this.listing.set(null); this.listBusy.set(false); this.importBusy.set(false); this.error.set('');
    this.stale.set(false); this.selected.set([]); this.origins.set({}); this.imported.set(null);
  }

  private ids() {
    const ids = [this.organizationId, this.projectId, this.grantId];
    return ids.every(id => Number.isSafeInteger(id) && id > 0) ? ids : null;
  }

  isSelected(row: Candidate) { return this.selected().includes(row.site_url); }

  toggle(row: Candidate, checked: boolean) {
    if (this.importBusy() || !this.selectable().includes(row) || typeof checked !== 'boolean') return;
    const current = this.selected().filter(item => item !== row.site_url);
    if (checked && current.length >= GSC_IMPORT_MAX) return;
    this.selected.set(checked ? [...current, row.site_url] : current);
    if (checked && row.state === 'domain_property' && !(row.site_url in this.origins())) {
      this.origins.set({ ...this.origins(), [row.site_url]: `https://${row.domain}` });
    }
    this.error.set('');
  }

  originValue(row: Candidate) { return this.origins()[row.site_url] ?? ''; }

  setOrigin(row: Candidate, value: string) {
    if (this.importBusy() || row.state !== 'domain_property' || typeof value !== 'string') return;
    this.origins.set({ ...this.origins(), [row.site_url]: value.slice(0, 2048) });
    this.error.set('');
  }

  /** The origin key of a selected row, or an error text key. */
  private resolve(row: Candidate): { origin: string } | { error: string } {
    if (row.state !== 'domain_property') return { origin: row.origin ?? '' };
    return domainOrigin(this.originValue(row), row.domain ?? '');
  }

  originError(row: Candidate) {
    const resolved = this.resolve(row);
    if ('error' in resolved) return resolved.error;
    const chosen = this.chosenRows().filter(item => item !== row).map(item => this.resolve(item));
    return chosen.some(item => 'origin' in item && item.origin === resolved.origin)
      ? 'Each imported project needs a different origin.' : '';
  }

  private chosenRows() {
    const selected = this.selected();
    return this.selectable().filter(row => selected.includes(row.site_url));
  }

  async list() {
    const ids = this.ids();
    if (this.listBusy() || this.importBusy()) return;
    this.reset();
    if (!ids) { this.error.set(listErrors['not_found']); return; }
    const [organization, project, grant] = ids, generation = this.generation;
    this.listBusy.set(true);
    try {
      const result = await this.api.googleImportCandidates(organization, project, grant);
      if (generation !== this.generation) return;
      if (result.status === 200) {
        const listing = readListing(result.body, project, grant);
        if (!listing) throw new Error('invalid');
        this.listing.set(listing);
        return;
      }
      this.error.set(listErrors[this.failure(result.status, errorCode(result.body))] ?? listErrors['unavailable']);
    } catch {
      if (generation === this.generation) this.error.set(listErrors['invalid']);
    } finally {
      if (generation === this.generation) this.listBusy.set(false);
    }
  }

  async submit(event: Event) {
    event.preventDefault();
    const ids = this.ids(), rows = this.chosenRows();
    if (!ids || this.importBusy() || this.listBusy() || this.stale() || !rows.length || rows.length > GSC_IMPORT_MAX) return;
    const properties: ({ site_url: string } | { site_url: string; origin: string })[] = [];
    for (const row of rows) {
      const problem = this.originError(row);
      if (problem) { this.error.set(problem); return; }
      const resolved = this.resolve(row) as { origin: string };
      properties.push(row.state === 'domain_property' ? { site_url: row.site_url, origin: resolved.origin } : { site_url: row.site_url });
    }
    const [organization, project, grant] = ids, generation = this.generation;
    this.importBusy.set(true); this.error.set(''); this.imported.set(null);
    try {
      const result = await this.api.importGoogleProperties(organization, project, grant, properties);
      if (generation !== this.generation) return;
      if (result.status === 201) {
        const imported = readImport(result.body, project, grant, properties.length);
        if (!imported) throw new Error('invalid');
        this.imported.set(imported); this.listing.set(null); this.selected.set([]); this.origins.set({});
        return;
      }
      const code = errorCode(result.body);
      const key = this.failure(result.status, code);
      if (!key) throw new Error('unknown');
      // Every recognized refusal is all-or-nothing: nothing was created, but the listed states may be stale.
      this.stale.set(true);
      this.error.set(importErrors[key] ?? importErrors['unavailable']);
    } catch {
      if (generation === this.generation) {
        this.stale.set(true); this.error.set(UNKNOWN_OUTCOME);
      }
    } finally {
      if (generation === this.generation) this.importBusy.set(false);
    }
  }

  /** Maps a refusal to a message key; '' for an unrecognized status (the outcome is then unknown). */
  private failure(status: number, code: string): string {
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status === 429) return 'limited';
    if (status === 503) return 'unavailable';
    if (status === 400) return code in importErrors ? code : 'invalid_selection';
    if (status === 409) {
      if (code === 'reconnect_required' || code === 'grant_not_active') { this.grantChanged.emit(); return 'reconnect'; }
      return code in importErrors ? code : 'capacity';
    }
    return '';
  }
}

/** Client-side check of a domain property's chosen origin; the server re-validates. */
export function domainOrigin(value: string, domain: string): { origin: string } | { error: string } {
  const invalid = { error: 'Enter an http or https origin with no path, for example https://www.example.com.' };
  if (!domain) return invalid;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return invalid; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash || /[?#]/.test(value.trim())) return invalid;
  const host = url.hostname;
  if (host !== domain && !host.endsWith('.' + domain)) {
    return { error: 'The origin must be the domain or one of its subdomains.' };
  }
  return { origin: url.origin };
}

function errorCode(body: Record<string, unknown>): string {
  const errors = body?.['errors'];
  const first = Array.isArray(errors) ? errors[0] : null;
  const code = first && typeof first === 'object' ? (first as Record<string, unknown>)['code'] : null;
  return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : '';
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function readListing(body: Record<string, unknown>, project: number, grant: number): Listing | null {
  const properties = body['properties'], counts = body['counts'];
  if (body['method'] !== 'gsc-bulk-import-candidates-v1' || body['project_id'] !== project || body['grant_id'] !== grant
    || body['live_verified'] !== false || !text(body['as_of'], 64) || !Array.isArray(properties) || properties.length > 500
    || !Number.isSafeInteger(body['duplicates_merged']) || Number(body['duplicates_merged']) < 0
    || !counts || typeof counts !== 'object' || Array.isArray(counts)) return null;
  const rows: Candidate[] = [];
  for (const item of properties as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const state = row['state'] as ImportState;
    if (!text(row['site_url'], 512) || typeof row['permission_level'] !== 'string' || row['permission_level'].length > 64
      || (row['kind'] !== 'url_prefix' && row['kind'] !== 'domain') || !GSC_IMPORT_STATES.includes(state)
      || (row['origin'] !== null && !text(row['origin'], 2048)) || (row['domain'] !== null && !text(row['domain'], 253))
      || (state === 'importable' && (row['kind'] !== 'url_prefix' || row['origin'] === null))
      || (state === 'domain_property' && (row['kind'] !== 'domain' || row['domain'] === null))) return null;
    rows.push({ site_url: row['site_url'] as string, permission_level: row['permission_level'], kind: row['kind'],
      origin: row['origin'] as string | null, domain: row['domain'] as string | null, state });
  }
  if (new Set(rows.map(row => row.site_url)).size !== rows.length) return null;
  const tally = {} as Record<ImportState, number>;
  for (const state of GSC_IMPORT_STATES) {
    const value = (counts as Record<string, unknown>)[state];
    if (value !== rows.filter(row => row.state === state).length) return null;
    tally[state] = value as number;
  }
  return { as_of: body['as_of'] as string, properties: rows, counts: tally, duplicates_merged: body['duplicates_merged'] as number };
}

function readImport(body: Record<string, unknown>, project: number, grant: number, expected: number): Imported[] | null {
  const imported = body['imported'];
  if (body['method'] !== 'gsc-bulk-import-v1' || body['project_id'] !== project || body['grant_id'] !== grant
    || body['live_verified'] !== false || !Array.isArray(imported) || imported.length !== expected) return null;
  const rows: Imported[] = [];
  for (const item of imported as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (!Number.isSafeInteger(row['project_id']) || Number(row['project_id']) <= 0 || !text(row['name'], 160)
      || !text(row['canonical_origin'], 2048) || !text(row['site_url'], 512) || !text(row['observed_at'], 64)
      || (row['property_kind'] !== 'url_prefix' && row['property_kind'] !== 'domain') || row['permission_level'] !== 'siteOwner') return null;
    rows.push({ project_id: row['project_id'] as number, name: row['name'] as string, canonical_origin: row['canonical_origin'] as string,
      site_url: row['site_url'] as string, property_kind: row['property_kind'], observed_at: row['observed_at'] as string });
  }
  return rows;
}

export const gscImportTurkish: Readonly<Record<string, string>> = {
  'Import other Search Console properties as projects': 'Diğer Search Console mülklerini proje olarak içe aktarın',
  'Lists the other properties this Google account can see. Only the person who connected it can list and import them, as an owner or administrator who can create projects.':
    'Bu Google hesabının görebildiği diğer mülkleri listeler. Bunları yalnızca hesabı bağlayan kişi, proje oluşturabilen bir sahip veya yönetici olarak listeleyip içe aktarabilir.',
  'Owner in Search Console when imported; ownership checks for active features still use the file challenge.':
    'İçe aktarıldığı anda Search Console\'da sahip; etkin özelliklerin sahiplik kontrolleri yine dosya doğrulamasını kullanır.',
  'Refresh the property list': 'Mülk listesini yenile',
  'List Search Console properties': 'Search Console mülklerini listele',
  "Asking Search Console for this account's properties.": 'Bu hesabın mülkleri Search Console\'dan isteniyor.',
  'This list may be out of date. Refresh it before importing again.': 'Bu liste güncel olmayabilir. Yeniden içe aktarmadan önce yenileyin.',
  'Listed at': 'Listelenme zamanı',
  'duplicate entries were merged.': 'yinelenen kayıt birleştirildi.',
  'Properties by import state': 'İçe aktarma durumuna göre mülkler',
  'No property from this Google account can be imported right now.': 'Bu Google hesabındaki hiçbir mülk şu anda içe aktarılamıyor.',
  'Choose the properties to import (up to 20)': 'İçe aktarılacak mülkleri seçin (en fazla 20)',
  'Website origin for the new project': 'Yeni projenin web sitesi kaynağı (origin)',
  'Use the domain or one of its subdomains, for example': 'Alan adını veya alt alan adlarından birini kullanın, örneğin',
  'selected': 'seçildi',
  'Import the selected properties as projects': 'Seçili mülkleri proje olarak içe aktar',
  'Checking each chosen property with Search Console again, then creating the projects. This can take a few seconds per property.':
    'Seçilen her mülk Search Console ile yeniden kontrol ediliyor, ardından projeler oluşturuluyor. Bu, mülk başına birkaç saniye sürebilir.',
  'Properties that cannot be imported': 'İçe aktarılamayan mülkler',
  'Projects created:': 'Oluşturulan projeler:',
  'Owner in Search Console of': 'Search Console\'da sahibi olunan kaynak:',
  'when imported on': 'içe aktarma zamanı:',
  'Only projects were created: no crawl, audit, job or Search Console connection was started. Connect Search Console in each new project separately.':
    'Yalnızca projeler oluşturuldu: tarama, denetim, iş veya Search Console bağlantısı başlatılmadı. Her yeni projede Search Console\'u ayrıca bağlayın.',
  'Ready to import': 'İçe aktarılmaya hazır',
  'Domain property: choose an origin': 'Alan adı mülkü: bir kaynak seçin',
  'Already in this organization': 'Bu kuruluşta zaten var',
  'Not an owner': 'Sahip değil',
  'Unverified or unknown access': 'Doğrulanmamış veya bilinmeyen erişim',
  'Path or unsupported property': 'Yol veya desteklenmeyen mülk',
  'This Google account owns this whole-site property and its origin is not used in this organization yet.':
    'Bu Google hesabı, tüm siteyi kapsayan bu mülkün sahibi ve kaynağı bu kuruluşta henüz kullanılmıyor.',
  'This Google account owns the domain property. Choose the exact website origin the new project should use.':
    'Bu Google hesabı alan adı mülkünün sahibi. Yeni projenin kullanacağı tam web sitesi kaynağını seçin.',
  'Its origin is already a project origin or alias in this organization.': 'Kaynağı bu kuruluşta zaten bir proje kaynağı veya diğer adı.',
  'This Google account has full or restricted access, not ownership, so the property cannot be imported.':
    'Bu Google hesabının sahipliği değil, tam veya kısıtlı erişimi var; bu yüzden mülk içe aktarılamaz.',
  'Search Console reports this property as unverified or with an access level this app does not recognize.':
    'Search Console bu mülkü doğrulanmamış veya bu uygulamanın tanımadığı bir erişim düzeyiyle bildiriyor.',
  'Only whole-site properties such as https://www.example.com/ can be imported; path properties are not supported yet.':
    'Yalnızca https://www.example.com/ gibi tüm siteyi kapsayan mülkler içe aktarılabilir; yol mülkleri henüz desteklenmiyor.',
  'Only the person who connected this Google account can list and import its properties, and only as an owner or administrator with a verified email who can create projects.':
    'Bu Google hesabının mülklerini yalnızca hesabı bağlayan kişi listeleyip içe aktarabilir; bunun için doğrulanmış e-postası olan ve proje oluşturabilen bir sahip veya yönetici olması gerekir.',
  'This Google authorization is no longer available in this project. Reload the page.': 'Bu Google yetkilendirmesi artık bu projede kullanılamıyor. Sayfayı yeniden yükleyin.',
  'This Google authorization needs fresh consent. Reconnect Search Console above, then list the properties again.':
    'Bu Google yetkilendirmesi için yeniden onay gerekiyor. Yukarıdan Search Console\'u yeniden bağlayın, ardından mülkleri tekrar listeleyin.',
  'Search Console listing is temporarily limited. Try again later.': 'Search Console listelemesi geçici olarak sınırlandı. Daha sonra tekrar deneyin.',
  'Search Console is unavailable right now. Nothing was changed; try again later.': 'Search Console şu anda kullanılamıyor. Hiçbir şey değiştirilmedi; daha sonra tekrar deneyin.',
  'The Search Console property list could not be read. Nothing was changed; try again later.': 'Search Console mülk listesi okunamadı. Hiçbir şey değiştirilmedi; daha sonra tekrar deneyin.',
  'The selection could not be accepted. Refresh the list and choose again.': 'Seçim kabul edilemedi. Listeyi yenileyip tekrar seçin.',
  'Choose a website origin for each selected domain property.': 'Seçilen her alan adı mülkü için bir web sitesi kaynağı seçin.',
  'The origin must be the domain or one of its subdomains.': 'Kaynak, alan adının kendisi veya alt alan adlarından biri olmalıdır.',
  'Only whole-site properties can be imported.': 'Yalnızca tüm siteyi kapsayan mülkler içe aktarılabilir.',
  'Each imported project needs a different origin.': 'İçe aktarılan her projenin farklı bir kaynağı olmalıdır.',
  'One of the chosen origins is already used in this organization. Refresh the list; nothing was imported.':
    'Seçilen kaynaklardan biri bu kuruluşta zaten kullanılıyor. Listeyi yenileyin; hiçbir şey içe aktarılmadı.',
  'A chosen property is no longer available to this Google account. Refresh the list; nothing was imported.':
    'Seçilen bir mülk artık bu Google hesabı için kullanılamıyor. Listeyi yenileyin; hiçbir şey içe aktarılmadı.',
  'A chosen property is no longer owned by this Google account. Refresh the list; nothing was imported.':
    'Seçilen bir mülkün sahibi artık bu Google hesabı değil. Listeyi yenileyin; hiçbir şey içe aktarılmadı.',
  'The organization has reached its project limit. Choose fewer properties or upgrade; nothing was imported.':
    'Kuruluş proje sınırına ulaştı. Daha az mülk seçin veya planınızı yükseltin; hiçbir şey içe aktarılmadı.',
  'Projects cannot be created while the organization has no active trial or plan. Nothing was imported.':
    'Kuruluşun etkin bir deneme sürümü veya planı olmadığı sürece proje oluşturulamaz. Hiçbir şey içe aktarılmadı.',
  'Projects cannot be created while the organization plan is inactive. Nothing was imported.':
    'Kuruluşun planı etkin değilken proje oluşturulamaz. Hiçbir şey içe aktarılmadı.',
  'Projects cannot be created while billing is under review. Nothing was imported.':
    'Faturalandırma incelemedeyken proje oluşturulamaz. Hiçbir şey içe aktarılmadı.',
  'The organization cannot create more projects right now. Nothing was imported.': 'Kuruluş şu anda daha fazla proje oluşturamıyor. Hiçbir şey içe aktarılmadı.',
  'Search Console import is temporarily limited. Try again later; nothing was imported.': 'Search Console içe aktarması geçici olarak sınırlandı. Daha sonra tekrar deneyin; hiçbir şey içe aktarılmadı.',
  'Search Console is unavailable right now. Nothing was imported; try again later.': 'Search Console şu anda kullanılamıyor. Hiçbir şey içe aktarılmadı; daha sonra tekrar deneyin.',
  'The import outcome is unknown. Check the project list before importing again; no automatic retry happens.':
    'İçe aktarma sonucu bilinmiyor. Yeniden içe aktarmadan önce proje listesini kontrol edin; otomatik yeniden deneme yapılmaz.',
  'Enter an http or https origin with no path, for example https://www.example.com.':
    'Yol içermeyen bir http veya https kaynağı girin, örneğin https://www.example.com.',
};
