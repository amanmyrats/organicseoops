import { Title } from '@angular/platform-browser';
import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, DestroyRef, effect, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { combineLatest } from 'rxjs';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';

const LOG_LIMIT = 50;
const GRANT_LIMIT = 20;
const TOOL_LIMIT = 50;
const SOURCE_TYPES = ['finding', 'action'] as const;
const DELIVERY_STATES = ['queued', 'sending', 'sent', 'failed', 'unknown'] as const;
const CONTROL = /[\u0000-\u001f\u007f]/;

type SourceType = (typeof SOURCE_TYPES)[number];
export type SendToWebhook = { id: number; name: string; host: string; state: 'active' | 'disabled'; revision: number;
  created_at: string; disabled_at: string | null };
export type SendToGrant = { id: number; repository: string; repository_id: number; expires_at: string; source_current: boolean;
  connected_by_you: boolean; can_send: boolean };
export type SendToDelivery = {
  id: number; destination_type: 'webhook' | 'github_issue' | 'jira_task' | 'trello_task'; webhook_id: number | null; webhook_name: string | null; host: string;
  github_grant_id: number | null; repository: string | null; task_tool_id: number | null; task_tool_name: string | null;
  item_key: string | null; item_url: string | null; source_type: SourceType; source_id: number; title: string;
  message_sha256: string; attempt: number; retry_of: number | null; state: (typeof DELIVERY_STATES)[number]; status_class: string;
  error_category: string; issue_number: number | null; issue_url: string | null; created_at: string; sent_at: string | null;
  completed_at: string | null; can_resend: boolean;
};
export type TaskKind = 'jira' | 'trello';
/** A Jira Cloud project or Trello list a manager added with their own token; the token never comes back. */
export type SendToTaskTool = { id: number; kind: TaskKind; name: string; host: string; project_key: string; issue_type_id: string;
  list_id: string; state: 'active' | 'disabled'; revision: number; created_at: string; disabled_at: string | null;
  connected_by_you: boolean; can_send: boolean };
/** A destination is one active endpoint, one issues repository or one Jira/Trello destination; a preview and an approval belong to exactly one. */
type Destination = { kind: 'webhook' | 'github' | 'task'; id: number };
type Source = { type: SourceType; id: number };
/** One preview, bound to the source and destination it was asked for (and the delivery it would re-send). */
type Shown = { source: Source; destination: Destination | null; resendOf: number | null; title: string; body: string;
  json: string | null; sha: string; bytes: number; taskKind: TaskKind | null; note: string | null };
type Status = { kind: 'success' | 'error' | 'info'; text: string } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
const isOptionalTime = (value: unknown) => value === null || isTime(value);
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

export function readSendToWebhook(value: unknown): SendToWebhook | null {
  if (!isRecord(value) || !isId(value['id']) || !isText(value['name'], 80) || !value['name'] || !isText(value['host'], 253)
      || !value['host'] || !['active', 'disabled'].includes(value['state'] as string) || !isId(value['revision'])
      || !isTime(value['created_at']) || !isOptionalTime(value['disabled_at'])
      || (value['state'] === 'disabled') !== (value['disabled_at'] !== null)) return null;
  return value as unknown as SendToWebhook;
}

export function readSendToGrant(value: unknown, manager: boolean): SendToGrant | null {
  if (!isRecord(value) || !isId(value['id']) || !isText(value['repository'], 200) || !/^[^/\s]+\/[^/\s]+$/.test(value['repository'])
      || !isId(value['repository_id']) || !isTime(value['expires_at'])
      || ['source_current', 'connected_by_you', 'can_send'].some((key) => typeof value[key] !== 'boolean')) return null;
  // Only a manager who connected a current grant can send with it.
  if (value['can_send'] && (!manager || !value['connected_by_you'] || !value['source_current'])) return null;
  return value as unknown as SendToGrant;
}

const JIRA_SITE = /^(?!-)[a-z0-9-]{1,63}(?<!-)\.atlassian\.net$/;
const JIRA_PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,31}$/;
const DIGITS = /^[0-9]{1,20}$/;
const TRELLO_ID = /^[A-Za-z0-9]{8,64}$/;
const TRELLO_SECRET = /^[A-Za-z0-9]{16,256}$/;
const HEADER_TOKEN = /^[\x21-\x7e]{8,512}$/;
const EMAIL = /^[\x21-\x39\x3b-\x3f\x41-\x7e]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Strict reading of one Jira/Trello destination: only its own target fields, and sendable only by its creator while a manager. */
export function readSendToTaskTool(value: unknown, manager: boolean): SendToTaskTool | null {
  if (!isRecord(value) || !isId(value['id']) || !['jira', 'trello'].includes(value['kind'] as string) || !isText(value['name'], 80)
      || !value['name'] || CONTROL.test(value['name']) || !['active', 'disabled'].includes(value['state'] as string)
      || !isId(value['revision']) || !isTime(value['created_at']) || !isOptionalTime(value['disabled_at'])
      || (value['state'] === 'disabled') !== (value['disabled_at'] !== null)
      || ['connected_by_you', 'can_send'].some((key) => typeof value[key] !== 'boolean')
      || ['host', 'project_key', 'issue_type_id', 'list_id'].some((key) => typeof value[key] !== 'string')) return null;
  const jira = value['kind'] === 'jira';
  if (jira ? !JIRA_SITE.test(value['host'] as string) || !JIRA_PROJECT_KEY.test(value['project_key'] as string)
        || !DIGITS.test(value['issue_type_id'] as string) || value['list_id'] !== ''
      : value['host'] !== 'trello.com' || !TRELLO_ID.test(value['list_id'] as string)
        || value['project_key'] !== '' || value['issue_type_id'] !== '') return null;
  if (value['can_send'] && (!manager || !value['connected_by_you'] || value['state'] !== 'active')) return null;
  return value as unknown as SendToTaskTool;
}

const TASK_FIELDS = ['task_tool_id', 'task_tool_name', 'item_key', 'item_url'] as const;
const isTaskRow = (row: SendToDelivery) => row.destination_type === 'jira_task' || row.destination_type === 'trello_task';

/** Strict reading of one delivery row: it names its endpoint, its repository or its Jira/Trello destination, only one. */
export function readSendToDelivery(value: unknown): SendToDelivery | null {
  if (!isRecord(value) || !isId(value['id']) || !(SOURCE_TYPES as readonly unknown[]).includes(value['source_type'])
      || !isId(value['source_id']) || !isText(value['title'], 300) || !isSha(value['message_sha256']) || !isId(value['attempt'])
      || (value['retry_of'] !== null && !isId(value['retry_of'])) || !(DELIVERY_STATES as readonly unknown[]).includes(value['state'])
      || !['', '2xx', '3xx', '4xx', '5xx'].includes(value['status_class'] as string) || !isText(value['error_category'], 48)
      || !isTime(value['created_at']) || !isOptionalTime(value['sent_at']) || !isOptionalTime(value['completed_at'])
      || typeof value['can_resend'] !== 'boolean' || !isText(value['host'], 253)) return null;
  const noTask = TASK_FIELDS.every((key) => value[key] === null);
  if (value['destination_type'] === 'webhook') {
    if (!isId(value['webhook_id']) || !isText(value['webhook_name'], 80) || value['github_grant_id'] !== null
        || value['repository'] !== null || !noTask) return null;
  } else if (value['destination_type'] === 'github_issue') {
    if (value['webhook_id'] !== null || value['webhook_name'] !== null || !isId(value['github_grant_id'])
        || !isText(value['repository'], 200) || value['host'] !== 'github.com' || !noTask) return null;
  } else if (value['destination_type'] === 'jira_task' || value['destination_type'] === 'trello_task') {
    const trello = value['destination_type'] === 'trello_task', receipt = value['item_key'] !== null || value['item_url'] !== null;
    if (value['webhook_id'] !== null || value['webhook_name'] !== null || value['github_grant_id'] !== null
        || value['repository'] !== null || !isId(value['task_tool_id']) || !isText(value['task_tool_name'], 80) || !value['task_tool_name']
        || (trello ? value['host'] !== 'trello.com' : !/^[a-z0-9-]+\.atlassian\.net$/.test(value['host'] as string))
        || value['issue_number'] !== null || value['issue_url'] !== null) return null;
    if (receipt && (value['state'] !== 'sent' || !isText(value['item_key'], 64) || !value['item_key'] || !isText(value['item_url'], 300))) return null;
  } else return null;
  if ((value['issue_number'] !== null && !isId(value['issue_number'])) || (value['issue_url'] !== null && !isText(value['issue_url'], 512))) return null;
  if (value['state'] !== 'sent' && (value['issue_number'] !== null || value['issue_url'] !== null)) return null;
  if (value['can_resend'] && !['failed', 'unknown'].includes(value['state'] as string)) return null;
  return value as unknown as SendToDelivery;
}

/** The issue link is shown only when it points into the delivery's own repository on github.com. */
export function safeIssueUrl(row: SendToDelivery): string | null {
  const url = row.issue_url, repository = row.repository;
  if (!url || !repository || !isId(row.issue_number)) return null;
  return url.toLowerCase() === `https://github.com/${repository}/issues/${row.issue_number}`.toLowerCase() ? url : null;
}

/** A Jira link only as `https://<the tool's site>/browse/<key>`, a Trello link only as a `https://trello.com/c/<id>` short link. */
export function safeItemUrl(row: SendToDelivery): string | null {
  const url = row.item_url, key = row.item_key;
  if (!url || !key || !isTaskRow(row)) return null;
  if (row.destination_type === 'trello_task') return /^https:\/\/trello\.com\/c\/[A-Za-z0-9]{1,32}$/.test(url) ? url : null;
  return /^[A-Z][A-Z0-9_]{0,31}-[1-9]\d{0,15}$/.test(key) && url === `https://${row.host}/browse/${key}` ? url : null;
}

