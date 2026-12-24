import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const DEFAULT_API = 'http://localhost:8787'
const WEB_HOST_PORTS = [47821, 47822, 47823, 47824, 47825]

function webCspPlugin(apiOrigin: string): Plugin {
  const loopback = WEB_HOST_PORTS.flatMap((port) => [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ]).join(' ')
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://avatars.githubusercontent.com",
    "font-src 'self'",
    `connect-src 'self' ${apiOrigin} ${loopback}`,
  ].join('; ')

  return {
    name: 'sanjeevani-web-csp',
    transformIndexHtml(html) {
      return html.replace(/content="default-src[^"]*"/, `content="${csp}"`)
    },
  }
}

export default defineConfig(({ mode }) => {
  const isWeb = mode === 'web'
  const apiOrigin = process.env.VITE_SANJEEVANI_API_URL?.replace(/\/$/, '') || DEFAULT_API

  return {
    root: fileURLToPath(new URL('.', import.meta.url)),
    // Electron loads assets over file:// (relative). The Vercel web build needs absolute `/`.
    base: isWeb ? '/' : './',
    plugins: [
      tanstackRouter({
        target: 'react',
        routesDirectory: 'src/renderer/routes',
        generatedRouteTree: 'src/renderer/routeTree.gen.ts',
        autoCodeSplitting: true,
      }),
      react(),
      tailwindcss(),
      ...(isWeb ? [webCspPlugin(apiOrigin)] : []),
    ],
    resolve: {
      alias: {
        '@sanjeevani/desktop-contract': fileURLToPath(
          new URL('../../packages/desktop-contract/src/index.ts', import.meta.url),
        ),
        '@sanjeevani/contract/errors': fileURLToPath(
          new URL('../../packages/contract/src/errors.ts', import.meta.url),
        ),
        '@sanjeevani/contract/providers': fileURLToPath(
          new URL('../../packages/contract/src/providers.ts', import.meta.url),
        ),
        '@sanjeevani/contract': fileURLToPath(
          new URL('../../packages/contract/src/index.ts', import.meta.url),
        ),
        '@': fileURLToPath(new URL('src/renderer', import.meta.url)),
      },
    },
    define: {
      'import.meta.env.VITE_SANJEEVANI_API_URL': JSON.stringify(apiOrigin),
    },
    server: {
      port: 5273,
      strictPort: true,
    },
    build: {
      outDir: 'dist/renderer',
      emptyOutDir: true,
      target: 'chrome140',
      sourcemap: true,
      assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined),
    },
  }
})
