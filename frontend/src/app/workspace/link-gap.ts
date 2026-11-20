import { Component, DestroyRef, computed, effect, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { reviewedText } from '../translation-review';
import { HANDOFF_TEXT, GapResearchHandoff, handoffState, linkResearchHandoff } from './gap-research-handoff';
import { GapCompetitors, MESSAGES as KEYWORD_MESSAGES, keywordGapTurkish, readGapCompetitors } from './keyword-gap';

const METHOD = 'backlink-sample-link-gap-v1';
export const LINK_GAP_CATEGORIES = ['best', 'weak', 'strong', 'shared', 'unique'] as const;
type Category = typeof LINK_GAP_CATEGORIES[number];
const REASONS = ['no_configured_competitors', 'own_scope_invalid', 'no_own_sample', 'no_competitor_samples'] as const;
const SOURCE_STATES = ['sampled', 'stale', 'unavailable', 'no_sample'] as const;
const OWN_STATES = [...SOURCE_STATES, 'scope_invalid'] as const;
const MAX_ROWS = 500;
const MAX_PAGES = 3;

export type LinkGapSource = { domain: string; state: (typeof SOURCE_STATES)[number]; sampleable: boolean; job_ids: number[];
  retained_rows: number; has_more: boolean | null; provider_reported_total: number | null; collected_at: string | null };
export type LinkGapRow = { host: string; you: boolean; you_retained_rows: number; matches: number; category: Category;
  competitors: { domain: string; linked: boolean | null; retained_rows: number; pages: string[] }[] };
export type LinkGapResult = { project_id: number; method: string; evidence: string; reason: (typeof REASONS)[number] | null;
  window_days: number; sample_limit: number; competitors: GapCompetitors;
  own: { state: (typeof OWN_STATES)[number]; targets_total: number; targets_sampled: number; job_ids: number[]; retained_rows: number };
  sources: LinkGapSource[]; sampled_competitors: number; excluded_sites: number; counts: Record<Category, number>;
  missing_by_matches: Record<string, number>; rows: LinkGapRow[]; rows_total: number; truncated: boolean; max_rows: number };

/** What each category means for the reader; the served `rules` are snake_case codes, so the sentences live here. */
export const LINK_CATEGORY_LABELS: Readonly<Record<Category, string>> = {
  best: 'Best: in every sampled competitor’s stored sample, not in yours',
  weak: 'Weak: in some, not all, sampled competitors’ stored samples, not in yours',
  strong: 'Strong: in yours and in some, not all, sampled competitors’ samples',
  shared: 'Shared: in yours and in every sampled competitor’s sample',
  unique: 'Unique: in yours only, in no sampled competitor’s sample',
};
export const LINK_GAP_RULES = [
  'Every side is a stored sample of at most the first referring links the index returned for a target, never a complete backlink profile. Everything else reads “not in the stored sample”, never “does not link”.',
  'A site counts as linking only when it is in the stored sample. The number of sampled competitors is what “every” and “some” mean here; a competitor without a usable sample is listed and left out of those tests.',
  'The categories split the referring sites, so each site is in exactly one of them and the counts add up.',
  'Your own sites and the selected competitors are never listed as referring sites.',
  'Your side follows the project’s page scope. Competitor samples are never filtered by it.',
  'Link counts and any provider total are stored index records, not authority or quality scores. A gap is a research lead, not a confirmed link opportunity.',
] as const;
export const LINK_REASON_TEXT: Readonly<Record<(typeof REASONS)[number], string>> = {
  no_configured_competitors: 'No competitor site is configured for this project, so there is nothing to compare. Add competitors first. This is not an all-clear.',
  own_scope_invalid: 'The project’s page scope could not be read, so your own stored sample is withheld. Fix the scope first. This is not an all-clear.',
  no_own_sample: 'This project has no recent stored backlink sample of its own. Collect one on the backlinks page first. This is not an all-clear.',
  no_competitor_samples: 'None of the selected competitors has a recent stored backlink sample. Collect one on the backlinks page first. This is not an all-clear.',
};
export const LINK_MESSAGES = {
  forbidden: 'You no longer have access to this project’s backlink data.',
  failed: 'The link gap is unavailable right now. Try again later.',
} as const;
const SOURCE_STATE_TEXT: Readonly<Record<(typeof OWN_STATES)[number], string>> = {
  sampled: 'Recent stored sample, used',
  stale: 'Only an older stored sample, not compared',
  unavailable: 'The stored sample is unreadable or not current, not compared',
  no_sample: 'No stored sample, not compared',
  scope_invalid: 'Page scope unreadable, sample withheld',
};

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const idList = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 100 && value.every(isId);
const day = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));

