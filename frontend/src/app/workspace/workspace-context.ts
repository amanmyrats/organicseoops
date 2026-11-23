import { computed, inject, Injectable, signal } from '@angular/core';
import { ActivatedRouteSnapshot, NavigationEnd, Router } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { environment } from '../../environments/environment';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { sectionMethod } from './method-disclosure';
import { itemSegments, organizationTabs, projectSections, sectionForSegment, visibleItems, workspaceTurkish } from './workspace-sections';

export type WorkspaceOrganization = { id: number; name: string; role: string; is_suspended: boolean };
export type WorkspaceProject = { id: number; name: string; canonical_origin: string };

/** Shared, read-only navigation context for the workspace sidebar and context bar. Pages keep their own data. */
@Injectable({ providedIn: 'root' })
export class WorkspaceContext {
  private readonly api = inject(AccountApi);
  private readonly router = inject(Router);
  readonly production = environment.production;
  readonly language = signal<'en' | 'tr'>('en');
  readonly segment = signal('');
  readonly tab = signal('');
  readonly routeOrganizationId = signal<number | null>(null);
  readonly projectId = signal<number | null>(null);
  readonly organizations = signal<WorkspaceOrganization[]>([]);
  readonly projects = signal<WorkspaceProject[]>([]);
  readonly loading = signal(true);
  readonly failed = signal(false);
  readonly menuOpen = signal(false);
  private started = false;
  private organizationRequest = 0;
  private projectRequest = 0;
  private projectsFor: number | null = null;

  readonly organizationId = computed(() => this.routeOrganizationId() ?? this.organizations()[0]?.id ?? null);
  readonly organization = computed(() => this.organizations().find((item) => item.id === this.organizationId()) ?? null);
  readonly project = computed(() => this.projects().find((item) => item.id === this.projectId()) ?? null);
  readonly section = computed(() => this.projectId() === null ? null : sectionForSegment(this.segment()));
  /** The short "How it works" copy for the current project section, in the product language. */
  readonly method = computed(() => {
    const entry = sectionMethod[this.section()?.id ?? ''];
    return entry ? entry[this.language()] : null;
  });
  readonly sectionItems = computed(() => {
    const section = this.section();
    return section ? visibleItems(section, this.production) : [];
  });
  /** The section tab that owns the current page, directly or through one of its sub-tabs. */
  readonly activeItem = computed(() => this.sectionItems().find((item) => itemSegments(item).includes(this.segment())) ?? null);
  readonly projectSections = projectSections;
  readonly organizationTabs = computed(() => {
    const organization = this.organization();
    return organization && !organization.is_suspended
      ? organizationTabs.filter((tab) => tab.roles.includes(organization.role))
      : organizationTabs.filter((tab) => tab.id === 'projects' || tab.id === 'settings');
  });
  /** The organization tab for the current URL, when the page is organization-scoped. */
  readonly organizationTab = computed(() => {
    if (this.projectId() !== null) return null;
    return organizationTabs.find((tab) => tab.segment === this.segment()
      && (tab.segment !== '' || (tab.tab ?? '') === this.tab())) ?? organizationTabs[0];
  });

  t(text: string) { return this.language() === 'tr' ? reviewedText(workspaceTurkish, text) : text; }

  start() {
    if (this.started) return;
    this.started = true;
    this.sync();
    this.router.events.subscribe((event) => { if (event instanceof NavigationEnd) this.sync(); });
    void this.loadLanguage();
    void this.loadOrganizations();
  }

  retry() { void this.loadOrganizations(); }

  organizationLink(tabId: string): { commands: unknown[]; queryParams: Record<string, string> | null } {
    const tab = organizationTabs.find((item) => item.id === tabId)!;
    const organizationId = this.organizationId();
    if (tab.segment === '') {
      const queryParams: Record<string, string> = {};
      if (organizationId !== null) queryParams['org'] = String(organizationId);
      if (tab.tab) queryParams['tab'] = tab.tab;
      return { commands: ['/app'], queryParams };
    }
    return { commands: ['/app', tab.segment, organizationId], queryParams: null };
  }

