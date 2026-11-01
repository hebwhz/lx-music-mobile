import { addTask, updateTask, removeTask, addHistory, setInitialized, setTasks, setHistory } from '@/store/download/action'
import { saveDownloadTasks, saveDownloadHistory, getDownloadTasks, getDownloadHistory } from '@/utils/data'
import { downloadEvent } from '@/event/downloadEvent'
import { generateFileName } from './filename'
import { getSaveDirectory, ensureDirectory } from './directory'
import { enqueueDownload, saveLyricFile, saveCoverFile, stopDownload } from './engine'
import { getMusicUrl as getOnlineMusicUrl, getLyricInfo as fetchOnlineLyricInfo, getPicUrl as getOnlinePicUrl } from '@/core/music/online'
import { existsFile, moveFile, unlink } from '@/utils/fs'
import { getAudioFileExt } from '@/utils/audioFile'
import { toast } from '@/utils/tools'
import settingState from '@/store/setting/state'
import { downloadState } from '@/store/download'

let isInited = false

const init = async(): Promise<void> => {
  if (isInited) return

  try {
    const tasks = await getDownloadTasks()
    const history = await getDownloadHistory()

    const completedTasks: LX.Download.ListItem[] = []
    const failedTasks: LX.Download.DownloadHistoryItem[] = []

    for (const task of tasks) {
      if (task.status === 'completed') {
        completedTasks.push(task)
      } else {
        failedTasks.push({
          id: task.id,
          musicInfo: task.metadata.musicInfo,
          quality: task.metadata.quality,
          ext: task.metadata.ext,
          fileName: task.metadata.fileName,
          filePath: task.metadata.filePath,
          status: 'failed',
          downloadedSize: task.downloaded,
          fileSize: task.total,
          addedTime: Date.now(),
          completedTime: null,
          errorMessage: task.statusText || '下载中断',
        })
      }
    }

    setTasks([])
    setHistory([...history, ...completedTasks.map(t => ({
      id: t.id,
      musicInfo: t.metadata.musicInfo,
      quality: t.metadata.quality,
      ext: t.metadata.ext,
      fileName: t.metadata.fileName,
      filePath: t.metadata.filePath,
      status: 'completed' as const,
      downloadedSize: t.downloaded,
      fileSize: t.total,
      addedTime: Date.now(),
      completedTime: Date.now(),
      errorMessage: null,
    })), ...failedTasks])

    await saveDownloadTasks([])
    await saveDownloadHistory([...history, ...completedTasks.map(t => ({
      id: t.id,
      musicInfo: t.metadata.musicInfo,
      quality: t.metadata.quality,
      ext: t.metadata.ext,
      fileName: t.metadata.fileName,
      filePath: t.metadata.filePath,
      status: 'completed' as const,
      downloadedSize: t.downloaded,
      fileSize: t.total,
      addedTime: Date.now(),
      completedTime: Date.now(),
      errorMessage: null,
    })), ...failedTasks])

    setInitialized(true)
    // eslint-disable-next-line require-atomic-updates
    isInited = true
  } catch (err) {
    console.error('[download init] Init failed:', err)
  }
}

/**
 * 部分音源返回的音频格式与请求的音质不一致（例如请求 mp3、实际返回 m4a），
 * 下载完成后通过文件头修正扩展名，避免后续导入列表时解析元数据失败
 */
