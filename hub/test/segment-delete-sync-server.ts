// Child receives synthetic secrets on stdin, never on the command line.
import { join } from "node:path";
import { readFileSync,writeFileSync,existsSync } from "node:fs";
import { HubDB } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import type { VerifiedScene } from "../src/segment-cut-plan.ts";

const input = JSON.parse(await Bun.stdin.text());
const db = new HubDB(input.file,input.secret,{fileMustExist:true});
const key = Buffer.from(input.mark,"hex");
const file = join(input.dir,"isolated-mailbox.json");
const credentials = new Map<string,string>(existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : []);
const save = () => writeFileSync(file, JSON.stringify([...credentials]),{mode:0o600});
const server = startServer({db,port:0,lanPort:input.port,token:input.token,agentToken:input.agent,
  settings:{dataDir:input.dir},deviceDeps:{
    name:"isolated",addresses:()=>["127.0.0.1"],
    keys:{read:()=>input.identity,write:()=>{throw Error("unexpected key change");}},
    relayKeys:{read:s=>credentials.get(s)??null,write:(s,v)=>{credentials.set(s,v);save();},remove:s=>{credentials.delete(s);save();}},
    segmentDeleteTestOnly:{
      planKey:Buffer.from(input.plan,"hex"),
      keys:{hub:input.hub,current:()=>({version:1,key}),read:v=>v===1 ? key : undefined},
      scene:input.injectScene ? (date,segment):VerifiedScene|undefined => {
        if (date !== input.date || segment !== input.segment) return;
        return input.mapping;
      } : undefined,
    },
  }});
console.log(JSON.stringify({origin:server.url.origin,pid:process.pid}));
process.on("SIGTERM",async () => {await server.stop(true);db.close();process.exit(0);});
