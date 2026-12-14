import { FormTemplate, SavedSubmission, TemplateHistoryEntry } from '../types';
import { createAdalGuestBookTemplate } from './adalTemplate';

const DB_NAME = 'tablet_pdf_studio_db';
const DB_VERSION = 2;
const STORE_TEMPLATES = 'templates';
const STORE_SUBMISSIONS = 'submissions';
const STORE_SETTINGS = 'settings';
const STORE_TEMPLATE_HISTORY = 'template_history';

const KEY_CURRENT_TEMPLATE = 'current_template_id';
const KEY_SELECTED_PDF_ID = 'selected_pdf_id';
const KEY_SESSION_AUTH = 'designer_auth_session';
const LOCAL_STORAGE_ACTIVE_TEMPLATE = 'adal_active_template_forever_v2';
const LOCAL_STORAGE_TEMPLATES_MAP = 'adal_templates_map_v3';
const LOCAL_STORAGE_SELECTED_PDF = 'adal_selected_pdf_id_v1';
const LOCAL_STORAGE_HISTORY_BACKUP = 'adal_template_history_backup_v2';

// The secret password for designer access
const DESIGNER_PASSWORD_HASH = '123456';

export function verifyDesignerPassword(input: string): boolean {
  return input.trim() === DESIGNER_PASSWORD_HASH;
}

export function isDesignerAuthenticated(): boolean {
  try {
    return sessionStorage.getItem(KEY_SESSION_AUTH) === 'true';
  } catch {
    return false;
  }
}

export function setDesignerAuthenticated(auth: boolean): void {
  try {
    if (auth) {
      sessionStorage.setItem(KEY_SESSION_AUTH, 'true');
    } else {
      sessionStorage.removeItem(KEY_SESSION_AUTH);
    }
  } catch {
    // Ignore session storage errors
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB not supported in this environment'));
      return;
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_TEMPLATES)) {
        db.createObjectStore(STORE_TEMPLATES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SUBMISSIONS)) {
        db.createObjectStore(STORE_SUBMISSIONS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_TEMPLATE_HISTORY)) {
        db.createObjectStore(STORE_TEMPLATE_HISTORY, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readLocalTemplatesMap(): Record<string, FormTemplate> {
  const result: Record<string, FormTemplate> = {};
  try {
    const rawMap = localStorage.getItem(LOCAL_STORAGE_TEMPLATES_MAP);
    if (rawMap) {
      const parsed = JSON.parse(rawMap);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && (v as FormTemplate).id) {
            result[k] = v as FormTemplate;
          }
        }
      }
    }
    const legacyListRaw = localStorage.getItem('tablet_templates_backup');
    if (legacyListRaw) {
      const list = JSON.parse(legacyListRaw);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.id && !result[item.id]) {
            result[item.id] = item;
          }
        }
      }
    }
    const activeRaw = localStorage.getItem(LOCAL_STORAGE_ACTIVE_TEMPLATE);
    if (activeRaw) {
      const active = JSON.parse(activeRaw);
      if (active && active.id && !result[active.id]) {
        result[active.id] = active;
      }
    }
  } catch {
    // Ignore localStorage parse errors
  }
  return result;
}

function writeLocalTemplateBackup(template: FormTemplate): void {
  const map = readLocalTemplatesMap();
  // Store lightweight copy without multi-megabyte pdfDataUrl in localStorage map
  // so fields/settings never fail due to 5MB localStorage quota
  const { pdfDataUrl: _omit, ...withoutPdf } = template;
  map[template.id] = withoutPdf;

  try {
    localStorage.setItem(LOCAL_STORAGE_TEMPLATES_MAP, JSON.stringify(map));
    localStorage.setItem(KEY_CURRENT_TEMPLATE, template.id);
  } catch (e) {
    console.warn('Failed to save templates map to localStorage:', e);
  }

  try {
    localStorage.setItem(LOCAL_STORAGE_ACTIVE_TEMPLATE, JSON.stringify(withoutPdf));
  } catch {
    // Ignore quota error for active backup
  }
}

