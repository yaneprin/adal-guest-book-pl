import React, { useState, useEffect, useRef, useCallback } from 'react';
import { pdfManifest } from 'virtual:pdf-manifest';
import { repoTemplates } from 'virtual:repo-templates';
import { FormTemplate, PdfCatalogItem } from './types';
import {
  idbGetTemplates,
  idbSaveTemplate,
  idbGetSelectedPdfId,
  idbSetSelectedPdfId,
  createDefaultSampleTemplate,
  idbPruneTemplateHistoryKeepOnlyCurrent,
} from './utils/idbStorage';
import { ADAL_TEMPLATE_ID, createAdalGuestBookTemplate } from './utils/adalTemplate';
import { TemplateDesigner } from './components/TemplateDesigner';
import { TabletFiller } from './components/TabletFiller';
import { PasswordPromptModal } from './components/PasswordPromptModal';
import { renderPdfPages, RenderedPage } from './utils/pdfHelper';
import { Loader2 } from 'lucide-react';

const pdfDataUrlCache = new Map<string, string>();

async function fetchPdfAsDataUrl(url: string): Promise<string | null> {
  if (pdfDataUrlCache.has(url)) {
    return pdfDataUrlCache.get(url)!;
  }

  const res = await fetch(url);
  if (!res.ok) return null;

  const blob = await res.blob();
  if (blob.size < 500) return null;

  const magicBuffer = await blob.slice(0, 5).arrayBuffer();
  const magicBytes = new Uint8Array(magicBuffer);
  const isPdf =
    magicBytes[0] === 0x25 &&
    magicBytes[1] === 0x50 &&
    magicBytes[2] === 0x44 &&
    magicBytes[3] === 0x46;

  if (!isPdf) return null;

  const dataUrl = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.readAsDataURL(blob);
  });

  pdfDataUrlCache.set(url, dataUrl);
  return dataUrl;
}

async function fetchOptionalRepoTemplateJson(pdfItem: PdfCatalogItem): Promise<Partial<FormTemplate> | null> {
  const baseName = pdfItem.fileName.replace(/\.pdf$/i, '');
  const candidateUrls = [
    `./templates/${encodeURIComponent(baseName)}.json`,
    `./templates/${encodeURIComponent(pdfItem.templateId)}.json`,
  ];

  for (const url of candidateUrls) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/html')) continue;
      const parsed = await res.json();
      if (parsed && Array.isArray(parsed.fields)) {
        return parsed;
      }
    } catch {
      // ignore missing optional json
    }
  }

  // Fallback to bundled templates from templates/*.json (for GitHub Pages offline/static bundle)
  const bundled =
    (repoTemplates && (repoTemplates[baseName] || repoTemplates[pdfItem.templateId])) || null;
  if (bundled && Array.isArray(bundled.fields)) {
    return bundled;
  }

  return null;
}

async function saveTemplateToAppFolder(
  template: FormTemplate
): Promise<{ savedToFile: boolean; filePath?: string }> {
  try {
    const { pdfDataUrl: _omit, ...cleanTpl } = template;
    const res = await fetch('./api/templates/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template: cleanTpl }),
    });
    if (!res.ok) {
      return { savedToFile: false };
    }
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      return { savedToFile: false };
    }
    const json = await res.json();
    if (json && json.success) {
      return { savedToFile: true, filePath: json.filePath };
    }
  } catch {
    // Static hosting (GitHub Pages) has no filesystem API
  }
  return { savedToFile: false };
}

