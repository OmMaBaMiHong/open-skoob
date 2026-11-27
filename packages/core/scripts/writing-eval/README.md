# 小说首稿对照评测

用于改进共用写前准备能力，不修改真实书稿，不加入自动改写/付费检测。四个场景均为本工程原创合成回归样本，不是用户认可的范文，也不来自保留的真人小说检测测试集。

## 这次比较什么

每个场景有两个组：

- `control`：当前统一正文 Skill + 相同章纲、事实、历史和输出要求。
- `preflight`：以上输入 + 引擎实际 `prepareWritingPreflight` 生成的本书文风与跨章重复提醒。

这是**提示层消融实验**。它隔离“文风资料 + 重复提醒”这一组输入的作用，不是历史版本完整回放，不覆盖编排检索、长上下文截断修复、结算或前端。不能据此推断所有生产文章收益，更不能推断朱雀通过率。样本固定后不要根据某次输出临时改事实或挑掉差稿。

默认四场景、每组一次，共 8 次首稿请求；温度请求值 0.8，输出上限 3000 tokens，目标每篇 900 字。网关可能夹紧温度或切换上游版本；同模型 ID 不等于相同权重。首轮只用于发现问题，有效规律需另用未参与调参的场景、多次采样验证。

## 运行

在仓库根目录运行，沿用已安装的 tsx 与现有 provider。默认预览不联网：

```bash
rtk proxy node --import tsx packages/core/scripts/writing-eval/run.mjs --out /tmp/skoob-writing-dry
```

真实运行必须指定用户选定的现有线路与模型，从当前项目环境读取对应服务凭证。不要把 key 放在命令参数、场景、结果文件或提交里：

```bash
rtk proxy node --env-file=.env --import tsx packages/core/scripts/writing-eval/run.mjs \
  --run --project-root . --service YOUR_SERVICE --model YOUR_MODEL \
  --out /tmp/skoob-writing-pilot
```

用 `--scenes withheld-letter` 只跑一场景两份首稿；`--repeats 2` 才是重复采样。两组交替执行先后顺序，单请求最长 180 秒，串行运行，不开启额外模型或 provider 重试。项目现有准入和记账机制仍生效。

相同参数、相同输出目录再次执行会跳过已完成单元；失败单元也默认保留，显式 `--retry-failed` 才重试失败/无效项，并保留每次尝试与已知用量。不要把配置变化混进旧目录。进程中断留下 `run.lock` 时，先核对文件记录 PID 已退出再移除锁；不能对正在执行的目录重复启动。

## 产物和评审

- `manifest.json`：实验参数、场景/Skill hash、范围声明。
- 每个单元的 JSON：实际准备的消息、原始首稿、终止原因、用量、耗时、内容/hash、尝试历史。
- `summary.json`：完成/失败/无效数量、供应商报告的 tokens；不是已对账账单。请求失败也可能产生费用。
- `blind-HASH.md/json`：隐藏模型、实验组和机械指标的 A/B 阅读包。
- `key-HASH.json`：组别映射，评审完成前不要交给评审者。
- `reviews-HASH.json`：评审表；保持 `unknown` 和空评分直到真正读稿。

空稿、上游 token 截断、终止原因未知均不能当作完整首稿参与成对盲读。只有完整配对进入阅读包，但失败/无效数量一直保留在汇总中，不得以筛掉失败稿后的结果声称整体成功。

评审先核对每条事实，再给自然度、人物声线、事件推进各 1–5 分；每条事实用 `supported / violated / unknown`，前两者必须引用稿内原句。引用校验只能证明原句存在，不能代替编辑判断是否真的支持该事实。评分参考：1=明显影响阅读，3=可读但存在明显模板/声线/推进问题，5=自然且与本场目标吻合。建议两位独立编辑，分歧保留；模型或开发者评审必须写明身份，不能标作独立真人盲评。

填写后校验并揭盲：

```bash
rtk proxy node --import tsx packages/core/scripts/writing-eval/review.mjs \
  --packet /tmp/skoob-writing-pilot/blind-HASH.json \
  --reviews /tmp/skoob-writing-pilot/reviews-HASH.json
```

缺评、虚构引用、重复评审或错误分值都会阻止汇总。`unknown` 独立统计，不能算事实通过。机械指标只统计篇幅、原句复用、标题和格式泄漏；没有“AI 概率”总分，也不按词频宣布文笔优劣。

## 验证

```bash
rtk proxy node --import tsx --test packages/core/scripts/writing-eval/evaluation.test.mjs
```

使用临时目录与注入的假响应检查对照一致性、续跑、失败保留、截断排除、盲读隔离、引用校验；测试假响应绝不是实际模型效果数据。
