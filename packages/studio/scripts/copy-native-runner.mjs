import { readdir,cp,mkdir } from "node:fs/promises";
const source=new URL("../../../services/agent-runner/",import.meta.url);
const destination=new URL("../dist/api/general-agent/native-runner/",import.meta.url);
await mkdir(destination,{recursive:true});
for(const entry of await readdir(source,{withFileTypes:true}))if(entry.isFile()&&!entry.name.includes(".test.")&&/\.(mjs|py)$/.test(entry.name))await cp(new URL(entry.name,source),new URL(entry.name,destination));
await cp(new URL("../../../scripts/production_h3_voice.py",import.meta.url),new URL("../dist/api/production_h3_voice.py",import.meta.url));
