// "How it works" copy for each project section of the workspace shell (C24.1a).
// Static and versioned in code, never fetched. Each entry says only what the code does:
// which numbers are deterministic, which are provider estimates, where AI drafts and where a
// person approves. Pages keep their own detailed formulas (for example the Site health method
// panel); this is the short overview that sits under the section tabs.

export type MethodCopy = { measures: string; sources: string; limits: string };
export type MethodEntry = { en: MethodCopy; tr: MethodCopy };

/** Date the copy below was last checked against the code. Update it whenever any entry changes. */
export const METHOD_REVIEWED = '2026-11-23';

/** Pages that can carry a dated method banner (C24.1c); a notice is shown only on its own page. */
export type NoticeSegment = 'site-health' | 'rank-tracking' | 'ai-visibility';
export type MethodNotice = { segment: NoticeSegment; since: string; en: string; tr: string };

/**
 * Dated notices for method changes (C24.1c). Each entry says what changed, since when (the ISO date the change was
 * made in this product, taken from the runner log) and what that means for older figures. Add an entry only when a
 * method change makes older and newer figures differ; it is never fetched and carries no price or promise.
 */
export const METHOD_NOTICES: readonly MethodNotice[] = [
  {
    segment: 'site-health', since: '2026-11-16',
    en: 'Scores use the method version site-health-v1 (formula and weights below). A score from any other method version would not be comparable with these and is never mixed into this trend or a crawl comparison.',
    tr: 'Puanlar site-health-v1 yöntem sürümünü kullanır (formül ve ağırlıklar aşağıdadır). Başka bir yöntem sürümüyle hesaplanmış puan bunlarla karşılaştırılamaz ve bu eğilime ya da tarama karşılaştırmasına hiçbir zaman karıştırılmaz.',
  },
  {
    segment: 'rank-tracking', since: '2026-11-16',
    en: 'Desktop and mobile are tracked as separate series: the same keyword on two devices is two rows with their own samples. Positions from different devices, markets or languages are not comparable and are never combined.',
    tr: 'Masaüstü ve mobil ayrı seriler olarak izlenir: iki cihazdaki aynı anahtar kelime, kendi örnekleri olan iki satırdır. Farklı cihaz, pazar veya dillerdeki konumlar karşılaştırılamaz ve hiçbir zaman birleştirilmez.',
  },
  {
    segment: 'ai-visibility', since: '2026-11-17',
    en: 'Competitor brand names are now part of the entity-review context. A review made with names configured belongs to a different comparison group than one made without them, so rates from before and after are not directly comparable.',
    tr: 'Rakip marka adları artık varlık incelemesi bağlamının parçasıdır. Adlar yapılandırılmışken yapılan bir inceleme, adlar olmadan yapılandan farklı bir karşılaştırma grubuna girer; bu yüzden öncesi ve sonrasının oranları doğrudan karşılaştırılamaz.',
  },
];

/** The notices for one page, newest first. */
export function noticesFor(segment: NoticeSegment): MethodNotice[] {
  return METHOD_NOTICES.filter((notice) => notice.segment === segment).sort((a, b) => b.since.localeCompare(a.since));
}

/** One "What's new" entry (C24.1d): a stable `id` (the dismissal key), the ISO day it shipped and EN/TR text. */
export type WhatsNewEntry = { id: string; since: string; en: string; tr: string };

/**
 * Product changes people can see, newest first on screen (C24.1d). Static copy, never fetched. Each entry says only
 * what the code does, with the ISO day taken from the runner log, and carries no price, promise or outcome claim.
 * Never reuse an `id`: a dismissed id stays dismissed in that browser.
 */
