/** Shared by the Site health page and its custom-issue list (C01.5c2). */
export type History = (number | null)[];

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
