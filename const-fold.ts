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
  if (v == 0) return "0";
  return numberToString(v);
}

function foldFunction(types: constRef<string[]>, fn: ref<IrFunction>): void {
  const valueCount: number = fn.values.length;
  let constKind: number[] = []; // 0=desconocido, 1=boolean, 2=number, 3=string
  let constText: string[] = [];
  for (let v: number = 0; v < valueCount; v = v + 1) {
    constKind.push(0);
    constText.push("");
  }

  for (let b: number = 0; b < fn.blocks.length; b = b + 1) {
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
          continue;
        }
        if (ka == 3 && kc == 3 && resType == "boolean" && (op == "==" || op == "!=")) {
          const ok: boolean = op == "==" ? constText[a] == constText[c] : constText[a] != constText[c];
          const folded: string = ok ? "true" : "false";
          inst.op = "constant"; inst.operands = []; inst.text = folded;
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = 1; constText[res] = folded;
          continue;
        }
        if (ka == 1 && kc == 1 && resType == "boolean" && (op == "==" || op == "!=")) {
          const ok: boolean = op == "==" ? constText[a] == constText[c] : constText[a] != constText[c];
          const folded: string = ok ? "true" : "false";
          inst.op = "constant"; inst.operands = []; inst.text = folded;
          fn.blocks[b].instructions[k] = inst;
          constKind[res] = 1; constText[res] = folded;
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
            }
          } else if (resType == "boolean" && (op == "==" || op == "!=" || op == "<" || op == "<=" || op == ">" || op == ">=")) {
            const ok: boolean = op == "==" ? va == vc : op == "!=" ? va != vc : op == "<" ? va < vc : op == "<=" ? va <= vc : op == ">" ? va > vc : va >= vc;
            const folded: string = ok ? "true" : "false";
            inst.op = "constant"; inst.operands = []; inst.text = folded;
            fn.blocks[b].instructions[k] = inst;
            constKind[res] = 1; constText[res] = folded;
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
      }
    }
  }
}

export function foldConstants(project: ref<IrProject>): void {
  const types: string[] = project.types;
  for (let f: number = 0; f < project.functions.length; f = f + 1) {
    foldFunction(types, project.functions[f]);
  }
}