export const WHATS_NEW: readonly WhatsNewEntry[] = [
  {
    id: 'shareable-views', since: '2026-11-23',
    en: 'The filters and comparisons you pick on Site health, backlinks, rank tracking, crawl statistics and the dashboard are now kept in the page address. Copy the address to reopen the same view; a link never carries free text.',
    tr: 'Site sağlığı, geri bağlantılar, sıralama takibi, tarama istatistikleri ve panoda seçtiğiniz filtreler ve karşılaştırmalar artık sayfa adresinde tutulur. Aynı görünümü yeniden açmak için adresi kopyalayın; bağlantı hiçbir zaman serbest metin taşımaz.',
  },
  {
    id: 'data-summaries', since: '2026-11-23',
    en: 'Search performance, the Site health score trend, the issue histories and rank history now have a “Data summary”: a short trend sentence and a table of the plotted values, for reading the numbers without the chart.',
    tr: 'Arama performansı, Site sağlığı puan eğilimi, sorun geçmişleri ve sıralama geçmişinde artık bir “Veri özeti” var: kısa bir eğilim cümlesi ve çizilen değerlerin tablosu; sayıları grafik olmadan okumak için.',
  },
  {
    id: 'method-panels', since: '2026-11-23',
    en: 'Every project section now has a closed “How it works” panel under its tabs: what the section measures, where its data comes from and what its limits are. Pages whose method changed also show a dated note.',
    tr: 'Her proje bölümünün sekmelerinin altında artık kapalı bir “Nasıl çalışır” paneli var: bölümün neyi ölçtüğü, verilerin nereden geldiği ve sınırları. Yöntemi değişen sayfalar ayrıca tarihli bir not gösterir.',
  },
];

/** The most entries the card lists at once; older ones stay in the list for a later release to retire. */
export const WHATS_NEW_SHOWN = 3;

/** Entries not yet dismissed in this browser, newest first (ties keep list order), at most `WHATS_NEW_SHOWN`. */
export function visibleWhatsNew(dismissed: readonly string[]): WhatsNewEntry[] {
  return WHATS_NEW.filter((entry) => !dismissed.includes(entry.id))
    .sort((a, b) => b.since.localeCompare(a.since)).slice(0, WHATS_NEW_SHOWN);
}

