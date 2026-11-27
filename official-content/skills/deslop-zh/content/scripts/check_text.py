#!/usr/bin/env python3
"""单文本 AI 痕迹检测（deslop-zh）：纯正则统计，不调任何模型。

用法：
    python3 check_text.py <文本文件> [--json]

输出各标记的命中数、每千字密度与前 3 处样例。命中是证据不是结论：
是否改写按技能策略文件（novel-rules.md / article-rules.md）的白名单判定，
豁免项（对白破折号、引出语、人物口癖）先于一切标记检查。

标记体系整理自 github.com/larashero3-dotcom/lieflat-less-ai-tone（MIT），
小说条目按 skoob 写书场景重新标定；参照上界来自人类小说分布实测。
"""
import json
import re
import sys
from pathlib import Path

# ── 小说策略标记（每千字口径；参照值 = 人类小说分布上界） ──────────────
NOVEL_MARKERS = {
    "高危模板句": (r"(嘴角微微上扬|嘴角勾起一抹|心中涌起一股|心中一凛|眼神中闪过一丝|眼底闪过一丝|脸色微微一变|不禁感叹|仿佛在诉说着|空气仿佛凝固了|时间仿佛静止了)", 0),
    "情绪直白标签": (r"(感到非常|感到一阵|心里很(愤怒|悲伤|害怕|委屈)|心中充满了|内心充满了|全场震惊)", 0),
    "叙述者下结论": (r"(这一刻(他|她)终于明白|(他|她)知道，这将是|显然，|毫无疑问，|也就是说，)", 0),
    "报告式术语": (r"(核心动机|信息边界|信息落差|核心风险|利益最大化|当前处境|底层逻辑|赋能)", 0),
    "过度修饰副词": (r"(不禁|不由得|下意识地|缓缓地|轻轻地|深深地|微微)", 1.0),
    "比喻壳": (r"(仿佛[^，。]{1,12}一样|如同[^，。]{1,12}一般|宛如[^，。]{1,12}一般)", 0),
    "明喻": (r"(像是?|仿佛|如同|宛如|好比)", 2.9),
    "转折惊讶标记": (r"(仿佛|忽然|竟|竟然|猛地|猛然|不禁|宛如)", 1.0),
    "翻译腔·长定语": (r"(?:一个|一种|一套|这种|这个)[^，。、；：！？\n]{15,}的[一-鿿]{2,5}", 0),
    "翻译腔·这意味着": (r"(这意味着|这表明|这说明|换句话说)", 0),
}

# ── 文章策略标记（每千字口径；数据来自对照语料研究） ──────────────────
ARTICLE_MARKERS = {
    "翻案腔": (r"(不是|并非|不在于)[^。！？\n]{1,20}(而是|，而是)|(与其说)[^。！？\n]{1,20}不如说|(看似|表面)[^。！？\n]{1,12}(实则|实际)|说到底", 0.2),
    "破折号": (r"——", 0.8),
    "提示语冒号": (r"(一句话(?:总结|说|概括)|简单说|说白了|总结|小结|结论|核心(?:是|在于)|关键(?:是|在于)|重点(?:是)?|原因(?:如下|有|在于)|问题(?:是|在于)|本质(?:是|上)|换句话说|也就是说)[：:]", 0.08),
    "顿号罗列": (r"[^、\n]{1,12}、[^、\n]{1,12}、[^、\n]{1,12}", 1.78),
    "轻动词名词化": (r"(进行|作出|给予|予以)了?[^，。]{0,6}(分析|调整|优化|支持|评估|检查|讨论)", 0),
    "概括词盖数据": (r"(显著提升|大幅增长|明显改善|效率的提升|大量|众多)", 0),
}

# ── 段落级标记（每百段口径） ─────────────────────────────────────────
COMMENT = re.compile(r"^(?:听起来|看起来|看上去|听上去|说白了|说到底|换句话说|意味着|值得注意|不难看出|细看|再看|回过头看|问题在于|原因在于|结果是|有意思的是|更重要的是|关键在于|真正的)")
ANAPHOR = re.compile(r"^(?:这|那|其|此|上面|前面|刚才|以上|该|它|他|她|它们|他们|同样|类似|相比|反过来|但|不过|所以|因此|于是|而|另|除此|与此)")
# 对白豁免：引号开头，或「他说道：」式引出语（冒号必带，避免「问题在于」误判）
DIALOGUE = re.compile(r"^[「『\"']|^[^，。！？\n]{1,10}(说道?|道|问|喊|嘀咕)[：:]")


