import {beforeEach,expect,it,vi} from "vitest";
import type {Context} from "hono";
const mocks=vi.hoisted(()=>({query:vi.fn(),user:vi.fn(),book:vi.fn(),identity:vi.fn()}));
vi.mock("@skoob/core/db",async original=>({...await original<object>(),queryStrict:mocks.query,readUser:mocks.user,canWriteBook:mocks.book}));
vi.mock("./auth-context.js",async original=>({...await original<object>(),identityOf:mocks.identity}));
import {canEditAgentForUser,canEditResource} from "./resource-access.js";
beforeEach(()=>{vi.clearAllMocks();mocks.query.mockResolvedValue([]);mocks.user.mockResolvedValue({role:"user"});mocks.book.mockResolvedValue(false);mocks.identity.mockResolvedValue({userId:"owner",user:{role:"user"}});});
it("uses the same original owner rule for HTTP and background edits without treating read access as write access",async()=>{
  mocks.query.mockResolvedValue([{owner_user_id:"owner",origin:"user"}]);
  expect(await canEditAgentForUser("agent-a","owner")).toBe(true);
  expect(await canEditResource({} as Context,"agent","agent-a")).toBe(true);
  expect(mocks.user).toHaveBeenCalledOnce();
  expect(await canEditAgentForUser("agent-a","reader")).toBe(false);
  mocks.query.mockResolvedValue([{owner_user_id:null,origin:"public-template"}]);
  expect(await canEditAgentForUser("agent-a","reader")).toBe(false);
});
it("checks administrator status against the stored user for a durable run and reuses the verified HTTP role",async()=>{
  mocks.user.mockResolvedValue({role:"admin"});
  expect(await canEditAgentForUser("agent-a","admin")).toBe(true);expect(mocks.query).not.toHaveBeenCalled();
  mocks.user.mockClear();mocks.identity.mockResolvedValue({userId:"admin",user:{role:"admin"}});
  expect(await canEditResource({} as Context,"agent","agent-a")).toBe(true);expect(mocks.user).not.toHaveBeenCalled();
});
it("allows original book writers for an ownerless Agent but preserves an explicit foreign owner",async()=>{
  mocks.query.mockResolvedValue([{owner_user_id:null,origin:"book:novel-a"}]);mocks.book.mockResolvedValue(true);
  expect(await canEditAgentForUser("agent-a","coauthor")).toBe(true);expect(mocks.book).toHaveBeenCalledWith("novel-a","coauthor");
  mocks.book.mockClear();mocks.query.mockResolvedValue([{owner_user_id:"another-owner",origin:"book:novel-a"}]);
  expect(await canEditAgentForUser("agent-a","coauthor")).toBe(false);expect(mocks.book).not.toHaveBeenCalled();
});
it("keeps a missing or non-writable book Agent uneditable through both callers",async()=>{
  expect(await canEditAgentForUser("missing","owner")).toBe(false);
  mocks.query.mockResolvedValue([{owner_user_id:null,origin:"book:novel-a"}]);
  expect(await canEditResource({} as Context,"agent","agent-a")).toBe(false);expect(mocks.book).toHaveBeenCalledWith("novel-a","owner");
});