const categoryFor = (you: boolean, matches: number, sampled: number): Category =>
  !you ? (matches === sampled ? 'best' : 'weak') : matches === sampled ? 'shared' : matches === 0 ? 'unique' : 'strong';

function readSource(value: unknown, domain: string): LinkGapSource | null {
  if (!isRecord(value) || value['domain'] !== domain || !SOURCE_STATES.includes(value['state'] as never) || typeof value['sampleable'] !== 'boolean'
    || !idList(value['job_ids']) || !isCount(value['retained_rows'])
    || !(value['has_more'] === null || typeof value['has_more'] === 'boolean')
    || !(value['provider_reported_total'] === null || isCount(value['provider_reported_total']))
    || !(value['collected_at'] === null || day(value['collected_at']))) return null;
  // Only a used sample has a collection date; a sample that was not used never reports rows.
  if ((value['state'] === 'sampled') !== (value['collected_at'] !== null)) return null;
  return value as unknown as LinkGapSource;
}

function readRow(value: unknown, sources: LinkGapSource[], sampled: number): LinkGapRow | null {
  if (!isRecord(value) || !text(value['host'], 253) || typeof value['you'] !== 'boolean' || !isCount(value['you_retained_rows'])
    || !isCount(value['matches']) || value['matches'] > sampled || !LINK_GAP_CATEGORIES.includes(value['category'] as Category)
    || !Array.isArray(value['competitors']) || value['competitors'].length !== sources.length) return null;
  if ((value['you'] === true) !== (value['you_retained_rows'] as number > 0)) return null;
  let linked = 0;
  for (const [position, item] of value['competitors'].entries()) {
    const source = sources[position];
    if (!isRecord(item) || item['domain'] !== source.domain || !isCount(item['retained_rows'])
      || !Array.isArray(item['pages']) || item['pages'].length > MAX_PAGES || !item['pages'].every((page) => text(page, 2048))) return null;
    // A competitor without a usable sample is "not compared" (null), never "not linked".
    if (source.state !== 'sampled' ? item['linked'] !== null : typeof item['linked'] !== 'boolean') return null;
    if (item['linked'] === true) linked++;
    if ((item['linked'] !== true) !== (item['retained_rows'] === 0)) return null;
  }
  if (linked !== value['matches'] || value['category'] !== categoryFor(value['you'], linked, sampled)) return null;
  return value as unknown as LinkGapRow;
}

/**
 * The whole answer is rejected unless it is this project's and this method's, names a competitor set that matches the request,
 * and is internally consistent (a set reason has no rows and zero counts; the counts partition the listed sites; every row's
 * category follows from its own matches).
 */
