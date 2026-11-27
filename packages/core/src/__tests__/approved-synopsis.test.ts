import { expect,it,vi } from 'vitest';
vi.mock('../creation-loop/prompt-library.js',()=>({resolveStepPrompt:async()=>({content:'运营指定的唯一简介格式',supplement:''})}));
import { pickSharedSynopsisTemplate, SYNOPSIS_STYLE } from '../creation-loop/platform-templates.js';
it('保留运营模板，不再叠加覆盖其结构的共用随机写法',async()=>{
 const prompt=await pickSharedSynopsisTemplate();expect(prompt).toContain('运营指定的唯一简介格式');expect(prompt).not.toContain('符号不是必填项');expect(prompt).not.toContain('三个候选分别');
});
it('内置默认保留图二图三的两种题材实例和同一种简介结构',()=>{
 for(const text of ['诡名：SSS级录名使，开局百万真名','谍战：乙级修械师，开局修出敌营密档','4—6','【】','（','反差对白'])expect(SYNOPSIS_STYLE).toContain(text);
});
