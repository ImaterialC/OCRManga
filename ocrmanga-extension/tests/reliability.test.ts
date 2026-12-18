import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { BackendApiClient } from "@background/api-client";
import { JobCoordinator } from "@background/job-coordinator";
import { ResultCacheDB } from "@background/cache-db";
import { createDefaultSettings, BACKEND_RESULT_MAX_BYTES } from "@shared/defaults";
import { loadJobLedger, mutateJobLedger } from "@shared/storage";
import { computeIdempotencyKey } from "@shared/hash";
import type { PortServerMessage } from "@shared/types";
import { makeMinimalPng } from "./fixture";

const png = makeMinimalPng();
const decodeValidator = async () => ({ width: 16, height: 16 });
const request = { type: "translate_request", requestId: "r", pageId: "p", epoch: 0,
  imageBase64: btoa(String.fromCharCode(...png)) } as const;
const reconnect = {type:"reconcile_page" as const, requestIds:["r"], pageId:"p", epoch:0};
const settings = {...createDefaultSettings(), lastModelFingerprint: "old"};
let fingerprint = "old";
let events: PortServerMessage[];
let cache: ResultCacheDB;
beforeEach(() => {
  const session: Record<string, unknown> = {};
  vi.stubGlobal("chrome", {storage:{session:{
    get: async (k: string) => ({[k]:structuredClone(session[k])}),
    set: async (v: object) => Object.assign(session,structuredClone(v)),
  }}});
  fingerprint = "old";
  events = [];
  cache = new ResultCacheDB({idbFactory:new IDBFactory(),decodeValidator});
});
afterEach(() => {cache.close(); vi.unstubAllGlobals(); vi.restoreAllMocks();});
function worker(handler:(path:string)=>Response, id="current") {
  const coord = new JobCoordinator({workerInstanceId:id, cacheDb:cache, decodeValidator,
    loadTokenFn:async()=>"fixture",loadSettingsFn:async()=>settings,
    fetchFn:async url => {
      const path = new URL(String(url)).pathname;
      if (path === "/health/details") return Response.json({model_fingerprint:fingerprint, sugoi:{provider:"local", verified:true, cache_identity_verified:true}});
      return handler(path);
    }});
  coord.registerPort(id,{postMessage:m=>events.push(m)},{tabId:1,frameId:0,origin:"https://example.org"});
  return coord;
}
function frame(code=0) {
  const bytes = code === 0 ? png : new TextEncoder().encode("failed");
  const data = new Uint8Array(5+bytes.length);
  data[0]=code;
  new DataView(data.buffer).setUint32(1,bytes.length,false);
  data.set(bytes,5);
  return new Response(data.buffer,{headers:{"X-Job-Id":"job","X-Model-Fingerprint":fingerprint}});
}
const terminal = () => events.filter(m=>m.type==="job_error" || m.type==="result_end");
const waitForTerminal = () => vi.waitFor(()=>expect(terminal()).toHaveLength(1),{interval:5,timeout:800});
it("does not repeat a lost POST when status is unavailable",async()=>{
  const calls:string[]=[];
  const c=worker(path=>{calls.push(path); if(path.startsWith("/translate")) throw Error("lost");
    return new Response(null,{status:503});});
  await c.handlePortMessage("current",request);
  await waitForTerminal();
  expect(calls.filter(p=>p.startsWith("/translate"))).toHaveLength(1);
  expect(calls[1]).toMatch(/^\/jobs\/by-key\//);
});
it("retrieves the existing job after a lost POST response",async()=>{
  const calls:string[]=[];
  const c=worker(path=>{calls.push(path); if(path.startsWith("/translate")) throw Error("lost");
    if(path.endsWith("/result")) return new Response(png.slice().buffer);
    return Response.json({job_id:"job",status:"completed",result_available:true});});
  await c.handlePortMessage("current",request);
  await waitForTerminal();
  expect(calls).toEqual(["/translate/with-form/image/stream",expect.stringMatching(/^\/jobs\/by-key\//),"/jobs/job/result"]);
  expect(terminal()[0].type).toBe("result_end");
});
it("reconnects to a running job on a new worker and delivers to the same client",async()=>{
  const key=await computeIdempotencyKey(png,settings.config,"old");
  await mutateJobLedger(l=>{l[key]={idempotencyKey:key,jobId:"job",subscriberId:"s",workerInstanceId:"dead",
    state:"running",endpointKind:"image",modelFingerprint:"old",configHash:"cfg",
    subscribers:[{...request,tabId:1,frameId:0,portId:"lost",detached:true}],
    createdAt:Date.now(),updatedAt:Date.now()};});
  const calls:string[]=[];
  const c=worker(path=>{calls.push(path);return path.endsWith("/stream")?frame():
    Response.json({job_id:"job",status:"running",idempotency_key:key,endpoint_kind:"image"});});
  await c.handlePortMessage("current",reconnect);
  await waitForTerminal();
  expect(calls).toEqual(["/jobs/job","/jobs/job/stream"]);
  expect(terminal()[0].type).toBe("result_end");
});
it("ends an unknown reconnect explicitly",async()=>{
  await worker(()=>frame()).handlePortMessage("current",reconnect);
  expect(terminal()[0]).toMatchObject({type:"job_error",error:{category:"INTERRUPTED"}});
});
it("joins an existing job while its cache write is pending",async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(r=>{release=r;});
  const put=vi.spyOn(cache,"put").mockImplementation(async()=>{await gate;return false;});
  const post=vi.fn(()=>frame());
  const c=worker(post);
  await c.handlePortMessage("current",request);
  await vi.waitFor(()=>expect(put).toHaveBeenCalled(),{interval:5});
  await c.handlePortMessage("current",{...request,requestId:"r2"});
  release();
  await vi.waitFor(()=>expect(terminal()).toHaveLength(2),{interval:5,timeout:400});
  expect(post).toHaveBeenCalledTimes(1);
  expect(Object.values(await loadJobLedger())[0].state).toBe("completed");
});
it("invalidates cache after a model change and reuses it for the same model",async()=>{
  const post=vi.fn(()=>frame());
  const c=worker(post);
  for(const [i,fp] of ["old","old","new"].entries()){
    events=[];fingerprint=fp;
    await c.handlePortMessage("current",{...request,requestId:String(i)});
    await waitForTerminal();
  }
  expect(post).toHaveBeenCalledTimes(2);
});
it.each([400,401,403,409,410,413,422])("does not retry HTTP %i",async status=>{
  const handler=vi.fn(()=>new Response(null,{status}));
  await worker(handler).handlePortMessage("current",request);
  await waitForTerminal();
  expect(terminal()[0]).toMatchObject({type:"job_error",error:{statusCode:status}});
  expect(handler).toHaveBeenCalledTimes(1);
});
it("treats HTTP 200 with status 2 as terminal failure",async()=>{
  const handler=vi.fn(()=>frame(2));
  await worker(handler).handlePortMessage("current",request);
  await waitForTerminal();
  expect(terminal()[0]).toMatchObject({type:"job_error",error:{category:"SERVER_FAILURE"}});
  expect(handler).toHaveBeenCalledTimes(1);
  expect((await cache.getStats()).entryCount).toBe(0);
});
it("rejects excess result length before reading its body",async()=>{
  const res = new Response(png.slice().buffer,{headers:{"Content-Length":String(BACKEND_RESULT_MAX_BYTES+1)}});
  const client = new BackendApiClient({fetchFn:async()=>res,decodeValidator});
  await expect(client.getJobResult(settings.backendUrl,"fixture","job")).rejects.toMatchObject({
    structured:{category:"MALFORMED_STREAM"}});
});
it("does not attach to a job with a different authoritative key",async()=>{
  const paths:string[]=[];
  const c=worker(path=>{
    paths.push(path);
    if(path.startsWith("/translate")) throw Error("lost");
    if(path.endsWith("/stream")) return frame();
    return Response.json({job_id:"job",status:"running",idempotency_key:"0".repeat(64)});
  });
  await c.handlePortMessage("current",request);
  await waitForTerminal();
  expect(terminal()[0]).toMatchObject({type:"job_error",error:{category:"CONFLICT"}});
  expect(paths).toHaveLength(2);
});
it("bounds terminal history without dropping a pending job",async()=>{
  await mutateJobLedger(l=>{
    for(let i=0;i<150;i++){
      const key=i.toString(16).padStart(64,"0");
      l[key]={idempotencyKey:key,jobId:"job",subscriberId:null,workerInstanceId:"dead",
        state:i===0?"running":"completed",endpointKind:"image",modelFingerprint:"old",configHash:"cfg",
        subscribers:[],createdAt:Date.now(),updatedAt:Date.now()};
    }
  });
  const rows=Object.values(await loadJobLedger());
  expect(rows.length).toBe(129);
  expect(rows.some(r=>r.state==="running")).toBe(true);
});

it("moves a rejected request to the fresh fingerprint once, including its subscribers", async () => {
  let calls = 0;
  const c = worker(() => {
    if (++calls === 1) {
      fingerprint = "new";
      return Response.json({detail:{code:"model_fingerprint_mismatch", message:"changed"}},{status:409});
    }
    return frame();
  });
  await c.handlePortMessage("current", request);
  await waitForTerminal();
  const key = await computeIdempotencyKey(png, settings.config, "new");
  expect(calls).toBe(2);
  expect(terminal()[0].type).toBe("result_end");
  expect(Object.keys(await loadJobLedger())).toEqual([key]);
  expect(await cache.get(key)).toEqual(png);
});

it("stops if the refreshed identity changes again", async () => {
  let calls = 0;
  const c = worker(() => {
    fingerprint = "change" + ++calls;
    return Response.json({detail:{code:"model_fingerprint_mismatch", message:"changed"}},{status:409});
  });
  await c.handlePortMessage("current",request);
  await waitForTerminal();
  expect(calls).toBe(2);
  expect(terminal()[0].type).toBe("job_error");
});

it("does not serve a cached image if the provider status is absent", async () => {
  const c = worker(() => frame());
  await c.handlePortMessage("current",request);
  await waitForTerminal();
  events = [];
  vi.spyOn(BackendApiClient.prototype,"getHealthDetails").mockResolvedValue({
    model_fingerprint: "old",
  } as Awaited<ReturnType<BackendApiClient["getHealthDetails"]>>);
  await c.handlePortMessage("current",{...request, requestId:"again"});
  await waitForTerminal();
  expect(terminal()[0].type).toBe("job_error");
});