export function readLinkGap(body: Record<string, unknown>, projectId: number, requested: readonly string[] | null): LinkGapResult | null {
  const competitors = readGapCompetitors(body['competitors'], requested);
  const counts = body['counts'], rows = body['rows'], reason = body['reason'], own = body['own'], sources = body['sources'];
  const missing = body['missing_by_matches'];
  if (body['project_id'] !== projectId || body['method'] !== METHOD || !competitors || !isRecord(counts) || !Array.isArray(rows)
    || !(reason === null || REASONS.includes(reason as (typeof REASONS)[number])) || !isRecord(missing)
    || !isRecord(own) || !OWN_STATES.includes(own['state'] as never) || !isCount(own['targets_total']) || !isCount(own['targets_sampled'])
    || !idList(own['job_ids']) || !isCount(own['retained_rows'])
    || !Array.isArray(sources) || sources.length !== competitors.selected.length
    || !LINK_GAP_CATEGORIES.every((name) => isCount(counts[name]))
    || !['window_days', 'sample_limit', 'sampled_competitors', 'excluded_sites', 'rows_total'].every((key) => isCount(body[key]))
    || typeof body['evidence'] !== 'string' || typeof body['truncated'] !== 'boolean' || body['max_rows'] !== MAX_ROWS
    || rows.length > MAX_ROWS || (body['rows_total'] as number) < rows.length) return null;
  const readSources = sources.map((source, position) => readSource(source, competitors.selected[position]));
  if (readSources.some((source) => source === null)) return null;
  const used = (readSources as LinkGapSource[]).filter((source) => source.state === 'sampled').length;
  if (body['sampled_competitors'] !== used) return null;
  const total = LINK_GAP_CATEGORIES.reduce((sum, name) => sum + (counts[name] as number), 0);
  if (reason !== null) {
    if (rows.length || body['rows_total'] || total || Object.keys(missing).length) return null;
  } else {
    // Without a reason the own side and at least one competitor were usable, and the counts split every listed site.
    if (own['state'] !== 'sampled' || used < 1 || body['rows_total'] !== total
      || body['truncated'] !== (total > MAX_ROWS) || rows.length !== Math.min(total, MAX_ROWS)) return null;
  }
  const read = rows.map((row) => readRow(row, readSources as LinkGapSource[], used));
  if (read.some((row) => row === null)) return null;
  const sums = Object.entries(missing);
  if (!sums.every(([matches, count]) => /^[1-9]\d{0,2}$/.test(matches) && Number(matches) <= used && isCount(count))
    || sums.reduce((sum, [, count]) => sum + (count as number), 0) !== (counts['best'] as number) + (counts['weak'] as number)) return null;
  return body as unknown as LinkGapResult;
}

/** The two-set overlap, from served counts only (never from the 500 listed rows): you only, both, competitors only. */
export function linkOverlap(data: Pick<LinkGapResult, 'counts'>) {
  return { youOnly: data.counts.unique, both: data.counts.shared + data.counts.strong, competitorsOnly: data.counts.best + data.counts.weak };
}

/**
 * C07.3b: the link gap against selected competitors from stored backlink index samples (`backlink-sample-link-gap-v1`). Each side is
 * the first stored index records of a target, so a site "not in the stored sample" is never "does not link". Hosts and pages are
 * untrusted text (never links). Nothing is fetched from a provider or written.
 */
