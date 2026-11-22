import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectSendTo, readSendToDelivery, readSendToGrant, safeIssueUrl, safeItemUrl, SendToDelivery } from './project-send-to';

type Result = { status: number; body: Record<string, unknown> };

const SHA = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const hook = (id: number, overrides: Record<string, unknown> = {}) => ({ id, name: 'Team tracker', host: 'hooks.example.com', state: 'active',
  revision: 1, created_at: '2026-11-20T08:00:00+00:00', disabled_at: null, ...overrides });
const grant = (id: number, overrides: Record<string, unknown> = {}) => ({ id, repository: 'acme/site', repository_id: 55,
  expires_at: '2026-11-21T16:00:00+00:00', source_current: true, connected_by_you: true, can_send: true, ...overrides });
const delivery = (id: number, overrides: Record<string, unknown> = {}) => ({ id, destination_type: 'webhook', webhook_id: 3,
  webhook_name: 'Team tracker', host: 'hooks.example.com', github_grant_id: null, repository: null, task_tool_id: null, task_tool_name: null,
  item_key: null, item_url: null, source_type: 'finding', source_id: 12,
  title: 'SEO finding: <b>title</b>', message_sha256: SHA, attempt: 1, retry_of: null, state: 'sent', status_class: '2xx', error_category: '',
  issue_number: null, issue_url: null, created_at: '2026-11-20T09:00:00+00:00', sent_at: '2026-11-20T09:00:01+00:00',
  completed_at: '2026-11-20T09:00:02+00:00', can_resend: false, ...overrides });
const issueRow = (id: number, overrides: Record<string, unknown> = {}) => delivery(id, { destination_type: 'github_issue', webhook_id: null,
  webhook_name: null, host: 'github.com', github_grant_id: 4, repository: 'acme/site', status_class: '', issue_number: 17,
  issue_url: 'https://github.com/acme/site/issues/17', ...overrides });
const jiraRow = (id: number, overrides: Record<string, unknown> = {}) => delivery(id, { destination_type: 'jira_task', webhook_id: null,
  webhook_name: null, host: 'team-one.atlassian.net', task_tool_id: 5, task_tool_name: 'SEO board', item_key: 'SEO-24',
  item_url: 'https://team-one.atlassian.net/browse/SEO-24', ...overrides });
const trelloRow = (id: number, overrides: Record<string, unknown> = {}) => delivery(id, { destination_type: 'trello_task', webhook_id: null,
  webhook_name: null, host: 'trello.com', task_tool_id: 6, task_tool_name: 'Fix list', item_key: '5abbe4b7ddc1b351ef961414',
  item_url: 'https://trello.com/c/H0TZyzbK', ...overrides });
const overview = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { webhooks: [hook(3)], issues_configured: true,
  issue_grants: [grant(4)], issue_grants_has_more: false, deliveries: [delivery(20)], has_more: false, can_manage: true, ...overrides } });
const message = (overrides: Record<string, unknown> = {}) => ({ schema: 'organicseoops.send-to.v1', source: { type: 'finding', id: '12', project_id: 9 },
  title: 'SEO finding: <b>title</b>', body: 'Detector: x\n<script>alert(1)</script>', facts: { detector: 'x' }, ...overrides });
const preview = (overrides: Record<string, unknown> = {}): Result => ({ status: 200, body: { message: message(), message_sha256: SHA, body_bytes: 120, ...overrides } });
const issuePreview = (): Result => {
  const rendered = { schema: 'organicseoops.send-to.github-issue.v1', source: { type: 'finding', id: '12', project_id: 9 },
    title: 'SEO finding: ＠team', body: 'Sent from OrganicSEOOps…\n\n```text\nDetector: x\n```\n' };
  return { status: 200, body: { message: rendered, message_sha256: OTHER, body_bytes: 140, issue: { title: rendered.title, body: rendered.body } } };
};
const accepted = (row: Record<string, unknown>): Result => ({ status: 202, body: { delivery: row } });

