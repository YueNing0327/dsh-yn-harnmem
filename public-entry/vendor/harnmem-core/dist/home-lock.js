import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { createHash } from 'node:crypto';
const ownership = new AsyncLocalStorage();
export async function exclusive(store, fn, recover = true) {
    if (store.readOnly) return fn();
    const home = await fs.realpath(store.home);
    const key = createHash('sha256').update(process.platform==='win32' ? home.toLowerCase() : home).digest('hex').slice(0,32);
    const held = ownership.getStore();
    if (held?.active && held.key === key) return fn();
    const address = process.platform==='win32' ? '\\\\.\\pipe\\harnmem-'+key : '/tmp/harnmem-'+key+'.sock';
    // Linux abstract sockets disappear with the owner, like Windows named pipes.
    const name = process.platform==='linux' ? '\0harnmem-'+key : address;
    const server = net.createServer(socket=>socket.end());
    const end = Date.now()+15000;
    for (;;) {
        try { await new Promise((yes,no)=>{server.once('error',no);server.listen(name,()=>{server.off('error',no);yes();});});break; }
        catch (err) { server.removeAllListeners('listening');if(err.code!=='EADDRINUSE'||Date.now()>=end) throw err;await new Promise(r=>setTimeout(r,30)); }
    }
    const token = {key, active:true};
    try {
        return await ownership.run(token, async () => {
            const { recoverLocked } = await import('./generation.js');
            if (recover) await recoverLocked(store);
            return fn();
        });
    } finally { token.active = false; await new Promise(r => server.close(r)); }
}
