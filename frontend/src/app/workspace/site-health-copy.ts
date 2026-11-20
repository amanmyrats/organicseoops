// CI-01 site health copy (C01.4b): plain-language EN/TR text keyed by the backend's catalogued issue types,
// areas and bands for method `site-health-v1`. The API sends only identifiers and numbers; wording lives here.

export type IssueCopy = { title: string; why: string; fix: string };
type Bilingual<T> = Readonly<Record<string, { en: T; tr: T }>>;

/** One entry per `CRAWL_ISSUES` type in `backend/jobs/site_health.py`. The spec compares the keys with a hand copy
 * of that list, so a new backend type needs copy here and in the spec list (it cannot detect backend drift itself). */
export const ISSUE_COPY: Bilingual<IssueCopy> = {
  observed_http_error_candidate: {
    en: { title: 'Pages return an HTTP error',
      why: 'Search engines drop pages that answer with a 4xx or 5xx status, and visitors reach a dead end.',
      fix: 'Restore the page, or redirect it (301) to the closest working page and update links that point to it.' },
    tr: { title: 'Sayfalar HTTP hatası döndürüyor',
      why: 'Arama motorları 4xx veya 5xx durumuyla yanıt veren sayfaları dizinden çıkarır; ziyaretçiler de çıkmaza girer.',
      fix: 'Sayfayı geri getirin ya da en yakın çalışan sayfaya kalıcı (301) yönlendirin ve ona işaret eden bağlantıları güncelleyin.' } },
  observed_redirect_chain_candidate: {
    en: { title: 'Pages are reached through a redirect chain',
      why: 'Each extra redirect hop slows visitors and crawlers and can lose signals passed between URLs.',
      fix: 'Point links and the first redirect straight at the final URL, so there is at most one hop.' },
    tr: { title: 'Sayfalara yönlendirme zinciriyle ulaşılıyor',
      why: 'Her ek yönlendirme adımı ziyaretçileri ve tarayıcıları yavaşlatır, URL’ler arasında aktarılan sinyallerin kaybolmasına yol açabilir.',
      fix: 'Bağlantıları ve ilk yönlendirmeyi doğrudan son URL’ye yöneltin; en fazla bir adım kalsın.' } },
  canonical_canonical_target_non_200: {
    en: { title: 'Canonical points to a page that does not load',
      why: 'A canonical URL that returns an error or no page tells search engines to prefer a URL they cannot index.',
      fix: 'Set the canonical to the working URL of this content, usually the page itself.' },
    tr: { title: 'Kanonik etiket yüklenmeyen bir sayfayı gösteriyor',
      why: 'Hata döndüren veya sayfası olmayan bir kanonik URL, arama motorlarına dizine ekleyemeyecekleri bir URL’yi tercih etmelerini söyler.',
      fix: 'Kanonik etiketi bu içeriğin çalışan URL’sine ayarlayın; genellikle sayfanın kendisidir.' } },
  canonical_canonical_target_noindex: {
    en: { title: 'Canonical points to a noindex page',
      why: 'The page asks search engines to prefer a URL that itself asks not to be indexed, so neither may appear.',
      fix: 'Point the canonical to an indexable URL, or remove the noindex from the target if it should rank.' },
    tr: { title: 'Kanonik etiket noindex bir sayfayı gösteriyor',
      why: 'Sayfa, kendisi dizine eklenmemesini isteyen bir URL’nin tercih edilmesini istiyor; bu yüzden ikisi de görünmeyebilir.',
      fix: 'Kanonik etiketi dizine eklenebilir bir URL’ye yöneltin ya da sıralanması gerekiyorsa hedefteki noindex’i kaldırın.' } },
  canonical_canonical_target_redirects: {
    en: { title: 'Canonical points to a redirect',
      why: 'Search engines must follow the redirect to find the preferred URL, which weakens the canonical signal.',
      fix: 'Replace the canonical with the final URL the redirect leads to.' },
    tr: { title: 'Kanonik etiket bir yönlendirmeyi gösteriyor',
      why: 'Arama motorları tercih edilen URL’yi bulmak için yönlendirmeyi izlemek zorunda kalır; bu da kanonik sinyali zayıflatır.',
      fix: 'Kanonik etiketi, yönlendirmenin vardığı son URL ile değiştirin.' } },
  canonical_canonical_chain: {
    en: { title: 'Canonical points to a page with another canonical',
      why: 'Chained canonicals are ambiguous; search engines may ignore them and pick a URL themselves.',
      fix: 'Point every page in the chain directly at the final preferred URL.' },
    tr: { title: 'Kanonik etiket başka bir kanonik etiketi olan sayfayı gösteriyor',
      why: 'Zincirleme kanonik etiketler belirsizdir; arama motorları onları yok sayıp URL’yi kendileri seçebilir.',
      fix: 'Zincirdeki her sayfayı doğrudan son tercih edilen URL’ye yöneltin.' } },
  canonical_raw_rendered_disagreement: {
    en: { title: 'Canonical changes after JavaScript runs',
      why: 'The HTML and the rendered page name different canonicals, so search engines get mixed signals.',
      fix: 'Output one canonical in the server HTML and keep scripts from changing it.' },
    tr: { title: 'Kanonik etiket JavaScript çalıştıktan sonra değişiyor',
      why: 'HTML ile işlenmiş sayfa farklı kanonik URL’ler belirtiyor; arama motorları çelişkili sinyal alır.',
      fix: 'Sunucu HTML’sinde tek bir kanonik etiket verin ve betiklerin onu değiştirmesini engelleyin.' } },
  high_variant_count_candidate: {
    en: { title: 'Many URL variants for the same page',
      why: 'Parameters and other variants split crawling and signals across copies of one page.',
      fix: 'Link to one clean URL, canonicalise variants to it and avoid generating needless parameters.' },
    tr: { title: 'Aynı sayfa için çok sayıda URL varyantı',
      why: 'Parametreler ve diğer varyantlar, taramayı ve sinyalleri tek bir sayfanın kopyalarına böler.',
      fix: 'Tek bir temiz URL’ye bağlantı verin, varyantları ona kanonikleştirin ve gereksiz parametre üretmeyin.' } },
  pagination_variant_candidate: {
    en: { title: 'Paginated URL variants',
      why: 'Paginated series are normal, but many page-number variants can use crawl attention on thin lists.',
      fix: 'Keep paginated pages crawlable with plain links and make sure each page has useful, distinct content.' },
    tr: { title: 'Sayfalandırılmış URL varyantları',
      why: 'Sayfalandırılmış diziler normaldir; ancak çok sayıda sayfa numarası varyantı, zayıf listelerde tarama ilgisini tüketebilir.',
      fix: 'Sayfalandırılmış sayfaları düz bağlantılarla taranabilir tutun ve her sayfanın yararlı, ayırt edici içeriği olsun.' } },
  observed_internal_link_http_error_candidate: {
    en: { title: 'Internal links lead to error pages',
      why: 'Broken internal links waste crawl budget, stop link value and frustrate visitors.',
      fix: 'Update each link to a working URL, or restore or redirect the missing page.' },
    tr: { title: 'İç bağlantılar hata sayfalarına gidiyor',
      why: 'Kırık iç bağlantılar tarama bütçesini boşa harcar, bağlantı değerini keser ve ziyaretçileri rahatsız eder.',
      fix: 'Her bağlantıyı çalışan bir URL’ye güncelleyin ya da eksik sayfayı geri getirin veya yönlendirin.' } },
  orphan_relative_to_complete_crawl_candidate: {
    en: { title: 'Pages with no internal links (orphans)',
      why: 'No crawled page links here, so search engines and visitors can only find it through sitemaps or outside links.',
      fix: 'Link to the page from relevant pages and navigation, or remove it if it is no longer needed.' },
    tr: { title: 'İç bağlantısı olmayan sayfalar (yetim sayfalar)',
      why: 'Taranan hiçbir sayfa buraya bağlantı vermiyor; arama motorları ve ziyaretçiler onu yalnızca site haritası veya dış bağlantılarla bulabilir.',
      fix: 'Sayfaya ilgili sayfalardan ve menüden bağlantı verin ya da artık gerekmiyorsa kaldırın.' } },
  weakly_connected_candidate: {
    en: { title: 'Pages with very few internal links',
      why: 'Pages with little internal linking are crawled less often and receive less internal link value.',
      fix: 'Add contextual links from related pages where they help the reader.' },
    tr: { title: 'Çok az iç bağlantısı olan sayfalar',
      why: 'Az iç bağlantı alan sayfalar daha seyrek taranır ve daha az iç bağlantı değeri alır.',
      fix: 'Okuyucuya yardımcı olduğu yerlerde ilgili sayfalardan bağlamsal bağlantılar ekleyin.' } },
  conflicting_raw_hreflang_candidate: {
    en: { title: 'Conflicting hreflang annotations',
      why: 'Contradictory language or region links make search engines ignore hreflang and show the wrong language version.',
      fix: 'Give each language version one hreflang per language-region, with matching return links on every version.' },
    tr: { title: 'Çelişkili hreflang işaretlemeleri',
      why: 'Çelişen dil veya bölge bağlantıları, arama motorlarının hreflang’i yok saymasına ve yanlış dil sürümünü göstermesine yol açar.',
      fix: 'Her dil sürümüne dil-bölge başına tek bir hreflang verin ve her sürümde karşılıklı dönüş bağlantıları olsun.' } },
  schema_invalid_syntax_candidate: {
    en: { title: 'Structured data cannot be parsed',
      why: 'JSON-LD with a syntax error is ignored, so the page loses its structured data entirely.',
      fix: 'Fix the JSON syntax (quotes, commas, brackets) and recheck the markup with a validator.' },
    tr: { title: 'Yapılandırılmış veri ayrıştırılamıyor',
      why: 'Söz dizimi hatası olan JSON-LD yok sayılır; sayfa yapılandırılmış verisini tamamen kaybeder.',
      fix: 'JSON söz dizimini (tırnaklar, virgüller, parantezler) düzeltin ve işaretlemeyi bir doğrulayıcıyla yeniden kontrol edin.' } },
  schema_type_shape_issue_observed_candidate: {
    en: { title: 'Structured data is missing expected fields',
      why: 'Markup without the properties its type expects may not be understood or used by search engines.',
      fix: 'Add the expected properties for each schema type, using values that match the visible page.' },
    tr: { title: 'Yapılandırılmış veride beklenen alanlar eksik',
      why: 'Türünün beklediği özellikleri içermeyen işaretleme, arama motorlarınca anlaşılmayabilir veya kullanılmayabilir.',
      fix: 'Her şema türü için beklenen özellikleri, görünen sayfayla uyumlu değerlerle ekleyin.' } },
  raw_title_missing_candidate: {
    en: { title: 'Missing page title',
      why: 'The title is the main clue to what a page is about and is usually the headline shown in search results.',
      fix: 'Add a unique, descriptive <title> in the server HTML.' },
    tr: { title: 'Sayfa başlığı eksik',
      why: 'Başlık, sayfanın ne hakkında olduğunu gösteren ana ipucudur ve genellikle arama sonuçlarında görünen başlıktır.',
      fix: 'Sunucu HTML’sine benzersiz ve açıklayıcı bir <title> ekleyin.' } },
  raw_title_short_candidate: {
    en: { title: 'Page title is very short',
      why: 'A very short title rarely describes the page well and may be rewritten in search results.',
      fix: 'Write a specific title that names the topic and, where it fits, the brand.' },
    tr: { title: 'Sayfa başlığı çok kısa',
      why: 'Çok kısa bir başlık sayfayı nadiren iyi anlatır ve arama sonuçlarında yeniden yazılabilir.',
      fix: 'Konuyu ve uygun düştüğünde markayı belirten özgün bir başlık yazın.' } },
  raw_title_excessive_candidate: {
    en: { title: 'Page title is very long',
      why: 'Long titles are cut off in search results, hiding the words that matter most.',
      fix: 'Shorten the title and put the most important words first.' },
    tr: { title: 'Sayfa başlığı çok uzun',
      why: 'Uzun başlıklar arama sonuçlarında kesilir ve en önemli kelimeler görünmez olur.',
      fix: 'Başlığı kısaltın ve en önemli kelimeleri başa alın.' } },
  raw_meta_description_missing_candidate: {
    en: { title: 'Missing meta description',
      why: 'Without a description, search engines pick a snippet themselves, which may not invite the click.',
      fix: 'Write a short, accurate summary of the page in a meta description.' },
    tr: { title: 'Meta açıklama eksik',
      why: 'Açıklama yoksa arama motorları kendisi bir parça seçer; bu da tıklamaya davet etmeyebilir.',
      fix: 'Meta açıklamada sayfanın kısa ve doğru bir özetini yazın.' } },
  raw_meta_description_short_candidate: {
    en: { title: 'Meta description is very short',
      why: 'A very short description gives searchers little reason to choose the page.',
      fix: 'Expand it into a full sentence that says what the reader gets.' },
    tr: { title: 'Meta açıklama çok kısa',
      why: 'Çok kısa bir açıklama, arama yapanlara sayfayı seçmeleri için az neden verir.',
      fix: 'Okuyucunun ne bulacağını anlatan tam bir cümleye genişletin.' } },
  raw_meta_description_excessive_candidate: {
    en: { title: 'Meta description is very long',
      why: 'Long descriptions are cut off in search results.',
      fix: 'Trim it so the key message fits in the first part.' },
    tr: { title: 'Meta açıklama çok uzun',
      why: 'Uzun açıklamalar arama sonuçlarında kesilir.',
      fix: 'Ana mesaj ilk bölüme sığacak şekilde kısaltın.' } },
  exact_raw_html_duplicate_candidate: {
    en: { title: 'Pages with identical HTML',
      why: 'Exact duplicates compete with each other, and search engines choose one for you.',
      fix: 'Merge duplicates into one URL with a redirect, or set a canonical to the preferred page.' },
    tr: { title: 'HTML’si birebir aynı olan sayfalar',
      why: 'Birebir kopyalar birbiriyle yarışır ve arama motorları sizin yerinize birini seçer.',
      fix: 'Kopyaları yönlendirmeyle tek URL’de birleştirin ya da tercih edilen sayfaya kanonik etiket verin.' } },
  duplicate_raw_title_candidate: {
    en: { title: 'Duplicate page titles',
      why: 'Pages sharing one title are hard to tell apart in search results and may compete for the same searches.',
      fix: 'Give each page a title that names what makes it different.' },
    tr: { title: 'Yinelenen sayfa başlıkları',
      why: 'Aynı başlığı paylaşan sayfalar arama sonuçlarında zor ayırt edilir ve aynı aramalar için yarışabilir.',
      fix: 'Her sayfaya onu farklı kılan şeyi belirten bir başlık verin.' } },
  duplicate_raw_description_candidate: {
    en: { title: 'Duplicate meta descriptions',
      why: 'Repeated descriptions make results look alike and tell searchers little about each page.',
      fix: 'Write a distinct description for each important page.' },
    tr: { title: 'Yinelenen meta açıklamalar',
      why: 'Tekrarlanan açıklamalar sonuçları birbirine benzetir ve arama yapanlara her sayfa hakkında az şey söyler.',
      fix: 'Her önemli sayfa için ayrı bir açıklama yazın.' } },
  ai_js_dependent_content_candidate: {
    en: { title: 'Main content appears only after JavaScript runs',
      why: 'Many AI crawlers and answer engines read the raw HTML and do not run JavaScript, so text that only a browser render shows may never reach them.',
      fix: 'Put the main text in the HTML the server sends first, with server-side rendering or prerendering.' },
    tr: { title: 'Ana içerik yalnızca JavaScript çalışınca görünüyor',
      why: 'Birçok yapay zekâ tarayıcısı ve yanıt motoru ham HTML’yi okur ve JavaScript çalıştırmaz; yalnızca tarayıcı görüntülemesinde çıkan metin onlara hiç ulaşmayabilir.',
      fix: 'Ana metni, sunucu tarafında oluşturma veya ön oluşturma ile sunucunun ilk gönderdiği HTML’ye koyun.' } },
  ai_heavy_raw_html_candidate: {
    en: { title: 'Very large HTML document',
      why: 'Crawlers, AI crawlers included, may stop reading or skip a very large HTML file, so content near the end can be missed. Only the HTML is measured, not images or scripts.',
      fix: 'Move inline scripts, styles and embedded data into separate files, and split or trim very long pages.' },
    tr: { title: 'Çok büyük HTML belgesi',
      why: 'Yapay zekâ tarayıcıları dahil tarayıcılar çok büyük bir HTML dosyasını okumayı bırakabilir ya da atlayabilir; sondaki içerik kaçabilir. Yalnızca HTML ölçülür, görseller veya betikler ölçülmez.',
      fix: 'Satır içi betikleri, stilleri ve gömülü verileri ayrı dosyalara taşıyın; çok uzun sayfaları bölün veya kısaltın.' } },
  ai_no_json_ld_candidate: {
    en: { title: 'No JSON-LD structured data',
      why: 'JSON-LD states plainly what a page is about (an organization, a product, an article), which can help search and AI systems describe it correctly; it never guarantees how they show the page. Invalid JSON-LD is listed under Structured data instead.',
      fix: 'Add a JSON-LD block with the schema.org type that fits the page, using only facts visible on the page.' },
    tr: { title: 'JSON-LD yapılandırılmış verisi yok',
      why: 'JSON-LD sayfanın neyle ilgili olduğunu (bir kuruluş, bir ürün, bir makale) açıkça belirtir; bu, arama ve yapay zekâ sistemlerinin sayfayı doğru anlatmasına yardım edebilir, ancak sayfayı nasıl göstereceklerini asla garanti etmez. Geçersiz JSON-LD bunun yerine Yapılandırılmış veri altında listelenir.',
      fix: 'Sayfaya uyan schema.org türüyle, yalnızca sayfada görünen bilgileri kullanan bir JSON-LD bloğu ekleyin.' } },
  ai_stale_last_modified_candidate: {
    en: { title: 'Old Last-Modified date',
      why: 'Crawlers use the Last-Modified header to decide what to fetch again; an old date can make updated content look stale or delay a new visit.',
      fix: 'If the page changed, make the server send its real last change date. If it did not, check that the content is still current.' },
    tr: { title: 'Eski Last-Modified tarihi',
      why: 'Tarayıcılar neyi yeniden alacaklarına Last-Modified başlığıyla karar verir; eski bir tarih güncellenmiş içeriği eskimiş gösterebilir veya yeni bir ziyareti geciktirebilir.',
      fix: 'Sayfa değiştiyse sunucunun gerçek son değişiklik tarihini göndermesini sağlayın. Değişmediyse içeriğin hâlâ güncel olduğunu kontrol edin.' } },
  ai_llms_txt_missing_candidate: {
    en: { title: 'No llms.txt file (emerging convention)',
      why: 'llms.txt is an emerging, unofficial convention: a Markdown file at /llms.txt that points AI tools to a site’s most useful pages. AI systems are not required to read it and it promises no visibility, so this is a notice that never lowers the score. A URL that answers with an HTML page, an empty file, a file without a “# Title” first line or a redirect elsewhere is not read as llms.txt.',
      fix: 'Optional: publish a plain-text Markdown file at /llms.txt that starts with “# Your site name”, then a short summary and links to your key pages. Leave it out if you prefer; nothing else depends on it.' },
    tr: { title: 'llms.txt dosyası yok (yeni ortaya çıkan kural)',
      why: 'llms.txt yeni ortaya çıkan, resmî olmayan bir kuraldır: /llms.txt adresinde, yapay zekâ araçlarını sitenin en yararlı sayfalarına yönlendiren bir Markdown dosyası. Yapay zekâ sistemlerinin onu okuma zorunluluğu yoktur ve görünürlük vaat etmez; bu yüzden puanı asla düşürmeyen bir bilgi notudur. HTML sayfası, boş dosya, ilk satırı “# Başlık” olmayan dosya veya başka yere yönlendirme döndüren bir URL llms.txt olarak okunmaz.',
      fix: 'İsteğe bağlı: /llms.txt adresinde “# Sitenizin adı” ile başlayan, ardından kısa bir özet ve önemli sayfalarınıza bağlantılar içeren düz metin bir Markdown dosyası yayımlayın. İstemiyorsanız eklemeyin; başka hiçbir şey ona bağlı değildir.' } },
};

