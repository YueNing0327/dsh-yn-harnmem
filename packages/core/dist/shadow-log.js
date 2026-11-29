import {appendFile,mkdir,open,rename,stat,writeFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {dirname} from 'node:path';
import {exclusive} from './home-lock.js';
export const SEGMENT_BYTES=4*1024*1024;
// Two fixed segments. Serialize rotation across engines and processes in this workspace.
export async function appendShadowRows(file,rows){
    if(!rows.length)return;
    const dir=dirname(file);await mkdir(dir,{recursive:true});
    await exclusive({home:dir},async()=>{
        let size=0;try{size=(await stat(file)).size;}catch(err){if(err.code!=='ENOENT')throw err;}
        for(const row of rows){const line=JSON.stringify(row)+'\n',bytes=Buffer.byteLength(line);
            if(bytes>16384)continue;
            if(size+bytes>SEGMENT_BYTES){
                if(size>SEGMENT_BYTES){
                    // Migrate a legacy oversized segment. Retain the newest complete lines.
                    const handle=await open(file,'r');const tail=Buffer.alloc(SEGMENT_BYTES);
                    let n;try{({bytesRead:n}=await handle.read(tail,0,tail.length,size-tail.length));}finally{await handle.close();}
                    const end=tail.subarray(0,n),cut=end.indexOf(10);
                    await writeFile(file+'.1',cut<0?Buffer.alloc(0):end.subarray(cut+1),{mode:0o600});
                    await writeFile(file,'');
                }else await rename(file,file+'.1');
                size=0;
            }
            await appendFile(file,line,{mode:0o600});size+=bytes;
        }
    },false);
}
export async function* windowRows(file,since){
    for(const part of [file+'.1',file]){
        let size;try{size=(await stat(part)).size;}catch(err){if(err.code==='ENOENT')continue;throw err;}
        if(!size)continue;
        // A legacy unbounded segment is read only from its most recent bounded tail.
        const start=Math.max(0,size-SEGMENT_BYTES);let partial=start>0;
        const stream=createReadStream(part,{start,end:size-1,encoding:'utf8'});
        const lines=createInterface({input:stream,crlfDelay:Infinity});
        try{for await(const line of lines){if(partial){partial=false;continue;}if(line.length>16384)continue;
            let row;try{row=JSON.parse(line);}catch{continue;}
            if(row?.kind==='search' && Date.parse(row.ts)>=since || row?.kind==='adoption' && (!row.ts || Date.parse(row.ts)>=since))yield row;
        }}finally{lines.close();stream.destroy();}
    }
}
