import { Component, computed, DestroyRef, effect, input, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { ReportDocumentSummary } from './report-document-view';

const LIVE_METHOD = 'project-report-live-share-v1';
const LINK_PATH = /^\/api\/reports\/live\/([A-Za-z0-9_-]{43})\/$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STATES = ['active', 'expired', 'revoked'] as const;
const DEFAULT_HOURS = 72;

export type LiveShare = {
  id: number; document_id: number; series: { template: string; title: string; widget_kinds: string[] };
  intended_recipient: string; expires_at: string; revoked_at: string | null; state: (typeof STATES)[number];
};
type Status = { kind: 'success' | 'error'; text: string } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Strict reading of one live-link summary; anything else is null (the component then shows an error state). */
export function readLiveShare(value: unknown): LiveShare | null {
  if (!isRecord(value)) return null;
  const series = value['series'];
  if (!isId(value['id']) || !isId(value['document_id']) || !isRecord(series) || typeof series['template'] !== 'string'
      || typeof series['title'] !== 'string' || !Array.isArray(series['widget_kinds'])
      || !series['widget_kinds'].every((kind) => typeof kind === 'string') || typeof value['intended_recipient'] !== 'string'
      || typeof value['expires_at'] !== 'string' || (value['revoked_at'] !== null && typeof value['revoked_at'] !== 'string')
      || !(STATES as readonly unknown[]).includes(value['state'])) return null;
  return value as unknown as LiveShare;
}

/**
 * C10.4d2: live report links. Owners and admins issue an expiring bearer link to the series of one of their own report documents
 * (same title, template and widgets, including documents created later) and revoke it; everyone else sees that links are managed
 * by owners and admins. The link is shown once, right after it is issued, taken from the server's `link_path`, and is held only
 * in this component's memory: it is never stored, logged or listed again. A replayed request answers without the link.
 */
@Component({
  selector: 'app-report-live-shares',
  template: `
    <section [attr.lang]="uiLanguage()" class="rls" aria-labelledby="rls-heading">
      <h2 id="rls-heading">{{ t("Live report links") }}</h2>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading live links.") }}</p> }
      @if (loadError()) { <p role="alert" class="alert alert-warning">{{ t("Live links are unavailable right now. Try again later.") }}</p> }
      @if (managed()) {
        <p class="rls-note">{{ t("Live links are managed by owners and admins of this project.") }}</p>
      }
      @if (loaded()) {
        <p class="rls-note">{{ t("A live link shows frozen report documents to anyone who holds it, without signing in. It never recomputes live data.") }}</p>
        <p class="rls-disclosure" lang="en">{{ disclosure() }}</p>
        @if (issued(); as link) {
          <div class="rls-issued" role="group" [attr.aria-label]="t('The new live link')">
            <label for="rls-link">{{ t("Copy this link now. It is shown only once and is not stored.") }}</label>
            <input id="rls-link" type="text" readonly lang="" [value]="link" (focus)="$any($event.target).select()">
            <div class="rls-actions">
              <button type="button" class="secondary-button" (click)="copy()">{{ t("Copy link") }}</button>
              <button type="button" class="secondary-button" (click)="issued.set('')">{{ t("I have copied it, hide the link") }}</button>
            </div>
          </div>
        }
        @if (!documents().length) {
          <div class="empty-state">
            <strong>{{ t("No report document to share yet") }}</strong>
            <p>{{ t("Create a report document first. A live link can be issued only for a document you created yourself.") }}</p>
          </div>
        } @else {
          <form (submit)="$event.preventDefault(); create()" novalidate>
            <div class="rls-field">
              <label for="rls-document">{{ t("Report document") }}</label>
              <select id="rls-document" lang="" [disabled]="busy()" aria-describedby="rls-document-help" (change)="documentId.set(+$any($event.target).value)">
                <option value="0" [selected]="documentId() === 0">{{ t("Choose a document") }}</option>
                @for (item of documents(); track item.id) {
                  <option [value]="item.id" [selected]="documentId() === item.id">{{ item.title }} — {{ day(item.created_at) }}</option>
                }
              </select>
              <p id="rls-document-help" class="field-help">{{ t("Only a document you created yourself can be shared. The link also shows later documents with the same title, template and widgets that you create.") }}</p>
            </div>
            <div class="rls-field">
              <label for="rls-recipient">{{ t("Intended recipient (email)") }}</label>
              <input id="rls-recipient" type="email" autocomplete="off" maxlength="254" lang="" [value]="recipient()" [disabled]="busy()"
                aria-describedby="rls-recipient-help" (input)="recipient.set($any($event.target).value)">
              <p id="rls-recipient-help" class="field-help">{{ t("A disclosure record only: no email is sent and the address is not checked against whoever opens the link.") }}</p>
            </div>
            <div class="rls-field">
              <label for="rls-hours">{{ t("Expires after (hours)") }}</label>
              <input id="rls-hours" type="number" min="1" max="168" step="1" inputmode="numeric" [value]="hours()" [disabled]="busy()"
                aria-describedby="rls-hours-help" (input)="hours.set($any($event.target).value)">
              <p id="rls-hours-help" class="field-help">{{ t("From 1 to 168 hours (7 days). At most 10 links can be active at once.") }}</p>
            </div>
            <label class="rls-check"><input type="checkbox" [checked]="acknowledged()" [disabled]="busy()"
              (change)="acknowledged.set($any($event.target).checked)"> {{ t("I understand this is a bearer link: anyone who obtains it can view these reports until it expires or is revoked, and copies already viewed cannot be erased.") }}</label>
            <button type="submit" class="primary-button" [disabled]="busy()">{{ t(busy() ? 'Working…' : 'Create live link') }}</button>
          </form>
        }
        <h3>{{ t("Issued links") }}</h3>
        @if (!shares().length) {
          <div class="empty-state">
            <strong>{{ t("No live links yet") }}</strong>
            <p>{{ t("Links you issue appear here with their state. The link itself is never shown again.") }}</p>
          </div>
        } @else {
          <ul class="rls-list">
            @for (share of shares(); track share.id) {
              <li>
                <div class="rls-text">
                  <strong lang="">{{ share.series.title }}</strong>
                  <span class="rls-meta"><span lang="">{{ share.intended_recipient }}</span> ·
                    {{ t("expires") }} {{ when(share.expires_at) }} ·
                    <span class="rls-state" [class.is-active]="share.state === 'active'">{{ t(stateLabel(share.state)) }}</span></span>
                </div>
                @if (share.state === 'active') {
                  @if (confirmId() !== share.id) {
                    <button type="button" class="secondary-button" [disabled]="busy()" (click)="confirmId.set(share.id)">{{ t("Revoke") }}</button>
                  } @else {
                    <div class="rls-actions" role="group" [attr.aria-label]="t('Confirm revoking this link')">
                      <button type="button" class="danger-button" [disabled]="busy()" (click)="revoke(share.id)">{{ t("Yes, revoke it") }}</button>
                      <button type="button" class="secondary-button" [disabled]="busy()" (click)="confirmId.set(0)">{{ t("Keep it") }}</button>
                    </div>
                  }
                }
              </li>
            }
          </ul>
          @if (hasMore()) { <p class="rls-note">{{ t("Only the newest 50 links are listed.") }}</p> }
        }
      }
      @if (status(); as message) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}</p>
      }
      @if (stale()) {
        <button type="button" class="secondary-button" [disabled]="busy() || loading()" (click)="reload()">{{ t("Reload live links") }}</button>
      }
    </section>
  `,
  styles: `
    .rls { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .rls h2, .rls h3 { margin: 0; }
    .rls form { display: grid; gap: var(--space-3); }
    .rls-note, .rls-meta { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rls-disclosure { margin: 0; padding: var(--space-3); border-left: 4px solid var(--color-warning, var(--color-border));
      background: var(--color-surface-muted, transparent); font-size: var(--text-sm); }
    .rls-field { display: grid; gap: var(--space-1); }
    .rls-field label, .rls-issued label { font-weight: var(--weight-medium); }
    .rls-field .field-help { margin: 0; }
    .rls-check { display: flex; gap: var(--space-2); align-items: flex-start; font-size: var(--text-sm); }
    .rls-check input { margin-top: 0.2rem; }
    .rls-issued { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-accent);
      border-radius: var(--radius-md); background: var(--color-accent-soft); }
    .rls-issued input { max-width: 100%; font-family: var(--font-mono, monospace); }
    .rls-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .rls-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .rls-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
      padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rls-text { display: grid; gap: 0.125rem; min-width: 0; overflow-wrap: anywhere; }
    .rls-state { font-weight: var(--weight-medium); }
    .rls-state.is-active { color: var(--color-success, var(--color-text)); }
    .rls button { margin: 0; justify-self: start; }
    .rls select, .rls input[type="text"], .rls input[type="email"], .rls input[type="number"] { max-width: 100%; }
  `,
})
export class ReportLiveShares {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** The project's report documents (newest first), from the builder page. */
  readonly documents = input<ReportDocumentSummary[]>([]);

  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(liveSharesTurkish, text) : text; }

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly managed = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly stale = signal(false);
  readonly status = signal<Status>(null);
  readonly shares = signal<LiveShare[]>([]);
  readonly hasMore = signal(false);
  readonly disclosure = signal('');
  readonly confirmId = signal(0);
  /** The page URL of the link just issued; memory only, cleared when hidden, replaced by a newer link, on a reload or when the view goes away. */
  readonly issued = signal('');
  readonly documentId = signal(0);
  readonly recipient = signal('');
  readonly hours = signal<string | number>(DEFAULT_HOURS);
  readonly acknowledged = signal(false);

  private pending = { input: '', key: '' };
  private generation = 0;

  constructor(private readonly api: AccountApi, destroyRef: DestroyRef) {
    effect(() => {
      const organizationId = this.organizationId(), projectId = this.projectId();
      untracked(() => void this.load(organizationId, projectId));
    });
    destroyRef.onDestroy(() => this.issued.set(''));
  }

  day(value: string) {
    const day = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : day;
  }
  when(value: string) { return `${this.day(value)} ${value.slice(11, 16)} UTC`; }
  stateLabel(state: string) { return state === 'active' ? 'active' : state === 'revoked' ? 'revoked' : 'expired'; }

  async reload() { await this.load(this.organizationId(), this.projectId()); }

  private async load(organizationId: number, projectId: number) {
    const generation = ++this.generation;
    this.loading.set(true); this.loadError.set(false); this.managed.set(false); this.loaded.set(false); this.stale.set(false);
    this.status.set(null); this.shares.set([]); this.hasMore.set(false); this.confirmId.set(0); this.issued.set(''); this.busy.set(false);
    this.pending = { input: '', key: '' };
    try {
      const result = await this.api.projectReportLiveShares(organizationId, projectId);
      if (generation !== this.generation) return;
      if (result.status === 403) { this.managed.set(true); return; }
      const body = result.body;
      if (result.status !== 200 || body['method'] !== LIVE_METHOD || !Array.isArray(body['shares']) || typeof body['has_more'] !== 'boolean'
          || typeof body['disclosure'] !== 'string' || !body['disclosure'] || body['shares'].length > 50) throw new Error();
      const shares = (body['shares'] as unknown[]).map(readLiveShare);
      if (shares.some((row) => row === null)) throw new Error();
      this.shares.set(shares as LiveShare[]); this.hasMore.set(body['has_more']); this.disclosure.set(body['disclosure']);
      this.loaded.set(true);
    } catch {
      if (generation === this.generation) this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  async copy() {
    const link = this.issued();
    try {
      if (!link || !navigator.clipboard) throw new Error();
      await navigator.clipboard.writeText(link);
      this.status.set({ kind: 'success', text: 'Link copied.' });
    } catch { this.status.set({ kind: 'error', text: 'Copying was not possible. Select the link and copy it by hand.' }); }
  }

  private failCreate(status: number) {
    if (status === 403) this.status.set({ kind: 'error', text: 'Only owners and admins can issue live links, only for a document you created yourself, and only while the organization\'s plan allows sharing.' });
    else if (status === 404) this.status.set({ kind: 'error', text: 'This project is unavailable.' });
    else if (status === 409) this.status.set({ kind: 'error', text: 'The server refused this: check the recipient, an expiry of 1 to 168 hours and the acknowledgement. At most 10 links can be active; revoke one first.' });
    else if (status === 429) this.status.set({ kind: 'error', text: 'Too many share requests. Try again later.' });
    else { this.status.set({ kind: 'error', text: 'This request could not be confirmed. Reload the links before issuing another; repeating the same request is safe.' }); this.stale.set(true); }
  }

  async create() {
    if (this.busy()) return;
    const documentId = this.documentId(), recipient = this.recipient().trim(), hours = Number(this.hours());
    // The link just issued (if any) stays until it is hidden or replaced by a new one: a refused re-submit must never wipe it.
    this.status.set(null); this.confirmId.set(0);
    if (!this.documents().some((row) => row.id === documentId)) { this.status.set({ kind: 'error', text: 'Choose one of your report documents.' }); return; }
    if (!recipient || recipient.length > 254 || !EMAIL.test(recipient)) { this.status.set({ kind: 'error', text: 'Enter the intended recipient as an email address.' }); return; }
    if (!Number.isSafeInteger(hours) || hours < 1 || hours > 168) { this.status.set({ kind: 'error', text: 'Enter an expiry from 1 to 168 hours.' }); return; }
    if (!this.acknowledged()) { this.status.set({ kind: 'error', text: 'Confirm that you understand the bearer-link risk first.' }); return; }
    const input = JSON.stringify([documentId, recipient.toLowerCase(), hours]);
    if (this.pending.input !== input) this.pending = { input, key: `rl${crypto.randomUUID()}` };
    const generation = this.generation, key = this.pending.key;
    this.busy.set(true); this.stale.set(false);
    try {
      const result = await this.api.createProjectReportLiveShare(this.organizationId(), this.projectId(), {
        document_id: documentId, request_key: key, intended_recipient: recipient, expires_hours: hours, acknowledge_link_access: true });
      if (generation !== this.generation) return;
      if (result.status !== 200 && result.status !== 201) { this.failCreate(result.status); return; }
      const share = readLiveShare(result.body['share']);
      if (!share || share.document_id !== documentId || share.intended_recipient !== recipient.toLowerCase() || share.state !== 'active') throw new Error();
      let link = '';
      if (result.status === 201) {
        const path = typeof result.body['link_path'] === 'string' ? LINK_PATH.exec(result.body['link_path']) : null;
        if (!path) throw new Error();
        link = `${location.origin}/reports/live/${path[1]}`;
      } else if (typeof result.body['link_unavailable'] !== 'string') throw new Error();
      this.shares.update((rows) => [share, ...rows.filter((row) => row.id !== share.id)].slice(0, 50));
      this.pending = { input: '', key: '' };
      this.acknowledged.set(false);
      if (link) {
        this.issued.set(link);
        this.status.set({ kind: 'success', text: 'Live link issued. Copy it now: it is not shown again. Deliver it only to your intended recipient.' });
      } else {
        this.issued.set('');
        this.status.set({ kind: 'success', text: 'This request was already issued, so its link is not shown again. Revoke it and create a new link if the original was lost.' });
      }
    } catch {
      if (generation === this.generation) this.failCreate(0);
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  async revoke(id: number) {
    if (this.busy() || !this.shares().some((row) => row.id === id && row.state === 'active')) return;
    const generation = this.generation;
    this.busy.set(true); this.status.set(null); this.confirmId.set(0); this.stale.set(false);
    try {
      const result = await this.api.revokeProjectReportLiveShare(this.organizationId(), this.projectId(), id);
      if (generation !== this.generation) return;
      if (result.status === 404) { this.status.set({ kind: 'error', text: 'This link no longer exists. Reload the links.' }); this.stale.set(true); return; }
      if (result.status === 403) { this.status.set({ kind: 'error', text: 'Only owners and admins can revoke live links.' }); return; }
      if (result.status === 429) { this.status.set({ kind: 'error', text: 'Too many share requests. Try again later.' }); return; }
      const share = result.status === 200 ? readLiveShare(result.body['share']) : null;
      if (!share || share.id !== id || share.state !== 'revoked') throw new Error();
      this.shares.update((rows) => rows.map((row) => row.id === id ? share : row));
      this.status.set({ kind: 'success', text: 'Link revoked. Future access is refused; copies already viewed cannot be erased.' });
    } catch {
      if (generation === this.generation) {
        this.status.set({ kind: 'error', text: 'The revocation could not be confirmed. Reload the links before relying on it.' });
        this.stale.set(true);
      }
    } finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const liveSharesTurkish: Readonly<Record<string, string>> = {
  "Live report links": "Canlı rapor bağlantıları",
  "Loading live links.": "Canlı bağlantılar yükleniyor.",
  "Live links are unavailable right now. Try again later.": "Canlı bağlantılar şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "Live links are managed by owners and admins of this project.": "Canlı bağlantıları bu projenin sahipleri ve yöneticileri yönetir.",
  "A live link shows frozen report documents to anyone who holds it, without signing in. It never recomputes live data.": "Canlı bağlantı, onu elinde bulunduran herkese oturum açmadan dondurulmuş rapor belgelerini gösterir. Canlı veriyi asla yeniden hesaplamaz.",
  "The new live link": "Yeni canlı bağlantı",
  "Copy this link now. It is shown only once and is not stored.": "Bu bağlantıyı şimdi kopyalayın. Yalnızca bir kez gösterilir ve saklanmaz.",
  "Copy link": "Bağlantıyı kopyala",
  "I have copied it, hide the link": "Kopyaladım, bağlantıyı gizle",
  "No report document to share yet": "Paylaşılacak rapor belgesi henüz yok",
  "Create a report document first. A live link can be issued only for a document you created yourself.": "Önce bir rapor belgesi oluşturun. Canlı bağlantı yalnızca kendi oluşturduğunuz bir belge için verilebilir.",
  "Report document": "Rapor belgesi",
  "Choose a document": "Bir belge seçin",
  "Only a document you created yourself can be shared. The link also shows later documents with the same title, template and widgets that you create.": "Yalnızca kendi oluşturduğunuz bir belge paylaşılabilir. Bağlantı, sonradan oluşturduğunuz aynı başlık, şablon ve bileşenlere sahip belgeleri de gösterir.",
  "Intended recipient (email)": "Amaçlanan alıcı (e-posta)",
  "A disclosure record only: no email is sent and the address is not checked against whoever opens the link.": "Yalnızca bir bilgilendirme kaydıdır: e-posta gönderilmez ve adres, bağlantıyı açan kişiyle karşılaştırılmaz.",
  "Expires after (hours)": "Geçerlilik süresi (saat)",
  "From 1 to 168 hours (7 days). At most 10 links can be active at once.": "1 ile 168 saat (7 gün) arası. Aynı anda en fazla 10 bağlantı etkin olabilir.",
  "I understand this is a bearer link: anyone who obtains it can view these reports until it expires or is revoked, and copies already viewed cannot be erased.": "Bunun taşıyıcı bir bağlantı olduğunu anlıyorum: onu ele geçiren herkes, süresi dolana veya iptal edilene kadar bu raporları görebilir ve görüntülenmiş kopyalar silinemez.",
  "Working…": "İşleniyor…",
  "Create live link": "Canlı bağlantı oluştur",
  "Issued links": "Verilen bağlantılar",
  "No live links yet": "Henüz canlı bağlantı yok",
  "Links you issue appear here with their state. The link itself is never shown again.": "Verdiğiniz bağlantılar durumlarıyla burada görünür. Bağlantının kendisi bir daha gösterilmez.",
  "expires": "bitiş",
  "active": "etkin",
  "expired": "süresi doldu",
  "revoked": "iptal edildi",
  "Revoke": "İptal et",
  "Confirm revoking this link": "Bu bağlantının iptalini onaylayın",
  "Yes, revoke it": "Evet, iptal et",
  "Keep it": "Kalsın",
  "Only the newest 50 links are listed.": "Yalnızca en yeni 50 bağlantı listelenir.",
  "Reload live links": "Canlı bağlantıları yeniden yükle",
  "Link copied.": "Bağlantı kopyalandı.",
  "Copying was not possible. Select the link and copy it by hand.": "Kopyalanamadı. Bağlantıyı seçip elle kopyalayın.",
  "Only owners and admins can issue live links, only for a document you created yourself, and only while the organization's plan allows sharing.": "Canlı bağlantıyı yalnızca sahipler ve yöneticiler, yalnızca kendi oluşturdukları bir belge için ve yalnızca kuruluşun planı paylaşıma izin verdiği sürece verebilir.",
  "This project is unavailable.": "Bu proje kullanılamıyor.",
  "The server refused this: check the recipient, an expiry of 1 to 168 hours and the acknowledgement. At most 10 links can be active; revoke one first.": "Sunucu bunu reddetti: alıcıyı, 1 ile 168 saat arası bir süreyi ve onayı kontrol edin. En fazla 10 bağlantı etkin olabilir; önce birini iptal edin.",
  "Too many share requests. Try again later.": "Çok fazla paylaşım isteği. Daha sonra tekrar deneyin.",
  "This request could not be confirmed. Reload the links before issuing another; repeating the same request is safe.": "Bu istek doğrulanamadı. Başka bir bağlantı vermeden önce bağlantıları yeniden yükleyin; aynı isteği tekrarlamak güvenlidir.",
  "Choose one of your report documents.": "Rapor belgelerinizden birini seçin.",
  "Enter the intended recipient as an email address.": "Amaçlanan alıcıyı e-posta adresi olarak girin.",
  "Enter an expiry from 1 to 168 hours.": "1 ile 168 saat arasında bir süre girin.",
  "Confirm that you understand the bearer-link risk first.": "Önce taşıyıcı bağlantı riskini anladığınızı onaylayın.",
  "Live link issued. Copy it now: it is not shown again. Deliver it only to your intended recipient.": "Canlı bağlantı verildi. Şimdi kopyalayın: bir daha gösterilmez. Yalnızca amaçlanan alıcıya iletin.",
  "This request was already issued, so its link is not shown again. Revoke it and create a new link if the original was lost.": "Bu istek daha önce işlendi, bu yüzden bağlantısı bir daha gösterilmez. Asıl bağlantı kaybolduysa iptal edip yeni bir bağlantı oluşturun.",
  "This link no longer exists. Reload the links.": "Bu bağlantı artık yok. Bağlantıları yeniden yükleyin.",
  "Only owners and admins can revoke live links.": "Canlı bağlantıları yalnızca sahipler ve yöneticiler iptal edebilir.",
  "Link revoked. Future access is refused; copies already viewed cannot be erased.": "Bağlantı iptal edildi. Sonraki erişimler reddedilir; görüntülenmiş kopyalar silinemez.",
  "The revocation could not be confirmed. Reload the links before relying on it.": "İptal doğrulanamadı. Güvenmeden önce bağlantıları yeniden yükleyin.",
};