const fixDownloadedFileExt = async(task: LX.Download.ListItem): Promise<LX.Download.ListItem> => {
  const { filePath, fileName, ext } = task.metadata
  const realExt = await getAudioFileExt(filePath)
  if (!realExt || realExt == ext) return task

  const dotIndex = fileName.lastIndexOf('.')
  const baseName = dotIndex > -1 ? fileName.substring(0, dotIndex) : fileName
  const dirPath = filePath.substring(0, filePath.lastIndexOf('/') + 1)
  let newFileName = `${baseName}.${realExt}`
  let newFilePath = `${dirPath}${newFileName}`

  try {
    // 目标文件名已存在时追加序号，避免覆盖已有文件
    for (let i = 1; await existsFile(newFilePath); i++) {
      newFileName = `${baseName} (${i}).${realExt}`
      newFilePath = `${dirPath}${newFileName}`
    }
    await moveFile(filePath, newFilePath)
  } catch (err: any) {
    console.log('[download] Fix file ext failed:', err?.message ?? err)
    return task
  }

  const metadata: LX.Download.ListItem['metadata'] = {
    ...task.metadata,
    ext: realExt,
    fileName: newFileName,
    filePath: newFilePath,
  }
  updateTask(task.id, { metadata })
  return { ...task, metadata }
}

const isMusicInList = (musicInfo: LX.Music.MusicInfoOnline): boolean => {
  return downloadState.tasks.some(t => t.metadata.musicInfo.id === musicInfo.id) ||
    downloadState.history.some(h => h.musicInfo.id === musicInfo.id && h.status === 'completed')
}

