import { randomBytes } from "node:crypto";
import { HubDB } from "../src/db.ts";
import { SegmentCut } from "../src/segment-cut.ts";
import { reserveRemoteDelete } from "../src/security-audit.ts";

self.onmessage = e => {
  const {file,secret,request,actor,preview,scene,key,now,signal} = e.data;
  const db = new HubDB(file,secret,{fileMustExist:true});
  try {
    let current: Buffer | undefined;
    const cut = new SegmentCut(db,{planKey:Buffer.from(key),now:() => now,authorize:() => "remote",
      mapped:() => scene,prepared:() => true,reserve:(a,n,t) => reserveRemoteDelete(db.db,a,n,t),
      keys:{hub:"lab",current:() => ({version:1,key:current = randomBytes(32)}),read:() => current}});
    const gate = new Int32Array(signal);
    postMessage("ready");
    Atomics.wait(gate,0,0,5000);
    postMessage(cut.commit(actor,request,preview.planMac,preview.cut));
  } finally { db.close(); }
};
