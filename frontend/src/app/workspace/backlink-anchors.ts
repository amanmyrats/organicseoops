import { Component, DestroyRef, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { BACKLINK_SCOPE_TURKISH, BACKLINK_WHOLE_PROPERTY, BacklinkSnapshotOption, Side, backlinkLinkId, restoreBacklinkPanel, backlinkScopeEmptyText, backlinkScopeNotes, backlinkWholeProperty, isSide } from './backlink-compare';

const METHOD = 'backlink-anchor-profile-v1';
/** Mirrors `backlink_anchors.BUCKETS` / `FLAGS` (the served rules are English only). */
const BUCKETS = ['no_text', 'url', 'branded', 'exact_match', 'commercial', 'generic', 'other'] as const;
const SHARE_BUCKETS = BUCKETS.filter((bucket) => bucket !== 'no_text');
const FLAGS = ['exact_match_share_high', 'money_anchor_share_high', 'single_anchor_dominates'] as const;
const REASONS = ['no_rows', 'too_few_rows_with_anchor_text'] as const;
export const BUCKET_LABELS: Readonly<Record<string, string>> = {
  no_text: 'No anchor text', url: 'Web address or one of the project’s own hosts', branded: 'Contains a brand name',
  exact_match: 'Equals a tracked keyword or seed topic', commercial: 'Contains a commercial term', generic: 'Generic phrase', other: 'Other',
};
export const FLAG_LABELS: Readonly<Record<string, string>> = {
  exact_match_share_high: 'Exact-match anchors reach the draft threshold',
  money_anchor_share_high: 'Exact-match plus commercial anchors reach the draft threshold',
  single_anchor_dominates: 'One repeated non-branded anchor reaches the draft threshold',
};
export const REASON_LABELS: Readonly<Record<string, string>> = {
  no_rows: 'The stored sample holds no rows to read. Not evaluated, which is not a clean result.',
  too_few_rows_with_anchor_text: 'Too few rows carry anchor text to read a profile. Not evaluated, which is not a clean result.',
};
export const RULES = [
  'The sample is the stored 20-record index sample of one target; it is not a complete anchor profile.',
  'Each row with anchor text lands in the first matching bucket of this order: web address or own host, brand name, exact keyword match, commercial term, generic phrase, other. Rows without anchor text are counted as no text and left out of every share.',
  'Matching ignores case. Stored anchors are cut at 256 characters. The commercial and generic lists are fixed English and Turkish lists, not a language model.',
  'A share is its bucket’s rows divided by the rows with anchor text, shown beside both counts.',
  'A flag is raised when the exact-match share, the exact-match plus commercial share, or the share of one repeated non-branded anchor reaches its draft threshold. Below the minimum rows with anchor text the profile is not evaluated, never all clear.',
  'A flag is a prompt to review the links by hand, not proof of a penalty or of manipulation. Nothing is disavowed or sent.',
] as const;
export const MESSAGES = {
  notFound: 'This snapshot can no longer be read, for example because its target or access changed. Choose another snapshot.',
  badRequest: 'Choose one backlink snapshot from this project.',
  forbidden: 'You no longer have access to this project’s backlink snapshots.',
  failed: 'The anchor profile is unavailable right now. Try again later.',
} as const;

type Share = { rows: number; of: number; percent: number | null };
type Thresholds = { exact_match_percent: number; money_anchor_percent: number; single_anchor_percent: number; single_anchor_min_rows: number; status: string };
export type AnchorProfile = { project_id: number; method: string; state: 'flagged' | 'no_flags' | 'not_evaluated'; reason: string | null; flags: string[];
  counts: Record<string, number>; shares: Record<string, Share>; top_repeated_anchors: { anchor: string; rows: number; of: number; percent: number | null }[];
  thresholds: Thresholds; min_rows_with_anchor_text: number; target: Side; scope?: unknown };

/**
 * C08.2c: the anchor-text profile of one stored 20-record backlink index sample (`backlink-anchor-profile-v1`). Flags are a
 * prompt to review by hand, never proof of manipulation or a penalty. Anchors are untrusted text, never links.
 */
@Component({
  selector: 'app-backlink-anchors',
  template: `
    <section class="bla" [attr.lang]="language()" aria-labelledby="bla-title">
      <h2 id="bla-title">{{ t("Anchor text profile") }}</h2>
      <p class="muted">{{ t("How the anchor texts in one stored sample split into groups, with flags for a pattern worth reviewing. A prompt to review, not proof of manipulation.") }}</p>
      @if (!snapshots().length) {
        <p class="field-help">{{ t("No snapshot on this page can be read yet. Only succeeded snapshots whose target is still current are shown.") }}</p>
      } @else {
        <form class="filter-bar" (submit)="$event.preventDefault(); load()">
          <div class="field">
            <label for="bla-target">{{ t("Snapshot") }}</label>
            <select id="bla-target" [disabled]="loading()" (change)="pick(+$any($event.target).value)">
              @for (item of snapshots(); track item.job_id) {
                <option [value]="item.job_id" [selected]="item.job_id === targetId()">{{ optionLabel(item) }}</option>
              }
            </select>
          </div>
          <button type="submit" class="bla-submit" [disabled]="loading() || targetId() === null">{{ t("Show anchor profile") }}</button>
        </form>
        @if (loading()) { <p role="status" class="is-loading">{{ t("Reading the stored sample.") }}</p> }
        @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
        @if (result(); as data) {
          <div class="card bla-side">
            <p><strong>{{ when(data.target.collected_at) }}</strong> <span class="muted">· {{ t("Snapshot") }} #{{ data.target.job_id }}</span></p>
            <p class="muted"><span lang="">{{ data.target.hostname }}</span> · {{ t(data.target.scope === 'project' ? 'Project' : 'Competitor') }}</p>
          </div>
          @for (note of scopeNotes(data); track $index) { <p class="field-help">{{ note }}</p> }
          @if (wholeProperty(data)) { <p class="field-help">{{ t(wholePropertyText) }}</p> }
          <ul class="bla-counts" [attr.aria-label]="t('Rows in this sample')">
            <li>{{ t("Retained rows") }}: <strong>{{ data.counts['rows'] }}</strong></li>
            <li>{{ t("Rows with anchor text") }}: <strong>{{ data.counts['with_anchor_text'] }}</strong> {{ t("of") }} {{ data.counts['rows'] }}</li>
            <li>{{ t("Stored anchors cut at 256 characters") }}: <strong>{{ data.counts['truncated_anchors'] }}</strong></li>
          </ul>

          @if (data.state === 'not_evaluated') {
            <p role="status" class="alert alert-warning">{{ t(reasonLabel(data.reason)) }}
              {{ t("At least") }} {{ data.min_rows_with_anchor_text }} {{ t("rows with anchor text are needed.") }}</p>
          } @else if (data.state === 'flagged') {
            <div role="status" class="alert alert-warning">
              <p><strong>{{ t("Worth reviewing by hand") }}</strong></p>
              <ul>@for (flag of data.flags; track flag) { <li>{{ t(flagLabel(flag)) }}</li> }</ul>
              <p>{{ t("A flag is a prompt to review these links, not proof of a penalty or of manipulation. Nothing is disavowed or sent.") }}</p>
            </div>
          } @else {
            <p role="status">{{ t("No flag was raised in this sample. This is not proof that the anchor profile is natural, because the sample holds at most 20 links.") }}</p>
          }

          <h3>{{ t("Anchor groups") }}</h3>
          <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Anchor groups')">
            <table>
              <thead><tr><th scope="col">{{ t("Group") }}</th><th scope="col">{{ t("Rows") }}</th><th scope="col">{{ t("Share of rows with anchor text") }}</th></tr></thead>
              <tbody>
                @for (bucket of shareBuckets; track bucket) {
                  <tr>
                    <th scope="row">{{ t(bucketLabel(bucket)) }}</th>
                    <td>{{ data.shares[bucket].rows }} {{ t("of") }} {{ data.shares[bucket].of }}</td>
                    <td>{{ data.shares[bucket].percent === null ? '—' : data.shares[bucket].percent + '%' }}</td>
                  </tr>
                }
                <tr>
                  <th scope="row">{{ t(bucketLabel('no_text')) }}</th>
                  <td>{{ data.counts['no_text'] }} {{ t("of") }} {{ data.counts['rows'] }}</td>
                  <td>{{ t("Left out of every share") }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <h3>{{ t("Most repeated anchors") }}</h3>
          @if (data.top_repeated_anchors.length) {
            <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Most repeated anchors')">
              <table>
                <thead><tr><th scope="col">{{ t("Anchor") }}</th><th scope="col">{{ t("Rows") }}</th><th scope="col">{{ t("Share of rows with anchor text") }}</th></tr></thead>
                <tbody>
                  @for (item of data.top_repeated_anchors; track item.anchor) {
                    <tr><th scope="row"><span lang="">{{ item.anchor }}</span></th><td>{{ item.rows }} {{ t("of") }} {{ item.of }}</td>
                      <td>{{ item.percent === null ? '—' : item.percent + '%' }}</td></tr>
                  }
                </tbody>
              </table>
            </div>
            <p class="field-help">{{ t("Brand-name, web-address and empty anchors are not listed here.") }}</p>
          } @else { <p class="empty-state">{{ t("No non-branded anchor text to list in this sample.") }}</p> }

          <h3>{{ t("Draft thresholds (pending confirmation)") }}</h3>
          <ul class="bla-counts" [attr.aria-label]="t('Draft thresholds (pending confirmation)')">
            <li>{{ t("Exact-match share at or above") }}: <strong>{{ data.thresholds.exact_match_percent }}%</strong></li>
            <li>{{ t("Exact-match plus commercial share at or above") }}: <strong>{{ data.thresholds.money_anchor_percent }}%</strong></li>
            <li>{{ t("One repeated non-branded anchor at or above") }}: <strong>{{ data.thresholds.single_anchor_percent }}%</strong>
              {{ t("and at least") }} {{ data.thresholds.single_anchor_min_rows }} {{ t("rows") }}</li>
            <li>{{ t("Rows with anchor text needed to evaluate") }}: <strong>{{ data.min_rows_with_anchor_text }}</strong></li>
          </ul>
          <p class="field-help">{{ t("These values are drafts and may change after they are confirmed.") }}</p>
        }
      }
      <details class="bla-method">
        <summary>{{ t("How the anchor profile is read") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .bla { display: grid; gap: var(--space-3); }
    .bla h2, .bla h3, .bla p { margin: 0; }
    .bla-submit { align-self: end; }
    .bla-side { display: grid; gap: var(--space-1); align-content: start; margin: 0; max-width: 28rem; }
    .bla-counts { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; padding: 0; list-style: none; }
    table { width: 100%; }
    th[scope="row"] { min-width: 12rem; max-width: 28rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    td span[lang=""] { overflow-wrap: anywhere; }
  `,
})
export class BacklinkAnchors {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly snapshots = input<BacklinkSnapshotOption[]>([]);
  /** C23.1c: the snapshot the page link holds (the parent page owns the address); read once per snapshot list, never tracked. */
  readonly linked = input<number | null>(null);
  /** C23.1c: read a linked snapshot that resolved (only on the first list after the link was opened). */
  readonly runLinked = input(false);
  /** C23.1c: the snapshot as the link should hold it, after a choice or when a linked id did not resolve. */
  readonly picked = output<number | null>();
  readonly rules = RULES;
  readonly method = METHOD;
  readonly shareBuckets = SHARE_BUCKETS;
  readonly wholePropertyText = BACKLINK_WHOLE_PROPERTY;
  readonly target = signal<number | null>(null);
  readonly result = signal<AnchorProfile | null>(null);
  readonly loading = signal(false);
  readonly message = signal<string>('');
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or snapshot list drops a result that may no longer match the picker.
    effect(() => {
      this.projectId(); this.snapshots();
      untracked(() => { this.request++; this.result.set(null); this.message.set(''); this.loading.set(false); restoreBacklinkPanel(this, this.snapshots()); });
    });
    destroy.onDestroy(() => this.request++);
  }

  pick(value: number) { this.target.set(value); this.picked.emit(backlinkLinkId(this.snapshots(), this.targetId())); }

  targetId() {
    const chosen = this.target(), rows = this.snapshots();
    return (chosen !== null && rows.some((row) => row.job_id === chosen) ? chosen : rows[0]?.job_id) ?? null;
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(backlinkAnchorsTurkish, text) : text; }

  async load() {
    const chosen = this.targetId();
    if (chosen === null) return;
    const request = ++this.request, project = this.projectId();
    this.loading.set(true); this.message.set('');
    try {
      const response = await this.api.projectBacklinkAnchors(this.organizationId(), project, chosen);
      if (request !== this.request) return;
      const body = response.status === 200 ? readBacklinkAnchors(response.body, project, chosen) : null;
      if (body) { this.result.set(body); return; }
      this.result.set(null);
      this.message.set(response.status === 404 ? MESSAGES.notFound : response.status === 400 ? MESSAGES.badRequest
        : response.status === 403 ? MESSAGES.forbidden : MESSAGES.failed);
    } catch {
      if (request === this.request) { this.result.set(null); this.message.set(MESSAGES.failed); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  bucketLabel(bucket: string) { return BUCKET_LABELS[bucket] ?? BUCKET_LABELS['other']; }
  flagLabel(flag: string) { return FLAG_LABELS[flag] ?? FLAG_LABELS['exact_match_share_high']; }
  reasonLabel(reason: string | null) { return REASON_LABELS[reason ?? ''] ?? REASON_LABELS['too_few_rows_with_anchor_text']; }
  scopeNotes(data: AnchorProfile) { return backlinkScopeNotes(data.scope, (text) => this.t(text)); }
  wholeProperty(data: AnchorProfile) { return backlinkWholeProperty(data.scope); }
  optionLabel(item: BacklinkSnapshotOption) {
    return `#${item.job_id} · ${this.t(item.scope === 'project' ? 'Project' : 'Competitor')} · ${item.hostname} · ${this.when(item.created_at)}`;
  }
  when(value: string | null) {
    const date = new Date(value ?? '');
    return value === null || Number.isNaN(date.getTime()) ? this.t('Date unknown')
      : new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const percentOrNull = (value: unknown, rows: number, of: number) => of === 0 ? value === null
  : typeof value === 'number' && value >= 0 && value <= 100 && Math.abs(value - Math.round(rows * 1000 / of) / 10) <= 0.1;

/**
 * The whole answer is rejected unless it is this project's, this method's and this snapshot's, with counts that add up,
 * shares that match their counts and only the states, flags and reasons the server defines.
 */
export function readBacklinkAnchors(body: Record<string, unknown>, projectId: number, target: number): AnchorProfile | null {
  const served = body['target'], counts = body['counts'], shares = body['shares'], top = body['top_repeated_anchors'], flags = body['flags'];
  const thresholds = body['thresholds'], state = body['state'], reason = body['reason'], minRows = body['min_rows_with_anchor_text'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || !isSide(served) || served.job_id !== target
    || !isRecord(counts) || !isRecord(shares) || !Array.isArray(top) || !Array.isArray(flags) || !isRecord(thresholds)
    || (state !== 'flagged' && state !== 'no_flags' && state !== 'not_evaluated') || !isCount(minRows)) return null;
  if (!['rows', 'with_anchor_text', 'truncated_anchors', ...BUCKETS].every((key) => isCount(counts[key]))
    || Object.keys(counts).length !== 3 + BUCKETS.length || (counts['rows'] as number) > 20) return null;
  const rows = counts['rows'] as number, analysed = counts['with_anchor_text'] as number;
  if (BUCKETS.reduce((sum, key) => sum + (counts[key] as number), 0) !== rows || analysed !== rows - (counts['no_text'] as number)
    || (counts['truncated_anchors'] as number) > analysed) return null;
  if (Object.keys(shares).length !== SHARE_BUCKETS.length || !SHARE_BUCKETS.every((key) => {
    const share = shares[key];
    return isRecord(share) && share['rows'] === counts[key] && share['of'] === analysed && percentOrNull(share['percent'], share['rows'] as number, analysed);
  })) return null;
  if (flags.length > FLAGS.length || new Set(flags).size !== flags.length || !flags.every((flag) => typeof flag === 'string' && (FLAGS as readonly string[]).includes(flag))
    || (state === 'flagged') !== (flags.length > 0) || (state === 'not_evaluated') !== (reason !== null)
    || (reason !== null && !(REASONS as readonly string[]).includes(reason as string))
    || (state === 'not_evaluated' && (reason === 'no_rows') !== (rows === 0))) return null;
  if (top.length > 5 || !top.every((item) => isRecord(item) && typeof item['anchor'] === 'string' && !!item['anchor'] && Array.from(item['anchor']).length <= 256
    && isCount(item['rows']) && (item['rows'] as number) >= 1 && item['of'] === analysed && percentOrNull(item['percent'], item['rows'] as number, analysed))) return null;
  if (!['exact_match_percent', 'money_anchor_percent', 'single_anchor_percent', 'single_anchor_min_rows'].every((key) => isCount(thresholds[key]))
    || thresholds['status'] !== 'draft_pending_confirmation') return null;
  return body as unknown as AnchorProfile;
}

export const backlinkAnchorsTurkish: Readonly<Record<string, string>> = {
  ...BACKLINK_SCOPE_TURKISH,
  'Anchor text profile': 'Bağlantı metni profili',
  'How the anchor texts in one stored sample split into groups, with flags for a pattern worth reviewing. A prompt to review, not proof of manipulation.':
    'Saklanan tek bir örneklemdeki bağlantı metinlerinin gruplara nasıl dağıldığı ve gözden geçirmeye değer bir örüntü için işaretler. Gözden geçirme çağrısıdır; manipülasyon kanıtı değildir.',
  'No snapshot on this page can be read yet. Only succeeded snapshots whose target is still current are shown.':
    'Bu sayfadaki hiçbir anlık görüntü henüz okunamıyor. Yalnızca başarılı olan ve hedefi hâlâ güncel olan anlık görüntüler gösterilir.',
  'Snapshot': 'Anlık görüntü', 'Show anchor profile': 'Bağlantı metni profilini göster', 'Reading the stored sample.': 'Saklanan örneklem okunuyor.',
  'Project': 'Proje', 'Competitor': 'Rakip', 'Date unknown': 'Tarih bilinmiyor', 'Method': 'Yöntem', 'of': '/', 'rows': 'satır', 'Rows': 'Satırlar',
  'Rows in this sample': 'Bu örneklemdeki satırlar', 'Retained rows': 'Saklanan satırlar', 'Rows with anchor text': 'Bağlantı metni olan satırlar',
  'Stored anchors cut at 256 characters': '256 karakterde kesilen saklanan bağlantı metinleri',
  'At least': 'En az', 'rows with anchor text are needed.': 'satırın bağlantı metni olması gerekir.',
  'Worth reviewing by hand': 'Elle gözden geçirmeye değer',
  'A flag is a prompt to review these links, not proof of a penalty or of manipulation. Nothing is disavowed or sent.':
    'Bir işaret, bu bağlantıları gözden geçirme çağrısıdır; ceza veya manipülasyon kanıtı değildir. Hiçbir şey reddedilmez veya gönderilmez.',
  'No flag was raised in this sample. This is not proof that the anchor profile is natural, because the sample holds at most 20 links.':
    'Bu örneklemde işaret çıkmadı. Örneklem en fazla 20 bağlantı içerdiğinden bu, bağlantı metni profilinin doğal olduğunun kanıtı değildir.',
  'Anchor groups': 'Bağlantı metni grupları', 'Group': 'Grup', 'Share of rows with anchor text': 'Bağlantı metni olan satırlar içindeki pay',
  'Left out of every share': 'Hiçbir paya dahil edilmez',
  'Most repeated anchors': 'En çok tekrarlanan bağlantı metinleri', 'Anchor': 'Bağlantı metni',
  'Brand-name, web-address and empty anchors are not listed here.': 'Marka adı, web adresi ve boş bağlantı metinleri burada listelenmez.',
  'No non-branded anchor text to list in this sample.': 'Bu örneklemde listelenecek markasız bağlantı metni yok.',
  'Draft thresholds (pending confirmation)': 'Taslak eşikler (onay bekliyor)',
  'Exact-match share at or above': 'Tam eşleşme payı en az',
  'Exact-match plus commercial share at or above': 'Tam eşleşme artı ticari terim payı en az',
  'One repeated non-branded anchor at or above': 'Tekrarlanan tek bir markasız bağlantı metni en az',
  'and at least': 've en az', 'Rows with anchor text needed to evaluate': 'Değerlendirmek için gereken bağlantı metni olan satır sayısı',
  'These values are drafts and may change after they are confirmed.': 'Bu değerler taslaktır ve onaylandıktan sonra değişebilir.',
  'How the anchor profile is read': 'Bağlantı metni profili nasıl okunur',
  [BUCKET_LABELS['no_text']]: 'Bağlantı metni yok',
  [BUCKET_LABELS['url']]: 'Web adresi veya projenin kendi ana makinelerinden biri',
  [BUCKET_LABELS['branded']]: 'Marka adı içeriyor',
  [BUCKET_LABELS['exact_match']]: 'İzlenen bir anahtar kelimeye veya tohum konuya eşit',
  [BUCKET_LABELS['commercial']]: 'Ticari bir terim içeriyor',
  [BUCKET_LABELS['generic']]: 'Genel ifade', [BUCKET_LABELS['other']]: 'Diğer',
  [FLAG_LABELS['exact_match_share_high']]: 'Tam eşleşen bağlantı metinleri taslak eşiğe ulaştı',
  [FLAG_LABELS['money_anchor_share_high']]: 'Tam eşleşen artı ticari bağlantı metinleri taslak eşiğe ulaştı',
  [FLAG_LABELS['single_anchor_dominates']]: 'Tekrarlanan tek bir markasız bağlantı metni taslak eşiğe ulaştı',
  [REASON_LABELS['no_rows']]: 'Okunacak saklanan satır yok. Değerlendirilmedi; bu temiz bir sonuç değildir.',
  [REASON_LABELS['too_few_rows_with_anchor_text']]: 'Profil okumak için bağlantı metni olan satır çok az. Değerlendirilmedi; bu temiz bir sonuç değildir.',
  [RULES[0]]: 'Örneklem, bir hedefin saklanan 20 kayıtlık indeks örneklemidir; eksiksiz bir bağlantı metni profili değildir.',
  [RULES[1]]: 'Bağlantı metni olan her satır şu sıradaki ilk uyan gruba girer: web adresi veya kendi ana makine, marka adı, tam anahtar kelime eşleşmesi, ticari terim, genel ifade, diğer. Bağlantı metni olmayan satırlar “metin yok” olarak sayılır ve hiçbir paya dahil edilmez.',
  [RULES[2]]: 'Eşleştirme büyük/küçük harfi yok sayar. Saklanan bağlantı metinleri 256 karakterde kesilir. Ticari ve genel listeler sabit İngilizce ve Türkçe listelerdir; dil modeli değildir.',
  [RULES[3]]: 'Pay, grubun satırlarının bağlantı metni olan satırlara bölünmesidir ve her iki sayıyla birlikte gösterilir.',
  [RULES[4]]: 'Tam eşleşme payı, tam eşleşme artı ticari terim payı veya tekrarlanan tek bir markasız bağlantı metninin payı taslak eşiğine ulaştığında işaret çıkar. Bağlantı metni olan satır sayısı alt sınırın altındaysa profil değerlendirilmez; asla “sorun yok” sayılmaz.',
  [RULES[5]]: 'İşaret, bağlantıları elle gözden geçirme çağrısıdır; ceza veya manipülasyon kanıtı değildir. Hiçbir şey reddedilmez veya gönderilmez.',
  [MESSAGES.notFound]: 'Bu anlık görüntü artık okunamıyor; örneğin hedefi veya erişimi değişmiş olabilir. Başka bir anlık görüntü seçin.',
  [MESSAGES.badRequest]: 'Bu projeden bir geri bağlantı anlık görüntüsü seçin.',
  [MESSAGES.forbidden]: 'Bu projenin geri bağlantı anlık görüntülerine artık erişiminiz yok.',
  [MESSAGES.failed]: 'Bağlantı metni profili şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
};