function api(first: Result = overview(), overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    productLanguage: vi.fn(async (): Promise<Result> => ({ status: 401, body: {} })),
    projectSendTo: vi.fn(async (): Promise<Result> => first),
    previewProjectSendTo: vi.fn(async (): Promise<Result> => preview()),
    sendProjectSendTo: vi.fn(async (): Promise<Result> => accepted(delivery(21, { state: 'queued', status_class: '', sent_at: null, completed_at: null }))),
    createProjectSendToWebhook: vi.fn(async (_o: number, _p: number, command: { name: string; url: string }): Promise<Result> => ({ status: 201,
      body: { webhook: hook(8, { name: command.name, host: 'tasks.example.org' }), secret: 's'.repeat(43), secret_notice: 'Copy this signing secret now; it is not shown again.' } })),
    disableProjectSendToWebhook: vi.fn(async (): Promise<Result> => ({ status: 200, body: { webhook: hook(3, { state: 'disabled', disabled_at: '2026-11-21T08:00:00+00:00' }) } })),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, query: Record<string, string> = { source_type: 'finding', source_id: '12' }, language: 'en' | 'tr' = 'en') {
  if (language === 'tr') mock.productLanguage.mockResolvedValue({ status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } });
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: mock },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable(),
      queryParamMap: new BehaviorSubject(convertToParamMap(query)).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectSendTo);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}
async function settle(fixture: ComponentFixture<ProjectSendTo>) {
  for (let i = 0; i < 3; i++) { fixture.detectChanges(); await fixture.whenStable(); await new Promise((resolve) => setTimeout(resolve)); }
  fixture.detectChanges();
}
const buttons = (root: HTMLElement, text: string) => Array.from(root.querySelectorAll('button')).filter((item) => item.textContent?.trim() === text);
async function click(fixture: ComponentFixture<ProjectSendTo>, root: HTMLElement, text: string, index = 0) {
  const button = buttons(root, text)[index];
  expect(button, text).toBeTruthy();
  button!.click();
  await settle(fixture);
}
async function set(fixture: ComponentFixture<ProjectSendTo>, root: HTMLElement, selector: string, value: string | boolean) {
  const element = root.querySelector(selector) as HTMLInputElement;
  expect(element, selector).toBeTruthy();
  if (typeof value === 'boolean') { element.checked = value; element.dispatchEvent(new Event('change')); }
  else { element.value = value; element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input')); }
  await settle(fixture);
}
const text = (root: HTMLElement) => root.textContent ?? '';
const alertText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="alert"]')).map((item) => item.textContent).join(' ');
const statusText = (root: HTMLElement) => Array.from(root.querySelectorAll('[role="status"]')).map((item) => item.textContent).join(' ');