export const sectionMethod: Readonly<Record<string, MethodEntry>> = {
  overview: {
    en: {
      measures: 'A summary of what is already stored for this project: connected sources, the latest crawl, open actions and recent changes. Counts and dates are calculated by code.',
      sources: 'Your own connected accounts and the project’s stored crawls and checks, as of the last sync shown on each card.',
      limits: 'Nothing here is refreshed live. A source that has not synced recently shows its last sync date, not today’s numbers. The change calendar lists changes next to each other and does not prove cause.',
    },
    tr: {
      measures: 'Bu proje için zaten saklanan verilerin özeti: bağlı kaynaklar, son tarama, açık eylemler ve son değişiklikler. Sayılar ve tarihler kodla hesaplanır.',
      sources: 'Kendi bağlı hesaplarınız ile projenin saklanan taramaları ve kontrolleri; her kartta gösterilen son eşitleme tarihi esas alınır.',
      limits: 'Burada hiçbir şey canlı yenilenmez. Yakın zamanda eşitlenmemiş bir kaynak bugünün değil, son eşitleme tarihinin rakamlarını gösterir. Değişiklik takvimi değişiklikleri yan yana listeler, neden–sonuç kanıtlamaz.',
    },
  },
  actions: {
    en: {
      measures: 'Findings and the actions drawn from them. Each finding comes from a fixed check with its evidence kept, so you can see why it was raised.',
      sources: 'Stored crawls, search data and checks for this project. Checks are deterministic code; AI may only group, prioritize or draft with its sources visible.',
      limits: 'An action is a suggestion until a person approves it. Priorities are a guide, not a promised result. Exports and task-tool hand-offs send only what you choose.',
    },
    tr: {
      measures: 'Bulgular ve bunlardan çıkan eylemler. Her bulgu, kanıtı saklanan sabit bir kontrolden gelir; neden ortaya çıkarıldığını görebilirsiniz.',
      sources: 'Bu proje için saklanan taramalar, arama verileri ve kontroller. Kontroller deterministik koddur; yapay zekâ yalnızca kaynaklarını göstererek gruplayabilir, önceliklendirebilir veya taslak yazabilir.',
      limits: 'Bir eylem, bir kişi onaylayana kadar yalnızca öneridir. Öncelikler bir rehberdir, vaat edilmiş bir sonuç değildir. Dışa aktarımlar ve görev aracı aktarımları yalnızca seçtiğinizi gönderir.',
    },
  },
  search: {
    en: {
      measures: 'Clicks, impressions, positions, visits and similar figures exactly as each search engine or analytics service reports them for your own site.',
      sources: 'Google Search Console, Google Analytics, Bing and Yandex, through the accounts you connected. Figures are stored per day and read from storage, not re-requested on every view.',
      limits: 'Each provider applies its own delay, sampling, privacy thresholds and row limits, and the numbers can differ between providers. They are shown as reported and are not adjusted.',
    },
    tr: {
      measures: 'Tıklamalar, gösterimler, konumlar, ziyaretler ve benzeri rakamlar; kendi siteniz için her arama motoru veya analiz hizmetinin bildirdiği haliyle.',
      sources: 'Bağladığınız hesaplar üzerinden Google Search Console, Google Analytics, Bing ve Yandex. Rakamlar günlük saklanır ve her görüntülemede yeniden istenmez, depodan okunur.',
      limits: 'Her sağlayıcı kendi gecikmesini, örneklemesini, gizlilik eşiklerini ve satır sınırlarını uygular; sağlayıcılar arasında rakamlar farklı olabilir. Bildirildiği gibi gösterilir, düzeltilmez.',
    },
  },
  research: {
    en: {
      measures: 'Keyword ideas, search results, tracked rankings, competitor gaps and backlink snapshots. Keyword clusters group keywords that share top-10 results in your stored results, by fixed rules.',
      sources: 'Search volume, difficulty, backlink and similar figures are provider estimates and are labelled as such. Rank tracking and clusters come from result pages stored for your project at the dates shown.',
      limits: 'Provider estimates are not exact traffic and may disagree with your own data. A rank is the position seen in a stored sample for one device and place, not a guarantee. Paid lookups run only when you start them, within your limits.',
    },
    tr: {
      measures: 'Anahtar kelime fikirleri, arama sonuçları, izlenen sıralamalar, rakip boşlukları ve geri bağlantı görüntüleri. Anahtar kelime kümeleri, saklanan sonuçlarınızda ilk 10 sonucu paylaşan kelimeleri sabit kurallarla gruplar.',
      sources: 'Arama hacmi, zorluk, geri bağlantı ve benzeri rakamlar sağlayıcı tahminleridir ve bu şekilde etiketlenir. Sıralama takibi ve kümeler, projeniz için gösterilen tarihlerde saklanan sonuç sayfalarından gelir.',
      limits: 'Sağlayıcı tahminleri kesin trafik değildir ve kendi verilerinizle uyuşmayabilir. Bir sıra, tek bir cihaz ve yer için saklanan bir örnekte görülen konumdur, garanti değildir. Ücretli sorgular yalnızca siz başlattığınızda ve sınırlarınız içinde çalışır.',
    },
  },
  content: {
    en: {
      measures: 'Topics, research notes, briefs, drafts and quality reviews for your content. Quality checks that count or compare things are calculated by code.',
      sources: 'Your project settings and stored research. AI is used to classify, summarize and draft; each AI job lists its inputs and sources so you can check them.',
      limits: 'AI drafts can be wrong or generic. Nothing is published without a person’s approval, and no draft promises a ranking.',
    },
    tr: {
      measures: 'İçeriğiniz için konular, araştırma notları, özetler, taslaklar ve kalite incelemeleri. Bir şeyi sayan veya karşılaştıran kalite kontrolleri kodla hesaplanır.',
      sources: 'Proje ayarlarınız ve saklanan araştırma. Yapay zekâ sınıflandırmak, özetlemek ve taslak yazmak için kullanılır; her yapay zekâ işi girdilerini ve kaynaklarını listeler, böylece kontrol edebilirsiniz.',
      limits: 'Yapay zekâ taslakları hatalı veya genel olabilir. Hiçbir şey bir kişi onaylamadan yayımlanmaz ve hiçbir taslak sıralama vaat etmez.',
    },
  },
  publishing: {
    en: {
      measures: 'The connections to your website and social accounts and the items waiting to be published through them.',
      sources: 'Accounts and credentials you set up yourself. The pages only show the state of those connections and of your queued items.',
      limits: 'Every change that leaves the product waits for a person’s approval first. A connection error is shown as an error, not hidden.',
    },
    tr: {
      measures: 'Web sitenize ve sosyal hesaplarınıza olan bağlantılar ve bunlar üzerinden yayımlanmayı bekleyen öğeler.',
      sources: 'Kendi kurduğunuz hesaplar ve kimlik bilgileri. Sayfalar yalnızca bu bağlantıların ve sıradaki öğelerinizin durumunu gösterir.',
      limits: 'Üründen dışarı çıkan her değişiklik önce bir kişinin onayını bekler. Bağlantı hatası gizlenmez, hata olarak gösterilir.',
    },
  },
  local: {
    en: {
      measures: 'The business facts you entered, the feedback you recorded and local results seen from the places you choose.',
      sources: 'Your entries, and local result pages and map grids sampled for your project at the dates shown. Google Business Profile access is read-only and only on your request.',
      limits: 'A local result depends on the place and time it was sampled and can look different for a real searcher nearby. Grid points are samples, not a full map of rankings.',
    },
    tr: {
      measures: 'Girdiğiniz işletme bilgileri, kaydettiğiniz geri bildirimler ve seçtiğiniz yerlerden görülen yerel sonuçlar.',
      sources: 'Girdileriniz ile projeniz için gösterilen tarihlerde örneklenen yerel sonuç sayfaları ve harita ızgaraları. Google İşletme Profili erişimi salt okunurdur ve yalnızca sizin isteğinizle yapılır.',
      limits: 'Yerel bir sonuç, örneklendiği yere ve zamana bağlıdır; yakındaki gerçek bir arayan için farklı görünebilir. Izgara noktaları örneklerdir, sıralamaların tam haritası değildir.',
    },
  },
  authority: {
    en: {
      measures: 'Link prospects and link reports you review, and checks of whether a link you already hold still exists and is reachable.',
      sources: 'Prospects you or the product list as candidates, and pages fetched to check a known link.',
      limits: 'Prospects are candidates for you to review by hand. The product does not send outreach, comments or messages and does not place links for you.',
    },
    tr: {
      measures: 'İncelediğiniz bağlantı adayları ve bağlantı raporları ile elinizdeki bir bağlantının hâlâ var olup olmadığının ve erişilebilir olup olmadığının kontrolleri.',
      sources: 'Sizin veya ürünün aday olarak listelediği adaylar ve bilinen bir bağlantıyı denetlemek için alınan sayfalar.',
      limits: 'Adaylar, elle incelemeniz için adaylardır. Ürün tanıtım yazısı, yorum veya mesaj göndermez ve sizin yerinize bağlantı yerleştirmez.',
    },
  },
  visibility: {
    en: {
      measures: 'How often your brand or pages appear in AI answers to the prompts you set, with the number of samples behind each rate.',
      sources: 'Answers sampled from provider APIs with your own prompts, models and schedule, plus human reports you add. Every rate shows its numerator and denominator.',
      limits: 'API samples are not consumer chat sessions and do not show global share or visits. A changed prompt, model or setting starts a new comparison group, so older and newer rates are not directly comparable.',
    },
    tr: {
      measures: 'Markanızın veya sayfalarınızın, belirlediğiniz istemlere verilen yapay zekâ yanıtlarında ne sıklıkla göründüğü; her oranın arkasındaki örnek sayısıyla birlikte.',
      sources: 'Kendi istemleriniz, modelleriniz ve zamanlamanızla sağlayıcı API’lerinden örneklenen yanıtlar ve eklediğiniz insan raporları. Her oran payını ve paydasını gösterir.',
      limits: 'API örnekleri tüketici sohbet oturumları değildir ve küresel payı ya da ziyaretleri göstermez. Değişen bir istem, model veya ayar yeni bir karşılaştırma grubu başlatır; bu yüzden eski ve yeni oranlar doğrudan karşılaştırılamaz.',
    },
  },
  technical: {
    en: {
      measures: 'Crawl results, the site health score, page speed, headers, TLS, redirects and bot activity for your own site. Counts and scores are calculated by code from the stored evidence.',
      sources: 'Read-only crawls and passive requests to your own verified site, and the logs you provide. Each score page states its formula and method version.',
      limits: 'A partial crawl covers only the pages it reached, and the page says so next to the score. A score is a summary of the checks run, not a ranking factor or a promise of results.',
    },
    tr: {
      measures: 'Kendi siteniz için tarama sonuçları, site sağlığı puanı, sayfa hızı, başlıklar, TLS, yönlendirmeler ve bot etkinliği. Sayılar ve puanlar saklanan kanıttan kodla hesaplanır.',
      sources: 'Kendi doğrulanmış sitenize yapılan salt okunur taramalar ve pasif istekler ile sağladığınız günlükler. Her puan sayfası formülünü ve yöntem sürümünü belirtir.',
      limits: 'Kısmi bir tarama yalnızca ulaştığı sayfaları kapsar ve sayfa bunu puanın yanında söyler. Puan, çalıştırılan kontrollerin özetidir; bir sıralama etkeni veya sonuç vaadi değildir.',
    },
  },
  competitors: {
    en: {
      measures: 'What is visible on your competitors’ public pages: titles, headings, dates, content formats, schema, link categories and Lighthouse results.',
      sources: 'Public pages fetched without signing in, at the dates shown, within your fetch limits. Topic ideas are drafted from those headings.',
      limits: 'You see a snapshot of public pages, not the competitor’s private data or traffic. Pages can change after the fetch, and topic ideas are suggestions to review.',
    },
    tr: {
      measures: 'Rakiplerinizin herkese açık sayfalarında görünenler: başlıklar, alt başlıklar, tarihler, içerik biçimleri, şema, bağlantı kategorileri ve Lighthouse sonuçları.',
      sources: 'Oturum açmadan, gösterilen tarihlerde ve getirme sınırlarınız içinde alınan herkese açık sayfalar. Konu fikirleri bu başlıklardan taslak olarak çıkarılır.',
      limits: 'Rakibin özel verilerini veya trafiğini değil, herkese açık sayfaların bir anlık görüntüsünü görürsünüz. Sayfalar alındıktan sonra değişebilir; konu fikirleri incelenecek önerilerdir.',
    },
  },
  repository: {
    en: {
      measures: 'The code repositories you connected and what an analysis finds in them that matters for search.',
      sources: 'Repositories you authorized, read at the time of each analysis.',
      limits: 'Proposed changes are patches for a person to review and approve. The analysis reads the code as it was at that time and may miss what lives outside the repository.',
    },
    tr: {
      measures: 'Bağladığınız kod depoları ve bir analizin bunlarda arama için önemli bulduğu noktalar.',
      sources: 'Yetkilendirdiğiniz depolar; her analiz sırasında okunur.',
      limits: 'Önerilen değişiklikler, bir kişinin inceleyip onaylaması için yamalardır. Analiz kodu o anki haliyle okur ve depo dışında kalanları kaçırabilir.',
    },
  },
};
