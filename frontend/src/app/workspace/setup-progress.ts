/**
 * C06.5a: "Finish setup N of M" facts, read only from existing stored data (no backend change).
 * A step is `done` or `missing` only when its read succeeded and was well formed. Only those two states count toward
 * M; an unreadable step (`unavailable`), one the viewer's role cannot read (`restricted`) and one that cannot apply
 * (`not_applicable`: rank tracking while SERP collection is not configured) are listed but never counted, so a failed
 * read is never a "missing" step and never completes the card.
 */
export type SetupStepId = 'scope' | 'verify' | 'sources' | 'audit' | 'keywords' | 'competitors';
export type SetupStepState = 'done' | 'missing' | 'unavailable' | 'restricted' | 'not_applicable';
export type SetupStep = { id: SetupStepId; state: SetupStepState };
/** `null` = the request itself failed; `status` is the HTTP status of a finished one. */
export type SetupRaw = { status: number; body: Record<string, unknown> } | null;
export type SetupRaws = { project: number; onboarding: SetupRaw; sources: SetupRaw; audit: SetupRaw; rank: SetupRaw;
  /** `null` while the role cannot read origin verifications (owner/admin only), so no request is made. */
  verifications: SetupRaw | 'skipped' };

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : null;
const ok = (raw: SetupRaw) => !!raw && raw.status === 200 ? raw.body : null;

/** Scope step: the basics every report is read against (country, languages, goal), from the saved configuration. */
function scope(configuration: Record<string, unknown> | null): SetupStepState {
  if (!configuration) return 'unavailable';
  const country = text(configuration['target_country']), goal = text(configuration['business_goal']);
  const languages = configuration['target_languages'];
  if (country === null || goal === null || !Array.isArray(languages)) return 'unavailable';
  return country && goal && languages.some((item) => typeof item === 'string' && item.trim()) ? 'done' : 'missing';
}

function competitors(configuration: Record<string, unknown> | null): SetupStepState {
  const origins = configuration?.['competitor_origins'];
  if (!Array.isArray(origins)) return 'unavailable';
  return origins.some((item) => typeof item === 'string' && item.trim()) ? 'done' : 'missing';
}

/** Verify step: only a stored `ProjectOriginVerification` counts. Search Console ownership never does (D466). */
function verify(raw: SetupRaw | 'skipped', canonical: string | null): SetupStepState {
  if (raw === 'skipped' || raw?.status === 403) return 'restricted';
  const body = ok(raw as SetupRaw), rows = body?.['verifications'];
  if (!body || !Array.isArray(rows) || canonical === null || typeof body['has_more'] !== 'boolean') return 'unavailable';
  const wanted = canonical.toLowerCase().replace(/\/+$/, '');
  const verified = rows.some((row) => {
    const item = object(row);
    return item?.['state'] === 'verified' && typeof item['origin'] === 'string'
      && item['origin'].toLowerCase().replace(/\/+$/, '') === wanted;
  });
  // Past the 100-row page the list cannot show that nothing is verified.
  return verified ? 'done' : body['has_more'] ? 'unavailable' : 'missing';
}

function sources(raw: SetupRaw, project: number): SetupStepState {
  const body = ok(raw), rows = body?.['sources'];
  if (!body || body['project_id'] !== project || !Array.isArray(rows)) return 'unavailable';
  const active = rows.some((row) => {
    const item = object(row);
    return item?.['state'] === 'active' && item['scope_current'] === true;
  });
  // The list stops at 50 connections: past that page it cannot show that no source is active.
  return active ? 'done' : body['has_more'] === false ? 'missing' : 'unavailable';
}

/** First audit: a stored crawl that finished (fully or partly). A queued, running or failed one is not done. */
function audit(raw: SetupRaw, project: number): SetupStepState {
  const body = ok(raw), rows = body?.['crawl'];
  if (!body || body['project_id'] !== project || !Array.isArray(rows)) return 'unavailable';
  if (rows.some((row) => typeof object(row)?.['status'] !== 'string')) return 'unavailable';
  const finished = rows.some((row) => ['succeeded', 'partially_succeeded'].includes(object(row)?.['status'] as string));
  // Only the 10 newest crawls are listed: an older finished one may sit past that page.
  return finished ? 'done' : body['crawl_has_more'] === false ? 'missing' : 'unavailable';
}

function keywords(raw: SetupRaw, project: number): SetupStepState {
  const body = ok(raw), rows = body?.['keywords'];
  if (!body || body['project_id'] !== project || !Array.isArray(rows) || typeof body['provider_available'] !== 'boolean') return 'unavailable';
  if (!body['provider_available']) return 'not_applicable';
  return rows.length ? 'done' : 'missing';
}

export function buildSetupSteps(raws: SetupRaws): SetupStep[] {
  const onboarding = ok(raws.onboarding), project = object(onboarding?.['project']);
  const configuration = object(onboarding?.['configuration']);
  const own = project?.['id'] === raws.project;
  const config = own ? configuration : null;
  return [
    { id: 'scope', state: scope(config) },
    { id: 'verify', state: verify(raws.verifications, own && typeof project?.['canonical_origin'] === 'string'
      ? project['canonical_origin'] as string : null) },
    { id: 'sources', state: sources(raws.sources, raws.project) },
    { id: 'audit', state: audit(raws.audit, raws.project) },
    { id: 'keywords', state: keywords(raws.rank, raws.project) },
    { id: 'competitors', state: competitors(config) },
  ];
}

/** The counted steps only: done and missing. */
export function setupCounts(steps: SetupStep[]) {
  const counted = steps.filter((step) => step.state === 'done' || step.state === 'missing');
  return { done: counted.filter((step) => step.state === 'done').length, total: counted.length };
}

/** An owner or admin can read origin verifications; every other role gets no request. */
export function canReadVerifications(role: unknown) { return role === 'owner' || role === 'admin'; }
