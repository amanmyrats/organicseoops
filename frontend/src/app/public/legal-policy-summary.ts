import { isPlatformBrowser } from '@angular/common';
import { Component, Input, OnInit, PLATFORM_ID, inject, signal } from '@angular/core';

type Policy = { state: 'published' | 'pending_legal_confirmation'; label: string | null; version: number | null;
  effective_at?: string; retention_days: Record<string, number>; retention_labels: Record<string, string>;
  organization_closure_enabled: boolean; account_closure_enabled: boolean;
  legal_entity: { name: string; address: string; jurisdiction: string; legal_contact_email: string; privacy_contact_email: string | null } | null };

/** P02-06c: the active published legal/retention policy, or draft defaults clearly labeled as unconfirmed. */
@Component({
  selector: 'app-legal-policy-summary',
  template: `
    <section aria-labelledby="legal-policy-title" [attr.lang]="language">
      <h2 id="legal-policy-title">{{ t("Current retention policy") }}</h2>
      @if (policy(); as data) {
        @if (data.state === 'published') {
          <p><span class="status-pill is-success">{{ t("Published") }} v{{ data.version }}</span> {{ t("Effective") }} {{ data.effective_at?.slice(0, 10) }}</p>
          @if (data.legal_entity; as entity) {
            <p><span lang="">{{ entity.name }}</span>@if (entity.address) { · <span lang="">{{ entity.address }}</span> }@if (entity.jurisdiction) { · <span lang="">{{ entity.jurisdiction }}</span> } ·
              <a [href]="'mailto:' + entity.legal_contact_email">{{ entity.legal_contact_email }}</a></p>
          }
        } @else {
          <p role="status"><span class="status-pill is-warning">{{ t("Draft defaults pending legal confirmation") }}</span> {{ t("These values are recommendations, not a confirmed policy. Self-service closure stays off until a confirmed version is published.") }}</p>
        }
        <div class="table-scroll" role="region" [attr.aria-label]="t('Retention by data class')" tabindex="0">
          <table><caption>{{ t("Retention by data class") }}</caption>
            <thead><tr><th scope="col">{{ t("Data class") }}</th><th scope="col">{{ t("Days") }}</th></tr></thead>
            <tbody>@for (entry of entries(data); track entry[0]) {
              <tr><td>{{ t(data.retention_labels[entry[0]] ?? entry[0]) }}</td><td>{{ entry[1] }}</td></tr>
            }</tbody>
          </table>
        </div>
        <p>{{ t("Self-service organization closure") }}: {{ data.organization_closure_enabled ? t("available") : t("not available") }} ·
          {{ t("personal account closure") }}: {{ data.account_closure_enabled ? t("available") : t("not available") }}.</p>
      } @else if (failed()) {
        <p>{{ t("The current policy could not be loaded. Contact support for the retention schedule.") }}</p>
      }
    </section>`,
})
export class LegalPolicySummary implements OnInit {
  @Input() language: 'en' | 'tr' = 'en';
  readonly policy = signal<Policy | null>(null); readonly failed = signal(false);
  private readonly platform = inject(PLATFORM_ID);
  t(text: string) { return this.language === 'tr' ? policyTurkish[text] ?? text : text; }
  entries(data: Policy) { return Object.entries(data.retention_days); }
  async ngOnInit() {
    if (!isPlatformBrowser(this.platform)) return;  // Prerendered pages never embed a stale policy.
    try {
      const response = await fetch('/api/public/legal-policy/', { headers: { Accept: 'application/json' }, credentials: 'omit' });
      const data = await response.json() as Policy;
      if (!response.ok || !['published', 'pending_legal_confirmation'].includes(data.state) || typeof data.retention_days !== 'object'
        || !Object.values(data.retention_days).every((days) => Number.isSafeInteger(days) && days > 0)) throw new Error();
      this.policy.set(data);
    } catch { this.failed.set(true); }
  }
}

const policyTurkish: Readonly<Record<string, string>> = {
  "Current retention policy": "Güncel saklama politikası",
  "Published": "Yayımlandı",
  "Effective": "Yürürlük",
  "Draft defaults pending legal confirmation": "Yasal onay bekleyen taslak varsayılanlar",
  "These values are recommendations, not a confirmed policy. Self-service closure stays off until a confirmed version is published.": "Bu değerler öneridir, onaylı politika değildir. Onaylı bir sürüm yayımlanana kadar self servis kapatma kapalı kalır.",
  "Retention by data class": "Veri sınıfına göre saklama",
  "Data class": "Veri sınıfı",
  "Days": "Gün",
  "Customer project content after access lapses": "Erişim sona erdikten sonra müşteri proje içeriği",
  "Crawl and rendering artifacts": "Tarama ve işleme dosyaları",
  "Imported provider observations": "İçe aktarılan sağlayıcı gözlemleri",
  "Security and audit events": "Güvenlik ve denetim olayları",
  "Billing and tax records": "Faturalandırma ve vergi kayıtları",
  "Encrypted backups": "Şifreli yedekler",
  "Completed private export copies": "Tamamlanmış özel dışa aktarım kopyaları",
  "Public contact requests": "Herkese açık iletişim talepleri",
  "Retained trial-eligibility identity": "Saklanan deneme uygunluğu kimliği",
  "Self-service organization closure": "Self servis kuruluş kapatma",
  "personal account closure": "kişisel hesap kapatma",
  "available": "kullanılabilir",
  "not available": "kullanılamaz",
  "The current policy could not be loaded. Contact support for the retention schedule.": "Güncel politika yüklenemedi. Saklama takvimi için destekle iletişime geçin.",
};
