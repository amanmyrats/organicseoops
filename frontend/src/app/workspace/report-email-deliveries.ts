import { Component, computed, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { ReportDocumentSummary } from './report-document-view';

const DELIVERY_METHOD = 'report-email-delivery-v1';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STATES = ['queued', 'sending', 'sent', 'failed', 'unknown'] as const;
const LANGUAGES = ['en', 'tr'] as const;

type Language = (typeof LANGUAGES)[number];
export type ReportEmailDelivery = {
  id: number; document_id: number; language: Language; subject: string; recipient: string | null; message_sha256: string | null;
  attempt: number; retry_of: number | null; state: (typeof STATES)[number]; error_category: string; approved_by: 'you' | 'another_member';
  created_at: string; sent_at: string | null; completed_at: string | null; can_resend: boolean;
};
export type ReportEmailPreview = {
  recipient: string; language: Language; subject: string; body: string; message_sha256: string; body_bytes: number;
  summary_id: number | null; enabled: boolean; disclosure: string;
};
type Status = { kind: 'success' | 'error'; text: string } | null;
/** One preview, held with the exact input it was asked for; approving sends that input and its digest, nothing else. */
type Shown = { documentId: number; recipient: string; language: Language; resendOf: number | null; preview: ReportEmailPreview };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
const isLanguage = (value: unknown): value is Language => (LANGUAGES as readonly unknown[]).includes(value);

/** Strict reading of one delivery log row; viewers' rows carry no address, digest or re-send. Anything else is null. */
export function readReportEmailDelivery(value: unknown): ReportEmailDelivery | null {
  if (!isRecord(value)) return null;
  const recipient = value['recipient'], digest = value['message_sha256'];
  if (!isId(value['id']) || !isId(value['document_id']) || !isLanguage(value['language']) || typeof value['subject'] !== 'string'
      || (recipient !== null && typeof recipient !== 'string') || (digest !== null && (typeof digest !== 'string' || !SHA256.test(digest)))
      || !Number.isSafeInteger(value['attempt']) || (value['attempt'] as number) < 1
      || (value['retry_of'] !== null && !isId(value['retry_of'])) || !(STATES as readonly unknown[]).includes(value['state'])
      || typeof value['error_category'] !== 'string' || !['you', 'another_member'].includes(value['approved_by'] as string)
      || !isTime(value['created_at']) || (value['sent_at'] !== null && !isTime(value['sent_at']))
      || (value['completed_at'] !== null && !isTime(value['completed_at'])) || typeof value['can_resend'] !== 'boolean') return null;
  // A re-send needs the address and the digest it binds; a row that offers one without them is not a row this page can trust.
  if (value['can_resend'] && (recipient === null || digest === null || !['failed', 'unknown'].includes(value['state'] as string))) return null;
  return value as unknown as ReportEmailDelivery;
}

/** Strict reading of a preview answer (the server returns the address trimmed and lowercased). */
export function readReportEmailPreview(value: unknown): ReportEmailPreview | null {
  if (!isRecord(value)) return null;
  if (typeof value['recipient'] !== 'string' || !isLanguage(value['language']) || typeof value['subject'] !== 'string' || !value['subject']
      || typeof value['body'] !== 'string' || !value['body'] || typeof value['message_sha256'] !== 'string' || !SHA256.test(value['message_sha256'])
      || !Number.isSafeInteger(value['body_bytes']) || (value['summary_id'] !== null && !isId(value['summary_id']))
      || typeof value['enabled'] !== 'boolean' || typeof value['disclosure'] !== 'string' || !value['disclosure']) return null;
  return value as unknown as ReportEmailPreview;
}

const STATE_LABELS: Readonly<Record<string, string>> = {
  queued: 'Approved, not sent yet',
  sending: 'Handed to the mail server, awaiting the result',
  sent: 'Accepted by the mail server',
  failed: 'Not sent',
  unknown: 'Outcome unknown, never re-sent automatically',
};
const ERROR_LABELS: Readonly<Record<string, string>> = {
  delivery_disabled: 'report email was switched off before sending',
  authority_changed: 'the approver is no longer an owner or admin, or the plan no longer allows it',
  address_suppressed: 'this address cannot receive email',
  message_changed: 'the stored message no longer matched its approval',
  approval_expired: 'the approval was not sent within 5 minutes and was dropped',
  organization_closed: 'the organization was closed',
  delivery_uncertain: 'the mail server did not confirm the message',
  worker_outcome_unknown: 'the sending worker stopped before the result was known',
};
/** Kernel 409 texts are platform-written; the ones the page can explain are mapped, any other 409 gets the generic text. */
const CONFLICTS: Readonly<Record<string, string>> = {
  'The message changed since the preview; preview it again.': 'The message changed since the preview (for example an AI summary was approved or withdrawn). Preview it again.',
  'Report email delivery is not enabled on this platform.': 'Report email is off on this platform until it is configured.',
  'This address cannot receive email.': 'This address cannot receive email (it bounced or complained before).',
  'This project reached the daily limit of report emails.': 'This project reached its limit of 50 report emails in 24 hours.',
  'Only a failed or unknown delivery of this message can be re-sent.': 'Only a failed or unknown delivery of this exact message can be re-sent, once.',
  'Choose a valid recipient address.': 'Enter the recipient as an email address.',
};

/**
 * C10.4e1: report emails. Any member reads the delivery log (owners and admins also see addresses and re-send). An owner or
 * admin previews the exact subject and body for one document, address and language, acknowledges that it leaves the
 * organization and approves that exact message (its sha256); the platform sends it once. An uncertain outcome is never
 * retried by the platform: a person re-sends it as the next attempt, only while the message is still the same.
 */
@Component({
  selector: 'app-report-email-deliveries',
  template: `
    <section [attr.lang]="uiLanguage()" class="red" aria-labelledby="red-heading">
      <h2 id="red-heading">{{ t("Report emails") }}</h2>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the email log.") }}</p> }
      @if (loadError()) { <p role="alert" class="alert alert-warning">{{ t("The email log is unavailable right now. Try again later.") }}</p> }
      @if (loaded()) {
        <p class="red-note">{{ t("An email carries one frozen report document as plain text: figures, dates, evidence labels and limits, with no link or attachment. A person approves each exact message before it is sent, once.") }}</p>
        @if (!enabled()) {
          <p class="alert alert-info red-off">{{ t("Report email is off on this platform until it is configured. You can preview a message, but it cannot be approved or sent.") }}</p>
        }
        @if (!canSend()) {
          <p class="red-note">{{ t("Report emails are previewed, approved and re-sent by owners and admins of this organization. Addresses are shown only to them.") }}</p>
        } @else if (!documents().length) {
          <div class="empty-state">
            <strong>{{ t("No report document to email yet") }}</strong>
            <p>{{ t("Create a report document first. The email shows that document's frozen figures.") }}</p>
          </div>
        } @else {
          <p class="red-disclosure" lang="en">{{ disclosure() }}</p>
          <form (submit)="$event.preventDefault(); showPreview()" novalidate>
            @if (resendOf(); as prior) {
              <p class="red-mode" role="status">{{ t("Re-sending delivery") }} #{{ prior }}. {{ t("Its document, address and language are fixed; cancel to write a new email.") }}
                <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancelResend()">{{ t("Cancel re-send") }}</button></p>
            }
            <div class="red-field">
              <label for="red-document">{{ t("Report document") }}</label>
              <select id="red-document" lang="" [disabled]="busy() || !!resendOf()" (change)="setDocument(+$any($event.target).value)">
                <option value="0" [selected]="documentId() === 0">{{ t("Choose a document") }}</option>
                @if (resendOf() && !inList(documentId())) {
                  <option [value]="documentId()" selected>{{ t("document") }} #{{ documentId() }}</option>
                }
                @for (item of documents(); track item.id) {
                  <option [value]="item.id" [selected]="documentId() === item.id">{{ item.title }} — {{ day(item.created_at) }}</option>
                }
              </select>
            </div>
            <div class="red-field">
              <label for="red-recipient">{{ t("Recipient (email)") }}</label>
              <input id="red-recipient" type="email" autocomplete="off" maxlength="254" lang="" [value]="recipient()" [disabled]="busy() || !!resendOf()"
                aria-describedby="red-recipient-help" (input)="setRecipient($any($event.target).value)">
              <p id="red-recipient-help" class="field-help">{{ t("One external address per email. It is checked against addresses that bounced or complained before.") }}</p>
            </div>
            <div class="red-field">
              <label for="red-language">{{ t("Message language") }}</label>
              <select id="red-language" [disabled]="busy() || !!resendOf()" (change)="setLanguage($any($event.target).value)">
                <option value="en" [selected]="messageLanguage() === 'en'" lang="en">English</option>
                <option value="tr" [selected]="messageLanguage() === 'tr'" lang="tr">Türkçe</option>
              </select>
            </div>
            <button type="submit" class="secondary-button" [disabled]="busy() || loading()">{{ t(busy() ? 'Working…' : 'Preview the message') }}</button>
          </form>
          @if (shown(); as current) {
            <div class="red-preview" role="group" [attr.aria-label]="t('Message preview')">
              <h3>{{ t("Exactly this message will be sent") }}</h3>
              <p class="red-meta">{{ t("To") }} <span lang="">{{ current.preview.recipient }}</span> · {{ current.preview.body_bytes }} {{ t("bytes") }} ·
                {{ current.preview.summary_id ? t("includes the approved AI summary") : t("no AI summary") }}</p>
              <p class="red-subject" [attr.lang]="current.language"><strong>{{ current.preview.subject }}</strong></p>
              <pre class="red-body" role="region" [attr.lang]="current.language" tabindex="0" [attr.aria-label]="t('Message body')">{{ current.preview.body }}</pre>
              @if (resendMismatch()) {
                <p role="alert" class="alert alert-warning">{{ t("This message is no longer the one that was approved (an AI summary may have been approved or withdrawn since), so it cannot be re-sent as that delivery. Cancel the re-send and send it as a new email instead.") }}</p>
              } @else if (!current.preview.enabled) {
                <p class="alert alert-info">{{ t("Report email is off on this platform until it is configured, so this message cannot be approved.") }}</p>
              } @else {
                <label class="red-check"><input type="checkbox" [checked]="acknowledged()" [disabled]="busy()"
                  (change)="acknowledged.set($any($event.target).checked)"> {{ t("I approve this exact message for this address. I understand it leaves the organization, the recipient can forward it and a sent email cannot be recalled.") }}</label>
                <button type="button" class="primary-button" [disabled]="busy() || loading()" (click)="approve()">{{ t(resendOf() ? 'Approve and re-send' : 'Approve and send') }}</button>
              }
            </div>
          }
        }
        <div class="red-log-head">
          <h3>{{ t("Delivery log") }}</h3>
          <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Refresh log") }}</button>
        </div>
        @if (!deliveries().length) {
          <div class="empty-state">
            <strong>{{ t("No report emails yet") }}</strong>
            <p>{{ t("Approved emails appear here with their outcome. The message body is never listed again.") }}</p>
          </div>
        } @else {
          <ul class="red-list">
            @for (row of deliveries(); track row.id) {
              <li>
                <div class="red-text">
                  <strong [attr.lang]="row.language">{{ row.subject }}</strong>
                  <span class="red-meta">{{ documentLabel(row.document_id) }} ·
                    @if (row.recipient !== null) { <span lang="">{{ row.recipient }}</span> } @else { {{ t("address visible to owners and admins") }} } ·
                    {{ row.language === 'tr' ? 'Türkçe' : 'English' }} · {{ t("attempt") }} {{ row.attempt }} · {{ when(row.created_at) }} ·
                    {{ t(row.approved_by === 'you' ? 'approved by you' : 'approved by another member') }}</span>
                  <span class="red-state" [class.is-sent]="row.state === 'sent'" [class.is-problem]="row.state === 'failed' || row.state === 'unknown'">
                    {{ t(stateLabel(row.state)) }}@if (row.error_category) { — <span [attr.lang]="errorKnown(row.error_category) ? null : ''">{{ errorLabel(row.error_category) }}</span> }</span>
                </div>
                @if (row.can_resend && canSend()) {
                  <button type="button" class="secondary-button" [disabled]="busy()" (click)="startResend(row)">{{ t("Re-send") }}</button>
                }
              </li>
            }
          </ul>
          @if (hasMore()) { <p class="red-note">{{ t("Only the newest 50 emails are listed.") }}</p> }
        }
      }
      @if (status(); as message) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}</p>
      }
      @if (loadError()) {
        <button type="button" class="secondary-button" [disabled]="loading()" (click)="reload()">{{ t("Refresh log") }}</button>
      }
    </section>
  `,
  styles: `
    .red { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .red h2, .red h3 { margin: 0; }
    .red form { display: grid; gap: var(--space-3); }
    .red-note, .red-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .red-off, .red-mode { margin: 0; }
    .red-mode { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
    .red-disclosure { margin: 0; padding: var(--space-3); border-left: 4px solid var(--color-warning, var(--color-border));
      background: var(--color-surface-muted, transparent); font-size: var(--text-sm); }
    .red-field { display: grid; gap: var(--space-1); }
    .red-field label { font-weight: var(--weight-medium); }
    .red-field .field-help { margin: 0; }
    .red-preview { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-accent);
      border-radius: var(--radius-md); background: var(--color-accent-soft); min-width: 0; }
    .red-subject { margin: 0; overflow-wrap: anywhere; }
    .red-body { margin: 0; max-height: 24rem; overflow: auto; padding: var(--space-3); border: 1px solid var(--color-border);
      border-radius: var(--radius-sm, var(--radius-md)); background: var(--color-surface); color: var(--color-text);
      font-family: var(--font-mono, monospace); font-size: var(--text-sm); white-space: pre-wrap; overflow-wrap: anywhere; }
    .red-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .red-check input { margin-top: 0.2rem; }
    .red-log-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .red-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .red-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
      padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .red-text { display: grid; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
    .red-state { font-size: var(--text-sm); font-weight: var(--weight-medium); }
    .red-state.is-sent { color: var(--color-success, var(--color-text)); }
    .red-state.is-problem { color: var(--color-warning-text, var(--color-text)); }
    .red button { margin: 0; justify-self: start; }
    .red select, .red input[type="email"] { max-width: 100%; }
  `,
})
export class ReportEmailDeliveries {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** The project's report documents (newest first, at most 50), from the builder page. */
  readonly documents = input<ReportDocumentSummary[]>([]);

  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(emailTurkish, text) : text; }

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly enabled = signal(false);
  readonly canSend = signal(false);
  readonly disclosure = signal('');
  readonly deliveries = signal<ReportEmailDelivery[]>([]);
  readonly hasMore = signal(false);
  readonly documentId = signal(0);
  readonly recipient = signal('');
  readonly messageLanguage = signal<Language>('en');
  readonly resendOf = signal<number | null>(null);
  readonly shown = signal<Shown | null>(null);
  readonly acknowledged = signal(false);
  /** The digest the re-sent delivery was approved with; a re-send is offered only while the fresh preview still matches it. */
  private resendDigest = '';
  readonly resendMismatch = computed(() => {
    const current = this.shown();
    return !!current && current.resendOf !== null && current.preview.message_sha256 !== this.resendDigest;
  });
  private generation = 0;

  constructor(private readonly api: AccountApi) {
    effect(() => {
      const organizationId = this.organizationId(), projectId = this.projectId();
      untracked(() => void this.load(organizationId, projectId));
    });
  }

  day(value: string) {
    const day = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : day;
  }
  when(value: string) { return `${this.day(value)} ${value.slice(11, 16)} UTC`; }
  stateLabel(state: string) { return STATE_LABELS[state] ?? state; }
  errorKnown(code: string) { return code in ERROR_LABELS; }
  errorLabel(code: string) { return ERROR_LABELS[code] ? this.t(ERROR_LABELS[code]) : code; }
  inList(id: number) { return this.documents().some((row) => row.id === id); }
  documentLabel(id: number) {
    const item = this.documents().find((row) => row.id === id);
    return item ? item.title : `${this.t('document')} #${id}`;
  }

  /** Any change to what the message is for drops the preview and the acknowledgement: an approval covers that exact input only. */
  private dropPreview() { this.shown.set(null); this.acknowledged.set(false); }
  setDocument(id: number) { this.documentId.set(id); this.dropPreview(); }
  setRecipient(value: string) { this.recipient.set(value); this.dropPreview(); }
  setLanguage(value: string) { if (isLanguage(value)) { this.messageLanguage.set(value); this.dropPreview(); } }

  /** Refresh keeps the shown log, form and preview until the answer arrives (a preview costs budget); a failed refresh keeps them too. */
  async reload() { await this.load(this.organizationId(), this.projectId(), this.loaded()); }

  private async load(organizationId: number, projectId: number, refresh = false) {
    const generation = ++this.generation;
    this.loading.set(true); this.loadError.set(false);
    if (refresh) this.status.set(null);
    else {
      this.loaded.set(false); this.busy.set(false); this.deliveries.set([]); this.hasMore.set(false); this.cancelResend(); this.dropPreview();
      this.status.set(null);
      if (!this.documentId()) this.messageLanguage.set(this.uiLanguage());
    }
    try {
      const result = await this.api.projectReportDeliveries(organizationId, projectId);
      if (generation !== this.generation) return;
      const body = result.body;
      if (result.status !== 200 || body['method'] !== DELIVERY_METHOD || typeof body['enabled'] !== 'boolean'
          || typeof body['can_send'] !== 'boolean' || !Array.isArray(body['deliveries']) || body['deliveries'].length > 50
          || typeof body['has_more'] !== 'boolean' || typeof body['disclosure'] !== 'string' || !body['disclosure']) throw new Error();
      const rows = (body['deliveries'] as unknown[]).map(readReportEmailDelivery);
      if (rows.some((row) => row === null)) throw new Error();
      this.deliveries.set(rows as ReportEmailDelivery[]); this.hasMore.set(body['has_more']);
      this.enabled.set(body['enabled']); this.canSend.set(body['can_send']); this.disclosure.set(body['disclosure']);
      this.loaded.set(true);
      const resendOf = this.resendOf();
      if (resendOf !== null && !(rows as ReportEmailDelivery[]).some((row) => row.id === resendOf && row.can_resend)) this.cancelResend();
      if (!body['can_send']) this.dropPreview();
    } catch {
      if (generation !== this.generation) return;
      if (refresh) this.status.set({ kind: 'error', text: 'The email log could not be refreshed. The rows shown may be out of date.' });
      else this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  startResend(row: ReportEmailDelivery) {
    if (this.busy() || !row.can_resend || row.recipient === null || row.message_sha256 === null) return;
    this.status.set(null);
    this.documentId.set(row.document_id); this.recipient.set(row.recipient); this.messageLanguage.set(row.language);
    this.resendOf.set(row.id); this.resendDigest = row.message_sha256;
    this.dropPreview();
    void this.showPreview();
  }

  cancelResend() {
    if (this.resendOf() === null) return;
    this.resendOf.set(null); this.resendDigest = ''; this.dropPreview();
  }

  /** 403/404/409 drop the preview (it must be shown again); 429 and an unconfirmed answer keep it, since the same approval replays. */
  private refused(status: number, body: Record<string, unknown>) {
    if (status === 403 || status === 404 || status === 409) this.dropPreview();
    if (status === 403) this.status.set({ kind: 'error', text: 'Only organization owners and admins can preview and send report emails.' });
    else if (status === 404) this.status.set({ kind: 'error', text: 'This report document is unavailable for email, or the organization\'s plan no longer allows sending. Reload the page.' });
    else if (status === 409) {
      const errors = body['errors'], first = Array.isArray(errors) && isRecord(errors[0]) ? errors[0]['message'] : undefined;
      const known = typeof first === 'string' && Object.hasOwn(CONFLICTS, first) ? CONFLICTS[first] : undefined;
      this.status.set({ kind: 'error', text: known ?? 'The server refused this message. Preview it again before approving.' });
    } else if (status === 429) this.status.set({ kind: 'error', text: 'Too many report email requests. Try again later.' });
    else this.status.set({ kind: 'error', text: 'This request could not be confirmed. Refresh the log before approving again; repeating the same approval is safe.' });
  }

  async showPreview() {
    if (this.busy()) return;
    const documentId = this.documentId(), recipient = this.recipient().trim(), language = this.messageLanguage(), resendOf = this.resendOf();
    this.status.set(null); this.dropPreview();
    if (!isId(documentId) || (resendOf === null && !this.inList(documentId))) { this.status.set({ kind: 'error', text: 'Choose a report document.' }); return; }
    if (!recipient || recipient.length > 254 || !EMAIL.test(recipient)) { this.status.set({ kind: 'error', text: 'Enter the recipient as an email address.' }); return; }
    const generation = this.generation;
    this.busy.set(true);
    try {
      const result = await this.api.previewProjectReportDelivery(this.organizationId(), this.projectId(),
        { document_id: documentId, recipient, language });
      if (generation !== this.generation) return;
      if (result.status !== 200) { this.refused(result.status, result.body); return; }
      const preview = readReportEmailPreview(result.body);
      if (!preview || preview.recipient !== recipient.toLowerCase() || preview.language !== language) throw new Error();
      // The form may have changed while the preview was on its way; a preview for other input is never shown.
      if (this.documentId() !== documentId || this.recipient().trim() !== recipient || this.messageLanguage() !== language
          || this.resendOf() !== resendOf) return;
      this.shown.set({ documentId, recipient: preview.recipient, language, resendOf, preview });
    } catch {
      if (generation === this.generation) this.refused(0, {});
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async approve() {
    const current = this.shown();
    if (this.busy() || !current || this.resendMismatch() || !current.preview.enabled) return;
    if (!this.acknowledged()) { this.status.set({ kind: 'error', text: 'Confirm that you approve this exact message and that it leaves the organization.' }); return; }
    const generation = this.generation;
    this.busy.set(true); this.status.set(null);
    const command: Record<string, unknown> = { document_id: current.documentId, recipient: current.recipient, language: current.language,
      message_sha256: current.preview.message_sha256, acknowledge_external_delivery: true };
    if (current.resendOf !== null) command['resend_of'] = current.resendOf;
    try {
      const result = await this.api.approveProjectReportDelivery(this.organizationId(), this.projectId(), command);
      if (generation !== this.generation) return;
      if (result.status !== 202) { this.refused(result.status, result.body); return; }
      const row = readReportEmailDelivery(result.body['delivery']);
      if (!row || row.document_id !== current.documentId || row.recipient !== current.recipient || row.language !== current.language
          || row.message_sha256 !== current.preview.message_sha256
          || (current.resendOf !== null && row.retry_of !== current.resendOf)) throw new Error();
      this.deliveries.update((rows) => [row, ...rows.filter((item) => item.id !== row.id)
        .map((item) => item.id === current.resendOf ? { ...item, can_resend: false } : item)].slice(0, 50));
      this.resendOf.set(null); this.resendDigest = ''; this.dropPreview();
      this.status.set({ kind: 'success', text: this.outcome(row) });
    } catch {
      if (generation === this.generation) this.refused(0, {});
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  /** A 202 is "approved", and the same approval again returns the delivery it already made, in whatever state it is now. */
  private outcome(row: ReportEmailDelivery) {
    if (row.state === 'sent') return 'This exact message was already accepted by the mail server for this address; it was not sent again.';
    if (row.state === 'failed' || row.state === 'unknown') {
      return row.can_resend ? 'This exact message was already approved and its delivery did not succeed; nothing new was sent. Use Re-send on that row.'
        : 'This exact message was already approved and its delivery did not succeed; nothing new was sent. It was already re-sent: see its later attempt in the log.';
    }
    if (row.state === 'sending') return 'This exact message is already being handed to the mail server. Refresh the log for the outcome.';
    return 'Approved. The platform sends it once within a few minutes; refresh the log for the outcome. An approval not sent within 5 minutes is dropped, never sent late.';
  }
}

const emailTurkish: Readonly<Record<string, string>> = {
  "Report emails": "Rapor e-postaları",
  "Loading the email log.": "E-posta kaydı yükleniyor.",
  "The email log is unavailable right now. Try again later.": "E-posta kaydı şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "An email carries one frozen report document as plain text: figures, dates, evidence labels and limits, with no link or attachment. A person approves each exact message before it is sent, once.": "Bir e-posta, dondurulmuş tek bir rapor belgesini düz metin olarak taşır: rakamlar, tarihler, kanıt etiketleri ve sınırlar; bağlantı veya ek yoktur. Her mesajın tam metnini gönderilmeden önce bir kişi onaylar ve mesaj bir kez gönderilir.",
  "Report email is off on this platform until it is configured. You can preview a message, but it cannot be approved or sent.": "Rapor e-postası, yapılandırılana kadar bu platformda kapalıdır. Bir mesajı önizleyebilirsiniz, ancak onaylanamaz veya gönderilemez.",
  "Report emails are previewed, approved and re-sent by owners and admins of this organization. Addresses are shown only to them.": "Rapor e-postalarını bu kuruluşun sahipleri ve yöneticileri önizler, onaylar ve yeniden gönderir. Adresler yalnızca onlara gösterilir.",
  "No report document to email yet": "E-postayla gönderilecek rapor belgesi henüz yok",
  "Create a report document first. The email shows that document's frozen figures.": "Önce bir rapor belgesi oluşturun. E-posta, o belgenin dondurulmuş rakamlarını gösterir.",
  "Re-sending delivery": "Yeniden gönderilen teslimat",
  "Its document, address and language are fixed; cancel to write a new email.": "Belgesi, adresi ve dili sabittir; yeni bir e-posta yazmak için iptal edin.",
  "Cancel re-send": "Yeniden göndermeyi iptal et",
  "Report document": "Rapor belgesi",
  "Choose a document": "Bir belge seçin",
  "document": "belge",
  "Recipient (email)": "Alıcı (e-posta)",
  "One external address per email. It is checked against addresses that bounced or complained before.": "Her e-posta için tek bir dış adres. Adres, daha önce geri dönen veya şikâyet eden adreslerle karşılaştırılır.",
  "Message language": "Mesaj dili",
  "Working…": "İşleniyor…",
  "Preview the message": "Mesajı önizle",
  "Message preview": "Mesaj önizlemesi",
  "Exactly this message will be sent": "Tam olarak bu mesaj gönderilecek",
  "To": "Alıcı",
  "bytes": "bayt",
  "includes the approved AI summary": "onaylı yapay zekâ özetini içerir",
  "no AI summary": "yapay zekâ özeti yok",
  "Message body": "Mesaj gövdesi",
  "This message is no longer the one that was approved (an AI summary may have been approved or withdrawn since), so it cannot be re-sent as that delivery. Cancel the re-send and send it as a new email instead.": "Bu mesaj artık onaylanan mesaj değil (o zamandan beri bir yapay zekâ özeti onaylanmış veya geri çekilmiş olabilir), bu yüzden o teslimat olarak yeniden gönderilemez. Yeniden göndermeyi iptal edin ve yeni bir e-posta olarak gönderin.",
  "Report email is off on this platform until it is configured, so this message cannot be approved.": "Rapor e-postası, yapılandırılana kadar bu platformda kapalıdır; bu yüzden bu mesaj onaylanamaz.",
  "I approve this exact message for this address. I understand it leaves the organization, the recipient can forward it and a sent email cannot be recalled.": "Bu adres için tam olarak bu mesajı onaylıyorum. Mesajın kuruluştan çıktığını, alıcının onu iletebileceğini ve gönderilmiş bir e-postanın geri alınamayacağını anlıyorum.",
  "Approve and send": "Onayla ve gönder",
  "Approve and re-send": "Onayla ve yeniden gönder",
  "Delivery log": "Teslimat kaydı",
  "Refresh log": "Kaydı yenile",
  "No report emails yet": "Henüz rapor e-postası yok",
  "Approved emails appear here with their outcome. The message body is never listed again.": "Onaylanan e-postalar sonuçlarıyla burada görünür. Mesaj gövdesi bir daha listelenmez.",
  "address visible to owners and admins": "adres yalnızca sahiplere ve yöneticilere görünür",
  "attempt": "deneme",
  "approved by you": "sizin onayınızla",
  "approved by another member": "başka bir üyenin onayıyla",
  "Re-send": "Yeniden gönder",
  "Only the newest 50 emails are listed.": "Yalnızca en yeni 50 e-posta listelenir.",
  "Approved, not sent yet": "Onaylandı, henüz gönderilmedi",
  "Handed to the mail server, awaiting the result": "Posta sunucusuna iletildi, sonuç bekleniyor",
  "Accepted by the mail server": "Posta sunucusu kabul etti",
  "Not sent": "Gönderilmedi",
  "Outcome unknown, never re-sent automatically": "Sonuç bilinmiyor, asla otomatik yeniden gönderilmez",
  "report email was switched off before sending": "rapor e-postası gönderimden önce kapatıldı",
  "the approver is no longer an owner or admin, or the plan no longer allows it": "onaylayan artık sahip veya yönetici değil ya da plan artık buna izin vermiyor",
  "this address cannot receive email": "bu adres e-posta alamaz",
  "the stored message no longer matched its approval": "kayıtlı mesaj artık onayıyla eşleşmiyordu",
  "the approval was not sent within 5 minutes and was dropped": "onay 5 dakika içinde gönderilmediği için düşürüldü",
  "the organization was closed": "kuruluş kapatıldı",
  "the mail server did not confirm the message": "posta sunucusu mesajı doğrulamadı",
  "the sending worker stopped before the result was known": "gönderen işlem, sonuç bilinmeden durdu",
  "The message changed since the preview (for example an AI summary was approved or withdrawn). Preview it again.": "Mesaj önizlemeden sonra değişti (örneğin bir yapay zekâ özeti onaylandı veya geri çekildi). Yeniden önizleyin.",
  "Report email is off on this platform until it is configured.": "Rapor e-postası, yapılandırılana kadar bu platformda kapalıdır.",
  "This address cannot receive email (it bounced or complained before).": "Bu adres e-posta alamaz (daha önce geri döndü veya şikâyet etti).",
  "This project reached its limit of 50 report emails in 24 hours.": "Bu proje 24 saatte 50 rapor e-postası sınırına ulaştı.",
  "Only a failed or unknown delivery of this exact message can be re-sent, once.": "Yalnızca tam olarak bu mesajın başarısız veya sonucu bilinmeyen bir teslimatı, bir kez yeniden gönderilebilir.",
  "Enter the recipient as an email address.": "Alıcıyı e-posta adresi olarak girin.",
  "Only organization owners and admins can preview and send report emails.": "Rapor e-postalarını yalnızca kuruluş sahipleri ve yöneticileri önizleyip gönderebilir.",
  "This report document is unavailable for email, or the organization's plan no longer allows sending. Reload the page.": "Bu rapor belgesi e-posta için kullanılamıyor ya da kuruluşun planı artık göndermeye izin vermiyor. Sayfayı yeniden yükleyin.",
  "The server refused this message. Preview it again before approving.": "Sunucu bu mesajı reddetti. Onaylamadan önce yeniden önizleyin.",
  "Too many report email requests. Try again later.": "Çok fazla rapor e-postası isteği. Daha sonra tekrar deneyin.",
  "This request could not be confirmed. Refresh the log before approving again; repeating the same approval is safe.": "Bu istek doğrulanamadı. Yeniden onaylamadan önce kaydı yenileyin; aynı onayı tekrarlamak güvenlidir.",
  "Choose a report document.": "Bir rapor belgesi seçin.",
  "Confirm that you approve this exact message and that it leaves the organization.": "Tam olarak bu mesajı onayladığınızı ve mesajın kuruluştan çıktığını onaylayın.",
  "This exact message was already accepted by the mail server for this address; it was not sent again.": "Tam olarak bu mesaj bu adres için posta sunucusu tarafından zaten kabul edildi; yeniden gönderilmedi.",
  "This exact message was already approved and its delivery did not succeed; nothing new was sent. Use Re-send on that row.": "Tam olarak bu mesaj zaten onaylanmıştı ve teslimatı başarılı olmadı; yeni bir şey gönderilmedi. O satırdaki Yeniden gönder'i kullanın.",
  "This exact message was already approved and its delivery did not succeed; nothing new was sent. It was already re-sent: see its later attempt in the log.": "Tam olarak bu mesaj zaten onaylanmıştı ve teslimatı başarılı olmadı; yeni bir şey gönderilmedi. Zaten yeniden gönderildi: kayıttaki sonraki denemesine bakın.",
  "The email log could not be refreshed. The rows shown may be out of date.": "E-posta kaydı yenilenemedi. Gösterilen satırlar güncel olmayabilir.",
  "This exact message is already being handed to the mail server. Refresh the log for the outcome.": "Tam olarak bu mesaj şu anda posta sunucusuna iletiliyor. Sonuç için kaydı yenileyin.",
  "Approved. The platform sends it once within a few minutes; refresh the log for the outcome. An approval not sent within 5 minutes is dropped, never sent late.": "Onaylandı. Platform mesajı birkaç dakika içinde bir kez gönderir; sonuç için kaydı yenileyin. 5 dakika içinde gönderilmeyen bir onay düşürülür, asla geç gönderilmez.",
};
