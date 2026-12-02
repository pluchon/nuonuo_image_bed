import { stat } from 'node:fs/promises'
import { publishExclusive } from '../common/publishFile'
import { bumpLibraryVersion } from '../common/readCache'
import { atomicWriteFile } from '../common/winFs'
import { getDatabase, isDatabaseOpen } from '../db/client'
import type { EnginePorts, StorageTxToken } from '../ports'
import { getDbBootState } from '../services/databaseService'
import { enqueue as enqueueFileOp, trashPath as defaultTrashPath } from '../services/fileOps/fileOpsService'
import { invalidateRootOnlineCache, itemsOfImages, listGallery } from '../services/galleryService'
import {
  getRatingProgress,
  isRatingBusy,
  prioritizeRating,
  resetRatingDegradation,
  scheduleRating,
  stopRating
} from '../services/rating/ratingService'
import {
  getMediaWorkerPoolStats,
  hashFileInPool,
  probeAndAnalyzeInPool,
  shutdownMediaWorkers
} from '../services/scan/mediaWorkerPool'
import { stopWatching, syncWatching } from '../services/scan/watchService'
import { getSettings, updateSettings } from '../services/settingsService'

export interface TsEngineDeps {
  trash?: (path: string) => Promise<void>
}

/**
 * 构造五大引擎端口的默认 TypeScript / Node / PGlite 运行时适配器。
 * 未来接入 Rust / NAPI-RS `.node` 原生实现时，只需在 `container.ts` 中局部替换对应端口即可。
 */
export function createDefaultEnginePorts(deps: TsEngineDeps = {}): EnginePorts {
  const trash = deps.trash ?? defaultTrashPath

  return {
    media: {
      async probeAndAnalyze(req) {
        const { hash, analysis } = await probeAndAnalyzeInPool(
          req.filePath,
          req.format,
          req.thumbPath,
          req.readOnceLimit
        )
        return {
          hash,
          width: analysis.width,
          height: analysis.height,
          exif: analysis.exif,
          takenAtMs: analysis.takenAt ? analysis.takenAt.getTime() : null,
          thumbnail: analysis.thumbnail,
          dominantColors: analysis.dominantColors
        }
      },
      hashFile: (filePath, readOnceLimit) => hashFileInPool(filePath, readOnceLimit),
      getStats: () => getMediaWorkerPoolStats(),
      shutdown: () => shutdownMediaWorkers()
    },

    storage: {
      getBootState: () => getDbBootState(),
      isOpen: () => isDatabaseOpen(),
      getSettings: () => getSettings(),
      updateSettings: (patch) => updateSettings(patch),
      runTransaction: <T>(fn: (tx: StorageTxToken) => Promise<T>) =>
        getDatabase().db.transaction(async (tx) => fn(tx as unknown as StorageTxToken)),
      async dumpDataArchive() {
        const dump = await getDatabase().pg.dumpDataDir('gzip')
        return new Uint8Array(await dump.arrayBuffer())
      }
    },

    search: {
      listGallery: (query) => listGallery(query),
      itemsOfImages: (imageIds, options) =>
        itemsOfImages(imageIds, options?.includeR18, options?.dirs, options?.includeOrganized),
      invalidateCache: () => {
        bumpLibraryVersion()
        invalidateRootOnlineCache()
      }
    },

    fileOps: {
      atomicWrite: (targetPath, bytes) => atomicWriteFile(targetPath, Buffer.from(bytes)),
      publishExclusive: (fromPath, toPath) => publishExclusive(fromPath, toPath),
      trashPath: (targetPath) => trash(targetPath),
      enqueue: (task) => enqueueFileOp(task),
      isDirOnline: (dirPath) => stat(dirPath).then((s) => s.isDirectory(), () => false),
      invalidateRootCache: (rootId) => invalidateRootOnlineCache(rootId),
      syncWatching: () => syncWatching(),
      stopWatching: () => stopWatching()
    },

    rating: {
      isBusy: () => isRatingBusy(),
      getProgress: () => getRatingProgress(),
      schedule: () => scheduleRating(),
      prioritize: (imageId) => prioritizeRating(imageId),
      resetDegradation: () => resetRatingDegradation(),
      stop: () => stopRating()
    }
  }
}