/** Checks that run only when a crawl stored the evidence they need (C02.2a, C02.2b); "not run" for them never means
 * "needs a complete crawl". Mirrors `ai_readiness.ISSUE_TYPES` in `backend/jobs/ai_readiness.py`. */
export const EVIDENCE_CHECKS: ReadonlySet<string> = new Set(['ai_js_dependent_content_candidate', 'ai_heavy_raw_html_candidate',
  'ai_no_json_ld_candidate', 'ai_stale_last_modified_candidate', 'ai_llms_txt_missing_candidate']);

/** Checks on a site-level URL (a file such as /llms.txt, not a page): listed, never scored. Mirrors
 * `site_health.SITE_LEVEL_CHECKS` in `backend/jobs/site_health.py`. */
export const SITE_LEVEL_CHECKS: ReadonlySet<string> = new Set(['ai_llms_txt_missing_candidate']);

const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** One sentence naming the AI-readiness thresholds the API serves (`methodology.ai_readiness_thresholds`), or null
 * when they are missing or malformed, so the numbers are never hard-coded in copy. */
export function aiThresholdsText(raw: unknown, language: 'en' | 'tr'): string | null {
  const record = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const all = record(raw), js = record(all?.['js_dependent_content']), heavy = record(all?.['heavy_raw_html']), stale = record(all?.['stale_last_modified']);
  const ratio = js?.['max_raw_to_rendered_ratio'], gain = js?.['min_added_characters'], bytes = heavy?.['min_bytes'], days = stale?.['min_age_days'];
  if (!isPositive(ratio) || ratio > 1 || !isPositive(gain) || !isPositive(bytes) || !isPositive(days)) return null;
  const locale = language === 'tr' ? 'tr-TR' : 'en-US';
  const count = (value: number) => value.toLocaleString(locale);
  const percent = language === 'tr' ? `%${count(Math.round(ratio * 100))}` : `${count(Math.round(ratio * 100))}%`;
  const size = `${count(Math.round(bytes / 1048576 * 10) / 10)} MB`;
  return language === 'tr'
    ? `Yapay zekâya hazırlık eşikleri: ham HTML, eksiksiz bir tarayıcı görüntülemesinin gösterdiği metnin ${percent} kadarından azını içeriyor ve görüntüleme en az ${count(gain)} karakter ekliyorsa içerik JavaScript’e bağlıdır; ${size} (${count(bytes)} bayt) ve üzeri ham HTML çok büyüktür, yalnızca HTML belgesi ölçülür; Last-Modified tarihi, taramanın sayfayı gördüğü andan ${count(days)} günden daha eskiyse eskidir.`
    : `AI-readiness thresholds: content depends on JavaScript when the raw HTML holds under ${percent} of the text a complete browser render shows and the render adds at least ${count(gain)} characters; raw HTML of ${size} (${count(bytes)} bytes) or more is very large, measuring the HTML document only; a Last-Modified date is old when it is more than ${count(days)} days before the crawl saw the page.`;
}

