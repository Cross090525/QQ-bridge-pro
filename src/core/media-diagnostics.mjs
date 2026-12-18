export const MEDIA_FAILURE_MESSAGES = Object.freeze({
  MEDIA_DOWNLOAD_LIMIT: '该视频超过下载体积上限',
  MEDIA_DURATION_LIMIT: '该视频时长超过支持范围',
  MEDIA_NO_VIDEO_TRACK: '该视频没有受支持的纯视频轨',
  MEDIA_FRAME_DECODE: '所选时间点未能解码出完整画面',
  MEDIA_HTTP_ERROR: '上游媒体请求返回 HTTP 错误',
  MEDIA_TIMEOUT: '媒体处理超时',
  MEDIA_CANCELLED: '媒体处理已取消',
  MEDIA_RUNTIME_MISSING: '媒体处理运行时不可用',
  MEDIA_OUTPUT_LIMIT: '媒体处理输出超过上限',
  MEDIA_PROCESSING_FAILED: '媒体处理失败，请检查网络、登录状态和解码运行时',
});

const MEDIA_PHASES = new Set(['link', 'metadata', 'video_download', 'subtitle_download', 'audio_download',
  'probe', 'audio_mux', 'audio_extract', 'transcribe', 'storyboard', 'service']);

export function mediaFailure(error) {
  const code = Object.hasOwn(MEDIA_FAILURE_MESSAGES, error?.code) ? error.code : 'MEDIA_PROCESSING_FAILED';
  return {
    protocol: 'qq-bridge.media-error/v1', code,
    ...(MEDIA_PHASES.has(error?.phase) ? { phase: error.phase } : {}),
    ...(Number.isSafeInteger(error?.elapsedMs) && error.elapsedMs >= 0 && error.elapsedMs <= 3600000 ? { elapsedMs: error.elapsedMs } : {}),
    ...(Number.isSafeInteger(error?.budgetMs) && error.budgetMs > 0 && error.budgetMs <= 180000 ? { budgetMs: error.budgetMs } : {}),
    ...(code === 'MEDIA_HTTP_ERROR' && Number.isSafeInteger(error?.status) && error.status >= 100 && error.status <= 599 ? { status: error.status } : {}),
    ...(code === 'MEDIA_DOWNLOAD_LIMIT' ? { limitMiB: Number.isSafeInteger(error.limitMiB) && error.limitMiB > 0 && error.limitMiB <= 128 ? error.limitMiB : 96 } : {}),
  };
}