const STATE_LABELS: Readonly<Record<string, string>> = {
  queued: 'Approved, waiting to send', sending: 'Sending', sent: 'Sent', failed: 'Not delivered',
  unknown: 'Outcome unknown',
};
const STATE_CLASSES: Readonly<Record<string, string>> = {
  queued: 'is-info', sending: 'is-info', sent: 'is-success', failed: 'is-danger', unknown: 'is-warning',
};
/** Why a delivery was not delivered; only shown on a `failed` row (an `unknown` row is worded by its state). */
const FAILURE_REASONS: Readonly<Record<string, string>> = {
  approval_expired: 'the approval expired before it was sent',
  message_changed: 'the finding or action changed after the approval',
  authority_or_destination_changed: 'the sender\'s rights or the repository connection changed',
  authority_or_endpoint_changed: 'the sender\'s rights or the endpoint changed',
  endpoint_disabled: 'the endpoint was disabled',
  credential_unavailable: 'the stored signing secret could not be read',
  authorization_unavailable: 'GitHub refused the connection; reconnect the repository',
  quota_limited: 'GitHub rate limited the request',
  request_outcome_unknown: 'the connection failed before the request was made',
};
/** Jira/Trello rows: the provider is named, and a refused token is fixed by adding the destination again (it can't be edited). */
const TASK_FAILURE_REASONS: Readonly<Record<TaskKind, Readonly<Record<string, string>>>> = {
  jira: {
    authorization_unavailable: 'Jira refused the token or its access; disable this destination and add it again with a current API token',
    quota_limited: 'Jira rate limited the request',
    request_refused: 'Jira refused the issue; check the project key and the issue type id',
  },
  trello: {
    authorization_unavailable: 'Trello refused the key or token; disable this destination and add it again with a current token',
    quota_limited: 'Trello rate limited the request',
    request_refused: 'Trello refused the card; check the list id',
    destination_not_found: 'Trello did not find the list',
  },
};
const TASK_COMMON_REASONS: Readonly<Record<string, string>> = {
  approval_expired: FAILURE_REASONS['approval_expired'], message_changed: FAILURE_REASONS['message_changed'],
  authority_or_destination_changed: 'the sender\'s rights or the Jira or Trello destination changed',
  destination_disabled: 'the destination was disabled',
  destination_unavailable: 'sending to this destination is not available',
  credential_unavailable: 'the stored token could not be read; add the destination again',
  invalid_request: 'the stored destination or message could not be used',
  endpoint_unreachable: 'the service could not be reached; nothing was created',
  egress_denied: 'the platform blocked the connection; nothing was created',
};
function failureReasons(row: SendToDelivery): Readonly<Record<string, string>> {
  if (row.destination_type === 'jira_task') return { ...TASK_COMMON_REASONS, ...TASK_FAILURE_REASONS.jira };
  if (row.destination_type === 'trello_task') return { ...TASK_COMMON_REASONS, ...TASK_FAILURE_REASONS.trello };
  return FAILURE_REASONS;
}
/** Platform-written refusals the page can explain; any other one gets the generic text for its status. */
const REFUSALS: Readonly<Record<string, string>> = {
  'Use an https:// address of at most 512 plain characters.': 'Use an https:// address of at most 512 plain characters.',
  'Use the default HTTPS port.': 'Use the default HTTPS port (no port number in the address).',
  'Use https://host/path with the default port, no credentials, query or fragment.': 'Use https://host/path with the default port, no user name or password, no ?query and no #fragment.',
  'Use a host name, not an IP address.': 'Use a host name, not an IP address.',
  'Use a public host name.': 'Use a public host name (internal names such as .local or .internal are refused).',
  'Disable an endpoint before adding another one.': 'This project already has the most active endpoints allowed. Disable one before adding another.',
  'Name the endpoint in plain text of at most 80 characters.': 'Name the endpoint in plain text of at most 80 characters.',
  'This endpoint is disabled.': 'This endpoint is disabled. Choose another destination.',
  'The message changed since the preview; preview it again.': 'The message changed since the preview. Preview it again.',
  'Only a failed or unknown delivery of this message can be re-sent.': 'Only a delivery that failed or whose outcome is unknown can be re-sent, once.',
  'Only the person who connected this repository can open issues with it, because GitHub shows them as the author.': 'Only the person who connected this repository can open issues with it, because GitHub shows them as the author.',
  'Reconnect this repository for issues before sending.': 'Reconnect this repository for issues before sending.',
  'Only the action\'s current revision can be sent.': 'Only the action\'s current revision can be sent. Open the action again to send its newest revision.',
  'The message is over the size limit.': 'This message is over the size limit and cannot be sent.',
  'This message can\'t be shown as a GitHub issue.': 'This message cannot be shown as a GitHub issue.',
  'Name the destination.': 'Name the destination in plain text of at most 80 characters.',
  'Name the destination in plain text of at most 80 characters.': 'Name the destination in plain text of at most 80 characters.',
  'Enter the destination as plain text.': 'Enter the destination as plain text.',
  'Choose Jira or Trello.': 'Choose Jira or Trello.',
  'Use your Jira Cloud site name, like your-team.atlassian.net.': 'Use your Jira Cloud site name, like your-team.atlassian.net.',
  'Use the Jira project key in capital letters, like SEO.': 'Use the Jira project key in capital letters, like SEO.',
  'Use the numeric id of the Jira issue type.': 'Use the numeric id of the Jira issue type.',
  'Use the id of the Trello list.': 'Use the id of the Trello list (8 to 64 letters and digits).',
  'Enter the credentials this destination needs.': 'Enter the credentials this destination needs.',
  'Enter the email address of your Atlassian account.': 'Enter the email address of your Atlassian account.',
  'Enter the Atlassian API token as shown when you created it.': 'Enter the Atlassian API token as shown when you created it.',
  'Enter the Trello API key and token as letters and digits only.': 'Enter the Trello API key and token as letters and digits only.',
  'Disable a Jira or Trello destination before adding another one.': 'This project already has the most active Jira and Trello destinations allowed. Disable one before adding another.',
  'Webhook secret encryption is not configured on this platform.': 'Storing secrets is not set up on this platform yet, so nothing was added.',
  'This destination is disabled.': 'This destination is disabled. Choose another destination.',
  'Only the person who added this destination can send with it, because the card or issue is created with their own token.':
    'Only the person who added this destination can send with it, because the card or issue is created with their own token.',
  'Sending to this destination is not available.': 'Sending to this destination is not available.',
  'This message has no title to use as a Trello card name.': 'This message has no title to use as a Trello card name.',
  'This message has no title to use as a Jira summary.': 'This message has no title to use as a Jira summary.',
};

/**
 * C11.1d1: send one finding or action to a task tool. Any project member reads the endpoints (host only), the repositories
 * connected for issues and the delivery log, and may preview a message. A project manager adds or disables endpoints and approves
 * one exact previewed message for one destination; nothing is sent by a job, a schedule or a state change. The source comes from
 * the `source_type`/`source_id` query parameters set by "Send to…" on a finding or an action.
 * C11.2e: a manager also adds Jira Cloud projects and Trello lists with their own write-only token; only that person sends
 * to them, and a failed or unknown Jira/Trello delivery can be re-sent once like any other.
 */
