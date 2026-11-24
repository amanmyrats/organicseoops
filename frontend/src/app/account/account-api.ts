import { DOCUMENT } from '@angular/common';
import { Inject, Injectable } from '@angular/core';
import { environment } from '../../environments/environment';

export interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

/** `?segment=<id>` for a site health read, or nothing for the whole site. */
function segmentQuery(segmentId: number | undefined) {
  return segmentId === undefined ? '' : `?${new URLSearchParams({ segment: String(segmentId) })}`;
}

export interface AIRoutingPolicyInfo {
  id: number;
  project_id: number | null;
  model_id: number;
  account_id: number;
  fallback_model_ids: number[];
  max_output_tokens: number;
  max_cost_usd: string;
  timeout_seconds: number;
  revision: number;
}

export function readAIRoutingPolicy(value: unknown): AIRoutingPolicyInfo | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  return Number.isSafeInteger(row['id']) && Number(row['id']) > 0
    && (row['project_id'] === null || Number.isSafeInteger(row['project_id']))
    && Number.isSafeInteger(row['model_id']) && Number(row['model_id']) > 0
    && Number.isSafeInteger(row['account_id']) && Number(row['account_id']) > 0
    && Array.isArray(row['fallback_model_ids']) && row['fallback_model_ids'].length <= 2
    && row['fallback_model_ids'].every((item: unknown) => Number.isSafeInteger(item) && Number(item) > 0)
    && Number.isSafeInteger(row['max_output_tokens']) && Number(row['max_output_tokens']) > 0
    && typeof row['max_cost_usd'] === 'string' && /^\d{1,3}(?:\.\d{1,6})?$/.test(row['max_cost_usd'])
    && Number.isSafeInteger(row['timeout_seconds']) && Number(row['timeout_seconds']) > 0
    && Number.isSafeInteger(row['revision']) && Number(row['revision']) > 0
    ? row as unknown as AIRoutingPolicyInfo : null;
}

export interface SessionInfo {
  id: number;
  user_agent: string;
  ip: string;
  created_at: number;
  last_seen_at?: number;
  is_current: boolean;
}

export interface AuthenticatorInfo {
  type: 'totp' | 'recovery_codes';
  created_at: number;
  last_used_at?: number;
  total_code_count?: number;
  unused_code_count?: number;
  unused_codes?: string[];
}

export interface OrganizationInfo {
  id: number;
  name: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  is_suspended?: boolean;
  access_state?: 'unavailable' | 'pending_review' | 'active' | 'read_only' | 'suspended';
  trial?: TrialInfo | null;
}

export interface TrialInfo {
  state: 'pending_review' | 'active' | 'expired' | 'suspended';
  access_state: 'pending_review' | 'active' | 'read_only' | 'suspended';
  offer_version: string;
  started_at: string | null;
  ends_at: string | null;
  project_limit: number;
  member_limit: number;
  unit_limit: number;
  settled_units: number;
  reserved_units: number;
}

export interface OwnershipTransferInfo {
  id: number;
  from_email: string;
  to_email: string;
}

export interface ProjectInfo {
  id: number;
  organization_id: number;
  name: string;
  canonical_origin: string;
  aliases: string[];
  access_restricted: boolean;
  role: OrganizationInfo['role'];
}

export type OnboardingStep = 'basics' | 'source' | 'advanced' | 'complete';
export type OnboardingSourceChoice = 'undecided' | 'connect_search_console' | 'import_search_console' | 'skip' | 'synthetic_demo';

export interface ProjectConfigurationInfo {
  project_id: number;
  canonical_origin: string;
  target_country: string;
  target_languages: string[];
  business_goal: string;
  timezone: string;
  audience: string;
  offer: string;
  brand_voice: string;
  seed_topics: string[];
  prohibited_claims: string[];
  conversion_goals: string[];
  brand_aliases: string[];
  measurement_notes: string;
  competitor_origins: string[];
  competitor_names: { origin: string; names: string[] }[];
  research_allowed_origins: string[];
  research_blocked_origins: string[];
  rss_feed_urls: string[];
  scope_mode: 'domain' | 'subdomains' | 'path' | 'exact_url';
  scope_path: string;
  scope_protocol: 'http_and_https' | 'configured_only';
  crawl_page_limit: number | null;
  ignored_query_parameters: string[];
  pagination_query_parameters: string[];
  facet_query_parameters: string[];
  query_variant_limit: number;
  business_locations: string[];
  service_areas: string[];
  contact_details: string;
  business_hours: string;
  profile_urls: string[];
  local_eligibility_notes: string;
  source_choice: OnboardingSourceChoice;
  source_state: 'not_selected' | 'disconnected' | 'awaiting_import' | 'skipped' | 'synthetic_demo';
  current_step: OnboardingStep;
  revision: number;
  updated_at: string | null;
}

export interface ProjectSourceInfo {
  id: number;
  provider: string;
  property: string;
  state: 'active' | 'disconnected' | 'unavailable';
  scope_current: boolean;
  scope_kind?: 'exact_origin_url_prefix' | 'verified_domain_page_only' | 'ga4_hostname_only';
  approved_origins?: string[];
  available_api_dimensions?: string[];
  csv_import_supported: boolean;
  oauth_available: boolean;
  api_sync_available: boolean;
  coverage_available?: boolean;
  query_page_available?: boolean;
  query_page_grant_id?: number | null;
  query_page_grant_revision?: number | null;
  credential_status: 'not_connected' | 'reference_reserved';
  sync: null | { status: string; quota_state: string; coverage_start: string | null;
    coverage_end: string | null; fresh_through: string | null; error_category: string; retry_after: string | null };
  latest_import: null | {
    status: string;
    coverage_state: string;
    date_start: string;
    date_end: string;
    export_shape: string;
    source_completeness: string;
    rows_seen: number;
    rows_imported: number;
    row_errors: number;
  };
}

export interface GoogleOAuthGrantInfo {
  id: number;
  state: 'pending_selection' | 'active' | 'reconnect_required' | 'revocation_pending' | 'revoked';
  revision: number;
  verified_at: string;
  sites: { property: string; site_url: string; scope?: 'exact_origin_url_prefix' | 'verified_domain_page_only';
    approved_origins?: string[]; available_dimensions?: string[] }[];
}

export interface SourceQueryInfo {
  id: number;
  query: string;
  date_start: string;
  date_end: string;
  search_type: string;
  import_status: string;
  default_label: 'branded' | 'non_branded' | 'unclassified';
  label: 'branded' | 'non_branded' | 'unclassified';
  review_revision: number;
}

export interface TeamMemberInfo {
  id: number;
  email: string;
  role: OrganizationInfo['role'];
  project_ids: number[];
}

export interface InvitationInfo {
  id: number;
  email: string;
  role: OrganizationInfo['role'];
  state: 'pending' | 'accepted' | 'revoked';
  expires_at: string;
  project_ids: number[];
}

export interface JobStepInfo {
  sequence: number;
  name: string;
  status: string;
  progress_percent: number;
  output: Record<string, unknown>;
  error_category: string;
}

export interface JobCitationInfo {
  id: number;
  source_title: string;
  source_url: string;
  observed_at: string;
}

export interface JobInfo {
  id: number;
  project_id: number;
  status: 'queued' | 'running' | 'waiting_provider' | 'succeeded' | 'failed' | 'cancelled' | 'partially_succeeded';
  progress_percent: number;
  error_category: string;
  retry_of: number | null;
  cancel_requested: boolean;
  updated_at: string;
  output?: Record<string, unknown>;
  steps?: JobStepInfo[];
  citations?: JobCitationInfo[];
  has_more?: boolean;
}

export interface JobScheduleInfo {
  id: number;
  project_id: number;
  enabled: boolean;
  interval_minutes: number;
  next_run_at: string | null;
  last_run_at: string | null;
  skipped_occurrences: number;
  last_error_category: string;
}

@Injectable({ providedIn: 'root' })
export class AccountApi {
  constructor(@Inject(DOCUMENT) private readonly document: Document) {}

  session() {
    return this.request(`${environment.authBase}/auth/session`);
  }

  signup(email: string, password: string) {
    return this.request(`${environment.authBase}/auth/signup`, 'POST', { email, password });
  }

  login(email: string, password: string) {
    return this.request(`${environment.authBase}/auth/login`, 'POST', { email, password });
  }

  authenticateMfa(code: string) {
    return this.request(`${environment.authBase}/auth/2fa/authenticate`, 'POST', { code });
  }

  authenticators() {
    return this.request(`${environment.authBase}/account/authenticators`);
  }

  totpSetup() {
    return this.request(`${environment.authBase}/account/authenticators/totp`);
  }

  activateTotp(code: string) {
    return this.request(`${environment.authBase}/account/authenticators/totp`, 'POST', { code });
  }

  recoveryCodes() {
    return this.request(`${environment.authBase}/account/authenticators/recovery-codes`);
  }

  regenerateRecoveryCodes() {
    return this.request(`${environment.authBase}/account/authenticators/recovery-codes`, 'POST', {});
  }

  logout() {
    return this.request(`${environment.authBase}/auth/session`, 'DELETE');
  }

  requestPasswordReset(email: string) {
    return this.request(`${environment.authBase}/auth/password/request`, 'POST', { email });
  }

  passwordResetInfo(key: string) {
    return this.request(`${environment.authBase}/auth/password/reset`, 'GET', undefined, {
      'X-Password-Reset-Key': key,
    });
  }

  resetPassword(key: string, password: string) {
    return this.request(`${environment.authBase}/auth/password/reset`, 'POST', { key, password });
  }

  changePassword(currentPassword: string, newPassword: string) {
    return this.request(`${environment.apiBase}/account/change-password/`, 'POST', {
      current_password: currentPassword,
      new_password: newPassword,
    });
  }

  reauthenticate(password: string) {
    return this.request(`${environment.authBase}/auth/reauthenticate`, 'POST', { password });
  }

  requestEmailChange(email: string) {
    return this.request(`${environment.authBase}/account/email`, 'POST', { email });
  }

  sessions() {
    return this.request(`${environment.authBase}/auth/sessions`);
  }

  endSessions(sessions: number[]) {
    return this.request(`${environment.authBase}/auth/sessions`, 'DELETE', { sessions });
  }

  logoutAll() {
    return this.request(`${environment.apiBase}/account/logout-all/`, 'POST', {});
  }

  productLanguage() {
    return this.request(`${environment.apiBase}/account/product-language/`);
  }

  saveProductLanguage(language: 'en' | 'tr') {
    return this.request(`${environment.apiBase}/account/product-language/`, 'POST', { language });
  }

  platformProviders() {
    return this.request(`${environment.apiBase}/platform/providers/`);
  }

