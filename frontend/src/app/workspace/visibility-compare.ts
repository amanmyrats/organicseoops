import { Component, DestroyRef, effect, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { CompareChip } from './compare-chip';

type Side = { sample_id: number; status: string; created_at: string; collected_at: string | null; returned_model: string | null;
  review_revision: number | null; mentioned: boolean | null; exclusion: string };
type Row = { set_id: string; prompt_key: string; prompt_group: string; provider_id: number; requested_model: string; state: string;
  reason: string; previous: Side | null; current: Side; context_changes: string[] | null; deciding_changes: string[] | null;
  citation: { state: 'unavailable'; reason: string } };
export type VisibilityCompareResult = { method: string; project_id: number; metric: string; higher_is_better: true;
  scope: { scanned_samples: number; scan_limit: number; has_more: boolean }; rows: Row[]; counts: Record<string, number>;
  citation_measurement: 'unavailable'; limitations: string };

const METHOD = 'visibility-sample-compare-v1';
/** The only states a sample mention compare serves (never new/lost/entered/left). */
export const SERVED = ['improved', 'declined', 'unchanged', 'not_comparable', 'no_baseline'] as const;
export const STATE_LABELS: Readonly<Record<string, string>> = {
  improved: 'Mentioned in this sample, not in the previous one',
  declined: 'Mentioned in the previous sample, not in this one',
  unchanged: 'Same in both samples', not_comparable: 'Not comparable', no_baseline: 'No earlier sample',
};
export const REASONS: Readonly<Record<string, string>> = {
  sample_not_eligible: 'One of the two samples is not eligible for comparison.',
  context_changed: 'The prompt, model, brand context or method changed:',
  no_earlier_sample: 'This is the only finished sample of this prompt and engine.',
  baseline_not_loaded: 'An earlier sample may exist beyond the newest scanned samples.',
};
export const EXCLUSIONS: Readonly<Record<string, string>> = {
  failed_partial_cancelled_unknown_or_not_collected: 'Not measured: the sample did not succeed or was not collected',
  unevaluated: 'Not measured: not yet reviewed by a person',
  invalid_or_changed_evidence: 'Not measured: its evidence is invalid or changed since the review',
  uncertain_entity: 'Not measured: a match is marked uncertain',
};
/** Mirrors `visibility_compare.RULES` (the served rules are English only). */
export const RULES = [
  'One row per prompt and engine (provider and requested model): its newest finished sample against the one before it.',
  'The metric is whether a human-confirmed brand or project-domain mention is in the answer (1) or not (0).',
  'Only succeeded, collected, human-evaluated samples with a valid review and no uncertain match are compared; any other sample makes the row not comparable.',
  'A change of prompt, model, returned model, output cap, market, language, brand context or method makes the row not comparable; other context changes are listed beside the row.',
  'Improved means mentioned in this sample but not in the previous one; declined the reverse. One API sample is not consumer visibility, share of voice or a trend.',
  'Citations are not measured: samples are text-only without tools, and text links are not citations.',
] as const;
export const LIMITATIONS = 'API text samples are not consumer sessions, share of voice, visits or causal improvement; one sample per row side, so a change can be sampling noise.';
export const MESSAGES = {
  forbidden: 'You no longer have access to this project’s AI answer samples.',
  failed: 'The sample comparison is unavailable right now. Refresh this history page to try again.',
} as const;

/**
 * C04.2e: per prompt × engine, whether the project was mentioned in the newest finished AI answer sample versus the one
 * before it (`visibility-sample-compare-v1`). Worded as "mentioned in this sample, not in the previous one", never as
 * improved visibility; an ineligible side is "not measured", never a negative; citations are not measured.
 */
@Component({
  selector: 'app-visibility-compare',
  imports: [CompareChip, RouterLink],
  template: `
    <section class="vc" [attr.lang]="language()" aria-labelledby="vc-title">
      <h2 id="vc-title">{{ t("Mention changes vs the previous sample") }}</h2>
      <p class="muted">{{ t("For each prompt and engine, whether the project was mentioned in its newest finished sample compared with the sample before it.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Comparing the newest samples.") }}</p> }
      @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
      @if (result(); as data) {
        <p class="field-help">{{ t("Finished samples scanned:") }} {{ data.scope.scanned_samples }}
          @if (data.scope.has_more) { — {{ t("only the newest are scanned, so older samples are not compared.") }} }</p>
        @if (data.rows.length) {
          <ul class="vc-counts" [attr.aria-label]="t('Prompts and engines by change')">
            @for (state of counted(data); track state) {
              <li><app-compare-chip [state]="state" [label]="t(stateLabel(state)) + ': ' + data.counts[state]" /></li>
            }
          </ul>
          <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Mention changes per prompt and engine')">
            <table>
              <thead><tr><th scope="col">{{ t("Prompt and engine") }}</th><th scope="col">{{ t("Change") }}</th>
                <th scope="col">{{ t("Previous sample") }}</th><th scope="col">{{ t("This sample") }}</th>
                <th scope="col">{{ t("Context changes") }}</th></tr></thead>
              <tbody>
                @for (row of data.rows; track row.set_id + row.prompt_key + row.provider_id + row.requested_model) {
                  <tr>
                    <th scope="row"><span lang="">{{ row.prompt_key }}</span>
                      <span class="vc-sub muted"><span lang="en">{{ row.prompt_group }}</span> · {{ t("provider") }} #{{ row.provider_id }} · <span lang="">{{ row.requested_model }}</span></span></th>
                    <td class="vc-change"><app-compare-chip [state]="row.state" [label]="t(stateLabel(row.state))" />
                      @if (row.reason) { <span class="vc-sub">{{ t(reasonLabel(row.reason)) }}
                        @if (row.reason === 'context_changed') { <span lang="en">{{ fields(row.deciding_changes) }}</span> }</span> }</td>
                    @for (side of [row.previous, row.current]; track $index) {
                      <td class="vc-side">
                        @if (side) {
                          <strong>{{ mentionLabel(side) }}</strong>
                          <span class="muted">{{ when(side.collected_at ?? side.created_at) }}</span>
                          <a [routerLink]="['/app/visibility-samples', organizationId(), projectId(), side.sample_id]">{{ t("Sample") }} #{{ side.sample_id }}</a>
                        } @else { <span class="muted">—</span> }
                      </td>
                    }
                    <td class="vc-sub">
                      @if (row.context_changes === null) { — }
                      @else if (!row.context_changes.length) { {{ t("none") }} }
                      @else {
                        @if (row.deciding_changes?.length) { <span>{{ t("Deciding:") }} <span lang="en">{{ fields(row.deciding_changes) }}</span></span> }
                        @if (others(row).length) { <span>{{ t("Listed only:") }} <span lang="en">{{ fields(others(row)) }}</span></span> }
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <p class="empty-state">{{ t("No finished AI answer sample yet, so there is nothing to compare.") }}</p>
        }
        <p class="field-help">{{ t("Citations: not measured on these text-only samples.") }} {{ t(limitations) }}</p>
      }
      <details class="vc-method">
        <summary>{{ t("How samples are compared") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .vc { display: grid; gap: var(--space-3); }
    .vc h2, .vc p { margin: 0; }
    .vc-counts { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    table { width: 100%; }
    th[scope="row"] { min-width: 10rem; max-width: 22rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    th[scope="row"], .vc-change, .vc-side, td.vc-sub { vertical-align: top; }
    .vc-change, .vc-side, td.vc-sub { display: table-cell; }
    .vc-sub { display: block; font-size: var(--text-sm); overflow-wrap: anywhere; }
    .vc-side > * { display: block; }
    td.vc-sub > span { display: block; }
  `,
})
export class VisibilityCompare {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly rules = RULES;
  readonly method = METHOD;
  readonly limitations = LIMITATIONS;
  readonly result = signal<VisibilityCompareResult | null>(null);
  readonly loading = signal(false);
  readonly message = signal('');
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // Only the project scope triggers a request; a language switch re-words the same answer.
    effect(() => {
      const organization = this.organizationId(), project = this.projectId();
      untracked(() => void this.load(organization, project));
    });
    destroy.onDestroy(() => this.request++);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(visibilityCompareTurkish, text) : text; }

  async load(organization: number, project: number) {
    const request = ++this.request;
    this.result.set(null); this.message.set(''); this.loading.set(true);
    try {
      const response = await this.api.visibilityCompare(organization, project);
      if (request !== this.request) return;
      const body = response.status === 200 ? readVisibilityCompare(response.body, project) : null;
      if (body) this.result.set(body);
      else this.message.set(response.status === 403 || response.status === 404 ? MESSAGES.forbidden : MESSAGES.failed);
    } catch {
      if (request === this.request) this.message.set(MESSAGES.failed);
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  counted(data: VisibilityCompareResult) { return SERVED.filter((state) => data.counts[state] > 0); }
  stateLabel(state: string) { return STATE_LABELS[state] ?? 'Not comparable'; }
  reasonLabel(reason: string) { return REASONS[reason] ?? reason; }
  mentionLabel(side: Side) {
    return this.t(side.mentioned === true ? 'Mentioned' : side.mentioned === false ? 'Not mentioned' : EXCLUSIONS[side.exclusion] ?? 'Not measured');
  }
  fields(list: string[] | null) { return (list ?? []).map((field) => field.replaceAll('_', ' ')).join(', '); }
  others(row: Row) { return (row.context_changes ?? []).filter((field) => !row.deciding_changes?.includes(field)); }
  when(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const textOrNull = (value: unknown) => value === null || typeof value === 'string';
const isFieldList = (value: unknown): value is string[] => Array.isArray(value) && value.every((field) => typeof field === 'string');

function isSide(value: unknown): value is Side {
  if (!isRecord(value) || !isId(value['sample_id']) || typeof value['status'] !== 'string' || typeof value['created_at'] !== 'string'
    || !textOrNull(value['collected_at']) || !textOrNull(value['returned_model'])
    || !(value['review_revision'] === null || isId(value['review_revision']))) return false;
  // An eligible side has a true/false mention; an excluded side has none (never a negative).
  return value['exclusion'] === '' ? typeof value['mentioned'] === 'boolean'
    : value['mentioned'] === null && typeof value['exclusion'] === 'string' && value['exclusion'] in EXCLUSIONS;
}

/** Each state fixes the reason, which sides exist and, for a measured change, the direction of the mention. */
function isRow(value: unknown, hasMore: boolean): boolean {
  if (!isRecord(value) || typeof value['set_id'] !== 'string' || typeof value['prompt_key'] !== 'string'
    || typeof value['prompt_group'] !== 'string' || !isId(value['provider_id']) || typeof value['requested_model'] !== 'string'
    || !isRecord(value['citation']) || value['citation']['state'] !== 'unavailable' || !isSide(value['current'])) return false;
  const current = value['current'], previous = value['previous'], reason = value['reason'];
  if (value['state'] === 'no_baseline') {
    return previous === null && value['context_changes'] === null && value['deciding_changes'] === null
      && (reason === 'no_earlier_sample' || reason === 'baseline_not_loaded' && hasMore);
  }
  const changes = value['context_changes'], deciding = value['deciding_changes'];
  if (!isSide(previous) || !isFieldList(changes) || !isFieldList(deciding) || !deciding.every((field) => changes.includes(field))) return false;
  const eligible = previous.exclusion === '' && current.exclusion === '';
  switch (value['state']) {
    case 'improved': return reason === '' && eligible && !deciding.length && previous.mentioned === false && current.mentioned === true;
    case 'declined': return reason === '' && eligible && !deciding.length && previous.mentioned === true && current.mentioned === false;
    case 'unchanged': return reason === '' && eligible && !deciding.length && previous.mentioned === current.mentioned;
    // Eligibility is checked before context, so an ineligible row may still list deciding changes.
    case 'not_comparable': return reason === 'sample_not_eligible' ? !eligible : reason === 'context_changed' && eligible && deciding.length > 0;
    default: return false;
  }
}

/** The whole answer is rejected unless it is this project's and this method's, with only sample states and well-formed rows. */
export function readVisibilityCompare(body: Record<string, unknown>, projectId: number): VisibilityCompareResult | null {
  const scope = body['scope'], counts = body['counts'], rows = body['rows'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || body['metric'] !== 'project_mentioned'
    || body['higher_is_better'] !== true || body['citation_measurement'] !== 'unavailable' || typeof body['limitations'] !== 'string'
    || !isRecord(scope) || !isCount(scope['scanned_samples']) || !isId(scope['scan_limit']) || typeof scope['has_more'] !== 'boolean'
    || !isRecord(counts) || !Object.values(counts).every(isCount) || !Array.isArray(rows)) return null;
  const hasMore = scope['has_more'];
  return rows.every((row) => isRow(row, hasMore))
    && SERVED.every((state) => counts[state] === rows.filter((row) => row.state === state).length)
    ? body as unknown as VisibilityCompareResult : null;
}

export const visibilityCompareTurkish: Readonly<Record<string, string>> = {
  'Mention changes vs the previous sample': 'Önceki örneğe göre anılma değişimleri',
  'For each prompt and engine, whether the project was mentioned in its newest finished sample compared with the sample before it.':
    'Her istem ve motor için projenin en yeni tamamlanmış örnekte anılıp anılmadığını, ondan önceki örnekle karşılaştırır.',
  'Comparing the newest samples.': 'En yeni örnekler karşılaştırılıyor.',
  'Finished samples scanned:': 'Taranan tamamlanmış örnekler:',
  'only the newest are scanned, so older samples are not compared.': 'yalnızca en yeniler taranır, bu yüzden daha eski örnekler karşılaştırılmaz.',
  'Prompts and engines by change': 'Değişime göre istemler ve motorlar',
  'Mention changes per prompt and engine': 'İstem ve motor başına anılma değişimleri',
  'Prompt and engine': 'İstem ve motor', 'Change': 'Değişim', 'Previous sample': 'Önceki örnek', 'This sample': 'Bu örnek',
  'Context changes': 'Bağlam değişiklikleri', 'provider': 'sağlayıcı', 'Sample': 'Örnek', 'none': 'yok',
  'Deciding:': 'Belirleyici:', 'Listed only:': 'Yalnızca listelenen:',
  'Mentioned': 'Anıldı', 'Not mentioned': 'Anılmadı', 'Not measured': 'Ölçülmedi', 'Date unknown': 'Tarih bilinmiyor',
  'No finished AI answer sample yet, so there is nothing to compare.': 'Henüz tamamlanmış bir yapay zekâ yanıt örneği yok, bu yüzden karşılaştırılacak bir şey yok.',
  'Citations: not measured on these text-only samples.': 'Atıflar: bu yalnızca metin örneklerinde ölçülmez.',
  'How samples are compared': 'Örnekler nasıl karşılaştırılır', 'Method': 'Yöntem',
  [STATE_LABELS['improved']]: 'Bu örnekte anıldı, öncekinde anılmadı',
  [STATE_LABELS['declined']]: 'Önceki örnekte anıldı, bunda anılmadı',
  [STATE_LABELS['unchanged']]: 'İki örnekte de aynı', [STATE_LABELS['not_comparable']]: 'Karşılaştırılamaz',
  [STATE_LABELS['no_baseline']]: 'Önceki örnek yok',
  [REASONS['sample_not_eligible']]: 'İki örnekten biri karşılaştırmaya uygun değil.',
  [REASONS['context_changed']]: 'İstem, model, marka bağlamı veya yöntem değişti:',
  [REASONS['no_earlier_sample']]: 'Bu, bu istem ve motorun tek tamamlanmış örneği.',
  [REASONS['baseline_not_loaded']]: 'Taranan en yeni örneklerin ötesinde daha önceki bir örnek olabilir.',
  [EXCLUSIONS['failed_partial_cancelled_unknown_or_not_collected']]: 'Ölçülmedi: örnek başarılı olmadı veya toplanmadı',
  [EXCLUSIONS['unevaluated']]: 'Ölçülmedi: henüz bir kişi tarafından incelenmedi',
  [EXCLUSIONS['invalid_or_changed_evidence']]: 'Ölçülmedi: kanıtı geçersiz veya incelemeden sonra değişti',
  [EXCLUSIONS['uncertain_entity']]: 'Ölçülmedi: bir eşleşme belirsiz olarak işaretli',
  [RULES[0]]: 'İstem ve motor (sağlayıcı ve istenen model) başına bir satır: en yeni tamamlanmış örneği, ondan öncekiyle karşılaştırılır.',
  [RULES[1]]: 'Ölçüt, yanıtta bir kişi tarafından onaylanmış bir marka veya proje alan adı anılmasının bulunup (1) bulunmadığıdır (0).',
  [RULES[2]]: 'Yalnızca başarılı, toplanmış, bir kişi tarafından değerlendirilmiş, incelemesi geçerli ve belirsiz eşleşmesi olmayan örnekler karşılaştırılır; başka her örnek satırı karşılaştırılamaz yapar.',
  [RULES[3]]: 'İstem, model, dönen model, çıktı sınırı, pazar, dil, marka bağlamı veya yöntem değişikliği satırı karşılaştırılamaz yapar; diğer bağlam değişiklikleri satırın yanında listelenir.',
  [RULES[4]]: 'İyileşme, bu örnekte anılıp öncekinde anılmamak demektir; düşüş bunun tersidir. Tek bir API örneği tüketici görünürlüğü, ses payı veya bir eğilim değildir.',
  [RULES[5]]: 'Atıflar ölçülmez: örnekler araçsız yalnızca metindir ve metindeki bağlantılar atıf değildir.',
  [LIMITATIONS]: 'API metin örnekleri tüketici oturumları, ses payı, ziyaretler veya nedensel iyileşme değildir; satırın her iki tarafında tek örnek vardır, bu yüzden bir değişim örnekleme gürültüsü olabilir.',
  [MESSAGES.forbidden]: 'Bu projenin yapay zekâ yanıt örneklerine artık erişiminiz yok.',
  [MESSAGES.failed]: 'Örnek karşılaştırması şu anda kullanılamıyor. Yeniden denemek için bu geçmiş sayfasını yenileyin.',
};
