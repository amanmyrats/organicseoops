import { Component, DestroyRef, ElementRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import {
  APPLY_STATUSES, ApplyResult, ApplyStatus, KeywordList, KeywordLists, Portfolio, PortfolioSummary, Portfolios, parseKeywordText, readApplyResult,
  readKeywordList, readKeywordLists, readPortfolioItem, readPortfolioSummary, readPortfolios, scoreText, sharedListsTurkish,
} from './shared-lists';

interface ProjectChoice { id: number; name: string; origin: string }
interface Markets { locations: Record<string, string>; languages: Record<string, string> }

const STATUS_TEXT: Record<ApplyStatus, string> = { added: 'added', duplicate: 'already tracked', invalid: 'invalid', cap_reached: 'over the limit' };

/** C17.2d: organization keyword lists (track a list in a project) and portfolios (per-viewer summary). */
@Component({
  selector: 'app-organization-lists',
  imports: [RouterLink],
  styles: `
    .ol { display: grid; gap: var(--space-8); }
    .ol-head { display: grid; gap: var(--space-2); } .ol-head > * { margin: 0; }
    .ol-head h1 { max-width: none; font-size: var(--text-3xl); }
    .ol-section { display: grid; gap: var(--space-4); } .ol-section > * { margin: 0; }
    .ol-section h2 { font-size: var(--text-xl); }
    .ol-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr)); gap: var(--space-4); margin: 0; padding: 0; list-style: none; }
    .ol-card { display: grid; align-content: start; gap: var(--space-3); max-width: none; margin: 0; padding: var(--space-5); }
    .ol-card > * { margin: 0; }
    .ol-card h3 { font-size: var(--text-lg); overflow-wrap: anywhere; }
    .ol-meta { color: var(--color-text-muted); font-size: var(--text-sm); }
    .ol-chips { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
    .ol-chips li { padding: 0.125rem var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-md); font-size: var(--text-sm); overflow-wrap: anywhere; }
    .ol-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .ol-form, .ol-panel { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .ol-form > *, .ol-panel > *, .ol-form .field { margin: 0; }
    .ol-form :is(input:not([type=checkbox]), select, textarea), .ol-panel :is(input, select) { width: 100%; max-width: 100%; }
    .ol-fields { display: flex; flex-wrap: wrap; gap: var(--space-3); } .ol-fields .field { flex: 1 1 11rem; min-width: 0; }
    .ol-checks { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; max-height: 18rem; overflow: auto; }
    .ol-checks legend { padding: 0; font-weight: var(--weight-semibold); }
    .ol-checks label { display: flex; align-items: center; gap: var(--space-2); overflow-wrap: anywhere; }
    .ol-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: var(--space-3); margin: 0; }
    .ol-stats div { padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .ol-stats dt { color: var(--color-text-muted); font-size: var(--text-sm); }
    .ol-stats dd { margin: 0; font-size: var(--text-xl); font-weight: var(--weight-semibold); }
    .ol-table { overflow-x: auto; }
    .ol-table table { width: 100%; border-collapse: collapse; }
    .ol-table :is(th, td) { padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--color-border); text-align: start; vertical-align: top; }
    .ol-table .num { text-align: end; font-variant-numeric: tabular-nums; }
    .ol-origin { font-family: var(--font-mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
  `,
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-shell ol" aria-labelledby="ol-title">
      <header class="ol-head">
        <p class="eyebrow"><a routerLink="/app">{{ t("Back to projects") }}</a></p>
        <h1 id="ol-title" tabindex="-1">{{ t("Keyword lists and portfolios") }}</h1>
        <p class="lead">{{ t("Reusable keyword lists and named groups of projects for the whole organization.") }}</p>
      </header>

      @if (message()) { <p class="form-status" role="status">{{ t(message()) }}</p> }
      @if (error()) { <p class="form-status error" role="alert">{{ t(error()) }}</p> }

      @if (loading()) {
        <p role="status" class="is-loading">{{ t("Loading keyword lists and portfolios.") }}</p>
      } @else if (failed()) {
        <div class="empty-state">
          <p role="status">{{ t("Keyword lists and portfolios could not be loaded. Your access has not been changed.") }}</p>
          <button type="button" class="secondary-button" (click)="load()">{{ t("Retry") }}</button>
        </div>
      } @else {
        @if (!canWrite()) { <p class="form-status" role="status">{{ t("Your role can read these but not change them.") }}</p> }

        <section class="ol-section" aria-labelledby="ol-lists-title">
          <h2 id="ol-lists-title">{{ t("Keyword lists") }}</h2>
          <p class="ol-meta">{{ t("A list holds plain keyword text only: no project, URL, rank or provider data. Every member of the organization can see it.") }}</p>
          @if (!keywordLists().lists.length) {
            <div class="empty-state"><strong>{{ t("No keyword lists yet.") }}</strong></div>
          }
          <ul class="ol-cards" [attr.aria-label]="t('Keyword lists')">
            @for (item of keywordLists().lists; track item.id) {
              <li class="card ol-card">
                <h3 lang="">{{ item.name }}</h3>
                <p class="ol-meta">{{ item.keywords.length }} {{ t("keywords") }}</p>
                <ul class="ol-chips" lang="">
                  @for (keyword of item.keywords.slice(0, 8); track keyword) { <li>{{ keyword }}</li> }
                  @if (item.keywords.length > 8) { <li>+{{ item.keywords.length - 8 }}</li> }
                </ul>
                @if (canWrite()) {
                  <div class="ol-actions">
                    <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-label]="t('Edit') + ': ' + item.name" (click)="startList(item)">{{ t("Edit") }}</button>
                    <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-expanded]="applying() === item.id"
                      [attr.aria-label]="t('Track this list in a project') + ': ' + item.name" (click)="startApply(item)">{{ t("Track this list in a project") }}</button>
                    @if (confirming() === 'list-' + item.id) {
                      <span class="ol-meta" role="status">{{ t("Delete this list? Projects keep any keywords already tracked from it.") }}</span>
                      <button type="button" [disabled]="busy()" (click)="deleteList(item)">{{ t("Delete list") }}</button>
                      <button type="button" class="secondary-button" (click)="confirming.set(null)">{{ t("Cancel") }}</button>
                    } @else {
                      <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-label]="t('Delete') + ': ' + item.name" (click)="confirming.set('list-' + item.id)">{{ t("Delete") }}</button>
                    }
                  </div>
                }
                @if (applying() === item.id) {
                  <form class="ol-panel" (submit)="apply($event, item)" [attr.aria-label]="t('Track this list in a project')">
                    <p class="field-help">{{ t("Only managers of the project can do this. Keywords already tracked are skipped, and the project’s keyword limit still applies.") }}</p>
                    <div class="field">
                      <label [for]="'ol-project-' + item.id">{{ t("Project") }}</label>
                      <select [id]="'ol-project-' + item.id" name="project" [disabled]="busy()" (change)="chooseProject($event)">
                        <option value="">{{ t("Choose a project") }}</option>
                        @for (project of projects(); track project.id) { <option lang="" [value]="project.id">{{ project.name }}</option> }
                      </select>
                    </div>
                    <div class="ol-fields">
                      <div class="field">
                        <label [for]="'ol-location-' + item.id">{{ t("Location") }}</label>
                        @if (markets(); as m) {
                          <select [id]="'ol-location-' + item.id" name="location" [disabled]="busy()">
                            <option value="">{{ t("Choose a location") }}</option>
                            @for (entry of entries(m.locations); track entry[0]) { <option lang="" [value]="entry[0]">{{ entry[1] }} · {{ entry[0] }}</option> }
                          </select>
                        } @else {
                          <input [id]="'ol-location-' + item.id" name="location" type="text" inputmode="numeric" autocomplete="off" maxlength="9" [disabled]="busy()" [attr.aria-describedby]="'ol-market-help-' + item.id">
                        }
                      </div>
                      <div class="field">
                        <label [for]="'ol-language-' + item.id">{{ t("Language") }}</label>
                        @if (markets(); as m) {
                          <select [id]="'ol-language-' + item.id" name="language" [disabled]="busy()">
                            <option value="">{{ t("Choose a language") }}</option>
                            @for (entry of entries(m.languages); track entry[0]) { <option lang="" [value]="entry[0]">{{ entry[1] }} · {{ entry[0] }}</option> }
                          </select>
                        } @else {
                          <input [id]="'ol-language-' + item.id" name="language" type="text" autocomplete="off" spellcheck="false" maxlength="8" lang="" [disabled]="busy()" [attr.aria-describedby]="'ol-market-help-' + item.id">
                        }
                      </div>
                      <div class="field">
                        <label [for]="'ol-device-' + item.id">{{ t("Device") }}</label>
                        <select [id]="'ol-device-' + item.id" name="device" [disabled]="busy()">
                          <option value="desktop">{{ t("desktop") }}</option>
                          <option value="mobile">{{ t("mobile") }}</option>
                        </select>
                      </div>
                    </div>
                    @if (!markets()) {
                      <p class="field-help" [id]="'ol-market-help-' + item.id">{{ t("Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR.") }}</p>
                    }
                    @if (applyError()) { <p class="field-error" role="alert">{{ t(applyError()) }}</p> }
                    <div class="ol-actions">
                      <button type="submit" [disabled]="busy()">{{ t("Track these keywords") }}</button>
                      <button type="button" class="secondary-button" (click)="applying.set(null)">{{ t("Cancel") }}</button>
                    </div>
                  </form>
                }
                @if (applied(); as result) {
                  @if (appliedList() === item.id) {
                    <div class="ol-panel" role="status">
                      <strong>{{ t("Applied the list.") }}</strong>
                      <p class="ol-meta">
                        @for (status of statuses; track status) { <span>{{ result.counts[status] }} {{ t(statusText(status)) }}{{ $last ? '' : ' · ' }}</span> }
                      </p>
                      @if (skipped(result).length) {
                        <p class="ol-meta">{{ t("Keywords that were not added:") }}</p>
                        <ul class="ol-chips" lang="">
                          @for (entry of skipped(result); track entry.index) { <li>{{ entry.keyword }} ({{ t(statusText(entry.status)) }})</li> }
                        </ul>
                      }
                    </div>
                  }
                }
              </li>
            }
          </ul>

          @if (canWrite()) {
            @if (editingList() === null && keywordLists().lists.length < keywordLists().maxLists) {
              <div><button type="button" class="secondary-button" [disabled]="busy()" (click)="startList(null)">{{ t("New keyword list") }}</button></div>
            }
            @if (editingList() !== null) {
              <form class="ol-form" (submit)="saveList($event)" aria-labelledby="ol-list-form-title">
                <h3 id="ol-list-form-title">{{ editingList() === 'new' ? t("New keyword list") : t("Edit keyword list") }}</h3>
                <div class="field">
                  <label for="ol-list-name">{{ t("List name") }}</label>
                  <input id="ol-list-name" name="name" type="text" required maxlength="60" lang="" autocomplete="off" [value]="listName()" [disabled]="busy()">
                </div>
                <div class="field">
                  <label for="ol-list-keywords">{{ t("Keywords") }}</label>
                  <textarea id="ol-list-keywords" name="keywords" rows="8" lang="" spellcheck="false" aria-describedby="ol-list-help" [value]="listText()" [disabled]="busy()"></textarea>
                  <p class="field-help" id="ol-list-help">{{ t("One plain keyword per line, up to 200. Duplicates are merged and search operators are not allowed.") }}</p>
                </div>
                @if (listError()) { <p class="field-error" role="alert">{{ t(listError()) }}</p> }
                <div class="ol-actions">
                  <button type="submit" [disabled]="busy()">{{ editingList() === 'new' ? t("Create list") : t("Save list") }}</button>
                  <button type="button" class="secondary-button" (click)="editingList.set(null)">{{ t("Cancel") }}</button>
                </div>
              </form>
            }
          }
        </section>

        <section class="ol-section" aria-labelledby="ol-portfolios-title">
          <h2 id="ol-portfolios-title">{{ t("Portfolios") }}</h2>
          <p class="ol-meta">{{ t("A portfolio groups projects. You see only the projects you can access, and the totals count only those.") }}</p>
          @if (!portfolios().portfolios.length) {
            <div class="empty-state"><strong>{{ t("No portfolios yet.") }}</strong></div>
          }
          <ul class="ol-cards" [attr.aria-label]="t('Portfolios')">
            @for (item of portfolios().portfolios; track item.id) {
              <li class="card ol-card">
                <h3 lang="">{{ item.name }}</h3>
                <p class="ol-meta">{{ item.projectIds.length }} {{ t("projects") }}</p>
                <div class="ol-actions">
                  <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-expanded]="summaryFor() === item.id"
                    [attr.aria-label]="(summaryFor() === item.id ? t('Hide summary') : t('Show summary')) + ': ' + item.name" (click)="toggleSummary(item)">{{ summaryFor() === item.id ? t("Hide summary") : t("Show summary") }}</button>
                  @if (canWrite()) {
                    <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-label]="t('Edit') + ': ' + item.name" (click)="startPortfolio(item)">{{ t("Edit") }}</button>
                    @if (confirming() === 'portfolio-' + item.id) {
                      <span class="ol-meta" role="status">{{ t("Delete this portfolio? Its projects are not changed.") }}</span>
                      <button type="button" [disabled]="busy()" (click)="deletePortfolio(item)">{{ t("Delete portfolio") }}</button>
                      <button type="button" class="secondary-button" (click)="confirming.set(null)">{{ t("Cancel") }}</button>
                    } @else {
                      <button type="button" class="secondary-button" [disabled]="busy()" [attr.aria-label]="t('Delete') + ': ' + item.name" (click)="confirming.set('portfolio-' + item.id)">{{ t("Delete") }}</button>
                    }
                  }
                </div>
                @if (summaryFor() === item.id) {
                  @if (summaryLoading()) {
                    <p role="status" class="is-loading">{{ t("Loading the summary.") }}</p>
                  } @else if (summaryError()) {
                    <p class="field-error" role="alert">{{ t("The summary could not be loaded. Try again.") }}</p>
                  } @else if (summary(); as s) {
                    <div class="ol-panel" [attr.aria-label]="t('Portfolio summary')">
                      @if (!s.rows.length) {
                        <p class="ol-meta">{{ t("This portfolio has no projects you can access.") }}</p>
                      } @else {
                        <dl class="ol-stats">
                          <div><dt>{{ t("Total projects") }}</dt><dd>{{ s.totals.projects }}</dd></div>
                          <div><dt>{{ t("Tracked keywords") }}</dt><dd>{{ s.totals.trackedKeywords }}</dd></div>
                          <div><dt>{{ t("Average site health") }}</dt><dd>{{ scoreText(s.totals.averageScore) }}</dd></div>
                          <div><dt>{{ t("Scored projects") }}</dt><dd>{{ s.totals.scoredProjects }}</dd></div>
                        </dl>
                        <div class="ol-table" tabindex="0" role="region" [attr.aria-label]="t('Portfolio summary') + ': ' + s.name">
                          <table>
                            <thead><tr>
                              <th scope="col">{{ t("Project") }}</th>
                              <th scope="col" class="num">{{ t("Tracked keywords") }}</th>
                              <th scope="col" class="num">{{ t("Site health") }}</th>
                            </tr></thead>
                            <tbody>
                              @for (row of s.rows; track row.projectId) {
                                <tr>
                                  <th scope="row"><a [routerLink]="['/app/dashboard', organizationId, row.projectId]" lang="">{{ row.name }}</a><br><span class="ol-origin" lang="en">{{ row.origin }}</span></th>
                                  <td class="num">{{ row.trackedKeywords }}</td>
                                  <td class="num">{{ row.score === null ? t("Not scored") : scoreText(row.score) }}</td>
                                </tr>
                              }
                            </tbody>
                          </table>
                        </div>
                      }
                      <details>
                        <summary>{{ t("How this is calculated") }}</summary>
                        <p class="ol-meta" lang="en">{{ s.method }}</p>
                      </details>
                    </div>
                  }
                }
              </li>
            }
          </ul>

          @if (canWrite()) {
            @if (editingPortfolio() === null && portfolios().portfolios.length < portfolios().maxPortfolios) {
              <div><button type="button" class="secondary-button" [disabled]="busy()" (click)="startPortfolio(null)">{{ t("New portfolio") }}</button></div>
            }
            @if (editingPortfolio() !== null) {
              <form class="ol-form" (submit)="savePortfolio($event)" aria-labelledby="ol-pf-form-title">
                <h3 id="ol-pf-form-title">{{ editingPortfolio() === 'new' ? t("New portfolio") : t("Edit portfolio") }}</h3>
                <div class="field">
                  <label for="ol-pf-name">{{ t("Portfolio name") }}</label>
                  <input id="ol-pf-name" name="name" type="text" required maxlength="60" lang="" autocomplete="off" [value]="portfolioName()" [disabled]="busy()">
                </div>
                <fieldset class="ol-checks">
                  <legend>{{ t("Projects in this portfolio") }}</legend>
                  @for (project of projects(); track project.id) {
                    <label><input type="checkbox" name="project" [value]="project.id" [checked]="portfolioProjects().has(project.id)" [disabled]="busy()"> <span lang="">{{ project.name }}</span></label>
                  } @empty {
                    <p class="ol-meta">{{ t("You can see no projects in this organization.") }}</p>
                  }
                </fieldset>
                @if (portfolioError()) { <p class="field-error" role="alert">{{ t(portfolioError()) }}</p> }
                <div class="ol-actions">
                  <button type="submit" [disabled]="busy()">{{ editingPortfolio() === 'new' ? t("Create portfolio") : t("Save portfolio") }}</button>
                  <button type="button" class="secondary-button" (click)="editingPortfolio.set(null)">{{ t("Cancel") }}</button>
                </div>
              </form>
            }
          }
        </section>
      }
    </section>`,
})
export class OrganizationLists implements OnInit {
  organizationId = 0;
  readonly statuses = APPLY_STATUSES;
  readonly scoreText = scoreText;
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly loading = signal(true);
  readonly failed = signal(false);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly error = signal('');
  readonly role = signal('');
  readonly canWrite = computed(() => this.role() === 'owner' || this.role() === 'admin' || this.role() === 'member');
  readonly projects = signal<ProjectChoice[]>([]);
  readonly keywordLists = signal<KeywordLists>({ lists: [], maxLists: 20, maxKeywords: 200 });
  readonly portfolios = signal<Portfolios>({ portfolios: [], maxPortfolios: 20, maxProjects: 50 });
  readonly confirming = signal<string | null>(null);
  readonly editingList = signal<'new' | number | null>(null);
  readonly listName = signal('');
  readonly listText = signal('');
  readonly listError = signal('');
  readonly applying = signal<number | null>(null);
  readonly markets = signal<Markets | null>(null);
  readonly applyError = signal('');
  readonly applied = signal<ApplyResult | null>(null);
  readonly appliedList = signal<number | null>(null);
  readonly editingPortfolio = signal<'new' | number | null>(null);
  readonly portfolioName = signal('');
  readonly portfolioProjects = signal<ReadonlySet<number>>(new Set());
  readonly portfolioError = signal('');
  readonly summaryFor = signal<number | null>(null);
  readonly summary = signal<PortfolioSummary | null>(null);
  readonly summaryLoading = signal(false);
  readonly summaryError = signal(false);
  private loadRequest = 0;
  private summaryRequest = 0;
  private marketRequest = 0;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef,
              private readonly router: Router, private readonly host: ElementRef<HTMLElement>, title: Title) {
    effect(() => title.setTitle(`${this.t('Keyword lists and portfolios')} — OrganicSEOOps`));
  }

  uiLanguage() { return draftProductLanguage(this.productLanguage()); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(sharedListsTurkish, text) : text; }
  statusText(status: ApplyStatus) { return STATUS_TEXT[status]; }
  skipped(result: ApplyResult) { return result.results.filter((entry) => entry.status !== 'added').slice(0, 20); }
  entries(labels: Record<string, string>) { return Object.entries(labels).sort((a, b) => a[1].localeCompare(b[1])); }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      void this.load();
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  async load(quiet = false) {
    const request = ++this.loadRequest, organization = this.organizationId;
    if (!quiet) { this.loading.set(true); this.failed.set(false); }
    try {
      const [organizations, lists, portfolios, projects] = await Promise.all([
        this.api.organizations(), this.api.keywordLists(organization), this.api.portfolios(organization), this.api.projects(organization)]);
      if (this.destroy.destroyed || request !== this.loadRequest) return;
      if ([organizations, lists, portfolios, projects].some((result) => result.status === 401)) return void this.router.navigateByUrl('/account/login');
      const found = Array.isArray(organizations.body['organizations'])
        ? (organizations.body['organizations'] as unknown[]).find((item) => !!item && typeof item === 'object' && (item as Record<string, unknown>)['id'] === organization) as Record<string, unknown> | undefined
        : undefined;
      const readLists = lists.status === 200 ? readKeywordLists(lists.body) : null;
      const readFolders = portfolios.status === 200 ? readPortfolios(portfolios.body) : null;
      if (!found || typeof found['role'] !== 'string' || !readLists || !readFolders || projects.status !== 200) {
        this.failed.set(true);
        return;
      }
      this.role.set(found['role']);
      this.keywordLists.set(readLists);
      this.portfolios.set(readFolders);
      const values = projects.body['projects'];
      this.projects.set(Array.isArray(values) ? values.flatMap((value): ProjectChoice[] => {
        const item = value as Record<string, unknown> | null;
        return item && typeof item['id'] === 'number' && typeof item['name'] === 'string'
          ? [{ id: item['id'], name: item['name'], origin: typeof item['canonical_origin'] === 'string' ? item['canonical_origin'] : '' }] : [];
      }) : []);
      this.failed.set(false);
    } catch {
      if (request === this.loadRequest && !this.destroy.destroyed) this.failed.set(true);
    } finally {
      if (request === this.loadRequest && !this.destroy.destroyed) this.loading.set(false);
    }
  }

  private begin() { this.message.set(''); this.error.set(''); this.busy.set(true); }
  private focusLater(id: string) { setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>(`#${id}`)?.focus()); }

  // Keyword lists
  startList(item: KeywordList | null) {
    this.message.set(''); this.listError.set(''); this.confirming.set(null); this.applying.set(null);
    this.editingList.set(item === null ? 'new' : item.id);
    this.listName.set(item?.name ?? '');
    this.listText.set(item ? item.keywords.join('\n') : '');
    this.focusLater('ol-list-name');
  }

  async saveList(event: Event) {
    event.preventDefault();
    const editing = this.editingList();
    if (editing === null || this.busy() || !this.canWrite()) return;
    const form = new FormData(event.target as HTMLFormElement);
    const name = String(form.get('name') ?? '').trim(), keywords = parseKeywordText(String(form.get('keywords') ?? ''));
    if (!name) { this.listError.set('Enter a list name of up to 60 characters and up to 200 plain keywords of up to 200 characters each; you can keep at most 20 lists.'); return; }
    this.begin(); this.listError.set('');
    try {
      const result = await this.api.saveKeywordList(this.organizationId, editing === 'new' ? null : editing, { name, keywords });
      if (this.destroy.destroyed) return;
      const saved = (result.status === 200 || result.status === 201) ? readKeywordList(result.body) : null;
      if (saved) {
        this.editingList.set(null);
        this.message.set('Keyword list saved.');
        await this.load(true);
        this.focusLater('ol-title');
      } else if (result.status === 404) {
        this.editingList.set(null); this.error.set('The list was not found. The page was refreshed.'); await this.load(true);
      } else {
        this.listError.set(result.status === 409 ? 'A list with this name already exists.'
          : result.status === 403 ? 'Your role cannot change keyword lists.'
            : result.status === 400 ? 'Enter a list name of up to 60 characters and up to 200 plain keywords of up to 200 characters each; you can keep at most 20 lists.'
              : 'The list could not be saved. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.listError.set('The list could not be saved. Try again.');
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }

  async deleteList(item: KeywordList) {
    if (this.busy() || !this.canWrite()) return;
    this.begin();
    try {
      const result = await this.api.deleteKeywordList(this.organizationId, item.id);
      if (this.destroy.destroyed) return;
      this.confirming.set(null);
      if (result.status === 200) this.message.set('Keyword list deleted.');
      else if (result.status === 404) this.error.set('The list was not found. The page was refreshed.');
      else this.error.set(result.status === 403 ? 'Your role cannot change keyword lists.' : 'The list could not be saved. Try again.');
      if (this.applying() === item.id) this.applying.set(null);
      if (this.editingList() === item.id) this.editingList.set(null);
      await this.load(true);
    } catch {
      if (!this.destroy.destroyed) this.error.set('The list could not be saved. Try again.');
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }

  // Applying a list to one project's tracked keywords
  startApply(item: KeywordList) {
    this.message.set(''); this.applyError.set(''); this.confirming.set(null); this.editingList.set(null);
    this.applied.set(null); this.appliedList.set(null);
    this.markets.set(null);
    this.applying.set(this.applying() === item.id ? null : item.id);
  }

  /** Reviewed markets come with the project's rank-tracking settings; without them the form takes raw codes. */
  async chooseProject(event: Event) {
    const projectId = Number((event.target as HTMLSelectElement).value);
    const request = ++this.marketRequest;
    this.markets.set(null);
    if (!Number.isInteger(projectId) || projectId < 1) return;
    try {
      const result = await this.api.projectRankTracking(this.organizationId, projectId);
      if (this.destroy.destroyed || request !== this.marketRequest || result.status !== 200) return;
      const markets = result.body['markets'] as Record<string, unknown> | null;
      if (markets && typeof markets === 'object' && markets['locations'] && markets['languages']) this.markets.set(markets as unknown as Markets);
    } catch { /* The raw code fields stay available. */ }
  }

  async apply(event: Event, item: KeywordList) {
    event.preventDefault();
    if (this.busy() || !this.canWrite()) return;
    const form = new FormData(event.target as HTMLFormElement);
    const project = Number(form.get('project')), location = String(form.get('location') ?? '').trim();
    const language = String(form.get('language') ?? '').trim(), device = String(form.get('device') ?? '');
    if (!Number.isInteger(project) || project < 1 || !/^[1-9]\d{0,8}$/.test(location) || !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(language)
      || (device !== 'desktop' && device !== 'mobile')) {
      this.applyError.set('Choose a project, a location, a language and a device.');
      return;
    }
    this.begin(); this.applyError.set(''); this.applied.set(null); this.appliedList.set(null);
    try {
      const result = await this.api.applyKeywordList(this.organizationId, project, { list_id: item.id, location_code: Number(location), language_code: language, device });
      if (this.destroy.destroyed) return;
      const read = result.status === 200 ? readApplyResult(result.body) : null;
      if (read) {
        this.applied.set(read); this.appliedList.set(item.id); this.applying.set(null);
      } else {
        this.applyError.set(result.status === 403 ? 'Only managers of this project can track keywords.'
          : result.status === 404 ? 'The project or list was not found. The page was refreshed.'
            : result.status === 400 ? 'The list was not applied. Check the market and that the list is not empty.'
              : 'The list could not be applied. Try again.');
        if (result.status === 404) void this.load(true);
      }
    } catch {
      if (!this.destroy.destroyed) this.applyError.set('The list could not be applied. Try again.');
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }

  // Portfolios
  startPortfolio(item: Portfolio | null) {
    this.message.set(''); this.portfolioError.set(''); this.confirming.set(null);
    this.editingPortfolio.set(item === null ? 'new' : item.id);
    this.portfolioName.set(item?.name ?? '');
    this.portfolioProjects.set(new Set(item?.projectIds ?? []));
    this.focusLater('ol-pf-name');
  }

  async savePortfolio(event: Event) {
    event.preventDefault();
    const editing = this.editingPortfolio();
    if (editing === null || this.busy() || !this.canWrite()) return;
    const form = new FormData(event.target as HTMLFormElement);
    const name = String(form.get('name') ?? '').trim(), ids = form.getAll('project').map(Number).filter((id) => Number.isInteger(id) && id > 0);
    if (!name) { this.portfolioError.set('Enter a portfolio name of up to 60 characters and up to 50 projects; you can keep at most 20 portfolios.'); return; }
    this.begin(); this.portfolioError.set('');
    try {
      const result = await this.api.savePortfolio(this.organizationId, editing === 'new' ? null : editing, { name, project_ids: ids });
      if (this.destroy.destroyed) return;
      const saved = (result.status === 200 || result.status === 201) ? readPortfolioItem(result.body) : null;
      if (saved) {
        this.editingPortfolio.set(null);
        this.message.set('Portfolio saved.');
        await this.load(true);
        if (this.summaryFor() === saved.id) void this.openSummary(saved.id);
        this.focusLater('ol-title');
      } else if (result.status === 404) {
        this.editingPortfolio.set(null); this.error.set('The portfolio or a project was not found. The page was refreshed.'); await this.load(true);
      } else {
        this.portfolioError.set(result.status === 409 ? 'A portfolio with this name already exists.'
          : result.status === 403 ? 'Your role cannot change portfolios.'
            : result.status === 400 ? 'Enter a portfolio name of up to 60 characters and up to 50 projects; you can keep at most 20 portfolios.'
              : 'The portfolio could not be saved. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.portfolioError.set('The portfolio could not be saved. Try again.');
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }

  async deletePortfolio(item: Portfolio) {
    if (this.busy() || !this.canWrite()) return;
    this.begin();
    try {
      const result = await this.api.deletePortfolio(this.organizationId, item.id);
      if (this.destroy.destroyed) return;
      this.confirming.set(null);
      if (result.status === 200) this.message.set('Portfolio deleted.');
      else if (result.status === 404) this.error.set('The portfolio or a project was not found. The page was refreshed.');
      else this.error.set(result.status === 403 ? 'Your role cannot change portfolios.' : 'The portfolio could not be saved. Try again.');
      if (this.summaryFor() === item.id) { this.summaryFor.set(null); this.summary.set(null); }
      if (this.editingPortfolio() === item.id) this.editingPortfolio.set(null);
      await this.load(true);
    } catch {
      if (!this.destroy.destroyed) this.error.set('The portfolio could not be saved. Try again.');
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }

  toggleSummary(item: Portfolio) {
    if (this.summaryFor() === item.id) { this.summaryFor.set(null); this.summary.set(null); return; }
    void this.openSummary(item.id);
  }

  /** The summary is read for this viewer on every open; nothing is kept between viewers or visits. */
  private async openSummary(portfolioId: number) {
    const request = ++this.summaryRequest;
    this.summaryFor.set(portfolioId); this.summary.set(null); this.summaryError.set(false); this.summaryLoading.set(true);
    try {
      const result = await this.api.portfolioSummary(this.organizationId, portfolioId);
      if (this.destroy.destroyed || request !== this.summaryRequest) return;
      const read = result.status === 200 ? readPortfolioSummary(result.body) : null;
      if (read) this.summary.set(read); else this.summaryError.set(true);
    } catch {
      if (request === this.summaryRequest && !this.destroy.destroyed) this.summaryError.set(true);
    } finally {
      if (request === this.summaryRequest && !this.destroy.destroyed) this.summaryLoading.set(false);
    }
  }
}
