import { reviewedText } from '../translation-review';
import { Component, ElementRef, HostListener, Injector, Input, OnChanges, OnDestroy, SimpleChanges, afterNextRender, inject, signal } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { syncWindowInput, UsageEstimateLine } from './usage-forecast';

export type YandexSyncGrant = { id: number; origin: string; revision: number; state: string; refresh_unknown: boolean;
  suggested_start: string; suggested_end: string; cursor: { status: string; error_category: string; quota_state: string;
    retry_after: string | null; anchor_start: string | null; next_start: string | null; contiguous_reported_through: string | null } | null };
type Metrics = { date: string; source_timestamp: string; TOTAL_SHOWS: number | null; TOTAL_CLICKS: number | null;
  AVG_SHOW_POSITION: string | null; AVG_CLICK_POSITION: string | null };
type Evidence = { method: string; provider: string; origin: string; date_start: string; date_end: string;
  device: string; calendar: string; coverage: string; complete_window: boolean; rows: Metrics[] };
type Sync = { id: number; project_id: number; grant_id: number; status: string; created_at: string;
  date_start: string; date_end: string; source_current: boolean; error_category: string; cancel_requested: boolean; evidence: Evidence | null };
type History = { project_id: number; method: string; jobs: Sync[]; next_before: number | null };

