import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { OrganizationLists } from './organization-lists';
import { parseKeywordText, readApplyResult, readKeywordLists, readPortfolioSummary, readPortfolios, scoreText, sharedListsTurkish } from './shared-lists';

const lists = { organization_id: 7, max_lists: 20, max_keywords: 200,
  lists: [{ list_id: 3, name: 'Brand terms', keywords: ['acme shoes', 'acme boots'], keyword_count: 2, updated_at: '2026-11-20T10:00:00+00:00' }] };
const portfolios = { organization_id: 7, max_portfolios: 20, max_projects: 50,
  portfolios: [{ portfolio_id: 5, name: 'Clients', project_ids: [11, 12], project_count: 2, updated_at: '2026-11-20T10:00:00+00:00' }] };
const summaryBody = { portfolio_id: 5, name: 'Clients', method: 'Projects: the portfolio projects you can access.',
  rows: [{ project_id: 11, name: 'Acme', canonical_origin: 'https://acme.example', tracked_keywords: 4, site_health_score: 71.5, site_health_band: 'good', site_health_at: '2026-11-19T10:00:00+00:00' },
    { project_id: 12, name: 'Beta', canonical_origin: 'https://beta.example', tracked_keywords: 0, site_health_score: null, site_health_band: null, site_health_at: null }],
  totals: { projects: 2, tracked_keywords: 4, scored_projects: 1, average_site_health_score: 71.5 } };

describe('shared lists parsing', () => {
  it('reads keyword lists and portfolios and rejects malformed data', () => {
    expect(readKeywordLists(lists)!.lists[0]).toMatchObject({ id: 3, name: 'Brand terms', keywords: ['acme shoes', 'acme boots'] });
    expect(readKeywordLists({ ...lists, lists: [{ list_id: 3, name: 'x', keywords: [1] }] })).toBeNull();
    expect(readKeywordLists({ lists: 'x' })).toBeNull();
    expect(readPortfolios(portfolios)!.portfolios[0]).toEqual({ id: 5, name: 'Clients', projectIds: [11, 12] });
    expect(readPortfolios({ ...portfolios, portfolios: [{ portfolio_id: 5, name: 'x', project_ids: ['a'] }] })).toBeNull();
  });

  it('reads a portfolio summary with unscored projects and rejects a broken one', () => {
    const summary = readPortfolioSummary(summaryBody)!;
    expect(summary.totals).toEqual({ projects: 2, trackedKeywords: 4, scoredProjects: 1, averageScore: 71.5 });
    expect(summary.rows[1].score).toBeNull();
    expect(readPortfolioSummary({ ...summaryBody, totals: { projects: 'x' } })).toBeNull();
    expect(readPortfolioSummary({ ...summaryBody, rows: [{ project_id: 1, name: 'A', tracked_keywords: -1, site_health_score: null }] })).toBeNull();
  });

  it('reads an apply result and needs every status count', () => {
    const body = { counts: { added: 1, duplicate: 1, invalid: 0, cap_reached: 0 },
      results: [{ index: 0, keyword: 'a', status: 'added', reason: null }, { index: 1, keyword: 'b', status: 'duplicate', reason: 'x' }] };
    expect(readApplyResult(body)!.counts.duplicate).toBe(1);
    expect(readApplyResult({ ...body, counts: { added: 1 } })).toBeNull();
    expect(readApplyResult({ ...body, results: [{ index: 0, keyword: 'a', status: 'weird' }] })).toBeNull();
  });

  it('splits keyword text by line and formats scores', () => {
    expect(parseKeywordText(' one \r\n\r\ntwo words\n')).toEqual(['one', 'two words']);
    expect(scoreText(null)).toBe('—');
    expect(scoreText(71.54)).toBe('71.5');
  });

  it('has Turkish text for the main interface strings', () => {
    for (const key of ['Keyword lists', 'Portfolios', 'Track these keywords', 'Show summary', 'A portfolio with this name already exists.']) {
      expect(sharedListsTurkish[key]).toBeTruthy();
      expect(sharedListsTurkish[key]).not.toBe(key);
    }
  });
});