@Component({
  selector: 'app-link-gap',
  imports: [RouterLink],
  template: `
    <section class="lkg" aria-labelledby="lkg-title">
      <h2 id="lkg-title">{{ t("Link gap") }}</h2>
      <p class="muted">{{ t("Compares the sites that link to you with the sites that link to the selected competitors, from the newest stored backlink sample of each. A gap is a research lead, not a confirmed link opportunity.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the link gap.") }}</p> }
      @if (message()) { <p role="alert" class="alert alert-warning">{{ t(message()) }}</p> }
      @if (result(); as data) {
        <p class="field-help">{{ t("Each side is a stored sample of at most the first") }} <span lang="en">{{ data.sample_limit }}</span>
          {{ t("index records of a target, from the last") }} <span lang="en">{{ data.window_days }}</span> {{ t("days. It is never a complete backlink profile.") }}</p>
        <h3>{{ t("Stored samples") }}</h3>
        <ul class="lkg-sources">
          <li>
            <strong>{{ t("Your site") }}</strong>:
            {{ t(stateText(data.own.state)) }}
            @if (data.own.state === 'sampled') {
              · <span lang="en">{{ data.own.retained_rows }}</span> {{ t("stored rows from") }} <span lang="en">{{ data.own.targets_sampled }}</span>
              {{ t("of") }} <span lang="en">{{ data.own.targets_total }}</span> {{ t("targets") }}
            }
          </li>
          @for (source of data.sources; track source.domain) {
            <li>
              <strong lang="">{{ source.domain }}</strong>: {{ t(stateText(source.state)) }}
              @if (source.state === 'sampled') {
                · <span lang="en">{{ source.retained_rows }}</span> {{ t("stored rows") }}
                · {{ t("collected") }} <span lang="en">{{ source.collected_at!.slice(0, 10) }}</span>
                @if (source.has_more) { · {{ t("the index holds more links than the sample") }} }
                @if (source.provider_reported_total !== null) {
                  · {{ t("provider-reported total (an estimate):") }} <span lang="en">{{ source.provider_reported_total }}</span>
                }
              }
              @if (!source.sampleable) { <span class="muted"> · {{ t("No backlink sample can be collected for this configured address.") }}</span> }
            </li>
          }
        </ul>
        @if (data.reason; as reason) {
          <p class="empty-state" role="status">{{ t(reasonText(reason)) }}</p>
        } @else {
          @if (overlap(data); as o) {
            <figure class="lkg-venn">
              <svg viewBox="0 0 320 160" aria-hidden="true" focusable="false">
                <circle cx="120" cy="80" r="62" class="lkg-you" />
                <circle cx="200" cy="80" r="62" class="lkg-them" />
                <text x="86" y="84" text-anchor="middle" class="lkg-num">{{ o.youOnly }}</text>
                <text x="160" y="84" text-anchor="middle" class="lkg-num">{{ o.both }}</text>
                <text x="234" y="84" text-anchor="middle" class="lkg-num">{{ o.competitorsOnly }}</text>
              </svg>
              <figcaption>
                <p class="field-help">{{ t("Overlap of referring sites in the stored samples. The circles are not drawn to scale.") }}</p>
                <dl class="lkg-legend">
                  <div><dt>{{ t("Only your sample (solid outline)") }}</dt><dd>{{ o.youOnly }}</dd></div>
                  <div><dt>{{ t("Your sample and at least one competitor’s") }}</dt><dd>{{ o.both }}</dd></div>
                  <div><dt>{{ t("Only competitors’ samples (dashed outline)") }}</dt><dd>{{ o.competitorsOnly }}</dd></div>
                  <div><dt>{{ t("Left out: your own sites and the selected competitors") }}</dt><dd>{{ data.excluded_sites }}</dd></div>
                </dl>
              </figcaption>
            </figure>
          }
          <h3>{{ t("Sites linking to competitors but not in your sample") }}</h3>
          @if (missingRows(data); as buckets) {
            @if (buckets.length) {
              <dl class="lkg-legend">
                @for (bucket of buckets; track bucket.matches) {
                  <div><dt>{{ t("In") }} <span lang="en">{{ bucket.matches }}</span> {{ t("of") }} <span lang="en">{{ data.sampled_competitors }}</span> {{ t("sampled competitors’ samples") }}</dt><dd>{{ bucket.count }}</dd></div>
                }
              </dl>
            } @else { <p class="empty-state">{{ t("Every referring site in the competitors’ samples is also in yours, or left out.") }}</p> }
          }
          <h3>{{ t("Categories") }}</h3>
          <p class="field-help">{{ t("Each referring site is in exactly one category, so the counts add up.") }}</p>
          <div class="field lkg-filter">
            <label for="lkg-category">{{ t("Show sites in") }}</label>
            <select id="lkg-category" (change)="category.set($any($event.target).value)">
              <option value="" [selected]="category() === ''">{{ t("All listed sites") }} ({{ data.rows_total }})</option>
              @for (name of categories; track name) {
                <option [value]="name" [selected]="category() === name">{{ t(labels[name]) }} ({{ data.counts[name] }})</option>
              }
            </select>
          </div>
          @if (data.truncated) {
            <p class="field-help">{{ t("Showing the first") }} <span lang="en">{{ data.rows.length }}</span> {{ t("of") }} <span lang="en">{{ data.rows_total }}</span> {{ t("sites; the list is capped. The counts above cover all of them.") }}</p>
          }
          @if (visible(); as rows) {
            @if (rows.length) {
              <div class="table-scroll" tabindex="0" role="region" [attr.aria-label]="t('Link gap rows')">
                <table>
                  <thead><tr><th scope="col">{{ t("Referring site") }}</th><th scope="col">{{ t("Your sample") }}</th>
                    <th scope="col">{{ t("Competitors’ samples") }}</th><th scope="col">{{ t("Matches") }}</th><th scope="col">{{ t("Category") }}</th></tr></thead>
                  <tbody>
                    @for (row of rows; track row.host) {
                      <tr>
                        <th scope="row"><span lang="">{{ row.host }}</span></th>
                        <td>@if (row.you) { {{ t("In your stored sample") }} (<span lang="en">{{ row.you_retained_rows }}</span> {{ t("rows") }}) } @else { {{ t("not in the stored sample") }} }</td>
                        <td>
                          <ul class="lkg-ranks">
                            @for (item of row.competitors; track item.domain) {
                              <li><span lang="">{{ item.domain }}</span>:
                                @if (item.linked === null) { {{ t("not compared (no usable sample)") }} }
                                @else if (item.linked) { {{ t("in the stored sample") }} (<span lang="en">{{ item.retained_rows }}</span> {{ t("rows") }})
                                  @if (item.pages.length) {
                                    <ul class="lkg-pages">@for (page of item.pages; track $index) { <li><span lang="">{{ page }}</span></li> }</ul>
                                  }
                                } @else { {{ t("not in the stored sample") }} }
                              </li>
                            }
                          </ul>
                        </td>
                        <td><span lang="en">{{ row.matches }}</span> / <span lang="en">{{ data.sampled_competitors }}</span></td>
                        <td><span class="status-pill">{{ t(shortLabel(row.category)) }}</span>
                          @if (research(row); as handoff) {
                            <a class="lkg-send" [routerLink]="['/app/research', organizationId(), projectId()]" [state]="state(handoff)">{{ t(sendText) }}<span class="visually-hidden"> — <span lang="">{{ row.host }}</span></span></a>
                          }
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else { <p class="empty-state">{{ t("No site in this category.") }}</p> }
          }
        }
      }
      <details class="lkg-method">
        <summary>{{ t("How the link gap is read") }}</summary>
        <ul>@for (rule of rules; track $index) { <li>{{ t(rule) }}</li> }</ul>
        <ul>@for (name of categories; track name) { <li>{{ t(labels[name]) }}</li> }</ul>
        <p class="field-help">{{ t("Method") }} <span lang="en">{{ method }}</span>.</p>
      </details>
    </section>
  `,
  styles: `
    :host { display: block; margin-block: var(--space-6); }
    .lkg { display: grid; gap: var(--space-3); }
    .lkg h2, .lkg h3, .lkg p { margin: 0; }
    .lkg-sources { display: grid; gap: var(--space-1); margin: 0; padding-inline-start: var(--space-4); overflow-wrap: anywhere; }
    .lkg-venn { display: grid; grid-template-columns: minmax(12rem, 20rem) 1fr; gap: var(--space-4); align-items: center; margin: 0; }
    .lkg-venn svg { width: 100%; height: auto; }
    .lkg-you { fill: var(--color-accent-soft); stroke: var(--color-chart-1); stroke-width: 3; fill-opacity: 0.8; }
    .lkg-them { fill: var(--color-warning-soft); stroke: var(--color-chart-2); stroke-width: 3; stroke-dasharray: 8 5; fill-opacity: 0.8; }
    .lkg-num { fill: var(--color-text); font-size: 22px; font-weight: 600; }
    .lkg-legend { display: grid; gap: var(--space-1); margin: 0; }
    .lkg-legend div { display: flex; justify-content: space-between; gap: var(--space-3); border-bottom: 1px solid var(--color-border); padding-block: var(--space-1); }
    .lkg-legend dt { color: var(--color-text-muted); }
    .lkg-legend dd { margin: 0; font-weight: var(--weight-semibold); }
    .lkg-filter { max-width: 36rem; }
    .lkg-filter select { width: 100%; max-width: 100%; }
    .lkg-ranks, .lkg-pages { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
    .lkg-pages { padding-inline-start: var(--space-3); color: var(--color-text-muted); overflow-wrap: anywhere; }
    .lkg-send { display: block; margin-top: var(--space-2); font-size: var(--text-sm); }
    table { width: 100%; }
    th[scope="row"] { min-width: 10rem; max-width: 24rem; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
    @media (max-width: 40rem) { .lkg-venn { grid-template-columns: 1fr; } }
  `,
})
export class LinkGap {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  /** `null` = let the server use the first configured sites; otherwise the exact sites to compare (1 to 4). */
  readonly competitors = input<readonly string[] | null>(null);
  /** The picker lives on the page: it learns the configured sites from each good answer. */
  readonly loaded = output<GapCompetitors | null>();
  readonly result = signal<LinkGapResult | null>(null);
  readonly loading = signal(false);
  readonly message = signal('');
  readonly category = signal('');
  readonly categories = LINK_GAP_CATEGORIES;
  readonly labels = LINK_CATEGORY_LABELS;
  readonly rules = LINK_GAP_RULES;
  readonly method = METHOD;
  readonly overlap = (data: LinkGapResult) => linkOverlap(data);
  readonly sendText = HANDOFF_TEXT.link;
  readonly state = handoffState;
  /** Only sites in competitors' samples and not in yours (best, weak) are offered, and only when a usable page URL was sampled. */
  readonly research = (row: LinkGapRow): GapResearchHandoff | null =>
    row.category === 'best' || row.category === 'weak' ? linkResearchHandoff(row) : null;
  readonly visible = computed(() => {
    const data = this.result(), name = this.category();
    return data ? data.rows.filter((row) => !name || row.category === name) : [];
  });
  private request = 0;