const addTaskWithDownload = async(musicInfo: LX.Music.MusicInfoOnline, quality?: LX.Quality): Promise<boolean> => {
  if (isMusicInList(musicInfo)) {
    toast(global.i18n.t('download_exists_tip'))
    return false
  }

  let downloadQuality: LX.Quality = '128k'
  try {
    if (settingState?.setting['download.quality']) {
      downloadQuality = settingState.setting['download.quality'] as LX.Quality
    }
    if (quality) {
      downloadQuality = quality
    }
  } catch {
    // Use default 128k
  }

  try {
    const saveDir = await getSaveDirectory()

    const ext = downloadQuality === 'flac' || downloadQuality === 'flac24bit' ? 'flac' : 'mp3'
    const fileName = generateFileName(musicInfo, downloadQuality, ext)
    const filePath = `${saveDir}/${fileName}`

    const taskId = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    const task: LX.Download.ListItem = {
      id: taskId,
      isComplate: false,
      status: 'waiting',
      statusText: global.i18n.t('download_waiting_for_url'),
      downloaded: 0,
      total: 0,
      progress: 0,
      speed: '',
      metadata: {
        musicInfo,
        url: null,
        quality: downloadQuality,
        ext: ext as LX.Download.FileExt,
        fileName,
        filePath,
      },
    }

    addTask(task)

    await saveDownloadTasks([...downloadState.tasks])

    downloadEvent.downloadListUpdate()

    toast(global.i18n.t('download_add_tip'))

    void (async() => {
      try {
        await ensureDirectory(saveDir)

        const url = await getOnlineMusicUrl({
          musicInfo,
          quality: downloadQuality,
          isRefresh: false,
        })

        if (!url) {
          const failedTask = downloadState.tasks.find(t => t.id === taskId)
          if (failedTask) {
            const historyItem: LX.Download.DownloadHistoryItem = {
              id: failedTask.id,
              musicInfo: failedTask.metadata.musicInfo,
              quality: failedTask.metadata.quality,
              ext: failedTask.metadata.ext,
              fileName: failedTask.metadata.fileName,
              filePath: failedTask.metadata.filePath,
              status: 'failed',
              downloadedSize: 0,
              fileSize: 0,
              addedTime: Date.now(),
              completedTime: null,
              errorMessage: global.i18n.t('download_url_failed'),
            }
            addHistory(historyItem)
            removeTask(taskId)
            await saveDownloadTasks(downloadState.tasks.filter(t => t.id !== taskId))
            await saveDownloadHistory([...downloadState.history])
            downloadEvent.downloadListUpdate()
            downloadEvent.downloadHistoryUpdate()
          }
          toast(global.i18n.t('download_url_failed'))
          return
        }

        updateTask(taskId, {
          status: 'run',
          statusText: '',
          metadata: { ...task.metadata, url },
        })
        await saveDownloadTasks([...downloadState.tasks])
        downloadEvent.downloadListUpdate()

        const updatedTask = downloadState.tasks.find(t => t.id === taskId)
        if (!updatedTask) return

        enqueueDownload(
          updatedTask,
          (progress) => {
            updateTask(taskId, {
              progress: progress.progress,
              speed: progress.speed,
              downloaded: progress.downloaded,
              total: progress.total,
              statusText: `Downloading... ${(progress.progress * 100).toFixed(1)}%`,
            })
          },
          async(completedTaskId, fileSize) => {
            updateTask(completedTaskId, {
              isComplate: true,
              status: 'completed',
              statusText: 'Completed',
              total: fileSize,
            })

            let completedTask = downloadState.tasks.find(t => t.id === completedTaskId)
            if (!completedTask) return

            // 修正与实际音频格式不一致的扩展名，后续歌词、封面也使用修正后的路径
            completedTask = await fixDownloadedFileExt(completedTask)

            // Save lyric
            try {
              const lyricInfo = await fetchOnlineLyricInfo({
                musicInfo,
                isRefresh: false,
              })
              await saveLyricFile(lyricInfo, completedTask.metadata.filePath)
            } catch {
              // Ignore lyric errors
            }

            // Save cover
            try {
              const picUrl = await getOnlinePicUrl({
                musicInfo,
                isRefresh: false,
              })
              if (picUrl) {
                await saveCoverFile(picUrl, completedTask.metadata.filePath)
              }
            } catch {
              // Ignore cover errors
            }

            const historyItem: LX.Download.DownloadHistoryItem = {
              id: completedTask.id,
              musicInfo: completedTask.metadata.musicInfo,
              quality: completedTask.metadata.quality,
              ext: completedTask.metadata.ext,
              fileName: completedTask.metadata.fileName,
              filePath: completedTask.metadata.filePath,
              status: 'completed',
              downloadedSize: completedTask.downloaded,
              fileSize: completedTask.total,
              addedTime: Date.now(),
              completedTime: Date.now(),
              errorMessage: null,
            }

            addHistory(historyItem)
            removeTask(completedTaskId)

            await saveDownloadTasks(downloadState.tasks.filter(t => t.id !== completedTaskId))
            await saveDownloadHistory([...downloadState.history])

            downloadEvent.downloadListUpdate()
            downloadEvent.downloadHistoryUpdate()
          },
          async(completedTaskId, error) => {
            const failedTask = downloadState.tasks.find(t => t.id === completedTaskId)

            if (failedTask) {
              const historyItem: LX.Download.DownloadHistoryItem = {
                id: failedTask.id,
                musicInfo: failedTask.metadata.musicInfo,
                quality: failedTask.metadata.quality,
                ext: failedTask.metadata.ext,
                fileName: failedTask.metadata.fileName,
                filePath: failedTask.metadata.filePath,
                status: 'failed',
                downloadedSize: failedTask.downloaded,
                fileSize: failedTask.total,
                addedTime: Date.now(),
                completedTime: null,
                errorMessage: error,
              }

              addHistory(historyItem)
              removeTask(completedTaskId)

              await saveDownloadTasks(downloadState.tasks.filter(t => t.id !== completedTaskId))
              await saveDownloadHistory([...downloadState.history])

              downloadEvent.downloadListUpdate()
              downloadEvent.downloadHistoryUpdate()
            } else {
              updateTask(completedTaskId, {
                status: 'error',
                statusText: error,
              })
              await saveDownloadTasks([...downloadState.tasks])
              downloadEvent.downloadListUpdate()
            }
            toast(global.i18n.t('download_failed') + ': ' + error)
          },
        )
      } catch (err: any) {
        const failedTask = downloadState.tasks.find(t => t.id === taskId)
        if (failedTask) {
          const historyItem: LX.Download.DownloadHistoryItem = {
            id: failedTask.id,
            musicInfo: failedTask.metadata.musicInfo,
            quality: failedTask.metadata.quality,
            ext: failedTask.metadata.ext,
            fileName: failedTask.metadata.fileName,
            filePath: failedTask.metadata.filePath,
            status: 'failed',
            downloadedSize: failedTask.downloaded,
            fileSize: failedTask.total,
            addedTime: Date.now(),
            completedTime: null,
            errorMessage: err.message || global.i18n.t('download_failed'),
          }
          addHistory(historyItem)
          removeTask(taskId)
          await saveDownloadTasks(downloadState.tasks.filter(t => t.id !== taskId))
          await saveDownloadHistory([...downloadState.history])
          downloadEvent.downloadListUpdate()
          downloadEvent.downloadHistoryUpdate()
        }
        toast(global.i18n.t('download_failed') + ': ' + (err.message || 'unknown'))
      }
    })()

    return true
  } catch (err: any) {
    console.error('[addTaskWithDownload] ERROR:', err)
    toast(global.i18n.t('download_failed') + ': ' + (err.message || 'unknown'))
    return false
  }
}

