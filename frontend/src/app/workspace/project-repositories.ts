import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, HostListener, OnInit, ViewChild, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';

type Connection = { id: number; project_id: number; repository: string; repository_id: number; commit_sha: string;
  state: string; revision: number; expires_at: string; source_current: boolean; created_at: string;
  purpose: Purpose; can_report_revoked: boolean; revocation_evidence: string; permissions: Record<string, string> };
type UnknownExchange = { id: number; repository: string; repository_id: number; commit_sha: string; purpose: Purpose; can_report_revoked: boolean };
type Page = { project_id: number; method: string; can_manage: boolean; application_configured: boolean;
  analysis_available: boolean; publication_configured: boolean; issues_configured: boolean; connections: Connection[]; next_before: number | null;
  unknown_exchanges: UnknownExchange[]; has_more_unknown: boolean };
type Purpose = 'primary' | 'write' | 'issues';
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
/** Exactly the GitHub App permissions the server grants per purpose (`repository_oauth.PURPOSES`); anything else is refused. */
const PURPOSE_PERMISSIONS: Readonly<Record<Purpose, Readonly<Record<string, string>>>> = {
  primary: { contents: 'read', metadata: 'read' },
  write: { contents: 'write', metadata: 'read', pull_requests: 'write' },
  issues: { issues: 'write', metadata: 'read' },
};
const isPurpose = (value: unknown): value is Purpose => typeof value === 'string' && Object.hasOwn(PURPOSE_PERMISSIONS, value);
const exactPermissions = (purpose: Purpose, value: unknown) => {
  const expected = PURPOSE_PERMISSIONS[purpose];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = value as Record<string, unknown>;
  return Object.keys(actual).length === Object.keys(expected).length && Object.entries(expected).every(([key, level]) => actual[key] === level);
};

