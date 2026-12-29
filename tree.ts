import { IrProject, IrFunction, IrInstruction, IrDispatch, IrAnnotation, IrPlace, IrRuntimeContract } from "./model";
import { irOperation } from "./operations";
// etsc --tree (estatic_ts#512): quita del IR verificado lo que el programa no puede usar.
// Raíces: los inicializadores y finalizadores de los módulos (sus efectos se conservan
// siempre) y, en una librería dinámica, las funciones @dlexport. Desde ahí se siguen las
// llamadas, las closures y los métodos de interfaz que se llaman de verdad.
// Una global a la que solo se le asigna un valor sin efectos (const f = () => …) y que
// nadie lee no cuenta: ni ella ni lo que guarda.
export class TreeReport { functionsBefore: number; functionsAfter: number; globalsBefore: number; globalsAfter: number; constructor(functions: number, globals: number) { this.functionsBefore = functions; this.functionsAfter = functions; this.globalsBefore = globals; this.globalsAfter = globals; } }
class TreeShaker {
  project: IrProject; reached: boolean[]; queue: number[]; live: boolean[];
  // Asignaciones puras a globales aún sin lector: global y función que arrastra.
  waitingGlobals: number[]; waitingCallees: number[];
  // Métodos de interfaz llamados ("nombre|firma").
  methods: Set<string>;
  constructor(project: IrProject) {
    this.project = project; this.reached = []; this.queue = []; this.live = []; this.waitingGlobals = []; this.waitingCallees = []; this.methods = new Set<string>();
    for (const item of project.functions) this.reached.push(false);
    for (const item of project.globals) this.live.push(false);
  }
  reach(id: number): void { if (id >= 0 && id < this.reached.length && !this.reached[id]) { this.reached[id] = true; this.queue.push(id); } }
  // Global a la que pertenece un lugar (directo, campo o elemento), o -1.
  rootGlobal(f: rc<IrFunction>, place: number): number {
    let at: number = place; while (at >= 0 && at < f.places.length) { if (f.places[at].global >= 0) return f.places[at].global; at = f.places[at].base; } return -1;
  }
  use(global: number): void {
    if (global < 0 || this.live[global]) return; this.live[global] = true;
    for (let at: number = 0; at < this.waitingGlobals.length; at = at+1) if (this.waitingGlobals[at] == global) this.reach(this.waitingCallees[at]);
  }
  // Índice (bloque por bloque, en orden) de la instrucción que define cada valor.
  definitions(f: rc<IrFunction>): rc<IrInstruction>[] {
    let result: rc<IrInstruction>[] = []; for (const b of f.blocks) for (const i of b.instructions) if (i.result >= 0) result.push(i); return result;
  }
  // ¿El valor se construye sin efectos ni lecturas? Deja en `tree` las instrucciones que lo forman.
  pure(defined: constRef<rc<IrInstruction>[]>, value: number, tree: ref<number[]>): boolean {
    let at: number = -1; for (let k: number = 0; k < defined.length; k = k+1) if (defined[k].result == value) { at = k; break; }
    if (at < 0 || !(irOperation(defined[at].op)?.pure ?? false) || defined[at].place >= 0) return false;
    tree.push(at); for (const operand of defined[at].operands) if (!this.pure(defined,operand,tree)) return false;
    return true;
  }
  // Resultados (índices de valor) de una asignación pura a una global entera; vacío si no lo es.
  pureStore(f: rc<IrFunction>, defined: constRef<rc<IrInstruction>[]>, i: rc<IrInstruction>): number[] {
    let none: number[] = []; if (f.asynchronous || f.generator || i.op != "store" || i.place < 0 || i.operands.length != 1 || f.places[i.place].global < 0) return none;
    let tree: number[] = []; if (!this.pure(defined,i.operands[0],tree)) return none;
    let values: number[] = []; for (const at of tree) values.push(defined[at].result);
    // El valor no puede usarse en ningún otro sitio.
    for (const place of f.places) if (place.index >= 0 && values.includes(place.index)) return none;
    for (const b of f.blocks) {
      if (values.includes(b.value)) return none;
      for (const other of b.instructions) if (!(other.result >= 0 && values.includes(other.result)) && !(other.op == "store" && other.place == i.place && other.operands[0] == i.operands[0])) for (const operand of other.operands) if (values.includes(operand)) return none;
    }
    return values;
  }
  visit(id: number): void {
    const f: rc<IrFunction> = this.project.functions[id]; const defined: rc<IrInstruction>[] = this.definitions(f); let deferred: Set<number> = new Set<number>();
    let hasGlobals: boolean = false; for (const place of f.places) if (place.global >= 0) hasGlobals = true;
    if (hasGlobals) for (const b of f.blocks) for (const i of b.instructions) if (i.op == "store") {
      const values: number[] = this.pureStore(f,defined,i); if (values.length == 0) continue;
      const global: number = f.places[i.place].global;
      for (const value of values) { deferred.add(value); for (const d of defined) if (d.result == value && d.callee >= 0) { if (this.live[global]) this.reach(d.callee); else { this.waitingGlobals.push(global); this.waitingCallees.push(d.callee); } } }
    }
    for (const b of f.blocks) for (const i of b.instructions) {
      if (i.op == "store" && i.operands.length == 1 && deferred.has(i.operands[0])) continue;
      if (i.result >= 0 && deferred.has(i.result)) continue;
      if (i.callee >= 0) this.reach(i.callee);
      if (i.op == "interfaceCall") this.method(i.text,i.signature);
      if (i.place >= 0 && i.op != "dropValue") this.usePlace(f,i.place);
    }
    for (const lease of f.leases) this.usePlace(f,lease.place);
  }
  // Un lugar usa su global y las de los índices de los que depende.
  usePlace(f: rc<IrFunction>, place: number): void { this.use(this.rootGlobal(f,place)); }
  method(name: string, signature: number): void {
    const key: string = name+"|"+numberToString(signature); if (this.methods.has(key)) return; this.methods.add(key);
    for (const d of this.project.dispatches) if (d.name == name && d.signature == signature) this.reach(d.callee);
  }
  targets(annotation: constRef<IrAnnotation>, f: rc<IrFunction>): boolean { return f.source.file == annotation.target.file && f.source.moduleId == annotation.target.moduleId && f.source.node == annotation.target.node && f.source.start == annotation.target.start; }
  run(shared: boolean, runtimeOnly: string = ""): TreeReport {
    let report: TreeReport = new TreeReport(this.project.functions.length,this.project.globals.length);
    this.reach(this.project.entry); for (const id of this.project.initializationOrder) this.reach(id); for (const id of this.project.finalizationOrder) this.reach(id);
    for (const w of this.project.workers) { for (const id of w.initializationOrder) this.reach(id); for (const id of w.finalizationOrder) this.reach(id); }
    for (const module of this.project.modules) { this.reach(module.initializer); this.reach(module.finalizer); }
    for (const d of this.project.dispatches) if (this.project.typeDefinitions[d.interfaceType].kind == "any") this.method(d.name,d.signature);
    if (shared) for (const a of this.project.annotations) if (a.name == "dlexport") for (let k: number = 0; k < this.project.functions.length; k = k+1) if (this.targets(a,this.project.functions[k])) this.reach(k);
    if (runtimeOnly != "") {
      for (let k: number = 0; k < this.project.functions.length; k = k+1) if (!this.project.functions[k].source.file.startsWith(runtimeOnly)) this.reach(k);
      for (let g: number = 0; g < this.project.globals.length; g = g+1) this.use(g);
    }
    for (let at: number = 0; at < this.queue.length; at = at+1) this.visit(this.queue[at]);
    this.prune(report); return report;
  }
  // Compacta funciones, globales y contratos, y reescribe sus índices.
  prune(report: ref<TreeReport>): void {
    let functionIds: number[] = []; let kept: rc<IrFunction>[] = [];
    for (let k: number = 0; k < this.project.functions.length; k = k+1) { functionIds.push(this.reached[k] ? kept.length : -1); if (this.reached[k]) kept.push(this.project.functions[k]); }
    let globalIds: number[] = []; let globals: rc<IrPlace>[] = [];
    for (let k: number = 0; k < this.project.globals.length; k = k+1) { globalIds.push(this.live[k] ? globals.length : -1); if (this.live[k]) globals.push(this.project.globals[k]); }
    let contracts: IrRuntimeContract[] = []; let contractIds: number[] = []; for (const c of this.project.runtimeContracts) contractIds.push(-1);
    let annotations: IrAnnotation[] = [];
    for (const a of this.project.annotations) {
      // Una anotación de una función quitada se va con ella.
      let before: boolean = false; let after: boolean = false;
      if (a.name == "dlexport" || a.name == "cppgen") for (let k: number = 0; k < this.project.functions.length; k = k+1) if (this.targets(a,this.project.functions[k])) { before = true; if (this.reached[k]) after = true; }
      if (!before || after) annotations.push(a);
    }
    for (const f of kept) {
      this.dropStores(f);
      for (const b of f.blocks) for (const i of b.instructions) {
        if (i.callee >= 0) i.callee = functionIds[i.callee];
        if (i.contract >= 0) { if (contractIds[i.contract] < 0) { contractIds[i.contract] = contracts.length; contracts.push(this.project.runtimeContracts[i.contract]); } i.contract = contractIds[i.contract]; }
      }
      for (const place of f.places) if (place.global >= 0) place.global = globalIds[place.global];
    }
    let dispatches: IrDispatch[] = []; for (const d of this.project.dispatches) if (this.reached[d.callee] && this.methods.has(d.name+"|"+numberToString(d.signature))) { dispatches.push(new IrDispatch(d.interfaceType,d.concreteType,d.name,d.signature,functionIds[d.callee])); }
    let initialization: number[] = []; for (const id of this.project.initializationOrder) initialization.push(functionIds[id]);
    let finalization: number[] = []; for (const id of this.project.finalizationOrder) finalization.push(functionIds[id]);
    for (let w: number = 0; w < this.project.workers.length; w = w+1) {
      let first: number[] = []; for (const id of this.project.workers[w].initializationOrder) first.push(functionIds[id]); this.project.workers[w].initializationOrder = first;
      let last: number[] = []; for (const id of this.project.workers[w].finalizationOrder) last.push(functionIds[id]); this.project.workers[w].finalizationOrder = last;
    }
    for (let m: number = 0; m < this.project.modules.length; m = m+1) { if (this.project.modules[m].initializer >= 0) this.project.modules[m].initializer = functionIds[this.project.modules[m].initializer]; if (this.project.modules[m].finalizer >= 0) this.project.modules[m].finalizer = functionIds[this.project.modules[m].finalizer]; }
    if (this.project.entry >= 0) this.project.entry = functionIds[this.project.entry];
    report.functionsAfter = kept.length; report.globalsAfter = globals.length;
    this.project.functions = kept; this.project.globals = globals; this.project.runtimeContracts = contracts; this.project.dispatches = dispatches; this.project.annotations = annotations; this.project.initializationOrder = initialization; this.project.finalizationOrder = finalization;
  }
  // Quita las asignaciones a globales sin lector, el valor que construían y su destrucción.
  dropStores(f: rc<IrFunction>): void {
    let dead: boolean = false; for (const place of f.places) if (place.global >= 0 && !this.live[place.global]) dead = true; if (!dead) return;
    const defined: rc<IrInstruction>[] = this.definitions(f); let removed: Set<number> = new Set<number>();
    for (const b of f.blocks) for (const i of b.instructions) if (i.op == "store" && i.place >= 0 && f.places[i.place].global >= 0 && !this.live[f.places[i.place].global]) for (const value of this.pureStore(f,defined,i)) removed.add(value);
    for (const b of f.blocks) {
      let instructions: rc<IrInstruction>[] = [];
      for (const i of b.instructions) {
        if (i.result >= 0 && removed.has(i.result)) continue;
        if ((i.op == "store" || i.op == "dropValue") && i.place >= 0) { const global: number = this.rootGlobal(f,i.place); if (global >= 0 && !this.live[global]) continue; }
        instructions.push(i);
      }
      b.instructions = instructions;
    }
  }
}
export function shakeIr(project: ref<IrProject>, shared: boolean, runtimeOnly: string = ""): TreeReport {
  let shaker: TreeShaker = new TreeShaker(project); const report: TreeReport = shaker.run(shared, runtimeOnly); project = shaker.project; return report;
}
