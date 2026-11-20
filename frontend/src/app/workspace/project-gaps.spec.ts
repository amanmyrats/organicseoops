import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { RouterLink, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AccountApi, ApiResult } from '../account/account-api';
import { readGapResearchHandoff } from './gap-research-handoff';
import { readKeywordGap } from './keyword-gap';
import { readLinkGap } from './link-gap';
import { ProjectGaps } from './project-gaps';

type Row = { keyword_id: number; keyword: string; location_code: number; language_code: string; device: string; you: number | null;
  competitors: { domain: string; rank_group: number | null }[]; categories: string[] };
const row = (id: number, keyword: string, you: number | null, ranks: (number | null)[], categories: string[], sites = ['a.example', 'b.example']): Row => ({
  keyword_id: id, keyword, location_code: 2792, language_code: 'tr', device: 'desktop', you,
  competitors: sites.map((domain, position) => ({ domain, rank_group: ranks[position] ?? null })), categories });

// Built key by key from `keyword_gap.keyword_gap` (+ `project_id` and `competitors.configured` from the view).
function gap(over: Record<string, unknown> = {}, project = 9) {
  return { project_id: project, method: 'serp-keyword-gap-v1', evidence: 'newest_stored_serp_sample_per_tracked_keyword', reason: null,
    window_days: 90, min_sampled_keywords: 3,
    competitors: { selected: ['a.example', 'b.example'], defaulted: true, configured_total: 2, configured: ['a.example', 'b.example'], max: 4 },
    keywords_tracked: 8, keywords_sampled: 6, keywords_without_sample: 1, keywords_with_stale_sample: 1, invalid_rows: 0, not_in_top_10_for_anyone: 2,
    counts: { missing: 1, untapped: 2, weak: 1, shared: 1, strong: 1, unique: 1 },
    rows: [row(1, 'shoes <b>x</b>', null, [1, 3], ['missing', 'untapped']), row(2, 'hats', null, [4, null], ['untapped']),
      row(3, 'caps', 5, [1, 2], ['weak', 'shared']), row(4, 'tie', 3, [3, null], []), row(5, 'solo', 2, [null, null], ['unique']),
      row(6, 'boots', 1, [4, null], ['strong'])],
    rows_total: 6, truncated: false, max_rows: 500, categories: ['missing', 'untapped', 'weak', 'shared', 'strong', 'unique'], rules: [], ...over };
}

const SITES = ['a.example', 'b.example'];
/** One link-gap row; `theirs[i]` = stored rows of site i (0 = not in its sample, null = no usable sample). Category as the server derives it. */
const lrow = (host: string, mine: number, theirs: (number | null)[], sites = SITES) => {
  const matches = theirs.filter((n) => n !== null && n > 0).length, sampled = theirs.filter((n) => n !== null).length;
  const category = mine === 0 ? (matches === sampled ? 'best' : 'weak') : matches === sampled ? 'shared' : matches === 0 ? 'unique' : 'strong';
  return { host, you: mine > 0, you_retained_rows: mine, matches, category,
    competitors: sites.map((domain, index) => ({ domain, linked: theirs[index] === null ? null : theirs[index]! > 0, retained_rows: theirs[index] ?? 0,
      pages: theirs[index] ? [`https://${host}/from-${domain}?q=<i>x</i>`] : [] })) };
};
const lsource = (domain: string, state = 'sampled') => ({ domain, state, sampleable: true, job_ids: state === 'sampled' ? [11] : [],
  retained_rows: state === 'sampled' ? 20 : 0, has_more: state === 'sampled' ? true : null, provider_reported_total: state === 'sampled' ? 1234 : null,
  collected_at: state === 'sampled' ? '2026-11-10T08:00:00+00:00' : null });

