import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';
import { defaultClientConditions, defineConfig, type Plugin } from 'vite';

const repoRoot = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { version?: string };
const molstarVersion = JSON.parse(fs.readFileSync(resolve(repoRoot, 'version.json'), 'utf8')).version as string;

/**
 * Provides empty browser shims for Node-only built-in imports that exist inside
 * conditional Node branches of shared Mol* packages (matching `scripts/esbuild/app.mjs`).
 */
function molstarBrowserBuiltinsPlugin(): Plugin {
  const builtins = new Set(['fs', 'path', 'crypto', 'stream', 'node:fs', 'node:path', 'node:crypto', 'node:stream']);
  const prefix = '\0molstar-browser-builtin:';
  return {
    name: 'molstar-browser-builtins',
    enforce: 'pre',
    resolveId(id) {
      if (builtins.has(id)) {
        return `${prefix}${id}`;
      }
      return null;
    },
    load(id) {
      if (id.startsWith(prefix)) {
        return 'export default {};';
      }
      return null;
    },
  };
}

export default defineConfig(({ mode }) => {
  const isWebRelease = mode === 'web-release';
  const isWebCarrier = mode === 'web' || isWebRelease || process.env.NIMI_APP_CARRIER === 'web';
  const outDir = resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer');
  const releaseVersion = process.env.NIMI_WEB_VERSION?.trim() || pkg.version?.trim() || '0.0.0';
  const assetPrefix = isWebRelease ? `_releases/${releaseVersion}/assets` : 'assets';

  return {
    root: repoRoot,
    base: isWebCarrier ? '/' : './',
    publicDir: false,
    resolve: {
      conditions: ['molstar-src', ...defaultClientConditions],
    },
    define: {
      __MOLSTAR_PLUGIN_VERSION__: JSON.stringify(molstarVersion),
      'import.meta.env.VITE_NIMI_MODE': JSON.stringify('1'),
    },
    css: {
      preprocessorOptions: {
        scss: {
          silenceDeprecations: ['import'],
        },
      },
    },
    server: {
      host: '127.0.0.1',
      port: process.env.PORT ? Number(process.env.PORT) : 4413,
      strictPort: true,
    },
    worker: {
      format: 'es' as const,
      ...(isWebRelease
        ? {
            rollupOptions: {
              output: {
                entryFileNames: `${assetPrefix}/[name]-[hash].js`,
                chunkFileNames: `${assetPrefix}/[name]-[hash].js`,
                assetFileNames: `${assetPrefix}/[name]-[hash][extname]`,
              },
            },
          }
        : {}),
    },
    build: {
      outDir,
      emptyOutDir: true,
      assetsDir: assetPrefix,
      target: 'es2022',
      sourcemap: false,
      rollupOptions: {
        input: {
          main: resolve(repoRoot, 'index.html'),
        },
      },
    },
    plugins: [
      molstarBrowserBuiltinsPlugin(),
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebRelease ? { release: true } : {}),
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
      }),
    ],
  };
});
