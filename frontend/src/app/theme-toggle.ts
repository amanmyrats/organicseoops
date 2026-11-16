import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { Component, inject, input, PLATFORM_ID, signal } from '@angular/core';

type Theme = 'system' | 'light' | 'dark';
const storageKey = 'organicseoops-theme';
const order: Theme[] = ['system', 'light', 'dark'];
const labels: Record<'en' | 'tr', Record<Theme, string>> = {
  en: { system: 'Theme: system', light: 'Theme: light', dark: 'Theme: dark' },
  tr: { system: 'Tema: sistem', light: 'Tema: açık', dark: 'Tema: koyu' },
};

/** Per-viewer light/dark/system preference; the design tokens in styles.css do the rest. */
@Component({
  selector: 'app-theme-toggle',
  template: `
    <button type="button" class="theme-toggle ghost-button button-small" (click)="next()"
      [attr.aria-label]="labels[language()][theme()]" [attr.title]="labels[language()][theme()]">
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        @switch (theme()) {
          @case ('light') { <circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /> }
          @case ('dark') { <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /> }
          @default { <rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /> }
        }
      </svg>
      <span class="theme-toggle-label">{{ labels[language()][theme()] }}</span>
    </button>
  `,
  styles: `
    .theme-toggle { color: var(--color-text-muted); }
    @media (max-width: 40rem) { .theme-toggle-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; } }
  `,
})
export class ThemeToggle {
  readonly language = input<'en' | 'tr'>('en');
  readonly labels = labels;
  readonly theme = signal<Theme>('system');
  private readonly document = inject(DOCUMENT);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  constructor() {
    if (!this.browser) return;
    let stored: string | null = null;
    try { stored = localStorage.getItem(storageKey); } catch { /* Storage can be unavailable; keep the system theme. */ }
    if (stored === 'light' || stored === 'dark') this.apply(stored);
  }

  next() { this.apply(order[(order.indexOf(this.theme()) + 1) % order.length], true); }

  private apply(theme: Theme, persist = false) {
    this.theme.set(theme);
    const root = this.document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', theme);
    if (!persist || !this.browser) return;
    try {
      if (theme === 'system') localStorage.removeItem(storageKey); else localStorage.setItem(storageKey, theme);
    } catch { /* Preference simply is not remembered when storage is blocked. */ }
  }
}
