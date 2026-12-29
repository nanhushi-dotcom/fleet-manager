/**
 * 「检查到新版 → 走安装权限 → 下载 → 拉起系统安装器」这套流程的共用实现。
 *
 * 为什么抽出来：启动闸门（UpdateGate）和「账号设置」里的检查更新面板
 * 走的是**同一条链路**。写成两份必然会漂移 —— 而这条链路里
 * 「下载中不许关弹窗」「从授权页回来要自动续跑」「安装器弹出后进程会被杀」
 * 这几个约束漏掉任何一个，用户就会卡在半路且看不出原因。所以状态机只此一份。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { canInstall, downloadAndInstall, openInstallSettings, type UpdateInfo } from '../lib/updater'

/**
 * `idle` 只有「检查更新」面板会用到：弹窗刚打开、用户还没点「立即更新」。
 * 启动闸门一上来就是让用户选，所以它把 idle 当作「待确认」来渲染。
 */
export type UpdatePhase = 'idle' | 'need-permission' | 'downloading' | 'installing' | 'error'

export interface UpdateFlow {
  phase: UpdatePhase
  /** 0–100；服务端没给 Content-Length 时为 -1（进度条走不确定态） */
  percent: number
  error: string
  /** 下载/安装中不允许关闭弹窗 —— 此时缓存里已有一个半成品 APK，中途放弃只会让人困惑 */
  busy: boolean
  start: (info: UpdateInfo) => Promise<void>
  requestPermission: () => Promise<void>
  reset: () => void
}

export function useUpdateFlow(): UpdateFlow {
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const [percent, setPercent] = useState(0)
  const [error, setError] = useState('')

  // 从授权页回来后要自动续跑，而续跑需要当初那个 info —— 存一份在 ref 里，
  // 调用方就不必为了这件事把 info 提升成 state
  const infoRef = useRef<UpdateInfo | null>(null)
  // 防止 visibilitychange 连发两次把同一个下载启动两遍
  const resuming = useRef(false)

  const busy = phase === 'downloading' || phase === 'installing'

  const start = useCallback(async (info: UpdateInfo) => {
    infoRef.current = info
    try {
      if (!(await canInstall())) {
        setPhase('need-permission')
        return
      }
      setError('')
      setPercent(0)
      setPhase('downloading')
      // 走到这里之后，正常路径的终点是系统安装器 ——
      // 覆盖安装会杀掉本进程，后面的代码不会再执行
      await downloadAndInstall(info, (p) => setPercent(p.percent))
      setPhase('installing')
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新失败，请稍后重试')
      setPhase('error')
    }
  }, [])

  const reset = useCallback(() => {
    infoRef.current = null
    setPhase('idle')
    setPercent(0)
    setError('')
  }, [])

  // 从系统授权页回到应用时，若已授权就自动接着下载，省掉「再点一次立即更新」
  useEffect(() => {
    if (phase !== 'need-permission') return
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || resuming.current) return
      resuming.current = true
      void (async () => {
        try {
          const allowed = await canInstall().catch(() => false)
          if (allowed && infoRef.current) await start(infoRef.current)
        } finally {
          resuming.current = false
        }
      })()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [phase, start])

  const requestPermission = useCallback(() => openInstallSettings(), [])

  return { phase, percent, error, busy, start, requestPermission, reset }
}
