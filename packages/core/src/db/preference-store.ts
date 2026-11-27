/**
 * 每个人自己的偏好与自动创作任务。
 *
 * 取代 `.skoob/factory-config.json`、`.skoob/factory-tasks.json`、
 * `.skoob/tianyan-preset.json` —— 三个全局文件。理由见 025 的表头：
 * 全局一份意味着张三开了自动创作，李四登录后看到的是张三的任务。
 */
import { queryStrict, query } from "./pool.js";

/* ── 偏好（KV） ── */

/** 偏好域。加新域时在这里登记，别让调用方随手传字符串。 */
/**
 * 偏好的域。
 *
 * `workbench` 放工作台里那些**跟着人走、不跟着书走**的开关——目前是「全自动
 * 运行」（按书记一份，见 workbenchAutoRun）。放偏好而不是 book.json：
 * 同一本书两个人协作时，是否要停下确认是各自的习惯。
 */
export type PreferenceScope = "factory" | "tianyan" | "workbench" | "client_sync" | "creative_library" | "companion";

/** 工作台偏好的形状。按书 id 记「这本要不要全自动」。 */
export interface WorkbenchPreference extends Record<string, unknown> {
  readonly autoRun?: Readonly<Record<string, boolean>>;
}

/**
 * 读某个域的偏好。没配过返回 `{}` 而不是 null——调用方几乎总是要
 * `{...defaults, ...saved}`，返回 null 会让每个调用点各写一遍空值判断。
 */
export async function readPreference<T extends Record<string, unknown>>(
  userId: string,
  scope: PreferenceScope,
): Promise<T> {
  if (!userId) return {} as T;
  const rows = await query<{ value: T }>(
    "SELECT value FROM user_preference WHERE user_id = $1 AND scope = $2",
    [userId, scope],
  );
  return rows[0]?.value ?? ({} as T);
}

/**
 * 合并写入（浅合并）。
 *
 * 整体替换会让「只想改一个开关」的请求顺手清掉别的字段——这个错误在
 * book.json 的 creationLoop 上已经犯过一次（merge not replace）。
 */
export async function mergePreference<T extends Record<string, unknown>>(
  userId: string,
  scope: PreferenceScope,
  patch: Partial<T>,
): Promise<T> {
  if (!userId) throw new Error("偏好按用户存储，缺少 userId。");
  const rows = await queryStrict<{ value: T }>(
    `INSERT INTO user_preference (user_id, scope, value)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (user_id, scope) DO UPDATE
       SET value = user_preference.value || EXCLUDED.value, updated_at = now()
     RETURNING value`,
    [userId, scope, JSON.stringify(patch)],
  );
  return rows[0]!.value;
}

/**
 * 某个域下**所有人**的偏好。
 *
 * 给后台调度用：定时任务没有请求身份，它要回答的是「谁开了自动创作」，
 * 然后按人各跑各的。从前只有一份全局配置，这个问题根本不存在——也正因此
 * 一个人开了排程，所有人的机器都在替他跑。
 */
export async function listPreferences<T extends Record<string, unknown>>(
  scope: PreferenceScope,
): Promise<ReadonlyArray<{ readonly userId: string; readonly value: T }>> {
  const rows = await query<{ user_id: string; value: T }>(
    "SELECT user_id, value FROM user_preference WHERE scope = $1",
    [scope],
  );
  return rows.map((r) => ({ userId: r.user_id, value: r.value }));
}

/* ── 自动创作任务 ── */

