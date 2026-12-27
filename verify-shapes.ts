import { IrProject, IrFunction, IrInstruction } from "./model";
import { numericType, primitiveType, splitTypes, typedArrayElement } from "../checker/index";
// ¿Es `concrete` esa clase o una hija suya? El padre de una clase está en su discriminatorType.
export function irClassOf(project: constRef<IrProject>, concrete: number, owner: number): boolean {
  let at: number = concrete; let steps: number = 0;
  while (at >= 0 && at < project.typeDefinitions.length && steps < 64) { if (at == owner) return true; if (project.typeDefinitions[at].kind != "record") return false; at = project.typeDefinitions[at].discriminatorType; steps = steps+1; }
  return false;
}
export function irAssignable(project: constRef<IrProject>, from: number, to: number, depth: number): boolean {
  if (from < 0 || to < 0 || from >= project.types.length || to >= project.types.length || depth > 64) return false;
  if (from == to) return true;
  // #236: a never solo se llega en código inalcanzable (lo comprobó el checker).
  if (project.types[to] == "never" || project.types[from] == "never") return true;
  const a = project.typeDefinitions[from]; const b = project.typeDefinitions[to];
  if (b.kind == "Optional" && a.kind == "enum" && b.arguments.length == 1 && b.arguments[0] == from) return true;
  // ("a" | "b")[] como string[]: en C++ son lo mismo.
  if (project.refObjects && a.kind == "array" && b.kind == "array" && project.typeDefinitions[a.arguments[0]].kind == "literal" && project.typeDefinitions[a.arguments[0]].discriminatorType == b.arguments[0]) return true;
  // Iterable<T> recibe una lista o una colección (lo comprobó el checker).
  if (b.kind == "Generator" && b.arguments.length == 1 && ["array","Set","Map","scalar","rc"].includes(a.kind)) return true;
  if (project.refObjects) { const known: number = refAssignable(project,from,to,depth); if (known >= 0) return known == 1; }
  // Borrow widening preserves the exact pointee; it must never erase constness.
  if (["ref","constRef"].includes(b.kind)) return a.kind == "ref" && b.kind == "constRef" && a.arguments.length == 1 && b.arguments.length == 1 && a.arguments[0] == b.arguments[0];
  if (numericType(project.types[from]) && numericType(project.types[to])) return true;
  // #243: rc<T> se comparte como constRc<T>.
  if (b.kind == "weak" && ["ref","constRef"].includes(a.kind) && a.arguments.length == 1) return irAssignable(project,a.arguments[0],to,depth+1);
  if (b.kind == "weak" && a.kind == "rc") return a.arguments.length == 1 && b.arguments.length == 1 && a.arguments[0] == b.arguments[0];
  if (["rc","constRc"].includes(a.kind) && ["rc","constRc"].includes(b.kind) && a.arguments.length == 1 && b.arguments.length == 1 && a.arguments[0] != b.arguments[0]) {
    if (a.kind == "constRc" && b.kind == "rc") return false;
    // El mismo objeto visto como interfaz, y de vuelta como su clase tras instanceof.
    const source = project.typeDefinitions[a.arguments[0]]; const target = project.typeDefinitions[b.arguments[0]];
    return target.variants.includes(a.arguments[0]) || source.variants.includes(b.arguments[0]) || (["interface","intersection"].includes(source.kind) && ["interface","intersection"].includes(target.kind) && irAssignable(project,a.arguments[0],b.arguments[0],depth+1));
  }
  if (b.kind == "constRc") return a.kind == "rc" && a.arguments.length == 1 && b.arguments.length == 1 && a.arguments[0] == b.arguments[0];
  if (a.kind == "enum" && a.arguments.length == 1) return irAssignable(project,a.arguments[0],to,depth+1);
  // Un literal de tipo se ensancha a su primitivo; dos literales solo son
  // compatibles si comparten kind y valor exacto.
  if (a.kind == "literal") {
    if (b.kind == "literal") return a.discriminatorType == b.discriminatorType && (a.discriminatorValue == b.discriminatorValue || literalUnionIncludes(project.types[to],project.types[from]));
    if (b.kind == "scalar") return irAssignable(project,a.discriminatorType,to,depth+1);
  }
  // El checker ya verifico que el valor concreto pertenece a la union de
  // literales, asi que el IR acepta el narrowing de un primitivo a un literal
  // del mismo kind.
  if (b.kind == "literal" && a.kind == "scalar") return irAssignable(project,to,b.discriminatorType,depth+1);
  if (a.kind == "variant" && a.arguments.length == 1 && a.arguments[0] == to) return true;
  if (a.kind == "union" && a.variants.includes(to)) return true;
  if (a.kind == "sum" && a.arguments.includes(to)) return true;
  if (a.kind == "function" && b.kind == "function") {
    // Los parámetros de más, solo si pueden faltar.
    if (a.arguments.length == 0 || b.arguments.length == 0) return false;
    for (let p: number = 0; p < a.arguments.length-1; p = p+1) if (p >= b.arguments.length-1 ? project.typeDefinitions[a.arguments[p]].kind != "Optional" : !irAssignable(project,b.arguments[p],a.arguments[p],depth+1)) return false;
    return (project.refObjects && project.types[b.arguments[b.arguments.length-1]] == "void") || irAssignable(project,a.arguments[a.arguments.length-1],b.arguments[b.arguments.length-1],depth+1);
  }
  if (["Optional","Result"].includes(a.kind) && a.kind == b.kind && a.arguments.length == b.arguments.length) { for (let at: number = 0; at < a.arguments.length; at = at+1) if (!irAssignable(project,a.arguments[at],b.arguments[at],depth+1)) return false; return true; }
  if (b.kind == "readonly" && b.arguments.length == 1) return irAssignable(project,from,b.arguments[0],depth+1);
  if (["ref","constRef","readonly"].includes(a.kind) && a.arguments.length == 1) return irAssignable(project,a.arguments[0],to,depth+1);
  if (b.kind == "Optional" && b.arguments.length == 1) return irAssignable(project,from,b.arguments[0],depth+1);
  if (b.kind == "sum") { for (const choice of b.arguments) if (irAssignable(project,from,choice,depth+1)) return true; }
  if (["array","fixedArray","tuple","pack"].includes(a.kind) && ["array","fixedArray","tuple","pack"].includes(b.kind)) {
    if (b.kind == "tuple" && (a.kind != "tuple" || a.arguments.length != b.arguments.length)) return false;
    for (let at: number = 0; at < a.arguments.length; at = at+1) if (!irAssignable(project,a.arguments[at],b.arguments[b.kind == "tuple" ? at : 0],depth+1)) return false; return true;
  }
  // Dog | Cat donde se pide Animal: vale si cada alternativa cumple la interfaz.
  if (a.kind == "sum" && ["interface","intersection"].includes(b.kind)) { for (const choice of a.arguments) if (!irAssignable(project,choice,to,depth+1)) return false; return a.arguments.length > 0; }
  if (["interface","intersection"].includes(b.kind)) {
    for (let field: number = 0; field < b.names.length; field = field+1) { let found: boolean = false;
      for (let source: number = 0; source < a.names.length; source = source+1) if (a.names[source] == b.names[field] && irAssignable(project,a.fields[source],b.fields[field],depth+1)) found = true;
      // Un miembro opcional que la clase no tiene es undefined.
      if (!found && !(project.typeDefinitions[b.fields[field]].kind == "Optional" && !a.names.includes(b.names[field]))) return false;
    } return true;
  }
  return false;
}
// --ref-objects: 1 si vale, 0 si no, -1 si lo decide la regla de siempre.
const objectKinds: string[] = ["record","interface","intersection","variant"];
function refAssignable(project: constRef<IrProject>, from: number, to: number, depth: number): number {
  const a = project.typeDefinitions[from]; const b = project.typeDefinitions[to]; const heldA: boolean = ["rc","constRc"].includes(a.kind); const heldB: boolean = ["rc","constRc"].includes(b.kind);
  if (heldA && heldB) {
    // El checker ya comprobó que un objeto encaja en el otro tipo; mirarlo aquí no acabaría en los recursivos.
    if (objectKinds.includes(project.typeDefinitions[a.arguments[0]].kind) && objectKinds.includes(project.typeDefinitions[b.arguments[0]].kind)) return 1;
    return irAssignable(project,a.arguments[0],b.arguments[0],depth+1) ? 1 : 0;
  }
  if (["sum","Optional","weak","ref","constRef"].includes(heldA ? b.kind : a.kind) || (!heldA && ["sum","Optional","ref","constRef"].includes(b.kind))) return -1;
  if (heldA) return irAssignable(project,a.arguments[0],to,depth+1) ? 1 : 0;
  if (heldB) return irAssignable(project,from,b.arguments[0],depth+1) ? 1 : 0;
  if (a.kind == "record" && b.kind == "record" && a.symbolId == b.symbolId) return 1;
  if (a.kind == b.kind && ["Map","Set","WeakMap","WeakSet","Promise","Generator","AsyncGenerator"].includes(a.kind) && a.arguments.length == b.arguments.length) { for (let at: number = 0; at < a.arguments.length; at = at+1) if (!irAssignable(project,a.arguments[at],b.arguments[at],depth+1)) return 0; return 1; }
  return -1;
}
export function irConstantIndex(f: constRef<IrFunction>, value: number): number {
  // Por índice: for-of copiaría cada instrucción (operandos, efectos...).
  for (let b: number = 0; b < f.blocks.length; b = b+1) for (let k: number = 0; k < f.blocks[b].instructions.length; k = k+1) if (f.blocks[b].instructions[k].result == value && f.blocks[b].instructions[k].op == "constant") {
    const text: string = f.blocks[b].instructions[k].text; let result: number = 0; if (text == "") return -1;
    for (let at: number = 0; at < text.length; at = at+1) { const digit: number = text.charCodeAt(at)-48; if (digit < 0 || digit > 9) return -1; result = result*10+digit; } return result;
  } return -1;
}
// irConstantIndex de todos los valores con una sola pasada.
export function irConstantIndices(f: constRef<IrFunction>): number[] {
  let result: number[] = []; for (let value: number = 0; value < f.values.length; value = value+1) result.push(-1);
  for (let b: number = 0; b < f.blocks.length; b = b+1) for (let k: number = 0; k < f.blocks[b].instructions.length; k = k+1) if (f.blocks[b].instructions[k].op == "constant") {
    const value: number = f.blocks[b].instructions[k].result; if (value < 0 || value >= result.length || result[value] >= 0) continue;
    const text: string = f.blocks[b].instructions[k].text; let parsed: number = text == "" ? -1 : 0;
    for (let at: number = 0; at < text.length && parsed >= 0; at = at+1) { const digit: number = text.charCodeAt(at)-48; if (digit < 0 || digit > 9) parsed = -1; else parsed = parsed*10+digit; }
    result[value] = parsed;
  }
  return result;
}
export function irElement(project: constRef<IrProject>, f: constRef<IrFunction>, container: number, index: number): number {
  if (container < 0 || container >= project.types.length) return -1;
  const shape = project.typeDefinitions[container];
  if (shape.kind == "array" || shape.kind == "fixedArray") return shape.arguments[0];
  if ((shape.kind == "tuple" || shape.kind == "pack")) { const at: number = irConstantIndex(f,index); return at >= 0 && at < shape.arguments.length ? shape.arguments[at] : -1; }
  if (project.types[container] == "string") return container;
  // #241: un typed array (shape runtime) se indexa por su tipo de elemento.
  if (shape.kind == "runtime") { const element: string = typedArrayElement(project.types[container]); if (element != "") for (let at: number = 0; at < project.types.length; at = at + 1) if (project.types[at] == element && project.typeDefinitions[at].kind == "scalar") return at; }
  return -1;
}
export function verifyShapeInstruction(project: constRef<IrProject>, f: constRef<IrFunction>, i: constRef<IrInstruction>): string {
  if ((i.typeId) < 0 || i.typeId >= project.types.length) return "Tipo de resultado inexistente";
  const shape = project.typeDefinitions[i.typeId];
  if (i.op == "some" || i.op == "result") {
    if ((i.result) < 0 || i.operands.length != 1 || i.operands[0] < 0 || i.operands[0] >= f.values.length || shape.kind != (i.op == "some" ? "Optional" : "Result")) return "Contenedor constante incompatible";
    if (i.op == "result" && i.text == "Err") return (shape.arguments.length == 2 ? f.values[i.operands[0]] == shape.arguments[1] : project.types[f.values[i.operands[0]]] == "string") ? "" : "Error de Result inválido";
    return irAssignable(project,f.values[i.operands[0]],shape.arguments[0],0) ? "" : "Payload de contenedor incompatible";
  }
  if (i.op == "iterator") {
    if (shape.kind != "iterator" || shape.arguments.length != 2 || (i.place) < 0 || i.place >= f.places.length || f.places[i.place].typeId != shape.arguments[0] || (i.result) < 0 || i.operands.length != 0) return "Iterador incompatible"; return "";
  }
  if (i.op == "iterHasNext" || i.op == "iterNext") {
    if (i.operands.length != 1 || i.operands[0] < 0 || i.operands[0] >= f.values.length) return "Cursor inexistente";
    const cursor = project.typeDefinitions[f.values[i.operands[0]]]; if (cursor.kind != "iterator" || (i.result) < 0 || (i.op == "iterHasNext" ? project.types[i.typeId] != "boolean" : cursor.arguments[1] != i.typeId)) return "Operación de iteración incompatible"; return "";
  }
  if (i.op == "typeTag") return i.operands.length == 0 && i.result >= 0 && project.types[i.typeId] == "string" && i.signature >= 0 && (i.signature) < project.types.length ? "" : "Typeof incompatible";
  if (["isPresent","unwrap","typeTest"].includes(i.op)) {
    if (i.operands.length != 1 || i.operands[0] < 0 || i.operands[0] >= f.values.length) return "Operando de inspección inválido";
    let input: number = f.values[i.operands[0]]; while (["ref","constRef","readonly"].includes(project.typeDefinitions[input].kind) && project.typeDefinitions[input].arguments.length == 1) input = project.typeDefinitions[input].arguments[0];
    if (i.op == "typeTag") return project.types[i.typeId] == "string" ? "" : "Typeof incompatible";
    if (i.op == "typeTest") return project.types[i.typeId] == "boolean" && i.signature >= 0 && (i.signature) < project.types.length ? "" : "Test de tipo incompatible";
    if (project.typeDefinitions[input].kind != "Optional") return "Inspección requiere Optional";
    return i.op == "isPresent" ? project.types[i.typeId] == "boolean" ? "" : "Test de presencia incompatible" : i.typeId == project.typeDefinitions[input].arguments[0] ? "" : "Payload incompatible";
  }
  if (i.op == "emptyRecord" || i.op == "collection") {
    if ((i.result) < 0 || i.operands.length > (i.op == "collection" ? 1 : 0) || (i.op == "emptyRecord" ? shape.kind != "record" : !["Map","Set"].includes(shape.kind))) return "Construcción vacía inválida"; return "";
  }
  if (i.op == "aggregate") {
    if (!["array","fixedArray","tuple","pack"].includes(shape.kind) || i.names.length != i.operands.length || (i.result) < 0) return "Construcción de agregado inválida";
    let position: number = 0; let knownLength: number = 0;
    for (let at: number = 0; at < i.operands.length; at = at+1) {
      if (i.operands[at] < 0 || i.operands[at] >= f.values.length) return "Elemento inexistente";
      const actual: number = f.values[i.operands[at]]; let elements: number[] = [actual];
      if (i.names[at] == "spread") { const input = project.typeDefinitions[actual]; if (!["array","fixedArray","tuple","pack"].includes(input.kind)) return "Spread inválido"; elements = input.arguments; if (knownLength < 0 || input.kind == "array") knownLength = -1; else knownLength = knownLength+(input.kind == "fixedArray" ? input.length : input.arguments.length); }
      else if (i.names[at] != "value") return "Modo de elemento inválido";
      else if (knownLength >= 0) knownLength = knownLength+1;
      for (const element of elements) {
        const expected: number = (shape.kind == "tuple" || shape.kind == "pack") ? position < shape.arguments.length ? shape.arguments[position] : -1 : shape.arguments[0];
        if (!irAssignable(project,element,expected,0)) return "Tipo de elemento incompatible"; position = position+1;
      }
    }
    if (shape.kind == "fixedArray" && knownLength != shape.length) return "Longitud de agregado fijo incompatible";
    if ((shape.kind == "tuple" || shape.kind == "pack") && position != shape.arguments.length) return "Aridad de tupla incompatible";
    return "";
  }
  if (i.op == "record" || i.op == "variant") {
    if (i.op == "variant" && (shape.kind != "variant" || i.text != shape.tag)) return "Identidad de variante incompatible";
    if (!["record","interface","intersection","union","variant"].includes(shape.kind) || i.names.length != i.operands.length || (i.result) < 0) return "Construcción de registro inválida";
    let seen: string[] = [];
    for (let at: number = 0; at < i.operands.length; at = at+1) {
      if (i.operands[at] < 0 || i.operands[at] >= f.values.length || seen.includes(i.names[at])) return "Campo duplicado/inexistente";
      let found: boolean = false; for (let field: number = 0; field < shape.names.length; field = field+1) if (shape.names[field] == i.names[at] && irAssignable(project,f.values[i.operands[at]],shape.fields[field],0)) found = true;
      if (!found) return "Campo de registro incompatible"; seen.push(i.names[at]);
    }
    for (let field: number = 0; field < shape.names.length; field = field+1) if (shape.names[field] != "kind" && shape.names[field] != shape.discriminator && !seen.includes(shape.names[field]) && !["Optional","any"].includes(project.typeDefinitions[shape.fields[field]].kind)) return "Campo requerido ausente";
    return "";
  }
  if (i.op == "property") {
    if (i.operands.length != 1 || i.operands[0] < 0 || i.operands[0] >= f.values.length || (i.result) < 0) return "Receptor de propiedad inválido";
    let input: number = f.values[i.operands[0]]; while (["ref","constRef","readonly","rc","constRc"].includes(project.typeDefinitions[input].kind) && project.typeDefinitions[input].arguments.length == 1) input = project.typeDefinitions[input].arguments[0]; const container = project.typeDefinitions[input];
    if (["length","size"].includes(i.text) && project.types[i.typeId] == "number" && (["array","fixedArray","tuple","Map","Set"].includes(container.kind) || project.types[input] == "string")) return "";
    if (i.text == "kind" && project.types[i.typeId] == "string" && ["Result","Optional"].includes(container.kind)) return "";
    if (i.text == "ok" && project.types[i.typeId] == "boolean" && container.kind == "Result") return "";
    return "Propiedad sin contrato";
  }
  if (i.op == "extractIndex") {
    if (i.operands.length != 2 || i.operands[0] < 0 || i.operands[0] >= f.values.length || i.operands[1] < 0 || i.operands[1] >= f.values.length || (i.result) < 0) return "Extracción inválida";
    if (irElement(project,f,f.values[i.operands[0]],i.operands[1]) != i.typeId || !numericType(project.types[f.values[i.operands[1]]])) return "Tipo de extracción incompatible";
    return "";
  }
  return "Opcode de shape desconocido";
}
// #234: "a" encaja en la unión de literales "a" | "b" (el IR la guarda como un literal).
function literalUnionIncludes(choices: string, member: string): boolean {
  for (const part of splitTypes(choices,"|")) if (part.trim() == member.trim()) return true;
  return false;
}
