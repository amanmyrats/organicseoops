import { reviewedText } from '../translation-review';
import { Title } from '@angular/platform-browser';
import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { modelRecommendation } from '../model-recommendations';
import { DomainMetrics } from './domain-metrics';
import { UsageEstimateLine, aiCostCeiling } from './usage-forecast';

type Example = { keyword_id: number; keyword: string; rank_group: number };
type Candidate = { domain: string; keywords_present: number; keywords_sampled: number; presence_pct: string | null; best_rank_group: number;
  average_rank_group: string | null; example_keywords: Example[] };
type Listing = { reason: string | null; window_days: number; min_sampled_keywords: number; keywords_tracked: number; keywords_sampled: number;
  keywords_without_sample: number; keywords_with_stale_sample: number; excluded_as_own: number; excluded_already_configured: number;
  candidates: Candidate[]; candidates_total: number; truncated: boolean };
type Verdict = { domain: string; verdict: string; type: string; reason: string };
type Output = { state: string; evidence_digest: string; domains: string[]; keywords_sampled: number; returned_rows: number;
  dropped: Record<string, number>; not_returned: string[]; verdicts: Verdict[] };
type Job = { id: number; status: string; error_category: string; actor: string; created_at: string; evidence_digest: string | null; output: Output | null };
type Current = { evidence_digest: string | null; domains: string[]; profile_configured: boolean };
type Model = { id: number; provider_id: number; name: string; access_tier: string; max_output_tokens: number | null; price_known: boolean };
type Account = { id: number; provider_id: number; label: string; source: string };

const VERDICT_LABELS: Record<string, string> = { same_business: 'Looks like the same kind of business',
  different_business: 'Looks like a different kind of business', unclear: 'Unclear from the stored data' };
const TYPE_LABELS: Record<string, string> = { direct_competitor: 'Direct competitor', publisher: 'Publisher',
  marketplace_or_directory: 'Marketplace or directory', other: 'Other' };
const STATUS_LABELS: Record<string, string> = { queued: 'Queued', running: 'Running', waiting_provider: 'Waiting for the provider',
  succeeded: 'Finished', failed: 'Failed', cancelled: 'Cancelled', partially_succeeded: 'Partly finished' };
const DROP_LABELS: Record<string, string> = { invalid_row: 'malformed row', unknown_domain: 'site not sent', duplicate: 'duplicate',
  invalid_reason: 'unusable note', inconsistent: 'verdict and type disagree' };
