import { Component, computed, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { modelRecommendation } from '../model-recommendations';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { ReportDocumentSummary } from './report-document-view';
import { UsageEstimateLine } from './usage-forecast';

const SUMMARY_METHOD = 'report-summary-v1';
const DRAFT_METHOD = 'report-summary-draft-v1';
const SHA256 = /^[0-9a-f]{64}$/;
const COST = /^\d{1,3}(?:\.\d{1,6})?$/;
const LANGUAGES = ['en', 'tr'] as const;
const STATES = ['drafted', 'approved', 'rejected', 'withdrawn'] as const;
const JOB_STATUSES = ['queued', 'running', 'waiting_provider', 'succeeded', 'failed', 'cancelled', 'partially_succeeded'] as const;
const TOKENS = { min: 256, max: 4096 };
const WHO = ['you', 'another_member'] as const;

type Language = (typeof LANGUAGES)[number];
type Who = (typeof WHO)[number] | null;
type Decision = 'approve' | 'reject' | 'withdraw';
export type ReportSummarySentence = { widget: number; section_label: string; text: string };
export type ReportSummary = {
  id: number; document_id: number; language: Language; state: (typeof STATES)[number]; sentences: ReportSummarySentence[];
  sentences_sha256: string; dropped: Record<string, number>; reviewed_by: Who; reviewed_at: string | null;
  withdrawn_by: Who; withdrawn_at: string | null; created_at: string;
};
export type ReportSummaryDraft = {
  id: number; document_id: number; language: Language; status: (typeof JOB_STATUSES)[number]; error_category: string;
  summary_id: number | null; requested_by: Who; created_at: string;
};
type Model = { id: number; provider_id: number; name: string; max_output_tokens: number | null };
type Account = { id: number; provider_id: number; label: string; source: string };
type Status = { kind: 'success' | 'error'; text: string } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
const isLanguage = (value: unknown): value is Language => (LANGUAGES as readonly unknown[]).includes(value);
const isWho = (value: unknown): value is Who => value === null || (WHO as readonly unknown[]).includes(value);
const optionalTime = (value: unknown) => value === null || isTime(value);

function readSentence(value: unknown): ReportSummarySentence | null {
  if (!isRecord(value) || !isId(value['widget']) || typeof value['section_label'] !== 'string' || !value['section_label']
      || typeof value['text'] !== 'string' || !value['text']) return null;
  return { widget: value['widget'], section_label: value['section_label'], text: value['text'] };
}

/** Strict reading of one summary row; a row with a malformed sentence, digest, count or review record is null. */
export function readReportSummary(value: unknown): ReportSummary | null {
  if (!isRecord(value)) return null;
  const sentences = value['sentences'], dropped = value['dropped'], state = value['state'];
  if (!isId(value['id']) || !isId(value['document_id']) || !isLanguage(value['language']) || !(STATES as readonly unknown[]).includes(state)
      || !Array.isArray(sentences) || sentences.length > 8 || typeof value['sentences_sha256'] !== 'string' || !SHA256.test(value['sentences_sha256'])
      || !isRecord(dropped) || !Object.values(dropped).every((count) => Number.isSafeInteger(count) && (count as number) >= 0)
      || !isWho(value['reviewed_by']) || !optionalTime(value['reviewed_at']) || !isWho(value['withdrawn_by'])
      || !optionalTime(value['withdrawn_at']) || !isTime(value['created_at'])) return null;
  // A reviewed state carries its review record and a withdrawal its own; a draft carries neither.
  const reviewed = value['reviewed_at'] !== null, withdrawn = value['withdrawn_at'] !== null;
  if (reviewed !== (state !== 'drafted') || withdrawn !== (state === 'withdrawn')) return null;
  const read = sentences.map(readSentence);
  if (read.some((row) => row === null)) return null;
  return { ...(value as unknown as ReportSummary), sentences: read as ReportSummarySentence[], dropped: dropped as Record<string, number> };
}

/** Strict reading of one draft job row (never its model, account, budget or prompt). */
export function readReportSummaryDraft(value: unknown): ReportSummaryDraft | null {
  if (!isRecord(value)) return null;
  if (!isId(value['id']) || !isId(value['document_id']) || !isLanguage(value['language'])
      || !(JOB_STATUSES as readonly unknown[]).includes(value['status']) || typeof value['error_category'] !== 'string'
      || (value['summary_id'] !== null && !isId(value['summary_id'])) || !isWho(value['requested_by']) || !isTime(value['created_at'])) return null;
  return value as unknown as ReportSummaryDraft;
}

const STATE_LABELS: Readonly<Record<string, string>> = {
  drafted: 'Draft, waiting for an owner or admin',
  approved: 'Approved: joins later emails of this report in its language',
  rejected: 'Rejected, never sent',
  withdrawn: 'Withdrawn: joins no new email',
};
const JOB_LABELS: Readonly<Record<string, string>> = {
  queued: 'Queued', running: 'Running', waiting_provider: 'Waiting for the provider', succeeded: 'Draft stored',
  failed: 'Failed', cancelled: 'Cancelled', partially_succeeded: 'Partly finished',
};
const ERROR_LABELS: Readonly<Record<string, string>> = {
  summary_output_invalid: 'no drafted sentence passed the checks (or the answer had the wrong shape), so no draft was stored',
  malformed_response: 'the model answer did not match the required format',
  request_outcome_unknown: 'the outcome of the model request is unknown; it is never requested again automatically',
  credential_unavailable: 'the provider account key is unavailable',
  actor_revoked: 'the requester is no longer an owner or admin, or the plan no longer allows it',
  proposal_selection_changed: 'the report, model, account or an open summary changed after the request, so it was cancelled',
  cancelled: 'it was cancelled',
  handler_failed: 'the draft job stopped with an internal error',
};
const DROP_LABELS: Readonly<Record<string, string>> = {
  unknown_widget: 'cited no existing section',
  text_refused: 'refused text (a link, an address or markup)',
  number_not_in_widget: 'used a number or date its section does not show',
  over_limit: 'over the limit of 8 sentences',
};
/** Kernel 409 texts are platform-written; the ones the page can explain are mapped, any other 409 gets a generic text. */
const QUEUE_CONFLICTS: Readonly<Record<string, string>> = {
  'Choose a report of this project.': 'Choose a report document of this project.',
  'Report summaries need a standard-access structured-output model.': 'Choose a standard-access model with structured output.',
};
const CODE_CONFLICTS: Readonly<Record<string, string>> = {
  summary_open: 'This report already has an open summary in that language. Approve, reject or withdraw it first.',
  summary_in_flight: 'A draft for this report and language is already running. Refresh to follow it.',
};
const DECISION_STATES: Readonly<Record<Decision, { from: string; to: string }>> = {
  approve: { from: 'drafted', to: 'approved' }, reject: { from: 'drafted', to: 'rejected' }, withdraw: { from: 'approved', to: 'withdrawn' },
};
const DECIDED: Readonly<Record<Decision, string>> = {
  approve: 'Summary approved. It joins every later email of this report in its language. An email preview shown before is out of date: preview the email again before approving it.',
  reject: 'Draft rejected. It never joins an email, and a new draft can be requested for this report and language.',
  withdraw: 'Summary withdrawn. It joins no new email; an email approved in the last few minutes still sends the text that was approved with it. Preview the email again before approving a new one.',
};

/**
 * C10.4e2: AI report summaries. Any member reads the summaries (each sentence with the report section it cites, refused
 * sentences only counted) and the draft requests. An owner or admin requests a draft from a priced standard-access model
 * with structured output, then approves or rejects the exact shown sentences, or withdraws an approved summary. Code checks
 * every sentence against its cited section; nothing joins an email until a person approves it, and nothing here sends anything.
 */
@Component({
  selector: 'app-report-summaries', imports: [UsageEstimateLine],
  template: `
    <section [attr.lang]="uiLanguage()" class="rs" aria-labelledby="rs-heading">
      <h2 id="rs-heading">{{ t("AI report summaries") }}</h2>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading report summaries.") }}</p> }
      @if (loadError()) { <p role="alert" class="alert alert-warning">{{ t("Report summaries are unavailable right now. Try again later.") }}</p> }
      @if (loaded()) {
        <p class="rs-note">{{ t("An AI model can draft a short summary of one report document. Each sentence cites one section of the report, and code refuses sentences with numbers or dates that section does not show. A draft joins report emails only after an owner or admin approves its exact sentences.") }}</p>
        @if (rules().length) {
          <ul class="rs-rules">
            @for (rule of rules(); track $index) { <li [attr.lang]="ruleKnown(rule) ? null : 'en'">{{ t(rule) }}</li> }
          </ul>
        }
        @if (!canReview()) {
          <p class="rs-note">{{ t("Summaries are requested, approved, rejected and withdrawn by owners and admins of this organization. You can read them here.") }}</p>
        } @else if (!documents().length) {
          <div class="empty-state">
            <strong>{{ t("No report document to summarize yet") }}</strong>
            <p>{{ t("Create a report document first. A summary is drafted from that document's frozen sections.") }}</p>
          </div>
        } @else if (pickerError()) {
          <p role="alert" class="alert alert-warning">{{ t("The list of AI models is unavailable right now, so a draft cannot be requested. Refresh to try again.") }}</p>
        } @else if (!models().length || !accounts().length) {
          <p class="alert alert-info">{{ t("AI summaries are off until a standard-access model with structured output and verified prices, and a matching provider account, are configured.") }}</p>
        } @else {
          <form (submit)="$event.preventDefault(); requestDraft()" novalidate>
            <fieldset [disabled]="busy()">
              <legend>{{ t("Request a draft") }}</legend>
              <div class="rs-field">
                <label for="rs-document">{{ t("Report document") }}</label>
                <select id="rs-document" lang="" (change)="setDocument(+$any($event.target).value)">
                  <option value="0" [selected]="documentId() === 0">{{ t("Choose a document") }}</option>
                  @for (item of documents(); track item.id) {
                    <option [value]="item.id" [selected]="documentId() === item.id">{{ item.title }} — {{ day(item.created_at) }}</option>
                  }
                </select>
              </div>
              <div class="rs-field">
                <label for="rs-language">{{ t("Summary language") }}</label>
                <select id="rs-language" aria-describedby="rs-language-help" (change)="setLanguage($any($event.target).value)">
                  <option value="en" [selected]="summaryLanguage() === 'en'" lang="en">English</option>
                  <option value="tr" [selected]="summaryLanguage() === 'tr'" lang="tr">Türkçe</option>
                </select>
                <p id="rs-language-help" class="field-help">{{ t("A summary joins only emails in its own language.") }}</p>
              </div>
              @if (openFor()) {
                <p class="alert alert-info rs-open">{{ t("This report already has an open summary in that language. Approve, reject or withdraw it below before requesting another.") }}</p>
              }
              <div class="rs-field">
                <label for="rs-model">{{ t("Model (structured output, standard access)") }}</label>
                <select id="rs-model" lang="" aria-describedby="rs-model-help" (change)="setModel(+$any($event.target).value)">
                  <option value="0" [selected]="modelId() === 0">{{ t("Choose a model") }}</option>
                  @for (row of models(); track row.id) { <option [value]="row.id" [selected]="modelId() === row.id">{{ row.name }}</option> }
                </select>
                <p id="rs-model-help" class="field-help">{{ advice() }}</p>
              </div>
              <div class="rs-field">
                <label for="rs-account">{{ t("Matching account") }}</label>
                <select id="rs-account" lang="" (change)="setAccount(+$any($event.target).value)">
                  <option value="0" [selected]="accountId() === 0">{{ t("Choose an account") }}</option>
                  @for (row of matchingAccounts(); track row.id) {
                    <option [value]="row.id" [selected]="accountId() === row.id">{{ row.label }} ({{ row.source }})</option>
                  }
                </select>
              </div>
              <div class="rs-field">
                <label for="rs-tokens">{{ t("Output-token ceiling (256–4,096)") }}</label>
                <input id="rs-tokens" type="number" inputmode="numeric" min="256" max="4096" step="1" [value]="tokens()"
                  (input)="setTokens($any($event.target).value)">
              </div>
              <div class="rs-field">
                <label for="rs-cost">{{ t("Maximum cost in USD (an estimated ceiling, not an invoice)") }}</label>
                <input id="rs-cost" inputmode="decimal" maxlength="10" autocomplete="off" aria-describedby="rs-cost-help" [value]="cost()"
                  (input)="setCost($any($event.target).value)">
                <p id="rs-cost-help" class="field-help">{{ t("Above 0 and at most 100, for example 0.50.") }}</p>
              </div>
              <label class="rs-check"><input type="checkbox" [checked]="permission()" (change)="setPermission($any($event.target).checked)">
                <span>{{ t("I allow this report's sections (section kinds, dates, evidence labels, figures, comparisons and limitations) to be sent to this model. No crawled text, URL, title or organization name is sent.") }}</span></label>
              <div id="rs-usage-check">
                <app-usage-estimate [organizationId]="organizationId()" [projectId]="projectId()" [language]="uiLanguage()"
                  handler="draft_report_summary" [jobInput]="summaryEstimateInput()" />
              </div>
              <button type="submit" class="primary-button" aria-describedby="rs-usage-check" [disabled]="busy() || loading()">{{ t(busy() ? 'Working…' : 'Request a draft (uses one AI unit)') }}</button>
            </fieldset>
          </form>
        }

        <div class="rs-head">
          <h3>{{ t("Summaries") }}</h3>
          <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Refresh") }}</button>
        </div>
        @if (!summaries().length) {
          <div class="empty-state">
            <strong>{{ t("No summaries yet") }}</strong>
            <p>{{ t("A finished draft appears here with the sentences that passed the checks. Refused sentences are only counted.") }}</p>
          </div>
        } @else {
          <ul class="rs-list">
            @for (row of summaries(); track row.id) {
              <li [class.is-approved]="row.state === 'approved'">
                <div class="rs-row-head">
                  <strong>{{ t("Summary") }} #{{ row.id }} · <span lang="">{{ documentLabel(row.document_id) }}</span></strong>
                  <span class="rs-meta">{{ row.language === 'tr' ? 'Türkçe' : 'English' }} · {{ when(row.created_at) }}
                    @if (row.reviewed_by) { · {{ t(row.state === 'rejected' ? (row.reviewed_by === 'you' ? 'rejected by you' : 'rejected by another member') : (row.reviewed_by === 'you' ? 'approved by you' : 'approved by another member')) }} }
                    @if (row.withdrawn_by) { · {{ t(row.withdrawn_by === 'you' ? 'withdrawn by you' : 'withdrawn by another member') }} }</span>
                  <span class="rs-state" [class.is-approved]="row.state === 'approved'" [class.is-closed]="row.state === 'rejected' || row.state === 'withdrawn'">{{ t(stateLabel(row.state)) }}</span>
                </div>
                @if (row.sentences.length) {
                  <ol class="rs-sentences">
                    @for (sentence of row.sentences; track $index) {
                      <li><span class="rs-cite">{{ t("Section") }} {{ sentence.widget }}: <span [attr.lang]="row.language">{{ sentence.section_label }}</span></span>
                        <span class="rs-text" [attr.lang]="row.language">{{ sentence.text }}</span></li>
                    }
                  </ol>
                } @else { <p class="rs-meta">{{ t("No sentence is stored for this summary.") }}</p> }
                @if (droppedList(row).length) {
                  <p class="rs-meta">{{ t("Sentences refused by the checks:") }}
                    @for (item of droppedList(row); track item.reason; let last = $last) {
                      {{ item.count }} <span [attr.lang]="item.known ? null : ''">{{ item.label }}</span>{{ last ? '' : ', ' }}
                    }</p>
                }
                @if (canReview() && (row.state === 'drafted' || row.state === 'approved')) {
                  @if (confirming()?.id === row.id) {
                    <div class="rs-confirm" role="group" [attr.aria-label]="t('Confirm the review')">
                      <p>{{ t(confirmText(confirming()!.decision)) }}</p>
                      <div class="rs-actions">
                        <button type="button" class="primary-button" [id]="'rs-confirm-' + row.id" [disabled]="busy() || loading()" (click)="review(row)">{{ t(confirmLabel(confirming()!.decision)) }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancelReview(row.id)">{{ t("Cancel") }}</button>
                      </div>
                    </div>
                  } @else {
                    <div class="rs-actions">
                      @if (row.state === 'drafted') {
                        <button type="button" class="secondary-button" [id]="'rs-action-' + row.id" [disabled]="busy() || loading() || !row.sentences.length" (click)="ask(row, 'approve')">{{ t("Approve…") }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="ask(row, 'reject')">{{ t("Reject…") }}</button>
                      } @else {
                        <button type="button" class="secondary-button" [id]="'rs-action-' + row.id" [disabled]="busy() || loading()" (click)="ask(row, 'withdraw')">{{ t("Withdraw…") }}</button>
                      }
                    </div>
                  }
                }
              </li>
            }
          </ul>
          @if (hasMore()) { <p class="rs-note">{{ t("Only the newest 50 summaries are listed.") }}</p> }
        }

        <h3>{{ t("Draft requests") }}</h3>
        @if (!drafts().length) {
          <p class="rs-meta">{{ t("No draft request yet.") }}</p>
        } @else {
          <ul class="rs-drafts">
            @for (job of drafts(); track job.id) {
              <li>
                <span class="rs-job-title">{{ t("Request") }} #{{ job.id }}</span>
                <span class="rs-job-state" [class.is-done]="job.status === 'succeeded'" [class.is-problem]="job.status === 'failed' || job.status === 'cancelled'">{{ t(jobLabel(job.status)) }}</span>
                <span class="rs-meta"><span lang="">{{ documentLabel(job.document_id) }}</span> · {{ job.language === 'tr' ? 'Türkçe' : 'English' }} · {{ when(job.created_at) }}
                  @if (job.requested_by) { · {{ t(job.requested_by === 'you' ? 'requested by you' : 'requested by another member') }} }
                  @if (job.summary_id) { · {{ t("summary") }} #{{ job.summary_id }} }</span>
                @if (job.error_category) {
                  <span class="rs-meta">— <span [attr.lang]="errorKnown(job.error_category) ? null : ''">{{ errorLabel(job.error_category) }}</span></span>
                }
              </li>
            }
          </ul>
          @if (draftsHasMore()) { <p class="rs-note">{{ t("Only the newest 50 draft requests are listed.") }}</p> }
        }
      }
      @if (status(); as message) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}</p>
      }
      @if (loadError()) {
        <button type="button" class="secondary-button" [disabled]="loading()" (click)="reload()">{{ t("Refresh") }}</button>
      }
    </section>
  `,
  styles: `
    .rs { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); min-width: 0; }
    .rs h2, .rs h3 { margin: 0; }
    .rs-note, .rs-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rs-rules { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-4); color: var(--color-text-muted); font-size: var(--text-sm); }
    .rs fieldset { display: grid; gap: var(--space-3); min-width: 0; margin: 0; padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface-muted, transparent); }
    .rs legend { padding: 0 var(--space-1); font-weight: var(--weight-semibold); }
    .rs-field { display: grid; gap: var(--space-1); }
    .rs-field label { font-weight: var(--weight-medium); }
    .rs-field .field-help, .rs-open { margin: 0; }
    .rs select, .rs input:not([type="checkbox"]) { width: min(100%, 36rem); max-width: 100%; }
    .rs-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .rs-check input { margin-top: 0.2rem; }
    .rs-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .rs-list, .rs-drafts { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .rs-list > li { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); overflow-wrap: anywhere; }
    .rs-list > li.is-approved { border-color: var(--color-accent); background: var(--color-accent-soft); }
    .rs-row-head { display: grid; gap: 0.125rem; }
    .rs-state, .rs-job-state { font-size: var(--text-sm); font-weight: var(--weight-medium); }
    .rs-state.is-approved, .rs-job-state.is-done { color: var(--color-success, var(--color-text)); }
    .rs-state.is-closed { color: var(--color-text-muted); }
    .rs-job-state.is-problem { color: var(--color-warning-text, var(--color-text)); }
    .rs-sentences { display: grid; gap: var(--space-2); margin: 0; padding-inline-start: var(--space-4); }
    .rs-sentences li { display: grid; gap: 0.125rem; }
    .rs-cite { color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-medium); }
    .rs-confirm { display: grid; gap: var(--space-2); padding: var(--space-3); border-inline-start: 4px solid var(--color-accent);
      background: var(--color-surface); }
    .rs-confirm p { margin: 0; font-size: var(--text-sm); }
    .rs-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .rs-drafts li { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-3); padding: var(--space-2) var(--space-3);
      border: 1px solid var(--color-border); border-radius: var(--radius-md); overflow-wrap: anywhere; }
    .rs-job-title { font-weight: var(--weight-semibold); }
    .rs button { margin: 0; justify-self: start; }
  `,
})
export class ReportSummaries {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** The project's report documents (newest first, at most 50), from the builder page. */
  readonly documents = input<ReportDocumentSummary[]>([]);

  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(summaryTurkish, text) : text; }
  advice() { return modelRecommendation('reportSummary', this.uiLanguage()); }

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly canReview = signal(false);
  readonly rules = signal<string[]>([]);
  readonly summaries = signal<ReportSummary[]>([]);
  readonly hasMore = signal(false);
  readonly drafts = signal<ReportSummaryDraft[]>([]);
  readonly draftsHasMore = signal(false);
  readonly models = signal<Model[]>([]);
  readonly accounts = signal<Account[]>([]);
  readonly pickerError = signal(false);
  readonly documentId = signal(0);
  readonly summaryLanguage = signal<Language>('en');
  readonly modelId = signal(0);
  readonly accountId = signal(0);
  readonly tokens = signal('1024');
  readonly cost = signal('');
  readonly permission = signal(false);
  readonly confirming = signal<{ id: number; decision: Decision } | null>(null);
  readonly matchingAccounts = computed(() => {
    const model = this.models().find((row) => row.id === this.modelId());
    return model ? this.accounts().filter((row) => row.provider_id === model.provider_id) : [];
  });
  readonly openFor = computed(() => this.summaries().some((row) => row.document_id === this.documentId()
    && row.language === this.summaryLanguage() && (row.state === 'drafted' || row.state === 'approved')));
  /** One idempotency key per request input, kept only across an unconfirmed answer so that repeating it replays the same job. */
  private draftKey = '';
  private draftKeyInput = '';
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
  ruleKnown(rule: string) { return this.uiLanguage() === 'en' || Object.hasOwn(summaryTurkish, rule); }
  stateLabel(state: string) { return STATE_LABELS[state] ?? state; }
  jobLabel(status: string) { return JOB_LABELS[status] ?? status; }
  errorKnown(code: string) { return code in ERROR_LABELS; }
  errorLabel(code: string) { return ERROR_LABELS[code] ? this.t(ERROR_LABELS[code]) : code; }
  droppedList(row: ReportSummary) {
    return Object.entries(row.dropped).filter(([, count]) => count > 0)
      .map(([reason, count]) => ({ reason, count, known: reason in DROP_LABELS, label: DROP_LABELS[reason] ? this.t(DROP_LABELS[reason]) : reason }));
  }
  documentLabel(id: number) {
    const item = this.documents().find((row) => row.id === id);
    return item ? item.title : `${this.t('document')} #${id}`;
  }
  confirmText(decision: Decision) {
    if (decision === 'approve') return 'Approve exactly these sentences? The summary then joins every later email of this report in its language, labelled as drafted by AI and approved by a member. Each email is still previewed and approved on its own.';
    if (decision === 'reject') return 'Reject this draft? It never joins an email, and it cannot be approved later.';
    return 'Withdraw this summary? It joins no new email and cannot be approved again. An email already approved in the last few minutes still sends the text it was approved with.';
  }
  confirmLabel(decision: Decision) {
    return decision === 'approve' ? 'Approve these sentences' : decision === 'reject' ? 'Reject the draft' : 'Withdraw the summary';
  }

  setDocument(id: number) { this.documentId.set(id); }
  setLanguage(value: string) { if (isLanguage(value)) this.summaryLanguage.set(value); }
  setModel(id: number) {
    this.modelId.set(id);
    if (!this.matchingAccounts().some((row) => row.id === this.accountId())) this.accountId.set(0);
  }
  setAccount(id: number) { this.accountId.set(id); }
  setTokens(value: string) { this.tokens.set(value); }
  setCost(value: string) { this.cost.set(value); }
  setPermission(value: boolean) { this.permission.set(value); }

  /** Refresh keeps the shown rows and the form until the answer arrives; a failed refresh keeps them too. */
  async reload() { await this.load(this.organizationId(), this.projectId(), this.loaded()); }

  private readList(body: Record<string, unknown>) {
    if (body['method'] !== SUMMARY_METHOD || body['draft_method'] !== DRAFT_METHOD || typeof body['can_review'] !== 'boolean'
        || !Array.isArray(body['rules']) || !body['rules'].every((rule) => typeof rule === 'string' && !!rule)
        || !Array.isArray(body['summaries']) || body['summaries'].length > 50 || typeof body['has_more'] !== 'boolean'
        || !Array.isArray(body['drafts']) || body['drafts'].length > 50 || typeof body['drafts_has_more'] !== 'boolean') return null;
    const summaries = (body['summaries'] as unknown[]).map(readReportSummary);
    const drafts = (body['drafts'] as unknown[]).map(readReportSummaryDraft);
    if (summaries.some((row) => row === null) || drafts.some((row) => row === null)) return null;
    return { canReview: body['can_review'], rules: body['rules'] as string[], summaries: summaries as ReportSummary[],
      hasMore: body['has_more'], drafts: drafts as ReportSummaryDraft[], draftsHasMore: body['drafts_has_more'] };
  }

  /** `notice` is shown once a refresh has succeeded (a refused review explains why the list was reloaded). */
  private async load(organizationId: number, projectId: number, refresh = false, notice: Status = null) {
    const generation = ++this.generation;
    this.loading.set(true); this.loadError.set(false);
    if (refresh) this.status.set(null);
    else {
      this.loaded.set(false); this.busy.set(false); this.summaries.set([]); this.drafts.set([]); this.hasMore.set(false);
      this.draftsHasMore.set(false); this.confirming.set(null); this.status.set(null); this.models.set([]); this.accounts.set([]);
      this.pickerError.set(false); this.modelId.set(0); this.accountId.set(0); this.draftKey = ''; this.draftKeyInput = '';
      if (!this.documentId()) this.summaryLanguage.set(this.uiLanguage());
    }
    try {
      const result = await this.api.projectReportSummaries(organizationId, projectId);
      if (generation !== this.generation) return;
      const list = result.status === 200 ? this.readList(result.body) : null;
      if (!list) throw new Error();
      this.canReview.set(list.canReview); this.rules.set(list.rules);
      this.summaries.set(list.summaries); this.hasMore.set(list.hasMore);
      this.drafts.set(list.drafts); this.draftsHasMore.set(list.draftsHasMore);
      const confirming = this.confirming();
      if (confirming && !list.summaries.some((row) => row.id === confirming.id && row.state === DECISION_STATES[confirming.decision].from)) this.confirming.set(null);
      if (list.canReview && (!refresh || this.pickerError() || !this.models().length)) await this.loadPicker(generation, projectId);
      if (generation !== this.generation) return;
      this.loaded.set(true);
      if (refresh && notice) this.status.set(notice);
    } catch {
      if (generation !== this.generation) return;
      if (refresh) this.status.set({ kind: 'error', text: 'The summaries could not be refreshed. The rows shown may be out of date.' });
      else this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  /** Models and accounts come from the shared research choices: priced standard-access models with structured output only. */
  private async loadPicker(generation: number, projectId: number) {
    this.pickerError.set(false);
    try {
      const result = await this.api.projectResearch(this.organizationId(), projectId);
      if (generation !== this.generation) return;
      const body = result.body;
      if (result.status !== 200 || body['project_id'] !== projectId || !Array.isArray(body['models']) || !Array.isArray(body['accounts'])) throw new Error();
      const models = (body['models'] as unknown[]).filter((row): row is Record<string, unknown> => isRecord(row) && isId(row['id'])
        && isId(row['provider_id']) && typeof row['name'] === 'string' && !!row['name'].trim() && row['access_tier'] === 'standard'
        && row['price_known'] === true && (row['max_output_tokens'] === null || isId(row['max_output_tokens'])))
        .map((row) => ({ id: row['id'] as number, provider_id: row['provider_id'] as number, name: row['name'] as string,
          max_output_tokens: row['max_output_tokens'] as number | null }));
      const accounts = (body['accounts'] as unknown[]).filter((row): row is Record<string, unknown> => isRecord(row) && isId(row['id'])
        && isId(row['provider_id']) && typeof row['label'] === 'string' && typeof row['source'] === 'string')
        .map((row) => ({ id: row['id'] as number, provider_id: row['provider_id'] as number, label: row['label'] as string, source: row['source'] as string }));
      this.models.set(models); this.accounts.set(accounts);
      if (!models.some((row) => row.id === this.modelId())) this.modelId.set(0);
      if (!this.matchingAccounts().some((row) => row.id === this.accountId())) this.accountId.set(0);
    } catch {
      if (generation === this.generation) { this.pickerError.set(true); this.models.set([]); this.accounts.set([]); }
    }
  }

  private conflict(body: Record<string, unknown>) {
    const errors = body['errors'], first = Array.isArray(errors) && isRecord(errors[0]) ? errors[0] : {};
    return { message: typeof first['message'] === 'string' ? first['message'] : '', code: typeof first['code'] === 'string' ? first['code'] : '' };
  }

  /** C22.1p: `requestDraft()`'s checks and the exact body it sends after its `idempotency_key`, or the refusal text. */
  private draftCommand(): { command: Record<string, unknown> } | { error: string } {
    const documentId = this.documentId(), language = this.summaryLanguage();
    const model = this.models().find((row) => row.id === this.modelId());
    const account = this.matchingAccounts().find((row) => row.id === this.accountId());
    const tokens = Number(this.tokens().trim()), cost = this.cost().trim();
    if (!this.documents().some((row) => row.id === documentId)) return { error: 'Choose a report document.' };
    if (!model || !account) return { error: 'Choose a model and a matching account.' };
    if (!this.tokens().trim() || !Number.isSafeInteger(tokens) || tokens < TOKENS.min || tokens > TOKENS.max
        || (model.max_output_tokens !== null && tokens > model.max_output_tokens)) {
      return { error: 'Enter an output-token ceiling from 256 to 4,096, and no more than the model allows.' };
    }
    if (!COST.test(cost) || Number(cost) <= 0 || Number(cost) > 100) return { error: 'Enter a maximum cost above 0 and at most 100 USD, with up to 6 decimals.' };
    if (!this.permission()) return { error: 'Allow the report sections to be sent to the model.' };
    return { command: { document_id: documentId, language, ai_processing_permission: true, model_id: model.id,
      account_id: account.id, max_output_tokens: tokens, max_cost_usd: cost } };
  }
  /** C22.1p: the job input the usage line checks; `null` below the launch's owner/admin check, while busy and while the
   *  form already shows that this document and language have an open summary (the launch refuses that). */
  readonly summaryEstimateInput = computed(() => {
    if (!this.canReview() || this.busy() || this.openFor()) return null;
    const built = this.draftCommand();
    return 'command' in built ? built.command : null;
  });

  async requestDraft() {
    if (this.busy() || !this.canReview()) return;
    this.status.set(null);
    const built = this.draftCommand();
    if ('error' in built) { this.status.set({ kind: 'error', text: built.error }); return; }
    const command = built.command, documentId = command['document_id'], language = command['language'];
    const input = JSON.stringify(command);
    if (!this.draftKey || this.draftKeyInput !== input) { this.draftKey = crypto.randomUUID().replaceAll('-', ''); this.draftKeyInput = input; }
    const generation = this.generation;
    this.busy.set(true);
    let confirmed = false;
    try {
      const result = await this.api.queueProjectReportSummary(this.organizationId(), this.projectId(), { idempotency_key: this.draftKey, ...command });
      if (generation !== this.generation) return;
      confirmed = result.status >= 400 && result.status < 500;
      if (result.status === 202) {
        const draft = readReportSummaryDraft(result.body['draft']);
        if (!draft || draft.document_id !== documentId || draft.language !== language) throw new Error();
        confirmed = true;
        const known = this.drafts().some((row) => row.id === draft.id);
        this.drafts.update((rows) => [draft, ...rows.filter((row) => row.id !== draft.id)].slice(0, 50));
        this.permission.set(false);
        this.status.set({ kind: 'success', text: known ? 'This request was already made; its draft request is listed below. Nothing new was requested.'
          : 'Draft requested. Refresh in a minute to see its sentences. Nothing joins an email until an owner or admin approves it.' });
      } else if (result.status === 403) this.status.set({ kind: 'error', text: 'Only organization owners and admins can draft or review report summaries.' });
      else if (result.status === 404) this.status.set({ kind: 'error', text: 'Report summaries are unavailable: the organization\'s plan may no longer allow them. Reload the page.' });
      else if (result.status === 409) {
        const { message, code } = this.conflict(result.body);
        this.status.set({ kind: 'error', text: CODE_CONFLICTS[code] ?? QUEUE_CONFLICTS[message]
          ?? 'The draft was not requested. Check the report, the model and account, the token and cost ceilings, and allow AI processing.' });
      } else if (result.status === 429) {
        this.status.set({ kind: 'error', text: this.conflict(result.body).code ? 'The AI allowance of this organization is used up or unavailable right now.'
          : 'Too many AI requests. Try again later.' });
      } else throw new Error();
    } catch {
      if (generation === this.generation) {
        confirmed = false;
        this.status.set({ kind: 'error', text: 'This request could not be confirmed. Requesting the same draft again is safe: it returns the same request instead of a new one.' });
      }
    } finally {
      if (generation === this.generation) {
        if (confirmed) { this.draftKey = ''; this.draftKeyInput = ''; }
        this.busy.set(false);
      }
    }
  }

  ask(row: ReportSummary, decision: Decision) {
    if (this.busy() || !this.canReview() || row.state !== DECISION_STATES[decision].from) return;
    this.status.set(null);
    this.confirming.set({ id: row.id, decision });
    this.focusLater(`rs-confirm-${row.id}`); // the clicked button is replaced by the confirmation
  }

  cancelReview(id: number) { this.confirming.set(null); this.focusLater(`rs-action-${id}`); }

  private focusLater(id: string) { setTimeout(() => document.getElementById(id)?.focus()); }

  async review(row: ReportSummary) {
    const confirming = this.confirming();
    if (this.busy() || !confirming || confirming.id !== row.id || row.state !== DECISION_STATES[confirming.decision].from) return;
    const decision = confirming.decision, generation = this.generation;
    this.busy.set(true); this.status.set(null);
    let reload: Status = null;
    try {
      const result = await this.api.reviewProjectReportSummary(this.organizationId(), this.projectId(), row.id,
        { decision, sentences_sha256: row.sentences_sha256 });
      if (generation !== this.generation) return;
      if (result.status === 200) {
        const summary = readReportSummary(result.body['summary']);
        if (!summary || summary.id !== row.id || summary.document_id !== row.document_id || summary.language !== row.language
            || summary.sentences_sha256 !== row.sentences_sha256 || summary.state !== DECISION_STATES[decision].to) throw new Error();
        this.summaries.update((rows) => rows.map((item) => item.id === summary.id ? summary : item));
        this.confirming.set(null);
        this.status.set({ kind: 'success', text: DECIDED[decision] });
        return;
      }
      this.confirming.set(null);
      if (result.status === 403) this.status.set({ kind: 'error', text: 'Only organization owners and admins can draft or review report summaries.' });
      else if (result.status === 404) this.status.set({ kind: 'error', text: 'This summary is unavailable, or the organization\'s plan no longer allows it. Reload the page.' });
      else if (result.status === 409) reload = { kind: 'error', text: 'This summary changed or was already reviewed. The list was reloaded; check it again.' };
      else if (result.status === 429) this.status.set({ kind: 'error', text: 'Too many report summary requests. Try again later.' });
      else throw new Error();
    } catch {
      if (generation === this.generation) {
        this.status.set({ kind: 'error', text: 'This review could not be confirmed. Refresh before trying again; repeating the same decision is safe.' });
      }
    } finally { if (generation === this.generation) this.busy.set(false); }
    if (reload && generation === this.generation) await this.load(this.organizationId(), this.projectId(), true, reload);
  }
}

const summaryTurkish: Readonly<Record<string, string>> = {
  "AI report summaries": "Yapay zekâ rapor özetleri",
  "Loading report summaries.": "Rapor özetleri yükleniyor.",
  "Report summaries are unavailable right now. Try again later.": "Rapor özetleri şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "An AI model can draft a short summary of one report document. Each sentence cites one section of the report, and code refuses sentences with numbers or dates that section does not show. A draft joins report emails only after an owner or admin approves its exact sentences.": "Bir yapay zekâ modeli, tek bir rapor belgesinin kısa bir özetini taslak olarak yazabilir. Her cümle raporun bir bölümünü anar; kod, o bölümün göstermediği sayı veya tarih içeren cümleleri reddeder. Bir taslak, ancak bir sahip veya yönetici tam cümlelerini onayladıktan sonra rapor e-postalarına eklenir.",
  "Only the report's email sections (section kind, as-of date, evidence label, up to 12 figures, comparison and limitations per widget) are sent to the selected model; no crawled text, query, URL, title or organization name.": "Seçilen modele yalnızca raporun e-posta bölümleri (her bileşen için bölüm türü, veri tarihi, kanıt etiketi, en fazla 12 rakam, karşılaştırma ve sınırlar) gönderilir; taranmış metin, sorgu, URL, başlık veya kuruluş adı gönderilmez.",
  "Code keeps only sentences that cite an existing section and use numbers and dates that section shows; refused sentences are only counted. Numbers written as words, signs, direction and rounding are not checked.": "Kod yalnızca var olan bir bölümü anan ve o bölümün gösterdiği sayı ve tarihleri kullanan cümleleri tutar; reddedilen cümleler yalnızca sayılır. Yazıyla yazılmış sayılar, işaretler, yön ve yuvarlama kontrol edilmez.",
  "A draft joins no email until an owner or admin approves its exact sentences.": "Bir sahip veya yönetici tam cümlelerini onaylayana kadar taslak hiçbir e-postaya eklenmez.",
  "Summaries are requested, approved, rejected and withdrawn by owners and admins of this organization. You can read them here.": "Özetleri bu kuruluşun sahipleri ve yöneticileri ister, onaylar, reddeder ve geri çeker. Burada okuyabilirsiniz.",
  "No report document to summarize yet": "Özetlenecek rapor belgesi henüz yok",
  "Create a report document first. A summary is drafted from that document's frozen sections.": "Önce bir rapor belgesi oluşturun. Özet, o belgenin dondurulmuş bölümlerinden taslak olarak yazılır.",
  "The list of AI models is unavailable right now, so a draft cannot be requested. Refresh to try again.": "Yapay zekâ modelleri listesi şu anda kullanılamıyor, bu yüzden taslak istenemez. Tekrar denemek için yenileyin.",
  "AI summaries are off until a standard-access model with structured output and verified prices, and a matching provider account, are configured.": "Yapılandırılmış çıktı destekleyen, fiyatları doğrulanmış standart erişimli bir model ve eşleşen bir sağlayıcı hesabı yapılandırılana kadar yapay zekâ özetleri kapalıdır.",
  "Request a draft": "Taslak isteyin",
  "Report document": "Rapor belgesi",
  "Choose a document": "Bir belge seçin",
  "Summary language": "Özet dili",
  "A summary joins only emails in its own language.": "Bir özet yalnızca kendi dilindeki e-postalara eklenir.",
  "This report already has an open summary in that language. Approve, reject or withdraw it below before requesting another.": "Bu raporun o dilde zaten açık bir özeti var. Yenisini istemeden önce aşağıda onaylayın, reddedin veya geri çekin.",
  "Model (structured output, standard access)": "Model (yapılandırılmış çıktı, standart erişim)",
  "Choose a model": "Bir model seçin",
  "Matching account": "Eşleşen hesap",
  "Choose an account": "Bir hesap seçin",
  "Output-token ceiling (256–4,096)": "Çıktı tokeni üst sınırı (256–4.096)",
  "Maximum cost in USD (an estimated ceiling, not an invoice)": "USD cinsinden azami maliyet (tahmini üst sınır, fatura değil)",
  "Above 0 and at most 100, for example 0.50.": "0'dan büyük ve en fazla 100, örneğin 0.50.",
  "I allow this report's sections (section kinds, dates, evidence labels, figures, comparisons and limitations) to be sent to this model. No crawled text, URL, title or organization name is sent.": "Bu raporun bölümlerinin (bölüm türleri, tarihler, kanıt etiketleri, rakamlar, karşılaştırmalar ve sınırlar) bu modele gönderilmesine izin veriyorum. Taranmış metin, URL, başlık veya kuruluş adı gönderilmez.",
  "Working…": "İşleniyor…",
  "Request a draft (uses one AI unit)": "Taslak isteyin (bir yapay zekâ birimi kullanır)",
  "Summaries": "Özetler",
  "Refresh": "Yenile",
  "No summaries yet": "Henüz özet yok",
  "A finished draft appears here with the sentences that passed the checks. Refused sentences are only counted.": "Tamamlanan bir taslak, kontrolleri geçen cümleleriyle burada görünür. Reddedilen cümleler yalnızca sayılır.",
  "Summary": "Özet",
  "summary": "özet",
  "document": "belge",
  "approved by you": "sizin onayınızla",
  "approved by another member": "başka bir üyenin onayıyla",
  "rejected by you": "sizin tarafınızdan reddedildi",
  "rejected by another member": "başka bir üye tarafından reddedildi",
  "withdrawn by you": "sizin tarafınızdan geri çekildi",
  "withdrawn by another member": "başka bir üye tarafından geri çekildi",
  "Section": "Bölüm",
  "No sentence is stored for this summary.": "Bu özet için kayıtlı cümle yok.",
  "Sentences refused by the checks:": "Kontrollerin reddettiği cümleler:",
  "Confirm the review": "İncelemeyi onaylayın",
  "Cancel": "İptal",
  "Approve…": "Onayla…",
  "Reject…": "Reddet…",
  "Withdraw…": "Geri çek…",
  "Approve these sentences": "Bu cümleleri onayla",
  "Reject the draft": "Taslağı reddet",
  "Withdraw the summary": "Özeti geri çek",
  "Approve exactly these sentences? The summary then joins every later email of this report in its language, labelled as drafted by AI and approved by a member. Each email is still previewed and approved on its own.": "Tam olarak bu cümleler onaylansın mı? Özet bundan sonra bu raporun kendi dilindeki her e-postasına, yapay zekânın taslak olarak yazdığı ve bir üyenin onayladığı belirtilerek eklenir. Her e-posta yine ayrıca önizlenir ve onaylanır.",
  "Reject this draft? It never joins an email, and it cannot be approved later.": "Bu taslak reddedilsin mi? Hiçbir e-postaya eklenmez ve daha sonra onaylanamaz.",
  "Withdraw this summary? It joins no new email and cannot be approved again. An email already approved in the last few minutes still sends the text it was approved with.": "Bu özet geri çekilsin mi? Yeni hiçbir e-postaya eklenmez ve yeniden onaylanamaz. Son birkaç dakika içinde zaten onaylanmış bir e-posta, onaylandığı metinle yine gönderilir.",
  "Only the newest 50 summaries are listed.": "Yalnızca en yeni 50 özet listelenir.",
  "Draft requests": "Taslak istekleri",
  "No draft request yet.": "Henüz taslak isteği yok.",
  "Request": "İstek",
  "requested by you": "sizin isteğiniz",
  "requested by another member": "başka bir üyenin isteği",
  "Only the newest 50 draft requests are listed.": "Yalnızca en yeni 50 taslak isteği listelenir.",
  "Draft, waiting for an owner or admin": "Taslak, bir sahip veya yönetici bekleniyor",
  "Approved: joins later emails of this report in its language": "Onaylandı: bu raporun kendi dilindeki sonraki e-postalarına eklenir",
  "Rejected, never sent": "Reddedildi, asla gönderilmez",
  "Withdrawn: joins no new email": "Geri çekildi: yeni hiçbir e-postaya eklenmez",
  "Queued": "Sırada",
  "Running": "Çalışıyor",
  "Waiting for the provider": "Sağlayıcı bekleniyor",
  "Draft stored": "Taslak kaydedildi",
  "Failed": "Başarısız",
  "Cancelled": "İptal edildi",
  "Partly finished": "Kısmen tamamlandı",
  "no drafted sentence passed the checks (or the answer had the wrong shape), so no draft was stored": "taslaktaki hiçbir cümle kontrolleri geçemedi (veya yanıt yanlış biçimdeydi), bu yüzden taslak kaydedilmedi",
  "the model answer did not match the required format": "model yanıtı istenen biçime uymadı",
  "the outcome of the model request is unknown; it is never requested again automatically": "model isteğinin sonucu bilinmiyor; asla otomatik olarak yeniden istenmez",
  "the provider account key is unavailable": "sağlayıcı hesabının anahtarı kullanılamıyor",
  "the requester is no longer an owner or admin, or the plan no longer allows it": "isteyen kişi artık sahip veya yönetici değil ya da plan artık buna izin vermiyor",
  "the report, model, account or an open summary changed after the request, so it was cancelled": "istekten sonra rapor, model, hesap veya açık bir özet değişti, bu yüzden iptal edildi",
  "it was cancelled": "iptal edildi",
  "the draft job stopped with an internal error": "taslak işi bir iç hatayla durdu",
  "cited no existing section": "var olmayan bir bölümü andı",
  "refused text (a link, an address or markup)": "reddedilen metin (bağlantı, adres veya işaretleme)",
  "used a number or date its section does not show": "bölümünün göstermediği bir sayı veya tarih kullandı",
  "over the limit of 8 sentences": "8 cümle sınırının üzerinde",
  "This report already has an open summary in that language. Approve, reject or withdraw it first.": "Bu raporun o dilde zaten açık bir özeti var. Önce onaylayın, reddedin veya geri çekin.",
  "A draft for this report and language is already running. Refresh to follow it.": "Bu rapor ve dil için bir taslak zaten çalışıyor. İzlemek için yenileyin.",
  "Choose a report document of this project.": "Bu projenin bir rapor belgesini seçin.",
  "Choose a standard-access model with structured output.": "Yapılandırılmış çıktı destekleyen standart erişimli bir model seçin.",
  "Summary approved. It joins every later email of this report in its language. An email preview shown before is out of date: preview the email again before approving it.": "Özet onaylandı. Bu raporun kendi dilindeki sonraki her e-postasına eklenir. Daha önce gösterilen bir e-posta önizlemesi artık güncel değil: e-postayı onaylamadan önce yeniden önizleyin.",
  "Draft rejected. It never joins an email, and a new draft can be requested for this report and language.": "Taslak reddedildi. Hiçbir e-postaya eklenmez; bu rapor ve dil için yeni bir taslak istenebilir.",
  "Summary withdrawn. It joins no new email; an email approved in the last few minutes still sends the text that was approved with it. Preview the email again before approving a new one.": "Özet geri çekildi. Yeni hiçbir e-postaya eklenmez; son birkaç dakika içinde onaylanmış bir e-posta, onaylandığı metinle yine gönderilir. Yeni bir e-postayı onaylamadan önce yeniden önizleyin.",
  "The summaries could not be refreshed. The rows shown may be out of date.": "Özetler yenilenemedi. Gösterilen satırlar güncel olmayabilir.",
  "Choose a report document.": "Bir rapor belgesi seçin.",
  "Choose a model and a matching account.": "Bir model ve eşleşen bir hesap seçin.",
  "Enter an output-token ceiling from 256 to 4,096, and no more than the model allows.": "256 ile 4.096 arasında ve modelin izin verdiğinden fazla olmayan bir çıktı tokeni üst sınırı girin.",
  "Enter a maximum cost above 0 and at most 100 USD, with up to 6 decimals.": "0'dan büyük, en fazla 100 USD ve en çok 6 ondalık basamaklı bir azami maliyet girin.",
  "Allow the report sections to be sent to the model.": "Rapor bölümlerinin modele gönderilmesine izin verin.",
  "This request was already made; its draft request is listed below. Nothing new was requested.": "Bu istek zaten yapılmıştı; taslak isteği aşağıda listeleniyor. Yeni bir şey istenmedi.",
  "Draft requested. Refresh in a minute to see its sentences. Nothing joins an email until an owner or admin approves it.": "Taslak istendi. Cümlelerini görmek için bir dakika sonra yenileyin. Bir sahip veya yönetici onaylayana kadar hiçbir şey e-postaya eklenmez.",
  "Only organization owners and admins can draft or review report summaries.": "Rapor özetlerini yalnızca kuruluş sahipleri ve yöneticileri taslak olarak isteyebilir veya inceleyebilir.",
  "Report summaries are unavailable: the organization's plan may no longer allow them. Reload the page.": "Rapor özetleri kullanılamıyor: kuruluşun planı artık buna izin vermiyor olabilir. Sayfayı yeniden yükleyin.",
  "The draft was not requested. Check the report, the model and account, the token and cost ceilings, and allow AI processing.": "Taslak istenmedi. Raporu, modeli ve hesabı, token ve maliyet üst sınırlarını kontrol edin ve yapay zekâ işlemeye izin verin.",
  "The AI allowance of this organization is used up or unavailable right now.": "Bu kuruluşun yapay zekâ hakkı tükendi veya şu anda kullanılamıyor.",
  "Too many AI requests. Try again later.": "Çok fazla yapay zekâ isteği. Daha sonra tekrar deneyin.",
  "This request could not be confirmed. Requesting the same draft again is safe: it returns the same request instead of a new one.": "Bu istek doğrulanamadı. Aynı taslağı yeniden istemek güvenlidir: yeni bir istek yerine aynı isteği döndürür.",
  "This summary is unavailable, or the organization's plan no longer allows it. Reload the page.": "Bu özet kullanılamıyor ya da kuruluşun planı artık buna izin vermiyor. Sayfayı yeniden yükleyin.",
  "This summary changed or was already reviewed. The list was reloaded; check it again.": "Bu özet değişti veya zaten incelendi. Liste yeniden yüklendi; tekrar kontrol edin.",
  "Too many report summary requests. Try again later.": "Çok fazla rapor özeti isteği. Daha sonra tekrar deneyin.",
  "This review could not be confirmed. Refresh before trying again; repeating the same decision is safe.": "Bu inceleme doğrulanamadı. Yeniden denemeden önce yenileyin; aynı kararı tekrarlamak güvenlidir.",
};
