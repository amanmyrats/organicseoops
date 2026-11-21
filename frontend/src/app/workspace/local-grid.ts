// C18.2: strict readers, display helpers and the Turkish text for the Maps grid page. The numbers themselves are scored by the
// backend (`jobs/local_grid.py`, method local-grid-rank-v1); this module only validates and arranges what it returned.

export const GRID_RUN_METHOD = 'dataforseo-google-maps-grid-v1';
export const GRID_SCORE_METHOD = 'local-grid-rank-v1';
export const RANK_CAP = 20;
export type Bucket = 'good' | 'average' | 'poor';
export type Competitor = { rank: number; title: string | null; place_id: string | null; domain: string | null; rating: number | null; votes: number | null };
export type PointScore = { index: number; rank: number; listed: boolean; reported_rank: number | null; bucket: Bucket; competitors: Competitor[] };
export type GridPoint = { index: number; row: number; col: number; latitude: string; longitude: string; state: string };
export type PlaceTally = { title: string | null; place_id: string | null; domain: string | null; points: number; average_rank: string };
export type Evidence = {
  method: string; keyword: string; language_code: string; collected_at: string; stop_reason: string | null;
  grid: { size: number; spacing_km: string; zoom: number; center_latitude: string; center_longitude: string; points: GridPoint[] };
  points_total: number; points_attempted: number; points_not_attempted: number; estimated_total_usd: string; reported_cost_usd: string | null;
  scoring: { method: string; points_scored: number; points_failed: number; average_rank: string | null; listed_points: number;
    buckets: Record<Bucket, number>; points: PointScore[]; competitors: PlaceTally[]; target: { place_ids: string[]; domain: string | null } };
};
export type Selection = { keyword: string; language_code: string; max_cost_usd: string;
  grid: { center_latitude: string; center_longitude: string; size: number; spacing_km: string }; target: { place_ids: string[]; domain: string | null } };
export type GridJob = { id: number; project_id: number; status: string; request_key: string; selection: Selection; source_current: boolean;
  created_at: string; error_category: string; cancel_requested: boolean; points_attempted: number; reported_cost_usd: string | null; evidence: Evidence | null };
export type Capabilities = { provider: string; revision: number; price_per_request_usd: string; price_status: string; reviewed_until: string;
  hard_provider_cost_cap: boolean; grid_sizes: number[]; spacing_km: { min: string; max: string }; languages: { code: string; label: string }[] };
export type GridPage = { project_id: number; method: string; can_manage: boolean; can_collect: boolean; capabilities: Capabilities | null;
  methodology: Record<string, string>; jobs: GridJob[]; next_before: number | null; live_verified: boolean; automatic_repeat: boolean; rank_meaning: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = 500): value is string => typeof value === 'string' && value.length <= max;
const isNullableText = (value: unknown, max = 500): value is string | null => value === null || isText(value, max);
const isCount = (value: unknown, max = 1_000_000): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
const isId = (value: unknown): value is number => isCount(value, Number.MAX_SAFE_INTEGER) && (value as number) > 0;
const isNumberOrNull = (value: unknown): boolean => value === null || typeof value === 'number' && Number.isFinite(value);
const isDecimalText = (value: unknown): value is string => typeof value === 'string' && /^-?\d{1,12}(\.\d{1,8})?$/.test(value);
const fail = (): never => { throw new Error('invalid'); };

function readCompetitor(value: unknown): Competitor {
  if (!isObject(value) || !isCount(value['rank'], 700) || !isNullableText(value['title'], 200) || !isNullableText(value['place_id'], 255)
    || !isNullableText(value['domain'], 253) || !isNumberOrNull(value['rating']) || !isNumberOrNull(value['votes'])) return fail();
  return value as unknown as Competitor;
}

function readPointScore(value: unknown): PointScore {
  if (!isObject(value) || !isCount(value['index'], 48) || !isCount(value['rank'], RANK_CAP + 1) || (value['rank'] as number) < 1
    || typeof value['listed'] !== 'boolean' || !(value['reported_rank'] === null || isCount(value['reported_rank'], 700))
    || !['good', 'average', 'poor'].includes(value['bucket'] as string) || !Array.isArray(value['competitors']) || value['competitors'].length > 3) return fail();
  value['competitors'].forEach(readCompetitor);
  return value as unknown as PointScore;
}

