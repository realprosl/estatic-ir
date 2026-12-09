import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {buildNativeCompiler} from '../build/native-compiler.ts';
import {buildIrFrontend,nativeIr,buildIrCpp} from './cpp.ts';
import {root} from '../root.ts';
import type {IrProject} from './project.ts';
const compiler=await buildNativeCompiler();
const directory=mkdtempSync(join(root,'build-native-annotations-test-'));
let frontend:string;
before(async()=>{frontend=process.env.ESTATIC_IR_BINARY??await buildIrFrontend();});
after(()=>rmSync(directory,{recursive:true,force:true}));
const identity='@cppgen function code(text:string):string{return text;}';
function ir(source:string){const entry=join(directory,'main.ets');writeFileSync(entry,source);return nativeIr(frontend,entry);}
function emit(p:IrProject){const result=spawnSync(compiler,['--codegen-json'],{input:JSON.stringify(p),encoding:'utf8',maxBuffer:64*1024*1024});assert.ifError(result.error);return result;}
function generated(p:IrProject){const r=emit(p);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);}
function execute(source:string){const result=generated(ir(source));const cpp=join(directory,'app.cpp'),bin=join(directory,'app');writeFileSync(cpp,result.cpp);buildIrCpp(result,cpp,bin);const r=spawnSync(bin,[],{encoding:'utf8'});assert.ifError(r.error);assert.equal(r.status,0,r.stderr);return r.stdout;}
function rejected(p:IrProject,pattern:RegExp){const r=emit(p);assert.notEqual(r.status,0);assert.equal(r.stdout,'');assert.match(r.stderr,/IR_CPP_UNSUPPORTED/);assert.match(r.stderr,pattern);}
test('native @include deduplicates validated paths before declarations',()=>{
 const p=ir('@include("compiler/modules/platform.hpp")\n@include("compiler/modules/platform.hpp")\nprint(1);');
 const result=generated(p);assert.equal(result.cpp.split('#include "compiler/modules/platform.hpp"').length-1,1);assert(result.headers.includes('compiler/modules/platform.hpp'));
 for(const path of ['', '../escape.hpp','/tmp/a.hpp','a/../b.hpp','a//b.hpp','a/./b.hpp','a\\b.hpp','a"\n#error bad','a\0b']){const q=structuredClone(p);q.annotations![0].arguments=[path];rejected(q,/@include.*ruta/);}
 for(const args of [[],['a.hpp','b.hpp'],[42]]){const q=structuredClone(p);q.annotations![0].arguments=args as string[];rejected(q,/@include/);}
});
test('native @cppgen expands in order with caller parameters and return type',()=>{
 assert.equal(execute(identity+'function f(value:number):number{print("before");code("return value + 2;");return 0;}print(f(5));'), 'before\n7\n');
 assert.equal(execute(identity+'function f(value:string):string{code("value += \\"!\\";");code("return value;");return "";}print(f("ok"));'),'ok!\n');
});
test('native @cppgen parameter names cannot shadow IR slots or bridge temporaries',()=>{
 assert.equal(execute(identity+'function f(p0:number,v0:number,ir_cpp_arg0:number):number{code("return p0+v0+ir_cpp_arg0;");return 0;}print(f(1,2,3));'),'6\n');
});
test('native @cppgen implements all six real platform functions',()=>{
 const record=join(directory,'record.txt');
 const out=execute(`import {canonicalFile,fileMetadata,contentHash,publishRecord,syntaxIdentity,readSnapshot} from "${root}/compiler/platform/platform";
 print(contentHash("abc"));print(publishRecord(${JSON.stringify(record)},"hello"));
 print(canonicalFile(${JSON.stringify(record)}));print(fileMetadata(${JSON.stringify(record)}).length>0);
 const snap=readSnapshot(${JSON.stringify(record)});print(snap.length);print(snap[0]);print(syntaxIdentity().length>0);`);
 assert.match(out,/^ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\ntrue\n/);
 assert(out.includes(record+'\ntrue\n4\nhello\ntrue\n'));assert.equal(readFileSync(record,'utf8'),'hello');
});
test('native @cppgen rejects dynamic input and unsupported generator bodies',()=>{
 rejected(ir(identity+'function f(s:string):void{code(s);}f("print(1);");'),/literal string/);
 rejected(ir('@cppgen function code(s:string):string{return s+";";}code("print(1)");'),/identidad/);
});
test('native @cppgen validates annotations, callee, literal types and statement contract',()=>{
 const p=ir(identity+'code("print(1);");');
 const escape=(q:IrProject)=>q.functions.flatMap(f=>f.blocks.flatMap(b=>b.instructions)).find(i=>i.op==='backendEscape')!;
 const mutations:[(q:IrProject)=>void,RegExp][]=[
  [q=>{q.annotations=[];},/sin anotación/],
  [q=>{q.annotations![0].arguments=['bad'];},/anotación/],
  [q=>{q.annotations!.push(q.annotations![0]);},/duplicado/],
  [q=>{q.annotations![0].target.start+=1;},/destino/],
  [q=>{q.functions[escape(q).callee].asynchronous=true;},/síncrona|identidad/],
  [q=>{q.functions[escape(q).callee].parameterTypes=[];},/identidad/],
  [q=>{escape(q).operands=[];},/sentencia/],
  [q=>{escape(q).result=0;},/sentencia/],
  [q=>{escape(q).op='call';},/directa como sentencia/],
  [q=>{escape(q).callee=99999;},/sin anotación/],
 ];
 for(const [mutate,pattern] of mutations){const q=structuredClone(p);mutate(q);rejected(q,pattern);}
});
test('native @cppgen rejects return type mismatch through the C++ compiler',()=>{
 const result=generated(ir(identity+'function f():number{code("return std::string(\\"bad\\");");return 0;}print(f());'));
 const cpp=join(directory,'bad.cpp');writeFileSync(cpp,result.cpp);assert.throws(()=>buildIrCpp(result,cpp,join(directory,'bad')),/compile\/link failed/);
});
test('frontend rejects malformed annotations and cppgen expression uses',()=>{
 for(const source of ['@include(42)\nprint(1);', '@include("a", "b")\nprint(1);', '@cppgen("bad") function code(s:string):string{return s;}', identity+'const x=code("1");'])assert.throws(()=>ir(source),/Native IR failed/);
});
test('native bootstrap path builtins have runtime contracts',()=>{
 const out=execute('import { normalizePath, pathDirectory } from "estatic:path";print(normalizePath("sample.ets"));print(pathDirectory(normalizePath("sample.ets")));print(resolveProjectPath(normalizePath("config.json"),"source.ets"));print(resolveImportPath(normalizePath("main.ets"),"./missing"));print(compilerRoot().length>0);');
 assert.equal(out,root+'/sample.ets\n'+root+'\n'+root+'/source.ets\n'+root+'/missing.ets\ntrue\n');
});
test('native bootstrap mutates out and ref collection receivers',()=>{
 assert.equal(execute('function fill(values:ref<string[]>):void{values.push("a");values.push("b");values.pop();}let xs:string[]=[];fill(xs);print(xs.join(","));function add(values:ref<number[]>):void{values.push(3);}let ns:number[]=[1];add(ns);print(ns.length);print(ns[1]);'),'a\n2\n3\n');
});
test('native bootstrap supports string padding contracts',()=>{
 assert.equal(execute('print("x".padStart(3,"0"));print("x".padEnd(4,"ab"));'),'00x\nxaba\n');
});
test('native @link: argumentos de enlazado solo de los módulos del programa (#215)',()=>{
 const lib=join(directory,'cbrt.ets');writeFileSync(lib,'@link("m")\n@link("-framework Cocoa")\n@link("m")\n@cpp_native("std::cbrt") export function cbrt(x:number):number;\n');
 assert.deepEqual(generated(ir('import {cbrt} from "./cbrt";print(cbrt(27));')).links,['-lm','-framework','Cocoa']);
 assert.deepEqual(generated(ir('print(1);')).links,[]);
 const p=ir('@link("m")\nprint(1);');
 for(const value of ['','a b','../m','a/b']){const q=structuredClone(p);q.annotations!.find(a=>a.name==='link')!.arguments=[value];rejected(q,/@link/);}
});
test('native @link enlaza la librería al construir con etsc (#215)',()=>{
 const lib=join(directory,'cbrt.ets');writeFileSync(lib,'@link("m")\n@cpp_native("std::cbrt") export function cbrt(x:number):number;\n');
 const entry=join(directory,'main.ets');const cpp=join(directory,'linked.cpp'),bin=join(directory,'linked');
 writeFileSync(entry,'import {cbrt} from "./cbrt";print(cbrt(8));');
 let r=spawnSync(compiler,[entry,'-o',cpp,'--binary',bin,'--run'],{encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.equal(r.status,0,r.stderr);assert.equal(r.stdout,'2\n');
 writeFileSync(lib,'@link("estatic_no_existe")\n@cpp_native("std::cbrt") export function cbrt(x:number):number;\n');
 r=spawnSync(compiler,[entry,'-o',cpp,'--binary',bin,'--build'],{encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.notEqual(r.status,0);assert.match(r.stdout+r.stderr,/estatic_no_existe/);
});
// #215 tandas 2 y 3: sección "native" de una librería. etsc lee las
// dependencias del estatic.config.json.
test('librería con código nativo: sources a .a cacheado, includeDirs, linkLibraries y build (#215)',()=>{
 const project=mkdtempSync(join(directory,'native-dep-'));const lib=join(project,'lib');
 for(const dir of ['native/include','app'])mkdirSync(join(lib,dir),{recursive:true});
 writeFileSync(join(lib,'native/include/cubo.h'),'#pragma once\n#ifdef __cplusplus\nextern "C" {\n#endif\ndouble cubo(double x);\ndouble extra(double x);\n#ifdef __cplusplus\n}\n#endif\n');
 writeFileSync(join(lib,'native/cubo.c'),'#include <math.h>\n#include "cubo.h"\ndouble cubo(double x){return pow(x,3.0);}\n');
 writeFileSync(join(lib,'native/extra.c'),'#include "cubo.h"\ndouble extra(double x){return x+1;}\n');
 writeFileSync(join(lib,'estatic.config.json'),JSON.stringify({name:'cubo',native:{sources:['native/*.c'],includeDirs:['native/include'],cflags:['-O2'],linkLibraries:['m'],build:{command:'cc -Inative/include -c native/extra.c -o extra.o && ar rcs libextra.a extra.o',outputs:['libextra.a']}}}));
 // extra.c también entra en el .a por el patrón; el build aparte prueba "build".
 writeFileSync(join(lib,'index.ts'),'@include("cubo.h")\n@cpp_native("cubo") export function cubo(x:number):number;\n');
 writeFileSync(join(project,'main.ts'),'import {cubo} from "cubo/index";\nprint(cubo(2));\n');
 writeFileSync(join(project,'estatic.config.json'),JSON.stringify({entry:'main.ts',aliases:{cubo:'lib'},dependencies:{cubo:{url:'file:///no/existe',version:'1.0.0'}},output:{cpp:'build/app.cpp',binary:'build/app'}}));
 const config=join(project,'estatic.config.json');
 let r=spawnSync(compiler,['run','--config',config],{cwd:project,encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(r.stdout.trim().split('\n').pop(),'8');
 const archives=()=>readdirSync(join(lib,'.estatic-build'),{recursive:true}).map(String).filter(f=>f.endsWith('libcubo.a'));
 assert.equal(archives().length,1);assert(existsSync(join(lib,'libextra.a')));const before=statSync(join(lib,'.estatic-build',archives()[0])).mtimeMs;
 writeFileSync(join(project,'main.ts'),'import {cubo} from "cubo/index";\nprint(cubo(3));\n');
 r=spawnSync(compiler,['run','--config',config],{cwd:project,encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.equal(r.status,0,r.stdout+r.stderr);assert.equal(r.stdout.trim().split('\n').pop(),'27');
 assert.equal(archives().length,1);assert.equal(statSync(join(lib,'.estatic-build',archives()[0])).mtimeMs,before,'el .a se reutiliza');
 // Una fuente que no compila da un error claro.
 writeFileSync(join(lib,'native/cubo.c'),'esto no es C\n');
 r=spawnSync(compiler,['run','--config',config],{cwd:project,encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.notEqual(r.status,0);assert.match(r.stdout+r.stderr,/No se pudo compilar .*cubo\.c/);
});
// #444: una cabecera de librería hallada por native.includeDirs entra en la clave de los objetos.
test('cambiar una cabecera de native.includeDirs recompila: el binario no usa el código antiguo (#444)',()=>{
 const project=mkdtempSync(join(directory,'header-dep-'));const lib=join(project,'lib');
 for(const dir of ['native','app'])mkdirSync(join(lib,dir),{recursive:true});
 const header=(value:number)=>'#pragma once\nnamespace demo { inline double value() { return '+value+'; } }\n';
 writeFileSync(join(lib,'native/demo.hpp'),header(1));writeFileSync(join(lib,'native/demo_base.hpp'),'#pragma once\ninline double base() { return 10; }\n');
 writeFileSync(join(lib,'estatic.config.json'),JSON.stringify({name:'demo',native:{includeDirs:['native']}}));
 writeFileSync(join(lib,'demo.ts'),'@include("demo.hpp")\n@cpp_native("demo::value") export function value():number;\n');
 writeFileSync(join(project,'main.ts'),'import {value} from "demo/demo";\nprint(value());\n');
 writeFileSync(join(project,'estatic.config.json'),JSON.stringify({entry:'main.ts',aliases:{demo:'lib'},dependencies:{demo:{url:'file:///no/existe',version:'1.0.0'}},output:{cpp:'build/app.cpp',binary:'build/app'}}));
 const config=join(project,'estatic.config.json');const env={...process.env,ESTC_ROOT:root,XDG_CACHE_HOME:join(project,'cache')};
 const run=()=>{const r=spawnSync(compiler,['run','--config',config],{cwd:project,encoding:'utf8',env});assert.equal(r.status,0,r.stdout+r.stderr);return r.stdout.trim().split('\n').pop();};
 assert.equal(run(),'1');
 writeFileSync(join(lib,'native/demo.hpp'),header(2));
 assert.equal(run(),'2','la cabecera cambió y el binario sigue con el valor antiguo');
 // También las cabeceras que esa cabecera incluye.
 writeFileSync(join(lib,'native/demo.hpp'),'#pragma once\n#include "demo_base.hpp"\nnamespace demo { inline double value() { return base(); } }\n');
 assert.equal(run(),'10');
 writeFileSync(join(lib,'native/demo_base.hpp'),'#pragma once\ninline double base() { return 20; }\n');
 assert.equal(run(),'20');
});
// #215 tanda 4: bindings de la distribución en runtime/bindings/<nombre>/.
test('binding de la distribución: estatic:zlib compila su .a una vez y solo enlaza -lz si se importa (#215)',()=>{
 const work=mkdtempSync(join(directory,'binding-'));const binding=join(root,'runtime/bindings/zlib');rmSync(join(binding,'.estatic-build'),{recursive:true,force:true});
 const build=(source:string)=>{const entry=join(work,'main.ets');writeFileSync(entry,source);const r=spawnSync(compiler,[entry,'-o',join(work,'main.cpp'),'--binary',join(work,'main'),'--build','--verbose','--no-progress'],{encoding:'utf8',env:{...process.env,ESTC_ROOT:root,ESTC_OBJECT_CACHE:join(work,'objects')}});assert.equal(r.status,0,r.stdout+r.stderr);return r.stdout+r.stderr;};
 const program='import { crc32, adler32, deflate, inflate } from "estatic:zlib";\nconst text: string = "hola hola hola hola hola hola";\nconst packed: string = deflate(text, 9);\nprint(crc32("123456789"));\nprint(adler32("Wikipedia"));\nprint(packed.length < text.length);\nprint(inflate(packed, text.length) == text);\n';
 let log=build(program);assert.match(log,/ -lz\b/);assert.match(log,/libzlib\.a/);
 assert.equal(spawnSync(join(work,'main'),[],{encoding:'utf8'}).stdout,'3421780262\n300286872\ntrue\ntrue\n');
 const archives=()=>readdirSync(join(binding,'.estatic-build'),{recursive:true}).map(String).filter(f=>f.endsWith('libzlib.a'));
 assert.equal(archives().length,1);const before=statSync(join(binding,'.estatic-build',archives()[0])).mtimeMs;
 build(program.replace('"123456789"','"abc"'));assert.equal(statSync(join(binding,'.estatic-build',archives()[0])).mtimeMs,before,'el .a se reutiliza');
 log=build('print(1);\n');assert.doesNotMatch(log,/ -lz\b|libzlib/);
 // install.sh las precompila con --prepare-bindings.
 const prepared=spawnSync(compiler,['--prepare-bindings'],{encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.equal(prepared.status,0,prepared.stderr);assert.match(prepared.stdout,/^binding zlib: .*libzlib\.a$/m);
 // Sin GTK la de webview se omite; con GTK se compila.
 assert.match(prepared.stdout,/^(omitida )?binding webview: /m);
});
// estatic:webview: necesita GTK y WebKitGTK; sin ellos el test se salta.
const gtk=spawnSync('pkg-config',['--exists','gtk+-3.0','webkit2gtk-4.1']).status===0;
const xvfb=spawnSync('xvfb-run',['--help']).status===0;
const page='<!doctype html><meta charset="utf-8"><script>(async()=>{const a=await window.estatic("echo","Ñandú \\"1\\"");await window.estatic("quit",a);})();</script>';
function webviewProgram(asynchronous:boolean){const work=mkdtempSync(join(directory,'webview-'));mkdirSync(join(work,'dist'));writeFileSync(join(work,'dist/index.html'),page);
 const handler=asynchronous?'runAsync(async (name: string, payload: string): Promise<string> => { await sleep(100); if (name == "quit") { print(payload); quit(); } return "eco " + payload; });':'run((name: string, payload: string): string => { if (name == "quit") { print(payload); quit(); } return "eco " + payload; });';
 writeFileSync(join(work,'main.ts'),'import { serveDirectory, run, runAsync, quit } from "estatic:webview";\nfunction main(): void { serveDirectory("dist"); '+handler+' }\nmain();\n');
 const built=spawnSync(compiler,[join(work,'main.ts'),'-o',join(work,'main.cpp'),'--binary',join(work,'main'),'--build','--no-progress'],{encoding:'utf8',env:{...process.env,ESTC_ROOT:root}});assert.equal(built.status,0,built.stdout+built.stderr);return work;}
for(const asynchronous of [false,true]){const kind=asynchronous?'async':'síncrono';
 test('estatic:webview '+kind+': el puente responde en la ventana nativa',{skip:!gtk||!xvfb},()=>{
  const work=webviewProgram(asynchronous);
  const r=spawnSync('xvfb-run',['-a',join(work,'main')],{cwd:work,encoding:'utf8',timeout:60000,env:{...process.env,WEBKIT_DISABLE_COMPOSITING_MODE:'1'}});
  assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/eco Ñandú "1"/);
 });
 test('estatic:webview '+kind+': el puente responde en modo navegador',{skip:!gtk},async()=>{
  const work=webviewProgram(asynchronous);
  const child=spawn(join(work,'main'),[],{cwd:work,env:{...process.env,ESTATIC_WEBVIEW_BROWSER:'1'},timeout:60000});
  let output='';const exited=new Promise(done=>child.on('exit',done));
  const url=await new Promise<string>(done=>child.stdout.on('data',data=>{output+=data;const found=/http\S+/.exec(output);if(found)done(found[0]);}));
  const token=/X-Estatic':'([^']+)'/.exec(await (await fetch(url)).text())![1];
  const call=async(name:string,body:string)=>(await fetch(url+'__estatic',{method:'POST',body,headers:{'X-Estatic':token,'X-Name':name}})).text();
  assert.equal(await call('echo','hola'),'eco hola');assert.equal((await fetch(url+'__estatic',{method:'POST',body:'x'})).status,403);
  assert.equal(await call('quit','fin'),'eco fin');assert.equal(await exited,0);assert.match(output,/fin/);
 });
}
// #361: -O0 por defecto (compila antes); --release añade compiler.releaseFlags (o -O2).
test('etsc --release optimiza y sin él compila con -O0 (#361)',()=>{
 const entry=join(directory,'release.ets');writeFileSync(entry,'print(6*7);\n');
 const build=(extra:string[])=>{const r=spawnSync(compiler,[entry,'-o',join(directory,'release.cpp'),'--binary',join(directory,'release'),'--build','--verbose','--unity',...extra],{encoding:'utf8',env:{...process.env,ESTC_ROOT:root,ESTC_OBJECT_CACHE:join(directory,'objects-release')}});assert.equal(r.status,0,r.stderr);return r.stdout+r.stderr;};
 assert.doesNotMatch(build([]),/ -O2\b/);
 assert.match(build(['--release']),/ -O2\b/);
 assert.equal(spawnSync(join(directory,'release'),[],{encoding:'utf8'}).stdout,'42\n');
});
