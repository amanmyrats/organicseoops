import { Title } from '@angular/platform-browser';
import { Component, computed, DestroyRef, effect, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { environment } from '../../environments/environment';

const METHOD = 'project-read-token-v1';
const STATES = ['active', 'expired', 'revoked'] as const;
const CREATORS = ['you', 'another_member'] as const;
const TOKEN = /^osr1_[A-Za-z0-9_-]{43}$/;
const RESOURCE_PATH = /^\/api\/read\/v1\/[a-z0-9<>_/-]{1,80}\/$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const LIST_LIMIT = 50;
const DEFAULT_DAYS = 30;
const TOKEN_VARIABLE = 'ORGANICSEOOPS_READ_TOKEN';

export type ReadToken = {
  id: number; name: string; created_at: string; expires_at: string; last_used_at: string | null; revoked_at: string | null;
  state: (typeof STATES)[number]; creator: (typeof CREATORS)[number];
};
type Status = { kind: 'success' | 'error'; text: string } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);

/** Strict reading of one token summary (never a token or digest); anything else is null and the page shows an error state. */
export function readToken(value: unknown): ReadToken | null {
  if (!isRecord(value) || !isId(value['id']) || typeof value['name'] !== 'string' || !value['name'] || value['name'].length > 80
      || CONTROL.test(value['name']) || !isTime(value['created_at']) || !isTime(value['expires_at'])
      || (value['last_used_at'] !== null && !isTime(value['last_used_at']))
      || (value['revoked_at'] !== null && !isTime(value['revoked_at']))
      || !(STATES as readonly unknown[]).includes(value['state']) || !(CREATORS as readonly unknown[]).includes(value['creator'])
      || (value['state'] === 'revoked') !== (value['revoked_at'] !== null)) return null;
  return value as unknown as ReadToken;
}

type Settings = { maxActive: number; maxDays: number; resources: string[]; disclosure: string; tokens: ReadToken[] };

/** The token list answer for this project only; null for any other shape. */
export function readSettings(body: Record<string, unknown>, projectId: number): Settings | null {
  const { max_active: maxActive, max_days: maxDays, resources, tokens, disclosure } = body;
  if (body['project_id'] !== projectId || body['method'] !== METHOD || !isId(maxActive) || !isId(maxDays) || maxDays > 365
      || !Array.isArray(resources) || resources.length > 50
      || !resources.every((path) => typeof path === 'string' && RESOURCE_PATH.test(path))
      || !Array.isArray(tokens) || tokens.length > LIST_LIMIT || typeof disclosure !== 'string' || !disclosure) return null;
  const rows = tokens.map(readToken);
  if (rows.some((row) => row === null)) return null;
  return { maxActive, maxDays, resources: resources as string[], disclosure, tokens: rows as ReadToken[] };
}

/**
 * C26.1d: project read tokens for the read API and the MCP endpoint (C26.1a–c). Owners and admins name a token, pick an
 * expiry, see the token once and revoke it; everyone else sees that tokens are managed by owners and admins. The token
 * is held only in this page's memory (one read-only field), cleared when hidden, on a reload, a project change or when
 * the page goes away, and never placed in the usage examples, which use an environment variable instead.
 */