export async function idbGetTemplates(): Promise<FormTemplate[]> {
  try {
    const db = await openDb();
    const templates = await new Promise<FormTemplate[]>((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATES, 'readonly');
      const store = tx.objectStore(STORE_TEMPLATES);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result as FormTemplate[]) || [];
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });

    // Merge any templates that exist only in localStorage fallback
    const localMap = readLocalTemplatesMap();
    const byId = new Map<string, FormTemplate>();
    for (const tpl of templates) {
      if (tpl && tpl.id) byId.set(tpl.id, tpl);
    }
    for (const [id, localTpl] of Object.entries(localMap)) {
      const existing = byId.get(id);
      if (!existing) {
        byId.set(id, localTpl);
      } else {
        const localTime = new Date(localTpl.updatedAt || 0).getTime();
        const idbTime = new Date(existing.updatedAt || 0).getTime();
        if (localTime > idbTime) {
          byId.set(id, { ...localTpl, pdfDataUrl: localTpl.pdfDataUrl || existing.pdfDataUrl });
        }
      }
    }

    const merged = Array.from(byId.values());
    merged.sort(
      (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
    );
    return merged;
  } catch (err) {
    console.warn('Fallback to localStorage due to IndexedDB error:', err);
    return getFallbackTemplates();
  }
}

export async function idbGetTemplateById(id: string): Promise<FormTemplate | null> {
  try {
    const db = await openDb();
    const fromIdb = await new Promise<FormTemplate | null>((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATES, 'readonly');
      const store = tx.objectStore(STORE_TEMPLATES);
      const req = store.get(id);
      req.onsuccess = () => resolve((req.result as FormTemplate) || null);
      req.onerror = () => reject(req.error);
    });

    const localMap = readLocalTemplatesMap();
    const fromLocal = localMap[id] || null;
    if (fromIdb && fromLocal) {
      const localTime = new Date(fromLocal.updatedAt || 0).getTime();
      const idbTime = new Date(fromIdb.updatedAt || 0).getTime();
      if (localTime > idbTime) {
        return { ...fromLocal, pdfDataUrl: fromLocal.pdfDataUrl || fromIdb.pdfDataUrl };
      }
    }
    return fromIdb || fromLocal;
  } catch {
    const localMap = readLocalTemplatesMap();
    return localMap[id] || null;
  }
}

export async function idbSaveTemplate(
  template: FormTemplate,
  options?: { skipHistory?: boolean }
): Promise<void> {
  const updatedTemplate: FormTemplate = {
    ...template,
    updatedAt: template.updatedAt || new Date().toISOString(),
  };

  // Dual persistence: LocalStorage lightweight backup
  writeLocalTemplateBackup(updatedTemplate);

  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_TEMPLATES, STORE_SETTINGS], 'readwrite');
      const store = tx.objectStore(STORE_TEMPLATES);
      store.put(updatedTemplate);

      const settingsStore = tx.objectStore(STORE_SETTINGS);
      settingsStore.put({ key: KEY_CURRENT_TEMPLATE, value: updatedTemplate.id });

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });

    if (!options?.skipHistory) {
      const historyEntry: TemplateHistoryEntry = {
        id: `hist_${updatedTemplate.id}_${Date.now()}`,
        templateId: updatedTemplate.id,
        templateName: updatedTemplate.name || 'Formularz',
        fileName: updatedTemplate.fileName || 'formularz.pdf',
        savedAt: new Date().toISOString(),
        fieldCount: updatedTemplate.fields?.length || 0,
        pageCount: updatedTemplate.pageCount || 1,
        pdfDataUrl: updatedTemplate.pdfDataUrl,
        fields: JSON.parse(JSON.stringify(updatedTemplate.fields || [])),
        note: `Wersja aktualna (${new Date().toLocaleDateString('pl-PL')} ${new Date().toLocaleTimeString('pl-PL')})`,
      };
      await idbSaveTemplateHistory(historyEntry);
    }
  } catch (err) {
    console.warn('Fallback save template:', err);
    saveFallbackTemplate(updatedTemplate);
  }
}

// History of template versions - keeps the latest version per templateId
export async function idbSaveTemplateHistory(entry: TemplateHistoryEntry): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATE_HISTORY, 'readwrite');
      const store = tx.objectStore(STORE_TEMPLATE_HISTORY);
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const existing = (getAllReq.result as TemplateHistoryEntry[]) || [];
        for (const item of existing) {
          if (item.templateId === entry.templateId) {
            store.delete(item.id);
          }
        }
        store.put(entry);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IDB save template history failed:', e);
  }
  try {
    const { pdfDataUrl: _omit, ...lightEntry } = entry;
    const prev = getFallbackHistory().filter((h) => h.templateId !== entry.templateId);
    localStorage.setItem(LOCAL_STORAGE_HISTORY_BACKUP, JSON.stringify([lightEntry, ...prev].slice(0, 20)));
  } catch {
    // Ignore localStorage quota errors
  }
}