// Built key by key from `link_gap.link_gap` (+ `project_id` and `competitors.configured` from the view).
function linkGap(over: Record<string, unknown> = {}, project = 9) {
  return { project_id: project, method: 'backlink-sample-link-gap-v1', evidence: 'newest_stored_backlink_index_sample_per_target', reason: null,
    window_days: 90, sample_limit: 20,
    competitors: { selected: SITES, defaulted: true, configured_total: 2, configured: SITES, max: 4 },
    own: { state: 'sampled', targets_total: 1, targets_sampled: 1, job_ids: [10], retained_rows: 20 },
    sources: [lsource('a.example'), lsource('b.example')], sampled_competitors: 2, excluded_sites: 4,
    counts: { best: 2, weak: 1, strong: 1, shared: 1, unique: 1 }, missing_by_matches: { '1': 1, '2': 2 },
    rows: [lrow('blog.example', 0, [2, 3]), lrow('wiki.example', 0, [1, 1]), lrow('news.example', 0, [4, 0]),
      lrow('mine.example', 5, [2, 0]), lrow('forum.example', 3, [1, 1]), lrow('only.example', 2, [0, 0])],
    rows_total: 6, truncated: false, max_rows: 500, categories: ['best', 'weak', 'strong', 'shared', 'unique'], rules: [], ...over };
}
const noLinkCounts = { best: 0, weak: 0, strong: 0, shared: 0, unique: 0 };

class GapApi {
  language = 'en'; status = 200; calls: { project: number; competitors: readonly string[] }[] = [];
  linkStatus = 200; linkCalls: { project: number; competitors: readonly string[] }[] = [];
  linkRespond: (project: number, competitors: readonly string[]) => Record<string, unknown> = (project, competitors) => {
    if (!competitors.length) return linkGap({}, project);
    const sites = [...competitors];
    return linkGap({ competitors: { selected: sites, defaulted: false, configured_total: 2, configured: SITES, max: 4 },
      sources: sites.map((site) => lsource(site)), sampled_competitors: sites.length, rows: [lrow('blog.example', 0, sites.map(() => 2), sites)],
      counts: { ...noLinkCounts, best: 1 }, missing_by_matches: { [String(sites.length)]: 1 }, rows_total: 1 }, project);
  };
  projectLinkGap(_org: number, project: number, competitors: readonly string[] = []): Promise<ApiResult> {
    this.linkCalls.push({ project, competitors });
    return Promise.resolve({ status: this.linkStatus, body: this.linkStatus === 200 ? this.linkRespond(project, competitors) : {} });
  }
  respond: (project: number, competitors: readonly string[]) => Record<string, unknown> = (project, competitors) => {
    if (!competitors.length) return gap({}, project);
    const sites = [...competitors];
    return gap({ competitors: { selected: sites, defaulted: false, configured_total: 2, configured: ['a.example', 'b.example'], max: 4 },
      rows: [row(1, 'shoes', null, [1, 2], ['missing', 'untapped'], sites)],
      counts: { missing: 1, untapped: 1, weak: 0, shared: 0, strong: 0, unique: 0 }, rows_total: 1 }, project);
  };
  pending: ((value?: ApiResult) => void)[] | null = null;
  async productLanguage(): Promise<ApiResult> {
    return { status: 200, body: { language: this.language, current_ui_language: this.language, current_email_language: this.language } };
  }
  projectKeywordGap(_org: number, project: number, competitors: readonly string[] = []): Promise<ApiResult> {
    this.calls.push({ project, competitors });
    const result: ApiResult = { status: this.status, body: this.status === 200 ? this.respond(project, competitors) : {} };
    return this.pending ? new Promise((resolve) => { this.pending!.push((value) => resolve(value ?? result)); }) : Promise.resolve(result);
  }
}

