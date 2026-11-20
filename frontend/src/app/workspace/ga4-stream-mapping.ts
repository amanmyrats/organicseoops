import { reviewedText } from '../translation-review';
import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges, signal } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';

type Mapping = { id: number; connection_id: number; property_id: string; stream_id: string; origin: string; state: 'active' | 'revoked';
  revision: number; confirmed_at: string; revoked_at: string | null; revocation_reason: string | null };

/** P06-05c: owner/admin confirmation that one GA4 web stream collects only one verified origin. */
@Component({
  selector: 'app-ga4-stream-mapping',
  template: `
    <section class="card stack" [attr.lang]="uiLanguage()" [attr.aria-labelledby]="'ga4-mapping-title-' + connectionId">
      <div class="cluster">
        <h4 [id]="'ga4-mapping-title-' + connectionId">{{ t("Stream to origin mapping") }}</h4>
        @if (active().length) { <span class="status-pill is-success">{{ t("Confirmed") }}</span> }
        @else { <span class="status-pill is-warning">{{ t("Not confirmed · landing reports unavailable") }}</span> }
      </div>
      <p class="muted">{{ t("GA4 reports a hostname, not a scheme or port. Landing pages are attributed to a verified origin only while a project owner or admin confirms that its web stream collects that origin and nothing else.") }}</p>
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      <ul class="record-list">@for (row of mappings(); track row.id) {
        <li class="stack">
          <div class="cluster">
            <span class="status-pill" [class.is-success]="row.state === 'active'">{{ row.state === 'active' ? t("Confirmed") : t("Revoked") }}</span>
            <span lang="">{{ row.origin }}</span><span class="muted">{{ t("stream") }} <span lang="">{{ row.stream_id }}</span> · {{ row.confirmed_at }}</span>
          </div>
          @if (row.state === 'revoked') { <p class="muted">{{ t("Revoked") }} {{ row.revoked_at }} · <span lang="">{{ row.revocation_reason }}</span>. {{ t("Earlier reports stay recorded but are no longer attributed.") }}</p> }
          @if (canManage && row.state === 'active') {
            <form class="filter-bar" (submit)="revoke($event, row)">
              <label [for]="'ga4-revoke-reason-' + row.id">{{ t("Reason") }}</label>
              <select [id]="'ga4-revoke-reason-' + row.id" name="reason">
                <option value="owner_revoked">{{ t("No longer confirmed") }}</option>
                <option value="stream_serves_other_hosts">{{ t("Stream also collects other hosts") }}</option>
                <option value="origin_changed">{{ t("Origin changed") }}</option>
              </select>
              <button type="submit" class="secondary-button" [disabled]="busy()">{{ t("Revoke mapping") }}</button>
            </form>
          }
        </li>
      } @empty { <li class="empty-state"><strong>{{ t("No mapping confirmed") }}</strong><span>{{ t("Analytics landing reports and conversion context stay unavailable.") }}</span></li> }</ul>
      @if (canManage && active().length) {
        <form class="filter-bar" (submit)="candidates($event)">
          <label [for]="'ga4-cand-start-' + connectionId">{{ t("From") }}</label>
          <input [id]="'ga4-cand-start-' + connectionId" name="start" type="date" required>
          <label [for]="'ga4-cand-end-' + connectionId">{{ t("To") }}</label>
          <input [id]="'ga4-cand-end-' + connectionId" name="end" type="date" required>
          <button type="submit" class="secondary-button" [disabled]="busy()">{{ t("Find landing pages without key events") }}</button>
        </form>
        <p class="field-help">{{ t("Uses only fully synced, mapped days (at most 31). Results appear as review candidates in project findings; they are not proof of a broken conversion path.") }}</p>
        @if (scopeNarrows) { <p class="field-help">{{ t("Pages outside the project scope are not recorded.") }}</p> }
        @if (notice()) { <p role="status">{{ notice() }}</p> }
      }
      @if (canManage && origins.length) {
        <form class="stack" (submit)="confirm($event)">
          <label [for]="'ga4-map-origin-' + connectionId">{{ t("Verified origin") }}</label>
          <select [id]="'ga4-map-origin-' + connectionId" name="origin" required>
            @for (origin of origins; track origin) { <option lang="" [value]="origin">{{ origin }}</option> }
          </select>
          <label [for]="'ga4-map-stream-' + connectionId">{{ t("GA4 web stream ID") }}</label>
          <input [id]="'ga4-map-stream-' + connectionId" name="stream_id" inputmode="numeric" pattern="[1-9][0-9]{0,19}" required>
          <p class="field-help">{{ t("In GA4 Admin → Data streams, open the web stream and copy its Stream ID.") }}</p>
          <label class="check-row"><input type="checkbox" name="confirmed" required> <span lang="en">{{ attestation() }}</span></label>
          <label [for]="'ga4-map-password-' + connectionId">{{ t("Current OrganicSEOOps password") }}</label>
          <input [id]="'ga4-map-password-' + connectionId" name="password" type="password" autocomplete="current-password" required>
          <div class="button-row"><button type="submit" [disabled]="busy() || !attestation()">{{ t("Confirm mapping") }}</button></div>
        </form>
      }
    </section>`,
  styles: `h4 { margin: 0; }`,
})
export class Ga4StreamMapping implements OnChanges {
  @Input() organizationId = 0; @Input() projectId = 0; @Input() connectionId = 0;
  @Input() origins: string[] = []; @Input() canManage = false; @Input() language: 'en' | 'tr' = 'en';
  /** C06.2d2c: the conversion-candidates response has no `scope` block, so the parent passes the saved path/exact-URL state. */
  @Input() scopeNarrows = false;
  @Output() changed = new EventEmitter<void>();
  readonly mappings = signal<Mapping[]>([]); readonly attestation = signal('');
  readonly busy = signal(false); readonly error = signal(''); readonly notice = signal('');
  readonly active = () => this.mappings().filter((row) => row.state === 'active');
  private generation = 0;
  constructor(private readonly api: AccountApi) {}
  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(mappingTurkish, text) : text; }
  ngOnChanges(changes: SimpleChanges) { if (Object.keys(changes).some((key) => key !== 'language' && key !== 'scopeNarrows')) void this.load(); }
  async load() {
    const generation = ++this.generation; this.error.set('');
    try {
      const response = await this.api.ga4StreamMappings(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      const rows = response.body['mappings'] as Mapping[] | undefined;
      if (response.status !== 200 || typeof response.body['attestation'] !== 'string' || !Array.isArray(rows) || rows.length > 20
        || !rows.every((row) => Number.isSafeInteger(row.id) && typeof row.origin === 'string' && ['active', 'revoked'].includes(row.state))) throw new Error();
      this.attestation.set(response.body['attestation'] as string);
      this.mappings.set(rows.filter((row) => row.connection_id === this.connectionId));
    } catch { if (generation === this.generation) this.error.set('Stream mappings are unavailable. Refresh the project.'); }
  }
  async confirm(event: Event) {
    event.preventDefault();
    const form = event.target as HTMLFormElement; const data = new FormData(form);
    if (this.busy() || !form.reportValidity() || data.get('confirmed') !== 'on') return;
    this.busy.set(true); this.error.set('');
    try {
      const auth = await this.api.reauthenticate(String(data.get('password') ?? ''));
      if (auth.status !== 200) throw new Error();
      const response = await this.api.confirmGa4StreamMapping(this.organizationId, this.projectId, { connection_id: this.connectionId,
        stream_id: String(data.get('stream_id') ?? ''), origin: String(data.get('origin') ?? ''), attestation: this.attestation() });
      form.reset();
      if (response.status !== 201) { this.error.set('Mapping was not confirmed. Select and verify this origin, and use an owner or admin account.'); return; }
      await this.load(); this.changed.emit();
    } catch { form.reset(); this.error.set('Mapping was not confirmed. Reauthenticate and refresh.'); }
    finally { this.busy.set(false); }
  }
  async candidates(event: Event) {
    event.preventDefault();
    const data = new FormData(event.target as HTMLFormElement);
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await this.api.ga4ConversionCandidates(this.organizationId, this.projectId, this.connectionId,
        String(data.get('start') ?? ''), String(data.get('end') ?? ''));
      if (response.status !== 201 || !Number.isSafeInteger(response.body['count'])) throw new Error();
      this.notice.set(`${this.t('Review candidates recorded:')} ${response.body['count']}`);
    } catch { this.error.set('Candidates were not recorded. Sync every mapped day in the window first.'); }
    finally { this.busy.set(false); }
  }
  async revoke(event: Event, row: Mapping) {
    event.preventDefault();
    if (this.busy()) return;
    this.busy.set(true); this.error.set('');
    try {
      const reason = String(new FormData(event.target as HTMLFormElement).get('reason') ?? 'owner_revoked');
      const response = await this.api.revokeGa4StreamMapping(this.organizationId, this.projectId, row.id, row.revision, reason);
      if (response.status !== 200) throw new Error();
      await this.load(); this.changed.emit();
    } catch { this.error.set('Revocation was not confirmed. Refresh and retry.'); }
    finally { this.busy.set(false); }
  }
}

