import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { modelRecommendation } from '../model-recommendations';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { UsageEstimateLine } from './usage-forecast';

const REVIEW_METHOD = 'keyword-cluster-review-v1';
const DRAFT_METHOD = 'keyword-cluster-review-draft-v1';
const SHA256 = /^[0-9a-f]{64}$/;
const CLUSTER_ID = /^[0-9a-f]{16}$/;
const COST = /^\d{1,3}(?:\.\d{1,6})?$/;
const LANGUAGES = ['en', 'tr'] as const;
const STATES = ['drafted', 'approved', 'rejected', 'withdrawn'] as const;
const JOB_STATUSES = ['queued', 'running', 'waiting_provider', 'succeeded', 'failed', 'cancelled', 'partially_succeeded'] as const;
const TOKENS = { min: 256, max: 4096 };
const WHO = ['you', 'another_member'] as const;

type Language = (typeof LANGUAGES)[number];
type Who = (typeof WHO)[number] | null;
type Decision = 'approve' | 'reject' | 'withdraw';
export type ClusterChoice = { cluster_id: string; hub: string; size: number; market: string };
export type ClusterReview = {
  id: number; cluster_id: string; min_shared: number; language: Language; location_code: number; language_code: string; device: string;
  hub: string; members: string[]; members_total: number; label: string; state: (typeof STATES)[number]; name: string; intents: string[];
  roles: { keyword: string; role: string }[]; dropped: Record<string, number>; review_sha256: string; cluster_current: boolean | null;
  reviewed_by: Who; reviewed_at: string | null; withdrawn_by: Who; withdrawn_at: string | null; created_at: string;
};
export type ClusterReviewDraft = {
  id: number; cluster_id: string; min_shared: number; language: Language; status: (typeof JOB_STATUSES)[number]; error_category: string;
  review_id: number | null; requested_by: Who; created_at: string;
};
type Model = { id: number; provider_id: number; name: string; max_output_tokens: number | null };
type Account = { id: number; provider_id: number; label: string; source: string };
type Status = { kind: 'success' | 'error'; text: string } | null;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string';
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
const isLanguage = (value: unknown): value is Language => (LANGUAGES as readonly unknown[]).includes(value);
const isWho = (value: unknown): value is Who => value === null || (WHO as readonly unknown[]).includes(value);
const optionalTime = (value: unknown) => value === null || isTime(value);

/** Strict reading of one review row; a row with a malformed digest, list, count or review record is null. */
export function readClusterReview(value: unknown): ClusterReview | null {
  if (!isRecord(value)) return null;
  const state = value['state'], dropped = value['dropped'], current = value['cluster_current'];
  if (!isId(value['id']) || !isText(value['cluster_id']) || !CLUSTER_ID.test(value['cluster_id']) || !isId(value['min_shared']) || value['min_shared'] > 10
      || !isLanguage(value['language']) || !isCount(value['location_code']) || !isText(value['language_code']) || !isText(value['device'])
      || !isText(value['hub']) || !Array.isArray(value['members']) || !value['members'].every((item) => isText(item) && !!item) || !isCount(value['members_total'])
      || value['label'] !== 'ai_drafted' || !(STATES as readonly unknown[]).includes(state) || !isText(value['name']) || !value['name']
      || !Array.isArray(value['intents']) || !value['intents'].every(isText)
      || !Array.isArray(value['roles']) || !value['roles'].every((role) => isRecord(role) && isText(role['keyword']) && isText(role['role']))
      || !isRecord(dropped) || !Object.values(dropped).every(isCount)
      || !isText(value['review_sha256']) || !SHA256.test(value['review_sha256']) || (current !== null && typeof current !== 'boolean')
      || !isWho(value['reviewed_by']) || !optionalTime(value['reviewed_at']) || !isWho(value['withdrawn_by']) || !optionalTime(value['withdrawn_at'])
      || !isTime(value['created_at'])) return null;
  const reviewed = value['reviewed_at'] !== null, withdrawn = value['withdrawn_at'] !== null;
  if (reviewed !== (state !== 'drafted') || withdrawn !== (state === 'withdrawn')) return null;
  return value as unknown as ClusterReview;
}

/** Strict reading of one draft job row (never its model, account, budget or prompt). */
export function readClusterReviewDraft(value: unknown): ClusterReviewDraft | null {
  if (!isRecord(value)) return null;
  if (!isId(value['id']) || !isText(value['cluster_id']) || !CLUSTER_ID.test(value['cluster_id']) || !isId(value['min_shared']) || value['min_shared'] > 10
      || !isLanguage(value['language']) || !(JOB_STATUSES as readonly unknown[]).includes(value['status']) || !isText(value['error_category'])
      || (value['review_id'] !== null && !isId(value['review_id'])) || !isWho(value['requested_by']) || !isTime(value['created_at'])) return null;
  return value as unknown as ClusterReviewDraft;
}

export const STATE_LABELS: Readonly<Record<string, string>> = {
  drafted: 'Draft, waiting for an owner or admin',
  approved: 'Approved: shown beside the cluster',
  rejected: 'Rejected, never shown',
  withdrawn: 'Withdrawn: no longer shown',
};
export const JOB_LABELS: Readonly<Record<string, string>> = {
  queued: 'Queued', running: 'Running', waiting_provider: 'Waiting for the provider', succeeded: 'Draft stored',
  failed: 'Failed', cancelled: 'Cancelled', partially_succeeded: 'Partly finished',
};
export const ERROR_LABELS: Readonly<Record<string, string>> = {
  review_output_invalid: 'no part of the answer passed the checks (or it had the wrong shape), so no draft was stored',
  malformed_response: 'the model answer did not match the required format',
  request_outcome_unknown: 'the outcome of the model request is unknown; it is never requested again automatically',
  credential_unavailable: 'the provider account key is unavailable',
  actor_revoked: 'the requester can no longer launch jobs, or the plan no longer allows it',
  proposal_selection_changed: 'the cluster, model, account or an open review changed after the request, so it was cancelled',
  cancelled: 'it was cancelled',
  handler_failed: 'the draft job stopped with an internal error',
};
export const DROP_LABELS: Readonly<Record<string, string>> = {
  unknown_intent: 'intents outside the fixed list',
  duplicate_intent: 'repeated intents',
  unknown_keyword: 'roles for keywords that are not in the cluster',
  duplicate_keyword: 'repeated roles for one keyword',
  unknown_role: 'roles other than pillar or subpage',
  second_pillar: 'extra pillar roles',
};
const CODE_CONFLICTS: Readonly<Record<string, string>> = {
  cluster_review_open: 'This cluster already has an open review in that language. Approve, reject or withdraw it below first.',
  cluster_review_in_flight: 'A draft for this cluster and language is already running. Refresh to follow it.',
};
const DECISION_STATES: Readonly<Record<Decision, { from: string; to: string }>> = {
  approve: { from: 'drafted', to: 'approved' }, reject: { from: 'drafted', to: 'rejected' }, withdraw: { from: 'approved', to: 'withdrawn' },
};
const DECIDED: Readonly<Record<Decision, string>> = {
  approve: 'Name approved. It now appears beside the cluster, labelled AI-drafted, while the cluster’s keywords stay the same.',
  reject: 'Draft rejected. It is never shown, and a new draft can be requested for this cluster and language.',
  withdraw: 'Name withdrawn. It no longer appears beside the cluster.',
};
const INTENT_LABELS: Readonly<Record<string, string>> = {
  informational: 'Informational', commercial: 'Commercial', navigational: 'Navigational', transactional: 'Transactional', local: 'Local',
};
const ROLE_LABELS: Readonly<Record<string, string>> = { pillar: 'Pillar page', subpage: 'Subpage' };
const DEVICE_LABELS: Readonly<Record<string, string>> = { desktop: 'Desktop', mobile: 'Mobile' };