export const AREA_LABELS: Bilingual<string> = {
  crawlability: { en: 'Crawlability', tr: 'Taranabilirlik' },
  https_tls: { en: 'HTTPS and TLS', tr: 'HTTPS ve TLS' },
  international: { en: 'International', tr: 'Uluslararası' },
  performance: { en: 'Performance', tr: 'Performans' },
  internal_links: { en: 'Internal links', tr: 'İç bağlantılar' },
  schema: { en: 'Structured data', tr: 'Yapılandırılmış veri' },
  on_page: { en: 'On-page', tr: 'Sayfa içi' },
  ai_readiness: { en: 'AI readiness', tr: 'Yapay zekâya hazırlık' },
};

/** Why an area reads "not evaluated" when this method has no per-crawl check for it. */
export const AREA_NOT_IN_CRAWL: Bilingual<string> = {
  https_tls: { en: 'Checked on the TLS and Headers pages; not part of the crawl score yet.',
    tr: 'TLS ve Başlıklar sayfalarında kontrol edilir; henüz tarama puanına dahil değildir.' },
  performance: { en: 'Checked on the Page speed page; not part of the crawl score yet.',
    tr: 'Sayfa hızı sayfasında kontrol edilir; henüz tarama puanına dahil değildir.' },
  ai_readiness: { en: 'No page-level AI-readiness check had evidence in this crawl, or the crawl was scored before these checks existed. The llms.txt check never scores this area.',
    tr: 'Bu taramada sayfa düzeyindeki hiçbir yapay zekâya hazırlık kontrolü için kanıt yoktu ya da tarama bu kontroller eklenmeden önce puanlandı. llms.txt kontrolü bu alanı hiçbir zaman puanlamaz.' },
};

