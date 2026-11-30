import { readFile } from 'node:fs/promises'
import react from '@vitejs/plugin-react'
import { minifySync } from 'rolldown/experimental'
import { defineConfig, type Plugin } from 'vite'

/** `import code from './x.js?minified'` gives the file's minified source as a string (for the bookmarklet). */
function minifiedSource(): Plugin {
  const suffix = '?minified'
  return {
    name: 'minified-source',
    enforce: 'pre',
    async load(id) {
      if (!id.endsWith(suffix)) return
      const file = id.slice(0, -suffix.length)
      this.addWatchFile(file)
      const { code, errors } = minifySync(file, await readFile(file, 'utf8'))
      if (errors.length) this.error(`Minifying ${file} failed: ${errors.map((e) => e.message).join('; ')}`)
      return `export default ${JSON.stringify(code)}`
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [minifiedSource(), react()],
})