  constructor(private readonly api: AccountApi, destroy: DestroyRef) {
    // A changed project or competitor set drops the old answer and reads again; a late answer for an older request is ignored.
    effect(() => {
      const organization = this.organizationId(), project = this.projectId(), chosen = this.competitors();
      untracked(() => { this.category.set(''); void this.load(organization, project, chosen); });
    });
    destroy.onDestroy(() => this.request++);
  }

  t(value: string) { return this.language() === 'tr' ? reviewedText(linkGapTurkish, value) : value; }
  reasonText(reason: (typeof REASONS)[number]) { return LINK_REASON_TEXT[reason]; }
  stateText(state: keyof typeof SOURCE_STATE_TEXT) { return SOURCE_STATE_TEXT[state]; }
  shortLabel(name: Category) { return LINK_CATEGORY_LABELS[name].split(':')[0]; }
  /** Counts of sites that are in competitors' samples but not yours, by how many sampled competitors hold them. */
  missingRows(data: LinkGapResult) {
    return Object.entries(data.missing_by_matches).map(([matches, count]) => ({ matches: Number(matches), count }))
      .sort((a, b) => b.matches - a.matches);
  }

  private async load(organization: number, project: number, chosen: readonly string[] | null) {
    const request = ++this.request;
    this.result.set(null); this.message.set(''); this.loading.set(true);
    try {
      const response = await this.api.projectLinkGap(organization, project, chosen ?? []);
      if (request !== this.request) return;
      const body = response.status === 200 ? readLinkGap(response.body, project, chosen) : null;
      if (body) { this.result.set(body); this.loaded.emit(body.competitors); return; }
      this.loaded.emit(null);
      this.message.set(response.status === 400 ? KEYWORD_MESSAGES.badRequest : response.status === 403 ? LINK_MESSAGES.forbidden
        : response.status === 404 ? KEYWORD_MESSAGES.notFound : LINK_MESSAGES.failed);
    } catch {
      if (request === this.request) { this.loaded.emit(null); this.message.set(LINK_MESSAGES.failed); }
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }
}

export const linkGapTurkish: Readonly<Record<string, string>> = {
  ...keywordGapTurkish,
  'Link gap': 'Bağlantı boşluğu',
  'Compares the sites that link to you with the sites that link to the selected competitors, from the newest stored backlink sample of each. A gap is a research lead, not a confirmed link opportunity.':
    'Size bağlantı veren siteleri, seçilen rakiplere bağlantı veren sitelerle, her birinin en yeni saklanan geri bağlantı örnekleminden karşılaştırır. Bir boşluk, doğrulanmış bir bağlantı fırsatı değil, bir araştırma ipucudur.',
  'Loading the link gap.': 'Bağlantı boşluğu yükleniyor.',
  'Each side is a stored sample of at most the first': 'Her taraf, bir hedefin dizin kayıtlarından en fazla ilk',
  'index records of a target, from the last': 'kaydının saklanmış örneklemidir; son',
  'days. It is never a complete backlink profile.': 'güne aittir. Hiçbir zaman eksiksiz bir geri bağlantı profili değildir.',
  'Stored samples': 'Saklanan örneklemler', 'Your site': 'Siteniz',
  'stored rows from': 'saklanan satır,', 'targets': 'hedef', 'stored rows': 'saklanan satır', 'collected': 'toplandı:',
  'the index holds more links than the sample': 'dizinde örnekten fazla bağlantı var',
  'provider-reported total (an estimate):': 'sağlayıcının bildirdiği toplam (tahmin):',
  'No backlink sample can be collected for this configured address.': 'Bu yapılandırılmış adres için geri bağlantı örneği toplanamaz.',
  'Overlap of referring sites in the stored samples. The circles are not drawn to scale.': 'Saklanan örneklemlerdeki bağlantı veren sitelerin örtüşmesi. Daireler ölçekli çizilmemiştir.',
  'Only your sample (solid outline)': 'Yalnızca sizin örneklemde (düz çerçeve)',
  'Your sample and at least one competitor’s': 'Sizin örneklemde ve en az bir rakibinkinde',
  'Only competitors’ samples (dashed outline)': 'Yalnızca rakiplerin örneklemlerinde (kesikli çerçeve)',
  'Left out: your own sites and the selected competitors': 'Dışarıda bırakılan: kendi siteleriniz ve seçilen rakipler',
  'Sites linking to competitors but not in your sample': 'Rakiplere bağlantı veren ama sizin örneklemde olmayan siteler',
  'In': '', 'sampled competitors’ samples': 'örneklenen rakibin örnekleminde',
  'Every referring site in the competitors’ samples is also in yours, or left out.': 'Rakiplerin örneklemlerindeki her bağlantı veren site sizinkinde de var ya da dışarıda bırakıldı.',
  'Each referring site is in exactly one category, so the counts add up.': 'Her bağlantı veren site tam olarak tek bir kategoridedir, bu yüzden sayılar toplanır.',
  'Show sites in': 'Siteleri göster:', 'All listed sites': 'Listelenen tüm siteler',
  'sites; the list is capped. The counts above cover all of them.': 'site gösteriliyor; liste sınırlıdır. Yukarıdaki sayılar hepsini kapsar.',
  'Link gap rows': 'Bağlantı boşluğu satırları', 'Referring site': 'Bağlantı veren site', 'Your sample': 'Sizin örnekleminiz',
  'Competitors’ samples': 'Rakiplerin örneklemleri', 'Matches': 'Eşleşme', 'Category': 'Kategori',
  'In your stored sample': 'Sizin saklanan örneklemde', 'rows': 'satır', 'not in the stored sample': 'saklanan örneklemde yok',
  'not compared (no usable sample)': 'karşılaştırılmadı (kullanılabilir örnek yok)', 'in the stored sample': 'saklanan örneklemde',
  'No site in this category.': 'Bu kategoride site yok.',
  'How the link gap is read': 'Bağlantı boşluğu nasıl okunur',
  'Best': 'En iyi', 'Weak': 'Zayıf', 'Strong': 'Güçlü', 'Shared': 'Ortak', 'Unique': 'Benzersiz',
  [LINK_CATEGORY_LABELS.best]: 'En iyi: örneklenen her rakibin saklanan örnekleminde var, sizinkinde yok',
  [LINK_CATEGORY_LABELS.weak]: 'Zayıf: örneklenen rakiplerin bazılarının, hepsinin değil, saklanan örneklemlerinde var, sizinkinde yok',
  [LINK_CATEGORY_LABELS.strong]: 'Güçlü: sizinkinde ve örneklenen rakiplerin bazılarının, hepsinin değil, örneklemlerinde var',
  [LINK_CATEGORY_LABELS.shared]: 'Ortak: sizinkinde ve örneklenen her rakibin örnekleminde var',
  [LINK_CATEGORY_LABELS.unique]: 'Benzersiz: yalnızca sizinkinde var, örneklenen hiçbir rakibin örnekleminde yok',
  [LINK_GAP_RULES[0]]: 'Her taraf, bir hedef için dizinin döndürdüğü ilk geri bağlantıların saklanmış bir örneklemidir; eksiksiz bir geri bağlantı profili değildir. Diğer her durum “saklanan örneklemde yok” olarak okunur, asla “bağlantı vermiyor” olarak değil.',
  [LINK_GAP_RULES[1]]: 'Bir site yalnızca saklanan örneklemde yer alıyorsa bağlantı veriyor sayılır. Burada “her” ve “bazı”, örneklenen rakip sayısına göre okunur; kullanılabilir örneği olmayan rakip listelenir ama bu ölçütlerin dışında bırakılır.',
  [LINK_GAP_RULES[2]]: 'Kategoriler bağlantı veren siteleri böler; her site tam olarak birindedir ve sayılar toplanır.',
  [LINK_GAP_RULES[3]]: 'Kendi siteleriniz ve seçilen rakipler hiçbir zaman bağlantı veren site olarak listelenmez.',
  [LINK_GAP_RULES[4]]: 'Sizin tarafınız projenin sayfa kapsamını izler. Rakip örneklemleri bu kapsamla hiçbir zaman süzülmez.',
  [LINK_GAP_RULES[5]]: 'Bağlantı sayıları ve sağlayıcı toplamı saklanmış dizin kayıtlarıdır; yetki veya kalite puanı değildir. Bir boşluk, doğrulanmış bir bağlantı fırsatı değil, bir araştırma ipucudur.',
  [LINK_REASON_TEXT.no_configured_competitors]: 'Bu proje için yapılandırılmış bir rakip site yok, bu yüzden karşılaştıracak bir şey yok. Önce rakip ekleyin. Bu, sorun olmadığı anlamına gelmez.',
  [LINK_REASON_TEXT.own_scope_invalid]: 'Projenin sayfa kapsamı okunamadı, bu yüzden kendi saklanan örneğiniz geri tutuluyor. Önce kapsamı düzeltin. Bu, sorun olmadığı anlamına gelmez.',
  [LINK_REASON_TEXT.no_own_sample]: 'Bu projenin kendisine ait yakın tarihli saklanmış bir geri bağlantı örneği yok. Önce geri bağlantılar sayfasında bir örnek toplayın. Bu, sorun olmadığı anlamına gelmez.',
  [LINK_REASON_TEXT.no_competitor_samples]: 'Seçilen rakiplerin hiçbirinin yakın tarihli saklanmış bir geri bağlantı örneği yok. Önce geri bağlantılar sayfasında bir örnek toplayın. Bu, sorun olmadığı anlamına gelmez.',
  [SOURCE_STATE_TEXT.sampled]: 'Yakın tarihli saklanmış örnek, kullanıldı',
  [SOURCE_STATE_TEXT.stale]: 'Yalnızca daha eski bir saklanmış örnek var, karşılaştırılmadı',
  [SOURCE_STATE_TEXT.unavailable]: 'Saklanan örnek okunamıyor veya güncel değil, karşılaştırılmadı',
  [SOURCE_STATE_TEXT.no_sample]: 'Saklanmış örnek yok, karşılaştırılmadı',
  [SOURCE_STATE_TEXT.scope_invalid]: 'Sayfa kapsamı okunamadı, örnek geri tutuldu',
  [LINK_MESSAGES.forbidden]: 'Bu projenin geri bağlantı verilerine artık erişiminiz yok.',
  [LINK_MESSAGES.failed]: 'Bağlantı boşluğu şu anda kullanılamıyor. Daha sonra yeniden deneyin.',
};
