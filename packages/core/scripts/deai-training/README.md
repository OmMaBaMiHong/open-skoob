# 天工检测研究训练工程

这是实际可运行的自研数据、训练、标定和冻结评测工程。**当前发布门槛 blocked，不接收费朱雀，不修改线上 scorer 配置。** 总体方案见 [现行检测入口](../../../../docs/ai-detection.md)；原 [自研实施方案（历史版本）](https://github.com/OmMaBaMiHong/skoob/blob/86e25f863b2549b873b7867a54c676a9ed38d908/docs/plans/2026-09-10-tiangong-self-hosted-detection.md) 仅用于设计来源取证。

## 已执行的实验及限制

- 下载了固定版本 NLPCC 2025 原始研究集，46,200 条；文件 SHA-256、许可状态、缺失字段写入 `model-manifest.json` 及 `results/`。官方仓库无根目录 LICENSE，商业训练权限未解决，模型不得发布商用。
- 去重及来源连接后保留官方 train/dev/test 边界；仅从 train 按组取 20% 做 calibration，dev 只用于 validation。已冻结的 TF-IDF 模型实际训练完毕，先保存模型/Platt/阈值 hash，再打开 test。测试并未用于挑阈值。
- `results/baseline-v1.json` 是第一次研究测试；其分组漏连官方测试 ID 对应的裁剪/翻译变体，**组数与组级区间已被 `results/baseline-lineage-cluster-correction.json` 取代**。纠错沿用同一模型、标定器、阈值，只根据官方血缘重新聚类/隔离，不是新的独立测试，也不能当作再次调参机会。
- 词法基线在域外测试误报明显高于门槛；高 AUROC 不代表低误报率达标。测试使用的 STORAL 短篇创作不能代表 C 端现代网文。
- 训练集中最长人类文档 1,883 字，最长 AI 文档 1,108 字。**授权现代小说、2,000–3,000 字完整章、多作者/多模型/混写 span 真值尚缺**。没有用复制拼接短文伪造长篇训练样本。
- LoRA 已在本机 MPS 上真实跑通：0.5B 同架构基座、4 篇完整文档、11 段、4,081 token、5,329 字覆盖、实际反向传播和 adapter 保存。它只验证工程，不是 7B 完整训练，更没有达到商用品质。第一次 BF16/SDPA 在 Apple GPU 出现非有限 loss，已 fail-fast；FP32/eager smoke 成功。CUDA BF16 路径尚未在本机验证。
- Qwen2.5-7B 的 revision 已固定，约 15.2GB 权重正在下载；以 `download.py --status` 和完整 receipt 为准。后台 worker 有 PID、状态文件、日志。**切换初始 PTY 下载到后台时 Xet 重置过未完成分片，不宣称已续传完成。**

## 新增 18 本用户提供人类小说的全量域外测试

用户随后提供的 18 本小说已全部在本地解码、按章节候选边界导入，34,951,182 字、11,122 个章区间及 18 个前言区间，字符覆盖 100%。包含 7,824 个 2,000–3,000 字章区间和 3,180 个超过 3,000 字章区间。支持普通 `第N章`、🍎 前缀及数字连字符标题；不把正文 `第一节` 当成章节。跳号、回退、重复候选标题保留在清单异常字段，不静默删字；章区间数量是自动解析结果，不冒充人工核验的正式目录。

**这些书只用于新的域外评测，未加入训练或标定。** 使用之前已经冻结的同一词法模型、Platt 和阈值，24.2 秒处理完全部区间。章级误报率 **44.65%**，2,000–3,000 字切片 **31.98%**，>3,000 字切片 **77.42%**。这是该研究 TF-IDF 基线的小说域失效证据，**不是线上天工当前融合检测器的实测结果**。没有因此调测试阈值。结果见 `results/human-novels-frozen-baseline-v2.json`，来源覆盖及目录异常见 `results/human-novels-intake-v2.json`；逐章预测留在 cache，不把正文写进 Git。

前言能够读到 18 个作者声明 hash，但声明尚未经独立核验；用户指定“纯人文”作为标签来源明确保存。18 本书不是 11,122 个独立作者来源。按整本书 cluster bootstrap（固定 seed、2,000 次重采样）估计章级 FPR，95% 区间为 27.85%–65.46%；2,000–3,000 字切片为 17.71%–51.48%。每书是否出现任意误报的 Wilson 区间另列，不能把它当作章级 FPR 区间。仅有人类样本无法估计 AI 召回率，不能用 `1−误报率` 宣称整体检测准确率。现代人类样本缺口已开始补齐，仍需真值核验、授权边界、AI 对照和作者隔离的下一版冻结验收集。

本次准确命令（`/tmp` 清单只包含用户授权的 18 条路径；复现时可提供自己的本地 JSON 路径数组）：

```bash
rtk proxy python3 packages/core/scripts/deai-training/import_novels.py --files-manifest /tmp/skoob-deai-human-books-intake.json --output /Users/wade/.cache/skoob-deai/human-novels-v2
rtk proxy python3 packages/core/scripts/deai-training/evaluate_novels.py --data /Users/wade/.cache/skoob-deai/human-novels-v2 --frozen-run /Users/wade/.cache/skoob-deai/baseline-v1 --output /Users/wade/.cache/skoob-deai/human-novels-frozen-baseline-v2
```

## 环境与复现

Python 3.12；推荐独立虚拟环境，所需版本见 `requirements.txt`。本次使用 `/Users/wade/.cache/skoob-deai/train-venv`（继承系统已安装 Torch，PEFT/Accelerate 仅装入该 venv）。模型、正文数据及 checkpoint 都在用户 cache，Git 只存代码、小型清单和无正文的指标回执。

以下命令从仓库根目录执行，`$DEAI_PY` 是实际的 Python 路径，`$DEAI_CACHE` 是专用缓存目录，不能覆盖 HOME/CODEX_HOME。

```bash
DEAI_PY=/Users/wade/.cache/skoob-deai/train-venv/bin/python
DEAI_CACHE=/Users/wade/.cache/skoob-deai
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/download.py --data-only
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/download.py --background --model-only
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/download.py --status
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/dataset.py --source "$DEAI_CACHE/nlpcc2025" --output "$DEAI_CACHE/corpus-v2-lineage"
rtk proxy "$DEAI_PY" -m unittest discover -s packages/core/scripts/deai-training -p 'test_*.py'
```

新基线研究实验（只能用未使用的输出目录；这份公开 test 已被打开过，不得再称新的 C 端验收集）：

```bash
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/baseline.py --data "$DEAI_CACHE/corpus-v2-lineage" --output "$DEAI_CACHE/new-research-baseline"
```

复现已冻结模型的官方血缘纠错（不训练）：

```bash
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/recompute_group_metrics.py --frozen-run "$DEAI_CACHE/baseline-v1" --original-data "$DEAI_CACHE/corpus-v1" --corrected-data "$DEAI_CACHE/corpus-v2-lineage" --output "$DEAI_CACHE/baseline-lineage-cluster-correction.json"
```

7B 模型完整下载后，先以四篇完整长文 smoke 检查设备和梯度；未下载完整时 `local_files_only=True` 会报错，不偷偷替换模型：

```bash
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/neural.py --data "$DEAI_CACHE/corpus-v2-lineage" --output "$DEAI_CACHE/lora-7b-smoke-v1" --smoke-documents 4
```

去掉 `--smoke-documents 4` 才是全量研究训练，默认最多 3 epochs。按 validation macro-F1 保存最佳 epoch、首次无提升早停；随后 calibration 拟合 Platt 和低误报阈值；冻结 adapter/calibration 的 SHA-256 后才能评测 test。单次完整 7B 训练耗时尚未实测。本机 128GB 可以加载并不等于训练周期、生产吞吐均已达标。

已缓存 0.5B 工程 smoke 的准确命令为：

```bash
rtk proxy "$DEAI_PY" packages/core/scripts/deai-training/neural.py --data "$DEAI_CACHE/corpus-v1" --output "$DEAI_CACHE/new-05b-smoke" --smoke-documents 4 --smoke-model-manifest packages/core/scripts/deai-training/smoke-model-manifest.json
```

## 数据及评测约束

`dataset.py` 记录原文 hash、来源 revision、label、domain、generator、transform、rightsStatus、缺失 author/book/prompt；按已知作者/作品/提示词连通分量划分。公开 train 缺 prompt 身份，使用同来源同序号对应人类及三个模型输出的**保守推断组**，不能视为已认证血缘；所有 release gate 都保留阻断。测试按官方 ID 连接 3001–4000 与后续各变体，不按已打乱的 JSON 数组位置猜测。

精确去重后，用 32-hash MinHash / 8 bands 检索近重复候选，再以五字符 shingle Jaccard ≥0.85 连接。跨官方 split 的整个连接组入 quarantine。近重复检索是近似方法，不保证找出语义改写；未解决的身份缺失、语义去重和创作授权是正式小说样本导入的硬门槛。

神经训练先按 Unicode 字符边界找满足 512-token 预算的区间，每段重新分词且禁止 truncation，所有段串接必须等于原文。各段损失按字符长度加权，防止长文仅因切段更多而获得更高文档权重。预测按全段字符加权 logit 聚合，再经独立标定器。**混写训练尚未实现 span 监督，目前一律拒绝；整篇混写可用于评测。** 不用全文“AI”标签强行污染其中的人类段标签。

`evaluate.py` 报 AUROC/AUPRC/macro-F1/Brier/ECE、混淆矩阵、基率 10/50/90% 下精确率、长度/域切片、整组重采样的章级 FPR 区间。各来源是否出现任意误报的 Wilson 区间作为不同的附加指标。零误报 bootstrap 会退化为零，因此另保留独立来源数的保守零误报 guard，不能假装确定零风险。研究样本的 author/book 独立性未认证，区间不能替代正式验收。

发布要求商业许可、独立授权小说 holdout、生产容量都经过核验；至少 2,000 篇人类文档以及 200 个独立作者/作品来源组（分别统计，不能互相替代），章级 FPR 的 cluster bootstrap 95% 上界及零误报 source guard ≤1%、AI recall ≥90%，并提供主要切片 ≥300 篇人类文档且分别通过误报上界。当前任一脚本都不会静默把实验产物写入平台配置。

## 数据补齐交付清单

正式训练前必须交付：授权作品/作者许可编号；章级及编辑 span 真值；原始 prompt 家族；8 个以上模型家族的实际生成参数与版本；题材/长度/人机比例矩阵；独立作者与未知生成器冻结验收集。原始 prompt/生成记录只进受控训练仓，用户稿件的创作授权不等于允许训练。本目录没有编造这些缺失资源，也没有将私人稿件自动加入语料。

模型与数据来源：[Qwen 官方模型卡](https://huggingface.co/Qwen/Qwen2.5-7B)、[NLPCC 官方数据说明与测试 ID 规则](https://github.com/NLP2CT/NLPCC-2025-Task1)。
