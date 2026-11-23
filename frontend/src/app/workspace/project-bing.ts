import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, Injector, OnInit, afterNextRender, computed, effect, inject, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { syncWindowInput, UsageEstimateLine } from './usage-forecast';

const METHOD = 'bing-webmaster-stats-v1';
type Cursor = { status: string; error_category: string; quota_state: string; retry_after: string | null;
  next_start: string | null; contiguous_reported_through: string | null; last_attempt_at: string | null };
type Grant = { id: number; origin: string; kind: 'oauth' | 'api_key'; state: 'verifying' | 'active'; revision: number;
  site_url: string | null; expires_at: string | null; refresh_unknown: boolean; created_at: string;
  suggested_start: string; suggested_end: string; cursor: Cursor | null };
type UnknownExchange = { id: number; origin: string; created_at: string; can_report_revoked: boolean };
type Access = { project_id: number; can_manage: boolean; enabled: boolean; oauth_configured: boolean; origins: string[];
  remote_access_removal: string; has_more: boolean; max_window_days: number; local_history_days: number;
  query_row_limit: number; unknown_exchanges: UnknownExchange[]; grants: Grant[] };
type Traffic = { date: string; source_timestamp: string; clicks: number | null; impressions: number | null };
type Query = { period_date: string; source_timestamp: string; query: string; query_truncated: boolean;
  impressions: number | null; clicks: number | null; avg_impression_position: string | null; avg_click_position: string | null };
type Crawl = { date: string; source_timestamp: string } & Record<string, number | null | string>;
type Sitemap = { url: string | null; url_outside_origin: boolean; type: string | null; status: string | null;
  url_count: number | null; last_crawled: string | null; submitted: string | null };
type Evidence = { method: string; provider: string; origin: string; site_url: string; credential_kind: string;
  date_start: string; date_end: string; calendar: string; coverage: string; query_grain: string; query_row_limit: number;
  complete_window: boolean; sections: Record<'traffic' | 'queries' | 'crawl' | 'sitemaps', string>;
  traffic: Traffic[]; queries: Query[]; query_rows_in_window: number | null; crawl: Crawl[]; sitemaps: Sitemap[] };
type Sync = { id: number; project_id: number; grant_id: number; status: string; created_at: string; error_category: string;
  date_start: string; date_end: string; source_current: boolean; cancel_requested: boolean; evidence: Evidence | null };
type History = { project_id: number; method: string; jobs: Sync[]; next_before: number | null };

