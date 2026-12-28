import test from 'node:test';
import assert from 'node:assert/strict';
import { Provider } from '../server/provider.mjs';
import { startMock } from './mock-provider.mjs';
import { researchContext, researchResult } from '../server/research.mjs';
import { profileSchema } from '../server/schema.mjs';

test('OpenAI 搜索自动识别两种协议，代理别名可覆盖，管理密钥不进入模型接口', async t => {
  const mock = await startMock();
  t.after(mock.close);
  const provider = new Provider();
  const profile = { baseUrl:mock.baseUrl, authMode:'management', apiKey:'management-test' };
  for (const [model, researchMode, expected] of [
    ['gpt-5', 'auto', 'responses'], ['gpt-5-search-api', 'auto', 'chat'],
    ['proxy/alias', 'responses', 'responses'], ['custom', 'chat', 'chat'],
  ]) {
    const result = await provider.research({ ...profile, model, researchMode }, '测试背景');
    const { path, body, authorization } = mock.calls.at(-1);
    assert.equal(authorization,'Bearer business-test');
    assert.equal(body.model,model);
    assert.equal(body.stream,false);
    assert.equal(result.evidence,'openai-' + expected);
    assert.equal(result.sources[0].url,'https://example.com/history');
    assert.equal(result.citations[0].end,result.notes.length);
    if (expected === 'responses') {
      assert.equal(path,'/v1/responses');
      assert.deepEqual(body.tools,[{type:'web_search'}]);
      assert.equal(body.tool_choice,'required');
      assert.equal(body.store,false);
      assert.equal(body.input,'测试背景');
    } else {
      assert.equal(path,'/v1/chat/completions');
      assert.deepEqual(body.web_search_options,{});
      assert.match(body.messages[0].content,/测试背景/);
    }
  }
  assert.equal(mock.calls.length,5);
  assert.throws(()=>profileSchema.parse({...profile,name:'test',model:'gpt-5',researchMode:'invalid'}));
});

const call = {type:'web_search_call',status:'completed',action:{type:'search',queries:['史料','史料']}};
const citation = {type:'url_citation',url:'https://example.com/doc',title:'文献',start_index:0,end_index:2};
const part = {type:'output_text',text:'记载。',annotations:[citation]};
const message = {type:'message',role:'assistant',content:[part]};
test('Responses 多段引文位置、搜索词和来源去重，未知协议链接丢弃',()=>{
  const r=researchResult('responses',{output:[call,{...message,content:[part,{...part,annotations:[citation,{...citation,url:'data:text/plain,unsafe'}]}]}]});
  assert.deepEqual(r.queries,['史料']);
  assert.deepEqual(r.citations.map(c=>c.end),[2,6]);
  assert.equal(r.sources.length,1);
  assert.equal(r.notes,'记载。\n记载。');
});
test('未完成的搜索、无引文、无正文、工具回显和不安全的网址均不能通过检测',()=>{
  for(const output of [
    [message], [{...call,status:'failed'},message], [call,{...message,status:'incomplete'}],
    [call,{...message,content:[{...part,annotations:[]}]}],
    [call,{...message,content:[{...part,text:' '}]}],
    [call,{...message,content:[{...part,annotations:[{...citation,url:'javascript:alert(1)'}]}]}],
  ]) assert.throws(()=>researchResult('responses',{tools:[{type:'web_search'}],output}),/未返回有效搜索证据/);
  assert.throws(()=>researchResult('responses',{status:'incomplete',output:[call,message]}),/未返回有效搜索证据/);
  assert.throws(()=>researchResult('chat',{choices:[{message:{content:'网页 https://example.com'}}]}),/未返回有效搜索证据/);
  assert.throws(()=>researchResult('gemini',{candidates:[{content:{parts:[{text:'背景'}]},groundingMetadata:{webSearchQueries:[' '],groundingChunks:[{web:{uri:'https://example.org'}}]}}]}),/未返回有效搜索证据/);
});
test('不支持 web_search 时提示对应接口，不自动重试或切换服务',async()=>{
  let calls=0;
  const provider=new Provider(async()=>{calls++;return Response.json({error:{message:'unsupported web_search'}},{status:400});});
  await assert.rejects(provider.research({baseUrl:'https://example.com/v1',model:'gpt-5'},'查询'),/OpenAI Responses.*web_search/);
  assert.equal(calls,1);
});

test('长篇重复问题仍会带上早期考据和来源',()=>{
  const sources=Array.from({length:9},(_,i)=>({url:'https://example.org/'+i,title:String(i)}));
  const researchNotes=sources.map((s,i)=>({query:'问题'+i,notes:'笔记'+i,sourceUrls:[s.url],chapter:i}));
  const ctx=researchContext({sources,researchNotes,outline:[{researchQuestion:'问题1'}]});
  assert.deepEqual(ctx.research.map(r=>r.notes),['笔记0','笔记1','笔记7','笔记8']);
  assert.ok(ctx.sources.some(s=>s.url===sources[1].url));
  assert.equal(researchNotes.length,9);
});