@Component({
  selector: 'app-project-repositories', imports: [RouterLink],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="repository-title">
      <h1 id="repository-title">{{ t("Explicit repository connections") }}</h1>
      <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
      <p>{{ t("Authorize only a GitHub repository you may share and the exact commit you select. Credentials remain encrypted on the server. Read-only connections require Contents:read/Metadata:read. A separate publication connection requires Contents:write/Pull requests:write/Metadata:read through a different GitHub App. Publication still requires a separate exact-diff/check/human decision. The product provides no merge or deployment operation.") }}</p>
      <p>{{ t("Connecting does not download, clone, scan or execute repository code or instructions.") }}
        <a [routerLink]="['/app/repository-analysis', organizationId, projectId]">{{ t("Select a separate read-only dependency or source observation") }}</a> {{ t("when isolated analysis is enabled.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading private project access and connection history.") }}</p> }
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (page(); as data) {
        @if (!data.analysis_available) { <p>{{ t("Repository observations are disabled pending operator isolation configuration.") }}</p> }
        <p>{{ t("A third, separate Issues connection holds only Issues:write/Metadata:read and no code access. Send to task tools uses it to open one GitHub issue per manager-approved, previewed message, written as the person who connected it.") }}
          <a [routerLink]="['/app/send-to', organizationId, projectId]">{{ t("Open Send to task tools") }}</a></p>
        @if (data.can_manage && (data.application_configured || data.issues_configured)) {
          <form #consentForm (submit)="connect($event)">
            <label for="repository-purpose">{{ t("Connection purpose") }}</label>
            <select id="repository-purpose" name="purpose" (change)="choosePurpose($event)">
              <option value="primary" [disabled]="!data.application_configured" [selected]="purpose() === 'primary'">{{ t("Read-only observations") }}</option>
              <option value="write" [disabled]="!data.application_configured || !data.publication_configured" [selected]="purpose() === 'write'">{{ t("Separately authorized reviewed branch and draft PR") }}</option>
              <option value="issues" [disabled]="!data.issues_configured" [selected]="purpose() === 'issues'">{{ t("Open approved GitHub issues (no code access)") }}</option>
            </select>
            <label for="repository-name">{{ t("GitHub owner/repository") }}</label><input lang="" id="repository-name" name="repository" maxlength="140" required autocomplete="off">
            <label for="repository-id">{{ t("GitHub numeric repository ID") }}</label><input id="repository-id" name="repository_id" type="number" min="1" step="1" required>
            <p>{{ t("Use the repository's GitHub ID, not an installation or project ID. The callback verifies both name and ID; a redirect/rename does not silently change the selection.") }}</p>
            @if (purpose() !== 'issues') {
              <label for="repository-commit">{{ t("Exact commit SHA (40 lowercase hexadecimal characters)") }}</label><input lang="" id="repository-commit" name="commit_sha" minlength="40" maxlength="40" pattern="[0-9a-f]{40}" required autocomplete="off">
            } @else { <p>{{ t("No commit is selected: the Issues App cannot read code. GitHub must show issues enabled and the repository not archived.") }}</p> }
            <label><input name="acknowledge" type="checkbox" required> {{ purpose() === 'write'
              ? t("I authorize the separate publication App to write contents and create a draft PR for explicitly reviewed proposals based on this exact repository revision. I will separately approve each publication and review repository automation effects.")
              : purpose() === 'issues'
              ? t("I authorize the separate Issues App to open GitHub issues in this repository as me, only when a project manager approves an exact previewed message. It cannot read or change code.")
              : t("I am authorized to share this exact repository revision and authorize read-only access for this project.") }}</label>
            <p>{{ t("Continue to GitHub to choose an account. Install the operator's matching read-only, publication or Issues GitHub App on the selected repository first. User credentials expire within eight hours and are not refreshed automatically. Expiry stops use but does not confirm remote grant revocation.") }}</p>
            <button type="submit" [disabled]="busy() || loading()">{{ t("Continue to GitHub for") }} {{ purpose() === 'write' ? t("separate publication") : purpose() === 'issues' ? t("issue creation") : t("read-only") }} {{ t("consent") }}</button>
          </form>
        } @else if (!data.application_configured && !data.issues_configured) { <p>{{ t("The platform operator has not configured the GitHub App yet.") }}</p> }
        @if (data.can_manage && !data.issues_configured) { <p>{{ t("The platform operator has not configured the GitHub Issues App, so issue creation is off.") }}</p> }
        <h2>{{ t("Repository connection history") }}</h2>
        <p>{{ t("Source status reflects the last consent proof and current local authority. Provider access, permissions and the exact commit must be rechecked before future code collection.") }}</p>
        <ul class="record-list">@for (row of data.connections; track row.id) {
          <li>{{ t("Connection") }} {{ row.id }} · <span lang="">{{ row.repository }}</span> {{ t("· repository ID") }} {{ row.repository_id }} · {{ row.state }} · {{ scopeLabel(row.purpose) }}
            <p>{{ commitText(row) }}{{ t(". Credential expiry") }} {{ row.expires_at }}. {{ row.source_current ? t("Local source authority current") : t("Source use unavailable") }}.</p>
            @if (row.revocation_evidence) { <p>{{ t("Revocation evidence:") }} {{ row.revocation_evidence }}.</p> }
            @if (data.can_manage && row.state !== 'revoked') {
              <p>{{ t("Disconnect disables local use and requests deletion of this connection's access token only. Refresh-token revocation remains unconfirmed until GitHub reports revoked authorization or you report completed revocation in GitHub settings. A failed or expired-token response stays pending.") }}</p>
              <button type="button" [disabled]="busy() || loading()" (click)="disconnect(row)">{{ t("Disconnect connection") }} {{ row.id }}</button>
              @if (row.can_report_revoked) {
                <form (submit)="report($event, row.id, false)">
                  <p>{{ t("If automatic revocation cannot finish, revoke the application's access in the authorizing GitHub account's Settings → Applications first. Revoking app authorization in GitHub also stops this user's app connections in other projects. This records your report, not provider confirmation.") }}</p>
                  <label><input name="confirmed" type="checkbox" required> {{ t("I completed remote revocation of this GitHub app authorization.") }}</label>
                  <label [for]="'repository-password-' + row.id">{{ t("Current OrganicSEOOps password") }}</label>
                  <input [id]="'repository-password-' + row.id" name="password" type="password" autocomplete="current-password" required>
                  <button type="submit" [disabled]="busy() || loading()">{{ t("Record completed remote revocation for connection") }} {{ row.id }}</button>
                </form>
              } @else if (row.state === 'revocation_pending') { <p>{{ t("Refresh after the ten-minute in-flight fence before reporting completed remote revocation.") }}</p> }
            }
          </li>
        } @empty { <li>{{ t("No connections on this page.") }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy() || loading()" (click)="load(data.next_before)">{{ t("Older connections") }}</button> }
        @if (before !== null) { <button type="button" [disabled]="busy() || loading()" (click)="load()">{{ t("Newest connections") }}</button> }
        <h2>{{ t("Unknown consent exchanges") }}</h2>
        <p>{{ t("An interrupted exchange is not presumed failed or repeated. Resolve it in the authorizing GitHub account before recording completed revocation.") }}</p>
        <ul class="record-list">@for (row of data.unknown_exchanges; track row.id) {
          <li>{{ t("Consent") }} {{ row.id }} · <span lang="">{{ row.repository }}</span> · @if (row.commit_sha) { {{ row.commit_sha }} · }{{ scopeLabel(row.purpose) }}
            @if (data.can_manage && row.can_report_revoked) {
              <form (submit)="report($event, row.id, true)">
                <label><input name="confirmed" type="checkbox" required> {{ t("I completed remote revocation of this app's authorization in the authorizing GitHub account.") }}</label>
                <label [for]="'repository-unknown-password-' + row.id">{{ t("Current OrganicSEOOps password") }}</label>
                <input [id]="'repository-unknown-password-' + row.id" name="password" type="password" autocomplete="current-password" required>
                <button type="submit" [disabled]="busy() || loading()">{{ t("Record completed revocation for consent") }} {{ row.id }}</button>
              </form>
            } @else { <p>{{ t("Current manager access and the ten-minute in-flight fence are required.") }}</p> }
          </li>
        } @empty { <li>{{ t("No unresolved exchange is listed.") }}</li> }</ul>
        @if (data.has_more_unknown) { <p>{{ t("Only the newest20 unknown exchanges are shown. Resolve and refresh to reach older ones.") }}</p> }
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh current access and connections") }}</button>
    </section>`,
  styles: `section { overflow-wrap:anywhere } form { display:grid; gap:.65rem; max-width:48rem } li { margin-block:1.1rem } button { margin: var(--space-2) var(--space-2) var(--space-2) 0; }`,
})
export class ProjectRepositories implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  textLanguage(text: string) { return Object.hasOwn(repositoriesTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(repositoriesTurkish, text) : text; }
  @ViewChild('consentForm') consentForm?: ElementRef<HTMLFormElement>;
  organizationId = 0; projectId = 0; before: number | null = null;
  private generation = 0;
  readonly page = signal<Page | null>(null); readonly loading = signal(false); readonly busy = signal(false);
  readonly error = signal(''); readonly message = signal('');
  readonly purpose = signal<Purpose>('primary');
  commitText(row: Connection) {
    return row.purpose === 'issues' ? this.t('No commit bound (no code access)') : `${this.t('Commit')} ${row.commit_sha}`;
  }
  scopeLabel(purpose: Purpose) {
    return this.t(purpose === 'write' ? 'publication write scope' : purpose === 'issues' ? 'issue creation scope (no code access)' : 'read-only scope');
  }
  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Explicit repository connections')} — OrganicSEOOps`));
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
    ++this.generation; this.consentForm?.nativeElement.reset(); this.page.set(null); this.loading.set(false);
    this.busy.set(false); this.error.set(''); this.message.set(''); this.purpose.set('primary');
  }
  private current(generation: number) { return generation === this.generation && !document.hidden && !this.destroy.destroyed; }
  @HostListener('document:visibilitychange') hidden() {
    if (document.hidden) { this.clear(); this.message.set('Private data cleared while hidden. Refresh access to continue.'); }
  }
  async load(before: number | null = null) {
    this.clear(); this.before = before;
    if (document.hidden || this.destroy.destroyed || !validId(this.organizationId) || !validId(this.projectId)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.repositoryConnections(this.organizationId, this.projectId, before);
      if (!this.current(generation)) return;
      const data = response.body as unknown as Page;
      // An issues connection binds no commit (its App has no code access); the other two bind one exact commit.
      const source = (row: UnknownExchange) => !!row && validId(row.id) && typeof row.repository === 'string'
        && validId(row.repository_id) && isPurpose(row.purpose) && typeof row.commit_sha === 'string'
        && (row.purpose === 'issues' ? row.commit_sha === '' : /^[0-9a-f]{40}$/.test(row.commit_sha));
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== 'github-readonly-consent-v1'
        || typeof data.can_manage !== 'boolean' || typeof data.application_configured !== 'boolean' || typeof data.analysis_available !== 'boolean'
        || typeof data.publication_configured !== 'boolean' || typeof data.issues_configured !== 'boolean'
        || !Array.isArray(data.connections) || data.connections.length > 20
        || !data.connections.every((row) => source(row) && row.project_id === this.projectId
          && ['active', 'revocation_pending', 'revoked'].includes(row.state) && Number.isSafeInteger(row.revision) && row.revision >= 0
          && typeof row.source_current === 'boolean' && typeof row.can_report_revoked === 'boolean' && typeof row.expires_at === 'string'
          && typeof row.revocation_evidence === 'string' && exactPermissions(row.purpose, row.permissions))
        || !Array.isArray(data.unknown_exchanges) || data.unknown_exchanges.length > 20
        || !data.unknown_exchanges.every((row) => source(row) && typeof row.can_report_revoked === 'boolean')
        || typeof data.has_more_unknown !== 'boolean' || data.next_before !== null && !validId(data.next_before)) throw new Error();
      this.page.set(data);
      this.purpose.set(data.application_configured ? 'primary' : 'issues');
    } catch { if (this.current(generation)) this.error.set('Repository connections unavailable. Refresh current project access.'); }
    finally { if (this.current(generation)) this.loading.set(false); }
  }
  async connect(event: Event) {
    event.preventDefault();
    const page = this.page();
    if (this.busy() || document.hidden || !page?.can_manage || !(page.application_configured || page.issues_configured)) return;
    const form = new FormData(event.target as HTMLFormElement);
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const purpose = form.get('purpose');
      if (!isPurpose(purpose) || !(purpose === 'write' ? page.application_configured && page.publication_configured
        : purpose === 'issues' ? page.issues_configured : page.application_configured)) throw new Error();
      const repository = String(form.get('repository') ?? ''), repositoryId = Number(form.get('repository_id'));
      const acknowledged = form.get('acknowledge') === 'on';
      const response = purpose === 'issues'
        ? await this.api.repositoryIssuesConsent(this.organizationId, this.projectId, {
          repository, repository_id: repositoryId, acknowledge_issue_creation_access: acknowledged })
        : await this.api.repositoryConsent(this.organizationId, this.projectId, {
          repository, repository_id: repositoryId, commit_sha: String(form.get('commit_sha') ?? ''),
          [purpose === 'write' ? 'acknowledge_branch_pull_request_access' : 'acknowledge_read_only_access']: acknowledged }, purpose === 'write');
      if (!this.current(generation)) return;
      if ([401, 403, 404].includes(response.status)) { this.clear(); this.error.set('Private connection data cleared. Refresh current project authority.'); return; }
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || typeof response.body['authorization_url'] !== 'string') throw new Error();
      const url = new URL(response.body['authorization_url']);
      if (url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize' || url.username || url.password || url.hash
        || url.searchParams.get('scope') !== 'offline_access' || url.searchParams.get('code_challenge_method') !== 'S256') throw new Error();
      window.location.assign(url.href);
    } catch { if (this.current(generation)) this.error.set('Consent was not confirmed. Refresh connections; do not assume an interrupted exchange failed.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  choosePurpose(event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    this.purpose.set(isPurpose(value) ? value : 'primary');
    const input = this.consentForm?.nativeElement.elements.namedItem('acknowledge');
    if (input instanceof HTMLInputElement) input.checked = false;
  }
  async disconnect(row: Connection) {
    if (this.busy() || document.hidden || !this.page()?.can_manage) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const response = await this.api.repositoryDisconnect(this.organizationId, this.projectId, row.id, row.revision);
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || response.body['grant_id'] !== row.id
        || !['revoked', 'revocation_pending'].includes(String(response.body['state']))) throw new Error();
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Disconnect result recorded. Review remaining connection and remote-revocation state.');
    } catch { if (this.current(generation)) this.error.set('Disconnect remains unconfirmed. Refresh; pending connections cannot be used.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async report(event: Event, sourceId: number, unknown: boolean) {
    event.preventDefault();
    if (this.busy() || document.hidden || !this.page()?.can_manage) return;
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    if (data.get('confirmed') !== 'on') return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const auth = await this.api.reauthenticate(String(data.get('password') ?? ''));
      form.reset();
      if (!this.current(generation)) return;
      if (auth.status !== 200) throw new Error();
      const response = await this.api.repositoryReportRevoked(this.organizationId, this.projectId, sourceId, unknown);
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId
        || response.body['state'] !== (unknown ? 'user_reported_revoked_not_provider_verified' : 'revoked')) throw new Error();
      await this.load(this.before);
      if (this.current(generation + 1)) this.message.set('Your completed remote revocation was recorded as a human report, not provider verification.');
    } catch { if (this.current(generation)) this.error.set('Revocation report was not confirmed. Refresh access and inspect pending state.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const repositoriesTurkish: Readonly<Record<string, string>> = {
  "Return to project dashboard": "Proje panosuna dön",
  "Current OrganicSEOOps password": "Güncel OrganicSEOOps parolası",
  "Consent": "Erişim onayı",
  "Private data cleared while hidden. Refresh access to continue.": "Ekran gizlenirken özel veriler temizlendi. Devam etmek için erişimi yenileyin.",
  "Explicit repository connections": "Açık onaylı depo bağlantıları",
  "Authorize only a GitHub repository you may share and the exact commit you select. Credentials remain encrypted on the server. Read-only connections require Contents:read/Metadata:read. A separate publication connection requires Contents:write/Pull requests:write/Metadata:read through a different GitHub App. Publication still requires a separate exact-diff/check/human decision. The product provides no merge or deployment operation.": "Yalnızca paylaşmaya yetkili olduğunuz GitHub deposu ve seçtiğiniz kesin commit için yetki verin. Kimlik bilgileri sunucuda şifreli tutulur. Salt okunur bağlantılar Contents:read/Metadata:read gerektirir. Ayrı yayımlama bağlantısı, farklı bir GitHub App üzerinden Contents:write/Pull requests:write/Metadata:read gerektirir. Yayımlama için yine kesin diff, kontrol kanıtı ve insan kararına bağlı ayrı onay gerekir. Ürün birleştirme veya dağıtım işlemi sunmaz.",
  "Connecting does not download, clone, scan or execute repository code or instructions.": "Bağlantı kurmak depo kodunu veya talimatlarını indirmez, klonlamaz, taramaz ya da çalıştırmaz.",
  "Select a separate read-only dependency or source observation": "Ayrı bir salt okunur bağımlılık veya kaynak gözlemi seçin",
  "when isolated analysis is enabled.": "(yalıtılmış analiz etkin olduğunda).",
  "Loading private project access and connection history.": "Özel proje erişimi ve bağlantı geçmişi yükleniyor.",
  "Repository observations are disabled pending operator isolation configuration.": "Operatör yalıtım yapılandırmasını tamamlayana kadar depo gözlemleri devre dışıdır.",
  "Connection purpose": "Bağlantının amacı",
  "Read-only observations": "Salt okunur gözlemler",
  "Separately authorized reviewed branch and draft PR": "Ayrıca yetkilendirilmiş, incelenmiş dal ve taslak PR",
  "GitHub owner/repository": "GitHub sahibi/deposu",
  "GitHub numeric repository ID": "GitHub sayısal depo kimliği",
  "Use the repository's GitHub ID, not an installation or project ID. The callback verifies both name and ID; a redirect/rename does not silently change the selection.": "Kurulum veya proje kimliği yerine deponun GitHub kimliğini kullanın. Geri çağrı hem adı hem kimliği doğrular; yönlendirme veya yeniden adlandırma seçimi sessizce değiştirmez.",
  "Exact commit SHA (40 lowercase hexadecimal characters)": "Kesin commit SHA değeri (40 küçük onaltılık karakter)",
  "I authorize the separate publication App to write contents and create a draft PR for explicitly reviewed proposals based on this exact repository revision. I will separately approve each publication and review repository automation effects.": "Ayrı yayımlama uygulamasına, bu kesin depo sürümüne dayanan ve açıkça incelenmiş öneriler için içerik yazma ve taslak PR oluşturma yetkisi veriyorum. Her yayımlamayı ayrıca onaylayacak ve depo otomasyonunun etkilerini inceleyeceğim.",
  "I am authorized to share this exact repository revision and authorize read-only access for this project.": "Bu kesin depo sürümünü paylaşmaya yetkiliyim ve bu proje için salt okunur erişime izin veriyorum.",
  "A third, separate Issues connection holds only Issues:write/Metadata:read and no code access. Send to task tools uses it to open one GitHub issue per manager-approved, previewed message, written as the person who connected it.": "Üçüncü ve ayrı bir Issues bağlantısı yalnızca Issues:write/Metadata:read iznine sahiptir ve koda erişemez. Görev araçlarına gönderme özelliği, yöneticinin onayladığı ve önizlenen her mesaj için bu bağlantıyla tek bir GitHub issue açar; issue, bağlantıyı kuran kişi adına yazılır.",
  "Open Send to task tools": "Görev araçlarına gönder ekranını aç",
  "Open approved GitHub issues (no code access)": "Onaylanan GitHub issue'larını aç (kod erişimi yok)",
  "No commit is selected: the Issues App cannot read code. GitHub must show issues enabled and the repository not archived.": "Commit seçilmez: Issues uygulaması kodu okuyamaz. GitHub'da issue'lar açık olmalı ve depo arşivlenmiş olmamalıdır.",
  "I authorize the separate Issues App to open GitHub issues in this repository as me, only when a project manager approves an exact previewed message. It cannot read or change code.": "Ayrı Issues uygulamasına, yalnızca bir proje yöneticisi önizlenen kesin bir mesajı onayladığında bu depoda benim adıma GitHub issue açma yetkisi veriyorum. Uygulama kodu okuyamaz ve değiştiremez.",
  "issue creation": "issue oluşturma",
  "The platform operator has not configured the GitHub Issues App, so issue creation is off.": "Platform operatörü GitHub Issues uygulamasını yapılandırmadığı için issue oluşturma kapalı.",
  "issue creation scope (no code access)": "issue oluşturma kapsamı (kod erişimi yok)",
  "No commit bound (no code access)": "Bağlı commit yok (kod erişimi yok)",
  "Continue to GitHub to choose an account. Install the operator's matching read-only, publication or Issues GitHub App on the selected repository first. User credentials expire within eight hours and are not refreshed automatically. Expiry stops use but does not confirm remote grant revocation.": "Hesap seçmek için GitHub'a devam edin. Önce operatörün uygun salt okunur, yayımlama veya Issues GitHub App uygulamasını seçili depoya kurun. Kullanıcı kimlik bilgilerinin süresi sekiz saat içinde dolar ve otomatik yenilenmez. Sürenin dolması kullanımı durdurur, ancak uzaktaki yetkinin iptal edildiğini doğrulamaz.",
  "Continue to GitHub for": "GitHub'a devam et:",
  "separate publication": "ayrı yayımlama",
  "read-only": "salt okunur",
  "consent": "erişim onayı",
  "The platform operator has not configured the GitHub App yet.": "Platform operatörü GitHub App uygulamasını henüz yapılandırmadı.",
  "Repository connection history": "Depo bağlantı geçmişi",
  "Source status reflects the last consent proof and current local authority. Provider access, permissions and the exact commit must be rechecked before future code collection.": "Kaynak durumu son erişim onayı kanıtını ve mevcut yerel yetkiyi yansıtır. Sonraki kod alımlarından önce sağlayıcı erişimi, izinler ve kesin commit yeniden kontrol edilmelidir.",
  "Connection": "Bağlantı",
  "· repository ID": "· depo kimliği",
  "Commit": "Commit",
  "publication write scope": "yayımlama yazma kapsamı",
  "read-only scope": "salt okunur kapsam",
  ". Credential expiry": ". Kimlik bilgisi son geçerlilik zamanı",
  "Local source authority current": "Yerel kaynak yetkisi güncel",
  "Source use unavailable": "Kaynak kullanımı kullanılamıyor",
  "Revocation evidence:": "Yetki iptali kanıtı:",
  "Disconnect disables local use and requests deletion of this connection's access token only. Refresh-token revocation remains unconfirmed until GitHub reports revoked authorization or you report completed revocation in GitHub settings. A failed or expired-token response stays pending.": "Bağlantıyı kesmek yerel kullanımı kapatır ve yalnızca bu bağlantının erişim belirtecinin silinmesini ister. GitHub yetkinin iptalini bildirene veya siz GitHub ayarlarında iptali tamamladığınızı bildirene kadar yenileme belirtecinin iptali doğrulanmamış kalır. Başarısız veya süresi dolmuş belirteç yanıtı beklemede kalır.",
  "Disconnect connection": "Bağlantıyı kes",
  "If automatic revocation cannot finish, revoke the application's access in the authorizing GitHub account's Settings → Applications first. Revoking app authorization in GitHub also stops this user's app connections in other projects. This records your report, not provider confirmation.": "Otomatik iptal tamamlanamıyorsa önce yetki veren GitHub hesabının Settings → Applications bölümünde uygulamanın erişimini iptal edin. GitHub'da uygulama yetkisini iptal etmek, bu kullanıcının diğer projelerdeki uygulama bağlantılarını da durdurur. Bu işlem sağlayıcı doğrulamasını değil, sizin bildiriminizi kaydeder.",
  "I completed remote revocation of this GitHub app authorization.": "Bu GitHub uygulama yetkisinin uzaktaki iptalini tamamladım.",
  "Record completed remote revocation for connection": "Bağlantı için tamamlanmış uzak yetki iptalini kaydet",
  "Refresh after the ten-minute in-flight fence before reporting completed remote revocation.": "Tamamlanmış uzak yetki iptalini bildirmeden önce devam eden istekler için ayrılan on dakikalık süre dolunca yenileyin.",
  "No connections on this page.": "Bu sayfada bağlantı yok.",
  "Older connections": "Daha eski bağlantılar",
  "Newest connections": "En yeni bağlantılar",
  "Unknown consent exchanges": "Sonucu bilinmeyen erişim onayı alışverişleri",
  "An interrupted exchange is not presumed failed or repeated. Resolve it in the authorizing GitHub account before recording completed revocation.": "Kesilen bir alışveriş başarısız sayılmaz veya tekrarlanmaz. İptalin tamamlandığını kaydetmeden önce yetki veren GitHub hesabında durumu çözün.",
  "I completed remote revocation of this app's authorization in the authorizing GitHub account.": "Yetki veren GitHub hesabında bu uygulamanın uzaktaki yetki iptalini tamamladım.",
  "Record completed revocation for consent": "Erişim onayı için tamamlanmış iptali kaydet",
  "Current manager access and the ten-minute in-flight fence are required.": "Güncel yönetici erişimi ve devam eden istekler için on dakikalık bekleme süresi gerekir.",
  "No unresolved exchange is listed.": "Listede çözümlenmemiş alışveriş yok.",
  "Only the newest20 unknown exchanges are shown. Resolve and refresh to reach older ones.": "Yalnızca sonucu bilinmeyen en yeni 20 alışveriş gösterilir. Daha eskilere ulaşmak için bunları çözümleyip yenileyin.",
  "Refresh current access and connections": "Güncel erişimi ve bağlantıları yenile",
  "Repository connections unavailable. Refresh current project access.": "Depo bağlantıları kullanılamıyor. Güncel proje erişimini yenileyin.",
  "Private connection data cleared. Refresh current project authority.": "Özel bağlantı verileri temizlendi. Güncel proje yetkisini yenileyin.",
  "Consent was not confirmed. Refresh connections; do not assume an interrupted exchange failed.": "Erişim onayı doğrulanmadı. Bağlantıları yenileyin; kesilen alışverişin başarısız olduğunu varsaymayın.",
  "Disconnect result recorded. Review remaining connection and remote-revocation state.": "Bağlantıyı kesme sonucu kaydedildi. Kalan bağlantıyı ve uzak yetki iptalinin durumunu inceleyin.",
  "Disconnect remains unconfirmed. Refresh; pending connections cannot be used.": "Bağlantının kesildiği doğrulanmadı. Yenileyin; bekleyen bağlantılar kullanılamaz.",
  "Your completed remote revocation was recorded as a human report, not provider verification.": "Tamamladığınız uzak yetki iptali sağlayıcı doğrulaması olarak değil, insan bildirimi olarak kaydedildi.",
  "Revocation report was not confirmed. Refresh access and inspect pending state.": "Yetki iptali bildirimi doğrulanmadı. Erişimi yenileyip bekleyen durumu inceleyin."
};