const ORIGIN_LIMIT = 50;
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const competitorSuggestionsTurkish: Record<string, string> = {
  'Competitor suggestions': 'Rakip önerileri',
  'Project setup': 'Proje kurulumu',
  'Project evidence': 'Proje kanıtları',
  'Rank tracking': 'Sıralama takibi',
  'These are sites that repeat in the returned top 10 of your tracked keywords, taken from the newest stored search-result sample of each keyword. They are not confirmed competitors: a publisher, marketplace or directory can appear here. Nothing is added until an owner or admin adds it.': 'Bunlar, izlediğiniz anahtar kelimelerin döndürülen ilk 10 sonucunda tekrar eden sitelerdir; her anahtar kelimenin en yeni kayıtlı arama sonucu örneğinden alınır. Doğrulanmış rakipler değildir: yayıncı, pazar yeri veya dizin de burada çıkabilir. Sahip veya yönetici ekleyene kadar hiçbir şey eklenmez.',
  'Loading the competitor suggestions.': 'Rakip önerileri yükleniyor.',
  'The competitor suggestions are unavailable or access was revoked.': 'Rakip önerileri kullanılamıyor veya erişim iptal edildi.',
  'Active project': 'Aktif proje',
  'Setup revision': 'Kurulum revizyonu',
  'Evidence': 'Kanıt',
  'Tracked keywords': 'İzlenen anahtar kelimeler',
  'with a recent sample': 'güncel örneği olan',
  'without a sample': 'örneği olmayan',
  'with only an old sample': 'yalnızca eski örneği olan',
  'Left out because the site is yours:': 'Site size ait olduğu için çıkarılan:',
  'Left out because it is already a competitor origin:': 'Zaten rakip kaynağı olduğu için çıkarılan:',
  'Samples count when they are at most': 'Örnekler en fazla şu kadar günlükse sayılır:',
  'days old.': 'gün.',
  'No tracked keyword has a recent stored search-result sample, so no site can be proposed. Run rank tracking first.': 'Hiçbir izlenen anahtar kelimenin güncel kayıtlı arama sonucu örneği yok, bu yüzden site önerilemez. Önce sıralama takibini çalıştırın.',
  'Too few tracked keywords have a recent sample, so no site is proposed yet. At least this many are needed:': 'Güncel örneği olan izlenen anahtar kelime sayısı çok az, bu yüzden henüz site önerilmiyor. En az şu kadar gerekir:',
  'No site appears in the returned top 10 of two or more tracked keywords. That is a valid result, not an all-clear.': 'Hiçbir site, iki veya daha fazla izlenen anahtar kelimenin döndürülen ilk 10 sonucunda yer almıyor. Bu geçerli bir sonuçtur, "sorun yok" anlamına gelmez.',
  'No suggestion could be read for this reason.': 'Bu nedenle öneri okunamadı.',
  'Sites that repeat in your tracked keywords': 'İzlediğiniz anahtar kelimelerde tekrar eden siteler',
  'Showing the first': 'İlk',
  'of': '/',
  'sites; the list is capped.': 'site gösteriliyor; liste sınırlıdır.',
  'In the top 10 for': 'İlk 10’da yer aldığı anahtar kelime sayısı:',
  'sampled keywords': 'örneklenen anahtar kelime',
  'Best position': 'En iyi sıra',
  'Average best position': 'Ortalama en iyi sıra',
  'Example keywords': 'Örnek anahtar kelimeler',
  'position': 'sıra',
  'Same-business check': 'Aynı iş kolu kontrolü',
  'AI note, not verified:': 'Yapay zekâ notu, doğrulanmadı:',
  'Not returned by the model for this site.': 'Model bu site için bir sonuç döndürmedi.',
  'Not checked: only the first sites of the list are sent to the model.': 'Kontrol edilmedi: modele yalnızca listenin ilk siteleri gönderilir.',
  'Add as competitor': 'Rakip olarak ekle',
  'Adding…': 'Ekleniyor…',
  'Only an owner or admin can add a competitor. You can read the suggestions here.': 'Yalnızca sahip veya yönetici rakip ekleyebilir. Önerileri burada okuyabilirsiniz.',
  'Added as a competitor origin:': 'Rakip kaynağı olarak eklendi:',
  'The list and the checks were reloaded: the site now counts as configured, so earlier check results were made for an older candidate list.': 'Liste ve kontroller yeniden yüklendi: site artık yapılandırılmış sayılıyor, bu yüzden önceki kontrol sonuçları eski bir aday listesi için yapılmıştı.',
  'This site is already a competitor origin or one of your own origins.': 'Bu site zaten bir rakip kaynağı veya sizin kaynaklarınızdan biri.',
  'This site name cannot be added as an origin.': 'Bu site adı kaynak olarak eklenemez.',
  'The project already has the maximum of 50 competitor origins. Remove one in the advanced settings first.': 'Projede zaten en fazla sayıda (50) rakip kaynağı var. Önce gelişmiş ayarlardan birini kaldırın.',
  'The setup changed in another session. The latest saved version is loaded; review it and add again.': 'Kurulum başka bir oturumda değişti. En son kaydedilen sürüm yüklendi; inceleyin ve yeniden ekleyin.',
  'The competitor was not saved. Check the setup and try again.': 'Rakip kaydedilmedi. Kurulumu kontrol edip yeniden deneyin.',
  'The save outcome is unknown. Refresh before trying again; a completed save shows as a new revision.': 'Kaydetme sonucu bilinmiyor. Yeniden denemeden önce yenileyin; tamamlanmış bir kayıt yeni bir revizyon olarak görünür.',
  'Ask the AI to compare these sites with your project': 'Yapay zekâdan bu siteleri projenizle karşılaştırmasını isteyin',
  'Model (structured output, standard access)': 'Model (yapılandırılmış çıktı, standart erişim)',
  'Choose a model': 'Bir model seçin',
  'Matching account': 'Eşleşen hesap',
  'Choose an account': 'Bir hesap seçin',
  'Output-token ceiling (256–4,096)': 'Çıktı tokeni üst sınırı (256–4.096)',
  'Maximum cost in USD (an estimated ceiling, not an invoice)': 'USD cinsinden azami maliyet (tahmini üst sınır, fatura değil)',
  'I allow the candidate sites with their stored search counts and example keywords, and my brand names, locations, service areas, topics, offer and audience, to be sent to this model. No page is fetched.': 'Aday siteleri kayıtlı arama sayıları ve örnek anahtar kelimeleriyle, ayrıca marka adlarımı, konumlarımı, hizmet bölgelerimi, konularımı, teklifimi ve hedef kitlemi bu modele göndermeye izin veriyorum. Hiçbir sayfa getirilmez.',
  'Run the check (uses one AI unit)': 'Kontrolü çalıştırın (bir yapay zekâ birimi kullanır)',
  'Asking…': 'İsteniyor…',
  'There are no current candidate sites to check.': 'Kontrol edilecek güncel aday site yok.',
  'Set an offer, audience or seed topics in the advanced settings first: the check compares each site with them.': 'Önce gelişmiş ayarlarda bir teklif, hedef kitle veya çekirdek konular belirleyin: kontrol her siteyi bunlarla karşılaştırır.',
  'No eligible model or matching account is available. Configure a priced standard-access model with an account first.': 'Uygun model veya eşleşen hesap yok. Önce hesabı olan, fiyatı belirli standart erişimli bir model yapılandırın.',
  'Only an owner, admin or member can run the check. You can read results here.': 'Kontrolü yalnızca sahip, yönetici veya üye çalıştırabilir. Sonuçları burada okuyabilirsiniz.',
  'Choose a model, its account, a 256–4,096 token ceiling and a cost ceiling, and allow AI processing.': 'Bir model, hesabı, 256–4.096 token üst sınırı ve bir maliyet üst sınırı seçin ve yapay zekâ işlemeye izin verin.',
  'Request queued. Refresh the checks to see whether it finished; nothing is replayed automatically.': 'İstek sıraya alındı. Bitip bitmediğini görmek için kontrolleri yenileyin; hiçbir şey otomatik olarak yeniden oynatılmaz.',
  'The check was not queued. It needs current candidate sites, a configured offer, audience or topics, an eligible model and a bounded budget; only one check runs at a time.': 'Kontrol sıraya alınmadı. Güncel aday siteler, yapılandırılmış bir teklif, hedef kitle veya konular, uygun bir model ve sınırlı bir bütçe gerekir; aynı anda yalnızca bir kontrol çalışır.',
  'The AI allowance is unavailable right now.': 'Yapay zekâ hakkı şu anda kullanılamıyor.',
  'Same-business checks': 'Aynı iş kolu kontrolleri',
  'No check yet.': 'Henüz kontrol yok.',
  'Check': 'Kontrol',
  'by you': 'sizden',
  'by another member': 'başka bir üyeden',
  'Show results': 'Sonuçları göster',
  'Refresh checks': 'Kontrolleri yenileyin',
  'Queued': 'Sırada',
  'Running': 'Çalışıyor',
  'Waiting for the provider': 'Sağlayıcı bekleniyor',
  'Finished': 'Tamamlandı',
  'Failed': 'Başarısız',
  'Cancelled': 'İptal edildi',
  'Partly finished': 'Kısmen tamamlandı',
  'This check did not finish, so there are no results to read.': 'Bu kontrol tamamlanmadı; okunacak sonuç yok.',
  'The candidate list or your saved profile changed after this check was queued, so it was cancelled unsent. Run it again.': 'Aday listesi veya kayıtlı profiliniz bu kontrol sıraya alındıktan sonra değişti, bu yüzden gönderilmeden iptal edildi. Yeniden çalıştırın.',
  'Results of check': 'Şu kontrolün sonuçları:',
  'These results were made for an older candidate list, so they are not applied to the sites above. Run a new check to apply them.': 'Bu sonuçlar eski bir aday listesi için yapıldı, bu yüzden yukarıdaki sitelere uygulanmaz. Uygulamak için yeni bir kontrol çalıştırın.',
  'These results match the current candidate list.': 'Bu sonuçlar güncel aday listesiyle eşleşiyor.',
  'Sites sent': 'Gönderilen site',
  'Rows returned by the model': 'Modelin döndürdüğü satırlar',
  'kept after checks': 'kontrollerden sonra tutulan',
  'Rows dropped by the checks:': 'Kontrollerin eledikleri:',
  'Sites without a result:': 'Sonucu olmayan siteler:',
  'No row survived the checks. That is a valid result.': 'Hiçbir satır kontrolleri geçemedi. Bu geçerli bir sonuçtur.',
  'Looks like the same kind of business': 'Aynı türde bir işletmeye benziyor',
  'Looks like a different kind of business': 'Farklı türde bir işletmeye benziyor',
  'Unclear from the stored data': 'Kayıtlı verilerden belirsiz',
  'Direct competitor': 'Doğrudan rakip',
  'Publisher': 'Yayıncı',
  'Marketplace or directory': 'Pazar yeri veya dizin',
  'Other': 'Diğer',
  'malformed row': 'hatalı satır', 'site not sent': 'site gönderilmedi', 'duplicate': 'yinelenen', 'unusable note': 'kullanılamaz not',
  'verdict and type disagree': 'karar ve tür çelişiyor',
};

