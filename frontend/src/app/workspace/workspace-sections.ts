// Navigation model for the private workspace shell. Paths reuse the existing
// `/app/<segment>/:organizationId/:projectId` routes; the shell only groups them.

export type WorkspaceItem = { segment: string; label: string; devOnly?: boolean;
  /** Closely related pages shown as sub-tabs under this tab; the first child is the tab's own page. */
  children?: WorkspaceItem[] };
export type WorkspaceSection = {
  id: string; label: string; icon: WorkspaceIcon; items: WorkspaceItem[];
  /** Deep-link segments (with extra ids) that belong to this section but are not tabs. */
  related?: string[];
};
export type WorkspaceIcon = 'home' | 'check' | 'search' | 'trend' | 'pen' | 'send' | 'pin' | 'link' | 'spark' | 'shield'
  | 'target' | 'branch' | 'folder' | 'users' | 'gear' | 'card' | 'key' | 'download' | 'archive';

export const projectSections: readonly WorkspaceSection[] = [
  { id: 'overview', label: 'Overview', icon: 'home', related: ['jobs', 'setup-wizard', 'brand-profile'], items: [
    { segment: 'dashboard', label: 'Dashboard' },
    { segment: 'change-calendar', label: 'Change calendar' },
    { segment: 'onboarding', label: 'Setup and sources' },
    { segment: 'first-audit', label: 'First audit' },
    { segment: 'read-api', label: 'API and MCP access' },
    { segment: 'jobs', label: 'Job progress', devOnly: true },
  ] },
  { id: 'actions', label: 'Actions', icon: 'check', related: ['outcomes'], items: [
    { segment: 'actions', label: 'Actions' },
    { segment: 'findings', label: 'Findings' },
    { segment: 'intent', label: 'Intent mapping' },
    { segment: 'send-to', label: 'Send to task tools' },
    { segment: 'reports', label: 'Reports and shares' },
    { segment: 'report-builder', label: 'Report builder' },
  ] },
  { id: 'search', label: 'Search engines', icon: 'search', items: [
    { segment: 'search-console', label: 'Google Search Console', children: [
      { segment: 'search-console', label: 'Performance and sync' },
      { segment: 'query-pages', label: 'Query and page pairs' },
    ] },
    { segment: 'analytics', label: 'Google Analytics' },
    { segment: 'bing', label: 'Bing' },
    { segment: 'yandex', label: 'Yandex' },
  ] },
  { id: 'research', label: 'Market research', icon: 'trend', items: [
    { segment: 'keywords', label: 'Keywords' },
    { segment: 'keyword-clusters', label: 'Keyword clusters' },
    { segment: 'serp', label: 'Search results' },
    { segment: 'rank-tracking', label: 'Rank tracking' },
    { segment: 'gaps', label: 'Competitor gaps' },
    { segment: 'backlinks', label: 'Backlinks' },
    { segment: 'traffic-estimates', label: 'Traffic estimates' },
    { segment: 'domain-snapshot', label: 'Domain snapshot' },
    { segment: 'youtube', label: 'YouTube' },
  ] },
  { id: 'content', label: 'Content', icon: 'pen', items: [
    { segment: 'topics', label: 'Topics' },
    { segment: 'research', label: 'Research' },
    { segment: 'briefs', label: 'Briefs' },
    { segment: 'content', label: 'Content studio' },
    { segment: 'content-lifecycle', label: 'Quality review' },
    { segment: 'ai-text', label: 'AI jobs' },
  ] },
  { id: 'publishing', label: 'Publishing', icon: 'send', items: [
    { segment: 'wordpress', label: 'WordPress' },
    { segment: 'site-api', label: 'Website API' },
    { segment: 'social', label: 'Social' },
  ] },
  { id: 'local', label: 'Local presence', icon: 'pin', items: [
    { segment: 'local', label: 'Business facts' },
    { segment: 'local-feedback', label: 'Feedback' },
    { segment: 'local-visibility', label: 'Local results' },
    { segment: 'local-grid', label: 'Map grid' },
    { segment: 'business-profile', label: 'Google profile' },
  ] },
  { id: 'authority', label: 'Authority and links', icon: 'link', items: [
    { segment: 'authority-prospects', label: 'Prospects' },
    { segment: 'authority-links', label: 'Link reports' },
    { segment: 'authority-link-sources', label: 'Link verification' },
  ] },
  { id: 'visibility', label: 'AI visibility', icon: 'spark', items: [
    { segment: 'visibility', label: 'Methodology' },
    { segment: 'visibility-samples', label: 'Samples', children: [
      { segment: 'visibility-samples', label: 'Answer samples' },
      { segment: 'visibility-schedules', label: 'Schedules' },
      { segment: 'visibility-history', label: 'History' },
    ] },
    { segment: 'visibility-manual', label: 'Human reports' },
    { segment: 'visibility-discoverability', label: 'Discoverability' },
  ] },
  { id: 'technical', label: 'Technical checks', icon: 'shield', items: [
    { segment: 'site-health', label: 'Site health' },
    { segment: 'crawl-statistics', label: 'Crawl statistics' },
    { segment: 'indexation', label: 'Crawl and indexation' },
    { segment: 'page-speed', label: 'Page speed' },
    { segment: 'passive-headers', label: 'Headers' },
    { segment: 'passive-tls', label: 'TLS' },
    { segment: 'passive-resources', label: 'Resources' },
    { segment: 'passive-redirects', label: 'Redirects', children: [
      { segment: 'passive-redirects', label: 'First response' },
      { segment: 'passive-http-redirects', label: 'HTTP to HTTPS' },
      { segment: 'passive-redirect-chain', label: 'Redirect chain' },
    ] },
    { segment: 'bot-logs', label: 'Bot logs' },
  ] },
  { id: 'competitors', label: 'Competitors', icon: 'target', related: ['competitor-suggestions'], items: [
    { segment: 'competitor-roots', label: 'Home pages' },
    { segment: 'competitor-pages', label: 'Pages', children: [
      { segment: 'competitor-pages', label: 'Metadata' },
      { segment: 'competitor-page-headings', label: 'Headings' },
      { segment: 'competitor-heading-topics', label: 'Topic ideas' },
      { segment: 'competitor-page-dates', label: 'Dates' },
      { segment: 'competitor-page-formats', label: 'Content formats' },
      { segment: 'competitor-page-destinations', label: 'Internal links' },
    ] },
    { segment: 'competitor-schema-roots', label: 'Schema' },
    { segment: 'competitor-links-roots', label: 'Link categories' },
    { segment: 'competitor-lighthouse', label: 'Lighthouse' },
  ] },
  { id: 'repository', label: 'Repository', icon: 'branch', related: ['repository-patches'], items: [
    { segment: 'repositories', label: 'Connections' },
    { segment: 'repository-analysis', label: 'Analysis' },
  ] },
];

