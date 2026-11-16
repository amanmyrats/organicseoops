import { Component, ElementRef, effect, HostListener, inject, signal, untracked, ViewEncapsulation } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { WorkspaceContext } from './workspace-context';
import { iconPaths, visibleItems, WorkspaceIcon, WorkspaceSection } from './workspace-sections';

@Component({
  selector: 'app-workspace-nav',
  imports: [RouterLink],
  template: `
    <aside id="workspace-sidebar" class="ws-sidebar" [class.is-open]="ctx.menuOpen()" [attr.lang]="ctx.language()"
      [attr.aria-label]="t('Workspace')">
      <div class="ws-sidebar-head">
        <span class="ws-sidebar-title">{{ t('Workspace') }}</span>
        <button type="button" class="ws-close secondary-button" (click)="ctx.menuOpen.set(false)" [attr.aria-label]="t('Close menu')">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </button>
      </div>
      @if (ctx.loading()) {
        <p class="is-loading">{{ t('Loading workspace…') }}</p>
      } @else if (ctx.failed()) {
        <div class="ws-failed"><p>{{ t('Workspace context is unavailable.') }}</p>
          <button type="button" class="secondary-button" (click)="ctx.retry()">{{ t('Retry') }}</button></div>
      } @else {
        <div class="ws-switcher">
          @if (ctx.organizations().length > 1) {
            <label for="ws-organization">{{ t('Switch organization') }}</label>
            <select id="ws-organization" (change)="ctx.selectOrganization(+$any($event.target).value)">
              @for (organization of ctx.organizations(); track organization.id) {
                <option lang="" [value]="organization.id" [selected]="organization.id === ctx.organizationId()">{{ organization.name }}</option>
              }
            </select>
          } @else if (ctx.organization(); as organization) {
            <span class="ws-org-name" lang="">{{ organization.name }}</span>
          }
          @if (ctx.projects().length) {
            <label for="ws-project">{{ t('Switch project') }}</label>
            <select id="ws-project" (change)="switchProject($any($event.target).value)">
              <option value="" [selected]="ctx.projectId() === null">{{ t('All projects') }}</option>
              @for (project of ctx.projects(); track project.id) {
                <option lang="" [value]="project.id" [selected]="project.id === ctx.projectId()">{{ project.name }}</option>
              }
            </select>
          }
        </div>
        <nav class="ws-nav" [attr.aria-label]="t('Workspace navigation')">
          @if (ctx.project(); as project) {
            <h2 class="ws-nav-heading" id="ws-project-heading"><span lang="">{{ project.name }}</span></h2>
            <ul aria-labelledby="ws-project-heading">
              @for (section of ctx.projectSections; track section.id) {
                @let items = visible(section);
                <li>
                  <a class="ws-link" [class.is-active]="section.id === ctx.section()?.id" [routerLink]="ctx.projectLink(items[0].segment)"
                    [attr.aria-current]="section.id === ctx.section()?.id ? (isCurrent(items[0].segment) ? 'page' : 'true') : null">
                    <svg class="ws-icon" aria-hidden="true" viewBox="0 0 24 24" width="20" height="20"><path [attr.d]="icon(section.icon)" /></svg>
                    <span>{{ t(section.label) }}</span>
                    @if (items.length > 1) { <span class="ws-count" aria-hidden="true">{{ items.length }}</span> }
                  </a>
                </li>
              }
            </ul>
          }
          @if (ctx.organization(); as organization) {
            <details class="ws-org-group" [open]="ctx.projectId() === null">
            <summary class="ws-nav-heading" id="ws-organization-heading">{{ t('Organization') }}</summary>
            <ul aria-labelledby="ws-organization-heading">
              @for (tab of ctx.organizationTabs(); track tab.id) {
                @let link = ctx.organizationLink(tab.id);
                <li>
                  <a class="ws-link" [routerLink]="link.commands" [queryParams]="link.queryParams"
                    [class.is-active]="ctx.organizationTab()?.id === tab.id"
                    [attr.aria-current]="ctx.organizationTab()?.id === tab.id ? 'page' : null">
                    <svg class="ws-icon" aria-hidden="true" viewBox="0 0 24 24" width="20" height="20"><path [attr.d]="icon(tab.icon)" /></svg>
                    <span>{{ t(tab.label) }}</span>
                  </a>
                </li>
              }
            </ul>
            </details>
          }
        </nav>
      }
      <div class="ws-account">
        <a routerLink="/account/security">{{ t('Security and sessions') }}</a>
        <button type="button" class="secondary-button" (click)="signOut()" [disabled]="signingOut()">
          {{ signingOut() ? t('Signing out…') : t('Sign out') }}
        </button>
        @if (signOutFailed()) { <p role="alert" class="field-error">{{ t('Sign out failed. Try again.') }}</p> }
      </div>
    </aside>
    @if (ctx.menuOpen()) { <div class="ws-backdrop" (click)="ctx.menuOpen.set(false)" aria-hidden="true"></div> }
  `,
  // Shell chrome CSS ships with this lazily loaded component, not the initial global stylesheet. The `ws-` class
  // prefix keeps it scoped, so it stays unencapsulated with the same specificity it had as global CSS.
  encapsulation: ViewEncapsulation.None,
  styles: `
    .ws-sidebar {
      position: sticky;
      top: calc(4rem + var(--space-6));
      display: flex;
      flex-direction: column;
      gap: var(--space-5);
      max-height: calc(100dvh - 4rem - var(--space-10));
      padding-block: var(--space-6) var(--space-2);
      overflow-y: auto;
      scrollbar-width: thin;
      font-size: var(--text-sm);
    }
    .ws-sidebar-head { display: none; }
    .ws-sidebar-title { font-family: var(--font-display); font-size: var(--text-md); font-weight: var(--weight-bold); }
    .ws-switcher {
      display: grid;
      gap: var(--space-1);
      padding: var(--space-3);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-lg);
      background: var(--color-surface);
      box-shadow: var(--shadow-sm);
    }
    .ws-switcher label { margin-top: var(--space-2); color: var(--color-text-muted); font-size: var(--text-xs); letter-spacing: 0.04em; text-transform: uppercase; }
    .ws-switcher label:first-child { margin-top: 0; }
    .ws-switcher select { width: 100%; min-height: 2.5rem; font-size: var(--text-sm); }
    .ws-org-name { padding: var(--space-1) var(--space-1) 0; font-family: var(--font-display); font-weight: var(--weight-bold); overflow-wrap: anywhere; }
    .ws-nav-heading {
      margin: var(--space-5) 0 var(--space-2);
      padding-inline: var(--space-3);
      overflow: hidden;
      color: var(--color-text-subtle);
      font-family: var(--font-sans);
      font-size: var(--text-xs);
      font-weight: var(--weight-bold);
      letter-spacing: 0.08em;
      text-overflow: ellipsis;
      text-transform: uppercase;
      white-space: nowrap;
    }
    .ws-nav > .ws-nav-heading:first-child { margin-top: 0; }
    .ws-org-group { margin: 0; padding: 0; border: 0; border-radius: 0; background: none; box-shadow: none; }
    .ws-org-group > :not(summary) { margin: 0; }
    .ws-org-group > summary { display: flex; align-items: center; justify-content: space-between; min-height: 2rem; margin: var(--space-5) 0 var(--space-2);
      padding: var(--space-1) var(--space-3); border: 0; border-radius: var(--radius-sm); cursor: pointer; list-style: none; }
    .ws-org-group > summary::before { content: none; }
    .ws-org-group > summary::after { content: "+"; font-size: var(--text-sm); }
    .ws-org-group[open] > summary::after { content: "−"; }
    .ws-org-group > summary:hover { color: var(--color-text); }
    .ws-nav ul { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
    .ws-nav li { max-width: none; margin: 0; }
    .ws-link {
      display: flex;
      align-items: center;
      gap: var(--space-3);
      min-height: 2.5rem;
      padding: var(--space-2) var(--space-3);
      border-radius: var(--radius-md);
      color: var(--color-text-muted);
      font-weight: var(--weight-medium);
      text-decoration: none;
      transition: background var(--duration-fast) var(--ease), color var(--duration-fast) var(--ease);
    }
    .ws-link:hover { color: var(--color-text); background: var(--color-surface-muted); }
    .ws-link.is-active { color: var(--color-accent); background: var(--color-accent-soft); font-weight: var(--weight-semibold); }
    .ws-icon, .ws-close svg { flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
    .ws-count {
      min-width: 1.5rem;
      margin-left: auto;
      padding: 0 0.4rem;
      border-radius: var(--radius-full);
      color: var(--color-text-muted);
      background: var(--color-surface-sunken);
      font-size: var(--text-xs);
      font-variant-numeric: tabular-nums;
      text-align: center;
    }
    .ws-link.is-active .ws-count { color: var(--color-accent); background: var(--color-surface); }
    .ws-account { display: grid; gap: var(--space-2); margin-top: auto; padding-top: var(--space-4); border-top: 1px solid var(--color-border); }
    .ws-account > a { padding: var(--space-2) var(--space-3); border-radius: var(--radius-md); color: var(--color-text-muted); font-weight: var(--weight-medium); text-decoration: none; }
    .ws-account > a:hover { color: var(--color-text); background: var(--color-surface-muted); }
    .ws-account > button { justify-self: start; margin-left: var(--space-3); }
    .ws-failed { display: grid; gap: var(--space-2); }
    .ws-failed > button { justify-self: start; }
    .ws-backdrop { display: none; }
  `,
})
export class WorkspaceNav {
  readonly ctx = inject(WorkspaceContext);
  private readonly api = inject(AccountApi);
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly signingOut = signal(false);
  readonly signOutFailed = signal(false);