// Remove past edit history while keeping the latest entry per template
export async function idbPruneTemplateHistoryKeepOnlyCurrent(): Promise<TemplateHistoryEntry[]> {
  try {
    const list = await idbGetTemplateHistory();
    if (list.length <= 1) {
      return list;
    }

    const latestByTemplate = new Map<string, TemplateHistoryEntry>();
    for (const entry of list) {
      if (!latestByTemplate.has(entry.templateId)) {
        latestByTemplate.set(entry.templateId, entry);
      }
    }
    const kept = Array.from(latestByTemplate.values());

    try {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_TEMPLATE_HISTORY, 'readwrite');
        const store = tx.objectStore(STORE_TEMPLATE_HISTORY);
        const clearReq = store.clear();
        clearReq.onsuccess = () => {
          kept.forEach((entry) => store.put(entry));
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) {
      console.warn('Failed clearing IDB history store:', e);
    }

    try {
      const lightKept = kept.map(({ pdfDataUrl: _omit, ...rest }) => rest);
      localStorage.setItem(LOCAL_STORAGE_HISTORY_BACKUP, JSON.stringify(lightKept));
    } catch {}

    return kept;
  } catch (err) {
    console.error('Error pruning template history:', err);
    return [];
  }
}

export async function idbGetTemplateHistory(): Promise<TemplateHistoryEntry[]> {
  try {
    const db = await openDb();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_TEMPLATE_HISTORY, 'readonly');
      const store = tx.objectStore(STORE_TEMPLATE_HISTORY);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result as TemplateHistoryEntry[]) || [];
        list.sort((a, b) => new Date(b.savedAt).getTime() - new Date(a.savedAt).getTime());
        resolve(list);
      };
      req.onerror = () => resolve(getFallbackHistory());
    });
  } catch {
    return getFallbackHistory();
  }
}

export async function idbDeleteTemplateHistory(id: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATE_HISTORY, 'readwrite');
      const store = tx.objectStore(STORE_TEMPLATE_HISTORY);
      store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IDB delete template history failed:', e);
  }
  try {
    const existing = getFallbackHistory().filter((h) => h.id !== id);
    localStorage.setItem(LOCAL_STORAGE_HISTORY_BACKUP, JSON.stringify(existing));
  } catch {}
}

export async function idbClearAllTemplateHistory(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATE_HISTORY, 'readwrite');
      const store = tx.objectStore(STORE_TEMPLATE_HISTORY);
      store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IDB clear template history failed:', e);
  }
  try {
    localStorage.removeItem(LOCAL_STORAGE_HISTORY_BACKUP);
  } catch {}
}

export async function idbSaveAllTemplates(templates: FormTemplate[]): Promise<void> {
  try {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATES, 'readwrite');
      const store = tx.objectStore(STORE_TEMPLATES);
      templates.forEach((t) => store.put(t));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    saveFallbackAllTemplates(templates);
  }
}

export async function idbDeleteTemplate(id: string): Promise<void> {
  try {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATES, 'readwrite');
      const store = tx.objectStore(STORE_TEMPLATES);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    deleteFallbackTemplate(id);
  }
}

export async function idbGetCurrentTemplateId(): Promise<string | null> {
  try {
    const db = await openDb();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const store = tx.objectStore(STORE_SETTINGS);
      const req = store.get(KEY_CURRENT_TEMPLATE);
      req.onsuccess = () => resolve(req.result ? req.result.value : localStorage.getItem(KEY_CURRENT_TEMPLATE));
      req.onerror = () => resolve(localStorage.getItem(KEY_CURRENT_TEMPLATE));
    });
  } catch {
    return localStorage.getItem(KEY_CURRENT_TEMPLATE);
  }
}

export async function idbSetCurrentTemplateId(id: string): Promise<void> {
  try {
    localStorage.setItem(KEY_CURRENT_TEMPLATE, id);
  } catch {}
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SETTINGS, 'readwrite');
      const store = tx.objectStore(STORE_SETTINGS);
      store.put({ key: KEY_CURRENT_TEMPLATE, value: id });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
}

