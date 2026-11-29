import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { archives, readArchive, validateRefs } from './archive.js';
import { dream, explicitAlias, pendingAuto } from './dream.js';

// Receipts carry signals, not trusted memory types. Unknown and mixed intent stay pending.
const manual = /权限|授权|许可|放行|提权|免审|审批|批准|密钥|密码|凭证|配置|设置|桌面|安装|卸载|重启|修改文件|删除|执行命令|部署|项目|工程|决定|决策|定了|约定|上线|插件|管理员|沙箱|脚本|环境变量|策略|防火墙|注册表|凭据|终端|目录|自动化|profile|config|permission|desktop|sudo|admin|sandbox|approval|token|secret|install|project|decision|deploy|https?:|[\\/=$\x00-\x08]/iu;
export function grade(sentence, cfg, context=sentence) {
    const text = context.normalize('NFKC');
    if (manual.test(text) || cfg.dreamReviewTerms.some(s=>text.toLowerCase().includes(s.toLowerCase()))) return null;
    const alias = explicitAlias(sentence);
    // An open-ended sentence can mention an unrecognised permission or project.
    // Only whole, closed-form presentation preferences and feedback are automatic.
    if (!alias && !/^(?:记住[，,：:]?|以后|今后|下次|每次)*我(?:更?喜欢|偏好)(?:回答|答复|说明|总结)(?:时)?(?:先给结论再给证据|先给结论再解释|先说结论|分点列出|保持简短|用简体中文)(?:[，,](?:再给证据|再做解释))?$/.test(sentence)
        && !/^(?:记住[，,：:]?|以后|今后|下次|每次)*(?:纠正[，,：:]?|避坑[，,：:]?|别再把)(?:回答|答复|说明|总结)(?:时)?(?:先给结论再给证据|先给结论再解释|先说结论|分点列出|写得太长|写得太短|把结论放在最后)$/.test(sentence)) return null;
    if (context.replace(/\s+/g,' ').trim().replace(/[。！？；;]+$/,'')!==sentence) return null;
    let kind;
    if (alias) kind = 'alias';
    else if (/避坑|踩坑|容易弄混|常见错误/.test(sentence)) kind = 'pitfall';
    else if (/我(?:更?喜欢|不喜欢|偏好|倾向|讨厌)/.test(sentence)) kind = 'preference';
    else if (/你搞错|纠正|我说的是|不要再把|别再把/.test(sentence)) kind = 'feedback';
    return cfg.dreamAutoTypes.includes(kind) ? {kind,alias} : null;
}
export async function runReview(state, window, cfg) {
    if(state.readOnly || state.engine.config?.readOnly) throw Error('read-only');
    const engine = state.engine, root = join(engine.store.home,'dream');
    const scan = await dream(engine,{limit:Number.MAX_SAFE_INTEGER},undefined,window);
    if (scan.skipped.length) state.log.warn('dream.scanSkipped',{count:scan.skipped.length});
    const pending = () => engine.store.exclusive(()=>pendingAuto(root));
    const {autoCandidates,corrupt=[]} = await pending();
    if (corrupt.length) state.log.warn('dream.corrupt',{count:corrupt.length});
    const cache = new Map();
    for (const c of autoCandidates) {
        const s = c.sentence;
        if (typeof s !== 'string' || !grade(s,cfg) || createHash('sha256').update(s.slice(0,24)).digest('hex')+'.json' !== c.receipt) continue;
        if (!cache.has(c.session)) {
            const files = (await archives(c.session)).get(c.session);
            cache.set(c.session,files ? await readArchive(files,c.session) : null);
        }
        const archive = cache.get(c.session);
        if (archive?.header?.id !== c.session || archive.header.origin === 'subagent' || engine.config.sharedDir && !engine.ownsWorkspace(archive.header.cwd)) continue;
        const event = archive.events.find(e=>e.seq===c.seq && e.time===c.time && e.type==='user/message' && e.source==='user');
        if (!event || !event.text.replace(/\s+/g,' ').trim().split(/[。！？；;]+|(?<=[.!?])\s+/).map(x=>x.trim()).includes(s)) continue;
        const plan = grade(s,cfg,event.text);
        if (!plan) continue;
        if (c.session !== state.sessionId && (!state.settings.allowExternalEvidence || !state.settings.maxExternalRefs)) continue;
        const refs = await validateRefs([{session:c.session,seq:c.seq}],state,state.settings);
        const id = await engine.writeDream({type:plan.kind==='preference'?'user':'feedback',category:plan.kind,
            scope:'user',title:s.slice(0,80),description:s.slice(0,200),content:s,pinned:false,
            aliases:plan.alias?[plan.alias[2]]:[],evidenceRefs:refs,
            source:{harness:'dsh',session:c.session,ts:c.time}},c.receipt,plan.alias?.[1]);
        if (id) state.log.info('dream.autoWrite',{kind:plan.kind,id,receipt:c.receipt});
    }
    return {candidates:scan.candidates.length,pending:(await pending()).autoCandidates.length,reviewed:join(root,'reviewed')};
}
