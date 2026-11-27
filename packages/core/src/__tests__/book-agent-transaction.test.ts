import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requirePool, queryStrict } from '../db/pool.js';
import { upsertAndBindBookProfile, getAgent, readBookAgentProfiles } from '../db/agent-store.js';

const enabled=Boolean(process.env.SKOOB_DATABASE_URL);
const uid=`a_transaction_${process.pid}`;
const bookId=`transaction-fixture-${process.pid}`;
(enabled?describe:describe.skip)('book profile transaction in the existing test schema',()=>{
  beforeAll(async()=>{
    const rows=await queryStrict<{schema:string}>('SELECT current_schema() AS schema',[]);
    expect(rows[0]?.schema).toBe('skoob_test');
  });
  afterAll(async()=>{await queryStrict('DELETE FROM agent WHERE uid = ANY($1::text[])',[[uid,`${uid}_rollback`]]);});
  it('commits the original UID and binding together and reads only requested book profiles',async()=>{
    const record=await upsertAndBindBookProfile({uid,name:'事务角色',origin:`book:${bookId}`,bookId,persona:'保留事实'});
    expect(record.uid).toBe(uid);
    expect(await readBookAgentProfiles(bookId,{uids:[uid],boundOnly:true})).toMatchObject([{uid,persona:'保留事实'}]);
    expect(await readBookAgentProfiles('foreign',{uids:[uid],boundOnly:true})).toEqual([]);
  });
  it('rolls back the profile and binding when paused before commit',async()=>{
    let checks=0;
    await expect(upsertAndBindBookProfile({uid:`${uid}_rollback`,name:'暂停角色',origin:`book:${bookId}`,bookId,
      assertActive:async()=>{if(++checks===4) throw new Error('paused before commit');}})).rejects.toThrow('paused before commit');
    expect(await getAgent(`${uid}_rollback`)).toBeNull();
    const {rows}=await requirePool().query('SELECT count(*)::int AS count FROM agent_book b JOIN agent a ON a.id=b.agent_id WHERE a.uid=$1',[`${uid}_rollback`]);
    expect(rows[0]?.count).toBe(0);
  });
});
