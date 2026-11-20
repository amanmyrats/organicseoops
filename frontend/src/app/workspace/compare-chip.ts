import { Component, computed, input } from '@angular/core';

/** States served by `snapshot-diff-v1` (backend `jobs/snapshot_diff.py`). */
export const COMPARE_STATES = ['new', 'lost', 'entered', 'left', 'improved', 'declined', 'unchanged', 'not_comparable', 'no_baseline'] as const;
export type CompareState = typeof COMPARE_STATES[number];

export function isCompareState(value: unknown): value is CompareState {
  return typeof value === 'string' && (COMPARE_STATES as readonly string[]).includes(value);
}

/**
 * C04.2: shared "vs previous snapshot" chip. Presentational only: the host passes the state and its own translated
 * label, because each source words its states differently (entered/left are never "new"/"lost", a sample mention is
 * never "improved visibility"). Only improved/declined/new/lost carry a tone; coverage states stay neutral. The label is
 * always visible text, so colour is never the only signal.
 */
@Component({
  selector: 'app-compare-chip',
  template: `<span class="badge cc" [attr.data-state]="state()" [class.is-success]="tone() === 'success'"
    [class.is-danger]="tone() === 'danger'" [class.is-info]="tone() === 'info'" [class.is-warning]="tone() === 'warning'"
    ><span class="cc-mark" aria-hidden="true">{{ mark() }}</span>{{ label() }}</span>`,
  styles: `
    :host { display: inline-flex; max-width: 100%; }
    .cc { max-width: 100%; white-space: normal; text-align: start; }
    .cc-mark { flex: none; font-size: 0.7em; line-height: 1; }
  `,
})
export class CompareChip {
  readonly state = input.required<string>();
  readonly label = input.required<string>();
  readonly tone = computed(() => compareTone(this.state()));
  readonly mark = computed(() => compareMark(this.state()));
}

export function compareTone(state: string): 'success' | 'danger' | 'info' | 'warning' | 'neutral' {
  return state === 'improved' ? 'success' : state === 'declined' ? 'danger' : state === 'new' ? 'info' : state === 'lost' ? 'warning' : 'neutral';
}

function compareMark(state: string) {
  switch (state) {
    case 'improved': return '▲';
    case 'declined': return '▼';
    case 'new': case 'entered': return '+';
    case 'lost': case 'left': return '−';
    case 'unchanged': return '=';
    default: return '·';
  }
}