export const BAND_LABELS: Bilingual<string> = {
  poor: { en: 'Poor', tr: 'Zayıf' },
  needs_work: { en: 'Needs work', tr: 'Geliştirilmeli' },
  good: { en: 'Good', tr: 'İyi' },
  excellent: { en: 'Excellent', tr: 'Mükemmel' },
  not_scored: { en: 'Not scored', tr: 'Puanlanmadı' },
};

export const SEVERITY_LABELS: Bilingual<string> = {
  error: { en: 'Error', tr: 'Hata' },
  warning: { en: 'Warning', tr: 'Uyarı' },
  notice: { en: 'Notice', tr: 'Bilgi' },
};

/** Custom-issue filter fields (C01.5b grammar, `backend/jobs/site_health_custom.py`); unknown served keys fall back to the raw key. */
export const FIELD_LABELS: Bilingual<string> = {
  url: { en: 'URL', tr: 'URL' },
  title: { en: 'Page title', tr: 'Sayfa başlığı' },
  meta_description: { en: 'Meta description', tr: 'Meta açıklama' },
  canonical_url: { en: 'Canonical URL', tr: 'Kanonik URL' },
  meta_robots: { en: 'Robots meta tag', tr: 'Robots meta etiketi' },
  status_code: { en: 'HTTP status code', tr: 'HTTP durum kodu' },
  title_length: { en: 'Title length (characters)', tr: 'Başlık uzunluğu (karakter)' },
  meta_description_length: { en: 'Meta description length (characters)', tr: 'Meta açıklama uzunluğu (karakter)' },
  h1_count: { en: 'Number of H1 headings', tr: 'H1 başlığı sayısı' },
  internal_link_count: { en: 'Internal links', tr: 'İç bağlantı sayısı' },
  external_link_count: { en: 'External links', tr: 'Dış bağlantı sayısı' },
  structured_data_count: { en: 'Structured data blocks', tr: 'Yapılandırılmış veri bloğu sayısı' },
  structured_data_error_count: { en: 'Structured data errors', tr: 'Yapılandırılmış veri hatası sayısı' },
  redirect_count: { en: 'Redirects before the page', tr: 'Sayfadan önceki yönlendirme sayısı' },
  hreflang_count: { en: 'hreflang links', tr: 'hreflang bağlantısı sayısı' },
};