/**
 * C13.3b: AI-drafted keyword cluster names, search intents and pillar/subpage roles. Any member reads the reviews (with the
 * keywords the model was shown) and the draft requests; a member who can launch jobs requests a draft from a priced
 * standard-access model with structured output; an owner or admin approves or rejects the exact shown draft, or withdraws an
 * approved one. A review whose cluster keywords changed is shown as stale and cannot be approved. The hub keyword stays the label.
 */
@Component({
  selector: 'app-keyword-cluster-reviews', imports: [UsageEstimateLine],
  template: `
    <section [attr.lang]="uiLanguage()" class="kr" aria-labelledby="kr-heading">
      <h2 id="kr-heading">{{ t("AI cluster names") }}</h2>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the cluster reviews.") }}</p> }
      @if (loadError()) { <p role="alert" class="alert alert-warning">{{ t("The cluster reviews are unavailable right now. Try again later.") }}</p> }
      @if (loaded()) {
        <p class="kr-note">{{ t("An AI model can draft a short name, the search intents and pillar/subpage roles for one cluster, from its keywords only. An owner or admin must approve the exact draft before it appears beside the cluster; the hub keyword stays the label.") }}</p>
        @if (rules().length) {
          <ul class="kr-rules">
            @for (rule of rules(); track $index) { <li [attr.lang]="ruleKnown(rule) ? null : 'en'">{{ t(rule) }}</li> }
          </ul>
        }
        @if (!canDraft()) {
          <p class="kr-note">{{ t("Drafts are requested by members who can launch jobs. You can read the reviews here.") }}</p>
        } @else if (!clusters().length) {
          <div class="empty-state">
            <strong>{{ t("No cluster to name yet") }}</strong>
            <p>{{ t("Clusters appear above once stored search results group your keywords.") }}</p>
          </div>
        } @else if (pickerError()) {
          <p role="alert" class="alert alert-warning">{{ t("The list of AI models is unavailable right now, so a draft cannot be requested. Refresh to try again.") }}</p>
        } @else if (!models().length || !accounts().length) {
          <p class="alert alert-info">{{ t("AI cluster names are off until a standard-access model with structured output and verified prices, and a matching provider account, are configured.") }}</p>
        } @else {
          <form (submit)="$event.preventDefault(); requestDraft()" novalidate>
            <fieldset [disabled]="busy()">
              <legend>{{ t("Request a draft") }}</legend>
              <div class="kr-field">
                <label for="kr-cluster">{{ t("Cluster") }}</label>
                <select id="kr-cluster" lang="" (change)="setCluster($any($event.target).value)">
                  <option value="" [selected]="clusterId() === ''">{{ t("Choose a cluster") }}</option>
                  @for (item of clusters(); track item.cluster_id) {
                    <option [value]="item.cluster_id" [selected]="clusterId() === item.cluster_id">{{ item.hub }} ({{ item.size }}) · {{ item.market }}</option>
                  }
                </select>
                <p class="field-help">{{ t("Clusters are listed for the shared-pages setting chosen above.") }}</p>
              </div>
              <div class="kr-field">
                <label for="kr-language">{{ t("Name language") }}</label>
                <select id="kr-language" (change)="setLanguage($any($event.target).value)">
                  <option value="en" [selected]="draftLanguage() === 'en'" lang="en">English</option>
                  <option value="tr" [selected]="draftLanguage() === 'tr'" lang="tr">Türkçe</option>
                </select>
              </div>
              @if (openFor()) {
                <p class="alert alert-info kr-open">{{ t("This cluster already has an open review in that language. Approve, reject or withdraw it below before requesting another.") }}</p>
              }
              <div class="kr-field">
                <label for="kr-model">{{ t("Model (structured output, standard access)") }}</label>
                <select id="kr-model" lang="" aria-describedby="kr-model-help" (change)="setModel(+$any($event.target).value)">
                  <option value="0" [selected]="modelId() === 0">{{ t("Choose a model") }}</option>
                  @for (row of models(); track row.id) { <option [value]="row.id" [selected]="modelId() === row.id">{{ row.name }}</option> }
                </select>
                <p id="kr-model-help" class="field-help">{{ advice() }}</p>
              </div>
              <div class="kr-field">
                <label for="kr-account">{{ t("Matching account") }}</label>
                <select id="kr-account" lang="" (change)="setAccount(+$any($event.target).value)">
                  <option value="0" [selected]="accountId() === 0">{{ t("Choose an account") }}</option>
                  @for (row of matchingAccounts(); track row.id) {
                    <option [value]="row.id" [selected]="accountId() === row.id">{{ row.label }} ({{ row.source }})</option>
                  }
                </select>
              </div>
              <div class="kr-field">
                <label for="kr-tokens">{{ t("Output-token ceiling (256–4,096)") }}</label>
                <input id="kr-tokens" type="number" inputmode="numeric" min="256" max="4096" step="1" [value]="tokens()" (input)="setTokens($any($event.target).value)">
              </div>
              <div class="kr-field">
                <label for="kr-cost">{{ t("Maximum cost in USD (an estimated ceiling, not an invoice)") }}</label>
                <input id="kr-cost" inputmode="decimal" maxlength="10" autocomplete="off" aria-describedby="kr-cost-help" [value]="cost()" (input)="setCost($any($event.target).value)">
                <p id="kr-cost-help" class="field-help">{{ t("Above 0 and at most 100, for example 0.50.") }}</p>
              </div>
              <label class="kr-check"><input type="checkbox" [checked]="permission()" (change)="setPermission($any($event.target).checked)">
                <span>{{ t("I allow this cluster’s market, hub keyword, member keywords and observed dates to be sent to this model. No search result URL, page title, provider figure or organization name is sent.") }}</span></label>
              <div id="kr-usage-check">
                <app-usage-estimate [organizationId]="organizationId()" [projectId]="projectId()" [language]="uiLanguage()"
                  handler="draft_keyword_cluster_review" [jobInput]="reviewEstimateInput()" />
              </div>
              <button type="submit" class="primary-button" aria-describedby="kr-usage-check" [disabled]="busy() || loading()">{{ t(busy() ? 'Working…' : 'Request a draft (uses one AI unit)') }}</button>
            </fieldset>
          </form>
        }

        <div class="kr-head">
          <h3>{{ t("Reviews") }}</h3>
          <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Refresh") }}</button>
        </div>
        @if (!reviews().length) {
          <div class="empty-state">
            <strong>{{ t("No reviews yet") }}</strong>
            <p>{{ t("A finished draft appears here with the keywords the model was shown. Refused parts are only counted.") }}</p>
          </div>
        } @else {
          <ul class="kr-list">
            @for (row of reviews(); track row.id) {
              <li [class.is-approved]="row.state === 'approved'">
                <div class="kr-row-head">
                  <strong><span class="badge is-info">{{ t("AI-drafted") }}</span> <span [attr.lang]="row.language">{{ row.name }}</span></strong>
                  <span class="kr-meta">{{ t("Cluster") }}: <span lang="">{{ row.hub }}</span> · {{ t("Location") }} {{ row.location_code }} · <span lang="en">{{ row.language_code }}</span> · {{ t(deviceLabel(row.device)) }}
                    · {{ t("shared pages needed") }}: {{ row.min_shared }} · {{ row.language === 'tr' ? 'Türkçe' : 'English' }} · {{ when(row.created_at) }}
                    @if (row.reviewed_by) { · {{ t(row.state === 'rejected' ? (row.reviewed_by === 'you' ? 'rejected by you' : 'rejected by another member') : (row.reviewed_by === 'you' ? 'approved by you' : 'approved by another member')) }} }
                    @if (row.withdrawn_by) { · {{ t(row.withdrawn_by === 'you' ? 'withdrawn by you' : 'withdrawn by another member') }} }</span>
                  <span class="kr-state" [class.is-approved]="row.state === 'approved'" [class.is-closed]="row.state === 'rejected' || row.state === 'withdrawn'">{{ t(stateLabel(row.state)) }}</span>
                </div>
                @if (row.cluster_current === false) {
                  <p class="alert alert-warning kr-stale" role="status">{{ t("Keywords changed, draft again. This review was made for an earlier set of keywords, so it is not shown beside the cluster and cannot be approved. You can still reject or withdraw it.") }}</p>
                }
                @if (row.intents.length) {
                  <ul class="kr-chips" [attr.aria-label]="t('Search intents')">
                    @for (intent of row.intents; track intent) { <li class="badge">{{ t(intentLabel(intent)) }}</li> }
                  </ul>
                }
                @if (row.roles.length) {
                  <ul class="kr-roles">
                    @for (role of row.roles; track role.keyword) { <li><span lang="">{{ role.keyword }}</span>: {{ t(roleLabel(role.role)) }}</li> }
                  </ul>
                }
                <details class="kr-sources">
                  <summary>{{ t("Keywords the model was shown") }} ({{ row.members.length }}{{ row.members_total > row.members.length ? ' / ' + row.members_total : '' }})</summary>
                  <ul class="kr-roles">@for (keyword of row.members; track keyword) { <li><span lang="">{{ keyword }}</span></li> }</ul>
                </details>
                @if (droppedList(row).length) {
                  <p class="kr-meta">{{ t("Parts refused by the checks:") }}
                    @for (item of droppedList(row); track item.reason; let last = $last) {
                      {{ item.count }} <span [attr.lang]="item.known ? null : ''">{{ item.label }}</span>{{ last ? '' : ', ' }}
                    }</p>
                }
                @if (canReview() && (row.state === 'drafted' || row.state === 'approved')) {
                  @if (confirming()?.id === row.id) {
                    <div class="kr-confirm" role="group" [attr.aria-label]="t('Confirm the review')">
                      <p>{{ t(confirmText(confirming()!.decision)) }}</p>
                      <div class="kr-actions">
                        <button type="button" class="primary-button" [id]="'kr-confirm-' + row.id" [disabled]="busy() || loading()" (click)="review(row)">{{ t(confirmLabel(confirming()!.decision)) }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancelReview(row.id)">{{ t("Cancel") }}</button>
                      </div>
                    </div>
                  } @else {
                    <div class="kr-actions">
                      @if (row.state === 'drafted') {
                        <button type="button" class="secondary-button" [id]="'kr-action-' + row.id" [disabled]="busy() || loading() || row.cluster_current === false" (click)="ask(row, 'approve')">{{ t("Approve…") }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="ask(row, 'reject')">{{ t("Reject…") }}</button>
                      } @else {
                        <button type="button" class="secondary-button" [id]="'kr-action-' + row.id" [disabled]="busy() || loading()" (click)="ask(row, 'withdraw')">{{ t("Withdraw…") }}</button>
                      }
                    </div>
                  }
                }
              </li>
            }
          </ul>
          @if (hasMore()) { <p class="kr-note">{{ t("Only the newest 50 reviews are listed.") }}</p> }
        }

        <h3>{{ t("Draft requests") }}</h3>
        @if (!drafts().length) {
          <p class="kr-meta">{{ t("No draft request yet.") }}</p>
        } @else {
          <ul class="kr-drafts">
            @for (job of drafts(); track job.id) {
              <li>
                <span class="kr-job-title">{{ t("Request") }} #{{ job.id }}</span>
                <span class="kr-job-state" [class.is-done]="job.status === 'succeeded'" [class.is-problem]="job.status === 'failed' || job.status === 'cancelled'">{{ t(jobLabel(job.status)) }}</span>
                <span class="kr-meta"><span lang="">{{ hubFor(job.cluster_id) }}</span> · {{ job.language === 'tr' ? 'Türkçe' : 'English' }} · {{ when(job.created_at) }}
                  @if (job.requested_by) { · {{ t(job.requested_by === 'you' ? 'requested by you' : 'requested by another member') }} }
                  @if (job.review_id) { · {{ t("review") }} #{{ job.review_id }} }</span>
                @if (job.error_category) {
                  <span class="kr-meta">— <span [attr.lang]="errorKnown(job.error_category) ? null : ''">{{ errorLabel(job.error_category) }}</span></span>
                }
              </li>
            }
          </ul>
          @if (draftsHasMore()) { <p class="kr-note">{{ t("Only the newest 50 draft requests are listed.") }}</p> }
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
    .kr { display: grid; gap: var(--space-3); margin-top: var(--space-8); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); min-width: 0; }
    .kr h2, .kr h3 { margin: 0; }
    .kr-note, .kr-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .kr-rules { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-4); color: var(--color-text-muted); font-size: var(--text-sm); }
    .kr fieldset { display: grid; gap: var(--space-3); min-width: 0; margin: 0; padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface-muted, transparent); }
    .kr legend { padding: 0 var(--space-1); font-weight: var(--weight-semibold); }
    .kr-field { display: grid; gap: var(--space-1); }
    .kr-field label { font-weight: var(--weight-medium); }
    .kr-field .field-help, .kr-open, .kr-stale { margin: 0; }
    .kr select, .kr input:not([type="checkbox"]) { width: min(100%, 36rem); max-width: 100%; }
    .kr-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .kr-check input { margin-top: 0.2rem; }
    .kr-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .kr-list, .kr-drafts { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .kr-list > li { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); overflow-wrap: anywhere; }
    .kr-list > li.is-approved { border-color: var(--color-accent); background: var(--color-accent-soft); }
    .kr-row-head { display: grid; gap: 0.125rem; }
    .kr-state, .kr-job-state { font-size: var(--text-sm); font-weight: var(--weight-medium); }
    .kr-state.is-approved, .kr-job-state.is-done { color: var(--color-success, var(--color-text)); }
    .kr-state.is-closed { color: var(--color-text-muted); }
    .kr-job-state.is-problem { color: var(--color-warning-text, var(--color-text)); }
    .kr-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .kr-roles { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-5); overflow-wrap: anywhere; }
    .kr-confirm { display: grid; gap: var(--space-2); padding: var(--space-3); border-inline-start: 4px solid var(--color-accent); background: var(--color-surface); }
    .kr-confirm p { margin: 0; font-size: var(--text-sm); }
    .kr-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .kr-drafts li { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-3); padding: var(--space-2) var(--space-3);
      border: 1px solid var(--color-border); border-radius: var(--radius-md); overflow-wrap: anywhere; }
    .kr-job-title { font-weight: var(--weight-semibold); }
    .kr button { margin: 0; justify-self: start; }
  `,
})
export class KeywordClusterReviews {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** The shared-URL count of the clusters shown above; a draft is made and bound for exactly this count. */
  readonly minShared = input.required<number>();
  /** The clusters shown above, from the page. */
  readonly clusters = input<ClusterChoice[]>([]);
  /** Emitted after a review decision was applied, so the page reloads its clusters (the approved name joins them). */
  readonly decided = output<void>();

  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(clusterReviewTurkish, text) : text; }
  advice() { return modelRecommendation('clusterNaming', this.uiLanguage()); }

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly canDraft = signal(false);
  readonly canReview = signal(false);
  readonly rules = signal<string[]>([]);
  readonly reviews = signal<ClusterReview[]>([]);
  readonly hasMore = signal(false);
  readonly drafts = signal<ClusterReviewDraft[]>([]);
  readonly draftsHasMore = signal(false);
  readonly models = signal<Model[]>([]);
  readonly accounts = signal<Account[]>([]);
  readonly pickerError = signal(false);
  readonly clusterId = signal('');
  readonly draftLanguage = signal<Language>('en');
  readonly modelId = signal(0);
  readonly accountId = signal(0);
  readonly tokens = signal('512');
  readonly cost = signal('');
  readonly permission = signal(false);
  readonly confirming = signal<{ id: number; decision: Decision } | null>(null);
  readonly matchingAccounts = computed(() => {
    const model = this.models().find((row) => row.id === this.modelId());
    return model ? this.accounts().filter((row) => row.provider_id === model.provider_id) : [];
  });
  readonly openFor = computed(() => this.reviews().some((row) => row.cluster_id === this.clusterId() && row.min_shared === this.minShared()
    && row.language === this.draftLanguage() && (row.state === 'drafted' || row.state === 'approved')));
  /** One idempotency key per request input, kept only across an unconfirmed answer so that repeating it replays the same job. */
  private draftKey = '';
  private draftKeyInput = '';
  private generation = 0;

  constructor(private readonly api: AccountApi) {
    effect(() => {
      const organizationId = this.organizationId(), projectId = this.projectId();
      untracked(() => void this.load(organizationId, projectId));
    });
    effect(() => {
      const choices = this.clusters();
      untracked(() => { if (this.clusterId() && !choices.some((item) => item.cluster_id === this.clusterId())) this.clusterId.set(''); });
    });
  }

  day(value: string) {
    const day = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : day;
  }
  when(value: string) { return `${this.day(value)} ${value.slice(11, 16)} UTC`; }
  ruleKnown(rule: string) { return this.uiLanguage() === 'en' || Object.hasOwn(clusterReviewTurkish, rule); }
  stateLabel(state: string) { return STATE_LABELS[state] ?? state; }
  jobLabel(status: string) { return JOB_LABELS[status] ?? status; }
  deviceLabel(value: string) { return DEVICE_LABELS[value] ?? value; }
  intentLabel(value: string) { return INTENT_LABELS[value] ?? value; }
  roleLabel(value: string) { return ROLE_LABELS[value] ?? value; }
  errorKnown(code: string) { return code in ERROR_LABELS; }
  errorLabel(code: string) { return ERROR_LABELS[code] ? this.t(ERROR_LABELS[code]) : code; }
  droppedList(row: ClusterReview) {
    return Object.entries(row.dropped).filter(([, count]) => count > 0)
      .map(([reason, count]) => ({ reason, count, known: reason in DROP_LABELS, label: DROP_LABELS[reason] ? this.t(DROP_LABELS[reason]) : reason }));
  }
  /** The hub keyword of a draft's cluster, from the reviews or the shown clusters; otherwise its short id. */
  hubFor(clusterId: string) {
    return this.reviews().find((row) => row.cluster_id === clusterId)?.hub ?? this.clusters().find((row) => row.cluster_id === clusterId)?.hub
      ?? `${this.t('cluster')} ${clusterId.slice(0, 8)}`;
  }
  confirmText(decision: Decision) {
    if (decision === 'approve') return 'Approve exactly this name, these intents and these roles? They then appear beside the cluster, labelled as drafted by AI and approved by a member, while the cluster’s keywords stay the same. The hub keyword stays the label.';
    if (decision === 'reject') return 'Reject this draft? It is never shown beside the cluster, and it cannot be approved later.';
    return 'Withdraw this approved name? It no longer appears beside the cluster and cannot be approved again.';
  }
  confirmLabel(decision: Decision) {
    return decision === 'approve' ? 'Approve this draft' : decision === 'reject' ? 'Reject the draft' : 'Withdraw the name';
  }

  setCluster(value: string) { this.clusterId.set(CLUSTER_ID.test(value) ? value : ''); }
  setLanguage(value: string) { if (isLanguage(value)) this.draftLanguage.set(value); }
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
    if (body['method'] !== REVIEW_METHOD || body['draft_method'] !== DRAFT_METHOD || typeof body['can_draft'] !== 'boolean' || typeof body['can_review'] !== 'boolean'
        || !Array.isArray(body['rules']) || !body['rules'].every((rule) => typeof rule === 'string' && !!rule)
        || !Array.isArray(body['reviews']) || body['reviews'].length > 50 || typeof body['has_more'] !== 'boolean'
        || !Array.isArray(body['drafts']) || body['drafts'].length > 50 || typeof body['drafts_has_more'] !== 'boolean') return null;
    const reviews = (body['reviews'] as unknown[]).map(readClusterReview);
    const drafts = (body['drafts'] as unknown[]).map(readClusterReviewDraft);
    if (reviews.some((row) => row === null) || drafts.some((row) => row === null)) return null;
    return { canDraft: body['can_draft'], canReview: body['can_review'], rules: body['rules'] as string[], reviews: reviews as ClusterReview[],
      hasMore: body['has_more'], drafts: drafts as ClusterReviewDraft[], draftsHasMore: body['drafts_has_more'] };
  }

  /** `notice` is shown once a refresh has succeeded (a refused review explains why the list was reloaded). */
  private async load(organizationId: number, projectId: number, refresh = false, notice: Status = null) {
    const generation = ++this.generation;
    this.loading.set(true); this.loadError.set(false);
    if (refresh) this.status.set(null);
    else {
      this.loaded.set(false); this.busy.set(false); this.reviews.set([]); this.drafts.set([]); this.hasMore.set(false);
      this.draftsHasMore.set(false); this.confirming.set(null); this.status.set(null); this.models.set([]); this.accounts.set([]);
      this.pickerError.set(false); this.modelId.set(0); this.accountId.set(0); this.draftKey = ''; this.draftKeyInput = '';
      this.draftLanguage.set(this.uiLanguage());
    }
    try {
      const result = await this.api.projectKeywordClusterReviews(organizationId, projectId);
      if (generation !== this.generation) return;
      const list = result.status === 200 ? this.readList(result.body) : null;
      if (!list) throw new Error();
      this.canDraft.set(list.canDraft); this.canReview.set(list.canReview); this.rules.set(list.rules);
      this.reviews.set(list.reviews); this.hasMore.set(list.hasMore);
      this.drafts.set(list.drafts); this.draftsHasMore.set(list.draftsHasMore);
      const confirming = this.confirming();
      if (confirming && !list.reviews.some((row) => row.id === confirming.id && row.state === DECISION_STATES[confirming.decision].from)) this.confirming.set(null);
      if (list.canDraft && (!refresh || this.pickerError() || !this.models().length)) await this.loadPicker(generation, projectId);
      if (generation !== this.generation) return;
      this.loaded.set(true);
      if (refresh && notice) this.status.set(notice);
    } catch {
      if (generation !== this.generation) return;
      if (refresh) this.status.set({ kind: 'error', text: 'The reviews could not be refreshed. The rows shown may be out of date.' });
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
    const clusterId = this.clusterId(), language = this.draftLanguage(), minShared = this.minShared();
    const model = this.models().find((row) => row.id === this.modelId());
    const account = this.matchingAccounts().find((row) => row.id === this.accountId());
    const tokens = Number(this.tokens().trim()), cost = this.cost().trim();
    if (!this.clusters().some((row) => row.cluster_id === clusterId)) return { error: 'Choose a cluster.' };
    if (!model || !account) return { error: 'Choose a model and a matching account.' };
    if (!this.tokens().trim() || !Number.isSafeInteger(tokens) || tokens < TOKENS.min || tokens > TOKENS.max
        || (model.max_output_tokens !== null && tokens > model.max_output_tokens)) {
      return { error: 'Enter an output-token ceiling from 256 to 4,096, and no more than the model allows.' };
    }
    if (!COST.test(cost) || Number(cost) <= 0 || Number(cost) > 100) return { error: 'Enter a maximum cost above 0 and at most 100 USD, with up to 6 decimals.' };
    if (!this.permission()) return { error: 'Allow the cluster’s keywords to be sent to the model.' };
    return { command: { cluster_id: clusterId, min_shared: minShared, language, ai_processing_permission: true,
      model_id: model.id, account_id: account.id, max_output_tokens: tokens, max_cost_usd: cost } };
  }
  /** C22.1p: the job input the usage line checks; `null` without launch access, while busy and while the form already
   *  shows that this cluster and language have an open review (the launch refuses that). */
  readonly reviewEstimateInput = computed(() => {
    if (!this.canDraft() || this.busy() || this.openFor()) return null;
    const built = this.draftCommand();
    return 'command' in built ? built.command : null;
  });

  async requestDraft() {
    if (this.busy() || !this.canDraft()) return;
    this.status.set(null);
    const built = this.draftCommand();
    if ('error' in built) { this.status.set({ kind: 'error', text: built.error }); return; }
    const command = built.command, clusterId = command['cluster_id'], language = command['language'], minShared = command['min_shared'];
    const input = JSON.stringify(command);
    if (!this.draftKey || this.draftKeyInput !== input) { this.draftKey = crypto.randomUUID().replaceAll('-', ''); this.draftKeyInput = input; }
    const generation = this.generation;
    this.busy.set(true);
    let confirmed = false;
    try {
      const result = await this.api.queueProjectKeywordClusterReview(this.organizationId(), this.projectId(), { idempotency_key: this.draftKey, ...command });
      if (generation !== this.generation) return;
      confirmed = result.status >= 400 && result.status < 500;
      if (result.status === 202) {
        const draft = readClusterReviewDraft(result.body['draft']);
        if (!draft || draft.cluster_id !== clusterId || draft.language !== language || draft.min_shared !== minShared) throw new Error();
        confirmed = true;
        const known = this.drafts().some((row) => row.id === draft.id);
        this.drafts.update((rows) => [draft, ...rows.filter((row) => row.id !== draft.id)].slice(0, 50));
        this.permission.set(false);
        this.status.set({ kind: 'success', text: known ? 'This request was already made; its draft request is listed below. Nothing new was requested.'
          : 'Draft requested. Refresh in a minute to see it. Nothing appears beside the cluster until an owner or admin approves it.' });
      } else if (result.status === 403) this.status.set({ kind: 'error', text: 'Only members who can launch jobs can draft cluster names.' });
      else if (result.status === 404) this.status.set({ kind: 'error', text: 'Cluster names are unavailable: the organization’s plan may no longer allow them. Reload the page.' });
      else if (result.status === 409) {
        const { code } = this.conflict(result.body);
        this.status.set({ kind: 'error', text: CODE_CONFLICTS[code]
          ?? 'The draft was not requested. Check that the cluster is still current, the model and account, the token and cost ceilings, and allow AI processing.' });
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

  ask(row: ClusterReview, decision: Decision) {
    if (this.busy() || !this.canReview() || row.state !== DECISION_STATES[decision].from) return;
    if (decision === 'approve' && row.cluster_current === false) return;
    this.status.set(null);
    this.confirming.set({ id: row.id, decision });
    this.focusLater(`kr-confirm-${row.id}`); // the clicked button is replaced by the confirmation
  }

  cancelReview(id: number) { this.confirming.set(null); this.focusLater(`kr-action-${id}`); }

  private focusLater(id: string) { setTimeout(() => document.getElementById(id)?.focus()); }

  /** A decision refreshes both lists: this panel's rows (the decision response has no `cluster_current`) and, through `decided`, the page's clusters. */
  async review(row: ClusterReview) {
    const confirming = this.confirming();
    if (this.busy() || !confirming || confirming.id !== row.id || row.state !== DECISION_STATES[confirming.decision].from) return;
    const decision = confirming.decision, generation = this.generation;
    this.busy.set(true); this.status.set(null);
    let reload: Status = null, applied = false;
    try {
      const result = await this.api.reviewProjectKeywordCluster(this.organizationId(), this.projectId(), row.id,
        { decision, review_sha256: row.review_sha256 });
      if (generation !== this.generation) return;
      if (result.status === 200) {
        const review = readClusterReview(result.body['review']);
        if (!review || review.id !== row.id || review.cluster_id !== row.cluster_id || review.language !== row.language
            || review.review_sha256 !== row.review_sha256 || review.state !== DECISION_STATES[decision].to) throw new Error();
        this.reviews.update((rows) => rows.map((item) => item.id === review.id ? review : item));
        this.confirming.set(null);
        applied = true;
        reload = { kind: 'success', text: DECIDED[decision] };
      } else {
        this.confirming.set(null);
        if (result.status === 403) this.status.set({ kind: 'error', text: 'Only organization owners and admins can review cluster names.' });
        else if (result.status === 404) this.status.set({ kind: 'error', text: 'This review is unavailable, or the organization’s plan no longer allows it. Reload the page.' });
        else if (result.status === 409) {
          applied = true; // the clusters may have changed too
          reload = { kind: 'error', text: 'This review changed, was already reviewed, or its cluster’s keywords changed. The lists were reloaded; check them again.' };
        } else if (result.status === 429) this.status.set({ kind: 'error', text: 'Too many cluster review requests. Try again later.' });
        else throw new Error();
      }
    } catch {
      if (generation === this.generation) {
        this.status.set({ kind: 'error', text: 'This review could not be confirmed. Refresh before trying again; repeating the same decision is safe.' });
      }
    } finally { if (generation === this.generation) this.busy.set(false); }
    if (applied && generation === this.generation) this.decided.emit(); // before `load`, which starts a new generation
    if (reload && generation === this.generation) await this.load(this.organizationId(), this.projectId(), true, reload);
  }
}

export const clusterReviewTurkish: Readonly<Record<string, string>> = {
  'AI cluster names': 'Yapay zekâ küme adları',
  'Loading the cluster reviews.': 'Küme incelemeleri yükleniyor.',
  'The cluster reviews are unavailable right now. Try again later.': 'Küme incelemeleri şu anda kullanılamıyor. Daha sonra tekrar deneyin.',
  'An AI model can draft a short name, the search intents and pillar/subpage roles for one cluster, from its keywords only. An owner or admin must approve the exact draft before it appears beside the cluster; the hub keyword stays the label.':
    'Bir yapay zekâ modeli, yalnızca anahtar kelimelerinden yola çıkarak bir küme için kısa bir ad, arama niyetleri ve ana/alt sayfa rolleri taslağı yazabilir. Taslak, kümenin yanında görünmeden önce bir sahip veya yönetici tam taslağı onaylamalıdır; etiket yine merkez anahtar kelimedir.',
  'Only the cluster\'s market (location, language, device), hub keyword, up to 50 listed member keywords, member total and observed dates are sent to the selected model; no SERP URL, page title, provider figure or organization name.':
    'Seçilen modele yalnızca kümenin pazarı (konum, dil, cihaz), merkez anahtar kelimesi, listelenen en fazla 50 üye anahtar kelime, üye toplamı ve gözlem tarihleri gönderilir; SERP URL’si, sayfa başlığı, sağlayıcı rakamı veya kuruluş adı gönderilmez.',
  'Code keeps a name of at most 80 characters without a link, address or markup, intents from the fixed list, and roles only for listed keywords, once each and with at most one pillar; refused parts are only counted.':
    'Kod yalnızca bağlantı, adres veya işaretleme içermeyen en fazla 80 karakterlik bir adı, sabit listeden niyetleri ve yalnızca listelenen anahtar kelimeler için, her biri bir kez ve en fazla bir ana sayfa olacak şekilde rolleri tutar; reddedilen parçalar yalnızca sayılır.',
  'A draft is shown beside its cluster only after an owner or admin approves it, and only while the cluster\'s keywords stay the same; the hub keyword stays the cluster\'s label.':
    'Taslak, yalnızca bir sahip veya yönetici onayladıktan sonra ve kümenin anahtar kelimeleri aynı kaldığı sürece kümesinin yanında gösterilir; kümenin etiketi yine merkez anahtar kelimedir.',
  'Drafts are requested by members who can launch jobs. You can read the reviews here.': 'Taslakları iş başlatabilen üyeler ister. İncelemeleri burada okuyabilirsiniz.',
  'No cluster to name yet': 'Adlandırılacak küme henüz yok',
  'Clusters appear above once stored search results group your keywords.': 'Saklanan arama sonuçları anahtar kelimelerinizi gruplayınca kümeler yukarıda görünür.',
  'The list of AI models is unavailable right now, so a draft cannot be requested. Refresh to try again.': 'Yapay zekâ modelleri listesi şu anda kullanılamıyor, bu yüzden taslak istenemez. Tekrar denemek için yenileyin.',
  'AI cluster names are off until a standard-access model with structured output and verified prices, and a matching provider account, are configured.':
    'Yapılandırılmış çıktı destekleyen, fiyatları doğrulanmış standart erişimli bir model ve eşleşen bir sağlayıcı hesabı yapılandırılana kadar yapay zekâ küme adları kapalıdır.',
  'Request a draft': 'Taslak isteyin', 'Cluster': 'Küme', 'Choose a cluster': 'Bir küme seçin',
  'Clusters are listed for the shared-pages setting chosen above.': 'Kümeler, yukarıda seçilen ortak sayfa ayarı için listelenir.',
  'Name language': 'Ad dili',
  'This cluster already has an open review in that language. Approve, reject or withdraw it below before requesting another.':
    'Bu kümenin o dilde zaten açık bir incelemesi var. Yenisini istemeden önce aşağıda onaylayın, reddedin veya geri çekin.',
  'Model (structured output, standard access)': 'Model (yapılandırılmış çıktı, standart erişim)', 'Choose a model': 'Bir model seçin',
  'Matching account': 'Eşleşen hesap', 'Choose an account': 'Bir hesap seçin',
  'Output-token ceiling (256–4,096)': 'Çıktı tokeni üst sınırı (256–4.096)',
  'Maximum cost in USD (an estimated ceiling, not an invoice)': 'USD cinsinden azami maliyet (tahmini üst sınır, fatura değil)',
  'Above 0 and at most 100, for example 0.50.': '0’dan büyük ve en fazla 100, örneğin 0.50.',
  'I allow this cluster’s market, hub keyword, member keywords and observed dates to be sent to this model. No search result URL, page title, provider figure or organization name is sent.':
    'Bu kümenin pazarının, merkez anahtar kelimesinin, üye anahtar kelimelerinin ve gözlem tarihlerinin bu modele gönderilmesine izin veriyorum. Arama sonucu URL’si, sayfa başlığı, sağlayıcı rakamı veya kuruluş adı gönderilmez.',
  'Working…': 'İşleniyor…', 'Request a draft (uses one AI unit)': 'Taslak isteyin (bir yapay zekâ birimi kullanır)',
  'Reviews': 'İncelemeler', 'Refresh': 'Yenile', 'No reviews yet': 'Henüz inceleme yok',
  'A finished draft appears here with the keywords the model was shown. Refused parts are only counted.': 'Tamamlanan bir taslak, modele gösterilen anahtar kelimelerle burada görünür. Reddedilen parçalar yalnızca sayılır.',
  'AI-drafted': 'Yapay zekâ taslağı', 'Location': 'Konum', 'shared pages needed': 'gereken ortak sayfa',
  'approved by you': 'sizin onayınızla', 'approved by another member': 'başka bir üyenin onayıyla',
  'rejected by you': 'sizin tarafınızdan reddedildi', 'rejected by another member': 'başka bir üye tarafından reddedildi',
  'withdrawn by you': 'sizin tarafınızdan geri çekildi', 'withdrawn by another member': 'başka bir üye tarafından geri çekildi',
  'Keywords changed, draft again. This review was made for an earlier set of keywords, so it is not shown beside the cluster and cannot be approved. You can still reject or withdraw it.':
    'Anahtar kelimeler değişti, yeniden taslak isteyin. Bu inceleme önceki bir anahtar kelime kümesi için yapıldı; bu yüzden kümenin yanında gösterilmez ve onaylanamaz. Yine de reddedebilir veya geri çekebilirsiniz.',
  'Search intents': 'Arama niyetleri', 'Informational': 'Bilgilendirici', 'Commercial': 'Ticari', 'Navigational': 'Yönlendirici', 'Transactional': 'İşlemsel', 'Local': 'Yerel',
  'Pillar page': 'Ana (sütun) sayfa', 'Subpage': 'Alt sayfa', 'Desktop': 'Masaüstü', 'Mobile': 'Mobil',
  'Keywords the model was shown': 'Modele gösterilen anahtar kelimeler', 'Parts refused by the checks:': 'Kontrollerin reddettiği parçalar:',
  'Confirm the review': 'İncelemeyi onaylayın', 'Cancel': 'İptal', 'Approve…': 'Onayla…', 'Reject…': 'Reddet…', 'Withdraw…': 'Geri çek…',
  'Approve this draft': 'Bu taslağı onayla', 'Reject the draft': 'Taslağı reddet', 'Withdraw the name': 'Adı geri çek',
  'Approve exactly this name, these intents and these roles? They then appear beside the cluster, labelled as drafted by AI and approved by a member, while the cluster’s keywords stay the same. The hub keyword stays the label.':
    'Tam olarak bu ad, bu niyetler ve bu roller onaylansın mı? Bunlar bundan sonra, kümenin anahtar kelimeleri aynı kaldığı sürece, yapay zekânın taslak olarak yazdığı ve bir üyenin onayladığı belirtilerek kümenin yanında görünür. Etiket yine merkez anahtar kelimedir.',
  'Reject this draft? It is never shown beside the cluster, and it cannot be approved later.': 'Bu taslak reddedilsin mi? Kümenin yanında hiç gösterilmez ve daha sonra onaylanamaz.',
  'Withdraw this approved name? It no longer appears beside the cluster and cannot be approved again.': 'Onaylanmış bu ad geri çekilsin mi? Artık kümenin yanında görünmez ve yeniden onaylanamaz.',
  'Only the newest 50 reviews are listed.': 'Yalnızca en yeni 50 inceleme listelenir.',
  'Draft requests': 'Taslak istekleri', 'No draft request yet.': 'Henüz taslak isteği yok.', 'Request': 'İstek', 'review': 'inceleme', 'cluster': 'küme',
  'requested by you': 'sizin isteğiniz', 'requested by another member': 'başka bir üyenin isteği',
  'Only the newest 50 draft requests are listed.': 'Yalnızca en yeni 50 taslak isteği listelenir.',
  [STATE_LABELS['drafted']]: 'Taslak, bir sahip veya yönetici bekleniyor', [STATE_LABELS['approved']]: 'Onaylandı: kümenin yanında gösterilir',
  [STATE_LABELS['rejected']]: 'Reddedildi, asla gösterilmez', [STATE_LABELS['withdrawn']]: 'Geri çekildi: artık gösterilmez',
  [JOB_LABELS['queued']]: 'Sırada', [JOB_LABELS['running']]: 'Çalışıyor', [JOB_LABELS['waiting_provider']]: 'Sağlayıcı bekleniyor',
  [JOB_LABELS['succeeded']]: 'Taslak kaydedildi', [JOB_LABELS['failed']]: 'Başarısız', [JOB_LABELS['cancelled']]: 'İptal edildi', [JOB_LABELS['partially_succeeded']]: 'Kısmen tamamlandı',
  [ERROR_LABELS['review_output_invalid']]: 'yanıtın hiçbir parçası kontrolleri geçemedi (veya yanıt yanlış biçimdeydi), bu yüzden taslak kaydedilmedi',
  [ERROR_LABELS['malformed_response']]: 'model yanıtı istenen biçime uymadı',
  [ERROR_LABELS['request_outcome_unknown']]: 'model isteğinin sonucu bilinmiyor; asla otomatik olarak yeniden istenmez',
  [ERROR_LABELS['credential_unavailable']]: 'sağlayıcı hesabının anahtarı kullanılamıyor',
  [ERROR_LABELS['actor_revoked']]: 'isteyen kişi artık iş başlatamıyor ya da plan artık buna izin vermiyor',
  [ERROR_LABELS['proposal_selection_changed']]: 'istekten sonra küme, model, hesap veya açık bir inceleme değişti, bu yüzden iptal edildi',
  [ERROR_LABELS['cancelled']]: 'iptal edildi', [ERROR_LABELS['handler_failed']]: 'taslak işi bir iç hatayla durdu',
  [DROP_LABELS['unknown_intent']]: 'sabit listenin dışındaki niyetler', [DROP_LABELS['duplicate_intent']]: 'tekrarlanan niyetler',
  [DROP_LABELS['unknown_keyword']]: 'kümede olmayan anahtar kelimeler için roller', [DROP_LABELS['duplicate_keyword']]: 'aynı anahtar kelime için tekrarlanan roller',
  [DROP_LABELS['unknown_role']]: 'ana veya alt sayfa dışındaki roller', [DROP_LABELS['second_pillar']]: 'fazladan ana sayfa rolleri',
  [CODE_CONFLICTS['cluster_review_open']]: 'Bu kümenin o dilde zaten açık bir incelemesi var. Önce aşağıda onaylayın, reddedin veya geri çekin.',
  [CODE_CONFLICTS['cluster_review_in_flight']]: 'Bu küme ve dil için bir taslak zaten çalışıyor. İzlemek için yenileyin.',
  [DECIDED['approve']]: 'Ad onaylandı. Kümenin anahtar kelimeleri aynı kaldığı sürece artık yapay zekâ taslağı etiketiyle kümenin yanında görünür.',
  [DECIDED['reject']]: 'Taslak reddedildi. Hiç gösterilmez; bu küme ve dil için yeni bir taslak istenebilir.',
  [DECIDED['withdraw']]: 'Ad geri çekildi. Artık kümenin yanında görünmez.',
  'The reviews could not be refreshed. The rows shown may be out of date.': 'İncelemeler yenilenemedi. Gösterilen satırlar güncel olmayabilir.',
  'Choose a cluster.': 'Bir küme seçin.', 'Choose a model and a matching account.': 'Bir model ve eşleşen bir hesap seçin.',
  'Enter an output-token ceiling from 256 to 4,096, and no more than the model allows.': '256 ile 4.096 arasında ve modelin izin verdiğinden fazla olmayan bir çıktı tokeni üst sınırı girin.',
  'Enter a maximum cost above 0 and at most 100 USD, with up to 6 decimals.': '0’dan büyük, en fazla 100 USD ve en çok 6 ondalık basamaklı bir azami maliyet girin.',
  'Allow the cluster’s keywords to be sent to the model.': 'Kümenin anahtar kelimelerinin modele gönderilmesine izin verin.',
  'This request was already made; its draft request is listed below. Nothing new was requested.': 'Bu istek zaten yapılmıştı; taslak isteği aşağıda listeleniyor. Yeni bir şey istenmedi.',
  'Draft requested. Refresh in a minute to see it. Nothing appears beside the cluster until an owner or admin approves it.': 'Taslak istendi. Görmek için bir dakika sonra yenileyin. Bir sahip veya yönetici onaylayana kadar kümenin yanında hiçbir şey görünmez.',
  'Only members who can launch jobs can draft cluster names.': 'Küme adı taslaklarını yalnızca iş başlatabilen üyeler isteyebilir.',
  'Cluster names are unavailable: the organization’s plan may no longer allow them. Reload the page.': 'Küme adları kullanılamıyor: kuruluşun planı artık buna izin vermiyor olabilir. Sayfayı yeniden yükleyin.',
  'The draft was not requested. Check that the cluster is still current, the model and account, the token and cost ceilings, and allow AI processing.':
    'Taslak istenmedi. Kümenin hâlâ güncel olduğunu, modeli ve hesabı, token ve maliyet üst sınırlarını kontrol edin ve yapay zekâ işlemeye izin verin.',
  'The AI allowance of this organization is used up or unavailable right now.': 'Bu kuruluşun yapay zekâ hakkı tükendi veya şu anda kullanılamıyor.',
  'Too many AI requests. Try again later.': 'Çok fazla yapay zekâ isteği. Daha sonra tekrar deneyin.',
  'This request could not be confirmed. Requesting the same draft again is safe: it returns the same request instead of a new one.': 'Bu istek doğrulanamadı. Aynı taslağı yeniden istemek güvenlidir: yeni bir istek yerine aynı isteği döndürür.',
  'Only organization owners and admins can review cluster names.': 'Küme adlarını yalnızca kuruluş sahipleri ve yöneticileri inceleyebilir.',
  'This review is unavailable, or the organization’s plan no longer allows it. Reload the page.': 'Bu inceleme kullanılamıyor ya da kuruluşun planı artık buna izin vermiyor. Sayfayı yeniden yükleyin.',
  'This review changed, was already reviewed, or its cluster’s keywords changed. The lists were reloaded; check them again.': 'Bu inceleme değişti, zaten incelendi veya kümesinin anahtar kelimeleri değişti. Listeler yeniden yüklendi; tekrar kontrol edin.',
  'Too many cluster review requests. Try again later.': 'Çok fazla küme incelemesi isteği. Daha sonra tekrar deneyin.',
  'This review could not be confirmed. Refresh before trying again; repeating the same decision is safe.': 'Bu inceleme doğrulanamadı. Yeniden denemeden önce yenileyin; aynı kararı tekrarlamak güvenlidir.',
};
