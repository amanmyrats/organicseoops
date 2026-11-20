import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { contrastAgainstWhite, readReportBranding, ReportBranding } from './report-branding';

type Result = { status: number; body: Record<string, unknown> };

const RULES = { display_name_max_length: 80, color_format: '#rrggbb', min_contrast_ratio: '4.5', logo_max_bytes: 262144, logo_max_side_px: 2048 };
const LOGO = { sha256: 'a'.repeat(64), content_type: 'image/png', size_bytes: 20480, width: 400, height: 120 };
const branding = (overrides: Record<string, unknown> = {}) => ({ display_name: 'Acme Studio', primary_color: '#1f4e79', accent_color: '#0b6e4f',
  logo: null, revision: 3, updated_at: '2026-11-10T08:00:00Z', updated_by: 'another_member', ...overrides });
const state = (value: Record<string, unknown> | null, canEdit = true, overrides: Record<string, unknown> = {}) => ({ status: 200, body: {
  organization_id: 7, method: 'organization-report-branding-v1', branding: value, can_edit: canEdit, rules: RULES, ...overrides } });

function api(first: Result, overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    organizationReportBranding: vi.fn(async (): Promise<Result> => first),
    saveOrganizationReportBranding: vi.fn(async (): Promise<Result> => state(branding({ revision: 4 }))),
    clearOrganizationReportBranding: vi.fn(async (): Promise<Result> => state(null)),
    uploadOrganizationReportLogo: vi.fn(async (): Promise<Result> => state(branding({ revision: 4, logo: LOGO }))),
    removeOrganizationReportLogo: vi.fn(async (): Promise<Result> => state(branding({ revision: 5 }))),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en') {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(ReportBranding);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('language', language);
  await settle(fixture);
  return { fixture, root: fixture.nativeElement as HTMLElement };
}

async function settle(fixture: ComponentFixture<ReportBranding>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));  // plain promises (the mocked API) are not tracked by whenStable
  await fixture.whenStable(); fixture.detectChanges();
}
const field = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLInputElement;
async function type(fixture: ComponentFixture<ReportBranding>, id: string, value: string) {
  const input = field(fixture.nativeElement, id);
  input.value = value; input.dispatchEvent(new Event('input'));
  await settle(fixture);
}
async function click(fixture: ComponentFixture<ReportBranding>, selector: string, text?: string) {
  const buttons = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll(selector)) as HTMLButtonElement[];
  const button = text ? buttons.find((item) => item.textContent?.trim() === text) : buttons[0];
  expect(button, `${selector} ${text ?? ''}`).toBeTruthy();
  button!.click();
  await settle(fixture);
}
function pickFile(fixture: ComponentFixture<ReportBranding>, file: File) {
  const input = field(fixture.nativeElement, 'rbr-logo-file');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
  return settle(fixture);
}
const alertText = (root: HTMLElement) => root.querySelector('[role="alert"]')?.textContent ?? '';

describe('contrastAgainstWhite', () => {
  it('follows the WCAG ratio and refuses anything but #rrggbb', () => {
    expect(contrastAgainstWhite('#ffffff')).toBeCloseTo(1, 5);
    expect(contrastAgainstWhite('#000000')).toBeCloseTo(21, 5);
    expect(contrastAgainstWhite('#767676')).toBeGreaterThanOrEqual(4.5);
    expect(contrastAgainstWhite('#777777')).toBeLessThan(4.5);
    expect(contrastAgainstWhite('#FFF')).toBeNull();
    expect(contrastAgainstWhite('red')).toBeNull();
  });
});

describe('readReportBranding', () => {
  it('reads strictly: organization, method, shapes and stored colours', () => {
    expect(readReportBranding(state(branding(), true).body, 7)?.branding?.revision).toBe(3);
    expect(readReportBranding(state(null, false).body, 7)?.branding).toBeNull();
    expect(readReportBranding(state(branding()).body, 8)).toBeNull();
    expect(readReportBranding(state(branding(), true, { method: 'other' }).body, 7)).toBeNull();
    expect(readReportBranding(state(branding(), 'yes' as unknown as boolean).body, 7)).toBeNull();
    expect(readReportBranding(state(branding({ primary_color: '#1F4E79' })).body, 7)).toBeNull();
    expect(readReportBranding(state(branding({ revision: 0 })).body, 7)).toBeNull();
    expect(readReportBranding(state(branding({ updated_by: 'someone' })).body, 7)).toBeNull();
    expect(readReportBranding(state(branding({ logo: { ...LOGO, content_type: 'image/svg+xml' } })).body, 7)).toBeNull();
    expect(readReportBranding(state(branding(), true, { rules: { ...RULES, min_contrast_ratio: 'x' } }).body, 7)).toBeNull();
  });
});

