// Adaptador de las pruebas: el análisis, el lowering y la emisión de C++ los
// hace el compilador ETS; aquí solo se lanzan procesos.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { root } from "../root.ts";
import { runtimeArchive } from "../build/runtime-cache.ts";
import type { IrCppResult, IrProject } from "./project.ts";

export async function buildIrFrontend(directory=join(root,"build/compiler/ir-cpp"), detail:(text:string)=>void=()=>{}):Promise<string> {
  if(existsSync(join(root,"installation.json"))){
    const binary=join(root,"native/frontend");
    if(!existsSync(binary))throw new Error("Instalación incompleta: falta native/frontend; vuelve a ejecutar install.sh");
    detail(`Frontend instalado: ${JSON.stringify(binary)}`);
    return binary;
  }
  detail("Comprobando caché del frontend nativo");
  const hash=createHash("sha256").update(root).update(process.platform).update(process.arch).update(process.env.CXX??"g++");
  for(const folder of ["compiler","runtime"])for(const path of readdirSync(join(root,folder),{recursive:true}).map(String).filter(p=>/\.(ts|ets|hpp|cpp)$/.test(p)&&!p.endsWith(".test.ts")).sort())hash.update(folder+"/"+path).update(readFileSync(join(root,folder,path)));
  hash.update(readFileSync(join(root,"package.json")));
  const identity=hash.digest("hex"),stamp=join(directory,"frontend.sha256"),binary=join(directory,"modules-demo");
  if(existsSync(binary)&&existsSync(stamp)&&readFileSync(stamp,"utf8")===identity){detail(`Frontend: caché reutilizada (${binary})`);return binary;}
  detail("Frontend: caché no válida; reconstruyendo");
  const {buildLoader}=await import("../modules/build.ts");
  const built=await buildLoader(directory,"compiler/ir/demo.ts",true,"-O0",detail);writeFileSync(stamp,identity);return built;
}
export function nativeIr(binary:string, entry:string,loaderArgs:string[]=[],detail:(text:string)=>void=()=>{}):IrProject {
  // Librerías del runtime ("estatic:math" -> runtime/lib/math.ts).
  if(!loaderArgs.includes("--library"))loaderArgs=[...loaderArgs,"--library",join(root,"runtime/lib")];
  detail(`Comando frontend: ${JSON.stringify([binary,resolve(entry),...loaderArgs])}`);
  const p=spawnSync(binary,[resolve(entry),...loaderArgs],{encoding:"utf8",maxBuffer:64*1024*1024,timeout:120000});
  return decodeNativeIr(p,entry);
}
function decodeNativeIr(p:{error?:Error;status:number|null;stdout:string;stderr:string},entry:string):IrProject {
  if(p.error)throw p.error;
  if(p.status!==0){
    let details=p.stderr;
    try {const project=JSON.parse(p.stdout);details=project.diagnostics.map((d:{code:string;message:string;source?:{file:string;start:number}})=>`${d.source?.file??entry}:${d.source?.start??0}: ${d.code}: ${d.message}`).join("\n")||details;}catch{}
    throw new Error(`Native IR failed (${p.status}): ${details||p.stdout.slice(-8000)}`);
  }
  return JSON.parse(p.stdout);
}
export function buildIrCpp(result:IrCppResult,cpp:string,binary:string,cxx=process.env.CXX??"g++",flags:string[]=[],linkFlags:string[]=[],detail:(text:string)=>void=()=>{}):void {
  const args=["-std=c++20","-O0","-pthread","-fno-exceptions",`-I${root}`,...flags];
  const local=join(root,"build/libs/libuv"), libs:string[]=[],units:("libuv"|"httplib")[]=[];
  if(result.runtimeBackends.libuv) {
    if(existsSync(join(local,"include/uv.h")))args.push(`-I${local}/include`);
    units.push("libuv");
    libs.push(existsSync(join(local,"lib/libuv.a"))?join(local,"lib/libuv.a"):"-luv");
    if(process.platform==="linux")libs.push("-ldl","-lrt");
  }
  if(result.headers.includes("runtime/ets_http_httplib.hpp")){args.push("-DCPPHTTPLIB_NO_EXCEPTIONS");units.push("httplib");}
  if(result.headers.includes("runtime/ets_http_drogon.hpp")) {
    const drogon=join(root,"build/libs/drogon");
    // Drogon's public template headers require C++ exception support internally.
    args.push("-fexceptions","-I/usr/include/jsoncpp");
    if(existsSync(join(drogon,"include/drogon/drogon.h")))args.push(`-I${drogon}/include`);
    if(existsSync(join(drogon,"lib/libdrogon.a")))libs.push(`-L${drogon}/lib`);
    libs.push("-ldrogon","-ltrantor","-ljsoncpp","-luuid","-lz","-lssl","-lcrypto","-lresolv","-ldl");
  }
  if(result.runtimeBackends.tls)libs.push("-lssl","-lcrypto");
  if(result.runtimeBackends.curl)libs.push("-lcurl");
  mkdirSync(dirname(binary),{recursive:true});
  const archives=units.map(unit=>runtimeArchive(unit,cxx,args,detail));
  const command=[...args,cpp,...archives,...libs,...linkFlags,"-o",binary];
  detail(`Compilando y enlazando C++: ${JSON.stringify([cxx,...command])}`);
  const p=spawnSync(cxx,command,{encoding:"utf8",maxBuffer:8*1024*1024,timeout:180000});
  if(p.error)throw p.error;if(p.status!==0)throw new Error(`C++ compile/link failed:\n${p.stdout}${p.stderr}`);
}
