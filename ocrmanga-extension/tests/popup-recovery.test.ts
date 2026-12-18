// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import html from "../src/popup/popup.html?raw";
import { createDefaultSettings } from "@shared/defaults";

const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const initial = { settings: createDefaultSettings(), hasToken: false, extensionOrigin: "chrome-extension://"+"a".repeat(32), activeLedgerCount:0 };
const online = { ...initial, health:{status:"ok",auth_required:true} };
const ready = { ...online, hasToken:true, healthDetails:{status:"ok", worker:{alive:true},
  sugoi:{provider:"sugoi_toolkit", verified:true, cache_identity_verified:true, can_start:false} } };
const executeScript = vi.fn();
async function mount(...responses: object[]) {
  document.body.innerHTML = new DOMParser().parseFromString(html,"text/html").body.innerHTML;
  const sendMessage = vi.fn(async () => responses.shift());
  vi.stubGlobal("chrome", {
    runtime: { sendMessage },
    permissions:{contains:async()=>true},
    tabs:{query:async()=>[{id:17,url:"https://reader.example.org/chapter"}]},
    scripting:{executeScript},
  });
  vi.spyOn(window,"close").mockImplementation(()=>{});
  await import("../src/popup/popup");
  await vi.waitFor(()=>expect(button("tab-origin-label").textContent).toContain("Granted"));
}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.resetModules();executeScript.mockClear();});
it("shows the pairing error instead of accessing missing settings", async()=>{
  await mount(online, {ok:false,error:"Invalid token"});
  (button("api-token") as unknown as HTMLInputElement).value="invalid";
  button("pair-btn").click();
  await vi.waitFor(()=>expect(button("status-banner").textContent).toBe("Invalid token"));
  expect(button("sugoi-test-btn").disabled).toBe(true);
});
it("refreshes after startup, enables a test after pairing, and injects only on click", async()=>{
  await mount({...initial,error:"Failed to fetch"},online,ready);
  expect(button("pick-hint").textContent).toContain("start_translator.bat");
  button("refresh-btn").click();
  await vi.waitFor(()=>expect(button("status-banner").textContent).toContain("reachable"));
  expect(button("sugoi-test-btn").disabled).toBe(true);
  (document.getElementById("api-token") as HTMLInputElement).value="fixture";
  button("pair-btn").click();
  await vi.waitFor(()=>expect(button("sugoi-test-btn").disabled).toBe(false));
  expect(executeScript).not.toHaveBeenCalled();
  button("pick-btn").click();
  await vi.waitFor(()=>expect(executeScript).toHaveBeenCalledWith({target:{tabId:17},files:["content/picker.js"]}));
});
it("keeps Test available for offline Sugoi but blocks start and image translation",async()=>{
  await mount(ready, {ok:false,error:"Provider unavailable",sugoiTestResult:{ok:false,status:{provider:"sugoi_toolkit",verified:false,can_start:false}}});
  button("sugoi-test-btn").click();
  await vi.waitFor(()=>expect(button("status-banner").textContent).toBe("Provider unavailable"));
  expect(button("pick-btn").disabled).toBe(true);
  expect(button("sugoi-start-btn").disabled).toBe(true);
  expect(button("sugoi-test-btn").disabled).toBe(false);
});