export function readEvidence(value: unknown): Evidence {
  if (!isObject(value) || value['method'] !== GRID_RUN_METHOD || !isText(value['keyword'], 200) || !isText(value['language_code'], 12)
    || !isText(value['collected_at'], 64) || !isNullableText(value['stop_reason'], 64) || !isObject(value['grid']) || !isObject(value['scoring'])
    || !isCount(value['points_total'], 49) || !isCount(value['points_attempted'], 49) || !isCount(value['points_not_attempted'], 49)
    || !isDecimalText(value['estimated_total_usd']) || !(value['reported_cost_usd'] === null || isDecimalText(value['reported_cost_usd']))) return fail();
  const grid = value['grid'], scoring = value['scoring'];
  const size = grid['size'];
  if (![3, 5, 7].includes(size as number) || !isDecimalText(grid['spacing_km']) || !isCount(grid['zoom'], 21)
    || !isDecimalText(grid['center_latitude']) || !isDecimalText(grid['center_longitude']) || !Array.isArray(grid['points'])
    || grid['points'].length !== (size as number) ** 2) return fail();
  grid['points'].forEach((point, position) => {
    if (!isObject(point) || point['index'] !== position || !isCount(point['row'], 6) || !isCount(point['col'], 6)
      || point['row'] !== Math.floor(position / (size as number)) || point['col'] !== position % (size as number)
      || !isDecimalText(point['latitude']) || !isDecimalText(point['longitude']) || !isText(point['state'], 64)) fail();
  });
  const buckets = scoring['buckets'];
  if (scoring['method'] !== GRID_SCORE_METHOD || !isCount(scoring['points_scored'], 49) || !isCount(scoring['points_failed'], 49)
    || !(scoring['average_rank'] === null || isDecimalText(scoring['average_rank'])) || !isCount(scoring['listed_points'], 49)
    || !isObject(buckets) || !['good', 'average', 'poor'].every((name) => isCount(buckets[name], 49))
    || !Array.isArray(scoring['points']) || scoring['points'].length > 49 || !Array.isArray(scoring['competitors']) || scoring['competitors'].length > 10
    || !isObject(scoring['target']) || !Array.isArray(scoring['target']['place_ids']) || !scoring['target']['place_ids'].every((id) => isText(id, 255))
    || !isNullableText(scoring['target']['domain'], 253)) return fail();
  scoring['points'].forEach(readPointScore);
  scoring['competitors'].forEach((row) => {
    if (!isObject(row) || !isNullableText(row['title'], 200) || !isNullableText(row['place_id'], 255) || !isNullableText(row['domain'], 253)
      || !isCount(row['points'], 49) || !isDecimalText(row['average_rank'])) fail();
  });
  return value as unknown as Evidence;
}

function readSelection(value: unknown): Selection {
  if (!isObject(value) || !isText(value['keyword'], 200) || !isText(value['language_code'], 12) || !isDecimalText(value['max_cost_usd'])
    || !isObject(value['grid']) || !isObject(value['target']) || !Array.isArray(value['target']['place_ids'])
    || !value['target']['place_ids'].every((id) => isText(id, 255)) || !isNullableText(value['target']['domain'], 253)
    || ![3, 5, 7].includes(value['grid']['size'] as number) || !isDecimalText(value['grid']['spacing_km'])
    || !isDecimalText(value['grid']['center_latitude']) || !isDecimalText(value['grid']['center_longitude'])) return fail();
  return value as unknown as Selection;
}

export function readJob(value: unknown, projectId: number): GridJob {
  if (!isObject(value) || !isId(value['id']) || value['project_id'] !== projectId || !isText(value['status'], 32) || !isText(value['request_key'], 64)
    || !isText(value['created_at'], 64) || !isText(value['error_category'], 64) || typeof value['source_current'] !== 'boolean'
    || typeof value['cancel_requested'] !== 'boolean' || !isCount(value['points_attempted'], 49)
    || !(value['reported_cost_usd'] === null || isDecimalText(value['reported_cost_usd']))) return fail();
  readSelection(value['selection']);
  if (value['evidence'] !== null) {
    if (value['source_current'] !== true) return fail();
    readEvidence(value['evidence']);
  }
  return value as unknown as GridJob;
}

