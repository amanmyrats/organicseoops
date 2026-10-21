import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { ProjectYandexSync, type YandexSyncGrant } from './project-yandex-sync';

type Row = { date: string; host: string; url: string; query: string; region: string;
  clicks: number; impressions: number; ranking: string | null };
type Evidence = { provider: string; method: string; origin: string; date_start: string; date_end: string;
  source_sha256: string; timezone: string; coverage: string; rows: Row[] };
type Import = { id: number; project_id: number; handler: string; status: string; created_at: string;
  updated_at: string; error_category: string; source_current: boolean; cancel_requested: boolean; evidence: Evidence | null };
type Page = { project_id: number; method: string; can_import: boolean; origins: string[]; jobs: Import[]; next_before: number | null };
type Grant = YandexSyncGrant & { expires_at: string; scope: string; can_report_refresh_revoked: boolean };
type UnknownExchange = { id: number; origin: string; created_at: string; can_report_revoked: boolean };
type Consent = { project_id: number; can_manage: boolean; application_configured: boolean; has_more: boolean; grants: Grant[]; unknown_exchanges: UnknownExchange[] };

@Component({
  selector: 'app-project-yandex',
  imports: [RouterLink, ProjectYandexSync],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="yandex-title">
      <h1 id="yandex-title">{{ t("Yandex Webmaster exports and API history") }}</h1>
      @if (uiLanguage() === 'tr') { <p role="status">{{ t("Unreviewed Turkish interface draft in local development. Bilingual approval is pending.") }}</p> }
      <p><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
      <p>{{ t("Import an authorized advanced query-by-URL CSV export. Yandex data stays separate from Google data. Connect a verified origin with read-only Yandex consent for bounded aggregate history. Indexing and sitemap operations are unavailable here.") }}</p>
      <p><a href="https://yandex.ru/support/webmaster/en/service/queries-export" target="_blank" rel="noopener noreferrer">{{ t("Official export instructions (opens a new tab)") }}</a></p>
      @if (loading()) { <p role="status">{{ t("Loading current project access and import history.") }}</p> }
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message(), noticeValue()) }}</p> }
      @if (page(); as data) {
        <h2>{{ t("Yandex connection") }}</h2>
        @if (consent(); as auth) {
          @if (auth.can_manage && auth.application_configured) {
            <form (submit)="connect($event)">
              <label for="yandex-consent-origin">{{ t("Origin to authorize") }}</label>
              <select id="yandex-consent-origin" name="origin" required>
                @for (origin of data.origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }
              </select>
              <p>{{ t("Continue to Yandex to grant read-only site-information access. The selected origin must be verified in Yandex Webmaster. Tokens stay encrypted on the server. API history uses separate, explicitly budgeted requests below.") }}</p>
              <button type="submit" [disabled]="busy() || loading()">{{ t("Continue to Yandex") }}</button>
            </form>
          } @else if (!auth.application_configured) { <p>{{ t("The platform operator has not configured the Yandex application yet. CSV imports remain available.") }}</p> }
          <ul>@for (grant of auth.grants; track grant.id) {
            <li><span lang="">{{ grant.origin }}</span> · {{ grant.state }} {{ t("· token expiry") }} {{ grant.expires_at }}
              @if (auth.can_manage && grant.state !== 'revoked' && !grant.refresh_unknown) {
                <button type="button" [disabled]="busy() || loading()" (click)="disconnect(grant)">{{ t("Disconnect grant") }} {{ grant.id }}</button>
              }
              @if (grant.state === 'revocation_pending') { <p>{{ t("Local use is disabled. Remote revocation remains unconfirmed; retry disconnect.") }}</p> }
              @if (grant.refresh_unknown) {
                <p role="status">{{ t("Token refresh is pending or has an unknown outcome. Local source use is disabled; it will not retry automatically.") }}</p>
                @if (auth.can_manage && grant.can_report_refresh_revoked) {
                  <form (submit)="reportRevoked($event, grant.id, true)">
                    <p>{{ t("Revoke this application's access in the authorizing Yandex account first. This records your report, not provider verification.") }}</p>
                    <label><input name="confirmed" type="checkbox" required> {{ t("I completed remote revocation in the authorizing Yandex account.") }}</label>
                    <label [for]="'yandex-refresh-password-' + grant.id">{{ t("Current OrganicSEOOps password") }}</label>
                    <input [id]="'yandex-refresh-password-' + grant.id" name="password" type="password" autocomplete="current-password" required>
                    <button type="submit" [disabled]="busy() || loading()">{{ t("Record completed remote revocation") }}</button>
                  </form>
                } @else { <p>{{ t("Wait at least ten minutes from refresh initiation, then refresh connection status before recording completed remote revocation.") }}</p> }
              }
            </li>
          } @empty { <li>{{ t("No active or pending Yandex grants.") }}</li> }</ul>
          @if (auth.has_more) { <p>{{ t("Only the newest 20 active or pending grants are shown. Disconnect and refresh to reach older pending records.") }}</p> }
          <app-project-yandex-sync [organizationId]="organizationId" [projectId]="projectId"
            [canManage]="auth.can_manage" [grants]="auth.grants" [requestKeys]="syncRequestKeys" [language]="uiLanguage()" />
          @for (exchange of auth.unknown_exchanges; track exchange.id) {
            <p role="status">{{ t("Consent") }} {{ exchange.id }} {{ t("for") }} <span lang="">{{ exchange.origin }}</span> {{ t("has an unknown token-exchange outcome. It may have issued a remote token. This state does not expire automatically and blocks application rotation and customer deletion.") }}</p>
            @if (auth.can_manage && exchange.can_report_revoked) {
              <form (submit)="reportRevoked($event, exchange.id)">
                <p>{{ t("In the Yandex account that authorized this request, revoke this application's access on the data-access rights page first. This records your report, not independent provider verification.") }}</p>
                <label><input type="checkbox" name="confirmed" required> {{ t("I completed remote revocation in the authorizing Yandex account.") }}</label>
                <label [for]="'yandex-report-password-' + exchange.id">{{ t("Current OrganicSEOOps password") }}</label>
                <input [id]="'yandex-report-password-' + exchange.id" name="password" type="password" autocomplete="current-password" required>
                <button type="submit" [disabled]="busy() || loading()">{{ t("Record completed remote revocation") }}</button>
              </form>
            } @else if (!exchange.can_report_revoked) { <p>{{ t("Wait at least ten minutes after the exchange started, then refresh before recording completed remote revocation.") }}</p> }
          }
        } @else { <p>{{ t("Connection status unavailable. Refresh before starting or disconnecting consent.") }}</p> }
        @if (data.can_import) {
          <form #uploadForm (submit)="upload($event)">
            <label for="yandex-origin">{{ t("Exact project origin") }}</label>
            <select id="yandex-origin" name="origin" required>
              @for (origin of data.origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }
            </select>
            <label for="yandex-start">{{ t("Inclusive export start") }}</label><input id="yandex-start" name="start" type="date" required>
            <label for="yandex-end">{{ t("Inclusive export end") }}</label><input id="yandex-end" name="end" type="date" required>
            <label for="yandex-file">{{ t("UTF-8 CSV export") }}</label><input id="yandex-file" name="file" type="file" accept=".csv,text/csv" required>
            <p>{{ t("At most 1 MiB, 100 rows and 24 KiB of parsed evidence; split larger exports before uploading. Use the eight official English or Russian headers, comma or semicolon separators and YYYY-MM-DD dates. Required columns: Date, Host, URL, Query, Region, Clicks, Impressions, Ranking. Every URL and host must match the selected origin. Raw CSV and file names are not stored.") }}</p>
            <label><input name="authorized" type="checkbox" required> {{ t("I am authorized to import this Yandex export for this project.") }}</label>
            <button type="submit" [disabled]="busy() || loading()">{{ t("Import · maximum 1 internal unit") }}</button>
          </form>
        } @else { <p>{{ t("Importing requires current project management and job-launch access. Existing evidence remains available to project readers.") }}</p> }
        <h2>{{ t("Import history") }}</h2>
        <ul>@for (job of data.jobs; track job.id) {
          <li>{{ t("Import") }} {{ job.id }} · {{ job.status }} · {{ job.created_at }}
            @if (job.error_category) { <p>{{ t("Import unavailable:") }} {{ job.error_category }}{{ t(". Check access and allowance before a new upload.") }}</p> }
            @if (!job.source_current) { <p>{{ t("Original uploader authority or project origin is no longer current. Evidence is withheld.") }}</p> }
            @if (job.cancel_requested) { <p>{{ t("Cancellation requested.") }}</p> }
            @if (job.status === 'succeeded' && job.source_current) {
              <button type="button" [disabled]="busy()" (click)="inspect(job.id)">{{ t("Inspect import") }} {{ job.id }}</button>
            }
            @if ((job.status === 'queued' || job.status === 'running') && data.can_import) {
              <button type="button" [disabled]="busy()" (click)="cancel(job.id)">{{ t("Cancel import") }} {{ job.id }}</button>
            }
          </li>
        } @empty { <li>{{ t("No imports on this page. Missing data is unknown, not zero traffic.") }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older imports") }}</button> }
        @if (before !== null) { <button type="button" [disabled]="busy()" (click)="load()">{{ t("Newest imports") }}</button> }
      }
      @if (selected(); as job) {
        @if (job.evidence; as evidence) {
          <h2>{{ t("Import") }} {{ job.id }} · <span lang="">{{ evidence.origin }}</span></h2>
          <p>{{ evidence.date_start }} {{ t("through") }} {{ evidence.date_end }}{{ t(", inclusive ·") }} {{ evidence.rows.length }} {{ t("exported rows. Source calendar timezone is unspecified. This may be a filtered, partial export, not complete search coverage. Region and ranking retain Yandex definitions. Missing ranking is unavailable; averages are not combined.") }}</p>
          <p>{{ t("Method:") }} {{ evidence.method }} {{ t("· SHA-256:") }} {{ evidence.source_sha256 }} {{ t("· imported") }} {{ job.created_at }}{{ t(". These are customer-supplied observations, not verified live provider access or indexing proof.") }}</p>
          <div class="table-scroll" role="region" [attr.aria-label]="t('Yandex export rows')" tabindex="0">
            <table><caption>{{ t("Original date, URL, query and region grain") }}</caption>
              <thead><tr><th scope="col">{{ t("Date") }}</th><th scope="col">{{ t("URL") }}</th><th scope="col">{{ t("Query") }}</th><th scope="col">{{ t("Region") }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Impressions") }}</th><th scope="col">{{ t("Ranking") }}</th></tr></thead>
              <tbody>@for (row of evidence.rows.slice(rowPage() * 20, (rowPage() + 1) * 20); track $index) {
                <tr><td lang="">{{ row.date }}</td><td lang="">{{ row.url }}</td><td lang="">{{ row.query }}</td><td lang="">{{ row.region }}</td><td lang="">{{ row.clicks }}</td><td lang="">{{ row.impressions }}</td><td lang="">{{ row.ranking ?? t("Unavailable") }}</td></tr>
              }</tbody>
            </table>
          </div>
          <p>{{ t("Rows") }} {{ rowPage() * 20 + 1 }}–{{ endRow(evidence) }} {{ t("of") }} {{ evidence.rows.length }}.</p>
          <button type="button" [disabled]="rowPage() === 0" (click)="rowPage.set(rowPage() - 1)">{{ t("Previous rows") }}</button>
          <button type="button" [disabled]="(rowPage() + 1) * 20 >= evidence.rows.length" (click)="rowPage.set(rowPage() + 1)">{{ t("Next rows") }}</button>
        }
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh access and history") }}</button>
    </section>`,
  styles: `section { overflow-wrap:anywhere } form { display:grid; gap:.65rem; max-width:46rem } li { margin-block:1rem } button { margin:.5rem } .table-scroll { overflow:auto } table { border-collapse:collapse } th,td { padding:.5rem; border:1px solid currentColor; text-align:start; vertical-align:top }`,
})
export class ProjectYandex implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  readonly noticeValue = signal<string | number | undefined>(undefined);
  textLanguage(text: string) { return Object.hasOwn(yandexTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string, value?: string | number) {
    const copy = this.uiLanguage() === 'tr' ? yandexTurkish[text] ?? text : text;
    return value === undefined ? copy : copy.replace('{value}', String(value));
  }
  @ViewChild('uploadForm') uploadForm?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  private pending: { fingerprint: string; key: string } | null = null;
  readonly syncRequestKeys = new Map<string, string>();
  readonly page = signal<Page | null>(null); readonly selected = signal<Import | null>(null);
  readonly consent = signal<Consent | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  readonly rowPage = signal(0);
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Yandex Webmaster exports and API history')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.pending = null;
      this.syncRequestKeys.clear();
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
    ++this.generation; this.page.set(null); this.selected.set(null); this.consent.set(null); this.rowPage.set(0);
    this.busy.set(false); this.loading.set(false); this.error.set(''); this.message.set(''); this.noticeValue.set(undefined);
    this.uploadForm?.nativeElement.reset();
  }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh to recheck access.'); }
  }
  endRow(evidence: Evidence) { return Math.min((this.rowPage() + 1) * 20, evidence.rows.length); }
  private validJob(value: unknown): value is Import {
    if (!value || typeof value !== 'object') return false;
    const job = value as Import;
    return Number.isSafeInteger(job.id) && job.id > 0 && job.project_id === this.projectId
      && job.handler === 'import_yandex_webmaster_csv' && typeof job.source_current === 'boolean'
      && typeof job.status === 'string' && typeof job.created_at === 'string'
      && (!job.evidence || job.status === 'succeeded' && job.source_current
        && job.evidence.provider === 'yandex_webmaster' && job.evidence.method === 'yandex-query-url-csv-v1'
        && this.page()?.origins.includes(job.evidence.origin) === true
        && Array.isArray(job.evidence.rows) && job.evidence.rows.length <= 100
        && job.evidence.rows.every((row) => row && typeof row.date === 'string' && typeof row.url === 'string'
          && typeof row.query === 'string' && typeof row.region === 'string'
          && Number.isSafeInteger(row.clicks) && row.clicks >= 0 && Number.isSafeInteger(row.impressions) && row.impressions >= 0
          && (row.ranking === null || typeof row.ranking === 'string')));
  }
  async load(before: number | null = null) {
    if (document.hidden || this.destroy.destroyed) { this.clear(); return; }
    if (![this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      this.clear(); this.error.set('Choose a valid organization and project.'); return;
    }
    this.clear(); this.before = before; const generation = this.generation; this.loading.set(true);
    try {
      const [response, consentResponse] = await Promise.all([
        this.api.yandexImports(this.organizationId, this.projectId, 0, before),
        this.api.yandexGrants(this.organizationId, this.projectId).catch(() => null),
      ]);
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      const page = response.body as unknown as Page;
      if (response.status !== 200 || page.project_id !== this.projectId || page.method !== 'yandex-query-url-csv-v1'
        || typeof page.can_import !== 'boolean' || !Array.isArray(page.origins) || page.origins.length > 100
        || !page.origins.every((origin) => typeof origin === 'string') || !Array.isArray(page.jobs) || page.jobs.length > 20
        || !page.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || page.next_before !== null && (!Number.isSafeInteger(page.next_before) || page.next_before < 1)) throw new Error();
      this.page.set(page);
      const auth = consentResponse?.body as unknown as Consent | undefined;
      if (consentResponse?.status === 200 && auth?.project_id === this.projectId && typeof auth.can_manage === 'boolean'
        && typeof auth.application_configured === 'boolean' && typeof auth.has_more === 'boolean'
        && Array.isArray(auth.grants) && auth.grants.length <= 20
        && Array.isArray(auth.unknown_exchanges) && auth.unknown_exchanges.length <= 20
        && auth.unknown_exchanges.every((item) => Number.isSafeInteger(item.id) && item.id > 0 && typeof item.origin === 'string'
          && typeof item.created_at === 'string' && typeof item.can_report_revoked === 'boolean')
        && auth.grants.every((grant) => Number.isSafeInteger(grant.id) && grant.id > 0
          && typeof grant.origin === 'string' && Number.isSafeInteger(grant.revision) && grant.revision >= 0
          && ['active', 'reconnect_required', 'revocation_pending', 'revoked'].includes(grant.state)
          && typeof grant.refresh_unknown === 'boolean' && typeof grant.can_report_refresh_revoked === 'boolean'
          && typeof grant.suggested_start === 'string' && typeof grant.suggested_end === 'string'
          && (grant.cursor === null || typeof grant.cursor === 'object')
          && grant.scope === 'webmaster:hostinfo' && typeof grant.expires_at === 'string')) this.consent.set(auth);
    } catch { if (generation === this.generation) this.error.set('Import history unavailable. Refresh to recheck project access.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }
  async connect(event: Event) {
    event.preventDefault();
    if (this.busy() || document.hidden || this.destroy.destroyed || !this.consent()?.can_manage) return;
    const origin = String(new FormData(event.target as HTMLFormElement).get('origin') ?? '');
    if (!this.page()?.origins.includes(origin)) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const response = await this.api.startYandexConsent(this.organizationId, this.projectId, origin);
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      const value = response.body['authorization_url'];
      if (response.status !== 200 || typeof value !== 'string') throw new Error();
      const url = new URL(value);
      if (url.origin !== 'https://oauth.yandex.ru' || url.pathname !== '/authorize' || url.hash || url.username || url.password
        || url.searchParams.get('scope') !== 'webmaster:hostinfo' || url.searchParams.get('code_challenge_method') !== 'S256') throw new Error();
      window.location.assign(url.href);
    } catch { if (generation === this.generation) this.error.set('Consent could not be started. Refresh access, origin and connection configuration.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async disconnect(grant: Grant) {
    if (this.busy() || document.hidden || this.destroy.destroyed || !this.consent()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const response = await this.api.revokeYandexGrant(this.organizationId, this.projectId, grant.id, grant.revision);
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      await this.load(this.before);
      if (generation + 1 === this.generation) this.message.set(response.status === 200
        ? 'Disconnect recorded. Review the current grant state.' : 'Disconnect is unconfirmed. Review pending status before retrying.');
    } catch {
      if (generation === this.generation) { this.consent.set(null); this.error.set('Disconnect is unconfirmed. Refresh connection status before retrying.'); }
    } finally { if (generation === this.generation) this.busy.set(false); }
  }
  async reportRevoked(event: Event, intentId: number, refresh = false) {
    event.preventDefault();
    if (this.busy() || document.hidden || this.destroy.destroyed || !this.consent()?.can_manage
      || !(refresh ? this.consent()?.grants.some((item) => item.id === intentId && item.refresh_unknown && item.can_report_refresh_revoked)
        : this.consent()?.unknown_exchanges.some((item) => item.id === intentId && item.can_report_revoked))) return;
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    if (data.get('confirmed') !== 'on' || !form.reportValidity()) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const auth = await this.api.reauthenticate(String(data.get('password') ?? ''));
      form.reset();
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      if (auth.status !== 200) throw new Error();
      const response = refresh ? await this.api.reportYandexRefreshRevoked(this.organizationId, this.projectId, intentId)
        : await this.api.reportYandexExchangeRevoked(this.organizationId, this.projectId, intentId);
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId
        || response.body['state'] !== 'user_reported_revoked_not_provider_verified') throw new Error();
      await this.load(this.before);
      if (generation + 1 === this.generation) this.message.set('Your completed-revocation report was recorded. Actual provider verification remains separate.');
    } catch { if (generation === this.generation) this.error.set('Revocation report was not confirmed. Reauthenticate and refresh the exchange status.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async inspect(id: number) {
    if (this.busy() || document.hidden || this.destroy.destroyed) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.yandexImports(this.organizationId, this.projectId, id);
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || !this.validJob(job) || job.id !== id || !job.evidence) throw new Error();
      this.rowPage.set(0); this.selected.set(job);
    } catch { if (generation === this.generation) { this.page.set(null); this.error.set('Evidence unavailable. Refresh to recheck current access and origin.'); } }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async upload(event: Event) {
    event.preventDefault(); if (this.busy() || document.hidden || this.destroy.destroyed || !this.page()?.can_import) return;
    const form = event.target as HTMLFormElement; const data = new FormData(form); const file = data.get('file');
    if (!(file instanceof File) || file.size < 1 || file.size > 1048576 || data.get('authorized') !== 'on') {
      this.error.set('Choose an authorized CSV file of at most 1 MiB.'); return;
    }
    const origin = String(data.get('origin') ?? ''); const start = String(data.get('start') ?? ''); const end = String(data.get('end') ?? '');
    if (!this.page()?.origins.includes(origin) || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set(''); this.message.set(''); this.noticeValue.set(undefined);
    try {
      const bytes = await file.arrayBuffer();
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      const fingerprint = JSON.stringify([this.organizationId, this.projectId, origin, start, end, hash]);
      const pending = this.pending?.fingerprint === fingerprint ? this.pending : { fingerprint, key: crypto.randomUUID() };
      this.pending = pending;
      const response = await this.api.uploadYandex(this.organizationId, this.projectId, new Blob([bytes]), {
        'X-Yandex-Origin': origin, 'X-Yandex-Start': start, 'X-Yandex-End': end,
        'X-Yandex-Authorization': 'true', 'X-Yandex-Request': pending.key,
      });
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      const job = response.body['job'];
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || !this.validJob(job)) {
        throw new Error(typeof response.body['error'] === 'string' ? response.body['error'] : 'Import could not be confirmed. Refresh history before another upload.');
      }
      form.reset(); await this.load();
      if (generation + 1 === this.generation) {
        this.noticeValue.set(job.id); this.message.set('Import {value} recorded. Refresh history for worker completion.');
      }
    } catch (error) {
      if (generation === this.generation) this.error.set(error instanceof Error ? error.message : 'Import could not be confirmed. Refresh history before another upload.');
    } finally { if (generation === this.generation) this.busy.set(false); }
  }
  async cancel(id: number) {
    if (this.busy() || document.hidden || this.destroy.destroyed) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.selected.set(null);
    try {
      const response = await this.api.yandexImports(this.organizationId, this.projectId, id, null, true);
      if (generation !== this.generation || document.hidden || this.destroy.destroyed) return;
      if (response.status !== 200) throw new Error();
      await this.load(this.before);
    } catch { if (generation === this.generation) this.error.set('Cancellation could not be confirmed. Refresh history.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const yandexTurkish: Readonly<Record<string, string>> = {
  "Unreviewed Turkish interface draft in local development. Bilingual approval is pending.": "Yerel geliştirmede incelenmemiş Türkçe arayüz taslağı. İki dilde onay bekleniyor.",
  "Yandex Webmaster exports and API history": "Yandex Webmaster dışa aktarımları ve API geçmişi",
  "Return to project dashboard": "Proje panosuna dön",
  "Import an authorized advanced query-by-URL CSV export. Yandex data stays separate from Google data. Connect a verified origin with read-only Yandex consent for bounded aggregate history. Indexing and sitemap operations are unavailable here.": "Yetkili olduğunuz gelişmiş sorgu–URL CSV dışa aktarımını içe aktarın. Yandex verileri Google verilerinden ayrı tutulur. Sınırlı toplu geçmiş için doğrulanmış bir kaynak adresini salt okunur Yandex izniyle bağlayın. Burada dizine ekleme ve site haritası işlemleri kullanılamaz.",
  "Official export instructions (opens a new tab)": "Resmî dışa aktarma yönergeleri (yeni sekmede açılır)",
  "Loading current project access and import history.": "Güncel proje erişimi ve içe aktarma geçmişi yükleniyor.",
  "Yandex connection": "Yandex bağlantısı",
  "Origin to authorize": "Yetkilendirilecek kaynak adresi",
  "Continue to Yandex to grant read-only site-information access. The selected origin must be verified in Yandex Webmaster. Tokens stay encrypted on the server. API history uses separate, explicitly budgeted requests below.": "Salt okunur site bilgisi erişimi vermek için Yandex'e devam edin. Seçilen kaynak adresi Yandex Webmaster'da doğrulanmış olmalıdır. Erişim belirteçleri sunucuda şifreli tutulur. API geçmişi aşağıdaki ayrı ve açıkça bütçelendirilmiş istekleri kullanır.",
  "Continue to Yandex": "Yandex'e devam et",
  "The platform operator has not configured the Yandex application yet. CSV imports remain available.": "Platform işletmecisi Yandex uygulamasını henüz yapılandırmadı. CSV içe aktarma kullanılabilir.",
  "· token expiry": "· belirteç sona erme zamanı",
  "Disconnect grant": "Yetki bağlantısını kes",
  "Local use is disabled. Remote revocation remains unconfirmed; retry disconnect.": "Yerel kullanım devre dışı. Uzak yetki iptali henüz doğrulanmadı; bağlantıyı kesmeyi yeniden deneyin.",
  "Token refresh is pending or has an unknown outcome. Local source use is disabled; it will not retry automatically.": "Belirteç yenilemesi bekliyor veya sonucu bilinmiyor. Yerel kaynak kullanımı devre dışı; işlem otomatik tekrarlanmaz.",
  "Revoke this application's access in the authorizing Yandex account first. This records your report, not provider verification.": "Önce yetkiyi veren Yandex hesabında bu uygulamanın erişimini iptal edin. Burada sağlayıcı doğrulaması değil, sizin bildiriminiz kaydedilir.",
  "I completed remote revocation in the authorizing Yandex account.": "Yetkiyi veren Yandex hesabında uzak erişim iptalini tamamladım.",
  "Current OrganicSEOOps password": "Güncel OrganicSEOOps parolası",
  "Record completed remote revocation": "Tamamlanan uzak erişim iptalini kaydet",
  "Wait at least ten minutes from refresh initiation, then refresh connection status before recording completed remote revocation.": "Yenileme başlangıcından sonra en az on dakika bekleyin; tamamlanan uzak erişim iptalini kaydetmeden önce bağlantı durumunu yenileyin.",
  "No active or pending Yandex grants.": "Etkin veya bekleyen Yandex yetkisi yok.",
  "Only the newest 20 active or pending grants are shown. Disconnect and refresh to reach older pending records.": "Yalnızca en yeni 20 etkin veya bekleyen yetki gösterilir. Daha eski bekleyen kayıtlara ulaşmak için bağlantıları kesin ve yenileyin.",
  "Consent": "Erişim onayı",
  "for": "için",
  "has an unknown token-exchange outcome. It may have issued a remote token. This state does not expire automatically and blocks application rotation and customer deletion.": "belirteç değişiminin sonucu bilinmiyor. Uzak bir belirteç oluşturulmuş olabilir. Bu durum kendiliğinden sona ermez; uygulama bilgilerini değiştirmeyi ve müşteri verilerini silmeyi engeller.",
  "In the Yandex account that authorized this request, revoke this application's access on the data-access rights page first. This records your report, not independent provider verification.": "Önce isteğe yetki veren Yandex hesabının veri erişim hakları sayfasında uygulama erişimini iptal edin. Bu işlem bağımsız sağlayıcı doğrulamasını değil, sizin bildiriminizi kaydeder.",
  "Wait at least ten minutes after the exchange started, then refresh before recording completed remote revocation.": "Belirteç değişimi başladıktan sonra en az on dakika bekleyin; tamamlanan uzak erişim iptalini kaydetmeden önce yenileyin.",
  "Connection status unavailable. Refresh before starting or disconnecting consent.": "Bağlantı durumu kullanılamıyor. İzin sürecini başlatmadan veya bağlantıyı kesmeden önce yenileyin.",
  "Exact project origin": "Tam proje kaynak adresi",
  "Inclusive export start": "Dışa aktarma başlangıcı (dahil)",
  "Inclusive export end": "Dışa aktarma bitişi (dahil)",
  "UTF-8 CSV export": "UTF-8 CSV dışa aktarımı",
  "At most 1 MiB, 100 rows and 24 KiB of parsed evidence; split larger exports before uploading. Use the eight official English or Russian headers, comma or semicolon separators and YYYY-MM-DD dates. Required columns: Date, Host, URL, Query, Region, Clicks, Impressions, Ranking. Every URL and host must match the selected origin. Raw CSV and file names are not stored.": "En çok 1 MiB, 100 satır ve 24 KiB ayrıştırılmış kanıt kabul edilir; daha büyük dışa aktarımları yüklemeden önce bölün. Resmî sekiz İngilizce veya Rusça başlığı, virgül veya noktalı virgül ayracını ve YYYY-MM-DD tarih biçimini kullanın. Gerekli sütunlar: Date, Host, URL, Query, Region, Clicks, Impressions, Ranking. Her URL ve ana makine seçilen kaynak adresiyle eşleşmelidir. Ham CSV ve dosya adları saklanmaz.",
  "I am authorized to import this Yandex export for this project.": "Bu Yandex dışa aktarımını bu proje için içe aktarmaya yetkiliyim.",
  "Import · maximum 1 internal unit": "İçe aktar · en çok 1 uygulama içi birim",
  "Importing requires current project management and job-launch access. Existing evidence remains available to project readers.": "İçe aktarma için güncel proje yönetimi ve iş başlatma yetkisi gerekir. Mevcut kanıtlar proje okuyucularına açık kalır.",
  "Import history": "İçe aktarma geçmişi",
  "Import": "İçe aktarma",
  "Import unavailable:": "İçe aktarma kullanılamıyor:",
  ". Check access and allowance before a new upload.": ". Yeni yüklemeden önce erişimi ve kullanım hakkını kontrol edin.",
  "Original uploader authority or project origin is no longer current. Evidence is withheld.": "İlk yükleyen kişinin yetkisi veya proje kaynak adresi artık güncel değil. Kanıt gösterilmiyor.",
  "Cancellation requested.": "İptal istendi.",
  "Inspect import": "İçe aktarmayı incele",
  "Cancel import": "İçe aktarmayı iptal et",
  "No imports on this page. Missing data is unknown, not zero traffic.": "Bu sayfada içe aktarma yok. Eksik veri, sıfır trafik değil bilinmeyen durumdur.",
  "Older imports": "Daha eski içe aktarmalar",
  "Newest imports": "En yeni içe aktarmalar",
  "through": "–",
  ", inclusive ·": ", iki tarih dahil ·",
  "exported rows. Source calendar timezone is unspecified. This may be a filtered, partial export, not complete search coverage. Region and ranking retain Yandex definitions. Missing ranking is unavailable; averages are not combined.": "dışa aktarılmış satır. Kaynak takviminin saat dilimi belirtilmemiştir. Bu, tam arama kapsamı yerine filtrelenmiş veya kısmi bir dışa aktarım olabilir. Bölge ve sıralama Yandex tanımlarını korur. Eksik sıralama kullanılamaz; ortalamalar birleştirilmez.",
  "Method:": "Yöntem:",
  "· SHA-256:": "· SHA-256:",
  "· imported": "· içe aktarma zamanı",
  ". These are customer-supplied observations, not verified live provider access or indexing proof.": ". Bunlar müşterinin sunduğu gözlemlerdir; doğrulanmış canlı sağlayıcı erişimi veya dizine ekleme kanıtı değildir.",
  "Original date, URL, query and region grain": "Özgün tarih, URL, sorgu ve bölge ayrıntısı",
  "Date": "Tarih",
  "URL": "URL",
  "Query": "Sorgu",
  "Region": "Bölge",
  "Clicks": "Tıklamalar",
  "Impressions": "Gösterimler",
  "Ranking": "Sıralama",
  "Rows": "Satırlar",
  "of": "/",
  "Previous rows": "Önceki satırlar",
  "Next rows": "Sonraki satırlar",
  "Refresh access and history": "Erişimi ve geçmişi yenile",
  "Yandex export rows": "Yandex dışa aktarım satırları",
  "Unavailable": "Kullanılamıyor",
  "Private data cleared while hidden. Refresh to recheck access.": "Ekran gizlenirken özel veriler temizlendi. Erişimi yeniden kontrol etmek için yenileyin.",
  "Choose a valid organization and project.": "Geçerli bir kuruluş ve proje seçin.",
  "Import history unavailable. Refresh to recheck project access.": "İçe aktarma geçmişi kullanılamıyor. Proje erişimini yeniden kontrol etmek için yenileyin.",
  "Consent could not be started. Refresh access, origin and connection configuration.": "İzin süreci başlatılamadı. Erişimi, kaynak adresini ve bağlantı yapılandırmasını yenileyin.",
  "Disconnect is unconfirmed. Refresh connection status before retrying.": "Bağlantının kesildiği doğrulanmadı. Yeniden denemeden önce bağlantı durumunu yenileyin.",
  "Your completed-revocation report was recorded. Actual provider verification remains separate.": "Tamamlanan erişim iptali bildiriminiz kaydedildi. Gerçek sağlayıcı doğrulaması ayrı tutulur.",
  "Revocation report was not confirmed. Reauthenticate and refresh the exchange status.": "İptal bildirimi doğrulanmadı. Yeniden kimlik doğrulayın ve değişim durumunu yenileyin.",
  "Evidence unavailable. Refresh to recheck current access and origin.": "Kanıt kullanılamıyor. Güncel erişimi ve kaynak adresini kontrol etmek için yenileyin.",
  "Choose an authorized CSV file of at most 1 MiB.": "Yetkili olduğunuz, en çok 1 MiB boyutunda bir CSV dosyası seçin.",
  "Import could not be confirmed. Refresh history before another upload.": "İçe aktarma doğrulanamadı. Başka bir yüklemeden önce geçmişi yenileyin.",
  "Cancellation could not be confirmed. Refresh history.": "İptal doğrulanamadı. Geçmişi yenileyin.",
  "Import {value} recorded. Refresh history for worker completion.": "İçe aktarma {value} kaydedildi. İşleyicinin tamamlanmasını görmek için geçmişi yenileyin.",
  "Disconnect recorded. Review the current grant state.": "Bağlantıyı kesme kaydedildi. Güncel yetki durumunu inceleyin.",
  "Disconnect is unconfirmed. Review pending status before retrying.": "Bağlantının kesildiği doğrulanmadı. Yeniden denemeden önce bekleyen durumu inceleyin."
};
