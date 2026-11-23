import { reviewedText } from '../translation-review';
import { Title } from '@angular/platform-browser';
import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { modelRecommendation } from '../model-recommendations';
import { UsageEstimateLine, aiCostCeiling } from './usage-forecast';

type Field = 'brand_name' | 'location' | 'service_area' | 'focus_topic' | 'offer' | 'audience';
type FieldInfo = { configuration_field: string; kind: 'list' | 'text'; max_proposals: number; value_must_appear_in_quote: boolean };
type Proposal = { field: Field; value: string; source_url: string; quote: string };
type Evidence = { pages: number; pages_outside_scope: number; pages_without_text: number; truncated: boolean; bytes: number; crawl_state: string };
type Output = { state: string; crawl_job_id: number; evidence_digest: string; evidence: Evidence; returned_rows: number;
  dropped: Record<string, number>; proposals: Proposal[] };
type Job = { id: number; status: string; error_category: string; actor: string; created_at: string; crawl_job_id: number | null; output: Output | null };
type Crawl = { id: number; status: string; created_at: string };
type Model = { id: number; provider_id: number; name: string; access_tier: string; max_output_tokens: number | null; price_known: boolean };
type Account = { id: number; provider_id: number; label: string; source: string };
type Values = Record<string, string | string[]>;

const FIELDS: Field[] = ['brand_name', 'location', 'service_area', 'focus_topic', 'offer', 'audience'];
const FIELD_LABELS: Record<Field, string> = { brand_name: 'Brand name', location: 'Business location', service_area: 'Service area',
  focus_topic: 'Focus topic', offer: 'Offer', audience: 'Audience' };
const STATUS_LABELS: Record<string, string> = { queued: 'Queued', running: 'Running', waiting_provider: 'Waiting for the provider',
  succeeded: 'Finished', failed: 'Failed', cancelled: 'Cancelled', partially_succeeded: 'Partly finished' };
const DROP_LABELS: Record<string, string> = { invalid_row: 'malformed row', unknown_field: 'unknown field', source_not_in_evidence: 'source page not sent',
  quote_not_found: 'quote not found on the page', value_invalid: 'value not usable', value_not_in_quote: 'value missing from its quote',
  duplicate: 'duplicate', already_configured: 'already configured', over_field_cap: 'over the per-field limit' };
const LIST_LIMIT = 240; const TEXT_LIMIT = 2000;

