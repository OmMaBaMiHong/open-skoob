import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { GeneralExpertTeamTools } from "./general-agent/expert-team-tools.js";
import { productionReferenceContext, readBookProductionReferences } from "./book-production-references.js";

it("keeps selected references on the created book and never mixes another book's selection", async () => {
  const a = `reference-${randomUUID()}`, b = `reference-${randomUUID()}`;
  await queryStrict("INSERT INTO book(slug,title,config) VALUES ($1,'融合测试', $2::jsonb),($3,'另一作品',$4::jsonb)",
    [a, JSON.stringify({referenceBookIds:['mother','graph-only','mother']}), b, JSON.stringify({referenceBookIds:['other']})]);
  expect(await readBookProductionReferences(a)).toEqual(['mother','graph-only']);
  expect(await readBookProductionReferences(b)).toEqual(['other']);
});

it("loads the selected index first and only requests summary pages for foundation", async () => {
  const calls: string[] = [];
  const execute = vi.fn(async (_id: string, args: {bookId:string;kind:string}) => { calls.push(args.kind); return {details:{bookId:args.bookId,kind:args.kind,items:[],nextOffset:null}}; });
  const experts = { context: vi.fn(async (_owner: string, ref: {id:string}) => { calls.push('index'); return {bookId:ref.id,title:'仙逆',totalChapters:1492}; }),
    capabilities: () => [{tool:{name:'read_book_assets',execute}}] } as unknown as GeneralExpertTeamTools;
  expect(await productionReferenceContext('owner',['selected','selected'],experts)).toContain('1492');
  expect(calls).toEqual(['index']); expect(execute).not.toHaveBeenCalled();
  calls.length=0;
  await productionReferenceContext('owner',['selected'],experts,true);
  expect(calls).toEqual(['index','opening','outlines']);
  expect(execute).toHaveBeenCalledWith(expect.any(String), {bookId:'selected',kind:'outlines',offset:0});
});

it("allows a readable graph with assets before its expert roster is generated, preserving ownership", async () => {
  const id=`reference-${randomUUID()}`;
  await queryStrict("INSERT INTO asset(type,slug,graph_id,title,creator_user_id,visibility) VALUES('book',$1,$1,'已拆部分的作品','reference-owner','private')",[id]);
  const experts=new GeneralExpertTeamTools(async()=>({executeRead:async()=>[]}));
  expect(await experts.context('reference-owner',{kind:'book-team',id})).toMatchObject({title:'已拆部分的作品',totalMembers:0,members:[]});
  await expect(experts.context('another-owner',{kind:'book-team',id})).rejects.toBeDefined();
});
