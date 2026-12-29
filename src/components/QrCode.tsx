/**
 * 二维码（SVG）。
 *
 * 编码在本项目内完成（`lib/qrcode.ts`），签名里给什么就画什么：
 * 不请求任何在线生成服务 —— 内网部署时那会直接白屏，而且会把
 * 下载地址发给第三方。
 *
 * 视觉上坚持**白底深色模块**，不跟随暗色主题：二维码的对比度是扫描器
 * 的硬性前提，反色（深底浅码）在不少手机相机上识别不出来。容器留 4 个
 * 模块的静默区（见 QUIET），这是标准要求，少了会定位失败。
 */
import { useMemo } from 'react'
import { encodeQr, qrToPath } from '../lib/qrcode'

/** 静默区宽度（模块数）。ISO 要求至少 4 */
const QUIET = 4

export function QrCodeView({
  value,
  size = 112,
  label,
}: {
  value: string
  /** 渲染边长（CSS 像素） */
  size?: number
  /** 无障碍名称，默认用「下载地址二维码」 */
  label?: string
}) {
  const qr = useMemo(() => {
    try {
      return encodeQr(value, { ec: 'M' })
    } catch {
      // 内容超出版本 10 的容量时宁可不画：一个扫不出来的方块比空白更误导人
      return null
    }
  }, [value])

  const path = useMemo(() => (qr ? qrToPath(qr) : ''), [qr])

  if (!qr) return null

  const view = qr.size + QUIET * 2
  return (
    <svg
      className="qr-svg"
      viewBox={`${-QUIET} ${-QUIET} ${view} ${view}`}
      width={size}
      height={size}
      role="img"
      aria-label={label ?? '下载地址二维码'}
      shapeRendering="crispEdges"
    >
      <rect x={-QUIET} y={-QUIET} width={view} height={view} fill="#ffffff" />
      <path d={path} fill="#111827" />
    </svg>
  )
}
