import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { defineConfig } from 'vite';

interface DiscoveredPdf {
  id: string;
  templateId: string;
  fileName: string;
  relativePath: string;
  label: string;
  url: string;
  absPath: string;
}

const DEFAULT_ADAL_PDF = '2026_Targi_MAPIC_GuestBook_Adal_02_Formularz.pdf';
const DEFAULT_ADAL_TEMPLATE_ID = 'adal_guest_book_2026';
const VIRTUAL_MANIFEST_ID = 'virtual:pdf-manifest';
const RESOLVED_VIRTUAL_MANIFEST_ID = '\0' + VIRTUAL_MANIFEST_ID;
const VIRTUAL_TEMPLATES_ID = 'virtual:repo-templates';
const RESOLVED_VIRTUAL_TEMPLATES_ID = '\0' + VIRTUAL_TEMPLATES_ID;

function discoverRepoTemplates(rootDir: string): Record<string, any> {
  const result: Record<string, any> = {};
  const templatesDir = path.join(rootDir, 'templates');
  if (!fs.existsSync(templatesDir)) return result;

  for (const name of fs.readdirSync(templatesDir)) {
    const full = path.join(templatesDir, name);
    if (fs.statSync(full).isFile() && name.toLowerCase().endsWith('.json')) {
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf-8'));
        const key = name.replace(/\.json$/i, '');
        result[key] = parsed;
      } catch {
        // skip invalid json
      }
    }
  }
  return result;
}

function formatPdfLabel(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  const withoutExt = normalized.replace(/\.pdf$/i, '');
  const parts = withoutExt.split('/');
  if (parts.length > 1) {
    const folder = parts.slice(0, -1).join(' / ');
    const name = parts[parts.length - 1].replace(/_/g, ' ');
    return `${name} (${folder})`;
  }
  return withoutExt.replace(/_/g, ' ');
}

function collectPdfsRecursive(dir: string, baseDir: string, out: Array<{ relPath: string; absPath: string }>) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectPdfsRecursive(full, baseDir, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      out.push({ relPath: rel, absPath: full });
    }
  }
}

