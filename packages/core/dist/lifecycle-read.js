import { sharedRecords } from './shared-layer.js';

// Return only a private record. The overlay is evidence for an error, never a write destination.
export async function lifecycleRecord(engine, id) {
    let shared;
    try {
        const local = await engine.store.findRecord(id, true);
        if (local) return local;
        shared = sharedRecords(engine.config.sharedDir, true).some(record => record.id === id);
    } catch (cause) {
        throw storageReadError(id, cause);
    }
    if (shared) {
        throw Object.assign(Error('shared_record_read_only: shared 记录当前不支持 retire/forget，需人工处理'), {code:'shared_record_read_only'});
    }
    return null;
}

export function storageReadError(id, cause) {
    return Object.assign(Error('storage_io_error: ' + id + ': ' + cause.message, {cause}), {code:'storage_io_error'});
}