@Component({
  selector: 'app-competitor-suggestions', imports: [RouterLink, DomainMetrics, UsageEstimateLine],
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-panel" aria-labelledby="competitor-suggestions-title">
      <h1 id="competitor-suggestions-title">{{ t("Competitor suggestions") }}</h1>
      <p class="page-context-links"><a [routerLink]="['/app/onboarding', organizationId, projectId]">{{ t("Project setup") }}</a> ·
        <a [routerLink]="['/app/rank-tracking', organizationId, projectId]">{{ t("Rank tracking") }}</a> ·
        <a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Project evidence") }}</a></p>
      <p>{{ t("These are sites that repeat in the returned top 10 of your tracked keywords, taken from the newest stored search-result sample of each keyword. They are not confirmed competitors: a publisher, marketplace or directory can appear here. Nothing is added until an owner or admin adds it.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the competitor suggestions.") }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" class="cs-message">{{ t(message()) }}</p> }
      @if (added()) { <p role="status" class="cs-message">{{ t("Added as a competitor origin:") }} <span lang="">{{ added() }}</span>. {{ t("The list and the checks were reloaded: the site now counts as configured, so earlier check results were made for an older candidate list.") }}</p> }
      @if (ready() && listing(); as list) {
        <p>{{ t("Active project") }}: <span lang="">{{ name() }}</span> (<span lang="en">{{ organizationId }}/{{ projectId }}</span>) · {{ t("Setup revision") }} <span lang="en">{{ revision() }}</span></p>
        <p class="cs-evidence">{{ t("Evidence") }}: {{ t("Tracked keywords") }} <span lang="en">{{ list.keywords_tracked }}</span> ·
          <span lang="en">{{ list.keywords_sampled }}</span> {{ t("with a recent sample") }} ·
          <span lang="en">{{ list.keywords_without_sample }}</span> {{ t("without a sample") }} ·
          <span lang="en">{{ list.keywords_with_stale_sample }}</span> {{ t("with only an old sample") }}.
          {{ t("Samples count when they are at most") }} <span lang="en">{{ list.window_days }}</span> {{ t("days old.") }}
          {{ t("Left out because the site is yours:") }} <span lang="en">{{ list.excluded_as_own }}</span> ·
          {{ t("Left out because it is already a competitor origin:") }} <span lang="en">{{ list.excluded_already_configured }}</span></p>

        <h2>{{ t("Sites that repeat in your tracked keywords") }}</h2>
        @if (!list.candidates.length) {
          <p class="cs-empty">
            @switch (list.reason) {
              @case ('no_recent_samples') { {{ t("No tracked keyword has a recent stored search-result sample, so no site can be proposed. Run rank tracking first.") }} }
              @case ('too_few_sampled_keywords') { {{ t("Too few tracked keywords have a recent sample, so no site is proposed yet. At least this many are needed:") }} <span lang="en">{{ list.min_sampled_keywords }}</span> }
              @case ('no_site_in_two_keywords') { {{ t("No site appears in the returned top 10 of two or more tracked keywords. That is a valid result, not an all-clear.") }} }
              @default { {{ t("No suggestion could be read for this reason.") }} }
            }
          </p>
        } @else {
          @if (list.truncated) { <p class="field-help">{{ t("Showing the first") }} <span lang="en">{{ list.candidates.length }}</span> {{ t("of") }} <span lang="en">{{ list.candidates_total }}</span> {{ t("sites; the list is capped.") }}</p> }
          @if (!canManage()) { <p>{{ t("Only an owner or admin can add a competitor. You can read the suggestions here.") }}</p> }
          <ul class="cs-rows">
            @for (row of list.candidates; track row.domain) {
              <li class="cs-row">
                <h3 class="cs-domain" lang="">{{ row.domain }}</h3>
                <p>{{ t("In the top 10 for") }} <span lang="en">{{ row.keywords_present }}</span> {{ t("of") }} <span lang="en">{{ row.keywords_sampled }}</span> {{ t("sampled keywords") }}
                  (<span lang="en">{{ row.presence_pct ?? '—' }}%</span>) · {{ t("Best position") }} <span lang="en">{{ row.best_rank_group }}</span> ·
                  {{ t("Average best position") }} <span lang="en">{{ row.average_rank_group ?? '—' }}</span></p>
                <p class="cs-examples">{{ t("Example keywords") }}:
                  @for (example of row.example_keywords; track example.keyword_id; let last = $last) { <span lang="">{{ example.keyword }}</span> ({{ t("position") }} <span lang="en">{{ example.rank_group }}</span>){{ last ? '' : ', ' }} }</p>
                @if (shownIsCurrent()) {
                  @if (verdictFor(row.domain); as found) {
                    <p class="cs-verdict">{{ t("Same-business check") }}: <strong>{{ t(verdictLabel(found.verdict)) }}</strong> · {{ t(typeLabel(found.type)) }}<br />
                      {{ t("AI note, not verified:") }} <span lang="">{{ found.reason }}</span></p>
                  } @else if (wasSent(row.domain)) { <p class="cs-verdict">{{ t("Same-business check") }}: {{ t("Not returned by the model for this site.") }}</p> }
                  @else { <p class="cs-verdict">{{ t("Same-business check") }}: {{ t("Not checked: only the first sites of the list are sent to the model.") }}</p> }
                }
                @if (canManage()) {
                  <button type="button" [disabled]="busy()" (click)="add(row)">{{ busy() ? t("Adding…") : t("Add as competitor") }}</button>
                }
              </li>
            }
          </ul>
        }

        <h2>{{ t("Same-business checks") }}</h2>
        @if (canLaunch()) {
          @if (!current()?.domains?.length) { <p class="cs-empty">{{ t("There are no current candidate sites to check.") }}</p> }
          @else if (!current()?.profile_configured) { <p class="cs-empty">{{ t("Set an offer, audience or seed topics in the advanced settings first: the check compares each site with them.") }}</p> }
          @else if (!models().length || !accounts().length) { <p class="cs-empty">{{ t("No eligible model or matching account is available. Configure a priced standard-access model with an account first.") }}</p> }
          @else {
            <form class="cs-launch" (submit)="ask($event)" (change)="draftCheck($event)">
              <fieldset [disabled]="busy()"><legend>{{ t("Ask the AI to compare these sites with your project") }}</legend>
                <label for="cs-model">{{ t("Model (structured output, standard access)") }}</label>
                <select id="cs-model" name="model_id" required aria-describedby="cs-model-help" (change)="modelId.set(+$any($event.target).value)">
                  <option value="">{{ t("Choose a model") }}</option>
                  @for (row of models(); track row.id) { <option lang="" [value]="row.id">{{ row.name }}</option> }
                </select>
                <p class="field-help" id="cs-model-help">{{ advice() }}</p>
                <label for="cs-account">{{ t("Matching account") }}</label>
                <select id="cs-account" name="account_id" required>
                  <option value="">{{ t("Choose an account") }}</option>
                  @for (row of matchingAccounts(); track row.id) { <option lang="" [value]="row.id">{{ row.label }} ({{ row.source }})</option> }
                </select>
                <label for="cs-tokens">{{ t("Output-token ceiling (256–4,096)") }}</label>
                <input id="cs-tokens" name="max_output_tokens" type="number" min="256" max="4096" step="1" value="1024" required />
                <label for="cs-cost">{{ t("Maximum cost in USD (an estimated ceiling, not an invoice)") }}</label>
                <input id="cs-cost" name="max_cost_usd" inputmode="decimal" maxlength="10" required />
                <label class="cs-check"><input name="ai_processing_permission" type="checkbox" required />
                  <span>{{ t("I allow the candidate sites with their stored search counts and example keywords, and my brand names, locations, service areas, topics, offer and audience, to be sent to this model. No page is fetched.") }}</span></label>
                <div id="cs-usage-check">
                  <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                    handler="check_competitor_candidates" [jobInput]="checkEstimateInput()" />
                </div>
                <button type="submit" aria-describedby="cs-usage-check">{{ busy() ? t("Asking…") : t("Run the check (uses one AI unit)") }}</button>
              </fieldset>
            </form>
          }
        } @else { <p>{{ t("Only an owner, admin or member can run the check. You can read results here.") }}</p> }

        <ul class="record-list cs-jobs">
          @for (job of jobs(); track job.id) {
            <li>
              <span class="cs-job-title">{{ t("Check") }} <span lang="en">{{ job.id }}</span></span>
              <span class="cs-status" [class.is-done]="job.status === 'succeeded'">{{ t(statusLabel(job.status)) }}</span>
              · <span lang="en">{{ job.created_at }}</span> · {{ job.actor === 'you' ? t("by you") : t("by another member") }}
              @if (job.output) { <button type="button" class="button-secondary" [attr.aria-pressed]="job.id === viewId()" (click)="viewId.set(job.id)">{{ t("Show results") }}</button> }
            </li>
          } @empty { <li>{{ t("No check yet.") }}</li> }
        </ul>
        <button type="button" class="button-secondary" [disabled]="busy()" (click)="refreshChecks()">{{ t("Refresh checks") }}</button>

        @if (view(); as job) {
          @if (job.output; as out) {
            <h3>{{ t("Results of check") }} <span lang="en">{{ job.id }}</span></h3>
            @if (shownIsCurrent()) { <p class="field-help">{{ t("These results match the current candidate list.") }}</p> }
            @else { <p class="cs-stale" role="note">{{ t("These results were made for an older candidate list, so they are not applied to the sites above. Run a new check to apply them.") }}</p> }
            <p class="cs-evidence">{{ t("Sites sent") }} <span lang="en">{{ out.domains.length }}</span> · {{ t("Rows returned by the model") }} <span lang="en">{{ out.returned_rows }}</span> →
              <span lang="en">{{ out.verdicts.length }}</span> {{ t("kept after checks") }}.</p>
            @if (droppedList(out).length) { <p class="field-help">{{ t("Rows dropped by the checks:") }}
              @for (item of droppedList(out); track item.reason; let last = $last) { <span lang="en">{{ item.count }}</span> {{ t(item.label) }}{{ last ? '' : ', ' }} }</p> }
            @if (out.not_returned.length) { <p class="field-help">{{ t("Sites without a result:") }}
              @for (domain of out.not_returned; track domain; let last = $last) { <span lang="">{{ domain }}</span>{{ last ? '' : ', ' }} }</p> }
            @if (!out.verdicts.length) { <p class="cs-empty">{{ t("No row survived the checks. That is a valid result.") }}</p> }
            <ul class="cs-rows">
              @for (item of out.verdicts; track item.domain) {
                <li class="cs-row">
                  <h4 class="cs-domain" lang="">{{ item.domain }}</h4>
                  <p><strong>{{ t(verdictLabel(item.verdict)) }}</strong> · {{ t(typeLabel(item.type)) }}</p>
                  <p>{{ t("AI note, not verified:") }} <span lang="">{{ item.reason }}</span></p>
                </li>
              }
            </ul>
          } @else if (job.error_category === 'proposal_selection_changed') { <p>{{ t("The candidate list or your saved profile changed after this check was queued, so it was cancelled unsent. Run it again.") }}</p> }
          @else { <p>{{ t("This check did not finish, so there are no results to read.") }}</p> }
        }
        <app-domain-metrics [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" />
      }
    </section>`,
  styles: `
    label { display:block; margin-block:.6rem .2rem } input:not([type=checkbox]),textarea,select { width:min(100%,42rem); max-width:100% } fieldset { min-width:0 }
    section,li { overflow-wrap:anywhere } button { margin: var(--space-2) var(--space-2) var(--space-2) 0; }
    .cs-launch fieldset { display:grid; gap: var(--space-1); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .cs-check { display:flex; gap: var(--space-2); align-items:flex-start; margin-block: var(--space-3); } .cs-check input { margin-top: .2rem; }
    .cs-jobs > li { display:flex; flex-wrap:wrap; align-items:center; gap: var(--space-2) var(--space-3); }
    .cs-job-title { font-weight: var(--weight-semibold); }
    .cs-status { padding: 0 var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-md); font-size: var(--text-sm); color: var(--color-text-muted); }
    .cs-status.is-done { border-color: var(--color-success); color: var(--color-success); }
    .cs-evidence { color: var(--color-text-muted); }
    .cs-rows { display:grid; gap: var(--space-4); margin: 0; padding: 0; list-style: none; }
    .cs-row { display:grid; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); } .cs-row > * { margin: 0; }
    .cs-domain { font-size: var(--text-lg); }
    .cs-verdict { padding: var(--space-2) var(--space-3); border-inline-start: 3px solid var(--color-border-strong); background: var(--color-surface-muted); }
    .cs-stale { padding: var(--space-3) var(--space-4); border: 1px solid var(--color-warning); border-radius: var(--radius-md); }
    .cs-empty { padding: var(--space-3) var(--space-4); border: 1px dashed var(--color-border-strong); border-radius: var(--radius-md); color: var(--color-text-muted); }
    .cs-row button { justify-self: start; }`,
})
export class CompetitorSuggestions implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(competitorSuggestionsTurkish, text) : text; }
  advice() { return modelRecommendation('research', this.uiLanguage()); }
  organizationId = 0; projectId = 0; private generation = 0;
  readonly loading = signal(true); readonly ready = signal(false); readonly busy = signal(false);
  readonly error = signal(''); readonly message = signal(''); readonly added = signal('');
  readonly name = signal(''); readonly role = signal('');
  readonly canManage = computed(() => ['owner', 'admin'].includes(this.role()));
  readonly canLaunch = computed(() => ['owner', 'admin', 'member'].includes(this.role()));
  readonly revision = signal(0); readonly origins = signal<string[]>([]);
  readonly listing = signal<Listing | null>(null); readonly current = signal<Current | null>(null);
  readonly jobs = signal<Job[]>([]); readonly viewId = signal(0);
  readonly models = signal<Model[]>([]); readonly accounts = signal<Account[]>([]); readonly modelId = signal(0);
  /** The launch form's own `@if` conditions; a form re-created blank must not keep an earlier draft. */
  readonly formShown = computed(() => this.canLaunch() && !!this.current()?.domains?.length && !!this.current()?.profile_configured
    && !!this.models().length && !!this.accounts().length);
  /** C22.1p: the last valid draft from `draftCheck`; shown only while the form is shown and idle. */
  private readonly checkDraft = signal<Record<string, unknown> | null>(null);
  readonly checkEstimateInput = computed(() => this.formShown() && !this.busy() ? this.checkDraft() : null);
  readonly view =computed(() => this.jobs().find((job) => job.id === this.viewId()) ?? null);
  readonly shownIsCurrent = computed(() => {
    const out = this.view()?.output; const digest = this.current()?.evidence_digest;
    return !!out && typeof digest === 'string' && out.evidence_digest === digest;
  });

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Competitor suggestions')} — OrganicSEOOps`));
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
  verdictLabel(verdict: string) { return VERDICT_LABELS[verdict] ?? VERDICT_LABELS['unclear']; }
  typeLabel(type: string) { return TYPE_LABELS[type] ?? TYPE_LABELS['other']; }
  matchingAccounts() { const model = this.models().find((row) => row.id === this.modelId()); return model ? this.accounts().filter((row) => row.provider_id === model.provider_id) : []; }
  droppedList(out: Output) { return Object.entries(out.dropped).filter(([, count]) => count > 0).map(([reason, count]) => ({ reason, count, label: DROP_LABELS[reason] ?? reason })); }
  /** The site for a domain or origin: lower case, no trailing dot, `www.` is the bare host (the server's share-of-voice rule). */
  siteOf(value: string) {
    try {
      const host = new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase().replace(/\.$/, '');
      return host.startsWith('www.') && host.slice(4).includes('.') ? host.slice(4) : host;
    } catch { return ''; }
  }
  verdictFor(domain: string) { return this.view()?.output?.verdicts.find((row) => row.domain === domain) ?? null; }
  wasSent(domain: string) { return !!this.view()?.output?.domains.includes(domain); }

  private isInt(value: unknown) { return Number.isSafeInteger(value) && Number(value) >= 0; }
  private readListing(raw: Record<string, unknown> | null): Listing | null {
    if (!raw || raw['project_id'] !== this.projectId || !Array.isArray(raw['candidates'])) return null;
    const numbers = ['window_days', 'min_sampled_keywords', 'keywords_tracked', 'keywords_sampled', 'keywords_without_sample',
      'keywords_with_stale_sample', 'excluded_as_own', 'excluded_already_configured', 'candidates_total'];
    if (!numbers.every((key) => this.isInt(raw[key])) || typeof raw['truncated'] !== 'boolean'
        || (raw['reason'] !== null && typeof raw['reason'] !== 'string')) return null;
    const candidates = raw['candidates'] as Candidate[];
    const valid = candidates.every((row) => row && typeof row.domain === 'string' && !!row.domain && this.isInt(row.keywords_present)
      && this.isInt(row.keywords_sampled) && this.isInt(row.best_rank_group) && (row.presence_pct === null || typeof row.presence_pct === 'string')
      && (row.average_rank_group === null || typeof row.average_rank_group === 'string') && Array.isArray(row.example_keywords)
      && row.example_keywords.every((item) => item && typeof item.keyword === 'string' && this.isInt(item.keyword_id) && this.isInt(item.rank_group)));
    return valid ? raw as unknown as Listing : null;
  }
  private validJob(job: Job) {
    const out = job?.output;
    return !!job && Number.isSafeInteger(job.id) && job.id > 0 && typeof job.status === 'string' && typeof job.created_at === 'string'
      && (out === null || (typeof out === 'object' && typeof out.evidence_digest === 'string' && Array.isArray(out.domains)
        && out.domains.every((domain) => typeof domain === 'string') && Array.isArray(out.not_returned)
        && out.not_returned.every((domain) => typeof domain === 'string') && this.isInt(out.returned_rows)
        && typeof out.dropped === 'object' && out.dropped !== null && Array.isArray(out.verdicts)
        && out.verdicts.every((row) => row && typeof row.domain === 'string' && typeof row.verdict === 'string'
          && typeof row.type === 'string' && typeof row.reason === 'string')));
  }
  private readChecks(raw: Record<string, unknown> | null): { current: Current; jobs: Job[] } | null {
    const current = raw?.['current'] as Current | undefined; const rows = raw?.['jobs'] as Job[] | undefined;
    if (!raw || raw['project_id'] !== this.projectId || !current || typeof current !== 'object'
        || (current.evidence_digest !== null && typeof current.evidence_digest !== 'string') || !Array.isArray(current.domains)
        || !current.domains.every((domain) => typeof domain === 'string') || typeof current.profile_configured !== 'boolean'
        || !Array.isArray(rows) || !rows.every((row) => this.validJob(row))) return null;
    return { current, jobs: rows };
  }
  private readConfiguration(raw: unknown): { revision: number; origins: string[] } | null {
    const body = raw as Record<string, unknown> | null; const origins = body?.['competitor_origins'];
    if (!body || body['project_id'] !== this.projectId || !Number.isSafeInteger(body['revision']) || Number(body['revision']) < 0
        || !Array.isArray(origins) || !origins.every((item) => typeof item === 'string')) return null;
    return { revision: Number(body['revision']), origins: origins as string[] };
  }
  private useChecks(body: Record<string, unknown> | null) {
    const read = this.readChecks(body); if (!read) return false;
    this.current.set(read.current); this.jobs.set(read.jobs);
    if (!this.formShown()) this.checkDraft.set(null);
    const shown = this.jobs().find((job) => job.id === this.viewId());
    if (!shown?.output) this.viewId.set(this.firstShown(read.jobs, read.current));
    return true;
  }
  private firstShown(jobs: Job[], current: Current) {
    return (jobs.find((job) => job.output && current.evidence_digest !== null && job.output.evidence_digest === current.evidence_digest)
      ?? jobs.find((job) => job.output))?.id ?? 0;
  }

  async load() {
    const generation = ++this.generation;
    this.loading.set(true); this.ready.set(false); this.busy.set(false); this.error.set(''); this.message.set(''); this.added.set('');
    this.name.set(''); this.role.set(''); this.jobs.set([]); this.viewId.set(0); this.models.set([]); this.accounts.set([]); this.modelId.set(0);
    this.checkDraft.set(null); this.listing.set(null); this.current.set(null); this.origins.set([]); this.revision.set(0);
    try {
      const [context, candidates, checks, research] = await Promise.all([
        this.api.projectOnboarding(this.organizationId, this.projectId), this.api.competitorCandidates(this.organizationId, this.projectId),
        this.api.competitorChecks(this.organizationId, this.projectId), this.api.projectResearch(this.organizationId, this.projectId)]);
      if (generation !== this.generation) return;
      const project = context.body['project'] as Record<string, unknown> | undefined;
      if (context.status !== 200 || project?.['id'] !== this.projectId || project['organization_id'] !== this.organizationId
          || typeof project['role'] !== 'string' || !['owner', 'admin', 'member', 'viewer'].includes(project['role'])) throw new Error();
      const configuration = this.readConfiguration(context.body['configuration']);
      const listing = candidates.status === 200 ? this.readListing(candidates.body) : null;
      const read = checks.status === 200 ? this.readChecks(checks.body) : null;
      if (!configuration || !listing || !read) throw new Error();
      this.name.set(String(project['name'])); this.role.set(project['role']);
      this.revision.set(configuration.revision); this.origins.set(configuration.origins);
      this.listing.set(listing); this.current.set(read.current); this.jobs.set(read.jobs); this.viewId.set(this.firstShown(read.jobs, read.current));
      if (research.status === 200 && research.body['project_id'] === this.projectId && Array.isArray(research.body['models']) && Array.isArray(research.body['accounts'])) {
        this.models.set((research.body['models'] as Model[]).filter((row) => row && Number.isSafeInteger(row.id) && row.id > 0 && Number.isSafeInteger(row.provider_id)
          && typeof row.name === 'string' && !!row.name.trim() && row.access_tier === 'standard' && row.price_known === true));
        this.accounts.set((research.body['accounts'] as Account[]).filter((row) => row && Number.isSafeInteger(row.id) && row.id > 0
          && Number.isSafeInteger(row.provider_id) && typeof row.label === 'string' && typeof row.source === 'string'));
      }
      this.ready.set(true);
    } catch { if (generation === this.generation) this.error.set('The competitor suggestions are unavailable or access was revoked.'); }
    finally { if (generation === this.generation) this.loading.set(false); }
  }

  /** Re-reads the candidate list and the checks (the list changes after an add, which makes older check results stale). */
  private async reloadEvidence(generation: number) {
    const [candidates, checks] = await Promise.all([this.api.competitorCandidates(this.organizationId, this.projectId),
      this.api.competitorChecks(this.organizationId, this.projectId)]);
    if (generation !== this.generation) return false;
    const listing = candidates.status === 200 ? this.readListing(candidates.body) : null;
    if (!listing || checks.status !== 200 || !this.useChecks(checks.body)) throw new Error();
    this.listing.set(listing); return true;
  }
  async refreshChecks() {
    if (this.busy()) return;
    const generation = this.generation; this.busy.set(true); this.error.set('');
    try { await this.reloadEvidence(generation); }
    catch { if (generation === this.generation) this.error.set('The competitor suggestions are unavailable or access was revoked.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }

  /** C22.1p: `ask()`'s checks and the exact body it sends after its `idempotency_key`; `null` where it refuses. */
  private checkRequest(form: HTMLFormElement) {
    const input = new FormData(form);
    const model = this.models().find((row) => row.id === Number(input.get('model_id')));
    const account = this.matchingAccounts().find((row) => row.id === Number(input.get('account_id')));
    const tokens = Number(input.get('max_output_tokens'));
    if (!model || !account || !Number.isSafeInteger(tokens) || tokens < 256 || tokens > 4096
        || (model.max_output_tokens !== null && tokens > model.max_output_tokens) || input.get('ai_processing_permission') !== 'on') return null;
    return { ai_processing_permission: true, model_id: model.id, account_id: account.id, max_output_tokens: tokens,
      max_cost_usd: String(input.get('max_cost_usd')).trim() };
  }
  /** Form-level `change`, read after the next render (a model change re-renders the accounts); `checkValidity()` only.
   *  Skipped while busy: the disabled fieldset drops its fields. `null` for a cost ceiling `_max_cost` refuses. */
  draftCheck(event: Event) {
    const form = event.currentTarget as HTMLFormElement, generation = this.generation;
    setTimeout(() => {
      if (generation !== this.generation) return;
      const request = !this.busy() && form.isConnected && this.formShown() && form.checkValidity() ? this.checkRequest(form) : null;
      this.checkDraft.set(request && aiCostCeiling(request.max_cost_usd) ? request : null);
    });
  }

  async ask(event: SubmitEvent) {
    event.preventDefault(); const form = event.currentTarget as HTMLFormElement;
    if (!this.canLaunch() || this.busy() || !form.reportValidity()) return;
    const data = this.checkRequest(form);
    if (!data) {
      this.error.set(''); this.added.set(''); this.message.set('Choose a model, its account, a 256–4,096 token ceiling and a cost ceiling, and allow AI processing.'); return;
    }
    const generation = this.generation; this.busy.set(true); this.error.set(''); this.message.set(''); this.added.set('');
    try {
      const result = await this.api.competitorChecks(this.organizationId, this.projectId, {
        idempotency_key: crypto.randomUUID().replaceAll('-', ''), ...data });
      if (generation !== this.generation) return;
      if (result.status === 429) { this.message.set('The AI allowance is unavailable right now.'); return; }
      if (result.status !== 202 || !this.useChecks(result.body)) { this.message.set('The check was not queued. It needs current candidate sites, a configured offer, audience or topics, an eligible model and a bounded budget; only one check runs at a time.'); return; }
      // C22.1q: a still-shown form keeps its values after a 202, so the draft stays (`useChecks` drops it if the form goes).
      this.message.set('Request queued. Refresh the checks to see whether it finished; nothing is replayed automatically.');
    } catch { if (generation === this.generation) this.message.set('The check was not queued. It needs current candidate sites, a configured offer, audience or topics, an eligible model and a bounded budget; only one check runs at a time.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }

  async add(candidate: Candidate) {
    if (!this.canManage() || this.busy()) return;
    const domain = candidate.domain; this.error.set(''); this.message.set(''); this.added.set('');
    if (!DOMAIN.test(domain)) { this.message.set('This site name cannot be added as an origin.'); return; }
    const origins = this.origins();
    if (origins.some((origin) => this.siteOf(origin) === this.siteOf(domain))) { this.message.set('This site is already a competitor origin or one of your own origins.'); return; }
    if (origins.length >= ORIGIN_LIMIT) { this.message.set('The project already has the maximum of 50 competitor origins. Remove one in the advanced settings first.'); return; }
    const generation = this.generation; this.busy.set(true);
    try {
      const result = await this.api.updateProjectOnboarding(this.organizationId, this.projectId,
        { revision: this.revision(), competitor_origins: [...origins, `https://${domain}`] });
      if (generation !== this.generation) return;
      const updated = this.readConfiguration(result.body['configuration']);
      if (result.status === 409 && updated) {
        this.revision.set(updated.revision); this.origins.set(updated.origins);
        this.message.set('The setup changed in another session. The latest saved version is loaded; review it and add again.'); return;
      }
      if (result.status !== 200 || !updated) { this.message.set('The competitor was not saved. Check the setup and try again.'); return; }
      this.revision.set(updated.revision); this.origins.set(updated.origins); this.added.set(domain);
      try { await this.reloadEvidence(generation); }
      catch { if (generation === this.generation) this.error.set('The competitor suggestions are unavailable or access was revoked.'); }
    } catch { if (generation === this.generation) this.message.set('The save outcome is unknown. Refresh before trying again; a completed save shows as a new revision.'); }
    finally { if (generation === this.generation) this.busy.set(false); }
  }
}
