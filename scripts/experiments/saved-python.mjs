#!/usr/bin/env node
// An experiment, in no gate: the pad's own Python started once, its memory saved, and
// put into fresh instances that never started; what sixteen programs print in each,
// and how much of Python they enter. docs/dev/first-result.md says what came of it.
//
//   wasmer package unpack pad/public/packages/<python>.webc --out-dir <dir>
//   (cd <dir>/.. && node --experimental-wasm-exnref --experimental-wasm-type-reflection saved-python.mjs)
//
// It wants `pkg/` in the folder it is run from, and makes `work/` there. The system
// calls are the few that Python makes to start and print, over the real files.
import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
const T=()=>performance.now(); const V=process.env.V;
// --- the module, with its own changeable globals exported
let b=fs.readFileSync('pkg/modules/python');
{ let p=8; const u=()=>{let r=0,s=0,x;do{x=b[p++];r+=(x&127)*2**s;s+=7}while(x&128);return r}; const leb=(n)=>{const o=[];do{let x=n&127;n>>>=7;o.push(n?x|128:x)}while(n);return Buffer.from(o)};
  while(p<b.length){ const s0=p,id=b[p++],n=u(),st=p,e=p+n; if(id===7){ const c=u(); const add=[...[7,24,215].map((g,i)=>Buffer.concat([leb(4),Buffer.from('_g_'+i),Buffer.from([3]),leb(g)])),...[144,147].map((f)=>Buffer.concat([leb(6),Buffer.from('_f_'+f),Buffer.from([0]),leb(f)]))]; const body=Buffer.concat([leb(c+5),b.subarray(p,e),...add]); b=Buffer.concat([b.subarray(0,s0),Buffer.from([7]),leb(body.length),body,b.subarray(e)]); break;} p=e } }
const CODE=[]; { let p=8; const u=()=>{let r=0,s=0,x;do{x=b[p++];r+=(x&127)*2**s;s+=7}while(x&128);return r}; const leb=(n)=>{const o=[];do{let x=n&127;n=Math.floor(n/128);o.push(n?x|128:x)}while(n);return Buffer.from(o)}; const sleb=(n)=>{const o=[];for(;;){const x=n&127;n>>=7;if((n===0&&!(x&64))||(n===-1&&(x&64))){o.push(x);break}o.push(x|128)}return Buffer.from(o)};
  while(p<b.length){ const s0=p,id=b[p++],n=u(),st=p,e=p+n; if(id===10){ const c=u(); const out=[leb(c)]; for(let i=0;i<c;i++){ const l=u(),fs0=p; let k=u(); while(k--){u();p++} const body=b.subarray(fs0,fs0+l); CODE.push(body); const nw=Buffer.concat([b.subarray(fs0,p),Buffer.from([0x41]),sleb(4096+i),Buffer.from([0x41,1,0x3a,0,0]),b.subarray(p,fs0+l)]); out.push(leb(nw.length),nw); p=fs0+l; } const body=Buffer.concat(out); b=Buffer.concat([b.subarray(0,s0),Buffer.from([10]),leb(body.length),body,b.subarray(e)]); break; } p=e } }
