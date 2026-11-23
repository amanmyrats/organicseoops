import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { BacklinkAnchors } from './backlink-anchors';
import { BacklinkBroken } from './backlink-broken';
import { BacklinkFeed } from './backlink-feed';
import { DomainMetrics } from './domain-metrics';
import { UsageEstimateLine } from './usage-forecast';
import { urlId, viewQuery, writeView } from './url-state';
import { BACKLINK_SCOPE_TURKISH, BACKLINK_WHOLE_PROPERTY, BacklinkCompare, BacklinkSnapshotOption, backlinkScopeEmptyText, backlinkScopeNotes, backlinkWholeProperty } from './backlink-compare';

type Scope = 'project' | 'competitor';
type Sample = { scope: Scope; origin: string; max_cost_usd: string; acknowledge_paid_disclosure: true };
type Proof = { scope: Scope; origin: string; hostname: string; source_sha256: string };
type Target = { scope: Scope; origin: string; hostname: string | null; available: boolean };
type Row = { url_from: string; url_to: string; referring_host: string; link_kind: string;
  anchor: string | null; anchor_sha256: string | null; anchor_truncated: boolean; attributes: string[] | null;
  first_seen: string | null; previous_seen: string | null; last_seen: string | null;
  provider_is_lost: boolean | null; provider_is_new: boolean | null; provider_is_broken: boolean | null;
  provider_dofollow: boolean | null; provider_is_indirect: boolean | null;
  source_status_code: number | null; target_status_code: number | null; provider_same_page_links_count: number | null };
type Evidence = { method: string; provider: string; provider_task_id: string; collected_at: string; target_source: Proof;
  target_scope: string; definition_reference: string; provider_definition_version: null; market: null; device: null;
  provider_reported_total: number | null; provider_rows_returned: number; excluded_records: Record<string, number>;
  has_more: boolean; rows: Row[]; referring_hosts: { hostname: string; retained_rows: number }[];
  anchors: { anchor: string; anchor_sha256: string; truncated: boolean; retained_rows: number }[];
  raw_response_retained: false; source_sha256: string };
type Job = { id: number; project_id: number; status: string; request_key: string; selection: Sample;
  source: { revision: number; limit: number; review_reference: string; target_source: Proof };
  source_current: boolean; created_at: string; error_category: string; cancel_requested: boolean;
  attempted: boolean; reported_cost_usd: string | null; evidence: Evidence | null; scope?: unknown };
type Capability = { provider: string; revision: number; limit: number; estimated_task_cost_usd: string;
  reviewed_until: string; hard_provider_cost_cap: false };
type Page = { project_id: number; method: string; can_manage: boolean; can_collect: boolean; capabilities: Capability | null;
  targets: Target[]; targets_truncated: boolean; jobs: Job[]; next_before: number | null; live_verified: false; automatic_repeat: false; automatic_pagination: false };
/** C23.1c: the snapshot each panel shows, keyed as the page link holds it; `null` is the panel default (its first option). */
type PanelLinks = { compare: number | null; compare_base: number | null; feed: number | null; broken: number | null; anchors: number | null };
const PANEL_KEYS = ['compare', 'compare_base', 'feed', 'broken', 'anchors'] as const;
const METHOD = 'dataforseo-backlink-host-sample-v1';
const DEFINITION = 'https://docs.dataforseo.com/v3/backlinks-backlinks-live/';
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown, max = 1e12) => value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const amount = (value: unknown, max: number) => value === null || typeof value === 'string' && value.length > 0 && value.length <= 64
  && value.trim() === value && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= max;
const stamp = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const scope = (value: unknown) => value === 'project' || value === 'competitor';
const flag = (value: unknown) => value === null || typeof value === 'boolean';
const httpStatus = (value: unknown) => value === null || typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
const host = (value: unknown): value is string => typeof value === 'string' && value.length <= 253 && /^[a-z0-9.-]+$/.test(value);
const safeUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || Array.from(value).length > 2048 || /[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password && !url.search && !url.hash && !url.port;
  } catch { return false; }
};

