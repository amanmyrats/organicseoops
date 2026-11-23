import { Component, ElementRef, Injector, afterNextRender, computed, inject, input, signal } from '@angular/core';
import { reviewedText } from '../translation-review';
import { visibleWhatsNew } from './method-disclosure';

/** One key for the browser: the list is the same for every project, so a dismissal is not per project. */
export const WHATS_NEW_STORAGE = 'organicseoops.whats-new-dismissed';

function readDismissed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(WHATS_NEW_STORAGE) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string').slice(0, 200) : [];
  } catch { return []; }
}

/**
 * C24.1d: a "What's new" card for the project dashboard, fed by the static `WHATS_NEW` list. Each entry can be
 * dismissed on its own; that is a per-browser convenience kept in `localStorage` (blocked storage means it lasts
 * until the page reloads) and never changes anything on the server. With nothing left the card is not drawn.
 */
@Component({
  selector: 'app-whats-new',
  template: `
    @if (entries().length) {
      <section class="card whats-new" [attr.lang]="language()" aria-labelledby="whats-new-title">
        <h2 id="whats-new-title" tabindex="-1">{{ t("What's new") }}</h2>
        <ul class="whats-new-list">
          @for (entry of entries(); track entry.id) {
            <li>
              <p class="whats-new-text" [id]="'whats-new-' + entry.id"><time class="whats-new-date" [attr.datetime]="entry.since">{{ date(entry.since) }}</time> {{ language() === 'tr' ? entry.tr : entry.en }}</p>
              <button type="button" class="secondary-button" (click)="dismiss(entry.id)" [attr.aria-describedby]="'whats-new-' + entry.id">{{ t("Dismiss") }}</button>
            </li>
          }
        </ul>
        <p class="whats-new-note">{{ t("Dismissing hides an entry in this browser only.") }}</p>
      </section>
    }
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .whats-new { display: grid; gap: var(--space-3); margin: 0 0 var(--space-8); }
    .whats-new h2 { margin: 0; font-size: var(--text-lg); }
    .whats-new-list { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
    .whats-new-list li { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2) var(--space-4); }
    .whats-new-text { flex: 1 1 18rem; margin: 0; max-width: var(--reading-width); overflow-wrap: anywhere; }
    .whats-new-date { color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-semibold); white-space: nowrap; }
    .whats-new-note { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
  `,
})
export class WhatsNewCard {
  readonly language = input<'en' | 'tr'>('en');
  private readonly dismissed = signal<string[]>(readDismissed());
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly entries = computed(() => visibleWhatsNew(this.dismissed()));

  dismiss(id: string) {
    const next = [...new Set([...this.dismissed(), id])];
    this.dismissed.set(next);
    try { localStorage.setItem(WHATS_NEW_STORAGE, JSON.stringify(next)); } catch { /* Storage can be blocked; the entry then returns after a reload. */ }
    // The pressed button is gone after this render: keep keyboard focus inside the card, or leave it to the page when nothing is left.
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>('h2')?.focus(), { injector: this.injector });
  }

  /** An ISO day as a readable UTC date ("Nov 23, 2026" / "23 Kas 2026"); anything else is shown as given. */
  date(day: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!match) return day;
    const at = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(at);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(whatsNewTurkish, text) : text; }
}

const whatsNewTurkish: Readonly<Record<string, string>> = {
  "What's new": 'Yenilikler',
  'Dismiss': 'Kapat',
  'Dismissing hides an entry in this browser only.': 'Kapatmak, bir girdiyi yalnızca bu tarayıcıda gizler.',
};