describe('Competitor gaps screen', () => {
  let api: GapApi;
  beforeEach(() => { api = new GapApi(); TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'gaps/:organizationId/:projectId', component: ProjectGaps }]), { provide: AccountApi, useValue: api }] }); });
  async function screen(url = '/gaps/7/9') {
    const harness = await RouterTestingHarness.create(); const component = await harness.navigateByUrl(url, ProjectGaps);
    await harness.fixture.whenStable(); harness.detectChanges(); await harness.fixture.whenStable(); harness.detectChanges();
    return { harness, component, root: harness.routeNativeElement! };
  }
  const text = (root: HTMLElement) => root.textContent!.replace(/\s+/g, ' ');

  it('draws the overlap from the served counts, lists a tie row and keeps keywords as text', async () => {
    const { root } = await screen();
    expect(api.calls).toEqual([{ project: 9, competitors: [] }]);
    // youOnly = counts.unique (1), competitorsOnly = counts.untapped (2), both = 6 - 2 - 1 = 3 (never summed from categories).
    expect([...root.querySelectorAll('.kwg-venn text')].map((node) => node.textContent)).toEqual(['1', '3', '2']);
    const legend = [...root.querySelectorAll('.kwg-legend dd')].map((node) => node.textContent);
    expect(legend).toEqual(['1', '3', '2', '2']);
    expect(root.querySelector('.kwg-venn svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(root.querySelectorAll('app-keyword-gap tbody tr').length).toBe(6);
    expect(root.querySelector('app-keyword-gap tbody b')).toBeNull(); expect(text(root)).toContain('shoes <b>x</b>');
    expect(text(root)).toContain('not in the sampled top 10');
    expect(text(root)).toContain('Tie or partial overlap: neither strong nor weak');
    // The methodology text quotes "does not rank" as the wording never used; the results themselves never say it.
    expect(text(root.querySelector<HTMLElement>('.kwg-venn')!) + text(root.querySelector<HTMLElement>('app-keyword-gap table')!)).not.toMatch(/does not rank|no gaps/i);
    expect(root.querySelector('a[href^="http"]')).toBeNull();
  });

  it('filters by an overlapping category without hiding the counts', async () => {
    const { root, harness } = await screen();
    const select = root.querySelector<HTMLSelectElement>('#kwg-category')!;
    select.value = 'untapped'; select.dispatchEvent(new Event('change')); harness.detectChanges();
    expect([...root.querySelectorAll('app-keyword-gap tbody th')].map((node) => node.textContent!.trim())).toEqual(['shoes <b>x</b>', 'hats']);
    expect(text(root)).toContain('Untapped: not in the sampled top 10 for you, in it for at least one competitor (2)');
    select.value = 'strong'; select.dispatchEvent(new Event('change')); harness.detectChanges();
    expect([...root.querySelectorAll('app-keyword-gap tbody th')].map((node) => node.textContent!.trim())).toEqual(['boots']);
  });

  it('shows the reason, never a diagram, a table or "no gaps", when the server sets one', async () => {
    api.respond = (project) => gap({ reason: 'too_few_sampled_keywords', rows: [], rows_total: 0, keywords_sampled: 2,
      counts: { missing: 0, untapped: 0, weak: 0, shared: 0, strong: 0, unique: 0 } }, project);
    const { root } = await screen();
    expect(text(root)).toContain('Too few tracked keywords have a recent stored sample');
    expect(text(root)).toContain('At least this many are needed: 3');
    expect(root.querySelector('.kwg-venn')).toBeNull(); expect(root.querySelector('app-keyword-gap table')).toBeNull();
    expect(text(root.querySelector<HTMLElement>('app-keyword-gap')!)).not.toMatch(/no gaps/i);
  });

  it('rejects a foreign project, another method, a competitor set that was not asked for and inconsistent counts', () => {
    const ok = JSON.parse(JSON.stringify(gap()));
    expect(readKeywordGap(ok, 9, null)).not.toBeNull();
    expect(readKeywordGap(ok, 8, null)).toBeNull();
    expect(readKeywordGap({ ...ok, method: 'serp-keyword-gap-v2' }, 9, null)).toBeNull();
    // A request for specific sites must be answered for exactly those sites, and a default answer is not one.
    expect(readKeywordGap(ok, 9, ['a.example'])).toBeNull();
    expect(readKeywordGap({ ...ok, competitors: { ...ok.competitors, defaulted: false } }, 9, null)).toBeNull();
    expect(readKeywordGap({ ...ok, competitors: { ...ok.competitors, selected: ['z.example', 'b.example'] } }, 9, null)).toBeNull();
    expect(readKeywordGap({ ...ok, rows: [{ ...ok.rows[0], competitors: [{ domain: 'a.example', rank_group: 11 }, ok.rows[0].competitors[1]] }] }, 9, null)).toBeNull();
    expect(readKeywordGap({ ...ok, rows: [{ ...ok.rows[0], categories: ['invented'] }] }, 9, null)).toBeNull();
    expect(readKeywordGap({ ...ok, rows_total: 2 }, 9, null)).toBeNull();
    expect(readKeywordGap({ ...ok, reason: 'no_recent_samples' }, 9, null)).toBeNull();
    expect(readKeywordGap({ ...ok, reason: 'invented' }, 9, null)).toBeNull();
  });

  it('shows a plain message instead of a result for a rejected body or a failed read', async () => {
    api.respond = (project) => gap({ method: 'other' }, project);
    const first = await screen();
    expect(text(first.root)).toContain('The keyword gap is unavailable right now. Try again later.');
    expect(first.root.querySelector('.kwg-venn')).toBeNull();
  });

  it('maps a 400 to its own message', async () => {
    api.status = 400;
    expect(text((await screen()).root)).toContain('Choose up to four of the configured competitor sites.');
  });

  it('maps a 404 to its own message and offers no picker', async () => {
    api.status = 404; api.linkStatus = 404;
    const { root } = await screen();
    expect(text(root)).toContain('This project is unavailable or access was revoked.');
    expect(root.querySelector('.gaps-picker')).toBeNull();
  });

  it('offers at most four picks at a time when more sites are configured', async () => {
    const sites = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example'];
    api.respond = (project) => gap({ competitors: { selected: sites.slice(0, 4), defaulted: true, configured_total: 5, configured: sites, max: 4 },
      rows: [row(1, 'shoes', null, [1, 2, 3, 4], ['missing', 'untapped'], sites.slice(0, 4))],
      counts: { missing: 1, untapped: 1, weak: 0, shared: 0, strong: 0, unique: 0 }, rows_total: 1 }, project);
    // The link gap answers for the same configured sites (the page keeps whichever good answer arrives last).
    api.linkRespond = (project) => linkGap({ competitors: { selected: sites.slice(0, 4), defaulted: true, configured_total: 5, configured: sites, max: 4 },
      sources: sites.slice(0, 4).map((site) => lsource(site)), sampled_competitors: 4,
      rows: [lrow('blog.example', 0, [1, 1, 1, 1], sites.slice(0, 4))], counts: { ...noLinkCounts, best: 1 }, missing_by_matches: { '4': 1 }, rows_total: 1 }, project);
    const { root } = await screen();
    const boxes = [...root.querySelectorAll<HTMLInputElement>('.gaps-sites input')];
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([[true, false], [true, false], [true, false], [true, false], [false, true]]);
    expect(text(root)).toContain('Four sites are selected. Clear one to choose another.');
  });

  it('sends each picked site as its own request value and can return to the default', async () => {
    const { root, harness } = await screen();
    const boxes = () => [...root.querySelectorAll<HTMLInputElement>('.gaps-sites input')];
    expect(boxes().map((box) => box.checked)).toEqual([true, true]);
    const flip = (index: number, checked: boolean) => { boxes()[index].checked = checked; boxes()[index].dispatchEvent(new Event('change')); harness.detectChanges(); };
    flip(0, false);
    root.querySelector<HTMLButtonElement>('.gaps-actions button[type="submit"]')!.click();
    harness.detectChanges(); await harness.fixture.whenStable(); harness.detectChanges();
    expect(api.calls.at(-1)).toEqual({ project: 9, competitors: ['b.example'] });
    expect(text(root)).toContain('b.example');
    root.querySelector<HTMLButtonElement>('.gaps-actions .secondary-button')!.click();
    harness.detectChanges(); await harness.fixture.whenStable(); harness.detectChanges();
    expect(api.calls.at(-1)).toEqual({ project: 9, competitors: [] });
  });

  it('drops a late answer for another project and shows nothing from the old one', async () => {
    api.pending = [];
    const harness = await RouterTestingHarness.create(); await harness.navigateByUrl('/gaps/7/9', ProjectGaps);
    await harness.fixture.whenStable();
    const stale = api.pending!.shift()!;
    await harness.navigateByUrl('/gaps/7/10', ProjectGaps);
    harness.detectChanges(); await harness.fixture.whenStable(); harness.detectChanges(); await harness.fixture.whenStable();
    expect(api.calls.map((call) => call.project)).toEqual([9, 10]);
    api.pending!.shift()!({ status: 200, body: gap({ rows: [row(9, 'newer', 1, [2, 3], ['strong'])], rows_total: 1,
      counts: { missing: 0, untapped: 0, weak: 0, shared: 0, strong: 1, unique: 0 } }, 10) });
    await harness.fixture.whenStable(); harness.detectChanges();
    stale({ status: 200, body: gap({ rows: [row(8, 'staleproject', 1, [2, 3], ['strong'])] }, 9) });
    await harness.fixture.whenStable(); harness.detectChanges();
    const content = harness.routeNativeElement!.textContent!;
    expect(content).toContain('newer'); expect(content).not.toContain('staleproject');
  });

  it('link gap: draws the overlap from served counts, names every sample state and keeps hosts and pages as text', async () => {
    const { root } = await screen();
    expect(api.linkCalls).toEqual([{ project: 9, competitors: [] }]);
    // youOnly = unique (1), both = shared + strong (2), competitorsOnly = best + weak (3); never counted from the listed rows.
    expect([...root.querySelectorAll('.lkg-venn text')].map((node) => node.textContent)).toEqual(['1', '2', '3']);
    expect([...root.querySelectorAll('.lkg-venn .lkg-legend dd')].map((node) => node.textContent)).toEqual(['1', '2', '3', '4']);
    expect(root.querySelector('.lkg-venn svg')?.getAttribute('aria-hidden')).toBe('true');
    const link = root.querySelector<HTMLElement>('app-link-gap')!, copy = text(link);
    expect(copy).toContain('Your site: Recent stored sample, used · 20 stored rows from 1 of 1 targets');
    expect(copy).toContain('a.example: Recent stored sample, used · 20 stored rows · collected 2026-11-10');
    expect(copy).toContain('the index holds more links than the sample');
    expect(copy).toContain('provider-reported total (an estimate): 1234');
    // Sites in competitors' samples but not yours, by how many sampled competitors hold them: 2 in both, 1 in one.
    expect([...link.querySelectorAll('.lkg-legend')[1].querySelectorAll('div')].map((node) => text(node as HTMLElement))).toEqual([
      'In 2 of 2 sampled competitors’ samples2', 'In 1 of 2 sampled competitors’ samples1']);
    expect(link.querySelectorAll('tbody tr').length).toBe(6);
    expect(copy).toContain('https://blog.example/from-a.example?q=<i>x</i>');
    expect(link.querySelector('tbody i')).toBeNull(); expect(link.querySelector('a[href]')).toBeNull();
    expect(text(link.querySelector<HTMLElement>('.lkg-venn')!) + text(link.querySelector<HTMLElement>('table')!)).not.toMatch(/does not link|no gaps/i);
    expect(text(link.querySelector<HTMLElement>('table')!)).toContain('not in the stored sample');
  });

  it('link gap: filters by category without hiding the counts and marks a competitor with no usable sample as not compared', async () => {
    const { root, harness } = await screen();
    const link = root.querySelector<HTMLElement>('app-link-gap')!;
    const select = link.querySelector<HTMLSelectElement>('#lkg-category')!;
    select.value = 'best'; select.dispatchEvent(new Event('change')); harness.detectChanges();
    expect([...link.querySelectorAll('tbody th')].map((node) => node.textContent!.trim())).toEqual(['blog.example', 'wiki.example']);
    expect(text(link)).toContain('Best: in every sampled competitor’s stored sample, not in yours (2)');
    select.value = 'unique'; select.dispatchEvent(new Event('change')); harness.detectChanges();
    expect([...link.querySelectorAll('tbody th')].map((node) => node.textContent!.trim())).toEqual(['only.example']);
  });

  it('link gap: lists a competitor without a usable sample as not compared and never as not linked', async () => {
    api.linkRespond = (project) => linkGap({ sources: [lsource('a.example'), lsource('b.example', 'stale')], sampled_competitors: 1,
      rows: [lrow('x.example', 0, [2, null])], counts: { ...noLinkCounts, best: 1 }, missing_by_matches: { '1': 1 }, rows_total: 1, excluded_sites: 0 }, project);
    const link = (await screen()).root.querySelector<HTMLElement>('app-link-gap')!;
    expect(text(link)).toContain('b.example: Only an older stored sample, not compared');
    expect(text(link)).toContain('b.example: not compared (no usable sample)');
    expect(text(link)).toContain('In 1 of 1 sampled competitors’ samples1');
  });

  it('link gap: shows the reason and the sample states, never a diagram, a table or "no gaps", when the server sets one', async () => {
    api.linkRespond = (project) => linkGap({ reason: 'no_competitor_samples', sources: [lsource('a.example', 'stale'), lsource('b.example', 'no_sample')],
      sampled_competitors: 0, rows: [], rows_total: 0, counts: noLinkCounts, missing_by_matches: {}, excluded_sites: 0 }, project);
    const link = (await screen()).root.querySelector<HTMLElement>('app-link-gap')!;
    expect(text(link)).toContain('None of the selected competitors has a recent stored backlink sample');
    expect(text(link)).toContain('a.example: Only an older stored sample, not compared');
    expect(text(link)).toContain('b.example: No stored sample, not compared');
    expect(link.querySelector('.lkg-venn')).toBeNull(); expect(link.querySelector('table')).toBeNull();
    expect(text(link)).not.toMatch(/no gaps/i);
  });

  it('link gap: rejects a foreign project, another method, an unrequested competitor set and inconsistent bodies', () => {
    const ok = () => JSON.parse(JSON.stringify(linkGap()));
    expect(readLinkGap(ok(), 9, null)).not.toBeNull();
    expect(readLinkGap(ok(), 8, null)).toBeNull();
    expect(readLinkGap({ ...ok(), method: 'backlink-sample-link-gap-v2' }, 9, null)).toBeNull();
    expect(readLinkGap(ok(), 9, ['a.example'])).toBeNull();
    expect(readLinkGap({ ...ok(), reason: 'invented' }, 9, null)).toBeNull();
    // A set reason has no rows; no reason needs a usable own sample and one usable competitor.
    expect(readLinkGap({ ...ok(), reason: 'no_own_sample' }, 9, null)).toBeNull();
    expect(readLinkGap({ ...ok(), own: { ...ok().own, state: 'stale' } }, 9, null)).toBeNull();
    expect(readLinkGap({ ...ok(), sampled_competitors: 1 }, 9, null)).toBeNull();
    // Counts must split exactly the listed sites, and every row's category must follow from its own matches.
    expect(readLinkGap({ ...ok(), rows_total: 7 }, 9, null)).toBeNull();
    expect(readLinkGap({ ...ok(), counts: { ...ok().counts, best: 3 } }, 9, null)).toBeNull();
    expect(readLinkGap({ ...ok(), missing_by_matches: { '1': 1, '2': 1 } }, 9, null)).toBeNull();
    expect(readLinkGap({ ...ok(), missing_by_matches: { '3': 3 } }, 9, null)).toBeNull();
    const rows = (change: (row: Record<string, any>) => void) => { const body = ok(); change(body.rows[0]); return body; };
    expect(readLinkGap(rows((row) => { row['category'] = 'weak'; }), 9, null)).toBeNull();
    expect(readLinkGap(rows((row) => { row['matches'] = 1; }), 9, null)).toBeNull();
    expect(readLinkGap(rows((row) => { row['competitors'][0]['linked'] = null; }), 9, null)).toBeNull();
    expect(readLinkGap(rows((row) => { row['competitors'][0]['domain'] = 'z.example'; }), 9, null)).toBeNull();
    expect(readLinkGap(rows((row) => { row['competitors'][0]['pages'] = ['a', 'b', 'c', 'd']; }), 9, null)).toBeNull();
    const source = ok(); source.sources[0].collected_at = null;
    expect(readLinkGap(source, 9, null)).toBeNull();
  });

  it('link gap: shows a plain message for a rejected body or a failed read', async () => {
    api.linkRespond = (project) => linkGap({ method: 'other' }, project);
    expect(text((await screen()).root.querySelector<HTMLElement>('app-link-gap')!)).toContain('The link gap is unavailable right now. Try again later.');
  });

  it('link gap: maps a 403 to its own message and draws nothing', async () => {
    api.linkStatus = 403;
    const link = (await screen()).root.querySelector<HTMLElement>('app-link-gap')!;
    expect(text(link)).toContain('You no longer have access to this project’s backlink data.');
    expect(link.querySelector('.lkg-venn')).toBeNull(); expect(link.querySelector('table')).toBeNull();
  });

  it('link gap: maps a 404 to its own message', async () => {
    api.linkStatus = 404;
    expect(text((await screen()).root.querySelector<HTMLElement>('app-link-gap')!)).toContain('This project is unavailable or access was revoked.');
  });

  it('link gap: asks for the picked sites exactly like the keyword gap', async () => {
    const { root, harness } = await screen();
    const box = root.querySelector<HTMLInputElement>('.gaps-sites input')!;
    box.checked = false; box.dispatchEvent(new Event('change')); harness.detectChanges();
    root.querySelector<HTMLButtonElement>('.gaps-actions button[type="submit"]')!.click();
    harness.detectChanges(); await harness.fixture.whenStable(); harness.detectChanges();
    expect(api.linkCalls.at(-1)).toEqual({ project: 9, competitors: ['b.example'] });
    expect(text(root.querySelector<HTMLElement>('app-link-gap')!)).toContain('b.example: Recent stored sample, used');
  });

  it('offers a research hand-off only for keywords a competitor holds better, carried in router state and never in the URL', async () => {
    const { root, harness } = await screen();
    const links = [...root.querySelectorAll<HTMLAnchorElement>('app-keyword-gap a.kwg-send')];
    // untapped (shoes, hats) and weak (caps); missing is inside untapped; tie, unique and strong rows get none.
    expect(links.length).toBe(3);
    const rows = [...root.querySelectorAll('app-keyword-gap tbody tr')];
    expect(rows.map((node) => !!node.querySelector('a.kwg-send'))).toEqual([true, true, true, false, false, false]);
    for (const link of links) {
      expect(link.getAttribute('href')).toBe('/app/research/7/9');
      expect(link.textContent).toContain('Research this keyword');
    }
    const hats = harness.fixture.debugElement.queryAll(By.css('app-keyword-gap a.kwg-send'))[1].injector.get(RouterLink);
    expect(readGapResearchHandoff(hats.state)).toEqual({ version: 'gap-research-handoff-v1', origin: 'keyword_gap', topic: 'hats', language: 'tr', sources: [] });
    expect(links[1].querySelector('.visually-hidden')!.textContent).toContain('hats');
    expect(text(root)).toContain('No outreach is sent from here.');
  });

  it('offers a research hand-off for link-gap sites that only competitors have, with usable pages only', async () => {
    const clean = lrow('clean.example', 0, [2, 3]);
    api.linkRespond = (project) => linkGap({ rows: [{ ...clean, competitors: clean.competitors.map((item) => ({ ...item, pages: [`https://clean.example/from-${item.domain}`] })) },
      lrow('blog.example', 0, [2, 3]), lrow('mine.example', 5, [2, 2]), lrow('only.example', 2, [0, 0])],
      counts: { ...noLinkCounts, best: 2, shared: 1, unique: 1 }, missing_by_matches: { '2': 2 }, rows_total: 4 }, project);
    const { root, harness } = await screen();
    const rows = [...root.querySelectorAll('app-link-gap tbody tr')];
    // The query-string pages of blog.example cannot be research sources, so that best row has no button; shared and unique never do.
    expect(rows.map((node) => !!node.querySelector('a.lkg-send'))).toEqual([true, false, false, false]);
    const link = root.querySelector<HTMLAnchorElement>('app-link-gap a.lkg-send')!;
    expect(link.getAttribute('href')).toBe('/app/research/7/9');
    expect(link.textContent).toContain('Research these linking pages');
    const directive = harness.fixture.debugElement.query(By.css('app-link-gap a.lkg-send')).injector.get(RouterLink);
    expect(readGapResearchHandoff(directive.state)).toEqual({ version: 'gap-research-handoff-v1', origin: 'link_gap', topic: null, language: null,
      sources: ['https://clean.example/from-a.example', 'https://clean.example/from-b.example'] });
  });

  it('offers no hand-off while a reason replaces the rows', async () => {
    api.respond = (project) => gap({ reason: 'too_few_sampled_keywords', rows: [], rows_total: 0, keywords_sampled: 2,
      counts: { missing: 0, untapped: 0, weak: 0, shared: 0, strong: 0, unique: 0 } }, project);
    expect((await screen()).root.querySelector('app-keyword-gap a.kwg-send')).toBeNull();
  });

  it('renders in Turkish with the same numbers when the product language is Turkish', async () => {
    api.language = 'tr';
    const { root } = await screen();
    expect(text(root.querySelector<HTMLElement>('app-link-gap')!)).toContain('Bağlantı boşluğu');
    expect(text(root.querySelector<HTMLElement>('app-link-gap')!)).toContain('saklanan örneklemde yok');
    expect([...root.querySelectorAll('.lkg-venn text')].map((node) => node.textContent)).toEqual(['1', '2', '3']);
    expect(root.querySelector('h1')?.textContent).toBe('Rakip boşlukları');
    expect(text(root)).toContain('Anahtar kelime boşluğu');
    expect(text(root)).toContain('örneklenen ilk 10’da değil');
    expect(text(root)).toContain('Eşitlik veya kısmi örtüşme: ne güçlü ne zayıf');
    expect([...root.querySelectorAll('.kwg-venn text')].map((node) => node.textContent)).toEqual(['1', '3', '2']);
    expect(root.querySelector('section[lang]')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('app-keyword-gap a.kwg-send')!.textContent).toContain('Bu anahtar kelimeyi araştır');
    expect(text(root)).toContain('Buradan hiçbir iletişim gönderilmez.');
  });
});
