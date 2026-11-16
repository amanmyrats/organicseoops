import { reviewedText } from '../translation-review';
import { Component, DestroyRef, HostListener, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';

type Connector = { id: number; name: string; site_url: string; api_host: string; languages: string[]; default_author: string;
  revision: number; verified_at: string | null; assigned_at: string; status: string };
type Approved = { id: number; item_id: number; revision: number; title: string; kind: string; meta_description: string; approved_at: string };
type Publication = { id: number; connector_id: number; connector_name: string; site_url: string; content_revision_id: number;
  item_id: number; title: string; source_language: string; canonical_slug: string; state: string; error_category: string;
  remote_errors: string[]; provider_post_id: number | null; admin_link: string | null; translation_readiness: Record<string, Readiness>;
  document_sha256: string; created_at: string; sent_at: string | null; completed_at: string | null; can_reconcile: boolean };
type Overview = { project_id: number; enabled: boolean; can_approve: boolean; connectors: Connector[]; approved_revisions: Approved[];
  publications: Publication[]; next_before: number | null };
type Readiness = { status: string; missing: number };
type Section = { order: number; section_type: 'text' | 'faq'; translations: { heading: string; body?: string }[];
  faqs?: { translations: { question: string }[] }[] };
type Check = { code: string; ok: boolean; value: number };
type Package = { language: string; slugs: Record<string, string>; short_description: string; seo_title: string; author: string };
type Prepared = { connector_id: number; revision_id: number; document: { translations: { language: string; slug: string; title?: string }[];
  sections: Section[] }; document_sha256: string; checks: Check[]; package: Package };
type Validation = Prepared & { valid: boolean; errors: string[]; translation_readiness: Record<string, Readiness> };

const STATES: Record<string, [string, string]> = {
  queued: ['Queued · nothing sent yet', 'is-info'], sending: ['Sending', 'is-info'], succeeded: ['Draft created on the website', 'is-success'],
  outcome_unknown: ['Outcome unknown · reconcile', 'is-warning'], failed: ['Not created', 'is-danger'],
  reconciled_found: ['Reconciled · draft found', 'is-success'], reconciled_absent: ['Reconciled · no draft', ''],
};
const STATUSES: Record<string, [string, string, string]> = {
  ready: ['Ready', 'is-success', 'Approved articles can be sent to this website as drafts.'],
  site_origin_unverified: ['Verify site ownership', 'is-warning', 'Verify ownership of this website origin in project setup before sending drafts.'],
  connector_unverified: ['Awaiting platform check', 'is-warning', 'The platform administrator still needs to verify this connector.'],
  connector_disabled: ['Disabled', '', 'The platform administrator disabled this connector.'],
};
const CHECKS: Record<string, string> = {
  seo_title_length: 'SEO title is 30–60 characters', seo_description_length: 'Meta description is 70–160 characters',
  faq_present: 'Includes a FAQ section', internal_link_present: 'Links to pages on your own site',
  external_links: 'Keeps external links to a useful few (12 or fewer)', word_count: 'Has at least 300 words',
  section_count: 'Has at least 3 sections',
};
const LANGUAGE_NAMES: Record<string, string> = { en: 'English', de: 'German', ru: 'Russian', tr: 'Turkish' };

export function slugify(value: string) {
  const folded = value.toLowerCase().replace(/ß/g, 'ss').replace(/ı/g, 'i').normalize('NFKD').replace(/[̀-ͯ]/g, '');
  return folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120).replace(/-+$/, '');
}

