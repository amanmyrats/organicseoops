// Recommended models shown under every model selection input. Advice only: the operator catalog, account
// eligibility and server checks still decide what can run. Update when providers release models or change prices
// (USD per 1M tokens, input / output). D458: agent-authored Turkish is production text.
export type ModelUse = 'drafting' | 'synthesis' | 'visibility' | 'catalog' | 'shortText' | 'research' | 'codePatch' | 'reportSummary' | 'clusterNaming';

const ADVICE: Record<ModelUse, { en: string; tr: string }> = {
  clusterNaming: {
    en: 'Recommended: claude-haiku-5-5 ($0.10 / $0.50) for naming keyword clusters; the task is short (a name, search intents and pillar/subpage roles from a list of keywords) and it is the cheapest reliable choice. Choose claude-sonnet-5-5 ($2 / $10) for mixed-language or ambiguous clusters where the intents are less obvious. Read the draft before approving it either way.',
    tr: 'Önerilen: Anahtar kelime kümelerini adlandırmak için claude-haiku-5-5 (0,10 / 0,50 USD); iş kısadır (bir kelime listesinden ad, arama niyetleri ve ana/alt sayfa rolleri) ve en ucuz güvenilir seçenektir. Karışık dilli veya niyeti belirsiz kümeler için claude-sonnet-5-5 (2 / 10 USD) seçin. Hangisini seçerseniz seçin, onaylamadan önce taslağı okuyun.',
  },
  reportSummary: {
    en: 'Recommended: claude-sonnet-5-5 ($2 / $10) for report summaries; it keeps each sentence to its cited section and copies numbers exactly, so fewer sentences are refused by the checks. claude-haiku-5-5 ($0.10 / $0.50) is a cheaper choice for short reports with one or two sections; read its sentences closely before approving.',
    tr: 'Önerilen: Rapor özetleri için claude-sonnet-5-5 (2 / 10 USD); her cümleyi andığı bölümle sınırlı tutar ve sayıları aynen yazar, bu yüzden kontrollerde daha az cümle reddedilir. Bir veya iki bölümlü kısa raporlar için claude-haiku-5-5 (0,10 / 0,50 USD) daha ucuz bir seçenektir; onaylamadan önce cümlelerini dikkatle okuyun.',
  },
  shortText: {
    en: 'Recommended: claude-haiku-5-5 ($0.10 / $0.50) for these short answers; it is fast and the cheapest reliable choice. Choose claude-sonnet-5-5 ($2 / $10) when the wording needs more nuance.',
    tr: 'Önerilen: Bu kısa yanıtlar için claude-haiku-5-5 (0,10 / 0,50 USD); hızlıdır ve en ucuz güvenilir seçenektir. İfadenin daha incelikli olması gerektiğinde claude-sonnet-5-5 (2 / 10 USD) seçin.',
  },
  research: {
    en: 'Recommended: claude-sonnet-5-5 ($2 / $10) reads the approved sources carefully and returns the structured summary reliably. Choose claude-opus-5-5 ($4 / $20) when sources are long or disagree and the summary must weigh them closely.',
    tr: 'Önerilen: claude-sonnet-5-5 (2 / 10 USD) onaylı kaynakları dikkatle okur ve yapılandırılmış özeti güvenilir şekilde döndürür. Kaynaklar uzun olduğunda veya birbiriyle çeliştiğinde ve özetin bunları dikkatle tartması gerektiğinde claude-opus-5-5 (4 / 20 USD) seçin.',
  },
  codePatch: {
    en: 'Recommended: claude-opus-5-5 ($4 / $20) for repository fixes; it is the most careful at small, correct code changes. claude-sonnet-5-5 ($2 / $10) is a cheaper choice for simple, well-described fixes. Every proposed patch still needs your review.',
    tr: 'Önerilen: Depo düzeltmeleri için claude-opus-5-5 (4 / 20 USD); küçük ve doğru kod değişikliklerinde en dikkatli modeldir. Basit ve iyi tarif edilmiş düzeltmeler için claude-sonnet-5-5 (2 / 10 USD) daha ucuz bir seçenektir. Önerilen her yama yine de sizin incelemenizi gerektirir.',
  },
  drafting: {
    en: 'Recommended: claude-sonnet-5-5 ($2 / $10) for most drafts; it writes natural long-form text and follows the structured output reliably. Use claude-opus-5-5 ($4 / $20) when draft quality matters most, or claude-haiku-5-5 ($0.10 / $0.50) for many short social variants on a tight budget.',
    tr: 'Önerilen: Çoğu taslak için claude-sonnet-5-5 (2 / 10 USD); doğal ve uzun metin yazar, yapılandırılmış çıktıya güvenilir şekilde uyar. Taslak kalitesi en önemli olduğunda claude-opus-5-5 (4 / 20 USD), dar bütçeyle çok sayıda kısa sosyal medya varyantı için claude-haiku-5-5 (0,10 / 0,50 USD) seçin.',
  },
  synthesis: {
    en: 'Recommended: claude-sonnet-5-5 ($2 / $10) is accurate for most competitor comparisons. Choose claude-opus-5-5 ($4 / $20) for large or noisy observations where careful reasoning across many pages matters.',
    tr: 'Önerilen: Çoğu rakip karşılaştırması için claude-sonnet-5-5 (2 / 10 USD) yeterince doğrudur. Çok sayfalı, büyük veya karışık gözlemlerde dikkatli akıl yürütme gerektiğinde claude-opus-5-5 (4 / 20 USD) seçin.',
  },
  visibility: {
    en: 'Recommended: sample the assistants your customers actually use, for example one current model each from OpenAI, Anthropic (claude-sonnet-5-5, $2 / $10) and Google Gemini, and keep the same model for repeated samples so results stay comparable. A cheap model such as claude-haiku-5-5 ($0.10 / $0.50) suits quick checks only; its answers can differ from what people see in consumer apps.',
    tr: 'Önerilen: Müşterilerinizin gerçekten kullandığı asistanları örnekleyin; örneğin OpenAI, Anthropic (claude-sonnet-5-5, 2 / 10 USD) ve Google Gemini\'den birer güncel model. Sonuçların karşılaştırılabilir kalması için tekrar eden örneklerde aynı modeli kullanın. claude-haiku-5-5 (0,10 / 0,50 USD) gibi ucuz bir model yalnızca hızlı kontroller içindir; yanıtları tüketici uygulamalarında görülenden farklı olabilir.',
  },
  catalog: {
    en: 'Recommended Anthropic entries: claude-sonnet-5-5 ($2 / $10, default for drafting and synthesis), claude-opus-5-5 ($4 / $20, highest quality) and claude-haiku-5-5 ($0.10 / $0.50, cheap, short tasks). Confirm current identifiers and prices in the provider documentation.',
    tr: 'Önerilen Anthropic kayıtları: claude-sonnet-5-5 (2 / 10 USD, taslak ve sentez için varsayılan), claude-opus-5-5 (4 / 20 USD, en yüksek kalite) ve claude-haiku-5-5 (0,10 / 0,50 USD, ucuz, kısa işler). Güncel model kimliklerini ve fiyatları sağlayıcı belgelerinden doğrulayın.',
  },
};

export function modelRecommendation(use: ModelUse, language: string): string {
  return language === 'tr' ? ADVICE[use].tr : ADVICE[use].en;
}
