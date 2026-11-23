import { Component, inject, ViewEncapsulation } from '@angular/core';
import { RouterLink } from '@angular/router';
import { METHOD_REVIEWED } from './method-disclosure';
import { WorkspaceContext } from './workspace-context';

@Component({
  selector: 'app-workspace-context-bar',
  imports: [RouterLink],
  template: `
    <div class="ws-context" [attr.lang]="ctx.language()">
      <div class="ws-context-row">
        <button type="button" class="ws-menu-button secondary-button" aria-controls="workspace-sidebar"
          [attr.aria-expanded]="ctx.menuOpen()" (click)="ctx.menuOpen.set(!ctx.menuOpen())">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
          <span>{{ ctx.t('Menu') }}</span>
        </button>
        @if (ctx.organization(); as organization) {
          <nav class="breadcrumbs" [attr.aria-label]="ctx.t('Breadcrumb')">
            <ol>
              <li><a [routerLink]="projectsLink.commands" [queryParams]="projectsLink.queryParams" lang="">{{ organization.name }}</a></li>
              @if (ctx.project(); as project) {
                <li><a [routerLink]="ctx.projectLink('dashboard')" lang="">{{ project.name }}</a></li>
                @if (ctx.section(); as section) { <li><span aria-current="page">{{ ctx.t(section.label) }}</span></li> }
              } @else if (ctx.organizationTab(); as tab) {
                <li><span aria-current="page">{{ ctx.t(tab.label) }}</span></li>
              }
            </ol>
          </nav>
        }
      </div>
      @if (ctx.projectId() !== null && ctx.sectionItems().length > 1) {
        <nav class="tabs ws-tabs" [attr.aria-label]="ctx.t('Section pages')">
          @for (item of ctx.sectionItems(); track item.segment) {
            <a [routerLink]="ctx.projectLink(item.segment)" [class.is-active]="item === ctx.activeItem()"
              [attr.aria-current]="item === ctx.activeItem() ? (ctx.segment() === item.segment ? 'page' : 'true') : null">{{ ctx.t(item.label) }}</a>
          }
        </nav>
      }
      @if (ctx.projectId() !== null && ctx.activeItem()?.children; as children) {
        <nav class="ws-subtabs" [attr.aria-label]="ctx.t(ctx.activeItem()!.label) + ': ' + ctx.t('Sub-pages')">
          @for (child of children; track child.segment) {
            <a [routerLink]="ctx.projectLink(child.segment)" [attr.aria-current]="ctx.segment() === child.segment ? 'page' : null">{{ ctx.t(child.label) }}</a>
          }
        </nav>
      }
      @if (ctx.projectId() !== null && ctx.method(); as method) {
        <details class="ws-method">
          <summary>{{ ctx.t('How it works') }}</summary>
          <dl>
            <dt>{{ ctx.t('What it measures') }}</dt><dd>{{ method.measures }}</dd>
            <dt>{{ ctx.t('Where the data comes from') }}</dt><dd>{{ method.sources }}</dd>
            <dt>{{ ctx.t('Limits') }}</dt><dd>{{ method.limits }}</dd>
          </dl>
          <p class="field-help">{{ ctx.t('Method text last reviewed') }} <time [attr.datetime]="reviewed">{{ reviewed }}</time></p>
        </details>
      }
    </div>
  `,
  // Shell chrome CSS ships with this lazily loaded component, not the initial global stylesheet. The `ws-` class
  // prefix keeps it scoped, so it stays unencapsulated with the same specificity it had as global CSS.
  encapsulation: ViewEncapsulation.None,
  styles: `
    .ws-context svg { flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
    .ws-context { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); }
    .ws-context-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); min-height: 2.5rem; }
    .ws-menu-button { display: none; align-items: center; gap: var(--space-2); min-height: 2.5rem; padding-inline: var(--space-3); }
    .ws-tabs { flex-wrap: wrap; row-gap: 0; margin-bottom: 0; overflow: visible; }
    .ws-tabs > .is-active { border-bottom-color: var(--color-accent); color: var(--color-accent); }
    /* Sub-tabs: quieter pill row for pages grouped under one section tab. */
    .ws-subtabs { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .ws-subtabs > a {
      display: inline-flex;
      align-items: center;
      min-height: 2.25rem;
      padding: var(--space-1) var(--space-3);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-full);
      color: var(--color-text-muted);
      background: var(--color-surface);
      font-size: var(--text-sm);
      font-weight: var(--weight-medium);
      text-decoration: none;
    }
    .ws-subtabs > a:hover { border-color: var(--color-border-strong); color: var(--color-text); }
    .ws-subtabs > a[aria-current="page"] { border-color: var(--color-accent); color: var(--color-accent); background: var(--color-accent-soft); }
    /* "How it works": a quiet, closed disclosure under the tabs; native details keeps it keyboard and screen-reader friendly. */
    .ws-method {
      border: 1px solid var(--color-border);
      border-radius: var(--radius-md);
      background: var(--color-surface);
      padding: var(--space-2) var(--space-4);
      font-size: var(--text-sm);
    }
    .ws-method > summary { min-height: 2rem; display: flex; align-items: center; cursor: pointer; font-weight: var(--weight-medium); color: var(--color-text-muted); }
    .ws-method[open] > summary { color: var(--color-text); }
    .ws-method dl { display: grid; gap: var(--space-2); margin: var(--space-2) 0; max-width: 70ch; }
    .ws-method dt { font-weight: var(--weight-medium); }
    .ws-method dd { margin: 0; color: var(--color-text-muted); }
    .ws-method p { margin: 0 0 var(--space-2); }
    /* Narrow screens: the Menu button above opens the sidebar (workspace-nav) as an off-canvas drawer.
       The .app-layout prefix outranks the sidebar's base rules regardless of stylesheet order. */
    @media (max-width: 64rem) {
      .ws-menu-button { display: inline-flex; }
      .app-layout .ws-sidebar {
        position: fixed;
        inset: 0 auto 0 0;
        z-index: 30;
        width: min(20rem, 88vw);
        max-height: none;
        padding: var(--space-5);
        background: var(--color-surface);
        box-shadow: var(--shadow-lg);
        transform: translateX(-100%);
        visibility: hidden;
        transition: transform var(--duration) var(--ease), visibility 0s linear var(--duration);}
      .app-layout .ws-sidebar.is-open { transform: none; visibility: visible; transition: transform var(--duration) var(--ease);}
      .app-layout .ws-sidebar-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3);}
      .app-layout .ws-close { display: inline-grid; place-items: center; width: 2.5rem; min-height: 2.5rem; padding: 0;}
      .app-layout .ws-backdrop { display: block; position: fixed; inset: 0; z-index: 25; background: rgb(8 20 25 / 45%);}
    }
  `,
})
export class WorkspaceContextBar {
  readonly ctx = inject(WorkspaceContext);
  readonly reviewed = METHOD_REVIEWED;
  get projectsLink() { return this.ctx.organizationLink('projects'); }
}
