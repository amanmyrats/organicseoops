import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { BACKLINK_SCOPE_TURKISH, BACKLINK_WHOLE_PROPERTY, BacklinkSnapshotOption, Side, backlinkLinkId, restoreBacklinkPanel, backlinkScopeEmptyText, backlinkScopeNotes, backlinkWholeProperty, isSide } from './backlink-compare';

const METHOD = 'backlink-sample-changes-v1';
const ABSENCE = 'absence_from_sample_never_proves_unlinked_or_lost';
const STATUS_MEANING = 'provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification';
/** Mirrors `backlink_changes.REASONS` (the served rules are English only). */
export const REASON_LABELS: Readonly<Record<string, string>> = {
  source_page_gone: 'The index stored the referring page as gone (404 or 410)',
  source_page_error: 'The index stored an error status for the referring page',
  source_page_redirected: 'The index stored a redirect for the referring page',
  link_not_found_on_source_page: 'The index stored a loading referring page without the link',
  reason_not_reported: 'No reason reported',
};
export const HOST_STATE_LABELS: Readonly<Record<string, string>> = {
  new: 'Reported new', lost: 'Reported lost', mixed: 'Mixed flags', unchanged: 'Flags reported, none set', not_reported: 'Flags not reported',
};
export const RULES = [
  'The sample is the stored 20-record index sample of one target, ordered by the provider’s last-seen date; it is not a complete backlink profile.',
  '“New” and “lost” are the provider’s own flags at the index’s crawl dates, never an independent link or HTTP check.',
  'The reason for a lost link is read only from the referring page’s status the provider stored; without a status no reason is reported.',
  'A link missing from a later sample is not lost: the sample comparison shows which rows entered or left a sample.',
  'A referring host reads lost when every retained row is flagged lost, new when every retained row is flagged new, mixed when some are, and “flags not reported” when the provider gave none.',
  'The best-links filter only narrows the rows you see by stored provider fields you choose. It is not an authority score, is not saved, and never changes the counts above it.',
] as const;
export const MESSAGES = {
  notFound: 'This snapshot can no longer be read, for example because its target or access changed. Choose another snapshot.',
  badRequest: 'Choose one backlink snapshot from this project.',
  forbidden: 'You no longer have access to this project’s backlink snapshots.',
  failed: 'The reported changes are unavailable right now. Try again later.',
} as const;

type Row = { url_from: string; url_to: string; referring_host: string; link_kind: string | null; anchor: string | null;
  anchor_truncated: boolean | null; attributes: string[] | null; first_seen: string | null; previous_seen: string | null;
  last_seen: string | null; provider_dofollow: boolean | null; source_status_code: number | null; target_status_code: number | null;
  reason?: string };
type Host = { hostname: string; retained_rows: number; new_links: number; lost_links: number; state: string };
export type BacklinkChanges = { project_id: number; method: string; target: Side;
  counts: { rows: number; provider_new: number; provider_lost: number; flags_not_reported: number };
  lost: { reasons: Record<string, number>; rows: Row[] }; new: { rows: Row[] };
  referring_hosts: { counts: Record<string, number>; rows: Host[] }; scope?: unknown };
/** The user-defined "best links" filter: stored provider fields only, every active criterion must hold. */
export type BestLinksFilter = { dofollow: boolean; anchorLinks: boolean; pageOk: boolean; hasAnchor: boolean; host: string };
export const NO_FILTER: BestLinksFilter = { dofollow: false, anchorLinks: false, pageOk: false, hasAnchor: false, host: '' };

export function filterActive(filter: BestLinksFilter) { return filter.dofollow || filter.anchorLinks || filter.pageOk || filter.hasAnchor || filter.host.trim() !== ''; }
/** Pure: one retained row against the filter. A missing provider field never matches an active criterion on it. */
export function bestLinkMatches(row: Row, filter: BestLinksFilter) {
  if (filter.dofollow && row.provider_dofollow !== true) return false;
  if (filter.anchorLinks && row.link_kind !== 'anchor') return false;
  if (filter.pageOk && !(row.source_status_code !== null && row.source_status_code >= 200 && row.source_status_code < 300)) return false;
  if (filter.hasAnchor && (row.anchor === null || row.anchor.trim() === '')) return false;
  const text = filter.host.trim().toLowerCase();
  return !text || row.referring_host.toLowerCase().includes(text);
}

