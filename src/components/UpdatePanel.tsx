/**
 * 「软件更新」入口：账号设置页底部的一张卡片（+ 点开后的弹窗）。
 *
 * 为什么放账号设置页而不是系统管理页：更新是**全员需求**，普通用户比管理员
 * 更需要它 —— 系统管理页只有管理员进得去，入口放那儿等于绝大多数人没有手动
 * 入口，只能被动等启动弹窗。
 *
 * **两个平台，两种形态**（同一个组件内分流，因为它们是同一件诉求的两面）：
 *
 *   安卓壳（canSelfUpdate）——
 *     1. **当前版本号** 从本机原生读，不依赖网络，永远显示得出来
 *     2. **主动检查的结果** 已是最新 / 发现新版 / 失败原因
 *     3. **历史更新日志** 来自 NAS 的 history.json
 *
 *   浏览器（网页版）——
 *     网页版刷新即最新，没有「自更新」这回事，所以不给「检查更新」按钮
 *     （点了只会得到「当前环境不支持应用内更新」，让人以为坏了）。
 *     这里改成**只读的版本展示 + 下载安卓版**：显示服务器上最新的安卓版本号、
 *     体积，并提供「下载安卓版」与「更新日志」。这既是全员看版本的窗口，
 *     也是同事没装 App 时的下载入口 —— 以前只有一条挂在群里的裸链接。
 */
import { useCallback, useEffect, useState } from 'react'
import { fmtDate } from '../lib/format'
import {
  canSelfUpdate,
  checkForUpdate,
  fetchHistory,
  fetchManifest,
  formatBytes,
  getLocalVersion,
  toAbsoluteUrl,
  type LocalVersion,
  type UpdateHistory,
  type UpdateInfo,
  type UpdateManifest,
} from '../lib/updater'
import { Modal } from './ui'
import { QrCodeView } from './QrCode'
import { UpdateFlowStatus, VersionDelta, plainNotes } from './updateParts'
import { useUpdateFlow } from './useUpdateFlow'

type CheckState =
  | { kind: 'checking' }
  | { kind: 'latest' }
  | { kind: 'update'; info: UpdateInfo }
  | { kind: 'error'; message: string }