describe('ReportBranding', () => {
  it('lets an editor create the first branding with the exact command and shows the live AA ratio', async () => {
    const mock = api(state(null), { saveOrganizationReportBranding: vi.fn(async (): Promise<Result> => state(branding({ revision: 1 }))) });
    const { fixture, root } = await render(mock);
    expect(mock.organizationReportBranding).toHaveBeenCalledExactlyOnceWith(7);
    expect(root.querySelector('h2')?.textContent).toBe('Report branding');
    expect(root.querySelector('.empty-state')?.textContent).toContain('No report branding is set');
    expect(root.querySelector('.rbr-logo-box')).toBeNull();  // the logo needs saved branding first
    expect(root.querySelector('#rbr-primary-ratio')?.textContent).toMatch(/^\d+\.\d\d:1 — meets the AA minimum of 4.5:1$/);
    await type(fixture, 'rbr-primary', '#ffff00');
    expect(root.querySelector('#rbr-primary-ratio')?.textContent).toContain('below the AA minimum of 4.5:1; choose a darker colour');
    await type(fixture, 'rbr-name', '  Acme Studio  ');
    await click(fixture, 'button[type="submit"]');
    expect(mock.saveOrganizationReportBranding).not.toHaveBeenCalled();
    expect(alertText(root)).toContain('Both colours must meet the AA contrast minimum');
    await type(fixture, 'rbr-primary', '#1F4E79');
    await click(fixture, 'button[type="submit"]');
    expect(mock.saveOrganizationReportBranding).toHaveBeenCalledExactlyOnceWith(7, { display_name: 'Acme Studio', primary_color: '#1F4E79',
      accent_color: '#0b6e4f', expected_revision: 0 });
    expect(root.querySelector('[role="status"].alert-success')?.textContent).toContain('Branding saved');
    expect(root.querySelector('.rbr-band strong')?.textContent).toBe('Acme Studio');
    expect(root.querySelector('.rbr-logo-box')).not.toBeNull();
  });

  it('refuses an empty name and a malformed colour before calling the server', async () => {
    const mock = api(state(branding()));
    const { fixture, root } = await render(mock);
    await type(fixture, 'rbr-name', '   ');
    await click(fixture, 'button[type="submit"]');
    expect(alertText(root)).toContain('Enter a display name');
    await type(fixture, 'rbr-name', `Fine${String.fromCharCode(0x202e)}Name`);
    await click(fixture, 'button[type="submit"]');
    expect(alertText(root)).toContain('Enter a display name');
    await type(fixture, 'rbr-name', 'Fine');
    await type(fixture, 'rbr-accent', 'teal');
    expect(root.querySelector('#rbr-accent-ratio')?.textContent).toBe('Enter a colour as #rrggbb.');
    await click(fixture, 'button[type="submit"]');
    expect(alertText(root)).toContain('Enter both colours as #rrggbb');
    expect(mock.saveOrganizationReportBranding).not.toHaveBeenCalled();
  });

  it('edits existing branding on the loaded revision and shows who last changed it', async () => {
    const mock = api(state(branding({ logo: LOGO })));
    const { fixture, root } = await render(mock);
    expect(root.querySelector('.rbr-band strong')?.textContent).toBe('Acme Studio');
    expect((root.querySelector('.rbr-logo') as HTMLImageElement).getAttribute('src')).toContain('/organizations/7/report-branding/logo/?revision=3');
    expect(root.querySelector('.rbr-logo')?.getAttribute('alt')).toBe('Logo of Acme Studio');
    expect(root.textContent).toContain('Revision 3 · 2026-11-10 · last changed by another member');
    expect(root.querySelector('.rbr-logo-box .rbr-note')?.textContent).toBe('PNG · 400 × 120 px · 20 KB');
    await type(fixture, 'rbr-name', 'Acme Studio EU');
    await click(fixture, 'button[type="submit"]');
    expect(mock.saveOrganizationReportBranding).toHaveBeenCalledExactlyOnceWith(7, { display_name: 'Acme Studio EU', primary_color: '#1f4e79',
      accent_color: '#0b6e4f', expected_revision: 3 });
    // The answer carries a different name than the one sent, so it is not accepted as the saved change.
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.rbr-reload')).not.toBeNull();
  });

  it('keeps a chosen logo file through a name save, and clears the file input after the logo is saved', async () => {
    const mock = api(state(branding()), { saveOrganizationReportBranding: vi.fn(async (): Promise<Result> => state(branding({ display_name: 'Acme EU', revision: 4 }))),
      uploadOrganizationReportLogo: vi.fn(async (): Promise<Result> => state(branding({ display_name: 'Acme EU', revision: 5, logo: LOGO }))) });
    const { fixture, root } = await render(mock);
    const png = new File([new Uint8Array(100)], 'logo.png', { type: 'image/png' });
    await pickFile(fixture, png);
    await type(fixture, 'rbr-name', 'Acme EU');
    await click(fixture, 'button[type="submit"]');
    expect(root.querySelector('[role="status"].alert-success')?.textContent).toContain('Branding saved');
    expect(fixture.componentInstance.file()).toBe(png);
    expect((root.querySelector('.rbr-logo-box button') as HTMLButtonElement).disabled).toBe(false);
    const input = field(root, 'rbr-logo-file');
    const clear = vi.fn();
    Object.defineProperty(input, 'value', { set: clear, get: () => '', configurable: true });
    await click(fixture, '.rbr-logo-box button', 'Upload logo');
    expect(mock.uploadOrganizationReportLogo).toHaveBeenCalledExactlyOnceWith(7, 4, png);
    expect(fixture.componentInstance.file()).toBeNull();
    expect(clear).toHaveBeenCalledWith('');
    expect((root.querySelector('.rbr-logo-box button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('uploads, replaces and removes the logo on the current revision, refusing bad files client-side', async () => {
    const mock = api(state(branding()));
    const { fixture, root } = await render(mock);
    expect(root.querySelector('.rbr-logo-box .rbr-note')?.textContent).toBe('No logo is set.');
    expect(Array.from(root.querySelectorAll('.rbr-logo-box button')).map((b) => b.textContent?.trim())).toEqual(['Upload logo']);
    expect((root.querySelector('.rbr-logo-box button') as HTMLButtonElement).disabled).toBe(true);
    await pickFile(fixture, new File([new Uint8Array(300000)], 'big.png', { type: 'image/png' }));
    await click(fixture, '.rbr-logo-box button', 'Upload logo');
    expect(mock.uploadOrganizationReportLogo).not.toHaveBeenCalled();
    expect(alertText(root)).toContain('empty or too large');
    const png = new File([new Uint8Array(100)], 'logo.png', { type: 'image/png' });
    await pickFile(fixture, png);
    await click(fixture, '.rbr-logo-box button', 'Upload logo');
    expect(mock.uploadOrganizationReportLogo).toHaveBeenCalledExactlyOnceWith(7, 3, png);
    expect(root.querySelector('[role="status"].alert-success')?.textContent).toContain('Logo saved');
    expect(root.querySelector('.rbr-logo')).not.toBeNull();
    expect(Array.from(root.querySelectorAll('.rbr-logo-box button')).map((b) => b.textContent?.trim())).toEqual(['Replace logo', 'Remove logo']);
    await click(fixture, '.rbr-logo-box button', 'Remove logo');
    expect(mock.removeOrganizationReportLogo).toHaveBeenCalledExactlyOnceWith(7, 4);
    expect(root.querySelector('.rbr-logo')).toBeNull();
    expect(root.textContent).toContain('Revision 5');
  });

  it('removes the whole branding only after a second confirmation', async () => {
    const mock = api(state(branding()));
    const { fixture, root } = await render(mock);
    await click(fixture, '.rbr-danger button', 'Remove branding');
    expect(mock.clearOrganizationReportBranding).not.toHaveBeenCalled();
    await click(fixture, '.rbr-danger button', 'Keep it');
    expect(root.querySelector('.danger-button')).toBeNull();
    await click(fixture, '.rbr-danger button', 'Remove branding');
    await click(fixture, '.danger-button');
    expect(mock.clearOrganizationReportBranding).toHaveBeenCalledExactlyOnceWith(7);
    expect(root.querySelector('.empty-state')).not.toBeNull();
    expect(root.querySelector('[role="status"].alert-success')?.textContent).toContain('Branding removed');
  });

  it('shows members the branding read-only, with no form, upload or remove controls', async () => {
    const { root } = await render(api(state(branding({ logo: LOGO }), false)));
    expect(root.querySelector('.rbr-band strong')?.textContent).toBe('Acme Studio');
    expect(root.textContent).toContain('Only owners and admins can change report branding.');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('input')).toBeNull();
    expect(root.querySelector('button')).toBeNull();
  });

  it('maps refusals to messages and offers a reload after a 409, which discards the draft', async () => {
    const save = vi.fn(async (): Promise<Result> => ({ status: 409, body: {} }));
    const mock = api(state(branding()), { saveOrganizationReportBranding: save });
    const { fixture, root } = await render(mock);
    await type(fixture, 'rbr-name', 'Draft');
    await click(fixture, 'button[type="submit"]');
    expect(alertText(root)).toContain('The server refused this: check the display name');
    expect(root.querySelector('.rbr-reload')).not.toBeNull();
    mock.organizationReportBranding.mockResolvedValueOnce(state(branding({ display_name: 'Newer', revision: 6 })));
    await click(fixture, '.rbr-reload');
    expect(mock.organizationReportBranding).toHaveBeenCalledTimes(2);
    expect(field(root, 'rbr-name').value).toBe('Newer');
    expect(root.querySelector('.rbr-reload')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    for (const [status, text, reload] of [[403, 'Only owners and admins can change', false], [404, 'This organization is unavailable.', false],
      [429, 'Too many branding changes', false], [500, 'could not be confirmed', true]] as const) {
      save.mockResolvedValueOnce({ status, body: {} });
      await click(fixture, 'button[type="submit"]');
      expect(alertText(root)).toContain(text);
      expect(root.querySelector('.rbr-reload') !== null, `reload after ${status}`).toBe(reload);
    }
    // An uncertain write (thrown request) may have gone through, so the reload is offered there too.
    save.mockRejectedValueOnce(new Error('network'));
    await click(fixture, 'button[type="submit"]');
    expect(alertText(root)).toContain('could not be confirmed');
    expect(root.querySelector('.rbr-reload')).not.toBeNull();
  });

  it('refuses an answer for another organization and shows an error state for an unreadable load', async () => {
    const wrong = api(state(branding(), true, { organization_id: 99 }));
    const first = await render(wrong);
    expect(alertText(first.root)).toContain('Report branding is unavailable right now');
    expect(first.root.querySelector('form')).toBeNull();
    TestBed.resetTestingModule();
    const failing = api(state(null), { organizationReportBranding: vi.fn(async () => { throw new Error('offline'); }) });
    const second = await render(failing);
    expect(alertText(second.root)).toContain('unavailable right now');
    TestBed.resetTestingModule();
    const missing = api({ status: 404, body: {} });
    const third = await render(missing);
    expect(alertText(third.root)).toContain('unavailable right now');
  });

  it('reads a logo refusal as its own message and an oversized body as 413', async () => {
    const upload = vi.fn(async (): Promise<Result> => ({ status: 409, body: {} }));
    const mock = api(state(branding()), { uploadOrganizationReportLogo: upload });
    const { fixture, root } = await render(mock);
    await pickFile(fixture, new File([new Uint8Array(10)], 'logo.jpg', { type: 'image/jpeg' }));
    await click(fixture, '.rbr-logo-box button', 'Upload logo');
    expect(alertText(root)).toContain('The server refused this logo');
    expect(root.querySelector('.rbr-reload')).not.toBeNull();
    upload.mockResolvedValueOnce({ status: 413, body: {} });
    await click(fixture, '.rbr-logo-box button', 'Upload logo');
    expect(alertText(root)).toContain('The logo file is too large.');
  });

  it('writes the Turkish interface, including the live ratio and the date', async () => {
    const { root } = await render(api(state(branding(), true)), 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Rapor markası');
    expect(root.textContent).toContain('Revizyon 3 · 10.11.2026 · son değişiklik başka bir üyeden');
    expect(root.querySelector('#rbr-primary-ratio')?.textContent).toContain('AA alt sınırını karşılıyor: 4.5:1');
    expect(root.querySelector('label[for="rbr-name"]')?.textContent).toBe('Görünen ad');
    expect(root.querySelector('.rbr-band strong')?.getAttribute('lang')).toBe('');
  });
});
