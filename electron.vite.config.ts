import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

// 原生与 WASM 依赖保持外部化按 node_modules 原路径加载；纯 JS 主进程依赖内联打包并做 tree-shaking；preload 必须输出 CJS 才能在 sandbox 下运行
export default defineConfig({
  main: {
    resolve: {
      alias: { '@shared': resolve('src/shared') }
    },
    // 本地分级跑在单独的 utilityProcess 里，媒体解码跑在 worker_threads 里，分别打独立入口
    build: {
      externalizeDeps: {
        exclude: ['openai', 'drizzle-orm', 'exif-reader']
      },
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          ratingWorker: resolve('src/main/workers/ratingWorker.ts'),
          mediaWorker: resolve('src/main/workers/mediaWorker.ts')
        }
      }
    }
  },
  preload: {
    resolve: {
      alias: { '@shared': resolve('src/shared') }
    },
    build: {
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    // 本机 localhost 会被 Vite 解析成 ::1，而 Electron 按 127.0.0.1 去连，开发模式会白屏；固定监听 IPv4
    server: { host: '127.0.0.1' },
    plugins: [vue()]
  }
})
