/**
 * 行程分享图：把一天（或整个行程的摘要）画成 1080×1440（3:4，小红书/朋友圈比例）
 * 的 PNG。纯 canvas + 系统字体，零依赖。交付方式优先 Web Share（手机上直接进
 * 微信/小红书），否则触发下载。
 *
 * 视觉语言与全站统一：暖白画廊底（#F7F6F3）+ 纯白精装卡片 + 珊瑚玫瑰红（#E02849）。
 */

import type { Place, Trip } from '@/types/domain'

const W = 1080
const H = 1440
const ACCENT = '#e02849'
const ACCENT_DEEP = '#c41a3b'
const ACCENT_SOFT = '#fff0f3'
const INK = '#222222'
const GRAY = '#595959'
const MUTED = '#717171'
const BG = '#f7f6f3'
const BORDER = 'rgba(0, 0, 0, 0.08)'

const FONT = `-apple-system, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif`

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const lines: string[] = []
  let line = ''
  for (const char of text) {
    if (ctx.measureText(line + char).width > maxWidth && line) {
      lines.push(line)
      line = char
      if (lines.length === maxLines) return lines
    } else {
      line += char
    }
  }
  if (line && lines.length < maxLines) lines.push(line)
  return lines.length ? lines : ['']
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

export function drawTripCard(trip: Trip, places: Place[]): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')!

  // 1. 暖米白画廊画布
  ctx.fillStyle = BG
  ctx.fillRect(0, 0, W, H)

  // 2. 顶部珊瑚玫瑰红精致头卡
  const headerH = 308
  ctx.fillStyle = ACCENT
  ctx.fillRect(0, 0, W, headerH)
  ctx.fillStyle = ACCENT_DEEP
  ctx.fillRect(0, headerH - 10, W, 10)

  ctx.fillStyle = 'rgba(255, 255, 255, 0.88)'
  ctx.font = `600 26px ${FONT}`
  ctx.fillText('TOURPLANOPT · 旅程画册', 64, 72)

  // 测量与绘制必须同一把字号：先测单行，放不下再降一档分两行
  const title = trip.title || '未命名行程'
  ctx.fillStyle = '#ffffff'
  ctx.font = `800 66px ${FONT}`
  let titleLines: string[]
  if (ctx.measureText(title).width <= W - 128) {
    titleLines = [title]
  } else {
    ctx.font = `800 52px ${FONT}`
    titleLines = wrapText(ctx, title, W - 128, 2)
  }
  titleLines.forEach((line, i) => {
    ctx.fillText(line, 64, titleLines.length > 1 ? 148 + i * 62 : 162)
  })

  ctx.font = `500 28px ${FONT}`
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)'
  const meta = [trip.city, `${places.length} 个地点`].filter(Boolean).join(' · ')
  ctx.fillText(meta, 64, headerH - 42)

  // 3. 主体纯白画廊卡片区
  const cardX = 48
  const cardY = headerH + 40
  const cardW = W - 96
  const cardH = H - cardY - 160
  ctx.fillStyle = '#ffffff'
  roundRect(ctx, cardX, cardY, cardW, cardH, 28)
  ctx.fill()
  ctx.strokeStyle = BORDER
  ctx.lineWidth = 2
  ctx.stroke()

  // 4. 地点列表（最多 9 条；超出的折叠成摘要行）
  const MAX_ROWS = 9
  const shown = places.slice(0, places.length > MAX_ROWS ? MAX_ROWS - 1 : MAX_ROWS)
  let y = cardY + 74

  if (shown.length > 1) {
    // 站间微细纵向时间轴线
    ctx.strokeStyle = BORDER
    ctx.lineWidth = 3
    ctx.beginPath()
    ctx.moveTo(cardX + 64, y)
    ctx.lineTo(cardX + 64, y + (shown.length - 1) * 98)
    ctx.stroke()
  }

  shown.forEach((place, index) => {
    // 序号圆章
    ctx.fillStyle = ACCENT
    ctx.beginPath()
    ctx.arc(cardX + 64, y, 26, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = `700 26px ${FONT}`
    ctx.textAlign = 'center'
    ctx.fillText(String(index + 1), cardX + 64, y + 9)
    ctx.textAlign = 'left'

    // 名称 + 地址
    ctx.fillStyle = INK
    ctx.font = `600 34px ${FONT}`
    const nameStr = wrapText(ctx, place.name, cardW - 290, 1)[0]
    ctx.fillText(nameStr, cardX + 118, y + 2)
    if (place.address) {
      ctx.fillStyle = MUTED
      ctx.font = `400 23px ${FONT}`
      const addr = wrapText(ctx, place.address, cardW - 290, 1)[0]
      ctx.fillText(addr, cardX + 118, y + 39)
    }

    // 已排程的时间胶囊靠右
    if (place.start_min !== null && place.start_min !== undefined) {
      const hh = String(Math.floor((place.start_min % 1440) / 60)).padStart(2, '0')
      const mm = String(place.start_min % 60).padStart(2, '0')
      const timeLabel = `${hh}:${mm}`
      ctx.fillStyle = ACCENT_SOFT
      roundRect(ctx, cardX + cardW - 146, y - 22, 108, 44, 22)
      ctx.fill()
      ctx.fillStyle = ACCENT_DEEP
      ctx.font = `700 26px ${FONT}`
      ctx.textAlign = 'center'
      ctx.fillText(timeLabel, cardX + cardW - 92, y + 9)
      ctx.textAlign = 'left'
    }

    y += 98
  })

  if (places.length > shown.length) {
    ctx.fillStyle = GRAY
    ctx.font = `500 26px ${FONT}`
    ctx.fillText(`… 另有 ${places.length - shown.length} 个精选地点`, cardX + 118, y - 16)
  }

  // 5. 底部签名条
  ctx.fillStyle = '#ffffff'
  roundRect(ctx, cardX, H - 126, cardW, 74, 20)
  ctx.fill()
  ctx.strokeStyle = BORDER
  ctx.lineWidth = 2
  ctx.stroke()

  ctx.fillStyle = ACCENT
  ctx.beginPath()
  ctx.arc(cardX + 38, H - 89, 12, 0, Math.PI * 2)
  ctx.fill()

  ctx.fillStyle = INK
  ctx.font = `700 28px ${FONT}`
  ctx.fillText('TourPlanOpt', cardX + 66, H - 79)
  ctx.fillStyle = GRAY
  ctx.font = `400 24px ${FONT}`
  ctx.textAlign = 'right'
  ctx.fillText('一起把行程排好', cardX + cardW - 32, H - 80)
  ctx.textAlign = 'left'

  return canvas
}

export async function shareTripCard(trip: Trip, places: Place[]): Promise<'shared' | 'downloaded'> {
  const canvas = drawTripCard(trip, places)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('图片生成失败')
  const filename = `行程-${trip.title || trip.id}.png`

  const file = new File([blob], filename, { type: 'image/png' })
  const canShare = 'canShare' in navigator && navigator.canShare?.({ files: [file] })
  if (canShare) {
    await navigator.share({ files: [file], title: trip.title })
    return 'shared'
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  // 点击后同步 revoke 会把某些浏览器还没开始的下载一并拽掉：错开一拍再释放。
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return 'downloaded'
}
