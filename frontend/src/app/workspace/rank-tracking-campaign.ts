import { reviewedText } from '../translation-review';
import { Component, DestroyRef, EventEmitter, Output, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import type { Actor, Campaign, Limits } from './project-rank-tracking';

/** C03.2b cost preview; provider-dependent numbers are `null` (never 0) while collection is unavailable. */
export type Preview = { provider_available: boolean; cadence: string; interval_days: number; monthly_budget_usd: string | null;
  campaign_enabled: boolean; keywords_total: number; supported_keywords: number | null; excluded_unsupported_keywords: number | null;
  estimated_cost_per_request_usd: string | null; periods_per_month: number; requests_per_month: number | null;
  estimated_monthly_cost_usd: string | null; requests_per_month_within_cap: number | null; budget_month: string;
  reserved_this_month_usd: string; remaining_this_month_usd: string | null; requests_remaining_this_month: number | null;
  platform_ceiling: { requests_per_day: number; tick_seconds: number }; notes: string[] };

const MONEY = /^(?:0|[1-9]\d{0,3})(?:\.\d{1,6})?$/;
export const CADENCES: Record<string, string> = { daily: 'Daily', every_3_days: 'Every 3 days', weekly: 'Weekly' };
export const STOP_REASONS: Record<string, string> = {
  budget_cap_reached: 'The monthly budget cap is reached. Sampling resumes at the start of next month (UTC).',
  actor_or_origin_lost: 'The manager who switched it on lost access or email verification, or the project website changed. An owner or admin must switch it on again.',
  billable_access_unavailable: 'The organization’s plan does not allow paid requests right now.',
  usage_limit_reached: 'A usage limit was reached. Sampling retries in about an hour.',
  deferred: 'The last request was refused. Sampling retries in a few minutes.',
};
export const NOTES: Record<string, string> = {
  estimate_not_maximum: 'This is an estimate, not a maximum: a weekly period that began last month can add one more request per keyword.',
  monthly_cap_is_hard_limit: 'The monthly budget cap is the hard limit: sampling pauses when the next request would pass it.',
  unsupported_markets_never_requested: 'Keywords in a market the platform has not reviewed are never requested and cost nothing.',
  platform_ceiling_shared: 'The platform requests at most one sample per minute, shared by all projects, so a long list can take a while to complete.',
};

@Component({
  selector: 'app-rank-tracking-campaign',
  template: `
    <section class="rtc" aria-labelledby="rtc-title">
      <h2 id="rtc-title" tabindex="-1">{{ t("Schedule and budget") }}</h2>
      @if (campaign(); as stored) {
        <div class="cluster rtc-state">
          <span [class]="'status-pill ' + stateClass(stored)">{{ t(stateLabel(stored)) }}</span>
          <span>{{ t(cadenceLabel(stored.cadence)) }} · {{ t("cap") }} USD {{ stored.monthly_budget_usd }} {{ t("per month") }}</span>
        </div>
        @if (stored.stop_reason) {
          <p class="muted">{{ t(stopReason(stored.stop_reason)) }}@if (!knownReason(stored.stop_reason)) { <span lang=""> ({{ stored.stop_reason }})</span> }</p>
        }
        <p class="muted">{{ t("Reserved this month (provider estimate):") }} USD {{ stored.reserved_this_month_usd }}
          @if (stored.enabled && stored.enabled_by) { · {{ t("switched on by") }} {{ actorText(stored.enabled_by) }}@if (stored.enabled_at) { , {{ when(stored.enabled_at) }} } }
        </p>
      } @else {
        <p class="muted">{{ t(canManage() ? "No schedule is saved yet. Choose a cadence and a monthly budget cap below; nothing is requested until you switch it on." : "No schedule is saved yet. An owner or admin can set one up.") }}</p>
      }

      @if (canManage()) {
        <form class="rtc-form" aria-labelledby="rtc-form-title" (submit)="$event.preventDefault(); save()">
          <h3 id="rtc-form-title">{{ t(campaign() ? "Change the schedule" : "Set up the schedule") }}</h3>
          <div class="rtc-fields">
            <div class="field">
              <label for="rtc-cadence">{{ t("How often each keyword is sampled") }}</label>
              <select id="rtc-cadence" [disabled]="busy()" (change)="setCadence($any($event.target).value)">
                @for (item of limits().cadences; track item) { <option [value]="item" [selected]="item === cadence()">{{ t(cadenceLabel(item)) }}</option> }
              </select>
            </div>
            <div class="field">
              <label for="rtc-budget">{{ t("Monthly budget cap (USD)") }}</label>
              <input id="rtc-budget" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="11" [disabled]="busy()"
                aria-describedby="rtc-budget-help" [attr.aria-invalid]="budgetInvalid() ? 'true' : null"
                [value]="budget()" (input)="budget.set($any($event.target).value)" (change)="previewDraft()">
              <p class="field-help" id="rtc-budget-help">{{ t("More than 0 and at most") }} {{ limits().max_monthly_budget_usd }}, {{ t("for example 25 or 12.50.") }}</p>
            </div>
          </div>
          <label class="check-row"><input type="checkbox" [checked]="enabled()" [disabled]="busy()" (change)="setEnabled($any($event.target).checked)">
            {{ t("Switch on scheduled sampling") }}</label>
          @if (enabled()) {
            <label class="check-row rtc-ack"><input type="checkbox" [checked]="acknowledged()" [disabled]="busy()" (change)="acknowledged.set($any($event.target).checked)">
              {{ t("I understand each sample is a paid search result request charged to this platform’s provider account, up to the monthly cap above.") }}</label>
          }
          @if (formError()) { <p role="alert" class="field-error">{{ t(formError()) }}</p> }
          @if (message()) { <p role="status" class="alert alert-success">{{ t(message()) }}</p> }
          <div class="button-row"><button type="submit" class="button-small" [disabled]="busy()">{{ t("Save schedule") }}</button></div>
        </form>
      }

      <h3 id="rtc-preview-title">{{ t("Monthly cost estimate") }}</h3>
      @if (previewError()) {
        <p role="alert">{{ t(previewError()) }}</p>
      } @else if (!preview()) {
        <p role="status" class="is-loading">{{ t("Estimating the monthly cost.") }}</p>
      }
      @if (preview(); as p) {
        @if (p.cadence_proposed || p.budget_proposed) { <p class="field-help">{{ t("Showing the values in the form; they are not saved yet.") }}</p> }
        <ul class="metric-grid" aria-labelledby="rtc-preview-title">
          <li class="metric-tile"><span class="metric-label">{{ t("Requests per month") }}</span>
            <span class="metric-value">{{ num(p.requests_per_month) }}</span>
            <span class="metric-hint">{{ num(p.supported_keywords) }} {{ t("keywords ×") }} {{ p.periods_per_month }} {{ t("periods") }}</span></li>
          <li class="metric-tile"><span class="metric-label">{{ t("Estimated monthly cost") }}</span>
            <span class="metric-value">{{ usd(p.estimated_monthly_cost_usd) }}</span>
            <span class="metric-hint">{{ t("Provider estimate,") }} {{ usd(p.estimated_cost_per_request_usd) }} {{ t("per request") }}</span></li>
          <li class="metric-tile"><span class="metric-label">{{ t("Monthly cap") }}</span>
            @if (p.monthly_budget_usd === null) {
              <span class="metric-value">{{ t("Not set") }}</span>
              <span class="metric-hint">{{ t("A cap is required before sampling can be switched on.") }}</span>
            } @else {
              <span class="metric-value">USD {{ p.monthly_budget_usd }}</span>
              <span class="metric-hint">{{ t("Up to") }} {{ num(p.requests_per_month_within_cap) }} {{ t("requests") }}</span>
            }</li>
          <li class="metric-tile"><span class="metric-label">{{ t("Left this month") }} (<span lang="">{{ p.budget_month }}</span>)</span>
            <span class="metric-value">{{ p.monthly_budget_usd === null ? t("No cap set") : usd(p.remaining_this_month_usd) }}</span>
            <span class="metric-hint">{{ t("Reserved") }} USD {{ p.reserved_this_month_usd }}@if (p.monthly_budget_usd !== null) { · {{ num(p.requests_remaining_this_month) }} {{ t("requests left") }} }</span></li>
        </ul>
        @if (p.excluded_unsupported_keywords) {
          <p class="muted">{{ p.excluded_unsupported_keywords }} {{ t(p.excluded_unsupported_keywords === 1 ? "keyword is in a market the platform has not reviewed and is never requested." : "keywords are in markets the platform has not reviewed and are never requested.") }}</p>
        }
        <details>
          <summary>{{ t("How this estimate is calculated") }}</summary>
          <ul class="rtc-notes">
            <li>{{ t("Requests per month = keywords in reviewed markets × the sampling periods that start in a 31-day month") }} (31 / {{ p.interval_days }}, {{ t("rounded up") }}).</li>
            <li>{{ t("Estimated monthly cost = requests per month × the provider’s estimated cost per request.") }}</li>
            @for (note of p.notes; track note) { @if (noteText(note); as text) { <li>{{ t(text) }}</li> } }
            <li>{{ t("Platform ceiling:") }} {{ p.platform_ceiling.requests_per_day }} {{ t("samples a day across all projects.") }}</li>
          </ul>
        </details>
      }
    </section>`,
  styles: `
    .rtc { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .rtc > * { margin: 0; }
    .rtc-state { gap: var(--space-2) var(--space-3); align-items: center; }
    .rtc-form { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .rtc-form > *, .rtc-form .field { margin: 0; } .rtc-form h3 { font-size: var(--text-base); }
    .rtc-fields { display: flex; flex-wrap: wrap; gap: var(--space-3); } .rtc-fields .field { flex: 1 1 14rem; min-width: 0; }
    .rtc-fields :is(select, input) { width: 100%; max-width: 100%; }
    .rtc-ack { align-items: flex-start; font-weight: var(--weight-regular); }
    .rtc .metric-grid { margin: 0; }
    .rtc-notes { display: grid; gap: var(--space-1); margin: var(--space-2) 0 0; padding-left: var(--space-5); }
  `,
})
export class RankTrackingCampaign {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly canManage = input(false);
  readonly campaign = input<Campaign | null>(null);
  readonly limits = input.required<Limits>();
  /** Re-estimates when the tracked keyword list changes size. */
  readonly keywordCount = input(0);
  /** The schedule was saved: the parent reads the settings again. */
  @Output() readonly changed = new EventEmitter<void>();
  private previewGeneration = 0;
  /** The stored schedule the form was last reset to; `null` before the first reset. */
  private storedKey: string | null = null;
  readonly cadence = signal('weekly');
  readonly budget = signal('');
  readonly enabled = signal(false);
  readonly acknowledged = signal(false);
  readonly busy = signal(false);
  readonly formError = signal('');
  readonly message = signal('');
  readonly budgetInvalid = signal(false);
  readonly preview = signal<(Preview & { cadence_proposed: boolean; budget_proposed: boolean }) | null>(null);
  readonly previewError = signal('');

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    // The form follows the stored schedule only when the stored values change, so a reload after a keyword change keeps
    // an unsaved draft (and re-estimates it). The acknowledgement is never carried over between saves or loads.
    effect(() => {
      const stored = this.campaign(), limits = this.limits();
      this.keywordCount();
      untracked(() => {
        const key = stored ? `${stored.cadence}|${stored.monthly_budget_usd}|${stored.enabled}` : '';
        if (this.storedKey !== null && key === this.storedKey) { this.previewDraft(); return; }
        this.storedKey = key;
        this.cadence.set(stored?.cadence ?? this.defaultCadence(limits));
        this.budget.set(stored?.monthly_budget_usd ?? '');
        this.enabled.set(stored?.enabled ?? false);
        this.acknowledged.set(false); this.budgetInvalid.set(false);
        void this.loadPreview();
      });
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(campaignTurkish, text) : text; }

  setCadence(value: string) {
    if (!this.limits().cadences.includes(value)) return;
    this.cadence.set(value); this.formError.set('');
    this.previewDraft();
  }
  setEnabled(value: boolean) {
    this.enabled.set(value); this.formError.set('');
    if (!value) this.acknowledged.set(false);
  }

  private defaultCadence(limits: Limits) { return limits.cadences.includes('weekly') ? 'weekly' : limits.cadences[0]; }

  /** Previews the form's values where they differ from the stored schedule; an unfinished cap is not sent, so the
   * estimate keeps the stored cap. */
  previewDraft() {
    const budget = this.budget().trim(), stored = this.campaign();
    this.budgetInvalid.set(budget !== '' && !this.validBudget(budget));
    const cadence = this.cadence() === (stored?.cadence ?? this.defaultCadence(this.limits())) ? undefined : this.cadence();
    const proposed = this.validBudget(budget) && (!stored || Number(budget) !== Number(stored.monthly_budget_usd)) ? budget : undefined;
    void this.loadPreview(cadence, proposed);
  }

  private validBudget(value: string) {
    return MONEY.test(value) && Number(value) > 0 && Number(value) <= Number(this.limits().max_monthly_budget_usd);
  }

  async loadPreview(cadence?: string, budget?: string) {
    const generation = ++this.previewGeneration, project = this.projectId();
    this.previewError.set('');
    try {
      const result = await this.api.projectRankTrackingCostPreview(this.organizationId(), project, cadence, budget);
      if (generation !== this.previewGeneration || this.destroy.destroyed) return;
      const data = result.status === 200 ? readPreview(result.body, project) : null;
      if (!data) throw new Error();
      this.preview.set(data);
    } catch {
      if (generation === this.previewGeneration) { this.preview.set(null); this.previewError.set('The cost estimate is unavailable right now. Nothing is requested without a saved, switched-on schedule.'); }
    }
  }

  async save() {
    if (!this.canManage() || this.busy()) return;
    const budget = this.budget().trim();
    this.message.set('');
    if (!this.validBudget(budget)) { this.budgetInvalid.set(true); this.formError.set('Enter a monthly budget cap above 0 and at most USD 1000, for example 25 or 12.50.'); return; }
    if (this.enabled() && !this.acknowledged()) { this.formError.set('Tick the paid request acknowledgement to switch on scheduled sampling.'); return; }
    const project = this.projectId();
    this.busy.set(true); this.formError.set(''); this.budgetInvalid.set(false);
    try {
      const result = await this.api.saveProjectRankTrackingCampaign(this.organizationId(), project, this.cadence(), budget,
        this.enabled(), this.enabled() && this.acknowledged());
      if (this.destroy.destroyed) return;
      if ((result.status === 200 || result.status === 201) && result.body['project_id'] === project) {
        // Never carried into the next save, even when the reloaded schedule reads the same.
        this.acknowledged.set(false);
        this.message.set(this.enabled() ? 'Schedule saved and switched on. Samples are requested in the background under the monthly cap.'
          : 'Schedule saved. Scheduled sampling is off.');
        this.changed.emit();
      } else {
        this.formError.set(result.status === 403 ? 'Only owners and admins can change rank tracking.'
          : result.status === 400 ? 'The schedule was not saved. Choose a cadence and a cap up to USD 1000; switching it on also needs the paid request acknowledgement and a verified email address on your account.'
            : 'The schedule could not be saved. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.formError.set('The schedule could not be saved. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  stateLabel(stored: Campaign) {
    return stored.enabled ? (stored.stop_reason ? 'Paused' : 'On') : (stored.stop_reason ? 'Switched off' : 'Off');
  }
  stateClass(stored: Campaign) {
    return stored.enabled ? (stored.stop_reason ? 'is-warning' : 'is-success') : (stored.stop_reason ? 'is-danger' : 'is-info');
  }
  cadenceLabel(value: string) { return CADENCES[value] ?? value; }
  knownReason(code: string) { return code in STOP_REASONS; }
  stopReason(code: string) { return STOP_REASONS[code] ?? 'Sampling stopped for a reason this page does not describe yet.'; }
  noteText(code: string) { return NOTES[code] ?? null; }
  num(value: number | null) { return value === null ? this.t('Unavailable') : new Intl.NumberFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB').format(value); }
  usd(value: string | null) { return value === null ? this.t('Unavailable') : `USD ${value}`; }
  actorText(actor: Actor) { return this.t(actor === 'you' ? 'you' : actor === 'another_member' ? 'another member' : 'a former member'); }
  when(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return this.t('Date unknown');
    return `${new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date)} UTC`;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isMoney = (value: unknown): value is string => typeof value === 'string' && /^\d{1,7}(?:\.\d{1,6})?$/.test(value);
const orNull = <T>(value: unknown, check: (item: unknown) => item is T) => value === null || check(value);

/** Provider-dependent fields must all be null together while collection is unavailable. */
export function readPreview(body: Record<string, unknown>, project: number) {
  const ceiling = body['platform_ceiling'], available = body['provider_available'];
  const providerFields = ['supported_keywords', 'excluded_unsupported_keywords', 'requests_per_month', 'estimated_cost_per_request_usd', 'estimated_monthly_cost_usd'];
  if (body['project_id'] !== project || typeof available !== 'boolean' || typeof body['cadence'] !== 'string'
    || !isCount(body['interval_days']) || !isCount(body['periods_per_month']) || !isCount(body['keywords_total'])
    || typeof body['cadence_proposed'] !== 'boolean' || typeof body['budget_proposed'] !== 'boolean' || typeof body['campaign_enabled'] !== 'boolean'
    || !orNull(body['monthly_budget_usd'], isMoney) || !isMoney(body['reserved_this_month_usd']) || !orNull(body['remaining_this_month_usd'], isMoney)
    || !['supported_keywords', 'excluded_unsupported_keywords', 'requests_per_month', 'requests_per_month_within_cap', 'requests_remaining_this_month']
      .every((key) => orNull(body[key], isCount))
    || !orNull(body['estimated_cost_per_request_usd'], isMoney) || !orNull(body['estimated_monthly_cost_usd'], isMoney)
    || typeof body['budget_month'] !== 'string' || !isRecord(ceiling) || !isCount(ceiling['requests_per_day']) || !isCount(ceiling['tick_seconds'])
    || !Array.isArray(body['notes']) || !body['notes'].every((item) => typeof item === 'string')
    || !available && providerFields.some((key) => body[key] !== null)) return null;
  return body as unknown as Preview & { cadence_proposed: boolean; budget_proposed: boolean };
}

export const campaignTurkish: Readonly<Record<string, string>> = {
  'Schedule and budget': 'Takvim ve bütçe',
  'cap': 'üst sınır',
  'per month': '/ ay',
  'On': 'Açık',
  'Off': 'Kapalı',
  'Paused': 'Duraklatıldı',
  'Switched off': 'Kapatıldı',
  'Daily': 'Her gün',
  'Every 3 days': '3 günde bir',
  'Weekly': 'Haftalık',
  'Reserved this month (provider estimate):': 'Bu ay ayrılan (sağlayıcı tahmini):',
  'switched on by': 'açan:',
  'No schedule is saved yet. Choose a cadence and a monthly budget cap below; nothing is requested until you switch it on.': 'Henüz kayıtlı bir takvim yok. Aşağıdan bir sıklık ve aylık bütçe üst sınırı seçin; siz açana kadar hiçbir istek yapılmaz.',
  'No schedule is saved yet. An owner or admin can set one up.': 'Henüz kayıtlı bir takvim yok. Bir sahip veya yönetici kurabilir.',
  'Change the schedule': 'Takvimi değiştir',
  'Set up the schedule': 'Takvimi kur',
  'How often each keyword is sampled': 'Her anahtar kelimenin ne sıklıkla örnekleneceği',
  'Monthly budget cap (USD)': 'Aylık bütçe üst sınırı (USD)',
  'More than 0 and at most': '0’dan büyük ve en fazla',
  'for example 25 or 12.50.': 'örneğin 25 veya 12.50.',
  'Switch on scheduled sampling': 'Planlı örneklemeyi aç',
  'I understand each sample is a paid search result request charged to this platform’s provider account, up to the monthly cap above.': 'Her örneğin, bu platformun sağlayıcı hesabından ücretlendirilen ücretli bir arama sonucu isteği olduğunu ve yukarıdaki aylık üst sınıra kadar yapılacağını anlıyorum.',
  'Save schedule': 'Takvimi kaydet',
  'Monthly cost estimate': 'Aylık maliyet tahmini',
  'Estimating the monthly cost.': 'Aylık maliyet tahmin ediliyor.',
  'Showing the values in the form; they are not saved yet.': 'Formdaki değerler gösteriliyor; henüz kaydedilmediler.',
  'Requests per month': 'Aylık istek',
  'keywords ×': 'anahtar kelime ×',
  'periods': 'dönem',
  'Estimated monthly cost': 'Tahmini aylık maliyet',
  'Provider estimate,': 'Sağlayıcı tahmini,',
  'per request': 'istek başına',
  'Monthly cap': 'Aylık üst sınır',
  'Not set': 'Belirlenmedi',
  'A cap is required before sampling can be switched on.': 'Örnekleme açılmadan önce bir üst sınır gerekir.',
  'No cap set': 'Üst sınır belirlenmedi',
  'Up to': 'En fazla',
  'requests': 'istek',
  'Left this month': 'Bu ay kalan',
  'Reserved': 'Ayrılan',
  'requests left': 'istek kaldı',
  'keyword is in a market the platform has not reviewed and is never requested.': 'anahtar kelime, platformun incelemediği bir pazarda ve hiçbir zaman istenmez.',
  'keywords are in markets the platform has not reviewed and are never requested.': 'anahtar kelime, platformun incelemediği pazarlarda ve hiçbir zaman istenmez.',
  'How this estimate is calculated': 'Bu tahmin nasıl hesaplanır',
  'Requests per month = keywords in reviewed markets × the sampling periods that start in a 31-day month': 'Aylık istek = incelenmiş pazarlardaki anahtar kelimeler × 31 günlük bir ayda başlayan örnekleme dönemleri',
  'rounded up': 'yukarı yuvarlanır',
  'Estimated monthly cost = requests per month × the provider’s estimated cost per request.': 'Tahmini aylık maliyet = aylık istek × sağlayıcının istek başına tahmini maliyeti.',
  'Platform ceiling:': 'Platform sınırı:',
  'samples a day across all projects.': 'örnek / gün (tüm projeler için ortak).',
  'This is an estimate, not a maximum: a weekly period that began last month can add one more request per keyword.': 'Bu bir tahmindir, üst sınır değildir: geçen ay başlayan haftalık bir dönem, anahtar kelime başına bir istek daha ekleyebilir.',
  'The monthly budget cap is the hard limit: sampling pauses when the next request would pass it.': 'Aylık bütçe üst sınırı kesin sınırdır: bir sonraki istek sınırı aşacaksa örnekleme duraklar.',
  'Keywords in a market the platform has not reviewed are never requested and cost nothing.': 'Platformun incelemediği bir pazardaki anahtar kelimeler hiçbir zaman istenmez ve maliyet oluşturmaz.',
  'The platform requests at most one sample per minute, shared by all projects, so a long list can take a while to complete.': 'Platform, tüm projeler için ortak olarak dakikada en fazla bir örnek ister; bu yüzden uzun bir listenin tamamlanması zaman alabilir.',
  'The monthly budget cap is reached. Sampling resumes at the start of next month (UTC).': 'Aylık bütçe üst sınırına ulaşıldı. Örnekleme gelecek ayın başında (UTC) devam eder.',
  'The manager who switched it on lost access or email verification, or the project website changed. An owner or admin must switch it on again.': 'Açan yöneticinin erişimi veya e-posta doğrulaması kalktı ya da proje web sitesi değişti. Bir sahip veya yöneticinin yeniden açması gerekir.',
  'The organization’s plan does not allow paid requests right now.': 'Kuruluşun planı şu anda ücretli isteklere izin vermiyor.',
  'A usage limit was reached. Sampling retries in about an hour.': 'Bir kullanım sınırına ulaşıldı. Örnekleme yaklaşık bir saat sonra yeniden denenir.',
  'The last request was refused. Sampling retries in a few minutes.': 'Son istek reddedildi. Örnekleme birkaç dakika sonra yeniden denenir.',
  'Sampling stopped for a reason this page does not describe yet.': 'Örnekleme, bu sayfanın henüz açıklamadığı bir nedenle durdu.',
  'The cost estimate is unavailable right now. Nothing is requested without a saved, switched-on schedule.': 'Maliyet tahmini şu anda kullanılamıyor. Kaydedilmiş ve açılmış bir takvim olmadan hiçbir istek yapılmaz.',
  'Enter a monthly budget cap above 0 and at most USD 1000, for example 25 or 12.50.': '0’dan büyük ve en fazla 1000 USD olan bir aylık bütçe üst sınırı girin, örneğin 25 veya 12.50.',
  'Tick the paid request acknowledgement to switch on scheduled sampling.': 'Planlı örneklemeyi açmak için ücretli istek onayını işaretleyin.',
  'Schedule saved and switched on. Samples are requested in the background under the monthly cap.': 'Takvim kaydedildi ve açıldı. Örnekler arka planda, aylık üst sınır içinde istenir.',
  'Schedule saved. Scheduled sampling is off.': 'Takvim kaydedildi. Planlı örnekleme kapalı.',
  'Only owners and admins can change rank tracking.': 'Sıralama takibini yalnızca sahipler ve yöneticiler değiştirebilir.',
  'The schedule was not saved. Choose a cadence and a cap up to USD 1000; switching it on also needs the paid request acknowledgement and a verified email address on your account.': 'Takvim kaydedilmedi. Bir sıklık ve en fazla 1000 USD üst sınır seçin; açmak için ayrıca ücretli istek onayı ve hesabınızda doğrulanmış bir e-posta adresi gerekir.',
  'The schedule could not be saved. Try again.': 'Takvim kaydedilemedi. Yeniden deneyin.',
  'Unavailable': 'Kullanılamıyor',
  'you': 'siz',
  'another member': 'başka bir üye',
  'a former member': 'ayrılmış bir üye',
  'Date unknown': 'Tarih bilinmiyor',
};
