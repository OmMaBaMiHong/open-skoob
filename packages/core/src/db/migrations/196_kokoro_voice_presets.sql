-- 固定版本的本机预置音色，与角色、模板共用同一个数字资产引用。
WITH presets(voice_id, title, tag) AS (
  VALUES ('zf_001', '清亮女声', '清亮'), ('zf_002', '普通话女声', '女声'), ('zm_010', '普通话男声', '男声')
), inserted AS (
  INSERT INTO asset(type,subtype,slug,title,summary,tags,visibility,review_status,source,output_modalities)
  SELECT 'voice_template','production_voice','kokoro-zh-'||voice_id,title,'Kokoro 中文',
    ARRAY[tag,'voice-language:zh'],'public','approved','platform',ARRAY['audio']
  FROM presets
  ON CONFLICT DO NOTHING
  RETURNING id,slug,title,summary
)
INSERT INTO asset_version(asset_id,version,content,changelog)
SELECT id,1,jsonb_build_object(
  'format','skoob.production-voice-template.v1',
  'visibility','public',
  'reviewStatus','approved',
  'recordings','[]'::jsonb,
  'template',jsonb_build_object(
    'title',inserted.title,'summary',summary,'language','zh','tags',jsonb_build_array(presets.tag),
    'providers',jsonb_build_array(jsonb_build_object(
      'service','local-kokoro','protocol','kokoro-onnx','model','kokoro-int8-zh-v1.1','voiceId',presets.voice_id
    )),
    'provenance',jsonb_build_object('sourceUrl','https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh','license','Apache-2.0','attribution','hexgrad')
  )
),'Kokoro 中文预置'
FROM inserted JOIN presets ON inserted.slug='kokoro-zh-'||presets.voice_id;