export function readPage(value: unknown, projectId: number): GridPage {
  if (!isObject(value) || value['project_id'] !== projectId || value['method'] !== GRID_RUN_METHOD || typeof value['can_manage'] !== 'boolean'
    || typeof value['can_collect'] !== 'boolean' || !isObject(value['methodology']) || !Object.values(value['methodology']).every((text) => isText(text, 1000))
    || !Array.isArray(value['jobs']) || value['jobs'].length > 20 || !(value['next_before'] === null || isId(value['next_before']))
    || value['automatic_repeat'] !== false || typeof value['live_verified'] !== 'boolean' || !isText(value['rank_meaning'], 200)) return fail();
  value['jobs'].forEach((job) => readJob(job, projectId));
  const capability = value['capabilities'];
  if (capability !== null) {
    if (!isObject(capability) || capability['provider'] !== 'dataforseo' || !isId(capability['revision']) || !isDecimalText(capability['price_per_request_usd'])
      || capability['price_status'] !== 'pending_confirmation' || !isText(capability['reviewed_until'], 64) || capability['hard_provider_cost_cap'] !== false
      || !Array.isArray(capability['grid_sizes']) || !capability['grid_sizes'].every((size) => [3, 5, 7].includes(size))
      || !isObject(capability['spacing_km']) || !isDecimalText(capability['spacing_km']['min']) || !isDecimalText(capability['spacing_km']['max'])
      || !Array.isArray(capability['languages']) || capability['languages'].length > 100
      || !capability['languages'].every((item) => isObject(item) && isText(item['code'], 12) && isText(item['label'], 100))) return fail();
  }
  return value as unknown as GridPage;
}

/** Rank text for a cell: the exact position up to 20, otherwise "20+" (beyond the first 20 or not listed). */
export function rankText(rank: number): string {
  return rank > RANK_CAP ? `${RANK_CAP}+` : String(rank);
}

export type CellState = Bucket | 'failed' | 'not_attempted';
export type Cell = { point: GridPoint; score: PointScore | null; state: CellState; text: string };

/** Rows of cells, north row first, from stored evidence only (no recomputation of ranks). */
export function mapRows(evidence: Evidence): Cell[][] {
  const scores = new Map(evidence.scoring.points.map((score) => [score.index, score]));
  const size = evidence.grid.size, rows: Cell[][] = [];
  for (const point of evidence.grid.points) {
    const score = scores.get(point.index) ?? null;
    const state: CellState = score ? score.bucket : point.state === 'not_attempted' ? 'not_attempted' : 'failed';
    (rows[point.row] ??= new Array<Cell>(size))[point.col] = { point, score, state, text: score ? rankText(score.rank) : '–' };
  }
  return rows;
}

export type Change = { index: number; row: number; col: number; before: number | null; after: number | null; delta: number | null };
export type Comparison = { averageBefore: number | null; averageAfter: number | null; averageDelta: number | null; changes: Change[];
  improved: number; worsened: number; unchanged: number; incomparable: number };

/** Two stored runs of the same grid. Rank 1 is best, so a negative delta is an improvement. Null when the grids differ. */
export function compareRuns(before: Evidence, after: Evidence): Comparison | null {
  const a = before.grid, b = after.grid;
  if (a.size !== b.size || a.spacing_km !== b.spacing_km || a.center_latitude !== b.center_latitude || a.center_longitude !== b.center_longitude) return null;
  const earlier = new Map(before.scoring.points.map((score) => [score.index, score.rank]));
  const later = new Map(after.scoring.points.map((score) => [score.index, score.rank]));
  const changes = a.points.map((point): Change => {
    const from = earlier.get(point.index) ?? null, to = later.get(point.index) ?? null;
    return { index: point.index, row: point.row, col: point.col, before: from, after: to, delta: from !== null && to !== null ? to - from : null };
  });
  const compared = changes.filter((change) => change.delta !== null);
  const averageBefore = before.scoring.average_rank === null ? null : Number(before.scoring.average_rank);
  const averageAfter = after.scoring.average_rank === null ? null : Number(after.scoring.average_rank);
  return { averageBefore, averageAfter,
    averageDelta: averageBefore !== null && averageAfter !== null ? Math.round((averageAfter - averageBefore) * 100) / 100 : null,
    changes, improved: compared.filter((change) => change.delta! < 0).length, worsened: compared.filter((change) => change.delta! > 0).length,
    unchanged: compared.filter((change) => change.delta === 0).length, incomparable: changes.length - compared.length };
}

