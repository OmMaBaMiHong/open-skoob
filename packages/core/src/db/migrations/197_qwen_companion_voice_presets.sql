WITH presets(voice_id, title, tag) AS (
  VALUES ('Vivian', '活泼女声 · Vivian', '活泼'), ('Serena', '温柔女声 · Serena', '温柔'), ('Uncle_Fu', '沉稳男声 · Uncle Fu', '沉稳')
), inserted AS (
  INSERT INTO asset(type,subtype,slug,title,summary,tags,visibility,review_status,source,output_modalities)
  SELECT 'voice_template','production_voice','qwen-companion-'||lower(voice_id),title,'Qwen3-TTS 中文',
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
      'service','local-qwen','protocol','mlx-qwen3-tts','model','qwen3-tts-0.6b-customvoice-4bit','voiceId',presets.voice_id
    )),
    'provenance',jsonb_build_object('sourceUrl','https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice','license','Apache-2.0','attribution','Qwen')
  )
),'Qwen3-TTS 中文预置'
FROM inserted JOIN presets ON inserted.slug='qwen-companion-'||lower(presets.voice_id);