const brandProfileTurkish: Record<string, string> = {
  'AI-suggested brand profile': 'Yapay zekâ önerili marka profili',
  'Project setup': 'Proje kurulumu',
  'Project evidence': 'Proje kanıtları',
  'Suggestions are read from page titles, descriptions, headings and structured data of one finished crawl, not full page text. Each one is unverified: nothing is saved until you accept it or edit it first.': 'Öneriler, tamamlanmış bir taramanın sayfa başlıklarından, açıklamalarından, alt başlıklarından ve yapılandırılmış verilerinden okunur; tam sayfa metninden değil. Her biri doğrulanmamıştır: siz kabul edene veya önce düzenleyene kadar hiçbir şey kaydedilmez.',
  'Loading the brand profile choices and suggestions.': 'Marka profili seçenekleri ve öneriler yükleniyor.',
  'The brand profile context is unavailable or access was revoked.': 'Marka profili bağlamı kullanılamıyor veya erişim iptal edildi.',
  'Active project': 'Aktif proje',
  'Ask for suggestions': 'Öneri isteyin',
  'Finished crawl': 'Tamamlanmış tarama',
  'Choose a crawl': 'Bir tarama seçin',
  'Crawl': 'Tarama',
  'Model (structured output, standard access)': 'Model (yapılandırılmış çıktı, standart erişim)',
  'Choose a model': 'Bir model seçin',
  'Matching account': 'Eşleşen hesap',
  'Choose an account': 'Bir hesap seçin',
  'Output-token ceiling (256–8,192)': 'Çıktı tokeni üst sınırı (256–8.192)',
  'Maximum cost in USD (an estimated ceiling, not an invoice)': 'USD cinsinden azami maliyet (tahmini üst sınır, fatura değil)',
  'I allow the page titles, descriptions, headings, structured-data text and my current profile values to be sent to this model.': 'Sayfa başlıklarının, açıklamalarının, alt başlıklarının, yapılandırılmış veri metninin ve mevcut profil değerlerimin bu modele gönderilmesine izin veriyorum.',
  'Ask for suggestions (uses one AI unit)': 'Öneri isteyin (bir yapay zekâ birimi kullanır)',
  'Asking…': 'İsteniyor…',
  'No finished crawl, eligible model or matching account is available. Run a crawl and configure a priced standard-access model with an account first.': 'Tamamlanmış tarama, uygun model veya eşleşen hesap yok. Önce bir tarama çalıştırın ve hesabı olan, fiyatı belirli standart erişimli bir model yapılandırın.',
  'Only an owner or admin can ask for suggestions or accept them. You can read them here.': 'Yalnızca sahip veya yönetici öneri isteyebilir ya da kabul edebilir. Burada okuyabilirsiniz.',
  'Suggestion requests': 'Öneri istekleri',
  'No suggestion request yet.': 'Henüz öneri isteği yok.',
  'Request': 'İstek',
  'crawl': 'tarama',
  'by you': 'sizden',
  'by another member': 'başka bir üyeden',
  'Show suggestions': 'Önerileri göster',
  'Refresh requests': 'İstekleri yenileyin',
  'Queued': 'Sırada',
  'Running': 'Çalışıyor',
  'Waiting for the provider': 'Sağlayıcı bekleniyor',
  'Finished': 'Tamamlandı',
  'Failed': 'Başarısız',
  'Cancelled': 'İptal edildi',
  'Partly finished': 'Kısmen tamamlandı',
  'This request did not finish, so there is nothing to review.': 'Bu istek tamamlanmadı; incelenecek bir şey yok.',
  'The crawl or your saved profile changed after this request was queued, so it was cancelled. Ask again.': 'Tarama veya kaydedilmiş profiliniz bu istek sıraya alındıktan sonra değişti, bu yüzden iptal edildi. Yeniden isteyin.',
  'Suggestions from request': 'Şu istekten öneriler:',
  'Evidence: pages sent': 'Kanıt: gönderilen sayfa',
  'outside the project scope': 'proje kapsamı dışında',
  'without text': 'metinsiz',
  'The evidence was cut at its size limit.': 'Kanıt boyut sınırında kesildi.',
  'Rows returned by the model': 'Modelin döndürdüğü satırlar',
  'kept after checks': 'kontrollerden sonra tutulan',
  'Rows dropped by the checks:': 'Kontrollerin eledikleri:',
  'No suggestion survived the checks. That is a valid result: the crawl evidence may not state these facts.': 'Hiçbir öneri kontrolleri geçemedi. Bu geçerli bir sonuçtur: tarama kanıtı bu bilgileri belirtmiyor olabilir.',
  'Current:': 'Mevcut:',
  'none saved': 'kaydedilmiş yok',
  'Source page': 'Kaynak sayfa',
  'Quote from that page': 'O sayfadan alıntı',
  'Suggested value (edit before saving if needed)': 'Önerilen değer (gerekirse kaydetmeden önce düzenleyin)',
  'Add to the list': 'Listeye ekleyin',
  'Replace the current text': 'Mevcut metni değiştirin',
  'Saved': 'Kaydedildi',
  'Saving…': 'Kaydediliyor…',
  'Saved to the project profile.': 'Proje profiline kaydedildi.',
  'Setup revision': 'Kurulum revizyonu',
  'This value is already in the profile.': 'Bu değer zaten profilde var.',
  'Enter a value of 1–240 characters without control characters.': 'Kontrol karakteri içermeyen 1–240 karakterlik bir değer girin.',
  'Enter a value of 1–2,000 characters without control characters.': 'Kontrol karakteri içermeyen 1–2.000 karakterlik bir değer girin.',
  'The setup changed in another session. The latest saved version is loaded; review it and accept again.': 'Kurulum başka bir oturumda değişti. En son kaydedilen sürüm yüklendi; inceleyin ve yeniden kabul edin.',
  'The value was not saved. Check it and try again.': 'Değer kaydedilmedi. Kontrol edip yeniden deneyin.',
  'The save outcome is unknown. Refresh before trying again; a completed save shows as a new revision.': 'Kaydetme sonucu bilinmiyor. Yeniden denemeden önce yenileyin; tamamlanmış bir kayıt yeni bir revizyon olarak görünür.',
  'Request queued. Refresh the requests to check whether it finished; nothing is replayed automatically.': 'İstek sıraya alındı. Bitip bitmediğini görmek için istekleri yenileyin; hiçbir şey otomatik olarak yeniden oynatılmaz.',
  'The request was not queued. Choose a finished crawl with page text, an eligible model and a bounded budget; only one request runs at a time.': 'İstek sıraya alınmadı. Sayfa metni olan tamamlanmış bir tarama, uygun bir model ve sınırlı bir bütçe seçin; aynı anda yalnızca bir istek çalışır.',
  'The AI allowance is unavailable right now.': 'Yapay zekâ hakkı şu anda kullanılamıyor.',
  'Choose a crawl, a model, its account, a 256–8,192 token ceiling and a cost ceiling, and allow AI processing.': 'Bir tarama, bir model, hesabı, 256–8.192 token üst sınırı ve bir maliyet üst sınırı seçin ve yapay zekâ işlemeye izin verin.',
  'Brand name': 'Marka adı', 'Business location': 'İşletme konumu', 'Service area': 'Hizmet bölgesi',
  'Focus topic': 'Odak konusu', 'Offer': 'Teklif', 'Audience': 'Hedef kitle',
  'malformed row': 'hatalı satır', 'unknown field': 'bilinmeyen alan', 'source page not sent': 'kaynak sayfa gönderilmedi',
  'quote not found on the page': 'alıntı sayfada bulunamadı', 'value not usable': 'değer kullanılamaz',
  'value missing from its quote': 'değer alıntısında yok', 'duplicate': 'yinelenen', 'already configured': 'zaten yapılandırılmış',
  'over the per-field limit': 'alan başına sınırın üzerinde',
};