const used=(p)=>{ const u=new Uint8Array(p.mem.buffer,4096,CODE.length); const s=new Set(); for(let i=0;i<CODE.length;i++) if(u[i]) s.add(i); return s; };
const size=(s)=>{ const x=Buffer.concat([...s].sort((a,b)=>a-b).map(i=>CODE[i])); return (x.length/1024|0)+' KB, brotli '+(zlib.brotliCompressSync(x,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11,[zlib.constants.BROTLI_PARAM_LGWIN]:24}}).length/1024|0)+' KB'; };
let t=T(); const mod=await WebAssembly.compile(b); console.log('compiled in',Math.round(T()-t),'ms');
const ROOTS={'/nix':'pkg/fs/nix','/etc':'pkg/fs/etc','/work':'work'}; fs.mkdirSync('work',{recursive:true});
const real=(p)=>{ p=path.posix.normalize(p); for(const k in ROOTS) if(p===k||p.startsWith(k+'/')) return ROOTS[k]+p.slice(k.length); return p==='/'?'pkg/fs':'/nonexistent'+p; };
const HOME='/nix/store/wf0002v5izqcb7kg59n8cilx58lcp373-python3-static-wasm32-unknown-wasi-3.13.15';
class Exit extends Error{constructor(c){super('exit '+c);this.code=c}}
const STACK=8*1048576, BASE=1024+STACK, TABLE=1;
class Proc {
  constructor(saved){ this.saved=saved; this.calls={}; this.out=''; this.reads=0; this.opened=[];
    this.fds=saved?new Map(saved.fds.map(([k,v])=>[k,{...v}])):new Map([[0,{t:2}],[1,{t:2}],[2,{t:2}],[3,{t:3,path:'/',pre:'/'}]]); this.next=saved?.next??4;
    const pages=saved?saved.pages:Math.ceil((BASE+4711664)/65536)+16; this.mem=new WebAssembly.Memory({initial:Math.max(320,pages),maximum:65536,shared:true});
    if(saved) this.put(saved);
    this.table=new WebAssembly.Table({initial:12804+TABLE,element:'anyfunc'});
    const G=(v,mutable=true)=>new WebAssembly.Global({value:'i32',mutable},v); this.sp=G(BASE);
    const imports={ env:{memory:this.mem,__indirect_function_table:this.table,__stack_pointer:this.sp,__memory_base:G(BASE,false),__table_base:G(TABLE,false),__c_longjmp:new WebAssembly.Tag({parameters:['i32']}),__cpp_exception:new WebAssembly.Tag({parameters:['i32']}),__cxa_thread_atexit_impl:()=>0},
      'GOT.mem':{__stack_high:G(BASE),__stack_low:G(1024)}, 'GOT.func':{_ZTH5errno:G(0),__cxa_thread_atexit_impl:G(0)} };
    for(const i of WebAssembly.Module.imports(mod)) if(i.kind==='function'){ const m=(imports[i.module]??={}); if(m[i.name]) continue; const f=this[i.name]; const n=i.name; m[n]=(...a)=>{ this.calls[n]=(this.calls[n]??0)+1; if(!f){ if(V) console.log('  no',n,a.join()); return 52; } const r=f.apply(this,a); if(V>1) console.log('  ',n,a.join(),'=',r); return r; }; }
    this.x=new WebAssembly.Instance(mod,imports).exports;
    if(saved){ this.put(saved); saved.g.forEach((v,i)=>this.x['_g_'+i].value=v); this.sp.value=saved.sp; } }
  put({chunks}){ const u=new Uint8Array(this.mem.buffer); for(const [at,data] of chunks) u.set(data,at); }
  save(){ const u=new Uint8Array(this.mem.buffer), chunks=[]; let from=-1; const P=4096;
    for(let at=0;at<=u.length;at+=P){ let zero=true; if(at<u.length){ const w=new BigUint64Array(this.mem.buffer,at,P/8); for(let i=0;i<w.length;i++) if(w[i]){zero=false;break;} } if(!zero&&from<0) from=at; if(zero&&from>=0){ chunks.push([from,Uint8Array.from(u.subarray(from,at))]); from=-1; } }
    return {chunks,pages:u.length/65536,g:[0,1,2].map(i=>this.x['_g_'+i].value),sp:this.sp.value,fds:[...this.fds].map(([k,v])=>[k,{...v,data:undefined}]),next:this.next}; }
  get d(){ return new DataView(this.mem.buffer) } str(p,l){ return Buffer.from(new Uint8Array(this.mem.buffer,p,l)).toString() } bytes(p,l){ return new Uint8Array(this.mem.buffer,p,l) }
  list(l){ return { sizes:(n,s)=>{ this.d.setUint32(n,l.length,true); this.d.setUint32(s,l.reduce((a,x)=>a+Buffer.byteLength(x)+1,0),true); return 0; }, get:(p,q)=>{ for(const x of l){ this.d.setUint32(p,q,true); p+=4; const y=Buffer.from(x+'\0'); this.bytes(q,y.length).set(y); q+=y.length; } return 0; } } }
  args=['python']; env=['PYTHONHOME='+HOME,'PYTHONEXECUTABLE=/bin/python3.13','PYTHONDONTWRITEBYTECODE=1','HOME=/work','PYTHONHASHSEED=0'];
  args_sizes_get(a,b){return this.list(this.args).sizes(a,b)} args_get(a,b){return this.list(this.args).get(a,b)}
  environ_sizes_get(a,b){return this.list(this.env).sizes(a,b)} environ_get(a,b){return this.list(this.env).get(a,b)}
  clock_time_get(id,p,o){ this.d.setBigUint64(o,id===0?BigInt(Date.now())*1000000n:BigInt(Math.round(performance.now()*1e6)),true); return 0 } clock_res_get(i,o){ this.d.setBigUint64(o,1000n,true); return 0 }
  random_get(p,l){ this.bytes(p,l).set(crypto.getRandomValues(new Uint8Array(l))); return 0 }
  at(fd,p,l){ const s=this.str(p,l); const f=this.fds.get(fd); return path.posix.normalize(s.startsWith('/')?s:(f?.path??'/')+'/'+s); }
  stat(p,o,follow=true){ let s; try{ s=fs.statSync(real(p)); }catch{ return 44; } this.put_stat(s,o); return 0; }
  put_stat(s,o){ const d=this.d; d.setBigUint64(o,1n,true); d.setBigUint64(o+8,BigInt(s.ino),true); d.setUint8(o+16,s.isDirectory()?3:4); d.setBigUint64(o+24,1n,true); d.setBigUint64(o+32,BigInt(s.size),true); for(const k of [40,48,56]) d.setBigUint64(o+k,BigInt(Math.round(s.mtimeMs))*1000000n,true); }
  path_filestat_get(fd,fl,p,l,o){ return this.stat(this.at(fd,p,l),o) }
  fd_filestat_get(fd,o){ const f=this.fds.get(fd); if(!f) return 8; if(f.t===2){ this.bytes(o,64).fill(0); this.d.setUint8(o+16,2); return 0; } return this.stat(f.path,o) }
  open(p,oflags,o){ const r=real(p); let s; try{ s=fs.statSync(r); }catch{ if(!(oflags&1)) return 44; fs.writeFileSync(r,''); s=fs.statSync(r); } const fd=this.next++; this.opened.push(p); this.fds.set(fd,{t:s.isDirectory()?3:4,path:p,pos:0}); this.d.setUint32(o,fd,true); return 0 }
  path_open(fd,df,p,l,of,rb,ri,ff,o){ return this.open(this.at(fd,p,l),of,o) } path_open2(fd,df,p,l,of,rb,ri,ff,fx,o){ return this.open(this.at(fd,p,l),of,o) }
  file(f){ return f.data??=fs.readFileSync(real(f.path)) }
  fd_read(fd,v,n,o){ const f=this.fds.get(fd); if(!f) return 8; if(f.t===2){ this.d.setUint32(o,0,true); return 0; } if(f.t===3) return 31; const data=this.file(f); let g=0; for(let i=0;i<n;i++){ const p=this.d.getUint32(v+8*i,true), l=this.d.getUint32(v+8*i+4,true); const c=data.subarray(f.pos,f.pos+l); this.bytes(p,c.length).set(c); f.pos+=c.length; g+=c.length; if(c.length<l) break; } this.reads+=g; this.d.setUint32(o,g,true); return 0 }
  fd_pread(fd,v,n,at,o){ const f=this.fds.get(fd); const was=f.pos; f.pos=Number(at); const r=this.fd_read(fd,v,n,o); f.pos=was; return r }
  fd_write(fd,v,n,o){ let g=0; for(let i=0;i<n;i++){ const p=this.d.getUint32(v+8*i,true), l=this.d.getUint32(v+8*i+4,true); this.out+=this.str(p,l); g+=l; } this.d.setUint32(o,g,true); return 0 }
  fd_seek(fd,off,w,o){ const f=this.fds.get(fd); if(!f) return 8; if(f.t===2) return 70; f.pos=w===0?Number(off):w===1?f.pos+Number(off):this.file(f).length+Number(off); this.d.setBigUint64(o,BigInt(f.pos),true); return 0 }
  fd_tell(fd,o){ if(this.fds.get(fd)?.t===2) return 70; this.d.setBigUint64(o,BigInt(this.fds.get(fd).pos),true); return 0 }
  fd_close(fd){ return this.fds.delete(fd)?0:8 }
  fd_fdstat_get(fd,o){ const f=this.fds.get(fd); if(!f) return 8; const d=this.d; d.setUint8(o,f.t); d.setUint16(o+2,0,true); d.setBigUint64(o+8,0x1fffffffn,true); d.setBigUint64(o+16,0x1fffffffn,true); return 0 }
  fd_fdstat_set_flags(){return 0} fd_fdflags_get(fd,o){ this.d.setUint16(o,0,true); return this.fds.has(fd)?0:8 } fd_fdflags_set(){return 0}
  fd_prestat_get(fd,o){ const f=this.fds.get(fd); if(!f?.pre) return 8; this.d.setUint32(o,0,true); this.d.setUint32(o+4,f.pre.length,true); return 0 } fd_prestat_dir_name(fd,p,l){ this.bytes(p,l).set(Buffer.from(this.fds.get(fd).pre)); return 0 }
  fd_readdir(fd,p,l,cookie,o){ const f=this.fds.get(fd); const names=['.','..',...fs.readdirSync(real(f.path)).sort()]; let q=p; const end=p+l; for(let i=Number(cookie);i<names.length;i++){ const n=Buffer.from(names[i]); const e=Buffer.alloc(24+n.length); e.writeBigUInt64LE(BigInt(i+1),0); e.writeBigUInt64LE(BigInt(i+1),8); e.writeUInt32LE(n.length,16); let dir=false; try{dir=fs.statSync(real(f.path+'/'+names[i])).isDirectory()}catch{} e[20]=dir?3:4; n.copy(e,24); const c=e.subarray(0,Math.max(0,end-q)); this.bytes(q,c.length).set(c); q+=c.length; if(q>=end) break; } this.d.setUint32(o,q-p,true); return 0 }
  path_readlink(){ return 28 } getcwd(p,lp){ const s=Buffer.from('/work'); if(p) this.bytes(p,s.length).set(s); this.d.setUint32(lp,s.length,true); return 0 }
  callback_signal(){} thread_id(o){ this.d.setUint32(o,1,true); return 0 } proc_id(o){ this.d.setUint32(o,1,true); return 0 } sched_yield(){return 0} proc_signals_sizes_get(o){ this.d.setUint32(o,0,true); return 0 } proc_signals_get(){return 0}
  futex_wake(a,o){ this.d.setUint8(o,0); return 0 } futex_wake_all(a,o){ this.d.setUint8(o,0); return 0 } tty_get(){ return 59 } thread_parallelism(o){ this.d.setUint32(o,1,true); return 0 }
  reflect_signature(id,ap,al,rp,rl,o){ const d=this.d; d.setUint8(o,1); d.setUint8(o+1,0); let f=null; try{ f=this.table.get(id); }catch{ d.setUint8(o,0); } d.setUint32(o+2,0,true); if(!f) return 28; const T={i32:0,i64:1,f32:2,f64:3}, s=WebAssembly.Function.prototype.type.call(f); d.setUint16(o+2,s.parameters.length,true); d.setUint16(o+4,s.results.length,true); if(s.parameters.length>al||s.results.length>rl) return 61; s.parameters.forEach((x,i)=>d.setUint8(ap+i,T[x])); s.results.forEach((x,i)=>d.setUint8(rp+i,T[x])); return 0; }
  proc_exit(c){ throw new Exit(c) } proc_exit2(c){ throw new Exit(c) }
  cstr(s){ const y=Buffer.from(s+'\0'); const p=this.x.malloc(y.length); this.bytes(p,y.length).set(y); return p }
}
const show=(p)=>Object.entries(p.calls).sort((a,b)=>b[1]-a[1]).map(([k,v])=>k+' '+v).join(', ');
const PROG=process.argv[2]??'import sys\nprint("hello from", sys.version.split()[0], sum(range(1000)))';
// 1. the ordinary way
t=T(); const a=new Proc(); const t1=T(); a.x._f_144(); a.x._f_147(); a.x.__wasm_call_ctors(); console.log('its own set-up',Math.round(T()-t1),'ms'); try{ a.x.Py_InitializeEx(0); }catch(e){ console.log(String(e.stack).slice(0,1500),a.out,show(a)); process.exit(1) } const t2=T(); console.log('a new one: instance',Math.round(t1-t),'ms, Python started',Math.round(t2-t1),'ms; files opened',a.opened.length,'read',(a.reads/1024|0)+' KB');
for(const w of (process.env.WARM??'').split(',').filter(Boolean)) a.x.PyRun_SimpleStringFlags(a.cstr('import '+w),0);
t=T(); const starting=used(a); new Uint8Array(a.mem.buffer,4096,CODE.length).fill(0); const saved=a.save(); const raw=Buffer.concat(saved.chunks.map(c=>c[1])); console.log('saved in',Math.round(T()-t),'ms:',saved.pages*65536>>20,'MB of memory,',(raw.length/1048576).toFixed(2),'MB of it not empty; brotli',(zlib.brotliCompressSync(raw,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:9,[zlib.constants.BROTLI_PARAM_LGWIN]:24}}).length/1024|0)+' KB; globals',saved.g,'open files',saved.fds.length);
// what the saved copy has that the module does not give: against one that was only set up
{ const e=new Proc(); e.x._f_144(); e.x._f_147(); const u=new Uint8Array(e.mem.buffer); for(const G of [16,64,256]){ let n=0; const parts=[],map=[]; for(const [at,data] of saved.chunks) for(let k=0;k<data.length;k+=G){ const w=data.subarray(k,k+G), v=at+k<u.length?u.subarray(at+k,at+k+G):new Uint8Array(G); if(Buffer.compare(Buffer.from(w.buffer,w.byteOffset,w.length),Buffer.from(v.slice()))){ n+=w.length; parts.push(w); map.push(at+k); } }
  const br=(x)=>zlib.brotliCompressSync(x,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11,[zlib.constants.BROTLI_PARAM_LGWIN]:24}}).length/1024|0; if(G===64||process.env.V) console.log('differs from the module, in pieces of',G+':',(n/1048576).toFixed(2),'MB, brotli',br(Buffer.concat(parts)),'KB'); } }
