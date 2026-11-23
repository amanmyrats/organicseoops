import { reviewedText } from '../translation-review';
import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import type { Markets, TrackedKeyword } from './project-rank-tracking';
import { trendFacts } from './data-summary';

/** C03.6f `rank_history.keyword_history`: one keyword's sampled periods (oldest first) and draft-PR markers (newest first). */
export type HistoryPoint = { observation_id: number; period_start: string; observed_at: string; in_top_10: boolean; position: number | null;
  landing_url: string | null; gap_before: boolean };
export type HistoryEvent = { kind: string; job_id: number; created_at: string };
export type History = { keyword: { keyword_id: number; keyword: string }; schedule: { cadence: string; interval_days: number; source: string; enabled: boolean };
  current_period_start: string; points: HistoryPoint[]; truncated: boolean; max_points: number; trailing_gap: boolean; events: HistoryEvent[];
  events_truncated: boolean; max_events: number; event_sources: Record<string, string>; rules: Record<string, string>; notes: string[] };
type Row = { kind: 'point'; point: HistoryPoint } | { kind: 'event'; event: HistoryEvent } | { kind: 'gap' } | { kind: 'trailing' };
type Mark = { x: number; y: number; label: string; key: number };
type View = { lines: string[]; dots: Mark[]; misses: Mark[]; gaps: { x: number; width: number }[]; events: Mark[]; rows: Row[]; end: string };

export const HISTORY_NOTES: Record<string, string> = {
  position_is_sampled_rank_group: 'Position is the rank in the sampled returned top 10 for this keyword’s market and device, not a universal rank.',
  not_in_top_10_is_a_sample_not_a_gap: 'A sample in which we were not in the returned top 10 is still a sample: it sits below the dashed line, never at position 11 and never as a gap.',
  one_point_per_period_newest_sample: 'Each period shows one point: the newest sample of that period.',
  gaps_relative_to_current_schedule: 'Samples do not store the schedule they were taken under, so gaps are judged against the current schedule. A cadence change can make older spacing read as a gap or hide one.',
  never_interpolated: 'Nothing is interpolated: a line joins only neighbouring samples in the top 10 with no gap between them.',
  events_are_draft_prs_opened_by_this_app_not_merges_or_deploys: 'Markers are draft pull requests this app opened for the project, not merges or deployments.',
};
export const EVENT_KINDS: Record<string, string> = {
  repository_draft_pr_opened: 'Draft pull request opened by this app on {date} (not a merge or deployment).',
};
const TREND = {
  better: 'Moved up from position {first} (period from {firstAt}) to position {last} (period from {lastAt}). Best position {best}, worst {worst}.',
  worse: 'Moved down from position {first} (period from {firstAt}) to position {last} (period from {lastAt}). Best position {best}, worst {worst}.',
  same: 'Position {first} in the first and the last sample in the top 10 (periods from {firstAt} and {lastAt}). Best position {best}, worst {worst}.',
  outside: '{outside} of {total} samples were not in the returned top 10: they are samples, not gaps, and are left out of this comparison.',
} as const;
const RULE_LABELS: Record<string, string> = { point: 'One point per period', gap_before: 'Gap before a point', trailing_gap: 'Gap after the latest point' };
const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };
// Chart geometry in viewBox units: positions 1–10 from the top, samples not in the top 10 below the dashed line.
const X0 = 40, X1 = 384, MISS_Y = 166;
const y = (position: number) => 12 + (position - 1) * 14;
const ms = (value: string) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);

