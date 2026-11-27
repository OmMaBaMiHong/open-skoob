import { nameHash, shortName } from '../../lib/sim-theater';
import { AGENT_PERSONAS } from '../../types/agents';

const gallery = 'https://codex-pets.net/#/pets/';
const chibi = 'https://github.com/fywdy/chatgpt-chibi-pets/tree/d5bbb27c79e5c08e8b8ab44d4023cd35a67418e2/';
export const companions = {
  whale: { label: '蓝色大肥鱼', credit: 'fywdy', source: chibi + 'deepseek-whale-maid-chibi-v4', names: /deepseek|大肥鱼|鲸鱼娘/i },
  liang: { label: '肌肉梁文锋', credit: 'RaphaelXie', source: gallery + 'muscle-liang-realistic', names: /梁[武文][锋峰]|梁[圣胜]|liang wenfeng/i },
  claude: { label: 'Claude 娘', credit: 'fywdy', source: chibi + 'claude-orange-scholar-chibi-v3', names: /claude|克劳德/i },
  dario: { label: '达里奥', credit: 'alireza7612', source: gallery + 'yelling-dario', names: /dario|达里奥/i },
  jensen: { label: '黄仁勋', credit: 'ollieLiu', source: gallery + 'nvda-jensen-pet', names: /jensen|黄仁勋/i },
  musk: { label: '马斯克', credit: 'codex', source: gallery + 'muskie', names: /musk|马斯克/i },
  sam: { label: '奥特曼', credit: 'afeefuddin', source: gallery + 'sam', names: /altman|奥特曼|阿尔特曼/i },
} as const;

export type Companion = keyof typeof companions;
export const companionKeys = Object.keys(companions) as Companion[];
export const companionActions = [
  { id: 'waving', label: '挥手' }, { id: 'jumping', label: '跳跃' }, { id: 'running-right', label: '小跑' },
] as const;
export type CompanionAction = typeof companionActions[number]['id'];

const roles = new Map<string, Companion>([
  ['官方助手', 'whale'],
  [AGENT_PERSONAS.planner.name, 'liang'], [AGENT_PERSONAS.arranger.name, 'jensen'],
  [AGENT_PERSONAS.writer.name, 'claude'], [AGENT_PERSONAS.reviewer.name, 'dario'],
  [AGENT_PERSONAS.reviser.name, 'musk'], [AGENT_PERSONAS.settler.name, 'sam'],
]);

export function builtInCompanionFor(name: string): Companion | undefined {
  return roles.get(shortName(name));
}

function companionFor(name: string): Companion {
  const role = shortName(name);
  return builtInCompanionFor(name) ?? companionKeys.find(key => companions[key].names.test(role))
    ?? companionKeys[nameHash(role) % companionKeys.length];
}

export function FishAvatar({ name = '官方助手', character = companionFor(name), variant = 'avatar', action = 'waving', still = false, assetBase, onError }: {
  name?: string;
  character?: Companion;
  variant?: 'avatar' | 'pet';
  action?: CompanionAction;
  still?: boolean;
  assetBase?: string;
  onError?: () => void;
}) {
  const base = assetBase ?? '/brand/companions/' + character + '/' + action;
  return <picture className={variant === 'avatar' ? 'sim-avatar-art' : undefined} data-companion={character}>
    <source media="(prefers-reduced-motion: reduce)" srcSet={base + '-still.webp'} />
    <img src={base + (still ? '-still' : '') + '.webp'} alt="" width={192} height={208} onError={onError} />
  </picture>;
}
