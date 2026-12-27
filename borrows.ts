import { primitiveType } from "../checker/index";
import { IrProject, IrFunction, IrInstruction, IrBlock, IrLease } from "./model";
export class IrLeaseSet { values: number[]; constructor() { this.values = []; } }
export function irLeaseUnion(left: number[], right: constRef<number[]>): number[] { for (const value of right) if (!left.includes(value)) left.push(value); return left; }
export function irLeaseEqual(left: constRef<number[]>, right: constRef<number[]>): boolean { if (left.length != right.length) return false; for (const value of left) if (!right.includes(value)) return false; return true; }
export function irLeaseRemove(values: constRef<number[]>, value: number): number[] { let result: number[] = []; for (const item of values) if (item != value) result.push(item); return result; }
// Lo que el análisis necesita de cada tipo; se calcula una vez por proyecto.
export class IrTypeFacts {
  primitive: boolean[]; weak: boolean[];
  constructor(types: constRef<string[]>) { this.primitive = []; this.weak = []; for (const text of types) { this.primitive.push(primitiveType(text)); this.weak.push(text.startsWith("weak<")); } }
}
// Instrucción por la que pasa algún préstamo, con los que usa.
export class IrLeaseEvent {
  position: number; ends: number; uses: number[];
  constructor(position: number, ends: number, uses: number[]) { this.position = position; this.ends = ends; this.uses = uses; }
}
const placeFlows: string[] = ["load","move"];
const operandFlows: string[] = ["convert","closure","aggregate","record","own"];
export class IrBorrowAnalysis {
  types: rc<IrTypeFacts>;
  body: rc<IrFunction>; values: IrLeaseSet[]; places: IrLeaseSet[]; liveIn: IrLeaseSet[]; liveOut: IrLeaseSet[]; events: IrLeaseEvent[][];
  constructor(input: rc<IrFunction>, types: rc<IrTypeFacts>) { this.types = types; this.body = input; this.values = []; this.places = []; this.liveIn = []; this.liveOut = []; this.events = []; for (const v of input.values) this.values.push(new IrLeaseSet()); for (const p of input.places) this.places.push(new IrLeaseSet()); for (const b of input.blocks) { this.liveIn.push(new IrLeaseSet()); this.liveOut.push(new IrLeaseSet()); } }
  placeUses(place: number): number[] {
    let result: number[] = []; let count: number = 0;
    while (place >= 0 && place < this.body.places.length && count < this.body.places.length) { if (this.places[place].values.length > 0) result = irLeaseUnion(result,this.places[place].values); place = this.body.places[place].base; count = count+1; }
    return result;
  }
  uses(i: constRef<IrInstruction>): number[] {
    let result: number[] = []; for (const operand of i.operands) if (operand >= 0 && operand < this.values.length && this.values[operand].values.length > 0) result = irLeaseUnion(result,this.values[operand].values);
    // Dar o estrenar la celda de una variable no usa lo que hay en ella.
    if (i.place >= 0 && i.op != "share" && i.op != "cell") result = irLeaseUnion(result,this.placeUses(i.place)); return result;
  }
  propagate(): void {
    for (let lease: number = 0; lease < this.body.leases.length; lease = lease+1) if (this.body.leases[lease].value >= 0 && (this.body.leases[lease].value) < this.values.length) this.values[this.body.leases[lease].value].values.push(lease);
    if (this.body.leases.length == 0) return;
    // Solo estas instrucciones llevan préstamos de un sitio a otro.
    let carriers: rc<IrInstruction>[] = []; let kinds: number[] = [];
    for (let b: number = 0; b < this.body.blocks.length; b = b+1) for (let at: number = 0; at < this.body.blocks[b].instructions.length; at = at+1) {
      const i: rc<IrInstruction> = this.body.blocks[b].instructions[at];
      if (i.op == "store") { if (i.place >= 0 && i.operands.length == 1 && i.operands[0] >= 0) { carriers.push(i); kinds.push(0); } continue; }
      if (i.result < 0 || i.result >= this.values.length || this.types.primitive[this.body.values[i.result]]) continue;
      if (placeFlows.includes(i.op)) { if (i.place >= 0) { carriers.push(i); kinds.push(1); } }
      // #244: un weak no presta: se crea a partir del rc y ya no depende de él.
      else if (operandFlows.includes(i.op) && !(i.op == "convert" && i.typeId >= 0 && i.typeId < this.types.weak.length && this.types.weak[i.typeId])) { carriers.push(i); kinds.push(2); }
    }
    let changed: boolean = true;
    while (changed) {
      changed = false;
      for (let at: number = 0; at < carriers.length; at = at+1) {
        const i: rc<IrInstruction> = carriers[at];
        if (kinds[at] == 0) {
          if (i.operands[0] >= this.values.length || this.values[i.operands[0]].values.length == 0) continue;
          const next: number[] = irLeaseUnion(this.places[i.place].values,this.values[i.operands[0]].values); if (next.length != this.places[i.place].values.length) { this.places[i.place].values = next; changed = true; }
          continue;
        }
        let values: number[] = [];
        if (kinds[at] == 1) values = this.placeUses(i.place);
        else for (const operand of i.operands) if (operand >= 0 && operand < this.values.length && this.values[operand].values.length > 0) values = irLeaseUnion(values,this.values[operand].values);
        if (values.length == 0) continue;
        const next: number[] = irLeaseUnion(this.values[i.result].values,values); if (next.length != this.values[i.result].values.length) { this.values[i.result].values = next; changed = true; }
      }
    }
  }
  liveness(): void {
    for (let b: number = 0; b < this.body.blocks.length; b = b+1) {
      let own: IrLeaseEvent[] = [];
      for (let at: number = 0; at < this.body.blocks[b].instructions.length; at = at+1) {
        const i: rc<IrInstruction> = this.body.blocks[b].instructions[at]; const used: number[] = this.uses(i);
        if (i.lease >= 0 || used.length > 0) own.push(new IrLeaseEvent(at,i.lease >= 0 && (i.op == "borrow" || i.op == "address") ? i.lease : -1,used));
      }
      this.events.push(own);
    }
    let changed: boolean = true;
    while (changed) {
      changed = false;
      for (let b: number = this.body.blocks.length-1; b >= 0; b = b-1) {
        let outgoing: number[] = []; for (const target of this.body.blocks[b].targets) if (this.liveIn[target].values.length > 0) outgoing = irLeaseUnion(outgoing,this.liveIn[target].values);
        let live: number[] = outgoing;
        if (this.body.blocks[b].value >= 0) live = irLeaseUnion(live,this.values[this.body.blocks[b].value].values);
        for (let at: number = this.events[b].length-1; at >= 0; at = at-1) {
          if (this.events[b][at].ends >= 0) live = irLeaseRemove(live,this.events[b][at].ends);
          live = irLeaseUnion(live,this.events[b][at].uses);
        }
        if (!irLeaseEqual(live,this.liveIn[b].values) || !irLeaseEqual(outgoing,this.liveOut[b].values)) { this.liveIn[b].values = live; this.liveOut[b].values = outgoing; changed = true; }
      }
    }
  }
}
export function finishBorrows(project: IrProject): IrProject {
  const types: rc<IrTypeFacts> = new IrTypeFacts(project.types);
  for (let f: number = 0; f < project.functions.length; f = f+1) {
    for (let b: number = 0; b < project.functions[f].blocks.length; b = b+1) for (let at: number = 0; at < project.functions[f].blocks[b].instructions.length; at = at+1) {
      const i: rc<IrInstruction> = project.functions[f].blocks[b].instructions[at]; if (i.op == "borrow" || i.op == "address") { const lease: number = project.functions[f].leases.length; project.functions[f].leases.push(new IrLease(i.place,i.result,i.op == "borrow" && i.text == "constRef" ? "constRef" : "ref")); i.lease = lease; }
    }
    if (project.functions[f].leases.length == 0) continue;
    let analysis = new IrBorrowAnalysis(project.functions[f],types); analysis.propagate(); analysis.liveness();
    const count: number = project.functions[f].blocks.length;
    for (let b: number = 0; b < count; b = b+1) {
      const original: rc<IrBlock> = project.functions[f].blocks[b];
      if (analysis.events[b].length > 0) {
        // Vivos justo después de cada instrucción por la que pasa un préstamo.
        let after: IrLeaseSet[] = []; for (const event of analysis.events[b]) after.push(new IrLeaseSet());
        let live: number[] = analysis.liveOut[b].values; if (original.value >= 0) live = irLeaseUnion(live,analysis.values[original.value].values);
        for (let at: number = analysis.events[b].length-1; at >= 0; at = at-1) { after[at].values = live; if (analysis.events[b][at].ends >= 0) live = irLeaseRemove(live,analysis.events[b][at].ends); live = irLeaseUnion(live,analysis.events[b][at].uses); }
        let instructions: rc<IrInstruction>[] = []; let next: number = 0;
        for (let at: number = 0; at < original.instructions.length; at = at+1) {
          const i: rc<IrInstruction> = original.instructions[at]; instructions.push(i);
          if (next >= analysis.events[b].length || analysis.events[b][next].position != at) continue;
          let used: number[] = analysis.events[b][next].uses; if (i.lease >= 0) used = irLeaseUnion(used,[i.lease]);
          for (const lease of used) if (!after[next].values.includes(lease)) { let end: rc<IrInstruction> = new IrInstruction("endBorrow",-1,-1,i.source); end.lease = lease; instructions.push(end); }
          next = next+1;
        }
        original.instructions = instructions;
      }
      if (analysis.liveOut[b].values.length == 0) continue;
      for (let edge: number = 0; edge < original.targets.length; edge = edge+1) {
        const target: number = original.targets[edge]; let ends: number[] = []; for (const lease of analysis.liveOut[b].values) if (!analysis.liveIn[target].values.includes(lease)) ends.push(lease);
        if (ends.length > 0) { let block: rc<IrBlock> = new IrBlock(original.source); block.region = original.region; for (const lease of ends) { let end: rc<IrInstruction> = new IrInstruction("endBorrow",-1,-1,original.source); end.lease = lease; block.instructions.push(end); } block.terminator = "jump"; block.targets = [target]; const index: number = project.functions[f].blocks.length; project.functions[f].blocks.push(block); original.targets[edge] = index; }
      }
    }
  }
  return project;
}
