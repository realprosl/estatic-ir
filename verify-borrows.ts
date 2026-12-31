import { irOperations, irOperationIndex } from "./operations";
import { IrProject, IrFunction, IrInstruction, IrIssue } from "./model";
import { IrBorrowAnalysis, IrTypeFacts } from "./borrows";
import { irPlacePaths } from "./verify-memory";
// Conjuntos de préstamos por bits (31 por palabra).
function leaseSet(bits: ref<number[]>, lease: number): void {
  const word: number = Math.floor(lease/31); bits[word] = bits[word] | (1 << (lease-word*31));
}
function leaseHas(bits: constRef<number[]>, lease: number): boolean {
  const word: number = Math.floor(lease/31); return (bits[word] & (1 << (lease-word*31))) != 0;
}
function leaseClear(bits: ref<number[]>, lease: number): void {
  if (leaseHas(bits,lease)) { const word: number = Math.floor(lease/31); bits[word] = bits[word] ^ (1 << (lease-word*31)); }
}
function leaseEmpty(bits: constRef<number[]>): boolean { for (const word of bits) if (word != 0) return false; return true; }
function sameLeases(left: constRef<number[]>, right: constRef<number[]>): boolean { for (let at: number = 0; at < left.length; at = at+1) if (left[at] != right[at]) return false; return true; }
function accessOf(op: string): string { const at: number = irOperationIndex(op); return at < 0 ? "" : irOperations[at].access; }
const exitOps: string[] = ["return","cancel","suspend","trap"];
function overlapping(left: constRef<string>, right: constRef<string>): boolean { return left == right || left.startsWith(right+".") || right.startsWith(left+"."); }
export function verifyBorrowRoutes(project: constRef<IrProject>, f: rc<IrFunction>, types: rc<IrTypeFacts>): IrIssue[] {
  let issues: IrIssue[] = []; let relevant: boolean = f.leases.length > 0;
  // Instrucciones que empiezan o terminan un préstamo, y las que además pueden chocar con uno.
  for (let b: number = 0; b < f.blocks.length && !relevant; b = b+1) for (let at: number = 0; at < f.blocks[b].instructions.length; at = at+1) if (f.blocks[b].instructions[at].op == "endBorrow" || accessOf(f.blocks[b].instructions[at].op) == "borrow") { relevant = true; break; }
  if (!relevant || f.blocks.length == 0) return issues;
  let analysis = new IrBorrowAnalysis(f,types); analysis.propagate();
  const leases: number = f.leases.length; const words: number = Math.ceil(leases/31);
  let none: number[] = []; let all: number[] = []; for (let at: number = 0; at < words; at = at+1) { none.push(0); all.push(0); }
  for (let lease: number = 0; lease < leases; lease = lease+1) leaseSet(all,lease);
  let predecessors: number[][] = []; let reachable: boolean[] = []; let dirty: boolean[] = []; let activeOut: number[][] = []; let availableOut: number[][] = [];
  for (let b: number = 0; b < f.blocks.length; b = b+1) { predecessors.push([]); reachable.push(false); dirty.push(true); activeOut.push(none.slice(0, none.length)); availableOut.push(all.slice(0, all.length)); }
  for (let b: number = 0; b < f.blocks.length; b = b+1) for (const target of f.blocks[b].targets) if (target >= 0 && target < f.blocks.length && !predecessors[target].includes(b)) predecessors[target].push(b);
  let pending: number[] = [0]; reachable[0] = true;
  while (pending.length > 0) { const b: number = pending[pending.length-1]; pending.pop(); for (const target of f.blocks[b].targets) if (target >= 0 && target < f.blocks.length && !reachable[target]) { reachable[target] = true; pending.push(target); } }
  // Principio y final de préstamos de cada bloque, en orden (final: -1-lease).
  let events: number[][] = [];
  for (let b: number = 0; b < f.blocks.length; b = b+1) {
    let own: number[] = [];
    for (let at: number = 0; at < f.blocks[b].instructions.length; at = at+1) {
      const lease: number = f.blocks[b].instructions[at].lease; if (lease < 0 || lease >= leases) continue;
      if (f.blocks[b].instructions[at].op == "endBorrow") own.push(-1-lease); else if (accessOf(f.blocks[b].instructions[at].op) == "borrow") own.push(lease);
    }
    events.push(own);
  }
  let changed: boolean = true;
  while (changed) {
    changed = false;
    for (let b: number = 0; b < f.blocks.length; b = b+1) if (reachable[b] && dirty[b]) {
      dirty[b] = false; let active: number[] = none.slice(0, none.length); let available: number[] = none.slice(0, none.length); let first: boolean = b != 0;
      for (const predecessor of predecessors[b]) if (reachable[predecessor]) {
        for (let at: number = 0; at < words; at = at+1) { active[at] = active[at] | activeOut[predecessor][at]; available[at] = first ? availableOut[predecessor][at] : available[at] & availableOut[predecessor][at]; }
        first = false;
      }
      for (const event of events[b]) { if (event >= 0) { leaseSet(active,event); leaseSet(available,event); } else { leaseClear(active,-1-event); leaseClear(available,-1-event); } }
      if (!sameLeases(active,activeOut[b]) || !sameLeases(available,availableOut[b])) { activeOut[b] = active; availableOut[b] = available; changed = true; for (const target of f.blocks[b].targets) if (target >= 0 && target < f.blocks.length) dirty[target] = true; }
    }
  }
  const paths: string[] = irPlacePaths(f);
  for (let b: number = 0; b < f.blocks.length; b = b+1) if (reachable[b]) {
    let active: number[] = none.slice(0, none.length); let available: number[] = none.slice(0, none.length); let first: boolean = b != 0;
    for (const predecessor of predecessors[b]) if (reachable[predecessor]) {
      for (let at: number = 0; at < words; at = at+1) { active[at] = active[at] | activeOut[predecessor][at]; available[at] = first ? availableOut[predecessor][at] : available[at] & availableOut[predecessor][at]; }
      first = false;
    }
    for (let k: number = 0; k < f.blocks[b].instructions.length; k = k+1) {
      const i: rc<IrInstruction> = f.blocks[b].instructions[k];
      const uses: number[] = analysis.uses(i); for (const lease of uses) if (!leaseHas(available,lease)) issues.push(new IrIssue("IR_INVALID","Uso de préstamo fuera de su duración CFG",i.source));
      if (accessOf(i.op) == "borrow") {
        if ((i.lease) < 0 || i.lease >= leases || f.leases[i.lease].value != i.result || f.leases[i.lease].place != i.place) { issues.push(new IrIssue("IR_INVALID","Identidad de préstamo inválida",i.source)); continue; }
        for (let word: number = 0; word < words; word = word+1) if (active[word] != 0) for (let previous: number = word*31; previous < leases && previous < (word+1)*31; previous = previous+1) if (leaseHas(active,previous) && (f.leases[previous].mode == "ref" || f.leases[i.lease].mode == "ref") && !uses.includes(previous) && overlapping(leasePath(paths,f.leases[previous].place),leasePath(paths,i.place))) issues.push(new IrIssue("IR_INVALID","Préstamos incompatibles sobre el mismo place",i.source,borrowedVariable(f,previous)));
        leaseSet(active,i.lease); leaseSet(available,i.lease);
      }
      if (accessOf(i.op) == "write" && i.place >= 0) {
        for (let word: number = 0; word < words; word = word+1) if (active[word] != 0) for (let lease: number = word*31; lease < leases && lease < (word+1)*31; lease = lease+1) if (leaseHas(active,lease) && !uses.includes(lease) && overlapping(leasePath(paths,f.leases[lease].place),leasePath(paths,i.place))) issues.push(new IrIssue("IR_INVALID","Mutación/move/drop con préstamo activo",i.source,borrowedVariable(f,lease)));
      }
      if (i.op == "endBorrow") { if ((i.lease) < 0 || i.lease >= leases) issues.push(new IrIssue("IR_INVALID","Fin de préstamo inexistente",i.source)); else { leaseClear(active,i.lease); leaseClear(available,i.lease); } }
    }
    if (exitOps.includes(f.blocks[b].terminator) && !leaseEmpty(active)) issues.push(new IrIssue("IR_INVALID","Salida con préstamos activos",f.blocks[b].source));
  }
  return issues;
}
// Variable de la que sale un préstamo.
function borrowedVariable(f: rc<IrFunction>, lease: number): string {
  let at: number = f.leases[lease].place; while (at >= 0 && at < f.places.length && f.places[at].base >= 0) at = f.places[at].base; return at >= 0 && at < f.places.length ? f.places[at].symbolId : "";
}
function leasePath(paths: constRef<string[]>, place: number): string { return place >= 0 && place < paths.length ? paths[place] : "invalid"; }
