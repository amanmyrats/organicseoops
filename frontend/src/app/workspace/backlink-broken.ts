import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { BACKLINK_SCOPE_TURKISH, BACKLINK_WHOLE_PROPERTY, BacklinkSnapshotOption, Side, backlinkLinkId, restoreBacklinkPanel, backlinkScopeEmptyText, backlinkScopeNotes, backlinkWholeProperty, isSide } from './backlink-compare';

const METHOD = 'backlink-broken-candidates-v1';
const ABSENCE = 'a_url_missing_from_the_crawl_or_the_sample_is_never_live_or_fixed';
const STATUS_MEANING = 'provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification';
const SUGGESTED = 'redirect_or_restore';
const MAX_TARGETS = 20;
/** Mirrors `backlink_broken.STATES`; every label says what was or was not checked, never "fixed" or "live" by absence. */
export const STATE_LABELS: Readonly<Record<string, string>> = {
  candidate_crawl_confirmed: 'Reported broken by the index; this project’s crawl saw an error status',
  provider_stale: 'The crawl found this URL live; the provider flag may be out of date',
  crawl_inconclusive: 'The crawl result for this URL is inconclusive',
  not_in_crawl: 'Not checked: the latest crawl did not fetch this URL',
  no_completed_crawl: 'Not checked: this project has no completed crawl',
};
const STATES = Object.keys(STATE_LABELS);
export const RULES = [
  'The sample is the stored 20-record index sample of one own-project target; it is not a complete backlink profile.',
  'A link target is listed when the provider marked it broken or stored a 4xx or 5xx status for it. Both are claims at the index’s crawl date, not a current check.',
  'The project’s latest completed crawl is read for the exact listed URL. The crawl is limited to a few pages, so most listed URLs are not in it.',
  'A target becomes a redirect-or-restore candidate only when that crawl saw the URL end in a 4xx or 5xx status.',
  'A URL the crawl did not fetch, or a project without a completed crawl, is listed as not checked. It is never treated as live or as fixed.',
  'Recording turns the candidates into findings for human review. Nothing is changed on your site, and no outreach is sent.',
] as const;
export const MESSAGES = {
  notFound: 'This snapshot can no longer be read, for example because its target or access changed. Choose another snapshot.',
  badRequest: 'Choose one own-project backlink snapshot.',
  forbidden: 'You no longer have access to this project’s backlink snapshots.',
  failed: 'The broken-link candidates are unavailable right now. Try again later.',
  recordForbidden: 'Only a project owner or admin can record findings.',
  recordConflict: 'Recording needs a completed crawl of this project and an own-project snapshot.',
  recordLimited: 'Finding requests are temporarily limited. Try again later.',
  recordFailed: 'The findings could not be recorded right now. Try again later.',
} as const;

type Link = { url_from: string | null; last_seen: string | null };
type Row = { url: string; flagged_links: number; referring_hosts: number; provider_marked_broken: boolean; provider_target_status_codes: number[];
  sample_links: Link[]; state: string; candidate: boolean; suggested_action: string | null; crawl_status_code: number | null;
  crawl_final_url: string | null; crawl_error_category: string | null; crawl_redirected_to_live: boolean };
type Crawl = { state: 'used' | 'no_completed_crawl'; crawl_run_id: number | null; completed_at: string | null; pages_observed: number | null; page_limit: number | null };
export type BacklinkBrokenResult = { project_id: number; method: string; target: Side; crawl: Crawl;
  counts: Record<string, number>; rows: Row[]; scope?: unknown };
export type RecordedBroken = { recorded: number; candidates: number; skipped_out_of_scope: number; truncated: boolean; finding_ids: number[] };

/**
 * C08.2b: link targets of one own-project backlink snapshot that the index reports as broken, cross-checked against the
 * project's latest completed crawl (`backlink-broken-candidates-v1`), and the explicit owner/admin step that records the
 * crawl-confirmed ones as findings for human review. URLs and status text are untrusted text, never links.
 */
