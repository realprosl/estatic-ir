// Pase de plegado de constantes y simplificación de saltos en IR.
// Pliega operaciones puras (unary !, binary ==/!=/</<=/>/>=/+/-/ * sobre constantes,
// concatenación de strings constantes) y convierte `branch` con condición constante en `jump`.

import { nativeNumericLiteral } from "../checker/index";
import { IrProject, IrFunction, IrInstruction } from "./model";

function parseSimpleNumber(text: string): number {
  const nanVal: number = 0.0 / 0.0;
  if (text == "") return nanVal;
  const neg: boolean = text.startsWith("-");
  const raw: string = neg ? text.slice(1, text.length) : text;
  if (raw == "") return nanVal;
  const parsed = nativeNumericLiteral(raw);
  if (!parsed.valid) return nanVal;
  return neg ? -parsed.value : parsed.value;
}

function formatFoldedInt(v: number): string {
  if (!(v == v)) return "";
  if (v < -9007199254740991 || v > 9007199254740991) return "";
  if (Math.floor(v) != v) return "";
  if (v == 0) return (1.0 / v) < 0.0 ? "-0" : "0";
  return numberToString(v);
}

function isPureFoldableOp(op: string, text: string): boolean {
  if (op == "constant") return true;
  if (op == "unary") return text == "!" || text == "-" || text == "+" || text == "~";
  if (op == "binary") {
    return text == "+" || text == "-" || text == "*" || text == "==" || text == "!=" || text == "<" || text == "<=" || text == ">" || text == ">=" || text == "&&" || text == "||" || text == "&" || text == "|" || text == "^" || text == "<<" || text == ">>" || text == ">>>";
  }
  return false;
}