  constructor() {
    this.ctx.start();
    // Move focus into the drawer when it opens on narrow screens.
    effect(() => {
      if (this.ctx.menuOpen()) untracked(() => queueMicrotask(() =>
        this.host.nativeElement.querySelector<HTMLElement>('.ws-close')?.focus()));
    });
  }

  t(text: string) { return this.ctx.t(text); }
  icon(name: WorkspaceIcon) { return iconPaths[name]; }
  visible(section: WorkspaceSection) { return visibleItems(section, this.ctx.production); }
  isCurrent(segment: string) { return this.ctx.segment() === segment; }

  switchProject(value: string) {
    if (value) this.ctx.selectProject(Number(value));
    else void this.router.navigate(['/app'], { queryParams: { org: this.ctx.organizationId() } });
  }

  @HostListener('document:keydown.escape')
  closeOnEscape() {
    if (!this.ctx.menuOpen()) return;
    this.ctx.menuOpen.set(false);
    document.querySelector<HTMLElement>('.ws-menu-button')?.focus();
  }

  async signOut() {
    if (this.signingOut()) return;
    this.signingOut.set(true); this.signOutFailed.set(false);
    try {
      const result = await this.api.logout();
      if (result.status === 401 || (result.status >= 200 && result.status < 300)) await this.router.navigateByUrl('/account/login');
      else this.signOutFailed.set(true);
    } catch {
      this.signOutFailed.set(true);
    } finally {
      this.signingOut.set(false);
    }
  }
}
