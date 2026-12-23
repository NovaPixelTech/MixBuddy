import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Relative base so the app works on GitHub Pages project sites too.
export default defineConfig({
  base: './',
  plugins: [react()],
})
