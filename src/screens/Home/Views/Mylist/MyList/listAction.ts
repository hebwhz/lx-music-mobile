import { addListMusics, getListMusics, removeListMusics, removeUserList, setFetchingListStatus, updateListMusics } from '@/core/list'
import { confirmDialog, handleReadFile, handleSaveFile, showImportTip, toast } from '@/utils/tools'
import syncSourceList from '@/core/syncSourceList'
import { log } from '@/utils/log'
import { filterFileName, filterMusicList, formatPlayTime2, toNewMusicInfo } from '@/utils'
import { handleImportListPart } from '@/screens/Home/Views/Setting/settings/Backup/actions'
import { readMetadata, scanAudioFiles, type MusicMetadataFull } from '@/utils/localMediaMetadata'
import { getAudioFileExt, type AudioFileExt } from '@/utils/audioFile'
import settingState from '@/store/setting/state'
import BackgroundTimer from 'react-native-background-timer'
import { type FileType } from '@/utils/fs'
import { getSaveDirectory } from '@/core/download/directory'

export const handleRemove = (listInfo: LX.List.UserListInfo) => {
  void confirmDialog({
    message: global.i18n.t('list_remove_tip', { name: listInfo.name }),
    confirmButtonText: global.i18n.t('list_remove_tip_button'),
  }).then(isRemove => {
    if (!isRemove) return
    void removeUserList([listInfo.id])
  })
}

const readListData = async(path: string) => {
  let configData: any
  try {
    configData = await handleReadFile(path)
  } catch (error: any) {
    log.error(error.stack)
    throw error
  }
  let listData: LX.ConfigFile.MyListInfoPart['data']
  switch (configData.type) {
    case 'playListPart':
      listData = configData.data
      listData.list = filterMusicList(listData.list.map(m => toNewMusicInfo(m)))
      break
    case 'playListPart_v2':
      listData = configData.data
      break
    default:
      showImportTip(configData.type as string)
      return null
  }
  return listData
}

export const handleImport = (path: string, position: number) => {
  toast(global.i18n.t('setting_backup_part_import_list_tip_unzip'))
  void readListData(path).then(async listData => {
    if (listData == null) return
    void handleImportListPart(listData, position)
  }).catch((err) => {
    log.error(err)
    toast(global.i18n.t('setting_backup_part_import_list_tip_error'))
  })
}

const exportList = async(listInfo: LX.List.MyListInfo, path: string) => {
  const data = JSON.parse(JSON.stringify({
    type: 'playListPart_v2',
    data: {
      ...listInfo,
      list: await getListMusics(listInfo.id),
    },
  }))
  try {
    await handleSaveFile(`${path}/lx_list_part_${filterFileName(listInfo.name)}.lxmc`, data)
  } catch (error: any) {
    log.error(error.stack)
  }
}
export const handleExport = (listInfo: LX.List.MyListInfo, path: string) => {
  toast(global.i18n.t('setting_backup_part_export_list_tip_zip'))
  exportList(listInfo, path).then(() => {
    toast(global.i18n.t('setting_backup_part_export_list_tip_success'))
  }).catch((err: any) => {
    log.error(err.message)
    toast(global.i18n.t('setting_backup_part_export_list_tip_failed') + ': ' + (err.message as string))
  })
}

export const handleSync = (listInfo: LX.List.UserListInfo) => {
  void confirmDialog({
    message: global.i18n.t('list_sync_confirm_tip', { name: listInfo.name }),
    confirmButtonText: global.i18n.t('list_remove_tip_button'),
  }).then(isSync => {
    if (!isSync) return
    void syncSourceList(listInfo).then(() => {
      toast(global.i18n.t('list_update_success', { name: listInfo.name }))
    }).catch(() => {
      toast(global.i18n.t('list_update_error', { name: listInfo.name }))
    })
  })
}

