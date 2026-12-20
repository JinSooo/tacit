import { afterAll, expect, test } from "bun:test";

if (process.env.TACIT_WINDOWS_REPORT_TEST === "1") {
  await registerReportTest();
} else {
  // Other window tests replace the shared API module and DOM. Exercise this bridge in a fresh process.
  test("Windows previews a diagnostic case from the Hub before sharing", () => {
    const child = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, TACIT_WINDOWS_REPORT_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  });
}

async function registerReportTest() {
  const http = { fetch, Request, Response, Headers };
  const { byText, click, removeDom, render, settle } = await import("../testing");
  const { act } = await import("react");
  Object.assign(globalThis, http);
  const { mockIPC, clearMocks } = await import("@tauri-apps/api/mocks");
  const global = globalThis as typeof globalThis & { isTauri?: boolean };
  global.isTauri = true;
  const { OperationReport } = await import("./OperationReport");
  const { createHandler } = await import("../../../hub/src/server.ts");
  const { setup } = await import("../../../hub/test/helpers.ts");
  afterAll(async () => { clearMocks(); delete global.isTauri; await removeDom(); });

  test("a missing trace stays unknown and a rejected upload is readable without its original body", async () => {
    const ctx = setup();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handler(request) });
    const handler = createHandler({ db:ctx.db, token:ctx.config.token, port:server.port! });
    function request(path: string, method: string, body?: unknown) {
      return fetch(new URL(path, server.url), {
        method, headers:{ authorization:"Bearer " + ctx.config.token, "content-type":"application/json" },
        body:body === undefined ? undefined : JSON.stringify(body),
      });
    }
    mockIPC(async (_command, raw) => {
      const { path, method, body, query } = raw as {path:string;method:string;body?:unknown;query:Record<string,string>};
      expect(query.backend_generation).toBe("4");
      const result = await request(path,method,body);
      return {status:result.status,body:await result.json()};
    });
    async function preview(check: (container: HTMLElement, json: string) => void, prepare?: (container: HTMLElement) => Promise<void>) {
      const view = await render(<OperationReport lang="en" generation={4} close={() => {}} />);
      try {
        expect(byText(view.container,"button","Copy report")).toBeUndefined();
        if (prepare) await prepare(view.container);
        await click(byText(view.container,"button","Generate report"));
        for (let i = 0; i < 100 && !view.container.querySelector("pre"); i++) await settle(10);
        expect(view.container.querySelector("[role=alert]")?.textContent).toBeUndefined();
        const json = view.container.querySelector("pre")!.textContent!;
        expect(byText(view.container,"button","Copy report")).toBeDefined();
        const identifier = view.container.querySelector("code")!;
        expect(identifier.getAttribute("aria-label")).toBe(`Report ID ${identifier.textContent}`);
        check(view.container,json);
      } finally { await view.unmount(); }
    }
    try {
      await preview((container,json) => {
        expect(JSON.parse(json).summary).toMatchObject({trace_count:0,incomplete:true,failures:[]});
        expect(container.textContent).toContain("The cause is unknown.");
      });
      const ingest = await request("/v1/ingest", "POST", {device:"win-abcd2345",records:[{body:"private synthetic memo"}]});
      expect((await ingest.json()).rejected).toHaveLength(1);
      await preview((container,json) => {
        expect(JSON.parse(json)).toMatchObject({schema:"tacit.diagnostic.v1",summary:{failures:[{operation:"ingest",error_code:"invalid_input"}]}});
        expect(byText(container,"summary","Operation history")).toBeDefined();
        expect(byText(container,"p","Invalid input")).toBeDefined();
        expect(json).not.toContain("private synthetic memo");
      });
      const at = Date.now()-50;
      const events = ["intent","accepted","attempt","error","attempt","result"].map((phase,i) => ({
        trace_key:"bc".repeat(16),operation:"sync.upload",seq:i+1,at_ms:at+i,phase,
        outcome:i === 3 ? "failed" : i === 5 ? "succeeded" : "running",
        attrs:i === 3 ? {error_code:"network",retryable:true} : {},
      }));
      const batch = await request("/v1/operations/publish","POST",{device:"windows",events});
      expect(await batch.json()).toEqual({accepted:6,gaps:0});
      await preview((container,json) => {
        const summary = JSON.parse(json).summary;
        expect(summary).toMatchObject({trace_count:2,incomplete:false,failures:[{operation:"ingest"}]});
        expect(container.textContent).toContain("Upload records");
        expect(container.textContent).toContain("Network unavailable");
        expect(json).not.toContain(events[0]!.trace_key);
      });
      const end = Math.floor(Date.now()/60_000)*60_000;
      const samples = [end-75*60_000,end-5*60_000].map((at_ms,i) => ({
        operation:"capture.state",trace_key:(i ? "ca" : "cb").repeat(16),seq:1,phase:"result",outcome:"succeeded",at_ms,
        attrs:{control:"pause",target:"collector",value:i ? "resumed" : "paused"},
      }));
      expect((await request("/v1/operations/publish","POST",{device:"windows",events:samples})).status).toBe(200);
      await preview((container,json) => {
        expect(JSON.parse(json)).toMatchObject({category:"capture",capture_history:{
          before:[{value:"paused"}],during:[{value:"resumed"}],
        }});
        expect(container.textContent).toContain("Last observed before the range");
        expect(container.textContent).toContain("Not paused");
        expect(container.textContent).not.toContain("The cause is unknown.");
      }, async container => {
        for (const [id,value] of [["report-category","capture"],["report-range","0"]]) {
          const select = container.querySelector<HTMLSelectElement>("#"+id)!;
          await act(async () => { select.value = value!; select.dispatchEvent(new Event("change",{bubbles:true})); });
        }
        expect(container.querySelector<HTMLInputElement>("#report-from")?.value).toBeTruthy();
      });
    } finally { await server.stop(true); ctx.cleanup(); }
  });
}
