import { reviewedText } from '../translation-review';
import { Component, DestroyRef, computed, effect, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { EVIDENCE_CHECKS, ISSUE_COPY, SEVERITY_LABELS, SITE_LEVEL_CHECKS, pick } from './site-health-copy';

/** AI-search readiness evidence on the Discoverability page (C02.3b): the stored robots.txt matrix (C02.1), the
 * llms.txt facts (C02.2b) and the `ai_readiness` rows of the same crawl's site health snapshot (C02.2a). Nothing is
 * fetched from the site; the only request is the stored snapshot read. Served `null` means "no evidence for this crawl";
 * a missing key or a shape that does not fit reads "unavailable"; neither is ever shown as allowed or clean. */

type Source = { diagnostics_id: number; crawl_run_id: number };
type Cell = { state: 'allowed' | 'disallowed' | 'no_rule' | 'robots_unavailable'; effective: 'allowed' | 'disallowed' | null };
type AgentRow = { agent: string; operator: string; purpose: string; cells: Cell[] };
type Flag = { operator: string; path: string; allowed: string[]; disallowed: string[] };
type Origin = { origin: string; robots_status: string; paths: string[]; agents: AgentRow[]; inconsistencies: Flag[] };
type Matrix = { crawl_run_id: number; diagnostics_id: number; crawl_completed_at: string; purposes_confirmed: boolean; origins: Origin[] };
type Llms = { state: string; reason: string; url: string; status_code: number | null; final_url: string | null; bytes: number | null;
  content_type: string; crawl_run_id: number; crawl_completed_at: string };
type Evidence<T> = { kind: 'none' } | { kind: 'unavailable' } | { kind: 'ready'; value: T };
type IssueRow = { issue_type: string; severity: string; active_urls: number; suppressed_urls: number; type_suppressed: boolean;
  urls: string[]; urls_truncated: boolean };
type Health = { state: 'idle' | 'loading' | 'no_score' | 'unavailable' } | { state: 'ready'; rows: IssueRow[]; notRun: string[]; ran: number };

const ROBOTS_METHOD = 'ai-robots-v1';
const LLMS_METHOD = 'llms-txt-v1';
const CELL_STATES = ['allowed', 'disallowed', 'no_rule', 'robots_unavailable'];
const LLMS_STATES = ['present', 'missing', 'not_llms_txt', 'denied', 'failed', 'robots_disallowed', 'robots_unavailable', 'not_fetched'];
const SEVERITIES = ['error', 'warning', 'notice'];

export const OPERATOR_NAMES: Readonly<Record<string, string>> = { openai: 'OpenAI', google: 'Google', perplexity: 'Perplexity',
  anthropic: 'Anthropic', apple: 'Apple', common_crawl: 'Common Crawl' };
export const PURPOSES: Readonly<Record<string, string>> = { training: 'Model training', search: 'Search answers',
  user_triggered: 'Fetches a user asked for', training_control_token: 'Training control token (robots.txt only, no own visits)',
  open_dataset: 'Open web dataset' };
const ROBOTS_STATUS: Readonly<Record<string, string>> = { available: 'robots.txt read', missing: 'no robots.txt, so everything is allowed',
  failed: 'robots.txt could not be fetched', denied: 'robots.txt was refused' };
const LLMS_TEXT: Readonly<Record<string, string>> = {
  present: 'Found: a Markdown file whose first line is a “# Title”.',
  missing: 'Not found (HTTP 404 or 410).',
  not_llms_txt: 'The URL answered, but not with an llms.txt file.',
  denied: 'Not checked: the server refused the request.',
  failed: 'Not checked: the request failed.',
  robots_disallowed: 'Not checked: robots.txt does not allow our crawler to read /llms.txt.',
  robots_unavailable: 'Not checked: robots.txt was unavailable.',
  not_fetched: 'Not checked: the crawl stopped before this check.' };
const LLMS_REASONS: Readonly<Record<string, string>> = { redirected: 'It redirected to another address.', html: 'It returned an HTML page.',
  empty: 'It was empty.', no_title: 'Its first line is not a “# Title”.' };
/** Frontend copy of the served `rules`, keyed by method so both languages follow the method version. */
export const ROBOTS_RULES: Readonly<Record<string, readonly string[]>> = { [ROBOTS_METHOD]: [
  'Read from the robots.txt the crawl fetched with our own crawler; nothing is fetched while posing as an AI agent.',
  'RFC 9309: an agent’s own groups apply, otherwise the * group; the longest matching rule wins and Allow wins a tie; * and $ wildcards count.',
  '“No own rule” means no group names the agent (or there is no robots.txt); the arrow shows what the * group or the default allows.',
  '“Unknown” means robots.txt failed or was refused, so nothing is known about access.',
  'A mismatch flag means one operator’s agents differ on the same path. Review it; it may be intentional.',
  'A rule is not a promise: user-triggered agents may not follow robots.txt, and access never proves inclusion or citation.'] };

export const readinessTurkish: Readonly<Record<string, string>> = {
  'AI crawler access in robots.txt': 'robots.txt içinde yapay zekâ tarayıcı erişimi',
  'Unavailable: the stored robots.txt evidence could not be read. This is not an “allowed” result.': 'Kullanılamıyor: saklanan robots.txt kanıtı okunamadı. Bu bir “izinli” sonucu değildir.',
  'No robots.txt evidence is stored for this crawl (for example, it ran before agent rules were kept). This is not an “allowed” result.': 'Bu tarama için saklanmış robots.txt kanıtı yok (örneğin araca özgü kurallar saklanmadan önce yapıldı). Bu bir “izinli” sonucu değildir.',
  'From crawl': 'Kaynak tarama',
  ', completed': ', tamamlanma',
  '(diagnostics': '(tanılama',
  'The latest listed crawl is shown; choose a snapshot above to see another crawl.': 'Listelenen en son tarama gösteriliyor; başka bir taramayı görmek için yukarıdan anlık görüntü seçin.',
  'Agent purposes are pending confirmation against each vendor’s documentation.': 'Araç amaçları, her sağlayıcının belgelerine göre doğrulanmayı bekliyor.',
  'Agent purposes were checked against each vendor’s documentation.': 'Araç amaçları her sağlayıcının belgelerine göre kontrol edildi.',
  'robots.txt rules per AI agent and path for': 'Yapay zekâ aracı ve yol başına robots.txt kuralları:',
  'Agent': 'Araç',
  'Allowed': 'İzinli',
  'Blocked': 'Engelli',
  'No own rule → allowed': 'Kendi kuralı yok → izinli',
  'No own rule → blocked': 'Kendi kuralı yok → engelli',
  'Unknown': 'Bilinmiyor',
  'Pending confirmation': 'Doğrulanmayı bekliyor',
  'Mismatches to review (may be intentional)': 'İncelenecek uyumsuzluklar (kasıtlı olabilir)',
  'agents differ on': 'araçları şu yolda farklı:',
  'allowed:': 'izinli:',
  'blocked:': 'engelli:',
  'No mismatch between one operator’s agents on these paths.': 'Bu yollarda aynı operatörün araçları arasında uyumsuzluk yok.',
  'How these verdicts are read': 'Bu kararlar nasıl okunur',
  'llms.txt (emerging convention, not a standard)': 'llms.txt (yeni ortaya çıkan kural, standart değil)',
  'Unavailable: the stored llms.txt facts could not be read. This is not a “missing” result.': 'Kullanılamıyor: saklanan llms.txt bilgileri okunamadı. Bu bir “yok” sonucu değildir.',
  'Not checked for this crawl (for example, it ran before this check existed). This is not a “missing” result.': 'Bu tarama için kontrol edilmedi (örneğin tarama bu kontrol eklenmeden önce yapıldı). Bu bir “yok” sonucu değildir.',
  'Checked URL': 'Kontrol edilen URL',
  'HTTP status': 'HTTP durumu',
  'Final URL': 'Son URL',
  'Size': 'Boyut',
  'bytes': 'bayt',
  'Media type': 'Ortam türü',
  'AI-readiness issues in site health': 'Site sağlığındaki yapay zekâya hazırlık sorunları',
  'Loading the stored site health snapshot of this crawl.': 'Bu taramanın saklanan site sağlığı anlık görüntüsü yükleniyor.',
  'No health score for this crawl yet. This is not a clean result.': 'Bu tarama için henüz sağlık puanı yok. Bu temiz bir sonuç değildir.',
  'Open Site health to calculate it': 'Hesaplamak için Site sağlığını açın',
  'AI-readiness issues are unavailable right now. This is not a clean result.': 'Yapay zekâya hazırlık sorunları şu anda kullanılamıyor. Bu temiz bir sonuç değildir.',
  'No AI-readiness issue among the checks that ran.': 'Çalışan kontroller arasında yapay zekâya hazırlık sorunu yok.',
  'No AI-readiness check ran for this crawl. This is not a clean result.': 'Bu tarama için hiçbir yapay zekâya hazırlık kontrolü çalışmadı. Bu temiz bir sonuç değildir.',
  'URLs': 'URL',
  'suppressed': 'bastırıldı',
  'Suppressed for the whole project on the Site health page.': 'Site sağlığı sayfasında tüm proje için bastırıldı.',
  'A site-level file, not a page: listed, never scored.': 'Bir sayfa değil, site düzeyinde bir dosya: listelenir, asla puanlanmaz.',
  'Affected URLs': 'Etkilenen URL’ler',
  'Only the first listed URLs are shown.': 'Yalnızca listelenen ilk URL’ler gösteriliyor.',
  'Did not run in this crawl (no evidence), no issue assumed:': 'Bu taramada çalışmadı (kanıt yok), sorun olmadığı varsayılmaz:',
  'Why it matters, how to fix it and the score are on the Site health page': 'Neden önemli olduğu, nasıl düzeltileceği ve puan Site sağlığı sayfasındadır',
  [PURPOSES['training']]: 'Model eğitimi',
  [PURPOSES['search']]: 'Arama yanıtları',
  [PURPOSES['user_triggered']]: 'Kullanıcının istediği getirmeler',
  [PURPOSES['training_control_token']]: 'Eğitim denetim belirteci (yalnızca robots.txt, kendi ziyareti yok)',
  [PURPOSES['open_dataset']]: 'Açık web veri kümesi',
  [ROBOTS_STATUS['available']]: 'robots.txt okundu',
  [ROBOTS_STATUS['missing']]: 'robots.txt yok, bu yüzden her şeye izin var',
  [ROBOTS_STATUS['failed']]: 'robots.txt alınamadı',
  [ROBOTS_STATUS['denied']]: 'robots.txt reddedildi',
  [LLMS_TEXT['present']]: 'Bulundu: ilk satırı “# Başlık” olan bir Markdown dosyası.',
  [LLMS_TEXT['missing']]: 'Bulunamadı (HTTP 404 veya 410).',
  [LLMS_TEXT['not_llms_txt']]: 'URL yanıt verdi, ancak bir llms.txt dosyasıyla değil.',
  [LLMS_TEXT['denied']]: 'Kontrol edilmedi: sunucu isteği reddetti.',
  [LLMS_TEXT['failed']]: 'Kontrol edilmedi: istek başarısız oldu.',
  [LLMS_TEXT['robots_disallowed']]: 'Kontrol edilmedi: robots.txt, tarayıcımızın /llms.txt dosyasını okumasına izin vermiyor.',
  [LLMS_TEXT['robots_unavailable']]: 'Kontrol edilmedi: robots.txt alınamadı.',
  [LLMS_TEXT['not_fetched']]: 'Kontrol edilmedi: tarama bu kontrolden önce durdu.',
  [LLMS_REASONS['redirected']]: 'Başka bir adrese yönlendirdi.',
  [LLMS_REASONS['html']]: 'Bir HTML sayfası döndürdü.',
  [LLMS_REASONS['empty']]: 'Boştu.',
  [LLMS_REASONS['no_title']]: 'İlk satırı bir “# Başlık” değil.',
  [ROBOTS_RULES[ROBOTS_METHOD][0]]: 'Taramanın kendi tarayıcımızla aldığı robots.txt’den okunur; hiçbir şey bir yapay zekâ aracı gibi davranılarak alınmaz.',
  [ROBOTS_RULES[ROBOTS_METHOD][1]]: 'RFC 9309: aracın kendi grupları, yoksa * grubu geçerlidir; en uzun eşleşen kural kazanır, eşitlikte Allow kazanır; * ve $ joker karakterleri sayılır.',
  [ROBOTS_RULES[ROBOTS_METHOD][2]]: '“Kendi kuralı yok”, hiçbir grubun aracı adlandırmadığı (veya robots.txt olmadığı) anlamına gelir; ok, * grubunun veya varsayılanın neye izin verdiğini gösterir.',
  [ROBOTS_RULES[ROBOTS_METHOD][3]]: '“Bilinmiyor”, robots.txt alınamadığı veya reddedildiği için erişim hakkında hiçbir şey bilinmediği anlamına gelir.',
  [ROBOTS_RULES[ROBOTS_METHOD][4]]: 'Uyumsuzluk işareti, aynı operatörün araçlarının aynı yolda farklı olduğunu gösterir. İnceleyin; kasıtlı olabilir.',
  [ROBOTS_RULES[ROBOTS_METHOD][5]]: 'Bir kural vaat değildir: kullanıcı tarafından tetiklenen araçlar robots.txt’ye uymayabilir ve erişim hiçbir zaman dahil olmayı veya atıfı kanıtlamaz.',
};

@Component({
  selector: 'app-discoverability-ai-readiness', imports: [RouterLink],
  template: `
    <h2>{{ t("AI crawler access in robots.txt") }}</h2>
    @switch (robots().kind) {
      @case ('unavailable') { <p role="alert">{{ t("Unavailable: the stored robots.txt evidence could not be read. This is not an “allowed” result.") }}</p> }
      @case ('none') { <p>{{ t("No robots.txt evidence is stored for this crawl (for example, it ran before agent rules were kept). This is not an “allowed” result.") }}</p> }
    }
    @if (matrix(); as m) {
      <p>{{ t("From crawl") }} <span lang="en">{{ m.crawl_run_id }}</span>{{ t(", completed") }} <span lang="en">{{ m.crawl_completed_at }}</span> {{ t("(diagnostics") }} <span lang="en">{{ m.diagnostics_id }}</span>).
        @if (latest()) { {{ t("The latest listed crawl is shown; choose a snapshot above to see another crawl.") }} }</p>
      <p class="field-help">{{ t(m.purposes_confirmed ? "Agent purposes were checked against each vendor’s documentation." : "Agent purposes are pending confirmation against each vendor’s documentation.") }}</p>
      @for (origin of m.origins; track origin.origin) {
        <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('robots.txt rules per AI agent and path for') + ' ' + origin.origin">
          <table>
            <caption>{{ t("robots.txt rules per AI agent and path for") }} <span lang="">{{ origin.origin }}</span> · {{ statusText(origin.robots_status) }}</caption>
            <thead><tr><th scope="col">{{ t("Agent") }}</th>@for (path of origin.paths; track $index) { <th scope="col" lang="">{{ path }}</th> }</tr></thead>
            <tbody>@for (row of origin.agents; track row.agent) {
              <tr><th scope="row"><span lang="en">{{ row.agent }}</span><br><span class="muted">{{ operator(row.operator) }} · {{ purpose(row.purpose) }}@if (!m.purposes_confirmed) { ({{ t("Pending confirmation") }}) }</span></th>
                @for (cell of row.cells; track $index) { <td><span class="badge" [class]="cellClass(cell)">{{ cellText(cell) }}</span></td> }</tr>
            }</tbody>
          </table>
        </div>
        <h3>{{ t("Mismatches to review (may be intentional)") }}</h3>
        <ul>@for (flag of origin.inconsistencies; track $index) {
          <li>{{ operator(flag.operator) }} {{ t("agents differ on") }} <span lang="">{{ flag.path }}</span>: {{ t("allowed:") }} <span lang="en">{{ flag.allowed.join(', ') }}</span>; {{ t("blocked:") }} <span lang="en">{{ flag.disallowed.join(', ') }}</span>.</li>
        } @empty { <li>{{ t("No mismatch between one operator’s agents on these paths.") }}</li> }</ul>
      }
      <details><summary>{{ t("How these verdicts are read") }}</summary><ul>@for (rule of rules(); track $index) { <li>{{ t(rule) }}</li> }</ul></details>
    }
    <h2>{{ t("llms.txt (emerging convention, not a standard)") }}</h2>
    @switch (llms().kind) {
      @case ('unavailable') { <p role="alert">{{ t("Unavailable: the stored llms.txt facts could not be read. This is not a “missing” result.") }}</p> }
      @case ('none') { <p>{{ t("Not checked for this crawl (for example, it ran before this check existed). This is not a “missing” result.") }}</p> }
    }
    @if (llmsFacts(); as l) {
      <p>{{ t(llmsText(l.state)) }} @if (l.state === 'not_llms_txt' && reasonText(l.reason)) { {{ t(reasonText(l.reason)) }} }</p>
      <dl class="air-facts"><dt>{{ t("Checked URL") }}</dt><dd lang="">{{ l.url }}</dd>
        <dt>{{ t("From crawl") }}</dt><dd lang="en">{{ l.crawl_run_id }} · {{ l.crawl_completed_at }}</dd>
        @if (l.status_code !== null) { <dt>{{ t("HTTP status") }}</dt><dd lang="en">{{ l.status_code }}</dd> }
        @if (l.final_url && l.final_url !== l.url) { <dt>{{ t("Final URL") }}</dt><dd lang="">{{ l.final_url }}</dd> }
        @if (l.bytes !== null) { <dt>{{ t("Size") }}</dt><dd><span lang="en">{{ l.bytes }}</span> {{ t("bytes") }}</dd> }
        @if (l.content_type) { <dt>{{ t("Media type") }}</dt><dd lang="">{{ l.content_type }}</dd> }</dl>
    }
    @if (source()) {
      <h2>{{ t("AI-readiness issues in site health") }}</h2>
      @switch (health().state) {
        @case ('loading') { <p role="status" class="is-loading">{{ t("Loading the stored site health snapshot of this crawl.") }}</p> }
        @case ('no_score') { <p>{{ t("No health score for this crawl yet. This is not a clean result.") }} <a [routerLink]="siteHealthLink()">{{ t("Open Site health to calculate it") }}</a>.</p> }
        @case ('unavailable') { <p role="alert">{{ t("AI-readiness issues are unavailable right now. This is not a clean result.") }}</p> }
      }
      @if (healthReady(); as h) {
        <ul class="record-list">@for (row of h.rows; track row.issue_type) {
          <li><strong [attr.lang]="issueTitle(row.issue_type) === row.issue_type ? 'en' : null">{{ issueTitle(row.issue_type) }}</strong> <span class="badge">{{ severity(row.severity) }}</span>
            <p><span lang="en">{{ row.active_urls }}</span> {{ t("URLs") }}@if (row.suppressed_urls) { · <span lang="en">{{ row.suppressed_urls }}</span> {{ t("suppressed") }} }</p>
            @if (row.type_suppressed) { <p>{{ t("Suppressed for the whole project on the Site health page.") }}</p> }
            @if (siteLevel(row.issue_type)) { <p class="field-help">{{ t("A site-level file, not a page: listed, never scored.") }}</p> }
            @if (row.urls.length) { <details><summary>{{ t("Affected URLs") }}</summary><ul>@for (url of row.urls; track $index) { <li lang="">{{ url }}</li> }</ul>
              @if (row.urls_truncated) { <p class="field-help">{{ t("Only the first listed URLs are shown.") }}</p> }</details> }
          </li>
        } @empty { <li>{{ t(h.ran ? "No AI-readiness issue among the checks that ran." : "No AI-readiness check ran for this crawl. This is not a clean result.") }}</li> }</ul>
        @if (h.notRun.length) { <p>{{ t("Did not run in this crawl (no evidence), no issue assumed:") }} {{ notRunText(h.notRun) }}</p> }
        <p><a [routerLink]="siteHealthLink()">{{ t("Why it matters, how to fix it and the score are on the Site health page") }}</a>.</p>
      }
    }`,
  styles: `.air-facts { display:grid; grid-template-columns:max-content 1fr; gap:.25rem var(--space-3); overflow-wrap:anywhere }
    .air-facts dd { margin:0 } th .muted { font-weight:normal; font-size:var(--text-xs) }
    td, thead th { min-width:7rem } th[scope=row] { min-width:10rem } td .badge { white-space:nowrap }`,
})
export class DiscoverabilityAiReadiness {
  readonly language = input<'en' | 'tr'>('en');
  readonly organizationId = input(0);
  readonly projectId = input(0);
  /** The Discoverability response body as served; this component validates the keys it reads. */
  readonly evidence = input<object | null>(null);

  readonly source = computed(() => readSource(this.evidence()));
  readonly latest = computed(() => (this.evidence() as Record<string, unknown> | null)?.['selected_diagnostics_id'] === null);
  readonly robots = computed(() => readEvidence(this.evidence(), 'ai_robots', this.source(), readMatrix));
  readonly llms = computed(() => readEvidence(this.evidence(), 'llms_txt', this.source(), readLlms));
  readonly matrix = computed(() => { const value = this.robots(); return value.kind === 'ready' ? value.value : null; });
  readonly llmsFacts = computed(() => { const value = this.llms(); return value.kind === 'ready' ? value.value : null; });
  readonly rules = computed(() => ROBOTS_RULES[ROBOTS_METHOD]);
  readonly health = signal<Health>({ state: 'idle' });
  readonly healthReady = computed(() => { const value = this.health(); return value.state === 'ready' ? value : null; });
  private generation = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // Read again on every new Discoverability response (a refresh re-reads the snapshot), never on a language change.
    effect(() => { this.evidence(); this.organizationId(); this.projectId(); untracked(() => void this.loadHealth()); });
    destroy.onDestroy(() => ++this.generation);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(readinessTurkish, text) : text; }
  siteHealthLink() { return ['/app/site-health', this.organizationId(), this.projectId()]; }
  statusText(status: string) { return Object.hasOwn(ROBOTS_STATUS, status) ? this.t(ROBOTS_STATUS[status]) : status; }
  operator(key: string) { return Object.hasOwn(OPERATOR_NAMES, key) ? OPERATOR_NAMES[key] : key; }
  purpose(key: string) { return Object.hasOwn(PURPOSES, key) ? this.t(PURPOSES[key]) : key; }
  llmsText(state: string) { return LLMS_TEXT[state]; }
  reasonText(reason: string) { return Object.hasOwn(LLMS_REASONS, reason) ? LLMS_REASONS[reason] : ''; }
  cellText(cell: Cell) {
    if (cell.state === 'robots_unavailable') return this.t('Unknown');
    if (cell.state === 'no_rule') return this.t(cell.effective === 'allowed' ? 'No own rule → allowed' : 'No own rule → blocked');
    return this.t(cell.state === 'allowed' ? 'Allowed' : 'Blocked');
  }
  cellClass(cell: Cell) {
    return cell.state === 'robots_unavailable' ? 'badge is-warning' : cell.state === 'allowed' ? 'badge is-success'
      : cell.state === 'disallowed' ? 'badge is-danger' : 'badge';
  }
  issueTitle(type: string) { return pick(ISSUE_COPY, type, this.language())?.title ?? type; }
  severity(key: string) { return pick(SEVERITY_LABELS, key, this.language()) ?? key; }
  siteLevel(type: string) { return SITE_LEVEL_CHECKS.has(type); }
  notRunText(types: string[]) { return types.map((type) => this.issueTitle(type)).join('; ') + '.'; }

  private async loadHealth() {
    const generation = ++this.generation, source = this.source();
    if (!source) { this.health.set({ state: 'idle' }); return; }
    const project = this.projectId(), crawl = source.crawl_run_id;
    this.health.set({ state: 'loading' });
    try {
      const result = await this.api.projectSiteHealthDetail(this.organizationId(), project, crawl);
      if (generation !== this.generation) return;
      if (result.status === 404) { this.health.set({ state: 'no_score' }); return; }
      const read = result.status === 200 ? readHealth(result.body, project, crawl) : null;
      this.health.set(read ?? { state: 'unavailable' });
    } catch { if (generation === this.generation) this.health.set({ state: 'unavailable' }); }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** The diagnostics row the server reads the matrix from: the selected one, else the first (latest) listed one. */
function readSource(evidence: object | null): Source | null {
  if (!isRecord(evidence) || !Array.isArray(evidence['diagnostics'])) return null;
  const selected = evidence['selected_diagnostics_id'];
  const row = selected === null ? evidence['diagnostics'][0] : evidence['diagnostics'].find((item) => isRecord(item) && item['id'] === selected);
  return isRecord(row) && isId(row['id']) && isId(row['crawl_run_id']) ? { diagnostics_id: row['id'], crawl_run_id: row['crawl_run_id'] } : null;
}

function readEvidence<T>(evidence: object | null, key: string, source: Source | null, reader: (value: unknown, source: Source) => T | null): Evidence<T> {
  if (!isRecord(evidence) || !Object.hasOwn(evidence, key)) return { kind: 'unavailable' };
  const value = evidence[key];
  if (value === null) return { kind: 'none' };
  const read = source ? reader(value, source) : null;
  return read ? { kind: 'ready', value: read } : { kind: 'unavailable' };
}

function isCell(value: unknown): value is Cell {
  if (!isRecord(value) || !CELL_STATES.includes(value['state'] as string)) return false;
  const effective = value['effective'];
  if (value['state'] === 'robots_unavailable') return effective === null;
  if (effective !== 'allowed' && effective !== 'disallowed') return false;
  return value['state'] === 'no_rule' || value['state'] === effective;
}

function readMatrix(value: unknown, source: Source): Matrix | null {
  if (!isRecord(value) || value['method'] !== ROBOTS_METHOD || value['diagnostics_id'] !== source.diagnostics_id
      || value['crawl_run_id'] !== source.crawl_run_id || typeof value['crawl_completed_at'] !== 'string'
      || typeof value['purposes_confirmed'] !== 'boolean' || !Array.isArray(value['origins'])
      || value['origins'].length < 1 || value['origins'].length > 5) return null;
  const valid = value['origins'].every((origin) => isRecord(origin) && typeof origin['origin'] === 'string'
    && typeof origin['robots_status'] === 'string' && isStrings(origin['paths']) && origin['paths'].length >= 1 && origin['paths'].length <= 10
    && Array.isArray(origin['agents']) && origin['agents'].every((row) => isRecord(row) && typeof row['agent'] === 'string'
      && typeof row['operator'] === 'string' && typeof row['purpose'] === 'string' && Array.isArray(row['cells'])
      && row['cells'].length === (origin['paths'] as string[]).length && row['cells'].every(isCell))
    && Array.isArray(origin['inconsistencies']) && origin['inconsistencies'].length <= 50
    && origin['inconsistencies'].every((flag) => isRecord(flag) && typeof flag['operator'] === 'string' && typeof flag['path'] === 'string'
      && isStrings(flag['allowed']) && isStrings(flag['disallowed'])));
  return valid ? value as unknown as Matrix : null;
}

function readLlms(value: unknown, source: Source): Llms | null {
  if (!isRecord(value) || value['method'] !== LLMS_METHOD || value['diagnostics_id'] !== source.diagnostics_id
      || value['crawl_run_id'] !== source.crawl_run_id || typeof value['crawl_completed_at'] !== 'string'
      || !LLMS_STATES.includes(value['state'] as string) || typeof value['reason'] !== 'string' || typeof value['url'] !== 'string'
      || typeof value['content_type'] !== 'string' || !(value['status_code'] === null || isCount(value['status_code']))
      || !(value['bytes'] === null || isCount(value['bytes'])) || !(value['final_url'] === null || typeof value['final_url'] === 'string')) return null;
  return value as unknown as Llms;
}

function readHealth(body: Record<string, unknown>, project: number, crawl: number): Health | null {
  const snapshot = body['snapshot'], coverage = body['coverage'], areas = body['areas'], issues = body['issues'];
  if (body['project_id'] !== project || body['method_version'] !== 'site-health-v1' || !isRecord(snapshot) || snapshot['crawl_run_id'] !== crawl
      || !isRecord(coverage) || !isStrings(coverage['checks_not_run']) || !isRecord(areas) || !isRecord(areas['ai_readiness'])
      || !Array.isArray(issues) || !issues.every(isRecord)) return null;
  const rows = issues.filter((row) => row['area'] === 'ai_readiness');
  if (!rows.every((row) => typeof row['issue_type'] === 'string' && SEVERITIES.includes(row['severity'] as string)
      && isCount(row['active_urls']) && isCount(row['suppressed_urls']) && typeof row['type_suppressed'] === 'boolean'
      && isStrings(row['urls']) && typeof row['urls_truncated'] === 'boolean')) return null;
  const notRun = coverage['checks_not_run'].filter((type) => EVIDENCE_CHECKS.has(type));
  return { state: 'ready', rows: rows as unknown as IssueRow[], notRun, ran: EVIDENCE_CHECKS.size - notRun.length };
}
