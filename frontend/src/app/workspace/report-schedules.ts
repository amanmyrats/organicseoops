import { Component, computed, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { REPORT_KINDS, ReportTemplate } from './report-document-create';
import { ReportDocumentSummary } from './report-document-view';
import { readReportEmailDelivery, readReportEmailPreview, ReportEmailDelivery, ReportEmailPreview } from './report-email-deliveries';

const SCHEDULE_METHOD = 'report-schedule-v1';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const LANGUAGES = ['en', 'tr'] as const;
const CADENCES = ['weekly', 'monthly'] as const;
const PENDING_STATES = ['pending', 'approved', 'dismissed', 'dropped'] as const;
const LIST_LIMIT = 50;

type Language = (typeof LANGUAGES)[number];
type Who = 'you' | 'another_member';
export type ReportSchedule = {
  id: number; template: string; widget_kinds: string[]; title: string; language: Language; cadence: string;
  recipient_count: number; recipients: string[] | null; enabled: boolean; next_run_at: string | null; last_run_at: string | null;
  skipped_occurrences: number; last_error_category: string; created_by: Who; created_at: string;
};
export type ReportScheduleRun = {
  id: number; schedule_id: number; scheduled_for: string; state: 'created' | 'skipped'; error_category: string; document_id: number | null;
  sources: { kind: string; as_of: string | null; source: Record<string, unknown> | null }[]; created_at: string;
};
export type ReportPendingDelivery = {
  id: number; schedule_id: number; run_id: number; document_id: number; language: Language; recipient: string | null;
  state: (typeof PENDING_STATES)[number]; error_category: string; delivery_id: number | null; decided_by: Who | null;
  decided_at: string | null; created_at: string; can_approve: boolean;
};
type Limits = { max_enabled: number; max_recipients: number; cadences: string[] };
type Status = { kind: 'success' | 'error'; text: string; extra?: string } | null;
/** One preview, bound to the pending row it was asked for; approving sends its digest for that row, nothing else. */
type Shown = { pendingId: number; documentId: number; recipient: string; language: Language; preview: ReportEmailPreview };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
const isOptionalTime = (value: unknown) => value === null || isTime(value);
const isLanguage = (value: unknown): value is Language => (LANGUAGES as readonly unknown[]).includes(value);
const isWho = (value: unknown): value is Who => value === 'you' || value === 'another_member';

/** Strict reading of one schedule; `manager` = the answer's `can_manage` (only then are the addresses present). */
export function readReportSchedule(value: unknown, manager: boolean): ReportSchedule | null {
  if (!isRecord(value)) return null;
  const kinds = value['widget_kinds'], recipients = value['recipients'], count = value['recipient_count'];
  if (!isId(value['id']) || typeof value['template'] !== 'string' || !value['template'] || !Array.isArray(kinds) || !kinds.length
      || kinds.length > 12 || kinds.some((kind) => typeof kind !== 'string') || typeof value['title'] !== 'string' || !value['title']
      || !isLanguage(value['language']) || !(CADENCES as readonly unknown[]).includes(value['cadence'])
      || !Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > 10 || typeof value['enabled'] !== 'boolean'
      || !isOptionalTime(value['next_run_at']) || !isOptionalTime(value['last_run_at'])
      || !Number.isSafeInteger(value['skipped_occurrences']) || (value['skipped_occurrences'] as number) < 0
      || typeof value['last_error_category'] !== 'string' || !isWho(value['created_by']) || !isTime(value['created_at'])) return null;
  // An enabled schedule always has its next run; addresses only for owners/admins, and then exactly as many as counted.
  if (value['enabled'] && value['next_run_at'] === null) return null;
  if (manager ? !Array.isArray(recipients) || recipients.length !== count || recipients.some((item) => typeof item !== 'string')
    : recipients !== null) return null;
  return value as unknown as ReportSchedule;
}

/** Strict reading of one occurrence: a created one names its document, a skipped one has none. */
export function readReportScheduleRun(value: unknown): ReportScheduleRun | null {
  if (!isRecord(value)) return null;
  const sources = value['sources'];
  if (!isId(value['id']) || !isId(value['schedule_id']) || !isTime(value['scheduled_for']) || typeof value['error_category'] !== 'string'
      || !isTime(value['created_at']) || !Array.isArray(sources) || sources.length > 12) return null;
  if (value['state'] === 'created') { if (!isId(value['document_id']) || value['error_category'] !== '') return null; }
  else if (value['state'] !== 'skipped' || value['document_id'] !== null || sources.length) return null;
  if (sources.some((item) => !isRecord(item) || typeof item['kind'] !== 'string' || (item['as_of'] !== null && typeof item['as_of'] !== 'string')
      || (item['source'] !== null && !isRecord(item['source'])))) return null;
  return value as unknown as ReportScheduleRun;
}

/** Strict reading of one pending delivery; `manager` as above. Only an undecided row can be approved, only an approved one has a delivery. */
export function readReportPendingDelivery(value: unknown, manager: boolean): ReportPendingDelivery | null {
  if (!isRecord(value)) return null;
  const recipient = value['recipient'], state = value['state'];
  if (!isId(value['id']) || !isId(value['schedule_id']) || !isId(value['run_id']) || !isId(value['document_id'])
      || !isLanguage(value['language']) || !(PENDING_STATES as readonly unknown[]).includes(state)
      || typeof value['error_category'] !== 'string' || (value['delivery_id'] !== null && !isId(value['delivery_id']))
      || (value['decided_by'] !== null && !isWho(value['decided_by'])) || !isOptionalTime(value['decided_at'])
      || !isTime(value['created_at']) || typeof value['can_approve'] !== 'boolean') return null;
  if (manager ? typeof recipient !== 'string' || !recipient : recipient !== null) return null;
  if ((value['can_approve'] && (!manager || state !== 'pending')) || ((state === 'approved') !== (value['delivery_id'] !== null))) return null;
  return value as unknown as ReportPendingDelivery;
}

function readLimits(value: unknown): Limits | null {
  if (!isRecord(value) || !isId(value['max_enabled']) || !isId(value['max_recipients']) || !Array.isArray(value['cadences'])
      || !value['cadences'].length || value['cadences'].some((item) => !(CADENCES as readonly unknown[]).includes(item))) return null;
  return value as unknown as Limits;
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  site_health: 'Site health', search_console_summary: 'Search Console summary', rank_overview: 'Rank overview',
  ai_visibility: 'AI visibility', backlink_sample: 'Backlink sample',
};
const TEMPLATE_LABELS: Readonly<Record<string, string>> = { site_health_overview: 'Site health overview', custom: 'Custom report' };
const CADENCE_LABELS: Readonly<Record<string, string>> = { weekly: 'Every week', monthly: 'Every month (days 29 to 31 run on the 28th)' };
/** Why a schedule is stopped, or what its last occurrence did. */
const SCHEDULE_ERRORS: Readonly<Record<string, string>> = {
  paused: 'paused by an owner or admin',
  creator_authority_lost: 'stopped: its creator can no longer send reports; create a new schedule',
  billing_unavailable: 'stopped: the organization\'s plan no longer allows it',
  organization_closed: 'stopped: the organization was closed',
  source_missing: 'last occurrence skipped: a widget had no stored source',
  document_unavailable: 'last occurrence skipped: the document could not be made',
};
const RUN_ERRORS: Readonly<Record<string, string>> = {
  source_missing: 'a widget had no stored source', document_unavailable: 'the document could not be made',
};
const PENDING_LABELS: Readonly<Record<string, string>> = {
  pending: 'Waiting for approval', approved: 'Approved; see the email log', dismissed: 'Dismissed, not sent', dropped: 'Not sendable any more',
};
const PENDING_ERRORS: Readonly<Record<string, string>> = {
  superseded: 'a newer occurrence replaced it', address_suppressed: 'this address cannot receive email',
  organization_closed: 'the organization was closed',
};
/** Kernel 409 texts are platform-written; the ones the page can explain are mapped, any other 409 gets the generic text. */
const CONFLICTS: Readonly<Record<string, string>> = {
  'This project already has 5 active report schedules.': 'This project already has 5 active report schedules. Pause one first.',
  'One of these addresses cannot receive email.': 'One of these addresses cannot receive email (it bounced or complained before).',
  'The person who created this schedule can no longer send reports; create a new schedule.': 'The person who created this schedule can no longer send reports, so it cannot be resumed. Create a new schedule.',
  'This scheduled delivery was already decided.': 'This delivery is no longer waiting (approved, dismissed or replaced by a newer occurrence). The list was reloaded.',
  'The message changed since the preview; preview it again.': 'The message changed since the preview (for example an AI summary was approved or withdrawn). Preview it again.',
  'Report email delivery is not enabled on this platform.': 'Report email is off on this platform until it is configured.',
  'This address cannot receive email.': 'This address cannot receive email (it bounced or complained before).',
  'This project reached the daily limit of report emails.': 'This project reached its limit of 50 report emails in 24 hours.',
};

/**
 * C10.4f: report schedules and their pending deliveries. Any member reads the schedules, each occurrence with the source every
 * widget resolved to, and the deliveries waiting for a person (addresses only for owners and admins). An owner or admin creates,
 * pauses and resumes a schedule; for each waiting delivery they preview the exact message and approve that message (its sha256)
 * or dismiss it. A schedule never sends anything by itself.
 */
@Component({
  selector: 'app-report-schedules',
  template: `
    <section [attr.lang]="uiLanguage()" class="rsc" aria-labelledby="rsc-heading">
      <h2 id="rsc-heading">{{ t("Report schedules") }}</h2>
      @if (loading() && !loaded()) { <p role="status" class="is-loading">{{ t("Loading report schedules.") }}</p> }
      @if (loadError()) {
        <p role="alert" class="alert alert-warning">{{ t("Report schedules are unavailable right now. Try again later.") }}</p>
        <button type="button" class="secondary-button" [disabled]="loading()" (click)="reload()">{{ t("Refresh schedules") }}</button>
      }
      @if (loaded()) {
        <p class="rsc-note">{{ t("A schedule makes one frozen report document per occurrence from each widget's newest stored source. It never emails anyone by itself: an owner or admin previews and approves each recipient's message.") }}</p>
        <ul class="rsc-rules" lang="en">@for (rule of rules(); track $index) { <li>{{ rule }}</li> }</ul>
        @if (!platformEnabled()) {
          <p class="alert alert-info">{{ t("Report email is off on this platform until it is configured. Schedules can be created, but they make no documents and nothing can be approved until then.") }}</p>
        }
        @if (!canManage()) {
          <p class="rsc-note">{{ t("Schedules are created, paused and resumed, and their deliveries approved or dismissed, by owners and admins of this organization. Addresses are shown only to them.") }}</p>
        } @else if (!templates().length) {
          <div class="empty-state"><strong>{{ t("No report template is available") }}</strong>
            <p>{{ t("Reload the page to load the report templates.") }}</p></div>
        } @else {
          <form class="rsc-form" (submit)="$event.preventDefault(); create()" novalidate aria-labelledby="rsc-form-heading">
            <h3 id="rsc-form-heading">{{ t("New schedule") }}</h3>
            <div class="rsc-field">
              <label for="rsc-template">{{ t("Template") }}</label>
              <select id="rsc-template" [disabled]="busy()" (change)="setTemplate($any($event.target).value)">
                @for (item of templates(); track item.key) {
                  <option [value]="item.key" [selected]="template()?.key === item.key">{{ templateLabel(item.key) }}</option>
                }
              </select>
            </div>
            @if (fixedKinds(); as fixed) {
              <p class="rsc-meta">{{ t("Widgets") }}: @for (kind of fixed; track $index) { {{ kindLabel(kind) }}@if (!$last) {, } }</p>
            } @else {
              <fieldset class="rsc-kinds">
                <legend>{{ t("Widgets (in this order)") }}</legend>
                @for (kind of allKinds; track kind) {
                  <label><input type="checkbox" [checked]="kinds().includes(kind)" [disabled]="busy()" (change)="toggleKind(kind, $any($event.target).checked)"> {{ kindLabel(kind) }}</label>
                }
              </fieldset>
            }
            <div class="rsc-field">
              <label for="rsc-title">{{ t("Title") }}</label>
              <input id="rsc-title" type="text" maxlength="120" autocomplete="off" lang="" [value]="title()" [disabled]="busy()" (input)="setValue(title, $any($event.target).value)">
            </div>
            <div class="rsc-field">
              <label for="rsc-recipients">{{ t("Recipients (one email per line)") }}</label>
              <textarea id="rsc-recipients" rows="3" lang="" [value]="recipients()" [disabled]="busy()" aria-describedby="rsc-recipients-help"
                (input)="setValue(recipients, $any($event.target).value)"></textarea>
              <p id="rsc-recipients-help" class="field-help">{{ t("Up to") }} {{ limits().max_recipients }} {{ t("addresses. Each one gets its own message, which a person approves before it is sent.") }}</p>
            </div>
            <div class="rsc-row">
              <div class="rsc-field">
                <label for="rsc-language">{{ t("Message language") }}</label>
                <select id="rsc-language" [disabled]="busy()" (change)="setLanguage($any($event.target).value)">
                  <option value="en" [selected]="messageLanguage() === 'en'" lang="en">English</option>
                  <option value="tr" [selected]="messageLanguage() === 'tr'" lang="tr">Türkçe</option>
                </select>
              </div>
              <div class="rsc-field">
                <label for="rsc-cadence">{{ t("Cadence") }}</label>
                <select id="rsc-cadence" [disabled]="busy()" (change)="setCadence($any($event.target).value)">
                  @for (item of limits().cadences; track item) { <option [value]="item" [selected]="cadence() === item">{{ t(cadenceLabel(item)) }}</option> }
                </select>
              </div>
            </div>
            <p class="rsc-disclosure" lang="en">{{ disclosure() }}</p>
            <label class="rsc-check"><input type="checkbox" [checked]="acknowledged()" [disabled]="busy()" (change)="setValue(acknowledged, $any($event.target).checked)">
              {{ t("I understand these reports leave the organization once a person approves each message. The content of a schedule cannot be changed later; create a new one instead.") }}</label>
            <button type="submit" class="primary-button" [disabled]="busy() || loading()">{{ t(busy() ? 'Working…' : 'Create schedule') }}</button>
          </form>
        }
        @if (status(); as message) {
          @if (!shown()) {
            <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
              [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}@if (message.extra) { {{ t(message.extra) }} }</p>
          }
        }

        <div class="rsc-head">
          <h3>{{ t("Schedules") }}</h3>
          <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Refresh schedules") }}</button>
        </div>
        @if (!schedules().length) {
          <div class="empty-state"><strong>{{ t("No report schedules yet") }}</strong>
            <p>{{ t("A schedule makes documents on a weekly or monthly cadence. Nothing is scheduled automatically.") }}</p></div>
        } @else {
          <ul class="rsc-list">
            @for (row of schedules(); track row.id) {
              <li>
                <div class="rsc-text">
                  <strong lang="">{{ row.title }}</strong>
                  <span class="rsc-meta">{{ templateLabel(row.template) }} · @for (kind of row.widget_kinds; track $index) { {{ kindLabel(kind) }}@if (!$last) {, } } ·
                    {{ t(cadenceLabel(row.cadence)) }} · {{ row.language === 'tr' ? 'Türkçe' : 'English' }} · {{ t(row.created_by === 'you' ? 'created by you' : 'created by another member') }}</span>
                  <span class="rsc-meta">{{ row.recipient_count }} {{ t(row.recipient_count === 1 ? 'recipient' : 'recipients') }}@if (row.recipients) {: <span lang="">{{ row.recipients.join(', ') }}</span>}</span>
                  <span class="rsc-state" [class.is-on]="row.enabled">{{ t(row.enabled ? 'Active' : 'Stopped') }} ·
                    @if (row.next_run_at) { {{ t("next occurrence") }} {{ when(row.next_run_at) }} } @else { {{ t("no next occurrence") }} }
                    @if (row.last_run_at) { · {{ t("last occurrence") }} {{ when(row.last_run_at) }} }</span>
                  @if (row.last_error_category) { <span class="rsc-meta" [attr.lang]="known(scheduleErrors, row.last_error_category) ? null : ''">{{ label(scheduleErrors, row.last_error_category) }}</span> }
                  @if (row.skipped_occurrences) { <span class="rsc-meta">{{ row.skipped_occurrences }} {{ t(row.skipped_occurrences === 1 ? 'missed occurrence was not made up' : 'missed occurrences were not made up') }}</span> }
                </div>
                @if (canManage()) {
                  <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="setEnabled(row, !row.enabled)">{{ t(row.enabled ? 'Pause' : 'Resume') }}</button>
                }
              </li>
            }
          </ul>
          @if (hasMore()) { <p class="rsc-note">{{ t("Only 50 schedules are listed, active ones first.") }}</p> }
        }

        <h3>{{ t("Deliveries waiting for a person") }}</h3>
        @if (!pending().length) {
          <div class="empty-state"><strong>{{ t("Nothing is waiting") }}</strong>
            <p>{{ t("Each occurrence that makes a document adds one delivery per recipient here. None is sent until an owner or admin approves it.") }}</p></div>
        } @else {
          <ul class="rsc-list">
            @for (row of pending(); track row.id) {
              <li [class.is-open]="shown()?.pendingId === row.id">
                <div class="rsc-text">
                  <strong lang="">{{ scheduleTitle(row.schedule_id) }}</strong>
                  <span class="rsc-meta">{{ documentLabel(row.document_id) }} ·
                    @if (row.recipient !== null) { <span lang="">{{ row.recipient }}</span> } @else { {{ t("address visible to owners and admins") }} } ·
                    {{ row.language === 'tr' ? 'Türkçe' : 'English' }} · {{ when(row.created_at) }}</span>
                  <span class="rsc-state" [class.is-on]="row.state === 'pending'">{{ t(pendingLabel(row.state)) }}@if (row.error_category) { — <span [attr.lang]="known(pendingErrors, row.error_category) ? null : ''">{{ label(pendingErrors, row.error_category) }}</span> }
                    @if (row.decided_by) { · {{ t(row.decided_by === 'you' ? 'decided by you' : 'decided by another member') }} }</span>
                </div>
                @if (row.can_approve && canManage()) {
                  <div class="rsc-actions">
                    @if (confirmDismiss() === row.id) {
                      <span class="rsc-meta">{{ t("Dismiss this delivery for good?") }}</span>
                      <button type="button" class="secondary-button" [id]="'rsc-confirm-' + row.id" [disabled]="busy()" (click)="dismiss(row)">{{ t("Confirm dismiss") }}</button>
                      <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancelDismiss(row.id)">{{ t("Cancel") }}</button>
                    } @else {
                      <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="showPreview(row)">{{ t("Preview the message") }}</button>
                      <button type="button" class="secondary-button" [id]="'rsc-dismiss-' + row.id" [disabled]="busy() || loading()" (click)="startDismiss(row.id)">{{ t("Dismiss") }}</button>
                    }
                  </div>
                }
                @if (shown(); as current) {
                  @if (current.pendingId === row.id) {
                    <div class="rsc-preview" role="group" [attr.aria-label]="t('Message preview')">
                      <h3>{{ t("Exactly this message will be sent") }}</h3>
                      <p class="rsc-meta">{{ t("To") }} <span lang="">{{ current.preview.recipient }}</span> · {{ current.preview.body_bytes }} {{ t("bytes") }} ·
                        {{ current.preview.summary_id ? t("includes the approved AI summary") : t("no AI summary") }}</p>
                      @if (runOf(row.run_id); as occurrence) {
                        @if (occurrence.sources.length) {
                          <p class="rsc-meta">{{ t("Sources used") }}: @for (source of occurrence.sources; track $index) { {{ kindLabel(source.kind) }} (<span lang="">{{ sourceText(source.source) }}</span>)@if (!$last) {; } }</p>
                        }
                      }
                      <p class="rsc-subject" [attr.lang]="current.language"><strong>{{ current.preview.subject }}</strong></p>
                      <pre class="rsc-body" role="region" [attr.lang]="current.language" tabindex="0" [attr.aria-label]="t('Message body')">{{ current.preview.body }}</pre>
                      @if (!current.preview.enabled) {
                        <p class="alert alert-info">{{ t("Report email is off on this platform until it is configured, so this message cannot be approved.") }}</p>
                      } @else {
                        <label class="rsc-check"><input type="checkbox" [checked]="sendAcknowledged()" [disabled]="busy()" (change)="sendAcknowledged.set($any($event.target).checked)">
                          {{ t("I approve this exact message for this address. I understand it leaves the organization, the recipient can forward it and a sent email cannot be recalled.") }}</label>
                        <button type="button" class="primary-button" [disabled]="busy() || loading()" (click)="approve()">{{ t("Approve and send") }}</button>
                      }
                      <button type="button" class="secondary-button" [disabled]="busy()" (click)="dropPreview()">{{ t("Close preview") }}</button>
                      @if (status(); as message) {
                        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
                          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}@if (message.extra) { {{ t(message.extra) }} }</p>
                      }
                    </div>
                  }
                }
              </li>
            }
          </ul>
          @if (pendingHasMore()) { <p class="rsc-note">{{ t("Only 50 deliveries are listed, waiting ones first.") }}</p> }
        }

        <h3>{{ t("Recent occurrences") }}</h3>
        @if (!runs().length) {
          <p class="rsc-note">{{ t("No occurrence has run yet. Occurrences are checked every hour while report email is on.") }}</p>
        } @else {
          <ul class="rsc-list">
            @for (run of runs(); track run.id) {
              <li>
                <div class="rsc-text">
                  <strong lang="">{{ scheduleTitle(run.schedule_id) }}</strong>
                  <span class="rsc-meta">{{ when(run.scheduled_for) }} · {{ t(run.state === 'created' ? 'Document created; deliveries wait for approval' : 'No document created') }}@if (run.error_category) { — <span [attr.lang]="known(runErrors, run.error_category) ? null : ''">{{ label(runErrors, run.error_category) }}</span> }@if (run.document_id) { · {{ documentLabel(run.document_id) }} }</span>
                  @if (run.sources.length) {
                    <ul class="rsc-sources" [attr.aria-label]="t('Sources used')">
                      @for (source of run.sources; track $index) {
                        <li>{{ kindLabel(source.kind) }} · {{ source.as_of ? t('as of') + ' ' + day(source.as_of) : t('date not available') }} · <span lang="">{{ sourceText(source.source) }}</span></li>
                      }
                    </ul>
                  }
                </div>
              </li>
            }
          </ul>
          @if (runsHasMore()) { <p class="rsc-note">{{ t("Only the newest 50 occurrences are listed.") }}</p> }
        }
      }
      @if (status(); as message) { @if (!loaded()) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}@if (message.extra) { {{ t(message.extra) }} }</p>
      } }
    </section>
  `,
  styles: `
    .rsc { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .rsc h2, .rsc h3 { margin: 0; }
    .rsc-note, .rsc-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rsc-rules { margin: 0; padding-left: var(--space-4); color: var(--color-text-muted); font-size: var(--text-sm); }
    .rsc-form { display: grid; gap: var(--space-3); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rsc-field { display: grid; gap: var(--space-1); min-width: 0; }
    .rsc-field label, .rsc-kinds legend { font-weight: var(--weight-medium); }
    .rsc-field .field-help { margin: 0; }
    .rsc-row { display: flex; flex-wrap: wrap; gap: var(--space-3); }
    .rsc-kinds { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; padding: var(--space-2) var(--space-3);
      border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rsc-disclosure { margin: 0; padding: var(--space-3); border-left: 4px solid var(--color-warning, var(--color-border));
      background: var(--color-surface-muted, transparent); font-size: var(--text-sm); }
    .rsc-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .rsc-check input { margin-top: 0.2rem; }
    .rsc-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .rsc-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .rsc-list > li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
      padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rsc-list > li.is-open { border-color: var(--color-accent); background: var(--color-accent-soft); }
    .rsc-text { display: grid; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
    .rsc-state { font-size: var(--text-sm); font-weight: var(--weight-medium); }
    .rsc-state.is-on { color: var(--color-success, var(--color-text)); }
    .rsc-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
    .rsc-sources { margin: var(--space-1) 0 0; padding-left: var(--space-4); font-size: var(--text-sm); overflow-wrap: anywhere; }
    .rsc-preview { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-accent);
      border-radius: var(--radius-md); background: var(--color-accent-soft); min-width: 0; }
    .rsc-list > li > .rsc-preview { flex-basis: 100%; }
    .rsc-subject { margin: 0; overflow-wrap: anywhere; }
    .rsc-body { margin: 0; max-height: 24rem; overflow: auto; padding: var(--space-3); border: 1px solid var(--color-border);
      border-radius: var(--radius-sm, var(--radius-md)); background: var(--color-surface); color: var(--color-text);
      font-family: var(--font-mono, monospace); font-size: var(--text-sm); white-space: pre-wrap; overflow-wrap: anywhere; }
    .rsc button { margin: 0; justify-self: start; }
    .rsc select, .rsc input[type="text"], .rsc textarea { max-width: 100%; }
    .rsc textarea { width: 100%; box-sizing: border-box; }
  `,
})
export class ReportSchedules {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** The project's report documents (newest first, at most 50) and templates, from the builder page. */
  readonly documents = input<ReportDocumentSummary[]>([]);
  readonly templates = input<ReportTemplate[]>([]);

  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(schedulesTurkish, text) : text; }
  readonly allKinds = REPORT_KINDS;
  readonly scheduleErrors = SCHEDULE_ERRORS;
  readonly runErrors = RUN_ERRORS;
  readonly pendingErrors = PENDING_ERRORS;

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly platformEnabled = signal(false);
  readonly canManage = signal(false);
  readonly rules = signal<string[]>([]);
  readonly limits = signal<Limits>({ max_enabled: 5, max_recipients: 10, cadences: ['weekly', 'monthly'] });
  readonly disclosure = signal('');
  readonly schedules = signal<ReportSchedule[]>([]);
  readonly hasMore = signal(false);
  readonly runs = signal<ReportScheduleRun[]>([]);
  readonly runsHasMore = signal(false);
  readonly pending = signal<ReportPendingDelivery[]>([]);
  readonly pendingHasMore = signal(false);

  readonly templateKey = signal('');
  readonly kinds = signal<string[]>([]);
  readonly title = signal('');
  readonly recipients = signal('');
  readonly messageLanguage = signal<Language>('en');
  readonly cadence = signal('weekly');
  readonly acknowledged = signal(false);
  readonly template = computed((): ReportTemplate | null => this.templates().find((item) => item.key === this.templateKey()) ?? this.templates()[0] ?? null);
  readonly fixedKinds = computed(() => this.template()?.widget_kinds ?? null);

  readonly shown = signal<Shown | null>(null);
  readonly sendAcknowledged = signal(false);
  readonly confirmDismiss = signal(0);
  /** One request key per identical create input, so a retry after an uncertain answer replays instead of making a second schedule. */
  private createKey: { input: string; key: string } | null = null;
  private generation = 0;

  constructor(private readonly api: AccountApi) {
    effect(() => {
      const organizationId = this.organizationId(), projectId = this.projectId();
      untracked(() => void this.load(organizationId, projectId));
    });
  }

  day(value: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : value.slice(0, 10);
  }
  when(value: string) { return `${this.day(value)} ${value.slice(11, 16)} UTC`; }
  kindLabel(kind: string) { return KIND_LABELS[kind] ? this.t(KIND_LABELS[kind]) : kind; }
  templateLabel(key: string) { return TEMPLATE_LABELS[key] ? this.t(TEMPLATE_LABELS[key]) : key.replace(/_/g, ' '); }
  cadenceLabel(key: string) { return CADENCE_LABELS[key] ?? key; }
  pendingLabel(state: string) { return PENDING_LABELS[state] ?? state; }
  known(labels: Readonly<Record<string, string>>, code: string) { return Object.hasOwn(labels, code); }
  label(labels: Readonly<Record<string, string>>, code: string) { return Object.hasOwn(labels, code) ? this.t(labels[code]) : code; }
  scheduleTitle(id: number) { return this.schedules().find((row) => row.id === id)?.title ?? `${this.t('schedule')} #${id}`; }
  documentLabel(id: number) {
    const item = this.documents().find((row) => row.id === id);
    return item ? item.title : `${this.t('document')} #${id}`;
  }
  /** A widget's stored source reference as bounded key=value text; never markup or a link. */
  sourceText(source: Record<string, unknown> | null) {
    if (!source) return this.t('source not available');
    const text = Object.entries(source).slice(0, 6)
      .map(([key, value]) => `${key}=${value === null || ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : '…'}`).join(', ');
    return text.length > 200 ? `${text.slice(0, 199)}…` : text || this.t('source not available');
  }

  setValue<T>(target: { set(value: T): void }, value: T) { target.set(value); }
  setTemplate(key: string) { this.templateKey.set(key); this.kinds.set([]); }
  toggleKind(kind: string, checked: boolean) {
    this.kinds.update((rows) => checked ? REPORT_KINDS.filter((item) => item === kind || rows.includes(item)) : rows.filter((item) => item !== kind));
  }
  setLanguage(value: string) { if (isLanguage(value)) this.messageLanguage.set(value); }
  setCadence(value: string) { if ((CADENCES as readonly string[]).includes(value)) this.cadence.set(value); }

  dropPreview() { this.shown.set(null); this.sendAcknowledged.set(false); }
  runOf(id: number) { return this.runs().find((item) => item.id === id) ?? null; }
  /** The two-step dismiss keeps keyboard focus on the step that replaced the pressed button. */
  startDismiss(id: number) { this.confirmDismiss.set(id); this.focusLater(`rsc-confirm-${id}`); }
  cancelDismiss(id: number) { this.confirmDismiss.set(0); this.focusLater(`rsc-dismiss-${id}`); }
  private focusLater(id: string) { setTimeout(() => document.getElementById(id)?.focus()); }

  /** Refresh keeps what is shown until the answer arrives; a failed refresh keeps it too and says so. */
  async reload(notice: Status = null) { await this.load(this.organizationId(), this.projectId(), this.loaded(), notice); }

  private async load(organizationId: number, projectId: number, refresh = false, notice: Status = null) {
    const generation = ++this.generation;
    this.loading.set(true); this.loadError.set(false); this.status.set(notice);
    if (!refresh) {
      this.loaded.set(false); this.busy.set(false); this.schedules.set([]); this.runs.set([]); this.pending.set([]);
      this.dropPreview(); this.confirmDismiss.set(0); this.messageLanguage.set(this.uiLanguage());
    }
    try {
      const result = await this.api.projectReportSchedules(organizationId, projectId);
      if (generation !== this.generation) return;
      const body = result.body, manager = body['can_manage'];
      const limits = readLimits(body['limits']);
      const lists = [body['schedules'], body['runs'], body['pending']];
      if (result.status !== 200 || body['method'] !== SCHEDULE_METHOD || typeof body['enabled'] !== 'boolean' || typeof manager !== 'boolean'
          || !limits || !Array.isArray(body['rules']) || body['rules'].some((rule) => typeof rule !== 'string')
          || typeof body['disclosure'] !== 'string' || !body['disclosure']
          || lists.some((rows) => !Array.isArray(rows) || rows.length > LIST_LIMIT)
          || [body['has_more'], body['runs_has_more'], body['pending_has_more']].some((flag) => typeof flag !== 'boolean')) throw new Error();
      const schedules = (body['schedules'] as unknown[]).map((row) => readReportSchedule(row, manager));
      const runs = (body['runs'] as unknown[]).map(readReportScheduleRun);
      const pending = (body['pending'] as unknown[]).map((row) => readReportPendingDelivery(row, manager));
      if ([...schedules, ...runs, ...pending].some((row) => row === null)) throw new Error();
      this.platformEnabled.set(body['enabled']); this.canManage.set(manager); this.limits.set(limits);
      this.rules.set(body['rules'] as string[]); this.disclosure.set(body['disclosure']);
      this.schedules.set(schedules as ReportSchedule[]); this.hasMore.set(body['has_more'] as boolean);
      this.runs.set(runs as ReportScheduleRun[]); this.runsHasMore.set(body['runs_has_more'] as boolean);
      this.pending.set(pending as ReportPendingDelivery[]); this.pendingHasMore.set(body['pending_has_more'] as boolean);
      if (!limits.cadences.includes(this.cadence())) this.cadence.set(limits.cadences[0]);
      // A preview or a dismiss step stays only while its row can still be approved.
      const open = new Set((pending as ReportPendingDelivery[]).filter((row) => row.can_approve).map((row) => row.id));
      if (this.shown() && !open.has(this.shown()!.pendingId)) this.dropPreview();
      if (!open.has(this.confirmDismiss())) this.confirmDismiss.set(0);
      this.loaded.set(true);
    } catch {
      if (generation !== this.generation) return;
      const stale = 'Report schedules could not be refreshed. The rows shown may be out of date.';
      if (refresh) this.status.set(notice ? { kind: 'error', text: notice.text, extra: stale } : { kind: 'error', text: stale });
      else this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  private conflict(body: Record<string, unknown>, fallback: string) {
    const errors = body['errors'], first = Array.isArray(errors) && isRecord(errors[0]) ? errors[0]['message'] : undefined;
    return typeof first === 'string' && Object.hasOwn(CONFLICTS, first) ? CONFLICTS[first] : fallback;
  }

  private refusal(status: number, body: Record<string, unknown>, conflictFallback: string) {
    if (status === 403) return 'Only organization owners and admins can manage report schedules and their deliveries.';
    if (status === 404) return 'This schedule or delivery is unavailable, or the organization\'s plan no longer allows sending reports.';
    if (status === 409) return this.conflict(body, conflictFallback);
    if (status === 429) return 'Too many report schedule requests. Try again later.';
    return 'This request could not be confirmed. Refresh the schedules before trying again; repeating the same request is safe.';
  }

  async create() {
    if (this.busy()) return;
    const template = this.template();
    this.status.set(null);
    if (!template) return;
    const kinds = template.widget_kinds ?? this.kinds();
    const title = this.title().trim();
    const recipients = this.recipients().split(/[\s,;]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
    const max = this.limits().max_recipients;
    const fail = (text: string) => this.status.set({ kind: 'error', text });
    if (!kinds.length || kinds.length > template.max_widgets) return fail('Choose at least one widget.');
    if (!title || title.length > 120 || CONTROL.test(title)) return fail('Enter a title of 1 to 120 characters.');
    if (!recipients.length || recipients.length > max) return fail(`Enter 1 to ${max} recipient addresses.`);
    if (recipients.some((item) => item.length > 254 || !EMAIL.test(item))) return fail('Enter each recipient as an email address.');
    if (new Set(recipients).size !== recipients.length) return fail('Each recipient address can appear once.');
    if (!this.acknowledged()) return fail('Confirm that these reports leave the organization once a person approves each message.');
    const command = { template: template.key, widget_kinds: [...kinds], title, language: this.messageLanguage(), recipients, cadence: this.cadence(),
      acknowledge_external_delivery: true };
    const input = JSON.stringify(command);
    if (this.createKey?.input !== input) this.createKey = { input, key: `sc${crypto.randomUUID()}` };
    const generation = this.generation;
    this.busy.set(true);
    try {
      const result = await this.api.createProjectReportSchedule(this.organizationId(), this.projectId(), { request_key: this.createKey.key, ...command });
      if (generation !== this.generation) return;
      if (result.status !== 201 && result.status !== 200) {
        if (result.status >= 400 && result.status < 500) this.createKey = null;
        fail(this.refusal(result.status, result.body, 'The server refused this schedule. Check the widgets, title and addresses.'));
        return;
      }
      const row = readReportSchedule(result.body['schedule'], true);
      if (!row || row.template !== command.template || row.title !== title || row.language !== command.language || row.cadence !== command.cadence
          || JSON.stringify(row.widget_kinds) !== JSON.stringify(command.widget_kinds) || JSON.stringify(row.recipients) !== JSON.stringify(recipients)) throw new Error();
      this.schedules.update((rows) => [row, ...rows.filter((item) => item.id !== row.id)].slice(0, LIST_LIMIT));
      this.createKey = null; this.title.set(''); this.recipients.set(''); this.kinds.set([]); this.acknowledged.set(false);
      this.status.set({ kind: 'success', text: result.status === 201
        ? (this.platformEnabled() ? 'Schedule created. Its first document is made at the next hourly check; each recipient\'s message then waits here for approval.'
          : 'Schedule created. It makes no documents until report email is configured on this platform.')
        : 'This schedule already exists; nothing new was created.' });
    } catch {
      if (generation === this.generation) fail(this.refusal(0, {}, ''));
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async setEnabled(row: ReportSchedule, enabled: boolean) {
    if (this.busy()) return;
    const generation = this.generation;
    this.busy.set(true); this.status.set(null);
    try {
      const result = await this.api.setProjectReportScheduleEnabled(this.organizationId(), this.projectId(), row.id, enabled);
      if (generation !== this.generation) return;
      if (result.status !== 200) {
        this.status.set({ kind: 'error', text: this.refusal(result.status, result.body, 'The server refused this change. Refresh the schedules.') });
        return;
      }
      const next = readReportSchedule(result.body['schedule'], true);
      if (!next || next.id !== row.id || next.enabled !== enabled) throw new Error();
      this.schedules.update((rows) => rows.map((item) => item.id === next.id ? next : item));
      this.status.set({ kind: 'success', text: enabled ? 'Schedule resumed from now; missed occurrences are not made up.'
        : 'Schedule paused. Deliveries already waiting can still be approved or dismissed.' });
    } catch {
      if (generation === this.generation) this.status.set({ kind: 'error', text: this.refusal(0, {}, '') });
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async showPreview(row: ReportPendingDelivery) {
    if (this.busy() || !row.can_approve || row.recipient === null) return;
    const recipient = row.recipient;
    const generation = this.generation;
    this.status.set(null); this.dropPreview(); this.confirmDismiss.set(0);
    this.busy.set(true);
    try {
      const result = await this.api.previewProjectReportDelivery(this.organizationId(), this.projectId(),
        { document_id: row.document_id, recipient, language: row.language });
      if (generation !== this.generation) return;
      if (result.status !== 200) { await this.refused(result.status, result.body); return; }
      const preview = readReportEmailPreview(result.body);
      if (!preview || preview.recipient !== recipient.toLowerCase() || preview.language !== row.language) throw new Error();
      this.shown.set({ pendingId: row.id, documentId: row.document_id, recipient: preview.recipient, language: row.language, preview });
    } catch {
      if (generation === this.generation) this.status.set({ kind: 'error', text: this.refusal(0, {}, '') });
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  /** 403/404/409 drop the preview and reload the list (the row may have been decided); 429 and unconfirmed answers keep it, since the same approval replays. */
  private async refused(status: number, body: Record<string, unknown>) {
    const text = this.refusal(status, body, 'The server refused this message. Preview it again before approving.');
    if (status === 403 || status === 404 || status === 409) {
      this.dropPreview(); this.busy.set(false);
      await this.reload({ kind: 'error', text });
    } else this.status.set({ kind: 'error', text });
  }

  async approve() {
    const current = this.shown();
    if (this.busy() || !current || !current.preview.enabled) return;
    if (!this.sendAcknowledged()) { this.status.set({ kind: 'error', text: 'Confirm that you approve this exact message and that it leaves the organization.' }); return; }
    const generation = this.generation;
    this.busy.set(true); this.status.set(null);
    try {
      const result = await this.api.approveProjectReportPending(this.organizationId(), this.projectId(), current.pendingId,
        { message_sha256: current.preview.message_sha256, acknowledge_external_delivery: true });
      if (generation !== this.generation) return;
      if (result.status !== 202) { await this.refused(result.status, result.body); return; }
      const row = readReportPendingDelivery(result.body['pending'], true);
      const delivery = readReportEmailDelivery(result.body['delivery']);
      if (!row || !delivery || row.id !== current.pendingId || row.state !== 'approved' || row.delivery_id !== delivery.id
          || delivery.document_id !== current.documentId || delivery.recipient !== current.recipient || delivery.language !== current.language
          || delivery.message_sha256 !== current.preview.message_sha256) throw new Error();
      this.pending.update((rows) => rows.map((item) => item.id === row.id ? row : item));
      this.dropPreview();
      this.status.set({ kind: 'success', text: this.outcome(delivery) });
    } catch {
      if (generation === this.generation) this.status.set({ kind: 'error', text: this.refusal(0, {}, '') });
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  private outcome(delivery: ReportEmailDelivery) {
    if (delivery.state === 'sent') return 'This exact message was already accepted by the mail server for this address; it was not sent again.';
    if (delivery.state === 'failed' || delivery.state === 'unknown') return 'This exact message was already approved and its delivery did not succeed; nothing new was sent. See the email log above.';
    if (delivery.state === 'sending') return 'This exact message is already being handed to the mail server. Refresh the email log above for the outcome.';
    return 'Approved. The platform sends it once within a few minutes; an approval not sent within 5 minutes is dropped, never sent late. The email log above does not refresh by itself: use Refresh log there for the outcome.';
  }

  async dismiss(row: ReportPendingDelivery) {
    if (this.busy() || this.confirmDismiss() !== row.id) return;
    const generation = this.generation;
    this.busy.set(true); this.status.set(null);
    try {
      const result = await this.api.dismissProjectReportPending(this.organizationId(), this.projectId(), row.id);
      if (generation !== this.generation) return;
      if (result.status !== 200) {
        this.confirmDismiss.set(0);
        const text = this.refusal(result.status, result.body, 'The server refused this. Refresh the schedules.');
        if (result.status === 403 || result.status === 404 || result.status === 409) { this.busy.set(false); await this.reload({ kind: 'error', text }); }
        else this.status.set({ kind: 'error', text });
        return;
      }
      const next = readReportPendingDelivery(result.body['pending'], true);
      if (!next || next.id !== row.id || next.state !== 'dismissed') throw new Error();
      this.pending.update((rows) => rows.map((item) => item.id === next.id ? next : item));
      if (this.shown()?.pendingId === row.id) this.dropPreview();
      this.confirmDismiss.set(0);
      this.status.set({ kind: 'success', text: 'Dismissed. This delivery will not be sent.' });
    } catch {
      if (generation === this.generation) this.status.set({ kind: 'error', text: this.refusal(0, {}, '') });
    } finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const schedulesTurkish: Readonly<Record<string, string>> = {
  "Report schedules": "Rapor zamanlamaları",
  "Loading report schedules.": "Rapor zamanlamaları yükleniyor.",
  "Report schedules are unavailable right now. Try again later.": "Rapor zamanlamaları şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "Refresh schedules": "Zamanlamaları yenile",
  "A schedule makes one frozen report document per occurrence from each widget's newest stored source. It never emails anyone by itself: an owner or admin previews and approves each recipient's message.": "Bir zamanlama, her çalışmada her bileşenin en yeni kayıtlı kaynağından dondurulmuş bir rapor belgesi oluşturur. Kendi başına kimseye e-posta göndermez: her alıcının mesajını bir sahip veya yönetici önizler ve onaylar.",
  "Report email is off on this platform until it is configured. Schedules can be created, but they make no documents and nothing can be approved until then.": "Rapor e-postası, yapılandırılana kadar bu platformda kapalıdır. Zamanlama oluşturulabilir, ancak o zamana kadar belge oluşturmaz ve hiçbir şey onaylanamaz.",
  "Schedules are created, paused and resumed, and their deliveries approved or dismissed, by owners and admins of this organization. Addresses are shown only to them.": "Zamanlamaları bu kuruluşun sahipleri ve yöneticileri oluşturur, duraklatır ve sürdürür; teslimatlarını da onlar onaylar veya reddeder. Adresler yalnızca onlara gösterilir.",
  "No report template is available": "Kullanılabilir rapor şablonu yok",
  "Reload the page to load the report templates.": "Rapor şablonlarını yüklemek için sayfayı yeniden yükleyin.",
  "New schedule": "Yeni zamanlama",
  "Template": "Şablon",
  "Widgets": "Bileşenler",
  "Widgets (in this order)": "Bileşenler (bu sırayla)",
  "Title": "Başlık",
  "Recipients (one email per line)": "Alıcılar (her satıra bir e-posta)",
  "Up to": "En fazla",
  "addresses. Each one gets its own message, which a person approves before it is sent.": "adres. Her biri kendi mesajını alır ve bu mesajı gönderilmeden önce bir kişi onaylar.",
  "Message language": "Mesaj dili",
  "Cadence": "Sıklık",
  "Every week": "Her hafta",
  "Every month (days 29 to 31 run on the 28th)": "Her ay (29–31. günler ayın 28'inde çalışır)",
  "I understand these reports leave the organization once a person approves each message. The content of a schedule cannot be changed later; create a new one instead.": "Bu raporların, bir kişi her mesajı onayladığında kuruluştan çıktığını anlıyorum. Bir zamanlamanın içeriği sonradan değiştirilemez; bunun yerine yeni bir zamanlama oluşturun.",
  "Working…": "İşleniyor…",
  "Create schedule": "Zamanlama oluştur",
  "Schedules": "Zamanlamalar",
  "No report schedules yet": "Henüz rapor zamanlaması yok",
  "A schedule makes documents on a weekly or monthly cadence. Nothing is scheduled automatically.": "Bir zamanlama haftalık veya aylık sıklıkla belge oluşturur. Hiçbir şey otomatik olarak zamanlanmaz.",
  "created by you": "sizin oluşturduğunuz",
  "created by another member": "başka bir üyenin oluşturduğu",
  "recipient": "alıcı",
  "recipients": "alıcı",
  "Active": "Etkin",
  "Stopped": "Durdu",
  "next occurrence": "sonraki çalışma",
  "no next occurrence": "sonraki çalışma yok",
  "last occurrence": "son çalışma",
  "missed occurrences were not made up": "kaçırılan çalışma telafi edilmedi",
  "Pause": "Duraklat",
  "Resume": "Sürdür",
  "Only 50 schedules are listed, active ones first.": "Yalnızca 50 zamanlama listelenir, önce etkin olanlar.",
  "Deliveries waiting for a person": "Bir kişiyi bekleyen teslimatlar",
  "Nothing is waiting": "Bekleyen bir şey yok",
  "Each occurrence that makes a document adds one delivery per recipient here. None is sent until an owner or admin approves it.": "Belge oluşturan her çalışma, buraya her alıcı için bir teslimat ekler. Bir sahip veya yönetici onaylamadan hiçbiri gönderilmez.",
  "address visible to owners and admins": "adres yalnızca sahiplere ve yöneticilere görünür",
  "decided by you": "sizin kararınızla",
  "decided by another member": "başka bir üyenin kararıyla",
  "Dismiss this delivery for good?": "Bu teslimat kalıcı olarak reddedilsin mi?",
  "Confirm dismiss": "Reddetmeyi onayla",
  "Cancel": "İptal",
  "Preview the message": "Mesajı önizle",
  "Dismiss": "Reddet",
  "Only 50 deliveries are listed, waiting ones first.": "Yalnızca 50 teslimat listelenir, önce bekleyenler.",
  "Message preview": "Mesaj önizlemesi",
  "Exactly this message will be sent": "Tam olarak bu mesaj gönderilecek",
  "To": "Alıcı",
  "bytes": "bayt",
  "includes the approved AI summary": "onaylı yapay zekâ özetini içerir",
  "no AI summary": "yapay zekâ özeti yok",
  "Message body": "Mesaj gövdesi",
  "Report email is off on this platform until it is configured, so this message cannot be approved.": "Rapor e-postası, yapılandırılana kadar bu platformda kapalıdır; bu yüzden bu mesaj onaylanamaz.",
  "I approve this exact message for this address. I understand it leaves the organization, the recipient can forward it and a sent email cannot be recalled.": "Bu adres için tam olarak bu mesajı onaylıyorum. Mesajın kuruluştan çıktığını, alıcının onu iletebileceğini ve gönderilmiş bir e-postanın geri alınamayacağını anlıyorum.",
  "Approve and send": "Onayla ve gönder",
  "Close preview": "Önizlemeyi kapat",
  "Recent occurrences": "Son çalışmalar",
  "No occurrence has run yet. Occurrences are checked every hour while report email is on.": "Henüz hiçbir çalışma olmadı. Rapor e-postası açıkken çalışmalar saatte bir kontrol edilir.",
  "Document created; deliveries wait for approval": "Belge oluşturuldu; teslimatlar onay bekliyor",
  "No document created": "Belge oluşturulmadı",
  "Sources used": "Kullanılan kaynaklar",
  "as of": "tarih:",
  "date not available": "tarih yok",
  "Only the newest 50 occurrences are listed.": "Yalnızca en yeni 50 çalışma listelenir.",
  "schedule": "zamanlama",
  "document": "belge",
  "source not available": "kaynak yok",
  "Site health": "Site sağlığı",
  "Search Console summary": "Search Console özeti",
  "Rank overview": "Sıralama özeti",
  "AI visibility": "Yapay zekâ görünürlüğü",
  "Backlink sample": "Geri bağlantı örneği",
  "Site health overview": "Site sağlığı özeti",
  "Custom report": "Özel rapor",
  "paused by an owner or admin": "bir sahip veya yönetici tarafından duraklatıldı",
  "stopped: its creator can no longer send reports; create a new schedule": "durdu: oluşturan kişi artık rapor gönderemiyor; yeni bir zamanlama oluşturun",
  "stopped: the organization's plan no longer allows it": "durdu: kuruluşun planı artık buna izin vermiyor",
  "stopped: the organization was closed": "durdu: kuruluş kapatıldı",
  "last occurrence skipped: a widget had no stored source": "son çalışma atlandı: bir bileşenin kayıtlı kaynağı yoktu",
  "last occurrence skipped: the document could not be made": "son çalışma atlandı: belge oluşturulamadı",
  "a widget had no stored source": "bir bileşenin kayıtlı kaynağı yoktu",
  "the document could not be made": "belge oluşturulamadı",
  "Waiting for approval": "Onay bekliyor",
  "Approved; see the email log": "Onaylandı; e-posta kaydına bakın",
  "Dismissed, not sent": "Reddedildi, gönderilmedi",
  "Not sendable any more": "Artık gönderilemez",
  "a newer occurrence replaced it": "daha yeni bir çalışma yerini aldı",
  "this address cannot receive email": "bu adres e-posta alamaz",
  "the organization was closed": "kuruluş kapatıldı",
  "This project already has 5 active report schedules. Pause one first.": "Bu projede zaten 5 etkin rapor zamanlaması var. Önce birini duraklatın.",
  "One of these addresses cannot receive email (it bounced or complained before).": "Bu adreslerden biri e-posta alamaz (daha önce geri döndü veya şikâyet etti).",
  "The person who created this schedule can no longer send reports, so it cannot be resumed. Create a new schedule.": "Bu zamanlamayı oluşturan kişi artık rapor gönderemiyor, bu yüzden sürdürülemez. Yeni bir zamanlama oluşturun.",
  "This delivery is no longer waiting (approved, dismissed or replaced by a newer occurrence). The list was reloaded.": "Bu teslimat artık beklemiyor (onaylandı, reddedildi veya daha yeni bir çalışma yerini aldı). Liste yeniden yüklendi.",
  "missed occurrence was not made up": "kaçırılan çalışma telafi edilmedi",
  "The message changed since the preview (for example an AI summary was approved or withdrawn). Preview it again.": "Mesaj önizlemeden sonra değişti (örneğin bir yapay zekâ özeti onaylandı veya geri çekildi). Yeniden önizleyin.",
  "Report email is off on this platform until it is configured.": "Rapor e-postası, yapılandırılana kadar bu platformda kapalıdır.",
  "This address cannot receive email (it bounced or complained before).": "Bu adres e-posta alamaz (daha önce geri döndü veya şikâyet etti).",
  "This project reached its limit of 50 report emails in 24 hours.": "Bu proje 24 saatte 50 rapor e-postası sınırına ulaştı.",
  "Only organization owners and admins can manage report schedules and their deliveries.": "Rapor zamanlamalarını ve teslimatlarını yalnızca kuruluş sahipleri ve yöneticileri yönetebilir.",
  "This schedule or delivery is unavailable, or the organization's plan no longer allows sending reports.": "Bu zamanlama veya teslimat kullanılamıyor ya da kuruluşun planı artık rapor göndermeye izin vermiyor.",
  "Too many report schedule requests. Try again later.": "Çok fazla rapor zamanlaması isteği. Daha sonra tekrar deneyin.",
  "This request could not be confirmed. Refresh the schedules before trying again; repeating the same request is safe.": "Bu istek doğrulanamadı. Yeniden denemeden önce zamanlamaları yenileyin; aynı isteği tekrarlamak güvenlidir.",
  "Report schedules could not be refreshed. The rows shown may be out of date.": "Rapor zamanlamaları yenilenemedi. Gösterilen satırlar güncel olmayabilir.",
  "The server refused this schedule. Check the widgets, title and addresses.": "Sunucu bu zamanlamayı reddetti. Bileşenleri, başlığı ve adresleri kontrol edin.",
  "The server refused this change. Refresh the schedules.": "Sunucu bu değişikliği reddetti. Zamanlamaları yenileyin.",
  "The server refused this message. Preview it again before approving.": "Sunucu bu mesajı reddetti. Onaylamadan önce yeniden önizleyin.",
  "The server refused this. Refresh the schedules.": "Sunucu bunu reddetti. Zamanlamaları yenileyin.",
  "Choose at least one widget.": "En az bir bileşen seçin.",
  "Enter a title of 1 to 120 characters.": "1 ile 120 karakter arasında bir başlık girin.",
  "Enter 1 to 10 recipient addresses.": "1 ile 10 arasında alıcı adresi girin.",
  "Enter each recipient as an email address.": "Her alıcıyı e-posta adresi olarak girin.",
  "Each recipient address can appear once.": "Her alıcı adresi bir kez yer alabilir.",
  "Confirm that these reports leave the organization once a person approves each message.": "Bu raporların, bir kişi her mesajı onayladığında kuruluştan çıktığını onaylayın.",
  "Schedule created. Its first document is made at the next hourly check; each recipient's message then waits here for approval.": "Zamanlama oluşturuldu. İlk belgesi bir sonraki saatlik kontrolde oluşturulur; ardından her alıcının mesajı burada onay bekler.",
  "Schedule created. It makes no documents until report email is configured on this platform.": "Zamanlama oluşturuldu. Bu platformda rapor e-postası yapılandırılana kadar belge oluşturmaz.",
  "This schedule already exists; nothing new was created.": "Bu zamanlama zaten var; yeni bir şey oluşturulmadı.",
  "Schedule resumed from now; missed occurrences are not made up.": "Zamanlama şu andan itibaren sürdürüldü; kaçırılan çalışmalar telafi edilmez.",
  "Schedule paused. Deliveries already waiting can still be approved or dismissed.": "Zamanlama duraklatıldı. Bekleyen teslimatlar hâlâ onaylanabilir veya reddedilebilir.",
  "Confirm that you approve this exact message and that it leaves the organization.": "Tam olarak bu mesajı onayladığınızı ve mesajın kuruluştan çıktığını onaylayın.",
  "This exact message was already accepted by the mail server for this address; it was not sent again.": "Tam olarak bu mesaj bu adres için posta sunucusu tarafından zaten kabul edildi; yeniden gönderilmedi.",
  "This exact message was already approved and its delivery did not succeed; nothing new was sent. See the email log above.": "Tam olarak bu mesaj zaten onaylanmıştı ve teslimatı başarılı olmadı; yeni bir şey gönderilmedi. Yukarıdaki e-posta kaydına bakın.",
  "This exact message is already being handed to the mail server. Refresh the email log above for the outcome.": "Tam olarak bu mesaj şu anda posta sunucusuna iletiliyor. Sonuç için yukarıdaki e-posta kaydını yenileyin.",
  "Approved. The platform sends it once within a few minutes; an approval not sent within 5 minutes is dropped, never sent late. The email log above does not refresh by itself: use Refresh log there for the outcome.": "Onaylandı. Platform mesajı birkaç dakika içinde bir kez gönderir; 5 dakika içinde gönderilmeyen bir onay düşürülür, asla geç gönderilmez. Yukarıdaki e-posta kaydı kendiliğinden yenilenmez: sonuç için oradaki Kaydı yenile düğmesini kullanın.",
  "Dismissed. This delivery will not be sent.": "Reddedildi. Bu teslimat gönderilmeyecek.",
};