export type OrganizationTab = { id: string; label: string; icon: WorkspaceIcon; segment: string; tab?: string;
  roles: readonly string[] };

// Organization-level destinations; roles mirror what the overview already offered each role.
export const organizationTabs: readonly OrganizationTab[] = [
  { id: 'projects', label: 'Projects', icon: 'folder', segment: '', roles: ['owner', 'admin', 'member', 'viewer'] },
  { id: 'lists', label: 'Lists and portfolios', icon: 'archive', segment: 'lists', roles: ['owner', 'admin', 'member', 'viewer'] },
  { id: 'team', label: 'Team', icon: 'users', segment: '', tab: 'team', roles: ['owner', 'admin'] },
  { id: 'settings', label: 'Settings', icon: 'gear', segment: '', tab: 'settings', roles: ['owner', 'admin', 'member', 'viewer'] },
  { id: 'billing', label: 'Billing', icon: 'card', segment: 'billing', roles: ['owner'] },
  { id: 'provider-accounts', label: 'AI credentials', icon: 'key', segment: 'provider-accounts', roles: ['owner', 'admin'] },
  { id: 'export', label: 'Data export', icon: 'download', segment: 'export', roles: ['owner'] },
  { id: 'closure-status', label: 'Retention and closure', icon: 'archive', segment: 'closure-status', roles: ['owner'] },
];

/** Every routable segment of a tab: its own page plus any sub-tab pages. */
export function itemSegments(item: WorkspaceItem): string[] {
  return item.children?.map((child) => child.segment) ?? [item.segment];
}

export function sectionForSegment(segment: string): WorkspaceSection | null {
  return projectSections.find((section) => section.items.some((item) => itemSegments(item).includes(segment))
    || section.related?.includes(segment)) ?? null;
}

