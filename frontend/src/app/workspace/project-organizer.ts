// C17.1b: a member's private stars and folders for the projects list. The server computes every list and
// count from the projects the member can access, so this module only parses and filters that response.

export interface OrganizerFolder { id: number; name: string; projectCount: number }
export interface OrganizerPlacement { starred: boolean; folderId: number | null }
export interface Organizer {
  folders: OrganizerFolder[];
  placements: ReadonlyMap<number, OrganizerPlacement>;
  maxFolders: number;
  hasMore: boolean;
}
/** `all`, only starred, only projects in no folder, or one folder by id. */
export type FolderFilter = 'all' | 'starred' | 'unfiled' | number;

export const emptyOrganizer: Organizer = { folders: [], placements: new Map(), maxFolders: 20, hasMore: false };

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function readOrganizer(body: Record<string, unknown>): Organizer | null {
  const folders = body['folders'];
  const projects = body['projects'];
  if (!Array.isArray(folders) || !Array.isArray(projects)) return null;
  const readFolders: OrganizerFolder[] = [];
  for (const value of folders) {
    const folder = value as Record<string, unknown> | null;
    if (!folder || !isId(folder['folder_id']) || typeof folder['name'] !== 'string'
      || typeof folder['project_count'] !== 'number') return null;
    readFolders.push({ id: folder['folder_id'], name: folder['name'], projectCount: folder['project_count'] });
  }
  const placements = new Map<number, OrganizerPlacement>();
  const folderIds = new Set(readFolders.map((folder) => folder.id));
  for (const value of projects) {
    const project = value as Record<string, unknown> | null;
    if (!project || !isId(project['project_id']) || typeof project['starred'] !== 'boolean') return null;
    const folderId = project['folder_id'];
    if (folderId !== null && !(isId(folderId) && folderIds.has(folderId))) return null;
    placements.set(project['project_id'], { starred: project['starred'], folderId });
  }
  const maxFolders = isId(body['max_folders']) ? body['max_folders'] : 20;
  return { folders: readFolders, placements, maxFolders, hasMore: body['has_more'] === true };
}

export function placementOf(organizer: Organizer, projectId: number): OrganizerPlacement {
  return organizer.placements.get(projectId) ?? { starred: false, folderId: null };
}

/** Applies the filter and lists starred projects first; the order inside each group is unchanged. */
export function visibleProjects<T extends { id: number }>(projects: readonly T[], organizer: Organizer, filter: FolderFilter): T[] {
  const kept = projects.filter((project) => {
    const placement = placementOf(organizer, project.id);
    if (filter === 'all') return true;
    if (filter === 'starred') return placement.starred;
    if (filter === 'unfiled') return placement.folderId === null;
    return placement.folderId === filter;
  });
  return [...kept.filter((project) => placementOf(organizer, project.id).starred),
    ...kept.filter((project) => !placementOf(organizer, project.id).starred)];
}

/** The filter stays valid only while the folder it names still exists. */
export function validFilter(organizer: Organizer, filter: FolderFilter): FolderFilter {
  return typeof filter === 'number' && !organizer.folders.some((folder) => folder.id === filter) ? 'all' : filter;
}

export function withPlacement(organizer: Organizer, projectId: number, placement: OrganizerPlacement): Organizer {
  const previous = placementOf(organizer, projectId);
  const placements = new Map(organizer.placements);
  placements.set(projectId, placement);
  const folders = organizer.folders.map((folder) => ({
    ...folder,
    projectCount: folder.projectCount + (folder.id === placement.folderId ? 1 : 0) - (folder.id === previous.folderId ? 1 : 0),
  }));
  return { ...organizer, folders, placements };
}

export const organizerTurkish: Record<string, string> = {
  "Folders and stars are private to you. Other members do not see them.": "Klasörler ve yıldızlar size özeldir. Diğer üyeler bunları görmez.",
  "Filter projects": "Projeleri süzün",
  "All projects": "Tüm projeler",
  "Starred": "Yıldızlılar",
  "Not in a folder": "Klasörde olmayanlar",
  "Star project": "Projeyi yıldızlayın",
  "Remove star": "Yıldızı kaldırın",
  "Folder": "Klasör",
  "No folder": "Klasör yok",
  "No projects match this filter.": "Bu süzgece uyan proje yok.",
  "Show all projects": "Tüm projeleri gösterin",
  "Manage folders": "Klasörleri yönetin",
  "New folder name": "Yeni klasör adı",
  "Add folder": "Klasör ekleyin",
  "Rename": "Yeniden adlandırın",
  "Save name": "Adı kaydedin",
  "Cancel": "Vazgeçin",
  "Delete folder": "Klasörü silin",
  "Deleting a folder only un-files its projects. Stars stay.": "Bir klasörü silmek yalnızca projelerini klasörden çıkarır. Yıldızlar kalır.",
  "Folder name": "Klasör adı",
  "Folder added.": "Klasör eklendi.",
  "Folder renamed.": "Klasör yeniden adlandırıldı.",
  "Folder deleted.": "Klasör silindi.",
  "No folders yet.": "Henüz klasör yok.",
  "Enter a folder name of up to 60 characters; you can keep at most 20 folders.": "En fazla 60 karakterlik bir klasör adı girin; en fazla 20 klasör tutabilirsiniz.",
  "A folder with this name already exists.": "Bu adda bir klasör zaten var.",
  "Folder not found. The list was refreshed.": "Klasör bulunamadı. Liste yenilendi.",
  "Folders and stars are temporarily unavailable. Try again.": "Klasörler ve yıldızlar geçici olarak kullanılamıyor. Tekrar deneyin.",
  "The change could not be saved. Try again.": "Değişiklik kaydedilemedi. Tekrar deneyin.",
  "Only the first 100 projects can be starred or filed.": "Yalnızca ilk 100 proje yıldızlanabilir veya klasörlenebilir.",
};
