# 通用智能体独立执行节点

本目录提供T08控制服务的部署文件。运行期间工作区容量、进程、内存、网络边界和有界完整日志已做本地Docker实测；已接入npm/Python锁定依赖下载与离线安装，以及缺失锁文件的自动解析。已补齐npm/Python导入锁的平台筛选、npm生命周期脚本、C/C++及Python源码包构建；预览、模型驱动修复和T12整体验收仍未完成，当前不是完整生产就绪声明。

控制服务只能放在独立执行节点。它可以操作该节点的Docker，因此不能与业务数据库、模型密钥、原稿存储或生产应用共用宿主。执行容器本身没有Docker socket、业务目录或凭据。可用时采用rootless Docker；按实际socket路径和GID填写环境变量。Compose中的默认socket适用于本地Docker验证，不能据此声称rootless已经验证。

遵循仓库 `deploy/DEPLOY-STANDARD.md`：镜像在本地构建，服务器只load和启动，不在服务器构建或pull。交付给现有x86服务器的镜像使用linux/amd64；本机arm64测试镜像不能直接用于该服务器。先在本地构建两个镜像：

```bash
rtk docker buildx build --platform linux/amd64 --load -t skoob-agent-execution:release -f services/agent-runner/Dockerfile services/agent-runner
rtk docker buildx build --platform linux/amd64 --load -t skoob-agent-runner:release -f services/agent-runner/Dockerfile.control services/agent-runner
rtk docker image inspect skoob-agent-execution:release skoob-agent-runner:release --format '{{.RepoTags}} {{.Id}}'
```

在构建机记录实际image ID，传输并load同一构建产物；`.env.example`中的两个镜像字段必须换成实际不可变ID，不能保留占位符或使用latest。execution镜像必须在执行节点的Docker内存在；控制服务启动时验证它支持受限工作区。服务token使用私有随机值，环境文件权限0600，不提交、不打印。Studio只需配置同一token以及 `SKOOB_AGENT_RUNNER_URL`，不需要Docker访问。

部署文件复制到执行节点后，通过环境文件启动独立Compose项目；不要对既有业务Compose项目执行这些命令：

```bash
rtk docker compose --env-file deploy/agent-runner/.env -p skoob-agent-runner -f deploy/agent-runner/compose.yml config --quiet
rtk docker compose --env-file deploy/agent-runner/.env -p skoob-agent-runner -f deploy/agent-runner/compose.yml up -d --no-build
rtk docker compose --env-file deploy/agent-runner/.env -p skoob-agent-runner -f deploy/agent-runner/compose.yml ps
```

默认仅监听127.0.0.1；跨节点时绑定私网地址并限制来源，仅让Studio访问。不要暴露公网通用执行端点。API拒绝浏览器Origin，服务认证和owner/session由Studio提供。

runner-state卷包含SQLite请求账本、版本快照和已归档日志，必须持久保留。停止/重启控制服务不会重新运行已派发代码；执行容器的timeout仍有效，控制服务回来后按原任务身份对账。临时工作区位于64MiB/2048 inode受限卷，独立holder容器维持挂载，代码退出后导出并清理；节点重启可能丢失尚未导出的临时数据，这时返回WORKSPACE_LOST并保留之前的持久版本，不能伪装为成功。

本版控制协议为2，Studio与控制服务需一起升级；旧协议健康检查不会通过。工作区拥有持久实例标识，服务地址相同但状态卷被替换，也不能把旧命令派发到新工作区。升级前排空未完成任务；旧外部任务若没有实例身份信息，保持待核实，不能直接重跑。

迁移061为托管快照增加逐版本索引，并补入旧记录中明确存在的最新快照。更换执行节点后，会话可读取这些已保存版本，通过workspace_recover把当前快照恢复到新节点的缺失工作区，保留版本、原件和历史索引，不复制任务账本或运行代码。导入回执丢失可用同一请求恢复；新节点文件校验及当前worker租约检查通过后才切换业务登记。目标已有其他工作区、快照缺失/损坏，或原工作区存在未完成/待核实操作时明确拒绝迁移。尚未导出的临时文件不会凭空恢复，旧任务的实际终态仍需按原执行身份核实。