/** Reserved exposure for a run: one request per point at the operator's per-request price, in micro-dollars to avoid float drift. */
export function estimateTotal(size: number, price: string): string | null {
  if (!isDecimalText(price) || ![3, 5, 7].includes(size)) return null;
  const [whole, fraction = ''] = price.split('.');
  const micros = BigInt(whole + fraction.padEnd(6, '0').slice(0, 6)) * BigInt(size * size);
  const digits = micros.toString().padStart(7, '0');
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

export const STOP_TEXT: Record<string, string> = {
  budget_cap_reached: 'The run stopped before a request that would pass its reserved cost limit.',
  run_time_limit: 'The run stopped at its time limit.', run_interrupted: 'The run was interrupted; the points already collected are kept.',
  request_outcome_unknown: 'A request’s outcome is unknown, so Maps runs were switched off until an operator reviews them.',
  provider_cost_unknown: 'The provider did not report a cost, so Maps runs were switched off until an operator reviews them.',
  reported_cost_exceeded_estimate: 'The provider reported more than the entered price, so paid provider capabilities were switched off.',
  malformed_response: 'The provider response format was not recognised, so the run stopped.', selection_changed: 'The configuration changed during the run.',
  actor_or_source_revoked: 'Access or the configuration was revoked during the run.', quota_limited: 'The provider reported a quota limit.',
  authorization_unavailable: 'The provider rejected the credentials.', some_points_failed: 'Some points failed and are left out of the average.',
  cancelled: 'The run was cancelled.',
};

export const localGridTurkish: Readonly<Record<string, string>> = {
  'Map grid rankings': 'Harita ızgarası sıralamaları', 'Return to project dashboard': 'Proje panosuna dön',
  'See where one business appears in Google Maps results across a grid of nearby points, for one keyword.': 'Bir işletmenin Google Haritalar sonuçlarında, tek bir anahtar kelime için çevredeki ızgara noktalarında nerede göründüğünü görün.',
  'Loading current private project access and Maps grid history.': 'Güncel özel proje erişimi ve Haritalar ızgarası geçmişi yükleniyor.',
  'Maps grid history could not be loaded. Refresh current project access.': 'Haritalar ızgarası geçmişi yüklenemedi. Güncel proje erişimini yenileyin.',
  'Retry': 'Yeniden dene',
  'Provider positions, not real searcher locations': 'Sağlayıcı konumları; gerçek arama yapanların konumları değil',
  'Ranks are Google Maps positions reported by DataForSEO for approximate grid points. They are not real searcher locations, search demand or a guarantee of what any person sees. Results change between runs.': 'Sıralar, DataForSEO’nun yaklaşık ızgara noktaları için bildirdiği Google Haritalar konumlarıdır. Gerçek arama yapanların konumları, arama talebi veya herhangi bir kişinin göreceği sonucun garantisi değildir. Sonuçlar çalıştırmalar arasında değişir.',
  'Run a new grid': 'Yeni ızgara çalıştır', 'Keyword': 'Anahtar kelime', 'Language': 'Dil', 'Choose a language': 'Bir dil seçin',
  'Centre latitude': 'Merkez enlemi', 'Centre longitude': 'Merkez boylamı', 'Grid size': 'Izgara boyutu',
  'points per side': 'kenar başına nokta', 'Spacing between points, km': 'Noktalar arası mesafe, km',
  'Business place IDs (optional, one per line)': 'İşletme yer kimlikleri (isteğe bağlı, her satıra bir tane)',
  'Business website hostname (optional)': 'İşletme web sitesi alan adı (isteğe bağlı)',
  'Enter at least one place ID or a hostname so the business can be found in the results.': 'İşletmenin sonuçlarda bulunabilmesi için en az bir yer kimliği veya alan adı girin.',
  'Reserved cost limit, USD': 'Ayrılan maliyet sınırı, USD',
  'Estimated cost for this grid': 'Bu ızgara için tahmini maliyet', 'requests': 'istek', 'per request': 'istek başına',
  'The per-request price is entered by the operator and is pending confirmation. Reported charges can differ, and this is not a provider-enforced spending cap. Price review ends': 'İstek başına fiyatı işletmeci girer ve onay beklemektedir. Bildirilen ücretler farklı olabilir ve bu, sağlayıcının uyguladığı bir harcama üst sınırı değildir. Fiyat incelemesinin bitişi:',
  'I authorize sending this keyword and these coordinates to DataForSEO and accept the estimated paid cost. Actual charges can differ.': 'Bu anahtar kelimenin ve koordinatların DataForSEO’ya gönderilmesine izin veriyorum ve tahmini ücretli maliyeti kabul ediyorum. Gerçek ücretler farklı olabilir.',
  'Run the grid': 'Izgarayı çalıştır', 'Starting…': 'Başlatılıyor…',
  'A run is one paid request per point and never repeats on its own. A run cannot start while another paid provider job is unfinished.': 'Bir çalıştırma, nokta başına bir ücretli istektir ve kendiliğinden tekrarlanmaz. Başka bir ücretli sağlayıcı işi bitmeden yeni çalıştırma başlatılamaz.',
  'Paid grid runs are not available yet. An operator must enable Maps grid runs and enter a reviewed price in the protected staff interface.': 'Ücretli ızgara çalıştırmaları henüz kullanılamıyor. Bir işletmecinin korumalı personel arayüzünde Haritalar ızgarası çalıştırmalarını etkinleştirmesi ve incelenmiş bir fiyat girmesi gerekir.',
  'Running a grid needs current manager access and an active organization allowance. Earlier results stay visible to every reader.': 'Izgara çalıştırmak için güncel yönetici erişimi ve etkin kuruluş kullanım hakkı gerekir. Önceki sonuçlar tüm okuyuculara açık kalır.',
  'Earlier runs': 'Önceki çalıştırmalar', 'No grid runs yet.': 'Henüz ızgara çalıştırması yok.',
  'Run the first grid above to see a map of ranks here.': 'Burada sıra haritasını görmek için yukarıdan ilk ızgarayı çalıştırın.',
  'View map': 'Haritayı gör', 'Cancel run': 'Çalıştırmayı iptal et', 'Older runs': 'Daha eski çalıştırmalar', 'Refresh': 'Yenile',
  'Cancellation requested. A request already sent can still be charged.': 'İptal istendi. Gönderilmiş bir istek yine de ücretlendirilebilir.',
  'The configuration changed since this run, so its map is withheld.': 'Bu çalıştırmadan sonra yapılandırma değiştiği için haritası gösterilmiyor.',
  'points collected': 'nokta toplandı', 'reported cost USD': 'bildirilen maliyet USD', 'unknown': 'bilinmiyor',
  'queued': 'kuyrukta', 'running': 'çalışıyor', 'succeeded': 'başarılı', 'partially_succeeded': 'kısmen başarılı', 'failed': 'başarısız', 'cancelled': 'iptal edildi',
  'Rank map': 'Sıra haritası', 'North is at the top. Each cell is one grid point; the number is the business’s Maps position there.': 'Kuzey üsttedir. Her hücre bir ızgara noktasıdır; sayı, işletmenin orada Haritalar’daki konumudur.',
  'Row': 'Satır', 'Column': 'Sütun', 'Rank at each grid point': 'Her ızgara noktasındaki sıra',
  'Good, rank 1 to 3': 'İyi, 1–3. sıra', 'Average, rank 4 to 10': 'Orta, 4–10. sıra', 'Poor, rank 11 or beyond, or not listed': 'Zayıf, 11. sıra ve ötesi veya listede yok',
  'Not collected': 'Toplanmadı', 'good': 'iyi', 'average': 'orta', 'poor': 'zayıf', 'failed point': 'başarısız nokta', 'not attempted': 'denenmedi',
  'Point': 'Nokta', 'rank': 'sıra', 'beyond the first 20 or not listed': 'ilk 20’nin ötesinde veya listede yok',
  'Average rank': 'Ortalama sıra', 'Points listed': 'Listelenen nokta', 'Good points': 'İyi noktalar', 'Average points': 'Orta noktalar', 'Poor points': 'Zayıf noktalar',
  'Points failed or not collected': 'Başarısız veya toplanmayan noktalar', 'of': '/',
  'Text summary': 'Metin özeti', 'Keyword searched': 'Aranan anahtar kelime', 'Collected': 'Toplanma zamanı', 'Provider-reported cost USD': 'Sağlayıcının bildirdiği maliyet USD',
  'Top competing places': 'En çok görünen rakip yerler', 'Competing places seen at the most grid points': 'En çok ızgara noktasında görülen rakip yerler',
  'Place': 'Yer', 'Seen at points': 'Görüldüğü nokta', 'Average position there': 'Oradaki ortalama konum', 'No competing places were returned.': 'Rakip yer dönmedi.',
  'Top places at each point': 'Her noktadaki en iyi yerler', 'Show the three best-ranked other places at every point': 'Her noktada sıralamada en üstteki diğer üç yeri göster',
  'No other places returned for this point.': 'Bu nokta için başka yer dönmedi.', 'No map is available for this run.': 'Bu çalıştırma için harita yok.',
  'Compare with an earlier run': 'Önceki bir çalıştırmayla karşılaştır', 'Choose a run to compare': 'Karşılaştırılacak çalıştırmayı seçin',
  'Only completed runs with the same centre, size and spacing can be compared.': 'Yalnızca aynı merkez, boyut ve mesafeye sahip tamamlanmış çalıştırmalar karşılaştırılabilir.',
  'These two runs used different grids, so they cannot be compared point by point.': 'Bu iki çalıştırma farklı ızgaralar kullandığı için nokta nokta karşılaştırılamaz.',
  'Rank 1 is best, so a lower number is an improvement. Provider results change between runs, so a difference is not proof that your work caused it.': '1. sıra en iyisidir; bu yüzden daha düşük sayı iyileşmedir. Sağlayıcı sonuçları çalıştırmalar arasında değişir; bir fark, sizin çalışmanızın nedeni olduğunu kanıtlamaz.',
  'Change in average rank': 'Ortalama sıradaki değişim', 'Improved points': 'İyileşen noktalar', 'Worsened points': 'Kötüleşen noktalar',
  'Unchanged points': 'Değişmeyen noktalar', 'Points not comparable': 'Karşılaştırılamayan noktalar', 'Earlier': 'Önceki', 'Later': 'Sonraki',
  'Change at each grid point': 'Her ızgara noktasındaki değişim', 'improved': 'iyileşti', 'worsened': 'kötüleşti', 'no change': 'değişmedi', 'not comparable': 'karşılaştırılamaz',
  'Loading the comparison.': 'Karşılaştırma yükleniyor.', 'The comparison could not be loaded.': 'Karşılaştırma yüklenemedi.',
  'How these numbers are made': 'Bu sayılar nasıl üretilir', 'Method local-grid-rank-v1. Provider definitions:': 'Yöntem local-grid-rank-v1. Sağlayıcı tanımları:',
  'average_rank': 'Ortalama sıra', 'buckets': 'Gruplar', 'competitors': 'Rakipler', 'coverage': 'Kapsam',
  'Mean of each successful point\'s rank, where a position beyond 20 or a missing listing counts as 21. Failed points are left out and counted.': 'Başarılı her noktanın sırasının ortalaması; 20’nin ötesindeki konum veya eksik listeleme 21 sayılır. Başarısız noktalar dışarıda bırakılır ve sayılır.',
  'Per point: good = rank 1-3, average = rank 4-10, poor = rank 11 or beyond, including not listed.': 'Nokta başına: iyi = 1–3. sıra, orta = 4–10. sıra, zayıf = 11. sıra ve ötesi, listede yok dahil.',
  'Per point the three best-ranked other places; overall the places seen at the most points. Provider-reported, may change between runs.': 'Nokta başına sıralamada en üstteki diğer üç yer; genel olarak en çok noktada görülen yerler. Sağlayıcı bildirimidir, çalıştırmalar arasında değişebilir.',
  'One keyword, one provider and one device. Grid points are approximate search origins, not real searcher locations.': 'Tek anahtar kelime, tek sağlayıcı ve tek cihaz. Izgara noktaları yaklaşık arama başlangıç noktalarıdır, gerçek arama yapanların konumları değildir.',
  'The run stopped before a request that would pass its reserved cost limit.': 'Çalıştırma, ayrılan maliyet sınırını aşacak bir istekten önce durdu.',
  'The run stopped at its time limit.': 'Çalıştırma süre sınırında durdu.', 'The run was interrupted; the points already collected are kept.': 'Çalıştırma kesildi; toplanmış noktalar korunur.',
  'A request’s outcome is unknown, so Maps runs were switched off until an operator reviews them.': 'Bir isteğin sonucu bilinmiyor; bu yüzden bir işletmeci inceleyene kadar Haritalar çalıştırmaları kapatıldı.',
  'The provider did not report a cost, so Maps runs were switched off until an operator reviews them.': 'Sağlayıcı maliyet bildirmedi; bu yüzden bir işletmeci inceleyene kadar Haritalar çalıştırmaları kapatıldı.',
  'The provider reported more than the entered price, so paid provider capabilities were switched off.': 'Sağlayıcı girilen fiyattan fazlasını bildirdi; bu yüzden ücretli sağlayıcı yetenekleri kapatıldı.',
  'The provider response format was not recognised, so the run stopped.': 'Sağlayıcı yanıt biçimi tanınmadı; bu yüzden çalıştırma durdu.', 'The configuration changed during the run.': 'Çalıştırma sırasında yapılandırma değişti.',
  'Access or the configuration was revoked during the run.': 'Çalıştırma sırasında erişim veya yapılandırma iptal edildi.', 'The provider reported a quota limit.': 'Sağlayıcı bir kota sınırı bildirdi.',
  'The provider rejected the credentials.': 'Sağlayıcı kimlik bilgilerini reddetti.', 'Some points failed and are left out of the average.': 'Bazı noktalar başarısız oldu ve ortalamanın dışında bırakıldı.',
  'The run was cancelled.': 'Çalıştırma iptal edildi.',
  'Grid run recorded. It can take a few minutes; refresh to see progress. Nothing is repeated automatically.': 'Izgara çalıştırması kaydedildi. Birkaç dakika sürebilir; ilerlemeyi görmek için yenileyin. Hiçbir şey kendiliğinden tekrarlanmaz.',
  'The run was not confirmed. Look the history up before submitting again: sending the same unchanged form keeps its request key, so it cannot be charged twice.': 'Çalıştırma doğrulanmadı. Yeniden göndermeden önce geçmişe bakın: aynı değişmemiş formu göndermek istek anahtarını korur, bu yüzden iki kez ücretlendirilemez.',
  'The run could not be cancelled. Refresh its status.': 'Çalıştırma iptal edilemedi. Durumunu yenileyin.', 'The run could not be loaded. Refresh current access.': 'Çalıştırma yüklenemedi. Güncel erişimi yenileyin.',
  'Enter a keyword of up to 200 characters without : % or +.': 'En fazla 200 karakterlik, : % veya + içermeyen bir anahtar kelime girin.',
  'Enter a latitude between -80 and 80 and a longitude between -180 and 180.': '-80 ile 80 arasında bir enlem ve -180 ile 180 arasında bir boylam girin.',
  'Choose a spacing within the allowed range.': 'İzin verilen aralıkta bir mesafe seçin.', 'Enter a hostname such as example.com, without https:// or a path.': 'https:// veya yol olmadan example.com gibi bir alan adı girin.',
  'Enter a cost limit that covers at least the estimated cost.': 'En az tahmini maliyeti karşılayan bir maliyet sınırı girin.',
  'Private data cleared while hidden. Refresh access to continue.': 'Ekran gizlenirken özel veriler temizlendi. Devam etmek için erişimi yenileyin.',
};