@Component({
  selector: 'app-project-yandex-sync', imports: [UsageEstimateLine],
  template: `
    <section [attr.lang]="uiLanguage()" aria-labelledby="yandex-sync-title">
      <h2 id="yandex-sync-title">{{ t("Yandex aggregate API history") }}</h2>
      <p>{{ t("Separate site-level daily indicators for all devices. These are not query/page pairs, final coverage, indexing proof or Google measurements. Dates retain the offset returned by Yandex; missing days and indicators are unavailable, not zero.") }}</p>
      @if (error()) { <p role="alert" [attr.lang]="textLanguage(error())">{{ t(error()) }}</p> }
      @if (message()) { <p role="status" [attr.lang]="textLanguage(message())">{{ t(message()) }}</p> }
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading current private sync history.") }}</p> }
      @if (canManage) {
        @for (grant of grants; track grant.id) {
          @if (grant.state === 'active' && !grant.refresh_unknown) {
            <h3><span lang="">{{ grant.origin }}</span></h3>
            @if (grant.cursor; as cursor) {
              <p>{{ t("Cursor") }} {{ cursor.status }} {{ t("· quota") }} {{ cursor.quota_state }} {{ t("· contiguous reported window") }}
                {{ cursor.anchor_start ?? t("unavailable") }} {{ t("through") }} {{ cursor.contiguous_reported_through ?? t("unavailable") }}{{ t(". Next requested start") }} {{ cursor.next_start ?? t("unavailable") }}{{ t(". This records returned daily show/click counts; positions may be unavailable. Provider finality is not established.") }}</p>
              @if (cursor.error_category) { <p>{{ t("Last attempt:") }} {{ cursor.error_category }}{{ t(". Retry no earlier than") }} {{ cursor.retry_after ?? t("the source throttle interval") }}.</p> }
            }
            <form (submit)="start($event, grant)" (change)="draftSync($event, grant)">
              <label [for]="'yandex-sync-start-' + grant.id">{{ t("Inclusive source-calendar start") }}</label>
              <input [id]="'yandex-sync-start-' + grant.id" name="start" type="date" required [value]="grant.suggested_start">
              <label [for]="'yandex-sync-end-' + grant.id">{{ t("Inclusive source-calendar end") }}</label>
              <input [id]="'yandex-sync-end-' + grant.id" name="end" type="date" required [value]="grant.suggested_end">
              <p>{{ t("At most31 days per request within the local90-day bound. Provider history availability is not guaranteed. Submit successive windows to backfill; gaps or partial windows do not advance the contiguous cursor.") }}</p>
              <div [id]="'yandex-sync-usage-check-' + grant.id">
                <app-usage-estimate [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
                  handler="sync_yandex_webmaster" [jobInput]="syncEstimateInput(grant)" />
              </div>
              <button type="submit" [disabled]="busy() || loading()" [attr.aria-describedby]="'yandex-sync-usage-check-' + grant.id">{{ t("Request one bounded sync · maximum1 internal unit") }}</button>
            </form>
          }
        }
      }
      @if (history(); as data) {
        <h3>{{ t("Separate API sync history") }}</h3>
        <ul class="record-list">@for (job of data.jobs; track job.id) {
          <li>{{ t("Sync") }} {{ job.id }} · {{ job.status }} · {{ job.date_start }} {{ t("through") }} {{ job.date_end }} · {{ job.created_at }}
            @if (job.error_category) { <p>{{ t("Recorded result:") }} {{ job.error_category }}.</p> }
            @if (!job.source_current) { <p>{{ t("Original source authority unavailable; observations are withheld.") }}</p> }
            @if (job.source_current && (job.status === 'succeeded' || job.status === 'partially_succeeded')) {
              <button type="button" [disabled]="busy()" (click)="inspect(job.id)">{{ t("Inspect sync") }} {{ job.id }}</button>
            }
            @if (canManage && (job.status === 'queued' || job.status === 'running')) {
              <button type="button" [disabled]="busy()" (click)="cancel(job.id)">{{ t("Cancel sync") }} {{ job.id }}</button>
            }
          </li>
        } @empty { <li>{{ t("No syncs on this page. No traffic or coverage is inferred.") }}</li> }</ul>
        @if (data.next_before !== null) { <button type="button" [disabled]="busy()" (click)="load(data.next_before)">{{ t("Older API syncs") }}</button> }
        @if (before !== null) { <button type="button" [disabled]="busy()" (click)="load()">{{ t("Newest API syncs") }}</button> }
      }
      @if (selected(); as evidence) {
        <h3><span lang="">{{ evidence.origin }}</span> · {{ evidence.date_start }} {{ t("through") }} {{ evidence.date_end }}</h3>
        <p>{{ evidence.complete_window ? t("Show/click counts returned for every requested day") : t("Partial or empty provider coverage") }}{{ t(". Source offsets are preserved; averages are not combined and may be unavailable even when all daily counts returned. Missing rows and values remain unknown.") }}</p>
        <div class="table-scroll" role="region" [attr.aria-label]="t('Yandex aggregate history rows')" tabindex="0">
          <table><caption>{{ t("Provider daily aggregate indicators, device ALL") }}</caption>
            <thead><tr><th scope="col">{{ t("Source timestamp") }}</th><th scope="col">{{ t("Shows") }}</th><th scope="col">{{ t("Clicks") }}</th><th scope="col">{{ t("Average show position") }}</th><th scope="col">{{ t("Average click position") }}</th></tr></thead>
            <tbody>@for (row of evidence.rows; track row.date) {
              <tr><td lang="">{{ row.source_timestamp }}</td><td lang="">{{ row.TOTAL_SHOWS ?? t("Unavailable") }}</td><td lang="">{{ row.TOTAL_CLICKS ?? t("Unavailable") }}</td><td lang="">{{ row.AVG_SHOW_POSITION ?? t("Unavailable") }}</td><td lang="">{{ row.AVG_CLICK_POSITION ?? t("Unavailable") }}</td></tr>
            } @empty { <tr><td colspan="5">{{ t("No returned rows. This does not establish zero activity.") }}</td></tr> }</tbody>
          </table>
        </div>
      }
      <button type="button" [disabled]="busy() || loading()" (click)="load(before)">{{ t("Refresh private API history") }}</button>
    </section>`,
  styles: `section { overflow-wrap:anywhere } form { display:grid; gap:.6rem; max-width:44rem } button { margin: var(--space-2) var(--space-2) var(--space-2) 0; } `,
})
export class ProjectYandexSync implements OnChanges, OnDestroy {
  @Input() language: 'en' | 'tr' = 'en';
  uiLanguage() { return draftProductLanguage(this.language); }
  textLanguage(text: string) { return Object.hasOwn(yandexSyncTurkish, text) ? this.uiLanguage() : 'en'; }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(yandexSyncTurkish, text) : text; }
  @Input() organizationId = 0; @Input() projectId = 0; @Input() canManage = false; @Input() grants: YandexSyncGrant[] = [];
  @Input() requestKeys = new Map<string, string>();
  readonly history = signal<History | null>(null); readonly selected = signal<Evidence | null>(null);
  readonly busy = signal(false); readonly loading = signal(false); readonly error = signal(''); readonly message = signal('');
  before: number | null = null; private generation = 0; private destroyed = false;
  /** C22.1n: per grant, the last valid `{grant_id, date_start, date_end}` drafted from that grant's form; cleared by `clear()`. */
  private readonly syncDrafts = signal<Readonly<Record<number, Record<string, unknown>>>>({});
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef); private readonly injector = inject(Injector);
  constructor(private readonly api: AccountApi) {}
  syncEstimateInput(grant: YandexSyncGrant) {
    return this.canManage && grant.state === 'active' && !grant.refresh_unknown && !this.busy() ? this.syncDrafts()[grant.id] ?? null : null;
  }
  /** The dates `start()` sends from this grant's form. */
  private formWindow(form: HTMLFormElement) {
    const data = new FormData(form); return { start: String(data.get('start') ?? ''), end: String(data.get('end') ?? '') };
  }
  /** Form-level `change`: `checkValidity()` only, never `reportValidity()`; `null` where the launch's own checks or the validator refuse. */
  draftSync(event: Event, grant: YandexSyncGrant) { this.draftForm(event.currentTarget as HTMLFormElement, grant); }
  private draftForm(form: HTMLFormElement, grant: YandexSyncGrant) {
    const { start, end } = this.formWindow(form);
    const input = !this.busy() && this.canManage && grant.state === 'active' && !grant.refresh_unknown && form.checkValidity()
      ? syncWindowInput(grant.id, start, end) : null;
    this.syncDrafts.update(({ [grant.id]: _previous, ...rest }) => input ? { ...rest, [grant.id]: input } : rest);
  }
  /** C22.1q: draft every shown grant form from the dates it holds now (the pre-filled suggested window, or the dates a
   *  launch left in it), so a sync never launches without its line; the same gates as `draftSync`. */
  private draftShownForms() {
    for (const grant of this.grants) {
      const form = this.host.nativeElement.querySelector<HTMLInputElement>(`#yandex-sync-start-${grant.id}`)?.form;
      if (form) this.draftForm(form, grant);
    }
  }
  private seedSyncDrafts(generation: number) {
    afterNextRender(() => { if (this.current(generation)) this.draftShownForms(); }, { injector: this.injector });
  }
  ngOnChanges(changes?: SimpleChanges) {
    if (changes && Object.keys(changes).every((key) => key === 'language')) return;
    this.clear(); void this.load();
  }
  ngOnDestroy() { this.destroyed = true; this.clear(); }
  private clear() { ++this.generation; this.history.set(null); this.selected.set(null); this.busy.set(false); this.loading.set(false); this.error.set(''); this.message.set(''); this.syncDrafts.set({}); }
  /** Hidden clears every draft; the forms stay, so a visible page drafts them again from what they hold. */
  @HostListener('document:visibilitychange') hidden() { if (document.hidden) this.clear(); else if (!this.destroyed) this.draftShownForms(); }
  private current(generation: number) { return generation === this.generation && !this.destroyed && !document.hidden; }
  private validJob(value: unknown): value is Sync {
    if (!value || typeof value !== 'object') return false;
    const job = value as Sync;
    return Number.isSafeInteger(job.id) && job.id > 0 && job.project_id === this.projectId
      && Number.isSafeInteger(job.grant_id) && job.grant_id > 0 && typeof job.source_current === 'boolean'
      && typeof job.status === 'string' && typeof job.date_start === 'string' && typeof job.date_end === 'string'
      && (!job.evidence || job.source_current && ['succeeded', 'partially_succeeded'].includes(job.status)
        && job.evidence.method === 'yandex-site-history-v1' && job.evidence.provider === 'yandex_webmaster'
        && job.evidence.device === 'ALL' && typeof job.evidence.origin === 'string'
        && Array.isArray(job.evidence.rows) && job.evidence.rows.length <= 31
        && job.evidence.rows.every((row) => row && typeof row.date === 'string' && typeof row.source_timestamp === 'string'
          && [row.TOTAL_SHOWS, row.TOTAL_CLICKS].every((value) => value === null || Number.isSafeInteger(value) && value >= 0)
          && [row.AVG_SHOW_POSITION, row.AVG_CLICK_POSITION].every((value) => value === null || typeof value === 'string')));
  }
  async load(before: number | null = null) {
    this.clear(); this.before = before;
    if (document.hidden || this.destroyed || ![this.organizationId, this.projectId].every((id) => Number.isSafeInteger(id) && id > 0)) return;
    const generation = this.generation; this.loading.set(true);
    try {
      const response = await this.api.yandexSyncs(this.organizationId, this.projectId, 0, before);
      if (!this.current(generation)) return;
      const data = response.body as unknown as History;
      if (response.status !== 200 || data.project_id !== this.projectId || data.method !== 'yandex-site-history-v1'
        || !Array.isArray(data.jobs) || data.jobs.length > 20 || !data.jobs.every((job) => this.validJob(job) && job.evidence === null)
        || data.next_before !== null && (!Number.isSafeInteger(data.next_before) || data.next_before < 1)) throw new Error();
      this.history.set(data);
    } catch { if (this.current(generation)) this.error.set('API history unavailable. Refresh current project and source access.'); }
    finally { if (this.current(generation)) { this.loading.set(false); this.seedSyncDrafts(generation); } }
  }
  async start(event: Event, grant: YandexSyncGrant) {
    event.preventDefault();
    if (this.busy() || document.hidden || !this.canManage || grant.refresh_unknown || grant.state !== 'active') return;
    const { start, end } = this.formWindow(event.target as HTMLFormElement);
    const fingerprint = JSON.stringify([this.organizationId, this.projectId, grant.id, start, end]);
    let key = this.requestKeys.get(fingerprint);
    if (!key) { key = crypto.randomUUID(); this.requestKeys.set(fingerprint, key); }
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.startYandexSync(this.organizationId, this.projectId,
        { grant_id: grant.id, revision: grant.revision, date_start: start, date_end: end, request_key: key });
      if (!this.current(generation)) return;
      if (response.status !== 202 || response.body['project_id'] !== this.projectId || !this.validJob(response.body['job'])) throw new Error();
      this.requestKeys.delete(fingerprint);
      await this.load();
      if (this.current(generation + 1)) this.message.set('Sync recorded. Refresh history for worker completion and refresh the project connection status for the next cursor window.');
    } catch { if (this.current(generation)) this.error.set('Sync was not confirmed. Refresh history and grant status before another selection.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async inspect(id: number) {
    if (this.busy() || document.hidden || this.destroyed) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.yandexSyncs(this.organizationId, this.projectId, id);
      if (!this.current(generation)) return;
      const job = response.body['job'];
      if (response.status !== 200 || response.body['project_id'] !== this.projectId || !this.validJob(job) || job.id !== id || !job.evidence) throw new Error();
      this.selected.set(job.evidence);
    } catch { if (this.current(generation)) { this.history.set(null); this.error.set('Current API observations unavailable. Refresh source access.'); } }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
  async cancel(id: number) {
    if (this.busy() || document.hidden || this.destroyed || !this.canManage) return;
    const generation = this.generation; this.busy.set(true); this.selected.set(null); this.error.set('');
    try {
      const response = await this.api.yandexSyncs(this.organizationId, this.projectId, id, null, true);
      if (!this.current(generation)) return;
      if (response.status !== 200 || response.body['project_id'] !== this.projectId) throw new Error();
      await this.load(this.before);
    } catch { if (this.current(generation)) this.error.set('Cancellation is unconfirmed. Refresh private sync history.'); }
    finally { if (this.current(generation)) this.busy.set(false); }
  }
}

