import { IrProject, IrFunction, IrInstruction, IrPlace, IrSource } from "./model";
import { irOperation } from "./operations";
// etsc --explain-perf (estatic_ts#509): copias que se pagan al pasar un valor grande a un
// parámetro que solo se lee. Trabaja sobre el IR final, donde el último uso de una
// variable ya es un `move`: cada `load` que queda como argumento es una copia real.
// Solo informa; lo que se pasa a una función sigue siendo lo que se ve (#386).
export class CopyNote {
  source: rc<IrSource>; parameterSource: rc<IrSource>; callee: string; parameter: string; shape: string; weight: number; looped: boolean;
  constructor(source: rc<IrSource>, parameterSource: rc<IrSource>, callee: string, parameter: string, shape: string, weight: number, looped: boolean) { this.source = source; this.parameterSource = parameterSource; this.callee = callee; this.parameter = parameter; this.shape = shape; this.weight = weight; this.looped = looped; }
}
// Coste aproximado de copiar un valor: 0 = barato (escalares, préstamos, punteros contados).
export function copyWeight(project: constRef<IrProject>, id: number, depth: number): number {
  if (id < 0 || id >= project.typeDefinitions.length || depth > 6) return 0;
  const name: string = project.types[id]; const kind: string = project.typeDefinitions[id].kind;
  if (name == "string") return 2;
  if (["scalar","literal","enum","function","ref","constRef","ptr","constPtr","rc","constRc","weak","parameter","pending","invalid","iterator","Promise"].includes(kind)) return 0;
  if (["array","readonly"].includes(kind)) return 8;
  if (name.startsWith("Map<") || name.startsWith("Set<") || name.startsWith("Record<")) return 12;
  let total: number = 0; for (const field of project.typeDefinitions[id].fields) total = total+copyWeight(project,field,depth+1);
  if (total == 0) for (const argument of project.typeDefinitions[id].arguments) total = Math.max(total,copyWeight(project,argument,depth+1));
  if (total == 0) for (const variant of project.typeDefinitions[id].variants) total = Math.max(total,copyWeight(project,variant,depth+1));
  return total;
}
// Bloques que pertenecen a un bucle (se alcanzan a sí mismos).
function loopedBlocks(f: rc<IrFunction>): boolean[] {
  let result: boolean[] = [];
  for (let start: number = 0; start < f.blocks.length; start = start+1) {
    let seen: boolean[] = []; for (const b of f.blocks) seen.push(false); let queue: number[] = []; for (const t of f.blocks[start].targets) queue.push(t);
    for (let at: number = 0; at < queue.length && !seen[start]; at = at+1) { const b: number = queue[at]; if (b < 0 || b >= f.blocks.length || seen[b]) continue; seen[b] = true; for (const t of f.blocks[b].targets) queue.push(t); }
    result.push(seen[start]);
  }
  return result;
}
export class ParameterReader {
  project: IrProject; known: Map<string,boolean>;
  constructor(project: IrProject) { this.project = project; this.known = new Map<string,boolean>(); }
  parameterPlace(f: rc<IrFunction>, position: number): number { let at: number = 0; for (let p: number = 0; p < f.places.length; p = p+1) if (f.places[p].parameter) { if (at == position) return p; at = at+1; } return -1; }
  // ¿Se puede declarar constRef<T> sin que la copia se haga dentro de la función?
  reads(callee: number, position: number): boolean {
    const key: string = numberToString(callee)+":"+numberToString(position); const before: boolean | undefined = this.known.get(key); if (before !== undefined) return before;
    this.known.set(key,true); // una llamada recursiva no cambia la respuesta
    const result: boolean = this.compute(callee,position); this.known.set(key,result); return result;
  }
  compute(callee: number, position: number): boolean {
    const f: rc<IrFunction> = this.project.functions[callee]; if (f.asynchronous || f.generator || f.captureTypes.length > 0 || f.effectContracts.length == 0) return false;
    const p: number = this.parameterPlace(f,position); if (p < 0) return false; const symbol: string = f.places[p].symbolId;
    if (symbol == "" || f.places[p].name == "" || this.project.typeDefinitions[f.places[p].typeId].resource) return false;
    for (const index of f.effectContracts) { const c = this.project.effectContracts[index]; if (c.unknown || c.writes.includes(symbol) || c.moves.includes(symbol) || c.retains.includes(symbol) || c.returned.includes(symbol)) return false; }
    // El valor entero que sale de la variable por última vez: quien lo recibe se lo queda.
    let taken: number[] = []; for (const b of f.blocks) for (const i of b.instructions) if (i.op == "move" && i.place == p) taken.push(i.result);
    if (taken.length == 0) return true;
    for (const b of f.blocks) {
      if (taken.includes(b.value)) return false;
      for (const i of b.instructions) for (let q: number = 0; q < i.operands.length; q = q+1) if (taken.includes(i.operands[q])) {
        if (irOperation(i.op)?.inspects ?? false) continue;
        if (i.op != "call" || i.callee < 0 || !this.reads(i.callee,q)) return false;
      }
    }
    return true;
  }
}
export function explainCopies(project: constRef<IrProject>, runtime: string): CopyNote[] {
  let notes: CopyNote[] = []; let fixed: Set<number> = new Set<number>(); let seen: Set<string> = new Set<string>();
  // Su firma la fija otro: no se puede cambiar el parámetro por un préstamo.
  for (const d of project.dispatches) fixed.add(d.callee);
  for (const f of project.functions) for (const b of f.blocks) for (const i of b.instructions) if (i.op == "closure" && i.callee >= 0) fixed.add(i.callee);
  let reader: ParameterReader = new ParameterReader(project);
  for (const f of project.functions) {
    if (f.source.file.startsWith(runtime)) continue;
    let copies: Map<number,rc<IrInstruction>> = new Map<number,rc<IrInstruction>>(); let calls: boolean = false;
    for (const b of f.blocks) for (const i of b.instructions) { if (i.op == "load" && i.result >= 0 && !i.effects.includes("lent")) copies.set(i.result,i); if (i.op == "call" && i.callee >= 0) calls = true; }
    if (!calls) continue; const looped: boolean[] = loopedBlocks(f);
    for (let b: number = 0; b < f.blocks.length; b = b+1) for (const i of f.blocks[b].instructions) {
      if (i.op != "call" || i.callee < 0 || fixed.has(i.callee)) continue;
      const target: rc<IrFunction> = project.functions[i.callee]; if (target.source.file.startsWith(runtime)) continue;
      for (let p: number = 0; p < i.operands.length && p < target.parameterTypes.length; p = p+1) {
        if (!copies.has(i.operands[p])) continue;
        const weight: number = copyWeight(project,target.parameterTypes[p],0); if (weight == 0 || !reader.reads(i.callee,p)) continue;
        const copy: rc<IrInstruction> = copies.get(i.operands[p]) ?? i; const key: string = copy.source.file+":"+numberToString(copy.source.start)+":"+target.source.file+":"+numberToString(target.source.start);
        if (seen.has(key)) continue; seen.add(key);
        const declared: rc<IrPlace> = target.places[reader.parameterPlace(target,p)];
        notes.push(new CopyNote(copy.source,declared.source,target.name,declared.name,project.types[target.parameterTypes[p]],looped[b] ? weight*10 : weight,looped[b]));
      }
    }
  }
  return notes.sort((a: constRef<CopyNote>, b: constRef<CopyNote>): number => b.weight-a.weight);
}
