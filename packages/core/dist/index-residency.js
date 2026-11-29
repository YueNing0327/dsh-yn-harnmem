// One LRU budget for all engine instances using this core module. Engines keep
// distinct entries (usage/config and writable lifecycle remain engine-local).
const MAX_ENTRIES = 16;
// Hard ceiling for retained weights (not process RSS).
const MAX_WEIGHT = 768 * 1024 * 1024;
const resident = new Set();
let weight = 0;
let rejected = 0, evicted = 0;
export function residencyStats() {
    return {entries: resident.size, weight, rejected, evicted, maxWeight: MAX_WEIGHT};
}

// Admission units estimate retained JS storage, not process RSS or temporary
// cold-build memory. Account for the lexical maps, term strings and document metadata.
function indexWeight(index) {
    let bytes = 1024 + index.docs.length * 256;
    for (const [term, posting] of index.postings) bytes += 128 + 2 * term.length + 48 * posting.size;
    for (const terms of index.docTerms) {
        bytes += 32 + 8 * terms.length;
        for (const term of terms) bytes += 16 + 2 * term.length;
    }
    for (const doc of index.docs) bytes += 2 * JSON.stringify(doc).length;
    return bytes;
}
function remove(entry) {
    resident.delete(entry);
    entry.owner.delete(entry.dir);
    weight -= entry.weight;
}
export function dropEntry(owner, dir) {
    const entry = owner.get(dir);
    if (entry) remove(entry);
}
export function clearEntries(owner) {
    for (const entry of owner.values()) remove(entry);
}
export function touchEntry(entry) {
    resident.delete(entry);
    resident.add(entry);
}
export function retainEntry(owner, dir, data) {
    const cost = indexWeight(data.index);
    if (cost > MAX_WEIGHT) { rejected++; return { bytes: cost, limit: MAX_WEIGHT }; }
    const old = owner.get(dir);
    if (old) remove(old);
    while (resident.size >= MAX_ENTRIES || weight + cost > MAX_WEIGHT) {
        remove(resident.values().next().value);
        evicted++;
    }
    const entry = { ...data, owner, dir, weight: cost };
    owner.set(dir, entry);
    resident.add(entry);
    weight += cost;
}
