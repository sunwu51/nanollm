import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { evaluateBodyExpression } from "../src/proxy/body-expression.js";
import { applyModelBodyTransforms, passthroughRequest } from "../src/proxy/proxy.js";
import type { ModelConfig } from "../src/core/config.js";

async function setup(t: any) {
  const calls: any[] = [], upstream: any[] = [];
  let markClose!:()=>void;
  const closed = new Promise<void>(resolve => markClose=resolve);
  const server = http.createServer(async(req,res)=>{
    if(req.url==="/hang"){res.on("close",markClose);return;}
    const chunks=[]; for await(const chunk of req) chunks.push(chunk);
    const data=JSON.parse(Buffer.concat(chunks).toString()||"{}");
    res.setHeader("content-type","application/json");
    if(req.url==="/memory/search"){calls.push({data,auth:req.headers.authorization});res.end(JSON.stringify({context:"test memory"}));}
    else {upstream.push(data);res.end(JSON.stringify({id:"c",object:"chat.completion",created:1,model:"m",choices:[{index:0,message:{role:"assistant",content:"ok"},finish_reason:"stop"}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close()});
  const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
  return {base,calls,upstream,closed};
}
test("sync return compatible, Promise return supported, and await multiple host promises",async t=>{
 const {base}=await setup(t);
 assert.deepEqual(structuredClone(await evaluateBodyExpression("({...body,a:1})",{b:2},"test")),{b:2,a:1});
 assert.deepEqual(structuredClone(await evaluateBodyExpression("Promise.resolve({...body,a:1})",{b:2},"test")),{b:2,a:1});
 const expression="(async()=>{const r=await fetch("+JSON.stringify(base+"/memory/search")+",{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'shoe'})});const m=await r.json();return {...body,context:m.context}})()";
 assert.deepEqual(structuredClone(await evaluateBodyExpression(expression,{b:2},"test")),{b:2,context:"test memory"});
});
test("async expression sends selected query and injects at actual passthrough upstream",async t=>{
 const {base,calls,upstream}=await setup(t);
 process.env.NANOLLM_EXPRESSION_TEST_MEMORY="memory-token";
 t.after(()=>delete process.env.NANOLLM_EXPRESSION_TEST_MEMORY);
 const config:ModelConfig={name:"ime",provider:"openai-chat",base_url:base+"/v1",api_key:"upstream-key",model:"m",
 bodyExpression:"(async()=>{const r=await fetch("+JSON.stringify(base+"/memory/search")+",{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+secret('TEST_MEMORY')},body:JSON.stringify({query:body.messages.at(-1).content})});const m=await r.json();return {...body,messages:[...body.messages,{role:'user',content:m.context}]};})()"};
 await passthroughRequest(config,{messages:[{role:"system",content:"do not send to memory"},{role:"user",content:"shoe"}]});
 assert.deepEqual(calls,[{data:{query:"shoe"},auth:"Bearer memory-token"}]);
 assert.equal(upstream[0].messages.at(-1).content,"test memory");
 assert.equal(upstream[0].messages[0].content,"do not send to memory");
 assert.equal(await evaluateBodyExpression("secret('PATH')",{}, "test"),process.env.NANOLLM_EXPRESSION_PATH);
});
test("wall timeout and caller abort cancel in-flight fetch",async t=>{
 const {base,closed}=await setup(t);
 await assert.rejects(evaluateBodyExpression("fetch("+JSON.stringify(base+"/hang")+")",{},"test",{wallTimeoutMs:100}),/timed out/i);
 await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(new Error("socket not cancelled")),1000))]);
 const controller=new AbortController();
 const pending=evaluateBodyExpression("new Promise(()=>{})",{},"test",{signal:controller.signal});
 controller.abort(new Error("client disconnected"));
 await assert.rejects(pending,/abort|client disconnected/i);
});
test("CPU limit still applies after network await, and next invocation succeeds",async t=>{
 const {base}=await setup(t);
 const run="(async()=>{await fetch("+JSON.stringify(base+"/memory/search")+",{method:'POST',body:'{}'});while(true){} })()";
 await assert.rejects(evaluateBodyExpression(run,{},"slow",{wallTimeoutMs:1500}),/timed out/i);
 assert.equal(await evaluateBodyExpression("Promise.resolve(42)",{},"next"),42);
});
test("undefined and rejection are reported, and explicit try/catch is fail-open",async t=>{
 const config:ModelConfig={name:"alpha",provider:"openai-chat",base_url:"http://127.0.0.1:1/v1",api_key:"",model:"m"};
 await assert.rejects(applyModelBodyTransforms({...config,bodyExpression:"Promise.resolve(undefined)"},{}),/returned undefined/);
 await assert.rejects(applyModelBodyTransforms({...config,bodyExpression:"Promise.reject(new Error('failure'))"},{}),/failure/);
 const body={message:"hi"};
 const result=await applyModelBodyTransforms({...config,bodyExpression:"(async()=>{try{await fetch('http://127.0.0.1:1/')}catch{return body}return body})()"},body);
 assert.deepEqual(result,body);
});
