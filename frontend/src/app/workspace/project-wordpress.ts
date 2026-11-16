import { reviewedText } from '../translation-review';
import { Component, DestroyRef, HostListener, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';

type Connection = { id: number; site_url: string; username: string; wordpress_user_id: number | null; roles: string[];
  can_publish: boolean; mode: 'draft' | 'publish'; state: 'active' | 'disconnected'; revision: number; verified_at: string;
  disconnected_at: string | null; disconnect_evidence: string | null };
type Approved = { id: number; item_id: number; revision: number; title: string; kind: string; approved_at: string };
type Publication = { id: number; connection_id: number; site_url: string; content_revision_id: number; item_id: number; title: string;
  target_status: 'draft' | 'publish'; operation: 'create' | 'update'; state: string; error_category: string;
  provider_post_id: number | null; provider_status: string | null; provider_link: string | null; provider_modified_at: string | null;
  content_sha256: string; created_at: string; sent_at: string | null; completed_at: string | null; can_reconcile: boolean };
type Overview = { project_id: number; enabled: boolean; can_manage: boolean; can_approve: boolean; verified_origins: string[];
  remote_access_removal: string; connection: Connection | null; previous_connections: Connection[]; approved_revisions: Approved[];
  publications: Publication[]; next_before: number | null };
type Preview = { revision_id: number; item_id: number; revision: number; title: string; excerpt: string; paragraphs: string[];
  content_sha256: string; approved_at: string };

const STATES: Record<string, [string, string]> = {
  queued: ['Queued · nothing sent yet', 'is-info'], sending: ['Sending', 'is-info'], succeeded: ['Confirmed by WordPress', 'is-success'],
  outcome_unknown: ['Outcome unknown · reconcile', 'is-warning'], failed: ['Not created', 'is-danger'],
  reconciled_found: ['Reconciled · post found', 'is-success'], reconciled_absent: ['Reconciled · no post', ''],
};

@Component({
  selector: 'app-project-wordpress',
  imports: [RouterLink],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="wordpress-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Publishing") }}</span>
        <h1 id="wordpress-title">{{ t("WordPress publication") }}</h1>
        <p class="lead">{{ t("Send the exact human-approved revision of a content item to your verified WordPress site, as a draft or, when you explicitly confirm it, a live post. Every attempt is recorded with its destination, post link and time.") }}</p>
      </header>
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading WordPress connection and publication history.") }}</p>
      }
      @if (overview(); as data) {
        <section class="stack" aria-labelledby="wordpress-connection-title">
          <div class="cluster">
            <h2 id="wordpress-connection-title">{{ t("Connection") }}</h2>
            <span class="status-pill" [class.is-success]="data.enabled" [class.is-warning]="!data.enabled">{{ data.enabled ? t("Publishing enabled") : t("Publishing off until live verification") }}</span>
          </div>
          @if (!data.enabled) {
            <div class="alert alert-warning"><strong class="alert-title">{{ t("Pending confirmation") }}</strong>{{ t("The platform operator has not enabled WordPress publication yet. History stays readable; new connections and publications are refused.") }}</div>
          }
          @if (data.connection; as connection) {
            <div class="card stack">
              <div class="cluster">
                <strong lang="">{{ connection.site_url }}</strong>
                <span class="status-pill is-success">{{ t("Connected") }}</span>
                <span class="badge" [class.is-info]="connection.mode === 'publish'">{{ connection.mode === 'publish' ? t("Drafts and confirmed live posts") : t("Drafts only") }}</span>
              </div>
              <p class="muted">{{ t("WordPress user") }} <span lang="">{{ connection.username }}</span> · {{ t("roles") }} <span lang="">{{ connection.roles.join(', ') || '—' }}</span> · {{ connection.can_publish ? t("can publish") : t("cannot publish live posts") }} · {{ t("verified") }} {{ connection.verified_at }}</p>
              @if (data.can_manage) {
                <form class="filter-bar" (submit)="setMode($event, connection)">
                  <label for="wordpress-mode">{{ t("Publication mode") }}</label>
                  <select id="wordpress-mode" name="mode">
                    <option value="draft" [selected]="connection.mode === 'draft'">{{ t("Drafts only") }}</option>
                    @if (connection.can_publish) { <option value="publish" [selected]="connection.mode === 'publish'">{{ t("Drafts and confirmed live posts") }}</option> }
                  </select>
                  <label for="wordpress-mode-password">{{ t("Current OrganicSEOOps password") }}</label>
                  <input id="wordpress-mode-password" name="password" type="password" autocomplete="current-password" required>
                  <button type="submit" class="secondary-button" [disabled]="busy()">{{ t("Save mode") }}</button>
                </form>
                <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy()" (click)="disconnect(connection)">{{ t("Disconnect and delete application password") }}</button></div>
              }
            </div>
          } @else if (data.can_manage && data.enabled) {
            @if (data.verified_origins.length) {
              <form class="card stack" (submit)="connect($event)" aria-labelledby="wordpress-connect-title">
                <h3 id="wordpress-connect-title">{{ t("Connect a WordPress site") }}</h3>
                <label for="wordpress-site">{{ t("WordPress site address") }}</label>
                <input id="wordpress-site" name="site_url" type="url" inputmode="url" required maxlength="512" [placeholder]="data.verified_origins[0]" [value]="data.verified_origins[0]">
                <p class="field-help">{{ t("Must be on a verified project origin, for example the origin itself or a sub-path such as /blog.") }}</p>
                <label for="wordpress-username">{{ t("WordPress username") }}</label>
                <input id="wordpress-username" name="username" autocomplete="off" required maxlength="60">
                <label for="wordpress-password">{{ t("Application password") }}</label>
                <input id="wordpress-password" name="application_password" type="password" autocomplete="off" required maxlength="64">
                <p class="field-help">{{ t("Create it under Users → Profile → Application Passwords for a dedicated Author account. Administrator, Editor or other site-wide accounts are refused.") }}</p>
                <label for="wordpress-connect-mode">{{ t("Publication mode") }}</label>
                <select id="wordpress-connect-mode" name="mode"><option value="draft">{{ t("Drafts only") }}</option><option value="publish">{{ t("Drafts and confirmed live posts") }}</option></select>
                <label for="wordpress-reauth">{{ t("Current OrganicSEOOps password") }}</label>
                <input id="wordpress-reauth" name="password" type="password" autocomplete="current-password" required>
                <div class="button-row"><button type="submit" [disabled]="busy()">{{ t("Verify and connect") }}</button></div>
              </form>
            } @else {
              <div class="empty-state"><strong>{{ t("Verify site ownership first") }}</strong><span>{{ t("Publication only goes to a project origin whose ownership is verified.") }}</span></div>
            }
          } @else {
            <div class="empty-state"><strong>{{ t("No WordPress site connected") }}</strong><span>{{ data.can_manage ? t("Connections open once publication is enabled.") : t("A project manager can connect one.") }}</span></div>
          }
          <p class="field-help">{{ t("Disconnecting deletes the stored application password and asks WordPress to revoke it. If WordPress does not confirm, revoke it yourself in the WordPress user profile.") }}</p>
        </section>

        @if (data.connection && data.can_approve) {
          <section class="stack" aria-labelledby="wordpress-approved-title">
            <h2 id="wordpress-approved-title">{{ t("Approved content ready to send") }}</h2>
            <ul class="record-list">@for (item of data.approved_revisions; track item.id) {
              <li class="stack">
                <div class="cluster"><strong>{{ item.title }}</strong><span class="badge">{{ item.kind }}</span><span class="muted">{{ t("revision") }} {{ item.revision }} · {{ t("approved") }} {{ item.approved_at }}</span></div>
                <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy()" (click)="showPreview(item.id)" [attr.aria-label]="t('Preview exact text') + ': ' + item.title">{{ t("Preview exact text") }}</button></div>
              </li>
            } @empty {
              <li class="empty-state"><strong>{{ t("Nothing approved yet") }}</strong><span>{{ t("Approve the latest revision of a content item first; edited revisions need a fresh approval.") }}</span></li>
            }</ul>
          </section>
        }

        @if (preview(); as item) {
          <section class="card stack" aria-labelledby="wordpress-preview-title">
            <span class="eyebrow">{{ t("Preview") }}</span>
            <h2 id="wordpress-preview-title">{{ item.title }}</h2>
            @if (item.excerpt) { <p class="lead">{{ item.excerpt }}</p> }
            <article class="wordpress-preview">@for (paragraph of item.paragraphs; track $index) { <p>{{ paragraph }}</p> }</article>
            <p class="muted">{{ t("Exact text digest") }} <code>{{ item.content_sha256.slice(0, 16) }}…</code> · {{ t("approved") }} {{ item.approved_at }}. {{ t("WordPress receives these escaped paragraphs and a hidden marker comment used to find the post if a response is lost.") }}</p>
            @if (data.connection; as connection) {
              <form class="stack" (submit)="publish($event, item, connection)">
                <fieldset>
                  <legend>{{ t("Send as") }}</legend>
                  <label class="check-row"><input type="radio" name="target" value="draft" checked> {{ t("WordPress draft (not visible to visitors)") }}</label>
                  @if (connection.mode === 'publish' && connection.can_publish) {
                    <label class="check-row"><input type="radio" name="target" value="publish"> {{ t("Live post (visible to visitors)") }}</label>
                  }
                </fieldset>
                @if (connection.mode === 'publish' && connection.can_publish) {
                  <label class="check-row"><input type="checkbox" name="confirm_live"> {{ t("For a live post: I confirm this exact approved text may go live on") }} <span lang="">{{ connection.site_url }}</span>.</label>
                }
                <div class="button-row">
                  <button type="submit" [disabled]="busy()">{{ t("Send to WordPress") }}</button>
                  <button type="button" class="secondary-button" (click)="preview.set(null)">{{ t("Close preview") }}</button>
                </div>
              </form>
            }
          </section>
        }

        <section class="stack" aria-labelledby="wordpress-history-title">
          <h2 id="wordpress-history-title">{{ t("Publication history") }}</h2>
          <ul class="record-list">@for (row of data.publications; track row.id) {
            <li class="stack">
              <div class="cluster">
                <strong>{{ row.title }}</strong>
                <span class="status-pill" [class]="'status-pill ' + stateClass(row.state)">{{ t(stateLabel(row.state)) }}</span>
                <span class="badge">{{ row.target_status === 'publish' ? t("Live post") : t("Draft") }} · {{ row.operation === 'update' ? t("update") : t("new") }}</span>
              </div>
              <p class="muted"><span lang="">{{ row.site_url }}</span> · {{ t("requested") }} {{ row.created_at }}@if (row.completed_at) { · {{ t("completed") }} {{ row.completed_at }} }</p>
              @if (row.provider_post_id) {
                <p>{{ t("WordPress post") }} {{ row.provider_post_id }} · <span lang="">{{ row.provider_status }}</span>@if (row.provider_link) { · <a [href]="row.provider_link" target="_blank" rel="noopener noreferrer">{{ t("Open on site (new tab)") }}</a> }</p>
              }
              @if (row.error_category) { <p class="muted">{{ t("Recorded result:") }} {{ row.error_category }}</p> }
              @if (row.state === 'outcome_unknown') {
                <p class="alert alert-warning">{{ t("WordPress may or may not have created this post. Another attempt for this content is blocked until the site is searched for this attempt's marker.") }}</p>
                @if (data.can_approve && row.can_reconcile) {
                  <div class="button-row"><button type="button" [disabled]="busy()" (click)="reconcile(row.id)">{{ t("Search the site and reconcile") }}</button></div>
                } @else if (!row.can_reconcile) { <p class="muted">{{ t("Reconciliation opens two minutes after sending. Refresh then.") }}</p> }
              }
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No publications yet") }}</strong><span>{{ t("Nothing has been sent to WordPress from this project.") }}</span></li>
          }</ul>
          <div class="pagination">
            @if (before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load()">{{ t("Newest") }}</button> }
            @if (data.next_before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older") }}</button> }
          </div>
        </section>
      }
      <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh") }}</button></div>
    </section>`,
  styles: `section { overflow-wrap: anywhere; } .card h2, .card h3 { margin: 0; }
    .wordpress-preview { max-height: 28rem; overflow: auto; padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .wordpress-preview p { max-width: 70ch; } fieldset { display: grid; gap: var(--space-2); }`,
})
export class ProjectWordpress implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  textLanguage(text: string) { return Object.hasOwn(wordpressTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(wordpressTurkish, text) : text; }
  stateLabel(state: string) { return STATES[state]?.[0] ?? state; }
  stateClass(state: string) { return STATES[state]?.[1] ?? ''; }
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  private readonly requestKeys = new Map<string, string>();
  readonly overview = signal<Overview | null>(null); readonly preview = signal<Preview | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('WordPress publication')} — OrganicSEOOps`));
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
    ++this.generation; this.overview.set(null); this.preview.set(null);
    this.busy.set(false); this.loading.set(false); this.error.set(''); this.message.set('');
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh to recheck access.'); }
  }
  private validConnection(value: unknown): value is Connection {
    const row = value as Connection;
    return !!row && typeof row === 'object' && Number.isSafeInteger(row.id) && row.id > 0 && typeof row.site_url === 'string'
      && row.site_url.startsWith('https://') && typeof row.username === 'string' && Array.isArray(row.roles)
      && typeof row.can_publish === 'boolean' && ['draft', 'publish'].includes(row.mode) && Number.isSafeInteger(row.revision);
  }
  private validPublication(value: unknown): value is Publication {
    const row = value as Publication;
    return !!row && typeof row === 'object' && Number.isSafeInteger(row.id) && row.id > 0 && typeof row.title === 'string'
      && typeof row.state === 'string' && ['draft', 'publish'].includes(row.target_status)
      && (row.provider_link === null || typeof row.provider_link === 'string' && row.provider_link.startsWith('https://'))
      && typeof row.can_reconcile === 'boolean';
  }
  async load(before: number | null = null) {
    if (document.hidden || this.destroy.destroyed) { this.clear(); return; }
    if (![this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      this.clear(); this.error.set('Choose a valid organization and project.'); return;
    }
    this.clear(); this.before = before; const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.wordpressOverview(this.organizationId, this.projectId, before);
      if (!this.current(generation)) return;
      const data = response.body as unknown as Overview;
      if (response.status !== 200 || data.project_id !== this.projectId || typeof data.enabled !== 'boolean'
        || typeof data.can_manage !== 'boolean' || typeof data.can_approve !== 'boolean'
        || !Array.isArray(data.verified_origins) || !data.verified_origins.every((origin) => typeof origin === 'string')
        || data.connection !== null && !this.validConnection(data.connection)
        || !Array.isArray(data.approved_revisions) || data.approved_revisions.length > 20
        || !data.approved_revisions.every((row) => Number.isSafeInteger(row.id) && row.id > 0 && typeof row.title === 'string')
        || !Array.isArray(data.publications) || data.publications.length > 20 || !data.publications.every((row) => this.validPublication(row))
        || data.next_before !== null && (!Number.isSafeInteger(data.next_before) || data.next_before < 1)) throw new Error();
      this.overview.set(data);
    } catch { if (this.current(generation)) this.error.set('WordPress status is unavailable. Refresh to recheck project access.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }
  private async reauthenticate(form: HTMLFormElement, generation: number) {
    const auth = await this.api.reauthenticate(String(new FormData(form).get('password') ?? ''));
    if (!this.current(generation) || auth.status !== 200) throw new Error();
  }
  async connect(event: Event) {
    event.preventDefault();
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    if (this.busy() || !this.overview()?.can_manage || !form.reportValidity()) return;
    const selection = { site_url: String(data.get('site_url') ?? ''), username: String(data.get('username') ?? ''),
      application_password: String(data.get('application_password') ?? ''), mode: String(data.get('mode') ?? 'draft') };
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      await this.reauthenticate(form, generation);
      const response = await this.api.connectWordpress(this.organizationId, this.projectId, selection);
      form.reset();
      if (!this.current(generation)) return;
      if (response.status !== 201 || response.body['project_id'] !== this.projectId) {
        const code = response.body['code'];
        this.error.set(code === 'credential_too_broad' ? 'This account can change the whole site. Use a dedicated Author account.'
          : code === 'credential_cannot_write_posts' ? 'This account cannot write posts.'
          : code === 'credential_cannot_publish' ? 'This account cannot publish live posts. Choose drafts only or a publishing account.'
          : response.status === 403 ? 'Reauthenticate, and verify ownership of this site origin first.'
          : 'Connection was not confirmed. Check the address, username and application password.');
        return;
      }
      await this.load();
      if (this.current(generation + 1)) this.message.set('WordPress connected. The application password is stored encrypted and never shown again.');
    } catch { form.reset(); if (this.current(generation)) this.error.set('Connection was not confirmed. Reauthenticate and refresh.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async setMode(event: Event, connection: Connection) {
    event.preventDefault();
    const form = event.target as HTMLFormElement; const mode = String(new FormData(form).get('mode') ?? '');
    if (this.busy() || !form.reportValidity()) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      await this.reauthenticate(form, generation);
      const response = await this.api.setWordpressMode(this.organizationId, this.projectId, connection.id, connection.revision, mode);
      form.reset();
      if (!this.current(generation)) return;
      if (response.status !== 200) throw new Error();
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Publication mode saved.');
    } catch { form.reset(); if (this.current(generation)) this.error.set('Mode change was not confirmed. Refresh and retry.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async disconnect(connection: Connection) {
    if (this.busy() || !this.overview()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.disconnectWordpress(this.organizationId, this.projectId, connection.id, connection.revision);
      if (!this.current(generation)) return;
      const evidence = (response.body['connection'] as Connection | undefined)?.disconnect_evidence;
      await this.load(this.before);
      if (!this.current(generation + 1)) return;
      if (response.status !== 200) this.error.set('Disconnect is unconfirmed. Wait for in-flight publications, refresh and retry.');
      else this.message.set(evidence === 'remote_application_password_deleted'
        ? 'Disconnected. WordPress confirmed the application password was revoked.'
        : 'Disconnected locally. WordPress did not confirm revocation; revoke the application password in the WordPress user profile.');
    } catch { if (this.current(generation)) this.error.set('Disconnect is unconfirmed. Refresh connection status before retrying.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async showPreview(revisionId: number) {
    if (this.busy()) return;
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.preview.set(null);
    try {
      const response = await this.api.wordpressPreview(this.organizationId, this.projectId, revisionId);
      if (!this.current(generation)) return;
      const item = response.body['preview'] as Preview | undefined;
      if (response.status !== 200 || !item || item.revision_id !== revisionId || typeof item.title !== 'string'
        || !Array.isArray(item.paragraphs) || !item.paragraphs.every((p) => typeof p === 'string')
        || typeof item.content_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.content_sha256)) throw new Error();
      this.preview.set(item);
    } catch { if (this.current(generation)) this.error.set('Preview unavailable. Only the latest approved revision can be sent.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async publish(event: Event, item: Preview, connection: Connection) {
    event.preventDefault();
    const data = new FormData(event.target as HTMLFormElement);
    const target = String(data.get('target') ?? 'draft'); const confirmLive = data.get('confirm_live') === 'on';
    if (this.busy() || !this.overview()?.can_approve) return;
    if (target === 'publish' && !confirmLive) { this.error.set('Confirm the live post before sending.'); return; }
    const fingerprint = JSON.stringify([this.organizationId, this.projectId, connection.id, item.revision_id, target]);
    let key = this.requestKeys.get(fingerprint);
    if (!key) { key = crypto.randomUUID(); this.requestKeys.set(fingerprint, key); }
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.publishWordpress(this.organizationId, this.projectId, { connection_id: connection.id,
        connection_revision: connection.revision, content_revision_id: item.revision_id, target_status: target,
        request_key: key, confirm_live: target === 'publish' && confirmLive });
      if (!this.current(generation)) return;
      if (response.status !== 202 || !this.validPublication(response.body['publication'])) {
        this.error.set('Publication was not queued. Check approval, the connection and any unresolved earlier attempt.');
        return;
      }
      this.requestKeys.delete(fingerprint);
      await this.load();
      if (this.current(generation + 1)) this.message.set('Publication queued. Refresh to see the WordPress confirmation.');
    } catch { if (this.current(generation)) this.error.set('Publication is unconfirmed. Refresh history before trying again.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async reconcile(id: number) {
    if (this.busy() || !this.overview()?.can_approve) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.reconcileWordpress(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      if (response.status !== 200 || !this.validPublication(response.body['publication'])) {
        this.error.set(response.body['code'] === 'duplicate_posts_found'
          ? 'More than one post carries this marker. Remove the duplicates on the site, then reconcile again.'
          : 'The site search did not settle this attempt. Check the connection and try again later.');
        return;
      }
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Attempt reconciled against the site.');
    } catch { if (this.current(generation)) this.error.set('Reconciliation is unconfirmed. Refresh history.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const wordpressTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "Publishing": "Yayımlama",
  "WordPress publication": "WordPress yayımlama",
  "Send the exact human-approved revision of a content item to your verified WordPress site, as a draft or, when you explicitly confirm it, a live post. Every attempt is recorded with its destination, post link and time.": "Bir içeriğin insan tarafından onaylanmış tam sürümünü doğrulanmış WordPress sitenize taslak olarak ya da açıkça onayladığınızda yayında bir yazı olarak gönderin. Her deneme hedefi, yazı bağlantısı ve zamanıyla kaydedilir.",
  "Loading WordPress connection and publication history.": "WordPress bağlantısı ve yayın geçmişi yükleniyor.",
  "Connection": "Bağlantı",
  "Publishing enabled": "Yayımlama etkin",
  "Publishing off until live verification": "Yayımlama canlı doğrulamaya kadar kapalı",
  "Pending confirmation": "Onay bekleniyor",
  "The platform operator has not enabled WordPress publication yet. History stays readable; new connections and publications are refused.": "Platform operatörü WordPress yayımlamayı henüz etkinleştirmedi. Geçmiş okunabilir kalır; yeni bağlantılar ve yayınlar reddedilir.",
  "Connected": "Bağlı",
  "Drafts and confirmed live posts": "Taslaklar ve onaylı canlı yazılar",
  "Drafts only": "Yalnızca taslaklar",
  "WordPress user": "WordPress kullanıcısı",
  "roles": "roller",
  "can publish": "yayımlayabilir",
  "cannot publish live posts": "canlı yazı yayımlayamaz",
  "verified": "doğrulandı",
  "Publication mode": "Yayın modu",
  "Current OrganicSEOOps password": "Güncel OrganicSEOOps parolası",
  "Save mode": "Modu kaydet",
  "Disconnect and delete application password": "Bağlantıyı kes ve uygulama parolasını sil",
  "Connect a WordPress site": "WordPress sitesi bağla",
  "WordPress site address": "WordPress site adresi",
  "Must be on a verified project origin, for example the origin itself or a sub-path such as /blog.": "Doğrulanmış bir proje kaynağında olmalıdır; örneğin kaynağın kendisi veya /blog gibi bir alt yol.",
  "WordPress username": "WordPress kullanıcı adı",
  "Application password": "Uygulama parolası",
  "Create it under Users → Profile → Application Passwords for a dedicated Author account. Administrator, Editor or other site-wide accounts are refused.": "Ayrı bir Yazar hesabı için Kullanıcılar → Profil → Uygulama Parolaları altında oluşturun. Yönetici, Editör veya site geneli yetkili hesaplar reddedilir.",
  "Verify and connect": "Doğrula ve bağla",
  "Verify site ownership first": "Önce site sahipliğini doğrulayın",
  "Publication only goes to a project origin whose ownership is verified.": "Yayın yalnızca sahipliği doğrulanmış bir proje kaynağına gider.",
  "No WordPress site connected": "Bağlı WordPress sitesi yok",
  "Connections open once publication is enabled.": "Yayımlama etkinleştirildiğinde bağlantılar açılır.",
  "A project manager can connect one.": "Bir proje yöneticisi bağlayabilir.",
  "Disconnecting deletes the stored application password and asks WordPress to revoke it. If WordPress does not confirm, revoke it yourself in the WordPress user profile.": "Bağlantıyı kesmek saklanan uygulama parolasını siler ve WordPress'ten iptal etmesini ister. WordPress onaylamazsa parolayı WordPress kullanıcı profilinden kendiniz iptal edin.",
  "Approved content ready to send": "Gönderilmeye hazır onaylı içerik",
  "revision": "sürüm",
  "approved": "onaylandı",
  "Preview exact text": "Tam metni önizle",
  "Nothing approved yet": "Henüz onaylı içerik yok",
  "Approve the latest revision of a content item first; edited revisions need a fresh approval.": "Önce bir içeriğin en son sürümünü onaylayın; düzenlenen sürümler yeniden onay gerektirir.",
  "Preview": "Önizleme",
  "Exact text digest": "Tam metin özeti",
  "WordPress receives these escaped paragraphs and a hidden marker comment used to find the post if a response is lost.": "WordPress bu güvenli hâle getirilmiş paragrafları ve yanıt kaybolursa yazıyı bulmak için kullanılan gizli bir işaret yorumunu alır.",
  "Send as": "Şu olarak gönder",
  "WordPress draft (not visible to visitors)": "WordPress taslağı (ziyaretçilere görünmez)",
  "Live post (visible to visitors)": "Canlı yazı (ziyaretçilere görünür)",
  "For a live post: I confirm this exact approved text may go live on": "Canlı yazı için: Bu onaylı metnin tam olarak şu sitede yayına girebileceğini onaylıyorum:",
  "Send to WordPress": "WordPress'e gönder",
  "Close preview": "Önizlemeyi kapat",
  "Publication history": "Yayın geçmişi",
  "Live post": "Canlı yazı",
  "Draft": "Taslak",
  "update": "güncelleme",
  "new": "yeni",
  "requested": "istendi",
  "completed": "tamamlandı",
  "WordPress post": "WordPress yazısı",
  "Open on site (new tab)": "Sitede aç (yeni sekme)",
  "Recorded result:": "Kaydedilen sonuç:",
  "WordPress may or may not have created this post. Another attempt for this content is blocked until the site is searched for this attempt's marker.": "WordPress bu yazıyı oluşturmuş olabilir ya da olmayabilir. Site bu denemenin işaretine göre aranana kadar bu içerik için başka bir deneme engellenir.",
  "Search the site and reconcile": "Sitede ara ve uzlaştır",
  "Reconciliation opens two minutes after sending. Refresh then.": "Uzlaştırma gönderimden iki dakika sonra açılır. Sonra yenileyin.",
  "No publications yet": "Henüz yayın yok",
  "Nothing has been sent to WordPress from this project.": "Bu projeden WordPress'e henüz bir şey gönderilmedi.",
  "Newest": "En yeni",
  "Older": "Daha eski",
  "Refresh": "Yenile",
  "Queued · nothing sent yet": "Kuyrukta · henüz gönderilmedi",
  "Sending": "Gönderiliyor",
  "Confirmed by WordPress": "WordPress onayladı",
  "Outcome unknown · reconcile": "Sonuç bilinmiyor · uzlaştırın",
  "Not created": "Oluşturulmadı",
  "Reconciled · post found": "Uzlaştırıldı · yazı bulundu",
  "Reconciled · no post": "Uzlaştırıldı · yazı yok",
  "Private data cleared while hidden. Refresh to recheck access.": "Sayfa gizliyken özel veriler temizlendi. Erişimi yeniden denetlemek için yenileyin.",
  "Choose a valid organization and project.": "Geçerli bir kuruluş ve proje seçin.",
  "WordPress status is unavailable. Refresh to recheck project access.": "WordPress durumu kullanılamıyor. Proje erişimini yeniden denetlemek için yenileyin.",
  "This account can change the whole site. Use a dedicated Author account.": "Bu hesap sitenin tamamını değiştirebilir. Ayrı bir Yazar hesabı kullanın.",
  "This account cannot write posts.": "Bu hesap yazı oluşturamaz.",
  "This account cannot publish live posts. Choose drafts only or a publishing account.": "Bu hesap canlı yazı yayımlayamaz. Yalnızca taslakları ya da yayımlama yetkili bir hesabı seçin.",
  "Reauthenticate, and verify ownership of this site origin first.": "Yeniden kimlik doğrulayın ve önce bu site kaynağının sahipliğini doğrulayın.",
  "Connection was not confirmed. Check the address, username and application password.": "Bağlantı doğrulanmadı. Adresi, kullanıcı adını ve uygulama parolasını denetleyin.",
  "WordPress connected. The application password is stored encrypted and never shown again.": "WordPress bağlandı. Uygulama parolası şifreli saklanır ve bir daha gösterilmez.",
  "Connection was not confirmed. Reauthenticate and refresh.": "Bağlantı doğrulanmadı. Yeniden kimlik doğrulayın ve yenileyin.",
  "Publication mode saved.": "Yayın modu kaydedildi.",
  "Mode change was not confirmed. Refresh and retry.": "Mod değişikliği doğrulanmadı. Yenileyip yeniden deneyin.",
  "Disconnect is unconfirmed. Wait for in-flight publications, refresh and retry.": "Bağlantı kesme doğrulanmadı. Süren yayınları bekleyin, yenileyip yeniden deneyin.",
  "Disconnected. WordPress confirmed the application password was revoked.": "Bağlantı kesildi. WordPress uygulama parolasının iptal edildiğini onayladı.",
  "Disconnected locally. WordPress did not confirm revocation; revoke the application password in the WordPress user profile.": "Bağlantı yerel olarak kesildi. WordPress iptali onaylamadı; uygulama parolasını WordPress kullanıcı profilinden iptal edin.",
  "Disconnect is unconfirmed. Refresh connection status before retrying.": "Bağlantı kesme doğrulanmadı. Yeniden denemeden önce bağlantı durumunu yenileyin.",
  "Preview unavailable. Only the latest approved revision can be sent.": "Önizleme kullanılamıyor. Yalnızca en son onaylı sürüm gönderilebilir.",
  "Confirm the live post before sending.": "Göndermeden önce canlı yazıyı onaylayın.",
  "Publication was not queued. Check approval, the connection and any unresolved earlier attempt.": "Yayın kuyruğa alınmadı. Onayı, bağlantıyı ve çözülmemiş önceki denemeleri denetleyin.",
  "Publication queued. Refresh to see the WordPress confirmation.": "Yayın kuyruğa alındı. WordPress onayını görmek için yenileyin.",
  "Publication is unconfirmed. Refresh history before trying again.": "Yayın doğrulanmadı. Yeniden denemeden önce geçmişi yenileyin.",
  "More than one post carries this marker. Remove the duplicates on the site, then reconcile again.": "Bu işareti taşıyan birden fazla yazı var. Sitedeki kopyaları kaldırıp yeniden uzlaştırın.",
  "The site search did not settle this attempt. Check the connection and try again later.": "Site araması bu denemeyi çözemedi. Bağlantıyı denetleyip daha sonra yeniden deneyin.",
  "Attempt reconciled against the site.": "Deneme siteyle uzlaştırıldı.",
  "Reconciliation is unconfirmed. Refresh history.": "Uzlaştırma doğrulanmadı. Geçmişi yenileyin.",
};
