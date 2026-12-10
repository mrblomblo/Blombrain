import { defineConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import tailwindcss from '@tailwindcss/vite'
import fs from 'fs'
import path from 'path'

const rootPkgPath = path.resolve(import.meta.dirname, '../package.json')
const localPkgPath = path.resolve(import.meta.dirname, './package.json')
const appVersion = (() => {
  for (const p of [rootPkgPath, localPkgPath]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'))
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim()
      }
    } catch {}
  }
  return '0.8.6'
})()

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    alias: {
      '$lib': path.resolve(import.meta.dirname, './src/lib'),
    },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-highlight',
              test: /node_modules[\\/](highlight\.js|lowlight)/,
            },
            {
              name: 'vendor-editor',
              test: /node_modules[\\/](@tiptap|prosemirror|tiptap-markdown|marked|dompurify)/,
            },
            {
              name: 'vendor-icons',
              test: /node_modules[\\/]@lucide[\\/]svelte/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      // Frontend never talks to inference/MCP backends directly -- everything
      // goes through the Blombrain backend API. This proxy just avoids CORS
      // pain during `npm run dev`; in production the backend can also serve
      // the built frontend directly (see backend/src/server.ts).
      '/api': {
        target: 'http://localhost:4300',
        changeOrigin: true,
      },
    },
  },
})
