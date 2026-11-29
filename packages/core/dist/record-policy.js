// Only core-owned record constructors attach this symbol. Public input and extra are never proof.
export const identity = Symbol('core literal identity');
export function literalFields(title, description, truncated=false) {
    return {title:title.slice(0,200),description:description.slice(0,400),
        [identity]:{version:1,title,description,truncated}};
}
export function validatedProof(record) {
    const p = record[identity];
    return p?.version === 1 && typeof p.truncated === 'boolean' && typeof p.title === 'string' &&
        typeof p.description === 'string' && p.title.slice(0,200) === record.title &&
        p.description.slice(0,400) === record.description ? p : null;
}

const SENSITIVE_PATTERNS = [
    /(api[_-]?key|secret|password|passwd|token|credential)\s*[:=]\s*\S{8,}/i,
    /(身份证|护照|银行卡|信用卡)\D{0,6}\d{6,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
function looksSensitive(text) {
    return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}
export function sensitiveText(value) {
    if(typeof value === 'string') return looksSensitive(value);
    return Boolean(value && typeof value === 'object' && Object.entries(value).some(([key,item])=>looksSensitive(key) || sensitiveText(item)));
}
export function entryDisabled() {
    throw Object.assign(Error('该入口已停用'), {code:'ERR_ENTRY_DISABLED'});
}
export function writable(config) {
    if(config?.readOnly) throw Error('HarnMem is read-only');
}
