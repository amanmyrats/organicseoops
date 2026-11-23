import { Component, DestroyRef, WritableSignal, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { CompareChip } from './compare-chip';
import { isWholeProperty, readSourceScope, SOURCE_SCOPE_TURKISH, scopedEmptyText, sourceScopeNotes } from './source-scope';

/** An eligible snapshot the picker may offer: succeeded and `source_current` (C04.1d), newest first as the history lists it. */
export type BacklinkSnapshotOption = { job_id: number; scope: 'project' | 'competitor'; hostname: string; created_at: string };
/** C23.1c: the snapshot id a panel puts in the page link: its shown snapshot, or `null` for the panel default (the first option). */
export function backlinkLinkId(rows: readonly BacklinkSnapshotOption[], id: number | null): number | null {
  return id !== null && id !== rows[0]?.job_id && rows.some((row) => row.job_id === id) ? id : null;
}
/** C23.1c: what the one-snapshot panels (feed, broken links, anchors) share to restore their linked snapshot. */
type LinkedBacklinkPanel = { linked(): number | null; runLinked(): boolean; target: WritableSignal<number | null>;
  targetId(): number | null; picked: { emit(id: number | null): void }; load(): Promise<void> };
/**
 * Applies a linked snapshot only when `rows` (the panel's own options) holds it; otherwise the panel default stays and the
 * link is corrected. A linked snapshot that resolved is read when `runLinked` is set (the first list after the link opened).
 */
export function restoreBacklinkPanel(panel: LinkedBacklinkPanel, rows: readonly BacklinkSnapshotOption[]) {
  const linked = panel.linked();
  if (linked === null) return;
  if (rows.some((row) => row.job_id === linked)) panel.target.set(linked);
  const shown = backlinkLinkId(rows, panel.targetId());
  if (shown !== linked) panel.picked.emit(shown);
  if (panel.runLinked() && panel.targetId() === linked) void panel.load();
}
type PageAttrs = { url_to: string | null; link_kind: string | null; anchor: string | null; anchor_truncated: boolean | null;
  first_seen: string | null; last_seen: string | null; provider_is_new: boolean | null; provider_is_lost: boolean | null;
  provider_dofollow: boolean | null };
type HostAttrs = { retained_rows: number };
type Row<T> = { key: string; state: string; previous: T | null; current: T | null };
type Section<T> = { counts: Record<string, number>; rows: Row<T>[] };
export type Side = { job_id: number; collected_at: string | null; scope: string; origin: string; hostname: string; retained_rows: number;
  has_more: boolean | null; excluded_records: Record<string, number> | null; provider_reported_total: number | null;
  provider_rows_returned: number | null };
export type BacklinkCompareResult = { project_id: number; method: string; base: Side | null; target: Side;
  referring_pages: Section<PageAttrs>; referring_hosts: Section<HostAttrs>; absence_meaning: string; scope?: unknown };

/**
 * C06.2d2e: backlink wording for the read-time project-scope block (own-project samples in path/exact-URL scope only),
 * shared by the sample compare and the snapshot detail. Rows left out are stored sample rows, never links or pages, and the
 * 20-record sample is cut before the scope filter, so fewer rows can remain.
 */
export const BACKLINK_LEFT_OUT = 'stored sample rows left out (a sample-row count, not a link or page count; the 20-record sample is cut before the scope filter, so fewer rows can remain).';
export const BACKLINK_SCOPE_EMPTY = 'Every stored sample row falls outside the project scope, so none are shown.';
export const BACKLINK_WHOLE_PROPERTY = 'Whole property: the provider-reported totals, returned counts, excluded records and coverage flags are not filtered by the project scope.';
export const BACKLINK_SCOPE_TURKISH: Readonly<Record<string, string>> = {
  ...SOURCE_SCOPE_TURKISH,
  [BACKLINK_LEFT_OUT]: 'kayıtlı örneklem satırı dışarıda bırakıldı (örneklem satırı sayısıdır, bağlantı veya sayfa sayısı değil; 20 kayıtlık örneklem kapsam süzgecinden önce kesildiği için daha az satır kalabilir).',
  [BACKLINK_SCOPE_EMPTY]: 'Kayıtlı örneklem satırlarının tümü proje kapsamının dışında kalıyor; bu yüzden hiçbiri gösterilmiyor.',
  [BACKLINK_WHOLE_PROPERTY]: 'Tüm mülk: sağlayıcının bildirdiği toplamlar, dönen sayılar, dışlanan kayıtlar ve kapsam işaretleri proje kapsamına göre süzülmez.',
};

/** Note lines for the scope block of a backlink response (a malformed block reads as absent; the caller's `t` translates). */
export function backlinkScopeNotes(value: unknown, t: (text: string) => string): string[] {
  return sourceScopeNotes(readSourceScope(value), t, (count) => String(count), BACKLINK_LEFT_OUT);
}
/** True when a narrowing (or invalid) scope applies, so the provider totals and flags need a "whole property" label. */
export function backlinkWholeProperty(value: unknown): boolean {
  return isWholeProperty(readSourceScope(value), 'provider_reported_total');
}
/** Replaces a "no rows" line only when the scope, not the sample, left nothing to list; null keeps the reader's own line. */
export function backlinkScopeEmptyText(value: unknown): string | null {
  const text = scopedEmptyText(readSourceScope(value));
  return text === 'Every stored row falls outside the project scope, so none are shown.' ? BACKLINK_SCOPE_EMPTY : text;
}

const METHOD = 'backlink-sample-compare-v1';
const ABSENCE = 'absence_from_sample_never_proves_unlinked_or_lost';
/** The only states a sample compare serves (never new/lost: absence from a sample proves nothing). */
export const SERVED = ['entered', 'left', 'unchanged', 'no_baseline'] as const;
export const STATE_LABELS: Readonly<Record<string, string>> = {
  entered: 'Entered the stored sample', left: 'Left the stored sample', unchanged: 'In both samples',
  no_baseline: 'No earlier eligible snapshot',
};
/** Mirrors `backlink_compare.RULES` (the served rules are English only). */
export const RULES = [
  'Both snapshots are stored 20-record index samples of the same scope and hostname, ordered by the provider’s last-seen date; neither is a complete backlink profile.',
  'A referring page is keyed by its exact source URL, a referring host by its hostname; another scheme or a trailing slash reads as a different page.',
  '“Entered” or “left” means the page or host entered or left the stored sample, never that a link was gained or lost: more recently seen records can push a row out of the sample.',
  '“In both samples” means present in both; the linked URL, anchor and provider flags are shown beside it.',
  'Provider new/lost flags and reported totals are provider estimates at the index’s crawl dates and never decide a state.',
  'Without an earlier eligible snapshot of the same target every row reads “No earlier eligible snapshot”.',
] as const;
export const MESSAGES = {
  notFound: 'One of these snapshots can no longer be compared, for example because its target or access changed. Choose another snapshot.',
  badRequest: 'Choose two different snapshots of the same backlink target.',
  forbidden: 'You no longer have access to this project’s backlink snapshots.',
  failed: 'The backlink sample comparison is unavailable right now. Try again later.',
} as const;

/**
 * C04.2d: which referring pages and hosts entered or left the stored 20-record index sample between two snapshots of one
 * target (`backlink-sample-compare-v1`). Membership of a sample only: never "new backlinks" or "lost links", provider
 * flags and totals are provider estimates beside the state, and keys/anchors are untrusted text, never links.
 */
@Component({
  selector: 'app-backlink-compare',
  imports: [CompareChip],
  template: `
    <section class="blc" [attr.lang]="language()" aria-labelledby="blc-title">
      <h2 id="blc-title">{{ t("Sample changes between two snapshots") }}</h2>
      <p class="muted">{{ t("Compares which referring pages and hosts each stored index sample holds. A row that entered or left the sample was not necessarily gained or lost.") }}</p>
      @if (!snapshots().length) {
        <p class="field-help">{{ t("No snapshot on this page can be compared yet. Only succeeded snapshots whose target is still current are compared.") }}</p>
      } @else {
        <form class="filter-bar" (submit)="$event.preventDefault(); compare()">
          <div class="field">
            <label for="blc-target">{{ t("Later snapshot") }}</label>
            <select id="blc-target" [disabled]="loading()" (change)="pickTarget(+$any($event.target).value)">
              @for (item of snapshots(); track item.job_id) {
                <option [value]="item.job_id" [selected]="item.job_id === targetId()">{{ optionLabel(item) }}</option>
              }
            </select>
          </div>
          <div class="field">
            <label for="blc-base">{{ t("Earlier snapshot") }}</label>
            <select id="blc-base" [disabled]="loading()" (change)="pickBase(+$any($event.target).value)">
              <option value="0" [selected]="baseId() === 0">{{ t("Previous eligible snapshot (automatic)") }}</option>
              @for (item of baseOptions(); track item.job_id) {
                <option [value]="item.job_id" [selected]="item.job_id === baseId()">{{ optionLabel(item) }}</option>
              }
            </select>
          </div>
          <button type="submit" class="blc-submit" [disabled]="loading() || targetId() === null">{{ t("Compare samples") }}</button>
        </form>
        <p class="field-help">{{ t("Only snapshots of the same scope and hostname are paired. The automatic option also finds an earlier snapshot on an older history page.") }}</p>
        @if (loading()) { <p role="status" class="is-loading">{{ t("Comparing the two stored samples.") }}</p> }
        @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
        @if (result(); as data) {
          <div class="blc-sides">
            @for (side of sides(data); track side.label) {
              <div class="card blc-side">
                <p class="metric-label">{{ t(side.label) }}</p>
                @if (side.summary; as s) {
                  <p><strong>{{ when(s.collected_at) }}</strong> <span class="muted">· {{ t("Snapshot") }} #{{ s.job_id }}</span></p>
                  <p class="muted"><span lang="">{{ s.hostname }}</span> · {{ t(s.scope === 'project' ? 'Project' : 'Competitor') }}</p>
                  <p>{{ t("Retained rows:") }} {{ s.retained_rows }}</p>
                  <p>{{ t("Provider-reported total (provider estimate):") }} {{ s.provider_reported_total ?? t("unknown") }}</p>
                  <p class="muted">{{ t(s.has_more === true ? "The provider reported more records than the sample holds." : s.has_more === false ? "The provider reported no further records." : "Whether the provider had more records is unknown.") }}</p>
                } @else {
                  <p class="muted">{{ t("No earlier eligible snapshot of this target was found, so no row has a baseline. Snapshots whose target or access changed are skipped.") }}</p>
                }
              </div>
            }
          </div>
          @for (note of scopeNotes(data); track $index) { <p class="field-help">{{ note }}</p> }
          @if (wholeProperty(data)) { <p class="field-help">{{ t(wholePropertyText) }}</p> }
          <p class="field-help">{{ t("Absence from a stored sample never proves that a link was removed or never existed. “Left the stored sample” can mean only that more recently seen records pushed the row out.") }}</p>
          <label class="blc-toggle"><input type="checkbox" [checked]="showUnchanged()" (change)="showUnchanged.set($any($event.target).checked)">
            {{ t("Show rows held in both samples") }}</label>

          <h3>{{ t("Referring hosts") }}</h3>
          <ul class="blc-counts" [attr.aria-label]="t('Referring hosts by change')">
            @for (state of counted(data.referring_hosts); track state) {
              <li><app-compare-chip [state]="state" [label]="t(stateLabel(state)) + ': ' + (data.referring_hosts.counts[state] ?? 0)" /></li>
            }
          </ul>
          @if (visible(data.referring_hosts.rows); as rows) {
            @if (rows.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Referring host changes')">
                <table>
                  <thead><tr><th scope="col">{{ t("Referring host") }}</th><th scope="col">{{ t("Change") }}</th>
                    <th scope="col">{{ t("Rows in the earlier sample") }}</th><th scope="col">{{ t("Rows in the later sample") }}</th></tr></thead>
                  <tbody>
                    @for (row of rows; track row.key) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.key }}</span></th>
                        <td><app-compare-chip [state]="row.state" [label]="t(stateLabel(row.state))" /></td>
                        <td>{{ row.previous?.retained_rows ?? '—' }}</td>
                        <td>{{ row.current?.retained_rows ?? '—' }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p class="empty-state">{{ t(emptyText(data.referring_hosts.rows, data)) }}</p> }
          }

          <h3>{{ t("Referring pages") }}</h3>
          <ul class="blc-counts" [attr.aria-label]="t('Referring pages by change')">
            @for (state of counted(data.referring_pages); track state) {
              <li><app-compare-chip [state]="state" [label]="t(stateLabel(state)) + ': ' + (data.referring_pages.counts[state] ?? 0)" /></li>
            }
          </ul>
          @if (visible(data.referring_pages.rows); as rows) {
            @if (rows.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Referring page changes')">
                <table>
                  <thead><tr><th scope="col">{{ t("Referring page") }}</th><th scope="col">{{ t("Change") }}</th>
                    <th scope="col">{{ t("Link and provider flags") }}</th></tr></thead>
                  <tbody>
                    @for (row of rows; track row.key) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.key }}</span></th>
                        <td><app-compare-chip [state]="row.state" [label]="t(stateLabel(row.state))" /></td>
                        <td class="blc-detail">
                          @if (row.current ?? row.previous; as a) {
                            <span class="muted">{{ t(row.current ? "From the later sample" : "From the earlier sample") }}</span>
                            <span>{{ t("Links to") }} <span lang="">{{ a.url_to ?? t("unknown") }}</span> · <span lang="en">{{ a.link_kind ?? '—' }}</span></span>
                            <span>{{ t("Anchor:") }} @if (a.anchor === null) { {{ t("unknown") }} } @else if (a.anchor === '') { {{ t("(empty anchor)") }} } @else { <span lang="">{{ a.anchor }}</span> }
                              @if (a.anchor_truncated) { {{ t("(truncated)") }} }</span>
                            <span>{{ t("Provider flags (provider estimates) — new:") }} {{ flag(a.provider_is_new) }}; {{ t("lost:") }} {{ flag(a.provider_is_lost) }};
                              {{ t("dofollow:") }} {{ flag(a.provider_dofollow) }}</span>
                            <span class="muted">{{ t("Provider last seen:") }} {{ a.last_seen ? when(a.last_seen) : t("unknown") }}</span>
                          }
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p class="empty-state">{{ t(emptyText(data.referring_pages.rows, data)) }}</p> }
          }
        }
      }
      <details class="blc-method">
        <summary>{{ t("How samples are compared") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .blc { display: grid; gap: var(--space-3); }
    .blc h2, .blc h3, .blc p { margin: 0; }
    .blc-submit { align-self: end; }
    .blc-sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: var(--space-3); }
    .blc-side { display: grid; gap: var(--space-1); align-content: start; margin: 0; }
    .blc-counts { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .blc-toggle { display: inline-flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
    .blc-detail { display: grid; gap: var(--space-1); min-width: 14rem; font-size: var(--text-sm); }
    table { width: 100%; }
    th[scope="row"] { min-width: 12rem; max-width: 28rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    .blc-detail span[lang=""] { overflow-wrap: anywhere; }
  `,
})
export class BacklinkCompare {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly snapshots = input<BacklinkSnapshotOption[]>([]);
  /** C23.1c: the pair the page link holds (the parent page owns the address); read once per snapshot list, never tracked. */
  readonly linkedTarget = input<number | null>(null);
  readonly linkedBase = input<number | null>(null);
  /** C23.1c: compare a linked pair that resolved (only on the first list after the link was opened). */
  readonly runLinked = input(false);
  /** C23.1c: the pair as the link should hold it, after a choice or when a linked id did not resolve. */
  readonly picked = output<{ target: number | null; base: number | null }>();
  readonly rules = RULES;
  readonly method = METHOD;
  readonly target = signal<number | null>(null);
  /** 0 = let the server pick the previous eligible snapshot of the same target. */
  readonly base = signal(0);
  readonly result = signal<BacklinkCompareResult | null>(null);
  readonly loading = signal(false);
  readonly message = signal<string>('');
  readonly showUnchanged = signal(false);
  readonly targetId = computed(() => {
    const chosen = this.target(), rows = this.snapshots();
    return (chosen !== null && rows.some((row) => row.job_id === chosen) ? chosen : rows[0]?.job_id) ?? null;
  });
  /** Only snapshots of the same scope + hostname pair (the server answers 400 otherwise). */
  readonly baseOptions = computed(() => {
    const target = this.snapshots().find((row) => row.job_id === this.targetId());
    return target ? this.snapshots().filter((row) => row.job_id !== target.job_id && row.scope === target.scope && row.hostname === target.hostname) : [];
  });
  readonly baseId = computed(() => this.baseOptions().some((row) => row.job_id === this.base()) ? this.base() : 0);
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or snapshot list drops a result that may no longer match the picker.
    effect(() => {
      this.projectId(); this.snapshots();
      untracked(() => { this.request++; this.result.set(null); this.message.set(''); this.loading.set(false); this.restore(); });
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(backlinkCompareTurkish, text) : text; }

  /** A linked id is applied only when this list holds it (a base only when it pairs with the target); otherwise the default stays. */
  private restore() {
    const target = this.linkedTarget(), base = this.linkedBase();
    if (target === null && base === null) return;
    if (target !== null && this.snapshots().some((row) => row.job_id === target)) this.target.set(target);
    if (base !== null && this.baseOptions().some((row) => row.job_id === base)) this.base.set(base);
    const view = this.view();
    if (view.target !== target || view.base !== base) this.picked.emit(view);
    if (this.runLinked() && (target === null || this.targetId() === target) && (base === null || this.baseId() === base)) void this.compare();
  }

  private view() { return { target: backlinkLinkId(this.snapshots(), this.targetId()), base: this.baseId() || null }; }

  pickTarget(value: number) { this.target.set(value); this.picked.emit(this.view()); }

  pickBase(value: number) { this.base.set(value); this.picked.emit(this.view()); }

  async compare() {
    const chosen = this.targetId(), other = this.baseId();
    if (chosen === null) return;
    // Snapshot ids grow with time: the lower id is always sent as base, so entered/left keep their time meaning.
    // `baseOptions` never holds the target itself, so a chosen base always differs from it.
    const [target, base] = other > chosen ? [other, chosen] : [chosen, other || undefined];
    const request = ++this.request, project = this.projectId();
    this.loading.set(true); this.message.set('');
    try {
      const response = await this.api.projectBacklinkCompare(this.organizationId(), project, target, base);
      if (request !== this.request) return;
      const body = response.status === 200 ? readBacklinkCompare(response.body, project, target, base) : null;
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

  sides(data: BacklinkCompareResult) { return [{ label: 'Earlier sample', summary: data.base }, { label: 'Later sample', summary: data.target }]; }
  counted(section: Section<unknown>) { return SERVED.filter((state) => state !== 'no_baseline' || section.counts[state]); }
  stateLabel(state: string) { return STATE_LABELS[state] ?? 'Not comparable'; }
  visible<T>(rows: Row<T>[]) { return rows.filter((row) => this.showUnchanged() || row.state !== 'unchanged'); }
  /** A sample the project scope emptied never reads "Neither sample holds a row" (that is only for samples that were empty). */
  emptyText(rows: Row<unknown>[], data: BacklinkCompareResult) {
    if (rows.length) return 'Every row of either sample is held in both.';
    return backlinkScopeEmptyText(data.scope) ?? 'Neither sample holds a row.';
  }
  readonly wholePropertyText = BACKLINK_WHOLE_PROPERTY;
  scopeNotes(data: BacklinkCompareResult) { return backlinkScopeNotes(data.scope, (text) => this.t(text)); }
  wholeProperty(data: BacklinkCompareResult) { return backlinkWholeProperty(data.scope); }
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
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const textOrNull = (value: unknown) => value === null || typeof value === 'string';
const flagOrNull = (value: unknown) => value === null || typeof value === 'boolean';

export function isSide(value: unknown): value is Side {
  return isRecord(value) && isId(value['job_id']) && textOrNull(value['collected_at'])
    && (value['scope'] === 'project' || value['scope'] === 'competitor') && typeof value['origin'] === 'string'
    && typeof value['hostname'] === 'string' && isCount(value['retained_rows']) && (value['retained_rows'] as number) <= 20
    && flagOrNull(value['has_more']) && (value['excluded_records'] === null || isRecord(value['excluded_records'])
      && Object.values(value['excluded_records']).every(isCount))
    && (value['provider_reported_total'] === null || isCount(value['provider_reported_total']))
    && (value['provider_rows_returned'] === null || isCount(value['provider_rows_returned']));
}

const isPage = (value: unknown) => isRecord(value) && ['url_to', 'link_kind', 'anchor', 'first_seen', 'last_seen'].every((key) => textOrNull(value[key]))
  && ['anchor_truncated', 'provider_is_new', 'provider_is_lost', 'provider_dofollow'].every((key) => flagOrNull(value[key]));
const isHost = (value: unknown) => isRecord(value) && isId(value['retained_rows']) && (value['retained_rows'] as number) <= 20;

/** Each state fixes which sides hold the row; `no_baseline` occurs exactly when no base snapshot was found. */
function isSection(value: unknown, attrs: (value: unknown) => boolean, hasBase: boolean) {
  if (!isRecord(value) || !isRecord(value['counts']) || !Object.values(value['counts']).every(isCount) || !Array.isArray(value['rows'])) return false;
  return value['rows'].every((row) => {
    if (!isRecord(row) || typeof row['key'] !== 'string') return false;
    const before = row['previous'] === null ? null : attrs(row['previous']) ? true : undefined;
    const after = row['current'] === null ? null : attrs(row['current']) ? true : undefined;
    switch (row['state']) {
      case 'entered': return hasBase && before === null && after === true;
      case 'left': return hasBase && before === true && after === null;
      case 'unchanged': return hasBase && before === true && after === true;
      case 'no_baseline': return !hasBase && before === null && after === true;
      default: return false;
    }
  });
}

/**
 * The whole answer is rejected unless it is this project's, this method's and this snapshot pair's (with `base` omitted,
 * any earlier snapshot of the same target or none), with only sample states (never new/lost) and well-formed rows.
 */
export function readBacklinkCompare(body: Record<string, unknown>, projectId: number, target: number, base: number | undefined): BacklinkCompareResult | null {
  const served = body['target'], earlier = body['base'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || body['absence_meaning'] !== ABSENCE
    || !isSide(served) || served.job_id !== target) return null;
  const hasBase = earlier !== null;
  if (hasBase && (!isSide(earlier) || (base !== undefined ? earlier.job_id !== base : earlier.job_id >= target)
    || earlier.scope !== served.scope || earlier.hostname !== served.hostname)) return null;
  if (!hasBase && base !== undefined) return null;
  return isSection(body['referring_pages'], isPage, hasBase) && isSection(body['referring_hosts'], isHost, hasBase)
    ? body as unknown as BacklinkCompareResult : null;
}

export const backlinkCompareTurkish: Readonly<Record<string, string>> = {
  ...BACKLINK_SCOPE_TURKISH,
  'Sample changes between two snapshots': 'İki anlık görüntü arasındaki örneklem değişimleri',
  'Compares which referring pages and hosts each stored index sample holds. A row that entered or left the sample was not necessarily gained or lost.':
    'Saklanan her indeks örnekleminin hangi yönlendiren sayfaları ve ana makineleri içerdiğini karşılaştırır. Örnekleme giren veya örneklemden çıkan bir satır mutlaka kazanılmış veya kaybedilmiş değildir.',
  'No snapshot on this page can be compared yet. Only succeeded snapshots whose target is still current are compared.':
    'Bu sayfadaki hiçbir anlık görüntü henüz karşılaştırılamıyor. Yalnızca başarılı olan ve hedefi hâlâ güncel olan anlık görüntüler karşılaştırılır.',
  'Later snapshot': 'Sonraki anlık görüntü', 'Earlier snapshot': 'Önceki anlık görüntü',
  'Previous eligible snapshot (automatic)': 'Önceki uygun anlık görüntü (otomatik)', 'Compare samples': 'Örneklemleri karşılaştır',
  'Only snapshots of the same scope and hostname are paired. The automatic option also finds an earlier snapshot on an older history page.':
    'Yalnızca aynı kapsam ve ana makine adına ait anlık görüntüler eşleştirilir. Otomatik seçenek daha eski bir geçmiş sayfasındaki önceki anlık görüntüyü de bulur.',
  'Comparing the two stored samples.': 'Saklanan iki örneklem karşılaştırılıyor.',
  'Earlier sample': 'Önceki örneklem', 'Later sample': 'Sonraki örneklem', 'Snapshot': 'Anlık görüntü',
  'Project': 'Proje', 'Competitor': 'Rakip', 'Retained rows:': 'Saklanan satırlar:',
  'Provider-reported total (provider estimate):': 'Sağlayıcının bildirdiği toplam (sağlayıcı tahmini):',
  'The provider reported more records than the sample holds.': 'Sağlayıcı, örneklemin içerdiğinden daha fazla kayıt bildirdi.',
  'The provider reported no further records.': 'Sağlayıcı başka kayıt bildirmedi.',
  'Whether the provider had more records is unknown.': 'Sağlayıcının daha fazla kaydı olup olmadığı bilinmiyor.',
  'No earlier eligible snapshot of this target was found, so no row has a baseline. Snapshots whose target or access changed are skipped.':
    'Bu hedefin daha önceki uygun bir anlık görüntüsü bulunamadı, bu yüzden hiçbir satırın karşılaştırma tabanı yok. Hedefi veya erişimi değişen anlık görüntüler atlanır.',
  'Absence from a stored sample never proves that a link was removed or never existed. “Left the stored sample” can mean only that more recently seen records pushed the row out.':
    'Saklanan bir örneklemde bulunmamak, bir bağlantının kaldırıldığını veya hiç var olmadığını asla kanıtlamaz. “Saklanan örneklemden çıktı” yalnızca daha yakın zamanda görülen kayıtların satırı dışarı ittiği anlamına gelebilir.',
  'Show rows held in both samples': 'İki örneklemde de bulunan satırları göster',
  'Referring hosts': 'Yönlendiren ana makineler', 'Referring hosts by change': 'Değişime göre yönlendiren ana makineler',
  'Referring host changes': 'Yönlendiren ana makine değişimleri', 'Referring host': 'Yönlendiren ana makine', 'Change': 'Değişim',
  'Rows in the earlier sample': 'Önceki örneklemdeki satırlar', 'Rows in the later sample': 'Sonraki örneklemdeki satırlar',
  'Referring pages': 'Yönlendiren sayfalar', 'Referring pages by change': 'Değişime göre yönlendiren sayfalar',
  'Referring page changes': 'Yönlendiren sayfa değişimleri', 'Referring page': 'Yönlendiren sayfa',
  'Link and provider flags': 'Bağlantı ve sağlayıcı işaretleri', 'From the later sample': 'Sonraki örneklemden',
  'From the earlier sample': 'Önceki örneklemden', 'Links to': 'Bağlantı hedefi', 'Anchor:': 'Bağlantı metni:',
  '(empty anchor)': '(boş bağlantı metni)', '(truncated)': '(kısaltılmış)',
  'Provider flags (provider estimates) — new:': 'Sağlayıcı işaretleri (sağlayıcı tahminleri) — yeni:', 'lost:': 'kayıp:',
  'dofollow:': 'dofollow:', 'Provider last seen:': 'Sağlayıcının son görme zamanı:',
  'unknown': 'bilinmiyor', 'yes': 'evet', 'no': 'hayır', 'Date unknown': 'Tarih bilinmiyor',
  'Every row of either sample is held in both.': 'Örneklemlerden birindeki her satır iki örneklemde de bulunuyor.',
  'Neither sample holds a row.': 'İki örneklem de satır içermiyor.',
  'How samples are compared': 'Örneklemler nasıl karşılaştırılır', 'Method': 'Yöntem',
  'Entered the stored sample': 'Saklanan örnekleme girdi', 'Left the stored sample': 'Saklanan örneklemden çıktı',
  'In both samples': 'İki örneklemde de', 'No earlier eligible snapshot': 'Önceki uygun anlık görüntü yok', 'Not comparable': 'Karşılaştırılamaz',
  [RULES[0]]: 'İki anlık görüntü de aynı kapsam ve ana makine adına ait, sağlayıcının son görme tarihine göre sıralanmış, saklanan 20 kayıtlık indeks örneklemleridir; hiçbiri eksiksiz bir geri bağlantı profili değildir.',
  [RULES[1]]: 'Yönlendiren sayfa tam kaynak URL’siyle, yönlendiren ana makine ana makine adıyla eşleştirilir; farklı bir şema veya sondaki eğik çizgi farklı bir sayfa olarak okunur.',
  [RULES[2]]: '“Girdi” veya “çıktı”, sayfanın ya da ana makinenin saklanan örnekleme girdiği veya örneklemden çıktığı anlamına gelir; asla bir bağlantının kazanıldığı veya kaybedildiği anlamına gelmez: daha yakın zamanda görülen kayıtlar bir satırı örneklemden dışarı itebilir.',
  [RULES[3]]: '“İki örneklemde de” her ikisinde de bulunduğu anlamına gelir; bağlantı verilen URL, bağlantı metni ve sağlayıcı işaretleri yanında gösterilir.',
  [RULES[4]]: 'Sağlayıcının yeni/kayıp işaretleri ve bildirdiği toplamlar, indeksin tarama tarihlerindeki sağlayıcı tahminleridir ve hiçbir zaman durumu belirlemez.',
  [RULES[5]]: 'Aynı hedefin daha önceki uygun bir anlık görüntüsü yoksa her satır “Önceki uygun anlık görüntü yok” olarak okunur.',
  [MESSAGES.notFound]: 'Bu anlık görüntülerden biri artık karşılaştırılamıyor; örneğin hedefi veya erişimi değişmiş olabilir. Başka bir anlık görüntü seçin.',
  [MESSAGES.badRequest]: 'Aynı geri bağlantı hedefine ait iki farklı anlık görüntü seçin.',
  [MESSAGES.forbidden]: 'Bu projenin geri bağlantı anlık görüntülerine artık erişiminiz yok.',
  [MESSAGES.failed]: 'Geri bağlantı örneklem karşılaştırması şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
};