@Component({
  selector: 'app-project-read-api',
  imports: [RouterLink],
  template: `
    <section class="workspace-panel ra" [attr.lang]="uiLanguage()" aria-labelledby="ra-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Project settings") }}</span>
        <h1 id="ra-title">{{ t("API and MCP access") }}</h1>
        <p class="lead">{{ t("Read tokens let your own scripts and AI assistants read this project's stored results. They can never change data, start a crawl or call a paid provider.") }}</p>
      </header>

      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span></div>
        <p role="status" class="is-loading">{{ t("Loading read tokens.") }}</p>
      }
      @if (loadError()) {
        <p role="alert" class="alert alert-warning">{{ t("Read tokens are unavailable right now. Try again later.") }}</p>
        <button type="button" class="secondary-button" (click)="reload()">{{ t("Retry") }}</button>
      }
      @if (managed()) {
        <div class="empty-state">
          <strong>{{ t("Read tokens are managed by owners and admins") }}</strong>
          <p>{{ t("Ask an owner or admin of this organization if you need programmatic access to this project.") }}</p>
        </div>
      }

      @if (settings(); as s) {
        <div class="ra-disclosure" role="note" [attr.aria-label]="t('Before you issue a token')">
          <p><strong>{{ t("Anyone holding a read token can read this project's stored results until it expires or is revoked.") }}</strong></p>
          <ul>
            <li>{{ t("The token is shown once. Keep it in a secret store, never in a web page, link, chat or shared document.") }}</li>
            <li>{{ t("It reads one project only, and only stored results: no writes, no crawls, no provider calls.") }}</li>
            <li>{{ t("It stops working when it expires, when it is revoked, when its issuer's owner or admin role ends, or when the organization's plan no longer allows access.") }}</li>
          </ul>
          <p class="ra-server-note" lang="en">{{ s.disclosure }}</p>
        </div>

        @if (issued(); as token) {
          <div class="ra-issued" role="group" [attr.aria-label]="t('The new read token')">
            <label for="ra-token">{{ t("Copy this token now. It is shown only once and is not stored.") }}</label>
            <input id="ra-token" type="text" readonly lang="" autocomplete="off" spellcheck="false" [value]="token" (focus)="$any($event.target).select()">
            <div class="ra-actions">
              <button type="button" class="secondary-button" (click)="copy()">{{ t("Copy token") }}</button>
              <button type="button" class="secondary-button" (click)="issued.set('')">{{ t("I have copied it, hide the token") }}</button>
            </div>
          </div>
        }

        <div class="ra-card">
          <h2>{{ t("Issue a read token") }}</h2>
          <form (submit)="$event.preventDefault(); create()" novalidate>
            <div class="ra-field">
              <label for="ra-name">{{ t("Token name") }}</label>
              <input id="ra-name" type="text" maxlength="80" autocomplete="off" lang="" [value]="name()" [disabled]="busy()"
                aria-describedby="ra-name-help" (input)="name.set($any($event.target).value)">
              <p id="ra-name-help" class="field-help">{{ t("1 to 80 characters, for example the script or assistant that will use it.") }}</p>
            </div>
            <div class="ra-field">
              <label for="ra-days">{{ t("Expires after (days)") }}</label>
              <input id="ra-days" type="number" min="1" [attr.max]="s.maxDays" step="1" inputmode="numeric" [value]="days()" [disabled]="busy()"
                aria-describedby="ra-days-help" (input)="days.set($any($event.target).value)">
              <p id="ra-days-help" class="field-help">{{ daysHelp(s) }}</p>
            </div>
            <label class="ra-check"><input type="checkbox" [checked]="acknowledged()" [disabled]="busy()"
              (change)="acknowledged.set($any($event.target).checked)"> {{ t("I understand that anyone who obtains this token can read this project's stored results until it expires or is revoked.") }}</label>
            <button type="submit" [disabled]="busy()">{{ t(busy() ? 'Working…' : 'Create read token') }}</button>
          </form>
        </div>

        @if (status(); as message) {
          <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
            [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}</p>
        }
        @if (stale()) {
          <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Reload read tokens") }}</button>
        }

        <div class="ra-card">
          <h2>{{ t("Issued tokens") }}</h2>
          <p class="ra-note">{{ activeSummary(s) }}</p>
          @if (!s.tokens.length) {
            <div class="empty-state">
              <strong>{{ t("No read tokens yet") }}</strong>
              <p>{{ t("Tokens you issue appear here with their state. The token itself is never shown again.") }}</p>
            </div>
          } @else {
            <ul class="ra-list">
              @for (row of s.tokens; track row.id) {
                <li>
                  <div class="ra-text">
                    <strong lang="">{{ row.name }}</strong>
                    <span class="ra-meta">
                      <span class="ra-state" [class.is-active]="row.state === 'active'">{{ t(row.state) }}</span> ·
                      {{ t(row.creator === 'you' ? 'issued by you' : 'issued by another owner or admin') }} · {{ t("created") }} {{ day(row.created_at) }}
                    </span>
                    <span class="ra-meta">{{ t(row.state === 'expired' ? 'expired' : 'expires') }} {{ when(row.expires_at) }} ·
                      @if (row.last_used_at) { {{ t("last used about") }} {{ when(row.last_used_at) }} } @else { {{ t("never used") }} }
                      @if (row.revoked_at) { · {{ t("revoked") }} {{ when(row.revoked_at) }} }
                    </span>
                  </div>
                  @if (row.state === 'active') {
                    @if (confirmId() !== row.id) {
                      <button type="button" class="secondary-button" [disabled]="busy()" (click)="confirmId.set(row.id)"
                        [attr.aria-label]="t('Revoke') + ': ' + row.name">{{ t("Revoke") }}</button>
                    } @else {
                      <div class="ra-actions" role="group" [attr.aria-label]="t('Confirm revoking this token')">
                        <button type="button" class="danger-button" [disabled]="busy()" (click)="revoke(row.id)">{{ t("Yes, revoke it") }}</button>
                        <button type="button" class="secondary-button" [disabled]="busy()" (click)="confirmId.set(0)">{{ t("Keep it") }}</button>
                      </div>
                    }
                  }
                </li>
              }
            </ul>
            <p class="ra-note">{{ t("Last use is recorded to within about five minutes. Only the newest 50 tokens are listed.") }}</p>
          }
        </div>

        <div class="ra-card">
          <h2>{{ t("Use the token") }}</h2>
          <p>{{ t("Put the token in an environment variable or secret store, never in the command itself. The examples read it from") }} <code lang="">{{ tokenVariable }}</code>.</p>
          <h3>{{ t("Read API") }}</h3>
          <p>{{ t("Send the token in the Authorization header. The token alone names this project, so no project id is in the address. Browser sessions and cookies are never accepted.") }}</p>
          <pre><code lang="">{{ restExample() }}</code></pre>
          <p class="ra-note">{{ t("Available read addresses:") }}</p>
          <ul class="ra-paths">
            @for (path of s.resources; track path) { <li><code lang="">{{ path }}</code></li> }
          </ul>
          <h3>{{ t("MCP for AI assistants") }}</h3>
          <p>{{ t("Add a remote MCP server to your assistant with this address, the Streamable HTTP transport and the same Authorization header. Each client has its own settings screen or file; check its documentation for where these go. The server is read-only, keeps no session and answers in JSON.") }}</p>
          <dl class="ra-pairs">
            <div><dt>{{ t("Address") }}</dt><dd><code lang="">{{ mcpUrl() }}</code></dd></div>
            <div><dt>{{ t("Transport") }}</dt><dd lang="en">Streamable HTTP</dd></div>
            <div><dt>{{ t("Header") }}</dt><dd><code lang="">Authorization: Bearer {{ '$' + tokenVariable }}</code></dd></div>
          </dl>
          <p>{{ t("To check the connection by hand, list the tools:") }}</p>
          <pre><code lang="">{{ mcpExample() }}</code></pre>
        </div>
      }
    </section>
  `,
  styles: `
    .ra { display: grid; gap: var(--space-4); }
    .ra h2, .ra h3, .ra-card p, .ra-disclosure p, .ra-issued p, .ra .alert { margin: 0; }
    .ra-card { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); min-width: 0; }
    .ra-card pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .ra form { display: grid; gap: var(--space-3); }
    .ra-note, .ra-meta { color: var(--color-text-muted); font-size: var(--text-sm); }
    .ra-disclosure { display: grid; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--color-border);
      border-left: 4px solid var(--color-warning, var(--color-border)); border-radius: var(--radius-md);
      background: var(--color-surface-muted, var(--color-surface)); }
    .ra-disclosure ul { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-5); }
    .ra-server-note { color: var(--color-text-muted); font-size: var(--text-sm); }
    .ra-field { display: grid; gap: var(--space-1); }
    .ra-field label, .ra-issued label { font-weight: var(--weight-medium); }
    .ra-field .field-help { margin: 0; }
    .ra-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .ra-check input { margin-top: 0.2rem; }
    .ra-issued { display: grid; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--color-accent);
      border-radius: var(--radius-md); background: var(--color-accent-soft); }
    .ra-issued input { width: 100%; max-width: 100%; font-family: var(--font-mono, monospace); }
    .ra-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .ra-actions .secondary-button + .secondary-button { margin-left: 0; }
    .ra-list, .ra-paths { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .ra-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
      padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .ra-text { display: grid; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
    .ra-state { font-weight: var(--weight-medium); }
    .ra-state.is-active { color: var(--color-success, var(--color-text)); }
    .ra-pairs { display: grid; gap: var(--space-2); margin: 0; }
    .ra-pairs div { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); min-width: 0; }
    .ra-pairs dt { min-width: 7rem; color: var(--color-text-muted); }
    .ra-pairs dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
    .ra button { margin: 0; justify-self: start; }
    .ra input[type="text"], .ra input[type="number"] { max-width: 100%; }
  `,
})
export class ProjectReadApi implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(readApiTurkish, text) : text; }
  readonly tokenVariable = TOKEN_VARIABLE;

  organizationId = 0;
  projectId = 0;
  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly managed = signal(false);
  readonly busy = signal(false);
  readonly stale = signal(false);
  readonly status = signal<Status>(null);
  readonly settings = signal<Settings | null>(null);
  readonly confirmId = signal(0);
  /** The token just issued; memory only, cleared when hidden, replaced by a newer token, on a reload or when the page goes away. */
  readonly issued = signal('');
  readonly name = signal('');
  readonly days = signal<string | number>(DEFAULT_DAYS);
  readonly acknowledged = signal(false);

  readonly restExample = computed(() => {
    const path = this.settings()?.resources.find((item) => item.endsWith('/project/')) ?? `${environment.apiBase}/read/v1/project/`;
    return `curl -H "Authorization: Bearer $${TOKEN_VARIABLE}" \\\n  ${location.origin}${path}`;
  });
  readonly mcpUrl = computed(() => `${location.origin}${environment.apiBase}/read/v1/mcp/`);
  readonly mcpExample = computed(() => [
    `curl -X POST ${this.mcpUrl()} \\`,
    `  -H "Authorization: Bearer $${TOKEN_VARIABLE}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Accept: application/json, text/event-stream" \\`,
    `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
  ].join('\n'));

  private pending = { input: '', key: '' };
  private generation = 0;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('API and MCP access')} — OrganicSEOOps`));
    destroy.onDestroy(() => { this.generation++; this.issued.set(''); });
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      void this.load();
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
    if (!match) return value;
    return this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : `${match[1]}-${match[2]}-${match[3]}`;
  }
  when(value: string) { return `${this.day(value)} ${value.slice(11, 16)} UTC`; }
  activeCount(s: Settings) { return s.tokens.filter((row) => row.state === 'active').length; }
  activeSummary(s: Settings) {
    const count = this.activeCount(s);
    return this.uiLanguage() === 'tr' ? `Etkin belirteçler: ${count} / ${s.maxActive}.` : `Active tokens: ${count} of ${s.maxActive}.`;
  }
  daysHelp(s: Settings) {
    return this.uiLanguage() === 'tr'
      ? `1 ile ${s.maxDays} gün arası. Aynı anda en fazla ${s.maxActive} belirteç etkin olabilir.`
      : `From 1 to ${s.maxDays} days. At most ${s.maxActive} tokens can be active at once.`;
  }

  async reload() { await this.load(); }

  private async load() {
    const generation = ++this.generation, organizationId = this.organizationId, projectId = this.projectId;
    this.loading.set(true); this.loadError.set(false); this.managed.set(false); this.settings.set(null); this.stale.set(false);
    this.status.set(null); this.confirmId.set(0); this.issued.set(''); this.busy.set(false);
    this.pending = { input: '', key: '' };
    try {
      const result = await this.api.projectReadTokens(organizationId, projectId);
      if (generation !== this.generation) return;
      if (result.status === 403) { this.managed.set(true); return; }
      const settings = result.status === 200 ? readSettings(result.body, projectId) : null;
      if (!settings) throw new Error();
      this.settings.set(settings);
    } catch {
      if (generation === this.generation) this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  async copy() {
    const token = this.issued();
    try {
      if (!token || !navigator.clipboard) throw new Error();
      await navigator.clipboard.writeText(token);
      this.status.set({ kind: 'success', text: 'Token copied.' });
    } catch { this.status.set({ kind: 'error', text: 'Copying was not possible. Select the token and copy it by hand.' }); }
  }

  private failCreate(status: number) {
    if (status === 403) this.status.set({ kind: 'error', text: 'Only owners and admins can issue read tokens, and only while the organization\'s plan allows access.' });
    else if (status === 404) this.status.set({ kind: 'error', text: 'This project is unavailable.' });
    else if (status === 409) this.status.set({ kind: 'error', text: 'The server refused this: check the name and the expiry. If the active-token limit is reached, revoke an unused token first.' });
    else if (status === 429) this.status.set({ kind: 'error', text: 'Too many read token requests. Try again later.' });
    else { this.status.set({ kind: 'error', text: 'This request could not be confirmed. Reload the tokens before issuing another; repeating the same request is safe.' }); this.stale.set(true); }
  }

  private updateTokens(update: (rows: ReadToken[]) => ReadToken[]) {
    this.settings.update((s) => s && { ...s, tokens: update(s.tokens).slice(0, LIST_LIMIT) });
  }

  async create() {
    const settings = this.settings();
    if (this.busy() || !settings) return;
    const name = this.name().trim(), days = Number(this.days());
    // The token just issued (if any) stays until it is hidden or replaced: a refused re-submit must never wipe it.
    this.status.set(null); this.confirmId.set(0);
    if (!name || name.length > 80 || CONTROL.test(name)) { this.status.set({ kind: 'error', text: 'Name the token in 1 to 80 characters.' }); return; }
    if (!Number.isSafeInteger(days) || days < 1 || days > settings.maxDays) {
      this.status.set({ kind: 'error', text: this.uiLanguage() === 'tr' ? `1 ile ${settings.maxDays} gün arasında bir süre girin.` : `Enter an expiry from 1 to ${settings.maxDays} days.` });
      return;
    }
    if (!this.acknowledged()) { this.status.set({ kind: 'error', text: 'Confirm that you understand the token risk first.' }); return; }
    const input = JSON.stringify([name, days]);
    if (this.pending.input !== input) this.pending = { input, key: `rt${crypto.randomUUID()}` };
    const generation = this.generation, key = this.pending.key;
    this.busy.set(true); this.stale.set(false);
    try {
      const result = await this.api.createProjectReadToken(this.organizationId, this.projectId, { name, expires_days: days, request_key: key });
      if (generation !== this.generation) return;
      if (result.status !== 200 && result.status !== 201) { this.failCreate(result.status); return; }
      const row = readToken(result.body['token_row']);
      if (!row || row.name !== name || row.creator !== 'you') throw new Error();
      let token = '';
      if (result.status === 201) {
        const value = result.body['token'];
        if (typeof value !== 'string' || !TOKEN.test(value) || row.state !== 'active') throw new Error();
        token = value;
      } else if (typeof result.body['token_unavailable'] !== 'string') throw new Error();
      this.updateTokens((rows) => [row, ...rows.filter((item) => item.id !== row.id)]);
      this.pending = { input: '', key: '' };
      this.acknowledged.set(false);
      if (token) {
        this.issued.set(token);
        this.name.set('');
        this.status.set({ kind: 'success', text: 'Read token issued. Copy it now: it is not shown again.' });
      } else {
        this.issued.set('');
        this.status.set({ kind: 'success', text: 'This request was already issued, so its token is not shown again. Revoke it and issue a new token if the original was lost.' });
      }
    } catch {
      if (generation === this.generation) this.failCreate(0);
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async revoke(id: number) {
    if (this.busy() || !this.settings()?.tokens.some((row) => row.id === id && row.state === 'active')) return;
    const generation = this.generation;
    this.busy.set(true); this.status.set(null); this.confirmId.set(0); this.stale.set(false);
    try {
      const result = await this.api.revokeProjectReadToken(this.organizationId, this.projectId, id);
      if (generation !== this.generation) return;
      if (result.status === 404) { this.status.set({ kind: 'error', text: 'This token no longer exists. Reload the tokens.' }); this.stale.set(true); return; }
      if (result.status === 403) { this.status.set({ kind: 'error', text: 'Only owners and admins can revoke read tokens.' }); return; }
      if (result.status === 429) { this.status.set({ kind: 'error', text: 'Too many read token requests. Try again later.' }); return; }
      const row = result.status === 200 ? readToken(result.body['token_row']) : null;
      if (!row || row.id !== id || row.state !== 'revoked') throw new Error();
      this.updateTokens((rows) => rows.map((item) => item.id === id ? row : item));
      this.status.set({ kind: 'success', text: 'Token revoked. Its next request is refused; data it already read cannot be recalled.' });
    } catch {
      if (generation === this.generation) {
        this.status.set({ kind: 'error', text: 'The revocation could not be confirmed. Reload the tokens before relying on it.' });
        this.stale.set(true);
      }
    } finally { if (generation === this.generation) this.busy.set(false); }
  }
}

export const readApiTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "Project settings": "Proje ayarları",
  "API and MCP access": "API ve MCP erişimi",
  "Read tokens let your own scripts and AI assistants read this project's stored results. They can never change data, start a crawl or call a paid provider.": "Okuma belirteçleri, kendi betiklerinizin ve yapay zekâ asistanlarınızın bu projenin kayıtlı sonuçlarını okumasını sağlar. Hiçbir zaman veri değiştiremez, tarama başlatamaz veya ücretli bir sağlayıcıyı çağıramaz.",
  "Loading read tokens.": "Okuma belirteçleri yükleniyor.",
  "Read tokens are unavailable right now. Try again later.": "Okuma belirteçleri şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "Retry": "Yeniden dene",
  "Read tokens are managed by owners and admins": "Okuma belirteçlerini sahipler ve yöneticiler yönetir",
  "Ask an owner or admin of this organization if you need programmatic access to this project.": "Bu projeye programla erişmeniz gerekiyorsa bu kuruluşun bir sahibine veya yöneticisine başvurun.",
  "Before you issue a token": "Belirteç vermeden önce",
  "Anyone holding a read token can read this project's stored results until it expires or is revoked.": "Okuma belirtecini elinde bulunduran herkes, süresi dolana veya iptal edilene kadar bu projenin kayıtlı sonuçlarını okuyabilir.",
  "The token is shown once. Keep it in a secret store, never in a web page, link, chat or shared document.": "Belirteç yalnızca bir kez gösterilir. Onu bir gizli bilgi deposunda saklayın; asla bir web sayfasına, bağlantıya, sohbete veya paylaşılan bir belgeye koymayın.",
  "It reads one project only, and only stored results: no writes, no crawls, no provider calls.": "Yalnızca tek bir projeyi ve yalnızca kayıtlı sonuçları okur: yazma, tarama veya sağlayıcı çağrısı yapmaz.",
  "It stops working when it expires, when it is revoked, when its issuer's owner or admin role ends, or when the organization's plan no longer allows access.": "Süresi dolduğunda, iptal edildiğinde, onu verenin sahip veya yönetici rolü sona erdiğinde ya da kuruluşun planı artık erişime izin vermediğinde çalışmayı durdurur.",
  "The new read token": "Yeni okuma belirteci",
  "Copy this token now. It is shown only once and is not stored.": "Bu belirteci şimdi kopyalayın. Yalnızca bir kez gösterilir ve saklanmaz.",
  "Copy token": "Belirteci kopyala",
  "I have copied it, hide the token": "Kopyaladım, belirteci gizle",
  "Issue a read token": "Okuma belirteci ver",
  "Token name": "Belirteç adı",
  "1 to 80 characters, for example the script or assistant that will use it.": "1 ile 80 karakter arası; örneğin onu kullanacak betik veya asistan.",
  "Expires after (days)": "Geçerlilik süresi (gün)",
  "I understand that anyone who obtains this token can read this project's stored results until it expires or is revoked.": "Bu belirteci ele geçiren herkesin, süresi dolana veya iptal edilene kadar bu projenin kayıtlı sonuçlarını okuyabileceğini anlıyorum.",
  "Working…": "İşleniyor…",
  "Create read token": "Okuma belirteci oluştur",
  "Issued tokens": "Verilen belirteçler",
  "No read tokens yet": "Henüz okuma belirteci yok",
  "Tokens you issue appear here with their state. The token itself is never shown again.": "Verdiğiniz belirteçler durumlarıyla burada görünür. Belirtecin kendisi bir daha gösterilmez.",
  "active": "etkin",
  "expired": "süresi doldu",
  "revoked": "iptal edildi",
  "issued by you": "sizin verdiğiniz",
  "issued by another owner or admin": "başka bir sahip veya yöneticinin verdiği",
  "created": "oluşturulma",
  "expires": "bitiş",
  "last used about": "son kullanım yaklaşık",
  "never used": "hiç kullanılmadı",
  "Revoke": "İptal et",
  "Confirm revoking this token": "Bu belirtecin iptalini onaylayın",
  "Yes, revoke it": "Evet, iptal et",
  "Keep it": "Kalsın",
  "Last use is recorded to within about five minutes. Only the newest 50 tokens are listed.": "Son kullanım yaklaşık beş dakikalık bir doğrulukla kaydedilir. Yalnızca en yeni 50 belirteç listelenir.",
  "Use the token": "Belirteci kullanma",
  "Put the token in an environment variable or secret store, never in the command itself. The examples read it from": "Belirteci komutun içine değil, bir ortam değişkenine veya gizli bilgi deposuna koyun. Örnekler onu şuradan okur:",
  "Read API": "Okuma API'si",
  "Send the token in the Authorization header. The token alone names this project, so no project id is in the address. Browser sessions and cookies are never accepted.": "Belirteci Authorization başlığında gönderin. Projeyi belirtecin kendisi belirler, bu yüzden adreste proje kimliği yoktur. Tarayıcı oturumları ve çerezler asla kabul edilmez.",
  "Available read addresses:": "Kullanılabilir okuma adresleri:",
  "MCP for AI assistants": "Yapay zekâ asistanları için MCP",
  "Add a remote MCP server to your assistant with this address, the Streamable HTTP transport and the same Authorization header. Each client has its own settings screen or file; check its documentation for where these go. The server is read-only, keeps no session and answers in JSON.": "Asistanınıza bu adres, Streamable HTTP aktarımı ve aynı Authorization başlığıyla uzak bir MCP sunucusu ekleyin. Her istemcinin kendi ayar ekranı veya dosyası vardır; bunların nereye yazılacağını istemcinin belgelerinden kontrol edin. Sunucu yalnızca okur, oturum tutmaz ve JSON ile yanıt verir.",
  "Address": "Adres",
  "Transport": "Aktarım",
  "Header": "Başlık",
  "To check the connection by hand, list the tools:": "Bağlantıyı elle denetlemek için araçları listeleyin:",
  "Reload read tokens": "Okuma belirteçlerini yeniden yükle",
  "Token copied.": "Belirteç kopyalandı.",
  "Copying was not possible. Select the token and copy it by hand.": "Kopyalanamadı. Belirteci seçip elle kopyalayın.",
  "Only owners and admins can issue read tokens, and only while the organization's plan allows access.": "Okuma belirtecini yalnızca sahipler ve yöneticiler, yalnızca kuruluşun planı erişime izin verdiği sürece verebilir.",
  "This project is unavailable.": "Bu proje kullanılamıyor.",
  "The server refused this: check the name and the expiry. If the active-token limit is reached, revoke an unused token first.": "Sunucu bunu reddetti: adı ve süreyi kontrol edin. Etkin belirteç sınırına ulaşıldıysa önce kullanılmayan bir belirteci iptal edin.",
  "Too many read token requests. Try again later.": "Çok fazla okuma belirteci isteği. Daha sonra tekrar deneyin.",
  "This request could not be confirmed. Reload the tokens before issuing another; repeating the same request is safe.": "Bu istek doğrulanamadı. Başka bir belirteç vermeden önce belirteçleri yeniden yükleyin; aynı isteği tekrarlamak güvenlidir.",
  "Name the token in 1 to 80 characters.": "Belirtece 1 ile 80 karakter arasında bir ad verin.",
  "Confirm that you understand the token risk first.": "Önce belirteç riskini anladığınızı onaylayın.",
  "Read token issued. Copy it now: it is not shown again.": "Okuma belirteci verildi. Şimdi kopyalayın: bir daha gösterilmez.",
  "This request was already issued, so its token is not shown again. Revoke it and issue a new token if the original was lost.": "Bu istek daha önce işlendi, bu yüzden belirteci bir daha gösterilmez. Asıl belirteç kaybolduysa iptal edip yeni bir belirteç verin.",
  "This token no longer exists. Reload the tokens.": "Bu belirteç artık yok. Belirteçleri yeniden yükleyin.",
  "Only owners and admins can revoke read tokens.": "Okuma belirteçlerini yalnızca sahipler ve yöneticiler iptal edebilir.",
  "Token revoked. Its next request is refused; data it already read cannot be recalled.": "Belirteç iptal edildi. Sonraki isteği reddedilir; daha önce okunan veriler geri alınamaz.",
  "The revocation could not be confirmed. Reload the tokens before relying on it.": "İptal doğrulanamadı. Güvenmeden önce belirteçleri yeniden yükleyin.",
};