export async function idbGetSelectedPdfId(): Promise<string | null> {
  try {
    const db = await openDb();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const store = tx.objectStore(STORE_SETTINGS);
      const req = store.get(KEY_SELECTED_PDF_ID);
      req.onsuccess = () => {
        if (req.result && req.result.value) {
          resolve(req.result.value);
        } else {
          resolve(localStorage.getItem(LOCAL_STORAGE_SELECTED_PDF));
        }
      };
      req.onerror = () => resolve(localStorage.getItem(LOCAL_STORAGE_SELECTED_PDF));
    });
  } catch {
    return localStorage.getItem(LOCAL_STORAGE_SELECTED_PDF);
  }
}

export async function idbSetSelectedPdfId(id: string): Promise<void> {
  try {
    localStorage.setItem(LOCAL_STORAGE_SELECTED_PDF, id);
  } catch {}
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SETTINGS, 'readwrite');
      const store = tx.objectStore(STORE_SETTINGS);
      store.put({ key: KEY_SELECTED_PDF_ID, value: id });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
}

const LOCAL_STORAGE_SUBMISSIONS_BACKUP = 'adal_submissions_backup_v2';

function getFallbackSubmissions(): SavedSubmission[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_SUBMISSIONS_BACKUP);
    if (raw) return JSON.parse(raw);
  } catch {}
  return [];
}

export async function idbGetSubmissions(): Promise<SavedSubmission[]> {
  try {
    const db = await openDb();
    const list = await new Promise<SavedSubmission[]>((resolve, reject) => {
      const tx = db.transaction(STORE_SUBMISSIONS, 'readonly');
      const store = tx.objectStore(STORE_SUBMISSIONS);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result as SavedSubmission[]) || [];
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
    list.sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());
    try {
      localStorage.setItem(LOCAL_STORAGE_SUBMISSIONS_BACKUP, JSON.stringify(list));
    } catch {}
    return list;
  } catch {
    return getFallbackSubmissions();
  }
}

export async function idbSaveSubmission(sub: SavedSubmission): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SUBMISSIONS, 'readwrite');
      const store = tx.objectStore(STORE_SUBMISSIONS);
      store.put(sub);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('Failed to save submission to IDB:', e);
  }
  try {
    const subs = getFallbackSubmissions().filter((s) => s.id !== sub.id);
    subs.unshift(sub);
    localStorage.setItem(LOCAL_STORAGE_SUBMISSIONS_BACKUP, JSON.stringify(subs.slice(0, 50)));
  } catch {}
}

export async function idbDeleteSubmission(id: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SUBMISSIONS, 'readwrite');
      const store = tx.objectStore(STORE_SUBMISSIONS);
      store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('Failed to delete submission from IDB:', e);
  }
  try {
    const subs = getFallbackSubmissions().filter((s) => s.id !== id);
    localStorage.setItem(LOCAL_STORAGE_SUBMISSIONS_BACKUP, JSON.stringify(subs));
  } catch {}
}

export async function idbClearAllSubmissions(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SUBMISSIONS, 'readwrite');
      const store = tx.objectStore(STORE_SUBMISSIONS);
      store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('Failed to clear submissions in IDB:', e);
  }
  try {
    localStorage.removeItem(LOCAL_STORAGE_SUBMISSIONS_BACKUP);
  } catch {}
}

export function createDefaultSampleTemplate(): FormTemplate {
  return createAdalGuestBookTemplate();
}

// Fallback methods
function getFallbackTemplates(): FormTemplate[] {
  const map = readLocalTemplatesMap();
  const list = Object.values(map);
  if (list.length > 0) {
    list.sort(
      (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
    );
    return list;
  }
  return [createDefaultSampleTemplate()];
}

function saveFallbackTemplate(template: FormTemplate): void {
  writeLocalTemplateBackup(template);
}

function saveFallbackAllTemplates(templates: FormTemplate[]): void {
  templates.forEach((t) => writeLocalTemplateBackup(t));
}

function deleteFallbackTemplate(id: string): void {
  try {
    const map = readLocalTemplatesMap();
    delete map[id];
    localStorage.setItem(LOCAL_STORAGE_TEMPLATES_MAP, JSON.stringify(map));
  } catch {}
}

function getFallbackHistory(): TemplateHistoryEntry[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_HISTORY_BACKUP);
    if (raw) return JSON.parse(raw);
  } catch {}
  return [];
}
