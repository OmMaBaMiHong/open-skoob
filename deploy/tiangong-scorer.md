# 天工困惑度打分服务

## 本次生产检查（2026-09-17）

- `deai_scorer` 表没有记录；管理页面的地址和模型是 placeholder，不是已保存配置。
- 未运行 scorer 容器，8129 没有监听。API 镜像带有参考脚本，但没有 Python 运行环境。
- 官网主机为 4 vCPU、约 8GB RAM，同时运行 API、PostgreSQL、Neo4j、MinIO、嵌入服务；检查时可用内存约 3.7GB。没有发现可用 GPU。
- 因此当前困惑度是“没有执行”。未配置提示已修正；没有在线安装模型或改变检测权重。

## 接入方式

复用 `packages/core/scripts/reference-scorer.py` 的全文计分协议，单独运行推理服务。部署机器须准备 PyTorch、Transformers 和固定 revision 的基座模型；不能用普通 `/chat/completions` 文本输出冒充原文 token 概率。

启动参数示例（脚本实际支持的参数；需先在独立环境完成依赖与容量验证）：

```sh
python3 -u packages/core/scripts/reference-scorer.py \
  --model Qwen/Qwen2.5-0.5B --revision <审核后固定的模型revision> \
  --host 0.0.0.0 --port 8129 --device cpu \
  --context-window 1024 --stride 768
```

0.5B 是已有工程回归基线，非通过独立小说评测的正式分类器。脚本使用 float32、单模型单并发和有界准入；不能据此承诺生产吞吐。CPU 可以评估低频实验；官网当前主机不应未经压测直接与在线业务争用资源。优先使用独立推理节点，或有资源限制且只在内部网络可访问的容器。

该参考服务没有鉴权，不得直接暴露公网。若与 API 同一 Docker 网络，管理后台填写容器 DNS，例如 `http://skoob-scorer:8129/v1`；其他机器填写 API 容器确实能访问的内网地址。`127.0.0.1` 只指当前 API 容器自身。平台管理 API Key 仅在前置代理提供认证时填写。

## 验收顺序

1. 从 API 容器访问模型服务 `/health`、`/v1/models`。
2. 在管理端保存地址、模型后执行“连接测试”。使用本项目 scorer 的 `/v1/completions` teacher-forcing 接口。
3. 对完整章节测试返回的 `scoring`：`featureVersion=full-token-v2`、模型 revision、窗口/stride、`scoredTokens=expectedScoredTokens`、`coverage=1`。测试末尾文字改动确实影响输出。
4. 覆盖完整但没有匹配的独立标定时，只提供特征和实验提示，不恢复概率。模型、窗口或特征版本变化后，旧标定不可直接复用。
5. 单独评估延迟、CPU/内存峰值、并发繁忙返回和官网负载，确定资源后再启用线上服务。

官方参考：[Qwen 基座模型说明](https://huggingface.co/Qwen/Qwen2.5-0.5B)、[Transformers 全文滑窗困惑度说明](https://huggingface.co/docs/transformers/en/perplexity)。困惑度衡量模型对文本的预测，不等于文本由 AI 创作的概率。

## 部署记录（2026-09-17）

- 镜像 `skoob-scorer:20260917-cpu`（linux/amd64，本地 Mac 交叉构建后传服务器）：基于线上同款 CPU 运行时 `skoob-embed:20260913`（torch 2.8.0+cpu / transformers 4.48.3）+ accelerate 1.10.1（`low_cpu_mem_usage` 压加载峰值），内置 Qwen2.5-0.5B 固定 revision `060db6499f32faf8b98477b0a26969ef7d8b9987` 模型缓存（HF_HUB_OFFLINE）。构建上下文在 `deploy/scorer/`（`model-cache/` 已 gitignore，源头是本机 HF 缓存）。
- 部署：`deploy/scorer/compose.yml` → 服务器 `/opt/skoob/scorer/compose.yml`，`docker compose -p skoob-scorer up -d`。接入 `skoob-prod_backend` 网络，别名 `tiangong-scorer:8129`，仅内网、不暴露公网、无鉴权（依赖网络隔离）；限额 3G 内存 / 1.5 核 / 只读根文件系统。
- 实测：容器 healthy；从 `skoob-prod-api-1` 走内网真实打分 200、约 1.1 秒、coverage=1（25/25 token）、featureVersion=full-token-v2；稳态内存 2.15GiB（限额 3G 内）；主机可用内存 1.8Gi + 6G swap 兜底。
- 配置：`deai_scorer` 已写 `http://tiangong-scorer:8129/v1` + `Qwen/Qwen2.5-0.5B`；**无标定**（只出特征不给 AI 概率）。按本文验收顺序，标定是独立一步；管理端「连接测试」和页面级实测需管理员/用户登录后执行。
