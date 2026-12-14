/**
 * 兼容 HTTP 局域网（非安全上下文）的 UUIDv4 与安全净化工具。
 *
 * 非 localhost 的 HTTP 页面中 `window.isSecureContext === false`，浏览器不会暴露
 * `crypto.randomUUID`（直接调用会抛 TypeError 导致全站写操作崩溃）。
 */

export function safeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

/** 仅放行十六进制色值，阻止通过 CSS background 简写注入 url(...) 泄露 Referer。 */
export function safeHexColor(value: string | null | undefined, fallback = '#ff385c'): string {
  const s = (value ?? '').trim()
  return HEX_COLOR_RE.test(s) ? s : fallback
}

/** 仅放行站内图片路径或 http(s)://，拦截 javascript:/data: 等非法协议。 */
export function safeImgUrl(value: string | null | undefined): string {
  const s = (value ?? '').trim()
  if (!s || s.includes('..')) return ''
  if (s.startsWith('https://') || s.startsWith('http://') || s.startsWith('/uploads/') || s.startsWith('/covers/')) {
    return s
  }
  return ''
}

export function safeExternalUrl(value: string | null | undefined): string {
  const s = (value ?? '').trim()
  if (s.startsWith('https://') || s.startsWith('http://')) return s
  return ''
}