@Component({
  selector: 'app-brand-profile', imports: [RouterLink, UsageEstimateLine],
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-panel" aria-labelledby="brand-profile-title">
      <h1 id="brand-profile-title">{{ t("AI-suggested brand profile") }}</h1>
      <p class="page-context-links"><a [routerLink]="['/app/onboarding', organizationId, projectId]">{{ t("Project setup") }}</a> ·
        <a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Project evidence") }}</a></p>
      <p>{{ t("Suggestions are read from page titles, descriptions, headings and structured data of one finished crawl, not full page text. Each one is unverified: nothing is saved until you accept it or edit it first.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the brand profile choices and suggestions.") }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" class="bp-message">{{ t(message()) }}</p> }
      @if (ready()) {
        <p>{{ t("Active project") }}: <span lang="">{{ name() }}</span> (<span lang="en">{{ organizationId }}/{{ projectId }}</span>) · {{ t("Setup revision") }} <span lang="en">{{ revision() }}</span></p>
        @if (canManage()) {
          @if (crawls().length && models().length && accounts().length) {
            <form class="bp-launch" (submit)="ask($event)" (change)="draftProposal($event)">
              <fieldset [disabled]="busy()"><legend>{{ t("Ask for suggestions") }}</legend>
                <label for="bp-crawl">{{ t("Finished crawl") }}</label>
                <select id="bp-crawl" name="crawl_job_id" required>
                  <option value="">{{ t("Choose a crawl") }}</option>
                  @for (row of crawls(); track row.id) { <option [value]="row.id">{{ t("Crawl") }} {{ row.id }} · {{ row.created_at }}</option> }
                </select>
                <label for="bp-model">{{ t("Model (structured output, standard access)") }}</label>
                <select id="bp-model" name="model_id" required aria-describedby="bp-model-help" (change)="modelId.set(+$any($event.target).value)">
                  <option value="">{{ t("Choose a model") }}</option>
                  @for (row of models(); track row.id) { <option lang="" [value]="row.id">{{ row.name }}</option> }
                </select>
                <p class="field-help" id="bp-model-help">{{ advice() }}</p>
                <label for="bp-account">{{ t("Matching account") }}</label>
                <select id="bp-account" name="account_id" required>
                  <option value="">{{ t("Choose an account") }}</option>
                  @for (row of matchingAccounts(); track row.id) { <option lang="" [value]="row.id">{{ row.label }} ({{ row.source }})</option> }
                </select>
                <label for="bp-tokens">{{ t("Output-token ceiling (256–8,192)") }}</label>
                <input id="bp-tokens" name="max_output_tokens" type="number" min="256" max="8192" step="1" value="2048" required />
                <label for="bp-cost">{{ t("Maximum cost in USD (an estimated ceiling, not an invoice)") }}</label>
                <input id="bp-cost" name="max_cost_usd" inputmode="decimal" maxlength="10" required />
                <label class="bp-check"><input name="ai_processing_permission" type="checkbox" required />
                  <span>{{ t("I allow the page titles, descriptions, headings, structured-data text and my current profile values to be sent to this model.") }}</span></label>
                <div id="bp-usage-check">
                  <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                    handler="propose_brand_profile" [jobInput]="proposalEstimateInput()" />
                </div>
                <button type="submit" aria-describedby="bp-usage-check">{{ busy() ? t("Asking…") : t("Ask for suggestions (uses one AI unit)") }}</button>
              </fieldset>
            </form>
          } @else { <p class="bp-empty">{{ t("No finished crawl, eligible model or matching account is available. Run a crawl and configure a priced standard-access model with an account first.") }}</p> }
        } @else { <p>{{ t("Only an owner or admin can ask for suggestions or accept them. You can read them here.") }}</p> }

        <h2>{{ t("Suggestion requests") }}</h2>
        <ul class="record-list bp-jobs">
          @for (job of jobs(); track job.id) {
            <li>
              <span class="bp-job-title">{{ t("Request") }} <span lang="en">{{ job.id }}</span></span>
              <span class="bp-status" [class.is-done]="job.status === 'succeeded'">{{ t(statusLabel(job.status)) }}</span>
              · {{ t("crawl") }} <span lang="en">{{ job.crawl_job_id }}</span> · <span lang="en">{{ job.created_at }}</span> · {{ job.actor === 'you' ? t("by you") : t("by another member") }}
              @if (job.output) { <button type="button" class="button-secondary" [attr.aria-pressed]="job.id === viewId()" (click)="viewId.set(job.id)">{{ t("Show suggestions") }}</button> }
            </li>
          } @empty { <li>{{ t("No suggestion request yet.") }}</li> }
        </ul>
        <button type="button" class="button-secondary" [disabled]="busy()" (click)="refresh()">{{ t("Refresh requests") }}</button>

        @if (view(); as job) {
          @if (job.output; as out) {
            <h2 id="bp-suggestions">{{ t("Suggestions from request") }} <span lang="en">{{ job.id }}</span></h2>
            <p class="bp-evidence">{{ t("Evidence: pages sent") }} <span lang="en">{{ out.evidence.pages }}</span> ·
              <span lang="en">{{ out.evidence.pages_outside_scope }}</span> {{ t("outside the project scope") }} ·
              <span lang="en">{{ out.evidence.pages_without_text }}</span> {{ t("without text") }} ·
              {{ t("Rows returned by the model") }} <span lang="en">{{ out.returned_rows }}</span> → <span lang="en">{{ out.proposals.length }}</span> {{ t("kept after checks") }}.
              @if (out.evidence.truncated) { {{ t("The evidence was cut at its size limit.") }} }</p>
            @if (droppedList(out).length) { <p class="field-help">{{ t("Rows dropped by the checks:") }}
              @for (row of droppedList(out); track row.reason; let last = $last) { <span lang="en">{{ row.count }}</span> {{ t(row.label) }}{{ last ? '' : ', ' }} }</p> }
            @if (!out.proposals.length) { <p class="bp-empty">{{ t("No suggestion survived the checks. That is a valid result: the crawl evidence may not state these facts.") }}</p> }
            @for (field of fieldsOf(out); track field) {
              <h3>{{ t(fieldLabel(field)) }}</h3>
              <ul class="bp-rows">
                @for (row of rowsFor(out, field); track row.index) {
                  <li class="bp-row" [class.is-saved]="isSaved(job.id, row.index)">
                    <p class="bp-current">{{ t("Current:") }} @if (currentText(field); as current) { <span lang="">{{ current }}</span> } @else { <em>{{ t("none saved") }}</em> }</p>
                    <label [for]="'bp-value-' + row.index">{{ t("Suggested value (edit before saving if needed)") }}</label>
                    @if (isText(field)) {
                      <textarea [id]="'bp-value-' + row.index" lang="" rows="3" maxlength="2000" [value]="draft(job.id, row.index, row.proposal.value)"
                        [disabled]="!canManage() || isSaved(job.id, row.index)" (input)="edit(job.id, row.index, $any($event.target).value)"></textarea>
                    } @else {
                      <input [id]="'bp-value-' + row.index" lang="" maxlength="240" [value]="draft(job.id, row.index, row.proposal.value)"
                        [disabled]="!canManage() || isSaved(job.id, row.index)" (input)="edit(job.id, row.index, $any($event.target).value)" />
                    }
                    <p class="bp-source">{{ t("Source page") }}:
                      @if (safeUrl(row.proposal.source_url); as href) { <a [href]="href" target="_blank" rel="noopener noreferrer" lang="en">{{ row.proposal.source_url }}</a> }
                      @else { <span lang="en">{{ row.proposal.source_url }}</span> }</p>
                    <blockquote class="bp-quote"><span class="bp-quote-label">{{ t("Quote from that page") }}</span><span lang="">{{ row.proposal.quote }}</span></blockquote>
                    @if (canManage()) {
                      <button type="button" [disabled]="busy() || isSaved(job.id, row.index)" (click)="accept(job.id, row.index, row.proposal)">
                        {{ isSaved(job.id, row.index) ? t("Saved") : busy() ? t("Saving…") : isText(field) ? t("Replace the current text") : t("Add to the list") }}</button>
                    }
                  </li>
                }
              </ul>
            }
          } @else { <p>{{ t("This request did not finish, so there is nothing to review.") }}</p> }
        }
      }
    </section>`,
  styles: `
    label { display:block; margin-block:.6rem .2rem } input:not([type=checkbox]),textarea,select { width:min(100%,42rem); max-width:100% } fieldset { min-width:0 }
    section,li { overflow-wrap:anywhere } button { margin: var(--space-2) var(--space-2) var(--space-2) 0; }
    .bp-launch fieldset { display:grid; gap: var(--space-1); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .bp-check { display:flex; gap: var(--space-2); align-items:flex-start; margin-block: var(--space-3); } .bp-check input { margin-top: .2rem; }
    .bp-jobs > li { display:flex; flex-wrap:wrap; align-items:center; gap: var(--space-2) var(--space-3); }
    .bp-job-title { font-weight: var(--weight-semibold); }
    .bp-status { padding: 0 var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-md); font-size: var(--text-sm); color: var(--color-text-muted); }
    .bp-status.is-done { border-color: var(--color-success); color: var(--color-success); }
    .bp-evidence { color: var(--color-text-muted); }
    .bp-rows { display:grid; gap: var(--space-4); margin: 0; padding: 0; list-style: none; }
    .bp-row { display:grid; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); }
    .bp-row.is-saved { border-color: var(--color-success); background: var(--color-surface-muted); } .bp-row > * { margin: 0; }
    .bp-current { color: var(--color-text-muted); font-size: var(--text-sm); }
    .bp-quote { display:grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border-inline-start: 3px solid var(--color-border-strong); background: var(--color-surface-muted); }
    .bp-quote-label { color: var(--color-text-muted); font-size: var(--text-sm); }
    .bp-empty { padding: var(--space-3) var(--space-4); border: 1px dashed var(--color-border-strong); border-radius: var(--radius-md); color: var(--color-text-muted); }
    .bp-row button { justify-self: start; }`,
})
export class BrandProfile implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(brandProfileTurkish, text) : text; }
  advice() { return modelRecommendation('research', this.uiLanguage()); }
  organizationId = 0; projectId = 0; private generation = 0;
  readonly loading = signal(true); readonly ready = signal(false); readonly busy = signal(false);
  readonly error = signal(''); readonly message = signal('');
  readonly name = signal(''); readonly canManage = signal(false);
  readonly revision = signal(0); readonly values = signal<Values>({});
  readonly fields = signal<Record<string, FieldInfo>>({});
  readonly jobs = signal<Job[]>([]); readonly viewId = signal(0);
  readonly crawls = signal<Crawl[]>([]); readonly models = signal<Model[]>([]); readonly accounts = signal<Account[]>([]);
  readonly modelId = signal(0);
  /** C22.1o: the last valid draft from `draftProposal`; shown only to owners/admins while idle. */
  private readonly proposalDraft = signal<Record<string, unknown> | null>(null);
  readonly proposalEstimateInput = computed(() => this.canManage() && !this.busy() ? this.proposalDraft() : null);
  private readonly edits = signal<Record<string, string>>({});
  private readonly saved = signal<Record<string, boolean>>({});
  readonly view = computed(() => this.jobs().find((job) => job.id === this.viewId()) ?? null);

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('AI-suggested brand profile')} — OrganicSEOOps`));
  }
  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId')); void this.load();
    });
    this.destroy.onDestroy(() => ++this.generation);
  }
  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  statusLabel(status: string) { return STATUS_LABELS[status] ?? 'Failed'; }
  fieldLabel(field: Field) { return FIELD_LABELS[field]; }
  safeUrl(value: string) {
    try { const url = new URL(value); return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : ''; }
    catch { return ''; }
  }
  matchingAccounts() { const model = this.models().find((row) => row.id === this.modelId()); return model ? this.accounts().filter((row) => row.provider_id === model.provider_id) : []; }
  isText(field: Field) { return this.fields()[field]?.kind === 'text'; }
  fieldsOf(out: Output) { return FIELDS.filter((field) => out.proposals.some((row) => row.field === field)); }
  rowsFor(out: Output, field: Field) {
    return out.proposals.map((proposal, index) => ({ proposal, index })).filter((row) => row.proposal.field === field);
  }
  droppedList(out: Output) { return Object.entries(out.dropped).filter(([, count]) => count > 0).map(([reason, count]) => ({ reason, count, label: DROP_LABELS[reason] ?? reason })); }
  currentText(field: Field) {
    const value = this.values()[this.fields()[field]?.configuration_field ?? ''];
    return Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : '';
  }
  private key(jobId: number, index: number) { return `${jobId}:${index}`; }
  draft(jobId: number, index: number, original: string) { return this.edits()[this.key(jobId, index)] ?? original; }
  edit(jobId: number, index: number, value: string) { this.edits.update((rows) => ({ ...rows, [this.key(jobId, index)]: value })); }
  isSaved(jobId: number, index: number) { return this.saved()[this.key(jobId, index)] === true; }

  private validJob(job: Job) {
    return job && Number.isSafeInteger(job.id) && job.id > 0 && typeof job.status === 'string' && typeof job.created_at === 'string'
      && (job.output === null || (typeof job.output === 'object' && Array.isArray(job.output.proposals)
        && job.output.proposals.every((row) => row && FIELDS.includes(row.field) && typeof row.value === 'string'
          && typeof row.source_url === 'string' && typeof row.quote === 'string')
        && job.output.evidence && typeof job.output.dropped === 'object' && job.output.dropped !== null));
  }
  private readConfiguration(raw: unknown): { revision: number; values: Values } | null {
    const body = raw as Record<string, unknown> | null;
    if (!body || body['project_id'] !== this.projectId || !Number.isSafeInteger(body['revision']) || Number(body['revision']) < 0) return null;
    const values: Values = {};
    for (const info of Object.values(this.fields())) {
      const value = body[info.configuration_field];
      if (info.kind === 'list' ? !Array.isArray(value) || !value.every((item) => typeof item === 'string') : typeof value !== 'string') return null;
      values[info.configuration_field] = value as string | string[];
    }
    return { revision: Number(body['revision']), values };
  }
  private firstShown(jobs: Job[]) { return jobs.find((job) => job.output)?.id ?? 0; }

  async load() {
    const generation = ++this.generation;
    this.loading.set(true); this.ready.set(false); this.busy.set(false); this.error.set(''); this.message.set('');
    this.name.set(''); this.canManage.set(false); this.jobs.set([]); this.viewId.set(0); this.crawls.set([]); this.models.set([]);
    this.accounts.set([]); this.modelId.set(0); this.proposalDraft.set(null); this.edits.set({}); this.saved.set({}); this.values.set({}); this.revision.set(0);
    try {
      const [context, proposals, research, jobList] = await Promise.all([
        this.api.projectOnboarding(this.organizationId, this.projectId), this.api.brandProfileProposals(this.organizationId, this.projectId),
        this.api.projectResearch(this.organizationId, this.projectId), this.api.jobs(this.organizationId, this.projectId)]);
      if (generation !== this.generation) return;
      const project = context.body['project'] as Record<string, unknown> | undefined;
      if (context.status !== 200 || project?.['id'] !== this.projectId || project['organization_id'] !== this.organizationId
          || typeof project['role'] !== 'string' || !['owner', 'admin', 'member', 'viewer'].includes(project['role'])
          || proposals.status !== 200 || proposals.body['project_id'] !== this.projectId
          || typeof proposals.body['fields'] !== 'object' || !proposals.body['fields'] || !Array.isArray(proposals.body['jobs'])) throw new Error();
      const infos = proposals.body['fields'] as Record<string, FieldInfo>;
      if (!FIELDS.every((field) => infos[field] && typeof infos[field].configuration_field === 'string'
          && (infos[field].kind === 'list' || infos[field].kind === 'text'))) throw new Error();
      this.fields.set(infos);
      const configuration = this.readConfiguration(context.body['configuration']);
      const rows = proposals.body['jobs'] as Job[];
      if (!configuration || !rows.every((row) => this.validJob(row))) throw new Error();
      this.name.set(String(project['name'])); this.canManage.set(['owner', 'admin'].includes(project['role']));
      this.revision.set(configuration.revision); this.values.set(configuration.values);
      this.jobs.set(rows); this.viewId.set(this.firstShown(rows));
      if (research.status === 200 && research.body['project_id'] === this.projectId && Array.isArray(research.body['models']) && Array.isArray(research.body['accounts'])) {
        this.models.set((research.body['models'] as Model[]).filter((row) => row && Number.isSafeInteger(row.id) && row.id > 0 && Number.isSafeInteger(row.provider_id)
          && typeof row.name === 'string' && !!row.name.trim() && row.access_tier === 'standard' && row.price_known === true));
        this.accounts.set((research.body['accounts'] as Account[]).filter((row) => row && Number.isSafeInteger(row.id) && row.id > 0
          && Number.isSafeInteger(row.provider_id) && typeof row.label === 'string' && typeof row.source === 'string'));
      }
      if (jobList.status === 200 && Array.isArray(jobList.body['jobs'])) {
        this.crawls.set((jobList.body['jobs'] as Record<string, unknown>[]).filter((row) => row && row['handler'] === 'crawl_site' && row['project_id'] === this.projectId
          && ['succeeded', 'partially_succeeded'].includes(String(row['status'])) && Number.isSafeInteger(row['id']) && typeof row['created_at'] === 'string')
          .map((row) => ({ id: Number(row['id']), status: String(row['status']), created_at: String(row['created_at']) })));
      }
      this.ready.set(true);
    } catch { if (generation === this.generation) this.error.set('The brand profile context is unavailable or access was revoked.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }

  async refresh() {
    if (this.busy()) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try {
      const result = await this.api.brandProfileProposals(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      if (!this.useJobs(result.status === 200 ? result.body : null)) throw new Error();
    } catch { if (generation === this.generation) this.error.set('The brand profile context is unavailable or access was revoked.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
  private useJobs(body: Record<string, unknown> | null) {
    const rows = body?.['jobs'] as Job[] | undefined;
    if (!body || body['project_id'] !== this.projectId || !Array.isArray(rows) || !rows.every((row) => this.validJob(row))) return false;
    this.jobs.set(rows); if (!this.view()?.output) this.viewId.set(this.firstShown(rows)); return true;
  }

  /** C22.1o: `ask()`'s checks and the exact body it sends after its `idempotency_key`; `null` where it refuses. */
  private proposalRequest(form: HTMLFormElement) {
    const input = new FormData(form);
    const crawl = this.crawls().find((row) => row.id === Number(input.get('crawl_job_id')));
    const model = this.models().find((row) => row.id === Number(input.get('model_id')));
    const account = this.matchingAccounts().find((row) => row.id === Number(input.get('account_id')));
    const tokens = Number(input.get('max_output_tokens'));
    if (!crawl || !model || !account || !Number.isSafeInteger(tokens) || tokens < 256 || tokens > 8192
        || (model.max_output_tokens !== null && tokens > model.max_output_tokens) || input.get('ai_processing_permission') !== 'on') return null;
    return { crawl_job_id: crawl.id, ai_processing_permission: true, model_id: model.id, account_id: account.id,
      max_output_tokens: tokens, max_cost_usd: String(input.get('max_cost_usd')).trim() };
  }
  /** Form-level `change`, read after the next render (a model change re-renders the accounts); `checkValidity()` only.
   *  Skipped while busy: the disabled fieldset drops its fields. `null` for a cost ceiling `_max_cost` refuses. */
  draftProposal(event: Event) {
    const form = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (generation !== this.generation) return;
      const request = !this.busy() && form.isConnected && this.canManage() && form.checkValidity() ? this.proposalRequest(form) : null;
      this.proposalDraft.set(request && aiCostCeiling(request.max_cost_usd) ? request : null);
    });
  }

  async ask(event: SubmitEvent) {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement;
    if (!this.canManage() || this.busy() || !form.reportValidity()) return;
    const data = this.proposalRequest(form);
    if (!data) {
      this.error.set(''); this.message.set('Choose a crawl, a model, its account, a 256–8,192 token ceiling and a cost ceiling, and allow AI processing.'); return;
    }
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      const result = await this.api.brandProfileProposals(this.organizationId, this.projectId, {
        idempotency_key: crypto.randomUUID().replaceAll('-', ''), ...data });
      if (generation !== this.generation) return;
      if (result.status === 429) { this.message.set('The AI allowance is unavailable right now.'); return; }
      if (result.status !== 202 || !this.useJobs(result.body)) { this.message.set('The request was not queued. Choose a finished crawl with page text, an eligible model and a bounded budget; only one request runs at a time.'); return; }
      // C22.1q: the form keeps its values after a 202, so the draft stays and the line returns, refetched, once idle.
      this.message.set('Request queued. Refresh the requests to check whether it finished; nothing is replayed automatically.');
    } catch { if (generation === this.generation) this.message.set('The request was not queued. Choose a finished crawl with page text, an eligible model and a bounded budget; only one request runs at a time.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }

  async accept(jobId: number, index: number, proposal: Proposal) {
    const info = this.fields()[proposal.field];
    if (!this.canManage() || this.busy() || !info || this.isSaved(jobId, index)) return;
    const value = this.draft(jobId, index, proposal.value).trim(); const text = info.kind === 'text';
    this.error.set(''); this.message.set('');
    if (!value || Array.from(value).length > (text ? TEXT_LIMIT : LIST_LIMIT) || /[\u0000-\u001f\u007f]/.test(value)) {
      this.message.set(text ? 'Enter a value of 1–2,000 characters without control characters.' : 'Enter a value of 1–240 characters without control characters.'); return;
    }
    const current = this.values()[info.configuration_field];
    if (Array.isArray(current) && current.some((item) => item.toLowerCase() === value.toLowerCase())) { this.message.set('This value is already in the profile.'); return; }
    const change = Array.isArray(current) ? [...current, value] : value;
    const generation = this.generation; this.busy.set(true);
    try {
      const result = await this.api.updateProjectOnboarding(this.organizationId, this.projectId,
        { revision: this.revision(), [info.configuration_field]: change });
      if (generation !== this.generation) return;
      const updated = this.readConfiguration(result.body['configuration']);
      if (result.status === 409 && updated) {
        this.revision.set(updated.revision); this.values.set(updated.values);
        this.message.set('The setup changed in another session. The latest saved version is loaded; review it and accept again.'); return;
      }
      if (result.status !== 200 || !updated) { this.message.set('The value was not saved. Check it and try again.'); return; }
      this.revision.set(updated.revision); this.values.set(updated.values);
      this.saved.update((rows) => ({ ...rows, [this.key(jobId, index)]: true }));
      this.message.set('Saved to the project profile.');
    } catch { if (generation === this.generation) this.message.set('The save outcome is unknown. Refresh before trying again; a completed save shows as a new revision.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}