/**
 * C08.2a: the provider-reported new and lost links of one stored 20-record backlink index sample
 * (`backlink-sample-changes-v1`). Every state is a provider claim at its index crawl dates; absence from a sample is never
 * "lost" here. URLs, anchors and hosts are untrusted text, never links.
 */
@Component({
  selector: 'app-backlink-feed',
  template: `
    <section class="blf" [attr.lang]="language()" aria-labelledby="blf-title">
      <h2 id="blf-title">{{ t("Reported new and lost links") }}</h2>
      <p class="muted">{{ t("What the link index reported as new or lost in one stored sample, with the stored reason. These are provider claims at the index’s crawl dates, not a check of the live pages.") }}</p>
      @if (!snapshots().length) {
        <p class="field-help">{{ t("No snapshot on this page can be read yet. Only succeeded snapshots whose target is still current are shown.") }}</p>
      } @else {
        <form class="filter-bar" (submit)="$event.preventDefault(); load()">
          <div class="field">
            <label for="blf-target">{{ t("Snapshot") }}</label>
            <select id="blf-target" [disabled]="loading()" (change)="pick(+$any($event.target).value)">
              @for (item of snapshots(); track item.job_id) {
                <option [value]="item.job_id" [selected]="item.job_id === targetId()">{{ optionLabel(item) }}</option>
              }
            </select>
          </div>
          <button type="submit" class="blf-submit" [disabled]="loading() || targetId() === null">{{ t("Show reported changes") }}</button>
        </form>
        @if (loading()) { <p role="status" class="is-loading">{{ t("Reading the stored sample.") }}</p> }
        @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
        @if (result(); as data) {
          <div class="card blf-side">
            <p><strong>{{ when(data.target.collected_at) }}</strong> <span class="muted">· {{ t("Snapshot") }} #{{ data.target.job_id }}</span></p>
            <p class="muted"><span lang="">{{ data.target.hostname }}</span> · {{ t(data.target.scope === 'project' ? 'Project' : 'Competitor') }}</p>
            <p>{{ t("Provider-reported total (provider estimate):") }} {{ data.target.provider_reported_total ?? t("unknown") }}</p>
            <p class="muted">{{ t(data.target.has_more === true ? "The provider reported more records than the sample holds." : data.target.has_more === false ? "The provider reported no further records." : "Whether the provider had more records is unknown.") }}</p>
          </div>
          @for (note of scopeNotes(data); track $index) { <p class="field-help">{{ note }}</p> }
          @if (wholeProperty(data)) { <p class="field-help">{{ t(wholePropertyText) }}</p> }
          <ul class="blf-counts" [attr.aria-label]="t('Reported flags in this sample')">
            <li>{{ t("Reported new") }}: <strong>{{ data.counts.provider_new }}</strong> {{ t("of") }} {{ data.counts.rows }} {{ t("retained rows") }}</li>
            <li>{{ t("Reported lost") }}: <strong>{{ data.counts.provider_lost }}</strong> {{ t("of") }} {{ data.counts.rows }} {{ t("retained rows") }}</li>
            <li>{{ t("Flags not reported") }}: <strong>{{ data.counts.flags_not_reported }}</strong> {{ t("of") }} {{ data.counts.rows }} {{ t("retained rows") }}</li>
          </ul>
          <p class="field-help">{{ t("Absence from a stored sample never proves that a link was lost. “Reported” means the provider’s own flag at its crawl date; the sample comparison above lists rows that entered or left a sample.") }}</p>

          <fieldset class="blf-filter">
            <legend>{{ t("Best-links filter (your own criteria)") }}</legend>
            <p class="field-help">{{ t("Narrows the rows below by stored provider fields. It is not an authority score and is not saved.") }}</p>
            <label><input type="checkbox" [checked]="filter().dofollow" (change)="setFilter('dofollow', $any($event.target).checked)"> {{ t("Provider says dofollow") }}</label>
            <label><input type="checkbox" [checked]="filter().anchorLinks" (change)="setFilter('anchorLinks', $any($event.target).checked)"> {{ t("Text link (not image, redirect or canonical)") }}</label>
            <label><input type="checkbox" [checked]="filter().pageOk" (change)="setFilter('pageOk', $any($event.target).checked)"> {{ t("Referring page stored with a 2xx status") }}</label>
            <label><input type="checkbox" [checked]="filter().hasAnchor" (change)="setFilter('hasAnchor', $any($event.target).checked)"> {{ t("Has anchor text") }}</label>
            <div class="field">
              <label for="blf-host">{{ t("Referring host contains") }}</label>
              <input id="blf-host" type="text" maxlength="100" autocomplete="off" [value]="filter().host" (input)="setFilter('host', $any($event.target).value)">
            </div>
            @if (active()) {
              <button type="button" (click)="filter.set(none)">{{ t("Clear filter") }}</button>
              <p role="status">{{ shown(data) }} {{ t("of") }} {{ data.lost.rows.length + data.new.rows.length }} {{ t("flagged rows match the filter.") }}</p>
            }
          </fieldset>

          @for (section of sections(data); track section.id) {
            <h3>{{ t(section.title) }} <span class="muted">({{ section.rows.length }} {{ t("of") }} {{ section.total }})</span></h3>
            @if (section.id === 'lost') {
              <ul class="blf-counts" [attr.aria-label]="t('Stored reasons for reported lost links')">
                @for (reason of reasons; track reason) { <li>{{ t(reasonLabel(reason)) }}: <strong>{{ data.lost.reasons[reason] ?? 0 }}</strong></li> }
              </ul>
            }
            @if (section.rows.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t(section.title)">
                <table>
                  <thead><tr><th scope="col">{{ t("Referring page") }}</th><th scope="col">{{ t("Links to") }}</th>
                    @if (section.id === 'lost') { <th scope="col">{{ t("Stored reason") }}</th> }
                    <th scope="col">{{ t("Provider details") }}</th></tr></thead>
                  <tbody>
                    @for (row of section.rows; track row.url_from) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.url_from }}</span></th>
                        <td><span lang="">{{ row.url_to }}</span> · <span lang="en">{{ row.link_kind ?? '—' }}</span></td>
                        @if (section.id === 'lost') { <td>{{ t(reasonLabel(row.reason ?? 'reason_not_reported')) }}</td> }
                        <td class="blf-detail">
                          <span>{{ t("Anchor:") }} @if (row.anchor === null) { {{ t("unknown") }} } @else if (row.anchor === '') { {{ t("(empty anchor)") }} } @else { <span lang="">{{ row.anchor }}</span> }
                            @if (row.anchor_truncated) { {{ t("(truncated)") }} }</span>
                          <span>{{ t("dofollow:") }} {{ flag(row.provider_dofollow) }} · {{ t("Referring page status:") }} {{ row.source_status_code ?? t("unknown") }}</span>
                          <span class="muted">{{ t("Provider first/last seen:") }} {{ row.first_seen ? when(row.first_seen) : t("unknown") }} · {{ row.last_seen ? when(row.last_seen) : t("unknown") }}</span>
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p class="empty-state">{{ t(emptyText(section, data)) }}</p> }
          }

          <h3>{{ t("Referring hosts in this sample") }}</h3>
          @if (data.referring_hosts.rows.length) {
            <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Referring hosts in this sample')">
              <table>
                <thead><tr><th scope="col">{{ t("Referring host") }}</th><th scope="col">{{ t("Provider flags") }}</th>
                  <th scope="col">{{ t("Retained rows") }}</th><th scope="col">{{ t("Reported new") }}</th><th scope="col">{{ t("Reported lost") }}</th></tr></thead>
                <tbody>
                  @for (host of data.referring_hosts.rows; track host.hostname) {
                    <tr><th scope="row"><span lang="">{{ host.hostname }}</span></th><td>{{ t(hostLabel(host.state)) }}</td>
                      <td>{{ host.retained_rows }}</td><td>{{ host.new_links }}</td><td>{{ host.lost_links }}</td></tr>
                  }
                </tbody>
              </table>
            </div>
          } @else { <p class="empty-state">{{ t(hostsEmpty(data)) }}</p> }
        }
      }
      <details class="blf-method">
        <summary>{{ t("How reported changes are read") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .blf { display: grid; gap: var(--space-3); }
    .blf h2, .blf h3, .blf p { margin: 0; }
    .blf-submit { align-self: end; }
    .blf-side { display: grid; gap: var(--space-1); align-content: start; margin: 0; max-width: 28rem; }
    .blf-counts { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; padding: 0; list-style: none; }
    .blf-filter { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .blf-filter label { display: inline-flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
    .blf-detail { display: grid; gap: var(--space-1); min-width: 14rem; font-size: var(--text-sm); }
    table { width: 100%; }
    th[scope="row"] { min-width: 12rem; max-width: 28rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td span[lang=""] { overflow-wrap: anywhere; }
  `,
})
export class BacklinkFeed {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly snapshots = input<BacklinkSnapshotOption[]>([]);
  /** C23.1c: the snapshot the page link holds (the parent page owns the address); read once per snapshot list, never tracked. */
  readonly linked = input<number | null>(null);
  /** C23.1c: read a linked snapshot that resolved (only on the first list after the link was opened). */
  readonly runLinked = input(false);
  /** C23.1c: the snapshot as the link should hold it, after a choice or when a linked id did not resolve. */
  readonly picked = output<number | null>();
  readonly rules = RULES;
  readonly method = METHOD;
  readonly reasons = Object.keys(REASON_LABELS);
  readonly none = NO_FILTER;
  readonly wholePropertyText = BACKLINK_WHOLE_PROPERTY;
  readonly target = signal<number | null>(null);
  readonly result = signal<BacklinkChanges | null>(null);
  readonly loading = signal(false);
  readonly message = signal<string>('');
  readonly filter = signal<BestLinksFilter>(NO_FILTER);
  readonly active = computed(() => filterActive(this.filter()));
  readonly targetId = computed(() => {
    const chosen = this.target(), rows = this.snapshots();
    return (chosen !== null && rows.some((row) => row.job_id === chosen) ? chosen : rows[0]?.job_id) ?? null;
  });
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or snapshot list drops a result (and a filter) that may no longer match the picker.
    effect(() => {
      this.projectId(); this.snapshots();
      untracked(() => {
        this.request++; this.result.set(null); this.message.set(''); this.loading.set(false); this.filter.set(NO_FILTER);
        restoreBacklinkPanel(this, this.snapshots());
      });
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(backlinkFeedTurkish, text) : text; }

  pick(value: number) { this.target.set(value); this.picked.emit(backlinkLinkId(this.snapshots(), this.targetId())); }

  setFilter<K extends keyof BestLinksFilter>(key: K, value: BestLinksFilter[K]) { this.filter.update((current) => ({ ...current, [key]: value })); }

  async load() {
    const chosen = this.targetId();
    if (chosen === null) return;
    const request = ++this.request, project = this.projectId();
    this.loading.set(true); this.message.set('');
    try {
      const response = await this.api.projectBacklinkChanges(this.organizationId(), project, chosen);
      if (request !== this.request) return;
      const body = response.status === 200 ? readBacklinkChanges(response.body, project, chosen) : null;
      if (body) { this.result.set(body); return; }
      this.result.set(null);
      this.message.set(response.status === 404 ? MESSAGES.notFound : response.status === 400 ? MESSAGES.badRequest
        : response.status === 403 ? MESSAGES.forbidden : MESSAGES.failed);
    } catch {
      if (request === this.request) { this.result.set(null); this.message.set(MESSAGES.failed); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  /** The two flagged-row tables with the filter applied; `total` is the unfiltered count the server served. */
  sections(data: BacklinkChanges) {
    const filter = this.filter();
    return [
      { id: 'lost', title: 'Reported lost links', total: data.lost.rows.length, rows: data.lost.rows.filter((row) => bestLinkMatches(row, filter)) },
      { id: 'new', title: 'Reported new links', total: data.new.rows.length, rows: data.new.rows.filter((row) => bestLinkMatches(row, filter)) },
    ];
  }
  shown(data: BacklinkChanges) { return this.sections(data).reduce((sum, section) => sum + section.rows.length, 0); }
  /** A filter or the project scope may have emptied a table: never "no links", only what was actually hidden. */
  emptyText(section: { id: string; total: number }, data: BacklinkChanges) {
    if (section.total) return 'No flagged row matches the filter.';
    if (!data.counts.rows) return backlinkScopeEmptyText(data.scope) ?? 'The stored sample holds no rows. This does not mean there are no links.';
    return section.id === 'lost' ? 'The provider flagged no retained row as lost. This does not prove that no link was lost.'
      : 'The provider flagged no retained row as new. This does not prove that no link is new.';
  }
  hostsEmpty(data: BacklinkChanges) { return backlinkScopeEmptyText(data.scope) ?? (data.counts.rows ? 'No referring hosts to show.' : 'The stored sample holds no rows. This does not mean there are no links.'); }
  reasonLabel(reason: string) { return REASON_LABELS[reason] ?? REASON_LABELS['reason_not_reported']; }
  hostLabel(state: string) { return HOST_STATE_LABELS[state] ?? 'Flags not reported'; }
  scopeNotes(data: BacklinkChanges) { return backlinkScopeNotes(data.scope, (text) => this.t(text)); }
  wholeProperty(data: BacklinkChanges) { return backlinkWholeProperty(data.scope); }
  flag(value: boolean | null) { return this.t(value === null ? 'unknown' : value ? 'yes' : 'no'); }
  optionLabel(item: BacklinkSnapshotOption) {
    return `#${item.job_id} · ${this.t(item.scope === 'project' ? 'Project' : 'Competitor')} · ${item.hostname} · ${this.when(item.created_at)}`;
  }
  when(value: string | null) {
    const date = new Date(value ?? '');
    return value === null || Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const textOrNull = (value: unknown, max: number) => value === null || typeof value === 'string' && Array.from(value).length <= max;
const flagOrNull = (value: unknown) => value === null || typeof value === 'boolean';
const statusOrNull = (value: unknown) => value === null || Number.isSafeInteger(value) && (value as number) >= 100 && (value as number) <= 599;

function isRow(value: unknown, lost: boolean): value is Row {
  if (!isRecord(value)) return false;
  const attributes = value['attributes'];
  return typeof value['url_from'] === 'string' && !!value['url_from'] && Array.from(value['url_from']).length <= 2048
    && typeof value['url_to'] === 'string' && !!value['url_to'] && Array.from(value['url_to']).length <= 2048
    && typeof value['referring_host'] === 'string' && value['referring_host'].length <= 253
    && textOrNull(value['link_kind'], 40) && textOrNull(value['anchor'], 256) && flagOrNull(value['anchor_truncated'])
    && (attributes === null || Array.isArray(attributes) && attributes.length <= 16 && attributes.every((item) => typeof item === 'string' && item.length <= 40))
    && ['first_seen', 'previous_seen', 'last_seen'].every((key) => textOrNull(value[key], 40))
    && flagOrNull(value['provider_dofollow']) && statusOrNull(value['source_status_code']) && statusOrNull(value['target_status_code'])
    && (lost ? typeof value['reason'] === 'string' && Object.hasOwn(REASON_LABELS, value['reason']) : value['reason'] === undefined);
}

/**
 * The whole answer is rejected unless it is this project's, this method's and this snapshot's, with counts that match the
 * served rows and only the states and reasons the server defines.
 */
export function readBacklinkChanges(body: Record<string, unknown>, projectId: number, target: number): BacklinkChanges | null {
  const served = body['target'], counts = body['counts'], lost = body['lost'], fresh = body['new'], hosts = body['referring_hosts'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || body['absence_meaning'] !== ABSENCE || body['status_meaning'] !== STATUS_MEANING
    || !isSide(served) || served.job_id !== target || !isRecord(counts) || !isRecord(lost) || !isRecord(fresh) || !isRecord(hosts)) return null;
  const lostRows = lost['rows'], newRows = fresh['rows'], reasons = lost['reasons'], hostRows = hosts['rows'], hostCounts = hosts['counts'];
  if (!['rows', 'provider_new', 'provider_lost', 'flags_not_reported'].every((key) => isCount(counts[key])) || (counts['rows'] as number) > 20
    || !Array.isArray(lostRows) || !Array.isArray(newRows) || !lostRows.every((row) => isRow(row, true)) || !newRows.every((row) => isRow(row, false))
    || lostRows.length !== counts['provider_lost'] || newRows.length !== counts['provider_new']
    || (counts['provider_lost'] as number) > (counts['rows'] as number) || (counts['provider_new'] as number) > (counts['rows'] as number)
    || !isRecord(reasons) || Object.keys(reasons).some((key) => !Object.hasOwn(REASON_LABELS, key) || !isCount(reasons[key]))
    || Object.values(reasons).reduce((sum: number, count) => sum + (count as number), 0) !== lostRows.length
    || !isRecord(hostCounts) || !Object.keys(hostCounts).every((key) => Object.hasOwn(HOST_STATE_LABELS, key) && isCount(hostCounts[key]))
    || !Array.isArray(hostRows) || hostRows.length > 20 || !hostRows.every((row) => isRecord(row) && typeof row['hostname'] === 'string' && row['hostname'].length <= 253
      && isCount(row['retained_rows']) && isCount(row['new_links']) && isCount(row['lost_links']) && typeof row['state'] === 'string' && Object.hasOwn(HOST_STATE_LABELS, row['state']))) return null;
  return body as unknown as BacklinkChanges;
}

export const backlinkFeedTurkish: Readonly<Record<string, string>> = {
  ...BACKLINK_SCOPE_TURKISH,
  'Reported new and lost links': 'Bildirilen yeni ve kayıp bağlantılar',
  'What the link index reported as new or lost in one stored sample, with the stored reason. These are provider claims at the index’s crawl dates, not a check of the live pages.':
    'Bağlantı indeksinin saklanan tek bir örneklemde yeni veya kayıp olarak bildirdikleri ve saklanan neden. Bunlar indeksin tarama tarihlerindeki sağlayıcı iddialarıdır; canlı sayfaların kontrolü değildir.',
  'No snapshot on this page can be read yet. Only succeeded snapshots whose target is still current are shown.':
    'Bu sayfadaki hiçbir anlık görüntü henüz okunamıyor. Yalnızca başarılı olan ve hedefi hâlâ güncel olan anlık görüntüler gösterilir.',
  'Snapshot': 'Anlık görüntü', 'Show reported changes': 'Bildirilen değişimleri göster', 'Reading the stored sample.': 'Saklanan örneklem okunuyor.',
  'Project': 'Proje', 'Competitor': 'Rakip',
  'Provider-reported total (provider estimate):': 'Sağlayıcının bildirdiği toplam (sağlayıcı tahmini):', 'unknown': 'bilinmiyor',
  'The provider reported more records than the sample holds.': 'Sağlayıcı, örneklemin içerdiğinden daha fazla kayıt bildirdi.',
  'The provider reported no further records.': 'Sağlayıcı başka kayıt bildirmedi.',
  'Whether the provider had more records is unknown.': 'Sağlayıcının daha fazla kaydı olup olmadığı bilinmiyor.',
  'Reported flags in this sample': 'Bu örneklemde bildirilen işaretler', 'Reported new': 'Yeni bildirildi', 'Reported lost': 'Kayıp bildirildi',
  'Flags not reported': 'İşaretler bildirilmedi', 'of': '/', 'retained rows': 'saklanan satır', 'Retained rows': 'Saklanan satırlar',
  'Absence from a stored sample never proves that a link was lost. “Reported” means the provider’s own flag at its crawl date; the sample comparison above lists rows that entered or left a sample.':
    'Saklanan bir örneklemde bulunmamak, bir bağlantının kaybedildiğini asla kanıtlamaz. “Bildirildi”, sağlayıcının tarama tarihindeki kendi işareti demektir; yukarıdaki örneklem karşılaştırması bir örnekleme girip çıkan satırları listeler.',
  'Best-links filter (your own criteria)': 'En iyi bağlantılar süzgeci (kendi ölçütleriniz)',
  'Narrows the rows below by stored provider fields. It is not an authority score and is not saved.':
    'Aşağıdaki satırları saklanan sağlayıcı alanlarına göre daraltır. Otorite puanı değildir ve kaydedilmez.',
  'Provider says dofollow': 'Sağlayıcı dofollow diyor', 'Text link (not image, redirect or canonical)': 'Metin bağlantısı (görsel, yönlendirme veya canonical değil)',
  'Referring page stored with a 2xx status': 'Yönlendiren sayfa 2xx durumuyla saklanmış', 'Has anchor text': 'Bağlantı metni var',
  'Referring host contains': 'Yönlendiren ana makine şunu içerir', 'Clear filter': 'Süzgeci temizle',
  'flagged rows match the filter.': 'işaretli satır süzgece uyuyor.',
  'Reported lost links': 'Kayıp bildirilen bağlantılar', 'Reported new links': 'Yeni bildirilen bağlantılar',
  'Stored reasons for reported lost links': 'Kayıp bildirilen bağlantılar için saklanan nedenler',
  'Referring page': 'Yönlendiren sayfa', 'Links to': 'Bağlantı hedefi', 'Stored reason': 'Saklanan neden', 'Provider details': 'Sağlayıcı ayrıntıları',
  'Anchor:': 'Bağlantı metni:', '(empty anchor)': '(boş bağlantı metni)', '(truncated)': '(kısaltılmış)', 'dofollow:': 'dofollow:',
  'yes': 'evet', 'no': 'hayır', 'Referring page status:': 'Yönlendiren sayfa durumu:', 'Provider first/last seen:': 'Sağlayıcının ilk/son görme zamanı:',
  'Date unknown': 'Tarih bilinmiyor', 'Referring hosts in this sample': 'Bu örneklemdeki yönlendiren ana makineler',
  'Referring host': 'Yönlendiren ana makine', 'Provider flags': 'Sağlayıcı işaretleri',
  'No flagged row matches the filter.': 'Süzgece uyan işaretli satır yok.',
  'The stored sample holds no rows. This does not mean there are no links.': 'Saklanan örneklem satır içermiyor. Bu, bağlantı olmadığı anlamına gelmez.',
  'The provider flagged no retained row as lost. This does not prove that no link was lost.': 'Sağlayıcı saklanan hiçbir satırı kayıp olarak işaretlemedi. Bu, hiçbir bağlantının kaybedilmediğini kanıtlamaz.',
  'The provider flagged no retained row as new. This does not prove that no link is new.': 'Sağlayıcı saklanan hiçbir satırı yeni olarak işaretlemedi. Bu, hiçbir bağlantının yeni olmadığını kanıtlamaz.',
  'No referring hosts to show.': 'Gösterilecek yönlendiren ana makine yok.',
  'How reported changes are read': 'Bildirilen değişimler nasıl okunur', 'Method': 'Yöntem',
  [REASON_LABELS['source_page_gone']]: 'İndeks yönlendiren sayfayı kaybolmuş olarak sakladı (404 veya 410)',
  [REASON_LABELS['source_page_error']]: 'İndeks yönlendiren sayfa için bir hata durumu sakladı',
  [REASON_LABELS['source_page_redirected']]: 'İndeks yönlendiren sayfa için bir yönlendirme sakladı',
  [REASON_LABELS['link_not_found_on_source_page']]: 'İndeks, bağlantı olmadan yüklenen bir yönlendiren sayfa sakladı',
  [REASON_LABELS['reason_not_reported']]: 'Neden bildirilmedi',
  [HOST_STATE_LABELS['new']]: 'Yeni bildirildi', [HOST_STATE_LABELS['lost']]: 'Kayıp bildirildi', [HOST_STATE_LABELS['mixed']]: 'Karışık işaretler',
  [HOST_STATE_LABELS['unchanged']]: 'İşaretler bildirildi, hiçbiri ayarlı değil', [HOST_STATE_LABELS['not_reported']]: 'İşaretler bildirilmedi',
  [RULES[0]]: 'Örneklem, bir hedefin sağlayıcının son görme tarihine göre sıralanmış, saklanan 20 kayıtlık indeks örneklemidir; eksiksiz bir geri bağlantı profili değildir.',
  [RULES[1]]: '“Yeni” ve “kayıp”, sağlayıcının indeksin tarama tarihlerindeki kendi işaretleridir; bağımsız bir bağlantı veya HTTP kontrolü değildir.',
  [RULES[2]]: 'Kayıp bağlantının nedeni yalnızca sağlayıcının sakladığı yönlendiren sayfa durumundan okunur; durum yoksa neden bildirilmez.',
  [RULES[3]]: 'Sonraki bir örneklemde bulunmayan bağlantı kayıp değildir: örneklem karşılaştırması hangi satırların bir örnekleme girip çıktığını gösterir.',
  [RULES[4]]: 'Yönlendiren ana makine, saklanan her satır kayıp işaretliyse kayıp, her satır yeni işaretliyse yeni, bazıları işaretliyse karışık, sağlayıcı hiç işaret vermediyse “işaretler bildirilmedi” olarak okunur.',
  [RULES[5]]: 'En iyi bağlantılar süzgeci, gördüğünüz satırları yalnızca seçtiğiniz saklanan sağlayıcı alanlarına göre daraltır. Otorite puanı değildir, kaydedilmez ve üstündeki sayıları asla değiştirmez.',
  [MESSAGES.notFound]: 'Bu anlık görüntü artık okunamıyor; örneğin hedefi veya erişimi değişmiş olabilir. Başka bir anlık görüntü seçin.',
  [MESSAGES.badRequest]: 'Bu projeden bir geri bağlantı anlık görüntüsü seçin.',
  [MESSAGES.forbidden]: 'Bu projenin geri bağlantı anlık görüntülerine artık erişiminiz yok.',
  [MESSAGES.failed]: 'Bildirilen değişimler şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
};
