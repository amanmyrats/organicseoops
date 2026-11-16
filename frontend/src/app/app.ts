import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { AnalyticsPreferences } from './analytics-preferences';
import { ConsentBanner } from './consent-banner';
import { ThemeToggle } from './theme-toggle';
import { WorkspaceContextBar } from './workspace/workspace-context-bar';
import { WorkspaceNav } from './workspace/workspace-nav';

@Component({
  selector: 'app-root',
  imports: [RouterLink, RouterOutlet, AnalyticsPreferences, ConsentBanner, ThemeToggle, WorkspaceNav, WorkspaceContextBar],
  template: `
    <a class="skip-link" href="#main" [attr.lang]="language()">{{ language() === 'tr' ? 'İçeriğe geç' : 'Skip to content' }}</a>
    <header class="site-header" [attr.lang]="language()">
      <div class="site-header-inner" [class.is-wide]="inApp()">
        <a class="brand" [routerLink]="language() === 'tr' ? '/preview/tr/home' : '/'" [attr.aria-label]="language() === 'tr' ? 'OrganicSEOOps ana sayfa' : 'OrganicSEOOps home'">
          <svg class="brand-mark" aria-hidden="true" width="28" height="28" viewBox="0 0 32 32">
            <rect width="32" height="32" rx="8" fill="currentColor" />
            <path d="M9 21.5c3.2-.4 5.6-2.3 6.6-5.6M15.6 15.9c1.5-3.4 4.2-5.2 7.4-5.4-.2 3.4-2 6.3-5.6 7.4-1.4.4-2.5.3-3.4-.3" fill="none" stroke="var(--color-on-accent)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>OrganicSEOOps</span>
        </a>
        <span class="status-pill is-warning">{{ language() === 'tr' ? 'Geliştirme ön izlemesi' : 'Development preview' }}</span>
        <app-theme-toggle [language]="language()" />
      </div>
    </header>
    <div class="page-layout" [class.app-layout]="inApp()">
      <!-- The private workspace shell loads only on /app routes, outside the public initial bundle. -->
      @if (inApp()) { @defer (on immediate) { <app-workspace-nav /> } }
      <main id="main" tabindex="-1">
        @if (inApp()) { @defer (on immediate) { <app-workspace-context-bar /> } }
        <router-outlet />
      </main>
    </div>
    <footer class="site-footer" [attr.lang]="language()">
      <div class="site-footer-inner">
        <p>{{ language() === 'tr' ? 'Yerel geliştirme sürümü · Abonelikler ve SEO analizi henüz kullanılamıyor.' : 'Local development build · Subscriptions and SEO analysis are not available yet.' }}</p>
        <app-analytics-preferences [language]="language()" />
        <app-consent-banner [language]="language()" />
      </div>
    </footer>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 100dvh; }
    .site-header { position: sticky; top: 0; z-index: 10; border-bottom: 1px solid var(--color-border);
      background: color-mix(in srgb, var(--color-surface) 86%, transparent); backdrop-filter: saturate(1.4) blur(10px); }
    .site-header-inner, .page-layout, .site-footer-inner { width: min(100% - 2 * var(--gutter), var(--content-width)); margin-inline: auto; }
    .site-header-inner.is-wide { width: min(100% - 2 * var(--gutter), var(--app-width)); }
    .site-header-inner { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3) var(--space-4); min-height: 4rem; padding-block: var(--space-2); }
    .brand { display: inline-flex; align-items: center; gap: var(--space-3); margin-right: auto; color: var(--color-text);
      font-family: var(--font-display); font-size: var(--text-lg); font-weight: var(--weight-bold); letter-spacing: -0.02em; text-decoration: none; }
    .brand:hover { color: var(--color-text); }
    .brand-mark { flex: none; color: var(--color-accent); }
    .page-layout { flex: 1; }
    .page-layout.app-layout { display: grid; grid-template-columns: 16rem minmax(0, 1fr); gap: var(--space-8); align-items: start;
      width: min(100% - 2 * var(--gutter), var(--app-width)); }
    .app-layout main { min-width: 0; padding-block: var(--space-6) var(--space-16); }
    @media (max-width: 64rem) { .page-layout.app-layout { grid-template-columns: minmax(0, 1fr); row-gap: 0; } }
    main { padding-block: clamp(var(--space-8), 6vw, var(--space-16)); }
    main:focus { outline: none; }
    .site-footer { border-top: 1px solid var(--color-border); color: var(--color-text-muted); background: var(--color-surface); font-size: var(--text-sm); }
    .site-footer-inner { display: grid; gap: var(--space-2); padding-block: var(--space-6); }
    .site-footer-inner p { margin: 0; }
    .skip-link { position: absolute; z-index: 20; top: -5rem; left: var(--space-4); padding: var(--space-3) var(--space-4);
      border-radius: var(--radius-md); color: var(--color-on-accent); background: var(--color-accent); font-weight: var(--weight-semibold); }
    .skip-link:focus { top: var(--space-3); }
    @media (max-width: 30rem) { .site-header .status-pill { order: 3; } }
  `,
})
export class App {
  readonly language = signal<'en' | 'tr'>('en');
  readonly inApp = signal(false);
  private readonly router = inject(Router);

  constructor() {
    const document = inject(DOCUMENT);
    const head = document.head;
    const runtime = document.querySelector<HTMLTemplateElement>('head #public-page-runtime')?.content;
    const update = () => {
      head.querySelectorAll('[rel=canonical],[hreflang],[property^="og:"],[name^="twitter:"],#public-page-schema,[name=robots]')
        .forEach(node => node.remove());
      let route = this.router.routerState.snapshot.root.firstChild;
      const publicRoute = route?.routeConfig?.path === '';
      while (route?.firstChild) route = route.firstChild;
      const path = (route ? this.router.url : document.location?.pathname ?? '')
        .split(/[?#]/, 1)[0].replace(/^\/|\/$/g, '');
      this.inApp.set(/^app(\/|$)/.test(path));
      const page = (publicRoute && route?.routeConfig?.path !== '**' || !route)
        ? [...(runtime?.children ?? [])].find(tag => tag.tagName === 'TEMPLATE'
          && tag.getAttribute('data-path')?.replace(/\/$/, '') === path) as HTMLTemplateElement | undefined : undefined;
      if (page) {
        head.querySelectorAll('title,meta[name=description]').forEach(node => node.remove());
        head.append(page.content.cloneNode(true));
        document.documentElement.lang = page.lang;
      } else head.insertAdjacentHTML('beforeend', '<meta name=robots content="noindex, nofollow">');
      this.language.set(page?.lang === 'tr' || route?.data['language'] === 'tr'
        && publicRoute ? 'tr' : 'en');
    };
    update();
    const navigation = this.router.events.subscribe(event => { if (event instanceof NavigationEnd) update(); });
    inject(DestroyRef).onDestroy(() => navigation.unsubscribe());
  }
}
