import { Component, DestroyRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, convertToParamMap, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { describe, expect, it, vi } from 'vitest';
import { urlChoice, urlDay, urlId, viewQuery, writeView } from './url-state';

describe('URL view state (C23.1)', () => {
  it('reads only well-formed ids, choices and days', () => {
    const map = convertToParamMap({ a: '12', b: ['1', '2'], c: '0', d: '1e3', e: '-4', f: '99999999999999999999', g: ' 5', h: '07' });
    expect(urlId(map, 'a')).toBe(12);
    for (const key of ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'missing']) expect(urlId(map, key)).toBeNull();

    const choices = convertToParamMap({ x: 'warning', y: 'Warning', z: ['error', 'warning'] });
    expect(urlChoice(choices, 'x', ['error', 'warning'] as const, 'error')).toBe('warning');
    expect(urlChoice(choices, 'y', ['error', 'warning'] as const, 'error')).toBe('error');
    expect(urlChoice(choices, 'z', ['error', 'warning'] as const, 'error')).toBe('error');
    expect(urlChoice(choices, 'missing', ['error', 'warning'] as const, 'error')).toBe('error');

    const days = convertToParamMap({ ok: '2026-02-28', leap: '2028-02-29', bad: '2026-02-30', shape: '2026-2-3', time: '2026-02-03T00:00:00Z' });
    expect(urlDay(days, 'ok')).toBe('2026-02-28');
    expect(urlDay(days, 'leap')).toBe('2028-02-29');
    for (const key of ['bad', 'shape', 'time', 'missing']) expect(urlDay(days, key)).toBeNull();
  });

  it('drops defaults, empty values and anything that is not an id, a lowercase choice or a day', () => {
    expect(viewQuery({ crawl: 12, segment: null, severity: 'all', area: 'schema', from: '2026-01-05', empty: '', n: undefined },
      { severity: 'all' })).toEqual({ crawl: '12', segment: null, severity: null, area: 'schema', from: '2026-01-05', empty: null, n: null });
    // E-mail addresses, URLs and sentences are refused by shape. Callers still pass only ids, fixed choices and days.
    expect(viewQuery({ q: 'jane@example.com', url: 'https://site.example/a?b=1', name: 'My Blog', reason: 'two words', big: 'a'.repeat(41) }))
      .toEqual({ q: null, url: null, name: null, reason: null, big: null });
  });

  it('writes with merge and replace, but never after the page is gone or over a navigation the person started', () => {
    let pending: { extras: { info?: unknown } } | null = null;
    const navigate = vi.fn(() => Promise.resolve(true));
    const router = { currentNavigation: () => pending, navigate } as unknown as Router;
    const alive = { destroyed: false } as DestroyRef, gone = { destroyed: true } as DestroyRef;

    writeView(router, { crawl: '4' }, alive);
    expect(navigate).toHaveBeenCalledTimes(1);
    const [commands, extras] = navigate.mock.calls[0] as unknown as [unknown[], Record<string, unknown>];
    expect(commands).toEqual([]);
    expect(extras).toMatchObject({ queryParams: { crawl: '4' }, queryParamsHandling: 'merge', replaceUrl: true });

    writeView(router, { crawl: '5' }, gone);
    expect(navigate).toHaveBeenCalledTimes(1);

    pending = { extras: {} };  // A link the person clicked is still resolving.
    writeView(router, { crawl: '5' }, alive);
    expect(navigate).toHaveBeenCalledTimes(1);

    pending = { extras: { info: extras['info'] } };  // An older view write still in flight is replaced by the newer one.
    writeView(router, { crawl: '6' }, alive);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('changes the real address: keeps org and tab, adds the view and drops defaults; back-to-back writes', async () => {
    TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'page', component: Blank }])] });
    await RouterTestingHarness.create('/page?org=7&tab=team&crawl=3&severity=error');
    const router = TestBed.inject(Router);
    const query = () => router.parseUrl(router.url).queryParams;
    const settle = async () => { for (let index = 0; index < 4; index++) await new Promise((resolve) => setTimeout(resolve)); };

    writeView(router, viewQuery({ crawl: 4, severity: 'all' }, { severity: 'all' }));
    await settle();
    expect(router.url.split('?')[0]).toBe('/page');
    expect(query()).toEqual({ org: '7', tab: 'team', crawl: '4' });

    // Two writes in the same task, each with its own keys (as two panels on one page would send): the second merges into
    // the committed address, so the first writer's keys are lost. A page with several panels needs one writer for all keys.
    writeView(router, { first: '1' });
    writeView(router, { second: '2' });
    await settle();
    expect(query()).toEqual({ org: '7', tab: 'team', crawl: '4', second: '2' });
  });
});

@Component({ template: '' })
class Blank {}
