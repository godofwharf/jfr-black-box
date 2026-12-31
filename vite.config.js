import {defineConfig} from 'vite';

export default defineConfig({
  root: 'web',
  worker: {format:'es'},
  build: {outDir: '../dist', emptyOutDir: true},
});
