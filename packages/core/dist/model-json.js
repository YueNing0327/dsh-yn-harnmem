// Called only on parse failure. Inspect the root delimiter, ignoring braces in strings.
function rootIsUnclosed(body) {
    const closers = [];
    let quoted = false;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (quoted && ch === '\\') i++;
        else if (ch === '"') quoted = !quoted;
        else if (!quoted) {
            if (ch === '{') closers.push('}');
            else if (ch === '[') closers.push(']');
            else if (ch === '}' || ch === ']') {
                if (closers.pop() !== ch || !closers.length) return false;
            }
        }
    }
    return closers.length > 0;
}

/** Slice away outer prose and Markdown fences without touching string literals. */
export function parseModelObject(text, finish) {
    if (finish != null && finish !== 'stop' && finish !== 'end')
        throw Error('truncated: model finish=' + finish);
    const body = typeof text === 'string' ? text : '';
    const start = body.indexOf('{');
    if (start < 0) throw Error('no-json: expected a JSON object');
    try {
        return JSON.parse(body.slice(start, body.lastIndexOf('}') + 1));
    } catch {
        if (rootIsUnclosed(body.slice(start))) throw Error('truncated: unclosed JSON object');
        throw Error('invalid-json: malformed JSON object');
    }
}