export function visibleItems(section: WorkspaceSection, production: boolean): WorkspaceItem[] {
  return section.items.filter((item) => !(production && item.devOnly));
}

// Simple 24px stroke icons (decorative; every link also has a visible text label).
export const iconPaths: Readonly<Record<WorkspaceIcon, string>> = {
  home: 'M3 10.5 12 3l9 7.5M5.5 9v11h13V9',
  check: 'M4 5h16v14H4zM8 12l3 3 5-6',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM16.5 16.5 21 21',
  trend: 'M3 17l5.5-5.5 4 4L21 7M15 7h6v6',
  pen: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  send: 'M21 3 3 10.5l7 3 3 7.5zM10 13.5 21 3',
  pin: 'M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21zM12 7.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4z',
  link: 'M10 14a4.5 4.5 0 0 0 6.4 0l3.1-3.1a4.5 4.5 0 0 0-6.4-6.4L11.6 6M14 10a4.5 4.5 0 0 0-6.4 0l-3.1 3.1a4.5 4.5 0 0 0 6.4 6.4l1.5-1.5',
  spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.5 2.5M15.2 15.2l2.5 2.5M6.3 17.7l2.5-2.5M15.2 8.8l2.5-2.5',
  shield: 'M12 3 5 6v5.5c0 4.4 3 8 7 9.5 4-1.5 7-5.1 7-9.5V6zM9 12l2 2 4-4',
  target: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8z',
  branch: 'M7 4v12M7 16a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM17 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM17 8c0 5-10 3-10 8',
  folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z',
  users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.6-3.4 3.2-5.5 6.5-5.5s5.9 2.1 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14.8c1.9.7 3.2 2.5 3.5 5.2',
  gear: 'M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM19 12l2-1.5-2-3.5-2.4.8a7 7 0 0 0-1.6-.9L14.5 4h-5L9 6.9a7 7 0 0 0-1.6.9L5 7 3 10.5 5 12l-2 1.5L5 17l2.4-.8c.5.4 1 .7 1.6.9l.5 2.9h5l.5-2.9c.6-.2 1.1-.5 1.6-.9L19 17l2-3.5z',
  card: 'M3 6h18v12H3zM3 10h18M7 15h3',
  key: 'M14.5 3a6.5 6.5 0 1 1-4.2 11.5L4 20.8 3.2 20l-.2-3 1.5-1.5H7v-2.5h2.5l.8-.8A6.5 6.5 0 0 1 14.5 3zM16 7.5h.01',
  download: 'M12 4v11M7.5 10.5 12 15l4.5-4.5M4 19.5h16',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
};

