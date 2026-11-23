import { SummaryRow, trendCell } from './data-summary';

/** Shared by the Site health page and its custom-issue list (C01.5c2). */
export type History = (number | null)[];

/**
 * C24.1b2 (D435: one page-level data summary per list, not a table per row): one row per series, one column per
 * crawl (oldest first, labelled by the page from `score_history`), then a trend cell. The rows' histories come from
 * the same crawls as the score history; when a length differs the columns could be mislabelled, so there is no table.
 * A `lowerBound` series (the crawl on screen's count is a lower bound) shows "at least" on its last cell and no trend.
 */
export function historyTable(crawls: readonly string[],
  series: readonly { name: string; history: History; lang?: string; lowerBound?: boolean }[],
  text: { first: string; trend: string; missing: string; atLeast: string; noTrend: string }, language: 'en' | 'tr'): { columns: string[]; rows: SummaryRow[] } | null {
  if (!series.length || series.some((item) => item.history.length !== crawls.length)) return null;
  const format = new Intl.NumberFormat(language === 'tr' ? 'tr-TR' : 'en-US');
  return { columns: [text.first, ...crawls, text.trend],
    rows: series.map((item) => {
      const cells = item.history.map((value) => value === null ? text.missing : format.format(value));
      const last = item.history.length - 1;
      if (item.lowerBound && item.history[last] !== null) cells[last] = `${text.atLeast} ${cells[last]}`;
      return { label: item.name, lang: item.lang, cells: [...cells, item.lowerBound ? text.noTrend : trendCell(item.history, language)] };
    }) };
}

export const SPARK_WIDTH = 96, SPARK_HEIGHT = 28;

/** Polyline segments for a small trend line; a null value (check not run) breaks the line instead of reading as 0. */
export function sparkline(values: History, max?: number) {
  const known = values.filter((value): value is number => value !== null);
  const top = max ?? Math.max(1, ...known);
  const step = values.length > 1 ? (SPARK_WIDTH - 8) / (values.length - 1) : 0;
  const points = values.map((value, index) => value === null ? null
    : { x: Math.round((values.length > 1 ? 4 + index * step : SPARK_WIDTH / 2) * 10) / 10,
        y: Math.round((SPARK_HEIGHT - 4 - (Math.min(value, top) / top) * (SPARK_HEIGHT - 8)) * 10) / 10 });
  const segments: string[] = [];
  let current: string[] = [];
  for (const point of points) {
    if (point === null) { if (current.length) segments.push(current.join(' ')); current = []; }
    else current.push(`${point.x},${point.y}`);
  }
  if (current.length) segments.push(current.join(' '));
  return { segments, dots: points.filter((point) => point !== null) as { x: number; y: number }[] };
}