@Component({
  selector: 'app-project-send-to',
  imports: [RouterLink, NgTemplateOutlet],
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-shell st" aria-labelledby="st-title">
      <header class="st-head">
        <p class="back-link"><a [routerLink]="['/app/actions', organizationId, projectId]">{{ t("Return to actions") }}</a> · <a [routerLink]="['/app/findings', organizationId, projectId]">{{ t("Findings") }}</a></p>
        <h1 id="st-title" tabindex="-1">{{ t("Send to task tools") }}</h1>
        <p class="lead">{{ t("Send one finding or action to your own webhook, or open it as a GitHub issue, a Jira issue or a Trello card. Every send is one person's approval of one exact, previewed message. Nothing is sent automatically.") }}</p>
      </header>

      @if (loading() && !loaded()) { <p role="status" class="is-loading">{{ t("Loading send-to destinations and the delivery log.") }}</p> }
      @if (loadError()) {
        <div class="empty-state">
          <p role="alert">{{ t("Send-to is unavailable for this project right now.") }}</p>
          <button type="button" class="secondary-button" [disabled]="loading()" (click)="reload()">{{ t("Retry") }}</button>
        </div>
      }
      @if (status(); as message) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert"
          [class.alert-success]="message.kind === 'success'" [class.alert-warning]="message.kind === 'error'" [class.alert-info]="message.kind === 'info'">{{ t(message.text) }}</p>
      }

      @if (loaded()) {
        @if (!canManage()) {
          <p class="alert alert-info">{{ t("Project managers add destinations and send messages. You can read the delivery log and preview a message.") }}</p>
        }

        <section class="card st-card" aria-labelledby="st-compose-title">
          <h2 id="st-compose-title">{{ t("Send a message") }}</h2>
          @if (!source()) {
            <div class="empty-state">
              <strong>{{ t("Choose what to send") }}</strong>
              <p>{{ t('Open a finding or an action and choose "Send to…" to prepare its message here.') }}</p>
              <p><a [routerLink]="['/app/findings', organizationId, projectId]">{{ t("Findings") }}</a> · <a [routerLink]="['/app/actions', organizationId, projectId]">{{ t("Actions") }}</a></p>
            </div>
          } @else {
            <p class="st-meta">{{ t("Source") }}: {{ sourceLabel(source()!.type, source()!.id) }}</p>
            @if (canManage()) {
              @if (!destinations().length) {
                <p class="alert alert-info">{{ t("No destination is ready. Add a webhook endpoint or a Jira or Trello destination below, or connect a repository for issues on the repository connections page.") }}</p>
              } @else {
                <div class="st-field">
                  <label for="st-destination">{{ t("Destination") }}</label>
                  <select id="st-destination" [disabled]="busy()" (change)="chooseDestination($any($event.target).value)">
                    <option value="" [selected]="!destination()">{{ t("Choose a destination") }}</option>
                    @for (item of destinations(); track item.key) {
                      <option [value]="item.key" [selected]="destinationKey() === item.key" lang="">{{ item.label }}</option>
                    }
                  </select>
                  <p class="field-help">{{ t("A webhook receives the signed JSON message. A GitHub issue, Jira issue or Trello card is created with you as its author, using the connection or token you added.") }}</p>
                </div>
              }
            }
            <button type="button" class="secondary-button" [disabled]="busy() || (canManage() && !destination())" (click)="preview()">{{ t(busy() && !shown() ? 'Working…' : 'Preview the exact message') }}</button>
            @if (shown(); as view) { @if (view.resendOf === null) {
              <ng-container [ngTemplateOutlet]="previewBlock" />
            } }
          }
        </section>

        <ng-template #previewBlock>
          @if (shown(); as view) {
            <div class="st-preview" role="region" [attr.aria-label]="t('Message preview')">
              <h3 id="st-preview-title" tabindex="-1">{{ t(previewHeading(view)) }}</h3>
              <p class="st-meta">{{ t("To") }}: <span lang="">{{ destinationText(view.destination) }}</span> · {{ view.bytes }} {{ t("bytes") }}</p>
              <p class="st-subject"><strong>{{ t(view.taskKind === 'jira' ? 'Summary' : view.taskKind === 'trello' ? 'Card name' : 'Title') }}:</strong> <span lang="">{{ view.title }}</span></p>
              @if (view.note) { <p class="st-meta st-note" lang="en">{{ view.note }}</p> }
              <pre class="st-body" lang="">{{ view.body }}</pre>
              @if (view.json) {
                <details class="st-details"><summary>{{ t("Full JSON message (the same content is signed and sent in compact form)") }}</summary><pre class="st-body" lang="">{{ view.json }}</pre></details>
              }
              <p class="st-meta">{{ t("Text from crawled pages is shown and sent as plain text.") }} SHA-256 <code>{{ view.sha }}</code></p>
              @if (canManage() && view.destination && destinationReady(view.destination)) {
                <label class="st-check"><input type="checkbox" [checked]="approved()" [disabled]="busy()" (change)="approved.set($any($event.target).checked)">
                  {{ t(approvalText(view)) }}</label>
                <div class="st-actions">
                  <button type="button" [disabled]="busy() || !approved()" (click)="send()">{{ t(busy() ? 'Working…' : view.resendOf ? 'Re-send this message' : sendLabel(view)) }}</button>
                  <button type="button" class="secondary-button" [disabled]="busy()" (click)="dropPreview()">{{ t("Close preview") }}</button>
                </div>
              } @else {
                <button type="button" class="secondary-button" [disabled]="busy()" (click)="dropPreview()">{{ t("Close preview") }}</button>
              }
            </div>
          }
        </ng-template>

        <section class="card st-card" aria-labelledby="st-log-title">
          <div class="st-row-head">
            <h2 id="st-log-title">{{ t("Delivery log") }}</h2>
            <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Refresh") }}</button>
          </div>
          <p class="st-meta">{{ t("Waiting and sending rows do not update by themselves. Refresh to see their outcome.") }}</p>
          @if (!deliveries().length) {
            <div class="empty-state"><strong>{{ t("Nothing has been sent yet") }}</strong>
              <p>{{ t("Each approved message adds one row here.") }}</p></div>
          } @else {
            <ul class="st-list">
              @for (row of deliveries(); track row.id) {
                <li [class.is-open]="shown()?.resendOf === row.id">
                  <div class="st-text">
                    <strong lang="">{{ row.title }}</strong>
                    <span class="st-meta">{{ deliveryDestination(row) }} · {{ sourceLabel(row.source_type, row.source_id) }} · {{ t("attempt") }} {{ row.attempt }} · {{ when(row.created_at) }}</span>
                    <span><span [class]="'status-pill ' + stateClass(row.state)">{{ t(stateLabel(row.state)) }}</span>
                      @if (row.state === 'sent' && row.status_class) { <span class="st-meta"> HTTP {{ row.status_class }}</span> }
                      @if (row.state === 'sent' && safeIssue(row); as url) { · <a [href]="url" target="_blank" rel="noopener noreferrer">{{ t("Issue") }} #{{ row.issue_number }}</a> }
                      @if (row.state === 'sent' && safeItem(row); as url) { · <a [href]="url" target="_blank" rel="noopener noreferrer">{{ row.destination_type === 'jira_task' ? row.item_key : t("Card") }}</a> }</span>
                    @if (row.state === 'failed' && row.error_category) {
                      <span class="st-meta" [attr.lang]="knownReason(row) ? null : ''">{{ reason(row) }}</span>
                    }
                    @if (row.state === 'unknown') {
                      <span class="st-meta">{{ t(unknownText(row)) }}</span>
                    }
                  </div>
                  @if (canResend(row)) {
                    <button type="button" class="secondary-button" [disabled]="busy()" (click)="prepareResend(row)">{{ t("Re-send…") }}</button>
                  }
                  @if (shown()?.resendOf === row.id) { <div class="st-inline"><ng-container [ngTemplateOutlet]="previewBlock" /></div> }
                </li>
              }
            </ul>
            @if (hasMore()) { <p class="st-meta">{{ t("Only the newest 50 deliveries are listed.") }}</p> }
          }
        </section>

        <section class="card st-card" aria-labelledby="st-hooks-title">
          <h2 id="st-hooks-title">{{ t("Webhook endpoints") }}</h2>
          <p class="st-meta">{{ t("Each message is sent as JSON in a POST request, signed with the header X-OrganicSEOOps-Signature (sha256= HMAC over the time header, a dot and the body). Only the host is shown after an endpoint is added, because the address can carry a token.") }}</p>
          @if (secret(); as created) {
            <div class="alert alert-success st-secret" role="status">
              <p><strong>{{ t("Copy this signing secret now; it is not shown again.") }}</strong> <span lang="">{{ created.name }}</span></p>
              <code class="st-code" lang="">{{ created.secret }}</code>
              <div class="st-actions">
                <button type="button" class="secondary-button" (click)="copySecret()">{{ t("Copy") }}</button>
                <button type="button" class="secondary-button" (click)="secret.set(null)">{{ t("I have stored it") }}</button>
              </div>
            </div>
          }
          @if (!webhooks().length) {
            <div class="empty-state"><strong>{{ t("No endpoint yet") }}</strong>
              <p>{{ t("Sending to a webhook is off until a project manager adds an endpoint.") }}</p></div>
          } @else {
            <ul class="st-list">
              @for (row of webhooks(); track row.id) {
                <li>
                  <div class="st-text">
                    <strong lang="">{{ row.name }}</strong>
                    <span class="st-meta"><span lang="">{{ row.host }}</span> · {{ t("added") }} {{ when(row.created_at) }}@if (row.disabled_at) { · {{ t("disabled") }} {{ when(row.disabled_at) }} }</span>
                    <span><span [class]="'status-pill ' + (row.state === 'active' ? 'is-success' : '')">{{ t(row.state === 'active' ? 'Active' : 'Disabled') }}</span></span>
                  </div>
                  @if (canManage() && row.state === 'active') {
                    @if (confirmDisable() === row.id) {
                      <div class="st-actions">
                        <button type="button" class="danger-button" [id]="'st-confirm-' + row.id" [disabled]="busy()" (click)="disable(row)">{{ t("Disable for good") }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancelDisable(row.id)">{{ t("Cancel") }}</button>
                      </div>
                    } @else {
                      <button type="button" class="secondary-button" [id]="'st-disable-' + row.id" [disabled]="busy()" (click)="startDisable(row.id)">{{ t("Disable…") }}</button>
                    }
                  }
                </li>
              }
            </ul>
          }
          @if (canManage()) {
            <form class="st-form" (submit)="$event.preventDefault(); createWebhook()" novalidate aria-labelledby="st-hook-form-title">
              <h3 id="st-hook-form-title">{{ t("Add an endpoint") }}</h3>
              <div class="st-field">
                <label for="st-hook-name">{{ t("Name") }}</label>
                <input id="st-hook-name" type="text" maxlength="80" autocomplete="off" lang="" [value]="hookName()" [disabled]="busy()" (input)="hookName.set($any($event.target).value)">
              </div>
              <div class="st-field">
                <label for="st-hook-url">{{ t("HTTPS address") }}</label>
                <input id="st-hook-url" type="url" maxlength="512" autocomplete="off" lang="" spellcheck="false" [value]="hookUrl()" [disabled]="busy()" aria-describedby="st-hook-url-help" (input)="hookUrl.set($any($event.target).value)">
                <p id="st-hook-url-help" class="field-help">{{ t("A public https:// address on the default port, without a user name, password, ?query or #fragment. Redirects are not followed.") }}</p>
              </div>
              <button type="submit" [disabled]="busy()">{{ t(busy() ? 'Working…' : 'Add endpoint') }}</button>
            </form>
          }
        </section>

        <section class="card st-card" aria-labelledby="st-issues-title">
          <h2 id="st-issues-title">{{ t("GitHub issues") }}</h2>
          @if (!issuesConfigured()) {
            <p class="alert alert-info">{{ t("Opening GitHub issues is off on this platform until its GitHub App for issues is set up.") }}</p>
          } @else {
            <p class="st-meta">{{ t("An issue is opened as the GitHub user who connected the repository for issues, so only that person can send to it. Connections expire after a few hours and then need to be reconnected.") }}
              <a [routerLink]="['/app/repositories', organizationId, projectId]">{{ t("Repository connections") }}</a></p>
            @if (!grants().length) {
              <div class="empty-state"><strong>{{ t("No repository is connected for issues") }}</strong>
                <p>{{ t("Connect one on the repository connections page.") }}</p></div>
            } @else {
              <ul class="st-list">
                @for (row of grants(); track row.id) {
                  <li>
                    <div class="st-text">
                      <strong lang="">{{ row.repository }}</strong>
                      <span class="st-meta">{{ t("connection expires") }} {{ when(row.expires_at) }}</span>
                      <span class="st-meta">{{ t(grantText(row)) }}</span>
                    </div>
                  </li>
                }
              </ul>
              @if (grantsHaveMore()) { <p class="st-meta">{{ t("Only the newest 20 repositories are listed.") }}</p> }
            }
          }
        </section>

        <section class="card st-card" aria-labelledby="st-tools-title">
          <h2 id="st-tools-title">{{ t("Jira and Trello") }}</h2>
          <p class="st-meta">{{ t("A Jira issue or Trello card is created with the API token of the manager who added the destination, so only that person can send to it. Tokens are stored encrypted, are never shown again and are never checked against Jira or Trello when added: the first send shows whether they work.") }}</p>
          @if (!taskTools().length) {
            <div class="empty-state"><strong>{{ t("No Jira or Trello destination yet") }}</strong>
              <p>{{ t("Sending to Jira or Trello is off until a project manager adds a destination with their own token.") }}</p></div>
          } @else {
            <ul class="st-list">
              @for (row of taskTools(); track row.id) {
                <li>
                  <div class="st-text">
                    <strong lang="">{{ row.name }}</strong>
                    <span class="st-meta">{{ t(row.kind === 'jira' ? 'Jira' : 'Trello') }} · <span lang="">{{ toolTarget(row) }}</span> · {{ t("added") }} {{ when(row.created_at) }}@if (row.disabled_at) { · {{ t("disabled") }} {{ when(row.disabled_at) }} }</span>
                    <span><span [class]="'status-pill ' + (row.state === 'active' ? 'is-success' : '')">{{ t(row.state === 'active' ? 'Active' : 'Disabled') }}</span>
                      @if (row.state === 'active') { <span class="st-meta"> {{ t(toolText(row)) }}</span> }</span>
                  </div>
                  @if (canManage() && row.state === 'active') {
                    @if (confirmToolDisable() === row.id) {
                      <div class="st-actions">
                        <button type="button" class="danger-button" [id]="'st-tool-confirm-' + row.id" [disabled]="busy()" (click)="disableTool(row)">{{ t("Disable for good") }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy()" (click)="cancelToolDisable(row.id)">{{ t("Cancel") }}</button>
                      </div>
                    } @else {
                      <button type="button" class="secondary-button" [id]="'st-tool-disable-' + row.id" [disabled]="busy()" (click)="startToolDisable(row.id)">{{ t("Disable…") }}</button>
                    }
                  }
                </li>
              }
            </ul>
            @if (taskToolsHaveMore()) { <p class="st-meta">{{ t("Only the newest 50 Jira and Trello destinations are listed.") }}</p> }
          }
          @if (canManage()) {
            <form class="st-form" (submit)="$event.preventDefault(); createTool()" novalidate aria-labelledby="st-tool-form-title" autocomplete="off">
              <h3 id="st-tool-form-title">{{ t("Add a Jira or Trello destination") }}</h3>
              <fieldset class="st-kind" [disabled]="busy()">
                <legend>{{ t("Tool") }}</legend>
                <label><input type="radio" name="st-tool-kind" value="jira" [checked]="toolKind() === 'jira'" (change)="chooseToolKind('jira')"> Jira Cloud</label>
                <label><input type="radio" name="st-tool-kind" value="trello" [checked]="toolKind() === 'trello'" (change)="chooseToolKind('trello')"> Trello</label>
              </fieldset>
              <div class="st-field">
                <label for="st-tool-name">{{ t("Name") }}</label>
                <input id="st-tool-name" type="text" maxlength="80" autocomplete="off" lang="" [value]="toolName()" [disabled]="busy()" (input)="toolName.set($any($event.target).value)">
              </div>
              @if (toolKind() === 'jira') {
                <div class="st-field">
                  <label for="st-tool-site">{{ t("Jira Cloud site") }}</label>
                  <input id="st-tool-site" type="text" maxlength="100" autocomplete="off" lang="" spellcheck="false" placeholder="your-team.atlassian.net" [value]="toolSite()" [disabled]="busy()" aria-describedby="st-tool-site-help" (input)="toolSite.set($any($event.target).value)">
                  <p id="st-tool-site-help" class="field-help">{{ t("Only Jira Cloud sites ending in .atlassian.net are supported.") }}</p>
                </div>
                <div class="st-pair">
                  <div class="st-field">
                    <label for="st-tool-key">{{ t("Project key") }}</label>
                    <input id="st-tool-key" type="text" maxlength="32" autocomplete="off" lang="" spellcheck="false" placeholder="SEO" [value]="toolProjectKey()" [disabled]="busy()" (input)="toolProjectKey.set($any($event.target).value)">
                  </div>
                  <div class="st-field">
                    <label for="st-tool-type">{{ t("Issue type id") }}</label>
                    <input id="st-tool-type" type="text" inputmode="numeric" maxlength="20" autocomplete="off" lang="" spellcheck="false" [value]="toolIssueType()" [disabled]="busy()" aria-describedby="st-tool-type-help" (input)="toolIssueType.set($any($event.target).value)">
                  </div>
                </div>
                <p id="st-tool-type-help" class="field-help">{{ t("The issue type id is the number in the address when a Jira administrator opens the issue type (for example Task) under Issue types.") }}</p>
                <div class="st-field">
                  <label for="st-tool-email">{{ t("Atlassian account email") }}</label>
                  <input id="st-tool-email" type="email" maxlength="254" autocomplete="off" lang="" spellcheck="false" [value]="toolEmail()" [disabled]="busy()" (input)="toolEmail.set($any($event.target).value)">
                </div>
                <div class="st-field">
                  <label for="st-tool-token">{{ t("Atlassian API token") }}</label>
                  <input id="st-tool-token" type="password" maxlength="512" autocomplete="off" lang="" spellcheck="false" [value]="toolSecret()" [disabled]="busy()" aria-describedby="st-tool-token-help" (input)="toolSecret.set($any($event.target).value)">
                  <p id="st-tool-token-help" class="field-help">{{ t("Create an API token in your Atlassian account security settings. Issues are created as this account.") }}</p>
                </div>
              } @else {
                <div class="st-field">
                  <label for="st-tool-list">{{ t("Trello list id") }}</label>
                  <input id="st-tool-list" type="text" maxlength="64" autocomplete="off" lang="" spellcheck="false" [value]="toolList()" [disabled]="busy()" aria-describedby="st-tool-list-help" (input)="toolList.set($any($event.target).value)">
                  <p id="st-tool-list-help" class="field-help">{{ t("The list's id, 8 to 64 letters and digits (shown as idList in a card's JSON export).") }}</p>
                </div>
                <div class="st-field">
                  <label for="st-tool-api-key">{{ t("Trello API key") }}</label>
                  <input id="st-tool-api-key" type="password" maxlength="256" autocomplete="off" lang="" spellcheck="false" [value]="toolKey()" [disabled]="busy()" (input)="toolKey.set($any($event.target).value)">
                </div>
                <div class="st-field">
                  <label for="st-tool-trello-token">{{ t("Trello token") }}</label>
                  <input id="st-tool-trello-token" type="password" maxlength="256" autocomplete="off" lang="" spellcheck="false" [value]="toolSecret()" [disabled]="busy()" aria-describedby="st-tool-trello-help" (input)="toolSecret.set($any($event.target).value)">
                  <p id="st-tool-trello-help" class="field-help">{{ t("Create the API key and token for a Trello Power-Up you own. Cards are created as the Trello account that made the token.") }}</p>
                </div>
              }
              <p class="field-help">{{ t("The token is sent once to OrganicSEOOps, stored encrypted and never shown again.") }}</p>
              <button type="submit" [disabled]="busy()">{{ t(busy() ? 'Working…' : 'Add destination') }}</button>
            </form>
          }
        </section>
      }
    </section>
  `,
  styles: `
    .st { display: grid; gap: var(--space-4); }
    .st h1, .st h2, .st h3 { margin: 0; }
    .st-card { display: grid; gap: var(--space-3); min-width: 0; }
    .st-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); overflow-wrap: anywhere; }
    .st-field { display: grid; gap: var(--space-1); min-width: 0; }
    .st-field label { font-weight: var(--weight-medium); }
    .st-field .field-help { margin: 0; }
    .st-field select, .st-field input { max-width: 100%; }
    .st-form { display: grid; gap: var(--space-3); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .st-form .field-help { margin: 0; }
    .st-kind { display: flex; flex-wrap: wrap; gap: var(--space-3); margin: 0; padding: 0; border: 0; }
    .st-kind legend { margin-bottom: var(--space-1); padding: 0; font-weight: var(--weight-medium); }
    .st-kind label { display: inline-flex; align-items: center; gap: var(--space-1); }
    .st-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: var(--space-3); }
    .st-note { font-style: italic; }
    .st-row-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
    .st-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .st-list > li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
      padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .st-list > li.is-open { border-color: var(--color-accent); background: var(--color-accent-soft); }
    .st-text { display: grid; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
    .st-inline { flex-basis: 100%; min-width: 0; }
    .st-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
    .st-preview { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-accent);
      border-radius: var(--radius-md); background: var(--color-accent-soft); min-width: 0; }
    .st-subject { margin: 0; overflow-wrap: anywhere; }
    .st-body { margin: 0; max-height: 24rem; overflow: auto; padding: var(--space-3); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); color: var(--color-text);
      font-family: var(--font-mono, monospace); font-size: var(--text-sm); white-space: pre-wrap; overflow-wrap: anywhere; }
    .st-details summary { cursor: pointer; font-weight: var(--weight-medium); }
    .st-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .st-check input { margin-top: 0.2rem; }
    .st-secret { display: grid; gap: var(--space-2); }
    .st-secret p { margin: 0; }
    .st-code { font-family: var(--font-mono, monospace); overflow-wrap: anywhere; user-select: all; }
    .st button { margin: 0; justify-self: start; }
  `,
})
export class ProjectSendTo implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(sendToTurkish, text) : text; }

  organizationId = 0;
  projectId = 0;
  readonly loading = signal(true);
  readonly loaded = signal(false);
  readonly loadError = signal(false);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly canManage = signal(false);
  readonly issuesConfigured = signal(false);
  readonly webhooks = signal<SendToWebhook[]>([]);
  readonly grants = signal<SendToGrant[]>([]);
  readonly grantsHaveMore = signal(false);
  readonly deliveries = signal<SendToDelivery[]>([]);
  readonly hasMore = signal(false);
  readonly source = signal<Source | null>(null);
  readonly destination = signal<Destination | null>(null);
  readonly shown = signal<Shown | null>(null);
  readonly approved = signal(false);
  readonly confirmDisable = signal(0);
  readonly hookName = signal('');
  readonly hookUrl = signal('');
  /** The signing secret from the create answer, in memory only; any reload drops it. */
  readonly secret = signal<{ name: string; secret: string } | null>(null);
  readonly taskTools = signal<SendToTaskTool[]>([]);
  readonly taskToolsHaveMore = signal(false);
  readonly confirmToolDisable = signal(0);
  readonly toolKind = signal<TaskKind>('jira');
  readonly toolName = signal('');
  readonly toolSite = signal('');
  readonly toolProjectKey = signal('');
  readonly toolIssueType = signal('');
  readonly toolList = signal('');
  readonly toolEmail = signal('');
  /** Write-only credentials, in memory only until the add answer; cleared on success, a kind switch, a project change or leaving. */
  readonly toolKey = signal('');
  readonly toolSecret = signal('');

  /** Managers send to an active endpoint, to a repository they connected for issues while it is current, or to a Jira/Trello destination they added. */
  readonly destinations = computed(() => [
    ...this.webhooks().filter((row) => row.state === 'active')
      .map((row) => ({ key: `webhook:${row.id}`, label: `${this.t('Webhook')}: ${row.name} (${row.host})` })),
    ...this.grants().filter((row) => row.can_send)
      .map((row) => ({ key: `github:${row.id}`, label: `${this.t('GitHub issue in')} ${row.repository}` })),
    ...this.taskTools().filter((row) => row.can_send)
      .map((row) => ({ key: `task:${row.id}`, label: this.toolLabel(row) })),
  ]);
  readonly destinationKey = computed(() => { const value = this.destination(); return value ? `${value.kind}:${value.id}` : ''; });
  private generation = 0;
  private sendEpoch = 0;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Send to task tools')} — OrganicSEOOps`));
    destroy.onDestroy(() => { this.generation++; this.sendEpoch++; this.secret.set(null); this.clearToolSecrets(); });
  }

  ngOnInit() {
    void this.loadProductLanguage();
    combineLatest([this.route.paramMap, this.route.queryParamMap]).pipe(takeUntilDestroyed(this.destroy)).subscribe(([params, query]) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      const type = query.get('source_type'), id = Number(query.get('source_id'));
      this.source.set((SOURCE_TYPES as readonly (string | null)[]).includes(type) && /^[1-9]\d{0,15}$/.test(query.get('source_id') ?? '') && isId(id)
        ? { type: type as SourceType, id } : null);
      this.destination.set(null); this.dropPreview(); this.status.set(null);
      if (isId(this.organizationId) && isId(this.projectId)) void this.load(false);
      else { this.loading.set(false); this.loaded.set(false); this.loadError.set(true); }
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  day(value: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : value.slice(0, 10);
  }
  when(value: string) { return `${this.day(value)} ${value.slice(11, 16)} UTC`; }
  /** An action is named by its revision record id (`ActionReview`), not its revision number. */
  sourceLabel(type: SourceType, id: number) { return `${this.t(type === 'finding' ? 'finding' : 'action record')} #${id}`; }
  stateLabel(state: string) { return STATE_LABELS[state] ?? state; }
  stateClass(state: string) { return STATE_CLASSES[state] ?? ''; }
  knownReason(row: SendToDelivery) { return Object.hasOwn(failureReasons(row), row.error_category); }
  reason(row: SendToDelivery) { return this.knownReason(row) ? this.t(failureReasons(row)[row.error_category]) : row.error_category; }
  safeIssue(row: SendToDelivery) { return safeIssueUrl(row); }
  safeItem(row: SendToDelivery) { return safeItemUrl(row); }
  unknownText(row: SendToDelivery) {
    if (isTaskRow(row)) return 'It may have been created. Check the Jira project or Trello list before re-sending; a re-send can create a duplicate.';
    return row.destination_type === 'github_issue'
      ? 'It may have been opened. Check the repository\'s issues before re-sending; a re-send can open a second issue.'
      : 'It may have arrived. Check the receiving tool before re-sending; a re-send can make a duplicate.';
  }
  deliveryDestination(row: SendToDelivery) {
    if (row.destination_type === 'jira_task') return `${this.t('Jira issue in')} ${row.task_tool_name} (${row.host})`;
    if (row.destination_type === 'trello_task') return `${this.t('Trello card in')} ${row.task_tool_name}`;
    return row.destination_type === 'github_issue' ? `${this.t('GitHub issue in')} ${row.repository}` : `${this.t('Webhook')}: ${row.webhook_name} (${row.host})`;
  }
  canResend(row: SendToDelivery) { return row.can_resend && this.canManage(); }
  destinationText(value: Destination | null) {
    if (!value) return this.t('no destination chosen (plain message)');
    if (value.kind === 'github') {
      const grant = this.grants().find((row) => row.id === value.id);
      return grant ? `${this.t('GitHub issue in')} ${grant.repository}` : `${this.t('GitHub issue')} #${value.id}`;
    }
    if (value.kind === 'task') {
      const tool = this.taskTools().find((row) => row.id === value.id);
      return tool ? this.toolLabel(tool) : `${this.t('Jira or Trello destination')} #${value.id}`;
    }
    const hook = this.webhooks().find((row) => row.id === value.id);
    return hook ? `${this.t('Webhook')}: ${hook.name} (${hook.host})` : `${this.t('Webhook')} #${value.id}`;
  }
  toolLabel(row: SendToTaskTool) {
    return row.kind === 'jira' ? `${this.t('Jira issue in')} ${row.name} (${row.host}, ${row.project_key})` : `${this.t('Trello card in')} ${row.name}`;
  }
  toolTarget(row: SendToTaskTool) {
    return row.kind === 'jira' ? `${row.host} · ${row.project_key} · ${this.t('issue type')} ${row.issue_type_id}` : `${this.t('list')} ${row.list_id}`;
  }
  toolText(row: SendToTaskTool) {
    if (row.can_send) return 'You can send here.';
    if (!row.connected_by_you) return 'Added by another member. Only they can send with it, because it uses their own token.';
    return 'Only project managers can send.';
  }
  previewHeading(view: Shown) {
    if (view.taskKind) return view.taskKind === 'jira' ? 'Jira issue that would be created' : 'Trello card that would be created';
    return view.destination?.kind === 'github' ? 'Issue that would be opened' : 'Message that would be sent';
  }
  approvalText(view: Shown) {
    if (view.taskKind === 'jira') return 'I approve creating exactly this Jira issue with my own token. Everyone who can see the Jira project sees it, and it cannot be recalled from here.';
    if (view.taskKind === 'trello') return 'I approve creating exactly this Trello card with my own token. Everyone who can see the board sees it, and it cannot be recalled from here.';
    return view.destination?.kind === 'github' ? 'I approve opening exactly this issue. It is public to everyone who can see the repository and cannot be recalled from here.'
      : 'I approve sending exactly this message to this endpoint. It leaves OrganicSEOOps and cannot be recalled.';
  }
  sendLabel(view: Shown) {
    if (view.taskKind) return view.taskKind === 'jira' ? 'Create the Jira issue' : 'Create the Trello card';
    return view.destination?.kind === 'github' ? 'Open the issue' : 'Send the message';
  }
  grantText(row: SendToGrant) {
    if (row.can_send) return 'You can open issues here.';
    if (!row.source_current) return 'Reconnect this repository for issues: the connection expired or changed.';
    if (!row.connected_by_you) return 'Connected by another member. Only they can open issues with it, because GitHub shows them as the author.';
    return 'Only project managers can open issues.';
  }
  /** Whether this destination can still be sent to by the person asking, from the loaded overview. */
  destinationReady(value: Destination) {
    if (value.kind === 'github') return this.grants().some((row) => row.id === value.id && row.can_send);
    if (value.kind === 'task') return this.taskTools().some((row) => row.id === value.id && row.can_send);
    return this.webhooks().some((row) => row.id === value.id && row.state === 'active');
  }

  chooseDestination(key: string) {
    const match = /^(webhook|github|task):([1-9]\d*)$/.exec(key);
    const next = match && this.destinations().some((item) => item.key === key) ? { kind: match[1] as Destination['kind'], id: Number(match[2]) } : null;
    this.destination.set(next);
    // A preview belongs to one destination: an issue is rendered and hashed differently from the webhook message.
    if (this.shown()?.resendOf === null) this.dropPreview();
  }
  dropPreview() { this.sendEpoch++; this.shown.set(null); this.approved.set(false); this.busy.set(false); }
  startDisable(id: number) { this.confirmDisable.set(id); this.focusLater(`st-confirm-${id}`); }
  cancelDisable(id: number) { this.confirmDisable.set(0); this.focusLater(`st-disable-${id}`); }
  startToolDisable(id: number) { this.confirmToolDisable.set(id); this.focusLater(`st-tool-confirm-${id}`); }
  cancelToolDisable(id: number) { this.confirmToolDisable.set(0); this.focusLater(`st-tool-disable-${id}`); }
  chooseToolKind(kind: TaskKind) { if (kind !== this.toolKind()) { this.toolKind.set(kind); this.clearToolSecrets(); } }
  private clearToolSecrets() { this.toolKey.set(''); this.toolSecret.set(''); }
  private focusLater(id: string) { setTimeout(() => document.getElementById(id)?.focus()); }

  /** A manual refresh drops the shown secret and keeps the rows until the answer arrives. */
  async reload() { this.secret.set(null); await this.load(this.loaded()); }

  private async load(refresh: boolean, notice: Status = null) {
    const generation = ++this.generation;
    this.loading.set(true); this.loadError.set(false); this.status.set(notice);
    if (!refresh) {
      this.loaded.set(false); this.webhooks.set([]); this.grants.set([]); this.deliveries.set([]); this.secret.set(null);
      this.taskTools.set([]); this.confirmDisable.set(0); this.confirmToolDisable.set(0); this.clearToolSecrets();
    }
    try {
      const result = await this.api.projectSendTo(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      const body = result.body, manager = body['can_manage'];
      if (result.status !== 200 || typeof manager !== 'boolean' || typeof body['issues_configured'] !== 'boolean'
          || !Array.isArray(body['webhooks']) || !Array.isArray(body['issue_grants'])
          || body['issue_grants'].length > GRANT_LIMIT || !Array.isArray(body['deliveries']) || body['deliveries'].length > LOG_LIMIT
          || typeof body['has_more'] !== 'boolean' || typeof body['issue_grants_has_more'] !== 'boolean'
          || !Array.isArray(body['task_tools']) || body['task_tools'].length > TOOL_LIMIT
          || typeof body['task_tools_has_more'] !== 'boolean') throw new Error();
      const webhooks = (body['webhooks'] as unknown[]).map(readSendToWebhook);
      const grants = (body['issue_grants'] as unknown[]).map((row) => readSendToGrant(row, manager));
      const tools = (body['task_tools'] as unknown[]).map((row) => readSendToTaskTool(row, manager));
      const deliveries = (body['deliveries'] as unknown[]).map(readSendToDelivery);
      if ([...webhooks, ...grants, ...tools, ...deliveries].some((row) => row === null)) throw new Error();
      if (!manager && (deliveries as SendToDelivery[]).some((row) => row.can_resend)) throw new Error();
      this.canManage.set(manager); this.issuesConfigured.set(body['issues_configured'] as boolean);
      this.webhooks.set(webhooks as SendToWebhook[]); this.grants.set(grants as SendToGrant[]);
      this.grantsHaveMore.set(body['issue_grants_has_more'] as boolean);
      this.taskTools.set(tools as SendToTaskTool[]); this.taskToolsHaveMore.set(body['task_tools_has_more'] as boolean);
      this.deliveries.set(deliveries as SendToDelivery[]); this.hasMore.set(body['has_more'] as boolean);
      // A chosen destination or an open preview stays only while it can still be used.
      const chosen = this.destination();
      if (chosen && (!manager || !this.destinationReady(chosen))) this.destination.set(null);
      const view = this.shown();
      if (view && (view.resendOf !== null ? !(deliveries as SendToDelivery[]).some((row) => row.id === view.resendOf && row.can_resend)
        : view.destination && (!manager || !this.destinationReady(view.destination)))) this.dropPreview();
      if (!(webhooks as SendToWebhook[]).some((row) => row.id === this.confirmDisable() && row.state === 'active')) this.confirmDisable.set(0);
      if (!(tools as SendToTaskTool[]).some((row) => row.id === this.confirmToolDisable() && row.state === 'active')) this.confirmToolDisable.set(0);
      this.loaded.set(true);
    } catch {
      if (generation !== this.generation) return;
      if (refresh) this.status.set({ kind: 'error', text: notice ? notice.text : 'The send-to page could not be refreshed. The rows shown may be out of date.' });
      else this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  private refusal(status: number, body: Record<string, unknown>, fallback: string) {
    const errors = body['errors'], first = Array.isArray(errors) && isRecord(errors[0]) ? errors[0]['message'] : undefined;
    if (typeof first === 'string' && Object.hasOwn(REFUSALS, first)) return REFUSALS[first];
    if (status === 403) return 'Only project managers can change endpoints or send messages.';
    if (status === 404) return 'This destination, finding or action is not available in this project any more. Refresh the page.';
    if (status === 429) return 'Too many send-to requests. Try again later.';
    if (status === 400 || status === 409) return fallback;
    return 'This request could not be confirmed. Refresh the page before trying again.';
  }

  async preview() {
    const source = this.source();
    if (this.busy() || !source || (this.canManage() && !this.destination())) return;
    const destination = this.canManage() ? this.destination() : null;
    const taskKind = destination?.kind === 'task' ? this.taskTools().find((row) => row.id === destination.id)?.kind : null;
    if (destination?.kind === 'task' && !taskKind) return;
    await this.previewFor(source, destination, taskKind ?? null, null, null);
  }

  /** A re-send previews the row's own source for its own destination and is offered only when the message is unchanged. */
  async prepareResend(row: SendToDelivery) {
    if (this.busy() || !this.canResend(row)) return;
    const destination: Destination = row.destination_type === 'github_issue' ? { kind: 'github', id: row.github_grant_id! }
      : isTaskRow(row) ? { kind: 'task', id: row.task_tool_id! } : { kind: 'webhook', id: row.webhook_id! };
    const taskKind: TaskKind | null = row.destination_type === 'jira_task' ? 'jira' : row.destination_type === 'trello_task' ? 'trello' : null;
    await this.previewFor({ type: row.source_type, id: row.source_id }, destination, taskKind, row.id, row.message_sha256);
  }

  private async previewFor(source: Source, destination: Destination | null, taskKind: TaskKind | null, resendOf: number | null, expectedSha: string | null) {
    this.dropPreview(); this.status.set(null);
    const epoch = this.sendEpoch, organizationId = this.organizationId, projectId = this.projectId;
    const command: Record<string, unknown> = { source_type: source.type, source_id: source.id };
    if (destination) command[destinationField(destination)] = destination.id;
    this.busy.set(true);
    try {
      const result = await this.api.previewProjectSendTo(organizationId, projectId, command);
      if (epoch !== this.sendEpoch || this.destroy.destroyed) return;
      if (result.status !== 200) { this.status.set({ kind: 'error', text: this.refusal(result.status, result.body, 'This message cannot be previewed.') }); return; }
      const view = readPreview(result.body, source, destination, taskKind, projectId);
      if (!view) throw new Error();
      if (expectedSha !== null && view.sha !== expectedSha) {
        this.status.set({ kind: 'info', text: 'The message changed since this delivery, so it cannot be re-sent. Send it as a new message from its finding or action.' });
        return;
      }
      this.shown.set({ ...view, resendOf });
      setTimeout(() => document.getElementById('st-preview-title')?.focus());
    } catch {
      if (epoch === this.sendEpoch) this.status.set({ kind: 'error', text: 'The preview could not be read. Try again.' });
    } finally { if (epoch === this.sendEpoch) this.busy.set(false); }
  }

  async send() {
    const view = this.shown();
    if (this.busy() || !view || !view.destination || !this.approved() || !this.canManage() || !this.destinationReady(view.destination)) return;
    const destination = view.destination;
    const command: Record<string, unknown> = { source_type: view.source.type, source_id: view.source.id, message_sha256: view.sha,
      [destinationField(destination)]: destination.id };
    if (view.resendOf !== null) command['resend_of'] = view.resendOf;
    const epoch = this.sendEpoch;
    this.busy.set(true); this.status.set(null);
    try {
      const result = await this.api.sendProjectSendTo(this.organizationId, this.projectId, command);
      if (epoch !== this.sendEpoch || this.destroy.destroyed) return;
      if (result.status !== 202) {
        const text = this.refusal(result.status, result.body, 'This message was not sent.');
        this.shown.set(null); this.approved.set(false);
        await this.load(true, { kind: 'error', text });
        return;
      }
      const row = readSendToDelivery(isRecord(result.body) ? result.body['delivery'] : null);
      const matches = !!row && row.source_type === view.source.type && row.source_id === view.source.id && row.message_sha256 === view.sha
        && (destination.kind === 'github' ? row.destination_type === 'github_issue' && row.github_grant_id === destination.id
          : destination.kind === 'task' ? row.destination_type === `${view.taskKind}_task` && row.task_tool_id === destination.id
          : row.destination_type === 'webhook' && row.webhook_id === destination.id)
        && (view.resendOf === null || row.retry_of === view.resendOf);
      this.shown.set(null); this.approved.set(false);
      const done = destination.kind === 'github' ? 'Approved. The issue is being opened; refresh the log to see its number.'
        : view.taskKind === 'jira' ? 'Approved. The Jira issue is being created; refresh the log to see its link.'
        : view.taskKind === 'trello' ? 'Approved. The Trello card is being created; refresh the log to see its link.'
        : 'Approved. The message is being sent; refresh the log to see the outcome.';
      await this.load(true, matches
        ? { kind: 'success', text: done }
        : { kind: 'error', text: 'The send could not be confirmed. Check the delivery log before trying again; nothing is retried automatically.' });
    } catch {
      if (epoch !== this.sendEpoch) return;
      this.shown.set(null); this.approved.set(false);
      await this.load(true, { kind: 'error', text: 'The send could not be confirmed. Check the delivery log before trying again; nothing is retried automatically.' });
    } finally { if (epoch === this.sendEpoch) this.busy.set(false); }
  }

  async createWebhook() {
    if (this.busy() || !this.canManage()) return;
    const name = this.hookName().trim(), url = this.hookUrl().trim();
    const fail = (text: string) => this.status.set({ kind: 'error', text });
    this.status.set(null);
    if (!name || name.length > 80 || CONTROL.test(name)) return fail('Enter a name of 1 to 80 characters.');
    if (!/^https:\/\/[^\s]+$/.test(url) || url.length > 512) return fail('Enter an https:// address of at most 512 characters.');
    const generation = this.generation;
    this.busy.set(true);
    try {
      const result = await this.api.createProjectSendToWebhook(this.organizationId, this.projectId, { name, url });
      if (generation !== this.generation || this.destroy.destroyed) return;
      if (result.status !== 201) { fail(this.refusal(result.status, result.body, 'This endpoint was not added.')); return; }
      const row = readSendToWebhook(result.body['webhook']), secret = result.body['secret'];
      if (!row || row.state !== 'active' || row.name !== name || typeof secret !== 'string' || secret.length < 16 || secret.length > 200) throw new Error();
      this.webhooks.update((rows) => [row, ...rows.filter((item) => item.id !== row.id)]);
      this.secret.set({ name: row.name, secret }); this.hookName.set(''); this.hookUrl.set('');
    } catch {
      if (generation === this.generation) fail('Adding the endpoint could not be confirmed. Refresh the page to see whether it was added.');
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async copySecret() {
    const value = this.secret()?.secret;
    if (!value) return;
    try { await navigator.clipboard.writeText(value); this.status.set({ kind: 'info', text: 'Copied.' }); }
    catch { this.status.set({ kind: 'info', text: 'Copying is not available here. Select the secret and copy it.' }); }
  }

  async disable(row: SendToWebhook) {
    if (this.busy() || !this.canManage() || this.confirmDisable() !== row.id) return;
    const generation = this.generation;
    this.busy.set(true); this.status.set(null);
    let notice: Status = null;
    try {
      const result = await this.api.disableProjectSendToWebhook(this.organizationId, this.projectId, row.id);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const saved = result.status === 200 ? readSendToWebhook(result.body['webhook']) : null;
      if (result.status !== 200) notice = { kind: 'error', text: this.refusal(result.status, result.body, 'This endpoint was not disabled.') };
      else if (!saved || saved.id !== row.id || saved.state !== 'disabled') throw new Error();
      else notice = { kind: 'success', text: 'Endpoint disabled. Approved messages for it that had not started were dropped.' };
    } catch {
      if (generation !== this.generation) return;
      notice = { kind: 'error', text: 'Disabling the endpoint could not be confirmed. The list was reloaded.' };
    }
    // The reload starts a new generation, so the page is released first.
    this.confirmDisable.set(0); this.busy.set(false);
    if (this.destination()?.kind === 'webhook' && this.destination()?.id === row.id) this.destination.set(null);
    await this.load(true, notice);
  }

  /** Adds a Jira Cloud project or Trello list with the manager's own token; the token is only in this request. */
  async createTool() {
    if (this.busy() || !this.canManage()) return;
    const kind = this.toolKind(), name = this.toolName().trim(), secret = this.toolSecret().trim();
    const fail = (text: string) => this.status.set({ kind: 'error', text });
    this.status.set(null);
    if (!name || name.length > 80 || CONTROL.test(name)) return fail('Enter a name of 1 to 80 characters.');
    let command: Record<string, unknown>;
    if (kind === 'jira') {
      const site = this.toolSite().trim().toLowerCase().replace(/\.$/, ''), key = this.toolProjectKey().trim(), type = this.toolIssueType().trim();
      const email = this.toolEmail().trim();
      if (!JIRA_SITE.test(site)) return fail('Use your Jira Cloud site name, like your-team.atlassian.net.');
      if (!JIRA_PROJECT_KEY.test(key)) return fail('Use the Jira project key in capital letters, like SEO.');
      if (!DIGITS.test(type)) return fail('Use the numeric id of the Jira issue type.');
      if (email.length > 254 || !EMAIL.test(email)) return fail('Enter the email address of your Atlassian account.');
      if (!HEADER_TOKEN.test(secret)) return fail('Enter the Atlassian API token as shown when you created it.');
      command = { kind, name, site, project_key: key, issue_type_id: type, credentials: { email, api_token: secret } };
    } else {
      const list = this.toolList().trim(), apiKey = this.toolKey().trim();
      if (!TRELLO_ID.test(list)) return fail('Use the id of the Trello list (8 to 64 letters and digits).');
      if (!TRELLO_SECRET.test(apiKey) || !TRELLO_SECRET.test(secret)) return fail('Enter the Trello API key and token as letters and digits only.');
      command = { kind, name, list_id: list, credentials: { api_key: apiKey, token: secret } };
    }
    const generation = this.generation;
    this.busy.set(true);
    try {
      const result = await this.api.createProjectSendToTaskTool(this.organizationId, this.projectId, command);
      if (generation !== this.generation || this.destroy.destroyed) return;
      if (result.status !== 201) { fail(this.refusal(result.status, result.body, 'This destination was not added.')); return; }
      const row = readSendToTaskTool(result.body['task_tool'], true);
      if (!row || row.kind !== kind || row.name !== name || row.state !== 'active' || !row.connected_by_you) throw new Error();
      this.taskTools.update((rows) => [row, ...rows.filter((item) => item.id !== row.id)]);
      this.toolName.set(''); this.toolSite.set(''); this.toolProjectKey.set(''); this.toolIssueType.set(''); this.toolList.set('');
      this.toolEmail.set(''); this.clearToolSecrets();
      this.status.set({ kind: 'success', text: 'Destination added. Its token is stored encrypted and is not shown again.' });
    } catch {
      if (generation === this.generation) fail('Adding the destination could not be confirmed. Refresh the page to see whether it was added.');
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async disableTool(row: SendToTaskTool) {
    if (this.busy() || !this.canManage() || this.confirmToolDisable() !== row.id) return;
    const generation = this.generation;
    this.busy.set(true); this.status.set(null);
    let notice: Status = null;
    try {
      const result = await this.api.disableProjectSendToTaskTool(this.organizationId, this.projectId, row.id);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const saved = result.status === 200 ? readSendToTaskTool(result.body['task_tool'], true) : null;
      if (result.status !== 200) notice = { kind: 'error', text: this.refusal(result.status, result.body, 'This destination was not disabled.') };
      else if (!saved || saved.id !== row.id || saved.state !== 'disabled') throw new Error();
      else notice = { kind: 'success', text: 'Destination disabled. Approved messages for it that had not started were dropped.' };
    } catch {
      if (generation !== this.generation) return;
      notice = { kind: 'error', text: 'Disabling the destination could not be confirmed. The list was reloaded.' };
    }
    this.confirmToolDisable.set(0); this.busy.set(false);
    if (this.destination()?.kind === 'task' && this.destination()?.id === row.id) this.destination.set(null);
    await this.load(true, notice);
  }
}

function destinationField(destination: Destination) {
  return destination.kind === 'github' ? 'github_grant_id' : destination.kind === 'task' ? 'task_tool_id' : 'webhook_id';
}

/** Strict reading of a preview for exactly the source and destination (and Jira/Trello kind) that were asked for. */
function readPreview(body: Record<string, unknown>, source: Source, destination: Destination | null, taskKind: TaskKind | null,
    projectId: number): Omit<Shown, 'resendOf'> | null {
  const message = body['message'], issue = body['issue'], task = body['task'];
  if (!isRecord(message) || !isSha(body['message_sha256']) || !isId(body['body_bytes']) || (body['body_bytes'] as number) > 65536) return null;
  const from = message['source'];
  if (!isRecord(from) || from['type'] !== source.type || from['project_id'] !== projectId || typeof from['id'] !== 'string'
      || (source.type === 'finding' && from['id'] !== String(source.id))
      || !isText(message['title'], 300) || !isText(message['body'], 70000)) return null;
  const github = destination?.kind === 'github', isTask = destination?.kind === 'task';
  if (isTask !== (taskKind !== null)) return null;
  if (github) {
    if (!isRecord(issue) || !isText(issue['title'], 256) || !issue['title'] || !isText(issue['body'], 65536) || !issue['body']
        || issue['title'] !== message['title'] || issue['body'] !== message['body']) return null;
  } else if (issue !== undefined) return null;
  let note: string | null = null;
  if (isTask) {
    // The Jira note is hashed and sent with the issue, so it is shown; a Trello card carries it inside its description.
    if (!isRecord(task) || task['kind'] !== taskKind || !isText(task['title'], 200) || !task['title'] || !isText(task['body'], 70000)
        || !task['body'] || task['title'] !== message['title'] || task['body'] !== message['body']) return null;
    if (taskKind === 'jira') {
      if (!isText(task['note'], 1000) || !task['note'] || task['note'] !== message['note']) return null;
      note = task['note'] as string;
    } else if (task['note'] !== undefined || message['note'] !== undefined) return null;
  } else if (task !== undefined) return null;
  return { source, destination, title: message['title'] as string, body: message['body'] as string,
    json: github || isTask ? null : JSON.stringify(message, null, 2), sha: body['message_sha256'] as string, bytes: body['body_bytes'] as number,
    taskKind, note };
}

export const sendToTurkish: Readonly<Record<string, string>> = {
  'Return to actions': 'Eylemlere dön', 'Findings': 'Bulgular', 'Actions': 'Eylemler', 'Send to task tools': 'Görev araçlarına gönder',
  'Send one finding or action to your own webhook or open it as a GitHub issue. Every send is one person\'s approval of one exact, previewed message. Nothing is sent automatically.':
    'Bir bulguyu veya eylemi kendi webhook adresinize gönderin ya da GitHub sorunu (issue) olarak açın. Her gönderim, bir kişinin önizlenmiş tek bir mesajı olduğu gibi onaylamasıdır. Hiçbir şey kendiliğinden gönderilmez.',
  'Loading send-to destinations and the delivery log.': 'Gönderim hedefleri ve teslim kaydı yükleniyor.',
  'Send-to is unavailable for this project right now.': 'Gönderim bu proje için şu anda kullanılamıyor.', 'Retry': 'Yeniden dene',
  'Project managers add endpoints and send messages. You can read the delivery log and preview a message.':
    'Uç noktaları proje yöneticileri ekler ve mesajları onlar gönderir. Siz teslim kaydını okuyabilir ve bir mesajı önizleyebilirsiniz.',
  'Send a message': 'Mesaj gönder', 'Choose what to send': 'Ne göndereceğinizi seçin',
  'Open a finding or an action and choose "Send to…" to prepare its message here.': 'Bir bulguyu veya eylemi açın ve mesajını burada hazırlamak için "Gönder…" seçeneğini kullanın.',
  'Source': 'Kaynak', 'finding': 'bulgu', 'action record': 'eylem kaydı',
  'No destination is ready. Add a webhook endpoint below, or connect a repository for issues on the repository connections page.':
    'Hazır bir hedef yok. Aşağıdan bir webhook uç noktası ekleyin veya depo bağlantıları sayfasında bir depoyu sorunlar için bağlayın.',
  'Destination': 'Hedef', 'Choose a destination': 'Bir hedef seçin',
  'A webhook receives the signed JSON message. A GitHub issue is opened in the chosen repository with you as its author.':
    'Webhook imzalı JSON mesajını alır. GitHub sorunu seçilen depoda yazarı siz olarak açılır.',
  'Working…': 'İşleniyor…', 'Preview the exact message': 'Mesajın tam halini önizle', 'Message preview': 'Mesaj önizlemesi',
  'Issue that would be opened': 'Açılacak sorun', 'Message that would be sent': 'Gönderilecek mesaj', 'To': 'Alıcı', 'bytes': 'bayt',
  'Title': 'Başlık', 'Full JSON message (the same content is signed and sent in compact form)': 'Tam JSON mesajı (aynı içerik sıkıştırılmış biçimde imzalanır ve gönderilir)',
  'Name the endpoint in plain text of at most 80 characters.': 'Uç noktaya en fazla 80 karakterlik düz metin bir ad verin.',
  'Text from crawled pages is shown and sent as plain text.': 'Taranan sayfalardan gelen metin düz metin olarak gösterilir ve gönderilir.',
  'I approve opening exactly this issue. It is public to everyone who can see the repository and cannot be recalled from here.':
    'Tam olarak bu sorunun açılmasını onaylıyorum. Depoyu görebilen herkes onu görür ve buradan geri alınamaz.',
  'I approve sending exactly this message to this endpoint. It leaves OrganicSEOOps and cannot be recalled.':
    'Tam olarak bu mesajın bu uç noktaya gönderilmesini onaylıyorum. Mesaj OrganicSEOOps dışına çıkar ve geri alınamaz.',
  'Re-send this message': 'Bu mesajı yeniden gönder', 'Open the issue': 'Sorunu aç', 'Send the message': 'Mesajı gönder', 'Close preview': 'Önizlemeyi kapat',
  'Delivery log': 'Teslim kaydı', 'Refresh': 'Yenile',
  'Waiting and sending rows do not update by themselves. Refresh to see their outcome.': 'Bekleyen ve gönderilmekte olan satırlar kendiliğinden güncellenmez. Sonucu görmek için yenileyin.',
  'Nothing has been sent yet': 'Henüz bir şey gönderilmedi', 'Each approved message adds one row here.': 'Onaylanan her mesaj buraya bir satır ekler.',
  'attempt': 'deneme', 'Issue': 'Sorun',
  'It may have been opened. Check the repository\'s issues before re-sending; a re-send can open a second issue.':
    'Açılmış olabilir. Yeniden göndermeden önce deponun sorunlarını kontrol edin; yeniden gönderim ikinci bir sorun açabilir.',
  'It may have arrived. Check the receiving tool before re-sending; a re-send can make a duplicate.':
    'Ulaşmış olabilir. Yeniden göndermeden önce alıcı aracı kontrol edin; yeniden gönderim bir kopya oluşturabilir.',
  'Re-send…': 'Yeniden gönder…', 'Only the newest 50 deliveries are listed.': 'Yalnızca en yeni 50 teslim listelenir.',
  'Webhook endpoints': 'Webhook uç noktaları',
  'Each message is sent as JSON in a POST request, signed with the header X-OrganicSEOOps-Signature (sha256= HMAC over the time header, a dot and the body). Only the host is shown after an endpoint is added, because the address can carry a token.':
    'Her mesaj bir POST isteğinde JSON olarak gönderilir ve X-OrganicSEOOps-Signature başlığıyla imzalanır (zaman başlığı, bir nokta ve gövde üzerinde sha256= HMAC). Adres bir belirteç taşıyabileceği için uç nokta eklendikten sonra yalnızca sunucu adı gösterilir.',
  'Copy this signing secret now; it is not shown again.': 'Bu imzalama sırrını şimdi kopyalayın; bir daha gösterilmez.',
  'Copy': 'Kopyala', 'I have stored it': 'Sakladım', 'No endpoint yet': 'Henüz uç nokta yok',
  'Sending to a webhook is off until a project manager adds an endpoint.': 'Bir proje yöneticisi uç nokta ekleyene kadar webhook gönderimi kapalıdır.',
  'added': 'eklendi', 'disabled': 'devre dışı bırakıldı', 'Active': 'Etkin', 'Disabled': 'Devre dışı',
  'Disable for good': 'Kalıcı olarak devre dışı bırak', 'Cancel': 'Vazgeç', 'Disable…': 'Devre dışı bırak…',
  'Add an endpoint': 'Uç nokta ekle', 'Name': 'Ad', 'HTTPS address': 'HTTPS adresi',
  'A public https:// address on the default port, without a user name, password, ?query or #fragment. Redirects are not followed.':
    'Varsayılan bağlantı noktasında, kullanıcı adı, parola, ?sorgu veya #parça içermeyen herkese açık bir https:// adresi. Yönlendirmeler izlenmez.',
  'Add endpoint': 'Uç nokta ekle', 'GitHub issues': 'GitHub sorunları',
  'Opening GitHub issues is off on this platform until its GitHub App for issues is set up.': 'Sorunlar için GitHub uygulaması kurulana kadar bu platformda GitHub sorunu açma kapalıdır.',
  'An issue is opened as the GitHub user who connected the repository for issues, so only that person can send to it. Connections expire after a few hours and then need to be reconnected.':
    'Sorun, depoyu sorunlar için bağlayan GitHub kullanıcısı adına açılır; bu yüzden yalnızca o kişi gönderebilir. Bağlantıların süresi birkaç saat sonra dolar ve yeniden bağlanmaları gerekir.',
  'Repository connections': 'Depo bağlantıları', 'No repository is connected for issues': 'Sorunlar için bağlı depo yok',
  'Connect one on the repository connections page.': 'Depo bağlantıları sayfasından bir depo bağlayın.', 'connection expires': 'bağlantının süresi doluyor',
  'Only the newest 20 repositories are listed.': 'Yalnızca en yeni 20 depo listelenir.',
  'Webhook': 'Webhook', 'GitHub issue in': 'GitHub sorunu:', 'GitHub issue': 'GitHub sorunu',
  'Jira issue in': 'Jira sorunu:', 'Trello card in': 'Trello kartı:', 'Card': 'Kart',
  'It may have been created. Check the Jira project or Trello list before re-sending; a re-send can create a duplicate.':
    'Oluşturulmuş olabilir. Yeniden göndermeden önce Jira projesini veya Trello listesini kontrol edin; yeniden gönderim bir kopya oluşturabilir.',
  'no destination chosen (plain message)': 'hedef seçilmedi (düz mesaj)',
  'You can open issues here.': 'Burada sorun açabilirsiniz.',
  'Reconnect this repository for issues: the connection expired or changed.': 'Bu depoyu sorunlar için yeniden bağlayın: bağlantının süresi doldu veya bağlantı değişti.',
  'Connected by another member. Only they can open issues with it, because GitHub shows them as the author.':
    'Başka bir üye bağladı. GitHub onu yazar olarak gösterdiği için bu depoda yalnızca o sorun açabilir.',
  'Only project managers can open issues.': 'Sorunları yalnızca proje yöneticileri açabilir.',
  'Approved, waiting to send': 'Onaylandı, gönderilmeyi bekliyor', 'Sending': 'Gönderiliyor', 'Sent': 'Gönderildi', 'Not delivered': 'Teslim edilmedi',
  'Outcome unknown': 'Sonuç bilinmiyor',
  'the approval expired before it was sent': 'onayın süresi gönderilmeden doldu',
  'the finding or action changed after the approval': 'bulgu veya eylem onaydan sonra değişti',
  'the sender\'s rights or the repository connection changed': 'gönderenin yetkileri veya depo bağlantısı değişti',
  'the sender\'s rights or the endpoint changed': 'gönderenin yetkileri veya uç nokta değişti',
  'the endpoint was disabled': 'uç nokta devre dışı bırakıldı',
  'the stored signing secret could not be read': 'saklanan imzalama sırrı okunamadı',
  'GitHub refused the connection; reconnect the repository': 'GitHub bağlantıyı reddetti; depoyu yeniden bağlayın',
  'GitHub rate limited the request': 'GitHub isteği hız sınırına takıldı',
  'the connection failed before the request was made': 'bağlantı istek yapılmadan önce başarısız oldu',
  'Use an https:// address of at most 512 plain characters.': 'En fazla 512 düz karakterlik bir https:// adresi kullanın.',
  'Use the default HTTPS port (no port number in the address).': 'Varsayılan HTTPS bağlantı noktasını kullanın (adreste bağlantı noktası numarası olmasın).',
  'Use https://host/path with the default port, no user name or password, no ?query and no #fragment.':
    'Varsayılan bağlantı noktasıyla https://sunucu/yol biçimini kullanın; kullanıcı adı veya parola, ?sorgu ve #parça olmasın.',
  'Use a host name, not an IP address.': 'IP adresi değil, bir sunucu adı kullanın.',
  'Use a public host name (internal names such as .local or .internal are refused).': 'Herkese açık bir sunucu adı kullanın (.local veya .internal gibi iç adlar reddedilir).',
  'This project already has the most active endpoints allowed. Disable one before adding another.':
    'Bu projede izin verilen en fazla sayıda etkin uç nokta var. Yenisini eklemeden önce birini devre dışı bırakın.',
  'This endpoint is disabled. Choose another destination.': 'Bu uç nokta devre dışı. Başka bir hedef seçin.',
  'The message changed since the preview. Preview it again.': 'Mesaj önizlemeden sonra değişti. Yeniden önizleyin.',
  'Only a delivery that failed or whose outcome is unknown can be re-sent, once.': 'Yalnızca başarısız olan veya sonucu bilinmeyen bir teslim bir kez yeniden gönderilebilir.',
  'Only the person who connected this repository can open issues with it, because GitHub shows them as the author.':
    'GitHub onu yazar olarak gösterdiği için bu depoda yalnızca depoyu bağlayan kişi sorun açabilir.',
  'Reconnect this repository for issues before sending.': 'Göndermeden önce bu depoyu sorunlar için yeniden bağlayın.',
  'Only the action\'s current revision can be sent. Open the action again to send its newest revision.':
    'Yalnızca eylemin güncel sürümü gönderilebilir. En yeni sürümünü göndermek için eylemi yeniden açın.',
  'This message is over the size limit and cannot be sent.': 'Bu mesaj boyut sınırını aşıyor ve gönderilemez.',
  'This message cannot be shown as a GitHub issue.': 'Bu mesaj GitHub sorunu olarak gösterilemez.',
  'Only project managers can change endpoints or send messages.': 'Uç noktaları yalnızca proje yöneticileri değiştirebilir ve mesaj gönderebilir.',
  'This destination, finding or action is not available in this project any more. Refresh the page.':
    'Bu hedef, bulgu veya eylem artık bu projede kullanılamıyor. Sayfayı yenileyin.',
  'Too many send-to requests. Try again later.': 'Çok fazla gönderim isteği yapıldı. Daha sonra yeniden deneyin.',
  'This request could not be confirmed. Refresh the page before trying again.': 'Bu istek doğrulanamadı. Yeniden denemeden önce sayfayı yenileyin.',
  'This message cannot be previewed.': 'Bu mesaj önizlenemiyor.',
  'The message changed since this delivery, so it cannot be re-sent. Send it as a new message from its finding or action.':
    'Mesaj bu teslimden sonra değiştiği için yeniden gönderilemez. Bulgusundan veya eyleminden yeni bir mesaj olarak gönderin.',
  'The preview could not be read. Try again.': 'Önizleme okunamadı. Yeniden deneyin.',
  'This message was not sent.': 'Bu mesaj gönderilmedi.',
  'Approved. The issue is being opened; refresh the log to see its number.': 'Onaylandı. Sorun açılıyor; numarasını görmek için kaydı yenileyin.',
  'Approved. The message is being sent; refresh the log to see the outcome.': 'Onaylandı. Mesaj gönderiliyor; sonucu görmek için kaydı yenileyin.',
  'The send could not be confirmed. Check the delivery log before trying again; nothing is retried automatically.':
    'Gönderim doğrulanamadı. Yeniden denemeden önce teslim kaydını kontrol edin; hiçbir şey kendiliğinden yeniden denenmez.',
  'Enter a name of 1 to 80 characters.': '1 ile 80 karakter arasında bir ad girin.',
  'Enter an https:// address of at most 512 characters.': 'En fazla 512 karakterlik bir https:// adresi girin.',
  'This endpoint was not added.': 'Bu uç nokta eklenmedi.',
  'Adding the endpoint could not be confirmed. Refresh the page to see whether it was added.': 'Uç noktanın eklendiği doğrulanamadı. Eklenip eklenmediğini görmek için sayfayı yenileyin.',
  'Copied.': 'Kopyalandı.', 'Copying is not available here. Select the secret and copy it.': 'Kopyalama burada kullanılamıyor. Sırrı seçip kopyalayın.',
  'This endpoint was not disabled.': 'Bu uç nokta devre dışı bırakılmadı.',
  'Endpoint disabled. Approved messages for it that had not started were dropped.': 'Uç nokta devre dışı bırakıldı. Gönderimi başlamamış onaylı mesajları iptal edildi.',
  'Disabling the endpoint could not be confirmed. The list was reloaded.': 'Uç noktanın devre dışı bırakıldığı doğrulanamadı. Liste yeniden yüklendi.',
  'The send-to page could not be refreshed. The rows shown may be out of date.': 'Gönderim sayfası yenilenemedi. Gösterilen satırlar güncel olmayabilir.',
  // C11.2e: Jira and Trello.
  'Send one finding or action to your own webhook, or open it as a GitHub issue, a Jira issue or a Trello card. Every send is one person\'s approval of one exact, previewed message. Nothing is sent automatically.':
    'Bir bulguyu veya eylemi kendi webhook adresinize gönderin ya da GitHub sorunu, Jira sorunu veya Trello kartı olarak açın. Her gönderim, bir kişinin önizlenmiş tek bir mesajı olduğu gibi onaylamasıdır. Hiçbir şey kendiliğinden gönderilmez.',
  'Project managers add destinations and send messages. You can read the delivery log and preview a message.':
    'Hedefleri proje yöneticileri ekler ve mesajları onlar gönderir. Siz teslim kaydını okuyabilir ve bir mesajı önizleyebilirsiniz.',
  'No destination is ready. Add a webhook endpoint or a Jira or Trello destination below, or connect a repository for issues on the repository connections page.':
    'Hazır bir hedef yok. Aşağıdan bir webhook uç noktası veya bir Jira ya da Trello hedefi ekleyin ya da depo bağlantıları sayfasında bir depoyu sorunlar için bağlayın.',
  'A webhook receives the signed JSON message. A GitHub issue, Jira issue or Trello card is created with you as its author, using the connection or token you added.':
    'Webhook imzalı JSON mesajını alır. GitHub sorunu, Jira sorunu veya Trello kartı, eklediğiniz bağlantı ya da belirteçle yazarı siz olarak oluşturulur.',
  'Summary': 'Özet', 'Card name': 'Kart adı', 'Jira and Trello': 'Jira ve Trello', 'Jira': 'Jira', 'Trello': 'Trello',
  'A Jira issue or Trello card is created with the API token of the manager who added the destination, so only that person can send to it. Tokens are stored encrypted, are never shown again and are never checked against Jira or Trello when added: the first send shows whether they work.':
    'Jira sorunu veya Trello kartı, hedefi ekleyen yöneticinin API belirteciyle oluşturulur; bu yüzden yalnızca o kişi gönderebilir. Belirteçler şifreli saklanır, bir daha gösterilmez ve eklenirken Jira veya Trello üzerinde denenmez: çalışıp çalışmadıklarını ilk gönderim gösterir.',
  'No Jira or Trello destination yet': 'Henüz Jira veya Trello hedefi yok',
  'Sending to Jira or Trello is off until a project manager adds a destination with their own token.':
    'Bir proje yöneticisi kendi belirteciyle bir hedef ekleyene kadar Jira ve Trello gönderimi kapalıdır.',
  'Only the newest 50 Jira and Trello destinations are listed.': 'Yalnızca en yeni 50 Jira ve Trello hedefi listelenir.',
  'Add a Jira or Trello destination': 'Jira veya Trello hedefi ekle', 'Tool': 'Araç',
  'Jira Cloud site': 'Jira Cloud sitesi', 'Only Jira Cloud sites ending in .atlassian.net are supported.': 'Yalnızca .atlassian.net ile biten Jira Cloud siteleri desteklenir.',
  'Project key': 'Proje anahtarı', 'Issue type id': 'Sorun türü kimliği',
  'The issue type id is the number in the address when a Jira administrator opens the issue type (for example Task) under Issue types.':
    'Sorun türü kimliği, bir Jira yöneticisi Sorun türleri altında sorun türünü (örneğin Görev) açtığında adreste görünen sayıdır.',
  'Atlassian account email': 'Atlassian hesabı e-postası', 'Atlassian API token': 'Atlassian API belirteci',
  'Create an API token in your Atlassian account security settings. Issues are created as this account.':
    'Atlassian hesabınızın güvenlik ayarlarında bir API belirteci oluşturun. Sorunlar bu hesap adına oluşturulur.',
  'Trello list id': 'Trello liste kimliği',
  'The list\'s id, 8 to 64 letters and digits (shown as idList in a card\'s JSON export).':
    'Listenin kimliği; 8 ile 64 arasında harf ve rakam (bir kartın JSON dışa aktarımında idList olarak görünür).',
  'Trello API key': 'Trello API anahtarı', 'Trello token': 'Trello belirteci',
  'Create the API key and token for a Trello Power-Up you own. Cards are created as the Trello account that made the token.':
    'API anahtarını ve belirteci size ait bir Trello Power-Up için oluşturun. Kartlar belirteci oluşturan Trello hesabı adına oluşturulur.',
  'The token is sent once to OrganicSEOOps, stored encrypted and never shown again.': 'Belirteç OrganicSEOOps\'a bir kez gönderilir, şifreli saklanır ve bir daha gösterilmez.',
  'Add destination': 'Hedef ekle', 'Jira or Trello destination': 'Jira veya Trello hedefi', 'issue type': 'sorun türü', 'list': 'liste',
  'You can send here.': 'Buraya gönderebilirsiniz.',
  'Added by another member. Only they can send with it, because it uses their own token.': 'Başka bir üye ekledi. Kendi belirtecini kullandığı için yalnızca o gönderebilir.',
  'Only project managers can send.': 'Yalnızca proje yöneticileri gönderebilir.',
  'Jira issue that would be created': 'Oluşturulacak Jira sorunu', 'Trello card that would be created': 'Oluşturulacak Trello kartı',
  'I approve creating exactly this Jira issue with my own token. Everyone who can see the Jira project sees it, and it cannot be recalled from here.':
    'Tam olarak bu Jira sorununun kendi belirtecimle oluşturulmasını onaylıyorum. Jira projesini görebilen herkes onu görür ve buradan geri alınamaz.',
  'I approve creating exactly this Trello card with my own token. Everyone who can see the board sees it, and it cannot be recalled from here.':
    'Tam olarak bu Trello kartının kendi belirtecimle oluşturulmasını onaylıyorum. Panoyu görebilen herkes onu görür ve buradan geri alınamaz.',
  'Create the Jira issue': 'Jira sorununu oluştur', 'Create the Trello card': 'Trello kartını oluştur',
  'Approved. The Jira issue is being created; refresh the log to see its link.': 'Onaylandı. Jira sorunu oluşturuluyor; bağlantısını görmek için kaydı yenileyin.',
  'Approved. The Trello card is being created; refresh the log to see its link.': 'Onaylandı. Trello kartı oluşturuluyor; bağlantısını görmek için kaydı yenileyin.',
  'Destination added. Its token is stored encrypted and is not shown again.': 'Hedef eklendi. Belirteci şifreli saklanır ve bir daha gösterilmez.',
  'This destination was not added.': 'Bu hedef eklenmedi.',
  'Adding the destination could not be confirmed. Refresh the page to see whether it was added.': 'Hedefin eklendiği doğrulanamadı. Eklenip eklenmediğini görmek için sayfayı yenileyin.',
  'This destination was not disabled.': 'Bu hedef devre dışı bırakılmadı.',
  'Destination disabled. Approved messages for it that had not started were dropped.': 'Hedef devre dışı bırakıldı. Gönderimi başlamamış onaylı mesajları iptal edildi.',
  'Disabling the destination could not be confirmed. The list was reloaded.': 'Hedefin devre dışı bırakıldığı doğrulanamadı. Liste yeniden yüklendi.',
  'Jira refused the token or its access; disable this destination and add it again with a current API token':
    'Jira belirteci veya erişimini reddetti; bu hedefi devre dışı bırakıp güncel bir API belirteciyle yeniden ekleyin',
  'Jira rate limited the request': 'Jira isteği hız sınırına takıldı',
  'Jira refused the issue; check the project key and the issue type id': 'Jira sorunu reddetti; proje anahtarını ve sorun türü kimliğini kontrol edin',
  'Trello refused the key or token; disable this destination and add it again with a current token':
    'Trello anahtarı veya belirteci reddetti; bu hedefi devre dışı bırakıp güncel bir belirteçle yeniden ekleyin',
  'Trello rate limited the request': 'Trello isteği hız sınırına takıldı',
  'Trello refused the card; check the list id': 'Trello kartı reddetti; liste kimliğini kontrol edin',
  'Trello did not find the list': 'Trello listeyi bulamadı',
  'the sender\'s rights or the Jira or Trello destination changed': 'gönderenin yetkileri veya Jira ya da Trello hedefi değişti',
  'the destination was disabled': 'hedef devre dışı bırakıldı',
  'sending to this destination is not available': 'bu hedefe gönderim kullanılamıyor',
  'the stored token could not be read; add the destination again': 'saklanan belirteç okunamadı; hedefi yeniden ekleyin',
  'the stored destination or message could not be used': 'saklanan hedef veya mesaj kullanılamadı',
  'the service could not be reached; nothing was created': 'hizmete ulaşılamadı; hiçbir şey oluşturulmadı',
  'the platform blocked the connection; nothing was created': 'platform bağlantıyı engelledi; hiçbir şey oluşturulmadı',
  'Name the destination in plain text of at most 80 characters.': 'Hedefe en fazla 80 karakterlik düz metin bir ad verin.',
  'Enter the destination as plain text.': 'Hedefi düz metin olarak girin.', 'Choose Jira or Trello.': 'Jira veya Trello seçin.',
  'Use your Jira Cloud site name, like your-team.atlassian.net.': 'Jira Cloud site adınızı kullanın, örneğin your-team.atlassian.net.',
  'Use the Jira project key in capital letters, like SEO.': 'Jira proje anahtarını büyük harflerle kullanın, örneğin SEO.',
  'Use the numeric id of the Jira issue type.': 'Jira sorun türünün sayısal kimliğini kullanın.',
  'Use the id of the Trello list (8 to 64 letters and digits).': 'Trello listesinin kimliğini kullanın (8 ile 64 arasında harf ve rakam).',
  'Enter the credentials this destination needs.': 'Bu hedefin gerektirdiği kimlik bilgilerini girin.',
  'Enter the email address of your Atlassian account.': 'Atlassian hesabınızın e-posta adresini girin.',
  'Enter the Atlassian API token as shown when you created it.': 'Atlassian API belirtecini oluşturduğunuzda gösterildiği gibi girin.',
  'Enter the Trello API key and token as letters and digits only.': 'Trello API anahtarını ve belirteci yalnızca harf ve rakamlarla girin.',
  'This project already has the most active Jira and Trello destinations allowed. Disable one before adding another.':
    'Bu projede izin verilen en fazla sayıda etkin Jira ve Trello hedefi var. Yenisini eklemeden önce birini devre dışı bırakın.',
  'Storing secrets is not set up on this platform yet, so nothing was added.': 'Bu platformda sırların saklanması henüz kurulmadı; hiçbir şey eklenmedi.',
  'This destination is disabled. Choose another destination.': 'Bu hedef devre dışı. Başka bir hedef seçin.',
  'Only the person who added this destination can send with it, because the card or issue is created with their own token.':
    'Kart veya sorun kendi belirteciyle oluşturulduğu için bu hedefe yalnızca onu ekleyen kişi gönderebilir.',
  'Sending to this destination is not available.': 'Bu hedefe gönderim kullanılamıyor.',
  'This message has no title to use as a Trello card name.': 'Bu mesajda Trello kart adı olarak kullanılacak bir başlık yok.',
  'This message has no title to use as a Jira summary.': 'Bu mesajda Jira özeti olarak kullanılacak bir başlık yok.',
};
