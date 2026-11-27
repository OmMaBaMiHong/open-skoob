-- 与天魔脑洞共用的两种新增书名简介结构；不覆盖已有运营编辑。
INSERT INTO asset(type,slug,title,subtype,source,visibility,review_status,summary)
SELECT 'prompt_template',v.slug,v.title,'brainstorm-synopsis','builtin','public','approved','创作与脑洞共用的故事式书名简介'
FROM (VALUES ('synopsis-trigger-payoff','能力触发·身份反转'),('synopsis-daily-choice','每日选择·规则递进')) v(slug,title)
WHERE NOT EXISTS (SELECT 1 FROM asset a WHERE a.type='prompt_template' AND a.slug=v.slug);

INSERT INTO asset_content(asset_id,path,content)
SELECT a.id,'template.md',v.content FROM (VALUES
('synopsis-trigger-payoff',$tpl$
【书名结构】“做某事就获得核心收益，开局遭遇强反差事件”。把主角独有机制和人物关系的变化直接写进书名。使用当前作品真实设定，不必套系统或关系文。
【简介结构】约250—500字，短段换行。
1. 可用一行【题材+机制+风格】明确阅读预期；一句话交代使主角处于劣势的世界规则。
2. 主角登场：名字、当前身份和一个具体困境，用工作、资源或关系细节证明被低估，避免堆砌“废柴”形容词。
3. 一次看似普通的事件意外触发核心能力，讲清“做了什么，发生什么”，不能只报能力名字。
4. 写出第一次兑现：主角获得何种可见变化，另一个人物因此怎样改变对他的态度。关系反转必须由事件产生。
5. 用人物有目的的一句对白，或新的合作、冲突、需求收尾，让读者想看能力下一次如何兑现。
只借鉴“困境—触发—收益—关系反转”的结构。不要照搬萧寻、校花、外卖、双修等样例元素；不编造评分上涨。
$tpl$),
('synopsis-daily-choice',$tpl$
【书名结构】“每天/每次+有限资源或动作，超出常识的成长结果”。用具体周期、限制和收益制造反差；数值与能力只能来自作品设定。
【简介结构】约300—500字，以两轮具体事件递进，不写爽点清单。
1. 普通身份的主角遇到一个低门槛入口，直接亮出有趣的选择规则，让读者能代入“我会怎么选”。
2. 第一轮给出3—5个有明显取舍的选项，可用【】面板和编号。资源有限，选项成本与余额自洽。
3. 主角按自己的欲望和性格选择，立刻获得收益，同时暴露短板或限制；用一句克制的吐槽增加人物感。
4. 第二轮事件再次出现，选项因处境发生变化，能补上上一轮短板，却引出更大的诱惑或麻烦。
5. 结尾揭示“原来规则会持续刷新/还能叠加”的成长空间，留下下一次选择，不把后续全书写完。
两轮菜单属于同一因果事件，不要变成互不相关的条目。没有系统或选择机制的题材，改为符合世界规则的重复机会，不凭空新增系统；不要复制成风、十元、校花等样例专名与设定。
$tpl$)) v(slug,content)
JOIN asset a ON a.type='prompt_template' AND a.slug=v.slug
WHERE NOT EXISTS(SELECT 1 FROM asset_content c WHERE c.asset_id=a.id AND c.path='template.md');
