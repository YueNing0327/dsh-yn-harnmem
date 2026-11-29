import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
// Caller holds the private home lock. A content-addressed backup survives retries.
export async function archiveExpiredTrash(store, now, days) {
    if (store.readOnly || !Number.isFinite(days) || days < 0) return;
    let entries;
    try { entries = await fs.readdir(store.trashDir, {withFileTypes:true}); }
    catch (err) { if (err.code==='ENOENT') return; throw err; }
    for (const entry of entries) {
        const m = /^(\d{4})(\d{2})(\d{2})-(mem_[a-zA-Z0-9_-]+)\.md$/.exec(entry.name);
        if (!entry.isFile() || !m) continue;
        // Date-only trash names give no precise time: allow the entire last day.
        const nextDay = new Date(+m[1], +m[2]-1, +m[3]+1).getTime();
        if (now < nextDay + days*86400000) continue;
        const source=join(store.trashDir,entry.name), bytes=await fs.readFile(source);
        const sha=createHash('sha256').update(bytes).digest('hex');
        const dir=store.path('archive','trash'), name=sha+'-'+entry.name;
        await fs.mkdir(dir,{recursive:true});
        const backup=join(dir,name);
        try { await fs.copyFile(source,backup,fs.constants.COPYFILE_EXCL); }
        catch(err){if(err.code!=='EEXIST')throw err;}
        if(!(await fs.readFile(backup)).equals(bytes))throw Error('trash backup verification failed: '+entry.name);
        // Write-ahead maintenance receipt: failure leaves the original in trash.
        await fs.appendFile(store.path('state','maintenance.jsonl'),JSON.stringify({kind:'trash_expiry',ts:now,id:m[4],source:entry.name,backup:'archive/trash/'+name,sha256:sha})+'\n',{mode:0o600});
        await fs.unlink(source); // Only after backup verification and maintenance receipt.
    }
}
