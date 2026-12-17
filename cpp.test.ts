import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { buildLoader, root } from "../modules/build.ts";
import { nativeIr } from "./cpp.ts";
import { buildNativeCompiler } from "../build/native-compiler.ts";
import type { IrCppResult, IrProject } from "./project.ts";
// El generador y el driver son los del compilador ETS de este checkout (o los de
// ESTATIC_NATIVE_CODEGEN / ESTATIC_NATIVE_BUILD, p. ej. la generación 2).
let codegen=process.env.ESTATIC_NATIVE_CODEGEN??"",builder=process.env.ESTATIC_NATIVE_BUILD??"";
const projects=new WeakMap<object,IrProject>();
function generateCppFromIr(project:IrProject):IrCppResult{
 const p=spawnSync(codegen,["--codegen-json"],{input:JSON.stringify(project),encoding:"utf8",maxBuffer:64*1024*1024});if(p.error)throw p.error;if(p.status!==0)throw new Error(p.stderr);
 const result:IrCppResult=JSON.parse(p.stdout);projects.set(result,project);return result;
}
function buildIrCpp(result:IrCppResult,cpp:string,binary:string,cxx?:string,flags:string[]=[]):void{
 const project=projects.get(result);assert(project);const jsonFile=cpp+".json";writeFileSync(jsonFile,JSON.stringify(project));
 const args=["--from-ir",jsonFile,"-o",cpp,"--binary",binary,"--build"];if(cxx)args.push("--cxx",cxx);for(const flag of flags)args.push("--cxx-flag",flag);
 if(flags.some(flag=>flag.includes("sanitize"))&&process.env.ESTATIC_TEST_DISABLE_LSAN==="1"){const header=cpp+".lsan.hpp";writeFileSync(header,'extern "C" int __lsan_is_turned_off(){return 1;}\n');args.push("--cxx-flag","-include","--cxx-flag",header);}
 const p=spawnSync(builder,args,{encoding:"utf8",timeout:180000,env:{...process.env,ESTC_ROOT:root}});assert.ifError(p.error);assert.equal(p.status,0,p.stderr);
}
const directory=mkdtempSync(join(root,"build-ir-cpp-test-"));let lower:string;
before(async()=>{
 if(codegen===""||builder===""){const compiler=await buildNativeCompiler();codegen=codegen||compiler;builder=builder||compiler;}
 lower=process.env.ESTATIC_IR_BINARY??await buildLoader(join(directory,"lower"),"compiler/ir/demo.ts",true);
});
after(()=>rmSync(directory,{recursive:true,force:true}));
function ir(source:string,files:Record<string,string>={}) {
 const dir=mkdtempSync(join(directory,"case-"));for(const [name,text]of Object.entries({"main.ets":source,...files})){mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),text);}return nativeIr(lower,join(dir,"main.ets"));
}
function execute(source:string,files:Record<string,string>={},flags:string[]=[]):string {
 const project=ir(source,files), result=generateCppFromIr(project);assert.equal(result.cpp,generateCppFromIr(project).cpp);
 const dir=mkdtempSync(join(directory,"cpp-")),cpp=join(dir,"app.cpp"),binary=join(dir,"app");writeFileSync(cpp,result.cpp+(flags.some(f=>f.includes("sanitize"))&&process.env.ESTATIC_TEST_DISABLE_LSAN==="1"?'\nextern "C" int __lsan_is_turned_off(){return 1;}\n':""));
 buildIrCpp(result,cpp,binary,undefined,flags);const p=spawnSync(binary,[],{encoding:"utf8",timeout:15000,env:flags.some(f=>f.includes("sanitize"))?{...process.env,ASAN_OPTIONS:"detect_leaks=0",LSAN_OPTIONS:"detect_leaks=0"}:process.env});assert.ifError(p.error);assert.equal(p.status,0,p.stderr);return p.stdout;
}
for(const [name,source,expected] of [
 ["string con las firmas de TypeScript",'const s="hola mundo";print(s.indexOf("o"));print(s.indexOf("o",2));print(s.lastIndexOf("o"));print(s.lastIndexOf("o",5));print(s.slice(5));print(s.slice());print(s.substring(5));print(s.substr(-5));print(s.split(" ").length);print(s.split("",3).join("-"));print(s.startsWith("mundo",5));print(s.endsWith("hola",4));print("7".padStart(3)+"|");print(s.at(-1)??"?");print(s.at(50)??"fuera");print(s.codePointAt(0)??0);print(s.concat("!","?"));print(String.fromCharCode(72,105));print(String(42)+String(true)+String("x"));print("  a ".trimLeft()+"|");print(s.charAt());',"1\n9\n9\n1\nmundo\nhola mundo\nmundo\nmundo\n2\nh-o-l\ntrue\ntrue\n  7|\no\nfuera\n104\nhola mundo!?\nHi\n42truex\na |\nh\n"],
 ["array con las firmas de TypeScript",'let a:number[]=[3,1,2];print(a.reduce((s:number,x:number):number=>s+x));print(a.reduce((s:string,x:number):string=>s+x,"r"));print(a.reduceRight((s:number,x:number):number=>s-x));print(a.map((x:number,i:number):number=>x*i).join("-"));print(a.at(-1)??0);print(a.at(9)??-1);print(a.indexOf(2));print(a.lastIndexOf(3,-1));print(a.includes(3,1));print(a.findIndex((x:number):boolean=>x<3));print(a.findLast((x:number):boolean=>x>1)??0);print(a.findLastIndex((x:number,i:number):boolean=>i<2));print(a.push(4,5));print(a.unshift(0));print(a.pop()??-1);print(a.shift()??-1);print(a.join());print(a.toSorted().join());print(a.toReversed().join());print(a.with(0,9).join());a.fill(7,1,-1);a.reverse();print(a.join());let e:number[]=[];print(e.pop()??-1);print([true,false].join("|"));',"6\nr312\n-2\n0-1-4\n2\n-1\n2\n0\nfalse\n1\n2\n1\n5\n6\n5\n0\n3,1,2,4\n1,2,3,4\n4,2,1,3\n9,1,2,4\n4,7,7,3\n-1\ntrue|false\n"],
 ["array: splice, flat, keys/values/entries, Array.isArray/of/from y print como Node (#214)",'let a:number[]=[1,2,3,4,5];print(a.splice(1,2,9,8,7));print(a);print(a.splice(-2));print(a.toSpliced(0,1));print(a.keys());print(a.values().length);print(a.entries());const n:number[][]=[[1],[2,3]];print(n.flat());const d:number[][][]=[[[1]],[[2]]];print(d.flat(2));print(Array.isArray(a));print(Array.isArray(3));print(Array.of(1,2));print(Array.from("ab"));let s:Set<number>=new Set<number>();s.add(4);print(Array.from(s,(x:number,i:number):number=>x*10+i));for(const e of a.entries())console.log(e[0],e[1]);const vacio:number[]=[];print(vacio);print(["a","it\'s"]);print([true,false]);let m:Map<string,number>=new Map<string,number>();m.set("k",1);print(m);print(s);let many:number[]=[];for(let k:number=0;k<30;k=k+1)many.push(k*7);print(many);',"[ 2, 3 ]\n[ 1, 9, 8, 7, 4, 5 ]\n[ 4, 5 ]\n[ 9, 8, 7 ]\n[ 0, 1, 2, 3 ]\n4\n[ [ 0, 1 ], [ 1, 9 ], [ 2, 8 ], [ 3, 7 ] ]\n[ 1, 2, 3 ]\n[ 1, 2 ]\ntrue\nfalse\n[ 1, 2 ]\n[ 'a', 'b' ]\n[ 40 ]\n0 1\n1 9\n2 8\n3 7\n[]\n[ 'a', \"it's\" ]\n[ true, false ]\nMap(1) { 'k' => 1 }\nSet(1) { 4 }\n[\n    0,   7,  14,  21,  28,  35,  42,  49,\n   56,  63,  70,  77,  84,  91,  98, 105,\n  112, 119, 126, 133, 140, 147, 154, 161,\n  168, 175, 182, 189, 196, 203\n]\n"],
 ["print de arrays literales constantes resuelto al compilar (#214)",'print([1,2.5,-0]);print(["a","it\'s"]);print([true,false]);print([1,2,3,4,5,6,7]);let x:number=4;print([x,5]);',"[ 1, 2.5, -0 ]\n[ 'a', \"it's\" ]\n[ true, false ]\n[\n  1, 2, 3, 4,\n  5, 6, 7\n]\n[ 4, 5 ]\n"],
 ["Map y Set en orden de inserción, constructores, keys/values/entries y for-of con desestructuración","let m: Map<string, number> = new Map<string, number>([[\"z\", 1], [\"a\", 2]]);m.set(\"m\", 3); m.delete(\"a\"); m.set(\"a\", 4); m.set(\"z\", 9);for (const [k, v] of m) console.log(k, v);console.log(Array.from(m.keys()), Array.from(m.values()), Array.from(m.entries()), m.size);let s: Set<number> = new Set<number>([5, 1, 3, 1]);s.add(2);for (const x of s) console.log(x);console.log(Array.from(s.values()), s.has(3));m.forEach((v: number) => console.log(v));m.forEach((v: number, k: string) => console.log(k, v));s.forEach((x: number) => console.log(x * 2));const t: [string, number][] = [[\"x\", 1], [\"y\", 2]];for (const [name, value] of t) console.log(name, value);for (const [i, x] of [\"p\", \"q\"].entries()) console.log(i, x);let w: Map<number, string> = new Map<number, string>();for (let i = 0; i < 100; i = i + 1) w.set(i, \"v\" + i);for (let i = 0; i < 95; i = i + 1) w.delete(i);for (const [k, v] of w) console.log(k, v);","z 9\nm 3\na 4\n[ 'z', 'm', 'a' ] [ 9, 3, 4 ] [ [ 'z', 9 ], [ 'm', 3 ], [ 'a', 4 ] ] 3\n5\n1\n3\n2\n[ 5, 1, 3, 2 ] true\n9\n3\n4\nz 9\nm 3\na 4\n10\n2\n6\n4\nx 1\ny 2\n0 p\n1 q\n95 v95\n96 v96\n97 v97\n98 v98\n99 v99\n"],
 ["escapes de strings y templates (#248)","const s:string=\"a\\fb\\vc\\bd\\0e\";console.log(s.length,s.charCodeAt(1),s.charCodeAt(3),s.charCodeAt(5),s.charCodeAt(7));console.log(\"\\x41B\\u{43}\",\"\\u{1F600}\"==\"\ud83d\ude00\",\"\\q\");const t:string=`x\\fyA`;console.log(t.charCodeAt(1),t);","9 12 11 8 0\nABC true q\n12 x\fyA\n"],
 ["librerías del runtime estatic:math y estatic:number","import Math,{floor,PI,round,max,min,hypot,pow,sign,trunc,clz32,imul,fround} from \"estatic:math\";import Number,{parseInt,parseFloat,toFixed,toPrecision,toExponential,toString,isNaN} from \"estatic:number\";console.log(Math.floor(2.7),floor(-2.5),Math.PI,PI,round(-2.5),round(2.5),Math.max(1,5,3),max(),min(0,-0),hypot(3,4),Math.sign(-3),Math.round(-0.4),trunc(-4.7),clz32(1),imul(3,4),fround(5.5),Math.sqrt(16),Math.cbrt(27),Math.abs(-2));console.log(toFixed(2.5),toFixed(1.005,2),toPrecision(123.456,4),toPrecision(0.5),toExponential(12345),toExponential(1.5,3),toString(255,16),toString(0.5,2));console.log(parseInt(\"  42px\"),parseInt(\"0x1F\"),parseInt(\"ff\",16),parseInt(\"z\",37),parseInt(\"-12.9\"),parseInt(\"\"),parseFloat(\"3.14abc\"),parseFloat(\".5\"),parseFloat(\"-Infinityx\"),parseFloat(\"1e3x\"),parseFloat(\"1e\"),parseFloat(\"abc\"));console.log(Number.isInteger(5),Number.isInteger(5.5),Number.isSafeInteger(9007199254740992),Number.MAX_SAFE_INTEGER,Number.EPSILON,Number.MAX_VALUE,Number.MIN_VALUE,isNaN(Number.NaN),Number.parseInt(\"101\",2));","2 -3 3.141592653589793 3.141592653589793 -2 3 5 -Infinity -0 5 -1 -0 -4 31 12 5.5 4 3 2\n3 1.00 123.5 0.5 1.2345e+4 1.500e+0 ff 0.1\n42 31 255 NaN -12 NaN 3.14 0.5 -Infinity 1000 1 NaN\ntrue false false 9007199254740991 2.220446049250313e-16 1.7976931348623157e+308 5e-324 true 5\n"],
 ["JSON.parse<T> constante construido al compilar: anidados, null, campos de más y escapes (#273)","import JSON from \"estatic:json\";\ninterface Dir { calle: string; num: number }\ninterface Persona { nombre: string; edad: number; alias?: string; dir: Dir; notas: string[]; ok: boolean; jefe?: Dir }\nconst r = JSON.parse<Persona>('{ \"nombre\": \"Ana \\\\\"la\\\\\" B\", \"edad\": 30.5, \"dir\": {\"num\": 7, \"calle\": \"Mayor\"}, \"notas\": [\"x\", \"y\\\\nz\"], \"ok\": true, \"jefe\": null, \"sobra\": {\"a\": [1, {\"b\": \"}\"}]} }');\nif (r.isOk()) { const v = r.value(); console.log(v.nombre, v.edad, v.alias ?? \"-\", v.dir.calle, v.dir.num, v.notas.length, v.notas[1], v.ok, v.jefe === undefined); }\n","Ana \"la\" B 30.5 - Mayor 7 2 y\nz true true\n"],
 ["librer\u00eda del runtime estatic:json","import JSON from \"estatic:json\";function texto(s: string): string { return s; }class Direccion { calle: string; numero: number; constructor(c: string, n: number) { this.calle = c; this.numero = n; } }class Usuario { nombre: string; edad: number; activo: boolean; etiquetas: string[]; direccion: Direccion; apodo: string | undefined; constructor() { this.nombre = \"Ana\"; this.edad = 30; this.activo = true; this.etiquetas = [\"a\", \"b\"]; this.direccion = new Direccion(\"Mayor\", 5); this.apodo = undefined; } }const u: Usuario = new Usuario();console.log(JSON.stringify(u));console.log(JSON.stringify(u, undefined, 2));console.log(JSON.stringify([1, 2.5, -0]), JSON.stringify(\"a\\\"b\\n\"), JSON.stringify(true), JSON.stringify([[1], [2]]));const r = JSON.parse<Usuario>(texto('{\"nombre\":\"Luis\",\"edad\":41,\"activo\":false,\"etiquetas\":[\"x\"],\"direccion\":{\"calle\":\"Sol\",\"numero\":2}}'));if (r.isOk()) { const v: Usuario = r.value(); console.log(v.nombre, v.edad, v.activo, v.etiquetas.length, v.direccion.calle, v.apodo === undefined); }const malo = JSON.parse<Usuario>(texto('{\"nombre\":\"Luis\"}'));if (!malo.isOk()) console.log(malo.error().name, malo.error().message);const tipo = JSON.parse<Usuario>(texto('{\"nombre\":1}'));if (!tipo.isOk()) console.log(tipo.error().message);const roto = JSON.parse<number[]>(texto(\"[1,2\"));if (!roto.isOk()) console.log(roto.error().name);const nums = JSON.parse<number[]>(texto(\"[1, 2, 3]\"));if (nums.isOk()) console.log(nums.value().length, nums.value()[2]);const dyn = JSON.parse(texto('{\"a\":[1,\"x\",null]}'));if (dyn.isOk()) console.log(JSON.stringify(dyn.value()));","{\"nombre\":\"Ana\",\"edad\":30,\"activo\":true,\"etiquetas\":[\"a\",\"b\"],\"direccion\":{\"calle\":\"Mayor\",\"numero\":5}}\n{\n  \"nombre\": \"Ana\",\n  \"edad\": 30,\n  \"activo\": true,\n  \"etiquetas\": [\n    \"a\",\n    \"b\"\n  ],\n  \"direccion\": {\n    \"calle\": \"Mayor\",\n    \"numero\": 5\n  }\n}\n[1,2.5,0] \"a\\\"b\\n\" true [[1],[2]]\nLuis 41 false 1 Sol true\nSyntaxError falta el campo 'edad' en $\nse esperaba string en $.nombre y hay number\nSyntaxError\n3 3\n{\"a\":[1,\"x\",null]}\n"],
 ["librer\u00eda del runtime estatic:regexp y literales /re/flags","import RegExp from \"estatic:regexp\";\nconst fecha = new RegExp(\"(\\\\d{4})-(\\\\d{2})-(\\\\d{2})\");\nconst m = fecha.exec(\"hoy es 2024-01-15, ma\u00f1ana no\");\nif (m !== undefined) console.log(m[0], m[1], m[2], m[3], fecha.lastMatchIndex);\nconsole.log(fecha.test(\"sin fecha\"), /^a+b$/i.test(\"AAAb\"), /x/.source, /x/gi.flags);\nconst g = /\\d+/g;\nconst r1 = g.exec(\"a1b22c333\"); const r2 = g.exec(\"a1b22c333\");\nif (r1 !== undefined && r2 !== undefined) console.log(r1[0], r2[0], g.lastIndex);\nconsole.log(\"a1b22c333\".replace(/\\d+/g, \"#\"), \"a1b22\".replace(/\\d+/, \"#\"), \"x-y\".replace(/(\\w)-(\\w)/, \"$2-$1\"));\nconsole.log(\"a, b;c ,d\".split(/\\s*[,;]\\s*/), \"abc\".split(/(?:)/), \"a,b,\".split(/,/));\nconst todos = \"a1b22c333\".match(/\\d+/g); const uno = \"v12.3\".match(/(\\d+)\\.(\\d+)/);\nif (todos !== undefined && uno !== undefined) console.log(todos, uno[1], uno[2]);\nconsole.log(\"hola\".match(/z/) === undefined, \"buscar aqu\u00ed\".search(/aqu/), \"aaa\".replaceAll(/a/g, \"b\"));\nfor (const par of \"k1=v1&k2=v2\".matchAll(/(\\w+)=(\\w+)/g)) console.log(par[1], par[2]);\nconst ratio = 10 / 2 / 5; console.log(ratio);\n","2024-01-15 2024 01 15 7\nfalse true x gi\n1 22 5\na#b#c# a#b22 y-x\n[ 'a', 'b', 'c', 'd' ] [ 'a', 'b', 'c' ] [ 'a', 'b', '' ]\n[ '1', '22', '333' ] 12 3\ntrue 7 bbb\nk1 v1\nk2 v2\n1\n"],
 ["JSON.parse con texto constante: tipo deducido y comprobado al compilar (#273)","import JSON, { parse } from \"estatic:json\";interface U { nombre: string; edad: number; apodo?: string }const r = JSON.parse('{\"nombre\":\"Ana\",\"edad\":30,\"tags\":[\"a\",\"b\"],\"dir\":{\"calle\":\"Mayor\",\"num\":2},\"mixto\":[1,\"y\"],\"vacio\":[],\"nada\":null}');if (r.isOk()) { const v = r.value(); console.log(v.nombre, v.edad, v.tags.length, v.dir.calle, v.dir.num, v.mixto.length, v.vacio.length); }const a = JSON.parse<U>('{\"nombre\":\"Ana\",\"edad\":30}');const b = parse<U>('{\"nombre\":\"Luis\",\"edad\":1,\"apodo\":\"L\",\"extra\":true}');if (a.isOk() && b.isOk()) console.log(a.value().nombre, a.value().apodo === undefined, b.value().apodo ?? \"-\");","Ana 30 2 Mayor 2 2 0\nAna true L\n"],
 ["estatic:json: tuplas, Map, uniones y null","import JSON from \"estatic:json\";function texto(s: string): string { return s; }class Punto { x: number; y: number; nota: string | undefined; constructor() { this.x = 0; this.y = 0; this.nota = undefined; } }const p = JSON.parse<Punto>(texto('{\"x\":1.5,\"y\":-2,\"nota\":null,\"extra\":true}'));if (p.isOk()) console.log(p.value().x, p.value().y, p.value().nota === undefined, JSON.stringify(p.value()));const t = JSON.parse<[string, number]>(texto('[\"a\", 3]'));if (t.isOk()) console.log(t.value()[0], t.value()[1], JSON.stringify(t.value()));const m = JSON.parse<Map<string, number>>('{\"uno\":1,\"dos\":2}');if (m.isOk()) console.log(m.value().size, m.value().get(\"dos\") ?? 0, JSON.stringify(m.value()));type Valor = number | string;const u = JSON.parse<Valor[]>(texto('[1,\"b\",3]'));if (u.isOk()) console.log(u.value().length, JSON.stringify(u.value()));const corto = JSON.parse<[string, number]>(texto('[\"a\"]'));if (!corto.isOk()) console.log(corto.error().message);console.log(JSON.stringify([1, 2], undefined, \"--\"), JSON.stringify(0 / 0), JSON.stringify(\"\u00f1\\t\"));","1.5 -2 true {\"x\":1.5,\"y\":-2}\na 3 [\"a\",3]\n2 2 {}\n3 [1,\"b\",3]\nse esperaban 2 elementos en $ y hay 1\n[\n--1,\n--2\n] null \"\u00f1\\t\"\n"],
 ["estatic:json: acceso a un JsonValue (objectGet, asString, arrayLength...)","import JSON, { jsonObjectGet, jsonAsString, objectGet, objectKeys, arrayGet, arrayLength, asString, asNumber, asBool, isObject, isArray, isString, isNumber, isBool, isNull, escape } from \"estatic:json\";const r = JSON.parse<JsonValue>('{\"nombre\":\"Ana\",\"edad\":30,\"activo\":true,\"nada\":null,\"tags\":[\"a\",\"b\"]}');if (r.isOk()) { const v = r.value();print(isObject(v));print(asString(objectGet(v, \"nombre\")));print(asNumber(objectGet(v, \"edad\")));print(asBool(objectGet(v, \"activo\")));print(isNull(objectGet(v, \"nada\")));print(isString(objectGet(v, \"nombre\")));print(isNumber(objectGet(v, \"edad\")));print(isBool(objectGet(v, \"activo\")));print(isArray(objectGet(v, \"tags\")));print(arrayLength(objectGet(v, \"tags\")));print(asString(arrayGet(objectGet(v, \"tags\"), 1)));print(objectKeys(v).length);\nprint(jsonAsString(jsonObjectGet(v, \"nombre\")));\nprint(JSON.asString(JSON.objectGet(v, \"nombre\")));} print(escape(\"a\\\"b\"));","true\nAna\n30\ntrue\ntrue\ntrue\ntrue\ntrue\ntrue\n2\nb\n5\nAna\nAna\na\\\"b\n"],
 ["librer\u00eda del runtime estatic:date","import Date, { parse, UTC } from \"estatic:date\";const t: number = Date.UTC(2024, 0, 15, 10, 30, 5, 123);const d: Date = new Date(t);console.log(t, d.toISOString(), d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());console.log(d.toUTCString(), d.toJSON());console.log(Date.parse(\"2024-01-15\"), parse(\"2024-01-15T10:30:05.123Z\"), parse(\"2024-01-15T10:30:05+02:00\"), parse(\"+275760-09-13T00:00:00.000Z\"), parse(\"2024-02-30\"), parse(\"nada\"));console.log(UTC(99, 11, 31), Date.UTC(2024, 13, 1), Date.UTC(2024, 0, 0), new Date(-1).toISOString(), new Date(-62198755200000).toISOString());const local: Date = new Date(2024, 6, 4, 9, 8, 7, 6);console.log(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds(), local.getMilliseconds(), local.getDay());const iso: Date = new Date(\"2020-02-29T12:00:00Z\");iso.setUTCDate(31); console.log(iso.toISOString());iso.setUTCMonth(0); iso.setUTCHours(23, 59); console.log(iso.toISOString(), iso.getTime() === iso.valueOf());local.setDate(32); console.log(local.getMonth(), local.getDate(), local.getHours());const bad: Date = new Date(8.64e15 + 1);console.log(bad.getTime(), bad.getFullYear(), bad.toString(), bad.toJSON());const now: number = Date.now(); const ahora: Date = new Date();console.log(now > 1700000000000, ahora.getTime() >= now);console.log(new Date(0).toISOString(), new Date(1e12).getUTCFullYear());","1705314605123 2024-01-15T10:30:05.123Z 2024 0 15 1 10 30 5 123\nMon, 15 Jan 2024 10:30:05 GMT 2024-01-15T10:30:05.123Z\n1705276800000 1705314605123 1705307405000 8640000000000000 1709251200000 NaN\n946598400000 1738368000000 1703980800000 1969-12-31T23:59:59.999Z -000001-01-01T00:00:00.000Z\n2024 6 4 9 8 7 6 4\n2020-03-02T12:00:00.000Z\n2020-01-02T23:59:00.000Z true\n7 1 9\nNaN NaN Invalid Date null\ntrue true\n1970-01-01T00:00:00.000Z 2001\n"],
 ["parámetros ref<T>: asignar y escribir primitivos",'class S{paths:string[]=[];n:number=0;}class C{setPath(state:ref<S>,key:string,v:number):void{state.paths.push(key);state.n=v;}assign(state:ref<S>,right:S,k:boolean):void{state=(k?right:state);}restore(state:ref<S>,saved:constRef<S>):void{for(let at:number=0;at<saved.paths.length;at=at+1)this.setPath(state,saved.paths[at],at+1);}}let s=new S();let t=new S();t.paths.push("x");t.paths.push("y");t.paths.push("z");const c=new C();c.restore(s,t);print(s.paths.join(","));print(s.n);t.paths.pop();c.assign(s,t,true);print(s.paths.length);',"x,y,z\n3\n2\n"],
 ["=== y !== como == y !=",'print(1===1);print(2!==3);print("a"==="b");',"true\ntrue\nfalse\n"],
 ["print muestra los valores como JavaScript (#204, #208)",'print(true,false);print(3628800);print(0.1+0.2);print(123456789012);print("n="+0.000001);console.log(1.5,true,"x");',"truefalse\n3628800\n0.30000000000000004\n123456789012\nn=0.000001\n1.5 true x\n"],
 ["literales con exponente (#210)",'print(1e21);print(2.5e-3);print(1E3+1);',"1e+21\n0.0025\n1001\n"],
 ["cierre de genéricos seguido de = (#194)",'let m:Map<string,number>=new Map<string,number>();m.set("a",1);let xs:Array<Array<number>>=[[1]];print(m.size+xs.length);',"2\n"],
 ["push con un argumento que modifica this (#195)",'class G{names:string[];used:Map<string,number>;constructor(){this.names=[];this.used=new Map<string,number>();}name(label:string):string{this.used.set(label,1);return label;}fill():void{this.names.push(this.name("a"));}}let g=new G();g.fill();print(g.names.length);',"1\n"],
 ["T | undefined: literal, comparación y narrowing",'let x:number|undefined=undefined;if(x===undefined)print("vacio");x=5;if(x!==undefined)print(x+1);let y:string|undefined="hola";print(y===undefined);print(y!==undefined);',"vacio\n6\nfalse\ntrue\n"],
 ["T | undefined: retorno, ?? y parámetro opcional",'function buscar(n:number):string|undefined{if(n>0)return "positivo";return undefined;}const r=buscar(3);if(r!==undefined)print(r.toUpperCase());print(buscar(-1)??"nada");function f(a:number,b?:number):number{return b===undefined?a:a+b;}print(f(1));print(f(1,2));',"POSITIVO\nnada\n1\n3\n"],
 ["process argv and argc as Node properties",'import process from "estatic:process"; print(process.argc);print(process.argv.length);print(process.argv[0]==process.argv[1]?"igual":"distinto");print(process.argv.slice(2).length);',"2\n2\nigual\n0\n"],
 ["update comptime exact integers",'const n:u64=comptime(():u64=>{let value:u64=9007199254740993;const old:u64=value++;const next:u64=++value;return old+(next-value);});print(n);',"9007199254740993\n"],
 ["update references fields and closures",'function inc(n:ref<number>):number{return n++;}let n=4;print(inc(n));print(n);class C{x:number=1;inc():number{return ++this.x;}}let c=new C();print(c.inc());function run():number{let value=0;const bump=():number=>++value;bump();return bump();}print(run());',"4\n5\n2\n2\n"],
 ["update numeric widths and exact integers",'let small:i8=126;print(small++);print(++small);let exact:u64=9007199254740993;print(exact++);print(++exact);let single:f32=1.5;print(single++);print(single);',"126\n-128\n9007199254740993\n9007199254740995\n1.5\n2.5\n"],
 ["update short circuit and continue",'let n=0;const a=false&&++n>0;const b=true||n++>0;print(n);for(let i=0;i<3;i++){if(i==1)continue;print(i);}let j=2;while(j-->0)print(j);',"0\n0\n2\n1\n0\n"],
 ["update expression values and destinations",'let i=0;print(i++);print(++i);print(i--);print(--i);for(let j=0;j<3;j++){print(j);}let xs=[4];let calls=0;function index():number{calls+=1;return 0;}print(xs[index()]++);print(++xs[index()]);print(calls);print(xs[0]);',"0\n2\n2\n0\n0\n1\n2\n4\n6\n2\n6\n"],
 ["void ternary effects",'let n=0;function condition(value:boolean):boolean{n+=1;return value;}function a():void{print("a");}function b():void{print("b");}condition(true)?a():b();condition(false)?a():b();true?(false?a():b()):a();print(n);print(false?7:8);',"a\nb\nb\n2\n8\n"],
 ["multiline object properties",'interface FetchOptions{method:string;body:string;contentType:string;}const defaults:FetchOptions={\n method:"GET",\n body:"",\n contentType:"application/json"\n};print(defaults.method);print(defaults.contentType);',"GET\napplication/json\n"],
 ["operador ** y **= (#249)","let a:number=2;let b:number=10;console.log(2 ** 53,a ** b,2 ** 3 ** 2,(-2) ** 3,2 ** -1,a ** 0,4 ** 0.5);let c:number=3;c **= 2;console.log(c);let i:i32=3;let j:i32=4;console.log(i ** j);","9007199254740992 1024 512 -8 0.5 1 2\n9\n81\n"],
 ["interface dispatch",'interface Named{name():string;}class A{name():string{return "A";}}class B{name():string{return "B";}}function f(x:Named):string{return x.name();}print(f(new A()));print(f(new B()));',"A\nB\n"],
 ["interface array dispatch",'interface I{f():number;}class A{f():number{return 2;}}class B{f():number{return 3;}}let xs:I[]=[new A(),new B()];print(xs[0].f());print(xs[1].f());',"2\n3\n"],
 ["interface value copy",'interface I{n:number;inc():void;}class C{n:number=1;inc():void{this.n+=1;}}let x:I=new C();let y:I=x;y.inc();print(x.n);print(y.n);',"1\n2\n"],
 ["generic interface",'interface I{get():number;}class C<T>{value:T;get():T{return this.value;}}function f(x:I):number{return x.get();}print(f(new C<number>(7)));',"7\n"],
 ["interface narrowing conversion",'interface A{f():number;}interface B{f():number;g():number;}class C{f():number{return 4;}g():number{return 5;}}let b:B=new C();let a:A=b;print(a.f());',"4\n"],
 ["intersection dispatch",'interface A{a():number;}interface B{b():number;}class C{a():number{return 2;}b():number{return 3;}}function f(x:A&B):number{return x.a()+x.b();}print(f(new C()));',"5\n"],
 ["interface recursive container",'interface I{render():string;}class Leaf{render():string{return "L";}}class Group{children:I[];render():string{let s="";for(const child of this.children)s+=child.render();return s;}}const x:I=new Group([new Leaf(),new Group([new Leaf()])]);print(x.render());',"LL\n"],
 ["interface named arguments",'interface I{f(a:number,b:number):number;}class C{f(a:number,b:number):number{return a*10+b;}}function call(x:I):number{return x.f(b:2,a:1);}print(call(new C()));',"12\n"],
 ["literal de objeto anidado con contexto tras otras llamadas","const xs: number[] = [1, 2];const r = xs.slice(1);function h(o: { dir: { c?: string } }): string { return o.dir.c ?? \"vac\u00edo\"; }const p = { dir: { c: \"x\" }, n: 1 };console.log(h({ dir: {} }), h({ dir: { c: \"y\" } }), p.dir.c, p.n, r.length);","vacío y x 1 1\n"],
 ["undefined como argumento opcional de una funci\u00f3n gen\u00e9rica","function g<T>(v: T, r?: string[]): number { return r === undefined ? 0 : r.length; }console.log(g(1, undefined), g(1), g(1, [\"a\"]));class K { static g<T>(v: T, r?: string[]): number { return r === undefined ? 0 : r.length; } }console.log(K.g(\"x\", undefined), K.g(true));","0 0 1\n0 0\n"],
 ["literales num\u00e9ricos con redondeo correcto (#250)","const m:number=1.7976931348623157e308;console.log(m,5e-324,2.4703282292062328e-324,0.1+0.2,1e21,0x1FFFFFFFFFFFFF1,9007199254740993,1_000.5,2.2250738585072011e-308);","1.7976931348623157e+308 5e-324 5e-324 0.30000000000000004 1e+21 144115188075855860 9007199254740992 1000.5 2.225073858507201e-308\n"],
 ["interface optional conversion",'interface I{f():number;}class C{f():number{return 8;}}const c:I=new C();const x=optionalSome(c);if(x.isPresent())print(x.value().f());',"8\n"],
 ["interface generic method",'interface I{id<T>(x:T):T;}class C{id<T>(x:T):T{return x;}}function f(i:I):void{print(i.id<number>(3));print(i.id<string>("s"));}f(new C());',"3\ns\n"],
 ["interface field projection",'interface A{n:number;}interface B{n:number;f():number;}class C{n:number=4;f():number{return this.n;}}const b:B=new C();const a:A=b;print(a.n);',"4\n"],
 ["temporary argument value semantics",'function size(xs:number[]):number{xs.pop();return xs.length;}let xs=[1,2];for(let n=0;n<3;n=n+1)print(size(xs));print(xs.length);',"1\n1\n1\n2\n"],
 ["temporary constructor value semantics",'class Box{items:number[];}function make(xs:number[]):Box{return new Box(xs);}let xs=[1,2];const box=make(xs);xs.push(3);print(box.items.length);print(xs.length);',"2\n3\n"],
 ["length snapshot semantics",'let xs=[1,2];const saved=xs;xs.push(3);print(saved.length);print(xs.length);',"2\n3\n"],
 ["length mutation ordering",'let xs=[1];function grow():number{xs.push(2);return xs.length;}print(xs.length);print(grow());print(xs.length);',"1\n2\n2\n"],
 ["scalars",'let n:i32=2;n+=3;print(n*2);',"10\n"],
 ["Promise.all, race, any, allSettled y resolve","class Error { message: string; constructor(m: string) { this.message = m; } }async function doble(n: number): Promise<number> { await sleep(n); return n * 2; }async function main(): Promise<void> {  const todos = await Promise.all([doble(3), doble(1), doble(2)]);  console.log(todos.length, todos[0], todos[1], todos[2]);  const primero = await Promise.race([doble(30), doble(1)]);  const cualquiera = await Promise.any([doble(25), doble(2)]);  console.log(primero, cualquiera);  const asentados = await Promise.allSettled([doble(1), doble(2)]);  let suma = 0;  for (const r of asentados) if (r.isOk()) suma = suma + r.value();  console.log(asentados.length, suma);  const ya = await Promise.resolve(7);  const texto = await Promise.resolve(\"hola\");  console.log(ya, texto);}await main();","3 6 2 4\n2 4\n2 6\n7 hola\n"],
 ["typeof en ejecuci\u00f3n sobre uniones y T | U | undefined","function f(value?: number | string): string { if (value === undefined) return \"nada\"; if (typeof value == \"number\") return \"n\" + (value + 1); return \"s\" + value.length; }console.log(f(), f(41), f(\"hola\"));function g(v: number | string | boolean): string { if (typeof v == \"boolean\") return v ? \"s\u00ed\" : \"no\"; return typeof v; }function h(v?: number): string { return typeof v; }console.log(g(1), g(\"a\"), g(true), h(), h(2));class C { v: string; constructor(x?: number | string, y?: number) { if (y !== undefined) this.v = \"y\"; else if (x === undefined) this.v = \"vac\u00edo\"; else if (typeof x == \"number\") this.v = \"num \" + (x * 2); else this.v = \"texto \" + x; } }console.log(new C().v, new C(3).v, new C(\"a\").v, new C(1, 2).v);","nada n42 s4\nnumber string s\u00ed undefined number\nvac\u00edo num 6 texto a y\n"],
 ["T | U | undefined estrechado con !== undefined y typeof","function f(value?: number | string): string { if (value === undefined) return \"nada\"; if (typeof value == \"number\") return \"n\" + (value + 1); return \"s\" + value.length; }console.log(f(), f(41), f(\"hola\"));class C { v: string; constructor(x?: number | string, y?: number) { if (y !== undefined) this.v = \"y\"; else if (x === undefined) this.v = \"vac\u00edo\"; else if (typeof x == \"number\") this.v = \"num \" + x; else this.v = \"texto \" + x; } }console.log(new C().v, new C(3).v, new C(\"a\").v, new C(1, 2).v);","nada n42 s4\nvacío num 3 texto a y\n"],
 ["undefined como argumento de un par\u00e1metro T | undefined","function f(x: number | undefined): number { return x ?? 7; }console.log(f(undefined), f(3));class F { c: number | undefined; constructor(c: number | undefined) { this.c = c; } }let a: F = new F(undefined);let b: F = new F(5);console.log(a.c ?? 1, b.c ?? 1);function g(s: string, t: string | undefined = undefined): string { return s + (t ?? \"-\"); }console.log(g(\"a\"), g(\"a\", undefined), g(\"a\", \"b\"));","7 3\n1 5\na- a- ab\n"],
 ["recursion",'function f(n:number):number{if(n==0)return 1;return n*f(n-1);}print(f(5));',"120\n"],
 ["loops",'let n=0;for(let i=0;i<6;i+=1){if(i==1)continue;if(i==5)break;n+=i;}print(n);',"9\n"],
 ["short circuit",'let n=0;function f():boolean{n+=1;return true;}const x=false&&f();const y=true||f();print(n);',"0\n"],
 ["named arguments",'let n=0;function next():number{n+=1;return n;}function f(a:number,b:number):number{return a*10+b;}print(f(b:next(),a:next()));',"21\n"],
 ["arrays",'let a=[1,2];a[1]=3;print(a[0]+a[1]);',"4\n"],
 ["template literal types y Uppercase/Lowercase/Capitalize/Uncapitalize (#230)","type Evento = `on${\"click\" | \"hover\"}`;\nconst e1: Evento = \"onclick\"; const e2: Evento = \"onhover\";\ntype Getter<K extends string> = `get${Capitalize<K>}`;\nconst g: Getter<\"nombre\"> = \"getNombre\";\ntype Id = `user-${number}`;\nconst id: Id = \"user-7\";\ntype Grito = Uppercase<\"hola\" | \"adios\">;\nconst gr: Grito = \"ADIOS\";\ntype Par = `${\"a\" | \"b\"}${1 | 2}`;\nconst par: Par = \"b2\";\nfunction Lower(x: Lowercase<\"X\" | \"Y\">): string { return x; }\nconsole.log(e1, e2, g, id, gr, par, Lower(\"x\"));\n","onclick onhover getNombre user-7 ADIOS b2 x\n"],
 ["type predicates: x is T estrecha en las dos ramas del if y asserts x is T después (#231)","class Usuario { nombre: string; constructor(n: string) { this.nombre = n; } }\nclass Fallo { motivo: string; constructor(m: string) { this.motivo = m; } }\nfunction esUsuario(x: Usuario | Fallo): x is Usuario { return x instanceof Usuario; }\nfunction esTexto(x: string | number): x is string { return typeof x == \"string\"; }\nfunction describir(v: Usuario | Fallo): string { if (esUsuario(v)) return \"u:\" + v.nombre; return \"f:\" + v.motivo; }\nfunction medir(v: string | number): number { if (!esTexto(v)) return v + 1; return v.length; }\nfunction exigeTexto(x: string | number): asserts x is string { if (typeof x != \"string\") print(\"no es texto\"); }\nfunction largo(v: string | number): number { exigeTexto(v); return v.length; }\nconsole.log(describir(new Usuario(\"ana\")), describir(new Fallo(\"x\")), medir(\"hola\"), medir(4), largo(\"abc\"));\n","u:ana f:x 4 5 3\n"],
 ["index signatures [clave: string]: T como diccionario (#232)","interface Config { [clave: string]: number }\ninterface Nombres { [id: number]: string; }\nconst c: Config = {}; c[\"a\"] = 1; c[\"b\"] = 2;\nconst n: Nombres = new Map<number, string>(); n.set(7, \"siete\");\nfunction total(x: Config): number { let s = 0; for (const k of Object.keys(x)) s = s + (x[k] ?? 0); return s; }\nconst inline: { [k: string]: boolean } = { si: true };\nconsole.log(total(c), n.get(7) ?? \"-\", c[\"z\"] ?? 0, \"a\" in c, inline[\"si\"] ?? false);\n","3 siete 0 true true\n"],
 ["as const: tuplas de literales y objetos readonly (#234)","const colores = [\"rojo\", \"verde\"] as const;\nconst cfg = { modo: \"dev\", nivel: 2, activo: true } as const;\ntype Color = (typeof colores)[number];\nconst c: Color = \"verde\";\nfunction modo(x: \"dev\" | \"prod\"): string { return x; }\nconsole.log(colores[0], colores[1], modo(cfg.modo), cfg.nivel + 1, cfg.activo, c);\n","rojo verde dev 3 true verde\n"],
 ["never: funciones que no terminan y comprobación exhaustiva (#236)","function comprobar(x: never): never { print(\"imposible\"); while (true) {} }\nfunction largo(v: number | string): number {\n  if (typeof v == \"number\") return v;\n  if (typeof v == \"string\") return v.length;\n  return comprobar(v);\n}\nfunction nunca(): never { while (true) {} }\nfunction falla(codigo: number): never { if (codigo > 0) nunca(); nunca(); }\nconsole.log(largo(4), largo(\"hola\"));\n","4 4\n"],
 ["parámetros de tipo <const T>: el literal exacto del argumento (#235)","function rutas<const T>(r: T): T { return r; }\nfunction primero<const T>(x: T): T { return x; }\nconst r = rutas([\"/a\", \"/b\"]);\nconst a: \"/a\" = r[0];\nconst uno: 1 = primero(1);\nfunction libre<T>(x: T): T { return x; }\nconst n: number = libre(1);\nconsole.log(a, r[1], uno, n);\n","/a /b 1 1\n"],
 ["readonly T[], ReadonlyArray, ReadonlyMap y ReadonlySet (#238)","function suma(xs: readonly number[]): number { let s = 0; for (const x of xs) s = s + x; return s; }\nfunction cuenta(m: ReadonlyMap<string, number>): number { return m.size + (m.get(\"a\") ?? 0); }\nfunction tiene(s: ReadonlySet<number>): boolean { return s.has(2); }\nconst lista: ReadonlyArray<number> = [1, 2, 3];\nconst m = new Map<string, number>(); m.set(\"a\", 5);\nconst s = new Set<number>(); s.add(2);\nfunction rutas<const T extends readonly string[]>(r: T): T { return r; }\nconsole.log(suma([1, 2]), suma(lista), lista.length, cuenta(m), tiene(s), rutas([\"/x\"])[0]);\n","3 6 3 6 true /x\n"],
 ["tuplas: elementos con nombre, opcionales y expandidas [...A, ...B] (#233)","type Punto = [x: number, y: number];\ntype Concat<A, B> = [...A, ...B];\ntype Fila = Concat<[string], [number, boolean]>;\nconst p: Punto = [1, 2];\nconst f: Fila = [\"a\", 2, true];\nconst opcional: [string, number?] = [\"solo\"];\nconsole.log(p[0] + p[1], f[0], f[1], f[2], opcional[0], opcional[1] ?? -1);\n","3 a 2 true solo -1\n"],
 ["bigint: literales, aritmética exacta, BigInt(x), comparación y toString (#237)","const a: bigint = 12345678901234567890n;\nconst b = 987654321987654321n;\nconst p = a * b;\nconst q = p / b;\nconst r = -a % 7n;\nconst c = BigInt(255) ** 3n;\nconst d = BigInt(\"0xff\") + 1n;\nconsole.log(p.toString(), q == a, r.toString(), c.toString(), `${d}`, a > b, typeof a, \"x\" + 1_000n);\n","12193263124676116323609205901126352690 true -1 16581375 256 true bigint x1000\n"],
 ["ArrayBuffer, typed arrays y DataView: vistas prestadas con ref(buf) (#241)","function main(): void {\n  let buf = new ArrayBuffer(8);\n  const bytes = new Uint8Array(ref(buf));\n  const dv = new DataView(ref(buf));\n  dv.setUint16(0, 513);\n  dv.setFloat32(4, 1.5, true);\n  bytes[2] = 7;\n  let suma = 0;\n  for (const b of bytes) suma = suma + b;\n  const f = new Float64Array(3);\n  f[1] = 2.5;\n  const g = new Int8Array([1, 200, -129]);\n  const copia = f.slice(1);\n  console.log(bytes[0], bytes[1], dv.getUint16(0, true), dv.getFloat32(4, true), suma, bytes.length, dv.byteLength, f.join(\"|\"), g.join(), copia.length, g.includes(-56));\n}\nmain();\n","2 1 258 1.5 265 8 8 0|2.5|0 1,-56,127 2 true\n"],
 ["rc<T> / T^: propiedad compartida, mutable y constRc de solo lectura (#243)","class Nodo { valor: number; constructor(v: number) { this.valor = v; } }\nfunction sumar(n: constRef<Nodo>): number { return n.valor; }\nfunction crecer(n: ref<Nodo>): void { n.valor = n.valor + 1; }\nconst a: Nodo^ = new Nodo(1);\nconst b: rc<Nodo> = a;\nb.valor = 5;\ncrecer(b);\nconst c: const Nodo^ = a;\nlet lista: Nodo^[] = [a, b];\nlista.push(new Nodo(9));\nconsole.log(a.valor, c.valor, sumar(a), lista.length, lista[1].valor, lista[2].valor);\n","6 6 6 3 6 9\n"],
 ["weak<T> / T~: no mantiene vivo el objeto y deref() da rc<T> | undefined (#244)","class Nodo { valor: number; constructor(v: number) { this.valor = v; } }\nfunction vivo(w: Nodo~): string { const p = w.deref(); if (p === undefined) return \"muerto\"; return \"vivo \" + p.valor; }\nclass Hijo { padre: Padre~; constructor(p: Padre~) { this.padre = p; } }\nclass Padre { nombre: string; hijos: Hijo[] = []; constructor(n: string) { this.nombre = n; } }\nfunction main(): void {\n  let a: Nodo^ = new Nodo(7);\n  const w: Nodo~ = a;\n  const antes = vivo(w);\n  a = new Nodo(8);\n  const ws: weak<Nodo>[] = [a];\n  const p: Padre^ = new Padre(\"raiz\");\n  p.hijos.push(new Hijo(p));\n  const q = p.hijos[0].padre.deref();\n  console.log(antes, vivo(w), vivo(ws[0]), q === undefined ? \"?\" : q.nombre);\n}\nmain();\n","vivo 7 muerto vivo 8 raiz\n"],
 ["WeakMap, WeakSet y WeakRef sobre rc<T> (#239)","class Clave { id: number; constructor(id: number) { this.id = id; } }\nfunction main(): void {\n  const cache = new WeakMap<Clave, string>();\n  const vistos: WeakSet<Clave> = new WeakSet<Clave>();\n  let a: Clave^ = new Clave(1);\n  const b: Clave^ = new Clave(2);\n  cache.set(a, \"uno\");\n  cache.set(b, \"dos\");\n  vistos.add(b);\n  const debil: WeakRef<Clave> = new WeakRef(b);\n  const r = debil.deref();\n  console.log(cache.get(a) ?? \"-\", cache.has(b), vistos.has(a), vistos.has(b), r === undefined ? 0 : r.id);\n  cache.delete(b);\n  a = new Clave(3);\n  console.log(cache.has(b), cache.get(a) ?? \"-\");\n}\nmain();\n","uno true false true 2\nfalse -\n"],
 ["T*? y T^? (Optional<ptr<T>>, Optional<rc<T>>) con take() (#246)","class Nodo {\n  valor: number;\n  izq: Nodo*? = undefined;\n  constructor(v: number) { this.valor = v; }\n}\nfunction main(): void {\n  let raiz: Nodo* = new Nodo(1);\n  raiz.izq = new Nodo(2);\n  const antes = raiz.izq?.valor ?? 0;\n  const hijo = raiz.izq.take();\n  const despues = raiz.izq?.valor ?? 0;\n  let tomado = 0;\n  if (hijo !== undefined) tomado = hijo.valor;\n  let vacio: Nodo^? = undefined;\n  const nada = vacio.take();\n  console.log(antes, despues, tomado, nada === undefined);\n}\nmain();\n","2 0 2 true\n"],
 ["interfaz con campos fijos e index signature: el resto va a un diccionario (#232)","interface Puntos { total: number; [jugador: string]: number }\nfunction main(): void {\n  const p: Puntos = { total: 3, ana: 1, luis: 2 };\n  p[\"eva\"] = 4;\n  p.total = p.total + 4;\n  const k = \"luis\";\n  console.log(p.total, p[\"total\"], p[\"ana\"] ?? 0, p[k] ?? 0, p[\"eva\"] ?? 0, p[\"nadie\"] ?? -1);\n}\nmain();\n","7 7 1 2 4 -1\n"],
 ["yield* delega en otro generador o en un array (#240)","function* rango(n: number): Generator<number> { for (let i = 0; i < n; i = i + 1) yield i; }\nfunction* todo(): Generator<number> { yield* rango(3); const extra = [10, 20]; yield* extra; yield 99; }\nlet s = \"\";\nfor (const x of todo()) s = s + x + \",\";\nconsole.log(s);\n","0,1,2,10,20,99,\n"],
 ["tuplas con resto [string, ...number[]] (#233)","type Fila = [string, ...number[]];\nfunction suma(f: Fila): number { return f[1] + f[2]; }\nconst f: Fila = [\"ana\", 3, 4, 5];\nconst g: [string, boolean, ...string[]] = [\"x\", true];\nconsole.log(f[0], f.length, suma(f), f[3], g.length, g[1]);\n","ana 4 7 5 2 true\n"],
 ["async function* y for await sobre AsyncGenerator (#240)","async function* cuenta(n: number): AsyncGenerator<number> {\n  for (let i = 1; i <= n; i = i + 1) { await sleep(1); yield i * 10; }\n}\nasync function main(): Promise<void> {\n  let total = 0; let vistos = \"\";\n  for await (const x of cuenta(3)) { total = total + x; vistos = vistos + x + \",\"; }\n  for await (const x of cuenta(5)) { if (x > 20) break; vistos = vistos + x + \";\"; }\n  console.log(total, vistos);\n}\nmain();\n","60 10,20,30,10;20;\n"],
 ["next(v): el yield recibe el valor y next() da done/value (#240)","function* acumula(): Generator<number, void, number> {\n  let total = 0;\n  while (true) { const v = yield total; total = total + (v ?? 1); }\n}\nfunction* dos(): Generator<string> { yield \"a\"; yield \"b\"; }\nasync function* eco(): AsyncGenerator<string, void, string> {\n  let ultimo = \"inicio\";\n  while (true) { const r = yield ultimo; ultimo = r ?? \"nada\"; }\n}\nasync function main(): Promise<void> {\n  const g = acumula();\n  const a = g.next(); const b = g.next(5); const c = g.next(); const d = g.next(10);\n  const h = dos(); const x = h.next(); const y = h.next(); const z = h.next();\n  const e = eco(); const p = await e.next(); const q = await e.next(\"hola\"); const s = await e.next();\n  console.log(a.value ?? -1, b.value ?? -1, c.value ?? -1, d.value ?? -1, x.value ?? \"-\", y.value ?? \"-\", z.done, z.value ?? \"-\", p.value ?? \"-\", q.value ?? \"-\", s.value ?? \"-\", s.done);\n}\nmain();\n","0 5 6 16 a b true - inicio hola nada false\n"],
 ["object spread { ...origen, campo: v } (#409)","interface Punto { x: number; y: number; etiqueta: string }\ninterface Pos { x: number; y: number }\nclass Base { x: number = 7; y: number = 8; }\nconst p: Punto = { x: 1, y: 2, etiqueta: \"p\" };\nconst q: Punto = { ...p, y: 3 };\nconst r = { ...q, etiqueta: \"r\" };\nconst pos: Pos = { ...p };\nconst b: Pos = { ...new Base(), x: 0 };\nconsole.log(q.x, q.y, q.etiqueta, r.y, r.etiqueta, pos.x, pos.y, b.x, b.y, p.y);\n","1 3 p 3 r 1 2 0 8 2\n"],
 ["llamar al resultado de una llamada f()() y a lista[i]() (#410)","function sumador(n: number): (x: number) => number { return (x: number): number => x + n; }\nfunction curry(a: number): (b: number) => (c: number) => number { return (b: number): (c: number) => number => (c: number): number => a + b + c; }\nconst fs: ((x: number) => number)[] = [sumador(1), sumador(10)];\nconsole.log(sumador(2)(3), fs[1](5), (sumador(100))(1), curry(1)(2)(3));\n","5 15 101 6\n"],
 ["pop/shift/find/at sobre boolean[] dan Optional<bool> (#420)","let b: boolean[] = [true, false, true, false];\nconst ultimo: boolean = b[b.length - 1];\nconst sacado = b.pop();\nconst primero = b.shift();\nconst falso = b.find((v: boolean): boolean => !v);\nconst cero = b.at(0);\nconst vacio: boolean[] = [];\nclass Caja { value: boolean = true; }\nlet cajas: Caja[] = [new Caja()];\nconst caja = cajas.pop();\nconsole.log(ultimo, sacado ?? true, primero ?? false, falso ?? true, cero ?? false, vacio.pop() ?? true, b.length, caja?.value ?? false);\n","false false true false false true 2 true\n"],
 ["sobrecargas al estilo TypeScript: firmas sin cuerpo e implementaci\u00f3n (#411)","function doble(x: number): number;\nfunction doble(x: string): string;\nfunction doble(x: number | string): number | string { if (typeof x == \"number\") return x * 2; return x + x; }\nconst a: number = doble(4);\nconst b: string = doble(\"ab\");\nconsole.log(a + 1, b.length, doble(\"x\"));\n","9 4 xx\n"],
 ["desplazamiento sin signo >>> y >>>= (#412)","let x = -8;\nconst a = x >>> 1;\nconst b = 1 >>> 0;\nconst c = -1 >>> 0;\nconst d = 5 >>> 33;\nx >>>= 28;\nconst m = new Map<string, Array<number>>();\nconsole.log(a, b, c, d, x, m.size);\n","2147483644 1 4294967295 2 15 0\n"],
 ["aserci\u00f3n de tipo con \u00e1ngulos <T>x (#413)","const x: number | string = 41;\nconst n = <number>x + 1;\nconst ys: number[] = [1, 2];\nconst zs = <number[]>ys;\nconsole.log(n, zs.length, <string>\"hola\");\n","42 2 hola\n"],
 ["tagged templates tag`a${x}b` (#414)","function etiqueta(partes: string[], ...valores: number[]): string {\n  let out = \"\";\n  for (let i = 0; i < partes.length; i = i + 1) { out = out + partes[i]; if (i < valores.length) out = out + \"[\" + valores[i] + \"]\"; }\n  return out;\n}\nconst a = 1; const b = 2;\nconsole.log(etiqueta`suma ${a} + ${b} = ${a + b}\\n`.length, etiqueta`sin valores`, etiqueta`${a}${b}`);\n","21 sin valores [1][2]\n"],
 ["arguments: los par\u00e1metros de la funci\u00f3n como array (#416)","function suma(a: number, b: number, ...resto: number[]): number { let t = 0; for (const x of arguments) t = t + x; return t; }\nfunction primero(x: string, y: number): string { return arguments[0] + arguments.length; }\nclass C { m(a: number, b: number): number { const f = (): number => arguments.length; return f() + arguments[1]; } }\nconsole.log(suma(1, 2, 3, 4), suma(5, 6), primero(\"a\", 1), new C().m(1, 10));\n","10 11 a2 12\n"],
 ["recursión profunda: el programa corre con pila grande (#430)","function depth(n: number): number { if (n == 0) return 0; return 1 + depth(n - 1); }\nconsole.log(depth(300000));\n","300000\n"],
 ["generadores function*, yield y for...of sobre Generator/Iterable (#240)","function* rango(n: number): Generator<number> { for (let i = 0; i < n; i = i + 1) yield i; }\nfunction* palabras(): Iterable<string> { yield \"a\"; yield \"b\"; return; yield \"nunca\"; }\nfunction* naturales(): IterableIterator<number> { let k = 1; while (true) { yield k; k = k + 1; } }\nlet total = 0;\nfor (const x of rango(4)) total = total + x;\nlet texto = \"\";\nfor (const w of palabras()) texto = texto + w;\nlet primeros = 0;\nfor (const k of naturales()) { if (k > 3) break; primeros = primeros + k; }\nconst g = rango(2); let vistos = 0;\nfor (const x of g) vistos = vistos + 1;\nfor (const x of g) vistos = vistos + 10;\nconsole.log(total, texto, primeros, vistos);\n","6 ab 6 2\n"],
 ["tuples",'const a:[number,string]=[2,"s"];print(a[0]);print(a[1]);',"2\ns\n"],
 ["fixed spread",'const a:number[2]=[1,2];const b:number[3]=[0,...a];print(b[2]);',"2\n"],
 ["class",'class C{x:number;constructor(n:number){this.x=n;}inc():void{this.x+=1;}}let c=new C(2);c.inc();print(c.x);',"3\n"],
 ["Map.set y Set.add encadenables (#254)","let m: Map<string, number> = new Map<string, number>();m.set(\"a\", 1).set(\"b\", 2).set(\"c\", 3);m.set(\"d\", 4);console.log(m.size, m.get(\"b\") ?? 0);let s: Set<number> = new Set<number>();s.add(1).add(2).add(2).add(3);console.log(s.size, s.has(3));const copia: Map<string, number> = m.set(\"e\", 5);console.log(copia.size, m.size);class Indice { usos: Map<string, number>; constructor() { this.usos = new Map<string, number>(); } marca(k: string): void { this.usos.set(k, 1).set(k + \"!\", 2); } }let i: Indice = new Indice(); i.marca(\"x\");console.log(i.usos.size);console.log(new Set<string>().add(\"p\").add(\"q\").size);","4 2\n3 true\n5 5\n2\n2\n"],
 ["generic default",'function f<T>(a:T,b:T[]=[a]):T[]{return b;}print(f(4)[0]);',"4\n"],
 ["tipos condicionales con distribución, never e infer (#227, #228)","type EsTexto<T> = T extends string ? \"si\" : \"no\";\nconst a: EsTexto<string> = \"si\"; const b: EsTexto<number> = \"no\";\ntype SinUndef<T> = T extends undefined ? never : T;\nconst c: SinUndef<number | undefined> = 3;\ntype Elem<T> = T extends (infer U)[] ? U : never;\nconst d: Elem<string[]> = \"x\";\ntype Res<T> = T extends Promise<infer U> ? U : T;\nconst e: Res<Promise<number>> = 4; const f: Res<boolean> = true;\ntype Ret<F> = F extends () => infer R ? R : never;\nfunction g(): string { return \"r\"; }\nconst h: Ret<typeof g> = \"ret\";\ntype Dist<T> = T extends string ? T[] : never;\nconst i: Dist<string | number> = [\"a\"];\nconsole.log(a, b, c, d, e, f, h, i.length);\n","si no 3 x 4 true ret 1\n"],
 ["generic class",'class Box<T>{constructor(public items:T[]=[]){}}const b=new Box<number>();print(b.items.length);',"0\n"],
 ["mapped types: { [K in keyof T]?: T[K] }, -?, readonly y claves literales (#226)","interface U { nombre: string; edad: number; email?: string }\ntype Opcional<T> = { [K in keyof T]?: T[K] };\ntype Banderas<T> = { [K in keyof T]: boolean };\ntype Requerido<T> = { [K in keyof T]-?: T[K] };\nconst o: Opcional<U> = { edad: 3 };\nconst b: Banderas<U> = { nombre: true, edad: false, email: true };\nconst r: Requerido<U> = { nombre: \"a\", edad: 1, email: \"e\" };\ntype Colores = { [K in \"rojo\" | \"verde\"]: number };\nconst c: Colores = { rojo: 1, verde: 2 };\nfunction total(x: Opcional<U>): number { return x.edad ?? 0; }\nconsole.log(o.edad ?? 0, o.nombre ?? \"-\", b.email, r.email, c.verde, total({ edad: 7 }));\n","3 - true e 2 7\n"],
 ["closure",'function make(n:number):(x:number)=>number{return(x:number):number=>n+x;}const f=make(10);print(f(2));',"12\n"],
 ["reference capture",'function f():number{let n=0;const bump=():void=>{n+=1;};bump();bump();return n;}print(f());',"2\n"],
 ["generic closure default",'function f<T>(a:T,b:()=>T=():T=>a):T{return b();}print(f(4));',"4\n"],
 ["callable field",'class C{f:(n:number)=>number;}const c=new C((n:number):number=>n+1);print(c.f(2));',"3\n"],
 ["owner",'class C{x:number=3;}let p:ptr<C> = new C();const q=move(p);print(q.x);',"3\n"],
 ["partial owner",'class C{x:number=2;}class Pair{a:ptr<C>;b:ptr<C>;}function f():number{let p=new Pair(new C(),new C());const a=move(p.a);return a.x;}print(f());',"2\n"],
 ["tipos entre par\u00e9ntesis en argumentos de tipo de una llamada (#270)","function f<T>(v: T[]): number { return v.length; }class K { static g<T>(v: T): T { return v; } }const a: (number | string)[] = [1, \"x\"];const b: (number | string)[][] = [[1], [\"x\", 2]];console.log(f<(number | string)>(a), f<(number | string)[]>(b));const r: (number | string)[] = K.g<(number | string)[]>(a);console.log(r.length, 1 < (2) ? \"menor\" : \"no\");","2 2\n2 menor\n"],
 ["narrowing de T | undefined sobre accesos (#213)","class Causa { message: string; constructor(m: string) { this.message = m; } }class Medio { cause: Causa | undefined; constructor() { this.cause = undefined; } }class Fallo { message: string; cause: Causa | undefined; medio: Medio | undefined; constructor(m: string) { this.message = m; this.cause = undefined; this.medio = undefined; } describe(): string { if (this.cause !== undefined) return this.message + \" <- \" + this.cause.message; return this.message; } }let e: Fallo = new Fallo(\"lectura\"); e.cause = new Causa(\"disco\");if (e.cause !== undefined) console.log(e.cause.message);if (e.cause != undefined && e.cause.message.length > 0) console.log(\"largo\", e.cause.message.length);let sola: Fallo = new Fallo(\"sola\");console.log(e.describe(), sola.describe());let m: Medio = new Medio(); m.cause = new Causa(\"hondo\"); e.medio = m;if (e.medio !== undefined && e.medio.cause !== undefined) console.log(e.medio.cause.message);","disco\nlargo 5\nlectura <- disco sola\nhondo\n"],
 ["borrow",'function inc(n:ref<number>):void{n+=1;}let n=1;inc(n);print(n);',"2\n"],
 ["assignment receiver",'let n=0;let xs:number[][]=[[1]];function next():number{n+=1;return 0;}(xs[next()]=[3]).push(4);print(n);print(xs[0].length);',"1\n2\n"],
 ["optional",'const a=optionalNone<number>();print(a??9);const b=optionalSome(2);print(b??0);',"9\n2\n"],
 ["optional call",'class C{x:number=3;get(n:number):number{return n;}}let n=0;function next():number{n+=1;return n;}const a=optionalNone<C>();const x=a?.get(next());print(x??9);print(n);',"9\n0\n"],
 ["variant",'union Choice=A(number)|B;function f(c:Choice):number{if(c.kind=="A")return c.value;return 0;}print(f(Choice.A(7)));print(f(Choice.B()));',"7\n0\n"],
 ["sum match",'let x:string|number="s";match(x,[whenType<string>(()=>print("string")),whenType<number>(()=>print("number"))]);',"string\n"],
 ["switch",'let s="";switch(2){case 1:s+="a";break;case 2:s+="b";default:s+="c";}print(s);',"bc\n"],
 ["iteration",'let sum=0;for(const x of [1,2,3])sum+=x;for(const k in [1,2])sum+=k;print(sum);',"7\n"],
 ["array literal como argumento de una gen\u00e9rica con T expl\u00edcito (#272)","function f<T>(v: T[]): number { return v.length; }class K { static g<T>(v: T[]): T[] { return v; } }console.log(f<number | string>([1, \"x\"]), K.g<number | string>([\"a\", 2, 3]).length);function h<T>(v: T, w: T[]): number { return w.length; }console.log(h<number | boolean>(1, [true, 2]));","2 3\n2\n"],
 ["gen\u00e9rica que devuelve T[] con T uni\u00f3n","function g<T>(v: T[]): T[] { return v; }class K { static g<T>(v: T[]): T[] { return v; } }const a: (number | string)[] = [\"a\", 2];console.log(g<number | string>(a).length, K.g<number | string>(a).length, g(a).length);","2 2 2\n"],
 ["const solo impide reasignar: el contenido se modifica (#212)","class P { x: number; constructor() { this.x = 1; } inc(): void { this.x = this.x + 1; } }const xs: number[] = [1, 2];xs.push(3); xs[0] = 10;console.log(xs.length, xs[0], xs);const p: P = new P();p.x = 5; p.inc();console.log(p.x);const m: Map<string, number> = new Map<string, number>();m.set(\"a\", 1); m.set(\"b\", 2); m.delete(\"a\");console.log(m.size, m.get(\"b\") ?? 0);const names: string[] = [];for (let i = 0; i < 3; i = i + 1) names.push(\"n\" + i);console.log(names.join(\",\"));function fill(): number { const acc: number[] = []; acc.push(4); acc.push(5); return acc.length + acc[1]; }console.log(fill());const counter: P = new P();const bump = (): void => { counter.inc(); };bump(); bump();console.log(counter.x);","3 10 [ 10, 2, 3 ]\n6\n1 2\nn0,n1,n2\n7\n3\n"],
 ["map",'let m=new Map<string,number>();m.set("a",1);m.set("b",2);let n=0;for(const pair of m)n+=pair[1];print(n);',"3\n"],
 ["array callbacks",'const a=[1,2,3];const b=a.map((n:number):number=>n*2);print(b.reduce((a:number,b:number):number=>a+b, 0));',"12\n"],
 ["owner callback",'class C{x:number=1;}const xs:ptr<C>[]=[new C()];xs.forEach((x:constRef<C>):void=>print(x.x));',"1\n"],
 ["readonly simple getter",'class C{x:number=7;get():number{return this.x;}}function read(c:constRef<C>):number{return c.get();}const c=new C();print(read(c));',"7\n"],
 ["readonly getter closure snapshot",'class C{x:number=1;get():number{return this.x;}}function make():()=>number{const c=new C();return ():number=>c.get();}const callback=make();print(callback());',"1\n"],
 ["readonly delegated getter",'class C{x:number=8;get():number{return this.x;}getAgain():number{return this.get();}}function read(c:constRef<C>):number{return c.getAgain();}const c=new C();print(read(c));',"8\n"],
 ["readonly generic class getter",'class Box<T>{value:T;get():T{return this.value;}}function read(box:constRef<Box<string>>):string{return box.get();}const box=new Box<string>("generic");print(read(box));',"generic\n"],
 ["readonly constPtr getter",'class C{x:number=9;get():number{return this.x;}}const c:constPtr<C> = new C();print(c.get());',"9\n"],
 ["readonly receiver with mutable output",'class C{x:number=4;copy(target:ref<number>):void{target=this.x;}}function read(c:constRef<C>):number{let n=0;c.copy(n);return n;}const c=new C();print(read(c));',"4\n"],
 ["readonly interface getter dispatch",'interface Named{name():string;}class A{name():string{return "A";}}class B{name():string{return "B";}}function read(value:Named):string{return value.name();}const a:Named=new A();const b:Named=new B();print(read(a));print(read(b));',"A\nB\n"],
 ["exact64",'const a:i64=-9223372036854775808;const b:u64=18446744073709551615;print(a);print(b);',"-9223372036854775808\n18446744073709551615\n"],
 ["integer wrap",'function f(n:i32):i32{const one:i32=1;return n+one;}print(f(2147483647));',"-2147483648\n"],
 ["comptime",'const a=comptime(():number[]=>[2,3]);print(a[1]);',"3\n"],
 ["enum",'enum Color{Red="red",Blue="blue"}print(Color.Red);',"red\n"],
 ["async",'async function f():Promise<number>{return 3;}print(await f());',"3\n"],
 ["async frame",'class C{x:number=2;}async function one():Promise<number>{return 3;}async function f():Promise<number>{const p:ptr<C> = new C();return p.x+await one();}print(await f());',"5\n"],
 ["for await",'async function one(n:number):Promise<number>{return n;}const tasks=[one(1),one(2)];let n=0;for await(const x of tasks)n+=x;print(n);',"3\n"],
 ["métodos async y static async en clases (#297)","class Contador {\n  n: number = 0;\n  async sumar(k: number): Promise<number> { await sleep(1); this.n = this.n + k; return this.n; }\n  static async doble(x: number): Promise<number> { await sleep(1); return x * 2; }\n  async dos(): Promise<void> { await this.sumar(1); await this.sumar(2); }\n}\nasync function main(): Promise<void> {\n  const c: ptr<Contador> = new Contador();\n  console.log(await c.sumar(5), await Contador.doble(4));\n  await c.dos();\n  console.log(c.n);\n}\nawait main();\n","5 8\n8\n"],
 ["sobrecarga de operadores en clases (#200)","class V {\n  x: number; y: number;\n  constructor(x: number, y: number) { this.x = x; this.y = y; }\n  \"+\"(o: constRef<V>): V { return new V(this.x + o.x, this.y + o.y); }\n  \"*\"(k: number): V { return new V(this.x * k, this.y * k); }\n  \"-\"(): V { return new V(-this.x, -this.y); }\n  \"==\"(o: constRef<V>): boolean { return this.x == o.x && this.y == o.y; }\n  \"!=\"(o: constRef<V>): boolean { return !(this == o); }\n  \"<\"(o: constRef<V>): boolean { return this.x < o.x; }\n}\nclass Lista { xs: number[] = []; \"[]\"(i: number): number { return this.xs[i]; } \"[]=\"(i: number, v: number): void { this.xs[i] = v; } }\nconst a: V = new V(1, 2); const b: V = new V(3, 4);\nconst c: V = a + b * 2;\nconsole.log(c.x, c.y, (-a).x, a == b, a != b, a < b, a + b == new V(4, 6));\nlet l: Lista = new Lista(); l.xs.push(0); l.xs.push(0); l[1] = 5;\nconsole.log(l[1] + 1, l.xs.length);\n","7 10 -1 false true true true\n6 2\n"],
 ["async sleep",'async function f():Promise<number>{await sleep(1);return 7;}print(await f());',"7\n"],
 ["optional callback",'const x=optionalSome(3);const y=optionalMap(x,(n:number):number=>n+1);print(optionalValueOr(y,0));',"4\n"],
 ["tipos de utilidad Readonly, Exclude, Extract, NonNullable, ReturnType, Parameters y Awaited (#229)","interface U { nombre: string; edad: number }\nconst r: Readonly<U> = { nombre: \"a\", edad: 1 };\ntype Letras = \"a\" | \"b\" | \"c\";\nconst x: Exclude<Letras, \"a\"> = \"b\";\nconst y: Extract<Letras, \"a\" | \"z\"> = \"a\";\nconst z: NonNullable<string | undefined> = \"z\";\nfunction suma(a: number, b: string): boolean { return a > 0 && b != \"\"; }\nconst ret: ReturnType<typeof suma> = true;\nconst args: Parameters<typeof suma> = [1, \"x\"];\nasync function f(): Promise<number> { return 2; }\nconst w: Awaited<ReturnType<typeof f>> = 5;\nconsole.log(r.nombre, x, y, z, ret, args[1], w);\n","a b a z true x 5\n"],
 ["optional owner",'class C{x:number=5;}const p=optionalSome<ptr<C>>(new C());const q=move(p).value();print(q.x);',"5\n"],
 ["symbol: Symbol(), Symbol.for, keyFor, description y clave de Map (#221)","const a: symbol = Symbol(\"x\"); const b = Symbol(\"x\"); const c = Symbol();\nconsole.log(a == b, a == a, a != b, a.toString(), c.toString(), a.description ?? \"-\", c.description ?? \"-\");\nconst r = Symbol.for(\"app\");\nconsole.log(r == Symbol.for(\"app\"), Symbol.keyFor(r) ?? \"-\", Symbol.keyFor(a) ?? \"-\", r.description ?? \"-\");\nconst m = new Map<symbol, number>(); m.set(a, 1); m.set(b, 2);\nconsole.log(m.size, m.get(a) ?? 0, m.get(b) ?? 0, typeof a, String(a));\nconsole.log(a);\n","false true true Symbol(x) Symbol() x -\ntrue app - app\n2 1 2 symbol Symbol(x)\nSymbol(x)\n"],
 ["string runtime",'const s=" hello ";print(s.trim().toUpperCase());print(Math.floor(3.8));',"HELLO\n3\n"],
 ["keyof T y acceso por índice T[\"campo\"], T[keyof T], T[number] (#224, #225)","interface U { nombre: string; edad: number; email?: string }\ntype K = keyof U;\nconst k: K = \"edad\";\ntype E = U[\"edad\"];\nconst e: E = 3;\ninterface P { a: number; b: string }\ntype V = P[keyof P];\nconst v1: V = 1; const v2: V = \"x\";\ntype El = string[][number];\nconst el: El = \"z\";\ntype Correo = U[\"email\"];\nconst sin: Correo = undefined;\nfunction clave(p: P, key: keyof P): string { return key; }\nconsole.log(k, e + 1, el, clave({ a: 1, b: \"q\" }, \"b\"), typeof v1, typeof v2, sin ?? \"-\");\n","edad 4 z b number string -\n"],
 ["json runtime",'import { jsonIsBool } from "estatic:json";const value=JSON.parseValue("true");print(jsonIsBool(value));',"true\n"],
 ["boolean places",'function yes(n:ref<boolean>):void{n=true;}let a:boolean[]=[false];yes(a[0]);print(a[0]);const b=a.map((x:boolean):boolean=>!x);print(b[0]);',"true\nfalse\n"],
 ["variadic pack",'function f<...T>(...values:T):void{print(values);}f(1,"s");',"1s\n"],
 ["patrones anidados, resto de array y huecos (#223)","interface D { calle: string; ciudad?: string }interface U { nombre: string; dir: D }const u: U = { nombre: \"Ana\", dir: { calle: \"Mayor\" } };const { nombre, dir: { calle, ciudad = \"Madrid\" } } = u;const xs: number[] = [1, 2, 3, 4];const [a, ...resto] = xs;const [, b, , d] = xs;function f(): number[] { return [5, 6, 7]; }const [p, ...q] = f();const m: number[][] = [[1, 2], [3, 4]];const [[m1, m2], [m3]] = m;function g({ dir: { ciudad = \"Sevilla\" } }: { dir: { ciudad?: string } }): string { return ciudad; }console.log(nombre, calle, ciudad, a, resto.length, resto[0], b, d, p, q.length, m1, m2, m3, g({ dir: {} }), g({ dir: { ciudad: \"Vigo\" } }));const pares: [string, number[]][] = [[\"a\", [1, 2]], [\"b\", [3]]];for (const [k, [first, ...others]] of pares) console.log(k, first, others.length);","Ana Mayor Madrid 1 3 2 2 4 5 2 1 2 3 Sevilla Vigo\na 1 1\nb 3 0\n"],
 ["tipos objeto { a: T; b?: U } en anotaciones (#223)","type Punto = { x: number; y?: number };function suma(p: Punto): number { return p.x + (p.y ?? 10); }function crea(n: string): { nombre: string; dir: { calle: string; num: number } } { return { nombre: n, dir: { calle: \"Mayor\", num: 3 } }; }const a: { y?: number; x: number } = { x: 1, y: 2 };const lista: { n: string; v: number }[] = [{ n: \"a\", v: 1 }, { n: \"b\", v: 2 }];let total = 0; for (const e of lista) total = total + e.v;const c = crea(\"Ana\");console.log(suma({ x: 1 }), suma(a), total, lista[1].n, c.nombre, c.dir.calle, c.dir.num);","11 3 3 b Ana Mayor 3\n"],
 ["literales de objeto sin tipo: forma deducida y compartida (#223)","let n = 3;const p = { n, doble: n * 2, sub: { ok: true }, nombre: \"a\" };p.n = 5;const ps = [{ v: 1, t: \"x\" }, { t: \"y\", v: 2 }];let total = 0; for (const e of ps) total = total + e.v;function area(r: { ancho: number; alto: number }): number { return r.ancho * r.alto; }const r = { alto: 2, ancho: 3 };let otra = { x: 1 }; otra = { x: 9 };console.log(p.n, p.doble, p.sub.ok, p.nombre, ps.length, total, ps[1].t, area(r), otra.x);","5 6 true a 2 3 y 6 9\n"],
 ["par\u00e1metros desestructurados con valores por defecto (#223)","function crear({ nombre, edad = 18, activo = true }: { nombre: string; edad?: number; activo?: boolean } = { nombre: \"anon\" }): string { return nombre + \":\" + edad + \":\" + activo; }function opciones({ a = 1, b = \"x\" }): string { return b + a; }const area = ({ ancho, alto }: { ancho: number; alto: number }): number => ancho * alto;class Calc { suma({ a, b }: { a: number; b: number }): number { return a + b; } }interface O { a: number; b?: string }const o: O = { a: 1 };const { a, b = \"def\" } = o;console.log(crear({ nombre: \"Ana\" }), crear({ nombre: \"Luis\", edad: 30 }), crear(), opciones({}), opciones({ a: 5 }), area({ ancho: 2, alto: 3 }), new Calc().suma({ a: 1, b: 2 }), a, b);","Ana:18:true Luis:30:true anon:18:true x1 x5 6 3 1 def\n"],
 ["floating cast",'function f(n:number):i8{return n;}print(f(3.9));',"3\n"],
 ["deferred task drop: una tarea sin await se ejecuta como en Node (#318)",'class C{x:number=2;}let hits=0;async function task(p:ptr<C>):Promise<number>{hits+=1;return p.x;}function f():void{const pending=task(new C());}f();print(hits);',"1\n"],
 ["all tasks",'async function one(n:number):Promise<number>{return n;}const ns=all([one(1),one(2)]);print(ns[0]+ns[1]);',"3\n"],
 ["distinct logical numeric alternatives",'const n:f64=2;let x:number|f64=n;match(x,[whenType<number>(()=>print("number")),whenType<f64>(()=>print("f64"))]);',"f64\n"],
 ["exact64 template",'const n:u64=18446744073709551615;print(`v=${n}`);',"v=18446744073709551615\n"],
 ["fixed nondefault values",'const xs:Result<number>[2]=[ok(1),ok(2)];print(xs[0].value());',"1\n"],
 ["resto de objeto sin anotar: toma el tipo de la variable o del parámetro (#223)","interface P { a: number; b: string; c: boolean }\nconst p: P = { a: 1, b: \"x\", c: true };\nconst { a, ...resto } = p;\nfunction f(q: P): string { const { b, ...otros } = q; return b + otros.a + otros.c; }\nconst g = (q: P): number => { const { c, ...r } = q; return r.a; };\nconsole.log(a, resto.b, resto.c, f(p), g(p));\n","1 x true x1true 1\n"],
 ["tipos derivados Partial, Required, Pick, Omit y resto de objeto","interface User { name: string; age: number; email?: string }\nfunction show(p: Partial<User>): string { return (p.name ?? \"-\") + \"/\" + (p.age ?? 0); }\nconst a: Partial<User> = { age: 3 };\nconsole.log(show(a), show({ name: \"Ana\" }));\nconst r: Required<User> = { name: \"B\", age: 2, email: \"e\" };\nconsole.log(r.email.length);\nconst pk: Pick<User, \"name\" | \"age\"> = { name: \"C\", age: 9 };\nconsole.log(pk.name, pk.age);\nconst om: Omit<User, \"email\" | \"age\"> = { name: \"D\" };\nconsole.log(om.name);\nconst u: User = { name: \"E\", age: 40, email: \"x@y\" };\nconst { name, ...resto }: User = u;\nconsole.log(name, resto.age, resto.email ?? \"?\");\nfunction f({ age, ...otros }: User): string { return otros.name + age; }\nconsole.log(f(u));\nclass Box<T> { value: T; label: string; constructor(v: T) { this.value = v; this.label = \"b\"; } }\nconst b: Partial<Box<number>> = { value: 4 };\nconsole.log(b.value ?? 0, b.label ?? \"sin\");\nclass Punto { x: number; y: number; constructor(x: number, y: number) { this.x = x; this.y = y; } norma(): number { return this.x + this.y; } }\nconst p: Pick<Punto, \"x\"> = { x: 7 };\nconsole.log(p.x);\ntype Parcial = Partial<Pick<User, \"name\" | \"email\">>;\nconst q: Parcial = {};\nconsole.log(q.name ?? \"nadie\");\nfunction datos(): User { return { name: \"F\", age: 1 }; }\nconst { age: edad, ...sinEdad }: User = datos();\nconsole.log(edad, sinEdad.name, sinEdad.email ?? \"-\");\nlet { name: nombre, ...mut }: User = datos();\nmut.age = 5; console.log(nombre, mut.age);\n","-/3 Ana/0\n1\nC 9\nD\nE 40 x@y\nE40\n4 sin\n7\nnadie\n1 F -\nF 5\n"],
 ["deducción de enteros: contadores e índices como i64 sin cambiar resultados (#285)","const xs: number[] = [5, 1, 4, 2, 3];\nlet suma: number = 0;\nfor (let i = 0; i < xs.length; i++) suma = suma + xs[i];\nlet j: number = xs.length - 1; let pasos: number = 0;\nwhile (j >= 0) { pasos += 1; j = j - 2; }\nlet mitad: number = (0 + xs.length) >> 1;\nlet mezcla: number = 1; mezcla = mezcla / 2;\nfunction f(n: number): number { let c: number = 0; for (let k = 0; k < n; k = k + 1) c++; return c; }\nlet grande: number = 9007199254740991; grande = grande + 1;\nlet neg: number = 0; neg = neg - 3;\nlet k2: number = 0; const lista: string[] = [\"a\", \"b\", \"c\"]; let unidas: string = \"\";\nfor (k2 = lista.length - 1; k2 >= 0; k2--) unidas = unidas + lista[k2] + k2;\nconsole.log(suma, pasos, j, mitad, xs[mitad], mezcla, f(10), \"i=\" + pasos, pasos / 4, grande, neg, unidas, String(neg * 2));\n","15 3 -2 2 4 0.5 10 i=3 0.75 9007199254740992 -3 c2b1a0 -6\n"],
 [".length de arrays, strings y Map sin copiar el receptor (#289)","function suma(xs: number[]): number { let s: number = 0; for (let i = 0; i < xs.length; i++) s = s + xs[i]; return s; }\nfunction cuenta(t: string): number { let n: number = 0; for (let i = 0; i < t.length; i++) if (t.charAt(i) == \"a\") n++; return n; }\nconst m: Map<string, number> = new Map<string, number>(); m.set(\"a\", 1);\nconst vacio: number[] = [];\nlet largo: number[] = []; for (let i = 0; i < 30000; i++) largo.push(1);\nlet total: number = 0; for (let r = 0; r < 50; r++) total = total + suma(largo);\nconsole.log(suma([1, 2, 3]), cuenta(\"banana\"), m.size, vacio.length, [4, 5].length, \"hola\".length, total);\n","6 3 1 0 2 4 1500000\n"],
 ["constRef admite temporales (#320)","class P { x: number; constructor(x: number) { this.x = x; } }\nfunction first(s: constRef<string>): string { return s.charAt(0); }\nfunction px(p: constRef<P>): number { return p.x; }\nfunction sum(xs: constRef<number[]>): number { let t: number = 0; for (const v of xs) t = t + v; return t; }\nfunction twice(p: P): P { return new P(p.x * 2); }\nconst a: string = \"zz\";\nconsole.log(first(a), first(\"ab\" + \"cd\"), px(new P(7)), sum([1, 2, 3]), first(\"x\".repeat(3)), px(twice(new P(5))));\n","z a 7 6 x 10\n"],
 [".length y .size sobre parámetros constRef (#334)","function len(s: constRef<string>): number { return s.length; }\nfunction count(xs: constRef<number[]>): number { return xs.length; }\nfunction size(m: constRef<Map<string, number>>): number { return m.size; }\nconst m: Map<string, number> = new Map<string, number>(); m.set(\"a\", 1); m.set(\"b\", 2);\nconst name: string = \"hola\";\nconsole.log(len(name), len(\"ab\" + \"c\"), count([1, 2, 3, 4]), size(m));\n","4 3 4 2\n"],
 ["librería estatic:process: argv, argc, env, platform, pid, cwd y exit (#292)","import process from \"estatic:process\";\nconst vars: Record<string, string> = process.env;\nconsole.log(process.argv.length == process.argc, process.argv.length >= 2, process.cwd().length > 0);\nconsole.log(\"PATH\" in vars, vars[\"ESTATIC_NO_EXISTE\"] ?? \"no\", process.platform == \"linux\" || process.platform == \"darwin\", process.pid > 0);\nprocess.exit(0);\nconsole.log(\"no llega\");\n","true true true\ntrue no true true\n"],
 ["librería estatic:path: normalize, join, resolve, relative, dirname, basename, extname, parse y format como path.posix de Node (#292)","import path, { join, relative, resolve, normalize, dirname, basename, extname, isAbsolute, parse, format, sep } from \"estatic:path\";\nconst cases: string[] = [\"\", \".\", \"..\", \"/\", \"//\", \"///a//b/\", \"a/b/../c\", \"../a/../../b\", \"/a/b/../../..\", \"./a/./b/\", \"a/\", \"/x/y.ts\", \"foo.tar.gz\", \".bashrc\", \"a/.b\", \"a/b.\", \"a..\", \"/a/b/c/\", \"a//b//c\", \"../\", \"./\", \"a/b/c/../../../..\", \"/../x\"];\nfor (const c of cases) console.log([normalize(c), dirname(c), basename(c), extname(c), isAbsolute(c) ? \"true\" : \"false\", join(c, \"x\"), join(\"a\", c), basename(c, \".gz\")].join(\"|\"));\nconsole.log(path.join()); console.log(join(\"\", \"\", \"\")); console.log(join(\"/a\", \"b\", \"../c\"));\nconsole.log(relative(\"/a/b/c\", \"/a/d\")); console.log(relative(\"/a/b\", \"/a/b/c/d\")); console.log(relative(\"/a/b/c\", \"/a\")); console.log(relative(\"/x\", \"/x\")); console.log(relative(\"/\", \"/a\")); console.log(relative(\"/a\", \"/\"));\nconsole.log(resolve(\"/a\", \"b\", \"/c\", \"d\")); console.log(path.resolve(\"/a/b\", \"../c\"));\nconst pp = parse(\"/home/u/f.txt\"); console.log([pp.root, pp.dir, pp.base, pp.ext, pp.name].join(\"|\"));\nconst q = path.parse(\"f.txt\"); console.log([q.root, q.dir, q.base, q.ext, q.name].join(\"|\"));\nconsole.log(format({ root: \"\", dir: \"/a\", base: \"b.c\", ext: \"\", name: \"\" })); console.log(format({ root: \"/\", dir: \"\", base: \"\", ext: \".e\", name: \"n\" })); console.log(format({ root: \"\", dir: \"\", base: \"\", ext: \".e\", name: \"n\" }));\nconsole.log(resolve(\"x\").startsWith(\"/\"), sep);\n",".|.|||false|x|a|\n.|.|.||false|x|a|.\n..|.|..||false|../x|.|..\n/|/|||true|/x|a/|\n/|/|||true|/x|a/|\n/a/b/|///a/|b||true|/a/b/x|a/a/b/|b\na/c|a/b/..|c||false|a/c/x|a/a/c|c\n../../b|../a/../..|b||false|../../b/x|../b|b\n/|/a/b/../..|..||true|/x|.|..\na/b/|./a/.|b||false|a/b/x|a/a/b/|b\na/|.|a||false|a/x|a/a/|a\n/x/y.ts|/x|y.ts|.ts|true|/x/y.ts/x|a/x/y.ts|y.ts\nfoo.tar.gz|.|foo.tar.gz|.gz|false|foo.tar.gz/x|a/foo.tar.gz|foo.tar\n.bashrc|.|.bashrc||false|.bashrc/x|a/.bashrc|.bashrc\na/.b|a|.b||false|a/.b/x|a/a/.b|.b\na/b.|a|b.|.|false|a/b./x|a/a/b.|b.\na..|.|a..|.|false|a../x|a/a..|a..\n/a/b/c/|/a/b|c||true|/a/b/c/x|a/a/b/c/|c\na/b/c|a//b/|c||false|a/b/c/x|a/a/b/c|c\n../|.|..||false|../x|./|..\n./|.|.||false|x|a/|.\n..|a/b/c/../../..|..||false|../x|.|..\n/x|/..|x||true|/x/x|x|x\n.\n.\n/a/c\n../../d\nc/d\n../..\n\na\n..\n/c/d\n/a/c\n/|/home/u|f.txt|.txt|f\n||f.txt|.txt|f\n/a/b.c\n/n.e\nn.e\ntrue /\n"],
 ["librería estatic:fs: síncronas, async, directorios y stat con Result<T, Error> (#292)","import fs, { writeFileSync, readFileSync, existsSync, readFile } from \"estatic:fs\";\nconst base: string = \"fs-prueba\";\nfs.rmSync(base, { recursive: true });\nconsole.log(fs.mkdirSync(base + \"/sub/dir\", { recursive: true }).isOk(), existsSync(base + \"/sub/dir\"));\nconsole.log(writeFileSync(base + \"/a.txt\", \"hola\").isOk(), fs.appendFileSync(base + \"/a.txt\", \" mundo\").isOk());\nconst leido = readFileSync(base + \"/a.txt\");\nif (leido.isOk()) console.log(leido.value());\nconsole.log(fs.copyFileSync(base + \"/a.txt\", base + \"/b.txt\").isOk(), fs.renameSync(base + \"/b.txt\", base + \"/c.txt\").isOk());\nconst lista = fs.readdirSync(base);\nif (lista.isOk()) console.log(lista.value().join(\",\"));\nconst st = fs.statSync(base + \"/a.txt\");\nif (st.isOk()) console.log(st.value().isFile(), st.value().isDirectory(), st.value().size, st.value().mtimeMs > 0);\nconst falta = readFileSync(base + \"/no.txt\");\nif (!falta.isOk()) console.log(\"error:\", falta.error().message.length > 0);\nconsole.log(fs.statSync(base + \"/no\").isOk(), fs.mkdirSync(base + \"/x/y\").isOk());\nasync function main(): Promise<void> {\n  const r = await readFile(base + \"/c.txt\");\n  if (r.isOk()) console.log(\"async:\", r.value());\n  console.log((await fs.writeFile(base + \"/d.txt\", \"d\")).isOk(), (await fs.unlink(base + \"/d.txt\")).isOk(), existsSync(base + \"/d.txt\"));\n  console.log(fs.unlinkSync(base + \"/c.txt\").isOk(), fs.rmSync(base, { recursive: true }).isOk(), existsSync(base));\n}\nawait main();\n","true true\ntrue true\nhola mundo\ntrue true\na.txt,c.txt,sub\ntrue false 10 true\nerror: true\nfalse false\nasync: hola mundo\ntrue true false\ntrue true false\n"],
 ["librerías estatic:net y estatic:dns: listen, connect, accept, read, write y lookup (#292, #296)","import net from \"estatic:net\";\nimport dns from \"estatic:dns\";\nasync function main(): Promise<void> {\n  const ip = await dns.lookup(\"localhost\");\n  console.log(\"dns\", ip.isOk() ? ip.value() : \"error\");\n  const fallo = await dns.lookup(\"no-existe.invalid\");\n  console.log(\"dns falla\", fallo.isOk());\n  const servidor = net.listen(47811, \"127.0.0.1\");\n  if (!servidor.isOk()) { console.log(\"listen fall\u00f3\"); return; }\n  const s = servidor.value();\n  const c = await net.connect(47811, \"127.0.0.1\");\n  const entrante = await s.accept();\n  if (!entrante.isOk() || !c.isOk()) { console.log(\"conexi\u00f3n fall\u00f3\"); return; }\n  const cliente = c.value(); const atendido = entrante.value();\n  await cliente.write(\"hola\");\n  const pedido = await atendido.read();\n  await atendido.write(\"eco:\" + (pedido.isOk() ? pedido.value() : \"?\"));\n  const respuesta = await cliente.read();\n  console.log(\"cliente ley\u00f3\", respuesta.isOk() ? respuesta.value() : \"error\");\n  cliente.end();\n  const cierre = await net.connect(47811, \"127.0.0.1\");\n  console.log(\"segunda conexi\u00f3n\", cierre.isOk());\n  s.close();\n  const rechazo = await net.connect(47812, \"127.0.0.1\");\n  console.log(\"connect a puerto cerrado\", rechazo.isOk());\n  console.log(\"puerto inv\u00e1lido\", net.listen(70000).isOk());\n}\nawait main();\n","dns 127.0.0.1\ndns falla false\ncliente ley\u00f3 eco:hola\nsegunda conexi\u00f3n true\nconnect a puerto cerrado false\npuerto inv\u00e1lido false\n"],
 ["estatic:net: acceptUntil termina al cancelar el token (#203)","import net from \"estatic:net\";\nasync function cancelar(source: CancellationSource): Promise<void> { await sleep(20); cancel(source); }\nasync function main(): Promise<void> {\n  const source: CancellationSource = createCancellation();\n  const opened = net.listen(34568, \"127.0.0.1\");\n  if (!opened.isOk()) return;\n  const server = opened.value();\n  spawn(cancelar(source));\n  const r = await server.acceptUntil(5000, cancellationToken(source));\n  print(r.isOk() ? \"aceptada\" : r.error().message);\n  server.close();\n}\nawait main();\n","Accept TCP cancelada\n"],
 ["% de number: atajo entero exacto, signo del cero, NaN y fracciones como fmod (#285)","const a: number[] = [14, -14, 13, -13, 7.5, -7.5, 0, 9007199254740992, 1e300];\nconst b: number[] = [7, -7, 3, 0, 2.5, 1e300];\nlet out: string = \"\";\nfor (const x of a) for (const y of b) { const r: number = x % y; out = out + (r == 0 ? (1 / r > 0 ? \"+0\" : \"-0\") : numberToString(r)) + \" \"; }\nprint(out);\n","+0 +0 2 NaN 1.5 14 -0 -0 -2 NaN -1.5 -14 6 6 1 NaN 0.5 13 -6 -6 -1 NaN -0.5 -13 0.5 0.5 1.5 NaN +0 7.5 -0.5 -0.5 -1.5 NaN -0 -7.5 +0 +0 +0 NaN +0 +0 4 4 2 NaN 2 9007199254740992 1 1 +0 NaN +0 +0 \n"],
 ["estatic:net: una escritura de 4 MB espera a que el socket sea escribible (#296)","import net, { Socket } from \"estatic:net\";\nasync function enviar(cliente: Socket, datos: string): Promise<void> {\n  const escrito = await cliente.write(datos);\n  console.log(\"escrito\", escrito.isOk() ? escrito.value() : -1);\n  cliente.end();\n}\nasync function main(): Promise<void> {\n  const servidor = net.listen(47831, \"127.0.0.1\");\n  if (!servidor.isOk()) { console.log(\"listen falló\"); return; }\n  const s = servidor.value();\n  const c = await net.connect(47831, \"127.0.0.1\");\n  const entrante = await s.accept();\n  if (!entrante.isOk() || !c.isOk()) { console.log(\"conexión falló\"); return; }\n  const atendido = entrante.value();\n  spawn(enviar(c.value(), \"x\".repeat(4000000)));\n  let total: number = 0;\n  while (true) {\n    const trozo = await atendido.read();\n    if (!trozo.isOk() || trozo.value().length == 0) break;\n    total = total + trozo.value().length;\n  }\n  console.log(\"leído\", total);\n  s.close();\n}\nawait main();\n","escrito 4000000\nleído 4000000\n"],
 ["librería estatic:terminal: sin terminal no escribe secuencias ANSI (#292)","import terminal, { color, reset, writeLine } from \"estatic:terminal\";\nconsole.log(terminal.isTTY(), terminal.supportsAnsi(), terminal.columns(), terminal.rows());\ncolor(\"green\"); writeLine(\"verde\"); reset(); terminal.write(\"fin\"); terminal.flush();\n","false false 0 0\nverde\nfin"],
 ["librería estatic:child_process: spawnSync y execSync (#292)","import child_process, { spawnSync, execSync } from \"estatic:child_process\";\nconst r = spawnSync(\"sh\", [\"-c\", \"printf out; printf err >&2; exit 3\"]);\nconsole.log(r.status, r.stdout, r.stderr, r.error === undefined);\nconst eco = spawnSync(\"cat\", [], { input: \"entrada\" });\nconsole.log(eco.status, eco.stdout);\nconst no = spawnSync(\"no-existe-este-programa\", []);\nconsole.log(no.status, no.error !== undefined);\nconst salida = execSync(\"echo hola | tr a-z A-Z\");\nconsole.log(salida.isOk() ? salida.value() : \"error\");\nconst falla = child_process.execSync(\"echo malo >&2; exit 2\");\nconsole.log(falla.isOk(), falla.isOk() ? \"\" : falla.error().message);\n","3 out err true\n0 entrada\n-1 true\nHOLA\n\nfalse Command failed: echo malo >&2; exit 2 (status 2)\nmalo\n\n"],
 ["detached task drain",'async function f():Promise<void>{await sleep(1);print("done");}spawn(f());',"done\n"],
 ["una llamada async sin await ejecuta su cuerpo y el bucle la termina (#318)",'async function main():Promise<void>{print("a");}async function f():Promise<void>{print("x");await sleep(1);print("c");}function g():void{f();print("y");}main();print("b");g();',"a\nb\nx\ny\nc\n"],
 ["el cuerpo async empieza al llamar y corre hasta su primer await, como en Node (#365)",'async function f():Promise<void>{print("a");}async function g(n:number):Promise<number>{print("start "+n);await sleep(10*(4-n));print("end "+n);return n;}async function main():Promise<void>{const p=f();print("b");await p;const p1=g(1);const p2=g(2);const p3=g(3);print(await p1+await p2+await p3);}await main();',"a\nb\nstart 1\nstart 2\nstart 3\nend 3\nend 2\nend 1\n6\n"],
 ["una tarea ya empezada no se reanuda antes de tiempo al esperarla (#318)",'async function f():Promise<number>{await sleep(5);print("f");return 1;}async function main():Promise<void>{const p=f();const q=f();print(await p+await q);}await main();',"f\nf\n2\n"],
 ["Record<K, V> (Map ordenado y struct), in, delete y Object.keys/values/entries","const edades: Record<string, number> = { ana: 30, luis: 25 };\nedades[\"eva\"] = 41;\nconst k: string = \"luis\";\nconsole.log(edades[\"ana\"] ?? 0, edades[k] ?? 0, edades[\"eva\"] ?? 0, edades[\"nadie\"] ?? -1);\nconsole.log(\"ana\" in edades, \"zoe\" in edades);\ndelete edades[\"ana\"];\nconsole.log(Object.keys(edades).join(\",\"), Object.values(edades).join(\",\"));\nfor (const [n, e] of Object.entries(edades)) console.log(n + \"=\" + e);\nfor (const n in edades) console.log(\"clave \" + n);\nconst cuenta: Record<string, number> = {};\nfor (const w of [\"a\", \"b\", \"a\"]) cuenta[w] = (cuenta[w] ?? 0) + 1;\nconsole.log(cuenta[\"a\"] ?? 0, cuenta[\"b\"] ?? 0);\nconst xy: Record<\"x\" | \"y\", number> = { x: 1, y: 2 };\nconsole.log(xy.x + xy.y, Object.keys(xy).join(\",\"), Object.values(xy).join(\",\"));\ninterface Punto { x: number; y: number; z: number }\nconst p: Punto = { x: 3, y: 4, z: 5 };\nconsole.log(Object.keys(p).length, Object.entries(p).map((e: [string, number]) => e[0] + e[1]).join(\" \"));\nfunction total(r: Record<string, number>): number { let s: number = 0; for (const v of Object.values(r)) s = s + v; return s; }\nconsole.log(total(cuenta));\n","30 25 41 -1\ntrue false\nluis,eva 25,41\nluis=25\neva=41\nclave luis\nclave eva\n2 1\n3 x,y 1,2\n3 x3 y4 z5\n3\n"],
 ["Result",'function f():Result<number>{return ok(4);}const r=f();if(r.isOk())print(r.value());',"4\n"],
] as const)test(`IR C++ executes ${name}`,()=>assert.equal(execute(source),expected));
test("IR C++ executes readonly Node owner-array visit callbacks",()=>{
 const source=`class Node {
  private children:ptr<Node>[];
  constructor(private title:string,private className:string,private page:i16){this.children=[];}
  add(child:ptr<Node>):void{this.children.push(move(child));}
  getClass():string{return this.className;}
  getTitle():string{return this.title;}
  getPage():i16{return this.page;}
  visit(callback:(node:constRef<Node>)=>void):void{
   callback(this);
   this.children.forEach((child:constRef<Node>):void=>callback(child));
  }
 }
 function make():ptr<Node>{
  let root:ptr<Node> = new Node("Documento","Node",1);
  let child:ptr<Node> = new Node("Seccion","Node",2);
  root.add(move(child));
  return move(root);
 }
 let document:ptr<Node> = make();
 document.visit((node:constRef<Node>):void=>{
  if(node.getClass()=="Node"&&node.getPage()>0)print(node.getTitle());
 });`;
 assert.equal(execute(source),"Documento\nSeccion\n");
});
// Solo el backend ETS (etsc stage 2) implementa ProcessReadable.on; ni el
// generador de referencia ni el generador C++ heredado (native.test.ts) lo hacen.
test("IR C++ executes process.stdin.on admite callbacks async (#199)",{skip:!process.env.ESTATIC_SELFHOST_COMPILER},()=>assert.equal(execute("import process from \"estatic:process\";\nprocess.stdin.on(\"data\", async (chunk: string): Promise<void> => { await sleep(5); print(\"dato \" + chunk.trim()); });\nprocess.stdin.on(\"end\", async (): Promise<void> => { await sleep(20); print(\"fin\"); });\nprint(\"listo\");\n"),"listo\nfin\n"));
test("IR C++ s = s + x y s += x añaden en sitio sin cambiar la semántica (#456)",()=>{
 const source='class Box { text: string; }\nlet g: string = "g";\nfunction run(): string {\n  let s: string = "a";\n  const t: string = s;\n  s = s + "b";\n  s += "c";\n  const x: string = "XY";\n  s = s + x;\n  let u: string = "u";\n  u = u + u;\n  u = x + u;\n  const b: Box = new Box("f");\n  b.text = b.text + "1";\n  b.text += "2";\n  g = g + s;\n  g += "!";\n  return t + "|" + s + "|" + u + "|" + b.text + "|" + g;\n}\nprint(run());\n';
 const {cpp}=generateCppFromIr(ir(source));
 assert.ok(cpp.includes(".get().append("),"s = s + x debe emitirse como append en sitio");
 assert.equal(execute(source),"a|abcXY|XYuu|f12|gabcXY!\n");
 // 1M de appends: con copia en cada vuelta esto no termina en un tiempo razonable.
 assert.equal(execute('let s: string = "";\nfor (let i: i64 = 0; i < 1000000; i = i + 1) { s += "ab"; }\nprint(s.length);\n'),"2000000\n");
});
test("IR C++ native aggregate fast paths survive seed synchronization",()=>{
 const project=ir('function count(xs:number[]):number{return xs.length;}function forward(xs:number[]):number{return count(xs);}let xs=[1,2];const n=forward(xs);print(n);print(xs.length);');
 const {cpp}=generateCppFromIr(project);
 // A size query must read the original place, not materialize an aggregate
 // snapshot first. Reintroducing that load makes compiler analysis quadratic.
 let fused=0,stores=0,calls=0;
 for(const f of project.functions){
  const uses=f.values.map(()=>0);
  for(const b of f.blocks){if(b.value>=0)uses[b.value]++;for(const i of b.instructions)for(const operand of i.operands)uses[operand]++;}
  for(const p of f.places)if(p.index>=0)uses[p.index]++;
  for(const value of f.frameValues)uses[value]++;
  for(const b of f.blocks)for(let at=0;at<b.instructions.length;at++){
   const i=b.instructions[at],next=b.instructions[at+1];
   if(i.op==='load'&&i.result>=0&&uses[i.result]===1&&i.place>=0&&f.places[i.place].kind!=='index'&&next?.op==='property'&&['length','size'].includes(next.text)&&next.operands[0]===i.result){
    assert.ok(cpp.includes(`v${next.result}.set(static_cast<double>((`),'length/size must bypass the aggregate load');fused++;
   }
   // #289: el IR ya lee la longitud de un préstamo del place (sin load previo).
   if(i.op==='borrow'&&i.text==='constRef'&&next?.op==='property'&&['length','size'].includes(next.text)&&next.operands[0]===i.result)fused++;
   if(i.op==='store'&&i.operands.length===1&&uses[i.operands[0]]===1&&at>0&&b.instructions[at-1].result===i.operands[0]){
    assert.ok(cpp.includes(`.set(v${i.operands[0]}.take());`),'adjacent single-use stores must move the temporary');stores++;
   }
   if(i.op==='call')for(const value of i.operands)if(uses[value]===1&&b.instructions.slice(0,at).some(def=>def.result===value)&&project.typeDefinitions[f.values[value]].kind==='array'){
    assert.ok(cpp.includes(`v${value}.take()`),'single-use aggregate call arguments must move the temporary');calls++;
   }
  }
 }
 assert.ok(fused>0&&stores>0&&calls>0,'fixture must exercise all three fast paths');
});
test("IR C++ tipos derivados de un tipo importado y errores del resto de objeto",()=>{
 assert.equal(execute('import { User } from "./tipos";const p: Partial<User> = { age: 2 };const u: User = { name: "A", age: 3 };const { name, ...resto }: User = u;console.log(p.age ?? 0, name, resto.age);',{"tipos.ets":'export interface User { name: string; age: number }'}),"2 A 3\n");
 assert.throws(()=>ir('interface U { a: number; b: number }function hacer(): U { return { a: 1, b: 2 }; }const u = hacer();const { a, ...r } = u;print(a);'),/necesita el tipo de la fuente/);
 assert.throws(()=>ir('interface U { a: number }const p: Pick<U, "z"> = {};'),/no tiene el campo 'z'/);
});
test("IR C++ errores de Record y Object.values",()=>{
 assert.throws(()=>ir('const r: Record<string, number> = {};r["a"] += 1;'),/r\[k\] es V \| undefined/);
 assert.throws(()=>ir('const xs: number[] = [1];print("a" in xs);'),/'in' solo se admite/);
 assert.throws(()=>ir('interface P { a: number; b: string }const p: P = { a: 1, b: "x" };print(Object.values(p).length);'),/mismo tipo/);
});
test("IR C++ executes deducción de enteros: parámetros enteros sin cambiar resultados (#285)",()=>{
 const [source,expected,files]=["import { triple } from \"./m\";\nfunction mitad(x: number): number { return x / 2; }\nfunction fib(n: number): number { if (n < 2) return n; return fib(n - 1) + fib(n - 2); }\nfunction mezcla(a: number, b: number): number { a = a + 1; return a * b; }\nfunction cambia(x: number): number { x = x / 4; return x; }\nfunction usada(x: number): number { return x - 1; }\nconst f = usada;\nconsole.log(mitad(3), fib(20), mezcla(2, 3), mezcla(1, 0.5), cambia(2), f(0.5), triple(2), mitad(-0) === 0);\n","1.5 6765 9 1 0.5 -0.5 6 true\n",{"m.ets":"export function triple(x: number): number { return x * 3; }\n"}] as const;
 assert.equal(execute(source,files),expected);
});
test("IR C++ deducción de enteros (#285): qué variables pasan a i64",()=>{
 const p:any=ir('function f(xs: number[]): number { let s: number = 0; for (let i = 0; i < xs.length; i++) s = s + xs[i]; let m: number = 1; m = m / 2; let n: number = 0; n = n + s; return s + m + n; }print(f([1,2]));');
 const fn=p.functions.find((f:any)=>f.name==="f"); const typeOf=(place:any)=>p.types[place.typeId];
 const locals=fn.places.filter((x:any)=>x.kind==="local"&&!x.parameter).map((x:any)=>typeOf(x));
 assert.deepEqual(locals,["number","i64","number","number"]);
 const q:any=ir('import { triple } from "./m";function fib(n: number): number { if (n < 2) return n; return fib(n - 1) + fib(n - 2); }function mitad(x: number): number { return x / 2; }function cambia(x: number): number { x = x / 4; return x; }function usada(x: number): number { return x; }const g = usada;print(fib(10), mitad(1.5), mitad(2), cambia(8), g(1), triple(2));',{"m.ets":"export function triple(x: number): number { return x * 3; }\n"});
 const parameters=(name:string)=>q.functions.find((f:any)=>f.name===name).parameterTypes.map((t:number)=>q.types[t]);
 assert.deepEqual(parameters("fib"),["i64"]);
 assert.deepEqual(parameters("mitad"),["number"],"una llamada pasa 1.5");
 assert.deepEqual(parameters("cambia"),["number"],"se le asigna una fracción");
 assert.deepEqual(parameters("usada"),["number"],"se usa como valor");
 assert.deepEqual(parameters("triple"),["number"],"se llama desde otro módulo");
});
test("IR C++ índices number: truncan hacia cero y NaN o fuera de rango abortan sin UB (#467)",()=>{
 const valid='const a:number[]=[10,20,30];let x:number=1.5;let y:number=0.5;y=y-1;let z:number=0;z=-z;a[x]=a[x]+1;print(a[x],a[y],a[z],a[2],[7,8][x]);';
 const cpp=generateCppFromIr(ir(valid)).cpp;
 assert.ok(cpp.includes("ets::ir::item("),"el índice pasa por ets::ir::item (y ets::ir::subscript)");
 assert.ok(!/\.at\(static_cast<std::size_t>\(/.test(cpp),"sin conversión directa de double a size_t");
 assert.equal(execute(valid),"211010308\n");
 // Con -O2 se prueba también el índice constante (GCC convertía NaN en 0 al plegarlo).
 for(const index of ["-1","0-1.5","0/0","1/0","-1/0","1e300","3"])for(const access of [`const i:number=${index};print(a[i]);`,`function f(i:number):void{a[i]=1;}f(${index});print(a[0]);`,`print([1,2,3][${index}]);`]){
  const project=ir("const a:number[]=[10,20,30];"+access),result=generateCppFromIr(project),dir=mkdtempSync(join(directory,"index-")),file=join(dir,"app.cpp"),binary=join(dir,"app");
  writeFileSync(file,result.cpp);buildIrCpp(result,file,binary,undefined,["-O2"]);
  const p=spawnSync(binary,[],{encoding:"utf8",timeout:15000});
  assert.equal(p.signal,"SIGABRT",access+" -> "+p.stdout+p.stderr);assert.equal(p.stdout,"",access);
 }
});
test("IR C++ --unchecked: -DETS_UNCHECKED quita la comprobación de rango y la salida válida no cambia",()=>{
 const valid='const a:number[]=[10,20,30];let s:number=0;for(let i:number=0;i<3;i=i+1){a[i]=a[i]+1;s=s+a[i];}print(s,a[2]);';
 const result=generateCppFromIr(ir(valid)),dir=mkdtempSync(join(directory,"unchecked-")),file=join(dir,"app.cpp"),binary=join(dir,"app");
 writeFileSync(file,result.cpp);buildIrCpp(result,file,binary,undefined,["-O2","-DETS_UNCHECKED"]);
 const p=spawnSync(binary,[],{encoding:"utf8",timeout:15000});
 assert.equal(p.stdout,"6331\n");
 assert.ok(result.cpp.includes("ets::ir::item("));
});
test("IR C++ rango en bucles contados (#472): copia sin comprobación tras una guarda; fuera de rango y desbordes abortan como antes",()=>{
 const run=(source:string,flags:string[]=["-O2"])=>{
  const result=generateCppFromIr(ir(source)),dir=mkdtempSync(join(directory,"ranges-")),file=join(dir,"app.cpp"),binary=join(dir,"app");
  writeFileSync(file,result.cpp);buildIrCpp(result,file,binary,undefined,flags);
  return {cpp:result.cpp,p:spawnSync(binary,[],{encoding:"utf8",timeout:15000})};
 };
 const head="let a:i64[]=[];for(let q:i64=0;q<8;q=q+1){a.push(q+1);}let n:i64=4;let s:i64=0;";
 // Dentro de rango: se versiona el bucle y el resultado es el mismo.
 const ok=run(head+"for(let i:i64=0;i<2;i=i+1){for(let j:i64=0;j<n;j=j+1){s=s+a[i*n+j];a[i*n+j]=0;}}print(s,a[7]);");
 assert.ok(ok.cpp.includes("ets::ir::raw_item("),"el bucle interior lleva la copia sin comprobación");
 assert.equal(ok.p.stdout,"360\n");
 // Cada caso fuera de rango o con desbordes aborta sin salida, con -O2 y -O3.
 for(const body of [
  "for(let i:i64=0;i<3;i=i+1){for(let j:i64=0;j<n;j=j+1){s=s+a[i*n+j];}}",
  "for(let j:i64=0;j<n;j=j+1){s=s+a[j-1];}",
  "let big:i64=9223372036854775807;for(let j:i64=0;j<2;j=j+1){s=s+a[big+j];}",
  "let big:i64=3074457345618258603;for(let j:i64=0;j<2;j=j+1){s=s+a[big*3+j];}",
  "n=9;for(let j:i64=0;j<n;j=j+1){a[j]=1;}",
 ])for(const flags of [["-O2"],["-O3"]]){
  const r=run(head+body+"print(s);",flags);
  assert.equal(r.p.signal,"SIGABRT",body+" -> "+r.p.stdout+r.p.stderr);assert.equal(r.p.stdout,"",body);
 }
 // Justo en el límite: 8 elementos y j<8 cabe; j<9 no.
 assert.equal(run(head+"n=8;for(let j:i64=0;j<n;j=j+1){s=s+a[j];}print(s);").p.stdout,"36\n");
 // Un bucle que cambia la longitud del array no se versiona y se comporta como siempre.
 const grows=run(head+"for(let j:i64=0;j<n;j=j+1){a.push(a[j]);}print(a.length,a[11]);");
 assert.ok(!grows.cpp.includes("ets::ir::raw_item("),"push dentro del bucle: sin versionar");
 assert.equal(grows.p.stdout,"124\n");
});
test("IR C++ índices number en i64 (#467): globales enteras y i*n+j sin coma flotante; saturación fuera de rango y sin cambiar el resto",()=>{
 const run=(source:string)=>{
  const result=generateCppFromIr(ir(source)),dir=mkdtempSync(join(directory,"idx-")),file=join(dir,"app.cpp"),binary=join(dir,"app");
  writeFileSync(file,result.cpp);buildIrCpp(result,file,binary,undefined,["-O2"]);
  return {cpp:result.cpp,p:spawnSync(binary,[],{encoding:"utf8",timeout:15000})};
 };
 const head="const n:number=4;let a:number[]=[];for(let q:number=0;q<16;q=q+1){a.push(q+1);}let s:number=0;";
 const ok=run(head+"for(let i:number=0;i<n;i=i+1){for(let j:number=0;j<n;j=j+1){s=s+a[i*n+j];a[i*n+j]=0;}}print(s,a[15]);");
 assert.equal(ok.p.stdout,"1360\n");
 assert.ok(ok.cpp.includes("Slot<int64_t> ir_g_"),"la global entera pasa a i64");
 assert.ok(ok.cpp.includes("ets::ir::sat_mul(")&&ok.cpp.includes("ets::ir::sat_add("),"el índice se calcula en i64");
 assert.ok(!ok.cpp.includes("ets::ir::mul<double>"),"sin multiplicación en double");
 // Un producto que no es solo índice sigue en double (semántica intacta).
 const keep=run(head+"let t:number=0;for(let i:number=0;i<n;i=i+1){t=t+i*n+a[i*n];}print(t);");
 assert.ok(keep.cpp.includes("ets::ir::mul<double>"),"i*n usado como valor sigue en double");
 assert.equal(keep.p.stdout,"52\n");
 // Fuera de rango, negativo o con desbordes del producto: aborta como siempre.
 for(const body of [
  "for(let i:number=0;i<5;i=i+1){s=s+a[i*n];}",
  "for(let i:number=0;i<2;i=i+1){s=s+a[i*n-8];}",
  "let x:number=4000000000;s=s+a[x*x*x];",
  "let x:number=4000000000;s=s+a[0-x*x*x];",
 ]){const r=run(head+body+"print(s);");assert.equal(r.p.signal,"SIGABRT",body+" -> "+r.p.stdout+r.p.stderr);assert.equal(r.p.stdout,"",body);}
});
test("IR C++ NaN: sort() sin comparador los deja al final sin UB (#469) y Map/Set los encuentran, con -0 igual a +0 (#470)",()=>{
 const source='const nan:number=0/0;const a:number[]=[3,nan,1,nan,2,0-0,0];let b:number[]=[];for(let i:number=0;i<3000;i=i+1){b.push(i%7==0?nan:(i*37)%101);}a.sort();print(a.join(","));b.sort();let tail:number=0;for(let i:number=0;i<3000;i=i+1){if(b[i]!=b[i])tail=tail+1;if(i>0&&b[i]==b[i]&&b[i-1]!=b[i-1])tail=1000000;}print(b[0],tail);print([3,nan,1,2].toSorted().join(","));const m=new Map<number,string>();m.set(nan,"nan");m.set(0,"zero");print(m.has(nan),m.get(nan),m.get(0-0),m.size);m.set(0-0,"negzero");print(m.size,m.get(0));const s=new Set<number>();s.add(nan);s.add(nan);s.add(0);s.add(0-0);print(s.size,s.has(nan),s.has(0-0));';
 const out=execute(source).split("\n");
 assert.equal(out[0],"0,0,1,2,3,NaN,NaN");
 assert.equal(out[1],"0429","NaN al final: 429 NaN (i múltiplo de 7 en 0..2999) y ninguno antes de un número");
 assert.equal(out[2],"1,2,3,NaN");
 assert.equal(out[3],"truenanzero2");assert.equal(out[4],"2negzero");assert.equal(out[5],"2truetrue");
});
test("IR C++ callbacks en línea sin std::function en filter/map/reduce/toSorted (#458)",()=>{
 const source='const k:number=3;const a:number[]=[5,2,8];print(a.filter((v:number):boolean=>v>k).map((v:number):number=>v*k).reduce((s:number,v:number):number=>s+v,0));print(a.toSorted((x:number,y:number):number=>x-y).join(","));const s:string="!";print(["a","b"].map((x:string):string=>x+s).join(""));';
 const cpp=generateCppFromIr(ir(source)).cpp;
 for(const helper of ["ets_filter_vec","ets_map_vec","ets_reduce","ets_to_sorted_vec"]){const line=cpp.split("\n").find(l=>l.includes(helper+"<")||l.includes(helper+"("));assert.ok(line,helper);assert.ok(line.includes("[fn=["),helper+" debe llevar la lambda en el sitio: "+line);}
 assert.equal(execute(source),"39\n2,5,8\na!b!\n");
});
test("IR C++ sort/toSorted con comparador: estable y seguro con comparadores inconsistentes (#459)",()=>{
 // 4000 elementos: con std::sort el comparador constante se salía del vector o no terminaba.
 const source=`interface R { k: number; i: number }
let rs: R[] = []; let nums: i64[] = []; let words: string[] = [];
let x: i64 = 12345;
for (let i: number = 0; i < 4000; i++) { x = (x * 1103515245 + 12345) % 2147483648; rs.push({ k: i % 7, i: i }); nums.push(x % 1000); words.push("w" + (i % 5) + ":" + i); }
const copia: R[] = rs.toSorted((a: R, b: R): number => a.k - b.k);
let estable: boolean = true;
for (let i: number = 1; i < copia.length; i++) if (copia[i - 1].k > copia[i].k || (copia[i - 1].k == copia[i].k && copia[i - 1].i > copia[i].i)) estable = false;
console.log(estable, rs[1].i, copia[1].i);
const porGrupo: string[] = words.toSorted((a: string, b: string): number => a.charCodeAt(1) - b.charCodeAt(1));
console.log(porGrupo[0], porGrupo[1], porGrupo[3999]);
function suma(v: i64[]): i64 { let s: i64 = 0; for (const n of v) s = s + n; return s; }
const antes: i64 = suma(nums);
nums.sort((a: i64, b: i64): number => -1); console.log(nums.length, suma(nums) == antes);
nums.sort((a: i64, b: i64): number => 1); console.log(nums.length, suma(nums) == antes);
nums.sort((a: i64, b: i64): number => a <= b ? -1 : 1); console.log(nums.length, suma(nums) == antes);
let veces: number = 0;
nums.sort((a: i64, b: i64): number => { veces++; return veces % 3 - 1; }); console.log(nums.length, suma(nums) == antes);
words.sort((a: string, b: string): number => -1); console.log(words.length, words.join("").length);
nums.sort((a: i64, b: i64): number => a < b ? -1 : a > b ? 1 : 0);
let orden: boolean = true;
for (let i: number = 1; i < nums.length; i++) if (nums[i - 1] > nums[i]) orden = false;
console.log(orden, suma(nums) == antes);
`;
 const expected="true 1 7\nw0:0 w0:5 w4:3999\n4000 true\n4000 true\n4000 true\n4000 true\n4000 26890\ntrue true\n";
 assert.equal(execute(source),expected);
 assert.equal(execute(source,{},["-fsanitize=address,undefined","-fno-sanitize-recover=all","-D_GLIBCXX_DEBUG"]),expected);
});
test("IR C++ JSON.parse constante se construye al compilar, sin parsear al ejecutar (#273)",()=>{
 const p:any=ir('import JSON from "estatic:json";interface U { a: number; b?: string; xs: number[] }const r = JSON.parse<U>(\'{"a":1,"xs":[2,3],"z":{"q":[1]}}\');print(r.isOk());');
 assert.ok(!p.functions.some((f:any)=>f.name==="parse"||f.name==="decode"),"no debe quedar la llamada al parser de ejecución");
 assert.ok(p.functions.some((f:any)=>(f.blocks??[]).some((b:any)=>(b.instructions??[]).some((i:any)=>i.op==="result"&&i.text==="Ok"))));
});
test("IR C++ librería estatic:tls: servidor TLS con un cliente de Node (#292)",async()=>{
 const dir=mkdtempSync(join(directory,"tls-")),cert=join(dir,"cert.pem"),key=join(dir,"key.pem");
 const gen=spawnSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",cert,"-days","1","-subj","/CN=localhost"],{encoding:"utf8"});
 assert.equal(gen.status,0,gen.stderr);
 const source=`import tls from "estatic:tls";
async function main(): Promise<void> {
  console.log("sin certificado", tls.createServer({ cert: "${dir}/no.pem", key: "${key}" }).isOk());
  const creado = tls.createServer({ cert: "${cert}", key: "${key}" });
  if (!creado.isOk()) { console.log("error", creado.error().message); return; }
  const servidor = creado.value();
  const antes = await servidor.accept();
  console.log("accept sin listen", antes.isOk());
  console.log("listen", servidor.listen(47830, "127.0.0.1").isOk());
  const entrante = await servidor.accept(10000);
  if (!entrante.isOk()) { console.log("accept falló", entrante.error().message); return; }
  const socket = entrante.value();
  const pedido = await socket.read(65536, 10000);
  const escrito = await socket.write("eco:" + (pedido.isOk() ? pedido.value() : "?"), 10000);
  console.log("leído", pedido.isOk() ? pedido.value() : "error", "escrito", escrito.isOk() ? escrito.value() : -1);
  socket.end(); servidor.close();
}
await main();
`;
 const project=ir(source),result=generateCppFromIr(project),cpp=join(dir,"app.cpp"),binary=join(dir,"app");writeFileSync(cpp,result.cpp);buildIrCpp(result,cpp,binary,undefined,[]);
 const child=spawn(binary,[],{encoding:"utf8"} as any);let out="";child.stdout.on("data",(d:Buffer)=>out+=d.toString());
 const tls=await import("node:tls");let answer="";
 // El programa tarda un poco en escuchar: se reintenta la conexión.
 for(let attempt=0;attempt<100;attempt++){
  try{await new Promise<void>((resolve,reject)=>{const s=tls.connect({host:"127.0.0.1",port:47830,rejectUnauthorized:false},()=>s.write("hola"));s.on("data",(d:Buffer)=>{answer+=d.toString();s.end();});s.on("end",()=>resolve());s.on("error",reject);});break;}
  catch{await new Promise(r=>setTimeout(r,100));}
 }
 const [code]=await once(child,"exit");
 rmSync(dir,{recursive:true,force:true});
 assert.equal(code,0);assert.equal(answer,"eco:hola");
 assert.equal(out,"sin certificado false\naccept sin listen false\nlisten true\nleído hola escrito 8\n");
});
test("IR C++ librería estatic:fetch: métodos, cabeceras, cuerpo y errores contra un servidor de Node (#292)",async()=>{
 const server=createServer((req,res)=>{let body="";req.on("data",chunk=>body+=chunk);req.on("end",()=>{
  if(req.url==="/hola"){res.writeHead(200,{"X-Test":"si"});res.end("hola");}
  else if(req.url==="/eco"){res.writeHead(201);res.end(req.method+":"+req.headers["x-uno"]+":"+req.headers["content-type"]+":"+body);}
  else{res.writeHead(404);res.end("no");}
 });});server.listen(0,"127.0.0.1");await once(server,"listening");const port=(server.address() as {port:number}).port;
 try {
  const project=ir("import fetch from \"estatic:fetch\";\nasync function main(): Promise<void> {\n  const a = await fetch(\"http://127.0.0.1:PORT/hola\");\n  if (a.isOk()) { const r = a.value(); console.log(r.status, r.ok, r.headers.get(\"x-test\") ?? \"-\", r.headers.has(\"X-TEST\"), await r.text()); }\n  const b = await fetch(\"http://127.0.0.1:PORT/eco\", { method: \"put\", headers: { \"X-Uno\": \"1\", \"Content-Type\": \"text/plain\" }, body: \"cuerpo\" });\n  if (b.isOk()) console.log(b.value().status, await b.value().text());\n  const c = await fetch(\"http://127.0.0.1:PORT/falta\");\n  if (c.isOk()) console.log(c.value().status, c.value().ok);\n  const d = await fetch(\"http://127.0.0.1:1/\");\n  console.log(\"sin servidor\", d.isOk());\n}\nawait main();\n".replaceAll("PORT",String(port))),result=generateCppFromIr(project);assert(result.runtimeBackends.curl);
  const cpp=join(directory,"fetch.cpp"),binary=join(directory,"fetch");writeFileSync(cpp,result.cpp);buildIrCpp(result,cpp,binary);
  const child=spawn(binary,[],{stdio:["ignore","pipe","pipe"]});let stdout="",stderr="";child.stdout.on("data",chunk=>stdout+=chunk);child.stderr.on("data",chunk=>stderr+=chunk);
  const timer=setTimeout(()=>child.kill("SIGKILL"),15000);try{const [code]=await once(child,"close");assert.equal(code,0,stderr);assert.equal(stdout,"200 true si true hola\n201 PUT:1:text/plain:cuerpo\n404 false\nsin servidor false\n");}finally{clearTimeout(timer);}
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
test("IR C++ preserves escaped and template literal newlines",()=>{
 assert.equal(execute('print("A\\nB");print(\`C\\nD\`);'),"A\nB\nC\nD\n");
 assert.equal(execute('print(\`C\nD\`);'),"C\nD\n");
});

test("IR C++ import() con ruta literal: const m = await import(\"./lib\") (#415)",()=>assert.equal(execute("async function cargar(): Promise<number> {\n  const m = await import(\"./lib\");\n  return m.doble(21);\n}\nasync function main(): Promise<void> {\n  const v = await cargar();\n  const otra = await import(\"./lib\");\n  console.log(v, otra.nombre);\n}\nmain();\n",{"lib.ets":"export const nombre: string = \"lib\";\nexport function doble(x: number): number { return x * 2; }\n"}),"42 lib\n"));
test("IR C++ executes literales octales, binarios y hexadecimales",()=>assert.equal(execute("print(0o77);print(0O7);print(0xFF-0o77);print(0b1010);print(1_000);"),"63\n7\n192\n10\n1000\n"));
for(const [name,source,expected] of [
 ["setTimeout con el Timer descartado y guardado",'let t:Timer=setTimeout(():void=>{print("b");},40);setTimeout(():void=>{print("a");},5);print(t.valid());',"true\na\nb\n"],
 ["setInterval cancelado por su callback y cancelTimer idempotente",'let n:number=0;let h:Timer[]=[];h.push(setInterval(():void=>{n=n+1;print(n);if(n==3){cancelTimer(h[0]);cancelTimer(h[0]);}},5));',"1\n2\n3\n"],
 ["un temporizador que lanza una tarea y await en el nivel superior",'async function w():Promise<void>{await sleep(20);print("tarea");}setTimeout(():void=>{spawn(w());},5);await sleep(2);print("main");',"main\ntarea\n"],
 ["stopLoop corta los intervalos",'setInterval(():void=>{print("x");stopLoop();},5);',"x\n"],
 ["Result.valueOr",'function f(b:boolean):Result<string,string>{if(b){return ok("v");}return err("x");}print(f(true).valueOr("d"));print(f(false).valueOr("d"));const r=f(false);print(r.valueOr("e"));',"v\nd\ne\n"],
 ["console como valor",'const c=console;c.log("a",1);c.writeLine("b");c.flush();function r():Console{print("receptor");return console;}r().log("c");',"a 1\nb\nreceptor\nc\n"],
 ["@cpp_name en una función es @cpp_native",'@include("cmath")\n@cpp_name("std::fabs") function absolute(n:number):number;print(absolute(-2));',"2\n"],
] as const)test("IR C++ executes "+name,()=>assert.equal(execute(source),expected));
for(const [name,source,expected] of [
 ["timeout: termina a tiempo, vence y en paralelo",'import { timeout } from "estatic:async";async function slow(ms:number):Promise<number>{await sleep(ms);return 7;}print(await timeout(slow(5),2000,-1));print(await timeout(slow(3000),20,-1));const both=await Promise.all([timeout(slow(5),2000,0),timeout(slow(3000),20,1)]);print(both[0]);print(both[1]);',"7\n-1\n7\n1\n"],
 ["timeout: con una tarea guardada y con una clase",'import { timeout } from "estatic:async";class C{n:number=1;}async function c():Promise<C>{await sleep(1);return new C();}async function slow():Promise<string>{await sleep(5);return "v";}async function main():Promise<void>{let t=slow();print(await timeout(move(t),2000,""));const r=await timeout(c(),2000,new C());print(r.n);}await main();',"v\n1\n"],
 ["retry: reintenta, agota los intentos y admite 0",'import { retry } from "estatic:async";let n:number=0;async function flaky():Promise<number>{n=n+1;await sleep(1);return n<3?-1:n;}async function never():Promise<string>{n=n+1;return "";}print(await retry(flaky,5,2,-1));print(n);n=0;print("["+await retry(never,4,1,"")+"]");print(n);n=0;print(await retry(flaky,0,1,-9));print(n);',"3\n3\n[]\n4\n-9\n0\n"],
] as const)test("IR C++ executes estatic:async "+name,()=>assert.equal(execute(source),expected));
test("IR C++ initializes imported modules once",()=>assert.equal(execute('import {get} from "./dep";print(get());',{"dep.ets":'export let n=3;export function get():number{return n;}print("dep");'}),"dep\n3\n"));
test("IR C++ rejects unsuccessful projects and unsupported capabilities before emission",()=>{
 const p=ir('print(1);');p.success=false;assert.throws(()=>generateCppFromIr(p),/success:true/);p.success=true;p.functions[0].blocks[0].instructions[0].op="backendEscape";assert.throws(()=>generateCppFromIr(p),/Capacidad/);
 assert.throws(()=>generateCppFromIr(ir('class C{x:number=1;}print(new C());')),/contrato de impresión/);
 p.annotations=[{name:"cpp_type",source:p.functions[0].source,target:p.functions[0].source,arguments:["External"]}];assert.throws(()=>generateCppFromIr(p),/ABI externo/);
});

test("IR C++ explains unsupported Result<void> before invoking the C++ compiler",()=>{
 const project=ir('print(1);');
 // The minimal print fixture need not contain void or string in its IR type table.
 // Add explicit scalar types so this test reaches the Result<void> codegen guard.
 const scalar=project.typeDefinitions.find(def=>def.kind==="scalar");
 assert.ok(scalar);
 const ensureScalar=(name:string):number=>{
  const existing=project.types.indexOf(name);
  if(existing!==-1)return existing;
  const id=project.types.length;
  project.types.push(name);
  project.typeDefinitions.push({...scalar,arguments:[],fields:[],names:[],variants:[]});
  return id;
 };
 const voidId=ensureScalar("void");
 const stringId=ensureScalar("string");
 const id=project.types.length;
 project.types.push("Result<void>");
 project.typeDefinitions.push({kind:"Result",arguments:[voidId,stringId],fields:[],names:[],variants:[],numericKind:"",bits:0,signed:false,resource:false,length:0,tag:"",discriminator:"",discriminatorType:0,discriminatorValue:""});
 project.functions[0].values.push(id);
 assert.throws(()=>generateCppFromIr(project),error=>error instanceof Error && /Result<void>/.test(error.message) && /std::optional<T>/.test(error.message));
});

test("IR C++ executes watchFs: avisos, callback que cancela y capturas liberadas, con ASan/UBSan",()=>{
 const watched=mkdtempSync(join(directory,"watch-"));
 assert.equal(execute('import fs, { watchFs, unwatchFs, FsEvent, FsWatcher } from "estatic:fs";let all:FsWatcher[]=[];let n:number=0;all.push(watchFs("'+watched+'",(e:FsEvent):void=>{n=n+1;print(e.path());unwatchFs(all[0]);}));print(all[0].valid());async function go():Promise<void>{await sleep(20);fs.writeFileSync("'+watched+'/x.txt","1");}spawn(go());',{},["-fsanitize=address,undefined","-fno-omit-frame-pointer"]),"true\nx.txt\n");
});
test("IR C++ dispatches namespace function identities",()=>assert.equal(execute('import * as ns from "./dep";print(ns.get());',{"dep.ets":'export function get():number{return 4;}'}),"4\n"));
test("IR C++ ownership and exact arithmetic pass ASan/UBSan",()=>assert.equal(execute('class C{x:number=1;}class Pair{a:ptr<C>;b:ptr<C>;}function f():number{let p=new Pair(new C(),new C());const q=move(p.a);p.a=new C();return q.x+p.a.x;}function add(n:i64):i64{const one:i64=1;return n+one;}print(f());print(add(9223372036854775807));',{},["-fsanitize=address,undefined","-fno-omit-frame-pointer"]),"2\n-9223372036854775808\n"));

test("IR C++ rejects malformed operators at its producer boundary",()=>{
 const p=ir('let x=1;print(x+2);');const op=p.functions.flatMap(f=>f.blocks.flatMap(b=>b.instructions)).find(i=>i.op==="binary")!;op.text="; std::abort();";
 assert.throws(()=>generateCppFromIr(p),/Operador binario inválido/);
});



for(const backend of ["estatic:http","estatic:http/drogon"] as const)test(`IR C++ retains callbacks and routes real HTTP through ${backend}`,async()=>{
 const reservation=createServer();reservation.listen(0,"127.0.0.1");await once(reservation,"listening");const port=(reservation.address() as {port:number}).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const source=`let server=http.createServer();const greeting="hello ";server.get("/users/:id",(req:Request,res:Response):void=>{res.status(202).header("X-Reply","yes").send(greeting+http.param(req,"id")+":"+http.query(req,"q")+":"+http.header(req,"X-Test")+":"+req.method+":"+req.path);});server.post("/echo",(req:Request,res:Response):void=>{res.status(201).send(req.body);});server.delete("/item",(req:Request,res:Response):void=>{res.status(203).json(${JSON.stringify('{"ok":true}')});});server.listen("127.0.0.1",${port});`;
 // #292: con los módulos, el servidor lo elige el import (sin @cpp_drogon).
 const imported=backend.startsWith("estatic:")?`import http from "${backend}";\n`+source.replaceAll("http.param","http.param").replace("let server=http.createServer()","let server: Server = http.createServer()"):"";
 const header=backend==="drogon"||backend==="estatic:http/drogon"?"drogon":"httplib";
 const project=ir(imported!==""?imported:(backend==="drogon"?"@cpp_drogon ":"")+source),result=generateCppFromIr(project);assert(result.headers.includes(`runtime/ets_http_${header}.hpp`));assert(!result.headers.includes(`runtime/ets_http_${header==="drogon"?"httplib":"drogon"}.hpp`));
 const cpp=join(directory,"server.cpp"),binary=join(directory,"server");writeFileSync(cpp,result.cpp);buildIrCpp(result,cpp,binary);
 const child=spawn(binary,[],{stdio:["ignore","pipe","pipe"]});let errors="";child.stderr.on("data",chunk=>errors+=chunk);const closed=once(child,"close");
 try {
  let response:Response|undefined;
  for(let attempt=0;attempt<100;attempt++){try{response=await fetch(`http://127.0.0.1:${port}/users/42?q=one%20two`,{headers:{"X-Test":"custom"}});break;}catch{if(child.exitCode!==null)throw new Error(errors);await new Promise(resolve=>setTimeout(resolve,25));}}
  assert(response,"Server did not start");assert.equal(response.status,202);assert.equal(response.headers.get("x-reply"),"yes");assert.equal(await response.text(),header==="drogon"?"hello 42:one%20two:custom:GET:/users/42":"hello 42:one two:custom:GET:/users/42");
  response=await fetch(`http://127.0.0.1:${port}/echo`,{method:"POST",body:"payload"});assert.equal(response.status,201);assert.equal(await response.text(),"payload");
  response=await fetch(`http://127.0.0.1:${port}/item`,{method:"DELETE"});assert.equal(response.status,203);assert.match(response.headers.get("content-type")??"",/application\/json/);assert.deepEqual(await response.json(),{ok:true});
 }finally{child.kill("SIGTERM");await closed;}
});

test("IR C++ selects the existing Drogon wrapper through its annotation",()=>{
 const p=ir('import http from "estatic:http/drogon"; @cpp_drogon let server:Server=http.createServer();server.get("/",(req:Request,res:Response):void=>{res.send("ok");});');
 const result=generateCppFromIr(p);assert(result.headers.includes("runtime/ets_http_drogon.hpp"));assert(!result.headers.includes("runtime/ets_http_httplib.hpp"));
});

test("IR C++ estatic:http/drogon elige Drogon por el import, sin decorador (#292)",()=>{
 const drogon=generateCppFromIr(ir('import http from "estatic:http/drogon";let server: Server = http.createServer();server.get("/",(req:Request,res:Response):void=>{res.send("ok");});'));
 assert(drogon.headers.includes("runtime/ets_http_drogon.hpp"));assert(!drogon.headers.includes("runtime/ets_http_httplib.hpp"));
 const light=generateCppFromIr(ir('import http from "estatic:http";let server: Server = http.createServer();server.get("/",(req:Request,res:Response):void=>{res.send("ok");});'));
 assert(light.headers.includes("runtime/ets_http_httplib.hpp"));assert(!light.headers.includes("runtime/ets_http_drogon.hpp"));
});

test("IR C++ libcurl client executes GET and POST through native async",async()=>{
 const server=createServer((req,res)=>{let body="";req.on("data",chunk=>body+=chunk);req.on("end",()=>{res.writeHead(202,{"X-Test":"curl"});res.end(req.method=== "POST"?body:"hello");});});server.listen(0,"127.0.0.1");await once(server,"listening");const port=(server.address() as {port:number}).port;
 try {
  const project=ir(`import http from "estatic:http";const a=await http.get("http://127.0.0.1:${port}/");if(a.isOk()){const r=a.value();print(r.status());print(r.body());print(r.header("X-Test"));}const b=await http.post("http://127.0.0.1:${port}/","payload");if(b.isOk())print(b.value().body());`);
  const result=generateCppFromIr(project);assert(result.runtimeBackends.curl);assert(result.runtimeBackends.libuv);
  const cpp=join(directory,"client.cpp"),binary=join(directory,"client");writeFileSync(cpp,result.cpp);buildIrCpp(result,cpp,binary);
  const child=spawn(binary,[],{stdio:["ignore","pipe","pipe"]});let stdout="",stderr="";child.stdout.on("data",chunk=>stdout+=chunk);child.stderr.on("data",chunk=>stderr+=chunk);
  const timer=setTimeout(()=>child.kill("SIGKILL"),15000);try{const [code]=await once(child,"close");assert.equal(code,0,stderr);assert.equal(stdout,"202\nhello\ncurl\npayload\n");}finally{clearTimeout(timer);}
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test("etsc analiza, emite IR, construye y ejecuta",()=>{
 const dir=mkdtempSync(join(directory,"cli-"));
 const command=(args:string[])=>spawnSync(builder,args,{cwd:root,encoding:"utf8",timeout:120000,env:{...process.env,ESTC_ROOT:root}});
 const source=join(dir,"main.ets"),cpp=join(dir,"app.cpp"),json=join(dir,"app.ir.json"),binary=join(dir,"app");writeFileSync(source,'import { argument } from "estatic:process";print(argument(1));');
 let p=command(["run",source,"-o",cpp,"--binary",binary,"--emit-ir",json,"--","hello"]);assert.equal(p.status,0,p.stderr);assert.equal(p.stdout,"hello\n");
 p=command(["run","--from-ir",json,"-o",cpp,"--binary",binary,"--","IR"]);assert.equal(p.status,0,p.stderr);assert.equal(p.stdout,"IR\n");
 p=command([source,"--check"]);assert.equal(p.status,0,p.stderr);
 writeFileSync(source,'import { exitProcess } from "estatic:process";exitProcess(7);');p=command(["run",source,"-o",cpp,"--binary",binary]);assert.equal(p.status,7,p.stderr);
 writeFileSync(source,'let n:number="bad";');p=command([source,"--check"]);assert.equal(p.status,1);assert.match(p.stderr,/error\[/);
 assert.equal(command(["--unknown"]).status,2);assert.equal(command(["--version"]).status,0);assert.equal(command(["--help"]).status,0);
});

test("etsc usa la configuración del proyecto y pasa alias y raíces al cargador",()=>{
 const dir=mkdtempSync(join(directory,"config-")),modules=join(dir,"lib");mkdirSync(modules);writeFileSync(join(modules,"dep.ets"),'export const n=9;');
 const source=join(dir,"main.ets");writeFileSync(source,'import {n} from "lib/dep";print(n);');
 const config=join(dir,"estatic.config.json");writeFileSync(config,JSON.stringify({entry:"main.ets",aliases:{lib:"./lib"},output:{cpp:"out/app.cpp",binary:"out/app"},compiler:{flags:["-O0"],linkFlags:[]}}));
 const command=(args:string[])=>spawnSync(builder,args,{cwd:dir,encoding:"utf8",timeout:120000,env:{...process.env,ESTC_ROOT:root}});
 const p=command(["run","--config",config]);assert.equal(p.status,0,p.stderr);assert.equal(p.stdout,"9\n");
 writeFileSync(source,'import {n} from "dep";print(n);');
 const checked=command([source,"--root",modules,"--cache",join(dir,"cache"),"--check"]);assert.equal(checked.status,0,checked.stderr);
});

test("IR C++ recursive interface copies pass ASan/UBSan",()=>assert.equal(execute('interface I{render():string;}class Leaf{render():string{return "L";}}class Group{children:I[];render():string{let s="";for(const c of this.children)s+=c.render();return s;}}const x:I=new Group([new Leaf(),new Group([new Leaf()])]);const y:I=x;print(x.render());print(y.render());',{},["-fsanitize=address,undefined","-fno-omit-frame-pointer"]),"LL\nLL\n"));
// #273: con texto constante, un JSON que no encaja con el tipo (o mal formado) es un error de compilación.
for (const [name, source, pattern] of [
 ["tipo de campo", 'import JSON from "estatic:json"; interface U { nombre: string; edad: number } const a = JSON.parse<U>(\'{"nombre":"Ana","edad":"treinta"}\');', /E3010.*se esperaba number en \$\.edad y hay string/],
 ["campo que falta", 'import { parse } from "estatic:json"; interface U { nombre: string; edad: number } const a = parse<U>(\'{"nombre":"Ana"}\');', /E3010.*falta el campo 'edad' en \$/],
 ["array", 'import JSON from "estatic:json"; const a = JSON.parse<number[]>(\'[1,"x"]\');', /E3010.*se esperaba number en \$\[1\]/],
 ["mal formado", 'import JSON from "estatic:json"; const a = JSON.parse(\'{"a":1,}\');', /JSON no válido/],
] as const) test(`IR C++ rejects JSON.parse constante (#273): ${name}`, () => assert.throws(() => ir(source), pattern));
test("IR C++ préstamos constRef de ternarios y valores por defecto pasan ASan/UBSan (estatic_ts#503)",()=>assert.equal(execute('function f(x:constRef<string[]>=["por defecto, en el heap de verdad"]):string{return x.length==0?"-":x[0];}function n(v:constRef<number>):string{return `<${v}>`;}function g(a:string[]|undefined,z:constRef<string[]>):string{return f(a!=undefined?a:z);}function go(i:number):string{const l:string[]=["local, en el heap de verdad tambien"];return f(i==0?l:i==1?["temporal, en el heap de verdad"]:[]);}print(f());print(n(5));print(go(0));print(go(1));print(go(2));print(g(undefined,["z"]));print(g(["a"],["z"]));',{},["-fsanitize=address,undefined","-fno-sanitize-recover=all","-D_GLIBCXX_DEBUG"]),"por defecto, en el heap de verdad\n<5>\nlocal, en el heap de verdad tambien\ntemporal, en el heap de verdad\n-\nz\na\n"));