日志使用另一个72MiB/256 inode临时卷，由holder内固定采集器写入，代码容器只读挂载。stdout/stderr合计64MiB内保存完整原始字节，超过上限停止执行并返回LOG_LIMIT_EXCEEDED，保留已采集部分及complete=false。采集异常、取消或超时不假称日志完整；holder丢失时不发布空日志冒充归档。完成标记只能在执行停止并核实采集结束后生成，控制服务重启不依赖Docker滚动日志。已归档日志有hash/长度校验，进入runner-state和会话产物存储。

升级前停止接收新任务并让已有任务结束或确认停止，备份runner-state和环境文件，并给旧控制/执行镜像保留回滚tag。旧bind、v1工作区卷或v2日志镜像迁移到本版v3依赖安装时，必须先排空旧任务。不能只记录旧image ID：本机containerd镜像存储在同名tag被重建替换后可能不再保留未标记manifest。升级更新控制镜像及新任务使用的执行image ID，不能删除runner-state卷或清理仍被任务引用的执行镜像。旧日志回执缺少完整性字段时按未知/不完整处理。回退时恢复兼容的控制镜像与原环境配置，保留状态卷；需要恢复卷备份时先停服务，避免在活跃数据库上覆盖文件。不要使用 `down -v` 处理真实部署数据。

每个代码任务最多1CPU/512MiB/128进程，工作区64MiB、/tmp64MiB/2048 inode、共享内存16MiB；日志卷72MiB、依赖归档卷72MiB，临时卷holder与采集器使用独立0.5CPU/512MiB/32进程上限。Node模块、Python模块和安装缓存各使用128MiB/16384 inode临时文件系统，仍受代码容器合计512MiB内存上限约束；不能将这些独立目录容量相加视为额外可用内存。单个控制实例最多同时保留4个准备/运行/待核实任务。执行节点需为控制服务和holder预留资源。

控制服务下载锁文件指定的npm/PyPI归档，只允许registry.npmjs.org、pypi.org和files.pythonhosted.org的HTTPS及验证后的公网IPv4，拒绝任意地址和重定向。配置防火墙时允许这些官方源；代码容器始终无网络。每任务最多128个包、单包32MiB、合计64MiB；依赖准备总预算120秒，取消可中断，其他任务的停止请求会优先处理。连接只在相同官方域名及已验证IP之间复用，上限8个活跃socket、每池2个，禁用继承的代理配置；传输中断最多重试一次GET，HTTP拒绝、超限、取消不重试。元数据请求协商gzip，压缩传输字节和解压字节分别受原容量限制；损坏gzip或解压超限明确失败。完整归档按任务保存在runner-state，恢复及同工作区相同锁/镜像的后续复用时重新校验原始锁文件hash。安装与原始日志都在受限容器内。npm填充缓存时禁用脚本，随后离线npm ci执行项目及已锁依赖的生命周期脚本；临时用户配置按官方归档URL的name@version提供默认执行策略，保留项目allowScripts显式拒绝及ignore-scripts配置的优先级。安装脚本和用户命令共享超时、取消、资源和日志限制；重启观察原进程，不重复执行。镜像带GCC/G++12.2.0、Make4.3、Python开发头及本地Node头，真实bufferutil4.0.9已强制从源码编译并加载生成的原生模块。Python接受兼容wheel或源码归档及hash；源码的构建依赖也经官方源校验后保存，最终在无网络执行容器中由pip隔离构建。源码编译共享用户命令的时限、取消和日志采集。

