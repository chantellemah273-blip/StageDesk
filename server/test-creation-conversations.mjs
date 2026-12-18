import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createGateway } from './server.mjs';
import { AssetIndex } from './assets.mjs';

test('persistent creation conversations: legacy, A/B isolation, batch, rename, safe deletion and restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creation-conversations-'));
  const options = {port:0,dbFile:path.join(dir,'state.sqlite'),runDir:path.join(dir,'runs'),live:false,qwenMode:'offline'};
  new AssetIndex(options.dbFile).close();
  let gateway = createGateway(options);
  await gateway.listen();
  let base = `http://127.0.0.1:${gateway.server.address().port}`;
  const req = async (method, route, body, status=200) => {
    const response = await fetch(base+route,{method,headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    const data = await response.json();
    assert.equal(response.status,status,JSON.stringify(data)); return data;
  };
  let index;
  try {
    const ws = (await req('POST','/api/workspaces',{name:'Conversation acceptance'},201)).workspace.workspace_id;
    const other = (await req('POST','/api/workspaces',{name:'Other'},201)).workspace.workspace_id;
    index = new AssetIndex(options.dbFile);
    index.recordJob({job_id:'legacy',tool:'generate_image',request_payload:{prompt:'original',request_snapshot:{user_prompt:'original'}}});
    index.updateJob('legacy',{state:'completed',output_asset_ids:['legacy-image']});
    gateway.store.addActiveJob(ws,'legacy');
    const submit = async (args, ctx) => {
      const id=randomUUID();
      index.recordJob({job_id:id,tool:'generate_image',request_payload:args});
      index.updateJob(id,{state:'completed',output_asset_ids:['kept-image']});
      return {job_id:id,status:'completed'};
    };
    gateway.aigcSvc.call=(_tool,args,ctx)=>submit(args,ctx);
    gateway.aigcSvc.generate=submit;
    const list=()=>req('GET',`/api/creation-conversations?workspace_id=${ws}`);
    const first=(await list()).conversations;
    assert.equal(first.length,1); assert.equal(first[0].title,'默认创作'); assert.deepEqual(first[0].job_ids,['legacy']);
    const a=(await req('POST','/api/creation-conversations',{workspace_id:ws},201)).conversation;
    assert.deepEqual(a.job_ids, []);
    const b=(await req('POST','/api/creation-conversations',{workspace_id:ws},201)).conversation;
    const job=async(id,prompt,count=1)=>req('POST','/api/jobs',{workspace_id:ws,conversation_id:id,tool:'generate_image',input:{prompt,user_prompt:prompt,count,model_id:'qwen21_stock_t2i'}},202);
    const aj=await job(a.conversation_id,'一位东方修仙女子，站在云海');
    const bj=await job(b.conversation_id,'夜城',2);
    const jobs=async id=>(await req('GET',`/api/jobs?workspace_id=${ws}&conversation_id=${id}&limit=100`)).jobs;
    assert.deepEqual((await jobs(a.conversation_id)).map(j=>j.job_id),[aj.job_id]);
    assert.equal((await jobs(b.conversation_id)).length,2);
    assert.equal((await list()).conversations.find(c=>c.conversation_id===a.conversation_id).title,'东方修仙女子');
    const snapshot=JSON.stringify(index.getJob('legacy').request_payload);
    await req('PATCH',`/api/creation-conversations/${b.conversation_id}`,{workspace_id:other,title:'foreign'},404);
    await job(a.conversation_id,'第二次创作');
    assert.equal((await list()).conversations.find(c=>c.conversation_id===a.conversation_id).title,'东方修仙女子');
    await req('PATCH',`/api/creation-conversations/${b.conversation_id}`,{workspace_id:ws,title:'重命名 B'});
    // A real asset row and file must remain untouched when deleting the conversation.
    const file=path.join(dir,'kept.png'); fs.writeFileSync(file,'asset-bytes');
    index.db.prepare('INSERT INTO assets(asset_id,name,type,path,path_key) VALUES(?,?,?,?,?)').run('kept-image','kept.png','image',file,file.toLowerCase());
    index.close();
    await gateway.shutdown(); gateway=createGateway(options); await gateway.listen(); base=`http://127.0.0.1:${gateway.server.address().port}`;
    assert.equal((await list()).conversations.find(c=>c.conversation_id===b.conversation_id).title,'重命名 B');
    assert.equal((await jobs(a.conversation_id)).length,2);
    await req('DELETE',`/api/creation-conversations/${b.conversation_id}`,{workspace_id:ws});
    assert.ok(!(await list()).conversations.some(c=>c.conversation_id===b.conversation_id));
    assert.equal((await jobs(a.conversation_id)).length,2);
    const after=new AssetIndex(options.dbFile);
    assert.ok(after.db.prepare('SELECT 1 FROM assets WHERE asset_id=?').get('kept-image'));
    assert.ok(after.getJob(bj.jobs[0].job_id));
    assert.equal(JSON.stringify(after.getJob('legacy').request_payload),snapshot);
    assert.equal(fs.readFileSync(file,'utf8'),'asset-bytes');
    after.close();
    await req('POST','/api/jobs',{workspace_id:ws,conversation_id:b.conversation_id,tool:'generate_image',input:{prompt:'deleted'}},404);
    assert.deepEqual((await jobs(first[0].conversation_id)).map(j=>j.job_id),['legacy']);
    await req('DELETE',`/api/creation-conversations/${first[0].conversation_id}`,{workspace_id:ws});
    const newDefault=(await list()).conversations.find(c=>c.is_default);
    assert.equal(newDefault, undefined, 'deleting default must return to portal, not recreate a project');
  } finally {
    try { index?.close(); } catch {}
    await gateway.shutdown();
    try { fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}); } catch {}
  }
});
