import { reviewedText } from './translation-review';
import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { Component, OnInit, PLATFORM_ID, inject, input, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { AnalyticsConsent } from './analytics-consent';

type Policy = { state: 'published' | 'pending_legal_confirmation'; label: string | null; version: number | null;
  categories: Record<string, string> };
type Stored = { policy_version: number | null; analytics: boolean; key: string; decided_at: string };
type Touch = { source?: string; medium?: string; campaign?: string; term?: string; content?: string; referrer?: string;
  first_touch_on: string; sent?: boolean };
const CHOICE = 'organicseoops.consent';
const TOUCH = 'organicseoops.first-touch';

/**
 * P3A-11aa first-party consent banner. Optional analytics is off until allowed; the saved choice itself is a
 * necessary record. Attribution (UTM/referrer host) is captured and handed to the account only under analytics consent.
 */
@Component({
  selector: 'app-consent-banner',
  template: `
    @if (open() && policy(); as data) {
      <section class="consent-banner" role="region" [attr.aria-label]="t('Privacy choices')" [attr.lang]="language()">
        <div class="consent-inner">
          <div class="stack">
            <h2 class="consent-title">{{ t("Privacy choices") }}
              @if (data.state !== 'published') { <span class="status-pill is-warning">{{ t("Draft consent policy pending legal confirmation") }}</span> }</h2>
            <p>{{ t("We use only first-party, server-side measurement and never third-party tags or fingerprinting. Optional analytics stays off unless you allow it.") }}</p>
            @if (customizing()) {
              <fieldset class="consent-categories">
                <legend class="visually-hidden">{{ t("Categories") }}</legend>
                <label class="check-row"><input type="checkbox" checked disabled> <span><strong>{{ t("Necessary") }}</strong> — {{ t(data.categories['necessary']) }}</span></label>
                <label class="check-row"><input type="checkbox" [checked]="analyticsDraft()" (change)="analyticsDraft.set($any($event.target).checked)"> <span><strong>{{ t("Analytics") }}</strong> — {{ t(data.categories['analytics']) }}</span></label>
                <label class="check-row"><input type="checkbox" disabled> <span><strong>{{ t("Marketing") }}</strong> — {{ t(data.categories['marketing']) }}</span></label>
              </fieldset>
            }
          </div>
          <div class="button-row">
            @if (customizing()) {
              <button type="button" [disabled]="busy()" (click)="decide(analyticsDraft())">{{ t("Save choices") }}</button>
            } @else {
              <button type="button" [disabled]="busy()" (click)="decide(true)">{{ t("Allow analytics") }}</button>
              <button type="button" class="secondary-button" [disabled]="busy()" (click)="decide(false)">{{ t("Reject optional") }}</button>
              <button type="button" class="ghost-button" (click)="customizing.set(true)">{{ t("Customize") }}</button>
            }
          </div>
          @if (error()) { <p role="alert" class="consent-error">{{ t(error()) }}</p> }
        </div>
      </section>
    } @else if (policy()) {
      <button type="button" class="ghost-button button-small consent-reopen" [attr.lang]="language()" (click)="reopen()">{{ t("Privacy choices") }}</button>
    }`,
  styles: `
    .consent-banner { position: fixed; z-index: 30; inset: auto var(--space-3) var(--space-3) var(--space-3); max-width: 56rem; margin-inline: auto;
      padding: var(--space-5); border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: var(--color-surface);
      box-shadow: var(--shadow-lg); }
    .consent-inner { display: grid; gap: var(--space-4); }
    @media (max-width: 30rem) { .consent-banner { padding: var(--space-4); } }
    .consent-title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-lg); }
    .consent-inner p { margin: 0; color: var(--color-text-muted); }
    .consent-categories { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; }
    .consent-error { color: var(--color-danger); }
    .consent-reopen { justify-self: start; }
    @media (prefers-reduced-motion: no-preference) { .consent-banner { animation: consent-in var(--duration) var(--ease); } }
    @keyframes consent-in { from { opacity: 0; transform: translateY(0.5rem); } }
  `,
})
export class ConsentBanner implements OnInit {
  readonly language = input<'en' | 'tr'>('en');
  readonly policy = signal<Policy | null>(null); readonly open = signal(false); readonly customizing = signal(false);
  readonly analyticsDraft = signal(false); readonly busy = signal(false); readonly error = signal('');
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly analytics = inject(AnalyticsConsent);
  t(text: string) { return this.language() === 'tr' ? reviewedText(consentTurkish, text) : text; }

  async ngOnInit() {
    if (!this.browser) return;
    try {
      const response = await fetch('/api/public/consent-policy/', { credentials: 'omit', headers: { Accept: 'application/json' } });
      const data = await response.json() as Policy;
      if (!response.ok || !['published', 'pending_legal_confirmation'].includes(data.state) || typeof data.categories !== 'object') return;
      this.policy.set(data);
    } catch { return; }  // Without the policy nothing optional runs and no banner is shown.
    this.router.events.subscribe((event) => { if (event instanceof NavigationEnd) void this.flushTouch(); });
    const stored = this.read<Stored>(CHOICE);
    if (!stored || stored.policy_version !== this.policy()!.version) { this.open.set(true); return; }
    if (stored.analytics) { this.captureTouch(); this.analytics.choose(true); void this.flushTouch(); }
  }

  reopen() { this.customizing.set(true); this.analyticsDraft.set(this.read<Stored>(CHOICE)?.analytics === true); this.open.set(true); }

  async decide(allowAnalytics: boolean) {
    const policy = this.policy();
    if (!policy || this.busy()) return;
    this.busy.set(true); this.error.set('');
    try {
      const previous = this.read<Stored>(CHOICE);
      const response = await this.post('/api/public/consent/', { analytics: allowAnalytics, policy_version: policy.version,
        previous_key: previous?.key ?? null });
      if (response.status !== 201 || typeof response.body['key'] !== 'string') throw new Error();
      this.write(CHOICE, { policy_version: policy.version, analytics: allowAnalytics, key: response.body['key'],
        decided_at: new Date().toISOString() } satisfies Stored);
      if (allowAnalytics) { this.captureTouch(); this.analytics.choose(true); void this.flushTouch(); }
      else { this.remove(TOUCH); this.analytics.choose(false); }  // Withdrawal stops collection immediately.
      this.open.set(false); this.customizing.set(false);
    } catch { this.error.set('Your choice could not be saved. Optional analytics stays off.'); }
    finally { this.busy.set(false); }
  }

  /** First touch only: UTM tokens and the referrer, never full URLs with paths or query strings. */
  private captureTouch() {
    if (this.read<Touch>(TOUCH)) return;
    const location = this.document.location; const params = new URLSearchParams(location?.search ?? '');
    const pick = (name: string) => (params.get('utm_' + name) ?? '').toLowerCase().slice(0, 64) || undefined;
    let referrer: string | undefined;
    try {
      const url = new URL(this.document.referrer);
      if (url.hostname && url.hostname !== location?.hostname) referrer = `${url.protocol}//${url.hostname}/`;
    } catch { referrer = undefined; }
    const touch: Touch = { source: pick('source'), medium: pick('medium'), campaign: pick('campaign'), term: pick('term'),
      content: pick('content'), referrer, first_touch_on: new Date().toISOString().slice(0, 10) };
    if (touch.source || touch.referrer) this.write(TOUCH, touch);
  }

  /** After registration the signed-in app hands the consented first touch to the account once. */
  private async flushTouch() {
    const stored = this.read<Stored>(CHOICE), touch = this.read<Touch>(TOUCH);
    if (!stored?.analytics || !touch || touch.sent || !this.router.url.startsWith('/app')) return;
    try {
      const { sent: _sent, ...payload } = touch;
      const response = await this.post('/api/account/attribution/', { key: stored.key,
        touch: Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)) });
      if (response.status === 201 || response.status === 200) this.write(TOUCH, { ...touch, sent: true });
    } catch { /* Not sent; a later signed-in navigation may try once more. */ }
  }

  private async post(url: string, body: unknown) {
    const token = await fetch('/api/public/consent/csrf/', { credentials: 'same-origin', cache: 'no-store' });
    const csrf = (await token.json() as Record<string, unknown>)['csrfToken'];
    const response = await fetch(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': typeof csrf === 'string' ? csrf : '' },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  private read<T>(key: string): T | null {
    try { return JSON.parse(this.document.defaultView?.localStorage.getItem(key) ?? 'null') as T | null; } catch { return null; }
  }
  private write(key: string, value: unknown) { try { this.document.defaultView?.localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ } }
  private remove(key: string) { try { this.document.defaultView?.localStorage.removeItem(key); } catch { /* storage blocked */ } }
}