const buildLocalMusicInfoByFileName = (filePath: string, fileName: string, ext?: string): LX.Music.MusicInfoLocal => {
  const index = fileName.lastIndexOf('.')
  return {
    id: filePath,
    name: index > 0 ? fileName.substring(0, index) : fileName,
    singer: '',
    source: 'local',
    interval: null,
    meta: {
      albumName: '',
      filePath,
      songId: filePath,
      picUrl: '',
      ext: ext ?? (index > 0 ? fileName.substring(index + 1).toLowerCase() : ''),
    },
  }
}
export const buildLocalMusicInfoByFilePath = (file: FileType): LX.Music.MusicInfoLocal => {
  return buildLocalMusicInfoByFileName(file.path, file.name)
}
const buildLocalMusicInfoByPath = (filePath: string, ext: string): LX.Music.MusicInfoLocal => {
  return buildLocalMusicInfoByFileName(filePath, filePath.substring(filePath.lastIndexOf('/') + 1), ext)
}
export const buildLocalMusicInfo = (filePath: string, metadata: MusicMetadataFull): LX.Music.MusicInfoLocal => {
  return {
    id: filePath,
    name: metadata.name,
    singer: metadata.singer,
    source: 'local',
    interval: formatPlayTime2(metadata.interval),
    meta: {
      albumName: metadata.albumName,
      filePath,
      songId: filePath,
      picUrl: '',
      ext: metadata.ext,
    },
  }
}
interface ParsedMusicFile {
  path: string
  info: MusicMetadataFull | null
  /**
   * 元数据解析失败时通过文件头识别到的真实格式，用于兜底添加
   */
  ext: AudioFileExt | null
}

const parseLocalMusicFile = async(path: string): Promise<ParsedMusicFile> => {
  try {
    const info = await readMetadata(path)
    if (info) return { path, info, ext: null }
  } catch (err: any) {
    log.warn('Read metadata error:', path, err?.message ?? err)
  }
  // 元数据解析失败时，若文件头能识别为音频文件则按文件名兜底添加
  // 例如下载源返回的格式与扩展名不一致（mp3 扩展名实际为 m4a）时会解析失败
  const ext = await getAudioFileExt(path)
  if (ext) log.warn(`Parse metadata failed, use file name instead: ${path}`)
  return { path, info: null, ext }
}

const createLocalMusicInfos = async(filePaths: string[], errorPath: string[]): Promise<LX.Music.MusicInfoLocal[]> => {
  const list: LX.Music.MusicInfoLocal[] = []
  filePaths = [...filePaths]
  while (filePaths.length) {
    const tasks = [
      filePaths.shift(),
      filePaths.shift(),
      filePaths.shift(),
      filePaths.shift(),
      filePaths.shift(),
    ].filter(Boolean) as string[]

    await Promise.all(tasks.map(parseLocalMusicFile)).then((res) => {
      for (const { path, info, ext } of res) {
        if (info) {
          list.push(buildLocalMusicInfo(path, info))
          continue
        }
        if (ext) {
          list.push(buildLocalMusicInfoByPath(path, ext))
          continue
        }
        errorPath.push(path)
      }
    })
  }
  return list
}

const createThrottleAddMusics = (add: (listId: string, musicInfos: LX.Music.MusicInfoLocal[]) => Promise<void>, remove: (listId: string, errorPath: string[]) => Promise<void>, listId: string) => {
  let timer: number | null = null
  let _musicInfos: LX.Music.MusicInfoLocal[] = []
  let _errorPath: string[] = []
  return (musicInfos: LX.Music.MusicInfoLocal[], errorPath?: string[]) => {
    if (musicInfos.length) _musicInfos = [..._musicInfos, ...musicInfos]
    if (errorPath) _errorPath = [..._errorPath, ...errorPath]
    if (timer) return
    timer = BackgroundTimer.setTimeout(async() => {
      timer = null
      let musicInfos = _musicInfos
      _musicInfos = []
      let errorPath = _errorPath
      _errorPath = []
      if (musicInfos.length) await add(listId, musicInfos)
      if (errorPath.length) await remove(listId, errorPath)
    }, 1000)
  }
}

