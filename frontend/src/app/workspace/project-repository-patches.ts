import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { UsageEstimateLine } from './usage-forecast';

type Source = { commit_sha: string; source_path: string; source_sha256: string; source_lines: number };
type Base = { id: number; actor_id: number; method: string; reason: string; checks: string; created_at: string };
type Draft = Base & Source & { kind: 'draft'; finding_id: number; finding_fingerprint: string; diff_sha256: string; origin: string; diff?: string };
type Review = Base & { kind: 'review'; draft_id: number; expected_review_id: number | null; decision: string; reviewer_current: boolean };
type PatchEvent = Draft | Review;
type Writer = { id: number; revision: number; repository_id: number; repository: string; commit_sha: string; source_current: boolean };
type Envelope = { project_id: number; job_id: number; method: string; checks: string; applicability: string;
  source: Source; can_manage: boolean; can_review: boolean; execution_available: boolean; grant_id: number; grant_revision: number;
  publication_available: boolean; write_grants: Writer[] };
const METHOD = 'repository-human-patch-review-v1';
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const sourceLines = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 131073;
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const decisions = ['approved_for_manual_handoff', 'rejected'];

@Component({
  selector: 'app-project-repository-patches', imports: [RouterLink, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="patch-title">
      <h1 id="patch-title">{{ t("Repository patch review") }}</h1>
      <p class="back-link"><a [routerLink]="['/app/repository-analysis', organizationId, projectId]">{{ t("Return to repository observations") }}</a> ·
        <a [routerLink]="['/app/actions', organizationId, projectId]">{{ t("Project actions") }}</a></p>
      <p>{{ t("Store a human-supplied proposal for the exact selected Python source. Repository checks are unrun and patch applicability is unverified. Approval records a human decision for manual handoff. A separately authorized isolated check-script request records its own evidence in repository history. PR creation and deployment require separate authority.") }}</p>
      <p>{{ t("Each draft identifies its origin. Human-supplied diff applicability is unverified. Isolated single-turn agent drafts match the selected source context in memory; that match does not prove a correct or safe fix. Neither origin supplies repository-check evidence.") }}</p>
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message(), noticeValue()) }}</p> }
      @if (busy()) { <p role="status" class="is-loading">{{ t("Loading or recording a private patch decision.") }}</p> }
      @if (page(); as data) {
        <p>{{ t("Analysis") }} {{ jobId }} {{ t("· commit") }} <span lang="">{{ data.source.commit_sha }}</span> · <span lang="">{{ data.source.source_path }}</span> {{ t("· source SHA256") }} {{ data.source.source_sha256 }}.</p>
        @if (data.can_manage) {
          <form #draftForm (submit)="propose($event)">
            <h2>{{ t("Propose a patch") }}</h2>
            <label for="patch-finding">{{ t("Current project technical finding ID") }}</label>
            <input id="patch-finding" name="finding_id" type="number" min="1" step="1" required>
            <p>{{ t("Use a current technical-diagnostic, performance or indexation finding from this project. Linking it records your proposed relationship to the change.") }}</p>
            <label for="patch-diff">{{ t("Plain single-file unified diff") }}</label>
            <textarea lang="" id="patch-diff" name="diff" rows="14" maxlength="32768" required autocomplete="off" spellcheck="false"></textarea>
            <p>{{ t("Exact headers:") }} <code lang="">--- a/{{ data.source.source_path }}</code> {{ t("and") }} <code lang="">+++ b/{{ data.source.source_path }}</code>,
              {{ t("followed by ordered @@ hunks. Up to32KiB/1000 lines. Include the final newline. No git prelude, rename, binary or other file.") }}</p>
            <label for="patch-reason">{{ t("Proposed fix and review reason") }}</label>
            <textarea lang="" id="patch-reason" name="reason" rows="3" maxlength="500" required></textarea>
            <label><input name="retain" type="checkbox" required> {{ t("I am authorized to retain/share this diff within the project and its customer export. I have removed credentials and secrets.") }}</label>
            <label><input name="unrun" type="checkbox" required> {{ t("I understand repository checks are unrun and applicability is unverified.") }}</label>
            <button [disabled]="busy()" type="submit">{{ t("Save unapproved patch draft") }}</button>
          </form>
        }
        <h2>{{ t("Patch history") }}</h2>
        <ul class="record-list">@for (event of events(); track event.id) {
          <li>{{ t("Record") }} {{ event.id }} · {{ event.kind }} {{ t("· actor") }} {{ event.actor_id }} · {{ event.created_at }}.
            <p><span lang="">{{ event.reason }}</span> {{ t("· checks:") }} {{ event.checks }}.</p>
            @if (event.kind === 'draft') {
              <p>{{ t("Finding") }} {{ event.finding_id }} {{ t("· diff SHA256") }} {{ event.diff_sha256 }}.</p>
              <button type="button" [disabled]="busy()" (click)="inspect(event.id)">{{ t("Inspect draft") }} {{ event.id }}</button>
            } @else {
              <p>{{ event.decision }} {{ t("· reviewer currently authorized:") }} {{ event.reviewer_current ? t("yes") : t("no") }}.</p>
              <button type="button" [disabled]="busy()" (click)="inspect(event.draft_id)">{{ t("Inspect reviewed draft") }} {{ event.draft_id }}</button>
            }
          </li>
        } @empty { <li>{{ t("No patch decisions in this history page.") }}</li> }</ul>
        @if (nextBefore(); as before) { <button type="button" [disabled]="busy()" (click)="load(before)">{{ t("Older patch decisions") }}</button> }
      }
      @if (selected(); as selected) {
        <h2>{{ t("Draft") }} {{ selected.draft.id }}</h2>
        <p>{{ t("Finding") }} {{ selected.draft.finding_id }} · <span lang="">{{ selected.draft.source_path }}</span> {{ t("· commit") }} <span lang="">{{ selected.draft.commit_sha }}</span>{{ t(". Original source SHA256") }} {{ selected.draft.source_sha256 }}{{ t("; diff SHA256") }} {{ selected.draft.diff_sha256 }}.</p>
        <p><span lang="">{{ selected.draft.reason }}</span>{{ t(". Origin:") }} {{ selected.draft.origin }}{{ t(". Unverified proposal. Checks: unrun; applicability: unverified.") }}</p>
        <pre lang="" tabindex="0" [attr.aria-label]="t('Proposed unified diff')">{{ selected.draft.diff }}</pre>
        @if (selected.review; as review) {
          <p>{{ t("Latest decision") }} {{ review.id }}: {{ review.decision }} {{ t("· actor") }} {{ review.actor_id }} · {{ review.created_at }}.
            <span lang="">{{ review.reason }}</span>{{ t(". Reviewer currently authorized:") }} {{ review.reviewer_current ? t("yes") : t("no") }}.</p>
        } @else { <p>{{ t("Awaiting human review.") }}</p> }
        <button type="button" [disabled]="busy()" (click)="download(selected.draft.id)">{{ t("Refresh source authority and download diff") }}</button>
        @if (page()?.can_manage && page()?.execution_available && selected.review?.decision === 'approved_for_manual_handoff' && selected.review.reviewer_current) {
          <form #checkForm (submit)="runChecks($event)" (change)="draftCheck($event)">
            <h3>{{ t("Explicitly run this repository's Python check script") }}</h3>
            <label for="repository-check-entry">{{ t("Exact repository Python check-script path") }}</label>
            <input lang="" id="repository-check-entry" name="check_path" maxlength="240" required autocomplete="off" placeholder="checks.py">
            <label for="repository-check-support">{{ t("Additional Python support files, one path per line (up to6)") }}</label>
            <textarea lang="" id="repository-check-support" name="support_paths" rows="4" maxlength="1446" autocomplete="off" spellcheck="false"></textarea>
            <p>{{ t("The selected source, this check entry and listed support files are read at the original commit. The exact diff is matched and applied only in a temporary copy. Python runs the chosen check script with the temporary repository root on its import path. No dependencies are installed and no network, credentials or GitHub write permission are supplied. The script can change its temporary files and start child processes within the sandbox limits. Only Python files are supported: at most8 files,64KiB each/256KiB total,6 path segments each;8 CPU seconds per process, one CPU,25 second controller deadline and256MiB memory. Missing fixtures or dependencies cause a failing/unavailable check. No baseline or full-suite coverage is implied.") }}</p>
            <p>{{ t("Reserve9 plus each selected path's segment count plus one internal request unit (at most65). Actual GitHub attempts consume units even on failure. Retain command/exit and original/candidate/diff fingerprints; raw untrusted output is discarded, with at most a bounded log-snapshot fingerprint.") }}</p>
            <label><input name="execute" type="checkbox" required> {{ t("I am authorized to execute these repository files as untrusted code in the reviewed disposable sandbox for this exact diff and human decision. I have removed secrets.") }}</label>
            <div id="check-usage-check">
              <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                handler="analyze_repository" [jobInput]="checkEstimateInput()" />
            </div>
            <button type="submit" aria-describedby="check-usage-check" [disabled]="busy()">{{ t("Request isolated repository check execution") }}</button>
          </form>
        } @else if (page()?.can_manage && !page()?.execution_available) {
          <p>{{ t("Repository check execution is disabled until the operator configures its separately reviewed sandbox image and execution gate.") }}</p>
        }
        <p><a [routerLink]="['/app/repository-analysis', organizationId, projectId]">{{ t("Inspect separate check-job outcomes and source fingerprints in repository history") }}</a>{{ t(". Original draft/review records retain their historical checks-unrun acknowledgement.") }}</p>
        @if (page()?.can_review && page()?.publication_available && selected.review?.decision === 'approved_for_manual_handoff' && selected.review.reviewer_current) {
          <form #publicationForm (submit)="publish($event)" (change)="draftPublication($event)">
            <h3>{{ t("Create one fresh branch and draft pull request") }}</h3>
            <label for="publication-check-job">{{ t("Completed exact-diff repository check job ID") }}</label>
            <input id="publication-check-job" name="check_job_id" type="number" min="1" step="1" required>
            <p>{{ t("Inspect the separate check result first. It must identify this exact diff and latest human decision, a zero command exit and confirmed cleanup/final source proof. That exit does not prove a fix or passing full suite.") }}</p>
            <label for="publication-write-grant">{{ t("Separate current write connection") }}</label>
            <select id="publication-write-grant" name="write_grant" required><option value="">{{ t("Choose your publication connection") }}</option>
              @for (writer of page()?.write_grants ?? []; track writer.id) {
                <option lang="" [value]="writer.id" [disabled]="!writer.source_current">{{ writer.repository }} {{ t("· commit") }} {{ writer.commit_sha }} {{ t("· connection") }} {{ writer.id }}</option>
              }
            </select>
            <p><a [routerLink]="['/app/repositories', organizationId, projectId]">{{ t("Manage separate publication consent") }}</a>{{ t(". Read-only consent cannot authorize writes. Publication needs current project approval authority and an active allowance.") }}</p>
            <label for="publication-base">{{ t("Exact base branch") }}</label>
            <input lang="" id="publication-base" name="base_branch" maxlength="80" required autocomplete="off" placeholder="main">
            <p>{{ t("The base must still point at the original source commit. A fixed fresh branch is created; existing branches are never overwritten. Up to41 internal GitHub request units are reserved (35 plus selected path segments), including four durable write attempts.") }}</p>
            <label><input name="publish" type="checkbox" required> {{ t("I inspected this exact diff, latest human decision and check evidence. I authorize publishing this source change on one new branch and draft PR in the selected repository.") }}</label>
            <label><input name="automation" type="checkbox" required> {{ t("I reviewed and authorize repository automation triggered by branch/PR creation, including any costs. It will not perform deployment or other operations outside my authority. Otherwise I will use manual patch handoff.") }}</label>
            <p>{{ t("No merge or deployment operation is provided. CI skip text is advisory and cannot prevent every workflow. Publication can remain partial or uncertain after an interrupted response; inspect the original receipt in GitHub and never blindly resubmit. Remote branch/PR removal is a separate owner action.") }}</p>
            @if (page()?.can_manage) {
              <div id="publication-usage-check">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="analyze_repository" [jobInput]="publicationEstimateInput()" />
              </div>
            }
            <button type="submit" [attr.aria-describedby]="page()?.can_manage ? 'publication-usage-check' : null" [disabled]="busy()">{{ t("Request one reviewed branch and draft PR") }}</button>
          </form>
        } @else if (page()?.can_review && !page()?.publication_available) {
          <p>{{ t("Branch/PR publication is disabled pending separate operator configuration and acceptance.") }}</p>
        }
        @if (page()?.can_review) {
          <form #reviewForm (submit)="review($event)">
            <label for="patch-decision">{{ t("Human decision for this exact diff") }}</label>
            <select id="patch-decision" name="decision"><option value="rejected">{{ t("Reject proposal") }}</option>
              <option value="approved_for_manual_handoff">{{ t("Approve for manual handoff") }}</option></select>
            <label for="patch-review-reason">{{ t("Review reason") }}</label>
            <textarea lang="" id="patch-review-reason" name="reason" rows="3" maxlength="500" required></textarea>
            <label><input name="unrun" type="checkbox" required> {{ t("I inspected this exact diff. Checks are unrun, applicability is unverified, and this decision does not apply or verify a fix.") }}</label>
            <button [disabled]="busy()" type="submit">{{ t("Record human decision") }}</button>
          </form>
        }
      }
      @for (key of pending(); track key) { <p>{{ t("Unconfirmed decision") }} {{ key }}.
        <button type="button" [disabled]="busy()" (click)="load(null, key)">{{ t("Look up original request") }}</button></p> }
      @for (key of pendingChecks(); track key) { <p>{{ t("Unconfirmed check request") }} {{ key }}.
        <button type="button" [disabled]="busy()" (click)="findCheck(key)">{{ t("Look up this check request without executing again") }}</button></p> }
      @for (key of pendingPublications(); track key) { <p>{{ t("Unconfirmed publication request") }} {{ key }}.
        <button type="button" [disabled]="busy()" (click)="findCheck(key, true)">{{ t("Look up this publication without repeating writes") }}</button></p> }
      <p>{{ t("Resubmitting the same unchanged decision reuses its request key. Source changes or revoked access withhold the diff. Text stays private; hiding or leaving this screen clears the displayed diff and form fields.") }}</p>
      <button type="button" [disabled]="busy()" (click)="load()">{{ t("Refresh source and newest history") }}</button>
    </section>`,
  styles: `section{overflow-wrap:anywhere}form{display:grid;gap:.6rem;max-width:52rem}pre{white-space:pre-wrap;max-height:32rem}button { margin: var(--space-2) var(--space-2) var(--space-2) 0; }li{margin-block:1rem}`,
})
export class ProjectRepositoryPatches implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  readonly noticeValue = signal<string | number | undefined>(undefined);
  textLanguage(text: string) { return Object.hasOwn(repositoryPatchesTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string, value?: string | number) {
    const copy = this.uiLanguage() === 'tr' ? reviewedText(repositoryPatchesTurkish, text) : text;
    return value === undefined ? copy : copy.replace('{value}', String(value));
  }
  @ViewChild('draftForm') draftForm?: ElementRef<HTMLFormElement>;
  @ViewChild('reviewForm') reviewForm?: ElementRef<HTMLFormElement>;
  @ViewChild('checkForm') checkForm?: ElementRef<HTMLFormElement>;
  @ViewChild('publicationForm') publicationForm?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; jobId = 0;
  private generation = 0;
  readonly page = signal<Envelope | null>(null);
  readonly events = signal<PatchEvent[]>([]);
  readonly selected = signal<{ draft: Draft; review: Review | null } | null>(null);
  readonly nextBefore = signal<number | null>(null);
  readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  /** C22.1i: the `analyze_repository` inputs the check-script and publication launches would queue, `null` until valid. */
  readonly checkEstimateInput = signal<Record<string, unknown> | null>(null);
  readonly publicationEstimateInput = signal<Record<string, unknown> | null>(null);
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Private repository patch review')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId'));
      this.jobId = Number(params.get('jobId')); void this.load();
    });
    this.destroy.onDestroy(() => this.clear());
  }
  @HostListener('document:visibilitychange') visibility() { if (document.hidden) this.clear(); }
  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }
  private clear() {
    this.generation++; this.draftForm?.nativeElement.reset(); this.reviewForm?.nativeElement.reset(); this.checkForm?.nativeElement.reset();
    this.publicationForm?.nativeElement.reset(); this.checkEstimateInput.set(null); this.publicationEstimateInput.set(null);
    this.page.set(null); this.events.set([]); this.selected.set(null); this.nextBefore.set(null);
    this.error.set(''); this.message.set(''); this.noticeValue.set(undefined); this.busy.set(false);
  }
  private current(generation: number) { return generation === this.generation && !this.destroy.destroyed && !document.hidden; }
  private prefix() { return `repository-patches:${this.organizationId}:${this.projectId}:${this.jobId}:`; }
  pending() { return [...this.api.repositoryPatchPendingRequests].filter(([scope]) => scope.startsWith(this.prefix())).map(([, key]) => key); }
  private checkPrefix() { return `${this.organizationId}:${this.projectId}:checks:${this.jobId}:`; }
  pendingChecks() { return [...this.api.repositoryPendingRequests].filter(([scope]) => scope.startsWith(this.checkPrefix())).map(([, key]) => key); }
  private publicationPrefix() { return `${this.organizationId}:${this.projectId}:publication:${this.jobId}:`; }
  pendingPublications() { return [...this.api.repositoryPendingRequests].filter(([scope]) => scope.startsWith(this.publicationPrefix())).map(([, key]) => key); }
  private validEvent(value: unknown): value is PatchEvent {
    if (!value || typeof value !== 'object') return false;
    const row = value as PatchEvent;
    if (!positive(row.id) || !positive(row.actor_id) || row.method !== METHOD || row.checks !== 'unrun'
      || typeof row.reason !== 'string' || row.reason.length > 500 || typeof row.created_at !== 'string') return false;
    if (row.kind === 'review') return positive(row.draft_id) && (row.expected_review_id === null || positive(row.expected_review_id))
      && decisions.includes(row.decision) && typeof row.reviewer_current === 'boolean';
    return row.kind === 'draft' && positive(row.finding_id) && sha256(row.finding_fingerprint) && sha256(row.source_sha256)
      && sha256(row.diff_sha256) && typeof row.commit_sha === 'string' && /^[0-9a-f]{40}$/.test(row.commit_sha)
      && typeof row.source_path === 'string' && row.source_path.length <= 240 && row.source_path.endsWith('.py')
      && sourceLines(row.source_lines) && ['human_supplied_unverified', 'isolated_single_turn_agent_unverified'].includes(row.origin)
      && (row.diff === undefined || typeof row.diff === 'string' && new TextEncoder().encode(row.diff).length <= 32768);
  }
  private envelope(body: Record<string, unknown>): Envelope {
    const row = body as unknown as Envelope;
    if (row.project_id !== this.projectId || row.job_id !== this.jobId || row.method !== METHOD
      || row.checks !== 'unrun' || row.applicability !== 'unverified' || typeof row.can_manage !== 'boolean' || typeof row.can_review !== 'boolean'
      || typeof row.execution_available !== 'boolean' || !positive(row.grant_id) || !Number.isSafeInteger(row.grant_revision) || row.grant_revision < 0
      || typeof row.publication_available !== 'boolean' || !Array.isArray(row.write_grants) || row.write_grants.length > 20
      || !row.write_grants.every((writer) => writer && positive(writer.id) && positive(writer.revision) && positive(writer.repository_id)
        && typeof writer.repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(writer.repository)
        && typeof writer.source_current === 'boolean' && writer.commit_sha === row.source?.commit_sha)
      || !row.source || typeof row.source.commit_sha !== 'string' || !/^[0-9a-f]{40}$/.test(row.source.commit_sha)
      || !sha256(row.source.source_sha256) || typeof row.source.source_path !== 'string' || !row.source.source_path.endsWith('.py')
      || row.source.source_path.length > 240 || !sourceLines(row.source.source_lines)) throw new Error();
    return row;
  }
  async load(before: number | null = null, key?: string) {
    this.clear();
    if (document.hidden || this.destroy.destroyed || ![this.organizationId, this.projectId, this.jobId].every(positive)) return;
    const generation = this.generation; this.busy.set(true);
    try {
      const query: Record<string, string> = {};
      if (before !== null) query['before'] = String(before);
      if (key) query['request_key'] = key;
      const response = await this.api.repositoryPatches(this.organizationId, this.projectId, this.jobId, 0, undefined, query);
      if (!this.current(generation)) return;
      if (response.status !== 200) throw new Error();
      const envelope = this.envelope(response.body), events = response.body['events'], next = response.body['next_before'];
      if (!Array.isArray(events) || events.length > 20 || !events.every((event) => this.validEvent(event)) || next !== null && !positive(next)) throw new Error();
      this.page.set(envelope); this.events.set(events); this.nextBefore.set(next as number | null);
      if (key && events.length) {
        for (const [scope, pending] of this.api.repositoryPatchPendingRequests) {
          if (scope.startsWith(this.prefix()) && pending === key) this.api.repositoryPatchPendingRequests.delete(scope);
        }
      }
      if (key) this.message.set(events.length ? 'Original decision found. Inspect its draft and current review.' : 'No decision returned for this key. The outcome remains unconfirmed; resubmit only the same unchanged decision.');
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Private patch history unavailable. Refresh current source authority.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  private async detail(id: number) {
    const response = await this.api.repositoryPatches(this.organizationId, this.projectId, this.jobId, id);
    if (response.status !== 200) throw new Error();
    const envelope = this.envelope(response.body), draft = response.body['draft'], review = response.body['review'];
    if (!this.validEvent(draft) || draft.kind !== 'draft' || draft.id !== id || typeof draft.diff !== 'string'
      || draft.commit_sha !== envelope.source.commit_sha || draft.source_path !== envelope.source.source_path || draft.source_sha256 !== envelope.source.source_sha256
      || review !== null && (!this.validEvent(review) || review.kind !== 'review' || review.draft_id !== id)) throw new Error();
    return { envelope, draft, review: review as Review | null };
  }
  async inspect(id: number, download = false) {
    if (this.busy() || document.hidden) return;
    const generation = this.generation; this.checkForm?.nativeElement.reset(); this.publicationForm?.nativeElement.reset();
    this.checkEstimateInput.set(null); this.publicationEstimateInput.set(null); this.selected.set(null); this.error.set(''); this.busy.set(true);
    try {
      const value = await this.detail(id);
      if (!this.current(generation)) return;
      this.page.set(value.envelope); this.selected.set({ draft: value.draft, review: value.review });
      if (download) {
        const url = URL.createObjectURL(new Blob([value.draft.diff!], { type: 'text/plain;charset=utf-8' }));
        const link = document.createElement('a'); link.href = url; link.download = `repository-proposal-${id}.diff`;
        try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
      }
    } catch { if (this.current(generation)) { this.clear(); this.error.set('Patch withheld or changed. Refresh history and source authority.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  download(id: number) { return this.inspect(id, true); }
  /** C22.1i: the check-script `analyze_repository` input the launch queues (the view drops `command` and `request_key`), or `null`
   *  while the launch would refuse it silently. Key order feeds the pending-request scope hash; keep it. */
  checkRequest(form: HTMLFormElement) {
    const selected = this.selected(), page = this.page();
    if (!selected?.review || !page?.execution_available || !page.can_manage) return null;
    const fields = new FormData(form);
    return { operation: 'reviewed_python_patch_checks', grant_id: page.grant_id, grant_revision: page.grant_revision,
      analysis_job_id: this.jobId, draft_id: selected.draft.id, review_id: selected.review.id, source_path: selected.draft.source_path,
      check_path: String(fields.get('check_path') ?? '').trim(),
      support_paths: String(fields.get('support_paths') ?? '').split('\n').map((path) => path.trim()).filter(Boolean).sort(),
      acknowledge_read_only_analysis: true, acknowledge_isolated_execution: fields.get('execute') === 'on' };
  }
  /** C22.1i: the publication input the launch queues, or `null` (no current write connection chosen, or not allowed). */
  publicationRequest(form: HTMLFormElement) {
    const selected = this.selected(), page = this.page();
    if (!selected?.review || !page?.publication_available || !page.can_review) return null;
    const fields = new FormData(form);
    const writer = page.write_grants.find((row) => row.id === Number(fields.get('write_grant')) && row.source_current);
    if (!writer) return null;
    return { operation: 'reviewed_python_patch_publication', grant_id: page.grant_id, grant_revision: page.grant_revision,
      analysis_job_id: this.jobId, draft_id: selected.draft.id, review_id: selected.review.id, source_path: selected.draft.source_path,
      check_job_id: Number(fields.get('check_job_id')), write_grant_id: writer.id, write_grant_revision: writer.revision,
      base_branch: String(fields.get('base_branch') ?? '').trim(), acknowledge_read_only_analysis: true,
      acknowledge_publish_exact_diff: fields.get('publish') === 'on', acknowledge_repository_automation: fields.get('automation') === 'on' };
  }
  /** Form-level `(change)` drafts: `checkValidity()` (never `reportValidity()`), so the line appears only once the launch would send. */
  draftCheck(event: Event) {
    const form = event.currentTarget as HTMLFormElement;
    this.checkEstimateInput.set(form.checkValidity() ? this.checkRequest(form) : null);
  }
  /** The launch needs `MANAGE_PROJECT`, while the form also shows to reviewers; they get no line rather than a refused check. */
  draftPublication(event: Event) {
    const form = event.currentTarget as HTMLFormElement;
    this.publicationEstimateInput.set(this.page()?.can_manage && form.checkValidity() ? this.publicationRequest(form) : null);
  }
  async runChecks(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, data = this.checkRequest(form);
    if (this.busy() || document.hidden || !data || !form.reportValidity()) return;
    const generation = this.generation;
    this.busy.set(true); this.error.set(''); this.message.set(''); this.noticeValue.set(undefined);
    try {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
      if (!this.current(generation)) return;
      const scope = this.checkPrefix() + [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.repositoryPendingRequests.get(scope);
      if (!key) {
        if (this.pendingChecks().length >= 20) throw new Error();
        key = crypto.randomUUID(); this.api.repositoryPendingRequests.set(scope, key);
      }
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, 0, { command: 'analyze', request_key: key, ...data });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private patch data cleared. Refresh current authority.'); return; }
      const job = response.body['job'] as Record<string, unknown> | undefined;
      if (response.status !== 202 || !job || !positive(job['id']) || job['project_id'] !== this.projectId
        || job['operation'] !== data.operation || job['request_key'] !== key) throw new Error();
      this.api.repositoryPendingRequests.delete(scope); form.reset(); this.checkEstimateInput.set(null);
      this.noticeValue.set(String(job['id']));
      this.message.set('Check request {value} recorded. Explicitly refresh repository history to inspect its command outcome; this receipt is not a passing check.');
    } catch { if (this.current(generation)) this.error.set('Check request unconfirmed. Look up the original key before changing or resubmitting it.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async findCheck(key: string, publication = false) {
    if (this.busy() || document.hidden) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, 0, undefined, { request_key: key });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private patch data cleared. Refresh current authority.'); return; }
      const jobs = response.body['jobs'] as Record<string, unknown>[] | undefined;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || !Array.isArray(jobs) || jobs.length > 1) throw new Error();
      if (!jobs.length) { this.message.set('No original check request found. Its outcome remains unconfirmed.'); return; }
      const job = jobs[0], selection = job[publication ? 'publication_selection' : 'check_selection'] as Record<string, unknown> | undefined;
      if (!positive(job['id']) || job['project_id'] !== this.projectId || job['request_key'] !== key
        || job['operation'] !== (publication ? 'reviewed_python_patch_publication' : 'reviewed_python_patch_checks') || selection?.['analysis_job_id'] !== this.jobId) throw new Error();
      for (const [scope, pending] of this.api.repositoryPendingRequests) {
        if (scope.startsWith(publication ? this.publicationPrefix() : this.checkPrefix()) && pending === key) this.api.repositoryPendingRequests.delete(scope);
      }
      this.noticeValue.set(String(job['id']));
      this.message.set(publication
        ? 'Original publication request {value} found. Inspect its separate outcome in repository history.'
        : 'Original check request {value} found. Inspect its separate outcome in repository history.');
    } catch { if (this.current(generation)) this.error.set('Check request lookup unavailable. Keep its original key.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async publish(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, selected = this.selected(), page = this.page();
    if (this.busy() || document.hidden || !selected?.review || !page?.publication_available || !page.can_review || !form.reportValidity()) return;
    const data = this.publicationRequest(form), generation = this.generation;
    if (!data) return;
    this.busy.set(true); this.error.set(''); this.message.set(''); this.noticeValue.set(undefined);
    try {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
      if (!this.current(generation)) return;
      const scope = this.publicationPrefix() + [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.repositoryPendingRequests.get(scope);
      if (!key) {
        if (this.pendingPublications().length >= 20) throw new Error();
        key = crypto.randomUUID(); this.api.repositoryPendingRequests.set(scope, key);
      }
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, 0, { command: 'analyze', request_key: key, ...data });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private patch data cleared. Refresh current authority.'); return; }
      const job = response.body['job'] as Record<string, unknown> | undefined;
      if (response.status !== 202 || !job || !positive(job['id']) || job['project_id'] !== this.projectId
        || job['operation'] !== data.operation || job['request_key'] !== key) throw new Error();
      this.api.repositoryPendingRequests.delete(scope); form.reset(); this.publicationEstimateInput.set(null);
      this.noticeValue.set(String(job['id']));
      this.message.set('Publication request {value} recorded. Explicitly inspect original receipts in repository history; this is not confirmation that a branch or PR exists.');
    } catch { if (this.current(generation)) this.error.set('Publication request unconfirmed. Look up the original key and remote receipts before changing or resubmitting it.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  propose(event: SubmitEvent) {
    event.preventDefault();
    const form = event.target as HTMLFormElement, fields = new FormData(form);
    if (!form.reportValidity()) return;
    return this.post({ finding_id: Number(fields.get('finding_id')), diff: String(fields.get('diff') ?? ''),
      reason: String(fields.get('reason') ?? ''), acknowledge_retained_diff: fields.get('retain') === 'on', acknowledge_unrun_checks: fields.get('unrun') === 'on' });
  }
  review(event: SubmitEvent) {
    event.preventDefault();
    const selection = this.selected(), form = event.target as HTMLFormElement;
    if (!selection || !form.reportValidity()) return;
    const fields = new FormData(form);
    return this.post({ expected_review_id: selection.review?.id ?? null, decision: String(fields.get('decision') ?? ''),
      reason: String(fields.get('reason') ?? ''), acknowledge_unrun_checks: fields.get('unrun') === 'on' }, selection.draft.id);
  }
  private async post(data: Record<string, unknown>, draftId = 0) {
    if (this.busy() || document.hidden || !this.page()) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([draftId, data])));
      if (!this.current(generation)) return;
      const scope = this.prefix() + [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let key = this.api.repositoryPatchPendingRequests.get(scope);
      if (!key) {
        if (this.pending().length >= 50) throw new Error();
        key = crypto.randomUUID(); this.api.repositoryPatchPendingRequests.set(scope, key);
      }
      const response = await this.api.repositoryPatches(this.organizationId, this.projectId, this.jobId, draftId, { ...data, request_key: key });
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) {
        this.clear(); this.error.set('Private patch data cleared. Refresh current project and source authority.'); return;
      }
      if (response.status !== 201) throw new Error();
      this.envelope(response.body);
      const result = response.body['event'];
      if (!this.validEvent(result) || (draftId ? result.kind !== 'review' || result.draft_id !== draftId : result.kind !== 'draft')) throw new Error();
      this.api.repositoryPatchPendingRequests.delete(scope);
      this.draftForm?.nativeElement.reset(); this.reviewForm?.nativeElement.reset();
      this.busy.set(false);
      await this.inspect(result.kind === 'draft' ? result.id : result.draft_id);
      if (this.current(generation)) this.message.set('Immutable human patch decision recorded. Repository checks remain unrun.');
    } catch { if (this.current(generation)) this.error.set('Decision unconfirmed. Look up its original request key before changing or resubmitting it.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const repositoryPatchesTurkish: Readonly<Record<string, string>> = {
  "Repository patch review": "Depo yaması incelemesi",
  "Current project technical finding ID": "Güncel proje teknik bulgu kimliği",
  "Analysis": "Analiz",
  "Draft": "Taslak",
  "Private repository patch review": "Özel depo yama incelemesi",
  "Return to repository observations": "Depo gözlemlerine dön",
  "Project actions": "Proje eylemleri",
  "Store a human-supplied proposal for the exact selected Python source. Repository checks are unrun and patch applicability is unverified. Approval records a human decision for manual handoff. A separately authorized isolated check-script request records its own evidence in repository history. PR creation and deployment require separate authority.": "Seçili kesin Python kaynağı için insan tarafından sağlanan öneriyi saklayın. Depo kontrolleri çalıştırılmamıştır ve yamanın uygulanabilirliği doğrulanmamıştır. Onay, elle devretme için insan kararını kaydeder. Ayrıca yetkilendirilmiş yalıtılmış kontrol betiği isteği, kendi kanıtını depo geçmişine kaydeder. PR oluşturma ve dağıtım ayrı yetki gerektirir.",
  "Each draft identifies its origin. Human-supplied diff applicability is unverified. Isolated single-turn agent drafts match the selected source context in memory; that match does not prove a correct or safe fix. Neither origin supplies repository-check evidence.": "Her taslak kökenini belirtir. İnsan tarafından sağlanan diff'in uygulanabilirliği doğrulanmamıştır. Yalıtılmış tek turlu ajan taslakları seçili kaynak bağlamını bellekte eşleştirir; bu eşleşme doğru veya güvenli bir düzeltmeyi kanıtlamaz. Her iki köken de depo kontrol kanıtı sağlamaz.",
  "Loading or recording a private patch decision.": "Özel yama kararı yükleniyor veya kaydediliyor.",
  "· commit": "· commit",
  "· source SHA256": "· kaynak SHA256",
  "Propose a patch": "Yama öner",
  "Use a current technical-diagnostic, performance or indexation finding from this project. Linking it records your proposed relationship to the change.": "Bu projeden güncel bir teknik tanı, performans veya indeksleme bulgusu kullanın. Bağlantı kurmak, değişiklikle önerdiğiniz ilişkiyi kaydeder.",
  "Plain single-file unified diff": "Düz metin, tek dosyalık unified diff",
  "Exact headers:": "Kesin başlıklar:",
  "and": "ve",
  "followed by ordered @@ hunks. Up to32KiB/1000 lines. Include the final newline. No git prelude, rename, binary or other file.": "ardından sıralı @@ blokları gelir. En fazla 32 KiB/1000 satır. Son satır sonu karakterini ekleyin. Git ön bilgisi, yeniden adlandırma, ikili içerik veya başka dosya eklemeyin.",
  "Proposed fix and review reason": "Önerilen düzeltme ve inceleme gerekçesi",
  "I am authorized to retain/share this diff within the project and its customer export. I have removed credentials and secrets.": "Bu diff'i proje içinde ve müşteri dışa aktarımında saklamaya/paylaşmaya yetkiliyim. Kimlik bilgilerini ve sırları kaldırdım.",
  "I understand repository checks are unrun and applicability is unverified.": "Depo kontrollerinin çalıştırılmadığını ve uygulanabilirliğin doğrulanmadığını anlıyorum.",
  "Save unapproved patch draft": "Onaylanmamış yama taslağını kaydet",
  "Patch history": "Yama geçmişi",
  "Record": "Kayıt",
  "· actor": "· işlemi yapan",
  "· checks:": "· kontroller:",
  "Finding": "Bulgu",
  "· diff SHA256": "· diff SHA256",
  "Inspect draft": "Taslağı incele",
  "· reviewer currently authorized:": "· inceleyenin güncel yetkisi:",
  "yes": "evet",
  "no": "hayır",
  "Inspect reviewed draft": "İncelenmiş taslağı incele",
  "No patch decisions in this history page.": "Bu geçmiş sayfasında yama kararı yok.",
  "Older patch decisions": "Daha eski yama kararları",
  ". Original source SHA256": ". İlk kaynak SHA256",
  "; diff SHA256": "; diff SHA256",
  ". Origin:": ". Köken:",
  ". Unverified proposal. Checks: unrun; applicability: unverified.": ". Doğrulanmamış öneri. Kontroller: çalıştırılmadı; uygulanabilirlik: doğrulanmadı.",
  "Latest decision": "Son karar",
  ". Reviewer currently authorized:": ". İnceleyenin güncel yetkisi:",
  "Awaiting human review.": "İnsan incelemesi bekleniyor.",
  "Refresh source authority and download diff": "Kaynak yetkisini yenile ve diff'i indir",
  "Explicitly run this repository's Python check script": "Bu deponun Python kontrol betiğini açık onayla çalıştır",
  "Exact repository Python check-script path": "Depodaki Python kontrol betiğinin kesin yolu",
  "Additional Python support files, one path per line (up to6)": "Ek Python destek dosyaları, her satırda bir yol (en fazla 6)",
  "The selected source, this check entry and listed support files are read at the original commit. The exact diff is matched and applied only in a temporary copy. Python runs the chosen check script with the temporary repository root on its import path. No dependencies are installed and no network, credentials or GitHub write permission are supplied. The script can change its temporary files and start child processes within the sandbox limits. Only Python files are supported: at most8 files,64KiB each/256KiB total,6 path segments each;8 CPU seconds per process, one CPU,25 second controller deadline and256MiB memory. Missing fixtures or dependencies cause a failing/unavailable check. No baseline or full-suite coverage is implied.": "Seçili kaynak, bu kontrol giriş dosyası ve listelenen destek dosyaları ilk commit'ten okunur. Kesin diff eşleştirilir ve yalnızca geçici bir kopyaya uygulanır. Python, seçilen kontrol betiğini geçici depo kökü içe aktarma yolunda olacak şekilde çalıştırır. Bağımlılık kurulmaz; ağ, kimlik bilgisi veya GitHub yazma izni sağlanmaz. Betik, yalıtılmış ortam sınırları içinde geçici dosyalarını değiştirebilir ve alt süreç başlatabilir. Yalnızca Python dosyaları desteklenir: en fazla 8 dosya, her biri 64 KiB/toplam 256 KiB, her biri 6 yol bölümü; süreç başına 8 CPU saniyesi, bir CPU, denetleyicide 25 saniyelik son süre ve 256 MiB bellek. Eksik test verileri veya bağımlılıklar kontrolün başarısız/kullanılamaz olmasına yol açar. Başlangıç karşılaştırması veya tam test kapsamı varsayılmaz.",
  "Reserve9 plus each selected path's segment count plus one internal request unit (at most65). Actual GitHub attempts consume units even on failure. Retain command/exit and original/candidate/diff fingerprints; raw untrusted output is discarded, with at most a bounded log-snapshot fingerprint.": "9 birime ek olarak her seçili yolun bölüm sayısı ve bir dahili istek birimi ayrılır (en fazla 65). Gerçek GitHub denemeleri başarısız olsa da birim tüketir. Komut/çıkış ile ilk/aday/diff parmak izleri saklanır; güvenilmeyen ham çıktı atılır, en fazla sınırlı bir günlük anlık görüntüsü parmak izi tutulur.",
  "I am authorized to execute these repository files as untrusted code in the reviewed disposable sandbox for this exact diff and human decision. I have removed secrets.": "Bu kesin diff ve insan kararı için bu depo dosyalarını, incelenmiş tek kullanımlık yalıtılmış ortamda güvenilmeyen kod olarak çalıştırmaya yetkiliyim. Sırları kaldırdım.",
  "Request isolated repository check execution": "Yalıtılmış depo kontrolü çalıştırma isteği gönder",
  "Repository check execution is disabled until the operator configures its separately reviewed sandbox image and execution gate.": "Operatör ayrıca incelenmiş yalıtılmış ortam imajını ve çalıştırma kapısını yapılandırana kadar depo kontrolü çalıştırma devre dışıdır.",
  "Inspect separate check-job outcomes and source fingerprints in repository history": "Depo geçmişinde ayrı kontrol işi sonuçlarını ve kaynak parmak izlerini incele",
  ". Original draft/review records retain their historical checks-unrun acknowledgement.": ". İlk taslak/inceleme kayıtları, kontrollerin çalıştırılmadığına dair tarihsel kabulü korur.",
  "Create one fresh branch and draft pull request": "Tek bir yeni dal ve taslak pull request oluştur",
  "Completed exact-diff repository check job ID": "Kesin diff'e ait tamamlanmış depo kontrol işi kimliği",
  "Inspect the separate check result first. It must identify this exact diff and latest human decision, a zero command exit and confirmed cleanup/final source proof. That exit does not prove a fix or passing full suite.": "Önce ayrı kontrol sonucunu inceleyin. Bu kesin diff'i ve son insan kararını, sıfır komut çıkışını ve doğrulanmış temizlik/son kaynak kanıtını belirtmelidir. Bu çıkış kodu düzeltmeyi veya tüm testlerin geçtiğini kanıtlamaz.",
  "Separate current write connection": "Ayrı, güncel yazma bağlantısı",
  "Choose your publication connection": "Yayımlama bağlantınızı seçin",
  "· connection": "· bağlantı",
  "Manage separate publication consent": "Ayrı yayımlama onayını yönet",
  ". Read-only consent cannot authorize writes. Publication needs current project approval authority and an active allowance.": ". Salt okunur onay yazma yetkisi veremez. Yayımlama, güncel proje onay yetkisi ve etkin kullanım hakkı gerektirir.",
  "Exact base branch": "Kesin taban dal",
  "The base must still point at the original source commit. A fixed fresh branch is created; existing branches are never overwritten. Up to41 internal GitHub request units are reserved (35 plus selected path segments), including four durable write attempts.": "Taban hâlâ ilk kaynak commit'ini göstermelidir. Sabit adlı yeni bir dal oluşturulur; mevcut dalların üzerine asla yazılmaz. Dört kalıcı kayıtlı yazma denemesi dahil en fazla 41 dahili GitHub istek birimi ayrılır (35 artı seçili yol bölümleri).",
  "I inspected this exact diff, latest human decision and check evidence. I authorize publishing this source change on one new branch and draft PR in the selected repository.": "Bu kesin diff'i, son insan kararını ve kontrol kanıtını inceledim. Bu kaynak değişikliğinin seçili depoda tek bir yeni dal ve taslak PR olarak yayımlanmasına izin veriyorum.",
  "I reviewed and authorize repository automation triggered by branch/PR creation, including any costs. It will not perform deployment or other operations outside my authority. Otherwise I will use manual patch handoff.": "Dal/PR oluşturmanın tetiklediği depo otomasyonunu maliyetleriyle birlikte inceledim ve buna izin veriyorum. Otomasyon yetkim dışındaki dağıtım veya diğer işlemleri yapmayacaktır. Aksi durumda yamayı elle devredeceğim.",
  "No merge or deployment operation is provided. CI skip text is advisory and cannot prevent every workflow. Publication can remain partial or uncertain after an interrupted response; inspect the original receipt in GitHub and never blindly resubmit. Remote branch/PR removal is a separate owner action.": "Birleştirme veya dağıtım işlemi sunulmaz. CI atlama metni tavsiye niteliğindedir ve her iş akışını engelleyemez. Kesilen yanıttan sonra yayımlama kısmi veya belirsiz kalabilir; GitHub'daki ilk işlem kaydını inceleyin ve körlemesine yeniden göndermeyin. Uzaktaki dalı/PR'yi kaldırmak sahibinin ayrı işlemidir.",
  "Request one reviewed branch and draft PR": "İncelenmiş tek bir dal ve taslak PR isteği gönder",
  "Branch/PR publication is disabled pending separate operator configuration and acceptance.": "Ayrı operatör yapılandırması ve kabul tamamlanana kadar dal/PR yayımlama devre dışıdır.",
  "Human decision for this exact diff": "Bu kesin diff için insan kararı",
  "Reject proposal": "Öneriyi reddet",
  "Approve for manual handoff": "Elle devretme için onayla",
  "Review reason": "İnceleme gerekçesi",
  "I inspected this exact diff. Checks are unrun, applicability is unverified, and this decision does not apply or verify a fix.": "Bu kesin diff'i inceledim. Kontroller çalıştırılmamıştır, uygulanabilirlik doğrulanmamıştır ve bu karar düzeltme uygulamaz veya doğrulamaz.",
  "Record human decision": "İnsan kararını kaydet",
  "Unconfirmed decision": "Doğrulanmamış karar",
  "Look up original request": "İlk isteği ara",
  "Unconfirmed check request": "Doğrulanmamış kontrol isteği",
  "Look up this check request without executing again": "Yeniden çalıştırmadan bu kontrol isteğini ara",
  "Unconfirmed publication request": "Doğrulanmamış yayımlama isteği",
  "Look up this publication without repeating writes": "Yazma işlemlerini tekrarlamadan bu yayımlamayı ara",
  "Resubmitting the same unchanged decision reuses its request key. Source changes or revoked access withhold the diff. Text stays private; hiding or leaving this screen clears the displayed diff and form fields.": "Aynı değişmemiş kararı yeniden göndermek aynı istek anahtarını kullanır. Kaynak değişikliği veya erişim iptali durumunda diff gösterilmez. Metin özel kalır; ekranı gizlemek veya ekrandan ayrılmak gösterilen diff'i ve form alanlarını temizler.",
  "Refresh source and newest history": "Kaynağı ve en yeni geçmişi yenile",
  "Proposed unified diff": "Önerilen unified diff",
  "Original decision found. Inspect its draft and current review.": "İlk karar bulundu. Taslağını ve güncel incelemesini inceleyin.",
  "No decision returned for this key. The outcome remains unconfirmed; resubmit only the same unchanged decision.": "Bu anahtar için karar dönmedi. Sonuç doğrulanmamış kalır; yalnızca aynı değişmemiş kararı yeniden gönderin.",
  "Private patch history unavailable. Refresh current source authority.": "Özel yama geçmişi kullanılamıyor. Güncel kaynak yetkisini yenileyin.",
  "Patch withheld or changed. Refresh history and source authority.": "Yama gösterilmiyor veya değişmiş. Geçmişi ve kaynak yetkisini yenileyin.",
  "Private patch data cleared. Refresh current authority.": "Özel yama verileri temizlendi. Güncel yetkiyi yenileyin.",
  "Check request {value} recorded. Explicitly refresh repository history to inspect its command outcome; this receipt is not a passing check.": "Kontrol isteği {value} kaydedildi. Komut sonucunu incelemek için depo geçmişini açıkça yenileyin; bu kayıt başarılı bir kontrol anlamına gelmez.",
  "Check request unconfirmed. Look up the original key before changing or resubmitting it.": "Kontrol isteği doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce ilk anahtarı arayın.",
  "No original check request found. Its outcome remains unconfirmed.": "İlk kontrol isteği bulunamadı. Sonucu doğrulanmamış kalır.",
  "Original publication request {value} found. Inspect its separate outcome in repository history.": "İlk yayımlama isteği {value} bulundu. Ayrı sonucunu depo geçmişinde inceleyin.",
  "Original check request {value} found. Inspect its separate outcome in repository history.": "İlk kontrol isteği {value} bulundu. Ayrı sonucunu depo geçmişinde inceleyin.",
  "Check request lookup unavailable. Keep its original key.": "Kontrol isteği araması kullanılamıyor. İlk anahtarı saklayın.",
  "Publication request {value} recorded. Explicitly inspect original receipts in repository history; this is not confirmation that a branch or PR exists.": "Yayımlama isteği {value} kaydedildi. Depo geçmişindeki ilk işlem kayıtlarını açıkça inceleyin; bu, dal veya PR'nin var olduğunu doğrulamaz.",
  "Publication request unconfirmed. Look up the original key and remote receipts before changing or resubmitting it.": "Yayımlama isteği doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce ilk anahtarı ve uzaktaki işlem kayıtlarını inceleyin.",
  "Private patch data cleared. Refresh current project and source authority.": "Özel yama verileri temizlendi. Güncel proje ve kaynak yetkisini yenileyin.",
  "Immutable human patch decision recorded. Repository checks remain unrun.": "Değiştirilemez insan yama kararı kaydedildi. Depo kontrolleri çalıştırılmamış olarak kalır.",
  "Decision unconfirmed. Look up its original request key before changing or resubmitting it.": "Karar doğrulanmadı. Değiştirmeden veya yeniden göndermeden önce ilk istek anahtarını arayın."
};
