// C17.2d: parsing and Turkish text for organization keyword lists and portfolios. The server computes every
// row, count and total from the projects the viewer can access; this module only checks and reads that data.

export interface KeywordList { id: number; name: string; keywords: string[]; updatedAt: string }
export interface KeywordLists { lists: KeywordList[]; maxLists: number; maxKeywords: number }
export interface Portfolio { id: number; name: string; projectIds: number[] }
export interface Portfolios { portfolios: Portfolio[]; maxPortfolios: number; maxProjects: number }
export interface PortfolioRow {
  projectId: number; name: string; origin: string; trackedKeywords: number;
  score: number | null; band: string | null; scoredAt: string | null;
}
export interface PortfolioSummary {
  id: number; name: string; method: string; rows: PortfolioRow[];
  totals: { projects: number; trackedKeywords: number; scoredProjects: number; averageScore: number | null };
}
export type ApplyStatus = 'added' | 'duplicate' | 'invalid' | 'cap_reached';
export const APPLY_STATUSES: readonly ApplyStatus[] = ['added', 'duplicate', 'invalid', 'cap_reached'];
export interface ApplyResult {
  counts: Record<ApplyStatus, number>;
  results: { index: number; keyword: string; status: ApplyStatus }[];
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const orNull = (value: unknown) => (typeof value === 'string' ? value : null);

function readList(value: unknown): KeywordList | null {
  if (!isRecord(value) || !isId(value['list_id']) || typeof value['name'] !== 'string'
    || !Array.isArray(value['keywords']) || !value['keywords'].every((item) => typeof item === 'string')) return null;
  return { id: value['list_id'], name: value['name'], keywords: value['keywords'] as string[], updatedAt: orNull(value['updated_at']) ?? '' };
}

export function readKeywordList(body: Record<string, unknown>): KeywordList | null {
  return readList(body['list']);
}

export function readKeywordLists(body: Record<string, unknown>): KeywordLists | null {
  const values = body['lists'];
  if (!Array.isArray(values)) return null;
  const lists = values.map(readList);
  if (!lists.every((item): item is KeywordList => item !== null)) return null;
  return { lists, maxLists: isId(body['max_lists']) ? body['max_lists'] : 20, maxKeywords: isId(body['max_keywords']) ? body['max_keywords'] : 200 };
}

function readPortfolio(value: unknown): Portfolio | null {
  if (!isRecord(value) || !isId(value['portfolio_id']) || typeof value['name'] !== 'string'
    || !Array.isArray(value['project_ids']) || !value['project_ids'].every(isId)) return null;
  return { id: value['portfolio_id'], name: value['name'], projectIds: value['project_ids'] as number[] };
}

export function readPortfolioItem(body: Record<string, unknown>): Portfolio | null {
  return readPortfolio(body['portfolio']);
}

export function readPortfolios(body: Record<string, unknown>): Portfolios | null {
  const values = body['portfolios'];
  if (!Array.isArray(values)) return null;
  const portfolios = values.map(readPortfolio);
  if (!portfolios.every((item): item is Portfolio => item !== null)) return null;
  return { portfolios, maxPortfolios: isId(body['max_portfolios']) ? body['max_portfolios'] : 20,
    maxProjects: isId(body['max_projects']) ? body['max_projects'] : 50 };
}

export function readPortfolioSummary(body: Record<string, unknown>): PortfolioSummary | null {
  const rows = body['rows'], totals = body['totals'];
  if (!isId(body['portfolio_id']) || typeof body['name'] !== 'string' || typeof body['method'] !== 'string'
    || !Array.isArray(rows) || !isRecord(totals)) return null;
  const readRows: PortfolioRow[] = [];
  for (const row of rows) {
    if (!isRecord(row) || !isId(row['project_id']) || typeof row['name'] !== 'string' || !isCount(row['tracked_keywords'])) return null;
    const score = row['site_health_score'];
    if (score !== null && typeof score !== 'number') return null;
    readRows.push({ projectId: row['project_id'], name: row['name'], origin: orNull(row['canonical_origin']) ?? '',
      trackedKeywords: row['tracked_keywords'], score, band: orNull(row['site_health_band']), scoredAt: orNull(row['site_health_at']) });
  }
  const average = totals['average_site_health_score'];
  if (!isCount(totals['projects']) || !isCount(totals['tracked_keywords']) || !isCount(totals['scored_projects'])
    || (average !== null && typeof average !== 'number')) return null;
  return { id: body['portfolio_id'], name: body['name'], method: body['method'], rows: readRows,
    totals: { projects: totals['projects'], trackedKeywords: totals['tracked_keywords'], scoredProjects: totals['scored_projects'], averageScore: average } };
}

export function readApplyResult(body: Record<string, unknown>): ApplyResult | null {
  const counts = body['counts'], results = body['results'];
  if (!isRecord(counts) || !Array.isArray(results)) return null;
  const readCounts = {} as Record<ApplyStatus, number>;
  for (const status of APPLY_STATUSES) {
    if (!isCount(counts[status])) return null;
    readCounts[status] = counts[status];
  }
  const readResults: ApplyResult['results'] = [];
  for (const item of results) {
    if (!isRecord(item) || !isCount(item['index']) || typeof item['keyword'] !== 'string'
      || !APPLY_STATUSES.includes(item['status'] as ApplyStatus)) return null;
    readResults.push({ index: item['index'], keyword: item['keyword'], status: item['status'] as ApplyStatus });
  }
  return { counts: readCounts, results: readResults };
}

/** One keyword per line; blank lines are dropped. The server normalizes, de-duplicates and enforces the limits. */
export function parseKeywordText(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
}

/** Site health score with one decimal, or an empty marker when no score exists. */
export function scoreText(score: number | null): string {
  return score === null ? '—' : String(Math.round(score * 10) / 10);
}

export const sharedListsTurkish: Record<string, string> = {
  'Keyword lists and portfolios': 'Anahtar kelime listeleri ve portföyler',
  'Reusable keyword lists and named groups of projects for the whole organization.': 'Tüm kuruluş için yeniden kullanılabilir anahtar kelime listeleri ve adlandırılmış proje grupları.',
  'Keyword lists and portfolios could not be loaded. Your access has not been changed.': 'Anahtar kelime listeleri ve portföyler yüklenemedi. Erişiminiz değişmedi.',
  'Retry': 'Yeniden deneyin',
  'Back to projects': 'Projelere dönün',
  'Loading keyword lists and portfolios.': 'Anahtar kelime listeleri ve portföyler yükleniyor.',
  'Your role can read these but not change them.': 'Rolünüz bunları okuyabilir ama değiştiremez.',
  'Keyword lists': 'Anahtar kelime listeleri',
  'A list holds plain keyword text only: no project, URL, rank or provider data. Every member of the organization can see it.': 'Bir liste yalnızca düz anahtar kelime metni içerir: proje, URL, sıralama veya sağlayıcı verisi yoktur. Kuruluşun her üyesi görebilir.',
  'No keyword lists yet.': 'Henüz anahtar kelime listesi yok.',
  'New keyword list': 'Yeni anahtar kelime listesi',
  'Edit keyword list': 'Anahtar kelime listesini düzenleyin',
  'List name': 'Liste adı',
  'Keywords': 'Anahtar kelimeler',
  'One plain keyword per line, up to 200. Duplicates are merged and search operators are not allowed.': 'Satır başına bir düz anahtar kelime, en fazla 200. Yinelenenler birleştirilir; arama operatörlerine izin verilmez.',
  'Create list': 'Liste oluşturun',
  'Save list': 'Listeyi kaydedin',
  'Cancel': 'Vazgeçin',
  'Edit': 'Düzenleyin',
  'Delete': 'Silin',
  'Delete this list? Projects keep any keywords already tracked from it.': 'Bu liste silinsin mi? Projeler, listeden zaten takip ettiği anahtar kelimeleri korur.',
  'Delete list': 'Listeyi silin',
  'Delete portfolio': 'Portföyü silin',
  'Delete this portfolio? Its projects are not changed.': 'Bu portföy silinsin mi? Projelerinde değişiklik olmaz.',
  'keywords': 'anahtar kelime',
  'projects': 'proje',
  'Track this list in a project': 'Bu listeyi bir projede takip edin',
  'Only managers of the project can do this. Keywords already tracked are skipped, and the project’s keyword limit still applies.': 'Bunu yalnızca projenin yöneticileri yapabilir. Zaten takip edilen anahtar kelimeler atlanır; projenin anahtar kelime sınırı geçerlidir.',
  'Project': 'Proje',
  'Choose a project': 'Bir proje seçin',
  'Location': 'Konum',
  'Choose a location': 'Bir konum seçin',
  'Language': 'Dil',
  'Choose a language': 'Bir dil seçin',
  'Device': 'Cihaz',
  'desktop': 'masaüstü',
  'mobile': 'mobil',
  'Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR.': 'İncelenmiş pazarlar kullanılamıyor; sağlayıcının sayısal konum kodunu ve en veya pt-BR gibi bir dil kodunu girin.',
  'Track these keywords': 'Bu anahtar kelimeleri takip edin',
  'Choose a project, a location, a language and a device.': 'Bir proje, konum, dil ve cihaz seçin.',
  'The list was not applied. Check the market and that the list is not empty.': 'Liste uygulanmadı. Pazarı ve listenin boş olmadığını kontrol edin.',
  'Only managers of this project can track keywords.': 'Anahtar kelimeleri yalnızca bu projenin yöneticileri takip edebilir.',
  'The project or list was not found. The page was refreshed.': 'Proje veya liste bulunamadı. Sayfa yenilendi.',
  'The list could not be applied. Try again.': 'Liste uygulanamadı. Tekrar deneyin.',
  'Applied the list.': 'Liste uygulandı.',
  'added': 'eklendi',
  'already tracked': 'zaten takipte',
  'invalid': 'geçersiz',
  'over the limit': 'sınırın üzerinde',
  'Keywords that were not added:': 'Eklenmeyen anahtar kelimeler:',
  'Keyword list saved.': 'Anahtar kelime listesi kaydedildi.',
  'Keyword list deleted.': 'Anahtar kelime listesi silindi.',
  'A list with this name already exists.': 'Bu adda bir liste zaten var.',
  'Enter a list name of up to 60 characters and up to 200 plain keywords of up to 200 characters each; you can keep at most 20 lists.': 'En fazla 60 karakterlik bir liste adı ve her biri en fazla 200 karakterlik en çok 200 düz anahtar kelime girin; en fazla 20 liste tutabilirsiniz.',
  'Your role cannot change keyword lists.': 'Rolünüz anahtar kelime listelerini değiştiremez.',
  'The list was not found. The page was refreshed.': 'Liste bulunamadı. Sayfa yenilendi.',
  'The list could not be saved. Try again.': 'Liste kaydedilemedi. Tekrar deneyin.',
  'Portfolios': 'Portföyler',
  'A portfolio groups projects. You see only the projects you can access, and the totals count only those.': 'Bir portföy projeleri gruplar. Yalnızca erişebildiğiniz projeleri görürsünüz ve toplamlar yalnızca bunları sayar.',
  'No portfolios yet.': 'Henüz portföy yok.',
  'New portfolio': 'Yeni portföy',
  'Edit portfolio': 'Portföyü düzenleyin',
  'Portfolio name': 'Portföy adı',
  'Projects in this portfolio': 'Bu portföydeki projeler',
  'You can see no projects in this organization.': 'Bu kuruluşta görebildiğiniz proje yok.',
  'Create portfolio': 'Portföy oluşturun',
  'Save portfolio': 'Portföyü kaydedin',
  'Show summary': 'Özeti gösterin',
  'Hide summary': 'Özeti gizleyin',
  'Portfolio summary': 'Portföy özeti',
  'Loading the summary.': 'Özet yükleniyor.',
  'The summary could not be loaded. Try again.': 'Özet yüklenemedi. Tekrar deneyin.',
  'Total projects': 'Toplam proje',
  'Tracked keywords': 'Takip edilen anahtar kelimeler',
  'Average site health': 'Ortalama site sağlığı',
  'Scored projects': 'Puanlanan projeler',
  'Site health': 'Site sağlığı',
  'Not scored': 'Puanlanmadı',
  'This portfolio has no projects you can access.': 'Bu portföyde erişebildiğiniz proje yok.',
  'How this is calculated': 'Bu nasıl hesaplanır',
  'Open dashboard': 'Panoyu açın',
  'Portfolio saved.': 'Portföy kaydedildi.',
  'Portfolio deleted.': 'Portföy silindi.',
  'A portfolio with this name already exists.': 'Bu adda bir portföy zaten var.',
  'Enter a portfolio name of up to 60 characters and up to 50 projects; you can keep at most 20 portfolios.': 'En fazla 60 karakterlik bir portföy adı ve en çok 50 proje girin; en fazla 20 portföy tutabilirsiniz.',
  'Your role cannot change portfolios.': 'Rolünüz portföyleri değiştiremez.',
  'The portfolio or a project was not found. The page was refreshed.': 'Portföy veya bir proje bulunamadı. Sayfa yenilendi.',
  'The portfolio could not be saved. Try again.': 'Portföy kaydedilemedi. Tekrar deneyin.',
};