const yandexSyncTurkish: Readonly<Record<string, string>> = {
  "through": "–",
  "Clicks": "Tıklamalar",
  "Yandex aggregate API history": "Yandex toplu API geçmişi",
  "Separate site-level daily indicators for all devices. These are not query/page pairs, final coverage, indexing proof or Google measurements. Dates retain the offset returned by Yandex; missing days and indicators are unavailable, not zero.": "Tüm cihazlar için ayrı site düzeyinde günlük göstergeler. Bunlar sorgu–sayfa çiftleri, kesin kapsam, dizine ekleme kanıtı veya Google ölçümleri değildir. Tarihler Yandex'in döndürdüğü saat farkını korur; eksik gün ve göstergeler sıfır değil, kullanılamayan veridir.",
  "Loading current private sync history.": "Güncel özel eşitleme geçmişi yükleniyor.",
  "Cursor": "İlerleme konumu",
  "· quota": "· kota",
  "· contiguous reported window": "· kesintisiz raporlanan aralık",
  ". Next requested start": ". Sonraki istenen başlangıç",
  ". This records returned daily show/click counts; positions may be unavailable. Provider finality is not established.": ". Bu kayıt dönen günlük gösterim ve tıklama sayılarını içerir; konumlar kullanılamayabilir. Sağlayıcı verilerinin kesinleştiği doğrulanmamıştır.",
  "Last attempt:": "Son deneme:",
  ". Retry no earlier than": ". Bu zamandan önce yeniden denemeyin:",
  "Inclusive source-calendar start": "Kaynak takviminde başlangıç (dahil)",
  "Inclusive source-calendar end": "Kaynak takviminde bitiş (dahil)",
  "At most31 days per request within the local90-day bound. Provider history availability is not guaranteed. Submit successive windows to backfill; gaps or partial windows do not advance the contiguous cursor.": "Yerel 90 günlük sınır içinde istek başına en çok 31 gün. Sağlayıcı geçmişinin kullanılabilirliği garanti edilmez. Geçmişi tamamlamak için ardışık aralıkları gönderin; boşluklar veya kısmi aralıklar kesintisiz ilerleme konumunu ilerletmez.",
  "Request one bounded sync · maximum1 internal unit": "Tek sınırlı eşitleme iste · en çok 1 uygulama içi birim",
  "Separate API sync history": "Ayrı API eşitleme geçmişi",
  "Sync": "Eşitleme",
  "Recorded result:": "Kaydedilen sonuç:",
  "Original source authority unavailable; observations are withheld.": "Özgün kaynak yetkisi kullanılamıyor; gözlemler gösterilmiyor.",
  "Inspect sync": "Eşitlemeyi incele",
  "Cancel sync": "Eşitlemeyi iptal et",
  "No syncs on this page. No traffic or coverage is inferred.": "Bu sayfada eşitleme yok. Trafik veya kapsam sonucu çıkarılmaz.",
  "Older API syncs": "Daha eski API eşitlemeleri",
  "Newest API syncs": "En yeni API eşitlemeleri",
  ". Source offsets are preserved; averages are not combined and may be unavailable even when all daily counts returned. Missing rows and values remain unknown.": ". Kaynak saat farkları korunur; tüm günlük sayılar dönse bile ortalamalar kullanılamayabilir ve birleştirilmez. Eksik satır ve değerler bilinmeyen olarak kalır.",
  "Provider daily aggregate indicators, device ALL": "Sağlayıcının günlük toplu göstergeleri, cihaz ALL",
  "Source timestamp": "Kaynak zaman damgası",
  "Shows": "Gösterimler",
  "Average show position": "Ortalama gösterim konumu",
  "Average click position": "Ortalama tıklama konumu",
  "No returned rows. This does not establish zero activity.": "Satır dönmedi. Bu, etkinliğin sıfır olduğunu göstermez.",
  "Refresh private API history": "Özel API geçmişini yenile",
  "Yandex aggregate history rows": "Yandex toplu geçmiş satırları",
  "Unavailable": "Kullanılamıyor",
  "unavailable": "kullanılamıyor",
  "the source throttle interval": "kaynak istek aralığı",
  "Show/click counts returned for every requested day": "İstenen her gün için gösterim ve tıklama sayıları döndü",
  "Partial or empty provider coverage": "Kısmi veya boş sağlayıcı kapsamı",
  "API history unavailable. Refresh current project and source access.": "API geçmişi kullanılamıyor. Güncel proje ve kaynak erişimini yenileyin.",
  "Sync recorded. Refresh history for worker completion and refresh the project connection status for the next cursor window.": "Eşitleme kaydedildi. İşleyici sonucu için geçmişi, sonraki ilerleme aralığı için proje bağlantı durumunu yenileyin.",
  "Sync was not confirmed. Refresh history and grant status before another selection.": "Eşitleme doğrulanmadı. Başka bir seçimden önce geçmişi ve yetki durumunu yenileyin.",
  "Current API observations unavailable. Refresh source access.": "Güncel API gözlemleri kullanılamıyor. Kaynak erişimini yenileyin.",
  "Cancellation is unconfirmed. Refresh private sync history.": "İptal doğrulanmadı. Özel eşitleme geçmişini yenileyin."
};
