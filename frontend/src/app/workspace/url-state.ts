import { DestroyRef } from '@angular/core';
import { ParamMap, Params, Router } from '@angular/router';

/**
 * C23.1: view state that lives in the URL so a page link can be shared.
 *
 * Only three kinds of value are ever read or written: a positive numeric id, a choice from a fixed list the page
 * names, and an ISO calendar day. Free text (names, search terms, URLs, e-mail addresses, reasons) is never put in
 * a link, and a value that does not parse is ignored, so a hand-edited or stale link falls back to the page default.
 */
const ID = /^[1-9]\d{0,14}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A positive safe integer id, or `null` when the key is missing, repeated or malformed. */
export function urlId(map: ParamMap, key: string): number | null {
  const all = map.getAll(key);
  if (all.length !== 1 || !ID.test(all[0])) return null;
  const value = Number(all[0]);
  return Number.isSafeInteger(value) ? value : null;
}

/** One value from `allowed`, else `fallback` (missing, repeated or unknown values never reach the page). */
export function urlChoice<T extends string>(map: ParamMap, key: string, allowed: readonly T[], fallback: T): T {
  const all = map.getAll(key);
  const found = all.length === 1 ? allowed.find((item) => item === all[0]) : undefined;
  return found ?? fallback;
}

/** Whether `text` is a real calendar day written as `YYYY-MM-DD` (2026-02-30 is not). */
export function isDay(text: string): boolean {
  if (!DAY.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** A real calendar day as `YYYY-MM-DD`, else `null`. */
export function urlDay(map: ParamMap, key: string): string | null {
  const all = map.getAll(key);
  return all.length === 1 && isDay(all[0]) ? all[0] : null;
}

/**
 * The query parameters for one view. Defaults and empty values are dropped (`null` removes the key when merged),
 * so the address stays short and a default view has no query at all. Values that are not a lowercase token or a day
 * (e-mail addresses, URLs, sentences) are dropped as a guard; callers still pass only ids, fixed choices and days.
 */
export function viewQuery(values: Record<string, string | number | null | undefined>,
                          defaults: Record<string, string | number | null> = {}): Params {
  const query: Params = {};
  for (const [key, value] of Object.entries(values)) {
    const text = value === null || value === undefined ? '' : String(value);
    const shaped = /^[a-z0-9_]{1,40}$/.test(text) || DAY.test(text);
    query[key] = text === '' || !shaped || text === String(defaults[key] ?? '') ? null : text;
  }
  return query;
}

/** Marks the router navigations this helper starts, so a newer view write may replace an older one still in flight. */
const VIEW_WRITE = 'c23-view-write';

/**
 * Writes the view into the address bar without a history entry, keeping every other parameter (`org`, `tab`, …).
 *
 * Writes often follow an `await`, so two late cases are skipped: the page is already destroyed (the keys would land on
 * the next page's address), or another navigation the person started is still pending (the write would replace it).
 * Each page writes all of its keys every time, so a skipped or superseded write never leaves a half-written view.
 */
export function writeView(router: Router, query: Params, destroy?: DestroyRef): void {
  if (destroy?.destroyed) return;
  const pending = router.currentNavigation();
  if (pending && pending.extras.info !== VIEW_WRITE) return;
  void router.navigate([], { queryParams: query, queryParamsHandling: 'merge', replaceUrl: true, info: VIEW_WRITE });
}
