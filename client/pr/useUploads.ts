import { useState } from 'react'

interface Deps {
  authHeader: () => HeadersInit
  onAuthError: () => void
  onFail: (message: string) => void
}

/** 聊天里传图片和体检报告。失败直接给提示,成功把结果交给调用方。 */
export function useUploads({ authHeader, onAuthError, onFail }: Deps) {
  const [uploading, setUploading] = useState(false)

  async function post<T>(path: string, file: File, failed: string): Promise<T | null> {
    setUploading(true)
    try {
      const body = new FormData()
      body.append('file', file)
      const r = await fetch(path, { method: 'POST', headers: authHeader(), body })
      if (r.status === 401) { onAuthError(); return null }
      const json = (await r.json().catch(() => ({}))) as T & { error?: string }
      if (!r.ok) { onFail(json.error || failed); return null }
      return json
    } catch {
      onFail(`${failed}，网络出错了`)
      return null
    } finally {
      setUploading(false)
    }
  }

  return {
    uploading,
    /** 返回图片地址 */
    uploadImage: async (file: File) => (await post<{ url?: string }>('/api/pr/upload', file, '图片没传上去'))?.url ?? null,
    /** 返回报告 id;读不了的 PDF 会提示原因 */
    uploadCheckup: async (file: File) => (await post<{ id?: string }>('/api/pr/checkups', file, '体检报告没传上去'))?.id ?? null,
  }
}