def paragraphs(text):
    out = []
    for p in text.split("\n"):
        p = p.strip()
        if len(p) < 8 or p.startswith(("#", "|", "```", ">", "- ", "* ", "!", "[")):
            continue
        out.append(p)
    return out


def signature(sent):
    return (sent.count("，"), "：" in sent, ("（" in sent or "(" in sent), len(sent) // 15)


def isomorphic_hits(para, n):
    sents = [s.strip() for s in re.split(r"[。！？]", para) if len(s.strip()) > 10]
    hits = 0
    for i in range(len(sents) - n + 1):
        sigs = [signature(s) for s in sents[i:i + n]]
        if all(s == sigs[0] for s in sigs) and sigs[0][0] >= 1:
            hits += 1
    return hits


def samples(pattern, text, kchars, limit=3):
    found = re.findall(pattern, text)
    out = []
    for m in re.finditer(pattern, text):
        out.append(m.group(0)[:30])
        if len(out) >= limit:
            break
    return out


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    as_json = "--json" in sys.argv
    if not args:
        print(__doc__)
        return
    path = Path(args[0])
    text = path.read_text(encoding="utf-8")
    kchars = len(re.findall(r"[一-鿿]", text)) / 1000
    if kchars < 0.05:
        print("文本太短（不足 50 汉字），跳过检测。")
        return

    ps = paragraphs(text)
    nonfirst = max(len(ps) - 1, 1)
    zero = sum(1 for i, p in enumerate(ps) if i > 0 and COMMENT.match(p) and not ANAPHOR.match(p) and not DIALOGUE.match(p))
    iso2 = sum(isomorphic_hits(p, 2) for p in ps)
    iso3 = sum(isomorphic_hits(p, 3) for p in ps)

    # 破折号在对白被打断处（「你——」）是合法标点，引号 span 内的不计
    quoted_span = re.compile("「[^」]*」|『[^』]*』|\u201c[^\u201d]*\u201d")
    dash_text = quoted_span.sub("", text)
    dash_count = len(re.findall(r"——", dash_text))

    rows = []
    for name, (pat, ref) in {**NOVEL_MARKERS, **ARTICLE_MARKERS}.items():
        if name == "破折号":
            count = dash_count
        else:
            rx = re.compile(pat)
            count = len(rx.findall(text))
        if count == 0:
            continue
        per_k = count / kchars
        over = "↑超参照" if ref and per_k > ref else ""
        rows.append((name, count, per_k, ref, over, samples(pat, text, kchars)))

    report = {
        "文件": str(path),
        "千字数": round(kchars, 2),
        "段数": len(ps),
        "段首零主语评论/百段": round(zero / nonfirst * 100, 2),
        "相邻两句同构/百段": round(iso2 / len(ps) * 100, 2) if ps else 0,
        "相邻三句同构/百段": round(iso3 / len(ps) * 100, 2) if ps else 0,
        "句级标记": [
            {"标记": name, "命中": count, "每千字": round(per_k, 2),
             "参照上界": ref, "状态": over, "样例": hits}
            for name, count, per_k, ref, over, hits in sorted(rows, key=lambda r: -r[2])
        ],
        "说明": "命中是证据不是结论；改写按策略白名单，豁免项（对白破折号、引出语、人物口癖）优先。",
    }
    if as_json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return

    print(f"文件：{report['文件']}（{report['千字数']} 千字，{report['段数']} 段）\n")
    print(f"段级：段首零主语评论 {report['段首零主语评论/百段']}/百段，"
          f"相邻两句同构 {report['相邻两句同构/百段']}/百段，三句 {report['相邻三句同构/百段']}/百段\n")
    head = f"{'标记':<14}{'命中':>5}{'每千字':>8}{'参照':>7}  样例"
    print(head)
    print("-" * len(head))
    for name, count, per_k, ref, over, hits in sorted(rows, key=lambda r: -r[2]):
        ref_s = f"{ref:.1f}" if ref else "—"
        print(f"{name:<14}{count:>5}{per_k:>8.2f}{ref_s:>7}{over}  {'、'.join(hits)}")
    print(f"\n共 {len(rows)} 类标记命中。是否改写按策略白名单判定，未命中规则的文字逐字保留。")


if __name__ == "__main__":
    main()