// 2. the same programs in both
const P={ hello:'print("hi")', sums:'print(sum(i*i for i in range(100000)))', json:'import json;print(json.dumps({"a":[1,2,{"b":None}]},sort_keys=True))', re:'import re;print(re.findall(r"(\\w+)@(\\w+)","a@b c@d"))', csv:'import csv,io;print(list(csv.reader(io.StringIO("a,b\\n1,2"))))', classes:'from dataclasses import dataclass\n@dataclass\nclass A:\n  x:int=3\nprint(A())', error:'def f(): return 1/0\nf()', coll:'from collections import Counter,defaultdict;print(Counter("mississippi").most_common(2))', files:'open("/work/t.txt","w").close();import os;print(sorted(os.listdir("/work")))', gen:'import itertools,functools,math,datetime,decimal,fractions,statistics;print(statistics.mean([1,2,3.5]),decimal.Decimal("1.1")+1,fractions.Fraction(3,6),datetime.date(2026,12,27).isoformat())', deep:'import sys\ndef r(n): return 0 if n==0 else 1+r(n-1)\nprint(r(900))\ntry: r(10**6)\nexcept RecursionError as e: print("deep",e)', hash:'print(sorted({"a","b","c"}), hash("x")==hash("x"))', gc:'import gc;x=[[] for _ in range(200000)];print(len(x),gc.collect()>=0)', threads:'import threading,_thread;print(threading.current_thread().name)', uni:'print("héllo ✓", "ß".upper())', float:'print(0.1+0.2, 1e308*10, float("nan"))' };
const run=(make,src)=>{ const t=T(); const p=make(); const m=T(); let r; try{ r=p.x.PyRun_SimpleStringFlags(p.cstr(src),0); p.x.Py_FinalizeEx(); }catch(e){ r=String(e.stack).slice(0,300); } return { out:p.out, r, ms:T()-t, start:m-t, opened:p.opened.length }; };
const fresh=()=>{ const p=new Proc(); p.x._f_144(); p.x._f_147(); p.x.__wasm_call_ctors(); p.x.Py_InitializeEx(0); return p; };
let same=0; for(const [name,src] of Object.entries(P)){ const s=src.replaceAll('\\n','\\n'); const x=run(fresh,s), y=run(()=>new Proc(saved),s); const eq=x.out===y.out&&x.r===y.r; same+=eq; console.log(eq?'same ':'DIFFERENT',name.padEnd(8),'started',Math.round(x.ms)+' ms, restored',Math.round(y.ms)+' ms, files',x.opened,'->',y.opened, eq?JSON.stringify(y.out).slice(0,90):'\n  '+JSON.stringify(x).slice(0,500)+'\n  '+JSON.stringify(y).slice(0,500)); }
console.log(same,'of',Object.keys(P).length,'the same');
console.log('functions',CODE.length,'; starting enters',starting.size,size(starting));
const all=new Set(); const y={}; for(const [name,src] of Object.entries(P)){ const c=new Proc(saved); try{ c.x.PyRun_SimpleStringFlags(c.cstr(src),0); c.x.Py_FinalizeEx(); }catch(e){} const s=used(c); const more=[...s].filter(f=>!all.has(f)).length; s.forEach(f=>all.add(f)); console.log(name.padEnd(8),s.size,'functions',size(s),'; new to those before',more); }
console.log('all sixteen',all.size,size(all));
