# 本地共享中间件

本机所有项目共用 `local-infra`：一个 PostgreSQL、一个 Redis、一个 MinIO。业务代码仍复用线上版本；本地和线上只分部署配置。线上原单机部署文件保持独立，不读取本机 `.env`。

## 管理入口

实际运行目录为 `/Users/wade/work-space/local-infra`。此处版本管理 Compose 和 PG 镜像定义；私有环境变量、Redis ACL、备份及数据登记只在运行目录保存，不提交 Git。

```sh
docker compose --project-directory /Users/wade/work-space/local-infra ps
docker compose --project-directory /Users/wade/work-space/local-infra up -d
```

项目使用各自 `compose.shared.yml`。宿主程序连接 `127.0.0.1`；容器加入外部网络 `local-infra`，使用以下容器名。项目 Compose 中不定义或启动 PG / Redis / MinIO。没有应用容器的项目，该文件服务列表为空，宿主程序直接使用已有数据库连接。

| 服务 | 容器 / 宿主端口 | 隔离方式 |
|---|---|---|
| PostgreSQL 18 | `local-postgres` / `5432` | 每项目独立数据库、账号；原测试库保留 |
| Redis 8 | `local-redis` / `6379` | 每项目独立 ACL 账号、逻辑库；`noeviction` + AOF |
| MinIO | `local-minio` / `9000`，管理台 `9001` | 每项目独立桶及访问策略 |

所有端口仅绑定回环地址。卷 `local-infra-postgres`、`local-infra-redis`、`local-infra-minio` 和网络均为 external，由独立基础设施管理。业务项目的停止和删除不带走共享数据。禁止全局 prune、`down -v` 或重建空库代替原数据。

MinIO 同一容器另保留 `127.0.0.1:19000` 映射，兼容榜天下数据库中现有封面和头像 URL；新连接统一用 9000。该映射不会启动第二个实例。

## 项目登记

| 项目 | 主数据库 | Redis DB | 对象桶 |
|---|---|---:|---|
| Skoob | `skoob` | 当前业务不额外创建 Redis | `skoob-sources`，原四个验证桶保留 |
| Skoob 原本地账号 | `skoob_accounts` | 5 | — |
| CiXi | `cixi`、`cixi_ledger` | 0 | — |
| 榜天下 | `bangtianxia_v2` | 1 | `bangtianxia` |
| WeKnora | `WeKnora`、`paradedb` | 2 | `weknora` |
| mall | 原 MySQL / MongoDB 未转换 | 3 | — |
| Sub2API | `sub2api`、`sub2apipay` | 4 | — |
| OpenSkoob | `openskoob` | — | — |
| FeedFuse | `feedfuse`、`waveforge` | — | — |
| IM | `im_social` | — | — |
| 原宿主项目 | `postgres`、`mattermost`、`paperclip_dev` 等 | — | — |

Redis 逻辑库避免键名碰撞，**不提供账号间的安全隔离**；ACL 禁止应用 `FLUSHALL` / `FLUSHDB` 和管理命令。可信本地开发项目共用实例，线上隔离要求继续使用各自部署。新项目须先登记新库和访问账号，不能自行再起同类中间件。

Skoob 原本地账号与现有 Sub2API 主库不是同一批用户。按用户选择保留原账号、作品及 ID；原账号库迁入 `skoob_accounts`，不将同名用户合并或改绑作品。账号服务复用 Sub2API 实现及共享 PG/Redis，私有连接配置保存在运行目录；不恢复旧 8382 测试栈。

当前账号服务在 `127.0.0.1:8080`，沿用 `sub2api` 应用容器。原账号部署选择保存在运行目录的 `accounts.env` 和 `accounts.compose.yml`，启动时使用它们覆盖 Sub2API 既有 `deploy/compose.shared.yml`；不能改用其他账号库冒充原用户。Skoob 内部连接 `http://accounts.localhost:8080`，浏览器公开地址为 `SKOOB_SUB2API_PUBLIC_URL=http://127.0.0.1:8080`。后者避免命中本机另一项目的 IPv6 8080；线上未配置该变量时仍沿用原地址。