  acquisitionMilestones() {
    return this.request(`${environment.apiBase}/platform/acquisition/milestones/`);
  }

  publicAnalyticsObservations() {
    return this.request(`${environment.apiBase}/platform/acquisition/public-observations/`);
  }

  trialPaidCohort(month = '') {
    return this.request(`${environment.apiBase}/platform/acquisition/trial-paid-cohorts/${month ? encodeURIComponent(month) + '/' : ''}`);
  }

  platformModels() {
    return this.request(`${environment.apiBase}/platform/models/`);
  }

  savePlatformModel(data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/platform/models/`, 'POST', data);
  }

  platformAIRouting() {
    return this.request(`${environment.apiBase}/platform/ai-routing/`);
  }

  savePlatformAIRouting(data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/platform/ai-routing/`, 'POST', data);
  }

  removePlatformAIRouting(revision: number, policyId: number) {
    return this.request(`${environment.apiBase}/platform/ai-routing/`, 'DELETE', { revision, policy_id: policyId });
  }

  platformGoogleOAuthApp() {
    return this.request(`${environment.apiBase}/platform/integrations/google-oauth-app/`);
  }

  platformGoogleAnalyticsApp() {
    return this.request(`${environment.apiBase}/platform/integrations/google-analytics-app/`);
  }

  platformGoogleBusinessApp(method: 'GET' | 'POST' | 'DELETE' = 'GET', payload?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/platform/integrations/google-business-app/`, method, payload);
  }

  platformPaddleSeller(environmentName: 'sandbox' | 'live') {
    return this.request(`${environment.apiBase}/platform/billing/paddle/${environmentName}/`);
  }

  setPlatformPaddleSeller(environmentName: 'sandbox' | 'live', data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/platform/billing/paddle/${environmentName}/`, 'POST', data);
  }

  revokePlatformPaddleSeller(environmentName: 'sandbox' | 'live') {
    return this.request(`${environment.apiBase}/platform/billing/paddle/${environmentName}/`, 'DELETE');
  }

  rotatePlatformPaddleApiKey(environmentName: 'sandbox' | 'live', apiKey: string) {
    return this.request(`${environment.apiBase}/platform/billing/paddle/${environmentName}/api-key/`,
      'POST', { api_key: apiKey });
  }

  retryPlatformPaddleReceipt(receiptId: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/billing/paddle/receipts/${receiptId}/retry/`,
      'POST', { reason });
  }

  inspectPlatformPaddleReceipt(receiptId: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/billing/paddle/receipts/inspect/`, 'POST',
      { receipt_id: receiptId, reason });
  }

  inspectPlatformNotice(organizationId: number, noticeId: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/notices/inspect/`, 'POST',
      { organization_id: organizationId, notice_id: noticeId, reason });
  }

  retryPlatformNotice(noticeId: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/notices/unknown/${noticeId}/retry/`,
      'POST', { reason, acknowledge_possible_duplicate: true });
  }

  inspectPlatformEmailFeedback(userId: number, emailAddressId: number, suppressionId: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/email/suppressions/inspect/`, 'POST',
      { user_id: userId, email_address_id: emailAddressId, suppression_id: suppressionId, reason });
  }

  inspectPlatformAccountMail(userId: number, emailAddressId: number, deliveryId: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/email/deliveries/inspect/`, 'POST',
      { user_id: userId, email_address_id: emailAddressId, delivery_id: deliveryId, reason });
  }

  clearPlatformEmailSuppression(id: number, reason: string) {
    return this.request(`${environment.apiBase}/platform/email/suppressions/${id}/clear/`,
      'POST', { reason, confirm_review: true });
  }

  organizationCheckout(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/checkout/`);
  }

  organizationPaidObservationTiming(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/first-paid/timing/`);
  }

  organizationTrialActivation(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/trial/activation/`);
  }

  organizationTrialPaidTiming(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/first-paid/trial-timing/`);
  }

  organizationTrialPaidWindow(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/first-paid/trial-window/`);
  }

  startOrganizationCheckout(organizationId: number, requestKey: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/checkout/`,
      'POST', { request_key: requestKey });
  }

  createOrganizationPortal(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/portal/`, 'POST', {});
  }

  resolveCheckoutTransaction(transactionId: string) {
    return this.request(`${environment.apiBase}/billing/checkout/resolve/?transaction_id=${encodeURIComponent(transactionId)}`);
  }

  checkoutLinkReceipt(organizationId: number, attemptId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/checkout/${attemptId}/link-receipt/`);
  }

  acknowledgeCheckoutLink(organizationId: number, attemptId: number, proof: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/billing/checkout/${attemptId}/link-receipt/`,
      'POST', { receipt_proof: proof, acknowledge_link_received: true });
  }

  startGA4OAuth(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/oauth/start/`,
      'POST', {});
  }

  ga4Grants(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/oauth/grants/`);
  }

  selectGA4Property(organizationId: number, projectId: number, grantId: number, propertyId: string,
    origin: string, expectedRevision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/oauth/grants/${grantId}/select/`,
      'POST', { property_id: propertyId, origin, expected_revision: expectedRevision });
  }

  linkGA4Source(organizationId: number, projectId: number, grantId: number, expectedRevision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/oauth/grants/${grantId}/link/`,
      'POST', { expected_revision: expectedRevision });
  }

  revokeGA4Grant(organizationId: number, projectId: number, grantId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/oauth/grants/${grantId}/revoke/`,
      'POST', {});
  }

  queueGA4Sync(organizationId: number, projectId: number, connectionId: number, day: string,
    reportKind: 'all_channels' | 'organic_search', key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/sources/${connectionId}/sync/`,
      'POST', { day, report_kind: reportKind, idempotency_key: key });
  }

  ga4ConversionCandidates(organizationId: number, projectId: number, connectionId: number, dateStart: string, dateEnd: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/sources/${connectionId}/conversion-candidates/`, 'POST', { date_start: dateStart, date_end: dateEnd });
  }

  ga4StreamMappings(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/stream-mappings/`);
  }

  confirmGa4StreamMapping(organizationId: number, projectId: number, selection: { connection_id: number; stream_id: string; origin: string; attestation: string }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/stream-mappings/`, 'POST', selection);
  }

  revokeGa4StreamMapping(organizationId: number, projectId: number, mappingId: number, revision: number, reason: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/stream-mappings/${mappingId}/revoke/`, 'POST', { revision, reason });
  }

  ga4SyncStatus(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/sources/${connectionId}/sync/status/`);
  }

  cancelGA4Sync(organizationId: number, projectId: number, connectionId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/sources/${connectionId}/sync/${jobId}/cancel/`,
      'POST', {});
  }

  ga4QualityHistory(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/sources/${connectionId}/quality/`);
  }

  saveGA4Quality(organizationId: number, projectId: number, connectionId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/analytics/sources/${connectionId}/quality/reviews/`,
      'POST', data);
  }

  setPlatformGoogleOAuthApp(clientId: string, clientSecret: string, redirectUri: string) {
    return this.request(`${environment.apiBase}/platform/integrations/google-oauth-app/`, 'POST', {
      client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
    });
  }

  revokePlatformGoogleOAuthApp() {
    return this.request(`${environment.apiBase}/platform/integrations/google-oauth-app/`, 'DELETE');
  }

  setPlatformGoogleAnalyticsApp(clientId: string, clientSecret: string, redirectUri: string) {
    return this.request(`${environment.apiBase}/platform/integrations/google-analytics-app/`, 'POST', {
      client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
    });
  }

  revokePlatformGoogleAnalyticsApp() {
    return this.request(`${environment.apiBase}/platform/integrations/google-analytics-app/`, 'DELETE');
  }

  platformPerformanceKey() {
    return this.request(`${environment.apiBase}/platform/integrations/performance-key/`);
  }

  platformYouTubeKey(method: 'GET' | 'POST' | 'DELETE' = 'GET', data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/platform/integrations/youtube-key/`, method, data);
  }

  projectYouTube(organizationId: number, projectId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/youtube-search/`, data ? 'POST' : 'GET', data);
  }

  projectBusinessProfile(organizationId: number, projectId: number, command?: Record<string, unknown>, requestKey?: string) {
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/business-profile/${query}`,
      command ? 'POST' : 'GET', command);
  }

  visibilityPrompts(organizationId: number, projectId: number, setId = '', data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-prompts/${setId ? `${encodeURIComponent(setId)}/` : ''}`, data ? 'POST' : 'GET', data);
  }

  visibilitySamples(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-samples/${jobId ? `${jobId}/` : ''}`, data ? 'POST' : 'GET', data);
  }

  visibilitySchedules(organizationId: number, projectId: number, scheduleId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-schedules/${scheduleId ? `${scheduleId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  visibilityScheduleEstimate(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-schedules/estimate/`, 'POST', data);
  }

  visibilityEntities(organizationId: number, projectId: number, jobId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-samples/${jobId}/entities/`, data ? 'POST' : 'GET', data);
  }

  visibilityCompare(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-history/compare/`, 'GET');
  }
  visibilityHistory(organizationId: number, projectId: number, before: number | null = null) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-history/${before === null ? '' : `?before=${before}`}`, 'GET');
  }

  visibilityDiscoverability(organizationId: number, projectId: number, diagnostics: number | null = null) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-discoverability/${diagnostics === null ? '' : `?diagnostics=${diagnostics}`}`, 'GET');
  }

  botLogs(organizationId: number, projectId: number, jobId = 0, before: number | null = null, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bot-logs/${jobId ? `${jobId}/` : before === null ? '' : `?before=${before}`}`, cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  yandexSyncs(organizationId: number, projectId: number, jobId = 0, before: number | null = null, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/sync/${jobId ? `${jobId}/` : before === null ? '' : `?before=${before}`}`, cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  readonly serpPendingRequests = new Map<string, string>();
  readonly localGridPendingRequests = new Map<string, string>();
  readonly keywordPendingRequests = new Map<string, string>();
  readonly backlinkPendingRequests = new Map<string, string>();
  readonly domainMetricsPendingRequests = new Map<string, string>();
  readonly trafficPendingRequests = new Map<string, string>();
  readonly repositoryPendingRequests = new Map<string, string>();
  readonly repositoryPatchPendingRequests = new Map<string, string>();

  repositoryPatches(organizationId: number, projectId: number, jobId: number, draftId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repository-analysis/${jobId}/patches/${draftId ? `${draftId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  repositoryAnalysis(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repository-analysis/${jobId ? `${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  repositoryConnections(organizationId: number, projectId: number, before: number | null = null) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repositories/${before === null ? '' : `?before=${before}`}`, 'GET');
  }

  repositoryConsent(organizationId: number, projectId: number, data: Record<string, unknown>, write = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repositories/${write ? 'write-consent' : 'consent'}/`, 'POST', data);
  }

  /** C11.1c1: consent for the separate Issues App (Issues:write/Metadata:read, no commit and no code access). */
  repositoryIssuesConsent(organizationId: number, projectId: number, data: { repository: string; repository_id: number; acknowledge_issue_creation_access: boolean }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repositories/issues-consent/`, 'POST', data);
  }

  repositoryDisconnect(organizationId: number, projectId: number, grantId: number, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repositories/grants/${grantId}/revoke/`, 'POST', { revision });
  }

  repositoryReportRevoked(organizationId: number, projectId: number, sourceId: number, unknown: boolean) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/repositories/${unknown ? 'consents' : 'grants'}/${sourceId}/report-revoked/`, 'POST', { remote_revocation_completed: true });
  }

  serp(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/serp/${jobId ? `jobs/${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  /** C18.2: Maps grid history (GET), one run's evidence (GET with jobId) and run/cancel decisions (POST). */
  localGrid(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/local-grid/${jobId ? `jobs/${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  /** C19.1c: DataForSEO domain rank + spam score history (GET), one run's values (GET with jobId) and run/cancel decisions (POST). */
  domainMetrics(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/domain-metrics/${jobId ? `jobs/${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  backlinks(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/${jobId ? `jobs/${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  trafficEstimates(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/traffic-estimates/${jobId ? `jobs/${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  keywords(organizationId: number, projectId: number, jobId = 0, data?: Record<string, unknown>, query: Record<string, string> = {}) {
    const params = new URLSearchParams(query).toString();
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/keywords/${jobId ? `jobs/${jobId}/` : ''}${params ? `?${params}` : ''}`, data ? 'POST' : 'GET', data);
  }

  serpOverlap(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/serp/overlap/`, 'GET');
  }

  startYandexSync(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/sync/`, 'POST', selection);
  }

  reportYandexRefreshRevoked(organizationId: number, projectId: number, grantId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/grants/${grantId}/refresh-report-revoked/`, 'POST', { remote_revocation_completed: true });
  }

  wordpressOverview(organizationId: number, projectId: number, before: number | null = null) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/${before === null ? '' : `?before=${before}`}`, 'GET');
  }

  connectWordpress(organizationId: number, projectId: number, selection: { site_url: string; username: string; application_password: string; mode: string }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/connect/`, 'POST', selection);
  }

  disconnectWordpress(organizationId: number, projectId: number, connectionId: number, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/connections/${connectionId}/disconnect/`, 'POST', { revision });
  }

  setWordpressMode(organizationId: number, projectId: number, connectionId: number, revision: number, mode: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/connections/${connectionId}/mode/`, 'POST', { revision, mode });
  }

  wordpressPreview(organizationId: number, projectId: number, revisionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/preview/${revisionId}/`, 'GET');
  }

  publishWordpress(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/publications/`, 'POST', selection);
  }

  reconcileWordpress(organizationId: number, projectId: number, publicationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/wordpress/publications/${publicationId}/reconcile/`, 'POST', {});
  }

  siteApiOverview(organizationId: number, projectId: number, before: number | null = null) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-api/${before === null ? '' : `?before=${before}`}`, 'GET');
  }

  siteApiPreview(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-api/preview/`, 'POST', selection);
  }

  siteApiValidate(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-api/validate/`, 'POST', selection);
  }

  publishSiteApi(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-api/publications/`, 'POST', selection);
  }

  reconcileSiteApi(organizationId: number, projectId: number, publicationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-api/publications/${publicationId}/reconcile/`, 'POST', {});
  }

  metaOverview(organizationId: number, projectId: number, before: number | null = null) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/${before === null ? '' : `?before=${before}`}`, 'GET');
  }

  startMetaConsent(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/oauth/start/`, 'POST', {});
  }

  selectMetaPage(organizationId: number, projectId: number, connectionId: number, revision: number, pageId: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/connections/${connectionId}/select/`, 'POST', { revision, page_id: pageId });
  }

  disconnectMeta(organizationId: number, projectId: number, connectionId: number, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/connections/${connectionId}/disconnect/`, 'POST', { revision });
  }

  scheduleMeta(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/schedules/`, 'POST', selection);
  }

  metaScheduleAction(organizationId: number, projectId: number, scheduleId: number, action: 'cancel' | 'refresh' | 'reconcile') {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/schedules/${scheduleId}/${action}/`, 'POST', {});
  }

  collectMetaInsights(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/meta/insights/`, 'POST', selection);
  }

  bingGrants(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/grants/`, 'GET');
  }

  connectBingApiKey(organizationId: number, projectId: number, origin: string, apiKey: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/api-key/`, 'POST', { origin, api_key: apiKey });
  }

  startBingConsent(organizationId: number, projectId: number, origin: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/oauth/start/`, 'POST', { origin });
  }

  disconnectBingGrant(organizationId: number, projectId: number, grantId: number, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/grants/${grantId}/disconnect/`, 'POST', { revision });
  }

  reportBingExchangeRevoked(organizationId: number, projectId: number, intentId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/exchanges/${intentId}/report-revoked/`, 'POST', { remote_revocation_completed: true });
  }

  bingSyncs(organizationId: number, projectId: number, jobId = 0, before: number | null = null, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/sync/${jobId ? `${jobId}/` : before === null ? '' : `?before=${before}`}`, cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  startBingSync(organizationId: number, projectId: number, selection: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bing/sync/`, 'POST', selection);
  }

  yandexGrants(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/grants/`, 'GET');
  }

  reportYandexExchangeRevoked(organizationId: number, projectId: number, intentId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/exchanges/${intentId}/report-revoked/`, 'POST', { remote_revocation_completed: true });
  }

  startYandexConsent(organizationId: number, projectId: number, origin: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/oauth/start/`, 'POST', { origin });
  }

  revokeYandexGrant(organizationId: number, projectId: number, grantId: number, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/grants/${grantId}/revoke/`, 'POST', { revision });
  }

  yandexImports(organizationId: number, projectId: number, jobId = 0, before: number | null = null, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/imports/${jobId ? `${jobId}/` : before === null ? '' : `?before=${before}`}`, cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  uploadYandex(organizationId: number, projectId: number, file: Blob, metadata: Record<string, string>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/yandex/imports/`, 'POST', undefined,
      { ...metadata, 'Content-Type': 'text/csv' }, file);
  }

  uploadBotLogs(organizationId: number, projectId: number, file: Blob, metadata: Record<string, string>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/bot-logs/`, 'POST', undefined,
      { ...metadata, 'Content-Type': 'application/x-ndjson' }, file);
  }

  setPlatformPerformanceKey(apiKey: string) {
    return this.request(`${environment.apiBase}/platform/integrations/performance-key/`, 'POST', { api_key: apiKey });
  }

  revokePlatformPerformanceKey() {
    return this.request(`${environment.apiBase}/platform/integrations/performance-key/`, 'DELETE');
  }

  addPlatformProvider(key: string, name: string, kind: string, baseUrl: string) {
    return this.request(`${environment.apiBase}/platform/providers/`, 'POST', {
      key, name, kind, base_url: baseUrl,
    });
  }

  addPlatformAccount(providerId: number, label: string, secret: string) {
    return this.request(`${environment.apiBase}/platform/providers/${providerId}/accounts/`, 'POST', { label, secret });
  }

  setPlatformCredential(providerId: number, accountId: number, secret: string) {
    return this.request(`${environment.apiBase}/platform/providers/${providerId}/accounts/${accountId}/credential/`,
      'POST', { secret });
  }

  revokePlatformCredential(providerId: number, accountId: number) {
    return this.request(`${environment.apiBase}/platform/providers/${providerId}/accounts/${accountId}/credential/`,
      'DELETE');
  }

  organizationProviderAccounts(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/provider-accounts/`);
  }

  projectAITextCatalog(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-text/`);
  }

  projectAIRouting(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-routing/`);
  }

  saveProjectAIRouting(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-routing/`,
      'POST', data);
  }

  removeProjectAIRouting(organizationId: number, projectId: number, revision: number, policyId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-routing/`,
      'DELETE', { revision, policy_id: policyId });
  }

  createAIText(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-text/`,
      'POST', data);
  }

  aiTextJob(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-text/${jobId}/`);
  }

  projectResearch(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/research/`);
  }

  brandProfileProposals(organizationId: number, projectId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/brand-profile-proposals/`, data ? 'POST' : 'GET', data);
  }

  competitorCandidates(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/competitor-candidates/`);
  }

  competitorChecks(organizationId: number, projectId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-checks/`, data ? 'POST' : 'GET', data);
  }

  projectTopics(organizationId: number, projectId: number, snapshotId = 0, candidateIndex?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/topics/${snapshotId ? `${snapshotId}/` : ''}${candidateIndex === undefined ? '' : `${candidateIndex}/`}`);
  }

  saveProjectTopic(organizationId: number, projectId: number, snapshotId: number, candidateIndex: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/topics/${snapshotId}/${candidateIndex}/`, 'POST', data);
  }

  discoverProjectTopics(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/topics/`, 'POST', data);
  }

  projectTopicJob(organizationId: number, projectId: number, jobId: number, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/topics/jobs/${jobId}/`, cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  projectTopicReview(organizationId: number, projectId: number, reviewId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/topics/reviews/${reviewId}/`);
  }

  queueProjectResearch(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/research/`, 'POST', data);
  }

  projectResearchJob(organizationId: number, projectId: number, jobId: number, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/research/${jobId}/`,
      cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  projectBriefs(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/briefs/`);
  }

  projectContent(organizationId: number, projectId: number, itemId = 0, before?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content/${itemId ? `${itemId}/` : ''}${before ? `?before=${before}` : ''}`);
  }

  /** C20.1c: read-only writing sub-scores for one saved revision, computed on read (C20.1b). */
  contentScores(organizationId: number, projectId: number, revisionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content/revisions/${revisionId}/scores/`);
  }

  saveProjectContent(organizationId: number, projectId: number, itemId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content/${itemId ? `${itemId}/` : ''}`, 'POST', data);
  }

  contentGeneration(organizationId: number, projectId: number, jobId = 0, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content-generation/${jobId ? `${jobId}/` : ''}`,
      cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  generateProjectContent(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content-generation/`, 'POST', data);
  }

  createProjectBrief(organizationId: number, projectId: number, data: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/briefs/`, 'POST', data);
  }

  projectBrief(organizationId: number, projectId: number, briefId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/briefs/${briefId}/`);
  }

  firstProjectAudit(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/`);
  }

  firstProjectAuditCompletion(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/completion/`);
  }

  firstProjectAuditActionSource(organizationId: number, projectId: number, actionId: string, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/actions/${actionId}/${revision}/`);
  }

  firstProjectAuditUsefulness(organizationId: number, projectId: number, actionId?: string, revision?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/${actionId ? `actions/${actionId}/${revision}/usefulness/` : 'usefulness/'}`);
  }

  firstProjectAuditUsefulnessTiming(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/usefulness/timing/`);
  }

  acknowledgeFirstProjectAuditUsefulness(organizationId: number, projectId: number, actionId: string, revision: number, proof: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/actions/${actionId}/${revision}/usefulness/`,
      'POST', { receipt_proof: proof, acknowledge_useful_next_action: true });
  }

  startFirstProjectAudit(organizationId: number, projectId: number, pageLimit: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/`, 'POST',
      { page_limit: pageLimit, idempotency_key: crypto.randomUUID().replaceAll('-', '') });
  }

  firstProjectAuditJob(organizationId: number, projectId: number, jobId: number, cancel = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/${jobId}/`,
      cancel ? 'POST' : 'GET', cancel ? {} : undefined);
  }

  retryFirstProjectAudit(organizationId: number, projectId: number, jobId: number, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/first-audit/${jobId}/`,
      'POST', { idempotency_key: key });
  }

  aiTextHistory(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-text/history/`);
  }

  cancelAIText(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/ai-text/${jobId}/`,
      'POST', {});
  }

  addOrganizationProviderAccount(organizationId: number, providerId: number, label: string, secret: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/provider-accounts/`,
      'POST', { provider_id: providerId, label, secret });
  }

  setOrganizationProviderCredential(organizationId: number, accountId: number, secret: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/provider-accounts/${accountId}/credential/`,
      'POST', { secret });
  }

  revokeOrganizationProviderCredential(organizationId: number, accountId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/provider-accounts/${accountId}/credential/`,
      'DELETE');
  }

  organizationPerformanceKey(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/performance-key/`);
  }

  setOrganizationPerformanceKey(organizationId: number, apiKey: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/performance-key/`,
      'POST', { api_key: apiKey });
  }

  revokeOrganizationPerformanceKey(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/performance-key/`, 'DELETE');
  }

  organizations() {
    return this.request(`${environment.apiBase}/organizations/`);
  }

  createOrganization(name: string) {
    return this.request(`${environment.apiBase}/organizations/`, 'POST', { name });
  }

  updateOrganization(id: number, name: string) {
    return this.request(`${environment.apiBase}/organizations/${id}/`, 'PATCH', { name });
  }

  projects(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/`);
  }

  projectOrganizer(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/project-organizer/`);
  }

  createProjectFolder(organizationId: number, name: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/project-organizer/folders/`, 'POST', { name });
  }

  renameProjectFolder(organizationId: number, folderId: number, name: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/project-organizer/folders/${folderId}/`, 'PATCH', { name });
  }

  deleteProjectFolder(organizationId: number, folderId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/project-organizer/folders/${folderId}/`, 'DELETE');
  }

  placeProject(organizationId: number, projectId: number, placement: { starred?: boolean; folder_id?: number | null }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/project-organizer/projects/${projectId}/`, 'PUT', placement);
  }

  /** C17.2d: organization-shared keyword lists (keyword text only) and portfolios (named project groups). */
  keywordLists(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/keyword-lists/`);
  }

  saveKeywordList(organizationId: number, listId: number | null, body: { name?: string; keywords?: string[] }) {
    return listId === null
      ? this.request(`${environment.apiBase}/organizations/${organizationId}/keyword-lists/`, 'POST', body)
      : this.request(`${environment.apiBase}/organizations/${organizationId}/keyword-lists/${listId}/`, 'PATCH', body);
  }

  deleteKeywordList(organizationId: number, listId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/keyword-lists/${listId}/`, 'DELETE');
  }

  applyKeywordList(organizationId: number, projectId: number, body: { list_id: number; location_code: number; language_code: string; device: string }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/apply-keyword-list/`, 'POST', body);
  }

  portfolios(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/portfolios/`);
  }

  savePortfolio(organizationId: number, portfolioId: number | null, body: { name?: string; project_ids?: number[] }) {
    return portfolioId === null
      ? this.request(`${environment.apiBase}/organizations/${organizationId}/portfolios/`, 'POST', body)
      : this.request(`${environment.apiBase}/organizations/${organizationId}/portfolios/${portfolioId}/`, 'PATCH', body);
  }

  deletePortfolio(organizationId: number, portfolioId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/portfolios/${portfolioId}/`, 'DELETE');
  }

  portfolioSummary(organizationId: number, portfolioId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/portfolios/${portfolioId}/summary/`);
  }

  createProject(
    organizationId: number,
    name: string,
    canonicalOrigin: string,
    aliases: string[],
    accessRestricted: boolean,
  ) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/`, 'POST', {
      name,
      canonical_origin: canonicalOrigin,
      aliases,
      access_restricted: accessRestricted,
    });
  }

  updateProject(
    organizationId: number,
    projectId: number,
    details: { name: string; canonical_origin: string; aliases: string[]; access_restricted: boolean },
  ) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/`, 'PATCH', details);
  }

  projectOnboarding(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/onboarding/`);
  }

  projectSources(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/`);
  }

  searchPerformance(organizationId: number, projectId: number, connectionId: number, days: 7 | 28 | 90) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/performance/?days=${days}`);
  }

  searchPerformanceCompare(organizationId: number, projectId: number, connectionId: number, dimension: 'query' | 'page', days: 7 | 28) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/performance/compare/?dimension=${dimension}&days=${days}`);
  }

  searchPerformanceOpportunities(organizationId: number, projectId: number, connectionId: number, dimension: 'query' | 'page', days: 7 | 28) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/performance/opportunities/?dimension=${dimension}&days=${days}`);
  }

  indexationEvidence(organizationId: number, projectId: number, crawlRunId?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/indexation/`
      + (crawlRunId ? `?crawl_run_id=${crawlRunId}` : ''));
  }

  buildIndexationEvidence(organizationId: number, projectId: number, crawlRunId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/indexation/`,
      'POST', { crawl_run_id: crawlRunId });
  }

  performanceAudits(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/performance/`);
  }

  startPerformanceAudit(organizationId: number, projectId: number, target: string,
    grain: string, strategy: string, sources: string[], key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/performance/`,
      'POST', { target, grain, strategy, sources, idempotency_key: key });
  }

  performanceAuditDetail(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/performance/${jobId}/`);
  }

  projectCruxHistory(organizationId: number, projectId: number, observationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crux-history/${observationId}/`);
  }

  projectCruxMaterialPolicy(organizationId: number, projectId: number, observationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crux-history/${observationId}/material-policy/`);
  }

  cancelPerformanceAudit(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/performance/${jobId}/cancel/`,
      'POST', {});
  }

  googleOAuthGrants(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/search-console/oauth/grants/`);
  }

  startGoogleOAuth(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/search-console/oauth/start/`, 'POST', {});
  }

  selectGoogleSite(organizationId: number, projectId: number, grantId: number, revision: number, siteUrl: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/search-console/oauth/grants/${grantId}/select/`,
      'POST', { revision, site_url: siteUrl });
  }

  googleImportCandidates(organizationId: number, projectId: number, grantId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/search-console/oauth/grants/${grantId}/import-candidates/`,
      'POST', {});
  }

  importGoogleProperties(organizationId: number, projectId: number, grantId: number,
    properties: ({ site_url: string } | { site_url: string; origin: string })[]) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/search-console/oauth/grants/${grantId}/import/`,
      'POST', { properties });
  }

  revokeGoogleOAuth(organizationId: number, projectId: number, grantId: number, revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/search-console/oauth/grants/${grantId}/revoke/`,
      'POST', { revision });
  }

  startSearchConsoleSync(organizationId: number, projectId: number, connectionId: number,
    day: string, dimensions: string[], key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/sync/`,
      'POST', { day, dimensions, idempotency_key: key });
  }

  searchConsoleSyncStatus(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/sync/status/`);
  }

  searchConsoleQueryPages(organizationId: number, projectId: number, connectionId: number,
    data?: Record<string, unknown>, jobId?: number, requestKey?: string) {
    const query = jobId ? `?job_id=${jobId}` : requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/query-page/${query}`,
      data ? 'POST' : 'GET', data);
  }

  cancelSearchConsoleSync(organizationId: number, projectId: number, connectionId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/sync/${jobId}/cancel/`,
      'POST', {});
  }

  startSearchConsoleBackfill(organizationId: number, projectId: number, connectionId: number,
    startDay: string, endDay: string, dimension: string, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/backfill/`,
      'POST', { start_day: startDay, end_day: endDay, dimension, idempotency_key: key });
  }

  searchConsoleBackfillStatus(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/backfill/status/`);
  }

  cancelSearchConsoleBackfill(organizationId: number, projectId: number, connectionId: number, backfillId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/backfill/${backfillId}/cancel/`,
      'POST', {});
  }

  createSearchConsoleSchedule(organizationId: number, projectId: number, connectionId: number, dimension: string, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/sync-schedule/`,
      'POST', { dimension, idempotency_key: key });
  }

  searchConsoleScheduleStatus(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/sync-schedule/status/`);
  }

  toggleSearchConsoleSchedule(organizationId: number, projectId: number, connectionId: number,
    scheduleId: number, enabled: boolean) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/sync-schedule/${scheduleId}/toggle/`,
      'POST', { enabled });
  }

  startSearchConsoleCoverage(organizationId: number, projectId: number, connectionId: number,
    inspectionUrl: string, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/coverage/`,
      'POST', { inspection_url: inspectionUrl, idempotency_key: key });
  }

  searchConsoleCoverageStatus(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/coverage/status/`);
  }

  cancelSearchConsoleCoverage(organizationId: number, projectId: number, connectionId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/coverage/${jobId}/cancel/`,
      'POST', {});
  }

  sourceImportHistory(organizationId: number, projectId: number, connectionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/imports/`);
  }

  sourceOpportunityPreview(organizationId: number, projectId: number, connectionId: number, importId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/imports/${importId}/opportunities/`);
  }

  projectFindings(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/`);
  }

  /** C11.1d: send-to overview (endpoints by host, issues repositories, delivery log, `can_manage`). */
  projectSendTo(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/`);
  }

  /** C11.1d: add one webhook endpoint (`{name, url}`, managers); the signing secret is only in this 201 answer. */
  createProjectSendToWebhook(organizationId: number, projectId: number, command: { name: string; url: string }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/webhooks/`, 'POST', command);
  }

  disableProjectSendToWebhook(organizationId: number, projectId: number, webhookId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/webhooks/${webhookId}/disable/`, 'POST', {});
  }

  /** C11.2e: add one Jira Cloud project or Trello list (managers); `credentials` are write-only and never come back. */
  createProjectSendToTaskTool(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/task-tools/`, 'POST', command);
  }

  disableProjectSendToTaskTool(organizationId: number, projectId: number, taskToolId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/task-tools/${taskToolId}/disable/`, 'POST', {});
  }

  /** C11.1d: the exact message (or rendered issue with `github_grant_id`, card/issue with `task_tool_id`) for one finding or action. */
  previewProjectSendTo(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/preview/`, 'POST', command);
  }

  /** C11.1d: approve one previewed message (its `message_sha256`) for exactly one destination; 202. */
  sendProjectSendTo(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/send-to/deliveries/`, 'POST', command);
  }

  projectReports(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/reports/`);
  }

  projectReportDocuments(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-documents/`);
  }

  /** C10.4b: freeze one report document (`{request_key, template, title, sources}`); a replay by `request_key` answers 200. */
  createProjectReportDocument(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-documents/`, 'POST', command);
  }

  projectReportDocument(organizationId: number, projectId: number, documentId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-documents/${documentId}/`);
  }

  /** C10.4c: the organization's report branding state (`organization-report-branding-v1`); any member reads, `can_edit` says who writes. */
  organizationReportBranding(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/report-branding/`);
  }

  /** C10.4c: set the display name and two colours; `expected_revision` is 0 for none yet, else the revision that was loaded. */
  saveOrganizationReportBranding(organizationId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/report-branding/`, 'POST', command);
  }

  /** C10.4c: remove the branding (and its logo); documents already issued keep their frozen copy. */
  clearOrganizationReportBranding(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/report-branding/`, 'DELETE');
  }

  /** C10.4c: replace the logo with a raw PNG/JPEG body; the server decides the type from the bytes. */
  uploadOrganizationReportLogo(organizationId: number, expectedRevision: number, file: Blob) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/report-branding/logo/?expected_revision=${expectedRevision}`,
      'POST', undefined, { 'Content-Type': 'application/octet-stream' }, file);
  }

  /** C10.4c: remove only the logo. */
  removeOrganizationReportLogo(organizationId: number, expectedRevision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/report-branding/logo/?expected_revision=${expectedRevision}`, 'DELETE');
  }

  /** C10.4d2: the project's live report links (`project-report-live-share-v1`); owners and admins only (403 for others). */
  projectReportLiveShares(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-live-shares/`);
  }

  /** C10.4d2: issue one live link (`{document_id, request_key, intended_recipient, expires_hours, acknowledge_link_access}`); a replay answers 200 without the link. */
  createProjectReportLiveShare(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-live-shares/`, 'POST', command);
  }

  /** C10.4d2: revoke one live link (idempotent). */
  revokeProjectReportLiveShare(organizationId: number, projectId: number, shareId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-live-shares/${shareId}/revoke/`, 'POST', {});
  }

  /** C26.1d: the project's read tokens (`project-read-token-v1`, owners/admins; 403 for everyone else). */
  projectReadTokens(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/read-tokens/`);
  }

  /** C26.1d: issue one read token (`{name, expires_days, request_key}`); 201 returns the token once, a replay answers 200 without it. */
  createProjectReadToken(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/read-tokens/`, 'POST', command);
  }

  /** C26.1d: revoke one read token (idempotent; the server requires the empty JSON object). */
  revokeProjectReadToken(organizationId: number, projectId: number, tokenId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/read-tokens/${tokenId}/revoke/`, 'POST', {});
  }

  /** C10.4e1: the project's report email log (`report-email-delivery-v1`); any member reads, addresses for owners/admins only. */
  projectReportDeliveries(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-deliveries/`);
  }

  /** C10.4e1: the exact subject and body for `{document_id, recipient, language}` and its `message_sha256`; owners/admins only. */
  previewProjectReportDelivery(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-deliveries/preview/`, 'POST', command);
  }

  /** C10.4e1: approve the previewed message (`message_sha256`, `acknowledge_external_delivery`, optional `resend_of`); 202, the same delivery on a repeat. */
  approveProjectReportDelivery(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-deliveries/`, 'POST', command);
  }

  /** C10.4e2: the project's AI report summaries and their draft jobs (`report-summary-v1`); any member reads. */
  projectReportSummaries(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-summaries/`);
  }

  /** C10.4e2: queue one AI summary draft (owners/admins; 202 `{draft, rules}`, the same job for a repeated `idempotency_key`). */
  queueProjectReportSummary(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-summaries/`, 'POST', command);
  }

  /** C10.4e2: approve/reject a draft or withdraw an approved summary by its shown `sentences_sha256` (owners/admins; 200 `{summary}`). */
  reviewProjectReportSummary(organizationId: number, projectId: number, summaryId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-summaries/${summaryId}/review/`, 'POST', command);
  }

  /** C13.3b: the project's AI keyword cluster name reviews and their draft jobs (`keyword-cluster-review-v1`); any member reads. */
  projectKeywordClusterReviews(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/keyword-cluster-reviews/`);
  }

  /** C13.3b: queue one AI cluster name draft (members who can launch jobs; 202 `{draft, rules}`, the same job for a repeated `idempotency_key`). */
  queueProjectKeywordClusterReview(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/keyword-cluster-reviews/`, 'POST', command);
  }

  /** C13.3b: approve/reject a draft or withdraw an approved review by its shown `review_sha256` (owners/admins; 200 `{review}`). */
  reviewProjectKeywordCluster(organizationId: number, projectId: number, reviewId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/keyword-cluster-reviews/${reviewId}/review/`, 'POST', command);
  }

  /** C10.4f: report schedules, their occurrences and pending deliveries (`report-schedule-v1`); any member reads, addresses for owners/admins only. */
  projectReportSchedules(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-schedules/`);
  }

  /** C10.4f: create one schedule (owners/admins; 201 new, 200 for a repeated `request_key`). */
  createProjectReportSchedule(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-schedules/`, 'POST', command);
  }

  /** C10.4f: pause (`{enabled: false}`) or resume from now (`{enabled: true}`) one schedule. */
  setProjectReportScheduleEnabled(organizationId: number, projectId: number, scheduleId: number, enabled: boolean) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-schedules/${scheduleId}/enabled/`, 'POST', { enabled });
  }

  /** C10.4f: approve the previewed message of one pending scheduled delivery (`{message_sha256, acknowledge_external_delivery}`; 202). */
  approveProjectReportPending(organizationId: number, projectId: number, pendingId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-schedules/pending/${pendingId}/approve/`, 'POST', command);
  }

  /** C10.4f: dismiss one pending scheduled delivery (idempotent; never sent). */
  dismissProjectReportPending(organizationId: number, projectId: number, pendingId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-schedules/pending/${pendingId}/dismiss/`, 'POST', {});
  }

  projectSummaryPreference(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/summary-preference/`);
  }

  projectAlertPreference(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/alert-preference/`);
  }

  projectCruxAlertPreference(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crux-alert-preference/`);
  }

  saveProjectCruxAlertPreference(organizationId: number, projectId: number, frequency: 'off' | 'daily', revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crux-alert-preference/`,
      'POST', { frequency, expected_revision: revision });
  }

  saveProjectAlertPreference(organizationId: number, projectId: number, frequency: 'off' | 'daily',
                             sourceFamilies: ('crawl_failure' | 'integration_health' | 'rank_tracking')[], revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/alert-preference/`,
      'POST', { frequency, source_families: sourceFamilies, expected_revision: revision });
  }

  projectSummaryDeliveries(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/summary-deliveries/`);
  }

  projectAlertDeliveries(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/alert-deliveries/`);
  }

  projectCruxAlertDeliveries(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crux-alert-deliveries/`);
  }

  projectSupportJobReference(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/support-job-reference/${jobId}/`);
  }

  projectSupportRequests(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/support-requests/`);
  }

  projectSupportRequest(organizationId: number, projectId: number, requestId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/support-requests/${requestId}/`);
  }

  createProjectSupportRequest(organizationId: number, projectId: number, command: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/support-requests/`, 'POST', command);
  }

  projectCrawlFailures(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crawl-failures/`);
  }

  /** `segmentId` (C01.5a) scores only that saved URL segment; leave it out for the whole site. */
  projectSiteHealth(organizationId: number, projectId: number, segmentId?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/${segmentQuery(segmentId)}`);
  }

  buildProjectSiteHealth(organizationId: number, projectId: number, crawlRunId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/`,
      'POST', { crawl_run_id: crawlRunId });
  }

  projectSiteHealthDetail(organizationId: number, projectId: number, crawlRunId: number, segmentId?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/${crawlRunId}/${segmentQuery(segmentId)}`);
  }

  compareProjectSiteHealth(organizationId: number, projectId: number, baseCrawlRunId: number, targetCrawlRunId: number, segmentId?: number) {
    const query = new URLSearchParams({ base: String(baseCrawlRunId), target: String(targetCrawlRunId) });
    if (segmentId !== undefined) query.set('segment', String(segmentId));
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/compare/?${query}`);
  }

  /** C04.2c: page membership between two crawls (`crawl-pages-compare-v1`); without `base` the previous eligible crawl. */
  projectCrawlPagesCompare(organizationId: number, projectId: number, targetCrawlRunId: number, baseCrawlRunId?: number) {
    const query = new URLSearchParams({ target: String(targetCrawlRunId) });
    if (baseCrawlRunId !== undefined) query.set('base', String(baseCrawlRunId));
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crawl-pages/compare/?${query}`);
  }

  /** C12.2: statistics of one completed crawl (`crawl-statistics-v1`); without a crawl id the server uses the latest eligible one. */
  projectCrawlStatistics(organizationId: number, projectId: number, crawlRunId?: number) {
    const query = crawlRunId === undefined ? '' : `?${new URLSearchParams({ crawl: String(crawlRunId) })}`;
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/crawl-statistics/${query}`);
  }

  /** C13.3a: the project's keyword clusters (`keyword-clusters-v1`); every filter is optional (server defaults: 3 shared URLs, all devices, C13.1 order). */
  projectKeywordClusters(organizationId: number, projectId: number, filters: { minShared?: number; device?: string; preset?: string } = {}) {
    const query = new URLSearchParams();
    if (filters.minShared !== undefined) query.set('min_shared', String(filters.minShared));
    if (filters.device) query.set('device', filters.device);
    if (filters.preset) query.set('preset', filters.preset);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/keyword-clusters/${suffix}`);
  }

  /** C04.3: the project's change calendar for one UTC month (`YYYY-MM`); without a month the server uses the current one. */
  projectChangeCalendar(organizationId: number, projectId: number, month?: string) {
    const query = month === undefined ? '' : `?${new URLSearchParams({ month })}`;
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/change-calendar/${query}`);
  }

  /** C04.1d: stored backlink index samples of one target; without `base` the server picks the previous eligible one. */
  projectBacklinkCompare(organizationId: number, projectId: number, targetJobId: number, baseJobId?: number) {
    const query = new URLSearchParams({ target: String(targetJobId) });
    if (baseJobId !== undefined) query.set('base', String(baseJobId));
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/compare/?${query}`);
  }

  /** C08.2a: provider-reported new and lost links of one stored backlink snapshot (`backlink-sample-changes-v1`). */
  projectBacklinkChanges(organizationId: number, projectId: number, targetJobId: number) {
    const query = new URLSearchParams({ target: String(targetJobId) });
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/changes/?${query}`);
  }

  /** C08.2c: anchor-text buckets, shares and review flags of one stored backlink snapshot (`backlink-anchor-profile-v1`). */
  projectBacklinkAnchors(organizationId: number, projectId: number, targetJobId: number) {
    const query = new URLSearchParams({ target: String(targetJobId) });
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/anchors/?${query}`);
  }

  /** C08.2b: flagged broken link targets of one own-project snapshot, cross-checked with the latest crawl (`backlink-broken-candidates-v1`). */
  projectBacklinkBroken(organizationId: number, projectId: number, targetJobId: number) {
    const query = new URLSearchParams({ target: String(targetJobId) });
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/broken/?${query}`);
  }

  /** C08.2b: record the crawl-confirmed broken targets of one snapshot as Findings (owner/admin; a human reviews them afterwards). */
  recordProjectBacklinkBrokenFindings(organizationId: number, projectId: number, targetJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/broken/findings/`,
      'POST', { target: targetJobId });
  }

  /** C07.3a: stored top-10 keyword gap; each name in `competitors` is sent as its own `competitor=` (none = the server's default). */
  projectKeywordGap(organizationId: number, projectId: number, competitors: readonly string[] = []) {
    const query = new URLSearchParams();
    for (const site of competitors) query.append('competitor', site);
    const suffix = competitors.length ? `?${query}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/keyword-gap/${suffix}`);
  }

  projectLinkGap(organizationId: number, projectId: number, competitors: readonly string[] = []) {
    const query = new URLSearchParams();
    for (const site of competitors) query.append('competitor', site);
    const suffix = competitors.length ? `?${query}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/backlinks/link-gap/${suffix}`);
  }

  projectSiteHealthSegments(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/segments/`);
  }

  createProjectSiteHealthSegment(organizationId: number, projectId: number, name: string, pathPrefix: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/segments/`,
      'POST', { name, path_prefix: pathPrefix });
  }

  deleteProjectSiteHealthSegment(organizationId: number, projectId: number, segmentId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/segments/${segmentId}/`,
      'DELETE');
  }

  projectSiteHealthCustomIssues(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/custom-issues/`);
  }

  /** Exactly `{name, severity, conditions}`; a valueless operator carries `value: null`, a number field a JSON integer. */
  createProjectSiteHealthCustomIssue(organizationId: number, projectId: number, name: string, severity: string,
                                     conditions: { field: string; operator: string; value: string | number | null }[]) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/custom-issues/`,
      'POST', { name, severity, conditions });
  }

  deleteProjectSiteHealthCustomIssue(organizationId: number, projectId: number, customIssueId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/custom-issues/${customIssueId}/`,
      'DELETE');
  }

  projectSiteHealthSuppressions(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/suppressions/`);
  }

  /** A whole issue type when `url` is null (the field is then left out, never sent empty). */
  suppressProjectSiteHealthIssue(organizationId: number, projectId: number, issueType: string, url: string | null, reason: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/suppressions/`,
      'POST', url === null ? { issue_type: issueType, reason } : { issue_type: issueType, url, reason });
  }

  revokeProjectSiteHealthSuppression(organizationId: number, projectId: number, suppressionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/site-health/suppressions/${suppressionId}/revoke/`,
      'POST');
  }

  /** CI-03: the campaign, tracked keywords, reviewed markets (`null` while SERP is unavailable) and limits. */
  projectRankTracking(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/`);
  }

  /** Exactly `{cadence, monthly_budget_usd, enabled}`; `acknowledge_paid_requests: true` only when the box was ticked. */
  saveProjectRankTrackingCampaign(organizationId: number, projectId: number, cadence: string, monthlyBudgetUsd: string,
                                  enabled: boolean, acknowledgePaidRequests: boolean) {
    const body: Record<string, unknown> = { cadence, monthly_budget_usd: monthlyBudgetUsd, enabled };
    if (acknowledgePaidRequests) body['acknowledge_paid_requests'] = true;
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/`, 'POST', body);
  }

  /** Read-only; a proposal that is left out falls back to the stored campaign. */
  projectRankTrackingCostPreview(organizationId: number, projectId: number, cadence?: string, monthlyBudgetUsd?: string) {
    const query = new URLSearchParams();
    if (cadence !== undefined) query.set('cadence', cadence);
    if (monthlyBudgetUsd !== undefined) query.set('monthly_budget_usd', monthlyBudgetUsd);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/cost-preview/${suffix}`);
  }

  /** C03.4 metrics from stored samples (viewer); a filter that is left out is not sent. */
  projectRankTrackingMetrics(organizationId: number, projectId: number, tag?: string, device?: string) {
    const query = new URLSearchParams();
    if (tag !== undefined) query.set('tag', tag);
    if (device !== undefined) query.set('device', device);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/metrics/${suffix}`);
  }

  /** C21.1: SERP volatility (normalized edit distance of consecutive sampled top 10s) from stored samples (viewer). */
  projectRankTrackingVolatility(organizationId: number, projectId: number, tag?: string, device?: string) {
    const query = new URLSearchParams();
    if (tag !== undefined) query.set('tag', tag);
    if (device !== undefined) query.set('device', device);
    const suffix = query.toString() ? `?${query}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/volatility/${suffix}`);
  }

  /** C27.1: our crawled title next to the title the latest tracked sample showed, from stored data only (viewer). */
  projectRankTrackingTitleRewrites(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/title-rewrites/`);
  }

  /** C14.2: the domain snapshot (stored evidence only, viewer). Without `query`: targets and markets; with it: one snapshot.
   * The server refuses any key other than exactly `scope`, `origin`, `location_code` and `language_code`. */
  projectDomainSnapshot(organizationId: number, projectId: number,
    query?: { scope: string; origin: string; location_code: number; language_code: string }) {
    const params = query ? `?${new URLSearchParams({ scope: query.scope, origin: query.origin,
      location_code: String(query.location_code), language_code: query.language_code })}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/domain-snapshot/${params}`);
  }

  /** C22.1: no-write unit estimate of one job (and an optional finite repeat) against the current windows; the role is the job's own. */
  projectUsageEstimate(organizationId: number, projectId: number, body: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/usage/estimate/`, 'POST', body);
  }

  /** C22.1h: no-write estimate of one Search Console (`{day, dimensions}`) or GA4 (`{day, report_kind}`) sync; the server builds the grant and config. */
  projectSourceUsageEstimate(organizationId: number, projectId: number, connectionId: number, body: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/usage/estimate/sources/${connectionId}/`, 'POST', body);
  }

  /** C22.1: owner/admin quota run-out forecast (organization-wide numbers); the read takes no parameters. */
  projectUsageForecast(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/usage/forecast/`);
  }

  /** C03.6e: rank alert conditions of the last 30 days from stored samples (viewer); the read takes no parameters. */
  projectRankTrackingAlerts(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/alerts/`);
  }

  /** C03.6f: one tracked keyword's sampled rank history and draft-PR markers (viewer). */
  projectRankTrackingHistory(organizationId: number, projectId: number, keywordId: number) {
    const query = new URLSearchParams({ keyword_id: String(keywordId) });
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/history/?${query}`);
  }

  /** `location_code` is a JSON integer; a blank target URL is left out, never sent empty. */
  addProjectTrackedKeyword(organizationId: number, projectId: number, keyword: { keyword: string; location_code: number;
    language_code: string; device: string; tags: string[]; target_url: string | null }) {
    const { target_url, ...rest } = keyword;
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/keywords/`,
      'POST', target_url === null ? rest : { ...rest, target_url });
  }

  /** C03.6d: stored Search Console queries not yet tracked for one market and device (viewer); nothing is fetched or saved. */
  projectRankTrackingGscCandidates(organizationId: number, projectId: number, locationCode: number, languageCode: string, device: string) {
    const query = new URLSearchParams({ location_code: String(locationCode), language_code: languageCode, device });
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/gsc-candidates/?${query}`);
  }

  /** C03.6d: 1–`max_bulk_rows` rows shaped like the single add; 200 with one result per row (manager). */
  bulkAddProjectTrackedKeywords(organizationId: number, projectId: number, keywords: Record<string, unknown>[]) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/keywords/bulk/`,
      'POST', { keywords });
  }

  /** Tags and/or the target URL; `target_url: null` clears it. */
  updateProjectTrackedKeyword(organizationId: number, projectId: number, keywordId: number,
                              changes: { tags?: string[]; target_url?: string | null }) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/keywords/${keywordId}/`,
      'PATCH', changes);
  }

  deleteProjectTrackedKeyword(organizationId: number, projectId: number, keywordId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/rank-tracking/keywords/${keywordId}/`,
      'DELETE');
  }

  projectIntegrationHealth(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/integration-health/`);
  }

  saveProjectSummaryPreference(organizationId: number, projectId: number, frequency: 'off' | 'weekly', revision: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/summary-preference/`,
      'POST', { frequency, expected_revision: revision });
  }

  organizationExportInventory(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/export-inventory/`);
  }

  organizationClosureStatus(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/closure-status/`);
  }

  organizationReportRepositoryConsentRevoked(organizationId: number, consentId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/closure/repository-consents/report-revoked/`,
      'POST', { consent_id: consentId, remote_revocation_completed: true });
  }

  organizationClose(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/close/`, 'POST',
      { acknowledge_irreversible: true });
  }

  organizationReconcileClosureBilling(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/closure/billing-reconcile/`,
      'POST', {});
  }

  organizationRevokePendingGrant(organizationId: number, provider: 'search_console' | 'analytics' | 'business_profile' | 'yandex' | 'repository', grantId: number, reported = false) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/closure/grants/revoke/`,
      'POST', { provider, grant_id: grantId, ...(reported ? { remote_revocation_completed: true } : {}) });
  }

  organizationCustomerRows(organizationId: number, model: string, afterId: number, throughId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/export/rows/`, 'POST',
      { model, after_id: afterId, through_id: throughId });
  }

  boundedOrganizationArchive(organizationId: number) {
    return this.requestArchive(`${environment.apiBase}/organizations/${organizationId}/export/archive/`);
  }

  captureOrganizationSnapshot(organizationId: number, format = 'bounded-zip-v1') {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/export/snapshots/`, 'POST',
      { request_key: crypto.randomUUID().replaceAll('-', ''), format });
  }

  organizationSnapshots(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/export/snapshots/`);
  }

  organizationSnapshotManifest(organizationId: number, snapshotId: number, position = 0) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/export/snapshots/${snapshotId}/?position=${position}`);
  }

  discardFailedOrganizationSnapshot(organizationId: number, snapshotId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/export/snapshots/${snapshotId}/discard/`,
      'POST', {});
  }

  async personalAccountArchive() {
    const fetcher = this.document.defaultView?.fetch.bind(this.document.defaultView);
    if (!fetcher) throw new Error('Private export requires a browser.');
    const session = await fetcher(`${environment.authBase}/auth/session`, {
      credentials: 'same-origin', cache: 'no-store',
    });
    const csrf = this.cookie('csrftoken');
    if (session.status !== 200 || !csrf) throw new Error('Reauthenticate before exporting personal data.');
    const form = this.document.createElement('form');
    form.method = 'POST'; form.action = `${environment.apiBase}/account/export/`;
    form.target = '_self'; form.hidden = true;
    const token = this.document.createElement('input');
    token.type = 'hidden'; token.name = 'csrfmiddlewaretoken'; token.value = csrf;
    form.append(token); this.document.body.append(form);
    try { form.submit(); } finally { form.remove(); }
  }

  personalClosureStatus() {
    return this.request(`${environment.apiBase}/account/closure-status/`);
  }

  closePersonalAccount() {
    return this.request(`${environment.apiBase}/account/close/`, 'POST',
      { acknowledge_restricted_identity_retention: true });
  }

  private async requestArchive(path: string) {
    const fetcher = this.document.defaultView?.fetch.bind(this.document.defaultView);
    if (!fetcher) throw new Error('Private export requires a browser.');
    await fetcher(`${environment.authBase}/auth/session`, { credentials: 'same-origin', cache: 'no-store' });
    const response = await fetcher(path, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', body: '{}',
      headers: { 'Content-Type': 'application/json', 'X-CSRFToken': this.cookie('csrftoken') },
    });
    return { status: response.status, type: response.headers.get('Content-Type'),
      digest: response.headers.get('X-Content-SHA256'),
      blob: response.ok ? await response.blob() : null };
  }

  createProjectReport(organizationId: number, projectId: number, findingIds: number[], format: 'csv' | 'json') {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/reports/`,
      'POST', { request_key: crypto.randomUUID(), format, finding_ids: findingIds,
        action_review_ids: [], outcome_ids: [] });
  }

  projectReportShares(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-shares/`);
  }

  createProjectReportShare(organizationId: number, projectId: number, reportId: number,
                           recipient: string, hours: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-shares/`,
      'POST', { report_id: reportId, request_key: crypto.randomUUID(), intended_recipient: recipient,
        expires_hours: hours, acknowledge_link_access: true });
  }

  revokeProjectReportShare(organizationId: number, projectId: number, shareId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/report-shares/${shareId}/revoke/`,
      'POST', {});
  }

  intentClusters(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/intent-clusters/`);
  }

  intentClusterHistory(organizationId: number, projectId: number, clusterId: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/intent-clusters/${encodeURIComponent(clusterId)}/`);
  }

  saveIntentCluster(organizationId: number, projectId: number, data: Record<string, unknown>, clusterId?: string) {
    const suffix = clusterId ? `${encodeURIComponent(clusterId)}/` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/intent-clusters/${suffix}`,
      'POST', data);
  }

  projectActions(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/`);
  }

  actionHistory(organizationId: number, projectId: number, actionId: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/${encodeURIComponent(actionId)}/`);
  }

  saveAction(organizationId: number, projectId: number, data: Record<string, unknown>, actionId?: string) {
    const suffix = actionId ? `${encodeURIComponent(actionId)}/` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/${suffix}`,
      'POST', data);
  }

  actionOutcomes(organizationId: number, projectId: number, actionId: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/${encodeURIComponent(actionId)}/outcomes/`);
  }

  recordPageOutcome(organizationId: number, projectId: number, actionId: string,
                    connectionId: number, previousImportId: number, currentImportId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/${encodeURIComponent(actionId)}/outcomes/`,
      'POST', { connection_id: connectionId, previous_import_id: previousImportId, current_import_id: currentImportId });
  }

  actionTechnicalOutcomes(organizationId: number, projectId: number, actionId: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/${encodeURIComponent(actionId)}/technical-outcomes/`);
  }

  recordTechnicalOutcome(organizationId: number, projectId: number, actionId: string,
                         previousCrawlId: number, currentCrawlId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/actions/${encodeURIComponent(actionId)}/technical-outcomes/`,
      'POST', { previous_crawl_id: previousCrawlId, current_crawl_id: currentCrawlId });
  }

  localAssessments(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/local-assessments/`);
  }

  localFeedback(organizationId: number, projectId: number, data?: Record<string, unknown>, feedbackId?: string, requestKey?: string) {
    const suffix = feedbackId ? `${encodeURIComponent(feedbackId)}/` : '';
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/local-feedback/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  authorityLinks(organizationId: number, projectId: number, data?: Record<string, unknown>, linkId?: string, requestKey?: string) {
    const suffix = linkId ? `${encodeURIComponent(linkId)}/` : '';
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/authority-links/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  authorityLinkSources(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string) {
    const suffix = jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/authority-link-sources/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  originVerifications(organizationId: number, projectId: number, method = 'GET', data?: Record<string, unknown>, verificationId?: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/origin-verifications/${verificationId ? `${verificationId}/` : ''}`,
      method, data);
  }

  passiveHeaders(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-headers/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  competitorRoots(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-roots/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorSchemaRoots(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-schema-roots/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorLinksRoots(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-links-roots/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorPages(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-pages/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorPageHeadings(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-headings/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }
  competitorPageDestinations(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-destinations/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }
  competitorPageFormats(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-formats/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorPageDates(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-dates/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }
  competitorLighthouse(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-lighthouse/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorRootComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-roots/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorLighthouseComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-lighthouse/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorPageDatesComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-dates/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorPageDateCandidates(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-dates/${jobId}/candidates/`);
  }

  competitorPageDateCandidateComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-dates/candidates/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorPageFormatsComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-formats/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorPageFormatsStructure(organizationId: number, projectId: number, firstJobId: number, secondJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-formats/structure/?first_job_id=${firstJobId}&second_job_id=${secondJobId}`);
  }

  competitorPageHeadingsStructure(organizationId: number, projectId: number, firstJobId: number, secondJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-headings/structure/?first_job_id=${firstJobId}&second_job_id=${secondJobId}`);
  }

  competitorPageDestinationsComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-destinations/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorPageDestinationInventory(organizationId: number, projectId: number, firstJobId: number, secondJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-destinations/inventory/?first_job_id=${firstJobId}&second_job_id=${secondJobId}`);
  }
  competitorPageReferenceStructure(organizationId: number, projectId: number, firstJobId: number, secondJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-destinations/structure/?first_job_id=${firstJobId}&second_job_id=${secondJobId}`);
  }

  competitorHeadingTopicsComparison(organizationId: number, projectId: number, firstJobId: number, secondJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-heading-topics/comparison/?first_job_id=${firstJobId}&second_job_id=${secondJobId}`);
  }

  competitorPageHeadingsComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-page-headings/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorPageComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-pages/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorSchemaRootComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-schema-roots/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorLinksRootComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-links-roots/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  competitorSyntheses(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-syntheses/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorHeadingTopics(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-heading-topics/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  competitorHeadingSyntheses(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/competitor-heading-syntheses/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveHeaderCandidates(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-headers/${jobId}/candidates/`);
  }

  passiveHeaderFindings(organizationId: number, projectId: number, jobId: number, candidateDigest?: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-headers/${jobId}/findings/`,
      candidateDigest === undefined ? 'GET' : 'POST', candidateDigest === undefined ? undefined : { candidate_digest: candidateDigest });
  }

  passiveHeaderPriority(organizationId: number, projectId: number, jobId: number, findingId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-headers/${jobId}/findings/${findingId}/priority/`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveTls(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-tls/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  passiveTlsCandidates(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-tls/${jobId}/candidates/`);
  }

  passiveTlsFindings(organizationId: number, projectId: number, jobId: number, candidateDigest?: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-tls/${jobId}/findings/`,
      candidateDigest === undefined ? 'GET' : 'POST', candidateDigest === undefined ? undefined : { candidate_digest: candidateDigest });
  }

  passiveTlsPriority(organizationId: number, projectId: number, jobId: number, findingId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-tls/${jobId}/findings/${findingId}/priority/`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveResources(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-resources/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  passiveResourceCandidates(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-resources/${jobId}/candidates/`);
  }

  passiveResourceFindings(organizationId: number, projectId: number, jobId: number, candidateDigest?: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-resources/${jobId}/findings/`,
      candidateDigest === undefined ? 'GET' : 'POST', candidateDigest === undefined ? undefined : { candidate_digest: candidateDigest });
  }

  passiveResourcePriority(organizationId: number, projectId: number, jobId: number, findingId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-resources/${jobId}/findings/${findingId}/priority/`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveRedirects(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirects/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  passiveHttpRedirects(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-http-redirects/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveHttpHttpsComparison(organizationId: number, projectId: number, httpJobId: number, httpsJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-http-redirects/comparison/?http_job_id=${httpJobId}&https_job_id=${httpsJobId}`);
  }

  passiveRedirectChain(organizationId: number, projectId: number, data?: Record<string, unknown>, jobId?: number, requestKey?: string, selection = false) {
    const suffix = selection ? 'selection/' : jobId ? `${jobId}/` : '';
    const query = requestKey ? `?idempotency_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirect-chain/${suffix}${query}`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveRedirectChainCandidates(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirect-chain/${jobId}/candidates/`);
  }

  passiveRedirectChainFindings(organizationId: number, projectId: number, jobId: number, candidateDigest?: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirect-chain/${jobId}/findings/`,
      candidateDigest === undefined ? 'GET' : 'POST', candidateDigest === undefined ? undefined : { candidate_digest: candidateDigest });
  }

  passiveRedirectChainPriority(organizationId: number, projectId: number, jobId: number, findingId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirect-chain/${jobId}/findings/${findingId}/priority/`,
      data === undefined ? 'GET' : 'POST', data);
  }

  passiveRedirectCandidates(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirects/${jobId}/candidates/`);
  }

  passiveRedirectFindings(organizationId: number, projectId: number, jobId: number, candidateDigest?: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirects/${jobId}/findings/`,
      candidateDigest === undefined ? 'GET' : 'POST', candidateDigest === undefined ? undefined : { candidate_digest: candidateDigest });
  }

  passiveRedirectPriority(organizationId: number, projectId: number, jobId: number, findingId: number, data?: Record<string, unknown>) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/passive-redirects/${jobId}/findings/${findingId}/priority/`,
      data === undefined ? 'GET' : 'POST', data);
  }

  authorityLinkComparison(organizationId: number, projectId: number, previousJobId: number, currentJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/authority-link-sources/comparison/?previous_job_id=${previousJobId}&current_job_id=${currentJobId}`);
  }

  authorityMentionCandidates(organizationId: number, projectId: number, prospectReviewId?: number, staticJobId?: number) {
    const query = prospectReviewId === undefined ? '' : `?prospect_review_id=${prospectReviewId}&static_job_id=${staticJobId}`;
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/authority-link-sources/mention-candidates/${query}`);
  }

  authorityDestinationCandidate(organizationId: number, projectId: number, staticJobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/authority-link-sources/destination-candidate/?static_job_id=${staticJobId}`);
  }

  contentLifecycle(organizationId: number, projectId: number, data?: Record<string, unknown>, reviewId?: string, requestKey?: string) {
    const suffix = reviewId ? `${encodeURIComponent(reviewId)}/` : '';
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content-lifecycle/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  contentComparison(organizationId: number, projectId: number, revisionId: number,
    otherOrganizationId: number, otherProjectId: number, otherRevisionId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/content-lifecycle/comparison/?content_revision_id=${revisionId}&other_organization_id=${otherOrganizationId}&other_project_id=${otherProjectId}&other_content_revision_id=${otherRevisionId}`);
  }

  authorityProspects(organizationId: number, projectId: number, data?: Record<string, unknown>, prospectId?: string, requestKey?: string) {
    const suffix = prospectId ? `${encodeURIComponent(prospectId)}/` : '';
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/authority-prospects/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  localVisibility(organizationId: number, projectId: number, data?: Record<string, unknown>, observationId?: string, requestKey?: string) {
    const suffix = observationId ? `${encodeURIComponent(observationId)}/` : '';
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/local-visibility/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  visibilityManual(organizationId: number, projectId: number, data?: Record<string, unknown>, observationId?: string, requestKey?: string) {
    const suffix = observationId ? `${encodeURIComponent(observationId)}/` : '';
    const query = requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-manual/${suffix}${query}`,
      data ? 'POST' : 'GET', data);
  }

  visibilityManualRates(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/visibility-manual/rates/`);
  }

  localAssessmentHistory(organizationId: number, projectId: number, digest: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/local-assessments/${encodeURIComponent(digest)}/`);
  }

  saveLocalAssessment(organizationId: number, projectId: number, data: Record<string, unknown>, digest?: string) {
    const suffix = digest ? `${encodeURIComponent(digest)}/` : '';
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/local-assessments/${suffix}`,
      'POST', data);
  }

  recordImportFindings(organizationId: number, projectId: number, connectionId: number, importId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/imports/${connectionId}/${importId}/`,
      'POST', {});
  }

  recordQueryChangeFindings(organizationId: number, projectId: number, connectionId: number,
    previousImportId: number, currentImportId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/query-changes/${connectionId}/`,
      'POST', { previous_import_id: previousImportId, current_import_id: currentImportId });
  }

  recordPageChangeFindings(organizationId: number, projectId: number, connectionId: number,
    previousImportId: number, currentImportId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/page-changes/${connectionId}/`,
      'POST', { previous_import_id: previousImportId, current_import_id: currentImportId });
  }

  recordIndexationFindings(organizationId: number, projectId: number, crawlRunId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/indexation/${crawlRunId}/`,
      'POST', {});
  }

  recordTechnicalFindings(organizationId: number, projectId: number, diagnosticsId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/technical/${diagnosticsId}/`,
      'POST', {});
  }

  recordPerformanceFindings(organizationId: number, projectId: number, observationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/performance/${observationId}/`,
      'POST', {});
  }

  /** C09.2c: record one stored Search Console API opportunity row (page dimension) as a title/meta review candidate. */
  recordGscOpportunityFinding(organizationId: number, projectId: number, connectionId: number, kind: string, key: string, days: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/search-console-opportunity/${connectionId}/`,
      'POST', { kind, key, days });
  }

  reviewFinding(organizationId: number, projectId: number, findingId: number, expectedRevision: number,
    priority: string, estimatedEffort: string, businessRelevance: string, reason: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/findings/${findingId}/reviews/`,
      'POST', { expected_revision: expectedRevision, priority, estimated_effort: estimatedEffort,
        business_relevance: businessRelevance, reason });
  }

  setCsvSourceState(organizationId: number, projectId: number, connectionId: number, enabled: boolean) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/state/`,
      'PATCH', { enabled });
  }

  sourceQueries(organizationId: number, projectId: number, connectionId: number, before?: number) {
    const path = `${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/queries/`;
    return this.request(before ? `${path}?before=${before}` : path);
  }

  reviewSourceQuery(organizationId: number, projectId: number, connectionId: number, queryId: number,
    revision: number, label: SourceQueryInfo['label'], reason: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/queries/${queryId}/reviews/`,
      'POST', { revision, label, reason });
  }

  sourceQueryHistory(organizationId: number, projectId: number, connectionId: number, queryId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/queries/${queryId}/reviews/`);
  }

  updateProjectOnboarding(organizationId: number, projectId: number, details: Record<string, unknown>) {
    return this.request(
      `${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/onboarding/`,
      'PATCH',
      details,
    );
  }

  team(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/team/`);
  }

  inviteMember(organizationId: number, email: string, role: OrganizationInfo['role'], projectIds: number[]) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/team/`, 'POST', {
      email,
      role,
      project_ids: projectIds,
    });
  }

  updateMember(
    organizationId: number,
    membershipId: number,
    role: OrganizationInfo['role'],
    projectIds: number[],
  ) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/team/members/${membershipId}/`, 'PATCH', {
      role,
      project_ids: projectIds,
    });
  }

  removeMember(organizationId: number, membershipId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/team/members/${membershipId}/`, 'DELETE');
  }

  revokeInvitation(organizationId: number, invitationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/team/invitations/${invitationId}/`, 'DELETE');
  }

  reissueInvitation(organizationId: number, invitationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/team/invitations/${invitationId}/`, 'POST', {});
  }

  acceptInvitation(token: string) {
    return this.request(`${environment.apiBase}/invitations/accept/`, 'POST', { token });
  }

  ownershipTransfer(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/ownership/`);
  }

  proposeOwnershipTransfer(organizationId: number, memberId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/ownership/`, 'POST', { member_id: memberId });
  }

  acceptOwnershipTransfer(organizationId: number, transferId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/ownership/${transferId}/accept/`, 'POST', {});
  }

  cancelOwnershipTransfer(organizationId: number, transferId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/ownership/${transferId}/`, 'DELETE');
  }

  leaveOrganization(organizationId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/leave/`, 'POST', {});
  }

  jobs(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/jobs/`);
  }

  createDiagnostic(organizationId: number, projectId: number, sample: string, simulatePartial: boolean, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/jobs/`, 'POST', {
      handler: 'diagnostic_probe', input: { sample, simulate_partial: simulatePartial }, idempotency_key: key,
    });
  }

  jobDetails(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/jobs/${jobId}/`);
  }

  cancelJob(organizationId: number, projectId: number, jobId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/jobs/${jobId}/cancel/`, 'POST', {});
  }

  retryJob(organizationId: number, projectId: number, jobId: number, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/jobs/${jobId}/retry/`, 'POST', { idempotency_key: key });
  }

  jobSchedules(organizationId: number, projectId: number) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/job-schedules/`);
  }

  createDiagnosticSchedule(organizationId: number, projectId: number, sample: string, intervalMinutes: number, key: string) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/job-schedules/`, 'POST', {
      input: { sample, simulate_partial: false }, interval_minutes: intervalMinutes, idempotency_key: key,
    });
  }

  setDiagnosticSchedule(organizationId: number, projectId: number, scheduleId: number, enabled: boolean) {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/job-schedules/${scheduleId}/`, 'PATCH', { enabled });
  }

  verificationStatus(key: string) {
    return this.request(`${environment.apiBase}/account/verification-status/`, 'GET', undefined, {
      'X-Email-Verification-Key': key,
    });
  }

  confirmVerification(key: string) {
    return this.request(`${environment.authBase}/auth/email/verify`, 'POST', { key });
  }

  resendVerification(email: string) {
    return this.request(`${environment.apiBase}/account/resend-verification/`, 'POST', { email });
  }

  hasPendingVerification(result: ApiResult) {
    const data = result.body['data'];
    const flows = data && typeof data === 'object' ? (data as Record<string, unknown>)['flows'] : undefined;
    return Array.isArray(flows) && flows.some((flow) => {
      if (!flow || typeof flow !== 'object') return false;
      const value = flow as Record<string, unknown>;
      return value['id'] === 'verify_email' && value['is_pending'] === true;
    });
  }

  hasPendingMfa(result: ApiResult) {
    const data = result.body['data'];
    const flows = data && typeof data === 'object' ? (data as Record<string, unknown>)['flows'] : undefined;
    return Array.isArray(flows) && flows.some((flow) => {
      if (!flow || typeof flow !== 'object') return false;
      const value = flow as Record<string, unknown>;
      return value['id'] === 'mfa_authenticate' && value['is_pending'] === true;
    });
  }

  createCsvSource(organizationId: number, projectId: number, property: string): Promise<ApiResult> {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/csv/`,
      'POST', { property });
  }

  uploadSearchConsoleCsv(organizationId: number, projectId: number, connectionId: number,
    file: Blob, headers: Record<string, string>): Promise<ApiResult> {
    return this.request(`${environment.apiBase}/organizations/${organizationId}/projects/${projectId}/sources/${connectionId}/csv/`,
      'POST', undefined, { ...headers, 'Content-Type': 'text/csv' }, file);
  }

  private async request(
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
    rawBody?: Blob,
  ): Promise<ApiResult> {
    const fetcher = this.document.defaultView?.fetch.bind(this.document.defaultView);
    if (!fetcher) throw new Error('Account requests require a browser.');

    if (method !== 'GET') {
      await fetcher(`${environment.authBase}/auth/session`, { credentials: 'same-origin', cache: 'no-store' });
      headers['X-CSRFToken'] = this.cookie('csrftoken');
    }
    if (body) headers['Content-Type'] = 'application/json';

    const response = await fetcher(path, {
      method,
      headers,
      body: rawBody ?? (body ? JSON.stringify(body) : undefined),
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const parsed = await response.json().catch(() => ({}));
    return {
      status: response.status,
      body: parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {},
    };
  }

  private cookie(name: string) {
    const prefix = `${encodeURIComponent(name)}=`;
    const value = this.document.cookie.split('; ').find((part) => part.startsWith(prefix));
    return value ? decodeURIComponent(value.slice(prefix.length)) : '';
  }
}
