import { presetSchema } from '../../server/presets.mjs';
const clone = value => value == null ? value : structuredClone(value);
const tables = ['profiles','presets','stories','chapters','illustrations','images','preferences'];
function directoryEntry({number,title,image,resourceChanges}) {
  return {number,title,image,resourceChanges:resourceChanges || [],unloaded:true};
}
function requestValue(request) {
  return new Promise((resolve,reject)=>{
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
// Bind ciphertext to this profile and endpoint. The browser stores the
// non-extractable CryptoKey alongside the ciphertext, never in the profile.
function keyBinding(p) {
  return new TextEncoder().encode(JSON.stringify([p.id,p.baseUrl,p.authMode || 'api']));
}
async function protectKey(profile, value) {
  if(!crypto.subtle)throw new Error('当前浏览器无法加密保存密钥，请使用 HTTPS 或取消勾选记住密钥');
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:keyBinding(profile)},key,new TextEncoder().encode(value));
  return {key,iv,encrypted};
}
async function readKey(profile, {key,iv,encrypted}) {
  try {
    const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:keyBinding(profile)},key,encrypted);
    return new TextDecoder().decode(bytes);
  } catch {
    throw new Error('无法读取此配置的密钥，请重新填写并保存');
  }
}

export class BrowserStore {
  static async open() {
    const name = 'storymode-pages-v1:' + location.pathname.replace(/index\.html$/, '');
    const db = await new Promise((resolve,reject) => {
      const r = indexedDB.open(name,2);
      r.onupgradeneeded = () => { for (const table of tables) if(!r.result.objectStoreNames.contains(table)) r.result.createObjectStore(table); };
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(new Error('无法打开浏览器数据库，请允许网站存储。'));
    });
    const store = new BrowserStore(db,name);
    await Promise.all(tables.filter(t=>t!=='chapters').map(async table => {
      const tx = db.transaction(table), source = tx.objectStore(table);
      const rows = await new Promise((resolve,reject) => { const out=[]; const r=source.openCursor(); r.onsuccess=()=>{const c=r.result;if(c){out.push([c.key,c.value]);c.continue();}else resolve(out);};r.onerror=()=>reject(r.error); });
      store.data[table] = new Map(rows);
    }));
    // Keep schema v2 and original chapter records. Older saves need one index
    // pass. Normal opens read the directory and fetch prose only when needed.
    const keys=await requestValue(db.transaction('chapters').objectStore('chapters').getAllKeys());
    store.data.chapters=new Map();
    const missing=[];
    for(const key of keys) {
      const entry=store.data.preferences.get('chapter:'+key);
      if(entry)store.data.chapters.set(key,entry);
      else missing.push(key);
    }
    if(missing.length) {
      const table=db.transaction('chapters').objectStore('chapters');
      const entries=await Promise.all(missing.map(async key=>[key,directoryEntry(await requestValue(table.get(key)))]));
      for(const [key,row] of entries)store.data.chapters.set(key,row);
      await store.write(entries.map(([key,row])=>['preferences','chapter:'+key,row]));
    }
    for (const s of store.listStories(true)) if (['preparing','generating'].includes(s.status)) {
      s.status='paused';s.progress='页面已重新打开，可从检查点继续';store.saveStory(s);
    }
    for (const j of store.data.illustrations.values()) if (['pending','running'].includes(j.status)) {
      j.status='paused';j.error='页面已重新打开，可重试插图';store.saveIllustration(j);
    }
    await store.flush();
    await store.removeUnusedImages();
    return store;
  }
  constructor(db,name) { this.db=db;this.name=name;this.data={};this.pending=new Set();this.error=null;this.urls=new Map(); }
  key(id) { return this.name + ':key:' + id; }
  write(changes) {
    if (this.error) throw this.error;
    const promise = new Promise((resolve,reject) => {
      const index=changes.filter(([table])=>table==='chapters').map(([,key,value])=>
        ['preferences','chapter:'+key,value===undefined ? undefined : directoryEntry(value)]);
      const writes=[...changes,...index];
      const tx=this.db.transaction([...new Set(writes.map(c=>c[0]))],'readwrite');
      for (const [table,key,value] of writes) {
        const source=tx.objectStore(table); if(value===undefined)source.delete(key);else source.put(clone(value),key);
      }
      tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error('浏览器保存失败，可能空间不足。请先导出已有故事，再清理空间并刷新。'));
    });
    this.pending.add(promise);
    promise.then(()=>this.pending.delete(promise),e=>{this.pending.delete(promise);this.error=e;this.onError?.(e);});
    return promise;
  }
  async flush() { await Promise.all([...this.pending]);if(this.error)throw this.error; }
  put(table,key,value) { const promise=this.write([[table,key,value]]);this.data[table].set(key,clone(value));return promise; }
  profileInfo(p) {
    const keySaved=this.data.preferences.has('credential:'+p.id);
    return {...clone(p),keySaved,hasKey:keySaved || !!sessionStorage.getItem(this.key(p.id))};
  }
  async saveProfile(input) {
    const id=input.id || crypto.randomUUID(), old=this.data.profiles.get(id);
    const {apiKey,rememberKey=old?.rememberKey ?? true,...fields}=input;
    const data={...fields,id,rememberKey};
    const slot='credential:'+id, previous=this.data.preferences.get(slot);
    const session=this.key(id), temporary=sessionStorage.getItem(session);
    if(old && (previous || temporary) && !apiKey && (old.baseUrl!==data.baseUrl || (old.authMode || 'api')!==data.authMode))
      throw new Error('切换地址或鉴权方式时请重新填写密钥');
    // Keep the legacy tab key available until an explicit save succeeds.
    const value=apiKey ?? (previous ? await readKey(old,previous) : temporary || '');
    const record=rememberKey && value ? (previous && apiKey===undefined ? previous : await protectKey(data,value)) : undefined;
    if(!rememberKey && value)sessionStorage.setItem(session,value);
    try {
      await this.write([['profiles',id,data],['preferences',slot,record]]);
    } catch (error) {
      if(temporary===null)sessionStorage.removeItem(session);
      else sessionStorage.setItem(session,temporary);
      throw error;
    }
    this.data.profiles.set(id,data);
    if(record)this.data.preferences.set(slot,record);
    else this.data.preferences.delete(slot);
    if(rememberKey || !value)sessionStorage.removeItem(session);
    return this.profileInfo(data);
  }
  profiles() { return [...this.data.profiles.values()].map(p=>this.profileInfo(p)); }
  async profile(id) {
    const p=this.data.profiles.get(id);
    if(!p)throw new Error('请先保存并选择模型配置');
    const record=this.data.preferences.get('credential:'+id);
    const apiKey=record ? await readKey(p,record) : sessionStorage.getItem(this.key(id)) || '';
    return {...clone(p),apiKey};
  }
  presets() { return [...this.data.presets.values()].map(p=>presetSchema.parse(clone(p))); }
  preset(id) { const p=this.data.presets.get(id);return p?presetSchema.parse(clone(p)):null; }
  savePreset(p) { this.put('presets',p.id,p);return p; }
  async deletePreset(id) {
    const changes=[['presets',id,undefined]];
    for(const s of this.listStories(true))if(s.presetId===id){s.presetId='';s.presetEnabled=false;s.updated=new Date().toISOString();changes.push(['stories',s.id,s]);}
    await this.write(changes);
    for(const [table,key,value]of changes){if(value===undefined)this.data[table].delete(key);else this.data[table].set(key,clone(value));}
  }
  activePreset(s) { return s.presetEnabled?this.preset(s.presetId):null; }
  globalVariables() { return this._globalVariables ||= clone(this.data.preferences.get('macroGlobals')) || {}; }
  saveGlobalVariables() { if(this._globalVariables) this.put('preferences','macroGlobals',this._globalVariables); }
  create(input) {
    const s={...input,id:crypto.randomUUID(),title:input.event.slice(0,36),status:'preparing',phase:'setup',setup:null,world:null,outline:[],sources:[],researchNotes:[],decisions:[],pendingDecision:null,draft:null,evaluation:null,progress:'等待解析事件',error:'',offline:input.offline!==false,grounding:input.offline===false?'pending':'model',created:new Date().toISOString()};
    this.saveStory(s);return s;
  }
  saveStory(s) { s.updated=new Date().toISOString();this.put('stories',s.id,s); }
  story(id) { return clone(this.data.stories.get(id))||null; }
  listStories(full=false) { return [...this.data.stories.values()].sort((a,b)=>b.updated.localeCompare(a.updated)).map(s=>full?clone(s):{id:s.id,title:s.title,event:s.event,name:s.name,status:s.status,grounding:s.grounding,updated:s.updated,created:s.created,count:this.chapterCount(s.id)}); }
  async ensureChapters(id,from=1,limit=Infinity) {
    const pending=[];
    for(let n=from;n<from+limit;n++) {
      const key=id+':'+n, row=this.data.chapters.get(key);
      if(!row)break;
      if(row.unloaded)pending.push([key,row]);
    }
    if(!pending.length)return;
    const table=this.db.transaction('chapters').objectStore('chapters');
    await Promise.all(pending.map(async ([key,row])=>{
      const chapter=await requestValue(table.get(key));
      if(this.data.chapters.get(key)!==row)return;
      if(!chapter)throw new Error('章节数据已变化，请重新打开故事');
      this.data.chapters.set(key,chapter);
    }));
  }
  chapterCount(id) {
    let count=0;
    while(this.data.chapters.has(id+':'+(count+1)))count++;
    return count;
  }
  chapterPage(id,from,limit=4) {
    const chapters=[];
    for(let n=from;n<from+limit;n++) {
      const c=this.data.chapters.get(id+':'+n);
      if(!c)break;
      chapters.push(clone(c));
    }
    return chapters;
  }
  chapterIndex(id) {
    const index=[];
    for(let n=1;this.data.chapters.has(id+':'+n);n++) {
      const {number,title,image}=this.data.chapters.get(id+':'+n);
      index.push({number,title,image,resourceChanges:[]});
    }
    if(index.length)index.at(-1).resourceChanges=clone(this.data.chapters.get(id+':'+index.length).resourceChanges || []);
    return index;
  }
  chapters(id) { return [...this.data.chapters.entries()].filter(([key])=>key.startsWith(id+':')).map(([,v])=>clone(v)).sort((a,b)=>a.number-b.number); }
  async commitChapter(s,c) {
    const key=s.id+':'+c.number;if(this.data.chapters.has(key))throw new Error('章节已提交');
    s.updated=new Date().toISOString();await this.write([['stories',s.id,s],['chapters',key,c]]);
    this.data.stories.set(s.id,clone(s));this.data.chapters.set(key,clone(c));
  }
  async commitRewrite(s,c) {
    const old=this.data.chapters.get(s.id+':'+c.number);if(!old)throw new Error('章节不存在');
    c.image=old.image;c.imagePrompt=old.imagePrompt;s.updated=new Date().toISOString();
    await this.write([['stories',s.id,s],['chapters',s.id+':'+c.number,c]]);
    this.data.stories.set(s.id,clone(s));this.data.chapters.set(s.id+':'+c.number,clone(c));
  }
  saveImage(id,number,image,imagePrompt) { const c=this.chapterPage(id,number,1)[0];if(!c)throw new Error('章节不存在');Object.assign(c,{image,imagePrompt});this.put('chapters',id+':'+number,c);return c; }
  illustrations(id) { return clone([...this.data.illustrations.values()].filter(j=>j.storyId===id)); }
  saveIllustration(j) { this.put('illustrations',j.storyId+':'+j.target,j); }
  async restartFrom(s, number) {
    s.updated=new Date().toISOString();
    const changes=[['stories',s.id,s]], images=new Set();
    for (const table of ['chapters','illustrations']) for (const [key,value] of this.data[table]) {
      if (!key.startsWith(s.id+':') || Number(table==='chapters'?value.number:value.target)<number || !Number.isFinite(Number(table==='chapters'?value.number:value.target))) continue;
      changes.push([table,key,undefined]);
      if(value.image?.startsWith('browser-image:'))images.add(value.image.slice(14));
    }
    for(const key of images)changes.push(['images',key,undefined]);
    await this.write(changes);
    for(const [table,key,value] of changes) {
      if(value===undefined)this.data[table].delete(key);else this.data[table].set(key,clone(value));
      if(table==='images' && this.urls.has(key)){URL.revokeObjectURL(this.urls.get(key));this.urls.delete(key);}
    }
  }
  deleteStory(id) {
    const changes=[['stories',id,undefined]];
    for(const table of ['chapters','illustrations','images']) for(const [key,value] of this.data[table]) if(key.startsWith(id+':')||value.storyId===id)changes.push([table,key,undefined]);
    this.write(changes);for(const [table,key]of changes){this.data[table].delete(key);if(this.urls.has(key)){URL.revokeObjectURL(this.urls.get(key));this.urls.delete(key);}}
  }
  async removeUnusedImages() {
    // Older versions left detached image blobs after a replacement. Only
    // remove app-owned blobs with no chapter or illustration reference.
    const used = new Set();
    for(const table of ['chapters','illustrations'])
      for(const row of this.data[table].values())if(row.image)used.add(row.image);
    const changes=[];
    for(const [key,row] of this.data.images)
      if(row.storyId && key.startsWith(row.storyId+':') && !used.has('browser-image:'+key))
        changes.push(['images',key,undefined]);
    if(changes.length) {
      // Confirm against the source records before removing legacy blobs, even
      // if another version of the app wrote a chapter without updating its index.
      const ids=new Set(changes.map(([,key])=>this.data.images.get(key).storyId));
      for(const id of ids)await this.ensureChapters(id);
      for(const row of this.data.chapters.values())if(row.image)used.add(row.image);
      const detached=changes.filter(([,key])=>!used.has('browser-image:'+key));
      if(detached.length)await this.applyImageChanges(detached);
    }
  }
  async applyImageChanges(changes) {
    await this.write(changes);
    for(const [table,key,value] of changes) {
      if(value===undefined)this.data[table].delete(key);
      else this.data[table].set(key,clone(value));
      if(table==='images' && this.urls.has(key)) {
        URL.revokeObjectURL(this.urls.get(key));
        this.urls.delete(key);
      }
    }
  }
  async commitImage(job,{bytes,ext}) {
    const id=job.storyId, slot=id+':'+job.target;
    const key=id+':'+crypto.randomUUID();
    const blob=new Blob([bytes],{type:ext==='jpg'?'image/jpeg':'image/'+ext});
    const image='browser-image:'+key;
    const changes=[['images',key,{storyId:id,blob}],['illustrations',slot,{...job,image}]];
    const replaced=new Set([job.image]);
    if(job.target!=='portrait') {
      const current=this.data.chapters.get(slot);
      if(!current)throw new Error('章节不存在');
      replaced.add(current.image);
      changes.push(['chapters',slot,{...current,image,imagePrompt:job.prompt || ''}]);
    }
    for(const table of ['chapters','illustrations'])
      for(const [other,row] of this.data[table])if(other!==slot)replaced.delete(row.image);
    for(const ref of replaced)if(ref?.startsWith('browser-image:'+id+':'))changes.push(['images',ref.slice(14),undefined]);
    // The blob, both references and old blob removal commit or roll back together.
    await this.applyImageChanges(changes);
  }
  async readImage(image) { const record=this.data.images.get(image.replace('browser-image:',''));if(!record)throw new Error('立绘不存在');return {bytes:new Uint8Array(await record.blob.arrayBuffer()),mimeType:record.blob.type}; }
  imageUrl(image) {
    if(!image?.startsWith('browser-image:'))return image;
    const key=image.slice(14);if(!this.urls.has(key)){const record=this.data.images.get(key);if(!record)return null;this.urls.set(key,URL.createObjectURL(record.blob));}return this.urls.get(key);
  }
  publicImages(value) {
    if(Array.isArray(value))return value.map(v=>this.publicImages(v));
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,k==='image'?this.imageUrl(v):this.publicImages(v)]));
    return value;
  }
}
