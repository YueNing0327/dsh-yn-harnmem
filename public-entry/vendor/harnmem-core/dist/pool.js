const ruleTags = new Set(['规程','规则','约定','纪律']);
export function poolOf({pool, tags = []}) {
    if (pool === 'profile') return 'profile';
    return pool === 'rule' || tags.some(tag => ruleTags.has(tag)) ? 'rule' : 'profile';
}
export function validatePool(pool) {
    if (pool !== undefined && pool !== 'rule' && pool !== 'profile') throw Error('invalid memory pool');
}
