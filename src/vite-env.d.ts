/// <reference types="vite/client" />

declare module 'virtual:pdf-manifest' {
  import type { PdfCatalogItem } from './types';
  export const pdfManifest: PdfCatalogItem[];
}

declare module 'virtual:repo-templates' {
  import type { FormTemplate } from './types';
  export const repoTemplates: Record<string, Partial<FormTemplate>>;
}