export interface FactoryTask {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly genre: string;
  readonly inspiration: string;
  readonly templateIds: ReadonlyArray<string>;
  readonly stopAt: string;
  readonly autoConfirm: boolean;
  readonly status: string;
  readonly currentStep: string;
  readonly seedId: string | null;
  readonly bookId: string | null;
  readonly loopId: string | null;
  readonly error: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RawTask {
  id: string; user_id: string; name: string; genre: string; inspiration: string;
  template_ids: string[]; stop_at: string; auto_confirm: boolean; status: string;
  current_step: string; seed_id: string | null; book_id: string | null;
  loop_id: string | null; error: string; created_at: string; updated_at: string;
}

const TASK_COLUMNS = `
  slug AS id, user_id, name, genre, inspiration, template_ids, stop_at, auto_confirm,
  status, current_step, seed_id, book_id, loop_id, error,
  to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS created_at,
  to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at
`;

function toTask(r: RawTask): FactoryTask {
  return {
    id: r.id, userId: r.user_id, name: r.name, genre: r.genre,
    inspiration: r.inspiration, templateIds: r.template_ids ?? [],
    stopAt: r.stop_at, autoConfirm: r.auto_confirm, status: r.status,
    currentStep: r.current_step, seedId: r.seed_id, bookId: r.book_id,
    loopId: r.loop_id, error: r.error,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** 这个人的任务，新的在前。 */
export async function listFactoryTasks(userId: string): Promise<ReadonlyArray<FactoryTask>> {
  if (!userId) return [];
  const rows = await query<RawTask>(
    `SELECT ${TASK_COLUMNS} FROM factory_task WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId],
  );
  return rows.map(toTask);
}

/**
 * 按 id 读一条。**要带 userId** —— 任务 id 是可猜的时间戳，
 * 不校验主人就等于谁都能跑别人的任务。
 */
export async function readFactoryTask(userId: string, id: string): Promise<FactoryTask | null> {
  const rows = await query<RawTask>(
    `SELECT ${TASK_COLUMNS} FROM factory_task WHERE slug = $1 AND user_id = $2`,
    [id, userId],
  );
  return rows[0] ? toTask(rows[0]) : null;
}

export interface FactoryTaskInput {
  readonly id: string;
  readonly userId: string;
  readonly name?: string;
  readonly genre?: string;
  readonly inspiration?: string;
  readonly templateIds?: ReadonlyArray<string>;
  readonly stopAt?: string;
  readonly autoConfirm?: boolean;
}

export async function createFactoryTask(input: FactoryTaskInput): Promise<FactoryTask> {
  if (!input.userId) throw new Error("任务必须有主人（userId）。");
  const rows = await queryStrict<RawTask>(
    `INSERT INTO factory_task
       (slug, user_id, name, genre, inspiration, template_ids, stop_at, auto_confirm)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING ${TASK_COLUMNS}`,
    [
      input.id, input.userId, input.name ?? "", input.genre ?? "",
      input.inspiration ?? "", input.templateIds ?? [],
      input.stopAt ?? "full", input.autoConfirm ?? false,
    ],
  );
  return toTask(rows[0]!);
}

export interface FactoryTaskPatch {
  readonly status?: string;
  readonly currentStep?: string;
  readonly seedId?: string | null;
  readonly bookId?: string | null;
  readonly loopId?: string | null;
  readonly error?: string;
}

/**
 * 改一条任务的状态。**只改带来的字段**，没带的保持原样。
 *
 * 从前是「读整张列表 → 改一条 → 整张写回」：两个任务并发跑时，后写回的
 * 那次会把先写回的状态抹掉。按行更新就没有这个问题。
 */
export async function updateFactoryTask(
  userId: string,
  id: string,
  patch: FactoryTaskPatch,
): Promise<FactoryTask | null> {
  const rows = await queryStrict<RawTask>(
    `UPDATE factory_task SET
       status       = COALESCE($3, status),
       current_step = COALESCE($4, current_step),
       seed_id      = COALESCE($5, seed_id),
       book_id      = COALESCE($6, book_id),
       loop_id      = COALESCE($7, loop_id),
       error        = COALESCE($8, error),
       updated_at   = now()
     WHERE slug = $1 AND user_id = $2
     RETURNING ${TASK_COLUMNS}`,
    [
      id, userId, patch.status ?? null, patch.currentStep ?? null,
      patch.seedId ?? null, patch.bookId ?? null, patch.loopId ?? null,
      patch.error ?? null,
    ],
  );
  return rows[0] ? toTask(rows[0]) : null;
}

export interface FactoryTaskEdit {
  readonly name?: string;
  readonly genre?: string;
  readonly inspiration?: string;
  readonly templateIds?: ReadonlyArray<string>;
  readonly stopAt?: string;
  readonly seedId?: string | null;
}

/**
 * 改任务的**内容**（跑之前编辑）。与 {@link updateFactoryTask} 分开：
 * 那个改的是执行状态，由流程写；这个改的是用户填的东西，由表单写。
 * 混成一个函数，就会出现「保存表单顺手把 status 冲掉」这类事故。
 *
 * inspiration / seedId 允许清空，所以用 `!== undefined` 判断而不是 COALESCE。
 */
export async function editFactoryTask(
  userId: string,
  id: string,
  edit: FactoryTaskEdit,
): Promise<FactoryTask | null> {
  const rows = await queryStrict<RawTask>(
    `UPDATE factory_task SET
       name         = COALESCE($3, name),
       genre        = COALESCE($4, genre),
       inspiration  = COALESCE($5, inspiration),
       template_ids = COALESCE($6, template_ids),
       stop_at      = COALESCE($7, stop_at),
       seed_id      = CASE WHEN $8::boolean THEN $9 ELSE seed_id END,
       updated_at   = now()
     WHERE slug = $1 AND user_id = $2
     RETURNING ${TASK_COLUMNS}`,
    [
      id, userId,
      edit.name ?? null, edit.genre ?? null,
      edit.inspiration ?? null,
      edit.templateIds ? [...edit.templateIds] : null,
      edit.stopAt ?? null,
      edit.seedId !== undefined, edit.seedId ?? null,
    ],
  );
  return rows[0] ? toTask(rows[0]) : null;
}

export async function deleteFactoryTask(userId: string, id: string): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    "DELETE FROM factory_task WHERE slug = $1 AND user_id = $2 RETURNING slug AS id",
    [id, userId],
  );
  return rows.length > 0;
}
