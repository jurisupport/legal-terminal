import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from 'fs'
import { extname, join, resolve, sep } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

function pdfjsAssetsPlugin(): Plugin {
  const assetDirs: Record<string, string> = {
    cmaps: resolve(__dirname, 'node_modules/pdfjs-dist/cmaps'),
    standard_fonts: resolve(__dirname, 'node_modules/pdfjs-dist/standard_fonts')
  }

  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rawPath = (req.url || '').split('?', 1)[0]
        let decodedPath: string
        try {
          decodedPath = decodeURIComponent(rawPath)
        } catch {
          next()
          return
        }
        const match = /^\/(cmaps|standard_fonts)\/(.+)$/.exec(decodedPath)
        if (!match) {
          next()
          return
        }
        const baseDir = assetDirs[match[1]]
        const target = resolve(baseDir, match[2])
        if (!target.startsWith(baseDir + sep) || !existsSync(target)) {
          next()
          return
        }
        try {
          if (!statSync(target).isFile()) {
            next()
            return
          }
          const ext = extname(target).toLowerCase()
          const contentType =
            ext === '.bcmap' || ext === '.ttf' || ext === '.pfb'
              ? 'application/octet-stream'
              : 'text/plain; charset=utf-8'
          res.setHeader('Content-Type', contentType)
          res.end(readFileSync(target))
        } catch {
          next()
        }
      })
    },
    writeBundle(options) {
      const outDir = options.dir || resolve(__dirname, 'out/renderer')
      for (const [subDir, srcDir] of Object.entries(assetDirs)) {
        const destDir = join(outDir, 'pdfjs', subDir)
        mkdirSync(destDir, { recursive: true })
        cpSync(srcDir, destDir, { recursive: true, force: true })
      }
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') }
      }
    },
    plugins: [react(), pdfjsAssetsPlugin()]
  }
})
