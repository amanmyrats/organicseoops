import { Component, DestroyRef, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';

/**
 * C20.1c: the four separate writing checks for one saved content revision (C20.1b, `content-subscores-v1`).
 * Each result stands alone: there is no combined total, and none of them predicts or guarantees rankings.
 * Labels, formulas and ranges are fixed frontend text keyed by id; free text from the response is never shown,
 * except the draft's own topic terms. A result that was not scored says why instead of showing 0.
 */
export const METHOD = 'content-subscores-v1';
export const FORMULAS = {
  en: { name: 'Flesch Reading Ease', formula: '206.835 − 1.015 × (words ÷ sentences) − 84.6 × (syllables ÷ words)' },
  tr: { name: 'Ateşman readability', formula: '198.825 − 40.175 × (syllables ÷ words) − 2.610 × (words ÷ sentences)' },
} as const;
export const NOTE = 'Four separate heuristic checks on the saved text. There is no combined score, and none of them predicts or guarantees search rankings.';
export const STATE = {
  notEnoughText: 'Not scored: the body needs at least 30 words.',
  unsupported: 'Not scored: only English and Turkish research languages are supported.',
  noSources: 'Not scored: the research has no collected source excerpts.',
  notEnoughTerms: 'Not scored: the source excerpts share fewer than 3 recurring terms.',
  managerOnly: 'Shown only to verified project managers, because it reads the private research source excerpts.',
  sourcesChanged: 'Not scored: the research sources changed or cannot be read now.',
  unknown: 'Not available for this revision.',
} as const;
export const CHECKS: Readonly<Record<string, string>> = {
  title_present: 'Title', title_length: 'Title length', meta_present: 'Meta description', meta_length: 'Meta description length',
  meta_differs_from_title: 'Meta description repeats the title', title_mentions_topic: 'Topic word in the title',
  meta_mentions_topic: 'Topic word in the meta description',
};
export const STATUS: Readonly<Record<string, string>> = { pass: 'Looks fine', review: 'Review', fail: 'Missing', not_applicable: 'Not applicable' };
export const BANDS: Readonly<Record<string, string>> = {
  very_easy: 'very easy', easy: 'easy', fairly_easy: 'fairly easy', standard: 'standard', medium: 'medium',
  fairly_difficult: 'fairly difficult', difficult: 'difficult', hard: 'hard', very_difficult: 'very difficult', very_hard: 'very hard',
};
export const RULES = [
  'Readability: Flesch Reading Ease for English and Ateşman for Turkish, by the research language, clamped to 0–100 (higher is easier). Syllables are counted by rule, so the value is an estimate. It needs at least 30 words.',
  'Title and meta description: 30–60 and 70–160 characters are display guidelines, not limits. Topic words come from the research topic; Turkish words match on their first five letters.',
  'Images: Markdown and HTML images without alternative text or with an empty one. No images is not a failure, and an empty alt is valid for a purely decorative image.',
  'Topic coverage: the share of up to 20 recurring words (4+ letters, no stop words, in at least two collected sources, or twice in a single source) that the draft also contains.',
  'Coverage compares only the bounded excerpts the research job collected from public pages. They are research sources, not necessarily competitors, and not full pages.',
  'Everything is computed when you open it and nothing is stored. No AI and no provider is used.',
] as const;

type Readability = { state: string; value?: number | null; band?: string | null; words?: number; sentences?: number; syllables?: number };
type Coverage = { state: string; value?: number | null; covered?: number; compared?: number; sources?: number; terms: { term: string; covered: boolean }[] };
type Check = { id: string; status: string; length?: number; topic_words_found?: string[] };
type Images = { status: string; images: number; missing: number; empty: number };
export type ContentScores = { revision: { id: number; revision: number; is_latest: boolean }; language: string; source_access: string;
  readability: Readability; topic_coverage: Coverage; title_meta: Check[]; images: Images };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const percent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const shortText = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 80;

/** Why a result was not scored; an unknown state is "not available", never a value. */
export function readabilityStateText(state: string): string {
  return state === 'not_enough_text' ? STATE.notEnoughText : state === 'unsupported_language' ? STATE.unsupported : STATE.unknown;
}
const COVERAGE_STATES: Readonly<Record<string, string>> = { no_sources: STATE.noSources, not_enough_terms: STATE.notEnoughTerms,
  unsupported_language: STATE.unsupported, source_access_requires_manager: STATE.managerOnly, sources_changed_or_unavailable: STATE.sourcesChanged };
export function coverageStateText(state: string): string { return COVERAGE_STATES[state] ?? STATE.unknown; }

/** Strict reader: right project and revision, this method, no total, and every result in a known shape. */
export function readContentScores(body: Record<string, unknown>, projectId: number, revisionId: number): ContentScores | null {
  const revision = body['revision'], scores = body['scores'];
  if (body['project_id'] !== projectId || !isRecord(revision) || revision['id'] !== revisionId || !positive(revision['revision'])
    || typeof revision['is_latest'] !== 'boolean' || typeof body['source_access'] !== 'string' || typeof body['language'] !== 'string'
    || !isRecord(scores) || scores['method'] !== METHOD || scores['combined_score'] !== null) return null;
  const readability = scores['readability'], coverage = scores['topic_coverage'], checks = scores['title_meta'], images = scores['images'];
  if (!isRecord(readability) || typeof readability['state'] !== 'string'
    || readability['state'] === 'scored' && (!percent(readability['value']) || typeof readability['band'] !== 'string'
      || !count(readability['words']) || !count(readability['sentences']) || !count(readability['syllables']))) return null;
  if (isRecord(coverage) && coverage['terms'] === undefined && coverage['state'] !== 'scored') coverage['terms'] = []; // unsupported_language has no list
  if (!isRecord(coverage) || typeof coverage['state'] !== 'string' || !Array.isArray(coverage['terms']) || coverage['terms'].length > 20
    || !coverage['terms'].every((row) => isRecord(row) && shortText(row['term']) && typeof row['covered'] === 'boolean')
    || coverage['state'] === 'scored' && (!percent(coverage['value']) || !count(coverage['covered']) || !positive(coverage['compared'])
      || coverage['terms'].length !== coverage['compared'])) return null;
  if (!Array.isArray(checks) || checks.length > 8 || !checks.every((row) => isRecord(row) && typeof row['id'] === 'string'
    && typeof row['status'] === 'string' && (row['length'] === undefined || count(row['length']))
    && (row['topic_words_found'] === undefined || Array.isArray(row['topic_words_found']) && row['topic_words_found'].every(shortText)))) return null;
  if (!isRecord(images) || typeof images['status'] !== 'string' || !count(images['images']) || !count(images['missing']) || !count(images['empty'])) return null;
  return { revision: revision as ContentScores['revision'], language: body['language'] as string, source_access: body['source_access'] as string,
    readability: readability as Readability, topic_coverage: coverage as Coverage, title_meta: checks as Check[], images: images as Images };
}

let instances = 0;

@Component({
  selector: 'app-content-scores',
  template: `
    <section class="cs" [attr.lang]="language()" [attr.aria-labelledby]="uid + '-title'">
      <h3 [id]="uid + '-title'">{{ t("Writing checks") }}
        @if (scores(); as data) { <span class="muted">· {{ t("revision") }} {{ data.revision.revision }}</span> }</h3>
      <p class="field-help">{{ t(note) }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading writing checks.") }}</p> }
      @if (error()) { <p role="alert" class="alert alert-warning">{{ t(error()) }}</p> }
      @if (scores(); as data) {
        @if (!data.revision.is_latest) { <p class="field-help">{{ t("A newer revision of this content exists. These checks are for the revision shown.") }}</p> }
        <div class="cs-grid">
          <article class="cs-card" [attr.aria-labelledby]="uid + '-read'">
            <h4 [id]="uid + '-read'">{{ t("Readability") }}</h4>
            @if (data.readability.state === 'scored') {
              <p class="cs-value">{{ number(data.readability.value!) }} <span class="cs-scale">/ 100</span></p>
              <p><span class="badge">{{ t(bandLabel(data.readability.band!)) }}</span> <span class="muted">· {{ t(formulaName(data.language)) }}</span></p>
              <p class="field-help">{{ data.readability.words }} {{ t("words") }} · {{ data.readability.sentences }} {{ t("sentences") }} · {{ data.readability.syllables }} {{ t("estimated syllables") }}</p>
            } @else { <p class="cs-empty">{{ t(readabilityState(data.readability.state)) }}</p> }
          </article>

          <article class="cs-card" [attr.aria-labelledby]="uid + '-cover'">
            <h4 [id]="uid + '-cover'">{{ t("Topic coverage") }}</h4>
            @if (data.topic_coverage.state === 'scored') {
              <p class="cs-value">{{ number(data.topic_coverage.value!) }}<span class="cs-scale">%</span></p>
              <p class="field-help">{{ data.topic_coverage.covered }} {{ t("of") }} {{ data.topic_coverage.compared }} {{ t("recurring source terms appear in the draft.") }}</p>
              <ul class="cs-terms" [attr.aria-label]="t('Compared terms')">
                @for (row of data.topic_coverage.terms; track row.term) {
                  <li [class.cs-missing]="!row.covered"><span aria-hidden="true">{{ row.covered ? '✓' : '○' }}</span>
                    <span [attr.lang]="data.language || null">{{ row.term }}</span><span class="cs-sr">, {{ t(row.covered ? 'in the draft' : 'not in the draft') }}</span></li>
                }
              </ul>
            } @else { <p class="cs-empty">{{ t(coverageState(data.topic_coverage.state)) }}</p> }
          </article>

          <article class="cs-card" [attr.aria-labelledby]="uid + '-meta'">
            <h4 [id]="uid + '-meta'">{{ t("Title and meta description") }}</h4>
            <ul class="cs-checks">
              @for (check of knownChecks(data.title_meta); track check.id) {
                <li><span class="badge" [class.cs-review]="check.status !== 'pass'">{{ t(statusLabel(check.status)) }}</span><span class="cs-sr">: </span>
                  <span>{{ t(checkLabel(check.id)) }}@if (check.length !== undefined) { · {{ check.length }} {{ t("characters") }} ({{ t(guideline(check.id)) }}) }
                    @if (check.topic_words_found?.length) { · <span [attr.lang]="data.language || null">{{ check.topic_words_found!.join(', ') }}</span> }</span></li>
              } @empty { <li class="cs-empty">{{ t(unknown) }}</li> }
            </ul>
          </article>

          <article class="cs-card" [attr.aria-labelledby]="uid + '-img'">
            <h4 [id]="uid + '-img'">{{ t("Image alternative text") }}</h4>
            @if (data.images.status === 'not_applicable') { <p class="cs-empty">{{ t("No images in the saved text. That is not a failure.") }}</p> }
            @else if (data.images.status === 'pass') { <p><span class="badge">{{ t("Looks fine") }}</span> {{ t("Every image has alternative text:") }} {{ data.images.images }}</p> }
            @else if (data.images.status === 'review') {
              <p><span class="badge cs-review">{{ t("Review") }}</span> {{ data.images.images }} {{ t("images") }} · {{ data.images.missing }} {{ t("without alt") }} · {{ data.images.empty }} {{ t("with an empty alt") }}</p>
              <p class="field-help">{{ t("An empty alt is valid only for a purely decorative image; confirm each one.") }}</p>
            } @else { <p class="cs-empty">{{ t(unknown) }}</p> }
          </article>
        </div>
      } @else if (!loading() && !error()) { <p class="empty-state">{{ t(unknown) }}</p> }
      <details class="cs-method">
        <summary>{{ t("How these checks work") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help"><span lang="en">Flesch Reading Ease</span>: <span lang="en">{{ formulas.en.formula }}</span></p>
        <p class="field-help"><span lang="tr">Ateşman</span>: <span lang="en">{{ formulas.tr.formula }}</span></p>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-4); }
    .cs { display: grid; gap: var(--space-3); overflow-wrap: anywhere; }
    .cs h3, .cs h4, .cs p { margin: 0; }
    .cs-grid { display: grid; gap: var(--space-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); }
    .cs-card { display: grid; align-content: start; gap: var(--space-2); min-width: 0; padding: var(--space-3) var(--space-4);
      border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .cs-card h4 { font-size: var(--text-sm); font-weight: var(--weight-semibold); color: var(--color-text-muted); }
    .cs-value { font-size: var(--text-2xl); font-weight: var(--weight-bold); line-height: 1.1; }
    .cs-scale { font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text-muted); }
    .cs-empty { color: var(--color-text-muted); font-style: italic; }
    .cs-terms { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-2); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
    .cs-terms li { display: inline-flex; gap: var(--space-1); padding: 0 var(--space-2); border: 1px solid var(--color-success-border); border-radius: var(--radius-full); background: var(--color-success-soft); }
    .cs-terms li.cs-missing { border-style: dashed; border-color: var(--color-border-strong); background: var(--color-surface); }
    .cs-checks { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
    .cs-checks li { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: baseline; }
    .badge.cs-review { border-color: var(--color-warning-border); background: var(--color-warning-soft); color: var(--color-text); }
    .cs-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  `,
})
export class ContentScoresPanel {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly revisionId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly note = NOTE;
  readonly rules = RULES;
  readonly formulas = FORMULAS;
  readonly method = METHOD;
  readonly unknown = STATE.unknown;
  /** Per-instance id prefix: the panel can show the same revision twice on one page (Quality review). */
  readonly uid = `cs-${++instances}`;
  readonly scores = signal<ContentScores | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    effect(() => {
      this.organizationId(); this.projectId(); this.revisionId();
      untracked(() => void this.load());
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(contentScoresTurkish, text) : text; }
  number(value: number) { return new Intl.NumberFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { maximumFractionDigits: 1 }).format(value); }
  formulaName(language: string) { return language === 'tr' ? FORMULAS.tr.name : FORMULAS.en.name; }
  bandLabel(band: string) { return BANDS[band] ?? STATE.unknown; }
  statusLabel(status: string) { return STATUS[status] ?? 'Review'; }
  checkLabel(id: string) { return CHECKS[id]; }
  knownChecks(checks: Check[]) { return checks.filter((check) => Object.hasOwn(CHECKS, check.id)); }
  guideline(id: string) { return id === 'title_length' ? 'guideline 30–60' : 'guideline 70–160'; }
  readabilityState(state: string) { return readabilityStateText(state); }
  coverageState(state: string) { return coverageStateText(state); }

  async load() {
    const request = ++this.request, organization = this.organizationId(), project = this.projectId(), revision = this.revisionId();
    this.scores.set(null); this.error.set('');
    if (!positive(organization) || !positive(project) || !positive(revision)) return;
    this.loading.set(true);
    try {
      const response = await this.api.contentScores(organization, project, revision);
      if (request !== this.request) return;
      const data = response.status === 200 ? readContentScores(response.body, project, revision) : null;
      if (!data) this.error.set(response.status === 403 ? 'You no longer have access to this project.' : 'Writing checks are unavailable for this revision right now.');
      else this.scores.set(data);
    } catch {
      if (request === this.request) this.error.set('Writing checks are unavailable for this revision right now.');
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }
}

export const contentScoresTurkish: Readonly<Record<string, string>> = {
  'Writing checks': 'Metin denetimleri', 'revision': 'sürüm',
  [NOTE]: 'Kayıtlı metin üzerinde dört ayrı sezgisel denetim. Birleşik bir puan yoktur ve hiçbiri arama sıralamasını tahmin etmez veya garanti etmez.',
  'Loading writing checks.': 'Metin denetimleri yükleniyor.',
  'A newer revision of this content exists. These checks are for the revision shown.': 'Bu içeriğin daha yeni bir sürümü var. Bu denetimler gösterilen sürüm içindir.',
  'Readability': 'Okunabilirlik', 'words': 'sözcük', 'sentences': 'cümle', 'estimated syllables': 'tahmini hece',
  [FORMULAS.en.name]: 'Flesch Okuma Kolaylığı', [FORMULAS.tr.name]: 'Ateşman okunabilirliği',
  'Topic coverage': 'Konu kapsamı', 'of': '/',
  'recurring source terms appear in the draft.': 'yinelenen kaynak terimi taslakta geçiyor.',
  'Compared terms': 'Karşılaştırılan terimler', 'in the draft': 'taslakta var', 'not in the draft': 'taslakta yok',
  'Title and meta description': 'Başlık ve meta açıklaması', 'characters': 'karakter',
  'guideline 30–60': 'önerilen 30–60', 'guideline 70–160': 'önerilen 70–160',
  'Image alternative text': 'Görsel alternatif metni',
  'No images in the saved text. That is not a failure.': 'Kayıtlı metinde görsel yok. Bu bir hata değildir.',
  'Every image has alternative text:': 'Her görselin alternatif metni var:',
  'images': 'görsel', 'without alt': 'alt metinsiz', 'with an empty alt': 'boş alt metinli',
  'An empty alt is valid only for a purely decorative image; confirm each one.': 'Boş alt metin yalnızca tamamen süs amaçlı bir görsel için geçerlidir; her birini doğrulayın.',
  'How these checks work': 'Bu denetimler nasıl çalışır', 'Method': 'Yöntem',
  'You no longer have access to this project.': 'Bu projeye artık erişiminiz yok.',
  'Writing checks are unavailable for this revision right now.': 'Bu sürüm için metin denetimleri şu anda kullanılamıyor.',
  [STATE.notEnoughText]: 'Puanlanmadı: metin gövdesinde en az 30 sözcük olmalıdır.',
  [STATE.unsupported]: 'Puanlanmadı: yalnızca İngilizce ve Türkçe araştırma dilleri desteklenir.',
  [STATE.noSources]: 'Puanlanmadı: araştırmada toplanmış kaynak alıntısı yok.',
  [STATE.notEnoughTerms]: 'Puanlanmadı: kaynak alıntılarında ortak yinelenen terim 3’ten az.',
  [STATE.managerOnly]: 'Özel araştırma kaynağı alıntılarını okuduğu için yalnızca doğrulanmış proje yöneticilerine gösterilir.',
  [STATE.sourcesChanged]: 'Puanlanmadı: araştırma kaynakları değişti veya şu anda okunamıyor.',
  [STATE.unknown]: 'Bu sürüm için kullanılamıyor.',
  [CHECKS['title_present']]: 'Başlık', [CHECKS['title_length']]: 'Başlık uzunluğu', [CHECKS['meta_present']]: 'Meta açıklaması',
  [CHECKS['meta_length']]: 'Meta açıklaması uzunluğu', [CHECKS['meta_differs_from_title']]: 'Meta açıklaması başlığı tekrarlıyor',
  [CHECKS['title_mentions_topic']]: 'Başlıkta konu sözcüğü', [CHECKS['meta_mentions_topic']]: 'Meta açıklamasında konu sözcüğü',
  [STATUS['pass']]: 'Uygun', [STATUS['review']]: 'İnceleyin', [STATUS['fail']]: 'Eksik', [STATUS['not_applicable']]: 'Uygulanmaz',
  [BANDS['very_easy']]: 'çok kolay', [BANDS['easy']]: 'kolay', [BANDS['fairly_easy']]: 'oldukça kolay', [BANDS['standard']]: 'standart',
  [BANDS['medium']]: 'orta', [BANDS['fairly_difficult']]: 'oldukça zor', [BANDS['difficult']]: 'zor', [BANDS['hard']]: 'zor',
  [BANDS['very_difficult']]: 'çok zor', [BANDS['very_hard']]: 'çok zor',
  [RULES[0]]: 'Okunabilirlik: araştırma diline göre İngilizce için Flesch Okuma Kolaylığı, Türkçe için Ateşman; 0–100 aralığına sınırlanır (yüksek değer daha kolay demektir). Heceler kurala göre sayıldığından değer bir tahmindir. En az 30 sözcük gerekir.',
  [RULES[1]]: 'Başlık ve meta açıklaması: 30–60 ve 70–160 karakter görüntüleme önerileridir, sınır değildir. Konu sözcükleri araştırma konusundan gelir; Türkçe sözcükler ilk beş harflerine göre eşleşir.',
  [RULES[2]]: 'Görseller: alternatif metni olmayan veya boş olan Markdown ve HTML görselleri. Görsel olmaması hata değildir; boş alt metin tamamen süs amaçlı bir görsel için geçerlidir.',
  [RULES[3]]: 'Konu kapsamı: yinelenen en fazla 20 sözcükten (4+ harf, durak sözcükleri hariç, en az iki toplanmış kaynakta veya tek kaynakta iki kez geçen) taslakta da geçenlerin oranı.',
  [RULES[4]]: 'Kapsam yalnızca araştırma işinin herkese açık sayfalardan topladığı sınırlı alıntılarla karşılaştırılır. Bunlar araştırma kaynaklarıdır; rakip olmaları gerekmez ve tam sayfa değildir.',
  [RULES[5]]: 'Her şey açtığınız anda hesaplanır ve hiçbir şey saklanmaz. Yapay zekâ veya sağlayıcı kullanılmaz.',
};