/** 安卓壳与网页版共用的一段「更新日志」列表 */
function HistoryBlock({
  loading,
  history,
  currentVersionCode,
}: {
  loading: boolean
  history: UpdateHistory | null
  /** 安卓壳才有本机版本；网页版不传，也就不标「当前版本」徽标 */
  currentVersionCode?: number
}) {
  return (
    <div className="update-history">
      <div className="update-notes-title">更新日志</div>

      {loading ? <div className="cell-sub">正在载入更新日志…</div> : null}

      {!loading && !history ? (
        <div className="cell-sub">暂时取不到更新日志。这不影响检查与更新功能。</div>
      ) : null}

      {!loading && history && history.versions.length === 0 ? (
        <div className="cell-sub">服务器上还没有历史记录。</div>
      ) : null}

      {(history?.versions ?? []).map((entry) => {
        const isCurrent = currentVersionCode != null && entry.versionCode === currentVersionCode
        const items = plainNotes(entry.notes)
        return (
          <div className={`update-log${isCurrent ? ' current' : ''}`} key={entry.versionName}>
            <div className="update-log-head">
              <span className="update-log-ver">v{entry.versionName}</span>
              {isCurrent ? <span className="badge info">当前版本</span> : null}
              {entry.releasedAt ? <span className="cell-sub">{fmtDate(entry.releasedAt)}</span> : null}
            </div>
            {items.length > 0 ? (
              <ul className="update-log-notes">
                {items.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            ) : (
              <div className="cell-sub">这一版没有留下说明。</div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** 网页版：只读版本展示 + 下载安卓版 */
function WebUpdatePanel() {
  const [manifest, setManifest] = useState<UpdateManifest | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const [history, setHistory] = useState<UpdateHistory | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)

  useEffect(() => {
    let alive = true
    fetchManifest()
      .then((m) => {
        if (alive) setManifest(m)
      })
      .catch(() => {
        // 取不到就明说，不留「读取中…」卡在那儿让人以为在加载
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const openLog = useCallback(() => {
    setOpen(true)
    setHistory(null)
    setHistoryLoading(true)
    void fetchHistory()
      .then(setHistory)
      .catch(() => setHistory(null))
      .finally(() => setHistoryLoading(false))
  }, [])

  // 优先用清单里那个带版本号的文件（名字能看出装的是哪一版）；
  // 清单取不到时退到固定地址 latest.apk —— 它由发布脚本维护、链接永不变
  const downloadHref = toAbsoluteUrl(manifest ? manifest.url : '/apk/latest.apk')

  // ⚠️ 二维码**始终**编码固定地址，而不是清单里的带版本号文件：
  //    ① 它会被截图、被发到群里、被打印出来贴墙上，过几天再扫仍要能下到当时的版本；
  //    ② 清单取不到时（弱网、刚重启）二维码照样可用，不跟着一起坏掉。
  const qrUrl = toAbsoluteUrl('/apk/latest.apk')

  const detail = (() => {
    if (manifest) {
      const bits = [`v${manifest.versionName}`, `versionCode ${manifest.versionCode}`]
      if (manifest.size) bits.push(formatBytes(manifest.size))
      return bits.join(' · ')
    }
    return failed ? '暂时取不到版本信息' : '读取中…'
  })()

  return (
    <>
      <div className="card">
        <div className="card-head">
          <h3>软件更新</h3>
          <span className="cell-sub">网页版刷新即最新，安卓版可在此下载</span>
        </div>
        <div className="card-body">
          <div className="alert-list">
            <div className="alert-item">
              <div>
                <div className="t">安卓版最新版本</div>
                <div className="d">{detail}</div>
              </div>
              <div className="row-inline">
                <button className="btn ghost sm" type="button" onClick={openLog}>
                  更新日志
                </button>
                {/* 鼠标移到按钮上（或键盘 Tab 到）时向上弹出大二维码，
                    方便坐在电脑前的人直接拿手机扫 */}
                <span className="apk-dl">
                  <a className="btn sm" href={downloadHref} download>
                    下载安卓版
                  </a>
                  <span className="apk-dl-pop" aria-hidden="true">
                    <QrCodeView value={qrUrl} size={188} />
                    <span className="cell-sub">手机扫码下载最新版</span>
                  </span>
                </span>
              </div>
            </div>
          </div>

          <div className="apk-qr">
            {/* 128px 是能"另一台手机对着屏幕扫"的下限：33 模块 + 8 静默 ≈ 41 格，
                每格 3px 出头。再小人眼对不准，所以 hover 另有 188px 的大图 */}
            <QrCodeView value={qrUrl} size={128} />
            <div className="apk-qr-info">
              <div className="t">手机扫码下载</div>
              <div className="d">用手机相机，或微信「扫一扫」对准二维码</div>
              <code className="apk-qr-url">{qrUrl}</code>
            </div>
          </div>

          <div className="cell-sub" style={{ marginTop: 12 }}>
            网页版无需安装，浏览器刷新就是最新版。安卓手机扫码或点「下载安卓版」安装 App，
            装好后每次启动会自动检查更新；首次安装需在系统里允许一次「安装未知应用」。
          </div>
        </div>
      </div>

      {open ? (
        <Modal
          title="更新日志"
          onClose={() => setOpen(false)}
          footer={
            <button className="btn ghost" onClick={() => setOpen(false)}>
              关闭
            </button>
          }
        >
          <div className="update-box">
            {manifest ? (
              <div className="update-current">
                <span className="update-current-label">安卓版最新</span>
                <span className="update-current-value">v{manifest.versionName}</span>
              </div>
            ) : null}
            <HistoryBlock loading={historyLoading} history={history} />
          </div>
        </Modal>
      ) : null}
    </>
  )
}

/** 安卓壳：本机版本 + 主动检查 + 应用内更新 */
function NativeUpdatePanel() {
  const [open, setOpen] = useState(false)
  const [version, setVersion] = useState<LocalVersion | null>(null)
  const [check, setCheck] = useState<CheckState>({ kind: 'checking' })
  const [history, setHistory] = useState<UpdateHistory | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const { phase, percent, error, busy, start, requestPermission, reset } = useUpdateFlow()

  // 卡片上就要显示当前版本，进页面就读一次，不必等用户点按钮
  useEffect(() => {
    let alive = true
    getLocalVersion()
      .then((v) => {
        if (alive) setVersion(v)
      })
      .catch(() => {
        /* 读不到就显示「读取中…」，不影响下面的检查 */
      })
    return () => {
      alive = false
    }
  }, [])

  const run = useCallback(async () => {
    setCheck({ kind: 'checking' })
    try {
      const result = await checkForUpdate()
      if (result.kind === 'update') setCheck({ kind: 'update', info: result.info })
      else if (result.kind === 'latest') setCheck({ kind: 'latest' })
      else setCheck({ kind: 'error', message: '当前环境不支持应用内更新' })
    } catch (e) {
      setCheck({ kind: 'error', message: e instanceof Error ? e.message : '检查失败，请稍后重试' })
    }
  }, [])

  const openPanel = () => {
    setOpen(true)
    reset()
    setHistory(null)
    setHistoryLoading(true)
    void run()
    // 日志与检查并行拉。日志失败既不提示也不报错 —— 它是锦上添花，
    // 不该让「能不能更新」这个主功能看起来像坏了
    void fetchHistory()
      .then(setHistory)
      .catch(() => setHistory(null))
      .finally(() => setHistoryLoading(false))
  }

  const close = () => {
    if (busy) return
    setOpen(false)
    reset()
  }

  const currentName = version?.versionName ?? ''

  const footer = (() => {
    if (phase === 'need-permission') {
      return (
        <>
          <button className="btn ghost" onClick={close}>
            稍后
          </button>
          <button className="btn" onClick={() => void requestPermission()}>
            去授权
          </button>
        </>
      )
    }
    if (busy) return <span className="update-foot-note">下载中，请保持应用在前台…</span>
    if (phase === 'installing') {
      return (
        <button className="btn ghost" onClick={close}>
          知道了
        </button>
      )
    }
    if (phase === 'error') {
      return (
        <>
          <button className="btn ghost" onClick={close}>
            关闭
          </button>
          <button
            className="btn"
            onClick={() => (check.kind === 'update' ? void start(check.info) : void run())}
          >
            重试
          </button>
        </>
      )
    }
    return (
      <>
        <button className="btn ghost" onClick={close}>
          关闭
        </button>
        {check.kind === 'update' ? (
          <button className="btn" onClick={() => void start(check.info)}>
            立即更新
          </button>
        ) : null}
        {check.kind === 'latest' || check.kind === 'error' ? (
          <button className="btn" onClick={() => void run()}>
            重新检查
          </button>
        ) : null}
      </>
    )
  })()

  return (
    <>
      <div className="card">
        <div className="card-head">
          <h3>软件更新</h3>
          <span className="cell-sub">安卓版支持应用内自动更新</span>
        </div>
        <div className="card-body">
          <div className="alert-list">
            <div className="alert-item">
              <div>
                <div className="t">当前版本</div>
                <div className="d">
                  {currentName || '读取中…'}
                  {version ? ` · versionCode ${version.versionCode}` : ''}
                </div>
              </div>
              <button className="btn ghost sm" type="button" onClick={openPanel}>
                检查更新
              </button>
            </div>
          </div>
          <div className="cell-sub" style={{ marginTop: 12 }}>
            应用每次启动都会自动检查新版本。也可以点「检查更新」主动检查，并查看历史更新日志。
          </div>
        </div>
      </div>

      {open ? (
        <Modal title="检查更新" onClose={close} footer={footer}>
          <div className="update-box">
            <div className="update-current">
              <span className="update-current-label">当前版本</span>
              <span className="update-current-value">{currentName || '读取中…'}</span>
            </div>

            {check.kind === 'checking' ? (
              <div className="update-tip">
                <strong>正在检查更新…</strong>
              </div>
            ) : null}

            {check.kind === 'latest' ? (
              <div className="update-tip">
                <strong>已是最新版本</strong>
                <div>服务器上没有比本机更新的版本。</div>
              </div>
            ) : null}

            {check.kind === 'error' ? (
              <div className="update-tip danger">
                <strong>检查失败</strong>
                <div>{check.message}</div>
                <div className="cell-sub">
                  请确认手机能连上更新服务器（NAS）后再试。当前版本不受影响，可以正常使用。
                </div>
              </div>
            ) : null}

            {check.kind === 'update' ? (
              <VersionDelta
                from={currentName || check.info.currentVersionName}
                to={check.info.versionName}
                size={check.info.size}
                notes={check.info.notes ?? []}
                notesTitle="新版本更新内容"
              />
            ) : null}

            <UpdateFlowStatus phase={phase} percent={percent} error={error} />

            <HistoryBlock
              loading={historyLoading}
              history={history}
              currentVersionCode={version?.versionCode}
            />
          </div>
        </Modal>
      ) : null}
    </>
  )
}

export function UpdatePanel() {
  return canSelfUpdate ? <NativeUpdatePanel /> : <WebUpdatePanel />
}