  projectLink(segment: string, projectId = this.projectId()) {
    return ['/app', segment, this.organizationId(), projectId];
  }

  selectOrganization(id: number) {
    this.menuOpen.set(false);
    void this.router.navigate(['/app'], { queryParams: { org: id } });
  }

  selectProject(id: number) {
    this.menuOpen.set(false);
    // Keep the reader in the same area when switching projects; deep links with extra ids fall back to the section start.
    const section = this.section();
    const items = section ? visibleItems(section, this.production) : [];
    const segment = items.some((item) => itemSegments(item).includes(this.segment())) ? this.segment() : items[0]?.segment ?? 'dashboard';
    void this.router.navigate(this.projectLink(segment, id));
  }

  private sync() {
    let route: ActivatedRouteSnapshot | null = this.router.routerState.snapshot.root;
    const params: Record<string, string> = {};
    while (route) { Object.assign(params, route.params); route = route.firstChild; }
    const url = this.router.parseUrl(this.router.url);
    const segments = url.root.children['primary']?.segments.map((item) => item.path) ?? [];
    this.segment.set(segments[0] === 'app' ? segments[1] ?? '' : '');
    this.tab.set(url.queryParams['tab'] ?? '');
    const organizationId = positiveId(params['organizationId'] ?? url.queryParams['org']);
    this.routeOrganizationId.set(organizationId);
    this.projectId.set(positiveId(params['projectId']));
    this.menuOpen.set(false);
    // Reload projects when the organization changes, on the projects home, or for a project not yet listed.
    const effective = this.organizationId();
    if (effective !== null && !this.loading()
        && (effective !== this.projectsFor || this.segment() === ''
          || (this.projectId() !== null && !this.projects().some((item) => item.id === this.projectId())))) {
      void this.loadProjects(effective);
    }
  }

  private async loadLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (result.status === 200 && isProductLanguageResult(result.body)) this.language.set(draftProductLanguage(result.body['language']));
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  private async loadOrganizations() {
    const request = ++this.organizationRequest;
    this.loading.set(true); this.failed.set(false);
    try {
      const result = await this.api.organizations();
      if (request !== this.organizationRequest) return;
      const rows = result.body['organizations'];
      if (result.status !== 200 || !Array.isArray(rows)) throw new Error();
      this.organizations.set(rows.flatMap((row: Record<string, unknown>) =>
        typeof row?.['id'] === 'number' && typeof row['name'] === 'string' && typeof row['role'] === 'string'
          ? [{ id: row['id'], name: row['name'], role: row['role'], is_suspended: row['is_suspended'] === true }] : []));
      this.loading.set(false);
      const organizationId = this.organizationId();
      if (organizationId !== null) await this.loadProjects(organizationId);
    } catch {
      if (request === this.organizationRequest) { this.failed.set(true); this.loading.set(false); }
    }
  }

  private async loadProjects(organizationId: number) {
    const request = ++this.projectRequest;
    this.projectsFor = organizationId;
    if (this.organizations().find((item) => item.id === organizationId)?.is_suspended) return this.projects.set([]);
    try {
      const result = await this.api.projects(organizationId);
      if (request !== this.projectRequest) return;
      const rows = result.body['projects'];
      this.projects.set(result.status === 200 && Array.isArray(rows) ? rows.flatMap((row: Record<string, unknown>) =>
        typeof row?.['id'] === 'number' && typeof row['name'] === 'string'
          ? [{ id: row['id'], name: row['name'], canonical_origin: typeof row['canonical_origin'] === 'string' ? row['canonical_origin'] : '' }]
          : []) : []);
    } catch {
      if (request === this.projectRequest) this.projects.set([]);
    }
  }
}

function positiveId(value: unknown): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