function foldFunction(types: constRef<string[]>, fn: ref<IrFunction>): void {
  const valueCount: number = fn.values.length;
  const placeCount: number = fn.places.length;
  let constKind: number[] = []; // 0=desconocido, 1=boolean, 2=number, 3=string
  let constText: string[] = [];
  for (let v: number = 0; v < valueCount; v = v + 1) {
    constKind.push(0);
    constText.push("");
  }

  // Marcar places no propagables (no locales, globales, parámetros, proyecciones o con préstamos/alias).
  let placeSafe: boolean[] = [];
  for (let p: number = 0; p < placeCount; p = p + 1) {
    const t: string = types[fn.places[p].typeId];
    const scalar: boolean = t == "boolean" || t == "number" || t == "string";
    placeSafe.push(fn.places[p].kind == "local" && fn.places[p].global < 0 && !fn.places[p].parameter && scalar);
  }
  for (let p: number = 0; p < placeCount; p = p + 1) {
    const base: number = fn.places[p].base;
    if (base >= 0 && base < placeCount) placeSafe[base] = false;
  }
  for (let b: number = 0; b < fn.blocks.length; b = b + 1) {
    for (let k: number = 0; k < fn.blocks[b].instructions.length; k = k + 1) {
      const inst: rc<IrInstruction> = fn.blocks[b].instructions[k];
      const p: number = inst.place;
      if (p >= 0 && p < placeCount && inst.op != "store" && inst.op != "load" && inst.op != "drop") {
        placeSafe[p] = false;
      }
    }
  }

  let placeKind: number[] = [];
  let placeText: string[] = [];
  for (let p: number = 0; p < placeCount; p = p + 1) {
    placeKind.push(0);
    placeText.push("");
  }

  let foldedAny: boolean = false;
  for (let b: number = 0; b < fn.blocks.length; b = b + 1) {
    for (let p: number = 0; p < placeCount; p = p + 1) placeKind[p] = 0;
    for (let k: number = 0; k < fn.blocks[b].instructions.length; k = k + 1) {
      let inst: rc<IrInstruction> = fn.blocks[b].instructions[k];
      const res: number = inst.result;
      if (inst.op == "constant" && res >= 0 && res < valueCount) {
        const t: string = types[inst.typeId];
        if (t == "boolean") { constKind[res] = 1; constText[res] = inst.text; }
        else if (t == "number") { constKind[res] = 2; constText[res] = inst.text; }
        else if (t == "string") { constKind[res] = 3; constText[res] = inst.text; }
        continue;
      }
      if (inst.op == "store" && inst.operands.length == 1 && inst.place >= 0 && inst.place < placeCount) {
        const p: number = inst.place;
        if (placeSafe[p]) {
          const v: number = inst.operands[0];
          if (v >= 0 && v < valueCount && constKind[v] > 0) {
            placeKind[p] = constKind[v];
            placeText[p] = constText[v];
          } else {
            placeKind[p] = 0;
          }
        }
        continue;
      }
      if (inst.op == "drop" && inst.place >= 0 && inst.place < placeCount) {
        placeKind[inst.place] = 0;
        continue;
      }
      if (inst.op == "load" && inst.place >= 0 && inst.place < placeCount && res >= 0 && res < valueCount) {
        const p: number = inst.place;
        if (placeSafe[p] && placeKind[p] > 0 && inst.typeId == fn.places[p].typeId) {
          inst.op = "constant";
          inst.operands = [];
          inst.place = -1;
          inst.text = placeText[p];
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = placeKind[p];
          constText[res] = placeText[p];
          foldedAny = true;
        }
        continue;
      }
      if (inst.op == "unary" && inst.operands.length == 1 && res >= 0 && res < valueCount) {
        const a: number = inst.operands[0];
        if (a >= 0 && a < valueCount && inst.text == "!" && constKind[a] == 1 && types[inst.typeId] == "boolean") {
          const folded: string = constText[a] == "true" ? "false" : "true";
          inst.op = "constant";
          inst.operands = [];
          inst.text = folded;
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = 1;
          constText[res] = folded;
          foldedAny = true;
        }
        continue;
      }
      if (inst.op == "binary" && inst.operands.length == 2 && res >= 0 && res < valueCount) {
        const a: number = inst.operands[0];
        const c: number = inst.operands[1];
        if (a < 0 || a >= valueCount || c < 0 || c >= valueCount) continue;
        const ka: number = constKind[a];
        const kc: number = constKind[c];
        if (ka == 0 || kc == 0) continue;
        const op: string = inst.text;
        const resType: string = types[inst.typeId];

        if (ka == 3 && kc == 3 && op == "+" && resType == "string") {
          const folded: string = constText[a] + constText[c];
          inst.op = "constant"; inst.operands = []; inst.text = folded;
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = 3; constText[res] = folded;
          foldedAny = true;
          continue;
        }
        if (ka == 3 && kc == 3 && resType == "boolean" && (op == "==" || op == "!=")) {
          const ok: boolean = op == "==" ? constText[a] == constText[c] : constText[a] != constText[c];
          const folded: string = ok ? "true" : "false";
          inst.op = "constant"; inst.operands = []; inst.text = folded;
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = 1; constText[res] = folded;
          foldedAny = true;
          continue;
        }
        if (ka == 1 && kc == 1 && resType == "boolean" && (op == "==" || op == "!=")) {
          const ok: boolean = op == "==" ? constText[a] == constText[c] : constText[a] != constText[c];
          const folded: string = ok ? "true" : "false";
          inst.op = "constant"; inst.operands = []; inst.text = folded;
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = 1; constText[res] = folded;
          foldedAny = true;
          continue;
        }
        if (ka == 2 && kc == 2) {
          const va: number = parseSimpleNumber(constText[a]);
          const vc: number = parseSimpleNumber(constText[c]);
          if (!(va == va && vc == vc)) continue;
          if (resType == "number" && (op == "+" || op == "-" || op == "*")) {
            const raw: number = op == "+" ? va + vc : op == "-" ? va - vc : va * vc;
            const text: string = formatFoldedInt(raw);
            if (text != "") {
              inst.op = "constant"; inst.operands = []; inst.text = text;
              fn.blocks[b].instructions[k] = inst;
              constKind[res] = 2; constText[res] = text;
              foldedAny = true;
            }
          } else if (resType == "boolean" && (op == "==" || op == "!=" || op == "<" || op == "<=" || op == ">" || op == ">=")) {
            const ok: boolean = op == "==" ? va == vc : op == "!=" ? va != vc : op == "<" ? va < vc : op == "<=" ? va <= vc : op == ">" ? va > vc : va >= vc;
            const folded: string = ok ? "true" : "false";
            inst.op = "constant"; inst.operands = []; inst.text = folded;
            fn.blocks[b].instructions[k] = inst;
            constKind[res] = 1; constText[res] = folded;
            foldedAny = true;
          }
        }
      }
    }
    if (!fn.asynchronous && !fn.generator && fn.blocks[b].terminator == "branch" && fn.blocks[b].targets.length == 2) {
      const cond: number = fn.blocks[b].value;
      if (cond >= 0 && cond < valueCount && constKind[cond] == 1) {
        const chosen: number = constText[cond] == "true" ? fn.blocks[b].targets[0] : fn.blocks[b].targets[1];
        fn.blocks[b].terminator = "jump";
        fn.blocks[b].value = -1;
        fn.blocks[b].targets = [chosen];
        foldedAny = true;
      }
    }
  }

  // DCE de instrucciones puras sin usos + compactación de fn.values para mantener invariantes de verify.ts.
  if (!foldedAny || valueCount == 0 || fn.asynchronous || fn.generator || fn.frameValues.length > 0) return;
  let uses: number[] = [];
  let droppedValue: boolean[] = [];
  for (let v: number = 0; v < valueCount; v = v + 1) { uses.push(0); droppedValue.push(false); }
  for (let p: number = 0; p < placeCount; p = p + 1) {
    const idx: number = fn.places[p].index;
    if (idx >= 0 && idx < valueCount) uses[idx] = uses[idx] + 1;
  }
  for (let l: number = 0; l < fn.leases.length; l = l + 1) {
    const lv: number = fn.leases[l].value;
    if (lv >= 0 && lv < valueCount) uses[lv] = uses[lv] + 1;
  }
  for (let b: number = 0; b < fn.blocks.length; b = b + 1) {
    if (fn.blocks[b].value >= 0 && fn.blocks[b].value < valueCount) uses[fn.blocks[b].value] = uses[fn.blocks[b].value] + 1;
    for (let k: number = 0; k < fn.blocks[b].instructions.length; k = k + 1) {
      const inst: rc<IrInstruction> = fn.blocks[b].instructions[k];
      for (const opv of inst.operands) {
        if (opv >= 0 && opv < valueCount) uses[opv] = uses[opv] + 1;
      }
    }
  }
  let totalDropped: number = 0;
  for (let b: number = fn.blocks.length - 1; b >= 0; b = b - 1) {
    const count: number = fn.blocks[b].instructions.length;
    let dropMask: boolean[] = [];
    let dropped: number = 0;
    for (let k: number = 0; k < count; k = k + 1) dropMask.push(false);
    for (let k: number = count - 1; k >= 0; k = k - 1) {
      const inst: rc<IrInstruction> = fn.blocks[b].instructions[k];
      const res: number = inst.result;
      if (res >= 0 && res < valueCount && uses[res] == 0 && inst.effects.length == 0 && isPureFoldableOp(inst.op, inst.text)) {
        dropMask[k] = true;
        droppedValue[res] = true;
        dropped = dropped + 1;
        totalDropped = totalDropped + 1;
        for (const opv of inst.operands) {
          if (opv >= 0 && opv < valueCount && uses[opv] > 0) uses[opv] = uses[opv] - 1;
        }
      }
    }
    if (dropped > 0) {
      let kept: rc<IrInstruction>[] = [];
      for (let k: number = 0; k < count; k = k + 1) {
        if (!dropMask[k]) kept.push(fn.blocks[b].instructions[k]);
      }
      fn.blocks[b].instructions = kept;
    }
  }
  if (totalDropped == 0) return;

  // Compactar fn.values y renumerar todos los índices de valores SSA.
  let remap: number[] = [];
  let newValues: number[] = [];
  for (let v: number = 0; v < valueCount; v = v + 1) {
    if (droppedValue[v]) {
      remap.push(-1);
    } else {
      remap.push(newValues.length);
      newValues.push(fn.values[v]);
    }
  }
  fn.values = newValues;
  for (let p: number = 0; p < placeCount; p = p + 1) {
    const idx: number = fn.places[p].index;
    if (idx >= 0 && idx < valueCount) fn.places[p].index = remap[idx];
  }
  for (let l: number = 0; l < fn.leases.length; l = l + 1) {
    const lv: number = fn.leases[l].value;
    if (lv >= 0 && lv < valueCount) fn.leases[l].value = remap[lv];
  }
  for (let b: number = 0; b < fn.blocks.length; b = b + 1) {
    const bv: number = fn.blocks[b].value;
    if (bv >= 0 && bv < valueCount) fn.blocks[b].value = remap[bv];
    for (let k: number = 0; k < fn.blocks[b].instructions.length; k = k + 1) {
      let inst: rc<IrInstruction> = fn.blocks[b].instructions[k];
      let changed: boolean = false;
      if (inst.result >= 0 && inst.result < valueCount && remap[inst.result] != inst.result) {
        inst.result = remap[inst.result];
        changed = true;
      }
      for (let j: number = 0; j < inst.operands.length; j = j + 1) {
        const opv: number = inst.operands[j];
        if (opv >= 0 && opv < valueCount && remap[opv] != opv) {
          inst.operands[j] = remap[opv];
          changed = true;
        }
      }
      if (changed) fn.blocks[b].instructions[k] = inst;
    }
  }
}

export function foldConstants(project: ref<IrProject>): void {
  const types: string[] = project.types;
  for (let f: number = 0; f < project.functions.length; f = f + 1) {
    foldFunction(types, project.functions[f]);
  }
}