@Component({
  selector: 'app-project-site-api',
  imports: [RouterLink],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="site-api-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Publishing") }}</span>
        <h1 id="site-api-title">{{ t("Website API publishing") }}</h1>
        <p class="lead">{{ t("Send a human-approved article to your own website's blog API as a draft, with every language's URL reserved. You review and publish it in your website's admin; nothing goes live from here.") }}</p>
      </header>
      @if (error()) { <p role="alert" class="alert alert-danger" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" class="alert alert-success" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading website connectors and draft history.") }}</p>
      }
      @if (overview(); as data) {
        <section class="stack" aria-labelledby="site-api-connectors-title">
          <div class="cluster">
            <h2 id="site-api-connectors-title">{{ t("Assigned websites") }}</h2>
            <span class="status-pill" [class.is-success]="data.enabled" [class.is-warning]="!data.enabled">{{ data.enabled ? t("Publishing enabled") : t("Publishing off until live verification") }}</span>
          </div>
          @if (!data.enabled) {
            <div class="alert alert-warning"><strong class="alert-title">{{ t("Pending confirmation") }}</strong>{{ t("The platform operator has not enabled website API publishing yet. You can still prepare and preview documents; checks with the website and drafts are refused.") }}</div>
          }
          <ul class="connection-grid">@for (connector of data.connectors; track connector.id) {
            <li class="card connection-card">
              <div class="connection-card-head"><h3>{{ connector.name }}</h3><span class="status-pill" [class]="'status-pill ' + statusClass(connector.status)">{{ t(statusLabel(connector.status)) }}</span></div>
              <p lang=""><strong>{{ connector.site_url }}</strong></p>
              <p class="muted">{{ t("API host") }} <span lang="">{{ connector.api_host }}</span></p>
              <p class="cluster">@for (code of connector.languages; track code) { <span class="badge">{{ languageName(code) }}</span> }</p>
              <p class="field-help">{{ t(statusHelp(connector.status)) }}</p>
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No website connector assigned") }}</strong><span>{{ t("A platform administrator connects your website's blog API and assigns it to your organization. Ask support to set it up.") }}</span></li>
          }</ul>
        </section>

        <details class="card format-help">
          <summary>{{ t("How to format an article for the website") }}</summary>
          <ul>
            <li><code>## Heading</code> — {{ t("starts a section; the article must begin with one.") }}</li>
            <li><code>### Subheading</code> — {{ t("a smaller heading inside a section.") }}</li>
            <li><code>- item</code> / <code>1. item</code> — {{ t("bullet or numbered lists.") }}</li>
            <li><code>&gt; Important: …</code> — {{ t("a highlighted note.") }}</li>
            <li><code>**bold**</code>, <code>*italic*</code>, <code>[label](https://…)</code> {{ t("or") }} <code>[label](/page)</code> — {{ t("emphasis and links.") }}</li>
            <li><code>Q: …</code> / <code>A: …</code> — {{ t("a section of questions and answers becomes the FAQ section.") }}</li>
          </ul>
          <p class="field-help">{{ t("Everything else is sent as plain text. Remove the AI draft labels and verify every fact before approving.") }}</p>
        </details>

        @if (readyConnectors().length) {
          <section class="stack" aria-labelledby="site-api-approved-title">
            <h2 id="site-api-approved-title">{{ t("Approved articles") }}</h2>
            <ul class="record-list">@for (item of data.approved_revisions; track item.id) {
              <li class="stack">
                <div class="cluster"><strong>{{ item.title }}</strong><span class="badge">{{ item.kind === 'refresh' ? t("Refresh") : t("Blog article") }}</span><span class="muted">{{ t("revision") }} {{ item.revision }} · {{ t("approved") }} {{ item.approved_at }}</span></div>
                <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy()" (click)="select(item)" [attr.aria-label]="t('Prepare for the website') + ': ' + item.title">{{ t("Prepare for the website") }}</button></div>
              </li>
            } @empty {
              <li class="empty-state"><strong>{{ t("Nothing approved yet") }}</strong><span>{{ t("Approve the latest revision of a blog article in the content studio first.") }}</span></li>
            }</ul>
          </section>
        }

        @if (selected(); as item) {
          <form class="card stack" (submit)="showPreview($event)" (input)="formChanged()" aria-labelledby="site-api-form-title">
            <span class="eyebrow">{{ t("Prepare") }}</span>
            <h2 id="site-api-form-title">{{ item.title }}</h2>
            <div class="form-grid">
              <div class="field">
                <label for="site-api-connector">{{ t("Website") }}</label>
                <select id="site-api-connector" name="connector_id" (change)="connectorChanged($event)">
                  @for (connector of readyConnectors(); track connector.id) { <option [value]="connector.id" [selected]="connector.id === connectorId()">{{ connector.name }} · {{ connector.site_url }}</option> }
                </select>
              </div>
              <div class="field">
                <label for="site-api-language">{{ t("Article language") }}</label>
                <select id="site-api-language" name="language">
                  @for (code of languages(); track code) { <option [value]="code" [selected]="code === 'en'">{{ languageName(code) }}</option> }
                </select>
                <p class="field-help">{{ t("The approved text is in this language. Other languages are reserved by URL and translated later on the website.") }}</p>
              </div>
            </div>
            <fieldset class="stack">
              <legend>{{ t("Web address (slug) for each language") }}</legend>
              <p class="field-help">{{ t("Lowercase Latin letters, digits and hyphens. Use a natural phrase in each language, not the English slug with a suffix.") }}</p>
              <div class="form-grid">@for (code of languages(); track code) {
                <div class="field">
                  <label [for]="'site-api-slug-' + code">{{ languageName(code) }}</label>
                  <input [id]="'site-api-slug-' + code" [name]="'slug_' + code" required maxlength="250" pattern="[a-z0-9]+(-[a-z0-9]+)*" autocomplete="off" [value]="code === 'en' ? suggestedSlug() : ''">
                </div>
              }</div>
            </fieldset>
            <label for="site-api-short">{{ t("Short description (preview cards)") }}</label>
            <textarea id="site-api-short" name="short_description" required maxlength="500" rows="3" [value]="item.meta_description"></textarea>
            <div class="form-grid">
              <div class="field">
                <label for="site-api-seo-title">{{ t("SEO title") }}</label>
                <input id="site-api-seo-title" name="seo_title" required maxlength="255" [value]="item.title">
              </div>
              <div class="field">
                <label for="site-api-author">{{ t("Author shown on the website") }}</label>
                <input id="site-api-author" name="author" maxlength="120" [value]="defaultAuthor()">
              </div>
            </div>
            <p class="field-help">{{ t("The approved meta description becomes the SEO description. Category and tags are chosen later in the website admin.") }}</p>
            <div class="button-row">
              <button type="submit" [disabled]="busy()">{{ t("Preview document") }}</button>
              <button type="button" class="secondary-button" (click)="closeForm()">{{ t("Cancel") }}</button>
            </div>
          </form>
        }

        @if (prepared(); as result) {
          <section class="card stack" aria-labelledby="site-api-preview-title" aria-live="polite">
            <span class="eyebrow">{{ t("Preview") }}</span>
            <h2 id="site-api-preview-title">{{ result.document.translations[0].title }}</h2>
            <h3>{{ t("On-page checks") }}</h3>
            <ul class="check-list">@for (check of result.checks; track check.code) {
              <li [class.is-ok]="check.ok"><span class="check-mark" aria-hidden="true">{{ check.ok ? '✓' : '!' }}</span>
                <span>{{ t(checkLabel(check.code)) }} <span class="muted">({{ check.value }})</span><span class="visually-hidden"> — {{ check.ok ? t("passed") : t("needs attention") }}</span></span></li>
            }</ul>
            <h3>{{ t("Sections") }}</h3>
            <ol class="outline">@for (section of result.document.sections; track section.order) {
              <li><strong>{{ section.translations[0].heading }}</strong>
                <span class="badge">{{ section.section_type === 'faq' ? t("FAQ") + ' · ' + (section.faqs?.length ?? 0) : t("Text") }}</span></li>
            }</ol>
            <h3>{{ t("Reserved addresses") }}</h3>
            <ul class="slug-list">@for (row of result.document.translations; track row.language) {
              <li><span class="badge">{{ languageName(row.language) }}</span> <code lang="">{{ row.slug }}</code></li>
            }</ul>
            <p class="muted">{{ t("Document digest") }} <code>{{ result.document_sha256.slice(0, 16) }}…</code></p>
            @if (validation(); as checked) {
              @if (checked.valid) {
                <div class="alert alert-success"><strong class="alert-title">{{ t("The website accepts this document") }}</strong>{{ t("Nothing was saved by this check.") }}
                  <span class="cluster readiness">@for (entry of readinessEntries(checked.translation_readiness); track entry[0]) { <span class="badge">{{ languageName(entry[0]) }}: {{ t(entry[1].status) }}</span> }</span></div>
              } @else {
                <div class="alert alert-danger"><strong class="alert-title">{{ t("The website rejected this document") }}</strong>
                  <ul>@for (line of checked.errors; track $index) { <li lang="">{{ line }}</li> } @empty { <li>{{ t("No details were returned.") }}</li> }</ul></div>
              }
            }
            @if (overview()?.can_approve) {
              <div class="button-row">
                <button type="button" class="secondary-button" [disabled]="busy() || !overview()?.enabled" (click)="validate()">{{ t("Check with the website (saves nothing)") }}</button>
                <button type="button" [disabled]="busy() || !overview()?.enabled" (click)="publish()">{{ t("Create draft on the website") }}</button>
              </div>
            } @else {
              <p class="field-help">{{ t("Only project approvers can check with the website or create drafts.") }}</p>
            }
          </section>
        }

        <section class="stack" aria-labelledby="site-api-history-title">
          <h2 id="site-api-history-title">{{ t("Draft history") }}</h2>
          <ul class="record-list">@for (row of data.publications; track row.id) {
            <li class="stack">
              <div class="cluster">
                <strong>{{ row.title }}</strong>
                <span [class]="'status-pill ' + stateClass(row.state)">{{ t(stateLabel(row.state)) }}</span>
                <span class="badge">{{ languageName(row.source_language) }}</span>
              </div>
              <p class="muted"><span lang="">{{ row.connector_name }} · {{ row.site_url }}</span> · <code lang="">{{ row.canonical_slug }}</code> · {{ t("requested") }} {{ row.created_at }}@if (row.completed_at) { · {{ t("completed") }} {{ row.completed_at }} }</p>
              @if (row.provider_post_id) {
                <p>{{ t("Website post") }} {{ row.provider_post_id }}@if (row.admin_link) { · <a [href]="row.admin_link" target="_blank" rel="noopener noreferrer">{{ t("Review in website admin (new tab)") }}</a> }</p>
              }
              @if (row.error_category) { <p class="muted">{{ t("Recorded result:") }} {{ row.error_category }}</p> }
              @if (row.remote_errors.length) { <ul class="muted">@for (line of row.remote_errors; track $index) { <li lang="">{{ line }}</li> }</ul> }
              @if (row.state === 'outcome_unknown') {
                <p class="alert alert-warning">{{ t("The website may or may not have created this draft. Another attempt for this article is blocked until the website is searched for its address.") }}</p>
                @if (data.can_approve && row.can_reconcile) {
                  <div class="button-row"><button type="button" [disabled]="busy()" (click)="reconcile(row.id)">{{ t("Search the website and reconcile") }}</button></div>
                } @else if (!row.can_reconcile) { <p class="muted">{{ t("Reconciliation opens two minutes after sending. Refresh then.") }}</p> }
              }
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No drafts sent yet") }}</strong><span>{{ t("Drafts created on your website from this project appear here.") }}</span></li>
          }</ul>
          <div class="pagination">
            @if (before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load()">{{ t("Newest") }}</button> }
            @if (data.next_before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older") }}</button> }
          </div>
        </section>
      }
      <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh") }}</button></div>
    </section>`,
  styles: `section, form { overflow-wrap: anywhere; } .card h2, .card h3 { margin: 0; }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: var(--space-4); }
    .field { display: grid; gap: var(--space-1); align-content: start; } .field > * { margin: 0; }
    fieldset { border: 1px solid var(--color-border); border-radius: var(--radius-md); padding: var(--space-4); margin: 0; }
    .format-help summary { cursor: pointer; font-weight: var(--weight-semibold); }
    .format-help ul { display: grid; gap: var(--space-2); margin: var(--space-3) 0; padding-left: var(--space-5); }
    .check-list, .slug-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .check-list li { display: flex; gap: var(--space-2); align-items: baseline; }
    .check-mark { display: inline-grid; place-items: center; flex: none; width: 1.5rem; height: 1.5rem; border-radius: 999px;
      font-weight: var(--weight-semibold); background: var(--color-warning-soft); color: var(--color-warning); border: 1px solid var(--color-warning-border); }
    .check-list li.is-ok .check-mark { background: var(--color-success-soft); color: var(--color-success); border-color: var(--color-success-border); }
    .outline { display: grid; gap: var(--space-2); margin: 0; padding-left: var(--space-5); }
    .outline li > * + * { margin-left: var(--space-2); } .readiness { margin-top: var(--space-2); }`,
})
export class ProjectSiteApi implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  textLanguage(text: string) { return Object.hasOwn(siteApiTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(siteApiTurkish, text) : text; }
  stateLabel(state: string) { return STATES[state]?.[0] ?? state; }
  stateClass(state: string) { return STATES[state]?.[1] ?? ''; }
  statusLabel(status: string) { return STATUSES[status]?.[0] ?? status; }
  statusClass(status: string) { return STATUSES[status]?.[1] ?? ''; }
  statusHelp(status: string) { return STATUSES[status]?.[2] ?? ''; }
  checkLabel(code: string) { return CHECKS[code] ?? code; }
  languageName(code: string) { return this.t(LANGUAGE_NAMES[code] ?? code.toUpperCase()); }
  readinessEntries(value: Record<string, Readiness>) { return Object.entries(value); }
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  private readonly requestKeys = new Map<string, string>();
  readonly overview = signal<Overview | null>(null); readonly selected = signal<Approved | null>(null);
  readonly connectorId = signal(0); readonly prepared = signal<Prepared | null>(null); readonly validation = signal<Validation | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  readonly readyConnectors = computed(() => this.overview()?.connectors.filter((row) => row.status === 'ready') ?? []);
  readonly connector = computed(() => this.readyConnectors().find((row) => row.id === this.connectorId()) ?? null);
  readonly languages = computed(() => this.connector()?.languages ?? []);
  readonly defaultAuthor = computed(() => this.connector()?.default_author ?? '');
  readonly suggestedSlug = computed(() => slugify(this.selected()?.title ?? ''));
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Website API publishing')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.requestKeys.clear();
      this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId'));
      void this.load();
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
    ++this.generation; this.overview.set(null); this.selected.set(null); this.prepared.set(null); this.validation.set(null);
    this.busy.set(false); this.loading.set(false); this.error.set(''); this.message.set('');
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh to recheck access.'); }
  }
  private validConnector(value: unknown): value is Connector {
    const row = value as Connector;
    return !!row && typeof row === 'object' && Number.isSafeInteger(row.id) && row.id > 0 && typeof row.name === 'string'
      && typeof row.site_url === 'string' && row.site_url.startsWith('https://') && Array.isArray(row.languages)
      && row.languages.every((code) => typeof code === 'string' && /^[a-z]{2}$/.test(code)) && Number.isSafeInteger(row.revision)
      && typeof row.status === 'string';
  }
  private validPublication(value: unknown): value is Publication {
    const row = value as Publication;
    return !!row && typeof row === 'object' && Number.isSafeInteger(row.id) && row.id > 0 && typeof row.title === 'string'
      && typeof row.state === 'string' && typeof row.canonical_slug === 'string' && Array.isArray(row.remote_errors)
      && row.remote_errors.every((line) => typeof line === 'string')
      && (row.admin_link === null || typeof row.admin_link === 'string' && row.admin_link.startsWith('https://'))
      && typeof row.can_reconcile === 'boolean';
  }
  private validPrepared(value: unknown): value is Prepared {
    const row = value as Prepared;
    return !!row && typeof row === 'object' && typeof row.document_sha256 === 'string' && /^[0-9a-f]{64}$/.test(row.document_sha256)
      && !!row.document && Array.isArray(row.document.translations) && row.document.translations.length > 0
      && Array.isArray(row.document.sections) && row.document.sections.every((section) => Array.isArray(section.translations)
        && typeof section.translations[0]?.heading === 'string')
      && Array.isArray(row.checks) && row.checks.every((check) => typeof check.code === 'string' && typeof check.ok === 'boolean');
  }
  async load(before: number | null = null) {
    if (document.hidden || this.destroy.destroyed) { this.clear(); return; }
    if (![this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      this.clear(); this.error.set('Choose a valid organization and project.'); return;
    }
    this.clear(); this.before = before; const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.siteApiOverview(this.organizationId, this.projectId, before);
      if (!this.current(generation)) return;
      const data = response.body as unknown as Overview;
      if (response.status !== 200 || data.project_id !== this.projectId || typeof data.enabled !== 'boolean'
        || typeof data.can_approve !== 'boolean' || !Array.isArray(data.connectors) || !data.connectors.every((row) => this.validConnector(row))
        || !Array.isArray(data.approved_revisions) || data.approved_revisions.length > 20
        || !data.approved_revisions.every((row) => Number.isSafeInteger(row.id) && row.id > 0 && typeof row.title === 'string')
        || !Array.isArray(data.publications) || data.publications.length > 20 || !data.publications.every((row) => this.validPublication(row))
        || data.next_before !== null && (!Number.isSafeInteger(data.next_before) || data.next_before < 1)) throw new Error();
      this.overview.set(data);
    } catch { if (this.current(generation)) this.error.set('Website publishing status is unavailable. Refresh to recheck project access.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }
  select(item: Approved) {
    this.selected.set(item); this.prepared.set(null); this.validation.set(null); this.error.set(''); this.message.set('');
    if (!this.connector()) this.connectorId.set(this.readyConnectors()[0]?.id ?? 0);
  }
  closeForm() { this.selected.set(null); this.prepared.set(null); this.validation.set(null); }
  connectorChanged(event: Event) { this.connectorId.set(Number((event.target as HTMLSelectElement).value)); this.formChanged(); }
  formChanged() { this.prepared.set(null); this.validation.set(null); }
  private selection(form: HTMLFormElement) {
    const data = new FormData(form); const slugs: Record<string, string> = {};
    for (const code of this.languages()) slugs[code] = String(data.get(`slug_${code}`) ?? '').trim();
    const pack: Package = { language: String(data.get('language') ?? ''), slugs, short_description: String(data.get('short_description') ?? ''),
      seo_title: String(data.get('seo_title') ?? ''), author: String(data.get('author') ?? '') };
    return { connector_id: this.connectorId(), content_revision_id: this.selected()?.id ?? 0, package: pack };
  }
  async showPreview(event: Event) {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    if (this.busy() || !this.selected() || !form.reportValidity()) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.prepared.set(null); this.validation.set(null);
    try {
      const response = await this.api.siteApiPreview(this.organizationId, this.projectId, this.selection(form));
      if (!this.current(generation)) return;
      const result = response.body['preview'];
      if (response.status !== 200 || !this.validPrepared(result)) {
        const reason = response.body['error'];
        this.error.set(response.status === 409 && typeof reason === 'string' ? reason : 'Preview unavailable. Check the website connector and the approved article.');
        return;
      }
      this.prepared.set(result);
    } catch { if (this.current(generation)) this.error.set('Preview unavailable. Check the website connector and the approved article.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  private preparedSelection() {
    const result = this.prepared();
    return result ? { connector_id: result.connector_id, content_revision_id: result.revision_id, package: result.package } : null;
  }
  async validate() {
    const selection = this.preparedSelection();
    if (this.busy() || !selection || !this.overview()?.can_approve) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.validation.set(null);
    try {
      const response = await this.api.siteApiValidate(this.organizationId, this.projectId, selection);
      if (!this.current(generation)) return;
      const result = response.body['validation'] as Validation | undefined;
      if (response.status !== 200 || !this.validPrepared(result) || typeof result.valid !== 'boolean' || !Array.isArray(result.errors)) {
        this.error.set('The website did not complete the check. Try again later or ask the platform administrator to verify the connector.');
        return;
      }
      if (result.document_sha256 !== this.prepared()?.document_sha256) { this.error.set('The document changed. Preview it again.'); return; }
      this.validation.set(result);
    } catch { if (this.current(generation)) this.error.set('The website did not complete the check. Try again later or ask the platform administrator to verify the connector.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async publish() {
    const selection = this.preparedSelection(); const connector = this.connector(); const prepared = this.prepared();
    if (this.busy() || !selection || !connector || !prepared || !this.overview()?.can_approve) return;
    const fingerprint = JSON.stringify([this.organizationId, this.projectId, connector.id, connector.revision, prepared.document_sha256]);
    let key = this.requestKeys.get(fingerprint);
    if (!key) { key = crypto.randomUUID(); this.requestKeys.set(fingerprint, key); }
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.publishSiteApi(this.organizationId, this.projectId, { ...selection,
        connector_revision: connector.revision, request_key: key });
      if (!this.current(generation)) return;
      if (response.status !== 202 || !this.validPublication(response.body['publication'])) {
        const reason = response.body['error'];
        this.error.set(response.status === 409 && typeof reason === 'string' ? reason
          : 'The draft was not queued. Check approval, the connector and any unresolved earlier attempt.');
        return;
      }
      this.requestKeys.delete(fingerprint);
      await this.load();
      if (this.current(generation + 1)) this.message.set('Draft queued. Refresh to see the website confirmation.');
    } catch { if (this.current(generation)) this.error.set('The draft request is unconfirmed. Refresh history before trying again.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async reconcile(id: number) {
    if (this.busy() || !this.overview()?.can_approve) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.reconcileSiteApi(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      if (response.status !== 200 || !this.validPublication(response.body['publication'])) {
        this.error.set('The website search did not settle this attempt. Try again later.'); return;
      }
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Attempt reconciled against the website.');
    } catch { if (this.current(generation)) this.error.set('Reconciliation is unconfirmed. Refresh history.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const siteApiTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "Publishing": "Yayımlama",
  "Website API publishing": "Web sitesi API yayımlama",
  "Send a human-approved article to your own website's blog API as a draft, with every language's URL reserved. You review and publish it in your website's admin; nothing goes live from here.": "İnsan tarafından onaylanmış bir makaleyi, her dilin adresi ayrılmış olarak kendi web sitenizin blog API'sine taslak olarak gönderin. Makaleyi web sitenizin yönetim panelinde inceleyip yayımlarsınız; buradan hiçbir şey yayına girmez.",
  "Loading website connectors and draft history.": "Web sitesi bağlayıcıları ve taslak geçmişi yükleniyor.",
  "Assigned websites": "Atanmış web siteleri",
  "Publishing enabled": "Yayımlama etkin",
  "Publishing off until live verification": "Yayımlama canlı doğrulamaya kadar kapalı",
  "Pending confirmation": "Onay bekleniyor",
  "The platform operator has not enabled website API publishing yet. You can still prepare and preview documents; checks with the website and drafts are refused.": "Platform operatörü web sitesi API yayımlamayı henüz etkinleştirmedi. Belgeleri yine de hazırlayıp önizleyebilirsiniz; web sitesiyle denetim ve taslaklar reddedilir.",
  "API host": "API sunucusu",
  "No website connector assigned": "Atanmış web sitesi bağlayıcısı yok",
  "A platform administrator connects your website's blog API and assigns it to your organization. Ask support to set it up.": "Bir platform yöneticisi web sitenizin blog API'sini bağlar ve kuruluşunuza atar. Kurulum için destekle iletişime geçin.",
  "Ready": "Hazır",
  "Verify site ownership": "Site sahipliğini doğrulayın",
  "Awaiting platform check": "Platform denetimi bekleniyor",
  "Disabled": "Devre dışı",
  "Approved articles can be sent to this website as drafts.": "Onaylı makaleler bu web sitesine taslak olarak gönderilebilir.",
  "Verify ownership of this website origin in project setup before sending drafts.": "Taslak göndermeden önce proje kurulumunda bu web sitesi kaynağının sahipliğini doğrulayın.",
  "The platform administrator still needs to verify this connector.": "Platform yöneticisinin bu bağlayıcıyı henüz doğrulaması gerekiyor.",
  "The platform administrator disabled this connector.": "Platform yöneticisi bu bağlayıcıyı devre dışı bıraktı.",
  "How to format an article for the website": "Makaleyi web sitesi için nasıl biçimlendirmeli",
  "starts a section; the article must begin with one.": "bir bölüm başlatır; makale bununla başlamalıdır.",
  "a smaller heading inside a section.": "bölüm içinde daha küçük bir başlık.",
  "bullet or numbered lists.": "madde işaretli veya numaralı listeler.",
  "a highlighted note.": "vurgulanmış bir not.",
  "or": "veya",
  "emphasis and links.": "vurgu ve bağlantılar.",
  "a section of questions and answers becomes the FAQ section.": "soru ve cevaplardan oluşan bölüm SSS bölümü olur.",
  "Everything else is sent as plain text. Remove the AI draft labels and verify every fact before approving.": "Geri kalan her şey düz metin olarak gönderilir. Onaylamadan önce yapay zekâ taslak etiketlerini kaldırın ve her bilgiyi doğrulayın.",
  "Approved articles": "Onaylı makaleler",
  "Refresh": "Yenile",
  "Blog article": "Blog makalesi",
  "revision": "sürüm",
  "approved": "onaylandı",
  "Prepare for the website": "Web sitesi için hazırla",
  "Nothing approved yet": "Henüz onaylı içerik yok",
  "Approve the latest revision of a blog article in the content studio first.": "Önce içerik stüdyosunda bir blog makalesinin en son sürümünü onaylayın.",
  "Prepare": "Hazırla",
  "Website": "Web sitesi",
  "Article language": "Makale dili",
  "The approved text is in this language. Other languages are reserved by URL and translated later on the website.": "Onaylı metin bu dildedir. Diğer diller adresle ayrılır ve daha sonra web sitesinde çevrilir.",
  "Web address (slug) for each language": "Her dil için web adresi (slug)",
  "Lowercase Latin letters, digits and hyphens. Use a natural phrase in each language, not the English slug with a suffix.": "Küçük Latin harfleri, rakamlar ve kısa çizgiler. Her dilde doğal bir ifade kullanın; İngilizce adrese ek koymayın.",
  "Short description (preview cards)": "Kısa açıklama (önizleme kartları)",
  "SEO title": "SEO başlığı",
  "Author shown on the website": "Web sitesinde gösterilen yazar",
  "The approved meta description becomes the SEO description. Category and tags are chosen later in the website admin.": "Onaylı meta açıklama SEO açıklaması olur. Kategori ve etiketler daha sonra web sitesi yönetim panelinde seçilir.",
  "Preview document": "Belgeyi önizle",
  "Cancel": "İptal",
  "Preview": "Önizleme",
  "On-page checks": "Sayfa içi denetimler",
  "SEO title is 30–60 characters": "SEO başlığı 30–60 karakter",
  "Meta description is 70–160 characters": "Meta açıklama 70–160 karakter",
  "Includes a FAQ section": "SSS bölümü içeriyor",
  "Links to pages on your own site": "Kendi sitenizdeki sayfalara bağlantı veriyor",
  "Keeps external links to a useful few (12 or fewer)": "Dış bağlantıları faydalı birkaç tanede tutuyor (12 veya daha az)",
  "Has at least 300 words": "En az 300 kelime içeriyor",
  "Has at least 3 sections": "En az 3 bölüm içeriyor",
  "passed": "geçti",
  "needs attention": "dikkat gerekiyor",
  "Sections": "Bölümler",
  "FAQ": "SSS",
  "Text": "Metin",
  "Reserved addresses": "Ayrılan adresler",
  "Document digest": "Belge özeti",
  "The website accepts this document": "Web sitesi bu belgeyi kabul ediyor",
  "Nothing was saved by this check.": "Bu denetim hiçbir şey kaydetmedi.",
  "complete": "tamam",
  "reserved": "ayrıldı",
  "partial": "kısmi",
  "missing": "eksik",
  "The website rejected this document": "Web sitesi bu belgeyi reddetti",
  "No details were returned.": "Ayrıntı döndürülmedi.",
  "Check with the website (saves nothing)": "Web sitesiyle denetle (hiçbir şey kaydetmez)",
  "Create draft on the website": "Web sitesinde taslak oluştur",
  "Only project approvers can check with the website or create drafts.": "Yalnızca proje onaylayıcıları web sitesiyle denetleyebilir veya taslak oluşturabilir.",
  "Draft history": "Taslak geçmişi",
  "requested": "istendi",
  "completed": "tamamlandı",
  "Website post": "Web sitesi yazısı",
  "Review in website admin (new tab)": "Web sitesi yönetim panelinde incele (yeni sekme)",
  "Recorded result:": "Kaydedilen sonuç:",
  "The website may or may not have created this draft. Another attempt for this article is blocked until the website is searched for its address.": "Web sitesi bu taslağı oluşturmuş olabilir ya da olmayabilir. Web sitesinde adresi aranana kadar bu makale için başka bir deneme engellenir.",
  "Search the website and reconcile": "Web sitesinde ara ve uzlaştır",
  "Reconciliation opens two minutes after sending. Refresh then.": "Uzlaştırma gönderimden iki dakika sonra açılır. Sonra yenileyin.",
  "No drafts sent yet": "Henüz taslak gönderilmedi",
  "Drafts created on your website from this project appear here.": "Bu projeden web sitenizde oluşturulan taslaklar burada görünür.",
  "Newest": "En yeni",
  "Older": "Daha eski",
  "Queued · nothing sent yet": "Kuyrukta · henüz gönderilmedi",
  "Sending": "Gönderiliyor",
  "Draft created on the website": "Web sitesinde taslak oluşturuldu",
  "Outcome unknown · reconcile": "Sonuç bilinmiyor · uzlaştırın",
  "Not created": "Oluşturulmadı",
  "Reconciled · draft found": "Uzlaştırıldı · taslak bulundu",
  "Reconciled · no draft": "Uzlaştırıldı · taslak yok",
  "English": "İngilizce",
  "German": "Almanca",
  "Russian": "Rusça",
  "Turkish": "Türkçe",
  "Private data cleared while hidden. Refresh to recheck access.": "Sayfa gizliyken özel veriler temizlendi. Erişimi yeniden denetlemek için yenileyin.",
  "Choose a valid organization and project.": "Geçerli bir kuruluş ve proje seçin.",
  "Website publishing status is unavailable. Refresh to recheck project access.": "Web sitesi yayımlama durumu kullanılamıyor. Proje erişimini yeniden denetlemek için yenileyin.",
  "Preview unavailable. Check the website connector and the approved article.": "Önizleme kullanılamıyor. Web sitesi bağlayıcısını ve onaylı makaleyi denetleyin.",
  "The website did not complete the check. Try again later or ask the platform administrator to verify the connector.": "Web sitesi denetimi tamamlamadı. Daha sonra yeniden deneyin veya platform yöneticisinden bağlayıcıyı doğrulamasını isteyin.",
  "The document changed. Preview it again.": "Belge değişti. Yeniden önizleyin.",
  "The draft was not queued. Check approval, the connector and any unresolved earlier attempt.": "Taslak kuyruğa alınmadı. Onayı, bağlayıcıyı ve çözülmemiş önceki denemeleri denetleyin.",
  "Draft queued. Refresh to see the website confirmation.": "Taslak kuyruğa alındı. Web sitesi onayını görmek için yenileyin.",
  "The draft request is unconfirmed. Refresh history before trying again.": "Taslak isteği doğrulanmadı. Yeniden denemeden önce geçmişi yenileyin.",
  "The website search did not settle this attempt. Try again later.": "Web sitesi araması bu denemeyi çözemedi. Daha sonra yeniden deneyin.",
  "Attempt reconciled against the website.": "Deneme web sitesiyle uzlaştırıldı.",
  "Reconciliation is unconfirmed. Refresh history.": "Uzlaştırma doğrulanmadı. Geçmişi yenileyin.",
};
