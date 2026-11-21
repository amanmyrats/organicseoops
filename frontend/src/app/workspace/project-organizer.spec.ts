import { describe, expect, it } from 'vitest';
import { emptyOrganizer, organizerTurkish, readOrganizer, validFilter, visibleProjects, withPlacement } from './project-organizer';

const body = {
  organization_id: 3, max_folders: 20, has_more: false,
  folders: [{ folder_id: 7, name: 'Clients', project_count: 1 }, { folder_id: 8, name: 'Own sites', project_count: 0 }],
  projects: [
    { project_id: 1, name: 'A', canonical_origin: 'https://a.example', starred: false, folder_id: null },
    { project_id: 2, name: 'B', canonical_origin: 'https://b.example', starred: true, folder_id: 7 },
    { project_id: 3, name: 'C', canonical_origin: 'https://c.example', starred: true, folder_id: null },
  ],
};
const projects = [{ id: 1 }, { id: 2 }, { id: 3 }];

describe('project organizer', () => {
  it('reads the server response and rejects malformed data', () => {
    const organizer = readOrganizer(body)!;
    expect(organizer.folders.map((folder) => folder.name)).toEqual(['Clients', 'Own sites']);
    expect(organizer.placements.get(2)).toEqual({ starred: true, folderId: 7 });
    expect(readOrganizer({ ...body, folders: 'x' })).toBeNull();
    expect(readOrganizer({ ...body, projects: [{ project_id: 1, starred: 'yes', folder_id: null }] })).toBeNull();
    expect(readOrganizer({ ...body, projects: [{ project_id: 1, starred: false, folder_id: 99 }] })).toBeNull();
  });

  it('filters by star, folder or no folder and lists starred projects first', () => {
    const organizer = readOrganizer(body)!;
    expect(visibleProjects(projects, organizer, 'all').map((p) => p.id)).toEqual([2, 3, 1]);
    expect(visibleProjects(projects, organizer, 'starred').map((p) => p.id)).toEqual([2, 3]);
    expect(visibleProjects(projects, organizer, 'unfiled').map((p) => p.id)).toEqual([3, 1]);
    expect(visibleProjects(projects, organizer, 7).map((p) => p.id)).toEqual([2]);
    expect(visibleProjects(projects, organizer, 8)).toEqual([]);
    // A project the server did not list (for example a 101st) behaves as unstarred and unfiled.
    expect(visibleProjects([{ id: 50 }], organizer, 'unfiled').map((p) => p.id)).toEqual([50]);
    expect(visibleProjects(projects, emptyOrganizer, 'starred')).toEqual([]);
  });

  it('moves a project between folders and keeps the counts in step', () => {
    const organizer = readOrganizer(body)!;
    const moved = withPlacement(organizer, 1, { starred: false, folderId: 8 });
    expect(moved.folders.map((folder) => folder.projectCount)).toEqual([1, 1]);
    const back = withPlacement(moved, 2, { starred: true, folderId: null });
    expect(back.folders.map((folder) => folder.projectCount)).toEqual([0, 1]);
    expect(organizer.folders[0].projectCount).toBe(1);
  });

  it('drops a filter whose folder no longer exists', () => {
    const organizer = readOrganizer(body)!;
    expect(validFilter(organizer, 7)).toBe(7);
    expect(validFilter(organizer, 99)).toBe('all');
    expect(validFilter(organizer, 'starred')).toBe('starred');
  });

  it('has Turkish text for every new interface string', () => {
    for (const key of ['Filter projects', 'Starred', 'Manage folders', 'Delete folder', 'A folder with this name already exists.']) {
      expect(organizerTurkish[key]).toBeTruthy();
      expect(organizerTurkish[key]).not.toBe(key);
    }
  });
});