const deleteTask = async(taskId: string): Promise<void> => {
  const task = downloadState.tasks.find(t => t.id === taskId)
  if (task) {
    if (task.status === 'run') {
      stopDownload(taskId)
    }
    removeTask(taskId)
    await saveDownloadTasks([...downloadState.tasks])
    downloadEvent.downloadListUpdate()
    return
  }

  const historyItem = downloadState.history.find(h => h.id === taskId)
  if (historyItem?.filePath) {
    try {
      await unlink(historyItem.filePath)
    } catch {
      // File may not exist
    }
  }
  if (historyItem) {
    const newHistory = downloadState.history.filter(h => h.id !== taskId)
    setHistory(newHistory)
    await saveDownloadHistory(newHistory)
    downloadEvent.downloadHistoryUpdate()
  }
}

/**
 * 删除下载历史记录（支持单条、多条）
 * @param ids 要删除的记录 id 列表
 * @param removeFile 是否同时删除已下载的文件
 */
const deleteHistoryItems = async(ids: string[], removeFile: boolean = true): Promise<void> => {
  const idList = [...new Set(ids)]
  if (!idList.length) return

  const targetHistory = downloadState.history.filter(h => idList.includes(h.id))
  if (!targetHistory.length) return

  if (removeFile) {
    for (const item of targetHistory) {
      if (!item.filePath) continue
      try {
        await unlink(item.filePath)
      } catch {
        // File may not exist
      }
    }
  }

  const newHistory = downloadState.history.filter(h => !idList.includes(h.id))
  setHistory(newHistory)
  await saveDownloadHistory(newHistory)
  downloadEvent.downloadHistoryUpdate()
}

const retryTask = async(taskId: string): Promise<boolean> => {
  const historyItem = downloadState.history.find(h => h.id === taskId)
  if (!historyItem) return false

  const newHistory = downloadState.history.filter(h => h.id !== taskId)
  setHistory(newHistory)
  await saveDownloadHistory(newHistory)

  return addTaskWithDownload(historyItem.musicInfo, historyItem.quality)
}

const clearAllHistory = async(): Promise<void> => {
  setHistory([])
  await saveDownloadHistory([])
  downloadEvent.downloadHistoryUpdate()
}

const getTasks = (): LX.Download.ListItem[] => {
  return [...downloadState.tasks]
}

const getHistory = (): LX.Download.DownloadHistoryItem[] => {
  return [...downloadState.history]
}

const getDownloadingCount = (): number => {
  return downloadState.tasks.filter(t => t.status === 'run').length
}

export const downloadManager = {
  init,
  addTask: addTaskWithDownload,
  isMusicInList,
  deleteTask,
  deleteHistoryItems,
  retryTask,
  clearHistory: clearAllHistory,
  getTasks,
  getHistory,
  getDownloadingCount,
}