const mappingTurkish: Readonly<Record<string, string>> = {
  "Stream to origin mapping": "Akış–kaynak eşlemesi",
  "Confirmed": "Onaylandı",
  "Not confirmed · landing reports unavailable": "Onaylanmadı · açılış raporları kullanılamıyor",
  "GA4 reports a hostname, not a scheme or port. Landing pages are attributed to a verified origin only while a project owner or admin confirms that its web stream collects that origin and nothing else.": "GA4 şema veya bağlantı noktası değil, ana makine adı bildirir. Açılış sayfaları, bir proje sahibi veya yöneticisi web akışının yalnızca o kaynağı topladığını onayladığı sürece doğrulanmış kaynağa atfedilir.",
  "Revoked": "İptal edildi",
  "stream": "akış",
  "Earlier reports stay recorded but are no longer attributed.": "Önceki raporlar kayıtlı kalır ancak artık ilişkilendirilmez.",
  "Reason": "Neden",
  "No longer confirmed": "Artık onaylanmıyor",
  "Stream also collects other hosts": "Akış başka ana makineleri de topluyor",
  "Origin changed": "Kaynak değişti",
  "Revoke mapping": "Eşlemeyi iptal et",
  "No mapping confirmed": "Onaylanmış eşleme yok",
  "Analytics landing reports and conversion context stay unavailable.": "Analytics açılış raporları ve dönüşüm bağlamı kullanılamaz kalır.",
  "Verified origin": "Doğrulanmış kaynak",
  "GA4 web stream ID": "GA4 web akışı kimliği",
  "In GA4 Admin → Data streams, open the web stream and copy its Stream ID.": "GA4 Yönetici → Veri akışları'nda web akışını açıp Akış Kimliği'ni kopyalayın.",
  "Current OrganicSEOOps password": "Güncel OrganicSEOOps parolası",
  "Confirm mapping": "Eşlemeyi onayla",
  "Stream mappings are unavailable. Refresh the project.": "Akış eşlemeleri kullanılamıyor. Projeyi yenileyin.",
  "Mapping was not confirmed. Select and verify this origin, and use an owner or admin account.": "Eşleme onaylanmadı. Bu kaynağı seçip doğrulayın ve sahip veya yönetici hesabı kullanın.",
  "Mapping was not confirmed. Reauthenticate and refresh.": "Eşleme onaylanmadı. Yeniden kimlik doğrulayın ve yenileyin.",
  "Revocation was not confirmed. Refresh and retry.": "İptal doğrulanmadı. Yenileyip yeniden deneyin.",
  "From": "Başlangıç",
  "To": "Bitiş",
  "Find landing pages without key events": "Önemli etkinliği olmayan açılış sayfalarını bul",
  "Uses only fully synced, mapped days (at most 31). Results appear as review candidates in project findings; they are not proof of a broken conversion path.": "Yalnızca tamamen eşitlenmiş, eşlenmiş günleri kullanır (en çok 31). Sonuçlar proje bulgularında inceleme adayı olarak görünür; bozuk bir dönüşüm yolunun kanıtı değildir.",
  "Pages outside the project scope are not recorded.": "Proje kapsamı dışındaki sayfalar kaydedilmez.",
  "Review candidates recorded:": "Kaydedilen inceleme adayları:",
  "Candidates were not recorded. Sync every mapped day in the window first.": "Adaylar kaydedilmedi. Önce aralıktaki her eşlenmiş günü eşitleyin.",
};
