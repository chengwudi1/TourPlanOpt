/**
 * 内置海报：六张写实风景，用户没传图时海报头与首页卡片用的就是这里的一张。
 *
 * 为什么不让自动档去挑高德的城市图/地点图：那两级挑出来的 `photo` 其实是**网友上传的评论图**
 * （`aos-comment.amap.com/.../comment/...`），热度第一条完全可能是一张室内随拍——用户原话
 * 「太丑了」。站内图仍能在封面面板里手动选，只是不再自动上海报。
 *
 * URL 一律走 `public/covers/` 而不是 `import`：这些串会被写进 `trips.cover_url` 落库，
 * 而 import 出来的是带构建 hash 的路径，下一次构建就把库里那条变成 404。public 原样拷贝，
 * 路径是稳定的。
 */
export interface BuiltinCover {
  key: 'mountain' | 'sea' | 'watertown' | 'field' | 'lake' | 'snow'
  url: string
  /** 面板与菜单里说人话用的名字，不是文件名。 */
  label: string
}

export const BUILTIN_COVERS: readonly BuiltinCover[] = [
  { key: 'mountain', url: '/covers/mountain.jpg', label: '山' },
  { key: 'sea', url: '/covers/sea.jpg', label: '海' },
  { key: 'watertown', url: '/covers/watertown.jpg', label: '水乡' },
  { key: 'field', url: '/covers/field.jpg', label: '田野' },
  { key: 'lake', url: '/covers/lake.jpg', label: '湖' },
  { key: 'snow', url: '/covers/snow.jpg', label: '雪' },
]

const COVER_URL_BY_KEY: Record<BuiltinCover['key'], string> = {
  mountain: '/covers/mountain.jpg',
  sea: '/covers/sea.jpg',
  watertown: '/covers/watertown.jpg',
  field: '/covers/field.jpg',
  lake: '/covers/lake.jpg',
  snow: '/covers/snow.jpg',
}

/**
 * 地域风貌语义池：避免出现“北京行程却配了一张江南小桥流水”的地理出戏感。
 * 按匹配优先级逐条检测，命中后仅在对应候选题材内用 tripId 稳定散列，
 * 既保证同城多趟旅行不重样，又保证跨页（首页/行程页）与多人协同完全同图。
 */
const REGION_POOLS: readonly { keywords: readonly string[]; pool: readonly BuiltinCover['key'][] }[] = [
  {
    keywords: [
      '三亚', '海口', '万宁', '陵水', '琼海', '厦门', '泉州', '漳州', '青岛', '烟台', '威海',
      '大连', '秦皇岛', '日照', '连云港', '舟山', '北海', '湛江', '珠海', '深圳', '惠州',
      '汕头', '香港', '澳门', '台湾', '台北', '花莲', '垦丁', '澎湖', '冲绳', '济州',
      '普吉', '芭堤雅', '苏梅', '巴厘', '马尔代夫', '海岛', '海滨', '海岸', '海边', '海湾',
    ],
    pool: ['sea'],
  },
  {
    keywords: [
      '苏州', '乌镇', '西塘', '周庄', '同里', '绍兴', '南浔', '朱家角', '宏村', '婺源',
      '凤凰', '镇远', '水乡', '古镇',
    ],
    pool: ['watertown'],
  },
  {
    keywords: [
      '杭州', '无锡', '常州', '嘉兴', '宁波', '湖州', '扬州', '南京', '镇江', '上海', '江南', '西湖',
    ],
    pool: ['watertown', 'lake'],
  },
  {
    keywords: [
      '哈尔滨', '齐齐哈尔', '牡丹江', '漠河', '伊春', '长春', '吉林', '长白山', '沈阳', '延吉',
      '阿勒泰', '喀纳斯', '禾木', '拉萨', '林芝', '日喀则', '香格里拉', '稻城', '亚丁', '川西',
      '梅里', '玉龙', '雪山', '滑雪', '北海道', '札幌', '小樽', '挪威', '冰岛', '瑞士',
    ],
    pool: ['snow', 'lake', 'mountain'],
  },
  {
    keywords: [
      '呼伦贝尔', '海拉尔', '满洲里', '锡林郭勒', '呼和浩特', '赤峰', '乌兰察布', '鄂尔多斯',
      '伊犁', '那拉提', '喀什', '吐鲁番', '乌鲁木齐', '阿克苏', '青海', '西宁', '茶卡',
      '甘南', '若尔盖', '张掖', '敦煌', '新疆', '内蒙古', '草原', '坝上',
    ],
    pool: ['field', 'lake', 'snow'],
  },
  {
    keywords: [
      '北京', '西安', '洛阳', '成都', '重庆', '桂林', '阳朔', '张家界', '黄山', '泰安', '泰山',
      '昆明', '大理', '丽江', '贵阳', '长沙', '武汉', '福州', '太原', '大同', '兰州', '郑州',
      '天津', '广州', '合肥', '南昌', '济南', '石家庄', '南宁', '京郊', '长城', '故宫', '九寨沟',
    ],
    pool: ['mountain', 'lake', 'field'],
  },
]

function hashTripId(tripId: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < tripId.length; i += 1) {
    h ^= tripId.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

function resolveCoverPool(city: string, title: string): readonly BuiltinCover['key'][] {
  const probe = `${city} ${title}`.trim()
  if (!probe) return BUILTIN_COVERS.map((c) => c.key)
  for (const rule of REGION_POOLS) {
    if (rule.keywords.some((kw) => probe.includes(kw))) return rule.pool
  }
  // 未命中具体城市表时，排除过强江南特征的水乡图，保留通用自然风光
  return ['mountain', 'lake', 'field', 'sea', 'snow']
}

/**
 * 海报头与首页卡片在「没传图」时用的那一张：先按城市/标题锚定风光题材，再按 trip_id 稳定散列挑。
 *
 * 同一趟行程永远同一张（刷新不换、协同两端看到的一样），不同行程不重样。
 */
export function builtinCoverFor(tripId: string, city = '', title = ''): string {
  const pool = resolveCoverPool(city, title)
  const h = hashTripId(tripId)
  const key = pool[h % pool.length]
  return COVER_URL_BY_KEY[key]
}

/**
 * 首页门面卡与网格卡的封面：自定义 > 地域语义默认散列。后端 `cover_photo` 只回自定义那一张，
 * 内置这一半留在前端——散列规则必须和海报头是**同一份代码**，否则首页与行程页各显示一张，
 * 看着像两个不同的行程。
 */
export function summaryCover(summary: {
  id: string
  cover_photo: string
  city?: string
  title?: string
}): string {
  return summary.cover_photo || builtinCoverFor(summary.id, summary.city ?? '', summary.title ?? '')
}
