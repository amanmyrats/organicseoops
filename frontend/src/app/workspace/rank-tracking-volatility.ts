import { reviewedText } from '../translation-review';
import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import type { Limits, Markets, TrackedKeyword } from './project-rank-tracking';
import { readLinkedDevice } from './rank-tracking-metrics';

/** C21.1 response (`serp_volatility.compute` + `project_id` and `filters`); distances are strings with 3 decimals. */
export type VolatilityPair = { from_period: string; to_period: string; days_apart: number; distance: string | null; edits: number | null;
  results_compared: number | null; entered: number | null; left: number | null; reason: string | null };
export type VolatilityRow = { keyword_id: number; keyword: string; location_code: number; language_code: string; device: string; tags: string[];
  periods_sampled: number; pairs: VolatilityPair[]; pairs_with_distance: number; mean_distance: string | null; latest_distance: string | null;
  mean_days_apart: string | null; reason: string | null };
export type VolatilitySummary = { keywords_total: number; keywords_with_distance: number; keywords_without_distance: number;
  mean_distance: string | null; reason: string | null; max_pairs_per_keyword: number; collected_depth: number };
export type Volatility = { summary: VolatilitySummary; keywords: VolatilityRow[]; formula: Record<string, string>; notes: string[] };

const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };
export const VOLATILITY_FORMULAS: Record<string, string> = {
  top_10: 'Top 10 of one sample', distance: 'Distance between two samples', keyword_mean: 'Keyword mean', project_mean: 'Project mean',
};
export const VOLATILITY_REASONS: Record<string, string> = {
  no_observations: 'Not sampled yet.',
  needs_two_sampled_periods: 'Only one sampled period so far; a distance needs two.',
  no_pair_with_results: 'No two consecutive samples both returned results, so there is nothing to compare.',
  no_keyword_with_two_sampled_periods: 'No keyword has two comparable samples yet.',
};
const REASON_UNKNOWN = 'Not available for a reason this page does not describe yet.';
export const VOLATILITY_NOTES: Record<string, string> = {
  distance_is_between_consecutive_sampled_periods_not_calendar_days: 'Each distance is between two consecutive samples of one keyword, not per calendar day: the schedule sets the spacing, shown beside each keyword.',
  missing_periods_not_filled_see_days_apart: 'Missed or paused periods are not filled in; a longer gap shows as more days between samples.',
  score_is_this_projects_sampled_keywords_not_a_market_index: 'The number covers this project’s own sampled keywords only. It is not a market-wide volatility index, and two projects’ numbers are not comparable.',
  top_10_is_the_provider_response_at_sample_time_and_can_differ_by_location_device_and_personalization: 'Each top 10 is the provider’s response at sample time for one market and device; location, device and personalization can change it.',
  empty_top_10_gives_no_distance: 'A sample with an empty top 10 gives no distance, never 0.',
  no_ranking_or_traffic_guarantee: 'This is a descriptive measure with no ranking or traffic guarantee; no “stable” or “volatile” threshold is applied.',
};

