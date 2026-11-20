import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, OnInit, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Meta } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { environment } from '../../environments/environment';
import { reviewedText } from '../translation-review';
import { FrozenBranding, FrozenWidget, readBranding, readWidget, ReportDocument, ReportDocumentView } from '../workspace/report-document-view';

export const LIVE_METHOD = 'project-report-live-share-v1';
export const LIVE_DOCUMENTS_METHOD = 'project-report-documents-v1';
export const LIVE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export type LiveDocumentRow = { id: number; created_at: string };
export type LiveReport = { expiresAt: string; documents: LiveDocumentRow[]; hasMore: boolean; document: ReportDocument; sha256: string; logoPath: string | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => key in value);
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const isTime = (value: unknown): value is string => typeof value === 'string' && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(value)
  && Number.isFinite(Date.parse(value));

/**
 * C10.4d1: the strict reader for `GET /api/reports/live/<token>/` (`project-report-live-share-v1`). The live answer has no
 * `widget_count`, `size_bytes` or `branded`; they are derived from the stored widgets and branding. The series header must
 * agree with the document, and the logo path is accepted only when it is this token's route for this document.
 * Anything else is `null`, never a half page.
 */
export function readLiveReport(body: unknown, token: string, requestedId: number | null): LiveReport | null {
  if (!isRecord(body) || !LIVE_TOKEN.test(token)
      || !hasKeys(body, ['method', 'documents_method', 'expires_at', 'series', 'documents', 'has_more', 'document', 'frozen'])
      || body['method'] !== LIVE_METHOD || body['documents_method'] !== LIVE_DOCUMENTS_METHOD || !isTime(body['expires_at'])
      || typeof body['has_more'] !== 'boolean' || typeof body['frozen'] !== 'string') return null;
  const series = body['series'], documents = body['documents'], raw = body['document'];
  if (!isRecord(series) || !hasKeys(series, ['template', 'title', 'widget_kinds']) || typeof series['template'] !== 'string'
      || typeof series['title'] !== 'string' || !Array.isArray(series['widget_kinds'])
      || !series['widget_kinds'].every((kind) => typeof kind === 'string')) return null;
  if (!Array.isArray(documents) || documents.length > 50 || !isRecord(raw)) return null;
  const rows: LiveDocumentRow[] = [];
  for (const row of documents) {
    if (!isRecord(row) || !hasKeys(row, ['id', 'created_at']) || !isId(row['id']) || !isTime(row['created_at'])) return null;
    rows.push({ id: row['id'], created_at: row['created_at'] });
  }
  if (new Set(rows.map((row) => row.id)).size !== rows.length) return null;
  if (!hasKeys(raw, ['id', 'template', 'title', 'created_at', 'content_sha256', 'widgets', 'branding', 'logo_path'])
      || !isId(raw['id']) || typeof raw['template'] !== 'string' || typeof raw['title'] !== 'string' || !isTime(raw['created_at'])
      || typeof raw['content_sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(raw['content_sha256'])
      || !Array.isArray(raw['widgets']) || raw['widgets'].length > 12) return null;
  if (requestedId !== null && raw['id'] !== requestedId) return null;
  if (!body['has_more'] && !rows.some((row) => row.id === raw['id'])) return null;
  const widgets = raw['widgets'].map(readWidget);
  if (widgets.some((widget) => widget === null)) return null;
  const kinds = (widgets as FrozenWidget[]).map((widget) => widget.kind);
  const seriesKinds: unknown[] = series['widget_kinds'];
  const sameKinds = kinds.length === seriesKinds.length && kinds.every((kind, index) => kind === seriesKinds[index]);
  if (raw['template'] !== series['template'] || raw['title'] !== series['title'] || !sameKinds) return null;
  const branding = readBranding(raw['branding']);
  if (branding === undefined) return null;
  const logoPath = raw['logo_path'];
  if (logoPath !== null && (logoPath !== `${environment.apiBase}/reports/live/${token}/documents/${raw['id']}/logo/` || !branding?.logo)) return null;
  const document: ReportDocument = { id: raw['id'], template: raw['template'], title: raw['title'], widget_count: widgets.length,
    widget_kinds: kinds, size_bytes: 0, created_at: raw['created_at'], branded: branding !== null,
    widgets: widgets as FrozenWidget[], branding: branding as FrozenBranding | null };
  return { expiresAt: body['expires_at'], documents: rows, hasMore: body['has_more'], document, sha256: raw['content_sha256'],
    logoPath: logoPath as string | null };
}

type Phase = 'loading' | 'ready' | 'unavailable' | 'busy' | 'failed';

/**
 * C10.4d1: the anonymous page behind an owner-issued live report link (`/reports/live/<token>`). The token is a bearer
 * credential: it goes only to the API path, with no cookies and no referrer, and is never put in the title, console, status
 * text or analytics (the analytics inventory does not include this route). Every document is shown as it was frozen.
 */
@Component({
  selector: 'app-live-report',
  imports: [ReportDocumentView],
  template: `
    <section [attr.lang]="language()" class="workspace-panel lr" aria-labelledby="lr-title">
      <header class="lr-head">
        <div>
          <h1 id="lr-title">{{ t("Shared report") }}</h1>
          <p class="lr-note">{{ t("This report was shared with you by link. Every document is shown exactly as it was frozen; opening it never recomputes live data.") }}</p>
        </div>
        <div class="lr-lang" role="group" [attr.aria-label]="t('Language')">
          <button type="button" class="secondary-button" lang="en" [attr.aria-pressed]="language() === 'en'" (click)="language.set('en')">English</button>
          <button type="button" class="secondary-button" lang="tr" [attr.aria-pressed]="language() === 'tr'" (click)="language.set('tr')">Türkçe</button>
        </div>
      </header>
      @switch (phase()) {
        @case ('loading') { <p role="status" class="is-loading">{{ t("Loading the shared report.") }}</p> }
        @case ('unavailable') {
          <div class="empty-state" role="alert">
            <strong>{{ t("This shared report is unavailable") }}</strong>
            <p>{{ t("The link may have expired, been revoked or be incorrect. Ask the person who sent it for a new link.") }}</p>
          </div>
        }
        @case ('busy') { <p role="alert" class="alert alert-warning">{{ t("Too many requests. Wait a moment and try again.") }}</p> }
        @case ('failed') { <p role="alert" class="alert alert-warning">{{ t("The shared report could not be loaded right now. Try again later.") }}</p> }
      }
      @if (report(); as live) {
        <p class="lr-note">{{ t("This link expires on") }} {{ date(live.expiresAt) }} (UTC).</p>
        @if (live.documents.length > 1 || live.hasMore) {
          <div class="lr-switch">
            <label for="lr-date">{{ t("Report date") }}</label>
            <select id="lr-date" [disabled]="switching()" (change)="choose($event)">
              @for (row of live.documents; track row.id) {
                <option [value]="row.id" [selected]="row.id === live.document.id">{{ stamp(row.created_at) }}</option>
              }
              @if (!isListed(live)) { <option [value]="live.document.id" selected>{{ stamp(live.document.created_at) }}</option> }
            </select>
            @if (live.hasMore) { <span class="lr-note">{{ t("Only the newest 50 documents are listed.") }}</span> }
          </div>
        }
        @if (switchFailed()) { <p role="alert" class="alert alert-warning">{{ t("That date could not be loaded. The previous document is still shown.") }}</p> }
        <app-report-document-view [document]="live.document" [language]="language()" [logoSrc]="live.logoPath ?? ''" />
        <p class="lr-note">{{ t("Document fingerprint (SHA-256):") }} <code>{{ live.sha256 }}</code></p>
      }
    </section>
  `,
  styles: `
    .lr { display: grid; gap: var(--space-4); max-width: var(--content-width); margin-inline: auto; }
    .lr h1 { margin: 0; }
    .lr-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
    .lr-note { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); overflow-wrap: anywhere; }
    .lr-lang { display: flex; gap: var(--space-2); }
    .lr-lang button { min-height: 2.25rem; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-sm); }
    .lr-lang button[aria-pressed='true'] { border-color: var(--color-accent); background: var(--color-accent-soft); }
    .lr-switch { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .lr-switch select { min-height: 2.25rem; max-width: 100%; }
    code { overflow-wrap: anywhere; }
  `,
})
export class LiveReportPage implements OnInit {
  private readonly document = inject(DOCUMENT);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly meta = inject(Meta);
  readonly language = signal<'en' | 'tr'>(this.document.defaultView?.navigator?.language?.toLowerCase().startsWith('tr') ? 'tr' : 'en');
  readonly phase = signal<Phase>('loading');
  readonly report = signal<LiveReport | null>(null);
  readonly switching = signal(false);
  readonly switchFailed = signal(false);
  private token = '';
  private generation = 0;

  t(text: string) { return this.language() === 'tr' ? reviewedText(liveTurkish, text) : text; }

  ngOnInit() {
    // The page URL holds the bearer token: nothing on this page may send it on as a referrer.
    this.meta.addTag({ name: 'referrer', content: 'no-referrer' }, true);
    this.destroyRef.onDestroy(() => this.meta.removeTag("name='referrer'"));
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.token = params.get('token') ?? '';
      this.report.set(null); this.switchFailed.set(false);
      void this.load(null);
    });
  }

  date(value: string) {
    const day = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    return match && this.language() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : day;
  }

  stamp(value: string) { return `${this.date(value)} ${value.slice(11, 16)} UTC`; }

  isListed(live: LiveReport) { return live.documents.some((row) => row.id === live.document.id); }

  choose(event: Event) {
    const id = Number((event.target as HTMLSelectElement).value);
    if (!Number.isSafeInteger(id) || id < 1 || this.switching() || id === this.report()?.document.id) return;
    void this.load(id);
  }

  private async load(documentId: number | null) {
    const generation = ++this.generation;
    const first = documentId === null;
    if (first) this.phase.set('loading'); else { this.switching.set(true); this.switchFailed.set(false); }
    try {
      // An invalid token is the same "unavailable" answer as a revoked or expired one, and never leaves the browser.
      if (!LIVE_TOKEN.test(this.token)) { this.fail(generation, first, 'unavailable'); return; }
      const fetcher = this.document.defaultView?.fetch.bind(this.document.defaultView);
      if (!fetcher) throw new Error();
      const query = documentId === null ? '' : `?document=${documentId}`;
      const response = await fetcher(`${environment.apiBase}/reports/live/${this.token}/${query}`, {
        method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json' },
      });
      if (generation !== this.generation) return;
      if (response.status === 429) { this.fail(generation, first, 'busy'); return; }
      if (response.status === 404 || response.status === 401 || response.status === 403) { this.fail(generation, first, 'unavailable'); return; }
      if (response.status !== 200) { this.fail(generation, first, 'failed'); return; }
      const body: unknown = await response.json().catch(() => null);
      if (generation !== this.generation) return;
      const live = readLiveReport(body, this.token, documentId);
      if (!live) { this.fail(generation, first, 'failed'); return; }
      this.report.set(live); this.phase.set('ready');
    } catch {
      this.fail(generation, first, 'failed');
    } finally {
      if (generation === this.generation) this.switching.set(false);
    }
  }

  /** A first load that fails clears the page; a failed date switch keeps the document that is already shown. */
  private fail(generation: number, first: boolean, phase: Phase) {
    if (generation !== this.generation) return;
    if (first) { this.report.set(null); this.phase.set(phase); } else this.switchFailed.set(true);
  }
}