自动解析使用同一固定执行镜像中的npm或pip，单独容器1CPU/512MiB/64进程、128MiB/16384 inode临时目录、只读root、UID1000、network none，只接收package.json或requirements.txt，不挂载用户材料或宿主路径。只有package.json且没有第三方依赖的项目也自动生成锁文件，保证它自己的安装脚本不会被跳过。依赖请求经标准输入输出转发到控制器的官方源校验逻辑，没有对外监听端口。Python支持命名依赖、版本范围、extras和环境标记；真实pip为本镜像筛选wheel或源码包，其报告转换为固定版本和hash的requirements.lock。Python源码元数据钩子会在隔离解析容器执行，临时目录允许原生构建辅助程序；npm元数据解析的临时目录仍为noexec。PyPI索引登记的归档和wheel元数据验证hash后才回传。同次解析复用索引快照，合并相同资源的并发下载，完整归档复用已验证字节；每次响应仍计入容量预算。解析与归档下载共享120秒准备预算；每次最多256次请求、8个并发、索引16MiB、Python元数据4MiB、归档32MiB、合计64MiB。解析容器另有125秒超时，取消/重试只清理所属任务的解析容器。生成锁文件及Python准备归档保存到runner-state并在SQLite保存hash；重启后缺失/篡改明确失败。健康检查要求镜像同时有v3工作区支持、dependency-resolver=2、dependency-selection=2、native-build=1及python-source=1标签，升级时需要同时更新两个镜像并排空旧任务。

本机arm64镜像：控制服务 `sha256:7132b72c089249c1e9ac6373f338994d89c0521f952a3f10d35f0ccc9cf8d384`，代码执行 `sha256:84ab906a40e83e564e659f444037b38c6f4552bf2f5fcde42e359396571f5152`。本地验证记录见 `docs/validation/general-agent/baseline.md`。这些镜像没有部署到生产，未验证amd64构建或rootless环境。

本次登记服务预览更新控制镜像和Studio传输，复用上一版已验证执行镜像。控制健康检查新增 `servicePreview: 1`，协议2不变。请求从控制通道进入任务容器内的固定HTTP读取进程，仅访问启动时登记的本地端口，仍然network none，不新增任何Docker端口映射或业务凭据。每请求最多1MiB、响应8MiB、服务读取截止8秒；每控制进程同一任务最多4个、合计24个请求。停止后拒绝新请求并丢弃在途结果，控制器优雅关闭会先等待已接收预览请求。此接口只给Studio使用；公开预览授权、Agent启动/停止与UI尚待接入，不能暴露runner控制端口替代它们。旧控制镜像保留 `verified-35975ab3` 和 `verified-20fb71c5`，最终控制镜像保留 `verified-7132b72c`；若回退旧控制器，应关闭服务预览入口，保留并核实原任务，不重新派发启动命令。

npm已有完整锁会额外进入离线平台选择容器，仅传package.json和package-lock.json（合计传输上限10MiB），使用执行镜像内npm11.19.0及其npm ci锁一致性检查。按OS/CPU/libc/optional engine选择当前平台、移除独占可选分支并保留共享依赖；必需包不兼容明确失败。128包限制按选中归档计算，完整原锁和hash不变，控制侧及执行器分别复核。该步骤无registry调用、不运行脚本、不挂载用户材料。真实esbuild已验证当前平台二进制编译TypeScript；Python导入锁和源码包构建见下方说明。

Python已有requirements.lock通过固定pip的dry-run/ignore-installed/require-hashes选择wheel或源码，只传原锁（1MiB上限）。控制服务仅读取锁定版本的PyPI JSON（4MiB上限），只登记原锁允许hash的运行依赖归档；未锁定间接依赖不允许联网补充。pip负责平台、解释器、Requires-Python和依赖约束，回执再次校验名字/版本/hash覆盖完整原锁。只有选中包进入离线安装，用户完整原锁不改写；已准备缓存重启后无需访问源。源码-only锁不会被换成其他wheel的hash或版本。

固定pip23适配器将build-system.requires和动态构建依赖（包括嵌套源码构建）送往独立/build/simple/官方源网关，不放开运行依赖锁中未声明的包。构建子进程沿用0次pip重试/120秒socket时限，仍受控制器120秒总准备预算和容器125秒上限约束。构建归档与运行源码合计受128个包/单包32MiB/总64MiB约束；完整归档包的hash登记到SQLite，重启复用时不能信任缓存自报校验值。安装使用no-index/find-links/require-hashes/use-pep517，构建环境与运行依赖目标分离；未提供的系统库或超限构建返回真实错误。
