import { Component, computed, DestroyRef, effect, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { ReportBranding } from './report-branding';
import { ReportDocumentCreate, ReportTemplate } from './report-document-create';
import { ReportEmailDeliveries } from './report-email-deliveries';
import { ReportLiveShares } from './report-live-shares';
import { ReportSchedules } from './report-schedules';
import { ReportSummaries } from './report-summaries';
import { readReportDocument,readReportDocumentSummary, ReportDocument, ReportDocumentSummary, ReportDocumentView } from './report-document-view';

type Template = ReportTemplate;
type Role = 'owner' | 'admin' | 'member' | 'viewer';

const DOCUMENTS_METHOD = 'project-report-documents-v1';

/**
 * C10.4a: the report builder page. It lists the project's frozen report documents (newest first) and opens one in the
 * read-only viewer; the C10.4b–f panels add the create form, branding, live links, email delivery, AI summaries and schedules.
 */
@Component({
  selector: 'app-report-builder',
  imports: [RouterLink, ReportDocumentView, ReportDocumentCreate, ReportBranding, ReportLiveShares, ReportEmailDeliveries, ReportSummaries, ReportSchedules],
  template: `
    <section [attr.lang]="uiLanguage()" class="workspace-panel rb" aria-labelledby="rb-title">
      <h1 id="rb-title">{{ t("Report builder") }}</h1>
      <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a>
        · <a [routerLink]="['/app/reports', organizationId, projectId]">{{ t("Evidence snapshots and share links") }}</a></p>
      <p class="rb-note">{{ t("A report document freezes the figures of stored project sources on the day it is created. Opening it never recomputes live data, and a later crawl or sync does not change it. Each figure keeps its date, its evidence label and its limits.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading report documents.") }}</p> }
      @if (error()) { <p role="alert" class="alert alert-warning">{{ t(error()) }}</p> }
      @if (!loading() && !error()) {
        <app-report-branding [organizationId]="organizationId" [language]="uiLanguage()" />
        <app-report-document-create [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [templates]="templates()" (created)="onCreated($event)" />
        <app-report-live-shares [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [documents]="documents()" />
        <app-report-email-deliveries [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [documents]="documents()" />
        <app-report-summaries [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [documents]="documents()" />
        <app-report-schedules [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" [documents]="documents()"
          [templates]="templates()" />
        <section class="rb-list" aria-labelledby="rb-list-title">
          <h2 id="rb-list-title">{{ t("Report documents") }}</h2>
          @if (!documents().length) {
            <div class="empty-state">
              <strong>{{ t("No report documents yet") }}</strong>
              <p>{{ t("Documents are created from stored sources such as a site health snapshot. Nothing is created automatically, and an empty list does not mean there is nothing to report.") }}</p>
            </div>
          } @else {
            <ul class="rb-docs">
              @for (item of documents(); track item.id) {
                <li [class.is-open]="openId() === item.id">
                  <div class="rb-doc-text">
                    <strong lang="">{{ item.title }}</strong>
                    <span class="rb-meta">{{ date(item.created_at) }} · {{ templateLabel(item.template) }} ·
                      {{ item.widget_count }} {{ t(item.widget_count === 1 ? 'widget' : 'widgets') }} ·
                      {{ item.branded ? t('branded') : t('not branded') }}</span>
                  </div>
                  <button type="button" class="secondary-button" [disabled]="opening()" [attr.aria-pressed]="openId() === item.id"
                    (click)="open(item.id)">{{ t(openId() === item.id ? 'Opened below' : 'Open') }}</button>
                </li>
              }
            </ul>
            @if (hasMore()) { <p class="rb-note">{{ t("Only the newest 50 documents are listed.") }}</p> }
          }
        </section>
        @if (openError()) { <p role="alert" class="alert alert-warning">{{ t("This document is unavailable right now. Try again later.") }}</p> }
        @if (current(); as doc) {
          <app-report-document-view [document]="doc" [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" />
        }
      }
    </section>
  `,
  styles: `
    .rb { display: grid; gap: var(--space-4); }
    .rb h1, .rb h2 { margin: 0; }
    .rb-note, .rb-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rb-list { display: grid; gap: var(--space-3); }
    .rb-docs { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .rb-docs li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
      padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); }
    .rb-docs li.is-open { border-color: var(--color-accent); background: var(--color-accent-soft); }
    .rb-doc-text { display: grid; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
    .rb-docs button { min-height: 2.25rem; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-sm); }
  `,
})
export class ReportBuilder implements OnInit {
  private readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(builderTurkish, text) : text; }
  readonly loading = signal(true);
  readonly error = signal('');
  readonly role = signal<Role | null>(null);
  readonly documents = signal<ReportDocumentSummary[]>([]);
  readonly templates = signal<Template[]>([]);
  readonly hasMore = signal(false);
  readonly openId = signal(0);
  readonly opening = signal(false);
  readonly openError = signal(false);
  readonly current = signal<ReportDocument | null>(null);
  organizationId = 0;
  projectId = 0;
  private generation = 0;

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi,
              private readonly destroyRef: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Report builder')} — OrganicSEOOps`));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      this.generation++;
      this.documents.set([]); this.templates.set([]); this.hasMore.set(false); this.role.set(null);
      this.openId.set(0); this.current.set(null); this.openError.set(false); this.error.set('');
      if (Number.isSafeInteger(this.organizationId) && this.organizationId > 0
          && Number.isSafeInteger(this.projectId) && this.projectId > 0) void this.load();
      else { this.loading.set(false); this.error.set('Select an authorized project.'); }
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroyRef.destroyed && result.status === 200 && isProductLanguageResult(result.body)) {
        this.productLanguage.set(result.body['language']);
      }
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  date(value: string) {
    const day = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : day;
  }

  templateLabel(key: string) {
    const label = TEMPLATE_LABELS[key];
    return label ? this.t(label) : key.replace(/_/g, ' ');
  }

  async load() {
    const generation = ++this.generation;
    this.loading.set(true); this.error.set('');
    try {
      const project = await this.api.projectOnboarding(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      const context = project.body['project'] as Record<string, unknown> | undefined;
      if (project.status !== 200 || context?.['id'] !== this.projectId || context['organization_id'] !== this.organizationId
          || typeof context['role'] !== 'string' || !['owner', 'admin', 'member', 'viewer'].includes(context['role'])) throw new Error();
      this.role.set(context['role'] as Role);
      const list = await this.api.projectReportDocuments(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      const body = list.body;
      if (list.status !== 200 || body['project_id'] !== this.projectId || body['method'] !== DOCUMENTS_METHOD
          || !Array.isArray(body['documents']) || typeof body['has_more'] !== 'boolean' || !Array.isArray(body['templates'])) throw new Error();
      const documents = (body['documents'] as unknown[]).map(readReportDocumentSummary);
      if (documents.some((row) => row === null)) throw new Error();
      this.documents.set(documents as ReportDocumentSummary[]);
      this.hasMore.set(body['has_more']);
      this.templates.set((body['templates'] as unknown[]).filter(isTemplate));
    } catch {
      if (generation === this.generation) this.error.set('Report documents are unavailable right now. Try again later.');
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  /** A document the create form just froze: put it first in the list (the server list is newest first) and open it by id. */
  async onCreated(summary: ReportDocumentSummary) {
    this.documents.update((rows) => [summary, ...rows.filter((row) => row.id !== summary.id)].slice(0, 50));
    await this.open(summary.id);
  }

  async open(id: number) {
    if (this.opening() || !this.documents().some((row) => row.id === id)) return;
    const generation = this.generation;
    this.opening.set(true); this.openError.set(false);
    try {
      const result = await this.api.projectReportDocument(this.organizationId, this.projectId, id);
      if (generation !== this.generation) return;
      const document = result.status === 200 && result.body['project_id'] === this.projectId
        && result.body['method'] === DOCUMENTS_METHOD ? readReportDocument(result.body['document']) : null;
      if (!document || document.id !== id) throw new Error();
      this.current.set(document); this.openId.set(id);
    } catch {
      if (generation === this.generation) this.openError.set(true);
    } finally { if (generation === this.generation) this.opening.set(false); }
  }
}

function isTemplate(value: unknown): value is Template {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row['key'] === 'string' && Number.isSafeInteger(row['max_widgets'])
    && (row['widget_kinds'] === null || (Array.isArray(row['widget_kinds']) && row['widget_kinds'].every((kind) => typeof kind === 'string')));
}

const TEMPLATE_LABELS: Readonly<Record<string, string>> = { site_health_overview: 'Site health overview', custom: 'Custom report' };

const builderTurkish: Readonly<Record<string, string>> = {
  "Report builder": "Rapor oluşturucu",
  "Return to project dashboard": "Proje panosuna dön",
  "Evidence snapshots and share links": "Kanıt anlık görüntüleri ve paylaşım bağlantıları",
  "A report document freezes the figures of stored project sources on the day it is created. Opening it never recomputes live data, and a later crawl or sync does not change it. Each figure keeps its date, its evidence label and its limits.": "Rapor belgesi, kayıtlı proje kaynaklarının rakamlarını oluşturulduğu gün dondurur. Açmak canlı veriyi yeniden hesaplamaz; sonraki bir tarama veya eşitleme belgeyi değiştirmez. Her rakam kendi tarihini, kanıt etiketini ve sınırlarını korur.",
  "Loading report documents.": "Rapor belgeleri yükleniyor.",
  "Select an authorized project.": "Yetkili olduğunuz bir proje seçin.",
  "Report documents are unavailable right now. Try again later.": "Rapor belgeleri şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "Report documents": "Rapor belgeleri",
  "No report documents yet": "Henüz rapor belgesi yok",
  "Documents are created from stored sources such as a site health snapshot. Nothing is created automatically, and an empty list does not mean there is nothing to report.": "Belgeler, site sağlığı anlık görüntüsü gibi kayıtlı kaynaklardan oluşturulur. Hiçbir şey otomatik oluşturulmaz; boş liste, raporlanacak bir şey olmadığı anlamına gelmez.",
  "widget": "bileşen",
  "widgets": "bileşen",
  "branded": "markalı",
  "not branded": "markasız",
  "Opened below": "Aşağıda açık",
  "Open": "Aç",
  "Only the newest 50 documents are listed.": "Yalnızca en yeni 50 belge listelenir.",
  "This document is unavailable right now. Try again later.": "Bu belge şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "Site health overview": "Site sağlığı özeti",
  "Custom report": "Özel rapor",
};
