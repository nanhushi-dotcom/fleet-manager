import { useCallback, useEffect, useRef, useState } from 'react'

interface LoaderState<T> {
  data: T | null
  loading: boolean
  error: string | null
  reload: () => Promise<void>
}

/**
 * 列表数据加载器：登录后的会话由共享请求层自动携带，
 * 这里只负责 loading / error / 重新拉取三件事。
 *
 * ⚠️ **必须防「陈旧请求后到」**：`load` 的身份会随筛选条件变 ——
 *    维保页 / 油料页 / 费用统计页切「最近 12 个月 ↔ 全部年份」时 `since` 变，
 *    调用方的 `useCallback` 就产出一个新的 `load`，下面这个 effect 立刻重跑。
 *    没有防护时：「全部年份」（慢）先发出 → 用户马上切回「最近 12 个月」（快）
 *    → 慢的那个后返回并 `setData` ⇒ **列表与合计跟筛选条件对不上**，
 *    而且它的 `finally` 会把 loading 提前关掉，界面看起来像加载完了。
 *    保存后手动 `reload()` 与 effect 触发的 `reload()` 也会互相覆盖。
 *
 *    做法与前端身份同步那条竞态（铁律 18 的 `syncSeqRef`）同一套路：
 *    单调序号，只让**最后一次发起**的结果落地，其余的整段丢弃（连 error 也不写）。
 */
export function useLoader<T>(load: () => Promise<T>): LoaderState<T> {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  /** 单调序号：每发起一次请求自增；回调里比对，不是最新就叫停 */
  const seqRef = useRef(0)

  // 依赖交给调用方通过 useCallback 固化，避免每次渲染都重新拉取
  const reload = useCallback(async () => {
    const seq = (seqRef.current += 1)
    setLoading(true)
    setError(null)
    try {
      const result = await load()
      if (seq !== seqRef.current) return
      setData(result)
    } catch (err) {
      if (seq !== seqRef.current) return
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      // 只有最新的那次才有资格关 loading，否则会被旧请求提前关掉
      if (seq === seqRef.current) setLoading(false)
    }
  }, [load])

  useEffect(() => {
    void reload()
    // 依赖变化（换了 load ⇒ 等于换了筛选条件）或卸载时，把在途请求一并作废
    return () => {
      seqRef.current += 1
    }
  }, [reload])

  return { data, loading, error, reload }
}
