// vite.config.ts (root)
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs/promises';
import { isBundledPublicAsset } from './publicAssetPolicy.js';
import { fileURLToPath } from 'node:url';
import svgr from 'vite-plugin-svgr';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const emotionBabelPluginPath = fileURLToPath(import.meta.resolve('@emotion/babel-plugin'));

export default defineConfig(({ mode }) => {
  const isStaticBuild = mode === 'static';
  const isProduction = mode === 'production';
  const rootDir = path.resolve(__dirname, '../../');
  const env = loadEnv(mode, rootDir, '');

  return {
    base: isStaticBuild ? '/rita-berenice/' : '/',
    cacheDir: '../../.vite_cache',
    envDir: rootDir,
    publicDir: '../../public',

    plugins: [
      {
        name: 'bundled-public-assets-only',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            let requestPath: string;
            try {
              requestPath = decodeURIComponent((req.url || '/').split('?')[0]);
            } catch {
              res.statusCode = 404;
              res.end();
              return;
            }
            if (!isBundledPublicAsset(requestPath)) {
              res.statusCode = 404;
              res.end();
              return;
            }
            next();
          });
        },
        async writeBundle(output) {
          if (!output.dir) return;
          const publicRoot = path.resolve(rootDir, 'public');
          await fs.cp(publicRoot, output.dir, {
            recursive: true,
            filter: (source) => {
              const relative = path.relative(publicRoot, source).split(path.sep).join('/');
              // Keep traversing the three category directories so their bundled defaults survive.
              return (
                ['assets/character', 'assets/profile', 'assets/user'].includes(relative) ||
                isBundledPublicAsset(relative)
              );
            },
          });
          if (isStaticBuild) {
            // GitHub Pages uses this shell for direct entry to client-side routes.
            await fs.copyFile(path.join(output.dir, 'index.html'), path.join(output.dir, '404.html'));
          }
        },
      },
      react({ jsxImportSource: '@emotion/react', babel: { plugins: [emotionBabelPluginPath] } }),
      svgr(),
    ],

    define: {
      'import.meta.env.VITE_API_DOMAIN': JSON.stringify(env.VITE_API_DOMAIN || 'http://localhost:3000'),
      'import.meta.env.VITE_APP_DOMAIN': JSON.stringify(env.VITE_APP_DOMAIN || 'http://localhost:3000'),
      'import.meta.env.VITE_APP_ENV': JSON.stringify(env.VITE_APP_ENV || mode),
    },

    server: {
      host: '0.0.0.0',
      port: 3000,
      strictPort: false,
      open: true,
      watch: { ignored: ['**/public/assets/character/**'] },
    },
    preview: { host: '0.0.0.0', port: 3000, strictPort: false },

    build: {
      outDir: '../../dist/client',
      emptyOutDir: true,
      copyPublicDir: false,
      target: 'baseline-widely-available',
      // target: 'es2022',
      sourcemap: !isProduction,
      minify: 'esbuild',
      chunkSizeWarningLimit: 5000,

      rollupOptions: {
        // The HTML entry and the vendor-chunk split below describe the browser bundle only.
        input: path.resolve(__dirname, 'index.html'),
        output: {
          manualChunks: (id: string) => {
            if (id.includes('node_modules')) {
              if (id.includes('@mui') || id.includes('@emotion')) {
                return 'vendor-mui';
              }
              if (id.includes('react')) {
                return 'vendor-react';
              }
              if (id.includes('supertokens')) {
                return 'vendor-auth';
              }
              if (id.includes('langchain')) {
                return 'vendor-langchain';
              }
              return 'vendor';
            }
            return undefined;
          },
          chunkFileNames: (chunkInfo) => {
            const facadeModuleId = chunkInfo.facadeModuleId ? chunkInfo.facadeModuleId.split('/').pop() : 'chunk';
            return `js/${facadeModuleId}-[hash].js`;
          },
        },
      },
      reportCompressedSize: false,
      write: true,
    },

    // NOTE (Vite 8): the legacy `esbuild` transform-option key is ignored when Oxc
    // options are present, so no per-transform esbuild tuning lives here. JS
    // minification still explicitly uses esbuild via `minify: 'esbuild'` above.

    resolve: {
      alias: { '@rita-berenice/shared': path.resolve(__dirname, '../shared') },
      // Native Vite 8 tsconfig-paths resolution. No tsconfig in this repo
      // defines `paths`/`baseUrl`, so this is currently a no-op safety net;
      // `@rita-berenice/shared` resolves via the alias above plus workspace link.
      tsconfigPaths: true,
      dedupe: ['react', 'react-dom', '@emotion/react', '@emotion/styled', '@emotion/cache'],
    },
  };
});