export default function App() {
  const [pdfCatalog, setPdfCatalog] = useState<PdfCatalogItem[]>(() => pdfManifest || []);
  const [selectedPdfId, setSelectedPdfId] = useState<string>(() => {
    return (pdfManifest && pdfManifest[0]?.id) || '';
  });
  const [templatesMap, setTemplatesMap] = useState<Record<string, FormTemplate>>({});
  const [template, setTemplate] = useState<FormTemplate>(() => createDefaultSampleTemplate());
  const [renderedPages, setRenderedPages] = useState<RenderedPage[]>([]);
  const [isStorageLoaded, setIsStorageLoaded] = useState<boolean>(false);
  const [isSwitchingPdf, setIsSwitchingPdf] = useState<boolean>(false);
  const [mode, setMode] = useState<'designer' | 'filler'>('filler');
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState<boolean>(false);

  const pendingSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTemplateRef = useRef<FormTemplate | null>(null);
  const templatesMapRef = useRef<Record<string, FormTemplate>>({});

  useEffect(() => {
    templatesMapRef.current = templatesMap;
  }, [templatesMap]);

  const flushPendingSave = useCallback(async () => {
    if (pendingSaveTimerRef.current) {
      clearTimeout(pendingSaveTimerRef.current);
      pendingSaveTimerRef.current = null;
    }
    if (pendingTemplateRef.current) {
      const toSave = pendingTemplateRef.current;
      pendingTemplateRef.current = null;
      await idbSaveTemplate(toSave, { skipHistory: true });
    }
  }, []);

  const resolveTemplateForPdf = useCallback(
    async (pdfItem: PdfCatalogItem, existingMap: Record<string, FormTemplate>): Promise<FormTemplate> => {
      const saved =
        existingMap[pdfItem.templateId] ||
        (pdfItem.templateId === ADAL_TEMPLATE_ID
          ? Object.values(existingMap).find(
              (t) =>
                t.id === ADAL_TEMPLATE_ID ||
                t.fileName === pdfItem.fileName ||
                t.fileName.includes('2026_Targi_MAPIC_GuestBook_Adal')
            )
          : undefined);

      let pdfDataUrl: string | undefined = undefined;
      try {
        const fetched = await fetchPdfAsDataUrl(pdfItem.url);
        if (fetched) pdfDataUrl = fetched;
      } catch (err) {
        console.warn('Could not fetch PDF from catalog URL:', pdfItem.url, err);
      }

      const repoJson = await fetchOptionalRepoTemplateJson(pdfItem);

      if (saved) {
        const repoTime = repoJson?.updatedAt ? new Date(repoJson.updatedAt).getTime() : 0;
        const savedTime = saved.updatedAt ? new Date(saved.updatedAt).getTime() : 0;
        if (repoJson && Array.isArray(repoJson.fields) && repoTime > savedTime) {
          const syncedFromRepo: FormTemplate = {
            ...saved,
            id: pdfItem.templateId,
            name: repoJson.name || saved.name || pdfItem.label,
            description: repoJson.description || saved.description,
            fileName: pdfItem.fileName,
            pdfDataUrl: pdfDataUrl || saved.pdfDataUrl,
            pageCount: repoJson.pageCount || saved.pageCount,
            pageAspectRatios: repoJson.pageAspectRatios || saved.pageAspectRatios,
            fields: repoJson.fields,
            updatedAt: repoJson.updatedAt || saved.updatedAt,
          };
          await idbSaveTemplate(syncedFromRepo, { skipHistory: true });
          return syncedFromRepo;
        }

        const hydrated: FormTemplate = {
          ...saved,
          id: pdfItem.templateId,
          fileName: pdfItem.fileName,
          pdfDataUrl: pdfDataUrl || saved.pdfDataUrl,
        };
        if (!saved.pdfDataUrl && pdfDataUrl) {
          await idbSaveTemplate(hydrated, { skipHistory: true });
        }
        return hydrated;
      }

      const now = new Date().toISOString();

      let created: FormTemplate;
      if (repoJson && Array.isArray(repoJson.fields)) {
        let pageCount = repoJson.pageCount || 1;
        let pageAspectRatios = repoJson.pageAspectRatios || [1.4142];
        if (pdfDataUrl && (!repoJson.pageCount || !repoJson.pageAspectRatios?.length)) {
          try {
            const pages = await renderPdfPages(pdfDataUrl, 900);
            if (pages.length > 0) {
              pageCount = pages.length;
              pageAspectRatios = pages.map((p) => p.aspectRatio);
            }
          } catch {
            // keep defaults
          }
        }
        created = {
          id: pdfItem.templateId,
          name: repoJson.name || pdfItem.label,
          description: repoJson.description || `Formularz ${pdfItem.label}`,
          fileName: pdfItem.fileName,
          pdfDataUrl,
          pageCount,
          pageAspectRatios,
          fields: repoJson.fields,
          createdAt: repoJson.createdAt || now,
          updatedAt: repoJson.updatedAt || now,
        };
      } else if (
        pdfItem.templateId === ADAL_TEMPLATE_ID ||
        /2026|2027|GuestBook_Adal|CHRISTMASWORLD|MAPIC/i.test(pdfItem.fileName)
      ) {
        const base = createAdalGuestBookTemplate();
        let pageCount = base.pageCount;
        let pageAspectRatios = base.pageAspectRatios;
        if (pdfDataUrl) {
          try {
            const pages = await renderPdfPages(pdfDataUrl, 900);
            if (pages.length > 0) {
              pageCount = pages.length;
              pageAspectRatios = pages.map((p) => p.aspectRatio);
            }
          } catch {
            // keep defaults
          }
        }
        created = {
          ...base,
          id: pdfItem.templateId,
          name: pdfItem.templateId === ADAL_TEMPLATE_ID ? base.name : pdfItem.label,
          fileName: pdfItem.fileName,
          pdfDataUrl,
          pageCount,
          pageAspectRatios,
          fields: JSON.parse(JSON.stringify(base.fields)),
        };
      } else {
        let pageCount = 1;
        let pageAspectRatios = [1.4142];
        if (pdfDataUrl) {
          try {
            const pages = await renderPdfPages(pdfDataUrl, 900);
            if (pages.length > 0) {
              pageCount = pages.length;
              pageAspectRatios = pages.map((p) => p.aspectRatio);
            }
          } catch {
            // keep 1-page A4 default
          }
        }
        created = {
          id: pdfItem.templateId,
          name: pdfItem.label,
          description: `Szablon dla ${pdfItem.fileName}`,
          fileName: pdfItem.fileName,
          pdfDataUrl,
          pageCount,
          pageAspectRatios,
          fields: [],
          createdAt: now,
          updatedAt: now,
        };
      }

      await idbSaveTemplate(created, { skipHistory: true });
      return created;
    },
    []
  );

  // Initial discovery of all PDFs and saved templates
  useEffect(() => {
    let isMounted = true;
    (async () => {
      try {
        let catalog: PdfCatalogItem[] = Array.isArray(pdfManifest) ? [...pdfManifest] : [];

        // Refresh manifest dynamically if pdf-manifest.json is available (dev mode & live additions)
        try {
          const res = await fetch('./pdf-manifest.json', { cache: 'no-store' });
          if (res.ok) {
            const ct = res.headers.get('content-type') || '';
            if (!ct.includes('text/html')) {
              const liveList = await res.json();
              if (Array.isArray(liveList) && liveList.length > 0) {
                catalog = liveList;
              }
            }
          }
        } catch {
          // Use bundled virtual:pdf-manifest
        }

        const storedTemplates = await idbGetTemplates();
        const savedMap: Record<string, FormTemplate> = {};
        for (const tpl of storedTemplates) {
          if (tpl && tpl.id) {
            savedMap[tpl.id] = tpl;
          }
        }

        if (!isMounted) return;
        setPdfCatalog(catalog);

        if (catalog.length > 0) {
          // Always load the newest PDF (catalog[0]) first on startup
          const initialItem = catalog[0];
          setSelectedPdfId(initialItem.id);
          await idbSetSelectedPdfId(initialItem.id);

          const resolved = await resolveTemplateForPdf(initialItem, savedMap);
          if (!isMounted) return;
          savedMap[resolved.id] = resolved;
          setTemplatesMap(savedMap);
          setTemplate(resolved);
        } else {
          // Fallback if repository has zero PDFs
          if (storedTemplates.length > 0) {
            setTemplatesMap(savedMap);
            setTemplate(storedTemplates[0]);
          } else {
            const initial = createDefaultSampleTemplate();
            await idbSaveTemplate(initial, { skipHistory: true });
            setTemplatesMap({ [initial.id]: initial });
            setTemplate(initial);
          }
        }

        setIsStorageLoaded(true);
        idbPruneTemplateHistoryKeepOnlyCurrent().catch(() => {});
      } catch (err) {
        console.error('Error loading template from storage:', err);
        if (isMounted) {
          setIsStorageLoaded(true);
        }
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [resolveTemplateForPdf]);

  // Switch active PDF & load its dedicated template
  const handleSelectPdf = useCallback(
    async (pdfId: string) => {
      const target = pdfCatalog.find((item) => item.id === pdfId);
      if (!target || pdfId === selectedPdfId) return;

      setIsSwitchingPdf(true);
      try {
        await flushPendingSave();
        setSelectedPdfId(target.id);
        await idbSetSelectedPdfId(target.id);

        const resolved = await resolveTemplateForPdf(target, templatesMapRef.current);
        setTemplatesMap((prev) => ({ ...prev, [resolved.id]: resolved }));
        setTemplate(resolved);
      } catch (err) {
        console.error('Failed to switch PDF:', err);
      } finally {
        setIsSwitchingPdf(false);
      }
    },
    [pdfCatalog, selectedPdfId, flushPendingSave, resolveTemplateForPdf]
  );

  // When template.pdfDataUrl changes or loads from IndexedDB, render all PDF pages 1:1
  useEffect(() => {
    let isMounted = true;
    if (template?.pdfDataUrl) {
      renderPdfPages(template.pdfDataUrl, 1400)
        .then((pages) => {
          if (isMounted) {
            setRenderedPages(pages);
          }
        })
        .catch((err) => {
          console.error('Failed to render PDF pages from template:', err);
        });
    } else {
      setRenderedPages([]);
    }
    return () => {
      isMounted = false;
    };
  }, [template?.pdfDataUrl]);

  // Save updated template when edited in designer - persists per PDF in IndexedDB & templates/ folder
  const handleUpdateTemplate = useCallback(
    async (
      updated: FormTemplate,
      immediate: boolean = false
    ): Promise<{ savedToFile: boolean; filePath?: string }> => {
      const normalized: FormTemplate = {
        ...updated,
        updatedAt: updated.updatedAt || new Date().toISOString(),
      };
      setTemplate(normalized);
      setTemplatesMap((prev) => ({ ...prev, [normalized.id]: normalized }));

      if (immediate) {
        if (pendingSaveTimerRef.current) {
          clearTimeout(pendingSaveTimerRef.current);
          pendingSaveTimerRef.current = null;
        }
        pendingTemplateRef.current = null;
        await idbSaveTemplate(normalized);
        return await saveTemplateToAppFolder(normalized);
      } else {
        pendingTemplateRef.current = normalized;
        if (pendingSaveTimerRef.current) {
          clearTimeout(pendingSaveTimerRef.current);
        }
        pendingSaveTimerRef.current = setTimeout(() => {
          const latest = pendingTemplateRef.current;
          pendingTemplateRef.current = null;
          pendingSaveTimerRef.current = null;
          if (latest) {
            idbSaveTemplate(latest, { skipHistory: true }).catch((e) => {
              console.error('Error saving updated template:', e);
            });
          }
        }, 250);
        return { savedToFile: false };
      }
    },
    []
  );

  const handleSwitchToFiller = useCallback(async () => {
    await flushPendingSave();
    setMode('filler');
  }, [flushPendingSave]);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-stone-100 font-sans">
      {!isStorageLoaded ? (
        <div className="flex-1 flex flex-col items-center justify-center bg-stone-100 space-y-3">
          <Loader2 className="w-8 h-8 text-amber-600 animate-spin" />
          <p className="text-xs font-semibold text-stone-600">Ładowanie formularza...</p>
        </div>
      ) : mode === 'designer' ? (
        <TemplateDesigner
          template={template}
          renderedPages={renderedPages}
          onUpdateTemplate={handleUpdateTemplate}
          onSwitchToFiller={handleSwitchToFiller}
          pdfCatalog={pdfCatalog}
          selectedPdfId={selectedPdfId}
          onSelectPdf={handleSelectPdf}
          isSwitchingPdf={isSwitchingPdf}
          savedTemplates={Object.values(templatesMap)}
        />
      ) : (
        <TabletFiller
          template={template}
          renderedPages={renderedPages}
          onSwitchToDesigner={() => setIsPasswordModalOpen(true)}
          pdfCatalog={pdfCatalog}
          selectedPdfId={selectedPdfId}
          onSelectPdf={handleSelectPdf}
          isSwitchingPdf={isSwitchingPdf}
        />
      )}

      {/* Password Prompt Modal for 5-click lock */}
      <PasswordPromptModal
        isOpen={isPasswordModalOpen}
        onClose={() => setIsPasswordModalOpen(false)}
        onSuccess={() => setMode('designer')}
      />
    </div>
  );
}