export const workspaceTurkish: Readonly<Record<string, string>> = {
  'Overview': 'Genel bakış', 'Dashboard': 'Pano', 'Change calendar': 'Değişiklik takvimi', 'Setup and sources': 'Kurulum ve kaynaklar', 'First audit': 'İlk denetim', 'API and MCP access': 'API ve MCP erişimi',
  'Job progress': 'İş ilerlemesi', 'Actions': 'Eylemler', 'Intent mapping': 'Niyet eşlemesi', 'Send to task tools': 'Görev araçlarına gönder','Reports and shares': 'Raporlar ve paylaşımlar', 'Report builder': 'Rapor oluşturucu',
  'Search engines': 'Arama motorları', 'Market research': 'Pazar araştırması', 'Search results': 'Arama sonuçları', 'Rank tracking': 'Sıralama takibi',
  'Competitor gaps': 'Rakip boşlukları', 'Keywords': 'Anahtar kelimeler', 'Keyword clusters': 'Anahtar kelime kümeleri', 'Google Search Console': 'Google Search Console', 'Google Analytics': 'Google Analytics',
  'Performance and sync': 'Performans ve eşitleme', 'Query and page pairs': 'Sorgu ve sayfa eşleri', 'Findings': 'Bulgular',
  'Crawl and indexation': 'Tarama ve dizine ekleme', 'Crawl statistics': 'Tarama istatistikleri', 'Site health': 'Site sağlığı', 'Page speed': 'Sayfa hızı', 'First response': 'İlk yanıt',
  'HTTP to HTTPS': 'HTTP’den HTTPS’e', 'Answer samples': 'Yanıt örnekleri', 'Pages': 'Sayfalar', 'Metadata': 'Meta veriler',
  'Sub-pages': 'Alt sayfalar', 'Backlinks': 'Geri bağlantılar', 'Traffic estimates': 'Trafik tahminleri', 'Domain snapshot': 'Alan adı özeti',
  'Bing': 'Bing', 'Yandex': 'Yandex', 'YouTube': 'YouTube', 'Content': 'İçerik', 'Topics': 'Konular', 'Research': 'Araştırma',
  'Briefs': 'Özetler', 'Content studio': 'İçerik stüdyosu', 'Quality review': 'Kalite incelemesi', 'AI jobs': 'Yapay zekâ işleri',
  'Publishing': 'Yayımlama', 'WordPress': 'WordPress', 'Website API': 'Web sitesi API', 'Social': 'Sosyal', 'Local presence': 'Yerel varlık',
  'Lists and portfolios': 'Listeler ve portföyler', 'Map grid': 'Harita ızgarası', 'Business facts': 'İşletme bilgileri', 'Feedback': 'Geri bildirim', 'Local results': 'Yerel sonuçlar',
  'Google profile': 'Google profili', 'Authority and links': 'Otorite ve bağlantılar', 'Prospects': 'Adaylar',
  'Link reports': 'Bağlantı raporları', 'Link verification': 'Bağlantı doğrulama', 'AI visibility': 'Yapay zekâ görünürlüğü',
  'Methodology': 'Yöntem', 'Samples': 'Örnekler', 'Schedules': 'Zamanlamalar', 'History': 'Geçmiş',
  'Human reports': 'İnsan raporları', 'Discoverability': 'Keşfedilebilirlik', 'Technical checks': 'Teknik kontroller',
  'Headers': 'Başlıklar', 'TLS': 'TLS', 'Resources': 'Kaynaklar', 'Redirects': 'Yönlendirmeler',
  'HTTP redirects': 'HTTP yönlendirmeleri', 'Redirect chain': 'Yönlendirme zinciri', 'Bot logs': 'Bot günlükleri',
  'Competitors': 'Rakipler', 'Home pages': 'Ana sayfalar', 'Page metadata': 'Sayfa meta verileri', 'Topic ideas': 'Konu fikirleri',
  'Dates': 'Tarihler', 'Content formats': 'İçerik biçimleri', 'Internal links': 'İç bağlantılar', 'Schema': 'Şema',
  'Link categories': 'Bağlantı kategorileri', 'Lighthouse': 'Lighthouse', 'Repository': 'Depo', 'Connections': 'Bağlantılar',
  'Analysis': 'Analiz', 'Projects': 'Projeler', 'Team': 'Ekip', 'Settings': 'Ayarlar', 'Billing': 'Faturalandırma',
  'AI credentials': 'Yapay zekâ kimlik bilgileri', 'Data export': 'Veri dışa aktarımı', 'Retention and closure': 'Saklama ve kapatma',
  'Organization': 'Kuruluş', 'Project': 'Proje', 'Workspace': 'Çalışma alanı', 'Workspace navigation': 'Çalışma alanı gezinmesi',
  'Organization pages': 'Kuruluş sayfaları', 'Project pages': 'Proje sayfaları', 'Section pages': 'Bölüm sayfaları',
  'Breadcrumb': 'İçerik yolu', 'Menu': 'Menü', 'Close menu': 'Menüyü kapat', 'Open workspace menu': 'Çalışma alanı menüsünü aç',
  'Select a project': 'Bir proje seçin', 'No projects yet': 'Henüz proje yok', 'Loading workspace…': 'Çalışma alanı yükleniyor…',
  'Workspace context is unavailable.': 'Çalışma alanı bağlamı kullanılamıyor.', 'Retry': 'Yeniden dene',
  'Security and sessions': 'Güvenlik ve oturumlar', 'Sign out': 'Oturumu kapat', 'Signing out…': 'Oturum kapatılıyor…',
  'Sign out failed. Try again.': 'Oturum kapatılamadı. Yeniden deneyin.', 'All projects': 'Tüm projeler',
  'How it works': 'Nasıl çalışır', 'What it measures': 'Neyi ölçer', 'Where the data comes from': 'Veri nereden gelir', 'Limits': 'Sınırlar',
  'Method text last reviewed': 'Yöntem metni son gözden geçirme',
  'Account': 'Hesap', 'Switch project': 'Proje değiştir', 'Switch organization': 'Kuruluş değiştir',
};