`platform_config.oauth_client_secret` 优先于环境变量，须与所选账号库中原 OAuth 客户端对齐；改连接前先备份，不能通过重建账号或放宽 OAuth 校验解决。容器使用本机已有代理时，地址使用 `host.docker.internal`，不使用容器自身的 `127.0.0.1`；`NO_PROXY` 包含共享服务与账号容器的内部名称。代理仅是既有连接配置，不新增代理服务。

Skoob 的 `compose.shared.yml` 挂载现有 `skoob.json`，统一应用从 `/data/skoob.json` 读取平台模型配置。图谱连接复用已有 `skoob-neo4j`，该容器须接入 `local-infra` 网络；不另建图数据库。

榜天下原 MinIO 中也有一个 `skoob-sources`；迁移时保存为 `btx-legacy-skoob-sources`，避免覆盖 Skoob 当前同名桶。原桶权限必须原样核对：Skoob / WeKnora 私有，榜天下原公开下载策略保持不变。

## PostgreSQL 兼容性

共享镜像以固定摘要的官方 Timescale PG18 镜像为基础，包含 TimescaleDB、toolkit、pgvector、PostGIS，增加 ParadeDB `pg_search 0.22.6` 和 `pg_ivm 1.13`。二进制来源及 SHA256 固定在 Dockerfile。不能用原 PG16/17 数据目录直接挂到 PG18，迁移使用逻辑备份和恢复。

本机镜像不采用按整个 Docker VM 内存推算的 Timescale 自动维护内存，而显式沿用 PostgreSQL 的 `shared_buffers=128MB`、`maintenance_work_mem=64MB`、`work_mem=4MB` 默认值。恢复按批事务执行，避免几千个 DDL 每条同步一次磁盘。MaxKB 的 HNSW 索引维护已实际超出 Docker 默认 64 MiB 共享内存，因此容器 `/dev/shm` 上限设为 1 GiB（非预分配）。PG 使用 SIGINT 快速关闭和 5 分钟刷盘宽限，避免默认 10 秒停止窗口在大量恢复写入后强杀数据库。并行应用的连接池总量仍需按真实负载检查。

Homebrew PostgreSQL 16 服务及程序已卸载，原 12 个数据库迁入共享 PG，目录 `/opt/homebrew/var/postgresql@16` 只作回退保留。原宿主 `wade` 客户端使用 `~/.pgpass` 连接共享 PG；文件权限为 0600，不开放网络 trust。非 libpq/不读取 pgpass 的客户端需在其本地配置中设置同一凭据。

## 迁移与回退

迁移记录在 `/Users/wade/work-space/local-infra/backups/20261018-consolidation`：原容器挂载、配置、角色、库清单、逐表行数、序列值、数据库 dump、MinIO 元数据/原文件及 Redis 键与 TTL。目录含密钥和真实数据，禁止提交或分享。

- PG：源库停止写入后备份；恢复后核对业务表行数、序列及扩展，启用原账号并验证读写。Timescale 按官方 pre/post restore 流程处理。
- Redis：迁移键、类型和绝对过期时间，按项目分配逻辑库，读取语义比对；不同 Redis 版本的 DUMP 字节不要求相同。
- MinIO：逐桶检查版本配置，备份原对象、IAM 和桶配置，再复制并核对对象集合、大小与校验和；同名桶不得覆盖。
- 仅删除已验证的旧容器，不删旧卷。回退时先停相应应用，核对共享端是否产生新写入；有新写入必须回迁，不能直接切到旧快照。源 PG 的 `default_transaction_read_only` 原值见备份文件。

Neo4j、FalkorDB、路线引擎及 MySQL/MongoDB 等不同能力的数据不做强制格式转换，原服务按需启动；它们不属于可直接替换的普通 PG/Redis/S3 实例。

## 验证状态

见 [本地迁移验收记录](../../docs/audits/2026-10-18-local-infra-migration.md)。配置校验、数据验证、应用验收分别记录；9002 页面和真实创作链路通过前，不能把数据搬迁称为整个产品回归完成。

参考：[Docker 多配置部署](https://docs.docker.com/compose/how-tos/production/)、[PostgreSQL 多数据库](https://www.postgresql.org/docs/current/manage-ag-overview.html)、[pg_ivm](https://github.com/sraoss/pg_ivm)、[Redis ACL](https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/)。