const liveTurkish: Readonly<Record<string, string>> = {
  "Shared report": "Paylaşılan rapor",
  "This report was shared with you by link. Every document is shown exactly as it was frozen; opening it never recomputes live data.": "Bu rapor sizinle bir bağlantı ile paylaşıldı. Her belge dondurulduğu haliyle gösterilir; açmak canlı veriyi yeniden hesaplamaz.",
  "Language": "Dil",
  "Loading the shared report.": "Paylaşılan rapor yükleniyor.",
  "This shared report is unavailable": "Paylaşılan rapor kullanılamıyor",
  "The link may have expired, been revoked or be incorrect. Ask the person who sent it for a new link.": "Bağlantının süresi dolmuş, iptal edilmiş veya hatalı olabilir. Gönderen kişiden yeni bir bağlantı isteyin.",
  "Too many requests. Wait a moment and try again.": "Çok fazla istek yapıldı. Biraz bekleyip tekrar deneyin.",
  "The shared report could not be loaded right now. Try again later.": "Paylaşılan rapor şu anda yüklenemedi. Daha sonra tekrar deneyin.",
  "This link expires on": "Bu bağlantının geçerlilik bitişi:",
  "Report date": "Rapor tarihi",
  "Only the newest 50 documents are listed.": "Yalnızca en yeni 50 belge listelenir.",
  "That date could not be loaded. The previous document is still shown.": "Bu tarih yüklenemedi. Önceki belge hâlâ gösteriliyor.",
  "Document fingerprint (SHA-256):": "Belge parmak izi (SHA-256):",
};