@Component({
  selector: 'app-project-backlinks', imports: [RouterLink, BacklinkCompare, BacklinkFeed, BacklinkBroken, BacklinkAnchors, DomainMetrics, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="backlinks-title">
      <h1 id="backlinks-title">{{ t('External backlink index observations') }}</h1>
      <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t('Return to project dashboard') }}</a> ·
        <a [routerLink]="['/app/authority-links', organizationId, projectId]">{{ t('Review separate source-supported link work') }}</a></p>
      <p>{{ t('One DataForSEO index sample for a configured project or competitor hostname, across HTTP/HTTPS default ports, without subdomains. This is not a complete backlink profile, current live-page check or ownership claim over a competitor. The provider returns its highest-ranked link from each referring page, so anchors and repeated links are incomplete even within a page.') }}</p>
      <p>{{ t('First, previous and last seen dates are provider crawler observations. Lost, new, broken, dofollow and indirect flags retain provider meanings at those dates; none proves the current page or link state. Absence from a bounded snapshot never proves a lost or unlinked mention. No outreach, backlink creation or automatic remediation is performed.') }}</p>
      <p><a [href]="definition" target="_blank" rel="noopener noreferrer">{{ t('Provider index definitions (opens a new tab)') }}</a></p>
      @if (loading()) { <p role="status" class="is-loading">{{ t('Loading private backlink access and history.') }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (message()) { <p role="status">{{ t(message()) }}</p> }
      @if (page(); as data) {
        @if (data.capabilities; as capability) {
          <p>{{ t('Estimated exposure per first20-record request, USD:') }} {{ capability.estimated_task_cost_usd }}{{ t('. Review expires:') }} {{ capability.reviewed_until }}.
            {{ t('SERP, keyword and backlink requests share one monthly reservation and provider slot. Estimates are not provider-enforced charge caps. Accepted reservations remain consumed for the month after cancellation, failure or deletion. Unknown cost disables this capability pending operator review.') }}</p>
          @if (data.can_manage && data.can_collect) {
            <form #selectionForm (submit)="submit($event)" (change)="draftSelection($event)">
              <label for="backlink-target">{{ t('Explicit configured hostname selection') }}</label>
              <select id="backlink-target" name="target" required><option value="">{{ t('Choose a current target') }}</option>
                @for (target of data.targets; track target.scope + ':' + target.origin) {
                  <option [value]="target.scope + ':' + target.origin" [disabled]="!target.available">{{ t(target.scope === 'project' ? 'Project' : 'Competitor') }} · {{ target.origin }} · {{ target.available ? t('eligible syntax') : t('unavailable profile') }}</option>
                }
              </select>
              <p>{{ t('Eligibility here checks syntax only; current authority and the original source proof are checked again before collection. This hostname profile does not accept www, IP addresses or custom ports, and never strips www or silently broadens the selected target. Use a separately configured permitted non-www origin if one exists.') }}</p>
              @if (data.targets_truncated) { <p>{{ t('Only the first100 configured project targets are listed; additional targets are not shown.') }}</p> }
              <label for="backlink-cost">{{ t('Maximum reserved estimated exposure, USD') }}</label>
              <input id="backlink-cost" name="cost" type="number" min="0.000001" max="1000" step="0.000001" required [value]="capability.estimated_task_cost_usd">
              <p>{{ t('One paid request, first20 index records ordered by last seen, including provider-reported live/lost records. No pagination, extra summary/anchor purchase, schedule, retry or website request. Credentials, snippets, images, raw provider responses and URLs with credentials/query/fragment are not retained. Unsupported and out-of-scope records remain coverage gaps; an empty retained sample does not mean no backlinks.') }}</p>
              <label><input name="acknowledge" type="checkbox" required> {{ t('I am authorized to select and disclose this configured hostname to DataForSEO, accept paid estimated exposure and am authorized to retain its returned URL/anchor observations privately, including customer export. I understand the index and target coverage limits.') }}</label>
              <div id="backlink-usage-check">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="collect_backlink_index" [jobInput]="selectionEstimateInput()" />
              </div>
              <button type="submit" aria-describedby="backlink-usage-check" [disabled]="busy() || loading()">{{ t('Request one backlink snapshot · maximum1 internal unit') }}</button>
            </form>
          } @else { <p>{{ t('New paid collection requires current manager access and an active organization allowance. Historical evidence remains available to project readers.') }}</p> }
        } @else { <p>{{ t('Backlink collection is disabled until the operator separately reviews index entitlement, exact-host coverage, first20-record pricing and URL/anchor retention/export terms in protected staff configuration. Other DataForSEO capabilities do not enable it.') }}</p> }
        <h2>{{ t('Dated index snapshots') }}</h2>
        <ul class="record-list">@for (job of data.jobs; track job.id) {
          <li>{{ t('Snapshot') }} {{ job.id }} · <span lang="en">{{ job.status }}</span> · {{ t(job.selection.scope === 'project' ? 'Project' : 'Competitor') }} · <span lang="">{{ job.source.target_source.hostname }}</span> · {{ job.created_at }}
            <p>{{ t('Request key:') }} <span lang="">{{ job.request_key }}</span>.
              {{ job.attempted ? t('Provider request attempted.') : t('No paid attempt recorded.') }} {{ t('Reported cost USD:') }} {{ job.reported_cost_usd ?? t('unknown') }}. <span lang="en">{{ job.error_category }}</span></p>
            @if (job.source_current) { <button type="button" [disabled]="busy() || loading()" (click)="inspect(job.id)">{{ t('Inspect snapshot') }} {{ job.id }}</button> }
            @else { <p>{{ t('Original target authority or configuration changed; observations are withheld.') }}</p> }
            @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
              <button type="button" [disabled]="busy() || loading()" (click)="cancel(job.id)">{{ t('Cancel snapshot') }} {{ job.id }}</button>
              @if (job.cancel_requested) { <p>{{ t('Cancellation requested. An already sent request can still be charged; no unknown request is retried automatically.') }}</p> }
            }
          </li>
        } @empty { <li>{{ t('No index snapshots on this page. Missing evidence is unknown, not zero backlinks.') }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy() || loading()" (click)="load(data.next_before)">{{ t('Older snapshots') }}</button> }
        @if (before !== null) { <button type="button" [disabled]="busy() || loading()" (click)="load()">{{ t('Newest snapshots') }}</button> }
        <app-backlink-compare [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [snapshots]="compareSnapshots()"
          [linkedTarget]="links().compare" [linkedBase]="links().compare_base" [runLinked]="runLinked()" (picked)="pick({ compare: $event.target, compare_base: $event.base })" />
        <app-backlink-feed [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [snapshots]="compareSnapshots()"
          [linked]="links().feed" [runLinked]="runLinked()" (picked)="pick({ feed: $event })" />
        <app-backlink-broken [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [snapshots]="compareSnapshots()" [canManage]="data.can_manage"
          [linked]="links().broken" [runLinked]="runLinked()" (picked)="pick({ broken: $event })" />
        <app-backlink-anchors [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [snapshots]="compareSnapshots()"
          [linked]="links().anchors" [runLinked]="runLinked()" (picked)="pick({ anchors: $event })" />
      }
      @for (key of pending(); track key) { <p>{{ t('Unconfirmed request:') }} <span lang="">{{ key }}</span>.
        <button type="button" [disabled]="busy() || loading()" (click)="load(null, key)">{{ t('Look up this request without another paid call') }}</button></p> }
      @if (selected(); as job) {
        <h2>{{ t('Snapshot') }} {{ job.id }} · <span lang="">{{ job.source.target_source.hostname }}</span></h2>
        @if (job.evidence; as evidence) {
          <p>{{ t('Collected:') }} {{ evidence.collected_at }} {{ t('· provider task:') }} <span lang="">{{ evidence.provider_task_id }}</span>.
            {{ t('Provider-reported matching index records:') }} {{ evidence.provider_reported_total ?? t('unknown') }};
            {{ t('returned:') }} {{ evidence.provider_rows_returned }}; {{ t('retained:') }} {{ evidence.rows.length }}.
            @if (evidence.has_more) { {{ t('Coverage is partial or unknown; no next page is purchased.') }} }</p>
          @for (note of scopeNotes(job); track $index) { <p>{{ note }}</p> }
          @if (wholeProperty(job)) { <p>{{ t(wholePropertyText) }}</p> }
          <ul>@for (item of entries(evidence.excluded_records); track item[0]) { <li>{{ t('Excluded records:') }} <span lang="en">{{ item[0] }}</span> · {{ item[1] }}</li> }</ul>
          <h3>{{ t('Observed referring hosts within this retained sample only') }}</h3>
          <ul>@for (item of evidence.referring_hosts; track item.hostname) { <li><span lang="">{{ item.hostname }}</span> · {{ item.retained_rows }} {{ t('retained rows') }}</li> }
            @empty { <li>{{ t(emptyText(job, 'No retained referring hosts; complete index coverage is unavailable.')) }}</li> }</ul>
          <h3>{{ t('Observed anchor groups within this retained sample only') }}</h3>
          <p>{{ t('These counts group retained rows, not all links or all referring domains. Missing anchors remain unknown; empty anchors are distinct. Only256 characters are displayed per anchor, with a full-anchor fingerprint to keep different truncated texts separate. No market/device or provider-definition revision is established.') }}</p>
          <ul>@for (item of evidence.anchors; track item.anchor_sha256) { <li><span lang="">{{ item.anchor }}</span>@if (item.anchor === '') { {{ t('(empty anchor)') }} } · {{ item.retained_rows }} {{ t('retained rows') }}.
            @if (item.truncated) { {{ t('Anchor text is truncated.') }} } <code lang="">{{ item.anchor_sha256 }}</code></li> }
            @empty { <li>{{ t(emptyText(job, 'No known retained anchors; this does not prove missing links.')) }}</li> }</ul>
          <h3>{{ t('Individual provider index observations') }}</h3>
          <ul class="record-list">@for (row of evidence.rows; track row.url_from) {
            <li><p><code lang="">{{ row.url_from }}</code> → <code lang="">{{ row.url_to }}</code> · <span lang="en">{{ row.link_kind }}</span></p>
              <p>{{ t('Anchor:') }} @if (row.anchor === null) { {{ t('unknown') }} } @else { <span lang="">{{ row.anchor }}</span> @if (row.anchor === '') { {{ t('(empty anchor)') }} } }
                @if (row.anchor_truncated) { {{ t('Anchor text is truncated.') }} }
                {{ t('Attributes:') }} <span [attr.lang]="row.attributes?.length ? 'en' : uiLanguage()">{{ row.attributes === null ? t('unknown') : row.attributes.join(', ') || t('none reported') }}</span>.</p>
              <p>{{ t('Provider first/previous/last seen:') }} {{ row.first_seen ?? t('unavailable') }} · {{ row.previous_seen ?? t('unavailable') }} · {{ row.last_seen ?? t('unavailable') }}.</p>
              <p>{{ t('Provider flags — lost:') }} {{ displayFlag(row.provider_is_lost) }}; {{ t('new:') }} {{ displayFlag(row.provider_is_new) }};
                {{ t('broken:') }} {{ displayFlag(row.provider_is_broken) }}; {{ t('dofollow:') }} {{ displayFlag(row.provider_dofollow) }};
                {{ t('indirect:') }} {{ displayFlag(row.provider_is_indirect) }}.</p>
              <p>{{ t('Provider source/target HTTP status:') }} {{ row.source_status_code ?? t('unavailable') }} / {{ row.target_status_code ?? t('unavailable') }}.
                {{ t('Provider same-page link count:') }} {{ row.provider_same_page_links_count ?? t('unknown') }}{{ t('. Neither status nor count is independently verified here.') }}</p>
            </li>
          } @empty { <li>{{ t(emptyText(job, 'No supported retained rows. Exclusions and index limits remain gaps, not a clean backlink assessment.')) }}</li> }</ul>
          <p>{{ t('Private response fingerprint:') }} <code lang="">{{ evidence.source_sha256 }}</code>.
            {{ t('Compare only genuinely compatible source/method/target snapshots. Changed source scope or an absent row never establishes a lost link. Current useful-destination recovery and outreach decisions require separate human review and permitted source verification.') }}</p>
        } @else { <p>{{ t('No deliverable evidence yet. Refresh history and current target access.') }}</p> }
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before)">{{ t('Refresh current access and history') }}</button>
      <app-domain-metrics [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" />
    </section>`,
  styles: `section{overflow-wrap:anywhere}form{display:grid;gap:.65rem;max-width:52rem}button { margin: var(--space-2) var(--space-2) var(--space-2) 0; }li{margin-block:.85rem}code{white-space:pre-wrap;overflow-wrap:anywhere}`,
})
export class ProjectBacklinks implements OnInit {
  readonly definition = DEFINITION;
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(backlinkTurkish, text) : text; }
  displayFlag(value: boolean | null) { return value === null ? this.t('unknown') : this.t(value ? 'yes' : 'no'); }
  @ViewChild('selectionForm') form?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  readonly page = signal<Page | null>(null); readonly selected = signal<Job | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  /** C22.1j: the exact `collect_backlink_index` input the launch queues (its `sample`); `null` while the launch would refuse. */
  readonly selectionEstimateInput = signal<Record<string, unknown> | null>(null);
  /** C04.2d: only succeeded snapshots whose target source is still current can be compared (the server answers 404 otherwise). */
  readonly compareSnapshots = computed<BacklinkSnapshotOption[]>(() => (this.page()?.jobs ?? [])
    .filter((job) => job.status === 'succeeded' && job.source_current)
    .map((job) => ({ job_id: job.id, scope: job.selection.scope, hostname: job.source.target_source.hostname, created_at: job.created_at })));
  /**
   * C23.1c: the panels' snapshot choices. The page owns them (the panels are re-created on every reload) and is the only
   * writer of their keys, so one address write always carries all five. Read once when the project param arrives; a panel
   * corrects an id its own list does not hold. D435: a linked snapshot that resolves is also read once, on the first list
   * after the link opened (all four reads are stored-data GETs with no provider call; the broken-link record step never runs).
   */
  readonly links = signal<PanelLinks>({ compare: null, compare_base: null, feed: null, broken: null, anchors: null });
  readonly runLinked = signal(false);
  private firstList = false;
  constructor(private readonly route: ActivatedRoute, private readonly router: Router, private readonly api: AccountApi,
              private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('External backlink index observations')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId'));
      const query = this.route.snapshot.queryParamMap;
      this.links.set(Object.fromEntries(PANEL_KEYS.map((key) => [key, urlId(query, key)])) as PanelLinks);
      this.firstList = true;
      void this.load();
    });
    this.destroy.onDestroy(() => this.clear());
  }
  /** A panel's choice, or its correction of a linked id it could not show; the address changes only when a key does. */
  pick(change: Partial<PanelLinks>) {
    const current = this.links(), next = { ...current, ...change };
    if (PANEL_KEYS.every((key) => next[key] === current[key])) return;
    this.links.set(next);
    writeView(this.router, viewQuery({ ...next }), this.destroy);
  }
  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }
  private clear() {
    ++this.generation; this.form?.nativeElement.reset(); this.page.set(null); this.selected.set(null); this.selectionEstimateInput.set(null); this.runLinked.set(false);
    this.loading.set(false); this.busy.set(false); this.error.set(''); this.message.set('');
  }
  @HostListener('document:visibilitychange') hidden() { if (document.hidden) this.clear(); }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  private prefix() { return `${this.organizationId}:${this.projectId}:`; }
  pending() { return [...this.api.backlinkPendingRequests].filter(([key]) => key.startsWith(this.prefix())).map(([, key]) => key); }
  entries(values: Record<string, number>) { return Object.entries(values); }
  /** C06.2d2e: the snapshot's own `scope` block (own-project sample in path/exact-URL scope only); a malformed block reads as absent. */
  readonly wholePropertyText = BACKLINK_WHOLE_PROPERTY;
  scopeNotes(job: Job) { return backlinkScopeNotes(job.scope, (text) => this.t(text)); }
  wholeProperty(job: Job) { return backlinkWholeProperty(job.scope); }
  /** The reader's own "nothing retained" line, unless the project scope emptied the sample (then it says so, never "no backlinks"). */
  emptyText(job: Job, fallback: string) { return job.evidence && !job.evidence.rows.length ? backlinkScopeEmptyText(job.scope) ?? fallback : fallback; }
  private validJob(value: unknown): value is Job {
    if (!value || typeof value !== 'object') return false;
    const job = value as Job, sample = job.selection, proof = job.source?.target_source, evidence = job.evidence;
    if (!positive(job.id) || job.project_id !== this.projectId || typeof job.status !== 'string' || typeof job.request_key !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_.-]{7,63}$/.test(job.request_key) || !stamp(job.created_at)
      || typeof job.source_current !== 'boolean' || typeof job.error_category !== 'string' || typeof job.attempted !== 'boolean'
      || typeof job.cancel_requested !== 'boolean' || !amount(job.reported_cost_usd, 1e6) || !sample || !scope(sample.scope)
      || typeof sample.origin !== 'string' || sample.acknowledge_paid_disclosure !== true || typeof sample.max_cost_usd !== 'string'
      || !amount(sample.max_cost_usd, 1000) || Number(sample.max_cost_usd) <= 0 || !job.source || !positive(job.source.revision)
      || job.source.limit !== 20 || typeof job.source.review_reference !== 'string' || !proof || proof.scope !== sample.scope
      || proof.origin !== sample.origin || !host(proof.hostname) || !hash(proof.source_sha256)) return false;
    if (evidence === null) return true;
    return job.source_current && job.status === 'succeeded' && evidence?.method === METHOD && evidence.provider === 'dataforseo'
      && typeof evidence.provider_task_id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(evidence.provider_task_id)
      && stamp(evidence.collected_at) && evidence.definition_reference === DEFINITION && evidence.provider_definition_version === null
      && evidence.target_scope === 'selected_hostname_http_https_default_ports_no_subdomains'
      && !!evidence.target_source && Object.keys(evidence.target_source).length === 4
      && Object.entries(proof).every(([key, v]) => evidence.target_source[key as keyof Proof] === v)
      && evidence.market === null && evidence.device === null && evidence.raw_response_retained === false
      && typeof evidence.has_more === 'boolean' && count(evidence.provider_reported_total) && count(evidence.provider_rows_returned, 20)
      && !!evidence.excluded_records && typeof evidence.excluded_records === 'object' && !Array.isArray(evidence.excluded_records)
      && Object.entries(evidence.excluded_records).length <= 4 && Object.entries(evidence.excluded_records).every(([key, v]) => /^[a-z_]{1,50}$/.test(key) && positive(v) && v <= 20)
      && hash(evidence.source_sha256) && Array.isArray(evidence.rows) && evidence.rows.length <= 20
      && evidence.rows.every((row) => row && safeUrl(row.url_from) && safeUrl(row.url_to) && new URL(row.url_to).hostname === proof.hostname
        && host(row.referring_host) && new URL(row.url_from).hostname === row.referring_host && typeof row.link_kind === 'string'
        && ['anchor', 'image', 'meta', 'canonical', 'alternate', 'redirect'].includes(row.link_kind)
        && (row.anchor === null && row.anchor_sha256 === null || typeof row.anchor === 'string' && Array.from(row.anchor).length <= 256 && hash(row.anchor_sha256))
        && typeof row.anchor_truncated === 'boolean' && (row.attributes === null || Array.isArray(row.attributes) && row.attributes.length <= 16 && row.attributes.every((attr) => typeof attr === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(attr)))
        && [row.first_seen, row.previous_seen, row.last_seen].every((v) => v === null || stamp(v))
        && [row.provider_is_lost, row.provider_is_new, row.provider_is_broken, row.provider_dofollow, row.provider_is_indirect].every(flag)
        && httpStatus(row.source_status_code) && httpStatus(row.target_status_code) && count(row.provider_same_page_links_count, 1e9))
      && Array.isArray(evidence.referring_hosts) && evidence.referring_hosts.length <= 20
      && evidence.referring_hosts.every((row) => row && host(row.hostname) && positive(row.retained_rows) && row.retained_rows <= 20)
      && Array.isArray(evidence.anchors) && evidence.anchors.length <= 20
      && evidence.anchors.every((row) => row && typeof row.anchor === 'string' && Array.from(row.anchor).length <= 256 && hash(row.anchor_sha256)
        && typeof row.truncated === 'boolean' && positive(row.retained_rows) && row.retained_rows <= 20);
  }
  async load(before: number | null = null, key?: string) {
    this.clear(); this.before = before;
    if (document.hidden || this.destroy.destroyed || !positive(this.organizationId) || !positive(this.projectId)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.backlinks(this.organizationId, this.projectId, 0, undefined,
        key ? { request_key: key } : before === null ? {} : { before: String(before) });
      if (!this.current(generation)) return;
      const data = response.body as unknown as Page, capability = data.capabilities;
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== METHOD || typeof data.can_manage !== 'boolean'
        || typeof data.can_collect !== 'boolean' || data.live_verified !== false || data.automatic_repeat !== false || data.automatic_pagination !== false
        || typeof data.targets_truncated !== 'boolean' || !Array.isArray(data.targets) || data.targets.length > 150 || !data.targets.every((row) => row && scope(row.scope) && typeof row.origin === 'string'
          && row.origin.length <= 240 && typeof row.available === 'boolean' && (row.available ? host(row.hostname) : row.hostname === null))
        || !Array.isArray(data.jobs) || data.jobs.length > 20 || !data.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || data.next_before !== null && !positive(data.next_before)
        || capability !== null && (!capability || capability.provider !== 'dataforseo' || !positive(capability.revision) || capability.limit !== 20
          || typeof capability.estimated_task_cost_usd !== 'string' || !amount(capability.estimated_task_cost_usd, 1000) || Number(capability.estimated_task_cost_usd) <= 0
          || !stamp(capability.reviewed_until) || capability.hard_provider_cost_cap !== false)) throw new Error();
      this.runLinked.set(this.firstList); this.firstList = false;
      this.page.set(data);
      if (key && data.jobs.length) {
        for (const [scope, pending] of this.api.backlinkPendingRequests) if (scope.startsWith(this.prefix()) && pending === key) this.api.backlinkPendingRequests.delete(scope);
        this.message.set('Original request found. Inspect its separate index snapshot outcome.');
      } else if (key) this.message.set('No committed request found. Keep the original key and resubmit only the unchanged selection.');
    } catch { if (this.current(generation)) this.error.set('Private backlink history unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }
  /** The body the submit hashes and sends (without `command`/`request_key`); `null` while the page cannot collect or no available target is chosen. */
  private selection(form: HTMLFormElement) {
    const page = this.page(), capability = page?.capabilities;
    if (!page?.can_manage || !page.can_collect || !capability) return null;
    const fields = new FormData(form);
    const target = page.targets.find((row) => `${row.scope}:${row.origin}` === fields.get('target') && row.available);
    if (!target) return null;
    const sample = { scope: target.scope, origin: target.origin, max_cost_usd: String(fields.get('cost') ?? ''), acknowledge_paid_disclosure: fields.get('acknowledge') === 'on' };
    return { sample, revision: capability.revision };
  }
  /** Form-level `change`: the usage check follows the queued `sample` once the form is valid and the disclosure ticked (the
   *  validator requires `acknowledge_paid_disclosure: true`). Never `reportValidity()`. */
  draftSelection(event: Event) {
    const form = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (generation !== this.generation || this.busy() || this.loading()) return;
      const data = form.isConnected && form.checkValidity() ? this.selection(form) : null;
      this.selectionEstimateInput.set(data?.sample.acknowledge_paid_disclosure ? data.sample : null);
    });
  }
  async submit(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, page = this.page(), capability = page?.capabilities;
    if (this.busy() || this.loading() || document.hidden || !page?.can_manage || !page.can_collect || !capability || !form.reportValidity()) return;
    const data = this.selection(form), generation = this.generation;
    if (!data) return;
    const sample = data.sample;
    this.busy.set(true); this.error.set(''); this.message.set(''); this.selected.set(null);
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
      if (!this.current(generation)) return;
      const scope = this.prefix() + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.backlinkPendingRequests.get(scope);
      if (!key) {
        if (this.pending().length >= 20) throw new Error();
        key = crypto.randomUUID(); this.api.backlinkPendingRequests.set(scope, key);
      }
      const response = await this.api.backlinks(this.organizationId, this.projectId, 0, { command: 'observe', request_key: key, ...data });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private backlink data cleared. Refresh current authority.'); return; }
      const job = response.body['job'];
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job)
        || job.request_key !== key || Object.entries(sample).some(([name, value]) => job.selection[name as keyof Sample] !== value)) throw new Error();
      this.api.backlinkPendingRequests.delete(scope); form.reset(); await this.load();
      if (this.current(generation + 1)) this.message.set('Backlink request recorded. Refresh history for completion; no paid request is retried automatically.');
    } catch { if (this.current(generation)) this.error.set('Backlink request unconfirmed. Look up its original key before changing or resubmitting it.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async inspect(id: number) {
    if (this.busy() || this.loading() || document.hidden) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.backlinks(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== id) throw new Error();
      this.selected.set(job);
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Snapshot withheld or unavailable. Refresh current target and project access.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async cancel(id: number) {
    if (this.busy() || this.loading() || document.hidden || !this.page()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.backlinks(this.organizationId, this.projectId, id, { command: 'cancel' });
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD || !this.validJob(job) || job.id !== id) throw new Error();
      await this.load(this.before);
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Cancellation unconfirmed. Refresh backlink history before another decision.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const backlinkTurkish: Readonly<Record<string, string>> = {
  ...BACKLINK_SCOPE_TURKISH,
  'Only the first100 configured project targets are listed; additional targets are not shown.': 'Yalnızca yapılandırılmış ilk 100 proje hedefi listelenir; ek hedefler gösterilmez.',
  'External backlink index observations': 'Harici geri bağlantı indeksi gözlemleri',
  'Return to project dashboard': 'Proje panosuna dön',
  'Review separate source-supported link work': 'Kaynakla desteklenen ayrı bağlantı çalışmalarını incele',
  'One DataForSEO index sample for a configured project or competitor hostname, across HTTP/HTTPS default ports, without subdomains. This is not a complete backlink profile, current live-page check or ownership claim over a competitor. The provider returns its highest-ranked link from each referring page, so anchors and repeated links are incomplete even within a page.': 'Yapılandırılmış bir proje veya rakip ana makine adı için, alt alan adları olmadan HTTP/HTTPS varsayılan bağlantı noktalarında tek DataForSEO indeksi örneklemi. Bu, eksiksiz geri bağlantı profili, güncel canlı sayfa kontrolü veya rakip üzerinde sahiplik iddiası değildir. Sağlayıcı her yönlendiren sayfadan en yüksek puanlı bağlantısını döndürür; bu nedenle bağlantı metinleri ve tekrarlanan bağlantılar tek sayfa içinde bile eksiktir.',
  'First, previous and last seen dates are provider crawler observations. Lost, new, broken, dofollow and indirect flags retain provider meanings at those dates; none proves the current page or link state. Absence from a bounded snapshot never proves a lost or unlinked mention. No outreach, backlink creation or automatic remediation is performed.': 'İlk, önceki ve son görülme tarihleri sağlayıcı tarayıcısının gözlemleridir. Kayıp, yeni, bozuk, dofollow ve dolaylı işaretleri bu tarihlerdeki sağlayıcı anlamlarını korur; hiçbiri güncel sayfa veya bağlantı durumunu kanıtlamaz. Sınırlı anlık görüntüde bulunmamak, kayıp bağlantıyı veya bağlantısız anılmayı asla kanıtlamaz. İletişim, geri bağlantı oluşturma veya otomatik düzeltme yapılmaz.',
  'Provider index definitions (opens a new tab)': 'Sağlayıcı indeks tanımları (yeni sekmede açılır)',
  'Loading private backlink access and history.': 'Özel geri bağlantı erişimi ve geçmişi yükleniyor.',
  'Estimated exposure per first20-record request, USD:': 'İlk 20 kayıtlık istek başına tahmini maliyet riski, USD:',
  '. Review expires:': '. İncelemenin son geçerlilik zamanı:',
  'SERP, keyword and backlink requests share one monthly reservation and provider slot. Estimates are not provider-enforced charge caps. Accepted reservations remain consumed for the month after cancellation, failure or deletion. Unknown cost disables this capability pending operator review.': 'SERP, anahtar kelime ve geri bağlantı istekleri tek aylık rezervasyonu ve sağlayıcı istek yuvasını paylaşır. Tahminler sağlayıcının uyguladığı ücret üst sınırları değildir. Kabul edilen rezervasyonlar iptal, başarısızlık veya silme sonrasında da ay boyunca tüketilmiş kalır. Bilinmeyen maliyet, operatör incelemesine kadar bu özelliği devre dışı bırakır.',
  'Explicit configured hostname selection': 'Yapılandırılmış ana makine adını açıkça seçin',
  'Choose a current target': 'Güncel bir hedef seçin',
  'Project': 'Proje',
  'Competitor': 'Rakip',
  'eligible syntax': 'uygun sözdizimi',
  'unavailable profile': 'kullanılamayan profil',
  'Eligibility here checks syntax only; current authority and the original source proof are checked again before collection. This hostname profile does not accept www, IP addresses or custom ports, and never strips www or silently broadens the selected target. Use a separately configured permitted non-www origin if one exists.': 'Buradaki uygunluk yalnızca sözdizimini kontrol eder; güncel yetki ve ilk kaynak kanıtı veri alımından önce yeniden kontrol edilir. Bu ana makine adı profili www, IP adresi veya özel bağlantı noktası kabul etmez; www önekini asla kaldırmaz veya seçili hedefi sessizce genişletmez. Varsa ayrıca yapılandırılmış, izinli bir www içermeyen kaynak adresi kullanın.',
  'Maximum reserved estimated exposure, USD': 'Ayrılan en fazla tahmini maliyet riski, USD',
  'One paid request, first20 index records ordered by last seen, including provider-reported live/lost records. No pagination, extra summary/anchor purchase, schedule, retry or website request. Credentials, snippets, images, raw provider responses and URLs with credentials/query/fragment are not retained. Unsupported and out-of-scope records remain coverage gaps; an empty retained sample does not mean no backlinks.': 'Tek ücretli istek; sağlayıcının canlı/kayıp olarak bildirdiği kayıtlar dahil son görülmeye göre sıralanmış ilk 20 indeks kaydı. Sayfalama, ek özet/bağlantı metni satın alımı, zamanlama, yeniden deneme veya web sitesi isteği yoktur. Kimlik bilgileri, metin parçaları, görseller, ham sağlayıcı yanıtları ve kimlik bilgisi/sorgu/parça içeren URL’ler saklanmaz. Desteklenmeyen ve kapsam dışı kayıtlar kapsam eksiği olarak kalır; saklanan örneklemin boş olması geri bağlantı olmadığı anlamına gelmez.',
  'I am authorized to select and disclose this configured hostname to DataForSEO, accept paid estimated exposure and am authorized to retain its returned URL/anchor observations privately, including customer export. I understand the index and target coverage limits.': 'Bu yapılandırılmış ana makine adını seçmeye ve DataForSEO’ya açıklamaya yetkiliyim, tahmini ücret riskini kabul ediyorum ve dönen URL/bağlantı metni gözlemlerini müşteri dışa aktarımı dahil özel olarak saklamaya yetkiliyim. İndeks ve hedef kapsamı sınırlarını anlıyorum.',
  'Request one backlink snapshot · maximum1 internal unit': 'Tek geri bağlantı anlık görüntüsü iste · en fazla 1 dahili birim',
  'New paid collection requires current manager access and an active organization allowance. Historical evidence remains available to project readers.': 'Yeni ücretli veri alımı güncel yönetici erişimi ve etkin kuruluş kullanım hakkı gerektirir. Tarihsel kanıtlar proje okuyucularına açık kalır.',
  'Backlink collection is disabled until the operator separately reviews index entitlement, exact-host coverage, first20-record pricing and URL/anchor retention/export terms in protected staff configuration. Other DataForSEO capabilities do not enable it.': 'Operatör korumalı personel yapılandırmasında indeks erişim hakkını, kesin ana makine kapsamını, ilk 20 kaydın fiyatlandırmasını ve URL/bağlantı metni saklama/dışa aktarma koşullarını ayrıca inceleyene kadar geri bağlantı alımı devre dışıdır. Diğer DataForSEO özellikleri bunu etkinleştirmez.',
  'Dated index snapshots': 'Tarihli indeks anlık görüntüleri',
  'Snapshot': 'Anlık görüntü',
  'Request key:': 'İstek anahtarı:',
  'Provider request attempted.': 'Sağlayıcı isteği denendi.',
  'No paid attempt recorded.': 'Ücretli deneme kaydı yok.',
  'Reported cost USD:': 'Bildirilen maliyet USD:',
  'unknown': 'bilinmiyor',
  'yes': 'evet',
  'no': 'hayır',
  'Inspect snapshot': 'Anlık görüntüyü incele',
  'Original target authority or configuration changed; observations are withheld.': 'İlk hedef yetkisi veya yapılandırması değişti; gözlemler gösterilmiyor.',
  'Cancel snapshot': 'Anlık görüntü isteğini iptal et',
  'Cancellation requested. An already sent request can still be charged; no unknown request is retried automatically.': 'İptal istendi. Zaten gönderilmiş istek yine de ücretlendirilebilir; sonucu bilinmeyen istek otomatik olarak yeniden denenmez.',
  'No index snapshots on this page. Missing evidence is unknown, not zero backlinks.': 'Bu sayfada indeks anlık görüntüsü yok. Eksik kanıt bilinmeyen durumdur; sıfır geri bağlantı değildir.',
  'Older snapshots': 'Daha eski anlık görüntüler',
  'Newest snapshots': 'En yeni anlık görüntüler',
  'Unconfirmed request:': 'Doğrulanmamış istek:',
  'Look up this request without another paid call': 'Başka ücretli çağrı yapmadan bu isteği ara',
  'Collected:': 'Alınma zamanı:',
  '· provider task:': '· sağlayıcı görevi:',
  'Provider-reported matching index records:': 'Sağlayıcının bildirdiği eşleşen indeks kayıtları:',
  'returned:': 'dönen:',
  'retained:': 'saklanan:',
  'Coverage is partial or unknown; no next page is purchased.': 'Kapsam kısmi veya bilinmiyor; sonraki sayfa satın alınmaz.',
  'Excluded records:': 'Dışlanan kayıtlar:',
  'Observed referring hosts within this retained sample only': 'Yalnızca saklanan bu örneklemde gözlemlenen yönlendiren ana makineler',
  'retained rows': 'saklanan satır',
  'No retained referring hosts; complete index coverage is unavailable.': 'Saklanan yönlendiren ana makine yok; tam indeks kapsamı kullanılamıyor.',
  'Observed anchor groups within this retained sample only': 'Yalnızca saklanan bu örneklemde gözlemlenen bağlantı metni grupları',
  'These counts group retained rows, not all links or all referring domains. Missing anchors remain unknown; empty anchors are distinct. Only256 characters are displayed per anchor, with a full-anchor fingerprint to keep different truncated texts separate. No market/device or provider-definition revision is established.': 'Bu sayılar tüm bağlantıları veya tüm yönlendiren alan adlarını değil, saklanan satırları gruplar. Eksik bağlantı metinleri bilinmeyen kalır; boş metinler ayrıdır. Her metnin yalnızca 256 karakteri gösterilir; farklı kısaltılmış metinleri ayrı tutmak için tam metin parmak izi kullanılır. Pazar/cihaz veya sağlayıcı tanım sürümü belirlenmez.',
  '(empty anchor)': '(boş bağlantı metni)',
  'Anchor text is truncated.': 'Bağlantı metni kısaltılmıştır.',
  'No known retained anchors; this does not prove missing links.': 'Bilinen saklanmış bağlantı metni yok; bu eksik bağlantıları kanıtlamaz.',
  'Individual provider index observations': 'Ayrı sağlayıcı indeks gözlemleri',
  'Anchor:': 'Bağlantı metni:',
  'Attributes:': 'Nitelikler:',
  'none reported': 'bildirilmedi',
  'Provider first/previous/last seen:': 'Sağlayıcının ilk/önceki/son görme zamanı:',
  'unavailable': 'kullanılamıyor',
  'Provider flags — lost:': 'Sağlayıcı işaretleri — kayıp:',
  'new:': 'yeni:',
  'broken:': 'bozuk:',
  'dofollow:': 'dofollow:',
  'indirect:': 'dolaylı:',
  'Provider source/target HTTP status:': 'Sağlayıcının kaynak/hedef HTTP durumu:',
  'Provider same-page link count:': 'Sağlayıcının aynı sayfadaki bağlantı sayısı:',
  '. Neither status nor count is independently verified here.': '. Burada durum veya sayı bağımsız olarak doğrulanmaz.',
  'No supported retained rows. Exclusions and index limits remain gaps, not a clean backlink assessment.': 'Desteklenen saklanmış satır yok. Dışlamalar ve indeks sınırları eksik olarak kalır; temiz geri bağlantı değerlendirmesi değildir.',
  'Private response fingerprint:': 'Özel yanıt parmak izi:',
  'Compare only genuinely compatible source/method/target snapshots. Changed source scope or an absent row never establishes a lost link. Current useful-destination recovery and outreach decisions require separate human review and permitted source verification.': 'Yalnızca uyumlu kaynak/yöntem/hedef anlık görüntülerini karşılaştırın. Kaynak kapsamının değişmesi veya satır bulunmaması kayıp bağlantıyı asla kanıtlamaz. Güncel, yararlı hedefi kurtarma ve iletişim kararları ayrı insan incelemesi ve izinli kaynak doğrulaması gerektirir.',
  'No deliverable evidence yet. Refresh history and current target access.': 'Henüz teslim edilebilir kanıt yok. Geçmişi ve güncel hedef erişimini yenileyin.',
  'Refresh current access and history': 'Güncel erişimi ve geçmişi yenile',
  'Original request found. Inspect its separate index snapshot outcome.': 'İlk istek bulundu. Ayrı indeks anlık görüntüsü sonucunu inceleyin.',
  'No committed request found. Keep the original key and resubmit only the unchanged selection.': 'Kaydedilmiş istek bulunamadı. İlk anahtarı saklayın ve yalnızca değişmemiş seçimi yeniden gönderin.',
  'Private backlink history unavailable. Refresh current project access.': 'Özel geri bağlantı geçmişi kullanılamıyor. Güncel proje erişimini yenileyin.',
  'Private backlink data cleared. Refresh current authority.': 'Özel geri bağlantı verileri temizlendi. Güncel yetkiyi yenileyin.',
  'Backlink request recorded. Refresh history for completion; no paid request is retried automatically.': 'Geri bağlantı isteği kaydedildi. Tamamlanma durumunu görmek için geçmişi yenileyin; ücretli istek otomatik olarak yeniden denenmez.',
  'Backlink request unconfirmed. Look up its original key before changing or resubmitting it.': 'Geri bağlantı isteği doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce ilk anahtarını arayın.',
  'Snapshot withheld or unavailable. Refresh current target and project access.': 'Anlık görüntü gösterilmiyor veya kullanılamıyor. Güncel hedef ve proje erişimini yenileyin.',
  'Cancellation unconfirmed. Refresh backlink history before another decision.': 'İptal doğrulanmadı. Yeni karar vermeden önce geri bağlantı geçmişini yenileyin.',
};
