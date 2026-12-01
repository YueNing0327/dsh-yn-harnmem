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
export function redactText(text) {
    // The existing PEM rule identifies a header. Mask the key material it introduces too.
    text = text.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[已脱敏]');
    for (const pattern of SENSITIVE_PATTERNS) {
        text = text.replace(new RegExp(pattern.source, pattern.flags + 'g'), match => {
            const prefix = match.match(/^(?:api[_-]?key|secret|password|passwd|token|credential)\s*[:=]\s*|^(?:身份证|护照|银行卡|信用卡)\D{0,6}(?=\d)/i);
            return (prefix?.[0] ?? '') + '[已脱敏]';
        });
    }
    return text;
}
export function redactFields(value) {
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map(redactFields);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Reflect.ownKeys(value).map(k => [typeof k === 'string' ? redactText(k) : k, redactFields(value[k])]));
}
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
