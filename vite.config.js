import { defineConfig } from 'vite'
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}
export default defineConfig({
  publicDir: false,
  server: { headers },
  preview: { headers },
  worker: { format: 'es' },
  optimizeDeps: {
    exclude: ['onnxruntime-web', '@jsquash/jpeg', '@jsquash/webp', '@jsquash/avif', '@jsquash/png'],
  },
  build: { target: 'es2022', sourcemap: false, license: { fileName: 'assets/licenses.txt' } },
})