const handleUpdateMusics = async(filePaths: string[],
  throttleUpdateMusics: (musicInfos: LX.Music.MusicInfoLocal[], errorPath?: string[]) => void, index: number = -1, total: number = 0, errorPath: string[] = []) => {
  // console.log(index + 1, index + 201)
  if (!total) total = filePaths.length
  const paths = filePaths.slice(index + 1, index + 11)
  const musicInfos = await createLocalMusicInfos(paths, errorPath)
  if (musicInfos.length) throttleUpdateMusics(musicInfos)
  index += 10
  if (filePaths.length - 1 > index) await handleUpdateMusics(filePaths, throttleUpdateMusics, index, total, errorPath)
  else {
    if (errorPath.length) {
      log.warn('Parse metadata failed:\n' + errorPath.map(p => p.split('/').at(-1)).join('\n'))
      toast(global.i18n.t('list_select_local_file_result_failed_tip', { total, success: total - errorPath.length, failed: errorPath.length }), 'long')
    } else {
      toast(global.i18n.t('list_select_local_file_result_tip', { total }), 'long')
    }
    throttleUpdateMusics([], errorPath)
  }
}
export const handleImportMediaFile = async(listInfo: LX.List.MyListInfo, path: string) => {
  setFetchingListStatus(listInfo.id, true)
  const files = await scanAudioFiles(path)
  if (files.length) {
    const throttleUpdateMusics = createThrottleAddMusics(async(listId, musicInfos) => {
      return updateListMusics(musicInfos.map(info => ({ id: listId, musicInfo: info })))
    }, async(listId, errorPath) => {
      return removeListMusics(listId, errorPath)
    }, listInfo.id)
    await addListMusics(listInfo.id, files.map(buildLocalMusicInfoByFilePath), settingState.setting['list.addMusicLocationType'])
    toast(global.i18n.t('list_select_local_file_temp_add_tip', { total: files.length }), 'long')
    await handleUpdateMusics(files.map(f => f.path), throttleUpdateMusics)
  } else toast(global.i18n.t('list_select_local_file_empty_tip'), 'long')
  setFetchingListStatus(listInfo.id, false)
}

export const handleUpdateDownloadList = async(listInfo: LX.List.MyDownloadMusicListInfo) => {
  setFetchingListStatus(listInfo.id, true)
  try {
    const saveDir = await getSaveDirectory()
    const files = await scanAudioFiles(saveDir)
    if (!files.length) {
      toast(global.i18n.t('list_download_update_empty'), 'long')
      setFetchingListStatus(listInfo.id, false)
      return
    }

    const existingSongs = await getListMusics(listInfo.id)
    const existingPaths = new Set(existingSongs
      .map(s => ('filePath' in s.meta ? s.meta.filePath : null))
      .filter((path): path is string => !!path))
    const newFiles = files.filter(f => !existingPaths.has(f.path))

    if (!newFiles.length) {
      toast(global.i18n.t('list_download_update_no_new'), 'long')
      setFetchingListStatus(listInfo.id, false)
      return
    }

    const throttleUpdateMusics = createThrottleAddMusics(async(lId, musicInfos) => {
      return updateListMusics(musicInfos.map(info => ({ id: lId, musicInfo: info })))
    }, async(lId, errorPath) => {
      return removeListMusics(lId, errorPath)
    }, listInfo.id)

    await addListMusics(listInfo.id, newFiles.map(buildLocalMusicInfoByFilePath), settingState.setting['list.addMusicLocationType'])
    toast(global.i18n.t('list_select_local_file_temp_add_tip', { total: newFiles.length }), 'long')
    await handleUpdateMusics(newFiles.map(f => f.path), throttleUpdateMusics)
  } catch (err: any) {
    log.error('[handleUpdateDownloadList] Error:', err)
    toast(global.i18n.t('list_download_update_error'), 'long')
  }
  setFetchingListStatus(listInfo.id, false)
}