describe('ProjectSendTo', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('reads delivery, grant and issue-link answers strictly', () => {
    expect(readSendToDelivery(delivery(1))).not.toBeNull();
    expect(readSendToDelivery(issueRow(1))).not.toBeNull();
    expect(readSendToDelivery(delivery(1, { github_grant_id: 4 }))).toBeNull();
    expect(readSendToDelivery(issueRow(1, { host: 'evil.example' }))).toBeNull();
    expect(readSendToDelivery(issueRow(1, { state: 'unknown' }))).toBeNull();
    expect(readSendToDelivery(delivery(1, { can_resend: true }))).toBeNull();
    expect(readSendToDelivery(delivery(1, { state: 'lost' }))).toBeNull();
    expect(readSendToDelivery(delivery(1, { message_sha256: 'x' }))).toBeNull();
    expect(readSendToGrant(grant(1), true)).not.toBeNull();
    expect(readSendToGrant(grant(1), false)).toBeNull();
    expect(readSendToGrant(grant(1, { connected_by_you: false }), true)).toBeNull();
    expect(readSendToGrant(grant(1, { repository: 'not a repo' }), true)).toBeNull();
    expect(safeIssueUrl(issueRow(1) as unknown as SendToDelivery)).toBe('https://github.com/acme/site/issues/17');
    expect(safeIssueUrl(issueRow(1, { issue_url: 'https://github.com/other/repo/issues/17' }) as unknown as SendToDelivery)).toBeNull();
    expect(safeIssueUrl(issueRow(1, { issue_url: 'javascript:alert(1)' }) as unknown as SendToDelivery)).toBeNull();
  });

  it('reads Jira and Trello delivery rows strictly and links only to their own receipts', async () => {
    expect(readSendToDelivery(jiraRow(1))).not.toBeNull();
    expect(readSendToDelivery(trelloRow(1))).not.toBeNull();
    expect(readSendToDelivery(trelloRow(1, { state: 'queued', item_key: null, item_url: null }))).not.toBeNull();
    expect(readSendToDelivery(trelloRow(1, { state: 'unknown' }))).toBeNull();
    expect(readSendToDelivery(trelloRow(1, { host: 'evil.example' }))).toBeNull();
    expect(readSendToDelivery(jiraRow(1, { host: 'team.atlassian.net.evil.com' }))).toBeNull();
    expect(readSendToDelivery(jiraRow(1, { webhook_id: 3 }))).toBeNull();
    expect(readSendToDelivery(jiraRow(1, { task_tool_id: null }))).toBeNull();
    expect(readSendToDelivery(delivery(1, { task_tool_id: 5 }))).toBeNull();
    expect(readSendToDelivery(issueRow(1, { item_key: 'SEO-1' }))).toBeNull();
    expect(safeItemUrl(jiraRow(1) as unknown as SendToDelivery)).toBe('https://team-one.atlassian.net/browse/SEO-24');
    expect(safeItemUrl(jiraRow(1, { item_url: 'https://other.atlassian.net/browse/SEO-24' }) as unknown as SendToDelivery)).toBeNull();
    expect(safeItemUrl(trelloRow(1) as unknown as SendToDelivery)).toBe('https://trello.com/c/H0TZyzbK');
    expect(safeItemUrl(trelloRow(1, { item_url: 'https://trello.com/c/H0TZyzbK/4-crawled-text' }) as unknown as SendToDelivery)).toBeNull();

    // The overview with task-tool rows loads; their rows are named and linked, and are not offered for re-send yet.
    const mock = api(overview({ task_tools: [], task_tools_has_more: false, deliveries: [jiraRow(30),
      trelloRow(31, { state: 'failed', status_class: '4xx', error_category: 'request_refused', item_key: null, item_url: null, can_resend: true })] }));
    const { root } = await render(mock);
    expect(text(root)).toContain('Jira issue in SEO board (team-one.atlassian.net)');
    expect(text(root)).toContain('Trello card in Fix list');
    expect(root.querySelector('a[href="https://team-one.atlassian.net/browse/SEO-24"]')?.textContent).toBe('SEO-24');
    expect(buttons(root, 'Re-send…').length).toBe(0);
    expect(alertText(root)).not.toContain('could not');
  });

  it('lets a viewer read the log and preview the plain message, without setup or send controls', async () => {
    const mock = api(overview({ can_manage: false, issue_grants: [grant(4, { can_send: false })],
      deliveries: [delivery(20, { state: 'unknown', status_class: '', sent_at: null })] }));
    const { fixture, root } = await render(mock);
    expect(text(root)).toContain('Project managers add endpoints and send messages.');
    expect(root.querySelector('#st-destination')).toBeNull();
    expect(root.querySelector('#st-hook-name')).toBeNull();
    expect(buttons(root, 'Disable…').length).toBe(0);
    expect(buttons(root, 'Re-send…').length).toBe(0);
    expect(text(root)).toContain('Only project managers can open issues.');
    expect(text(root)).toContain('It may have arrived. Check the receiving tool before re-sending');
    await click(fixture, root, 'Preview the exact message');
    expect(mock.previewProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12 });
    const body = root.querySelector('.st-preview .st-body') as HTMLElement;
    expect(body.textContent).toContain('<script>alert(1)</script>');
    expect(root.querySelector('.st-preview script, .st-preview b')).toBeNull();
    expect(root.querySelector('.st-preview input[type="checkbox"]')).toBeNull();
    expect(buttons(root, 'Send the message').length).toBe(0);
  });

  it('shows how to choose a source when none is given', async () => {
    const mock = api();
    const { root } = await render(mock, {});
    expect(text(root)).toContain('Choose what to send');
    expect(buttons(root, 'Preview the exact message').length).toBe(0);
    const links = Array.from(root.querySelectorAll('.empty-state a')).map((item) => item.getAttribute('href'));
    expect(links).toEqual(['/app/findings/7/9', '/app/actions/7/9']);
  });

  it('sends one approved webhook message with exactly the previewed digest and confirms the matching answer', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    expect((buttons(root, 'Preview the exact message')[0] as HTMLButtonElement).disabled).toBe(true);
    const options = Array.from(root.querySelectorAll('#st-destination option')).map((item) => (item as HTMLOptionElement).value);
    expect(options).toEqual(['', 'webhook:3', 'github:4']);
    await set(fixture, root, '#st-destination', 'webhook:3');
    await click(fixture, root, 'Preview the exact message');
    expect(mock.previewProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12, webhook_id: 3 });
    expect(text(root)).toContain('Full JSON message (the same content is signed and sent in compact form)');
    expect((buttons(root, 'Send the message')[0] as HTMLButtonElement).disabled).toBe(true);
    await set(fixture, root, '.st-preview .st-check input', true);
    await click(fixture, root, 'Send the message');
    expect(mock.sendProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12, message_sha256: SHA, webhook_id: 3 });
    expect(mock.sendProjectSendTo).toHaveBeenCalledTimes(1);
    expect(mock.projectSendTo).toHaveBeenCalledTimes(2);
    expect(statusText(root)).toContain('Approved. The message is being sent');
    expect(root.querySelector('.st-preview')).toBeNull();
  });

  it('drops a preview when the destination changes, because an issue is hashed differently', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    await set(fixture, root, '#st-destination', 'webhook:3');
    await click(fixture, root, 'Preview the exact message');
    expect(root.querySelector('.st-preview')).not.toBeNull();
    await set(fixture, root, '#st-destination', 'github:4');
    expect(root.querySelector('.st-preview')).toBeNull();
    expect(mock.sendProjectSendTo).not.toHaveBeenCalled();
  });

  it('opens an issue only on a repository the person can send to and refuses to confirm a mismatched answer', async () => {
    const mock = api(overview({ issue_grants: [grant(4), grant(5, { repository: 'acme/old', source_current: false, can_send: false }),
      grant(6, { repository: 'acme/team', connected_by_you: false, can_send: false })] }), {
      previewProjectSendTo: vi.fn(async (): Promise<Result> => issuePreview()),
      sendProjectSendTo: vi.fn(async (): Promise<Result> => accepted(issueRow(22, { message_sha256: SHA, state: 'queued', issue_number: null, issue_url: null, sent_at: null, completed_at: null }))),
    });
    const { fixture, root } = await render(mock);
    const options = Array.from(root.querySelectorAll('#st-destination option')).map((item) => (item as HTMLOptionElement).value);
    expect(options).toEqual(['', 'webhook:3', 'github:4']);
    expect(text(root)).toContain('Reconnect this repository for issues: the connection expired or changed.');
    expect(text(root)).toContain('Connected by another member. Only they can open issues with it');
    await set(fixture, root, '#st-destination', 'github:4');
    await click(fixture, root, 'Preview the exact message');
    expect(mock.previewProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12, github_grant_id: 4 });
    expect(text(root)).toContain('Issue that would be opened');
    expect(text(root)).not.toContain('Full JSON message');
    await set(fixture, root, '.st-preview .st-check input', true);
    await click(fixture, root, 'Open the issue');
    expect(mock.sendProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12, message_sha256: OTHER, github_grant_id: 4 });
    expect(alertText(root)).toContain('The send could not be confirmed. Check the delivery log before trying again');
    expect(mock.sendProjectSendTo).toHaveBeenCalledTimes(1);
  });

  it('explains a 409 refusal, drops the preview and reloads', async () => {
    const mock = api(overview(), { sendProjectSendTo: vi.fn(async (): Promise<Result> => ({ status: 409,
      body: { errors: [{ message: 'The message changed since the preview; preview it again.' }] } })) });
    const { fixture, root } = await render(mock);
    await set(fixture, root, '#st-destination', 'webhook:3');
    await click(fixture, root, 'Preview the exact message');
    await set(fixture, root, '.st-preview .st-check input', true);
    await click(fixture, root, 'Send the message');
    expect(alertText(root)).toContain('The message changed since the preview. Preview it again.');
    expect(root.querySelector('.st-preview')).toBeNull();
    expect(mock.projectSendTo).toHaveBeenCalledTimes(2);
  });

  it('re-sends an unknown delivery only when its message is unchanged, naming it', async () => {
    const row = delivery(20, { state: 'unknown', status_class: '', sent_at: null, can_resend: true, error_category: 'request_outcome_unknown' });
    const mock = api(overview({ deliveries: [row] }), {
      sendProjectSendTo: vi.fn(async (): Promise<Result> => accepted(delivery(23, { attempt: 2, retry_of: 20, state: 'queued', status_class: '', sent_at: null, completed_at: null }))),
    });
    const { fixture, root } = await render(mock, {});
    expect(text(root)).toContain('Outcome unknown');
    expect(text(root)).not.toContain('the connection failed before the request was made');
    await click(fixture, root, 'Re-send…');
    expect(mock.previewProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12, webhook_id: 3 });
    expect(root.querySelector('.st-list li.is-open .st-preview')).not.toBeNull();
    await set(fixture, root, '.st-preview .st-check input', true);
    await click(fixture, root, 'Re-send this message');
    expect(mock.sendProjectSendTo).toHaveBeenCalledWith(7, 9, { source_type: 'finding', source_id: 12, message_sha256: SHA, webhook_id: 3, resend_of: 20 });
    expect(statusText(root)).toContain('Approved. The message is being sent');

    TestBed.resetTestingModule();
    const changed = api(overview({ deliveries: [row] }), { previewProjectSendTo: vi.fn(async (): Promise<Result> => preview({ message_sha256: OTHER })) });
    const second = await render(changed, {});
    await click(second.fixture, second.root, 'Re-send…');
    expect(statusText(second.root)).toContain('The message changed since this delivery, so it cannot be re-sent.');
    expect(second.root.querySelector('.st-preview')).toBeNull();
  });

  it('adds an endpoint with exactly its name and address, shows the secret once and disables in two steps', async () => {
    const mock = api();
    const { fixture, root } = await render(mock, {});
    await set(fixture, root, '#st-hook-name', '  Tasks ');
    await set(fixture, root, '#st-hook-url', 'http://tasks.example.org/hook');
    await click(fixture, root, 'Add endpoint');
    expect(alertText(root)).toContain('Enter an https:// address of at most 512 characters.');
    expect(mock.createProjectSendToWebhook).not.toHaveBeenCalled();
    await set(fixture, root, '#st-hook-url', 'https://tasks.example.org/hook');
    await click(fixture, root, 'Add endpoint');
    expect(mock.createProjectSendToWebhook).toHaveBeenCalledWith(7, 9, { name: 'Tasks', url: 'https://tasks.example.org/hook' });
    expect(root.querySelector('.st-secret code')?.textContent).toBe('s'.repeat(43));
    expect(text(root)).toContain('tasks.example.org');
    await click(fixture, root, 'Refresh');
    expect(root.querySelector('.st-secret')).toBeNull();
    expect(text(root)).not.toContain('s'.repeat(43));

    await click(fixture, root, 'Disable…');
    expect(mock.disableProjectSendToWebhook).not.toHaveBeenCalled();
    await click(fixture, root, 'Disable for good');
    expect(mock.disableProjectSendToWebhook).toHaveBeenCalledWith(7, 9, 3);
    expect(statusText(root)).toContain('Endpoint disabled.');
    // The page is released after the reload: nothing stays busy.
    expect((buttons(root, 'Refresh')[0] as HTMLButtonElement).disabled).toBe(false);
    expect(buttons(root, 'Add endpoint').length).toBe(1);
    expect((buttons(root, 'Add endpoint')[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it('maps a refused endpoint address and says when issues are off', async () => {
    const mock = api(overview({ issues_configured: false, issue_grants: [] }), { createProjectSendToWebhook: vi.fn(async (): Promise<Result> => ({ status: 400,
      body: { errors: [{ message: 'Use a public host name.' }] } })) });
    const { fixture, root } = await render(mock, {});
    expect(text(root)).toContain('Opening GitHub issues is off on this platform');
    await set(fixture, root, '#st-hook-name', 'Tasks');
    await set(fixture, root, '#st-hook-url', 'https://tracker.internal/hook');
    await click(fixture, root, 'Add endpoint');
    expect(alertText(root)).toContain('Use a public host name (internal names such as .local or .internal are refused).');
    expect(root.querySelector('.st-secret')).toBeNull();
  });

  it('links an opened issue only inside its own repository', async () => {
    const mock = api(overview({ deliveries: [issueRow(30), issueRow(31, { issue_number: 18, issue_url: 'https://github.com/evil/site/issues/18' })] }));
    const { root } = await render(mock, {});
    const links = Array.from(root.querySelectorAll('.st-list a')).map((item) => item.getAttribute('href'));
    expect(links).toEqual(['https://github.com/acme/site/issues/17']);
    expect(text(root)).toContain('GitHub issue in acme/site');
  });

  it('refuses a malformed overview', async () => {
    const mock = api(overview({ deliveries: [delivery(20, { can_resend: true, state: 'failed' })], can_manage: false }));
    const { root } = await render(mock);
    expect(alertText(root)).toContain('Send-to is unavailable for this project right now.');
    expect(root.querySelector('.st-list')).toBeNull();
  });

  it('renders in Turkish', async () => {
    const mock = api();
    const { root } = await render(mock, { source_type: 'action', source_id: '34' }, 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(text(root)).toContain('Görev araçlarına gönder');
    expect(text(root)).toContain('eylem kaydı #34');
    expect(text(root)).toContain('Teslim kaydı');
    expect(text(root)).toContain('Webhook uç noktaları');
    expect(text(root)).not.toContain('Delivery log');
  });
});