const consentTurkish: Readonly<Record<string, string>> = {
  "Privacy choices": "Gizlilik tercihleri",
  "Draft consent policy pending legal confirmation": "Yasal onay bekleyen taslak onay politikası",
  "We use only first-party, server-side measurement and never third-party tags or fingerprinting. Optional analytics stays off unless you allow it.": "Yalnızca birinci taraf, sunucu tarafı ölçüm kullanırız; üçüncü taraf etiketleri veya parmak izi kullanmayız. İzin vermediğiniz sürece isteğe bağlı analitik kapalı kalır.",
  "Categories": "Kategoriler",
  "Necessary": "Gerekli",
  "Analytics": "Analitik",
  "Marketing": "Pazarlama",
  "Sign-in, security, billing and your saved consent choice. Always on.": "Oturum açma, güvenlik, faturalandırma ve kayıtlı onay tercihiniz. Her zaman açık.",
  "First-party, server-side counts of public page views, CTA selections and consented acquisition source.": "Herkese açık sayfa görüntülemeleri, eylem çağrısı seçimleri ve onaylı edinim kaynağının birinci taraf, sunucu tarafı sayımları.",
  "Not used: no advertising or remarketing tags are installed.": "Kullanılmıyor: reklam veya yeniden pazarlama etiketi yüklü değil.",
  "Save choices": "Tercihleri kaydet",
  "Allow analytics": "Analitiğe izin ver",
  "Reject optional": "İsteğe bağlıyı reddet",
  "Customize": "Özelleştir",
  "Your choice could not be saved. Optional analytics stays off.": "Tercihiniz kaydedilemedi. İsteğe bağlı analitik kapalı kalır.",
};
