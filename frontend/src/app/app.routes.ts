import { Routes } from '@angular/router';

export const routes: Routes = [
  { path: 'account', loadChildren: () => import('./account/account.routes').then((m) => m.accountRoutes) },
  { path: 'app', loadChildren: () => import('./workspace/workspace.routes').then((m) => m.workspaceRoutes) },
  // C10.4d1: an owner-issued bearer link; client-rendered only, never prerendered, and noindex through the app shell.
  { path: 'reports/live/:token', title: 'Shared report — OrganicSEOOps', loadComponent: () => import('./public/live-report').then((m) => m.LiveReportPage) },
  // A link cut off before its token reaches the same page, which shows the one "unavailable" answer.
  { path: 'reports/live', title: 'Shared report — OrganicSEOOps', loadComponent: () => import('./public/live-report').then((m) => m.LiveReportPage) },
  { path: '', loadChildren: () => import('./public/public.routes').then((m) => m.publicRoutes) },
];
