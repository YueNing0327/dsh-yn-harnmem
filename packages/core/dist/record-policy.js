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

// Frozen r2r3.20 projection: use only to verify old checkpoint hashes.
const SENSITIVE_PATTERNS = [
    /(api[_-]?key|secret|password|passwd|token|credential)\s*[:=]\s*\S{8,}/i,
    /(身份证|护照|银行卡|信用卡)\D{0,6}\d{6,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
export function redactTextV1(text) {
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

const MASK = '[已脱敏]';
const KNOWN_CREDENTIAL_PATTERNS = [
    /(?<![A-Za-z0-9_-])(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g,
    /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
];
const URI_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]{1,15}:\/\/[^\/\s:@"'<>]+:)([^\/\s"'<>]+)(@[^\/\s@"'<>]+)/gi;
const AUTH_HEADER_PATTERN = /(["']?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)[ \t]+)([A-Za-z0-9._~+\/-]+=*)/gi;
const BEARER_PATTERN = /(\bBearer[ \t]+)([A-Za-z0-9._~+\/-]+=*)/gi;
const AUTH_PLACEHOLDER = /^(?:\.{2,}|[xX]{3,}|(?:__|--)?redacted(?:__|--)?|placeholder|token|bearer_token|access_token|jwt|(?:your|example|dummy|sample|mock|fake|test|placeholder)[_-](?:(?:access|auth|bearer|api|test)[_-])?(?:token|key|credential|jwt|here)(?:[_-]here)?|insert[_-]token[_-]here)$/i;
const PII_PATTERN = /(身份证|护照|银行卡|信用卡)(\D{0,6})(\d{6,})/g;
const STRONG_FIELD = /^(?:(?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|secret|password|passwd|credential)|(?:access|auth|bearer|refresh|session|id|csrf|xsrf|oauth|api|client|private|secret|service|personal|pat|bot|app|user|login|jwt)[_-]?token)$/i;
const STRONG_CAMEL_FIELD = /^[a-z][A-Za-z0-9]*(?:ApiKey|Secret|Password|Passwd|Credential)$|^(?:access|auth|bearer|refresh|session|id|csrf|xsrf|oauth|api|client|private|secret|service|personal|pat|bot|app|user|login|jwt)Token$/;
const FIELD_ASSIGNMENT_PATTERN = /(?<![A-Za-z0-9_-])(["']?)([A-Za-z0-9_-]*?(?:api[_-]?key|secret|password|passwd|credential|token))\1(\s*(?<![=!<>])[:=](?!=)\s*)(?:"((?:\\.|[^"\\\r\n])+)"|'((?:\\.|[^'\\\r\n])+)'|(\S+))/gi;
const CODE_OR_TEMPLATE_QUOTED = /^(?:\[已脱敏\]|\$\{[^}]+\}|\{\{[^}]+\}\}|<[A-Za-z][A-Za-z0-9_ -]{1,40}>)$/;
const CODE_OR_TEMPLATE_UNQUOTED = /^(?:\[已脱敏\]|\$\{[^}]+\}|\{\{[^}]+\}\}|<[A-Za-z][A-Za-z0-9_ -]{1,40}>|[A-Za-z_$][\w$.]*\([A-Za-z0-9_$,."'[\]]*\)?|[A-Za-z_$][\w$.]*\[[^\]]+\]|(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|Deno\.env|Bun\.env|env|config|cfg|options|opts|req|res|ctx|this|self|props|params|state|form|input|args)\.[A-Za-z_$][\w$.]*|string|number|boolean|undefined|null|unknown|any|void|never|object|symbol|bigint)$/i;

function splitBareTrailing(raw) {
    let end = raw.length;
    while (end > 0) {
        const ch = raw[end - 1];
        if (',;，。；！？'.includes(ch)) { end--; continue; }
        const open = ch === ')' ? '(' : ch === ']' ? '[' : ch === '}' ? '{' : '';
        if (open && !raw.slice(0, end - 1).includes(open)) { end--; continue; }
        break;
    }
    return [raw.slice(0, end), raw.slice(end)];
}

function looksLikeTokenCredential(val) {
    if (val.length < 8 || /[^\x21-\x7E]/.test(val)) return false;
    if (/^[0-9a-f]{16,}$/i.test(val) && /\d/.test(val) && /[a-f]/i.test(val)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)) return true;
    if (/^\d{8,}$/.test(val)) return true;
    const hasLower = /[a-z]/.test(val), hasUpper = /[A-Z]/.test(val), hasDigit = /\d/.test(val), hasSym = /[!@#$%^&*+=~/?:]/.test(val);
    if (hasLower && hasUpper && hasDigit) return true;
    if (hasDigit && hasSym) return true;
    if (val.length >= 16 && hasDigit && (hasLower || hasUpper)) {
        const transitions = (val.match(/(?:[A-Za-z](?=\d)|\d(?=[A-Za-z]))/g) ?? []).length;
        if (transitions >= 3) return true;
    }
    return false;
}

export function redactText(text) {
    // The existing PEM rule identifies a header. Mask the key material it introduces too.
    text = text.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, MASK);
    text = text.replace(URI_USERINFO_PATTERN, (_, head, pass, tail) => pass === MASK ? head + pass + tail : head + MASK + tail);
    text = text.replace(/([?&](?:access[_-]?token|token|api[_-]?key|password|secret|credential)=)[^&#\s"'<>]+/gi, '$1' + MASK);
    text = text.replace(AUTH_HEADER_PATTERN, (match, prefix, val) => AUTH_PLACEHOLDER.test(val) ? match : prefix + MASK);
    text = text.replace(BEARER_PATTERN, (match, prefix, val) =>
        AUTH_PLACEHOLDER.test(val) || (val.length < 20 && !/\d|[._~+\/-]/.test(val)) ? match : prefix + MASK);
    for (const pattern of KNOWN_CREDENTIAL_PATTERNS) text = text.replace(pattern, MASK);
    text = text.replace(FIELD_ASSIGNMENT_PATTERN, (match, keyQuote, key, sep, dq, sq, bare, offset, full) => {
        const quoted = dq !== undefined || sq !== undefined;
        const [val, trailing] = quoted ? [dq ?? sq, ''] : splitBareTrailing(bare);
        const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
        if (!val || val === MASK) return match;
        if (quoted ? CODE_OR_TEMPLATE_QUOTED.test(val) : CODE_OR_TEMPLATE_UNQUOTED.test(val)) return match;
        const before = full.slice(Math.max(0, offset - 16), offset);
        const isVarDeclCopy = !quoted && /(?:^|[\s;{(])(?:const|let|var)\s+$/.test(before) && /^[A-Za-z_$][A-Za-z_]*$/.test(val);
        if (STRONG_FIELD.test(key) || STRONG_CAMEL_FIELD.test(key)) {
            if (isVarDeclCopy || (!quoted && /^(?:\+\+|--)[\w$.]+$/.test(val))) return match;
            return keyQuote + key + keyQuote + sep + quote + MASK + quote + trailing;
        }
        if (/^token$/i.test(key) && !isVarDeclCopy && looksLikeTokenCredential(val)) {
            return keyQuote + key + keyQuote + sep + quote + MASK + quote + trailing;
        }
        return match;
    });
    text = text.replace(/((?:密码|口令|令牌|密钥)(?:[ \t]*[:=：][ \t]*|[ \t]+)|(?<![\w-])(?:password|passwd|secret|credential|api[_-]?key|token)[ \t]+)(?![ \t:=：])(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'，。；,;<>]+))/gi, (match,prefix,dq,sq,bare) => {
        const [value,trailing] = bare === undefined ? [dq ?? sq,''] : splitBareTrailing(bare);
        if (!value || value === MASK || AUTH_PLACEHOLDER.test(value) || CODE_OR_TEMPLATE_QUOTED.test(value) || (bare && CODE_OR_TEMPLATE_UNQUOTED.test(value))) return match;
        if (/^token\b/i.test(prefix) && !looksLikeTokenCredential(value)) return match;
        const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
        // A space without assignment is also normal prose. Keep common
        // words/discussions unless quoted, or the value has a credential shape.
        if (bare && !/[:=：]/.test(prefix) && !looksLikeTokenCredential(value) && !/\d|[!@#$%^&*+=~_/]/.test(value)) return match;
        return prefix + quote + MASK + quote + trailing;
    });
    text = text.replace(PII_PATTERN, (_, label, gap) => label + gap + MASK);
    return text;
}
const EXPLICIT_FIELD = key => STRONG_FIELD.test(key) || STRONG_CAMEL_FIELD.test(key) || /(?:密码|口令|令牌|密钥)$/.test(key);
export function credentialField(key, value) {
    if (typeof key !== 'string' || value === undefined || value === null) return false;
    if (typeof value === 'string') {
        if (!value || value === MASK || CODE_OR_TEMPLATE_QUOTED.test(value)) return false;
        if (EXPLICIT_FIELD(key)) return true;
        // A bare "token" key is weak: keep normal prose/code out of the mask.
        return /^token$/i.test(key) && (looksLikeTokenCredential(value) ||
            /^[A-Za-z0-9_-]{8,}$/.test(value) && !/^(?:max_length_|length_|[a-z]+Token$)/.test(value));
    }
    // Numbers, arrays and objects have no text shape to inspect. An explicit
    // credential parent key protects the whole value, not only its leaves.
    return EXPLICIT_FIELD(key) || /^token$/i.test(key);
}
// Reserve every independently redacted key before resolving collisions so that
// normal keys keep their names and no legal value is overwritten.
export function redactedEntries(keys) {
    const entries = keys.map(key => {
        if (typeof key !== 'string') return [key,key];
        // A suffix attached to a previously masked key is part of its safe name.
        const suffix = key.match(/^(.*\[已脱敏\])(#\d+)$/s);
        return [key,suffix ? redactText(suffix[1])+suffix[2] : redactText(key)];
    });
    const reserved = new Set(entries.map(([, key]) => key)), used = new Set();
    return entries.map(([original, key]) => {
        let name = key;
        if (used.has(key)) {
            let suffix = 2;
            do { name = key + '#' + suffix++; } while (reserved.has(name) || used.has(name));
        }
        used.add(name);
        return [original, name];
    });
}
export function redactFields(value) {
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map(redactFields);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(redactedEntries(Reflect.ownKeys(value)).map(([k, key]) => [key,
        credentialField(k,value[k]) ? MASK : redactFields(value[k])]));
}
export function sensitiveText(value) {
    if (typeof value === 'string') return redactText(value) !== value;
    return Boolean(value && typeof value === 'object' && Object.entries(value).some(([key, item]) =>
        sensitiveText(key) || credentialField(key,item) || sensitiveText(item)));
}
export function entryDisabled() {
    throw Object.assign(Error('该入口已停用'), {code:'ERR_ENTRY_DISABLED'});
}
export function writable(config) {
    if(config?.readOnly) throw Error('HarnMem is read-only');
}