function setup(role: string, language: 'en' | 'tr' = 'en') {
  const api = {
    productLanguage: vi.fn(async () => ({ status: 200, body: { language, current_ui_language: language, current_email_language: language } })),
    organizations: vi.fn(async () => ({ status: 200, body: { organizations: [{ id: 7, name: 'Org', role }] } })),
    keywordLists: vi.fn(async () => ({ status: 200, body: lists })),
    portfolios: vi.fn(async () => ({ status: 200, body: portfolios })),
    projects: vi.fn(async () => ({ status: 200, body: { projects: [{ id: 11, name: 'Acme', canonical_origin: 'https://acme.example' }, { id: 12, name: 'Beta', canonical_origin: 'https://beta.example' }] } })),
    projectRankTracking: vi.fn(async () => ({ status: 200, body: { markets: null } })),
    portfolioSummary: vi.fn(async () => ({ status: 200, body: summaryBody })),
    applyKeywordList: vi.fn(async () => ({ status: 200, body: { counts: { added: 1, duplicate: 1, invalid: 0, cap_reached: 0 },
      results: [{ index: 0, keyword: 'acme shoes', status: 'added', reason: null }, { index: 1, keyword: 'acme boots', status: 'duplicate', reason: 'x' }] } })),
    saveKeywordList: vi.fn(async () => ({ status: 409, body: {} })),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7' })).asObservable() } }] });
  const fixture = TestBed.createComponent(OrganizationLists);
  fixture.detectChanges();
  return { api, fixture, root: fixture.nativeElement as HTMLElement };
}

async function settle(fixture: { detectChanges(): void }) {
  for (let index = 0; index < 4; index++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}

describe('OrganizationLists', () => {
  it('shows lists and portfolios, and a viewer gets no change controls', async () => {
    const { fixture, root } = setup('viewer');
    await settle(fixture);
    expect(root.textContent).toContain('Brand terms');
    expect(root.textContent).toContain('Clients');
    expect(root.textContent).toContain('Your role can read these but not change them.');
    const buttons = Array.from(root.querySelectorAll('button')).map((button) => button.textContent!.trim());
    expect(buttons).toContain('Show summary');
    expect(buttons).not.toContain('Edit');
    expect(buttons).not.toContain('New portfolio');
    TestBed.resetTestingModule();
  });

  it('opens the portfolio summary with totals, rows and the method text, and shows unscored projects', async () => {
    const { api, fixture, root } = setup('member');
    await settle(fixture);
    (Array.from(root.querySelectorAll('button')).find((button) => button.textContent!.trim() === 'Show summary') as HTMLButtonElement).click();
    await settle(fixture);
    expect(api.portfolioSummary).toHaveBeenCalledWith(7, 5);
    expect(root.textContent).toContain('Average site health');
    expect(root.textContent).toContain('71.5');
    expect(root.textContent).toContain('Not scored');
    expect(root.textContent).toContain('Projects: the portfolio projects you can access.');
    TestBed.resetTestingModule();
  });

  it('tracks a list in a chosen project and reports what was skipped', async () => {
    const { api, fixture, root } = setup('admin');
    await settle(fixture);
    (Array.from(root.querySelectorAll('button')).find((button) => button.textContent!.trim() === 'Track this list in a project') as HTMLButtonElement).click();
    fixture.detectChanges();
    const project = root.querySelector('#ol-project-3') as HTMLSelectElement;
    project.value = '11'; project.dispatchEvent(new Event('change'));
    await settle(fixture);
    (root.querySelector('#ol-location-3') as HTMLInputElement).value = '2840';
    (root.querySelector('#ol-language-3') as HTMLInputElement).value = 'en';
    (root.querySelector('form.ol-panel') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    expect(api.applyKeywordList).toHaveBeenCalledWith(7, 11, { list_id: 3, location_code: 2840, language_code: 'en', device: 'desktop' });
    expect(root.textContent).toContain('Applied the list.');
    expect(root.textContent).toContain('acme boots (already tracked)');
    TestBed.resetTestingModule();
  });

  it('asks for the missing market instead of calling the server', async () => {
    const { api, fixture, root } = setup('member');
    await settle(fixture);
    (Array.from(root.querySelectorAll('button')).find((button) => button.textContent!.trim() === 'Track this list in a project') as HTMLButtonElement).click();
    fixture.detectChanges();
    (root.querySelector('form.ol-panel') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    expect(api.applyKeywordList).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Choose a project, a location, a language and a device.');
    TestBed.resetTestingModule();
  });

  it('renders Turkish text when the product language is Turkish', async () => {
    const { fixture, root } = setup('member', 'tr');
    await settle(fixture);
    expect(root.textContent).toContain('Anahtar kelime listeleri');
    expect(root.textContent).toContain('Portföyler');
    expect(root.getAttribute('lang') ?? root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    TestBed.resetTestingModule();
  });
});
