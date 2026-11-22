import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { ModelUse, modelRecommendation } from '../model-recommendations';
import { UsageEstimateLine } from './usage-forecast';

type Grant = { id: number; revision: number; repository: string; repository_id: number; commit_sha: string; expires_at: string; source_current: boolean };
type Dependency = { manifest: string; ecosystem: string; group: string; name: string; constraint: string };
type Lockfile = { status: string; version: number | null; package_entries: number; supported_entries: number;
  retained_unique_packages: number; excluded_entries: number; omitted_unique_packages: number };
type AdvisoryRow = { ecosystem: string; name: string; version: string; dependency_indices: number[];
  advisories: { id: string; modified: string }[]; returned_count: number; complete: boolean };
type AdvisoryResult = { method: string; provider: string; queried_at: string; source_sha256: string | null; state: string;
  queried_packages: number; excluded_declarations: number; skipped_unique_pins: number; rows: AdvisoryRow[] };
type DependencyAnalysis = { method: string; manifests: { name: string; sha256: string }[]; dependencies: Dependency[];
  excluded_or_unsupported: number; lockfile?: Lockfile };
type CodeAnalysis = { method: string; manifests: { name: string; sha256: string }[]; rules: string[];
  coverage: { parse_state: string; line_count: number; node_count: number; observed_patterns: number; retained_observations: number; omitted_observations: number };
  observations: { rule: string; line: number; column: number }[] };
type Generation = { method: string; draft_id: number; model_identifier: string; provider_id: number; finding_id: number;
  checks: string; context_matched: boolean; result_sha256: string; interpretation: string };
type Model = { id: number; provider_id: number; name: string; access_tier: string; price_known: boolean; max_output_tokens: number | null };
type Account = { id: number; provider_id: number; label: string; source: string };
type CheckSelection = { analysis_job_id: number; draft_id: number; review_id: number; check_path: string; support_paths: string[] };
type CheckObservation = { outcome: string; exit_code: number | null; observed_at: string; final_source_proof: boolean };
type PublicationSelection = { analysis_job_id: number; draft_id: number; review_id: number; check_job_id: number; write_grant_id: number; base_branch: string };
type Publication = { method: string; attempted_writes: number; uncertain_writes: number; writes_not_replayed: boolean; state: string;
  receipts: { operation: string; status: string; receipt: { sha?: string; ref?: string; number?: number; url?: string; head_sha?: string; draft?: boolean } | null }[] };
type Published = { method: string; branch: string; base_branch: string; commit_sha: string;
  pull_request: { number: number; url: string; draft: boolean; base_unchanged: boolean }; merge: string; deployment: string };
type CheckEvidence = { method: string; entry_path: string; command: string[]; outcome: string; exit_code: number | null;
  output_state: string; output_sha256: string | null; output_bytes: number; baseline: string; raw_output: string;
  patch_source: { analysis_job_id: number; draft_id: number; review_id: number; commit_sha: string; source_sha256: string; diff_sha256: string };
  original_files: { name: string; sha256: string }[]; candidate_files: { name: string; sha256: string }[] };
type Evidence = { method: string; tree_sha: string; collected_at: string; cleanup_confirmed: boolean;
  analysis: DependencyAnalysis | null; code_analysis: CodeAnalysis | null;
  advisories: AdvisoryResult | null; generation: Generation | null; checks: CheckEvidence | null; publication: Published | null };
type Job = { id: number; project_id: number; status: string; request_key: string; grant_id: number; operation: string;
  source_path: string | null;
  check_selection: CheckSelection | null;
  check_observation: CheckObservation | null;
  publication_selection: PublicationSelection | null; publication: Publication | null;
  source: { provider: string; repository: string; repository_id: number; commit_sha: string }; source_current: boolean;
  created_at: string; error_category: string; cancel_requested: boolean; attempted_requests: number; maximum_requests: number;
  attempted_repository_requests: number; attempted_advisory_requests: number;
  attempted_generation_requests: number;
  cleanup: string; evidence: Evidence | null };
type Page = { project_id: number; method: string; available: boolean; advisories_available: boolean; patch_available: boolean; can_manage: boolean; can_collect: boolean;
  grants: Grant[]; jobs: Job[]; next_before: number | null; next_grant_before: number | null };
const METHOD = 'repository-root-manifests-v1';
const ADVISORY_OPERATION = 'root_pinned_dependency_advisories';
const LOCK_OPERATION = 'root_npm_lockfile_advisories';
const LOCK_METHOD = 'repository-root-npm-lock-v1';
const CODE_OPERATION = 'selected_python_call_observations';
const CODE_METHOD = 'repository-python-call-syntax-v1';
const PATCH_OPERATION = 'selected_python_patch_generation';
const CHECK_OPERATION = 'reviewed_python_patch_checks';
const PUBLICATION_OPERATION = 'reviewed_python_patch_publication';
const SOURCE_OPERATIONS = [CODE_OPERATION, PATCH_OPERATION];
const CODE_RULES = ['eval_call_syntax', 'exec_call_syntax', 'subprocess_shell_true_syntax', 'pickle_load_call_syntax'];
const ADVISORY_OPERATIONS = [ADVISORY_OPERATION, LOCK_OPERATION];
const FILES = ['package.json', 'pyproject.toml', 'requirements.txt'];
const id = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown): value is string => typeof value === 'string';
const sha = (value: unknown) => text(value) && /^[0-9a-f]{40}$/.test(value);
const sourcePath = (value: unknown): value is string => text(value) && value.length > 0 && value.length <= 240 && value.endsWith('.py')
  && value.split('/').length <= 6 && value.split('/').every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,59}$/.test(part));

