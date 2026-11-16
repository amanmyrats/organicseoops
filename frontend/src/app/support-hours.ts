import { reviewedText } from './translation-review';
import { isPlatformBrowser } from '@angular/common';
import { Component, OnInit, PLATFORM_ID, inject, input, signal } from '@angular/core';

type Operations = { state: 'published' | 'pending_confirmation'; label: string | null; timezone: string;
  weekly_hours: Record<string, string[][]>; response_target_business_hours: Record<string, number>;
  channels: string[]; languages: string[] };
const DAYS: [string, string, string][] = [['mon', 'Monday', 'Pazartesi'], ['tue', 'Tuesday', 'Salı'], ['wed', 'Wednesday', 'Çarşamba'],
  ['thu', 'Thursday', 'Perşembe'], ['fri', 'Friday', 'Cuma'], ['sat', 'Saturday', 'Cumartesi'], ['sun', 'Sunday', 'Pazar']];

/** P03-03aj: configured support hours and response targets, read at runtime and labeled when unconfirmed. */
@Component({
  selector: 'app-support-hours',
  template: `
    @if (data(); as ops) {
      <div class="card stack" [attr.lang]="language()">
        <div class="cluster"><strong>{{ t("Support hours") }}</strong>
          @if (ops.state !== 'published') { <span class="status-pill is-warning">{{ t("Draft — pending confirmation") }}</span> }
          <span class="muted">({{ ops.timezone }})</span></div>
        <ul class="hours">@for (day of days; track day[0]) {
          <li><span>{{ language() === 'tr' ? day[2] : day[1] }}</span>
            <span>@for (span of ops.weekly_hours[day[0]]; track $index) { {{ span[0] }}–{{ span[1] }} } @empty { {{ t("Closed") }} }</span></li>
        }</ul>
        <p class="muted">{{ t("Response targets (business hours, goals rather than guarantees):") }}
          @for (entry of targets(ops); track entry[0]) { <span class="badge">{{ t(entry[0]) }} {{ entry[1] }}h</span> }</p>
      </div>
    }`,
  styles: `.hours { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
    .hours li { display: flex; justify-content: space-between; gap: var(--space-4); max-width: 22rem; }
    .badge { margin-inline-end: var(--space-1); }`,
})
export class SupportHours implements OnInit {
  readonly language = input<'en' | 'tr'>('en');
  readonly data = signal<Operations | null>(null);
  readonly days = DAYS;
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  t(text: string) { return this.language() === 'tr' ? reviewedText(hoursTurkish, text) : text; }
  targets(ops: Operations) { return Object.entries(ops.response_target_business_hours); }
  async ngOnInit() {
    if (!this.browser) return;
    try {
      const response = await fetch('/api/public/support-operations/', { credentials: 'omit', headers: { Accept: 'application/json' } });
      const body = await response.json() as Operations;
      if (response.ok && ['published', 'pending_confirmation'].includes(body.state) && typeof body.weekly_hours === 'object') this.data.set(body);
    } catch { /* Hours stay hidden rather than guessed. */ }
  }
}

const hoursTurkish: Readonly<Record<string, string>> = {
  "Support hours": "Destek saatleri",
  "Draft — pending confirmation": "Taslak — onay bekleniyor",
  "Closed": "Kapalı",
  "Response targets (business hours, goals rather than guarantees):": "Yanıt hedefleri (iş saati olarak; garanti değil, hedeftir):",
  "job": "iş", "account_billing": "hesap/faturalandırma", "data_sources": "veri kaynakları", "accessibility": "erişilebilirlik", "other": "diğer",
};