@Component({
  selector: 'app-rank-tracking-history',
  imports: [RouterLink],
  template: `
    <section class="rth" aria-labelledby="rth-title">
      <h2 id="rth-title" tabindex="-1">{{ t("Rank history") }}</h2>
      <p class="muted">{{ t("One keyword’s sampled positions over time, read from the stored samples. Nothing is requested to show it.") }}</p>
      @if (!keywords().length) {
        <p class="rth-empty">{{ t("No keyword is tracked yet, so there is no rank history.") }}</p>
      } @else {
        <div class="field rth-pick"><label for="rth-keyword">{{ t("Keyword") }}</label>
          <select id="rth-keyword" (change)="pick($any($event.target).value)">
            <option value="" [selected]="selected() === null">{{ t("Choose a keyword") }}</option>
            @for (item of keywords(); track item.keyword_id) {
              <option [value]="item.keyword_id" [selected]="item.keyword_id === selected()">{{ optionText(item) }}</option>
            }
          </select></div>
        @if (error()) { <p role="alert">{{ t(error()) }}</p> }
        @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the rank history.") }}</p> }
        @if (selected() === null && !error()) { <p class="muted">{{ t("Choose a keyword to see its history.") }}</p> }
        @if (data(); as d) {
          <p class="muted">{{ scheduleText(d) }}</p>
          @if (!d.points.length) {
            <p class="rth-empty">{{ t("No sample of this keyword is stored yet. Points appear after its first sample.") }}</p>
          } @else if (view(); as v) {
            <figure class="rth-figure">
              <svg class="rth-chart" viewBox="0 0 400 184" role="img" [attr.aria-label]="fill('Rank history chart: {count} sampled periods. The table below lists the same samples.', { count: d.points.length })">
                @for (position of [1, 5, 10]; track position) {
                  <line class="rth-grid" [attr.x1]="32" [attr.x2]="392" [attr.y1]="yOf(position)" [attr.y2]="yOf(position)" />
                  <text class="rth-axis" x="26" [attr.y]="yOf(position) + 4" text-anchor="end">{{ position }}</text>
                }
                <line class="rth-split" x1="32" x2="392" y1="152" y2="152" />
                @for (gap of v.gaps; track $index) { <rect class="rth-gap" [attr.x]="gap.x" y="6" [attr.width]="gap.width" height="172" /> }
                @for (event of v.events; track event.key) {
                  <line class="rth-event" [attr.x1]="event.x" [attr.x2]="event.x" y1="4" y2="178"><title>{{ event.label }}</title></line>
                }
                @for (line of v.lines; track $index) { <polyline class="rth-line" [attr.points]="line" /> }
                @for (dot of v.dots; track dot.key) { <circle class="rth-dot" [attr.cx]="dot.x" [attr.cy]="dot.y" r="4"><title>{{ dot.label }}</title></circle> }
                @for (miss of v.misses; track miss.key) {
                  <path class="rth-miss" [attr.d]="cross(miss)"><title>{{ miss.label }}</title></path>
                }
              </svg>
              <figcaption class="muted">{{ fill("Time runs left to right by period start, from {start} to {end}. Position 1 is at the top; samples not in the returned top 10 sit below the dashed line.", { start: day(d.points[0].period_start), end: day(v.end) }) }}</figcaption>
            </figure>
            <ul class="rth-legend">
              <li><svg viewBox="0 0 12 12" aria-hidden="true"><circle class="rth-dot" cx="6" cy="6" r="4" /></svg>{{ t("Sampled position") }}</li>
              <li><svg viewBox="0 0 12 12" aria-hidden="true"><path class="rth-miss" d="M2 2 10 10M10 2 2 10" /></svg>{{ t("Not in the returned top 10") }}</li>
              <li><svg viewBox="0 0 12 12" aria-hidden="true"><rect class="rth-gap" x="1" y="1" width="10" height="10" /></svg>{{ t("Gap, relative to the current schedule") }}</li>
              <li><svg viewBox="0 0 12 12" aria-hidden="true"><line class="rth-event" x1="6" x2="6" y1="0" y2="12" /></svg>{{ t("Draft pull request opened by this app") }}</li>
            </ul>
            @if (d.trailing_gap) { <p class="rth-note">{{ fill("No sample since the period from {period}: at least one whole period of the current schedule passed without one.", { period: day(d.points[d.points.length - 1].period_start) }) }}</p> }
            @if (d.truncated) { <p class="rth-note">{{ fill("Showing the newest {count} periods; older samples are not shown.", { count: d.max_points }) }}</p> }
            @if (d.events_truncated) { <p class="rth-note">{{ fill("Only the newest {count} markers are shown; older draft pull requests in this range are not shown.", { count: d.max_events }) }}</p> }
            @else if (!d.events.length) { <p class="muted">{{ t("This app opened no draft pull request for this project since the oldest period shown.") }}</p> }
            <p class="rth-trend">{{ trend() }}</p>
            <div class="table-scroll" role="region" tabindex="0" [attr.aria-label]="t('Samples of the selected keyword, oldest first')">
              <table>
                <caption>{{ t("Samples of the selected keyword, oldest first") }}</caption>
                <thead><tr><th scope="col">{{ t("Period from") }}</th><th scope="col">{{ t("Sampled") }}</th><th scope="col">{{ t("Position") }}</th><th scope="col">{{ t("Landing page") }}</th></tr></thead>
                <tbody>@for (row of v.rows; track $index) {
                  @switch (row.kind) {
                    @case ('point') { @if (row.kind === 'point') {
                      <tr><th scope="row">{{ day(row.point.period_start) }}</th><td>{{ day(row.point.observed_at) }}</td>
                        <td>@if (row.point.position !== null) { <strong>{{ row.point.position }}</strong> } @else { {{ t("Not in the returned top 10") }} }</td>
                        <td>@if (row.point.landing_url) { <span class="rth-url" lang="">{{ row.point.landing_url }}</span> } @else { — }</td></tr>
                    } }
                    @case ('event') { @if (row.kind === 'event') { <tr class="rth-row-note"><td colspan="4">{{ eventText(row.event) }}</td></tr> } }
                    @case ('gap') { <tr class="rth-row-note"><td colspan="4">{{ t("Gap: no sample in at least one period of the current schedule.") }}</td></tr> }
                    @default { <tr class="rth-row-note"><td colspan="4">{{ t("Gap: no sample in the latest completed period of the current schedule.") }}</td></tr> }
                  }
                }</tbody>
              </table>
            </div>
          }
          <p class="muted">{{ t("Markers show draft pull requests this app opened for this project; details are on the") }}
            <a [routerLink]="['/app/repository-analysis', organizationId(), projectId()]">{{ t("Repository observations page") }}</a>.
            @if (d.event_sources['merge'] === 'not_stored' && d.event_sources['deploy'] === 'not_stored') { {{ t("Merges and deployments are not tracked, so a marker never means the site changed.") }} }</p>
          <details class="rth-method">
            <summary>{{ t("How this history is drawn") }}</summary>
            <dl>@for (entry of ruleRows(d.rules); track entry[0]) { <dt>{{ t(ruleLabel(entry[0])) }}</dt><dd lang="en">{{ entry[1] }}</dd> }</dl>
            <ul>@for (note of d.notes; track note) { @if (noteText(note); as text) { <li>{{ t(text) }}</li> } }</ul>
          </details>
        }
      }
    </section>`,
  styles: `
    .rth { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .rth > *, .rth-figure { margin: 0; }
    .rth-pick { max-width: 32rem; margin: 0; } .rth-pick select { width: 100%; }
    .rth-chart { display: block; width: 100%; height: auto; max-height: 20rem; }
    .rth-grid { stroke: var(--color-border); } .rth-split { stroke: var(--color-border-strong); stroke-dasharray: 4 3; }
    .rth-axis { fill: var(--color-text-muted); font-size: 11px; }
    .rth-gap { fill: var(--color-chart-track); opacity: .7; }
    .rth-event { stroke: var(--color-text-muted); stroke-width: 1.5; stroke-dasharray: 2 3; }
    .rth-line { fill: none; stroke: var(--color-chart-1); stroke-width: 2; stroke-linejoin: round; }
    .rth-dot { fill: var(--color-chart-1); stroke: var(--color-surface); stroke-width: 1.5; }
    .rth-miss { fill: none; stroke: var(--color-chart-2); stroke-width: 2.5; stroke-linecap: round; }
    .rth-legend { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); list-style: none; padding: 0; font-size: var(--text-sm); }
    .rth-legend li { display: flex; align-items: center; gap: var(--space-1); } .rth-legend svg { width: .875rem; height: .875rem; }
    .rth-note { padding: var(--space-2) var(--space-3); border-left: 3px solid var(--color-warning-border); background: var(--color-warning-soft); }
    .rth-row-note td { color: var(--color-text-muted); font-style: italic; }
    .rth-url { overflow-wrap: anywhere; }
  `,
})
export class RankTrackingHistory {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  /** A picked keyword was deleted elsewhere: the page reads its keyword list again. */
  readonly changed = output<void>();
  /** C23.1d: the keyword from the page link, applied on the first list when tracked; every change of the pick goes back. */
  readonly linked = input<number | null>(null);
  readonly picked = output<number | null>();
  private linkRead = false;
  readonly selected = signal<number | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly data = signal<History | null>(null);
  readonly view = computed(() => { const data = this.data(); return data?.points.length ? this.build(data) : null; });
  /**
   * C24.1b2: the trend sentence above the samples table. Only samples in the returned top 10 are compared (first and
   * last by period); a sample outside it is a real sample, never a gap, so it is counted apart and left out. A lower
   * position number is higher in the results, so the wording says "moved up"/"moved down", never "rose"/"fell".
   */
  readonly trend = computed(() => {
    const data = this.data();
    if (!data?.points.length) return '';
    const ranked = data.points.filter((point) => point.position !== null);
    const facts = trendFacts(ranked.map((point) => ({ label: this.day(point.period_start), value: point.position })));
    const total = data.points.length, outside = total - ranked.length;
    if (facts.kind === 'empty') return this.fill('No sample of the {count} shown was in the returned top 10.', { count: total });
    const main = facts.kind === 'single'
      ? this.fill('Only one sample was in the returned top 10: position {position} (period from {period}).', { position: facts.value, period: facts.at })
      : this.fill(facts.kind === 'down' ? TREND.better : facts.kind === 'up' ? TREND.worse : TREND.same,
        { first: facts.first, firstAt: facts.firstAt, last: facts.last, lastAt: facts.lastAt, best: facts.min, worst: facts.max });
    return outside ? `${main} ${this.fill(TREND.outside, { outside, total })}` : main;
  });
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    // Every page reload (a saved schedule or keyword change) hands over new keyword objects: read the pick again, since
    // its gaps are judged against the schedule now saved, or drop it when its id is no longer tracked.
    effect(() => {
      const ids = this.keywords().map((item) => item.keyword_id);
      untracked(() => {
        if (!this.linkRead) {
          this.linkRead = true;
          const linked = this.linked();
          // A linked keyword is read like a pick (stored samples only); an untracked id is dropped from the address.
          if (linked !== null) { if (ids.includes(linked)) this.selected.set(linked); else this.picked.emit(null); }
        }
        const current = this.selected();
        if (current === null) return;
        const generation = ++this.generation;
        if (ids.includes(current)) { void this.load(current, generation); return; }
        this.selected.set(null); this.data.set(null); this.loading.set(false); this.picked.emit(null);
      });
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(historyTurkish, text) : text; }
  /** Translates a sentence first, then fills its `{name}` slots. */
  fill(text: string, values: Record<string, string | number>) {
    return Object.entries(values).reduce((result, [key, value]) => result.replace(`{${key}}`, String(value)), this.t(text));
  }

  pick(value: string) {
    const id = Number(value), generation = ++this.generation;
    this.error.set(''); this.data.set(null);
    if (!this.keywords().some((item) => item.keyword_id === id)) { this.selected.set(null); this.loading.set(false); this.picked.emit(null); return; }
    this.selected.set(id); this.picked.emit(id);
    void this.load(id, generation);
  }

  private async load(id: number, generation: number) {
    const project = this.projectId();
    this.loading.set(true);
    try {
      const result = await this.api.projectRankTrackingHistory(this.organizationId(), project, id);
      if (generation !== this.generation || this.destroy.destroyed) return;
      if (result.status === 404) {
        // Clear the pick before the list reloads, so the refreshed list never re-reads the deleted keyword.
        this.selected.set(null); this.picked.emit(null);
        this.error.set('This keyword is no longer tracked. The list has been refreshed.'); this.changed.emit();
        return;
      }
      const data = result.status === 200 ? readHistory(result.body, project, id) : null;
      if (!data) throw new Error();
      this.data.set(data);
    } catch {
      if (generation === this.generation) { this.data.set(null); this.error.set('The rank history is unavailable right now.'); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  private build(data: History): View {
    const points = data.points, last = points[points.length - 1];
    const start = ms(points[0].period_start), end = Math.max(ms(last.period_start), ms(data.current_period_start));
    const x = (value: string) => end > start ? Math.round((X0 + (ms(value) - start) / (end - start) * (X1 - X0)) * 10) / 10 : (X0 + X1) / 2;
    const xs = points.map((point) => x(point.period_start));
    const lines: string[] = [], dots: Mark[] = [], misses: Mark[] = [], gaps: View['gaps'] = [];
    let segment: string[] = [];
    points.forEach((point, index) => {
      const label = point.position !== null
        ? this.fill('Period from {period}: position {position}.', { period: this.day(point.period_start), position: point.position })
        : this.fill('Period from {period}: not in the returned top 10.', { period: this.day(point.period_start) });
      // Join only neighbouring top-10 samples without a gap; a lone sample is still drawn as a dot.
      if (point.position === null || point.gap_before) { if (segment.length > 1) lines.push(segment.join(' ')); segment = []; }
      if (point.gap_before && index) gaps.push({ x: xs[index - 1] + 5, width: Math.max(0, xs[index] - xs[index - 1] - 10) });
      if (point.position !== null) {
        segment.push(`${xs[index]},${y(point.position)}`);
        dots.push({ x: xs[index], y: y(point.position), label, key: point.observation_id });
      } else {
        misses.push({ x: xs[index], y: MISS_Y, label, key: point.observation_id });
      }
    });
    if (segment.length > 1) lines.push(segment.join(' '));
    const lastX = xs[xs.length - 1];
    if (data.trailing_gap && X1 - lastX > 8) gaps.push({ x: lastX + 5, width: X1 + 8 - lastX - 5 });
    // Markers are ordered against when each sample was observed, not its period start.
    const events = [...data.events].sort((a, b) => ms(a.created_at) - ms(b.created_at));
    const marks = events.map((event) => {
      const next = points.findIndex((point) => ms(point.observed_at) > ms(event.created_at));
      const at = next === 0 ? xs[0] - 6 : next > 0 ? (xs[next - 1] + xs[next]) / 2 : lastX >= X1 - 1 ? lastX + 6 : (lastX + X1) / 2;
      return { x: at, y: 0, label: this.eventText(event), key: event.job_id };
    });
    const rows: Row[] = [];
    let pending = 0;
    for (const point of points) {
      if (point.gap_before) rows.push({ kind: 'gap' });
      while (pending < events.length && ms(events[pending].created_at) < ms(point.observed_at)) rows.push({ kind: 'event', event: events[pending++] });
      rows.push({ kind: 'point', point });
    }
    while (pending < events.length) rows.push({ kind: 'event', event: events[pending++] });
    if (data.trailing_gap) rows.push({ kind: 'trailing' });
    return { lines, dots, misses, gaps, events: marks, rows, end: ms(last.period_start) >= ms(data.current_period_start) ? last.period_start : data.current_period_start };
  }

  yOf(position: number) { return y(position); }
  cross(mark: Mark) { return `M${mark.x - 4} ${mark.y - 4} ${mark.x + 4} ${mark.y + 4}M${mark.x + 4} ${mark.y - 4} ${mark.x - 4} ${mark.y + 4}`; }
  eventText(event: HistoryEvent) {
    return this.fill(EVENT_KINDS[event.kind] ?? 'A change marker this page does not describe yet, {date}.', { date: this.day(event.created_at) });
  }
  scheduleText(data: History) {
    const days = data.schedule.interval_days;
    const text = data.schedule.source === 'default'
      ? this.fill('No schedule is saved, so gaps are judged against the default schedule: one sample every {days} days.', { days })
      : days === 1 ? this.t('Gaps are judged against the current schedule: one sample a day.')
        : this.fill('Gaps are judged against the current schedule: one sample every {days} days.', { days });
    return data.schedule.source !== 'default' && !data.schedule.enabled ? `${text} ${this.t('Scheduled sampling is off right now.')}` : text;
  }
  optionText(item: TrackedKeyword) {
    const markets = this.markets();
    const location = markets?.locations[String(item.location_code)], language = markets?.languages[item.language_code];
    return `${item.keyword} · ${location ?? `${this.t('location')} ${item.location_code}`} · ${language ?? item.language_code} · ${this.t(DEVICES[item.device] ?? item.device)}`;
  }
  ruleRows(rules: Record<string, string>) { return Object.entries(rules); }
  ruleLabel(key: string) { return RULE_LABELS[key] ?? 'Rule'; }
  noteText(code: string) { return HISTORY_NOTES[code] ?? null; }
  day(value: string) {
    const date = new Date(ms(value));
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isText = (value: unknown): value is string => typeof value === 'string';
const isDate = (value: unknown) => isText(value) && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(ms(value));
const isStamp = (value: unknown) => isText(value) && !Number.isNaN(Date.parse(value));
const isTexts = (value: unknown) => isRecord(value) && Object.values(value).every(isText);

function isPoint(value: unknown): value is HistoryPoint {
  if (!isRecord(value) || !isId(value['observation_id']) || !isDate(value['period_start']) || !isStamp(value['observed_at'])
    || typeof value['in_top_10'] !== 'boolean' || typeof value['gap_before'] !== 'boolean'
    || !(value['landing_url'] === null || isText(value['landing_url']))) return false;
  const position = value['position'];
  // A sample not in the returned top 10 has no position; one in it has a position from 1 to 10.
  return value['in_top_10'] ? Number.isSafeInteger(position) && (position as number) >= 1 && (position as number) <= 10 : position === null;
}

const isEvent = (value: unknown): value is HistoryEvent =>
  isRecord(value) && isText(value['kind']) && isId(value['job_id']) && isStamp(value['created_at']);

/** The history of the picked keyword in this project; a malformed body is rejected whole. Unknown event kinds and
 * note codes are tolerated (a generic label, or left out). */
export function readHistory(body: Record<string, unknown>, project: number, keywordId: number): History | null {
  const keyword = body['keyword'], schedule = body['schedule'], points = body['points'], events = body['events'];
  if (body['project_id'] !== project || body['method'] !== 'rank-history-v1' || !isRecord(keyword) || keyword['keyword_id'] !== keywordId
    || !isText(keyword['keyword']) || !isRecord(schedule) || !isText(schedule['cadence']) || !isId(schedule['interval_days'])
    || !isText(schedule['source']) || typeof schedule['enabled'] !== 'boolean' || !isDate(body['current_period_start'])
    || !isId(body['max_points']) || !Array.isArray(points) || points.length > (body['max_points'] as number) || !points.every(isPoint)
    || typeof body['truncated'] !== 'boolean' || typeof body['trailing_gap'] !== 'boolean' || !isId(body['max_events'])
    || !Array.isArray(events) || events.length > (body['max_events'] as number) || !events.every(isEvent)
    || typeof body['events_truncated'] !== 'boolean' || !isTexts(body['event_sources']) || !isTexts(body['rules'])
    || !Array.isArray(body['notes']) || !body['notes'].every(isText)) return null;
  // Points are served oldest first, one per period.
  if (points.some((point, index) => index > 0 && ms(point.period_start) <= ms(points[index - 1].period_start))) return null;
  return body as unknown as History;
}

export const historyTurkish: Readonly<Record<string, string>> = {
  'Rank history': 'Sıralama geçmişi',
  'One keyword’s sampled positions over time, read from the stored samples. Nothing is requested to show it.': 'Tek bir anahtar kelimenin zaman içindeki örneklenmiş konumları; kayıtlı örneklerden okunur. Bunu göstermek için hiçbir istek yapılmaz.',
  'No keyword is tracked yet, so there is no rank history.': 'Henüz takip edilen anahtar kelime yok; bu yüzden sıralama geçmişi de yok.',
  'Keyword': 'Anahtar kelime',
  'Choose a keyword': 'Bir anahtar kelime seçin',
  'Loading the rank history.': 'Sıralama geçmişi yükleniyor.',
  'Choose a keyword to see its history.': 'Geçmişini görmek için bir anahtar kelime seçin.',
  'This keyword is no longer tracked. The list has been refreshed.': 'Bu anahtar kelime artık takip edilmiyor. Liste yenilendi.',
  'The rank history is unavailable right now.': 'Sıralama geçmişi şu anda kullanılamıyor.',
  'No sample of this keyword is stored yet. Points appear after its first sample.': 'Bu anahtar kelimenin henüz kayıtlı bir örneği yok. Noktalar ilk örnekten sonra görünür.',
  'Rank history chart: {count} sampled periods. The table below lists the same samples.': 'Sıralama geçmişi grafiği: örneklenmiş {count} dönem. Aşağıdaki tablo aynı örnekleri listeler.',
  'Time runs left to right by period start, from {start} to {end}. Position 1 is at the top; samples not in the returned top 10 sit below the dashed line.': 'Zaman, dönem başlangıcına göre soldan sağa ilerler: {start} – {end}. 1. konum en üsttedir; dönen ilk 10’da olmayan örnekler kesikli çizginin altında yer alır.',
  'Sampled position': 'Örneklenmiş konum',
  'Not in the returned top 10': 'Dönen ilk 10’da değil',
  'Gap, relative to the current schedule': 'Mevcut takvime göre boşluk',
  'Draft pull request opened by this app': 'Bu uygulamanın açtığı taslak çekme isteği',
  'No sample since the period from {period}: at least one whole period of the current schedule passed without one.': '{period} başlangıçlı dönemden beri örnek yok: mevcut takvimin en az bir tam dönemi örneksiz geçti.',
  'Showing the newest {count} periods; older samples are not shown.': 'En yeni {count} dönem gösteriliyor; daha eski örnekler gösterilmiyor.',
  'Only the newest {count} markers are shown; older draft pull requests in this range are not shown.': 'Yalnızca en yeni {count} işaret gösteriliyor; bu aralıktaki daha eski taslak çekme istekleri gösterilmiyor.',
  'This app opened no draft pull request for this project since the oldest period shown.': 'Bu uygulama, gösterilen en eski dönemden beri bu proje için taslak çekme isteği açmadı.',
  'Samples of the selected keyword, oldest first': 'Seçilen anahtar kelimenin örnekleri, en eskiden başlayarak',
  'Period from': 'Dönem başlangıcı',
  'No sample of the {count} shown was in the returned top 10.': 'Gösterilen {count} örneğin hiçbiri dönen ilk 10’da değildi.',
  'Only one sample was in the returned top 10: position {position} (period from {period}).': 'Yalnızca bir örnek dönen ilk 10’daydı: {position}. konum ({period} başlangıçlı dönem).',
  'Moved up from position {first} (period from {firstAt}) to position {last} (period from {lastAt}). Best position {best}, worst {worst}.': '{first}. konumdan ({firstAt} başlangıçlı dönem) {last}. konuma ({lastAt} başlangıçlı dönem) yükseldi. En iyi konum: {best}, en kötü: {worst}.',
  'Moved down from position {first} (period from {firstAt}) to position {last} (period from {lastAt}). Best position {best}, worst {worst}.': '{first}. konumdan ({firstAt} başlangıçlı dönem) {last}. konuma ({lastAt} başlangıçlı dönem) geriledi. En iyi konum: {best}, en kötü: {worst}.',
  'Position {first} in the first and the last sample in the top 10 (periods from {firstAt} and {lastAt}). Best position {best}, worst {worst}.': 'İlk 10’daki ilk ve son örnekte konum aynı: {first} ({firstAt} ve {lastAt} başlangıçlı dönemler). En iyi konum: {best}, en kötü: {worst}.',
  '{outside} of {total} samples were not in the returned top 10: they are samples, not gaps, and are left out of this comparison.': '{total} örnekten {outside} tanesi dönen ilk 10’da değildi: bunlar boşluk değil örnektir ve bu karşılaştırmaya dahil edilmez.',
  'Sampled': 'Örnek tarihi',
  'Position': 'Konum',
  'Landing page': 'Açılış sayfası',
  'Gap: no sample in at least one period of the current schedule.': 'Boşluk: mevcut takvimin en az bir döneminde örnek yok.',
  'Gap: no sample in the latest completed period of the current schedule.': 'Boşluk: mevcut takvimin tamamlanan son döneminde örnek yok.',
  'Markers show draft pull requests this app opened for this project; details are on the': 'İşaretler, bu uygulamanın bu proje için açtığı taslak çekme isteklerini gösterir; ayrıntılar şurada:',
  'Repository observations page': 'Depo gözlemleri sayfası',
  'Merges and deployments are not tracked, so a marker never means the site changed.': 'Birleştirmeler ve dağıtımlar takip edilmez; bu yüzden bir işaret hiçbir zaman sitenin değiştiği anlamına gelmez.',
  'How this history is drawn': 'Bu geçmiş nasıl çizilir',
  'One point per period': 'Dönem başına bir nokta',
  'Gap before a point': 'Bir noktadan önceki boşluk',
  'Gap after the latest point': 'Son noktadan sonraki boşluk',
  'Rule': 'Kural',
  'Position is the rank in the sampled returned top 10 for this keyword’s market and device, not a universal rank.': 'Konum, bu anahtar kelimenin pazarı ve cihazı için örneklenen dönen ilk 10’daki sıradır; evrensel bir sıralama değildir.',
  'A sample in which we were not in the returned top 10 is still a sample: it sits below the dashed line, never at position 11 and never as a gap.': 'Dönen ilk 10’da yer almadığımız bir örnek yine de bir örnektir: kesikli çizginin altında gösterilir; asla 11. konumda ya da boşluk olarak gösterilmez.',
  'Each period shows one point: the newest sample of that period.': 'Her dönem tek bir nokta gösterir: o dönemin en yeni örneği.',
  'Samples do not store the schedule they were taken under, so gaps are judged against the current schedule. A cadence change can make older spacing read as a gap or hide one.': 'Örnekler hangi takvimle alındıklarını saklamaz; bu yüzden boşluklar mevcut takvime göre değerlendirilir. Bir sıklık değişikliği eski aralıkların boşluk gibi görünmesine ya da bir boşluğun gizlenmesine yol açabilir.',
  'Nothing is interpolated: a line joins only neighbouring samples in the top 10 with no gap between them.': 'Hiçbir değer ara değerlemeyle doldurulmaz: çizgi yalnızca aralarında boşluk olmayan, ilk 10’daki komşu örnekleri birleştirir.',
  'Markers are draft pull requests this app opened for the project, not merges or deployments.': 'İşaretler, bu uygulamanın proje için açtığı taslak çekme istekleridir; birleştirme ya da dağıtım değildir.',
  'Draft pull request opened by this app on {date} (not a merge or deployment).': 'Bu uygulamanın {date} tarihinde açtığı taslak çekme isteği (birleştirme ya da dağıtım değil).',
  'A change marker this page does not describe yet, {date}.': 'Bu sayfanın henüz açıklamadığı bir değişiklik işareti, {date}.',
  'Period from {period}: position {position}.': '{period} başlangıçlı dönem: {position}. konum.',
  'Period from {period}: not in the returned top 10.': '{period} başlangıçlı dönem: dönen ilk 10’da değil.',
  'No schedule is saved, so gaps are judged against the default schedule: one sample every {days} days.': 'Kayıtlı bir takvim yok; bu yüzden boşluklar varsayılan takvime göre değerlendirilir: her {days} günde bir örnek.',
  'Gaps are judged against the current schedule: one sample a day.': 'Boşluklar mevcut takvime göre değerlendirilir: günde bir örnek.',
  'Gaps are judged against the current schedule: one sample every {days} days.': 'Boşluklar mevcut takvime göre değerlendirilir: her {days} günde bir örnek.',
  'Scheduled sampling is off right now.': 'Zamanlanmış örnekleme şu anda kapalı.',
  'location': 'konum',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
};
