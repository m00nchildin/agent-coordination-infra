import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { openConsole, type Sharing } from '../src/worker/console.js';

it('validates local shares, enforces tools-only and restores saved configuration', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-ui-'));
  fs.mkdirSync(path.join(storage, 'src'));
  let current: Sharing | undefined;
  let busy = false;
  const options = { nodeId:'mac', url:'ws://localhost', mode:'tools-only', port:0, storage, initial:[],
    status: () => ({online:true,busy}), apply:(s:Sharing) => () => { current=s; } };
  let panel = await openConsole(options);
  try {
    const host = '127.0.0.1:' + (panel.app.server.address() as import('node:net').AddressInfo).port;
    const headers = { host, 'x-worker-console':'1' };
    const repo = { repoId:'demo', rootDir:storage, allowedSubdirs:['src'] };
    const save = (sub='src', agents:string[]=[]) => panel.app.inject({ method:'POST',url:'/save',headers,
      payload:{repos:[{...repo,allowedSubdirs:[sub]}],agents} });
    const page = await panel.app.inject({ url:'/', headers });
    expect(() => new Function(page.body.split('<script>')[1].split('</script>')[0])).not.toThrow();
    expect((await panel.app.inject({url:'/state',headers:{host}})).statusCode).toBe(403);
    expect((await panel.app.inject({url:'/state',headers:{...headers,origin:'https://example.org'}})).statusCode).toBe(403);
    expect((await save('missing')).statusCode).toBe(400);
    expect((await save('..')).statusCode).toBe(400);
    expect((await save('src',['codex'])).statusCode).toBe(400);
    busy=true;
    expect((await save()).statusCode).toBe(409);
    expect(current).toBeUndefined();
    busy=false;
    expect((await save()).statusCode).toBe(200);
    expect(current).toEqual({repos:[repo],agents:[]});
    await panel.app.close();
    panel=await openConsole(options);
    expect(panel.state).toEqual(current);
  } finally {
    await panel.app.close();
    fs.rmSync(storage,{recursive:true,force:true});
  }
});
