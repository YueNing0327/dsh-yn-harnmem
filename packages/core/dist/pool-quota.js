/**
 * 规矩池写入闸门。
 *
 * 渲染器（retrieval.js）用 ruleBytes > 4096 的字节闸门决定哪条能进规矩段，
 * 装不下就静默丢弃；写入侧此前完全不设防，规矩池因此可以无限膨胀，
 * 真规矩被悄悄挤掉而面板上没有任何告警。
 *
 * 这里不复制那套字节算式——复制一份迟早和渲染器算出两个答案。
 * 做法是拿候选记录跑一遍真实布局，比较前后两次的规矩段成员：
 * 候选自己进了规矩段、且没有把任何原有成员挤出去，才算装得下。
 *
 * 单看"候选落在规矩段"是不够的：渲染器按重要度排，一条新记录完全可以
 * 把排位靠后的老记录顶掉而自己进去，那正是要禁止的行为。
 */
import { layoutHotContext } from './retrieval.js';
import { poolOf } from './pool.js';

/** 规矩段的硬上限，与 retrieval.js addLine 里的 4096 是同一个数。 */
export const RULE_POOL_BYTES = 4096;

/** 探测用的临时 id；渲染只看段归属，不写盘，不会与真实记录冲突。 */
export const RULE_POOL_PROBE_ID = '__harnmem_rule_pool_probe__';

const ruleMembers = layout => new Set(Object.entries(layout.segmentById)
    .filter(([, segment]) => segment === '规矩')
    .map(([id]) => id));

/**
 * 判断一条候选能否在不挤掉现有成员的前提下落进规矩段。
 * @param {Array} docs  当前全量候选（store 里的 active 记录 + shared）
 * @param {Object} candidate 拟写入的记录
 * @param {Object} options 传给 layoutHotContext 的同一批参数
 * @returns {{fits:boolean, ruleBytes:number, limit:number, evicted:string[]}}
 */
export function rulePoolFit(docs, candidate, options) {
    const limit = RULE_POOL_BYTES;
    if (poolOf(candidate) !== 'rule') return { fits: true, ruleBytes: 0, limit, evicted: [] };
    // 更新同一条记录时，旧版本会和新版本同时参与竞争；先把它摘掉再算。
    const rest = candidate.id ? docs.filter(doc => doc.id !== candidate.id) : docs;
    const before = ruleMembers(layoutHotContext(rest, [], options));
    const probe = { ...candidate, id: RULE_POOL_PROBE_ID, status: 'active', sensitive: candidate.sensitive === true };
    const afterLayout = layoutHotContext([...rest, probe], [], options);
    const after = ruleMembers(afterLayout);
    const evicted = [...before].filter(id => !after.has(id));
    return {
        fits: after.has(RULE_POOL_PROBE_ID) && evicted.length === 0,
        ruleBytes: afterLayout.ruleBytes,
        limit,
        evicted,
    };
}
