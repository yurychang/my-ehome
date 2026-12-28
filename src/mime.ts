/** 由內容判斷類型，無法辨識時才參考副檔名。副檔名與內容不符時以內容為準。 */
export function detectMime(data: Uint8Array, name = ''): string {
  const sig = Buffer.from(data.subarray(0, 12)).toString('hex')
  if (sig.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (sig.startsWith('ffd8ff')) return 'image/jpeg'
  if (sig.startsWith('47494638')) return 'image/gif'
  if (sig.startsWith('52494646') && sig.endsWith('57454250')) return 'image/webp'
  if (sig.startsWith('52494646') && sig.endsWith('57415645')) return 'audio/wav'
  if (sig.startsWith('25504446')) return 'application/pdf'
  if (sig.startsWith('494433') || sig.startsWith('fffb') || sig.startsWith('fff3')) return 'audio/mpeg'
  if (sig.startsWith('4f676753')) return 'audio/ogg'
  if (sig.startsWith('1a45dfa3')) {
    return /\.(webm|mp4|mkv|mov)$/i.test(name) && !/voice|audio|rec/i.test(name) ? 'video/webm' : 'audio/webm'
  }
  if (sig.slice(8, 16) === '66747970') {
    return /\.(m4a|aac)$/i.test(name) ? 'audio/mp4' : 'video/mp4'
  }
  const lower = name.toLowerCase()
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.ogg')) return 'audio/ogg'
  if (lower.endsWith('.m4a')) return 'audio/mp4'
  if (lower.endsWith('.mp4')) return 'video/mp4'
  if (lower.endsWith('.webm')) return 'video/webm'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  return 'application/octet-stream'
}
