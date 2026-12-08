import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { root } from "../modules/build.ts";
import { buildNativeCompiler } from "../build/native-compiler.ts";

// Librerías dinámicas (#454): etsc build --shared, @dlexport y estatic:dynlib, de extremo a extremo.
let etsc = process.env.ESTATIC_NATIVE_BUILD ?? "";
const directory = mkdtempSync(join(tmpdir(), "ets-dynlib-"));
before(async () => { if (etsc === "") etsc = await buildNativeCompiler(); });
after(() => rmSync(directory, { recursive: true, force: true }));

function run(command: string, args: string[], cwd: string) {
  return spawnSync(command, args, { cwd, encoding: "utf8", timeout: 300000, env: { ...process.env, ESTC_ROOT: root, LD_LIBRARY_PATH: `${cwd}:${process.env.LD_LIBRARY_PATH ?? ""}` } });
}
function project(name: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(directory, name + "-"));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

test("librería dinámica: escalares, void, Result, estado, UTF-8 y listas", () => {
  const dir = project("ok", {
    "lib.ts": `let counter: number = 0;
@dlexport("hello") function hello(name: string): string { return "hola " + name; }
@dlexport("add") function add(a: number, b: number): number { return a + b; }
@dlexport("negate") function negate(flag: boolean): boolean { return flag == false; }
@dlexport("big") function big(value: i64): i64 { return value * 2; }
@dlexport("bump") function bump(): number { counter = counter + 1; return counter; }
@dlexport("nothing") function nothing(): void { counter = counter + 100; }
@dlexport("fail") function fail(x: string): Result<string> { return err<string>("mal " + x); }
@dlexport("upper") function upper(items: string[]): string[] { let out: string[] = []; for (let i: number = 0; i < items.length; i = i + 1) { out.push(items[i] + "!"); } return out; }
@dlexport("sum") function sum(values: number[]): number { let t: number = 0; for (let i: number = 0; i < values.length; i = i + 1) { t = t + values[i]; } return t; }
@dlexport("flags") function flags(values: boolean[]): Result<boolean[], string> { if (values.length == 0) return err<boolean[]>("lista vacía"); let out: boolean[] = []; for (let i: number = 0; i < values.length; i = i + 1) { out.push(values[i] == false); } return ok(out); }
`,
    "host.ts": `import { openLibrary, closeLibrary, libraryExports, callLibrary, encodeList, decodeList } from "estatic:dynlib";
function main(): void {
  const missing = openLibrary("./no-existe.so");
  console.log(missing.isOk() ? "abrió" : "no abre");
  const l = openLibrary("./libx.so");
  if (l.isOk() == false) { console.log("open: " + l.error()); return; }
  const h: number = l.value();
  console.log(libraryExports(h).split("\\n").length);
  console.log(callLibrary(h, "hello", ["ñu"]).value());
  console.log(callLibrary(h, "add", ["2", "3.5"]).value());
  console.log(callLibrary(h, "negate", ["true"]).value());
  console.log(callLibrary(h, "big", ["4000000000"]).value());
  callLibrary(h, "bump", []);
  console.log(callLibrary(h, "bump", []).value());
  console.log(callLibrary(h, "nothing", []).isOk());
  console.log(callLibrary(h, "bump", []).value());
  console.log(callLibrary(h, "fail", ["x"]).error());
  console.log(callLibrary(h, "add", ["1"]).error());
  console.log(callLibrary(h, "add", ["a", "b"]).error());
  console.log(callLibrary(h, "nope", []).error());
  console.log(decodeList(callLibrary(h, "upper", [encodeList(["ab", "ñu", "", "x y"])]).value()).value().join("|"));
  console.log(callLibrary(h, "sum", [encodeList(["1", "2.5", "40"])]).value());
  console.log(callLibrary(h, "flags", [encodeList(["true", "false"])]).value());
  console.log(callLibrary(h, "flags", [""]).error());
  console.log(callLibrary(h, "sum", ["9:ab"]).error());
  console.log(decodeList("x").isOk());
  console.log(closeLibrary(h));
}
main();
`,
  });
  const lib = run(etsc, ["build", "lib.ts", "--shared", "--binary", "libx.so", "--no-progress"], dir);
  assert.equal(lib.status, 0, lib.stderr);
  assert.ok(existsSync(join(dir, "libx.so")));
  const host = run(etsc, ["build", "host.ts", "--binary", "host.bin", "--no-progress"], dir);
  assert.equal(host.status, 0, host.stderr);
  const out = run(join(dir, "host.bin"), [], dir);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, [
    "no abre", "10", "hola ñu", "5.5", "false", "8000000000", "2", "true", "103",
    "mal x", "add: se esperaban 2 argumentos", "add: argumento 0 no valido", "la librería no exporta nope",
    "ab!|ñu!|!|x y!", "43.5", "5:false4:true", "lista vacía", "sum: argumento 0 no valido", "false", "true",
  ].join("\n") + "\n");
});

test("--shared necesita al menos un @dlexport", () => {
  const dir = project("sin-export", { "lib.ts": "export function f(): number { return 1; }\n" });
  const p = run(etsc, ["build", "lib.ts", "--shared", "--binary", "libx.so", "--no-progress"], dir);
  assert.notEqual(p.status, 0);
  assert.match(p.stderr, /--shared necesita al menos una función con @dlexport/);
});

test("@dlexport rechaza tipos no soportados, duplicados y funciones asíncronas", () => {
  const cases: [string, RegExp][] = [
    ['class P { x: number; }\n@dlexport("f") function f(p: P): number { return 1; }\n', /los parámetros solo pueden ser/],
    ['class P { x: number; }\n@dlexport("f") function f(): P { return new P(1); }\n', /el resultado solo puede ser/],
    ['@dlexport("f") function f(): number { return 1; }\n@dlexport("f") function g(): number { return 2; }\n', /duplicad/],
    ['@dlexport("1x") function f(): number { return 1; }\n', /nombre de símbolo C literal válido/],
    ['@dlexport("f") async function f(): Promise<number> { return 1; }\n', /función síncrona/],
  ];
  for (const [source, message] of cases) {
    const dir = project("mal", { "lib.ts": source });
    const p = run(etsc, ["build", "lib.ts", "--shared", "--binary", "libx.so", "--no-progress"], dir);
    assert.notEqual(p.status, 0, source);
    assert.match(p.stderr, message, source);
  }
});