@Component({
  selector: 'app-project-bing',
  imports: [RouterLink, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="bing-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Search data source") }}</span>
        <h1 id="bing-title">{{ t("Bing Webmaster statistics") }}</h1>
        <p class="lead">{{ t("Connect one verified project origin with read-only access, then request bounded windows of Bing traffic, top queries, crawl counts and sitemap status. Bing data stays separate from Google and Yandex data; missing values are unknown, not zero.") }}</p>
      </header>
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading current Bing access and sync history.") }}</p>
      }
      @if (access(); as auth) {
        <section class="stack" aria-labelledby="bing-connection-title">
          <div class="cluster">
            <h2 id="bing-connection-title">{{ t("Connection") }}</h2>
            <span class="status-pill" [class.is-success]="auth.enabled" [class.is-warning]="!auth.enabled">{{ auth.enabled ? t("Connector enabled") : t("Connector off until live verification") }}</span>
            <span class="badge" [class.is-info]="auth.oauth_configured">{{ auth.oauth_configured ? t("OAuth application configured") : t("OAuth application not configured") }}</span>
          </div>
          @if (!auth.enabled) {
            <div class="alert alert-warning"><strong class="alert-title">{{ t("Pending confirmation") }}</strong>{{ t("The platform operator has not enabled the Bing connector yet. Existing records stay readable; new connections and syncs are refused.") }}</div>
          }
          @if (auth.can_manage && auth.enabled) {
            <div class="grid-auto">
              <form class="card stack" (submit)="connectKey($event)" aria-labelledby="bing-key-title">
                <h3 id="bing-key-title">{{ t("Use a Bing Webmaster API key") }}</h3>
                <label for="bing-key-origin">{{ t("Verified project origin") }}</label>
                <select id="bing-key-origin" name="origin" required>
                  @for (origin of auth.origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }
                </select>
                <label for="bing-key-value">{{ t("API key") }}</label>
                <input id="bing-key-value" name="api_key" type="password" autocomplete="off" maxlength="128" required>
                <p class="field-help">{{ t("Generate it in Bing Webmaster Tools settings. It is encrypted on the server, never shown again and deleted if Bing does not confirm exactly one verified site for this origin.") }}</p>
                <label for="bing-key-password">{{ t("Current OrganicSEOOps password") }}</label>
                <input id="bing-key-password" name="password" type="password" autocomplete="current-password" required>
                <div class="button-row"><button type="submit" [disabled]="busy() || loading()">{{ t("Verify and connect") }}</button></div>
              </form>
              <form class="card stack" (submit)="connectOAuth($event)" aria-labelledby="bing-oauth-title">
                <h3 id="bing-oauth-title">{{ t("Sign in with Microsoft") }}</h3>
                <label for="bing-oauth-origin">{{ t("Verified project origin") }}</label>
                <select id="bing-oauth-origin" name="origin" required>
                  @for (origin of auth.origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }
                </select>
                <p class="field-help">{{ t("Continue to Bing to grant read-only access. Tokens stay encrypted on the server.") }}</p>
                <div class="button-row"><button type="submit" class="secondary-button" [disabled]="busy() || loading() || !auth.oauth_configured">{{ t("Continue to Bing") }}</button></div>
                @if (!auth.oauth_configured) { <p class="muted">{{ t("Available after the platform operator configures the Bing OAuth application.") }}</p> }
              </form>
            </div>
          } @else if (!auth.can_manage) { <p class="muted">{{ t("Connecting and syncing require current project management access. Recorded history stays readable.") }}</p> }
          <ul class="record-list">@for (grant of auth.grants; track grant.id) {
            <li class="stack">
              <div class="cluster">
                <strong lang="">{{ grant.origin }}</strong>
                <span class="status-pill" [class.is-success]="grant.state === 'active' && !grant.refresh_unknown" [class.is-warning]="grant.state !== 'active' || grant.refresh_unknown">{{ grant.refresh_unknown ? t("Token refresh unknown") : grant.state === 'active' ? t("Active") : t("Verifying site") }}</span>
                <span class="badge">{{ grant.kind === 'oauth' ? t("OAuth") : t("API key") }}</span>
              </div>
              <p class="muted">{{ t("Bing site") }} <span lang="">{{ grant.site_url ?? t("not yet confirmed") }}</span> · {{ t("connected") }} {{ grant.created_at }}@if (grant.expires_at) { · {{ t("token expiry") }} {{ grant.expires_at }} }</p>
              @if (grant.refresh_unknown) { <p role="status">{{ t("A token refresh has an unknown outcome. Syncs are disabled and nothing retries automatically. Disconnect to delete the local credential.") }}</p> }
              @if (auth.can_manage) {
                <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="disconnect(grant)" [attr.aria-label]="t('Disconnect and delete credential') + ': ' + grant.origin">{{ t("Disconnect and delete credential") }}</button></div>
              }
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No Bing access connected") }}</strong><span>{{ t("No traffic, queries or index state are inferred without a connection.") }}</span></li>
          }</ul>
          @if (auth.has_more) { <p class="muted">{{ t("Only the newest 20 connections are shown.") }}</p> }
          <p class="field-help">{{ t("Bing offers no remote revocation endpoint. Disconnecting deletes the local credential immediately; remove the API key or app access in Bing Webmaster Tools settings yourself.") }}</p>
          @for (exchange of auth.unknown_exchanges; track exchange.id) {
            <div class="alert alert-warning stack">
              <p>{{ t("Consent") }} {{ exchange.id }} · <span lang="">{{ exchange.origin }}</span> — {{ t("the token exchange outcome is unknown and Bing may have issued a token. This does not expire automatically and blocks closure and customer deletion.") }}</p>
              @if (auth.can_manage && exchange.can_report_revoked) {
                <form class="stack" (submit)="reportRevoked($event, exchange.id)">
                  <label class="check-row"><input type="checkbox" name="confirmed" required> {{ t("I removed this application's access in the authorizing Bing account.") }}</label>
                  <label [for]="'bing-report-password-' + exchange.id">{{ t("Current OrganicSEOOps password") }}</label>
                  <input [id]="'bing-report-password-' + exchange.id" name="password" type="password" autocomplete="current-password" required>
                  <div class="button-row"><button type="submit" [disabled]="busy() || loading()">{{ t("Record completed remote removal") }}</button></div>
                </form>
              } @else if (!exchange.can_report_revoked) { <p>{{ t("Wait at least ten minutes after the exchange started, then refresh.") }}</p> }
            </div>
          }
        </section>

        @if (auth.can_manage && auth.enabled) {
          @for (grant of auth.grants; track grant.id) {
            @if (grant.state === 'active' && !grant.refresh_unknown) {
              <section class="card stack" [attr.aria-label]="t('Request a Bing sync for') + ' ' + grant.origin">
                <h2>{{ t("Request a bounded sync") }} · <span lang="">{{ grant.origin }}</span></h2>
                @if (grant.cursor; as cursor) {
                  <ul class="metric-grid">
                    <li class="metric-tile"><span class="metric-label">{{ t("Last result") }}</span><span class="metric-value" lang="">{{ cursor.status }}</span><span class="metric-hint">{{ cursor.last_attempt_at ?? t("never attempted") }}</span></li>
                    <li class="metric-tile"><span class="metric-label">{{ t("Contiguous through") }}</span><span class="metric-value" lang="">{{ cursor.contiguous_reported_through ?? '—' }}</span><span class="metric-hint">{{ t("Complete windows only") }}</span></li>
                    <li class="metric-tile"><span class="metric-label">{{ t("Next start") }}</span><span class="metric-value" lang="">{{ cursor.next_start ?? '—' }}</span><span class="metric-hint">{{ t("quota") }} {{ cursor.quota_state }}</span></li>
                  </ul>
                  @if (cursor.error_category) { <p class="alert alert-info">{{ t("Last attempt:") }} {{ cursor.error_category }}@if (cursor.retry_after) { · {{ t("retry no earlier than") }} {{ cursor.retry_after }} }</p> }
                }
                <form class="filter-bar" (submit)="startSync($event, grant)" (change)="draftSync($event, grant)">
                  <label [for]="'bing-start-' + grant.id">{{ t("Start (inclusive)") }}</label>
                  <input [id]="'bing-start-' + grant.id" name="start" type="date" required [value]="grant.suggested_start">
                  <label [for]="'bing-end-' + grant.id">{{ t("End (inclusive)") }}</label>
                  <input [id]="'bing-end-' + grant.id" name="end" type="date" required [value]="grant.suggested_end">
                  <div class="usage-check" [id]="'bing-usage-check-' + grant.id">
                    <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                      handler="sync_bing_webmaster" [jobInput]="syncEstimateInput(grant)" />
                  </div>
                  <button type="submit" [disabled]="busy() || loading()" [attr.aria-describedby]="'bing-usage-check-' + grant.id">{{ t("Request sync · 1 internal unit") }}</button>
                </form>
                <p class="field-help">{{ t("At most") }} {{ auth.max_window_days }} {{ t("days per request within the local") }} {{ auth.local_history_days }}{{ t("-day bound. Bing's own history is not guaranteed. Query rows are limited to the top") }} {{ auth.query_row_limit }} {{ t("by impressions and use Bing reporting periods, not days.") }}</p>
              </section>
            }
          }
        }
      }

      @if (history(); as data) {
        <section class="stack" aria-labelledby="bing-history-title">
          <h2 id="bing-history-title">{{ t("Sync history") }}</h2>
          <ul class="record-list">@for (job of data.jobs; track job.id) {
            <li class="stack">
              <div class="cluster">
                <strong>{{ t("Sync") }} {{ job.id }}</strong>
                <span class="status-pill" [class]="statusClass(job.status)">{{ job.status }}</span>
                <span class="muted">{{ job.date_start }} – {{ job.date_end }} · {{ job.created_at }}</span>
              </div>
              @if (job.error_category) { <p class="muted">{{ t("Recorded result:") }} {{ job.error_category }}</p> }
              @if (!job.source_current) { <p class="muted">{{ t("Original source authority is no longer current; observations are withheld.") }}</p> }
              @if (job.cancel_requested) { <p class="muted">{{ t("Cancellation requested.") }}</p> }
              <div class="button-row">
                @if (job.source_current && (job.status === 'succeeded' || job.status === 'partially_succeeded')) {
                  <button type="button" class="secondary-button" [disabled]="busy()" (click)="inspect(job.id)" [attr.aria-label]="t('Inspect') + ' ' + t('Sync') + ' ' + job.id">{{ t("Inspect") }}</button>
                }
                @if (access()?.can_manage && (job.status === 'queued' || job.status === 'running') && !job.cancel_requested) {
                  <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancel(job.id)" [attr.aria-label]="t('Cancel') + ' ' + t('Sync') + ' ' + job.id">{{ t("Cancel") }}</button>
                }
              </div>
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No syncs yet") }}</strong><span>{{ t("No traffic or coverage is inferred.") }}</span></li>
          }</ul>
          <div class="pagination">
            @if (before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load()">{{ t("Newest syncs") }}</button> }
            @if (data.next_before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older syncs") }}</button> }
          </div>
        </section>
      }

      @if (selected(); as evidence) {
        <section class="stack" aria-labelledby="bing-evidence-title">
          <h2 id="bing-evidence-title"><span lang="">{{ evidence.origin }}</span> · {{ evidence.date_start }} – {{ evidence.date_end }}</h2>
          <div class="cluster">
            <span class="status-pill" [class.is-success]="evidence.complete_window" [class.is-warning]="!evidence.complete_window">{{ evidence.complete_window ? t("Every requested day returned") : t("Partial provider coverage") }}</span>
            @for (name of sectionNames; track name) {
              <span class="badge" [class.is-success]="evidence.sections[name] === 'available'" [class.is-warning]="evidence.sections[name] !== 'available'">{{ t(sectionLabel[name]) }}: {{ evidence.sections[name] === 'available' ? t("available") : t("unavailable") }}</span>
            }
          </div>
          <ul class="metric-grid">
            <li class="metric-tile"><span class="metric-label">{{ t("Clicks on returned days") }}</span><span class="metric-value">{{ sum(evidence.traffic, 'clicks') ?? '—' }}</span><span class="metric-hint">{{ evidence.traffic.length }} {{ t("days returned") }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t("Impressions on returned days") }}</span><span class="metric-value">{{ sum(evidence.traffic, 'impressions') ?? '—' }}</span><span class="metric-hint">{{ t("Missing days are unknown") }}</span></li>
            <li class="metric-tile"><span class="metric-label">{{ t("Query rows in window") }}</span><span class="metric-value">{{ evidence.query_rows_in_window ?? '—' }}</span><span class="metric-hint">{{ t("top") }} {{ evidence.queries.length }} {{ t("shown") }}</span></li>
          </ul>
          <p class="muted">{{ t("Dates keep the offset Bing returned. Bing reports are not final and coverage is not guaranteed complete. Values are not combined with other search engines.") }}</p>

          <h3>{{ t("Daily traffic") }}</h3>
          <div class="table-scroll" role="region" [attr.aria-label]="t('Daily traffic')" tabindex="0">
            <table><thead><tr><th scope="col">{{ t("Date") }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Impressions") }}</th></tr></thead>
              <tbody>@for (row of evidence.traffic; track row.date) {
                <tr><td lang="">{{ row.date }}</td><td lang="">{{ row.clicks ?? t("Unavailable") }}</td><td lang="">{{ row.impressions ?? t("Unavailable") }}</td></tr>
              } @empty { <tr><td colspan="3">{{ t("No returned rows. This does not establish zero activity.") }}</td></tr> }</tbody>
            </table>
          </div>

          <h3>{{ t("Top queries") }}</h3>
          <div class="table-scroll" role="region" [attr.aria-label]="t('Top queries')" tabindex="0">
            <table><thead><tr><th scope="col">{{ t("Query") }}</th><th scope="col">{{ t("Reporting period") }}</th><th scope="col">{{ t("Impressions") }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Avg. impression position") }}</th><th scope="col">{{ t("Avg. click position") }}</th></tr></thead>
              <tbody>@for (row of evidence.queries; track $index) {
                <tr><td lang="">{{ row.query }}@if (row.query_truncated) {…}</td><td lang="">{{ row.period_date }}</td><td lang="">{{ row.impressions ?? t("Unavailable") }}</td><td lang="">{{ row.clicks ?? t("Unavailable") }}</td><td lang="">{{ row.avg_impression_position ?? t("Unavailable") }}</td><td lang="">{{ row.avg_click_position ?? t("Unavailable") }}</td></tr>
              } @empty { <tr><td colspan="6">{{ t("No query rows returned or the section was unavailable.") }}</td></tr> }</tbody>
            </table>
          </div>

          <h3>{{ t("Crawl and index counts") }}</h3>
          <div class="table-scroll" role="region" [attr.aria-label]="t('Crawl and index counts')" tabindex="0">
            <table><thead><tr><th scope="col">{{ t("Date") }}</th>@for (field of crawlFields; track field[0]) { <th scope="col">{{ t(field[1]) }}</th> }</tr></thead>
              <tbody>@for (row of evidence.crawl; track row.date) {
                <tr><td lang="">{{ row.date }}</td>@for (field of crawlFields; track field[0]) { <td lang="">{{ row[field[0]] ?? t("Unavailable") }}</td> }</tr>
              } @empty { <tr><td [attr.colspan]="crawlFields.length + 1">{{ t("No crawl rows returned or the section was unavailable.") }}</td></tr> }</tbody>
            </table>
          </div>

          <h3>{{ t("Sitemaps and feeds") }}</h3>
          <div class="table-scroll" role="region" [attr.aria-label]="t('Sitemaps and feeds')" tabindex="0">
            <table><thead><tr><th scope="col">{{ t("URL") }}</th><th scope="col">{{ t("Type") }}</th><th scope="col">{{ t("Status") }}</th><th scope="col">{{ t("URLs") }}</th><th scope="col">{{ t("Last crawled") }}</th><th scope="col">{{ t("Submitted") }}</th></tr></thead>
              <tbody>@for (row of evidence.sitemaps; track $index) {
                <tr><td lang="">{{ row.url ?? t("Outside this origin (withheld)") }}</td><td lang="">{{ row.type ?? '—' }}</td><td lang="">{{ row.status ?? '—' }}</td><td lang="">{{ row.url_count ?? t("Unavailable") }}</td><td lang="">{{ row.last_crawled ?? t("Unknown") }}</td><td lang="">{{ row.submitted ?? t("Unknown") }}</td></tr>
              } @empty { <tr><td colspan="6">{{ t("No sitemaps returned or the section was unavailable.") }}</td></tr> }</tbody>
            </table>
          </div>
        </section>
      }
      <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh access and history") }}</button></div>
    </section>`,
  styles: `section { overflow-wrap: anywhere; } .card h3, .card h2 { margin: 0; } .filter-bar input[type="date"] { max-width: 12rem; } .filter-bar .usage-check { flex: 1 1 100%; min-width: 0; }`,
})
export class ProjectBing implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  textLanguage(text: string) { return Object.hasOwn(bingTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(bingTurkish, text) : text; }
  readonly sectionNames = ['traffic', 'queries', 'crawl', 'sitemaps'] as const;
  readonly sectionLabel: Record<string, string> = { traffic: 'Traffic', queries: 'Queries', crawl: 'Crawl', sitemaps: 'Sitemaps' };
  readonly crawlFields: [string, string][] = [['CrawledPages', 'Crawled pages'], ['InIndex', 'In index'], ['CrawlErrors', 'Crawl errors'],
    ['BlockedByRobotsTxt', 'Blocked by robots.txt'], ['Code4xx', '4xx'], ['Code5xx', '5xx'], ['InLinks', 'Inbound links']];
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  private readonly requestKeys = new Map<string, string>();
  readonly access = signal<Access | null>(null); readonly history = signal<History | null>(null);
  readonly selected = signal<Evidence | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Bing Webmaster statistics')} — OrganicSEOOps`));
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
  /** C22.1n: per grant, the last valid `{grant_id, date_start, date_end}` drafted from that grant's form; cleared by `clear()`. */
  private readonly syncDrafts = signal<Readonly<Record<number, Record<string, unknown>>>>({});
  /** Shown only while `startSync()` would send: manage access, connector enabled, grant active and not `refresh_unknown`. */
  private syncAllowed(grant: Grant) {
    const auth = this.access();
    return !!auth?.can_manage && auth.enabled && grant.state === 'active' && !grant.refresh_unknown;
  }
  syncEstimateInput(grant: Grant) { return this.syncAllowed(grant) && !this.busy() ? this.syncDrafts()[grant.id] ?? null : null; }
  /** The dates `startSync()` sends from this grant's form. */
  private formWindow(form: HTMLFormElement) {
    const data = new FormData(form); return { start: String(data.get('start') ?? ''), end: String(data.get('end') ?? '') };
  }
  /** Form-level `change`: `checkValidity()` only, never `reportValidity()`; `null` where the launch's own checks or the validator refuse. */
  draftSync(event: Event, grant: Grant) { this.draftForm(event.currentTarget as HTMLFormElement, grant); }
  private draftForm(form: HTMLFormElement, grant: Grant) {
    const { start, end } = this.formWindow(form);
    const input = !this.busy() && this.syncAllowed(grant) && form.checkValidity() ? syncWindowInput(grant.id, start, end) : null;
    this.syncDrafts.update(({ [grant.id]: _previous, ...rest }) => input ? { ...rest, [grant.id]: input } : rest);
  }
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef); private readonly injector = inject(Injector);
  /** C22.1q: after the access load renders, draft every shown grant form from the dates it holds (the pre-filled suggested
   *  window, or the dates a launch left in a kept form), so a sync never launches without its line; same gates as `draftSync`. */
  private seedSyncDrafts(generation: number) {
    afterNextRender(() => {
      if (!this.current(generation)) return;
      for (const grant of this.access()?.grants ?? []) {
        const form = this.host.nativeElement.querySelector<HTMLInputElement>(`#bing-start-${grant.id}`)?.form;
        if (form) this.draftForm(form, grant);
      }
    }, { injector: this.injector });
  }
  private clear() {
    ++this.generation; this.access.set(null); this.history.set(null); this.selected.set(null); this.syncDrafts.set({});
    this.busy.set(false); this.loading.set(false); this.error.set(''); this.message.set('');
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh to recheck access.'); }
  }
  statusClass(status: string) {
    return 'status-pill ' + (status === 'succeeded' ? 'is-success' : status === 'partially_succeeded' ? 'is-warning'
      : status === 'failed' ? 'is-danger' : status === 'cancelled' ? '' : 'is-info');
  }
  sum(rows: Traffic[], field: 'clicks' | 'impressions') {
    const values = rows.map((row) => row[field]).filter((value): value is number => value !== null);
    return values.length ? values.reduce((total, value) => total + value, 0) : null;
  }
  private validAccess(value: unknown): value is Access {
    const auth = value as Access;
    return !!auth && typeof auth === 'object' && auth.project_id === this.projectId && typeof auth.can_manage === 'boolean'
      && typeof auth.enabled === 'boolean' && typeof auth.oauth_configured === 'boolean' && typeof auth.has_more === 'boolean'
      && Array.isArray(auth.origins) && auth.origins.length <= 20 && auth.origins.every((origin) => typeof origin === 'string')
      && [auth.max_window_days, auth.local_history_days, auth.query_row_limit].every((n) => Number.isSafeInteger(n) && n > 0)
      && Array.isArray(auth.unknown_exchanges) && auth.unknown_exchanges.length <= 20
      && auth.unknown_exchanges.every((item) => Number.isSafeInteger(item.id) && item.id > 0 && typeof item.origin === 'string'
        && typeof item.can_report_revoked === 'boolean')
      && Array.isArray(auth.grants) && auth.grants.length <= 20
      && auth.grants.every((grant) => Number.isSafeInteger(grant.id) && grant.id > 0 && typeof grant.origin === 'string'
        && ['oauth', 'api_key'].includes(grant.kind) && ['verifying', 'active'].includes(grant.state)
        && Number.isSafeInteger(grant.revision) && grant.revision >= 0 && typeof grant.refresh_unknown === 'boolean'
        && typeof grant.suggested_start === 'string' && typeof grant.suggested_end === 'string'
        && (grant.cursor === null || typeof grant.cursor === 'object'));
  }
  private validJob(value: unknown): value is Sync {
    const job = value as Sync;
    if (!job || typeof job !== 'object' || !Number.isSafeInteger(job.id) || job.id < 1 || job.project_id !== this.projectId
      || typeof job.status !== 'string' || typeof job.source_current !== 'boolean' || typeof job.date_start !== 'string'
      || typeof job.date_end !== 'string') return false;
    const evidence = job.evidence;
    if (!evidence) return true;
    const count = (n: unknown) => n === null || Number.isSafeInteger(n) && (n as number) >= 0;
    return job.source_current && ['succeeded', 'partially_succeeded'].includes(job.status)
      && evidence.method === METHOD && evidence.provider === 'bing_webmaster' && typeof evidence.origin === 'string'
      && !!evidence.sections && this.sectionNames.every((name) => typeof evidence.sections[name] === 'string')
      && Array.isArray(evidence.traffic) && evidence.traffic.length <= 31
      && evidence.traffic.every((row) => typeof row.date === 'string' && count(row.clicks) && count(row.impressions))
      && Array.isArray(evidence.queries) && evidence.queries.length <= 50
      && evidence.queries.every((row) => typeof row.query === 'string' && count(row.clicks) && count(row.impressions)
        && [row.avg_impression_position, row.avg_click_position].every((v) => v === null || typeof v === 'string'))
      && Array.isArray(evidence.crawl) && evidence.crawl.length <= 31
      && evidence.crawl.every((row) => typeof row.date === 'string' && this.crawlFields.every(([field]) => count(row[field])))
      && Array.isArray(evidence.sitemaps) && evidence.sitemaps.length <= 20
      && evidence.sitemaps.every((row) => (row.url === null || typeof row.url === 'string') && count(row.url_count));
  }
  async load(before: number | null = null) {
    if (document.hidden || this.destroy.destroyed) { this.clear(); return; }
    if (![this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      this.clear(); this.error.set('Choose a valid organization and project.'); return;
    }
    this.clear(); this.before = before; const generation = this.generation; this.loading.set(true);
    try {
      const [grants, syncs] = await Promise.all([this.api.bingGrants(this.organizationId, this.projectId),
        this.api.bingSyncs(this.organizationId, this.projectId, 0, before)]);
      if (!this.current(generation)) return;
      const page = syncs.body as unknown as History;
      if (grants.status !== 200 || !this.validAccess(grants.body) || syncs.status !== 200 || page.project_id !== this.projectId
        || page.method !== METHOD || !Array.isArray(page.jobs) || page.jobs.length > 20
        || !page.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || page.next_before !== null && (!Number.isSafeInteger(page.next_before) || page.next_before < 1)) throw new Error();
      this.access.set(grants.body as unknown as Access); this.history.set(page); this.seedSyncDrafts(generation);
    } catch { if (this.current(generation)) this.error.set('Bing access or history is unavailable. Refresh to recheck project access.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }
  async connectKey(event: Event) {
    event.preventDefault();
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    const origin = String(data.get('origin') ?? ''); const key = String(data.get('api_key') ?? '');
    if (this.busy() || !this.access()?.can_manage || !this.access()?.origins.includes(origin) || !form.reportValidity()) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const auth = await this.api.reauthenticate(String(data.get('password') ?? ''));
      if (!this.current(generation)) return;
      if (auth.status !== 200) throw new Error();
      const response = await this.api.connectBingApiKey(this.organizationId, this.projectId, origin, key);
      form.reset();
      if (!this.current(generation)) return;
      if (response.status !== 201 || response.body['project_id'] !== this.projectId) {
        this.error.set(response.status === 409 && response.body['code'] ? 'Bing did not confirm one verified site for this exact origin. The key was deleted locally.'
          : 'Connection was not confirmed. Check the origin and key, or disconnect existing access for this origin first.');
        return;
      }
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Bing access verified for this origin. You can now request a bounded sync.');
    } catch { form.reset(); if (this.current(generation)) this.error.set('Connection was not confirmed. Reauthenticate and refresh access.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async connectOAuth(event: Event) {
    event.preventDefault();
    const origin = String(new FormData(event.target as HTMLFormElement).get('origin') ?? '');
    if (this.busy() || !this.access()?.can_manage || !this.access()?.oauth_configured || !this.access()?.origins.includes(origin)) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.startBingConsent(this.organizationId, this.projectId, origin);
      if (!this.current(generation)) return;
      const value = response.body['authorization_url'];
      if (response.status !== 200 || typeof value !== 'string') throw new Error();
      const url = new URL(value);
      if (url.origin !== 'https://www.bing.com' || url.pathname.toLowerCase() !== '/webmasters/oauth/authorize' || url.hash
        || url.username || url.password || url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('state')) throw new Error();
      window.location.assign(url.href);
    } catch { if (this.current(generation)) this.error.set('Consent could not be started. Refresh access, origin and connection configuration.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async disconnect(grant: Grant) {
    if (this.busy() || !this.access()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const response = await this.api.disconnectBingGrant(this.organizationId, this.projectId, grant.id, grant.revision);
      if (!this.current(generation)) return;
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set(response.status === 200
        ? 'Local credential deleted. Remove the API key or app access in Bing Webmaster Tools settings too.'
        : 'Disconnect is unconfirmed. Refresh connection status before retrying.');
    } catch { if (this.current(generation)) this.error.set('Disconnect is unconfirmed. Refresh connection status before retrying.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async reportRevoked(event: Event, intentId: number) {
    event.preventDefault();
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    if (this.busy() || !this.access()?.can_manage || data.get('confirmed') !== 'on' || !form.reportValidity()
      || !this.access()?.unknown_exchanges.some((item) => item.id === intentId && item.can_report_revoked)) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const auth = await this.api.reauthenticate(String(data.get('password') ?? ''));
      form.reset();
      if (!this.current(generation)) return;
      if (auth.status !== 200) throw new Error();
      const response = await this.api.reportBingExchangeRevoked(this.organizationId, this.projectId, intentId);
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['state'] !== 'user_reported_revoked_not_provider_verified') throw new Error();
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Your completed-removal report was recorded. Provider verification remains separate.');
    } catch { if (this.current(generation)) this.error.set('Removal report was not confirmed. Reauthenticate and refresh the exchange status.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async startSync(event: Event, grant: Grant) {
    event.preventDefault();
    if (this.busy() || !this.access()?.can_manage || grant.state !== 'active' || grant.refresh_unknown) return;
    const { start, end } = this.formWindow(event.target as HTMLFormElement);
    const fingerprint = JSON.stringify([this.organizationId, this.projectId, grant.id, start, end]);
    let key = this.requestKeys.get(fingerprint);
    if (!key) { key = crypto.randomUUID(); this.requestKeys.set(fingerprint, key); }
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const response = await this.api.startBingSync(this.organizationId, this.projectId,
        { grant_id: grant.id, revision: grant.revision, date_start: start, date_end: end, request_key: key });
      if (!this.current(generation)) return;
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || !this.validJob(response.body['job'])) throw new Error();
      this.requestKeys.delete(fingerprint);
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Sync recorded. Refresh for worker completion and the next cursor window.');
    } catch { if (this.current(generation)) this.error.set('Sync was not confirmed. Check dates, unfinished work and the retry interval, then refresh.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async inspect(id: number) {
    if (this.busy()) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.bingSyncs(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || !this.validJob(job) || job.id !== id || !job.evidence) throw new Error();
      this.selected.set(job.evidence);
    } catch { if (this.current(generation)) this.error.set('Current observations are unavailable. Refresh source access.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async cancel(id: number) {
    if (this.busy() || !this.access()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.bingSyncs(this.organizationId, this.projectId, id, null, true);
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId) throw new Error();
      await this.load(this.before);
    } catch { if (this.current(generation)) this.error.set('Cancellation is unconfirmed. Refresh sync history.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const bingTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "Search data source": "Arama veri kaynağı",
  "Bing Webmaster statistics": "Bing Webmaster istatistikleri",
  "Connect one verified project origin with read-only access, then request bounded windows of Bing traffic, top queries, crawl counts and sitemap status. Bing data stays separate from Google and Yandex data; missing values are unknown, not zero.": "Doğrulanmış bir proje kaynağını salt okunur erişimle bağlayın, ardından Bing trafiği, en çok görülen sorgular, tarama sayıları ve site haritası durumu için sınırlı aralıklar isteyin. Bing verileri Google ve Yandex verilerinden ayrı tutulur; eksik değerler sıfır değil, bilinmeyendir.",
  "Loading current Bing access and sync history.": "Güncel Bing erişimi ve eşitleme geçmişi yükleniyor.",
  "Connection": "Bağlantı",
  "Connector enabled": "Bağlayıcı etkin",
  "Connector off until live verification": "Bağlayıcı canlı doğrulamaya kadar kapalı",
  "OAuth application configured": "OAuth uygulaması yapılandırıldı",
  "OAuth application not configured": "OAuth uygulaması yapılandırılmadı",
  "Pending confirmation": "Onay bekleniyor",
  "The platform operator has not enabled the Bing connector yet. Existing records stay readable; new connections and syncs are refused.": "Platform operatörü Bing bağlayıcısını henüz etkinleştirmedi. Mevcut kayıtlar okunabilir kalır; yeni bağlantılar ve eşitlemeler reddedilir.",
  "Use a Bing Webmaster API key": "Bing Webmaster API anahtarı kullan",
  "Verified project origin": "Doğrulanmış proje kaynağı",
  "API key": "API anahtarı",
  "Generate it in Bing Webmaster Tools settings. It is encrypted on the server, never shown again and deleted if Bing does not confirm exactly one verified site for this origin.": "Anahtarı Bing Webmaster Araçları ayarlarında oluşturun. Sunucuda şifrelenir, bir daha gösterilmez ve Bing bu kaynak için tam olarak bir doğrulanmış site onaylamazsa silinir.",
  "Current OrganicSEOOps password": "Güncel OrganicSEOOps parolası",
  "Verify and connect": "Doğrula ve bağla",
  "Sign in with Microsoft": "Microsoft ile oturum aç",
  "Continue to Bing to grant read-only access. Tokens stay encrypted on the server.": "Salt okunur erişim vermek için Bing'e devam edin. Belirteçler sunucuda şifreli kalır.",
  "Continue to Bing": "Bing'e devam et",
  "Available after the platform operator configures the Bing OAuth application.": "Platform operatörü Bing OAuth uygulamasını yapılandırdıktan sonra kullanılabilir.",
  "Connecting and syncing require current project management access. Recorded history stays readable.": "Bağlanmak ve eşitlemek güncel proje yönetimi erişimi gerektirir. Kayıtlı geçmiş okunabilir kalır.",
  "Token refresh unknown": "Belirteç yenileme sonucu bilinmiyor",
  "Active": "Etkin",
  "Verifying site": "Site doğrulanıyor",
  "OAuth": "OAuth",
  "Bing site": "Bing sitesi",
  "not yet confirmed": "henüz doğrulanmadı",
  "connected": "bağlandı",
  "token expiry": "belirteç bitişi",
  "A token refresh has an unknown outcome. Syncs are disabled and nothing retries automatically. Disconnect to delete the local credential.": "Bir belirteç yenilemesinin sonucu bilinmiyor. Eşitlemeler devre dışı ve hiçbir şey otomatik olarak yeniden denenmez. Yerel kimlik bilgisini silmek için bağlantıyı kesin.",
  "Disconnect and delete credential": "Bağlantıyı kes ve kimlik bilgisini sil",
  "No Bing access connected": "Bağlı Bing erişimi yok",
  "No traffic, queries or index state are inferred without a connection.": "Bağlantı olmadan trafik, sorgu veya dizin durumu çıkarılmaz.",
  "Only the newest 20 connections are shown.": "Yalnızca en yeni 20 bağlantı gösterilir.",
  "Bing offers no remote revocation endpoint. Disconnecting deletes the local credential immediately; remove the API key or app access in Bing Webmaster Tools settings yourself.": "Bing uzaktan iptal uç noktası sunmaz. Bağlantıyı kesmek yerel kimlik bilgisini hemen siler; API anahtarını veya uygulama erişimini Bing Webmaster Araçları ayarlarından kendiniz kaldırın.",
  "Consent": "Onay",
  "the token exchange outcome is unknown and Bing may have issued a token. This does not expire automatically and blocks closure and customer deletion.": "belirteç değişiminin sonucu bilinmiyor ve Bing bir belirteç vermiş olabilir. Bu durum kendiliğinden sona ermez; kapatmayı ve müşteri verisi silmeyi engeller.",
  "I removed this application's access in the authorizing Bing account.": "Bu uygulamanın erişimini yetki veren Bing hesabından kaldırdım.",
  "Record completed remote removal": "Tamamlanan uzaktan kaldırmayı kaydet",
  "Wait at least ten minutes after the exchange started, then refresh.": "Değişim başladıktan sonra en az on dakika bekleyin, ardından yenileyin.",
  "Request a Bing sync for": "Bing eşitlemesi iste:",
  "Request a bounded sync": "Sınırlı eşitleme iste",
  "Last result": "Son sonuç",
  "never attempted": "hiç denenmedi",
  "Contiguous through": "Kesintisiz son tarih",
  "Complete windows only": "Yalnızca tam aralıklar",
  "Next start": "Sonraki başlangıç",
  "quota": "kota",
  "Last attempt:": "Son deneme:",
  "retry no earlier than": "en erken yeniden deneme",
  "Start (inclusive)": "Başlangıç (dahil)",
  "End (inclusive)": "Bitiş (dahil)",
  "Request sync · 1 internal unit": "Eşitleme iste · 1 uygulama içi birim",
  "At most": "En çok",
  "days per request within the local": "gün / istek; yerel sınır",
  "-day bound. Bing's own history is not guaranteed. Query rows are limited to the top": " gün. Bing'in kendi geçmişi garanti edilmez. Sorgu satırları gösterime göre en çok",
  "by impressions and use Bing reporting periods, not days.": "satırla sınırlıdır ve gün değil Bing raporlama dönemlerini kullanır.",
  "Sync history": "Eşitleme geçmişi",
  "Sync": "Eşitleme",
  "Recorded result:": "Kaydedilen sonuç:",
  "Original source authority is no longer current; observations are withheld.": "Özgün kaynak yetkisi artık güncel değil; gözlemler gösterilmiyor.",
  "Cancellation requested.": "İptal istendi.",
  "Inspect": "İncele",
  "Cancel": "İptal et",
  "No syncs yet": "Henüz eşitleme yok",
  "No traffic or coverage is inferred.": "Trafik veya kapsam sonucu çıkarılmaz.",
  "Newest syncs": "En yeni eşitlemeler",
  "Older syncs": "Daha eski eşitlemeler",
  "Every requested day returned": "İstenen her gün döndü",
  "Partial provider coverage": "Kısmi sağlayıcı kapsamı",
  "Traffic": "Trafik",
  "Queries": "Sorgular",
  "Crawl": "Tarama",
  "Sitemaps": "Site haritaları",
  "available": "kullanılabilir",
  "unavailable": "kullanılamıyor",
  "Clicks on returned days": "Dönen günlerdeki tıklamalar",
  "days returned": "gün döndü",
  "Impressions on returned days": "Dönen günlerdeki gösterimler",
  "Missing days are unknown": "Eksik günler bilinmiyor",
  "Query rows in window": "Aralıktaki sorgu satırları",
  "top": "en üst",
  "shown": "gösteriliyor",
  "Dates keep the offset Bing returned. Bing reports are not final and coverage is not guaranteed complete. Values are not combined with other search engines.": "Tarihler Bing'in döndürdüğü saat farkını korur. Bing raporları kesin değildir ve kapsamın tam olduğu garanti edilmez. Değerler diğer arama motorlarıyla birleştirilmez.",
  "Daily traffic": "Günlük trafik",
  "Date": "Tarih",
  "Clicks": "Tıklamalar",
  "Impressions": "Gösterimler",
  "Unavailable": "Kullanılamıyor",
  "No returned rows. This does not establish zero activity.": "Satır dönmedi. Bu, etkinliğin sıfır olduğunu göstermez.",
  "Top queries": "En çok görülen sorgular",
  "Query": "Sorgu",
  "Reporting period": "Raporlama dönemi",
  "Avg. impression position": "Ort. gösterim konumu",
  "Avg. click position": "Ort. tıklama konumu",
  "No query rows returned or the section was unavailable.": "Sorgu satırı dönmedi veya bölüm kullanılamadı.",
  "Crawl and index counts": "Tarama ve dizin sayıları",
  "Crawled pages": "Taranan sayfalar",
  "In index": "Dizinde",
  "Crawl errors": "Tarama hataları",
  "Blocked by robots.txt": "robots.txt ile engellenen",
  "Inbound links": "Gelen bağlantılar",
  "No crawl rows returned or the section was unavailable.": "Tarama satırı dönmedi veya bölüm kullanılamadı.",
  "Sitemaps and feeds": "Site haritaları ve beslemeler",
  "URL": "URL",
  "Type": "Tür",
  "Status": "Durum",
  "URLs": "URL'ler",
  "Last crawled": "Son tarama",
  "Submitted": "Gönderildi",
  "Outside this origin (withheld)": "Bu kaynağın dışında (gösterilmiyor)",
  "Unknown": "Bilinmiyor",
  "No sitemaps returned or the section was unavailable.": "Site haritası dönmedi veya bölüm kullanılamadı.",
  "Refresh access and history": "Erişimi ve geçmişi yenile",
  "Private data cleared while hidden. Refresh to recheck access.": "Sayfa gizliyken özel veriler temizlendi. Erişimi yeniden denetlemek için yenileyin.",
  "Choose a valid organization and project.": "Geçerli bir kuruluş ve proje seçin.",
  "Bing access or history is unavailable. Refresh to recheck project access.": "Bing erişimi veya geçmişi kullanılamıyor. Proje erişimini yeniden denetlemek için yenileyin.",
  "Bing did not confirm one verified site for this exact origin. The key was deleted locally.": "Bing bu kaynak için tek bir doğrulanmış site onaylamadı. Anahtar yerel olarak silindi.",
  "Connection was not confirmed. Check the origin and key, or disconnect existing access for this origin first.": "Bağlantı doğrulanmadı. Kaynağı ve anahtarı denetleyin ya da önce bu kaynak için mevcut erişimin bağlantısını kesin.",
  "Bing access verified for this origin. You can now request a bounded sync.": "Bu kaynak için Bing erişimi doğrulandı. Artık sınırlı bir eşitleme isteyebilirsiniz.",
  "Connection was not confirmed. Reauthenticate and refresh access.": "Bağlantı doğrulanmadı. Yeniden kimlik doğrulayın ve erişimi yenileyin.",
  "Consent could not be started. Refresh access, origin and connection configuration.": "Onay başlatılamadı. Erişimi, kaynağı ve bağlantı yapılandırmasını yenileyin.",
  "Local credential deleted. Remove the API key or app access in Bing Webmaster Tools settings too.": "Yerel kimlik bilgisi silindi. API anahtarını veya uygulama erişimini Bing Webmaster Araçları ayarlarından da kaldırın.",
  "Disconnect is unconfirmed. Refresh connection status before retrying.": "Bağlantı kesme doğrulanmadı. Yeniden denemeden önce bağlantı durumunu yenileyin.",
  "Your completed-removal report was recorded. Provider verification remains separate.": "Tamamlanan kaldırma bildiriminiz kaydedildi. Sağlayıcı doğrulaması ayrıca yapılır.",
  "Removal report was not confirmed. Reauthenticate and refresh the exchange status.": "Kaldırma bildirimi doğrulanmadı. Yeniden kimlik doğrulayın ve değişim durumunu yenileyin.",
  "Sync recorded. Refresh for worker completion and the next cursor window.": "Eşitleme kaydedildi. İşleyici sonucu ve sonraki aralık için yenileyin.",
  "Sync was not confirmed. Check dates, unfinished work and the retry interval, then refresh.": "Eşitleme doğrulanmadı. Tarihleri, bitmemiş işleri ve yeniden deneme aralığını denetleyip yenileyin.",
  "Current observations are unavailable. Refresh source access.": "Güncel gözlemler kullanılamıyor. Kaynak erişimini yenileyin.",
  "Cancellation is unconfirmed. Refresh sync history.": "İptal doğrulanmadı. Eşitleme geçmişini yenileyin.",
};