function discoverPdfEntries(rootDir: string): DiscoveredPdf[] {
  const byRelPath = new Map<string, string>();

  const pdfDir = path.join(rootDir, 'pdf');
  const publicPdfDir = path.join(rootDir, 'public', 'pdf');
  const mainDir = path.join(rootDir, 'main');
  const publicMainDir = path.join(rootDir, 'public', 'main');

  // 1. Dedicated pdf/ folder (highest priority, supports subfolders)
  const pdfFiles: Array<{ relPath: string; absPath: string }> = [];
  collectPdfsRecursive(pdfDir, pdfDir, pdfFiles);
  for (const item of pdfFiles) {
    if (!byRelPath.has(item.relPath)) {
      byRelPath.set(item.relPath, item.absPath);
    }
  }

  // 2. public/pdf/ folder
  const publicPdfFiles: Array<{ relPath: string; absPath: string }> = [];
  collectPdfsRecursive(publicPdfDir, publicPdfDir, publicPdfFiles);
  for (const item of publicPdfFiles) {
    if (!byRelPath.has(item.relPath)) {
      byRelPath.set(item.relPath, item.absPath);
    }
  }

  // 3. main/ and public/main/ folders
  for (const dir of [mainDir, publicMainDir]) {
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isFile() && name.toLowerCase().endsWith('.pdf') && !byRelPath.has(name)) {
          byRelPath.set(name, full);
        }
      }
    }
  }

  // 4. Root *.pdf files
  for (const name of fs.readdirSync(rootDir)) {
    const full = path.join(rootDir, name);
    if (fs.statSync(full).isFile() && name.toLowerCase().endsWith('.pdf') && !byRelPath.has(name)) {
      byRelPath.set(name, full);
    }
  }

  const list: DiscoveredPdf[] = [];
  for (const [relPath, absPath] of byRelPath.entries()) {
    const fileName = path.basename(relPath);
    const isDefaultAdal = relPath === DEFAULT_ADAL_PDF;
    list.push({
      id: `pdf__${relPath}`,
      templateId: isDefaultAdal ? DEFAULT_ADAL_TEMPLATE_ID : `tpl__${relPath}`,
      fileName,
      relativePath: relPath,
      label: formatPdfLabel(relPath),
      url: `./pdf/${relPath.split('/').map((s) => encodeURIComponent(s)).join('/')}`,
      absPath,
    });
  }

  const extractLeadingNumber = (name: string): number | null => {
    const match = path.basename(name).match(/^(\d{4,})/);
    return match ? Number(match[1]) : null;
  };

  list.sort((a, b) => {
    const numA = extractLeadingNumber(a.fileName);
    const numB = extractLeadingNumber(b.fileName);
    if (numA !== null && numB !== null && numA !== numB) {
      return numB - numA; // newer year/date prefix first (e.g. 2027 > 2026)
    }
    if (numA !== null && numB === null) return -1;
    if (numA === null && numB !== null) return 1;

    try {
      const mtimeA = fs.statSync(a.absPath).mtimeMs;
      const mtimeB = fs.statSync(b.absPath).mtimeMs;
      if (Math.abs(mtimeB - mtimeA) > 1000) {
        return mtimeB - mtimeA; // most recently modified file first
      }
    } catch {
      // ignore stat error
    }

    return b.relativePath.localeCompare(a.relativePath);
  });

  return list;
}

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'pdf-and-main-handler',
        resolveId(id) {
          if (id === VIRTUAL_MANIFEST_ID) {
            return RESOLVED_VIRTUAL_MANIFEST_ID;
          }
          if (id === VIRTUAL_TEMPLATES_ID) {
            return RESOLVED_VIRTUAL_TEMPLATES_ID;
          }
          return null;
        },
        load(id) {
          if (id === RESOLVED_VIRTUAL_MANIFEST_ID) {
            const entries = discoverPdfEntries(__dirname).map(({ absPath: _abs, ...rest }) => rest);
            return `export const pdfManifest = ${JSON.stringify(entries)};`;
          }
          if (id === RESOLVED_VIRTUAL_TEMPLATES_ID) {
            const templates = discoverRepoTemplates(__dirname);
            return `export const repoTemplates = ${JSON.stringify(templates)};`;
          }
          return null;
        },
        closeBundle() {
          try {
            const distPath = path.resolve(__dirname, 'dist');
            if (!fs.existsSync(distPath)) return;

            fs.writeFileSync(path.join(distPath, '.nojekyll'), '');
            const indexPath = path.join(distPath, 'index.html');
            if (fs.existsSync(indexPath)) {
              fs.copyFileSync(indexPath, path.join(distPath, '404.html'));
            }

            // Copy all discovered PDFs to dist/pdf/ and write dist/pdf-manifest.json
            const discovered = discoverPdfEntries(__dirname);
            const distPdfDir = path.join(distPath, 'pdf');
            fs.mkdirSync(distPdfDir, { recursive: true });

            for (const item of discovered) {
              const dest = path.join(distPdfDir, item.relativePath);
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              fs.copyFileSync(item.absPath, dest);
            }

            const manifestData = discovered.map(({ absPath: _abs, ...rest }) => rest);
            fs.writeFileSync(
              path.join(distPath, 'pdf-manifest.json'),
              JSON.stringify(manifestData, null, 2),
              'utf-8'
            );

            // Preserve legacy copy to dist/ and dist/main/ for root & main/ PDFs
            const distMain = path.join(distPath, 'main');
            fs.mkdirSync(distMain, { recursive: true });

            for (const file of fs.readdirSync(__dirname)) {
              const srcFile = path.resolve(__dirname, file);
              if (fs.statSync(srcFile).isFile() && file.toLowerCase().endsWith('.pdf')) {
                fs.copyFileSync(srcFile, path.join(distPath, file));
                fs.copyFileSync(srcFile, path.join(distMain, file));
              }
            }

            const mainDir = path.resolve(__dirname, 'main');
            if (fs.existsSync(mainDir)) {
              for (const f of fs.readdirSync(mainDir)) {
                const srcPath = path.join(mainDir, f);
                if (fs.statSync(srcPath).isFile()) {
                  fs.copyFileSync(srcPath, path.join(distMain, f));
                }
              }
            }

            // Optional templates/*.json directory for pre-configured repo templates
            const templatesDir = path.resolve(__dirname, 'templates');
            if (fs.existsSync(templatesDir)) {
              const distTemplates = path.join(distPath, 'templates');
              fs.mkdirSync(distTemplates, { recursive: true });
              for (const f of fs.readdirSync(templatesDir)) {
                const srcPath = path.join(templatesDir, f);
                if (fs.statSync(srcPath).isFile() && f.toLowerCase().endsWith('.json')) {
                  fs.copyFileSync(srcPath, path.join(distTemplates, f));
                }
              }
            }
          } catch (e) {
            console.error('Failed to copy 404 or PDF to dist:', e);
          }
        },
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (!req.url) return next();
            const urlClean = req.url.split('?')[0];

            // Dynamic live PDF manifest in dev mode
            if (urlClean === '/pdf-manifest.json' || urlClean === './pdf-manifest.json') {
              const manifestData = discoverPdfEntries(__dirname).map(({ absPath: _abs, ...rest }) => rest);
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              res.end(JSON.stringify(manifestData));
              return;
            }

            // Serve /pdf/<relPath> directly from discovered PDFs
            if (urlClean.startsWith('/pdf/')) {
              const reqRel = decodeURIComponent(urlClean.replace(/^\/pdf\//, ''));
              const discovered = discoverPdfEntries(__dirname);
              const match = discovered.find((item) => item.relativePath === reqRel);
              if (match && fs.existsSync(match.absPath)) {
                res.setHeader('Content-Type', 'application/pdf');
                fs.createReadStream(match.absPath).pipe(res);
                return;
              }
            }

            // Save template JSON directly into templates/ folder in dev mode
            if (urlClean === '/api/templates/save' && req.method === 'POST') {
              let body = '';
              req.on('data', (chunk) => {
                body += chunk;
              });
              req.on('end', () => {
                try {
                  const payload = JSON.parse(body || '{}');
                  const tpl = payload.template;
                  if (!tpl || !Array.isArray(tpl.fields)) {
                    res.statusCode = 400;
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    res.end(JSON.stringify({ success: false, error: 'Invalid template payload' }));
                    return;
                  }

                  const rawBase = (tpl.fileName || tpl.id || 'template').replace(/\.pdf$/i, '');
                  const safeBase = path.basename(rawBase).replace(/[^a-zA-Z0-9ąćęłńóśźżĄĆĘŁŃÓŚŹŻ._-]/g, '_');
                  const templatesDir = path.resolve(__dirname, 'templates');
                  fs.mkdirSync(templatesDir, { recursive: true });

                  const { pdfDataUrl: _omit, ...cleanTpl } = tpl;
                  const targetFile = path.join(templatesDir, `${safeBase}.json`);
                  fs.writeFileSync(targetFile, JSON.stringify(cleanTpl, null, 2), 'utf-8');

                  res.setHeader('Content-Type', 'application/json; charset=utf-8');
                  res.end(JSON.stringify({ success: true, filePath: `templates/${safeBase}.json` }));
                } catch (err: any) {
                  res.statusCode = 500;
                  res.setHeader('Content-Type', 'application/json; charset=utf-8');
                  res.end(JSON.stringify({ success: false, error: err?.message || 'Save error' }));
                }
              });
              return;
            }

            // Serve optional /templates/<name>.json
            if (urlClean.startsWith('/templates/') && urlClean.endsWith('.json')) {
              const subPath = decodeURIComponent(urlClean.replace(/^\/templates\//, ''));
              const tplCandidates = [
                path.resolve(__dirname, 'templates', subPath),
                path.resolve(__dirname, 'public', 'templates', subPath),
              ];
              for (const tplPath of tplCandidates) {
                if (fs.existsSync(tplPath) && fs.statSync(tplPath).isFile()) {
                  res.setHeader('Content-Type', 'application/json; charset=utf-8');
                  res.setHeader('Cache-Control', 'no-store');
                  fs.createReadStream(tplPath).pipe(res);
                  return;
                }
              }
            }

            // Legacy /main/ and root /*.pdf handling
            const candidates: string[] = [];
            if (urlClean.startsWith('/main/') || urlClean.startsWith('./main/')) {
              const subPath = decodeURIComponent(urlClean.replace(/^\.?\/main\//, ''));
              candidates.push(path.resolve(__dirname, 'main', subPath));
              candidates.push(path.resolve(__dirname, 'pdf', subPath));
              candidates.push(path.resolve(__dirname, subPath));
            } else if (urlClean.toLowerCase().endsWith('.pdf')) {
              const subPath = decodeURIComponent(urlClean.replace(/^\.?\//, ''));
              candidates.push(path.resolve(__dirname, 'pdf', subPath));
              candidates.push(path.resolve(__dirname, subPath));
              candidates.push(path.resolve(__dirname, 'main', subPath));
              candidates.push(path.resolve(__dirname, 'public', subPath));
            }

            for (const filePath of candidates) {
              if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
                res.setHeader('Content-Type', 'application/pdf');
                fs.createReadStream(filePath).pipe(res);
                return;
              }
            }
            next();
          });
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
