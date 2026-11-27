import { API_ORIGIN } from "./api-origin";
import { readAuth } from "./auth-storage";

export interface AgentMediaRecoveryScope { readonly agentUid:string; readonly key:string }
/** Only the original Agent gallery uses this scope; scene/prop projects have their own recovery receipts. */
export function agentMediaRecoveryScope(agentUid:string):AgentMediaRecoveryScope {
  return {agentUid,key:`skoob:agent-media-recovery:${JSON.stringify([API_ORIGIN,readAuth()?.userId??"anonymous",agentUid])}`};
}
export function readAgentMediaRecoveries(scope:AgentMediaRecoveryScope):string[] {
  try {
    const value:unknown=JSON.parse(localStorage.getItem(scope.key)??"[]");
    return Array.isArray(value)?[...new Set(value.filter((id):id is string=>typeof id==="string"&&Boolean(id)))]:[];
  }catch{return [];}
}
function write(scope:AgentMediaRecoveryScope,ids:string[]):void {
  try {
    if(ids.length)localStorage.setItem(scope.key,JSON.stringify(ids));
    else localStorage.removeItem(scope.key);
  }catch { /* The current screen retains the receipt if browser storage is unavailable. */ }
}
/** Keep each failed index receipt; a second upload must not discard the first original. */
export function rememberAgentMediaRecovery(scope:AgentMediaRecoveryScope,id:string):string[] {
  const ids=[...new Set([...readAgentMediaRecoveries(scope),id])];write(scope,ids);return ids;
}
export function forgetAgentMediaRecovery(scope:AgentMediaRecoveryScope,id:string):string[] {
  const ids=readAgentMediaRecoveries(scope).filter(value=>value!==id);write(scope,ids);return ids;
}
