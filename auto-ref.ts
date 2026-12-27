import { IrProject, IrFunction, IrInstruction, IrPlace, IrType } from "./model";
import { ParameterReader, copyWeight } from "./copies";
// etsc --auto-ref: pasa por referencia lo que --explain-perf señala como copia evitable.
// El programa sigue significando "copia": solo se quita donde nadie la puede notar.
//  - Parámetro: la función solo lo lee y, mientras corre, ni ella ni lo que llama escribe
//    en memoria que pueda contener el valor o estar dentro de él. Esto último no lo ve el
//    comprobador de préstamos cuando hay rc de por medio.
//  - Llamada: entre la lectura del argumento y la llamada tampoco se escribe ahí.
// Una llamada que no lo cumple sigue copiando, aunque el parámetro llegue por referencia.
// Trabaja después de verificar el IR: marca lugares (lent) e instrucciones ("lent").
export class AutoRefReport { parameters: number; copies: number; constructor() { this.parameters = 0; this.copies = 0; } }
// Escritura fuera de las variables propias de una función, por tipos.
class Write {
  // Lo que se escribe (y destruye), y el objeto que lo contiene o -1. whole: no se sabe
  // dónde está, así que también puede ser una parte del valor prestado.
  value: number; owner: number; whole: boolean;
  constructor(value: number, owner: number, whole: boolean) { this.value = value; this.owner = owner; this.whole = whole; }
}
class Summary { writes: Write[]; callees: number[]; unknown: boolean; constructor() { this.writes = []; this.callees = []; this.unknown = false; } }
class AutoRef {
  project: IrProject; runtime: string; shared: boolean; summaries: rc<Summary>[];
  owned: Map<number,Set<number>>; inner: Map<number,Set<number>>; answers: Map<string,boolean>; fixed: Set<number>; opaque: Set<number>;
  constructor(project: IrProject, runtime: string, shared: boolean) {
    this.project = project; this.runtime = runtime; this.shared = shared; this.summaries = []; this.owned = new Map<number,Set<number>>(); this.inner = new Map<number,Set<number>>(); this.answers = new Map<string,boolean>(); this.fixed = new Set<number>(); this.opaque = new Set<number>();
  }
  shape(id: number): rc<IrType> { return this.project.typeDefinitions[id]; }
  kind(id: number): string { return id >= 0 ? this.shape(id).kind : ""; }
  // Con --ref-objects un mismo sitio se ve con tipos distintos (rc<Dog> y rc<Animal>): lo que lleva
  // referencias dentro se copia, que solo cuesta contarlas.
  counted(id: number): boolean { for (const t of this.reach(id,false)) if (["rc","constRc","weak","function","interface"].includes(this.kind(t))) return true; return false; }
  // readonly T[] y T[] son el mismo almacén.
  plain(id: number): number { let at: number = id; while (at >= 0 && this.shape(at).kind == "readonly") at = this.shape(at).arguments[0]; return at; }
  parts(id: number): number[] { const s: rc<IrType> = this.shape(id); return [...s.arguments,...s.fields,...s.variants]; }
  // Tipos alcanzables. Con `through`, también lo que cuelga de rc, ptr y demás: al destruir
  // el valor puede destruirse. Sin él, solo lo que se copia con el valor.
  reach(id: number, through: boolean): Set<number> {
    let seen: Set<number> = new Set<number>(); let queue: number[] = [this.plain(id)];
    for (let at: number = 0; at < queue.length; at = at+1) {
      const t: number = queue[at]; if (t < 0 || seen.has(t)) continue; seen.add(t);
      if (!through && ["rc","constRc","ptr","constPtr","ref","constRef","weak","function"].includes(this.kind(t))) continue;
      for (const part of this.parts(t)) queue.push(this.plain(part));
    }
    return seen;
  }
  // ¿Destruir un valor de tipo `outer` puede destruir uno de tipo `t`? Una función puede guardar cualquier cosa.
  holds(outer: number, t: number): boolean {
    if (outer < 0) return true;
    if (!this.owned.has(outer)) { const all: Set<number> = this.reach(outer,true); for (let part: number = 0; part < this.project.types.length; part = part+1) if (all.has(part) && ["function","interface","dynamic","parameter","runtime"].includes(this.kind(part)) && this.project.types[part] != "JsonValue") this.opaque.add(outer); this.owned.set(outer,all); }
    if (this.opaque.has(outer)) return true; const known: Set<number> | undefined = this.owned.get(outer); return known == undefined || known.has(t);
  }
  inside(t: number, part: number): boolean {
    if (!this.inner.has(t)) this.inner.set(t,this.reach(t,false));
    const all: Set<number> | undefined = this.inner.get(t); return all == undefined || all.has(this.plain(part));
  }
  conflicts(write: constRef<Write>, t: number): boolean {
    if (this.holds(write.value,t)) return true;
    if (write.owner >= 0 && this.inside(t,write.owner)) return true;
    return write.whole && this.inside(t,write.value);
  }
  // Raíz de un lugar; -1 si pasa por un puntero o una referencia.
  root(f: rc<IrFunction>, place: number): number {
    let at: number = place;
    while (at >= 0) { const p: rc<IrPlace> = f.places[at]; if (p.kind == "deref" && this.kind(f.places[p.base].typeId) != "readonly") return -1; if (p.base < 0) return at; at = p.base; }
    return -1;
  }
  own(f: rc<IrFunction>, place: number): boolean { const at: number = this.root(f,place); return at >= 0 && f.places[at].kind == "local" && f.places[at].global < 0; }
  writeOf(f: rc<IrFunction>, place: number): Write {
    const p: rc<IrPlace> = f.places[place];
    return new Write(this.plain(p.typeId),p.base >= 0 ? this.plain(f.places[p.base].typeId) : -1,p.base >= 0 && p.kind != "field" && p.kind != "index");
  }
  // Lo que una operación puede escribir: lugares, y lo que recibe por ref o ptr.
  // `everything` cuenta también las variables propias de la función.
  effects(f: rc<IrFunction>, i: rc<IrInstruction>, everything: boolean, out: rc<Summary>): void {
    if (["store","move","dropRemaining"].includes(i.op)) { if (everything || !this.own(f,i.place)) out.writes.push(this.writeOf(f,i.place)); return; }
    if (i.op == "dropValue") { if (everything) out.writes.push(new Write(this.plain(f.values[i.operands[0]]),-1,false)); return; }
    if (["call","taskCreate","closure"].includes(i.op)) { out.callees.push(i.callee); return; }
    if (["runtimeCall","intrinsic"].includes(i.op)) {
      for (const value of i.operands) {
        const kind: string = this.kind(f.values[value]);
        if (kind == "function" && !this.madeHere(f,value)) out.unknown = true;
        if ((kind == "ref" || kind == "ptr") && (everything || !this.ownBorrow(f,value))) out.writes.push(new Write(this.plain(this.shape(f.values[value]).arguments[0]),-1,true));
      }
      return;
    }
    if (i.op == "interfaceCall") { for (const d of this.project.dispatches) if (d.name == i.text && d.signature == i.signature) out.callees.push(d.callee); return; }
    if (i.op == "iterHasNext" || i.op == "iterNext") { if (this.overGenerator(f,i.operands[0])) out.unknown = true; return; }
    if (["callIndirect","backendEscape","yield","resume","dropFrame"].includes(i.op)) out.unknown = true;
  }
  definition(f: rc<IrFunction>, value: number): rc<IrInstruction> | undefined { for (const b of f.blocks) for (const i of b.instructions) if (i.result == value) return i; return undefined; }
  madeHere(f: rc<IrFunction>, value: number): boolean { const i: rc<IrInstruction> | undefined = this.definition(f,value); return i != undefined && i.op == "closure"; }
  ownBorrow(f: rc<IrFunction>, value: number): boolean { const i: rc<IrInstruction> | undefined = this.definition(f,value); return i != undefined && (i.op == "borrow" || i.op == "address") && this.own(f,i.place); }
  overGenerator(f: rc<IrFunction>, value: number): boolean {
    const i: rc<IrInstruction> | undefined = this.definition(f,value); if (i == undefined || i.place < 0) return true;
    let t: number = this.plain(f.places[i.place].typeId); while (["ref","constRef"].includes(this.kind(t))) t = this.plain(this.shape(t).arguments[0]); return this.kind(t) == "Generator";
  }
  annotated(f: rc<IrFunction>, names: constRef<string[]>): boolean {
    for (const a of this.project.annotations) if (names.includes(a.name) && a.target.moduleId == f.source.moduleId && a.target.node == f.source.node) return true; return false;
  }
  summarize(): void {
    let native: Set<string> = new Set<string>(); for (const a of this.project.annotations) if (a.name.startsWith("cpp")) native.add(a.target.moduleId+":"+numberToString(a.target.node));
    for (const f of this.project.functions) {
      const summary: rc<Summary> = new Summary();
      for (const b of f.blocks) for (const i of b.instructions) this.effects(f,i,false,summary);
      // De una función nativa solo se conoce la firma.
      if (native.has(f.source.moduleId+":"+numberToString(f.source.node))) for (const t of f.parameterTypes) {
        if (this.kind(t) == "function") summary.unknown = true; if (this.kind(t) == "ref" || this.kind(t) == "ptr") summary.writes.push(new Write(this.plain(this.shape(t).arguments[0]),-1,true));
      }
      this.summaries.push(summary);
    }
  }
  disturbs(summary: rc<Summary>, t: number): boolean {
    if (summary.unknown) return true; for (const write of summary.writes) if (this.conflicts(write,t)) return true;
    for (const callee of summary.callees) if (this.reaches(callee,t)) return true; return false;
  }
  // ¿Puede la función, o algo que llama, escribir donde viva un valor de tipo t?
  reaches(id: number, t: number): boolean {
    const key: string = numberToString(id)+":"+numberToString(t); const before: boolean | undefined = this.answers.get(key); if (before !== undefined) return before;
    let seen: Set<number> = new Set<number>(); let queue: number[] = [id]; let found: boolean = false;
    for (let at: number = 0; at < queue.length && !found; at = at+1) {
      const next: number = queue[at]; if (seen.has(next)) continue; seen.add(next);
      const summary: rc<Summary> = this.summaries[next]; if (summary.unknown) found = true;
      for (const write of summary.writes) if (!found && this.conflicts(write,t)) found = true;
      for (const callee of summary.callees) queue.push(callee);
    }
    this.answers.set(key,found); return found;
  }
  // Dentro de la función, el parámetro solo se lee y se presta para leer.
  readOnly(f: rc<IrFunction>, parameter: number): boolean {
    for (const b of f.blocks) for (const i of b.instructions) if (i.place >= 0 && this.root(f,i.place) == parameter) {
      if (["load","iterator"].includes(i.op) || (i.place == parameter && ["move","dropRemaining"].includes(i.op))) continue;
      if ((i.op == "borrow" || i.op == "address") && this.kind(i.typeId) == "constRef") continue;
      return false;
    }
    return true;
  }
  key(f: number, position: number): string { return numberToString(f)+":"+numberToString(position); }
  run(): AutoRefReport {
    let report: AutoRefReport = new AutoRefReport(); this.summarize();
    for (const d of this.project.dispatches) this.fixed.add(d.callee);
    for (const f of this.project.functions) for (const b of f.blocks) for (const i of b.instructions) if (i.callee >= 0 && i.op != "call") this.fixed.add(i.callee);
    let reader: ParameterReader = new ParameterReader(this.project); let lent: Set<string> = new Set<string>(); let candidates: number[] = [];
    for (let k: number = 0; k < this.project.functions.length; k = k+1) {
      const f: rc<IrFunction> = this.project.functions[k]; if (this.fixed.has(k) || f.source.file.startsWith(this.runtime)) continue; let any: boolean = false;
      for (let p: number = 0; p < f.parameterTypes.length; p = p+1) {
        const t: number = f.parameterTypes[p]; if (this.project.refObjects && this.counted(t)) continue; if (copyWeight(this.project,t,0) == 0 || !reader.reads(k,p)) continue;
        if (!this.readOnly(f,reader.parameterPlace(f,p)) || this.reaches(k,this.plain(t))) continue;
        if (!any && this.annotated(f,["cpp_native","cpp_drogon","cppgen","dlexport"])) break;
        lent.add(this.key(k,p)); any = true;
      }
      if (any) candidates.push(k);
    }
    // Un parámetro que se entrega a otra función solo vale si allí también llega prestado.
    let changed: boolean = true;
    while (changed) { changed = false; for (const k of candidates) { const f: rc<IrFunction> = this.project.functions[k];
      for (let p: number = 0; p < f.parameterTypes.length; p = p+1) if (lent.has(this.key(k,p)) && !this.handsOver(f,reader.parameterPlace(f,p),lent)) { lent.delete(this.key(k,p)); changed = true; }
    } }
    // Argumentos que dejan de copiarse. Un parámetro solo cambia si alguna llamada lo aprovecha.
    let used: Set<string> = new Set<string>(); let marked: rc<IrInstruction>[] = [];
    for (const f of this.project.functions) this.sites(f,lent,used,marked);
    changed = true;
    while (changed) { changed = false; for (const k of candidates) { const f: rc<IrFunction> = this.project.functions[k];
      for (let p: number = 0; p < f.parameterTypes.length; p = p+1) if (used.has(this.key(k,p))) { const place: number = reader.parameterPlace(f,p);
        for (const b of f.blocks) for (const i of b.instructions) if (i.op == "move" && i.place == place) for (const call of b.instructions) if (call.op == "call") for (let q: number = 0; q < call.operands.length; q = q+1) if (call.operands[q] == i.result && !used.has(this.key(call.callee,q))) { used.add(this.key(call.callee,q)); changed = true; }
      }
    } }
    for (const k of candidates) { const f: rc<IrFunction> = this.project.functions[k];
      for (let p: number = 0; p < f.parameterTypes.length; p = p+1) if (used.has(this.key(k,p))) {
        const place: number = reader.parameterPlace(f,p); f.places[place].lent = true; report.parameters = report.parameters+1;
        for (const b of f.blocks) for (const i of b.instructions) if (i.op == "move" && i.place == place) i.effects.push("lent");
      }
    }
    for (const i of marked) { i.effects.push("lent"); report.copies = report.copies+1; }
    return report;
  }
  // Cada `move` del parámetro va, en su mismo bloque, a un parámetro prestado.
  handsOver(f: rc<IrFunction>, place: number, lent: constRef<Set<string>>): boolean {
    for (const b of f.blocks) for (let at: number = 0; at < b.instructions.length; at = at+1) { const i: rc<IrInstruction> = b.instructions[at]; if (i.op == "move" && i.place == place && this.site(f,b.instructions,at,lent) == "") return false; }
    return true;
  }
  sites(f: rc<IrFunction>, lent: constRef<Set<string>>, used: ref<Set<string>>, marked: ref<rc<IrInstruction>[]>): void {
    for (const b of f.blocks) for (let at: number = 0; at < b.instructions.length; at = at+1) if (b.instructions[at].op == "load") {
      const key: string = this.site(f,b.instructions,at,lent); if (key != "") { used.add(key); marked.push(b.instructions[at]); }
    }
  }
  // El parámetro prestado que recibe el valor leído en `at`, o "" si hay que copiarlo.
  site(f: rc<IrFunction>, instructions: constRef<rc<IrInstruction>[]>, at: number, lent: constRef<Set<string>>): string {
    const read: rc<IrInstruction> = instructions[at]; const place: rc<IrPlace> = f.places[read.place];
    if (read.result < 0 || copyWeight(this.project,read.typeId,0) == 0 || place.typeId != read.typeId || f.frameValues.includes(read.result)) return "";
    if (place.kind == "index" && this.project.types[f.places[place.base].typeId] == "string") return "";
    const between: rc<Summary> = new Summary(); let uses: number = 0; let key: string = "";
    for (let k: number = at+1; k < instructions.length && key == ""; k = k+1) {
      const i: rc<IrInstruction> = instructions[k]; if (!i.operands.includes(read.result)) { this.effects(f,i,true,between); continue; }
      if (i.op != "call") return "";
      for (let q: number = 0; q < i.operands.length; q = q+1) if (i.operands[q] == read.result) { if (!lent.has(this.key(i.callee,q)) || this.project.functions[i.callee].parameterTypes[q] != read.typeId) return ""; uses = uses+1; key = this.key(i.callee,q); }
    }
    if (key == "" || uses != 1 || this.useCount(f,read.result) != 1 || this.disturbs(between,this.plain(read.typeId))) return "";
    return key;
  }
  useCount(f: rc<IrFunction>, value: number): number {
    let uses: number = 0; for (const b of f.blocks) { if (b.value == value) uses = uses+1; for (const i of b.instructions) for (const operand of i.operands) if (operand == value) uses = uses+1; }
    for (const p of f.places) if (p.index == value) uses = uses+1; return uses;
  }
}
export function autoRef(project: ref<IrProject>, runtime: string, shared: boolean): AutoRefReport { let pass: AutoRef = new AutoRef(project,runtime,shared); const report: AutoRefReport = pass.run(); project = pass.project; return report; }
