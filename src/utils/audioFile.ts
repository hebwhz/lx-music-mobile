import RNFS from 'react-native-fs'

export type AudioFileExt = 'mp3' | 'flac' | 'm4a' | 'ogg' | 'wav' | 'ape' | 'aiff' | 'wma' | 'dsf' | 'aac'

const HEADER_SIZE = 16

const matchBytes = (buf: Buffer, offset: number, chars: string): boolean => {
  if (buf.length < offset + chars.length) return false
  for (let i = 0; i < chars.length; i++) {
    if (buf[offset + i] !== chars.charCodeAt(i)) return false
  }
  return true
}

/**
 * 通过文件头（magic number）判断音频文件的真实格式
 * 部分音源返回的音频格式与请求的音质、扩展名不一致，需要通过文件内容来判断
 * @returns 识别到的格式，无法识别或无法读取时返回 null
 */
export const getAudioFileExt = async(filePath: string): Promise<AudioFileExt | null> => {
  let buf: Buffer
  try {
    const data = await RNFS.read(filePath, HEADER_SIZE, 0, 'base64')
    if (!data) return null
    buf = Buffer.from(data, 'base64')
  } catch (err) {
    // 读取失败（如 content:// 路径）时不做判断
    return null
  }
  if (buf.length < 4) return null

  if (matchBytes(buf, 0, 'fLaC')) return 'flac'
  if (matchBytes(buf, 0, 'OggS')) return 'ogg'
  if (matchBytes(buf, 0, 'RIFF') && matchBytes(buf, 8, 'WAVE')) return 'wav'
  if (matchBytes(buf, 0, 'MAC ')) return 'ape'
  if (matchBytes(buf, 0, 'FORM') && (matchBytes(buf, 8, 'AIFF') || matchBytes(buf, 8, 'AIFC'))) return 'aiff'
  if (matchBytes(buf, 0, 'DSD ')) return 'dsf'
  if (matchBytes(buf, 0, 'ID3')) return 'mp3'
  // MPEG 音频帧同步字
  if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return 'mp3'
  if (matchBytes(buf, 0, 'ADIF') || matchBytes(buf, 0, 'ADTS')) return 'aac'
  // MP4 容器（m4a/mp4）
  if (matchBytes(buf, 4, 'ftyp')) return 'm4a'
  // ASF 容器（wma）
  if (buf.length >= 4 && buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xB2 && buf[3] === 0x75) return 'wma'

  return null
}