@Component({
  selector: 'app-rank-tracking-volatility',
  template: `
    <section class="rtv" aria-labelledby="rtv-title">
      <h2 id="rtv-title" tabindex="-1">{{ t("Search result volatility") }}</h2>
      <p class="muted">{{ t("How much each keyword’s returned top 10 changed between consecutive samples, read from the stored samples only; nothing is requested to show this. 0 means the same results in the same order; 1 means no position holds the same result.") }}</p>
      @if (!keywords().length) {
        <p class="rtv-empty">{{ t("No keyword is tracked yet, so there is nothing to compare.") }}</p>
      } @else {
        <div class="rtv-filters">
          <div class="field"><label for="rtv-tag">{{ t("Tag") }}</label>
            <select id="rtv-tag" (change)="setTag($any($event.target).value)">
              <option value="" [selected]="tag() === ''">{{ t("All tags") }}</option>
              @for (item of tags(); track item) { <option [value]="item" [selected]="item === tag()" lang="">{{ item }}</option> }
            </select></div>
          <div class="field"><label for="rtv-device">{{ t("Device") }}</label>
            <select id="rtv-device" (change)="setDevice($any($event.target).value)">
              <option value="" [selected]="device() === ''">{{ t("All devices") }}</option>
              @for (item of limits().devices; track item) { <option [value]="item" [selected]="item === device()">{{ t(deviceLabel(item)) }}</option> }
            </select></div>
        </div>
        @if (error()) { <p role="alert">{{ t(error()) }}</p> }
        @if (loading()) { <p role="status" class="is-loading">{{ t("Loading search result volatility.") }}</p> }
        @if (volatility(); as v) {
          @if (!v.summary.keywords_total) {
            <p class="rtv-empty">{{ t("No tracked keyword matches these filters.") }}</p>
          } @else {
            <ul class="metric-grid rtv-tiles" [attr.aria-label]="t('Search result volatility')">
              <li class="metric-tile"><span class="metric-label">{{ t("Project mean distance") }}</span>
                <span class="metric-value">{{ v.summary.mean_distance === null ? t("Not available yet") : dec(v.summary.mean_distance) }}</span>
                <span class="metric-hint">{{ v.summary.mean_distance === null ? t(reason(v.summary.reason))
                  : fill("Mean of {count} keyword means; each keyword counts once.", { count: v.summary.keywords_with_distance }) }}</span></li>
              <li class="metric-tile"><span class="metric-label">{{ t("Keywords compared") }}</span>
                <span class="metric-value">{{ v.summary.keywords_with_distance }} / {{ v.summary.keywords_total }}</span>
                <span class="metric-hint">{{ fill("{count} without two comparable samples yet", { count: v.summary.keywords_without_distance }) }}</span></li>
            </ul>
            <p class="muted rtv-limits">{{ fill("Each keyword reads at most its newest {count} pairs of consecutive samples. The schedule sets the spacing, so a distance is between consecutive samples, not per day.", { count: v.summary.max_pairs_per_keyword }) }}</p>
            <p class="muted rtv-scope">{{ t("A descriptive measure of this project’s tracked keywords only, not a market-wide volatility index, with no ranking or traffic guarantee.") }}</p>
            <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Distance between consecutive samples per keyword')">
              <table class="rtv-table">
                <caption>{{ t("Distance between consecutive samples per keyword") }}</caption>
                <thead><tr><th scope="col">{{ t("Keyword") }}</th><th scope="col">{{ t("Mean distance") }}</th><th scope="col">{{ t("Latest distance") }}</th>
                  <th scope="col">{{ t("Days between samples") }}</th><th scope="col">{{ t("Pairs compared") }}</th></tr></thead>
                <tbody>@for (row of v.keywords; track row.keyword_id) {
                  <tr>
                    <th scope="row"><span lang="">{{ row.keyword }}</span><span class="rtv-sub">{{ marketText(row) }} · {{ t(deviceLabel(row.device)) }}</span></th>
                    <td>@if (row.mean_distance !== null) { <strong>{{ dec(row.mean_distance) }}</strong> } @else { {{ t(reason(row.reason)) }} }</td>
                    <td>@if (latestPair(row); as pair) { {{ dec(pair.distance!) }}
                        <span class="rtv-sub">{{ day(pair.to_period) }} {{ t("vs") }} {{ day(pair.from_period) }}</span>
                        <span class="rtv-sub">{{ fill("Edits: {edits} of {count} positions · entered: {entered} · left: {left}", { edits: pair.edits!, count: pair.results_compared!, entered: pair.entered!, left: pair.left! }) }}</span> }
                      @else { — }</td>
                    <td>@if (row.mean_days_apart !== null) { {{ fill("{days} days on average", { days: dec(row.mean_days_apart) }) }}
                        @if (latestPair(row); as pair) { <span class="rtv-sub">{{ fill("Latest pair: {days} days apart", { days: pair.days_apart }) }}</span> } }
                      @else { — }</td>
                    <td>{{ fill("{shown} of {total}", { shown: row.pairs_with_distance, total: row.pairs.length }) }}
                      <span class="rtv-sub">{{ fill("{count} sampled periods read", { count: row.periods_sampled }) }}</span></td>
                  </tr>
                }</tbody>
              </table>
            </div>
          }
          <details class="rtv-method">
            <summary>{{ t("How volatility is calculated") }}</summary>
            <dl>@for (entry of formulaRows(v.formula); track entry[0]) {
              <dt>{{ t(formulaLabel(entry[0])) }}</dt><dd lang="en">{{ entry[1] }}</dd>
            }</dl>
            <ul>@for (note of v.notes; track note) { @if (noteText(note); as text) { <li>{{ t(text) }}</li> } }
              <li>{{ t("The distance counts order: two results swapping places is 2 edits even when no result entered or left the top 10.") }}</li></ul>
          </details>
        }
      }
    </section>`,
  styles: `
    .rtv { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .rtv > * { margin: 0; }
    .rtv-filters { display: flex; flex-wrap: wrap; gap: var(--space-3); } .rtv-filters .field { flex: 1 1 12rem; min-width: 0; margin: 0; }
    .rtv-filters select { width: 100%; }
    .rtv .metric-grid { margin: 0; }
    .rtv-table { min-width: 44rem; }
    .rtv-sub { display: block; color: var(--color-text-muted); font-size: var(--text-xs); }
    .rtv-method dl { display: grid; gap: var(--space-1); } .rtv-method dd { margin: 0 0 var(--space-2); }
  `,
})
export class RankTrackingVolatility {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  readonly limits = input.required<Limits>();
  /** C23.1d: the device from the page link; the page owns the address, so a choice goes back as an output. */
  readonly linkedDevice = input<string | null>(null);
  readonly devicePicked = output<string | null>();
  private linkRead = false;
  readonly tag = signal('');
  readonly device = signal('');
  readonly loading = signal(false);
  readonly error = signal('');
  readonly volatility = signal<Volatility | null>(null);
  /** Filter options come from the full keyword list: a filtered response cannot list the other tags. */
  readonly tags = computed(() => {
    const seen = new Map<string, string>();
    for (const item of this.keywords()) for (const tag of item.tags) if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  });
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    effect(() => {
      this.keywords(); this.projectId(); this.organizationId();
      untracked(() => {
        if (!this.linkRead) { this.linkRead = true; readLinkedDevice(this.linkedDevice(), this.limits(), this.device, this.devicePicked); }
        if (this.tag() && !this.tags().includes(this.tag())) this.tag.set('');
        void this.load();
      });
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(volatilityTurkish, text) : text; }
  fill(text: string, values: Record<string, number | string>) {
    return Object.entries(values).reduce((result, [key, value]) =>
      result.replace(`{${key}}`, typeof value === 'number' ? this.count(value) : value), this.t(text));
  }

  setTag(value: string) { if (value === '' || this.tags().includes(value)) { this.tag.set(value); void this.load(); } }
  setDevice(value: string) {
    if (value === '' || this.limits().devices.includes(value)) { this.device.set(value); this.devicePicked.emit(value || null); void this.load(); }
  }

  async load() {
    const generation = ++this.generation, project = this.projectId(), tag = this.tag() || undefined, device = this.device() || undefined;
    this.error.set('');
    if (!this.keywords().length) { this.volatility.set(null); this.loading.set(false); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectRankTrackingVolatility(this.organizationId(), project, tag, device);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readVolatility(result.body, project, tag ?? null, device ?? null) : null;
      if (!data) throw new Error();
      this.volatility.set(data);
    } catch {
      if (generation === this.generation) { this.volatility.set(null); this.error.set('Search result volatility is unavailable right now.'); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  /** The pair behind `latest_distance`: the newest pair with a distance, not simply the newest pair. */
  latestPair(row: VolatilityRow) { return [...row.pairs].reverse().find((pair) => pair.distance !== null) ?? null; }
  formulaRows(formula: Record<string, string>) { return Object.entries(formula); }
  formulaLabel(code: string) { return VOLATILITY_FORMULAS[code] ?? code; }
  reason(code: string | null) { return (code && VOLATILITY_REASONS[code]) || REASON_UNKNOWN; }
  noteText(code: string) { return VOLATILITY_NOTES[code] ?? null; }
  deviceLabel(value: string) { return DEVICES[value] ?? value; }
  marketText(row: VolatilityRow) {
    const markets = this.markets();
    const location = markets?.locations[String(row.location_code)], language = markets?.languages[row.language_code];
    return `${location ?? `${this.t('location')} ${row.location_code}`} · ${language ?? row.language_code}`;
  }
  private locale() { return this.language() === 'tr' ? 'tr-TR' : 'en-GB'; }
  count(value: number) { return new Intl.NumberFormat(this.locale()).format(value); }
  dec(value: string) {
    const places = value.split('.')[1]?.length ?? 0;
    return new Intl.NumberFormat(this.locale(), { minimumFractionDigits: places, maximumFractionDigits: places }).format(Number(value));
  }
  day(value: string) {
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string';
const orNull = (value: unknown, check: (item: unknown) => boolean) => value === null || check(value);
const isDistance = (value: unknown) => typeof value === 'string' && /^[01]\.\d{3}$/.test(value) && Number(value) <= 1;
const isDays = (value: unknown) => typeof value === 'string' && /^\d{1,5}\.\d$/.test(value);
const isDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

function isPair(value: unknown): value is VolatilityPair {
  if (!isRecord(value) || !isDay(value['from_period']) || !isDay(value['to_period']) || !Number.isSafeInteger(value['days_apart'])
    || (value['days_apart'] as number) < 1 || !orNull(value['reason'], isText)) return false;
  const facts = ['edits', 'results_compared', 'entered', 'left'];
  if (value['distance'] === null) return value['reason'] !== null && facts.every((key) => value[key] === null);
  return isDistance(value['distance']) && facts.every((key) => isCount(value[key])) && (value['results_compared'] as number) >= 1;
}

function isRow(value: unknown, maxPairs: number): value is VolatilityRow {
  if (!isRecord(value)) return false;
  const pairs = value['pairs'];
  return Number.isSafeInteger(value['keyword_id']) && isText(value['keyword']) && Number.isSafeInteger(value['location_code'])
    && isText(value['language_code']) && isText(value['device']) && Array.isArray(value['tags']) && value['tags'].every(isText)
    && isCount(value['periods_sampled']) && Array.isArray(pairs) && pairs.length <= maxPairs && pairs.every(isPair)
    && isCount(value['pairs_with_distance']) && value['pairs_with_distance'] === pairs.filter((pair) => pair.distance !== null).length
    && orNull(value['mean_distance'], isDistance) && orNull(value['latest_distance'], isDistance) && orNull(value['reason'], isText)
    && (value['mean_distance'] === null) === (value['reason'] !== null) && (value['mean_distance'] === null) === (value['latest_distance'] === null)
    && (pairs.length ? isDays(value['mean_days_apart']) : value['mean_days_apart'] === null);
}

function isSummary(value: unknown): value is VolatilitySummary {
  return isRecord(value) && ['keywords_total', 'keywords_with_distance', 'keywords_without_distance', 'collected_depth'].every((key) => isCount(value[key]))
    && Number.isSafeInteger(value['max_pairs_per_keyword']) && (value['max_pairs_per_keyword'] as number) >= 1
    && orNull(value['mean_distance'], isDistance) && orNull(value['reason'], isText) && (value['mean_distance'] === null) === (value['reason'] !== null);
}

/** The volatility for this project and these filters; a malformed body is rejected whole. Unknown codes and extra keys
 * are tolerated (a later version may add them) and read with a generic fallback. */
export function readVolatility(body: Record<string, unknown>, project: number, tag: string | null, device: string | null): Volatility | null {
  const filters = body['filters'], summary = body['summary'], keywords = body['keywords'], formula = body['formula'];
  if (body['project_id'] !== project || body['method_version'] !== 'serp-volatility-v1' || !isRecord(filters)
    || (filters['tag'] === null ? tag !== null : typeof filters['tag'] !== 'string' || tag === null || filters['tag'].toLowerCase() !== tag.toLowerCase())
    || filters['device'] !== device || !isSummary(summary) || !Array.isArray(keywords)
    || !keywords.every((row) => isRow(row, summary.max_pairs_per_keyword)) || summary.keywords_total !== keywords.length
    || new Set(keywords.map((row) => row.keyword_id)).size !== keywords.length
    || !isRecord(formula) || !Object.values(formula).every(isText) || !Array.isArray(body['notes']) || !body['notes'].every(isText)) return null;
  return body as unknown as Volatility;
}

export const volatilityTurkish: Readonly<Record<string, string>> = {
  'Search result volatility': 'Arama sonucu oynaklığı',
  'How much each keyword’s returned top 10 changed between consecutive samples, read from the stored samples only; nothing is requested to show this. 0 means the same results in the same order; 1 means no position holds the same result.': 'Her anahtar kelimenin dönen ilk 10’unun ardışık örnekler arasında ne kadar değiştiği; yalnızca kayıtlı örneklerden okunur, bunu göstermek için hiçbir istek yapılmaz. 0, aynı sonuçların aynı sırada olduğu; 1, hiçbir konumda aynı sonucun kalmadığı anlamına gelir.',
  'No keyword is tracked yet, so there is nothing to compare.': 'Henüz takip edilen anahtar kelime yok; bu yüzden karşılaştırılacak bir şey yok.',
  'Tag': 'Etiket',
  'All tags': 'Tüm etiketler',
  'Device': 'Cihaz',
  'All devices': 'Tüm cihazlar',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
  'Loading search result volatility.': 'Arama sonucu oynaklığı yükleniyor.',
  'Search result volatility is unavailable right now.': 'Arama sonucu oynaklığı şu anda kullanılamıyor.',
  'No tracked keyword matches these filters.': 'Bu filtrelere uyan takip edilen anahtar kelime yok.',
  'Project mean distance': 'Proje ortalama uzaklığı',
  'Not available yet': 'Henüz yok',
  'Mean of {count} keyword means; each keyword counts once.': '{count} anahtar kelime ortalamasının ortalaması; her anahtar kelime bir kez sayılır.',
  'Keywords compared': 'Karşılaştırılan anahtar kelimeler',
  '{count} without two comparable samples yet': '{count} anahtar kelimenin henüz karşılaştırılabilir iki örneği yok',
  'Each keyword reads at most its newest {count} pairs of consecutive samples. The schedule sets the spacing, so a distance is between consecutive samples, not per day.': 'Her anahtar kelime için en fazla en yeni {count} ardışık örnek çifti okunur. Aralığı takvim belirler; bu yüzden uzaklık günlük değil, ardışık örnekler arasındadır.',
  'A descriptive measure of this project’s tracked keywords only, not a market-wide volatility index, with no ranking or traffic guarantee.': 'Yalnızca bu projenin takip edilen anahtar kelimeleri için betimleyici bir ölçüdür; pazar genelinde bir oynaklık endeksi değildir ve sıralama veya trafik garantisi vermez.',
  'Distance between consecutive samples per keyword':'Anahtar kelime başına ardışık örnekler arasındaki uzaklık',
  'Keyword': 'Anahtar kelime',
  'Mean distance': 'Ortalama uzaklık',
  'Latest distance': 'En son uzaklık',
  'Days between samples': 'Örnekler arasındaki gün',
  'Pairs compared': 'Karşılaştırılan çiftler',
  'vs': 'ile',
  'Edits: {edits} of {count} positions · entered: {entered} · left: {left}': 'Düzenleme: {count} konumda {edits} · giren: {entered} · çıkan: {left}',
  '{days} days on average': 'ortalama {days} gün',
  'Latest pair: {days} days apart': 'Son çift: {days} gün arayla',
  '{shown} of {total}': '{total} çiftten {shown}',
  '{count} sampled periods read': '{count} örneklenmiş dönem okundu',
  'location': 'konum',
  'How volatility is calculated': 'Oynaklık nasıl hesaplanır',
  'Top 10 of one sample': 'Bir örneğin ilk 10’u',
  'Distance between two samples': 'İki örnek arasındaki uzaklık',
  'Keyword mean': 'Anahtar kelime ortalaması',
  'Project mean': 'Proje ortalaması',
  'Not sampled yet.': 'Henüz örneklenmedi.',
  'Only one sampled period so far; a distance needs two.': 'Şimdiye kadar yalnızca bir dönem örneklendi; uzaklık için iki dönem gerekir.',
  'No two consecutive samples both returned results, so there is nothing to compare.': 'Ardışık iki örneğin ikisi birden sonuç döndürmedi; bu yüzden karşılaştırılacak bir şey yok.',
  'No keyword has two comparable samples yet.': 'Henüz hiçbir anahtar kelimenin karşılaştırılabilir iki örneği yok.',
  'Not available for a reason this page does not describe yet.': 'Bu sayfanın henüz açıklamadığı bir nedenle kullanılamıyor.',
  'Each distance is between two consecutive samples of one keyword, not per calendar day: the schedule sets the spacing, shown beside each keyword.': 'Her uzaklık, bir anahtar kelimenin ardışık iki örneği arasındadır, takvim günü başına değildir: aralığı takvim belirler ve her anahtar kelimenin yanında gösterilir.',
  'Missed or paused periods are not filled in; a longer gap shows as more days between samples.': 'Kaçırılan veya duraklatılan dönemler doldurulmaz; daha uzun bir boşluk, örnekler arasında daha fazla gün olarak görünür.',
  'The number covers this project’s own sampled keywords only. It is not a market-wide volatility index, and two projects’ numbers are not comparable.': 'Bu sayı yalnızca bu projenin kendi örneklenmiş anahtar kelimelerini kapsar. Pazar genelinde bir oynaklık endeksi değildir ve iki projenin sayıları karşılaştırılamaz.',
  'Each top 10 is the provider’s response at sample time for one market and device; location, device and personalization can change it.': 'Her ilk 10, sağlayıcının örnek anındaki tek bir pazar ve cihaz için verdiği yanıttır; konum, cihaz ve kişiselleştirme bunu değiştirebilir.',
  'A sample with an empty top 10 gives no distance, never 0.': 'İlk 10’u boş olan bir örnek uzaklık vermez; hiçbir zaman 0 sayılmaz.',
  'This is a descriptive measure with no ranking or traffic guarantee; no “stable” or “volatile” threshold is applied.': 'Bu, sıralama veya trafik garantisi olmayan betimleyici bir ölçüdür; “istikrarlı” veya “oynak” eşiği uygulanmaz.',
  'The distance counts order: two results swapping places is 2 edits even when no result entered or left the top 10.': 'Uzaklık sırayı da sayar: iki sonucun yer değiştirmesi, ilk 10’a hiçbir sonuç girmese veya çıkmasa bile 2 düzenlemedir.',
};
