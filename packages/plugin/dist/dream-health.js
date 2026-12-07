import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
const states=new Set(['pending','running','done','partial_done','failed','no_candidates','blocked','idle']);
const capabilities=new Set(['host','provisioned','unconfigured','untrusted','unavailable','failed']);
export async function dreamHealth(settings,service,semantic) {
    const capability=capabilities.has(service) ? service : settings?.dreamLlm?.provider && settings?.dreamLlm?.model ? 'unknown' : 'unconfigured';
    const semanticMessage=semantic?.enabled===false ? semantic.reason : capability==='untrusted' ? '模型线路可用，但缺少已授权的梦境宿主，语义梦停用' : ['unconfigured','unavailable','failed'].includes(capability) ? (semantic?.enabled ? '语义梦运行服务不可用' : '未配置模型线路，语义梦停用') : null;
    const semanticStatus={semanticDisabled:semanticMessage!==null,semanticMessage,...(semantic&&{semanticRoutes:semantic})};
    let data;
    try { data=JSON.parse(await readFile(join(settings.home,'dream','scheduler','ledger-v2.json'),'utf8')); if(data.version!==2 || !data.runs) throw Error(); }
    catch(error){ if(error.code!=='ENOENT') return {mechanical:'unknown',judgment:'unknown',capability,...semanticStatus,error:'LEDGER_UNREADABLE'}; data={runs:{}}; }
    const lane=name=>{const run=data.runs[name];return run ? (states.has(run.status)?run.status:'unknown') : 'idle';};
    const m=data.runs.mechanical;
    const blocked=data.scan?.status==='candidates_blocked';
    const legacyEmpty=data.runs.judgment?.status==='done' && Array.isArray(data.runs.judgment.items) && !data.runs.judgment.items.length;
    const quarantinedCount=Object.values(data.quarantineCounts??{}).reduce((n,v)=>n+(Number.isSafeInteger(v)?v:0),0);
    return {mechanical:lane('mechanical'),judgment:blocked?'blocked':legacyEmpty?'no_candidates':data.scan?.status==='no_candidates' && (!data.runs.judgment || (data.runs.judgment.status==='done' && data.scan.at>=data.runs.judgment.finishedAt))?'no_candidates':lane('judgment'),
        capability,lastSuccess:{mechanical:data.lastSuccess?.mechanical??null,judgment:data.lastSuccess?.judgment??null},
        lastScan:data.scan?.at??null,quarantinedCount,
        ...semanticStatus,parked:data.parked?.length??0,error:Object.values(data.history??{}).some(h=>h.status==='recovery_required')?'RECOVERY_REQUIRED':m?.error || data.runs.judgment?.error || data.parked?.length?'LANE_FAILED':quarantinedCount?'INVALID_RECORD':null};
}
export const formatDream=d=>'dream: mechanical='+d.mechanical+' judgment='+d.judgment+' capability='+d.capability+' quarantined='+(d.quarantinedCount??0)+' parked='+(d.parked??0)+' lastSuccess='+JSON.stringify(d.lastSuccess??{})+' error='+(d.error??'none');
