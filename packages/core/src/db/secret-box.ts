/**
 * 落库前的对称加密 —— 只为一件事：API key 不以明文躺在数据库里。
 *
 * 威胁模型说清楚，免得把它当成比实际更强的东西：
 *   挡得住   —— 数据库备份泄露、只读从库、误发的 dump、DBA 顺手 SELECT。
 *   挡不住   —— 拿到了 SKOOB_SECRET_KEY 的人（那就等于拿到了明文）。
 * 所以密钥必须走环境变量/密管，绝不能进仓库、进 skoob.json、进任何我们
 * 自己写的配置文件——那样就退化成「换了个地方存明文」。
 *
 * AES-256-GCM：带认证标签，密文被改过解密会直接失败，而不是解出一段垃圾
 * 然后拿去当 key 发请求（那会得到一个没法排查的 401）。
 *
 * 封装格式（单个 Buffer，因为要塞进一个 bytea 列）：
 *   [ 1 字节版本 | 12 字节 iv | 16 字节 tag | 密文 ]
 * 版本号留给将来换算法/换密钥派生：解密时按版本分支，老数据不用回填。
 */
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** 密钥来源。缺了就抛——绝不静默回落到明文存储。 */
function secretKey(): Buffer {
  const raw = process.env.SKOOB_SECRET_KEY?.trim();
  if (!raw) {
    throw new Error(
      "未配置 SKOOB_SECRET_KEY：用户 API key 需要加密落库，拒绝以明文存储。"
      + "生成一个：node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"",
    );
  }
  // 允许两种写法：32 字节的 base64（推荐），或任意口令（scrypt 派生太慢，
  // 这里用 sha256 定长化——口令模式只是为了本地起服务方便，生产用 base64）。
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 32 && Buffer.from(decoded).toString("base64").replace(/=+$/u, "") === raw.replace(/=+$/u, "")) {
    return decoded;
  }
  return createHash("sha256").update(raw, "utf-8").digest();
}

/** 配了密钥没有。路由用它决定是「功能不可用」还是「你还没配 key」。 */
export function hasSecretKey(): boolean {
  return Boolean(process.env.SKOOB_SECRET_KEY?.trim());
}

export function sealSecret(plaintext: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", secretKey(), iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function openSecret(sealed: Buffer | Uint8Array): string {
  const buf = Buffer.isBuffer(sealed) ? sealed : Buffer.from(sealed);
  if (buf.length < 1 + IV_BYTES + TAG_BYTES) throw new Error("密文长度不合法。");
  const version = buf[0];
  if (version !== VERSION) throw new Error(`未知的密文版本：${version}`);
  const iv = buf.subarray(1, 1 + IV_BYTES);
  const tag = buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", secretKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf-8");
}

/**
 * 展示用的尾巴。太短的 key 不补齐也不截断到能被猜的程度——
 * 短于 8 位的干脆不显示，免得「后四位」本身就泄露了一半。
 */
export function keyTail(plaintext: string): string {
  return plaintext.length >= 8 ? plaintext.slice(-4) : "";
}