export const OPERATOR_LABELS: Bilingual<string> = {
  contains: { en: 'contains', tr: 'içerir' },
  not_contains: { en: 'does not contain', tr: 'içermez' },
  equals: { en: 'is exactly', tr: 'tam olarak şudur' },
  is_empty: { en: 'is empty', tr: 'boş' },
  not_empty: { en: 'is not empty', tr: 'boş değil' },
  eq: { en: '= equal to', tr: '= eşit' },
  ne: { en: '≠ not equal to', tr: '≠ eşit değil' },
  gt: { en: '> more than', tr: '> büyük' },
  gte: { en: '≥ at least', tr: '≥ en az' },
  lt: { en: '< less than', tr: '< küçük' },
  lte: { en: '≤ at most', tr: '≤ en fazla' },
};

/** Methodology rules for `site-health-v1`, written here so both languages stay in step with the method version. */
export const METHOD_RULES: Readonly<Record<string, { en: readonly string[]; tr: readonly string[] }>> = {
  'site-health-v1': {
    en: ['Each evaluated page counts once, by its worst issue: error 1, warning 0.5, notice 0.',
      'Notices are listed but never lower the score.',
      'Suppressed issues are left out with a recorded reason; suppressions apply when you read the score and can be revoked, and the score stored at crawl time stays unchanged.',
      'Checks that need the whole site (orphans, duplicates) do not run on a partial crawl.',
      'Issues on URLs the crawl did not evaluate are listed but not scored.',
      'An area without a check in this crawl reads “not evaluated”, never 100.',
      'A segment scores only the pages whose URL path is the segment path or continues below it (/blog covers /blog/post, never /blogger), from the same stored crawl; a segment with no evaluated page has no score.',
      'Custom issues are your own saved filters over the page facts each crawl stored. They are listed for the evaluated pages of every scored crawl, older ones included, but never change the score, are not compared and cannot be suppressed; their severity is a label only.',
      'AI-readiness checks use only what the crawl stored: the raw HTML, the latest complete browser render and the response headers. A check without that evidence in a crawl, or in a crawl scored before the check existed, reads “not run”, never “no issues”. Invalid JSON-LD stays a Structured data issue, so one problem is never counted twice.',
      'The llms.txt check reads the site’s /llms.txt, fetched once per crawl with our own crawler where robots.txt allows it. llms.txt is an emerging, unofficial convention, so a missing file is a notice on a site-level URL: listed, never scored. A failed or blocked fetch reads “not run”.'],
    tr: ['Değerlendirilen her sayfa, en ağır sorununa göre bir kez sayılır: hata 1, uyarı 0,5, bilgi 0.',
      'Bilgi düzeyindeki sorunlar listelenir ama puanı hiçbir zaman düşürmez.',
      'Bastırılan sorunlar kayıtlı bir gerekçeyle hesaba katılmaz; bastırmalar puan okunurken uygulanır ve geri alınabilir, tarama anında saklanan puan değişmez.',
      'Sitenin tamamını gerektiren kontroller (yetim sayfalar, kopyalar) kısmi taramada çalışmaz.',
      'Taramanın değerlendirmediği URL’lerdeki sorunlar listelenir ama puanlanmaz.',
      'Bu taramada kontrolü olmayan bir alan 100 değil, “değerlendirilmedi” olarak görünür.',
      'Bir bölüm, aynı kayıtlı taramadan yalnızca URL yolu bölüm yolu olan veya bunun altında devam eden sayfaları puanlar (/blog, /blog/yazi sayfasını kapsar, /blogger sayfasını asla kapsamaz); değerlendirilmiş sayfası olmayan bir bölümün puanı yoktur.',
      'Özel sorunlar, her taramanın sakladığı sayfa bilgileri üzerinde kendi kaydettiğiniz filtrelerdir. Eskiler dahil puanlanmış her taramanın değerlendirilen sayfaları için listelenir, ancak puanı hiçbir zaman değiştirmez, karşılaştırılmaz ve bastırılamaz; önem dereceleri yalnızca bir etikettir.',
      'Yapay zekâya hazırlık kontrolleri yalnızca taramanın sakladıklarını kullanır: ham HTML, en son eksiksiz tarayıcı görüntülemesi ve yanıt başlıkları. Bir taramada bu kanıt yoksa ya da tarama kontrol eklenmeden önce puanlandıysa kontrol “çalışmadı” olarak görünür, asla “sorun yok” olarak değil. Geçersiz JSON-LD Yapılandırılmış veri sorunu olarak kalır; böylece bir sorun iki kez sayılmaz.',
      'llms.txt kontrolü sitenin /llms.txt dosyasını okur; dosya, robots.txt izin veriyorsa her taramada bir kez kendi tarayıcımızla alınır. llms.txt yeni ortaya çıkan, resmî olmayan bir kuraldır; bu yüzden dosyanın olmaması site düzeyindeki bir URL’de bilgi notudur: listelenir, asla puanlanmaz. Alınamayan veya engellenen bir dosya “çalışmadı” olarak görünür.'],
  },
};

export function pick<T>(table: Bilingual<T>, key: string, language: 'en' | 'tr'): T | null {
  return Object.hasOwn(table, key) ? table[key][language] : null;
}
