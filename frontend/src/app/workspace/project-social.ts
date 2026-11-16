import { reviewedText } from '../translation-review';
import { Component, DestroyRef, HostListener, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { socialTurkish } from './project-social-tr';

type Candidate = { id: string; name: string; tasks: string[]; instagram_username: string };
type Connection = { id: number; state: 'selecting' | 'active'; revision: number; page_id: string | null; page_name: string | null;
  page_tasks: string[]; instagram_user_id: string | null; instagram_username: string | null; granted_scopes: string[];
  candidates: Candidate[]; can_schedule: boolean; can_read_insights: boolean; verified_at: string | null };
type Approved = { id: number; item_id: number; revision: number; title: string; excerpt: string; approved_at: string };
type Schedule = { id: number; page_name: string | null; content_revision_id: number; excerpt: string; state: string;
  scheduled_for: string; timezone_name: string; error_category: string; provider_post_id: string | null;
  provider_permalink: string | null; created_at: string; can_cancel: boolean; can_reconcile: boolean };
type Point = { end_time: string | null; value: number };
type Insight = { id: number; source: string; object_id: string; schedule_id: number | null; date_start: string | null;
  date_end: string | null; metrics: Record<string, Point[]>; unavailable: { metric: string; category: string }[]; collected_at: string };
type Overview = { project_id: number; enabled: boolean; oauth_configured: boolean; can_manage: boolean; can_approve: boolean;
  can_collect: boolean; connection: Connection | null; approved_posts: Approved[]; schedules: Schedule[]; next_before: number | null;
  insights: Insight[]; limits: { earliest_minutes: number; latest_days: number; max_insight_days: number } };

const STATES: Record<string, [string, string]> = {
  queued: ['Queued · nothing sent yet', 'is-info'], sending: ['Sending', 'is-info'], scheduled: ['Scheduled at Meta', 'is-info'],
  published: ['Published', 'is-success'], cancelled: ['Cancelled', ''], outcome_unknown: ['Outcome unknown · reconcile', 'is-warning'],
  failed: ['Not scheduled', 'is-danger'], reconciled_absent: ['Reconciled · nothing found', ''],
};
const SOURCES: Record<string, string> = { facebook_page: 'Facebook Page', instagram_account: 'Instagram professional account', facebook_post: 'Published post' };

@Component({
  selector: 'app-project-social',
  imports: [RouterLink],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="social-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Social") }}</span>
        <h1 id="social-title">{{ t("Facebook Page scheduling and Meta insights") }}</h1>
        <p class="lead">{{ t("Schedule the exact human-approved text of a social post on your Facebook Page using Meta's own scheduler, and collect first-party Page, post and linked Instagram insights. Nothing is posted, commented or messaged automatically.") }}</p>
      </header>
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (message()) { <p role="status">{{ t(message()) }}</p> }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading Meta connection, schedules and insights.") }}</p>
      }
      @if (overview(); as data) {
        <section class="stack" aria-labelledby="social-connection-title">
          <div class="cluster">
            <h2 id="social-connection-title">{{ t("Connection") }}</h2>
            <span class="status-pill" [class.is-success]="data.enabled" [class.is-warning]="!data.enabled">{{ data.enabled ? t("Connector enabled") : t("Connector off until live verification") }}</span>
          </div>
          @if (!data.enabled || !data.oauth_configured) {
            <div class="alert alert-warning"><strong class="alert-title">{{ t("Pending confirmation") }}</strong>{{ t("The platform operator has not enabled the Meta connector or configured its app yet. History stays readable; new connections and schedules are refused.") }}</div>
          }
          @if (data.connection; as connection) {
            @if (connection.state === 'selecting') {
              @if (data.can_manage) {
                <form class="card stack" (submit)="selectPage($event, connection)">
                  <fieldset><legend>{{ t("Choose the Facebook Page for this project") }}</legend>
                    @for (page of connection.candidates; track page.id) {
                      <label class="check-row"><input type="radio" name="page_id" [value]="page.id" required> <span lang="">{{ page.name }}</span>
                        @if (page.instagram_username) { <span class="badge">{{ t("linked Instagram") }} <span lang="">&#64;{{ page.instagram_username }}</span></span> }</label>
                    }
                  </fieldset>
                  <label for="social-select-password">{{ t("Current OrganicSEOOps password") }}</label>
                  <input id="social-select-password" name="password" type="password" autocomplete="current-password" required>
                  <div class="button-row"><button type="submit" [disabled]="busy()">{{ t("Use this Page") }}</button>
                    <button type="button" class="secondary-button" [disabled]="busy()" (click)="disconnect(connection)">{{ t("Disconnect and revoke") }}</button></div>
                </form>
              }
            } @else {
              <div class="card stack">
                <div class="cluster">
                  <strong lang="">{{ connection.page_name }}</strong>
                  <span class="status-pill is-success">{{ t("Connected") }}</span>
                  <span class="badge" [class.is-info]="connection.can_schedule">{{ connection.can_schedule ? t("Can schedule posts") : t("Cannot create content") }}</span>
                  <span class="badge" [class.is-info]="connection.can_read_insights">{{ connection.can_read_insights ? t("Insights available") : t("No insight access") }}</span>
                </div>
                <p class="muted">{{ t("Instagram account") }}: <span lang="">{{ connection.instagram_username ? '@' + connection.instagram_username : t("none linked") }}</span>. {{ t("Instagram publishing stays unavailable: it requires images or video, and these posts are text only.") }}</p>
                @if (data.can_manage) { <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy()" (click)="disconnect(connection)">{{ t("Disconnect and revoke") }}</button></div> }
              </div>
            }
          } @else if (data.can_manage && data.enabled && data.oauth_configured) {
            <div class="card stack">
              <p>{{ t("You choose one Facebook Page next. Access is limited to Page posting and insights; tokens stay encrypted on the server.") }}</p>
              <div class="button-row"><button type="button" [disabled]="busy()" (click)="connect()">{{ t("Connect with Facebook") }}</button></div>
            </div>
          } @else {
            <div class="empty-state"><strong>{{ t("No Meta connection") }}</strong><span>{{ t("A project manager can connect one Facebook Page.") }}</span></div>
          }
          <p class="field-help">{{ t("Disconnecting revokes this app's Facebook authorization when Meta confirms it and always deletes the stored tokens. Posts already scheduled at Meta stay scheduled; cancel them first if needed.") }}</p>
        </section>

        @if (data.connection?.can_schedule && data.can_approve) {
          <section class="stack" aria-labelledby="social-approved-title">
            <h2 id="social-approved-title">{{ t("Approved social posts") }}</h2>
            <ul class="record-list">@for (post of data.approved_posts; track post.id) {
              <li class="stack">
                <div class="cluster"><strong>{{ post.title }}</strong><span class="muted">{{ t("approved") }} {{ post.approved_at }}</span></div>
                <blockquote class="social-excerpt">{{ post.excerpt }}</blockquote>
                <form class="filter-bar" (submit)="schedule($event, post)">
                  <label [for]="'social-time-' + post.id">{{ t("Publish at (your local time)") }}</label>
                  <input [id]="'social-time-' + post.id" name="when" type="datetime-local" required>
                  <button type="submit" [disabled]="busy()" [attr.aria-label]="t('Schedule on Facebook') + ': ' + post.title">{{ t("Schedule on Facebook") }}</button>
                </form>
              </li>
            } @empty {
              <li class="empty-state"><strong>{{ t("Nothing approved yet") }}</strong><span>{{ t("Approve the latest revision of a social post first; edits need fresh approval.") }}</span></li>
            }</ul>
            <p class="field-help">{{ t("Between") }} {{ data.limits.earliest_minutes }} {{ t("minutes and") }} {{ data.limits.latest_days }} {{ t("days ahead. Your timezone:") }} <span lang="">{{ timeZone }}</span></p>
          </section>
        }

        <section class="stack" aria-labelledby="social-schedules-title">
          <h2 id="social-schedules-title">{{ t("Schedules") }}</h2>
          <ul class="record-list">@for (row of data.schedules; track row.id) {
            <li class="stack">
              <div class="cluster">
                <span [class]="'status-pill ' + (states[row.state]?.[1] ?? '')">{{ t(states[row.state]?.[0] ?? row.state) }}</span>
                <strong>{{ row.scheduled_for }}</strong><span class="muted">({{ row.timezone_name }}) · <span lang="">{{ row.page_name }}</span></span>
              </div>
              <blockquote class="social-excerpt">{{ row.excerpt }}</blockquote>
              @if (row.provider_permalink) { <p><a [href]="row.provider_permalink" target="_blank" rel="noopener noreferrer">{{ t("Open on Facebook (new tab)") }}</a></p> }
              @if (row.error_category) { <p class="muted">{{ t("Recorded result:") }} {{ row.error_category }}</p> }
              @if (row.state === 'outcome_unknown') { <p class="alert alert-warning">{{ t("Meta may or may not have scheduled this post. Another schedule for this post is blocked until the Page is checked for the exact text and time.") }}</p> }
              @if (data.can_approve) {
                <div class="button-row">
                  @if (row.can_reconcile) { <button type="button" [disabled]="busy()" (click)="act(row.id, 'reconcile')">{{ t("Check the Page and reconcile") }}</button> }
                  @if (row.state === 'scheduled') { <button type="button" class="secondary-button" [disabled]="busy()" (click)="act(row.id, 'refresh')">{{ t("Check publication status") }}</button> }
                  @if (row.can_cancel) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="act(row.id, 'cancel')" [attr.aria-label]="t('Cancel') + ' ' + row.scheduled_for">{{ t("Cancel") }}</button> }
                </div>
              }
            </li>
          } @empty {
            <li class="empty-state"><strong>{{ t("No schedules yet") }}</strong><span>{{ t("Nothing has been sent to Meta from this project.") }}</span></li>
          }</ul>
          <div class="pagination">
            @if (before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load()">{{ t("Newest") }}</button> }
            @if (data.next_before !== null) { <button type="button" class="secondary-button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older") }}</button> }
          </div>
        </section>

        <section class="stack" aria-labelledby="social-insights-title">
          <h2 id="social-insights-title">{{ t("First-party insights") }}</h2>
          @if (data.connection?.can_read_insights && data.can_collect) {
            <form class="filter-bar" (submit)="collect($event)">
              <label for="social-source">{{ t("Source") }}</label>
              <select id="social-source" name="source" (change)="source.set($any($event.target).value)">
                <option value="facebook_page">{{ t("Facebook Page") }}</option>
                @if (data.connection.instagram_user_id) { <option value="instagram_account">{{ t("Instagram professional account") }}</option> }
                <option value="facebook_post">{{ t("Published post") }}</option>
              </select>
              @if (source() === 'facebook_post') {
                <label for="social-post">{{ t("Post") }}</label>
                <select id="social-post" name="schedule_id" required>
                  @for (row of publishedSchedules(); track row.id) { <option [value]="row.id">{{ row.scheduled_for }} · {{ row.excerpt.slice(0, 40) }}</option> }
                </select>
              } @else {
                <label for="social-start">{{ t("Start") }}</label><input id="social-start" name="start" type="date" required>
                <label for="social-end">{{ t("End") }}</label><input id="social-end" name="end" type="date" required>
              }
              <button type="submit" [disabled]="busy()">{{ t("Collect insights") }}</button>
            </form>
          }
          <p class="field-help">{{ t("Values are exactly what Meta reports for authorized accounts. They are not attribution or search outcomes; rejected metrics are listed as unavailable, not zero.") }}</p>
          @for (snapshot of data.insights; track snapshot.id) {
            <div class="card stack">
              <div class="cluster"><strong>{{ t(sources[snapshot.source] ?? snapshot.source) }}</strong>
                <span class="muted">{{ snapshot.date_start ? snapshot.date_start + ' – ' + snapshot.date_end : t("lifetime") }} · {{ t("collected") }} {{ snapshot.collected_at }}</span></div>
              <div class="table-scroll" role="region" [attr.aria-label]="t(sources[snapshot.source] ?? snapshot.source)" tabindex="0">
                <table><thead><tr><th scope="col">{{ t("Metric") }}</th><th scope="col">{{ t("Period end") }}</th><th scope="col">{{ t("Value") }}</th></tr></thead>
                  <tbody>@for (entry of entries(snapshot); track $index) {
                    <tr><td lang="">{{ entry.metric }}</td><td lang="">{{ entry.end_time ?? t("lifetime") }}</td><td lang="">{{ entry.value }}</td></tr>
                  }</tbody>
                </table>
              </div>
              @if (snapshot.unavailable.length) { <p class="muted">{{ t("Unavailable metrics:") }} <span lang="">{{ unavailableText(snapshot) }}</span></p> }
            </div>
          } @empty {
            <div class="empty-state"><strong>{{ t("No insight snapshots yet") }}</strong><span>{{ t("Collected values appear here unchanged.") }}</span></div>
          }
        </section>
      }
      <div class="button-row"><button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh") }}</button></div>
    </section>`,
  styles: `section { overflow-wrap: anywhere; } .card h2, .card h3 { margin: 0; } fieldset { display: grid; gap: var(--space-2); }
    .social-excerpt { margin: 0; padding: var(--space-3) var(--space-4); border-left: 3px solid var(--color-accent-border); color: var(--color-text-muted); white-space: pre-line; }`,
})
export class ProjectSocial implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(socialTurkish, text) : text; }
  readonly states = STATES; readonly sources = SOURCES;
  readonly timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  private readonly requestKeys = new Map<string, string>();
  readonly overview = signal<Overview | null>(null); readonly source = signal('facebook_page');
  readonly publishedSchedules = computed(() => (this.overview()?.schedules ?? []).filter((row) => row.state === 'published'));
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Facebook Page scheduling and Meta insights')} — OrganicSEOOps`));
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
  private clear() { ++this.generation; this.overview.set(null); this.busy.set(false); this.loading.set(false); this.error.set(''); this.message.set(''); }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh to recheck access.'); }
  }
  entries(snapshot: Insight) {
    return Object.entries(snapshot.metrics).flatMap(([metric, points]) => points.map((point) => ({ metric, ...point })));
  }
  unavailableText(snapshot: Insight) { return snapshot.unavailable.map((row) => `${row.metric} (${row.category})`).join(', '); }
  private valid(data: Overview) {
    return data.project_id === this.projectId && typeof data.enabled === 'boolean' && typeof data.can_manage === 'boolean'
      && typeof data.can_approve === 'boolean' && typeof data.can_collect === 'boolean'
      && (data.connection === null || typeof data.connection === 'object' && Number.isSafeInteger(data.connection.id)
        && ['selecting', 'active'].includes(data.connection.state) && Array.isArray(data.connection.candidates))
      && Array.isArray(data.approved_posts) && data.approved_posts.length <= 20
      && Array.isArray(data.schedules) && data.schedules.length <= 20
      && data.schedules.every((row) => Number.isSafeInteger(row.id) && typeof row.state === 'string'
        && (row.provider_permalink === null || typeof row.provider_permalink === 'string' && row.provider_permalink.startsWith('https://')))
      && Array.isArray(data.insights) && data.insights.length <= 10
      && data.insights.every((row) => row.metrics && typeof row.metrics === 'object' && Object.values(row.metrics).every((points) =>
        Array.isArray(points) && points.every((point) => Number.isSafeInteger(point.value) && point.value >= 0)))
      && (data.next_before === null || Number.isSafeInteger(data.next_before) && data.next_before > 0);
  }
  async load(before: number | null = null) {
    if (document.hidden || this.destroy.destroyed) { this.clear(); return; }
    if (![this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      this.clear(); this.error.set('Choose a valid organization and project.'); return;
    }
    this.clear(); this.before = before; const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.metaOverview(this.organizationId, this.projectId, before);
      if (!this.current(generation)) return;
      const data = response.body as unknown as Overview;
      if (response.status !== 200 || !this.valid(data)) throw new Error();
      this.overview.set(data); this.source.set('facebook_page');
    } catch { if (this.current(generation)) this.error.set('Meta status is unavailable. Refresh to recheck project access.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }
  async connect() {
    if (this.busy() || !this.overview()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.startMetaConsent(this.organizationId, this.projectId);
      if (!this.current(generation)) return;
      const value = response.body['authorization_url'];
      if (response.status !== 200 || typeof value !== 'string') throw new Error();
      const url = new URL(value);
      if (url.origin !== 'https://www.facebook.com' || !/^\/v[1-9][0-9]?\.0\/dialog\/oauth$/.test(url.pathname) || url.hash
        || url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('state')) throw new Error();
      window.location.assign(url.href);
    } catch { if (this.current(generation)) this.error.set('Consent could not be started. Refresh access and configuration.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async selectPage(event: Event, connection: Connection) {
    event.preventDefault();
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    const pageId = String(data.get('page_id') ?? '');
    if (this.busy() || !form.reportValidity() || !connection.candidates.some((page) => page.id === pageId)) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const auth = await this.api.reauthenticate(String(data.get('password') ?? ''));
      form.reset();
      if (!this.current(generation) || auth.status !== 200) throw new Error();
      const response = await this.api.selectMetaPage(this.organizationId, this.projectId, connection.id, connection.revision, pageId);
      if (!this.current(generation)) return;
      if (response.status !== 200) { this.error.set(response.body['code'] ? 'Meta did not confirm content or insight access to that Page.' : 'Page selection was not confirmed. Reauthenticate and refresh.'); return; }
      await this.load();
      if (this.current(generation + 1)) this.message.set('Page selected. You can now schedule approved posts.');
    } catch { if (this.current(generation)) this.error.set('Page selection was not confirmed. Reauthenticate and refresh.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async disconnect(connection: Connection) {
    if (this.busy() || !this.overview()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.disconnectMeta(this.organizationId, this.projectId, connection.id, connection.revision);
      if (!this.current(generation)) return;
      const evidence = (response.body['connection'] as { disconnect_evidence?: string } | undefined)?.disconnect_evidence;
      await this.load(this.before);
      if (!this.current(generation + 1)) return;
      if (response.status !== 200) this.error.set('Disconnect is unconfirmed. Wait for in-flight requests, refresh and retry.');
      else this.message.set(evidence === 'remote_app_authorization_revoked' ? 'Disconnected. Meta confirmed the app authorization was revoked.'
        : 'Disconnected locally. Meta did not confirm revocation; remove the app under Facebook Settings → Business Integrations.');
    } catch { if (this.current(generation)) this.error.set('Disconnect is unconfirmed. Wait for in-flight requests, refresh and retry.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async schedule(event: Event, post: Approved) {
    event.preventDefault();
    const connection = this.overview()?.connection;
    const local = String(new FormData(event.target as HTMLFormElement).get('when') ?? '');
    const moment = new Date(local);
    if (this.busy() || !connection || !this.overview()?.can_approve) return;
    if (!local || Number.isNaN(moment.getTime())) { this.error.set('Choose a valid time.'); return; }
    const scheduledFor = moment.toISOString();
    const fingerprint = JSON.stringify([this.organizationId, this.projectId, connection.id, post.id, scheduledFor]);
    let key = this.requestKeys.get(fingerprint);
    if (!key) { key = crypto.randomUUID(); this.requestKeys.set(fingerprint, key); }
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.scheduleMeta(this.organizationId, this.projectId, { connection_id: connection.id,
        connection_revision: connection.revision, content_revision_id: post.id, scheduled_for: scheduledFor,
        timezone_name: this.timeZone, request_key: key });
      if (!this.current(generation)) return;
      if (response.status !== 202) { this.error.set('Schedule was not queued. Check approval, the connection, the time window and any open schedule for this post.'); return; }
      this.requestKeys.delete(fingerprint);
      await this.load();
      if (this.current(generation + 1)) this.message.set("Schedule queued. Refresh to see Meta's confirmation.");
    } catch { if (this.current(generation)) this.error.set('Schedule is unconfirmed. Refresh history before trying again.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async act(id: number, action: 'cancel' | 'refresh' | 'reconcile') {
    if (this.busy() || !this.overview()?.can_approve) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.metaScheduleAction(this.organizationId, this.projectId, id, action);
      if (!this.current(generation)) return;
      if (response.status !== 200) {
        this.error.set(response.body['code'] === 'duplicate_posts_found' ? 'More than one post matches. Remove the duplicates on the Page, then reconcile again.'
          : 'Meta did not confirm this action; the schedule is unchanged.');
        return;
      }
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Schedule updated.');
    } catch { if (this.current(generation)) this.error.set('Meta did not confirm this action; the schedule is unchanged.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  async collect(event: Event) {
    event.preventDefault();
    const connection = this.overview()?.connection; const data = new FormData(event.target as HTMLFormElement);
    if (this.busy() || !connection || !this.overview()?.can_collect) return;
    const source = String(data.get('source') ?? ''); const post = source === 'facebook_post';
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.collectMetaInsights(this.organizationId, this.projectId, { connection_id: connection.id, source,
        date_start: post ? null : String(data.get('start') ?? ''), date_end: post ? null : String(data.get('end') ?? ''),
        schedule_id: post ? Number(data.get('schedule_id')) : null });
      if (!this.current(generation)) return;
      if (response.status !== 201) { this.error.set('Insights were not collected. Check the source, dates and Page insight access.'); return; }
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Insights collected.');
    } catch { if (this.current(generation)) this.error.set('Insights were not collected. Check the source, dates and Page insight access.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}
