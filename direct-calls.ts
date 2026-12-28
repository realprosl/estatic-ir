import { IrProject, IrFunction, IrInstruction, IrPlace } from "./model";

// Llamadas directas a closures conocidas. Una closure es un valor con tipo borrado (en
// C++, un std::function): llamarla impide integrar su cuerpo, y leerla de su variable la
// copia. Pero casi siempre se sabe a qué función se llama:
//   - el callback de un `when`, o una función anidada, que se crea y se llama en el sitio;
//   - `const f = (x) => ...`, una variable local que solo se escribe una vez.
// Ahí `callIndirect` pasa a `call`. Si la función tiene capturas y nunca se usa como valor,
// las capturas pasan a ser sus primeros parámetros: por referencia, un ref<T>; por valor, un
// T. El resultado es IR corriente: los backends y el verificador no distinguen el origen.
//
// Va antes de deducir enteros y de cerrar los préstamos, que así ven la llamada real.
// Lo que no cumple las condiciones (async, generadores, recursos capturados, closures
// guardadas, devueltas o reasignadas) sigue siendo una llamada indirecta.
class DirectCall {
  caller: number; call: rc<IrInstruction>; closure: rc<IrInstruction>;
  constructor(caller: number, call: rc<IrInstruction>, closure: rc<IrInstruction>) { this.caller = caller; this.call = call; this.closure = closure; }
}
class DirectCalls {
  project: IrProject; calls: DirectCall[];
  // Funciones con capturas que alguien usa como valor: conservan su entorno.
  escaping: Set<number>;
  constructor(project: IrProject) { this.project = project; this.calls = []; this.escaping = new Set<number>(); }
  // La llamada tiene exactamente la firma de la función.
  matches(caller: rc<IrFunction>, call: rc<IrInstruction>, callee: number): boolean {
    const target: rc<IrFunction> = this.project.functions[callee];
    if (target.asynchronous || target.generator || target.returns != call.typeId || target.parameterTypes.length != call.operands.length-1) return false;
    for (let k: number = 0; k < target.parameterTypes.length; k = k+1) if (caller.values[call.operands[k+1]] != target.parameterTypes[k]) return false;
    return true;
  }
  // ¿Se pueden pasar las capturas de esta función como parámetros?
  liftable(caller: rc<IrFunction>, closure: rc<IrInstruction>): boolean {
    const target: rc<IrFunction> = this.project.functions[closure.callee]; const count: number = target.captureTypes.length;
    if (target.receiverType >= 0 || closure.operands.length != count || target.places.length < count) return false;
    for (let k: number = 0; k < count; k = k+1) {
      if (target.places[k].kind != "capture" || target.places[k].field != k) return false;
      const kind: string = this.project.typeDefinitions[target.captureTypes[k]].kind;
      if (target.captureModes[k] == "shared" || target.captureModes[k] == "self") return false;
      if (target.captureModes[k] == "reference" ? ["ref","constRef"].includes(kind) : this.project.typeDefinitions[caller.values[closure.operands[k]]].resource) return false;
    }
    for (let p: number = count; p < target.places.length; p = p+1) if (target.places[p].kind == "capture") return false;
    return true;
  }
  inspect(index: number): void {
    const f: rc<IrFunction> = this.project.functions[index]; let any: boolean = false;
    for (const b of f.blocks) for (const i of b.instructions) if (i.op == "closure") any = true;
    if (!any) return;
    let made: Map<number,rc<IrInstruction>> = new Map<number,rc<IrInstruction>>();
    for (const b of f.blocks) for (const i of b.instructions) if (i.op == "closure") made.set(i.result,i);
    // Variables locales que solo se leen y se escriben enteras, con una única escritura:
    // la de una closure recién creada. stores = escrituras, -1 si se usa de otra forma.
    let stores: number[] = []; let held: Map<number,rc<IrInstruction>> = new Map<number,rc<IrInstruction>>();
    for (const p of f.places) stores.push(p.kind == "local" && p.base < 0 && p.global < 0 && !p.parameter && this.project.typeDefinitions[p.typeId].kind == "function" ? 0 : -1);
    for (const p of f.places) if (p.base >= 0) stores[p.base] = -1;
    for (const b of f.blocks) for (const i of b.instructions) if (i.place >= 0 && stores[i.place] >= 0) {
      if (i.op == "store") { stores[i.place] = stores[i.place]+1; const closure: rc<IrInstruction> | undefined = made.get(i.operands[0]); if (closure !== undefined) held.set(i.place,closure); }
      else if (i.op != "load") stores[i.place] = -1;
    }
    // Valor -> closure de la que sale, directamente o a través de esa variable.
    let known: Map<number,rc<IrInstruction>> = new Map<number,rc<IrInstruction>>();
    for (const [value, closure] of made) known.set(value,closure);
    for (const b of f.blocks) for (const i of b.instructions) if (i.op == "load" && stores[i.place] == 1) { const closure: rc<IrInstruction> | undefined = held.get(i.place); if (closure !== undefined) known.set(i.result,closure); }
    for (const b of f.blocks) {
      this.escape(known,b.value);
      for (const i of b.instructions) for (let k: number = 0; k < i.operands.length; k = k+1) {
        const closure: rc<IrInstruction> | undefined = known.get(i.operands[k]);
        if (closure !== undefined && !(i.op == "store" && stores[i.place] == 1)) this.use(index,i,k,closure);
      }
    }
    for (const p of f.places) this.escape(known,p.index);
  }
  // Un uso de una closure conocida: una llamada que puede ser directa o cualquier otra cosa.
  use(index: number, i: rc<IrInstruction>, operand: number, closure: rc<IrInstruction>): void {
    const f: rc<IrFunction> = this.project.functions[index];
    if (i.op == "callIndirect" && operand == 0 && this.matches(f,i,closure.callee) && this.liftable(f,closure)) this.calls.push(new DirectCall(index,i,closure));
    else this.escaping.add(closure.callee);
  }
  escape(known: constRef<Map<number,rc<IrInstruction>>>, value: number): void {
    const closure: rc<IrInstruction> | undefined = known.get(value); if (closure !== undefined) this.escaping.add(closure.callee);
  }
  // Las capturas pasan a ser los primeros parámetros. Una por referencia ocupa dos lugares:
  // el parámetro ref<T> y lo que hay detrás; el resto se desplaza.
  lift(callee: number, types: number[]): void {
    const f: rc<IrFunction> = this.project.functions[callee]; const count: number = f.captureTypes.length;
    let places: rc<IrPlace>[] = []; let moved: number[] = [];
    for (let k: number = 0; k < f.places.length; k = k+1) {
      const place: rc<IrPlace> = f.places[k];
      if (k < count) {
        const reference: boolean = f.captureModes[k] == "reference";
        if (reference) places.push(new IrPlace("",types[k],-1,true,place.source));
        // Sin nombre: no es un parámetro que el programa pueda cambiar (avisos y --explain-perf).
        place.name = ""; place.field = -1;
        if (reference) { place.kind = "deref"; place.base = places.length-1; } else { place.kind = "local"; place.parameter = true; }
      } else if (place.base >= 0) place.base = moved[place.base];
      moved.push(places.length); places.push(place);
    }
    f.places = places;
    for (const b of f.blocks) for (const i of b.instructions) if (i.place >= 0) i.place = moved[i.place];
    f.parameterTypes = [...types,...f.parameterTypes]; f.captureSymbols = []; f.captureTypes = []; f.captureModes = [];
  }
  // Quita las lecturas y closures que ya no usa nadie, y sus valores.
  prune(index: number): void {
    const f: rc<IrFunction> = this.project.functions[index]; let changed: boolean = true;
    while (changed) {
      changed = false; let used: Set<number> = new Set<number>(); let read: Set<number> = new Set<number>();
      for (const p of f.places) used.add(p.index);
      for (const b of f.blocks) { used.add(b.value); for (const i of b.instructions) { for (const value of i.operands) used.add(value); if (i.place >= 0 && i.op != "store") read.add(i.place); } }
      for (const p of f.places) if (p.base >= 0) read.add(p.base);
      for (const b of f.blocks) {
        let kept: rc<IrInstruction>[] = [];
        for (const i of b.instructions) {
          let idle: boolean = false;
          if (i.op == "closure") idle = !used.has(i.result);
          else if (i.op == "load") idle = !used.has(i.result) && this.project.typeDefinitions[i.typeId].kind == "function";
          else if (i.op == "store") { const p: rc<IrPlace> = f.places[i.place]; idle = p.kind == "local" && p.global < 0 && !read.has(i.place) && this.project.typeDefinitions[p.typeId].kind == "function"; }
          if (idle) changed = true; else kept.push(i);
        }
        b.instructions = kept;
      }
    }
    // Todo valor del IR tiene una definición: se renumeran los que quedan.
    let defined: Set<number> = new Set<number>(); for (const b of f.blocks) for (const i of b.instructions) if (i.result >= 0) defined.add(i.result);
    let moved: number[] = []; let values: number[] = [];
    for (let value: number = 0; value < f.values.length; value = value+1) { moved.push(defined.has(value) ? values.length : -1); if (defined.has(value)) values.push(f.values[value]); }
    if (values.length == f.values.length) return;
    f.values = values;
    for (const p of f.places) if (p.index >= 0) p.index = moved[p.index];
    for (const b of f.blocks) {
      if (b.value >= 0) b.value = moved[b.value];
      for (const i of b.instructions) { if (i.result >= 0) i.result = moved[i.result]; for (let k: number = 0; k < i.operands.length; k = k+1) i.operands[k] = moved[i.operands[k]]; }
    }
    if (f.asynchronous) { let frame: number[] = []; for (let value: number = 0; value < values.length; value = value+1) frame.push(value); f.frameValues = frame; }
  }
  run(): void {
    for (let f: number = 0; f < this.project.functions.length; f = f+1) this.inspect(f);
    let lifted: Set<number> = new Set<number>(); let touched: Set<number> = new Set<number>();
    for (const direct of this.calls) {
      const callee: number = direct.closure.callee; const captures: number = direct.closure.operands.length;
      if (captures > 0 && this.escaping.has(callee)) continue;
      if (captures > 0 && !lifted.has(callee)) {
        let types: number[] = []; for (const value of direct.closure.operands) types.push(this.project.functions[direct.caller].values[value]);
        this.lift(callee,types); lifted.add(callee);
      }
      const call: rc<IrInstruction> = direct.call; let operands: number[] = []; for (const value of direct.closure.operands) operands.push(value);
      for (let k: number = 1; k < call.operands.length; k = k+1) operands.push(call.operands[k]);
      call.op = "call"; call.callee = callee; call.signature = -1; call.operands = operands; touched.add(direct.caller);
    }
    for (const f of touched) this.prune(f);
  }
}
export function directCalls(project: IrProject): IrProject { let pass: DirectCalls = new DirectCalls(project); pass.run(); return pass.project; }