@Component({
  selector: 'app-project-repository-analysis', imports: [RouterLink, UsageEstimateLine],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="repository-analysis-title">
      <h1 id="repository-analysis-title">{{ t("Repository observations and check evidence") }}</h1>
      <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a> ·
        <a [routerLink]="['/app/repositories', organizationId, projectId]">{{ t("Manage repository consent") }}</a></p>
      <p>{{ t("Choose declared dependencies from root package.json/pyproject.toml/requirements.txt, or recorded versions from root npm package-lock.json v2/v3, or select one Python source file at an authorized GitHub commit. A disposable offline environment parses the selected source. Optional OSV lookup checks supported exact versions. Installed files, lockfile/manifest consistency, reachability and whole-repository security remain unassessed. Observation and generation choices do not execute repository scripts or installers. Separately authorized repository check-script execution starts from an approved draft's review screen.") }}</p>
      <p>{{ t("Inventory reserves13 internal usage units for at most13 GitHub reads. Declared-pin advisory lookup reserves14 units; the single-lockfile mode reserves12 (11GitHub+1OSV). Selected Python analysis reserves10 plus the number of path segments, at most16 GitHub reads, with no OSV/model request. Optional patch generation reserves one additional model-request unit, at most17 total, with a separate model-cost estimate. Actual attempted requests consume units even if analysis fails or is cancelled. Raw manifests are temporary; only filtered structured results and source fingerprints are retained.") }}</p>
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error(), errorValue()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading private project access and analysis history.") }}</p> }
      @if (page(); as data) {
        @if (!data.available) { <p>{{ t("Collection is disabled until the operator configures the reviewed isolated controller.") }}</p> }
        @if (data.available && data.can_manage && data.can_collect) {
          <form #selectionForm (submit)="submit($event)" (change)="draftAnalysis($event)">
            <label for="analysis-operation">{{ t("Collection choice") }}</label>
            <select id="analysis-operation" name="operation" (change)="chooseOperation($event)">
              <option value="root_dependency_inventory">{{ t("Root dependency inventory only") }}</option>
              <option value="root_pinned_dependency_advisories" [disabled]="!data.advisories_available">{{ t("Inventory and OSV advisory lookup for exact declared pins") }}</option>
              <option value="root_npm_lockfile_advisories" [disabled]="!data.advisories_available">{{ t("Root npm lockfile and OSV advisory lookup") }}</option>
              <option value="selected_python_call_observations">{{ t("One Python file: limited static call observations") }}</option>
              <option value="selected_python_patch_generation" [disabled]="!data.patch_available">{{ t("One Python file: generate an unapproved source-bound patch") }}</option>
            </select>
            <label for="analysis-grant">{{ t("Exact read-only repository consent") }}</label>
            <select id="analysis-grant" name="grant" required>
              <option value="">{{ t("Choose a current consent") }}</option>
              @for (grant of data.grants; track grant.id) {
                <option lang="" [value]="grant.id" [disabled]="!grant.source_current">{{ grant.repository }} · {{ grant.commit_sha }} {{ t("· consent") }} {{ grant.id }} {{ t("· expires") }} {{ grant.expires_at }}</option>
              }
            </select>
            @if (operation() === 'root_npm_lockfile_advisories') {
              <p>{{ t("Read only root package-lock.json, up to512KiB/5000 package entries. Retain up to50 unique supported public-registry package/version pairs, including recorded hoisted or nested dependencies. Exclude links, workspaces, ambiguous aliases and git/private/nonstandard tarball records. URLs and paths are parsed as text, never fetched or executed. Other lockfile formats remain unavailable.") }}</p>
            }
            @if (operation() === 'selected_python_call_observations' || operation() === 'selected_python_patch_generation') {
              <label for="analysis-source-path">{{ t("Exact relative Python file path") }}</label>
              <input lang="" id="analysis-source-path" name="source_path" maxlength="240" required autocomplete="off" placeholder="src/example.py">
              <p>{{ t("Select one UTF8 .py file at most six path segments. Static observations accept up to128KiB; patch generation accepts16KiB with LF endings and a final newline (or an empty file). Observe literal eval/exec calls, subprocess shell=True and pickle.load/loads call syntax. Aliases, shadowed names, data/control flow and exploitability are not resolved. The static-observation result retains only fixed rule IDs, locations and source fingerprint. Patch generation retains its proposed diff separately after explicit consent. The file is never imported/executed. The separate patch-generation choice sends the selected source to your chosen model provider with explicit consent. Symlinks/submodules are not followed.") }}</p>
            }
            @if (operation() === 'selected_python_patch_generation') {
              <label for="agent-finding">{{ t("Current project technical finding ID") }}</label>
              <input id="agent-finding" name="finding_id" type="number" min="1" step="1" required>
              <p>{{ t("Choose current technical-diagnostic, performance or indexation finding evidence. The proposed repository fix remains unverified.") }}</p>
              <label for="agent-instruction">{{ t("Bounded patch instruction (up to1000 UTF8 bytes)") }}</label>
              <textarea lang="" id="agent-instruction" name="instruction" rows="3" maxlength="1000" required></textarea>
              <label for="agent-model">{{ t("Configured priced standard model") }}</label>
              <select id="agent-model" name="model_id" required aria-describedby="agent-model-help" (change)="chooseModel($event)">
                <option value="">{{ t("Choose a model") }}</option>
                @for (model of models(); track model.id) { <option lang="" [value]="model.id">{{ model.name }}</option> }
              </select>
              <p class="field-help" id="agent-model-help">{{ modelAdvice('codePatch') }}</p>
              <label for="agent-account">{{ t("Matching stored-key provider account") }}</label>
              <select id="agent-account" name="account_id" required>
                <option value="">{{ t("Choose an account") }}</option>
                @for (account of availableAccounts(); track account.id) { <option lang="" [value]="account.id">{{ account.label }} ({{ account.source }})</option> }
              </select>
              <p>{{ t("The server requires structured-output capability, verified pricing and an encrypted stored key. No free-tier route, fallback, web search or automatic retry is used.") }}</p>
              <label for="agent-tokens">{{ t("Maximum output tokens (256–4096)") }}</label>
              <input id="agent-tokens" name="max_output_tokens" type="number" min="256" max="4096" step="1" value="1024" required>
              <label for="agent-cost">{{ t("Maximum estimated USD cost (greater than zero, up to100)") }}</label>
              <input id="agent-cost" name="max_cost_usd" inputmode="decimal" pattern="[0-9]{1,3}(\\.[0-9]{1,6})?" required>
              <label><input name="share_source" type="checkbox" required> {{ t("I authorize sending this selected file/path, finding text and instruction to the selected model provider. I have removed credentials and secrets.") }}</label>
              <label><input name="retain_generated" type="checkbox" required> {{ t("I authorize retaining the proposed diff as private project data, including customer export. Human review is required.") }}</label>
              <label><input name="unrun" type="checkbox" required> {{ t("Repository checks remain unrun. A source-matched diff does not establish a correct or safe fix.") }}</label>
            }
            <label><input name="acknowledge" type="checkbox" required> {{ operation() === 'selected_python_patch_generation'
              ? t("I authorize read-only collection of this exact commit’s selected Python file and one isolated unapproved patch-generation attempt.")
              : operation() === 'selected_python_call_observations'
              ? t("I am authorized to share the selected Python file and request only these bounded read-only syntax observations.")
              : operation() === 'root_npm_lockfile_advisories'
              ? t("I authorize this exact commit’s root package-lock.json to be collected and parsed under these read-only limits.")
              : t("I authorize this exact commit’s three supported root manifests to be collected and parsed under these read-only limits.") }}</label>
            @if (operation() === 'root_pinned_dependency_advisories' || operation() === 'root_npm_lockfile_advisories') {
              <p>{{ t("Send up to50 unique supported exact package names, ecosystems and versions to Google's public OSV service. Package names may identify your organization and private technology choices. Only filtered package ecosystem/name/version fields are sent, with no separate repository identity/commit fields, raw file or platform access credential. Unsupported declarations/lock records and versions are excluded. Returned advisory identifiers can overlap; they are not unique CVE counts or proof of exploitability.") }}</p>
              <label><input name="disclose" type="checkbox" required> {{ t("I am authorized to disclose these package names/versions to OSV and request this bounded advisory lookup.") }}</label>
            }
            <div id="analysis-usage-check">
              <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                handler="analyze_repository" [jobInput]="analysisEstimateInput()" />
            </div>
            <button type="submit" aria-describedby="analysis-usage-check" [disabled]="busy() || loading()">{{ t("Collect selected analysis") }}</button>
          </form>
        } @else if (!data.can_collect) { <p>{{ t("New collection requires current manager access and an active organization allowance. History remains available to project readers.") }}</p> }
        <p>{{ t("Consent and provider access are rechecked before collection and delivery. Source status shown here is from the last refresh. Expired or revoked consent withholds results; renew consent and explicitly collect again when needed.") }}</p>
        @if (data.next_grant_before !== null) { <button type="button" [disabled]="busy()" (click)="load(before, data.next_grant_before)">{{ t("Older active consents") }}</button> }
        <h2>{{ t("Analysis history") }}</h2>
        <ul class="record-list">@for (job of data.jobs; track job.id) {
          <li>{{ t("Analysis") }} {{ job.id }} · {{ job.status }} · <span lang="">{{ job.source.repository }}</span> · {{ job.created_at }}
            <p>{{ job.operation === 'reviewed_python_patch_publication' ? t("Explicit reviewed fresh branch and draft PR publication")
              : job.operation === 'reviewed_python_patch_checks' ? t("Explicit isolated repository check-script execution; inspect the command outcome separately from job completion")
              : job.operation === 'selected_python_patch_generation' ? t("Isolated single-turn unapproved Python patch generation")
              : job.operation === 'selected_python_call_observations' ? t("Selected Python call-syntax observations")
              : job.operation === 'root_npm_lockfile_advisories' ? t("Root npm lockfile and OSV advisory lookup")
              : job.operation === 'root_pinned_dependency_advisories' ? t("Root inventory and OSV advisory lookup") : t("Root inventory only") }}.</p>
            @if (job.source_path) { <p>{{ t("Selected file:") }} <span lang="">{{ job.source_path }}</span>.</p> }
            <p>{{ t("Commit") }} <span lang="">{{ job.source.commit_sha }}</span>{{ t(". Request key") }} {{ job.request_key }}{{ t(". Attempted requests") }} {{ job.attempted_requests }}/{{ job.maximum_requests }} {{ t("(GitHub") }} {{ job.attempted_repository_requests }}{{ t(", OSV") }} {{ job.attempted_advisory_requests }}{{ t(", model") }} {{ job.attempted_generation_requests }}{{ t("). Disposable environment cleanup:") }} {{ job.cleanup }}. {{ job.error_category }}</p>
            @if (job.check_observation; as observation) {
              <p>{{ t("Observed command outcome:") }} {{ observation.outcome }} {{ t("· exit") }} {{ observation.exit_code === null ? t("unavailable") : observation.exit_code }} · {{ observation.observed_at }}.
                {{ observation.final_source_proof ? t("Final source proof was recorded; inspect the separate check evidence.") : t("Finalization/source proof is incomplete. This preserved observation is not completed check acceptance; execution was not replayed.") }}</p>
            }
            @if (job.publication; as publication) {
              <p>{{ t("Publication") }} {{ publication.state }}{{ t(". Attempted writes") }} {{ publication.attempted_writes }}{{ t("; uncertain writes") }} {{ publication.uncertain_writes }}{{ t(". Responses can be lost after remote effects. Writes are never replayed. An incomplete or cancelled job does not undo a branch/PR.") }}</p>
              <ul class="record-list">@for (row of publication.receipts; track row.operation) {
                <li>{{ row.operation }} · {{ row.status }}
                  @if (row.receipt; as receipt) {
                    @if (receipt.sha) { <span> {{ t("· SHA") }} {{ receipt.sha }}</span> }
                    @if (receipt.ref) { <span> {{ t("· branch") }} <span lang="">{{ receipt.ref }}</span></span> }
                    @if (receipt.url) { <a [href]="receipt.url" target="_blank" rel="noopener noreferrer">{{ t("Inspect recorded draft PR") }} {{ receipt.number }} {{ t("on GitHub") }}</a> }
                  } @else { <span> {{ t("· outcome unconfirmed; do not repeat this operation") }}</span> }
                </li>
              }</ul>
              <p>{{ t("Reconcile partial/unknown operations directly in the authorized repository. Remote cleanup needs its owner's separate action. No merge, ref overwrite or deployment operation is supplied; repository automation may still have run.") }}</p>
            }
            @if (job.cleanup === 'pending') { <p>{{ t("Cleanup is unconfirmed. This job and further collection remain blocked until the dedicated controller confirms removal.") }}</p> }
            @if (job.source_current) { <button type="button" [disabled]="busy()" (click)="inspect(job.id)">{{ t("Inspect analysis") }} {{ job.id }}</button> }
            @else { <p>{{ t("Original repository consent is no longer current; evidence is withheld.") }}</p> }
            @if (data.can_manage && (job.status === 'queued' || job.status === 'running')) {
              <button type="button" [disabled]="busy()" (click)="cancel(job.id)">{{ t("Cancel analysis") }} {{ job.id }}</button>
              @if (job.cancel_requested) { <p>{{ t("Cancellation requested. In-flight reads can complete; environment cleanup is still required.") }}</p> }
            }
          </li>
        } @empty { <li>{{ t("No analysis on this page.") }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy()" (click)="load(data.next_before, grantBefore)">{{ t("Older analyses") }}</button> }
        @if (before !== null || grantBefore !== null) { <button type="button" [disabled]="busy()" (click)="load()">{{ t("Newest history and consents") }}</button> }
        @for (key of pending(); track key) { <p>{{ t("Unconfirmed request") }} {{ key }}. <button type="button" [disabled]="busy()" (click)="find(key)">{{ t("Look up this request without collecting again") }}</button></p> }
      }
      @if (selected(); as job) {
        <h2>{{ t("Analysis") }} {{ job.id }} · <span lang="">{{ job.source.repository }}</span></h2>
        @if (job.evidence; as evidence) {
          <p>{{ t("Commit") }} <span lang="">{{ job.source.commit_sha }}</span>{{ t("; tree") }} {{ evidence.tree_sha }}{{ t("; collected") }} {{ evidence.collected_at }}{{ t(". Cleanup confirmed.") }}</p>
          @if (evidence.code_analysis; as code) {
            <h3>{{ t("Selected Python syntax observations") }}</h3>
            @if (code.coverage.parse_state === 'parsed') {
              <p><a [routerLink]="['/app/repository-patches', organizationId, projectId, job.id]">{{ t("Propose and review a source-bound patch") }}</a></p>
            }
            <p><span lang="">{{ job.source_path }}</span> · {{ code.coverage.parse_state }}{{ t(". Rule set:") }} {{ code.rules.join(', ') }}.</p>
            <ul>@for (file of code.manifests; track file.name) { <li>{{ file.name }} {{ t("· SHA256") }} {{ file.sha256 }}</li> }</ul>
            @if (code.coverage.parse_state !== 'parsed') { <p>{{ t("The file was missing or could not be parsed under this Python grammar. Assessment is unavailable.") }}</p> }
            @else {
              <p>{{ t("Parsed") }} {{ code.coverage.line_count }} {{ t("lines /") }} {{ code.coverage.node_count }} {{ t("syntax nodes. Observed patterns:") }} {{ code.coverage.observed_patterns }}{{ t("; retained") }} {{ code.coverage.retained_observations }}{{ t("; omitted") }} {{ code.coverage.omitted_observations }}.</p>
              @if (code.coverage.omitted_observations) { <p>{{ t("Only the first100 locations are retained; results are partial.") }}</p> }
              <ul class="record-list">@for (row of code.observations; track $index) { <li>{{ row.rule }} {{ t("· line") }} {{ row.line }}{{ t(", UTF8 byte column") }} {{ row.column }} {{ t("(one-based).") }}</li> }
                @empty { <li>{{ t("No listed call pattern was observed. This is not a passing security assessment.") }}</li> }</ul>
              <p>{{ t("These are literal call-syntax observations requiring human source review. Names may be shadowed; aliases/indirect calls and data/control flow are unassessed. No vulnerability, severity, exploitability, fix or approval is established. No repository code was executed.") }}</p>
            }
          }
          @if (evidence.generation; as generation) {
            <h3>{{ t("Unapproved isolated-agent patch draft") }}</h3>
            <p>{{ t("Model") }} {{ generation.model_identifier }} {{ t("· finding") }} {{ generation.finding_id }} {{ t("· draft") }} {{ generation.draft_id }}{{ t(". Original context matched in memory; proposed result SHA256") }} {{ generation.result_sha256 }}.</p>
            <p>{{ t("Checks: unrun. This does not prove a correct or safe fix, execute repository code, approve the change or apply it.") }}</p>
            <p><a [routerLink]="['/app/repository-patches', organizationId, projectId, job.id]">{{ t("Inspect and human-review the generated draft") }}</a></p>
          }
          @if (evidence.checks; as check) {
            <h3>{{ t("Selected repository check-script evidence") }}</h3>
            <p>{{ t("Draft") }} {{ check.patch_source.draft_id }} {{ t("· human decision") }} {{ check.patch_source.review_id }} · <span lang="">{{ check.entry_path }}</span>{{ t(". Outcome:") }} {{ check.outcome }}{{ t(". Exit code:") }} {{ check.exit_code === null ? t("unavailable") : check.exit_code }}.</p>
            <p>{{ t("Diff SHA256") }} {{ check.patch_source.diff_sha256 }}{{ t(". Fixed command:") }} <span lang="">{{ check.command.join(' ') }}</span>.</p>
            <p>{{ t("Only the explicitly selected Python files were available, with no installed dependencies, credentials or network. Baseline:") }} {{ check.baseline }}{{ t(". Job completion means evidence was recorded; a zero exit is the untrusted script's own result and does not prove a fix or passing full suite.") }}</p>
            <h4>{{ t("Original and candidate file fingerprints") }}</h4>
            <ul>@for (file of check.original_files; track file.name) { <li>{{ t("Original") }} {{ file.name }} · {{ file.sha256 }}</li> }</ul>
            <ul>@for (file of check.candidate_files; track file.name) { <li>{{ t("Candidate") }} {{ file.name }} · {{ file.sha256 }}</li> }</ul>
            <p>{{ t("Raw output is not retained. Bounded log snapshot:") }} {{ check.output_state }} {{ t("· bytes") }} {{ check.output_bytes }} {{ t("· SHA256") }} {{ check.output_sha256 ?? t("unavailable") }}{{ t(". Log rotation or limits may leave output incomplete. Nonzero, timeout and resource limits remain failed or unavailable check outcomes.") }}</p>
            <p class="back-link"><a [routerLink]="['/app/repository-patches', organizationId, projectId, check.patch_source.analysis_job_id]">{{ t("Return to the original diff and human review") }}</a></p>
          }
          @if (evidence.publication; as publication) {
            <h3>{{ t("Recorded reviewed branch and draft PR") }}</h3>
            <p>{{ t("Branch") }} <span lang="">{{ publication.branch }}</span> {{ t("· base") }} <span lang="">{{ publication.base_branch }}</span> {{ t("· proposed commit") }} {{ publication.commit_sha }}.</p>
            <p><a [href]="publication.pull_request.url" target="_blank" rel="noopener noreferrer">{{ t("Inspect draft PR") }} {{ publication.pull_request.number }} {{ t("on GitHub") }}</a>{{ t(". This receipt describes the recorded outcome; current GitHub state may change. It is not a fix, merge or deployment approval.") }}</p>
          }
          @if (evidence.analysis; as analysis) {
          <p>{{ t("Excluded, unsupported or omitted source items:") }} {{ analysis.excluded_or_unsupported }}.</p>
          <ul>@for (manifest of analysis.manifests; track manifest.name) { <li>{{ manifest.name }} {{ t("· SHA256") }} {{ manifest.sha256 }}</li> }
            @empty { <li>{{ t("No selected supported source file was present. This says nothing about other files.") }}</li> }</ul>
          @if (analysis.lockfile; as lock) {
            @if (lock.status === 'missing') { <p>{{ t("Root package-lock.json was not present at the selected commit; lockfile dependency assessment is unavailable.") }}</p> }
            @else {
              <p>{{ t("Lockfile format") }} {{ lock.version }} · {{ lock.status }}{{ t(". Non-root package entries:") }} {{ lock.package_entries }}{{ t("; supported public-registry entries:") }} {{ lock.supported_entries }}{{ t("; retained unique name/version pairs:") }} {{ lock.retained_unique_packages }}{{ t(". Excluded entries:") }} {{ lock.excluded_entries }}{{ t("; supported unique pairs beyond the50-pair limit:") }} {{ lock.omitted_unique_packages }}.</p>
              <p>{{ t("These versions are reported by the selected lockfile. This operation does not read package.json, verify consistency with it or inspect installed packages.") }}</p>
            }
          }
          <div class="table-scroll" role="region" [attr.aria-label]="t('Declared root dependencies')" tabindex="0"><table>
            <caption>{{ t("Filtered declared constraints or lockfile-reported versions; presence is not an installed-version assertion") }}</caption>
            <thead><tr><th scope="col">{{ t("Source file") }}</th><th scope="col">{{ t("Ecosystem/group") }}</th><th scope="col">{{ t("Dependency") }}</th><th scope="col">{{ t("Constraint/reported version") }}</th></tr></thead>
            <tbody>@for (row of analysis.dependencies; track $index) { <tr><td lang="">{{ row.manifest }}</td><td lang="">{{ row.ecosystem }} · {{ row.group }}</td><td lang="">{{ row.name }}</td><td lang="">{{ row.constraint }}</td></tr> }
              @empty { <tr><td colspan="4">{{ t("No supported dependency records returned. Unsupported/private source records remain gaps.") }}</td></tr> }</tbody>
          </table></div>
          @if (evidence.advisories; as advisory) {
            <h3>{{ t("OSV advisory matches for supported versions") }}</h3>
            <p>{{ t("Queried") }} {{ advisory.queried_packages }} {{ t("unique package versions at") }} {{ advisory.queried_at }}{{ t(". Retained source records without a supported exact query version:") }} {{ advisory.excluded_declarations }}{{ t(". Exact unique pins beyond the50-package bound:") }} {{ advisory.skipped_unique_pins }}.</p>
            @if (advisory.state === 'no_exact_pins') { <p>{{ t("No supported exact versions were available; no OSV request was sent. Vulnerability status is unavailable.") }}</p> }
            @else if (advisory.state === 'partial') { <p>{{ t("Coverage is partial. Unsupported declarations, package limits or truncated/provider-paginated results leave gaps.") }}</p> }
            @else { <p>{{ t("The returned batch is complete only for the queried supported pins. This is not a clean-repository or complete-security result.") }}</p> }
            <p>{{ t("Advisory IDs are provider-reported matches, with no severity/fix/installed-version/exploitability assertion. Review the source advisories before proposing changes.") }}</p>
            <ul class="record-list">@for (row of advisory.rows; track $index) {
              <li>{{ row.ecosystem }} · {{ row.name }} · {{ job.operation === 'root_npm_lockfile_advisories' ? t("lockfile-reported version") : t("declared version") }} {{ row.version }}{{ t(". Returned IDs on this provider page:") }} {{ row.returned_count }}. {{ row.complete ? t("All returned IDs retained; no further provider page reported.") : t("Incomplete IDs; pagination or retention limit applies.") }}
                <ul>@for (item of row.advisories; track item.id) { <li>{{ item.id }} {{ t("· provider record modified") }} {{ item.modified }}</li> }
                  @empty { <li>{{ row.complete ? t("No advisory match returned for this queried pin at collection time.") : t("No retained IDs; coverage is incomplete.") }}</li> }</ul>
              </li>
            } @empty { <li>{{ t("No packages were queried.") }}</li> }</ul>
            @if (advisory.source_sha256) { <p>{{ t("Private OSV response fingerprint") }} {{ advisory.source_sha256 }}{{ t(". No automatic follow-up page or advisory request is made.") }}</p> }
          }
          }
        } @else { <p>{{ t("No deliverable result is available.") }} {{ job.error_category }}</p> }
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before, grantBefore)">{{ t("Refresh current access and history") }}</button>
    </section>`,
  styles: `section { overflow-wrap:anywhere } form { display:grid; gap:.6rem; max-width:48rem } li { margin-block:1rem } button { margin: var(--space-2) var(--space-2) var(--space-2) 0; } `,
})
export class ProjectRepositoryAnalysis implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  readonly errorValue = signal<string | number | undefined>(undefined);
  textLanguage(text: string) { return Object.hasOwn(repositoryAnalysisTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string, value?: string | number) {
    const copy = this.uiLanguage() === 'tr' ? reviewedText(repositoryAnalysisTurkish, text) : text;
    return value === undefined ? copy : copy.replace('{value}', String(value));
  }
  @ViewChild('selectionForm') form?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null; grantBefore: number | null = null;
  private generation = 0;
  readonly page = signal<Page | null>(null); readonly selected = signal<Job | null>(null);
  readonly operation = signal('root_dependency_inventory');
  readonly models = signal<Model[]>([]); readonly accounts = signal<Account[]>([]); readonly selectedModel = signal<number | null>(null);
  readonly loading = signal(false); readonly busy = signal(false); readonly error = signal(''); readonly message = signal('');
  /** C22.1d: the `analyze_repository` input the launch would queue, or `null` while the form would refuse it. */
  readonly analysisEstimateInput = signal<Record<string, unknown> | null>(null);
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Repository observations and check evidence')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.clear(); this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId')); void this.load();
    });
    this.destroy.onDestroy(() => this.clear());
  }
  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }
  private clear() {
    ++this.generation; this.form?.nativeElement.reset(); this.page.set(null); this.selected.set(null);
    this.loading.set(false); this.busy.set(false); this.error.set(''); this.errorValue.set(undefined); this.message.set(''); this.operation.set('root_dependency_inventory');
    this.models.set([]); this.accounts.set([]); this.selectedModel.set(null); this.analysisEstimateInput.set(null);
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  private denied(status: number) {
    if (![401, 403, 404].includes(status)) return false;
    this.clear(); this.error.set('Private repository data cleared. Refresh current project and source authority.');
    return true;
  }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh access to continue.'); }
  }
  pending() { return [...this.api.repositoryPendingRequests].filter(([scope]) => scope.startsWith(`${this.organizationId}:${this.projectId}:`)).map(([, key]) => key); }
  chooseOperation(event: Event) {
    this.operation.set((event.target as HTMLSelectElement).value);
    for (const name of ['acknowledge', 'disclose', 'share_source', 'retain_generated', 'unrun']) {
      const input = this.form?.nativeElement.elements.namedItem(name);
      if (input instanceof HTMLInputElement) input.checked = false;
    }
  }
  availableAccounts() {
    const provider = this.models().find((model) => model.id === this.selectedModel())?.provider_id;
    return this.accounts().filter((account) => account.provider_id === provider);
  }
  modelAdvice(use: ModelUse) { return modelRecommendation(use, this.uiLanguage()); }
  chooseModel(event: Event) {
    this.selectedModel.set(Number((event.target as HTMLSelectElement).value) || null);
    const input = this.form?.nativeElement.elements.namedItem('share_source');
    if (input instanceof HTMLInputElement) input.checked = false;
  }
  private async loadModels(generation: number) {
    try {
      const response = await this.api.projectAITextCatalog(this.organizationId, this.projectId);
      if (!this.current(generation)) return;
      if (this.denied(response.status)) return;
      const models = response.body['models'] as Model[], accounts = response.body['accounts'] as Account[];
      if (response.status !== 200 || !Array.isArray(models) || models.length > 100 || !Array.isArray(accounts) || accounts.length > 200
        || !models.every((model) => model && id(model.id) && id(model.provider_id) && text(model.name) && text(model.access_tier)
          && typeof model.price_known === 'boolean' && (model.max_output_tokens === null || id(model.max_output_tokens)))
        || !accounts.every((account) => account && id(account.id) && id(account.provider_id) && text(account.label) && ['platform', 'organization'].includes(account.source))) throw new Error();
      this.models.set(models.filter((model) => model.access_tier === 'standard' && model.price_known)); this.accounts.set(accounts);
    } catch { if (this.current(generation)) this.error.set('Patch-generation model choices unavailable. Refresh current access.'); }
  }
  private validLockfile(value: Lockfile | undefined, count: number) {
    return !!value && ['missing', 'parsed', 'partial'].includes(value.status)
      && [value.package_entries, value.supported_entries, value.retained_unique_packages, value.excluded_entries, value.omitted_unique_packages]
        .every((number) => Number.isSafeInteger(number) && number >= 0 && number <= 5000)
      && value.retained_unique_packages === count && count <= 50
      && value.supported_entries + value.excluded_entries === value.package_entries
      && value.retained_unique_packages + value.omitted_unique_packages <= value.supported_entries
      && (value.status === 'missing' ? value.version === null && value.package_entries === 0 : value.version === 2 || value.version === 3);
  }
  private validAdvisories(value: AdvisoryResult | null, count: number, lockfile = false) {
    const nonnegative = (number: unknown): number is number => typeof number === 'number' && Number.isSafeInteger(number) && number >= 0;
    return !!value && value.method === (lockfile ? 'osv-root-npm-lock-v1' : 'osv-declared-root-pins-v1') && value.provider === 'osv' && text(value.queried_at)
      && ['no_exact_pins', 'partial', 'complete_for_queried_pins'].includes(value.state)
      && nonnegative(value.queried_packages) && value.queried_packages <= 50
      && nonnegative(value.excluded_declarations) && value.excluded_declarations <= count
      && nonnegative(value.skipped_unique_pins) && value.skipped_unique_pins <= count
      && (value.queried_packages === 0 ? value.state === 'no_exact_pins' && value.source_sha256 === null
        : text(value.source_sha256) && /^[0-9a-f]{64}$/.test(value.source_sha256))
      && Array.isArray(value.rows) && value.rows.length === value.queried_packages
      && value.rows.every((row) => row && ['npm', 'PyPI'].includes(row.ecosystem) && text(row.name) && text(row.version)
        && Array.isArray(row.dependency_indices) && row.dependency_indices.length > 0 && row.dependency_indices.length <= count
        && row.dependency_indices.every((index) => nonnegative(index) && index < count)
        && nonnegative(row.returned_count) && typeof row.complete === 'boolean'
        && Array.isArray(row.advisories) && row.advisories.length <= 10 && row.advisories.length <= row.returned_count
        && row.advisories.every((item) => item && text(item.id) && /^[A-Z][A-Za-z0-9._:-]{1,99}$/.test(item.id) && text(item.modified)))
      && value.rows.reduce((sum, row) => sum + row.advisories.length, 0) <= 100;
  }
  private validCode(value: CodeAnalysis | null, path: string | null) {
    if (!value || !sourcePath(path) || !value.coverage) return false;
    const coverage = value.coverage;
    return value.method === CODE_METHOD && Array.isArray(value.rules) && value.rules.length === CODE_RULES.length
      && value.rules.every((rule, index) => rule === CODE_RULES[index])
      && Array.isArray(value.manifests) && value.manifests.length <= 1
      && value.manifests.every((file) => file && file.name === path && /^[0-9a-f]{64}$/.test(file.sha256))
      && ['parsed', 'source_missing', 'syntax_unavailable'].includes(coverage.parse_state)
      && [coverage.line_count, coverage.node_count, coverage.observed_patterns, coverage.retained_observations, coverage.omitted_observations]
        .every((number) => Number.isSafeInteger(number) && number >= 0)
      && coverage.line_count <= 131073 && coverage.node_count <= 50000 && coverage.observed_patterns <= coverage.node_count
      && Array.isArray(value.observations) && value.observations.length <= 100
      && coverage.retained_observations === value.observations.length && coverage.retained_observations === Math.min(100, coverage.observed_patterns)
      && coverage.retained_observations + coverage.omitted_observations === coverage.observed_patterns
      && (coverage.parse_state === 'parsed' ? coverage.node_count > 0 : coverage.node_count === 0 && coverage.observed_patterns === 0)
      && (coverage.parse_state === 'source_missing' ? value.manifests.length === 0 && coverage.line_count === 0 : value.manifests.length === 1)
      && value.observations.every((row) => row && CODE_RULES.includes(row.rule) && Number.isSafeInteger(row.line)
        && row.line > 0 && row.line <= coverage.line_count && Number.isSafeInteger(row.column) && row.column > 0 && row.column <= 131073);
  }
  private validJob(job: Job) {
    const evidence = job?.evidence;
    const lockfile = job?.operation === LOCK_OPERATION;
    const code = SOURCE_OPERATIONS.includes(job?.operation);
    const generation = job?.operation === PATCH_OPERATION;
    const checking = job?.operation === CHECK_OPERATION, selection = job?.check_selection;
    const publishing = job?.operation === PUBLICATION_OPERATION;
    if (checking && (!selection || !id(selection.analysis_job_id) || !id(selection.draft_id) || !id(selection.review_id)
      || !Array.isArray(selection.support_paths) || selection.support_paths.length > 6)) return false;
    const paths = checking && selection ? [job.source_path, selection.check_path, ...selection.support_paths] : [];
    if (checking && (!paths.every(sourcePath) || new Set(paths).size !== paths.length)) return false;
    const repositoryMaximum = publishing ? 35 + (job.source_path?.split('/').length ?? 0)
      : checking ? 9 + paths.reduce((sum, path) => sum + (path?.split('/').length ?? 0) + 1, 0)
      : code ? 10 + (job.source_path?.split('/').length ?? 0) : lockfile ? 11 : 13;
    const maximum = repositoryMaximum + (generation || ADVISORY_OPERATIONS.includes(job?.operation) ? 1 : 0);
    return job && id(job.id) && job.project_id === this.projectId && id(job.grant_id)
      && ['root_dependency_inventory', ...SOURCE_OPERATIONS, ...ADVISORY_OPERATIONS, CHECK_OPERATION, PUBLICATION_OPERATION].includes(job.operation)
      && (code || checking || publishing ? sourcePath(job.source_path) : job.source_path === null)
      && (checking ? selection !== null : selection === null)
      && (publishing ? this.validPublication(job) : job.publication === null && job.publication_selection === null)
      && (job.check_observation === null || checking && job.cleanup === 'confirmed' && job.source_current
        && this.validObservation(job.check_observation))
      && ['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(job.status) && text(job.request_key)
      && job.source?.provider === 'github' && text(job.source.repository) && id(job.source.repository_id) && sha(job.source.commit_sha)
      && typeof job.source_current === 'boolean' && text(job.created_at) && text(job.error_category) && typeof job.cancel_requested === 'boolean'
      && job.maximum_requests === maximum
      && Number.isSafeInteger(job.attempted_requests) && job.attempted_requests >= 0 && job.attempted_requests <= job.maximum_requests
      && Number.isSafeInteger(job.attempted_repository_requests) && job.attempted_repository_requests >= 0 && job.attempted_repository_requests <= repositoryMaximum
      && Number.isSafeInteger(job.attempted_advisory_requests) && job.attempted_advisory_requests >= 0
      && job.attempted_advisory_requests <= (ADVISORY_OPERATIONS.includes(job.operation) ? 1 : 0)
      && Number.isSafeInteger(job.attempted_generation_requests) && job.attempted_generation_requests >= 0 && job.attempted_generation_requests <= (generation ? 1 : 0)
      && job.attempted_requests === job.attempted_repository_requests + job.attempted_advisory_requests + job.attempted_generation_requests
      && (publishing ? job.cleanup === 'not_required' : ['not_started', 'pending', 'confirmed'].includes(job.cleanup))
      && (evidence === null || job.source_current && job.status === 'succeeded' && (publishing || job.cleanup === 'confirmed')
        && evidence.method === METHOD && sha(evidence.tree_sha) && text(evidence.collected_at) && evidence.cleanup_confirmed === true
        && (generation ? !!evidence.generation && evidence.generation.method === 'repository-single-turn-patch-v1' && id(evidence.generation.draft_id)
          && id(evidence.generation.finding_id) && id(evidence.generation.provider_id) && text(evidence.generation.model_identifier)
          && evidence.generation.checks === 'unrun' && evidence.generation.context_matched === true && /^[0-9a-f]{64}$/.test(evidence.generation.result_sha256)
          : evidence.generation === null)
        && (publishing ? evidence.analysis === null && evidence.advisories === null && evidence.code_analysis === null && evidence.checks === null && this.validPublished(evidence.publication, job)
        : evidence.publication === null && (checking ? evidence.analysis === null && evidence.advisories === null && evidence.code_analysis === null && this.validChecks(evidence.checks, job)
        : evidence.checks === null && (code ? evidence.analysis === null && evidence.advisories === null && this.validCode(evidence.code_analysis, job.source_path)
        : evidence.code_analysis === null && evidence.analysis?.method === (lockfile ? LOCK_METHOD : METHOD) && Number.isSafeInteger(evidence.analysis.excluded_or_unsupported)
        && evidence.analysis.excluded_or_unsupported >= 0 && evidence.analysis.excluded_or_unsupported <= (lockfile ? 5000 : 3000)
        && Array.isArray(evidence.analysis.manifests) && evidence.analysis.manifests.length <= (lockfile ? 1 : 3)
        && evidence.analysis.manifests.every((row) => row && (lockfile ? row.name === 'package-lock.json' : FILES.includes(row.name)) && /^[0-9a-f]{64}$/.test(row.sha256))
        && Array.isArray(evidence.analysis.dependencies) && evidence.analysis.dependencies.length <= (lockfile ? 50 : 100)
        && evidence.analysis.dependencies.every((row) => row && (lockfile ? row.manifest === 'package-lock.json' && row.ecosystem === 'npm' && row.group === 'lockfile.packages'
          : FILES.includes(row.manifest) && ['npm', 'pypi'].includes(row.ecosystem))
          && [row.group, row.name, row.constraint].every(text))
        && (!lockfile || this.validLockfile(evidence.analysis.lockfile, evidence.analysis.dependencies.length))
        && (ADVISORY_OPERATIONS.includes(job.operation) ? this.validAdvisories(evidence.advisories, evidence.analysis.dependencies.length, lockfile) : evidence.advisories === null)))));
  }
  private validPublication(job: Job) {
    const value = job.publication, selection = job.publication_selection;
    if (!value || !selection) return false;
    return value.method === 'repository-reviewed-draft-pr-v1' && value.writes_not_replayed === true
      && ['complete', 'partial_or_unknown', 'not_started'].includes(value.state)
      && [value.attempted_writes, value.uncertain_writes].every((number) => Number.isSafeInteger(number) && number >= 0 && number <= 4)
      && value.uncertain_writes <= value.attempted_writes
      && [selection.analysis_job_id, selection.draft_id, selection.review_id, selection.check_job_id, selection.write_grant_id].every(id)
      && text(selection.base_branch) && selection.base_branch.length <= 80
      && Array.isArray(value.receipts) && value.receipts.length === (job.source_current ? value.attempted_writes : 0)
      && new Set(value.receipts.map((row) => row.operation)).size === value.receipts.length
      && value.receipts.every((row) => row && ['tree', 'commit', 'branch', 'draft_pr'].includes(row.operation)
        && ['running', 'succeeded', 'failed'].includes(row.status)
        && (row.receipt === null ? row.status !== 'succeeded' : typeof row.receipt === 'object'
          && (row.operation === 'draft_pr' ? id(row.receipt.number) && row.receipt.draft === true && sha(row.receipt.head_sha)
            && row.receipt.url === `https://github.com/${job.source.repository}/pull/${row.receipt.number}`
            : sha(row.receipt.sha) && (row.operation !== 'branch' || text(row.receipt.ref) && new RegExp(`^seoops/review-${job.id}-[0-9a-f]{12}$`).test(row.receipt.ref)))));
  }
  private validPublished(value: Published | null, job: Job) {
    return !!value && value.method === 'repository-reviewed-draft-pr-v1' && sha(value.commit_sha)
      && text(value.branch) && new RegExp(`^seoops/review-${job.id}-[0-9a-f]{12}$`).test(value.branch)
      && value.base_branch === job.publication_selection?.base_branch && value.merge === 'not_authorized' && value.deployment === 'not_authorized'
      && !!value.pull_request && id(value.pull_request.number) && value.pull_request.draft === true && value.pull_request.base_unchanged === true
      && value.pull_request.url === `https://github.com/${job.source.repository}/pull/${value.pull_request.number}`;
  }
  private validChecks(value: CheckEvidence | null, job: Job) {
    const selection = job.check_selection;
    if (!value || !selection || !value.patch_source) return false;
    const paths = [job.source_path, selection.check_path, ...selection.support_paths];
    const fingerprint = (item: { name: string; sha256: string }, index: number) => !!item && item.name === paths[index] && /^[0-9a-f]{64}$/.test(item.sha256);
    return value.method === 'repository-python-check-script-v1' && value.entry_path === selection.check_path
      && value.patch_source.analysis_job_id === selection.analysis_job_id && value.patch_source.draft_id === selection.draft_id
      && value.patch_source.review_id === selection.review_id && value.patch_source.commit_sha === job.source.commit_sha
      && /^[0-9a-f]{64}$/.test(value.patch_source.source_sha256) && /^[0-9a-f]{64}$/.test(value.patch_source.diff_sha256)
      && Array.isArray(value.command) && JSON.stringify(value.command) === JSON.stringify(['python', '-I', '-B', '-c',
        "import runpy,sys; sys.path.insert(0, '/tmp/repository'); runpy.run_path(sys.argv[1], run_name='__main__')", '/tmp/repository/' + selection.check_path])
      && ['command_exit_zero', 'command_exit_nonzero', 'memory_limit', 'deadline'].includes(value.outcome)
      && (value.exit_code === null ? value.outcome === 'deadline' : Number.isSafeInteger(value.exit_code) && value.exit_code >= 0 && value.exit_code <= 255)
      && (value.outcome !== 'command_exit_zero' || value.exit_code === 0)
      && (value.outcome !== 'command_exit_nonzero' || value.exit_code !== null && value.exit_code !== 0)
      && value.baseline === 'unrun' && value.raw_output === 'not_retained'
      && Number.isSafeInteger(value.output_bytes) && value.output_bytes >= 0 && value.output_bytes <= 65536
      && (value.output_state === 'bounded_snapshot' ? typeof value.output_sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.output_sha256)
        : value.output_state === 'unavailable_or_limit' && value.output_sha256 === null && value.output_bytes === 0)
      && Array.isArray(value.original_files) && value.original_files.length === paths.length && value.original_files.every(fingerprint)
      && Array.isArray(value.candidate_files) && value.candidate_files.length === paths.length && value.candidate_files.every(fingerprint)
      && value.original_files[0].sha256 === value.patch_source.source_sha256
      && value.candidate_files[0].sha256 !== value.original_files[0].sha256
      && value.candidate_files.slice(1).every((file, index) => file.sha256 === value.original_files[index + 1].sha256);
  }
  private validObservation(value: CheckObservation) {
    return !!value && ['command_exit_zero', 'command_exit_nonzero', 'memory_limit', 'deadline'].includes(value.outcome)
      && typeof value.final_source_proof === 'boolean' && typeof value.observed_at === 'string'
      && (value.exit_code === null ? value.outcome === 'deadline' : Number.isSafeInteger(value.exit_code) && value.exit_code >= 0 && value.exit_code <= 255)
      && (value.outcome !== 'command_exit_zero' || value.exit_code === 0)
      && (value.outcome !== 'command_exit_nonzero' || value.exit_code !== null && value.exit_code !== 0);
  }
  async load(before: number | null = null, grantBefore: number | null = null, requestKey?: string) {
    this.clear(); this.before = before; this.grantBefore = grantBefore;
    if (document.hidden || this.destroy.destroyed || !id(this.organizationId) || !id(this.projectId)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const query: Record<string, string> = {};
      if (before !== null) query['before'] = String(before);
      if (grantBefore !== null) query['grant_before'] = String(grantBefore);
      if (requestKey) query['request_key'] = requestKey;
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, 0, undefined, query);
      if (!this.current(generation)) return;
      if (this.denied(response.status)) return;
      const data = response.body as unknown as Page;
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== METHOD
        || ![data.available, data.advisories_available, data.patch_available, data.can_manage, data.can_collect].every((value) => typeof value === 'boolean')
        || !Array.isArray(data.jobs) || data.jobs.length > 20 || !data.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || !Array.isArray(data.grants) || data.grants.length > 20 || !data.grants.every((grant) => grant && id(grant.id)
          && Number.isSafeInteger(grant.revision) && grant.revision >= 0 && text(grant.repository) && id(grant.repository_id)
          && sha(grant.commit_sha) && text(grant.expires_at) && typeof grant.source_current === 'boolean')
        || ![data.next_before, data.next_grant_before].every((value) => value === null || id(value))) throw new Error();
      this.page.set(data);
      if (data.patch_available && data.can_manage && data.can_collect) await this.loadModels(generation);
      if (!this.current(generation)) return;
      if (requestKey) {
        const found = data.jobs.some((job) => job.request_key === requestKey);
        this.message.set(found ? 'Request found. Inspect its result or refresh for completion.' : 'No committed request found. Resubmit the unchanged consent to keep the same request key.');
        if (found) for (const [scope, key] of this.api.repositoryPendingRequests) {
          if (scope.startsWith(`${this.organizationId}:${this.projectId}:`) && key === requestKey) this.api.repositoryPendingRequests.delete(scope);
        }
      }
    } catch { if (this.current(generation)) this.error.set('Private analysis history unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }
  async find(key: string) { if (!this.busy()) await this.load(null, null, key); }
  /** C22.1d: the `analyze_repository` input the launch queues (the view drops `command` and `request_key`), `'path'` for a
   *  rejected Python path, or `null` while the launch would refuse it silently. Acknowledgements are sent only when ticked. */
  analysisRequest(element: HTMLFormElement): { input: Record<string, unknown>; grant: Grant; operation: string; path: string | null;
    extra: Record<string, unknown> } | 'path' | null {
    const data = this.page();
    if (!data?.available || !data.can_manage || !data.can_collect) return null;
    const form = new FormData(element);
    const grant = data.grants.find((row) => row.id === Number(form.get('grant')));
    if (!grant?.source_current || form.get('acknowledge') !== 'on') return null;
    const operation = String(form.get('operation'));
    if (!['root_dependency_inventory', ...SOURCE_OPERATIONS, ...ADVISORY_OPERATIONS].includes(operation)
      || ADVISORY_OPERATIONS.includes(operation) && (!data.advisories_available || form.get('disclose') !== 'on')) return null;
    const patch = operation === PATCH_OPERATION;
    const path = SOURCE_OPERATIONS.includes(operation) ? String(form.get('source_path') ?? '') : null;
    if (path !== null && !sourcePath(path)) return 'path';
    const extra: Record<string, unknown> = {};
    if (patch) {
      const model = this.models().find((row) => row.id === Number(form.get('model_id')));
      const account = this.availableAccounts().find((row) => row.id === Number(form.get('account_id')));
      if (!data.patch_available || !model || !account || ['share_source', 'retain_generated', 'unrun'].some((name) => form.get(name) !== 'on')) return null;
      Object.assign(extra, { finding_id: Number(form.get('finding_id')), instruction: String(form.get('instruction') ?? ''),
        model_id: model.id, account_id: account.id, max_output_tokens: Number(form.get('max_output_tokens')), max_cost_usd: String(form.get('max_cost_usd') ?? ''),
        acknowledge_source_disclosure: true, acknowledge_retained_diff: true, acknowledge_unrun_checks: true });
    }
    const input: Record<string, unknown> = { grant_id: grant.id, grant_revision: grant.revision, operation, acknowledge_read_only_analysis: true, ...extra };
    if (ADVISORY_OPERATIONS.includes(operation)) input['acknowledge_package_disclosure'] = true;
    if (path !== null) input['source_path'] = path;
    return { input, grant, operation, path, extra };
  }
  /** Runs on every change without bubbles (`checkValidity()`), after the next render so the operation's own fields and the
   *  boxes `chooseOperation`/`chooseModel` untick are already in the form. */
  draftAnalysis(event: Event) {
    const form = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (!this.current(generation)) return;
      const request = form.isConnected && form.checkValidity() ? this.analysisRequest(form) : null;
      this.analysisEstimateInput.set(request && request !== 'path' ? request.input : null);
    });
  }
  async submit(event: Event) {
    event.preventDefault();
    if (this.busy() || document.hidden) return;
    const request = this.analysisRequest(event.target as HTMLFormElement);
    if (request === 'path') { this.error.set('Select a relative .py path with at most six ASCII path segments and240 characters.'); return; }
    if (request === null) return;
    const { input, grant, operation, path, extra } = request, patch = operation === PATCH_OPERATION;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set(''); this.errorValue.set(undefined);
    let key = '';
    try {
      let suffix = '';
      if (path !== null) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(patch ? JSON.stringify([path, extra]) : path));
        if (!this.current(generation)) return;
        suffix = ':' + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      }
      const scope = `${this.organizationId}:${this.projectId}:${grant.id}:${grant.revision}:${operation}${suffix}`;
      key = this.api.repositoryPendingRequests.get(scope) ?? crypto.randomUUID();
      this.api.repositoryPendingRequests.set(scope, key);
      const body: Record<string, unknown> = { command: 'analyze', ...input, request_key: key };
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, 0, body);
      if (!this.current(generation)) return;
      if (this.denied(response.status)) return;
      const job = response.body['job'] as Job;
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD
        || !this.validJob(job) || job.request_key !== key || job.grant_id !== grant.id || job.operation !== operation || job.source_path !== path) throw new Error();
      this.api.repositoryPendingRequests.delete(scope);
      await this.load();
      if (this.current(generation + 1)) this.message.set('Analysis request recorded. Refresh history for completion; no collection is retried automatically.');
    } catch { if (this.current(generation)) {
      this.errorValue.set(key); this.error.set('Analysis request unconfirmed. Look up request {value} or resubmit the unchanged consent to reuse its key.');
    } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async inspect(jobId: number) {
    if (this.busy() || !this.page() || document.hidden) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set(''); this.errorValue.set(undefined);
    try {
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, jobId);
      if (!this.current(generation)) return;
      if (this.denied(response.status)) return;
      const job = response.body['job'] as Job;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD
        || !this.validJob(job) || job.id !== jobId) throw new Error();
      this.selected.set(job);
    } catch { if (this.current(generation)) this.error.set('Result unavailable. Refresh current repository consent and project access.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async cancel(jobId: number) {
    if (this.busy() || !this.page()?.can_manage || document.hidden) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set(''); this.errorValue.set(undefined);
    try {
      const response = await this.api.repositoryAnalysis(this.organizationId, this.projectId, jobId, { command: 'cancel' });
      if (!this.current(generation)) return;
      if (this.denied(response.status)) return;
      const job = response.body['job'] as Job;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['method'] !== METHOD
        || !this.validJob(job) || job.id !== jobId) throw new Error();
      await this.load(this.before, this.grantBefore);
      if (this.current(generation + 1)) this.message.set('Cancellation recorded. In-flight collection and cleanup may still be finishing.');
    } catch { if (this.current(generation)) this.error.set('Cancellation unconfirmed. Refresh history before another decision.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const repositoryAnalysisTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "unavailable": "kullanılamıyor",
  "Collection choice": "Toplama seçimi",
  "; collected": "; alınma zamanı",
  "Refresh current access and history": "Güncel erişimi ve geçmişi yenile",
  "Private data cleared while hidden. Refresh access to continue.": "Ekran gizlenirken özel veriler temizlendi. Devam etmek için erişimi yenileyin.",
  "Commit": "Commit",
  "Repository observations and check evidence": "Depo gözlemleri ve kontrol kanıtı",
  "Manage repository consent": "Depo erişim onayını yönet",
  "Choose declared dependencies from root package.json/pyproject.toml/requirements.txt, or recorded versions from root npm package-lock.json v2/v3, or select one Python source file at an authorized GitHub commit. A disposable offline environment parses the selected source. Optional OSV lookup checks supported exact versions. Installed files, lockfile/manifest consistency, reachability and whole-repository security remain unassessed. Observation and generation choices do not execute repository scripts or installers. Separately authorized repository check-script execution starts from an approved draft's review screen.": "Kökteki package.json/pyproject.toml/requirements.txt dosyalarından bildirilen bağımlılıkları, kökteki npm package-lock.json v2/v3 dosyasındaki kayıtlı sürümleri veya yetkili bir GitHub commit'inde tek bir Python kaynak dosyasını seçin. Tek kullanımlık çevrimdışı ortam seçili kaynağı ayrıştırır. İsteğe bağlı OSV sorgusu desteklenen kesin sürümleri kontrol eder. Kurulu dosyalar, kilit dosyası/bildirim tutarlılığı, erişilebilirlik ve deponun genel güvenliği değerlendirilmez. Gözlem ve üretim seçenekleri depo betiklerini veya yükleyicilerini çalıştırmaz. Ayrıca yetkilendirilen depo kontrol betiği çalıştırma işlemi, onaylanmış taslağın inceleme ekranından başlatılır.",
  "Inventory reserves13 internal usage units for at most13 GitHub reads. Declared-pin advisory lookup reserves14 units; the single-lockfile mode reserves12 (11GitHub+1OSV). Selected Python analysis reserves10 plus the number of path segments, at most16 GitHub reads, with no OSV/model request. Optional patch generation reserves one additional model-request unit, at most17 total, with a separate model-cost estimate. Actual attempted requests consume units even if analysis fails or is cancelled. Raw manifests are temporary; only filtered structured results and source fingerprints are retained.": "Envanter, en fazla 13 GitHub okuması için 13 dahili kullanım birimi ayırır. Bildirilen sabit sürümlerin güvenlik duyurusu sorgusu 14 birim; tek kilit dosyası modu 12 birim (11 GitHub + 1 OSV) ayırır. Seçili Python analizi, yol bölümü sayısına ek olarak 10 birim ve en fazla 16 GitHub okuması ayırır; OSV/model isteği göndermez. İsteğe bağlı yama üretimi, ayrı model maliyet tahminiyle bir ek model isteği birimi ayırır; toplam en fazla 17'dir. Analiz başarısız olsa veya iptal edilse de denenmiş istekler birim tüketir. Ham bildirim dosyaları geçicidir; yalnızca filtrelenmiş yapılandırılmış sonuçlar ve kaynak parmak izleri saklanır.",
  "Loading private project access and analysis history.": "Özel proje erişimi ve analiz geçmişi yükleniyor.",
  "Collection is disabled until the operator configures the reviewed isolated controller.": "Operatör incelenmiş yalıtılmış denetleyiciyi yapılandırana kadar veri alımı devre dışıdır.",
  "Root dependency inventory only": "Yalnızca kök bağımlılık envanteri",
  "Inventory and OSV advisory lookup for exact declared pins": "Bildirilen kesin sabit sürümler için envanter ve OSV güvenlik duyurusu sorgusu",
  "Root npm lockfile and OSV advisory lookup": "Kök npm kilit dosyası ve OSV güvenlik duyurusu sorgusu",
  "One Python file: limited static call observations": "Tek Python dosyası: sınırlı statik çağrı gözlemleri",
  "One Python file: generate an unapproved source-bound patch": "Tek Python dosyası: kaynağa bağlı, onaylanmamış yama üret",
  "Exact read-only repository consent": "Kesin salt okunur depo erişim onayı",
  "Choose a current consent": "Güncel bir erişim onayı seçin",
  "· consent": "· erişim onayı",
  "· expires": "· son geçerlilik",
  "Read only root package-lock.json, up to512KiB/5000 package entries. Retain up to50 unique supported public-registry package/version pairs, including recorded hoisted or nested dependencies. Exclude links, workspaces, ambiguous aliases and git/private/nonstandard tarball records. URLs and paths are parsed as text, never fetched or executed. Other lockfile formats remain unavailable.": "Yalnızca kökteki package-lock.json okunur; üst sınır 512 KiB/5000 paket kaydıdır. Kayıtlı üst düzeye taşınmış veya iç içe bağımlılıklar dahil, desteklenen genel kayıt deposundan en fazla 50 benzersiz paket/sürüm çifti saklanır. Bağlantılar, çalışma alanları, belirsiz takma adlar ve git/özel/standart dışı tar arşivi kayıtları dışlanır. URL'ler ve yollar metin olarak ayrıştırılır; hiçbir zaman alınmaz veya çalıştırılmaz. Diğer kilit dosyası biçimleri kullanılamaz.",
  "Exact relative Python file path": "Kesin göreli Python dosya yolu",
  "Select one UTF8 .py file at most six path segments. Static observations accept up to128KiB; patch generation accepts16KiB with LF endings and a final newline (or an empty file). Observe literal eval/exec calls, subprocess shell=True and pickle.load/loads call syntax. Aliases, shadowed names, data/control flow and exploitability are not resolved. The static-observation result retains only fixed rule IDs, locations and source fingerprint. Patch generation retains its proposed diff separately after explicit consent. The file is never imported/executed. The separate patch-generation choice sends the selected source to your chosen model provider with explicit consent. Symlinks/submodules are not followed.": "En fazla altı yol bölümünden oluşan tek bir UTF8 .py dosyası seçin. Statik gözlemler en fazla 128 KiB kabul eder; yama üretimi LF satır sonları ve son satır sonu karakteri bulunan en fazla 16 KiB veya boş dosya kabul eder. Doğrudan eval/exec çağrıları, subprocess shell=True ve pickle.load/loads çağrı sözdizimi gözlemlenir. Takma adlar, gölgelenmiş adlar, veri/kontrol akışı ve istismar edilebilirlik çözümlenmez. Statik gözlem sonucu yalnızca sabit kural kimliklerini, konumları ve kaynak parmak izini saklar. Yama üretimi açık onaydan sonra önerilen diff'i ayrıca saklar. Dosya hiçbir zaman içe aktarılmaz veya çalıştırılmaz. Ayrı yama üretimi seçeneği, seçili kaynağı açık onayınızla seçtiğiniz model sağlayıcısına gönderir. Sembolik bağlantılar/alt modüller izlenmez.",
  "Current project technical finding ID": "Güncel proje teknik bulgu kimliği",
  "Choose current technical-diagnostic, performance or indexation finding evidence. The proposed repository fix remains unverified.": "Güncel teknik tanı, performans veya indeksleme bulgusu kanıtını seçin. Önerilen depo düzeltmesi doğrulanmamış kalır.",
  "Bounded patch instruction (up to1000 UTF8 bytes)": "Sınırlı yama talimatı (en fazla 1000 UTF8 bayt)",
  "Configured priced standard model": "Yapılandırılmış, fiyatı belirli standart model",
  "Choose a model": "Bir model seçin",
  "Matching stored-key provider account": "Eşleşen, anahtarı kayıtlı sağlayıcı hesabı",
  "Choose an account": "Bir hesap seçin",
  "The server requires structured-output capability, verified pricing and an encrypted stored key. No free-tier route, fallback, web search or automatic retry is used.": "Sunucu yapılandırılmış çıktı desteği, doğrulanmış fiyatlandırma ve şifreli kayıtlı anahtar gerektirir. Ücretsiz katman yolu, alternatif model, web araması veya otomatik yeniden deneme kullanılmaz.",
  "Maximum output tokens (256–4096)": "En fazla çıktı token sayısı (256–4096)",
  "Maximum estimated USD cost (greater than zero, up to100)": "En fazla tahmini USD maliyeti (sıfırdan büyük, en fazla 100)",
  "I authorize sending this selected file/path, finding text and instruction to the selected model provider. I have removed credentials and secrets.": "Seçili dosyanın/yolun, bulgu metninin ve talimatın seçili model sağlayıcısına gönderilmesine izin veriyorum. Kimlik bilgilerini ve sırları kaldırdım.",
  "I authorize retaining the proposed diff as private project data, including customer export. Human review is required.": "Önerilen diff'in müşteri dışa aktarımı dahil özel proje verisi olarak saklanmasına izin veriyorum. İnsan incelemesi gereklidir.",
  "Repository checks remain unrun. A source-matched diff does not establish a correct or safe fix.": "Depo kontrolleri çalıştırılmamıştır. Kaynakla eşleşen diff, düzeltmenin doğru veya güvenli olduğunu göstermez.",
  "I authorize read-only collection of this exact commit’s selected Python file and one isolated unapproved patch-generation attempt.": "Bu kesin commit'in seçili Python dosyasının salt okunur alınmasına ve yalıtılmış, onaylanmamış tek bir yama üretimi denemesine izin veriyorum.",
  "I am authorized to share the selected Python file and request only these bounded read-only syntax observations.": "Seçili Python dosyasını paylaşmaya yetkiliyim ve yalnızca bu sınırlı salt okunur sözdizimi gözlemlerini istiyorum.",
  "I authorize this exact commit’s root package-lock.json to be collected and parsed under these read-only limits.": "Bu kesin commit'in kök package-lock.json dosyasının bu salt okunur sınırlar altında alınmasına ve ayrıştırılmasına izin veriyorum.",
  "I authorize this exact commit’s three supported root manifests to be collected and parsed under these read-only limits.": "Bu kesin commit'in desteklenen üç kök bildirim dosyasının bu salt okunur sınırlar altında alınmasına ve ayrıştırılmasına izin veriyorum.",
  "Send up to50 unique supported exact package names, ecosystems and versions to Google's public OSV service. Package names may identify your organization and private technology choices. Only filtered package ecosystem/name/version fields are sent, with no separate repository identity/commit fields, raw file or platform access credential. Unsupported declarations/lock records and versions are excluded. Returned advisory identifiers can overlap; they are not unique CVE counts or proof of exploitability.": "Google'ın genel OSV hizmetine en fazla 50 benzersiz desteklenen kesin paket adı, ekosistemi ve sürümü gönderilir. Paket adları kuruluşunuzu ve özel teknoloji tercihlerinizi tanımlayabilir. Yalnızca filtrelenmiş paket ekosistemi/adı/sürümü alanları gönderilir; ayrı depo kimliği/commit alanları, ham dosya veya platform erişim bilgileri gönderilmez. Desteklenmeyen bildirimler/kilit kayıtları ve sürümler dışlanır. Dönen güvenlik duyurusu kimlikleri çakışabilir; benzersiz CVE sayısı veya istismar edilebilirlik kanıtı değildir.",
  "I am authorized to disclose these package names/versions to OSV and request this bounded advisory lookup.": "Bu paket adlarını/sürümlerini OSV'ye açıklamaya yetkiliyim ve bu sınırlı güvenlik duyurusu sorgusunu istiyorum.",
  "Collect selected analysis": "Seçili analizi al",
  "New collection requires current manager access and an active organization allowance. History remains available to project readers.": "Yeni veri alımı güncel yönetici erişimi ve etkin kuruluş kullanım hakkı gerektirir. Geçmiş, proje okuyucularına açık kalır.",
  "Consent and provider access are rechecked before collection and delivery. Source status shown here is from the last refresh. Expired or revoked consent withholds results; renew consent and explicitly collect again when needed.": "Veri alımı ve tesliminden önce erişim onayı ile sağlayıcı erişimi yeniden kontrol edilir. Buradaki kaynak durumu son yenilemeye aittir. Süresi dolmuş veya iptal edilmiş onaylarda sonuçlar gösterilmez; gerektiğinde onayı yenileyip alımı açıkça yeniden başlatın.",
  "Older active consents": "Daha eski etkin erişim onayları",
  "Analysis history": "Analiz geçmişi",
  "Analysis": "Analiz",
  "Explicit reviewed fresh branch and draft PR publication": "Açık onaylı, incelenmiş yeni dal ve taslak PR yayımlama",
  "Explicit isolated repository check-script execution; inspect the command outcome separately from job completion": "Açıkça yetkilendirilmiş, yalıtılmış depo kontrol betiği çalıştırma; komut sonucunu işin tamamlanmasından ayrı inceleyin",
  "Isolated single-turn unapproved Python patch generation": "Yalıtılmış tek turlu, onaylanmamış Python yaması üretimi",
  "Selected Python call-syntax observations": "Seçili Python çağrı sözdizimi gözlemleri",
  "Root inventory and OSV advisory lookup": "Kök envanteri ve OSV güvenlik duyurusu sorgusu",
  "Root inventory only": "Yalnızca kök envanteri",
  "Selected file:": "Seçili dosya:",
  ". Request key": ". İstek anahtarı",
  ". Attempted requests": ". Denenen istekler",
  "(GitHub": "(GitHub",
  ", OSV": ", OSV",
  ", model": ", model",
  "). Disposable environment cleanup:": "). Tek kullanımlık ortamın temizlenmesi:",
  "Observed command outcome:": "Gözlemlenen komut sonucu:",
  "· exit": "· çıkış",
  "Final source proof was recorded; inspect the separate check evidence.": "Son kaynak kanıtı kaydedildi; ayrı kontrol kanıtını inceleyin.",
  "Finalization/source proof is incomplete. This preserved observation is not completed check acceptance; execution was not replayed.": "Sonlandırma/kaynak kanıtı eksiktir. Saklanan bu gözlem tamamlanmış kontrol kabulü değildir; çalıştırma tekrarlanmadı.",
  "Publication": "Yayımlama",
  ". Attempted writes": ". Denenen yazma işlemleri",
  "; uncertain writes": "; sonucu belirsiz yazma işlemleri",
  ". Responses can be lost after remote effects. Writes are never replayed. An incomplete or cancelled job does not undo a branch/PR.": ". Uzaktaki etkilerden sonra yanıtlar kaybolabilir. Yazma işlemleri hiçbir zaman tekrarlanmaz. Eksik veya iptal edilmiş bir iş dalı/PR'yi geri almaz.",
  "· SHA": "· SHA",
  "· branch": "· dal",
  "Inspect recorded draft PR": "Kaydedilmiş taslak PR'yi incele",
  "on GitHub": "(GitHub'da)",
  "· outcome unconfirmed; do not repeat this operation": "· sonuç doğrulanmadı; bu işlemi tekrarlamayın",
  "Reconcile partial/unknown operations directly in the authorized repository. Remote cleanup needs its owner's separate action. No merge, ref overwrite or deployment operation is supplied; repository automation may still have run.": "Kısmi/sonucu bilinmeyen işlemleri doğrudan yetkili depoda çözümleyin. Uzaktaki temizlik, sahibinin ayrı işlem yapmasını gerektirir. Birleştirme, referans üzerine yazma veya dağıtım işlemi sunulmaz; depo otomasyonu yine de çalışmış olabilir.",
  "Cleanup is unconfirmed. This job and further collection remain blocked until the dedicated controller confirms removal.": "Temizlik doğrulanmadı. Ayrı denetleyici ortamın kaldırıldığını doğrulayana kadar bu iş ve sonraki veri alımı engelli kalır.",
  "Inspect analysis": "Analizi incele",
  "Original repository consent is no longer current; evidence is withheld.": "İlk depo erişim onayı artık güncel değil; kanıt gösterilmiyor.",
  "Cancel analysis": "Analizi iptal et",
  "Cancellation requested. In-flight reads can complete; environment cleanup is still required.": "İptal istendi. Devam eden okumalar tamamlanabilir; ortam temizliği yine gereklidir.",
  "No analysis on this page.": "Bu sayfada analiz yok.",
  "Older analyses": "Daha eski analizler",
  "Newest history and consents": "En yeni geçmiş ve erişim onayları",
  "Unconfirmed request": "Doğrulanmamış istek",
  "Look up this request without collecting again": "Yeniden veri almadan bu isteği ara",
  "; tree": "; ağaç",
  ". Cleanup confirmed.": ". Temizlik doğrulandı.",
  "Selected Python syntax observations": "Seçili Python sözdizimi gözlemleri",
  "Propose and review a source-bound patch": "Kaynağa bağlı yama öner ve incele",
  ". Rule set:": ". Kural kümesi:",
  "· SHA256": "· SHA256",
  "The file was missing or could not be parsed under this Python grammar. Assessment is unavailable.": "Dosya eksikti veya bu Python dilbilgisiyle ayrıştırılamadı. Değerlendirme kullanılamıyor.",
  "Parsed": "Ayrıştırılan",
  "lines /": "satır /",
  "syntax nodes. Observed patterns:": "sözdizimi düğümü. Gözlemlenen kalıplar:",
  "; retained": "; saklanan",
  "; omitted": "; dışarıda bırakılan",
  "Only the first100 locations are retained; results are partial.": "Yalnızca ilk 100 konum saklanır; sonuçlar kısmidir.",
  "· line": "· satır",
  ", UTF8 byte column": ", UTF8 bayt sütunu",
  "(one-based).": "(birden başlar).",
  "No listed call pattern was observed. This is not a passing security assessment.": "Listelenen çağrı kalıplarından hiçbiri gözlemlenmedi. Bu, başarılı bir güvenlik değerlendirmesi değildir.",
  "These are literal call-syntax observations requiring human source review. Names may be shadowed; aliases/indirect calls and data/control flow are unassessed. No vulnerability, severity, exploitability, fix or approval is established. No repository code was executed.": "Bunlar insan kaynak kodu incelemesi gerektiren doğrudan çağrı sözdizimi gözlemleridir. Adlar gölgelenmiş olabilir; takma adlar/dolaylı çağrılar ve veri/kontrol akışı değerlendirilmez. Güvenlik açığı, önem derecesi, istismar edilebilirlik, düzeltme veya onay ortaya konmaz. Hiçbir depo kodu çalıştırılmadı.",
  "Unapproved isolated-agent patch draft": "Onaylanmamış yalıtılmış ajan yama taslağı",
  "Model": "Model",
  "· finding": "· bulgu",
  "· draft": "· taslak",
  ". Original context matched in memory; proposed result SHA256": ". İlk bağlam bellekte eşleşti; önerilen sonuç SHA256",
  "Checks: unrun. This does not prove a correct or safe fix, execute repository code, approve the change or apply it.": "Kontroller: çalıştırılmadı. Bu işlem doğru veya güvenli bir düzeltmeyi kanıtlamaz, depo kodunu çalıştırmaz, değişikliği onaylamaz veya uygulamaz.",
  "Inspect and human-review the generated draft": "Üretilen taslağı incele ve insan değerlendirmesi yap",
  "Selected repository check-script evidence": "Seçili depo kontrol betiği kanıtı",
  "Draft": "Taslak",
  "· human decision": "· insan kararı",
  ". Outcome:": ". Sonuç:",
  ". Exit code:": ". Çıkış kodu:",
  "Diff SHA256": "Diff SHA256",
  ". Fixed command:": ". Sabit komut:",
  "Only the explicitly selected Python files were available, with no installed dependencies, credentials or network. Baseline:": "Yalnızca açıkça seçilen Python dosyaları mevcuttu; kurulu bağımlılık, kimlik bilgisi veya ağ yoktu. Başlangıç karşılaştırması:",
  ". Job completion means evidence was recorded; a zero exit is the untrusted script's own result and does not prove a fix or passing full suite.": ". İşin tamamlanması kanıtın kaydedildiği anlamına gelir; sıfır çıkış kodu güvenilmeyen betiğin kendi sonucudur ve düzeltmeyi veya tüm testlerin geçtiğini kanıtlamaz.",
  "Original and candidate file fingerprints": "İlk ve aday dosya parmak izleri",
  "Original": "İlk",
  "Candidate": "Aday",
  "Raw output is not retained. Bounded log snapshot:": "Ham çıktı saklanmaz. Sınırlı günlük anlık görüntüsü:",
  "· bytes": "· bayt",
  ". Log rotation or limits may leave output incomplete. Nonzero, timeout and resource limits remain failed or unavailable check outcomes.": ". Günlük döndürme veya sınırlar çıktıyı eksik bırakabilir. Sıfır dışı çıkış, zaman aşımı ve kaynak sınırları başarısız veya kullanılamayan kontrol sonuçları olarak kalır.",
  "Return to the original diff and human review": "İlk diff'e ve insan incelemesine dön",
  "Recorded reviewed branch and draft PR": "Kaydedilmiş, incelenmiş dal ve taslak PR",
  "Branch": "Dal",
  "· base": "· taban",
  "· proposed commit": "· önerilen commit",
  "Inspect draft PR": "Taslak PR'yi incele",
  ". This receipt describes the recorded outcome; current GitHub state may change. It is not a fix, merge or deployment approval.": ". Bu kayıt kaydedilmiş sonucu açıklar; GitHub'ın güncel durumu değişebilir. Düzeltme, birleştirme veya dağıtım onayı değildir.",
  "Excluded, unsupported or omitted source items:": "Dışlanan, desteklenmeyen veya atlanan kaynak öğeleri:",
  "No selected supported source file was present. This says nothing about other files.": "Seçili desteklenen kaynak dosyası yoktu. Bu, diğer dosyalar hakkında bilgi vermez.",
  "Root package-lock.json was not present at the selected commit; lockfile dependency assessment is unavailable.": "Seçili commit'te kök package-lock.json yoktu; kilit dosyası bağımlılık değerlendirmesi kullanılamıyor.",
  "Lockfile format": "Kilit dosyası biçimi",
  ". Non-root package entries:": ". Kök dışı paket kayıtları:",
  "; supported public-registry entries:": "; desteklenen genel kayıt deposu kayıtları:",
  "; retained unique name/version pairs:": "; saklanan benzersiz ad/sürüm çiftleri:",
  ". Excluded entries:": ". Dışlanan kayıtlar:",
  "; supported unique pairs beyond the50-pair limit:": "; 50 çift sınırının dışındaki desteklenen benzersiz çiftler:",
  "These versions are reported by the selected lockfile. This operation does not read package.json, verify consistency with it or inspect installed packages.": "Bu sürümler seçili kilit dosyası tarafından bildirilir. Bu işlem package.json dosyasını okumaz, onunla tutarlılığı doğrulamaz veya kurulu paketleri incelemez.",
  "Filtered declared constraints or lockfile-reported versions; presence is not an installed-version assertion": "Filtrelenmiş bildirilen kısıtlar veya kilit dosyasının bildirdiği sürümler; listede bulunmak kurulu sürüm iddiası değildir",
  "Source file": "Kaynak dosyası",
  "Ecosystem/group": "Ekosistem/grup",
  "Dependency": "Bağımlılık",
  "Constraint/reported version": "Kısıt/bildirilen sürüm",
  "No supported dependency records returned. Unsupported/private source records remain gaps.": "Desteklenen bağımlılık kaydı dönmedi. Desteklenmeyen/özel kaynak kayıtları kapsam dışında kalır.",
  "OSV advisory matches for supported versions": "Desteklenen sürümler için OSV güvenlik duyurusu eşleşmeleri",
  "Queried": "Sorgulanan",
  "unique package versions at": "benzersiz paket sürümü; zaman:",
  ". Retained source records without a supported exact query version:": ". Desteklenen kesin sorgu sürümü olmayan saklanmış kaynak kayıtları:",
  ". Exact unique pins beyond the50-package bound:": ". 50 paket sınırının dışındaki kesin benzersiz sabit sürümler:",
  "No supported exact versions were available; no OSV request was sent. Vulnerability status is unavailable.": "Desteklenen kesin sürüm yoktu; OSV isteği gönderilmedi. Güvenlik açığı durumu kullanılamıyor.",
  "Coverage is partial. Unsupported declarations, package limits or truncated/provider-paginated results leave gaps.": "Kapsam kısmidir. Desteklenmeyen bildirimler, paket sınırları veya kesilmiş/sağlayıcı tarafından sayfalanmış sonuçlar eksiklere yol açar.",
  "The returned batch is complete only for the queried supported pins. This is not a clean-repository or complete-security result.": "Dönen toplu yanıt yalnızca sorgulanan desteklenen sabit sürümler için tamdır. Bu, temiz depo veya eksiksiz güvenlik sonucu değildir.",
  "Advisory IDs are provider-reported matches, with no severity/fix/installed-version/exploitability assertion. Review the source advisories before proposing changes.": "Güvenlik duyurusu kimlikleri sağlayıcının bildirdiği eşleşmelerdir; önem derecesi/düzeltme/kurulu sürüm/istismar edilebilirlik iddiası içermez. Değişiklik önermeden önce kaynak duyuruları inceleyin.",
  "lockfile-reported version": "kilit dosyasının bildirdiği sürüm",
  "declared version": "bildirilen sürüm",
  ". Returned IDs on this provider page:": ". Bu sağlayıcı sayfasında dönen kimlikler:",
  "All returned IDs retained; no further provider page reported.": "Dönen tüm kimlikler saklandı; sağlayıcı başka sayfa bildirmedi.",
  "Incomplete IDs; pagination or retention limit applies.": "Kimlikler eksik; sayfalama veya saklama sınırı geçerli.",
  "No advisory match returned for this queried pin at collection time.": "Veri alımı sırasında bu sorgulanan sabit sürüm için güvenlik duyurusu eşleşmesi dönmedi.",
  "No retained IDs; coverage is incomplete.": "Saklanan kimlik yok; kapsam eksik.",
  "· provider record modified": "· sağlayıcı kaydı değişiklik zamanı",
  "No packages were queried.": "Hiçbir paket sorgulanmadı.",
  "Private OSV response fingerprint": "Özel OSV yanıt parmak izi",
  ". No automatic follow-up page or advisory request is made.": ". Otomatik sonraki sayfa veya güvenlik duyurusu isteği yapılmaz.",
  "No deliverable result is available.": "Teslim edilebilir sonuç yok.",
  "Declared root dependencies": "Bildirilen kök bağımlılıklar",
  "Private repository data cleared. Refresh current project and source authority.": "Özel depo verileri temizlendi. Güncel proje ve kaynak yetkisini yenileyin.",
  "Patch-generation model choices unavailable. Refresh current access.": "Yama üretimi model seçenekleri kullanılamıyor. Güncel erişimi yenileyin.",
  "Request found. Inspect its result or refresh for completion.": "İstek bulundu. Sonucunu inceleyin veya tamamlanması için yenileyin.",
  "No committed request found. Resubmit the unchanged consent to keep the same request key.": "Kaydedilmiş istek bulunamadı. Aynı istek anahtarını korumak için değişmemiş onayı yeniden gönderin.",
  "Private analysis history unavailable. Refresh current project access.": "Özel analiz geçmişi kullanılamıyor. Güncel proje erişimini yenileyin.",
  "Select a relative .py path with at most six ASCII path segments and240 characters.": "En fazla altı ASCII yol bölümü ve 240 karakter içeren göreli bir .py yolu seçin.",
  "Analysis request recorded. Refresh history for completion; no collection is retried automatically.": "Analiz isteği kaydedildi. Tamamlanma durumunu görmek için geçmişi yenileyin; veri alımı otomatik olarak yeniden denenmez.",
  "Analysis request unconfirmed. Look up request {value} or resubmit the unchanged consent to reuse its key.": "Analiz isteği doğrulanmadı. {value} isteğini arayın veya aynı anahtarı kullanmak için değişmemiş onayı yeniden gönderin.",
  "Result unavailable. Refresh current repository consent and project access.": "Sonuç kullanılamıyor. Güncel depo erişim onayını ve proje erişimini yenileyin.",
  "Cancellation recorded. In-flight collection and cleanup may still be finishing.": "İptal kaydedildi. Devam eden veri alımı ve temizlik henüz tamamlanıyor olabilir.",
  "Cancellation unconfirmed. Refresh history before another decision.": "İptal doğrulanmadı. Yeni karar vermeden önce geçmişi yenileyin."
};
