/** Curated homepage material. Provenance: .workbench/specs/cloud-website.md §11–12. */
export const SITE_MEDIA = {
  drama: '/site/works/xianzi-excerpt.mp4',
  dramaPoster: '/site/works/xianzi-30.jpg',
  dramaDetail: '/site/works/xianzi-43.jpg',
  romance: '/site/works/brainstorm-romance.webp',
  palace: '/site/works/brainstorm-palace.webp',
  sintelPoster: '/site/works/sintel.jpg',
  sintelVideo: 'https://video.blender.org/object-storage/web_videos/0eb052d0-fd51-43e6-aa33-ecdbf77a5d40-360.mp4',
} as const;

export const NOVEL = {
  title: '圣约黑巫师', chapter: '编号还挂在颈上',
  excerpt: ['死人不用打卡，但实验体得按批次清点。', '他躺在碎石与冷灰堆里，先数自己的呼吸。', '一，二，三。'],
} as const;

export const SITE_CASES = [
  { id: 'novel', label: '小说', category: '小说 Agent · 正文节选', title: '圣约黑巫师', description: '从一个念头，写到让人舍不得合上的一页。', color: '#ffad6b' },
  { id: 'screenplay', label: '剧本', category: '剧本 Agent · 改编策划', title: '恐怖邮差 · 漫剧版', description: '让角色、冲突和对白，找到自己的场次。', color: '#dcd0f4' },
  { id: 'drama', label: '短剧', category: '短剧制作 · 精选片段', title: '仙子，求你别再从书里出来了', description: '把故事里的那个瞬间，变成眼前的一幕。', color: '#b9d7f5' },
  { id: 'comic', label: '漫剧', category: '漫剧创作 · 故事提案', title: '宦宠', description: '从角色与故事出发，让想象有画面。', color: '#ddf68b' },
  { id: 'video', label: '视频', category: '影像制作 · 动画模板', title: 'Sintel', description: '看镜头如何讲故事，从作品走进制作。', color: '#c6cbb9' },
] as const;
export type SiteCaseId = typeof SITE_CASES[number]['id'];

export const SITE_TEMPLATES = [
  { title: '诡秘之主', subtitle: '奇幻 · 克苏鲁', color: '#292e27', ink: '#e4f38c', assetId: '5084' },
  { title: '大奉打更人', subtitle: '古代穿越 · 悬疑', color: '#e8ddf6', ink: '#332b41', assetId: '5369' },
  { title: '星门', subtitle: '都市异能 · 探案', color: '#ffae72', ink: '#272b24', assetId: '23789' },
] as const;

export const SITE_FAQS = [
  ['从哪里开始创作？', '先选一个感兴趣的模板或脑洞，再进入创作工作台。小说 Agent 会与你梳理设定、推进大纲和章节；已有小说也可以继续进入剧本与影像制作。'],
  ['模板和脑洞怎么用？', '天王模板整理作品的结构与创作方法，天魔脑洞提供故事种子。进入资源详情后，可以按自己的题材和风格选择，再带入创作。'],
  ['原来的作品在哪里？', '使用原账号登录，在“我的云端资产”里查看已有作品。原有作品、章节与资产仍从对应的作品入口进入。'],
] as const;
