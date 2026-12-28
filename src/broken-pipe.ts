/**
 * 啟動程式的終端機或測試工具先結束後，寫入主控台會得到 EPIPE。
 * 訊息本來就無人接收，忽略即可，否則 Electron 會跳出當機視窗。其他錯誤照常拋出。
 */
export function ignoreBrokenPipe(streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr]): void {
  for (const stream of streams)
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') throw err
    })
}
