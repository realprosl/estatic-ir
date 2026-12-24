import { IrProject, IrFunction, IrInstruction, IrPlace, IrIssue, IrType } from "./model";
// Aviso W4001: se modifica una copia y nadie vuelve a leer lo modificado. Quien viene de
// Node espera que cambie el original: allí los objetos se comparten; aquí se copian.
// Solo se avisa si todos los cambios de la variable se pierden. Si algo los lee después (se
// devuelve, se guarda, se imprime), la copia puede ser justo lo que se quería.
class Access { block: number; at: number; path: string[]; kind: string; source: rc<IrInstruction>; constructor(block: number, at: number, path: string[], kind: string, source: rc<IrInstruction>) { this.block = block; this.at = at; this.path = path; this.kind = kind; this.source = source; } }
// Tipos que no se copian al asignarlos, o que no se modifican en el sitio.
const shared: string[] = ["scalar","literal","enum","function","ref","constRef","ptr","constPtr","rc","constRc","weak","parameter","pending","invalid","iterator","Promise","runtime","Generator","readonly"];
// Lecturas y cambios que terminan en la propia instrucción: no guardan la referencia.
const passing: string[] = ["call","runtimeCall","interfaceCall","property","isPresent","typeTest","binary","unary","intrinsic"];
// Llamadas del runtime que devuelven la copia de un elemento.
const copying: string[] = ["array.find","array.findLast","array.at","Map.get"];
class LostWrites {
  project: IrProject; callbacks: Set<number>; written: Map<string,boolean>;
  // Por cada variable de módulo, la única función que la usa; -1 si son varias.
  readers: number[];
  constructor(project: IrProject) { this.project = project; this.callbacks = new Set<number>(); this.readers = []; this.written = new Map<string,boolean>(); for (const f of project.functions) for (const b of f.blocks) for (const i of b.instructions) if (i.op == "closure") this.callbacks.add(i.callee);
    for (const g of project.globals) this.readers.push(-2);
    for (let k: number = 0; k < project.functions.length; k = k+1) for (const b of project.functions[k].blocks) for (const i of b.instructions) if (i.place >= 0 && i.op != "dropRemaining") {
      let at: number = i.place; while (project.functions[k].places[at].base >= 0) at = project.functions[k].places[at].base; const g: number = project.functions[k].places[at].global;
      if (g >= 0 && this.readers[g] != k) this.readers[g] = this.readers[g] == -2 ? k : -1;
    }
  }
  shape(id: number): rc<IrType> { return this.project.typeDefinitions[id]; }
  // Variable a la que pertenece un lugar; -1 si se llega por un puntero o un rc.
  root(f: rc<IrFunction>, place: number): number {
    let at: number = place;
    while (f.places[at].base >= 0) { if (f.places[at].kind == "deref" && this.shape(f.places[f.places[at].base].typeId).kind != "readonly") return -1; at = f.places[at].base; }
    return at;
  }
  path(f: rc<IrFunction>, place: number): string[] {
    let reversed: string[] = []; let at: number = place;
    while (f.places[at].base >= 0) { const p: rc<IrPlace> = f.places[at]; if (p.kind == "field") reversed.push(numberToString(p.field)); else if (p.kind == "index") reversed.push("*"); at = p.base; }
    let path: string[] = []; for (let k: number = reversed.length-1; k >= 0; k = k-1) path.push(reversed[k]); return path;
  }
  overlap(a: constRef<string[]>, b: constRef<string[]>): boolean { for (let k: number = 0; k < a.length && k < b.length; k = k+1) if (a[k] != b[k] && a[k] != "*" && b[k] != "*") return false; return true; }
  users(f: rc<IrFunction>, value: number): rc<IrInstruction>[] { let found: rc<IrInstruction>[] = []; for (const b of f.blocks) for (const i of b.instructions) if (i.operands.includes(value)) found.push(i); return found; }
  returned(f: rc<IrFunction>, value: number): boolean { for (const b of f.blocks) if (b.value == value) return true; for (const p of f.places) if (p.index == value) return true; return false; }
  used(f: rc<IrFunction>, value: number): boolean { return value >= 0 && (this.returned(f,value) || this.users(f,value).length > 0); }
  // ¿La función cambia lo que recibe por referencia en esa posición? Un método que solo
  // actúa hacia fuera (cerrar una conexión, registrar un oyente) no pierde nada. Lo que
  // no se puede seguir cuenta como que no: mejor callar que avisar sin motivo.
  writes(callee: number, position: number): boolean {
    if (callee < 0) return false; const key: string = numberToString(callee)+":"+numberToString(position); const before: boolean | undefined = this.written.get(key); if (before !== undefined) return before;
    this.written.set(key,false); const f: rc<IrFunction> = this.project.functions[callee]; let parameter: number = -1; let count: number = 0;
    for (let p: number = 0; p < f.places.length; p = p+1) if (f.places[p].parameter) { if (count == position) parameter = p; count = count+1; }
    let result: boolean = false;
    if (parameter >= 0) for (const b of f.blocks) for (const i of b.instructions) if (!result && i.place >= 0) {
      if (i.place == parameter) { if (i.op == "load" || i.op == "move") result = this.passedTo(f,i.result); continue; }
      if (!this.inside(f,i.place,parameter)) continue;
      if (i.op == "store" || i.op == "move") result = true; else if ((i.op == "borrow" || i.op == "address") && this.shape(i.typeId).kind == "ref") result = this.passedTo(f,i.result);
    }
    this.written.set(key,result); return result;
  }
  // ¿El lugar es el objeto al que apunta el parámetro, o una parte suya?
  inside(f: rc<IrFunction>, place: number, parameter: number): boolean {
    let at: number = place; while (at >= 0) { const p: rc<IrPlace> = f.places[at]; if (p.kind == "deref" && p.base == parameter) return true; if (p.kind == "deref" && this.shape(f.places[p.base].typeId).kind != "readonly") return false; at = p.base; } return false;
  }
  // ¿Alguien que recibe esta referencia cambia lo que hay detrás?
  passedTo(f: rc<IrFunction>, value: number): boolean {
    for (const user of this.users(f,value)) for (let q: number = 0; q < user.operands.length; q = q+1) if (user.operands[q] == value) {
      if (user.op == "runtimeCall") return true; if (user.op == "call" && this.writes(user.callee,q)) return true;
      if (user.op == "interfaceCall") for (const d of this.project.dispatches) if (d.name == user.text && d.signature == user.signature && this.writes(d.callee,q)) return true;
    }
    return false;
  }
  // ¿Es una captura que la función recibe como parámetro (direct-calls.ts)? No tiene nombre.
  captured(call: rc<IrInstruction>, value: number): boolean {
    const f: rc<IrFunction> = this.project.functions[call.callee]; let position: number = 0;
    for (const p of f.places) if (p.parameter) { if (position < call.operands.length && call.operands[position] == value && p.name == "" && p.symbolId == "") return true; position = position+1; }
    return false;
  }
  // "read", "change", "replace" o "escape" (no se puede seguir).
  classify(f: rc<IrFunction>, i: rc<IrInstruction>, whole: boolean): string {
    if (i.op == "store") return whole ? "replace" : "change";
    if (["load","move","iterator"].includes(i.op)) return "read";
    if (i.op == "dropRemaining") return "";
    if (i.op != "borrow" && i.op != "address") return "escape";
    const mutable: boolean = this.shape(i.typeId).kind == "ref"; if (this.returned(f,i.result)) return "escape"; let kind: string = mutable ? "change" : "read";
    for (const user of this.users(f,i.result)) {
      if (user.op == "endBorrow") continue; if (!passing.includes(user.op)) return "escape";
      if (user.op == "call" && this.captured(user,i.result)) return "escape";
      if (this.used(f,user.result)) { if (["ref","constRef"].includes(this.shape(user.typeId).kind)) return "escape"; kind = "read"; }
    }
    return kind == "change" && !this.passedTo(f,i.result) ? "read" : kind;
  }
  // Lo leído sigue en otra parte: en una variable, un campo o un elemento, no en un temporal.
  kept(f: rc<IrFunction>, place: number): boolean { let at: number = place; while (f.places[at].base >= 0) at = f.places[at].base; return f.places[at].name != "" || f.places[at].global >= 0; }
  // Una variable que recibe la copia de algo que sigue existiendo.
  origin(f: rc<IrFunction>, place: number): string {
    if (f.places[place].parameter) return "parametro"; let origin: string = "";
    for (const b of f.blocks) for (const i of b.instructions) if (i.op == "store" && i.place == place) {
      let found: string = ""; for (const other of f.blocks) for (const d of other.instructions) if (d.result == i.operands[0]) {
        if (d.op == "load" && this.kept(f,d.place)) found = "variable"; if (d.op == "iterNext") found = "bucle";
        if (d.op == "runtimeCall" && copying.includes(this.project.runtimeContracts[d.contract].name)) found = "busqueda";
      }
      if (found == "" || (origin != "" && origin != found)) return ""; origin = found;
    }
    return origin;
  }
  // ¿Alguna lectura puede ver este cambio?
  seen(f: rc<IrFunction>, accesses: constRef<rc<Access>[]>, change: rc<Access>): boolean {
    let visited: Set<number> = new Set<number>(); let queue: number[] = [change.block]; let first: boolean = true;
    for (let k: number = 0; k < queue.length; k = k+1) {
      const block: number = queue[k]; const from: number = first ? change.at : -1; if (!first) { if (visited.has(block)) continue; visited.add(block); } first = false;
      let stop: boolean = false;
      for (const a of accesses) if (!stop && a.block == block && a.at > from) { if (a.kind == "replace") stop = true; else if (a.kind == "read" && this.overlap(a.path,change.path)) return true; }
      if (!stop) for (const target of f.blocks[block].targets) if (target >= 0) queue.push(target);
    }
    return false;
  }
  inspect(index: number, issues: ref<IrIssue[]>): void {
    const f: rc<IrFunction> = this.project.functions[index];
    for (let place: number = 0; place < f.places.length; place = place+1) {
      const p: rc<IrPlace> = f.places[place]; if (p.kind != "local" || p.base >= 0 || (p.global >= 0 && this.readers[p.global] != index) || p.name == "" || p.name == "this" || shared.includes(this.shape(p.typeId).kind) || this.shape(p.typeId).resource) continue;
      let accesses: rc<Access>[] = []; let changes: number = 0; let escapes: boolean = false;
      for (let b: number = 0; b < f.blocks.length; b = b+1) for (let at: number = 0; at < f.blocks[b].instructions.length; at = at+1) {
        const i: rc<IrInstruction> = f.blocks[b].instructions[at]; if (i.place < 0 || this.root(f,i.place) != place) continue;
        const path: string[] = this.path(f,i.place); const kind: string = this.classify(f,i,i.place == place); if (kind == "escape") escapes = true; if (kind == "change") changes = changes+1;
        if (kind != "") accesses.push(new Access(b,at,path,kind,i));
      }
      if (changes == 0 || escapes) continue; let origin: string = this.origin(f,place); if (origin == "") continue;
      let lost: boolean = true; for (const a of accesses) if (a.kind == "change" && this.seen(f,accesses,a)) lost = false; if (!lost) continue;
      if (origin == "parametro" && (this.callbacks.has(index) || f.name == "")) origin = "callback";
      for (const a of accesses) if (a.kind == "change") { issues.push(new IrIssue("W4001","'"+p.name+"' es una copia: este cambio se pierde\n\tnombre="+p.name+"\n\t_variante="+origin,a.source.source)); break; }
    }
  }
}
// Avisos de las funciones de esos ficheros (el código del proyecto).
export function lostWrites(project: constRef<IrProject>, files: constRef<string[]>): IrIssue[] {
  let issues: IrIssue[] = []; let finder: LostWrites = new LostWrites(project); let seen: Set<string> = new Set<string>(); let result: IrIssue[] = [];
  for (let k: number = 0; k < project.functions.length; k = k+1) if (files.includes(project.functions[k].source.file)) finder.inspect(k,issues);
  // Una función genérica aparece una vez por cada tipo con el que se usa.
  for (const issue of issues) { const key: string = issue.source.file+":"+numberToString(issue.source.start); if (!seen.has(key)) { seen.add(key); result.push(issue); } }
  return result.sort((a: constRef<IrIssue>, b: constRef<IrIssue>): number => a.source.file == b.source.file ? a.source.start-b.source.start : a.source.file < b.source.file ? -1 : 1);
}
