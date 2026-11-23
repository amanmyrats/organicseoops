import { METHOD_REVIEWED, sectionMethod } from './method-disclosure';
import { projectSections } from './workspace-sections';

describe('Section method copy', () => {
  it('covers every project section in English and Turkish, and no unknown section', () => {
    expect(Object.keys(sectionMethod).sort()).toEqual(projectSections.map((section) => section.id).sort());
    for (const [id, entry] of Object.entries(sectionMethod)) {
      for (const language of ['en', 'tr'] as const) {
        for (const field of ['measures', 'sources', 'limits'] as const) {
          expect(entry[language][field].trim().length, `${id} ${language} ${field}`).toBeGreaterThan(20);
        }
      }
      expect(entry.tr.limits, id).not.toBe(entry.en.limits);
    }
  });

  it('carries a real review date', () => {
    expect(METHOD_REVIEWED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(METHOD_REVIEWED))).toBe(false);
  });
});