@Component({
  selector: 'app-backlink-broken',
  template: `
    <section class="blb" [attr.lang]="language()" aria-labelledby="blb-title">
      <h2 id="blb-title">{{ t("Broken link targets") }}</h2>
      <p class="muted">{{ t("Pages of your site that the link index reports as broken, checked against your latest crawl. The index flag is a provider claim at its crawl date; only your own crawl can confirm an error status.") }}</p>
      @if (!ownSnapshots().length) {
        <p class="field-help">{{ t("No own-project snapshot on this page can be read yet. Only succeeded snapshots of your own site whose target is still current are shown.") }}</p>
      } @else {
        <form class="filter-bar" (submit)="$event.preventDefault(); load()">
          <div class="field">
            <label for="blb-target">{{ t("Snapshot") }}</label>
            <select id="blb-target" [disabled]="loading() || recording()" (change)="pick(+$any($event.target).value)">
              @for (item of ownSnapshots(); track item.job_id) {
                <option [value]="item.job_id" [selected]="item.job_id === targetId()">{{ optionLabel(item) }}</option>
              }
            </select>
          </div>
          <button type="submit" class="blb-submit" [disabled]="loading() || recording() || targetId() === null">{{ t("Check broken link targets") }}</button>
        </form>
        @if (loading()) { <p role="status" class="is-loading">{{ t("Reading the stored sample and the latest crawl.") }}</p> }
        @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
        @if (result(); as data) {
          <div class="card blb-side">
            <p><strong>{{ when(data.target.collected_at) }}</strong> <span class="muted">· {{ t("Snapshot") }} #{{ data.target.job_id }}</span></p>
            <p class="muted"><span lang="">{{ data.target.hostname }}</span> · {{ t("Project") }}</p>
            @if (data.crawl.state === 'used') {
              <p>{{ t("Latest completed crawl:") }} {{ when(data.crawl.completed_at) }} · {{ t("Crawl") }} #{{ data.crawl.crawl_run_id }}
                · {{ data.crawl.pages_observed }} {{ t("of") }} {{ data.crawl.page_limit }} {{ t("pages observed") }}</p>
            } @else { <p>{{ t("This project has no completed crawl yet. No listed URL could be checked.") }}</p> }
          </div>
          @for (note of scopeNotes(data); track $index) { <p class="field-help">{{ note }}</p> }
          @if (wholeProperty(data)) { <p class="field-help">{{ t(wholePropertyText) }}</p> }
          <ul class="blb-counts" [attr.aria-label]="t('Broken link targets in this sample')">
            <li>{{ t("Listed targets") }}: <strong>{{ data.counts['flagged_targets'] }}</strong> ({{ t("from") }} {{ data.counts['rows'] }} {{ t("retained rows") }})</li>
            <li>{{ t("Crawl-confirmed candidates") }}: <strong>{{ data.counts['candidates'] }}</strong> {{ t("of") }} {{ data.counts['flagged_targets'] }} {{ t("listed targets") }}</li>
            <li>{{ t("Not checked by the crawl") }}: <strong>{{ notChecked(data) }}</strong> {{ t("of") }} {{ data.counts['flagged_targets'] }} {{ t("listed targets") }}</li>
            @if (data.counts['flagged_rows_without_target_url']) {
              <li>{{ t("Flagged rows without a target URL") }}: <strong>{{ data.counts['flagged_rows_without_target_url'] }}</strong></li>
            }
          </ul>
          <p class="field-help">{{ t("A target the crawl did not fetch is not checked, never live and never fixed. Candidates are suggestions to redirect or restore the page; you decide.") }}</p>

          @if (data.rows.length) {
            <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Broken link targets')">
              <table>
                <thead><tr><th scope="col">{{ t("Your page") }}</th><th scope="col">{{ t("Crawl check") }}</th><th scope="col">{{ t("Provider details") }}</th></tr></thead>
                <tbody>
                  @for (row of data.rows; track row.url) {
                    <tr>
                      <th scope="row"><span lang="">{{ row.url }}</span></th>
                      <td class="blb-detail">
                        <span><strong>{{ t(stateLabel(row.state)) }}</strong></span>
                        @if (row.crawl_status_code !== null) { <span>{{ t("Crawl status:") }} {{ row.crawl_status_code }}</span> }
                        @if (row.crawl_error_category) { <span>{{ t("Crawl error:") }} <span lang="">{{ row.crawl_error_category }}</span></span> }
                        @if (row.crawl_redirected_to_live) { <span>{{ t("The crawl followed a redirect to a live page.") }}</span> }
                        @if (row.candidate) { <span>{{ t("Suggested: redirect or restore this page.") }}</span> }
                      </td>
                      <td class="blb-detail">
                        <span>{{ row.flagged_links }} {{ t("flagged links from") }} {{ row.referring_hosts }} {{ t("referring hosts") }}</span>
                        <span>{{ t("Provider marked broken:") }} {{ t(row.provider_marked_broken ? 'yes' : 'no') }}
                          @if (row.provider_target_status_codes.length) { · {{ t("Stored target status:") }} {{ row.provider_target_status_codes.join(', ') }} }</span>
                        @for (link of row.sample_links; track $index) {
                          <span class="muted">{{ t("Linked from:") }} <span lang="">{{ link.url_from ?? t('unknown') }}</span> ({{ link.last_seen ? when(link.last_seen) : t('unknown') }})</span>
                        }
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          } @else { <p class="empty-state">{{ t(emptyText(data)) }}</p> }

          @if (canManage()) {
            <div class="blb-record">
              <button type="button" [disabled]="recording() || loading() || !recordable(data)" (click)="record()">
                {{ t("Record candidates as findings") }} ({{ data.counts['candidates'] }})
              </button>
              <p class="field-help">{{ t("Recording saves each crawl-confirmed target as a finding with its evidence. A person still reviews every finding before any action exists.") }}</p>
            </div>
          } @else if (data.counts['candidates']) {
            <p class="field-help">{{ t("Only a project owner or admin can record candidates as findings.") }}</p>
          }
          @if (recordMessage()) { <p role="alert" class="alert alert-warning">{{ t(recordMessage()) }}</p> }
          @if (recorded(); as done) {
            <p role="status" class="alert alert-success">
              {{ t("Recorded findings:") }} <strong>{{ done.recorded }}</strong> {{ t("of") }} {{ done.candidates }} {{ t("candidates") }}.
              @if (done.skipped_out_of_scope) { {{ done.skipped_out_of_scope }} {{ t("were outside the project’s page scope and were skipped.") }} }
              @if (done.truncated) { {{ t("The list was cut at the per-request limit; record again to continue.") }} }
              {{ t("Review them in the project’s findings list.") }}
            </p>
          }
        }
      }
      <details class="blb-method">
        <summary>{{ t("How broken link targets are read") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .blb { display: grid; gap: var(--space-3); }
    .blb h2, .blb h3, .blb p { margin: 0; }
    .blb-submit { align-self: end; }
    .blb-side { display: grid; gap: var(--space-1); align-content: start; margin: 0; max-width: 28rem; }
    .blb-counts { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; padding: 0; list-style: none; }
    .blb-record { display: grid; gap: var(--space-2); justify-items: start; }
    .blb-detail { display: grid; gap: var(--space-1); min-width: 14rem; font-size: var(--text-sm); }
    table { width: 100%; }
    th[scope="row"] { min-width: 12rem; max-width: 28rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td span[lang=""] { overflow-wrap: anywhere; }
  `,
})
export class BacklinkBroken {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly snapshots = input<BacklinkSnapshotOption[]>([]);
  /** Owner/admin only (the server enforces it again); a viewer sees the candidates without the record step. */
  readonly canManage = input(false);
  /** C23.1c: the snapshot the page link holds (the parent page owns the address); read once per snapshot list, never tracked.
   *  Only an own-project snapshot resolves; a competitor id falls back like a stale one. */
  readonly linked = input<number | null>(null);
  /** C23.1c: read a linked snapshot that resolved (only on the first list after the link was opened); never records. */
  readonly runLinked = input(false);
  /** C23.1c: the snapshot as the link should hold it, after a choice or when a linked id did not resolve. */
  readonly picked = output<number | null>();
  readonly rules = RULES;
  readonly method = METHOD;
  readonly wholePropertyText = BACKLINK_WHOLE_PROPERTY;
  readonly target = signal<number | null>(null);
  readonly result = signal<BacklinkBrokenResult | null>(null);
  readonly loading = signal(false);
  readonly recording = signal(false);
  readonly message = signal<string>('');
  readonly recordMessage = signal<string>('');
  readonly recorded = signal<RecordedBroken | null>(null);
  /** Competitor snapshots are never offered: the server only reads own-project ones. */
  readonly ownSnapshots = computed(() => this.snapshots().filter((item) => item.scope === 'project'));
  readonly targetId = computed(() => {
    const chosen = this.target(), rows = this.ownSnapshots();
    return (chosen !== null && rows.some((row) => row.job_id === chosen) ? chosen : rows[0]?.job_id) ?? null;
  });
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or snapshot list drops a result and a record outcome that may no longer match the picker.
    effect(() => {
      this.projectId(); this.snapshots();
      untracked(() => { this.reset(); restoreBacklinkPanel(this, this.ownSnapshots()); });
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(backlinkBrokenTurkish, text) : text; }

  pick(value: number) { this.target.set(value); this.picked.emit(backlinkLinkId(this.ownSnapshots(), this.targetId())); }

  private reset() {
    this.request++; this.result.set(null); this.message.set(''); this.recordMessage.set(''); this.recorded.set(null);
    this.loading.set(false); this.recording.set(false);
  }

  async load() {
    const chosen = this.targetId();
    if (chosen === null || this.recording()) return;
    const request = ++this.request, project = this.projectId();
    this.loading.set(true); this.message.set(''); this.recordMessage.set(''); this.recorded.set(null);
    try {
      const response = await this.api.projectBacklinkBroken(this.organizationId(), project, chosen);
      if (request !== this.request) return;
      const body = response.status === 200 ? readBacklinkBroken(response.body, project, chosen) : null;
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

  /** Only a crawl-confirmed candidate can be recorded, and only for the snapshot that was read. */
  recordable(data: BacklinkBrokenResult) { return this.canManage() && data.crawl.state === 'used' && (data.counts['candidates'] ?? 0) > 0; }

  async record() {
    const data = this.result();
    if (!data || !this.recordable(data) || this.recording() || this.loading()) return;
    const request = ++this.request, project = this.projectId(), snapshot = data.target.job_id;
    this.recording.set(true); this.recordMessage.set(''); this.recorded.set(null);
    try {
      const response = await this.api.recordProjectBacklinkBrokenFindings(this.organizationId(), project, snapshot);
      if (request !== this.request) return;
      const done = response.status === 201 ? readRecorded(response.body, project, snapshot) : null;
      if (done) { this.recorded.set(done); return; }
      this.recordMessage.set(response.status === 403 ? MESSAGES.recordForbidden : response.status === 409 ? MESSAGES.recordConflict
        : response.status === 429 ? MESSAGES.recordLimited : response.status === 404 ? MESSAGES.notFound
        : response.status === 400 ? MESSAGES.badRequest : MESSAGES.recordFailed);
    } catch {
      if (request === this.request) this.recordMessage.set(MESSAGES.recordFailed);
    } finally {
      if (request === this.request) this.recording.set(false);
    }
  }

  notChecked(data: BacklinkBrokenResult) { return (data.counts['not_in_crawl'] ?? 0) + (data.counts['no_completed_crawl'] ?? 0); }
  stateLabel(state: string) { return STATE_LABELS[state] ?? STATE_LABELS['crawl_inconclusive']; }
  emptyText(data: BacklinkBrokenResult) {
    if (!data.counts['rows']) return backlinkScopeEmptyText(data.scope) ?? 'The stored sample holds no rows. This does not mean there are no broken links.';
    return 'The provider flagged no retained row as broken. This does not prove that no link target is broken.';
  }
  scopeNotes(data: BacklinkBrokenResult) { return backlinkScopeNotes(data.scope, (text) => this.t(text)); }
  wholeProperty(data: BacklinkBrokenResult) { return backlinkWholeProperty(data.scope); }
  optionLabel(item: BacklinkSnapshotOption) { return `#${item.job_id} · ${item.hostname} · ${this.when(item.created_at)}`; }
  when(value: string | null) {
    const date = new Date(value ?? '');
    return value === null || Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const textOrNull = (value: unknown, max: number) => value === null || typeof value === 'string' && Array.from(value).length <= max;
const statusOrNull = (value: unknown) => value === null || Number.isSafeInteger(value) && (value as number) >= 100 && (value as number) <= 599;

function isRow(value: unknown, crawlUsed: boolean): value is Row {
  if (!isRecord(value)) return false;
  const links = value['sample_links'], codes = value['provider_target_status_codes'], state = value['state'];
  return typeof value['url'] === 'string' && !!value['url'] && Array.from(value['url']).length <= 2048
    && isCount(value['flagged_links']) && isCount(value['referring_hosts']) && typeof value['provider_marked_broken'] === 'boolean'
    && Array.isArray(codes) && codes.length <= 20 && codes.every(statusOrNull) && codes.every((code) => code !== null)
    && Array.isArray(links) && links.length <= 3 && links.every((link) => isRecord(link) && textOrNull(link['url_from'], 2048) && textOrNull(link['last_seen'], 40))
    && typeof state === 'string' && STATES.includes(state)
    && (state === 'no_completed_crawl') === !crawlUsed
    && value['candidate'] === (state === 'candidate_crawl_confirmed')
    && value['suggested_action'] === (state === 'candidate_crawl_confirmed' ? SUGGESTED : null)
    && statusOrNull(value['crawl_status_code']) && textOrNull(value['crawl_final_url'], 2048) && textOrNull(value['crawl_error_category'], 80)
    && typeof value['crawl_redirected_to_live'] === 'boolean'
    && (state === 'candidate_crawl_confirmed' ? (value['crawl_status_code'] as number | null) !== null && (value['crawl_status_code'] as number) >= 400 : true);
}

/**
 * The whole answer is rejected unless it is this project's, this method's and this snapshot's, with counts that match the
 * served rows, a crawl block that agrees with the row states, and only the states the server defines.
 */
export function readBacklinkBroken(body: Record<string, unknown>, projectId: number, target: number): BacklinkBrokenResult | null {
  const served = body['target'], counts = body['counts'], crawl = body['crawl'], rows = body['rows'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || body['absence_meaning'] !== ABSENCE || body['status_meaning'] !== STATUS_MEANING
    || body['suggested_action'] !== SUGGESTED || !isSide(served) || served.job_id !== target || served.scope !== 'project'
    || !isRecord(counts) || !isRecord(crawl) || !Array.isArray(rows) || rows.length > MAX_TARGETS) return null;
  const used = crawl['state'] === 'used';
  if (!used && crawl['state'] !== 'no_completed_crawl') return null;
  const crawlOk = used ? isId(crawl['crawl_run_id']) && typeof crawl['completed_at'] === 'string' && Array.from(crawl['completed_at']).length <= 40
      && isCount(crawl['pages_observed']) && isCount(crawl['page_limit'])
    : ['crawl_run_id', 'completed_at', 'pages_observed', 'page_limit'].every((key) => crawl[key] === null);
  if (!crawlOk || !rows.every((row) => isRow(row, used))) return null;
  const typed = rows as Row[];
  if (new Set(typed.map((row) => row.url)).size !== typed.length) return null;
  const keys = ['rows', 'flagged_targets', 'candidates', 'flagged_rows_without_target_url', ...STATES];
  if (!keys.every((key) => isCount(counts[key])) || (counts['rows'] as number) > 20 || counts['flagged_targets'] !== typed.length
    || STATES.some((state) => counts[state] !== typed.filter((row) => row.state === state).length)
    || counts['candidates'] !== counts['candidate_crawl_confirmed']) return null;
  return body as unknown as BacklinkBrokenResult;
}

/** The record answer must be this project's and snapshot's, with counts that agree with the ids it lists. */
export function readRecorded(body: Record<string, unknown>, projectId: number, target: number): RecordedBroken | null {
  const ids = body['finding_ids'];
  if (body['project_id'] !== projectId || body['target_job_id'] !== target || !Array.isArray(ids) || !ids.every(isId)
    || new Set(ids).size !== ids.length || !isCount(body['recorded']) || !isCount(body['candidates']) || !isCount(body['skipped_out_of_scope'])
    || typeof body['truncated'] !== 'boolean' || body['recorded'] !== ids.length || (body['recorded'] as number) > (body['candidates'] as number)) return null;
  return { recorded: body['recorded'], candidates: body['candidates'], skipped_out_of_scope: body['skipped_out_of_scope'],
    truncated: body['truncated'], finding_ids: ids as number[] };
}

export const backlinkBrokenTurkish: Readonly<Record<string, string>> = {
  ...BACKLINK_SCOPE_TURKISH,
  'Broken link targets': 'Kırık bağlantı hedefleri',
  'Pages of your site that the link index reports as broken, checked against your latest crawl. The index flag is a provider claim at its crawl date; only your own crawl can confirm an error status.':
    'Bağlantı indeksinin kırık olarak bildirdiği site sayfalarınız, son taramanızla karşılaştırılır. İndeks işareti sağlayıcının tarama tarihindeki iddiasıdır; bir hata durumunu yalnızca kendi taramanız doğrulayabilir.',
  'No own-project snapshot on this page can be read yet. Only succeeded snapshots of your own site whose target is still current are shown.':
    'Bu sayfadaki hiçbir kendi proje anlık görüntüsü henüz okunamıyor. Yalnızca kendi sitenizin başarılı olan ve hedefi hâlâ güncel olan anlık görüntüleri gösterilir.',
  'Snapshot': 'Anlık görüntü', 'Check broken link targets': 'Kırık bağlantı hedeflerini denetle',
  'Reading the stored sample and the latest crawl.': 'Saklanan örneklem ve son tarama okunuyor.', 'Project': 'Proje',
  'Latest completed crawl:': 'Son tamamlanan tarama:', 'Crawl': 'Tarama', 'of': '/', 'from': 'kaynak:', 'pages observed': 'sayfa gözlemlendi',
  'This project has no completed crawl yet. No listed URL could be checked.': 'Bu projenin henüz tamamlanmış bir taraması yok. Listelenen hiçbir adres denetlenemedi.',
  'Broken link targets in this sample': 'Bu örneklemdeki kırık bağlantı hedefleri', 'Listed targets': 'Listelenen hedefler', 'retained rows': 'saklanan satır',
  'Crawl-confirmed candidates': 'Tarama ile doğrulanan adaylar', 'Not checked by the crawl': 'Tarama tarafından denetlenmeyenler',
  'Flagged rows without a target URL': 'Hedef adresi olmayan işaretli satırlar', 'listed targets': 'listelenen hedef',
  'A target the crawl did not fetch is not checked, never live and never fixed. Candidates are suggestions to redirect or restore the page; you decide.':
    'Tarama tarafından alınmayan hedef denetlenmemiştir; asla canlı veya düzeltilmiş sayılmaz. Adaylar, sayfayı yönlendirme veya geri yükleme önerileridir; karar sizindir.',
  'Your page': 'Sayfanız', 'Crawl check': 'Tarama denetimi', 'Provider details': 'Sağlayıcı ayrıntıları',
  'Crawl status:': 'Tarama durumu:', 'Crawl error:': 'Tarama hatası:', 'The crawl followed a redirect to a live page.': 'Tarama, canlı bir sayfaya yönlendirmeyi izledi.',
  'Suggested: redirect or restore this page.': 'Öneri: bu sayfayı yönlendirin veya geri yükleyin.',
  'flagged links from': 'işaretli bağlantı,', 'referring hosts': 'yönlendiren ana makineden', 'Provider marked broken:': 'Sağlayıcı kırık işaretledi:',
  'yes': 'evet', 'no': 'hayır', 'Stored target status:': 'Saklanan hedef durumu:', 'Linked from:': 'Bağlantı kaynağı:', 'unknown': 'bilinmiyor',
  'Date unknown': 'Tarih bilinmiyor',
  'The stored sample holds no rows. This does not mean there are no broken links.': 'Saklanan örneklem satır içermiyor. Bu, kırık bağlantı olmadığı anlamına gelmez.',
  'The provider flagged no retained row as broken. This does not prove that no link target is broken.': 'Sağlayıcı saklanan hiçbir satırı kırık olarak işaretlemedi. Bu, hiçbir bağlantı hedefinin kırık olmadığını kanıtlamaz.',
  'Record candidates as findings': 'Adayları bulgu olarak kaydet',
  'Recording saves each crawl-confirmed target as a finding with its evidence. A person still reviews every finding before any action exists.':
    'Kaydetme, taramayla doğrulanan her hedefi kanıtıyla birlikte bir bulgu olarak saklar. Herhangi bir eylem oluşmadan önce her bulguyu yine bir kişi inceler.',
  'Only a project owner or admin can record candidates as findings.': 'Adayları bulgu olarak yalnızca proje sahibi veya yöneticisi kaydedebilir.',
  'Recorded findings:': 'Kaydedilen bulgular:', 'candidates': 'aday', 'were outside the project’s page scope and were skipped.': 'projenin sayfa kapsamı dışındaydı ve atlandı.',
  'The list was cut at the per-request limit; record again to continue.': 'Liste istek başına sınırda kesildi; devam etmek için yeniden kaydedin.',
  'Review them in the project’s findings list.': 'Bunları projenin bulgular listesinde inceleyin.',
  'How broken link targets are read': 'Kırık bağlantı hedefleri nasıl okunur', 'Method': 'Yöntem',
  [STATE_LABELS['candidate_crawl_confirmed']]: 'İndeks kırık bildirdi; bu projenin taraması bir hata durumu gördü',
  [STATE_LABELS['provider_stale']]: 'Tarama bu adresi canlı buldu; sağlayıcı işareti güncel olmayabilir',
  [STATE_LABELS['crawl_inconclusive']]: 'Bu adres için tarama sonucu kesin değil',
  [STATE_LABELS['not_in_crawl']]: 'Denetlenmedi: son tarama bu adresi almadı',
  [STATE_LABELS['no_completed_crawl']]: 'Denetlenmedi: bu projenin tamamlanmış bir taraması yok',
  [RULES[0]]: 'Örneklem, kendi projenizin tek bir hedefi için saklanan 20 kayıtlık indeks örneklemidir; eksiksiz bir geri bağlantı profili değildir.',
  [RULES[1]]: 'Bir bağlantı hedefi, sağlayıcı onu kırık olarak işaretlediğinde veya 4xx ya da 5xx durumu sakladığında listelenir. İkisi de indeksin tarama tarihindeki iddialardır; güncel bir kontrol değildir.',
  [RULES[2]]: 'Projenin son tamamlanan taraması, listelenen tam adres için okunur. Tarama yalnızca birkaç sayfayla sınırlıdır; bu yüzden listelenen adreslerin çoğu taramada yoktur.',
  [RULES[3]]: 'Bir hedef, yalnızca bu tarama adresin 4xx veya 5xx durumuyla bittiğini gördüğünde yönlendirme-veya-geri-yükleme adayı olur.',
  [RULES[4]]: 'Tarama tarafından alınmayan adres veya tamamlanmış taraması olmayan proje, denetlenmedi olarak listelenir. Asla canlı veya düzeltilmiş sayılmaz.',
  [RULES[5]]: 'Kaydetme, adayları insan incelemesi için bulguya dönüştürür. Sitenizde hiçbir şey değiştirilmez ve hiçbir erişim iletisi gönderilmez.',
  [MESSAGES.notFound]: 'Bu anlık görüntü artık okunamıyor; örneğin hedefi veya erişimi değişmiş olabilir. Başka bir anlık görüntü seçin.',
  [MESSAGES.badRequest]: 'Kendi projenizden bir geri bağlantı anlık görüntüsü seçin.',
  [MESSAGES.forbidden]: 'Bu projenin geri bağlantı anlık görüntülerine artık erişiminiz yok.',
  [MESSAGES.failed]: 'Kırık bağlantı adayları şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
  [MESSAGES.recordForbidden]: 'Bulguları yalnızca proje sahibi veya yöneticisi kaydedebilir.',
  [MESSAGES.recordConflict]: 'Kaydetmek için bu projenin tamamlanmış bir taraması ve kendi projenize ait bir anlık görüntü gerekir.',
  [MESSAGES.recordLimited]: 'Bulgu istekleri geçici olarak sınırlandı. Daha sonra yeniden deneyin.',
  [MESSAGES.recordFailed]: 'Bulgular şu anda kaydedilemiyor. Daha sonra yeniden deneyin.',
};
