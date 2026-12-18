import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';
import { defaultClientConditions, defineConfig, type Plugin } from 'vite';

const repoRoot = dirname(fileURLToPath(import.meta.url));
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
  const isWebCarrier = mode === 'web' || mode === 'web-release' || process.env.NIMI_APP_CARRIER === 'web';
  const outDir = resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer');

  return {
    root: repoRoot,
    base: './',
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
    build: {
      outDir,
      emptyOutDir: true,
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
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
      }),
    ],
  };
});
